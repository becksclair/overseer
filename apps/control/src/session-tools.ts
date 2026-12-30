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
import { accessOf, type AtEnd, type ScriptAccess } from "./session-script.ts";

type Call = Parameters<OperatorToolBinding["invoke"]>[2];
type Tool = OperatorToolBinding["tools"][number];
/** `kept` is where all that comes from which the session had in variables before this script. */
type InScript = (name: string, args: unknown, call: Call, kept: Sources) => Promise<unknown>;
/** What became of a call. One that was cut off can have done its work. */
type Made = {
  tool: string;
  args: unknown;
  outcome: "done" | "failed" | "unknown" | "not run";
  why?: string;
};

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
  /** For each session the keys of its ended scripts, and the calls that still came with one. */
  readonly #ended = new Map<
    NonNullable<ScriptAccess["session"]>,
    { keys: Set<string>; tooLate: Made[] }
  >();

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
    if (!script) {
      const why = "The script that made this call had already ended.";
      if (kind === "call")
        for (const { keys, tooLate } of this.#ended.values())
          if (keys.has(String(key)))
            tooLate.push({ tool: String(name), args, outcome: "not run", why });
      return "";
    }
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
    const open = new Map<number, Promise<unknown>>();
    const byNumber = new Map<number, Made>();
    /** One more than the highest number of a call that came. */
    let known = 0;
    let end: AtEnd | undefined;
    let isGone = false;
    let tooLate: Made[] = [];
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
      entry.outcome = "unknown";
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
        const entry: Made = { tool: name, args, outcome: "not run" };
        byNumber.set(n, entry);
        known = Math.max(known, n + 1);
        const work = use(entry);
        open.set(n, work);
        try {
          const value = await work;
          // Nobody would know any more where this in the session is from.
          if (isOver) throw new Error("The script was stopped before this ended.");
          return value;
        } catch (error) {
          if (entry.outcome === "not run") entry.why = messageOf(error);
          throw error;
        } finally {
          open.delete(n);
          if (!open.size) onBusy(false);
        }
      },
    };
    const settled: ScriptAccess["settled"] = async (ask, atEnd) => {
      if (!this.#running.has(running)) return;
      // Where the session cannot say it, these are the ones that still run here.
      end = atEnd ?? { open: [...open.keys()], count: known };
      const { signal } = call;
      const stopped = Promise.withResolvers<void>();
      const stop = () => stopped.resolve();
      signal?.addEventListener("abort", stop);
      if (signal?.aborted) stop();
      const allEnded = () => Promise.race([Promise.allSettled(open.values()), stopped.promise]);
      try {
        for (let left = await ask?.(); left !== undefined; left = await ask?.()) {
          end = left ?? end;
          isGone = !left;
          if (!left || (!left.waiting.length && !open.size)) break;
          await allEnded();
          if (signal?.aborted) {
            // While another call holds us here, a reply can have started a
            // continuation since the REPL last reported what it was waiting for.
            if (left.waiting.some((n) => !open.has(n)))
              throw new DOMException("Node REPL call aborted", "AbortError");
            break;
          }
        }
      } finally {
        // From here it can begin nothing more. What it began has an outcome that she has to know.
        this.#running.delete(running);
        const { session } = access;
        if (session) {
          const ended = this.#ended.get(session) ?? { keys: new Set(), tooLate };
          ({ tooLate } = ended);
          ended.keys.add(access.key);
          this.#ended.set(session, ended);
        }
        for (const one of this.#ended.keys()) if (!one.isAlive) this.#ended.delete(one);
        await allEnded();
        signal?.removeEventListener("abort", stop);
        isOver = true;
      }
    };
    const access: ScriptAccess = {
      socket: path,
      key: String(running.key),
      onBusy: (listener) => (onBusy = listener),
      reads,
      settled,
    };
    accessOf.set(call, access);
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
    if (!failure && !(isPlainRecord(result) && result.kind === "untrusted")) return result;
    const given = failure
      ? { text: `The script was cut off: ${messageOf(failure.error)}`, isError: true }
      : { ...(result as { data: { text?: string; isError?: boolean } }).data };
    if (isGone && !given.isError)
      given.text = `${given.text}\n[After this, an error that nothing caught ended the session's process.]`;
    const isBroken = isGone || given.isError;
    const notWaitedFor = [...byNumber]
      .filter(([n]) => end && (n >= end.count || end.open.includes(n)))
      .map(([, entry]) => entry)
      .filter((entry) => !isBroken || !made.includes(entry))
      .concat(tooLate.splice(0));
    if (failure && !made.length && !notWaitedFor.length) throw failure.error;
    const { current } = reads;
    return {
      ...(failure ? { kind: "untrusted", source: "node-repl" } : (result as object)),
      ...(current.length > 0 && {
        sourceLabels: joinSources([[{ kind: "script" }], current]),
      }),
      data: {
        ...given,
        ...(isBroken && made.length > 0 && { callsAlreadyMade: made }),
        ...(notWaitedFor.length > 0 && { callsNotWaitedFor: notWaitedFor }),
      },
    };
  }

  async close() {
    const listening = await this.#server?.catch(() => undefined);
    listening?.server.close();
    if (listening) rmSync(listening.directory, { recursive: true, force: true });
  }
}
