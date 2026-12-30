/**
 * Her own tools inside her JavaScript session. A script gets a key for as long as it runs, and calls
 * them over a local socket. Each call takes the way of a direct one, so its cards, checks and records
 * are the same. Only what the script writes reaches the conversation.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outsideSources, toolParameters } from "@overseer/brain-operator";
import {
  createCodeModeDiscoveryGlobals,
  type CodeModeDiscoveryCatalog,
} from "@overseer/brain-operator/codemode";
import { currentModelToolName, type OperatorToolBinding } from "@overseer/operator-contract";
import { ContextSources, joinSources, type Sources } from "@overseer/protocol";
import { isPlainRecord, NODE_REPL_JS_TOOL_NAME, nodeReplToolNames } from "./node-repl-worker.ts";
import { onePasswordToolNames } from "./onepassword-secrets.ts";
import { accessOf } from "./session-script.ts";

type Call = Parameters<OperatorToolBinding["invoke"]>[2];
type Tool = OperatorToolBinding["tools"][number];
/** `kept` is where all that comes from which the session had in variables before this script. */
type InScript = (name: string, args: unknown, call: Call, kept: Sources) => Promise<unknown>;
/** What became of a call. One that was cut off can have done its work. */
type Made = { tool: string; args: unknown; outcome: "done" | "failed" | "unknown"; why?: string };

/**
 * These are only called directly. The Brain itself adds something to the first two, and where a
 * secret was opened is told by a call with its name.
 */
const DIRECT_ONLY: ReadonlySet<string> = new Set([
  currentModelToolName,
  "peek_context",
  ...onePasswordToolNames,
  ...nodeReplToolNames,
]);
const canBeInScript = ({ name, withoutSecrets, endsRun }: Tool) =>
  !DIRECT_ONLY.has(name) && !withoutSecrets && !endsRun;

/** What a result comes from. One of the daemon's own has no source in it. */
const sourcesOf = (result: Record<string, unknown>): Sources =>
  outsideSources({
    ...result,
    source: result.kind === "untrusted" ? String(result.source) : "daemon",
  });

/** What a script gets of a result: as much as she would see of it. */
const valueOf = (result: Record<string, unknown>) => {
  const { sourceLabels: _, kind, ...told } = result;
  if (kind === "untrusted") return told.data;
  return "value" in told && Object.keys(told).length === 1 ? told.value : told;
};
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const nobodyWaits = (): void => undefined;

const IN_SCRIPTS =
  ' Your Overseer tools are in there too, also those behind tool_search, without a search: `await tools.<name>({...})` gives a tool\'s result or throws why it has none, `nodeRepl.write(await api("name", "other"))` shows how to call them, with their rules, and `api({ query: "what you want to do" })` finds one by meaning. A direct call is simplest for one small result. Use a script where a job takes many calls, or where you need only a part, a count or a sum of what comes back: chain calls, run independent ones with Promise.all, and go on to the answer in the same script if you can. What you write stays in the conversation from then on. What you keep in a variable stays in the session, so work on it there and write only what you need next. Of a large value, nodeRepl.write shows the size and the first entries, and of a very long text how it begins and ends, which is enough to see how it is built. `whole(value)` writes all of it, for when you have to read it yourself.';

const catalogOf = (tools: readonly Tool[]): CodeModeDiscoveryCatalog => ({
  namespaces: [],
  tools: tools.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema: toolParameters(inputSchema),
  })),
});

type Running = {
  key: Buffer;
  answer: (kind: string, name: string, args: unknown, n: number) => Promise<unknown>;
};

export class SessionTools {
  #server?: Promise<{ server: Server; path: string; directory: string }>;
  readonly #running = new Set<Running>();

  async #listen() {
    const directory = mkdtempSync(join(tmpdir(), "overseer-tools-"));
    chmodSync(directory, 0o700);
    const path = join(directory, "s");
    const server = createServer((socket) => {
      let text = "";
      socket.setEncoding("utf8");
      socket.on("error", () => undefined);
      socket.on("data", (more: string) => {
        text += more;
        if (!text.endsWith("\n")) return;
        void this.#answer(text).then(
          (reply) => void socket.end(reply),
          () => socket.end(),
        );
        // It is known from here on, so the script can end.
        socket.write("\n");
      });
    });
    await new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(path, resolve),
    );
    server.unref();
    return { server, path, directory };
  }

  async #answer(text: string) {
    const { key, kind, name, args, n } = JSON.parse(text) as Record<string, unknown>;
    const given = Buffer.from(String(key));
    const script = [...this.#running].find(
      (one) => one.key.length === given.length && timingSafeEqual(one.key, given),
    );
    if (!script) return "";
    try {
      const value = await script.answer(String(kind), String(name), args, Number(n));
      return JSON.stringify({ value: value ?? null });
    } catch (error) {
      return JSON.stringify({ error: messageOf(error) });
    }
  }

  /**
   * The same tools, with those that can be in a script also in her JavaScript session. A script calls
   * them through `inScript`, which has to do what is done around a direct call.
   */
  wrap(
    binding: OperatorToolBinding,
    inScript: InScript = (name, args, call) => binding.invoke(name, args, call),
  ): OperatorToolBinding {
    if (binding.desktop || binding.verifyObservation) return binding;
    let js: Tool | undefined;
    return {
      ...binding,
      // Which tools there are can change while she has them.
      get tools() {
        return binding.tools.map((tool) =>
          tool.name === NODE_REPL_JS_TOOL_NAME
            ? (js ??= { ...tool, description: tool.description + IN_SCRIPTS })
            : tool,
        );
      },
      invoke: (name, args, call) =>
        name === NODE_REPL_JS_TOOL_NAME && binding.tools.some((tool) => tool.name === name)
          ? this.run(binding.tools.filter(canBeInScript), inScript, call, (script) =>
              binding.invoke(name, args, script),
            )
          : binding.invoke(name, args, call),
    };
  }

  /** Runs one script with `tools`, each through `invoke`, as if she had called it herself. */
  async run(
    tools: readonly Tool[],
    invoke: InScript,
    call: Call,
    script: (call: Call) => Promise<unknown>,
  ): Promise<unknown> {
    const { path } = await (this.#server ??= this.#listen());
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const [api] = createCodeModeDiscoveryGlobals(() => catalogOf(tools));
    const describe = (names: unknown) => api!.execute(names, {} as never);
    const made: Made[] = [];
    const labels = new Set<string>();
    const reads = new ContextSources();
    const open = new Set<Promise<unknown>>();
    const byNumber = new Map<number, Made>();
    let late: Made[] = [];
    let kept: Sources | undefined;
    let onBusy: (busy: boolean) => void = nobodyWaits;
    let isOver = false;

    const use = async (entry: Made) => {
      const { tool: name, args } = entry;
      if (!kept) {
        kept = reads.current;
        if (kept.length) labels.add("node-repl");
      }
      const tool = byName.get(name);
      if (!tool) throw new Error("There is no such tool. Look with api({ query }).");
      const checked = tool.inputSchema.safeParse(args);
      if (!checked.success) {
        const issues = checked.error.issues.map(
          ({ path: at, message }) => `${at.join(".") || "arguments"}: ${message}`,
        );
        throw new Error(`${issues.join("; ")}\n${String(await describe([name]))}`);
      }
      if (call.ownerAdded?.() && !tool.readsOnly?.(args))
        throw new Error("Not started: the owner added something that you have not read yet.");
      made.push(entry);
      const inner = Object.defineProperties(
        {},
        {
          ...Object.getOwnPropertyDescriptors(call),
          toolCallId: { value: `${call.toolCallId}/${made.length}`, enumerable: true },
          untrustedSources: { value: [...new Set([...(call.untrustedSources ?? []), ...labels])] },
          sources: { value: joinSources([call.sources ?? [], reads.current]) },
        },
      ) as Call;
      const result = await invoke(name, args, inner, kept);
      if (isPlainRecord(result) && result.kind === "denied") {
        entry.outcome = "failed";
        entry.why = String(result.reason);
        throw new Error(entry.why);
      }
      entry.outcome = "done";
      if (!isPlainRecord(result)) return result;
      reads.add(sourcesOf(result));
      if (result.kind === "untrusted") labels.add(String(result.source));
      return valueOf(result);
    };

    const running: Running = {
      key: Buffer.from(randomBytes(32).toString("hex")),
      async answer(kind, name, args, n) {
        if (kind === "api") return describe(args);
        if (!open.size) onBusy(true);
        const entry: Made = { tool: name, args, outcome: "unknown" };
        byNumber.set(n, entry);
        const work = use(entry);
        open.add(work);
        try {
          const value = await work;
          // Nobody would know any more where this in the session is from.
          if (isOver) throw new Error("The script was stopped before this ended.");
          return value;
        } finally {
          open.delete(work);
          if (!open.size) onBusy(false);
        }
      },
    };
    /** From here it can begin nothing more. What it began has an outcome that she has to know. */
    const settled = async (left: readonly number[] = []) => {
      if (this.#running.delete(running)) late = left.flatMap((n) => byNumber.get(n) ?? []);
      const { signal } = call;
      const stopped = Promise.withResolvers<void>();
      const stop = () => stopped.resolve();
      signal?.addEventListener("abort", stop);
      if (signal?.aborted) stop();
      await Promise.race([Promise.allSettled(open), stopped.promise]);
      signal?.removeEventListener("abort", stop);
      isOver = true;
    };
    accessOf.set(call, {
      socket: path,
      key: String(running.key),
      onBusy: (listener) => (onBusy = listener),
      reads,
      settled,
    });
    this.#running.add(running);
    let result: unknown;
    let failure: { error: unknown } | undefined;
    try {
      result = await script(call);
    } catch (error) {
      failure = { error };
    } finally {
      accessOf.delete(call);
    }
    await settled();
    const isBroken =
      failure || (isPlainRecord(result) && isPlainRecord(result.data) && result.data.isError);
    if (failure && !made.length) throw failure.error;
    const { current } = reads;
    const sources = current.length > 0 && {
      sourceLabels: joinSources([[{ kind: "script" }], current]),
    };
    if (!isBroken || !made.length) {
      if (!isPlainRecord(result) || result.kind !== "untrusted") return result;
      const { data } = result;
      return {
        ...result,
        ...sources,
        ...(late.length && isPlainRecord(data) && { data: { ...data, callsNotWaitedFor: late } }),
      };
    }
    const data = failure
      ? {
          text: `The script was cut off: ${messageOf(failure.error)}`,
          isError: true,
        }
      : ((result as { data: object }).data ?? {});
    return {
      kind: "untrusted",
      source: "node-repl",
      ...sources,
      data: { ...data, callsAlreadyMade: made },
    };
  }

  async close() {
    const listening = await this.#server?.catch(() => undefined);
    listening?.server.close();
    if (listening) rmSync(listening.directory, { recursive: true, force: true });
  }
}
