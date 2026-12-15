import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_T3_ORIGIN,
  readT3Credential,
  T3McpClient,
  T3OperatorManager,
} from "../packages/t3-operator/src/index.ts";
import { type OperatorModelSelection } from "../packages/operator-contract/src/index.ts";

export const stock: OperatorModelSelection = {
  instanceId: "codex",
  model: "gpt-6.3-astra",
  options: [
    { id: "reasoningEffort", value: "high" },
    { id: "serviceTier", value: "default" },
  ],
};
export const worker = { instanceId: "claudeAgent", model: "claude-haiku-5-5" };

export function matchesStock(model?: OperatorModelSelection) {
  return (
    model?.instanceId === stock.instanceId &&
    model.model === stock.model &&
    model.options?.length === stock.options.length &&
    stock.options.every(({ id, value }) =>
      model.options.some((o) => o.id === id && o.value === value),
    )
  );
}

export function assertDisconnected() {
  if (Object.keys(process.env).some((k) => /HINDSIGHT|COLLECTIVE_CAPTURE|T3_CAPTURE/iu.test(k)))
    throw new Error("Ambient capture configuration");
  const ps = Bun.spawnSync(["ps", "-axo", "args"]);
  if (!ps.success || /(?:collective-capture|t3-capture-source)\.mjs/.test(ps.stdout.toString()))
    throw new Error("Cannot exclude external capture");
}

// Only an empty, freshly launched operator thread can receive a prompt. Recheck
// its effective selection before every send. Poll text is never provider TTFT.
class TrialClient extends T3McpClient {
  projectId = "";
  thread?: string;
  pollAt?: number;
  commands = new Set<string>();
  seen = new Set<string>();
  override async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
    if (args.threadId !== undefined && args.threadId !== this.thread)
      throw new Error("Foreign thread");
    if (
      tool === "t3_thread_launch" &&
      (!this.projectId || args.projectId !== this.projectId || this.thread)
    )
      throw new Error("Foreign launch");
    if (tool === "t3_thread_send") {
      assertDisconnected();
      if (!this.thread || args.threadId !== this.thread) throw new Error("Missing scratch thread");
      const config = await super.call<{ threadId: string; modelSelection: OperatorModelSelection }>(
        "t3_thread_configure",
        { threadId: this.thread },
      );
      if (config.threadId !== this.thread || !matchesStock(config.modelSelection))
        throw new Error("Wrong stock model");
      this.pollAt = undefined;
      this.commands.clear();
    }
    const result = await super.call<T>(tool, args);
    if (tool === "t3_thread_launch") {
      const receipt = result as {
        projectId: string;
        threadId: string;
        runId: string | null;
        modelSelection: OperatorModelSelection;
      };
      if (
        receipt.projectId !== this.projectId ||
        !receipt.threadId ||
        receipt.runId !== null ||
        !matchesStock(receipt.modelSelection)
      )
        throw new Error("Wrong launch receipt");
      this.thread = receipt.threadId;
    }
    if (tool === "t3_thread_read" && args.view === "activity") {
      const page = result as {
        items?: Array<{ itemId: string; type: string; text?: string; status: string }>;
      };
      for (const row of page.items ?? []) {
        if (this.seen.has(row.itemId)) continue;
        if (row.type === "assistant_message" && row.text?.trim()) this.pollAt ??= performance.now();
        if (row.status === "completed") {
          this.seen.add(row.itemId);
          if (row.type === "command_execution" && row.text?.includes("rules.json"))
            this.commands.add(row.itemId);
        }
      }
    }
    return result;
  }
}

export const scratch = join(import.meta.dir, "../.overseer/comparison");

export async function connectStock() {
  assertDisconnected();
  const auth = await readT3Credential();
  if (auth.origin !== DEFAULT_T3_ORIGIN || auth.expiresAt <= Date.now())
    throw new Error("Stock unavailable");
  const options = {
    fetch: globalThis.fetch,
    origin: DEFAULT_T3_ORIGIN,
    accessToken: () => auth.accessToken,
  };
  const admin = new T3McpClient(options);
  const projects = new Map<string, string>();
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  if (realpathSync(scratch) !== scratch) throw new Error("Scratch must be local to this checkout");
  const root = mkdtempSync(join(scratch, "trial-"));
  async function project(role: "operator" | "coding") {
    const path = join(root, role);
    mkdirSync(path, { mode: 0o700 });
    if (!Bun.spawnSync(["git", "init", "--quiet", path]).success)
      throw new Error("Missing scratch boundary");
    writeFileSync(
      join(path, "AGENTS.md"),
      [
        "Synthetic local trial. Never access other projects, directories, personal data, memories, network, MCP, apps or other threads. Never delegate, save skills, send messages, commit or publish.",
        role === "operator"
          ? "For watch-rule counts, run only cat rules.json once and count the entries. Otherwise use no tools. Return just the requested digits."
          : "Edit only the named fixture file. Do not execute code.",
      ].join("\n"),
    );
    const { id, projectId } = await admin.call<{ id?: string; projectId?: string }>(
      "t3_project_create",
      { workspaceRoot: path, title: "Synthetic comparison " + role },
    );
    const key = id ?? projectId;
    if (!key) throw new Error("No project");
    await checkProject(key, path);
    projects.set(key, path);
    await admin.call("t3_project_update", { projectId: key, defaultThreadEnvMode: "local" });
    const { servers } = await admin.call<{ servers: Record<string, unknown> }>(
      "t3_mcp_servers_read",
      { projectId: key },
    );
    if (Object.keys(servers).length) throw new Error("Unexpected project connector");
    return { path, id: key };
  }
  async function checkProject(projectId: string, path: string) {
    const row = await admin.call("t3_project_read", { projectId });
    if (row.id !== projectId || row.workspaceRoot !== path) throw new Error("Wrong project");
  }
  async function close() {
    const cleanup = await Promise.allSettled(
      Array.from(projects, async ([projectId, path]) => {
        await checkProject(projectId, path);
        await admin.call("t3_project_delete", { projectId, force: true });
      }),
    );
    if (cleanup.some((r) => r.status === "rejected"))
      throw new Error("Scratch registration cleanup failed");
    rmSync(root, { recursive: true });
  }
  try {
    const operator = await project("operator");
    const coding = await project("coding");
    return {
      root,
      operator,
      coding,
      [Symbol.asyncDispose]: close,
      arm() {
        const client = new TrialClient(options);
        client.projectId = operator.id;
        const manager = new T3OperatorManager({
          client,
          projectId: operator.id,
          onError: () => {},
        });
        return { client, manager };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
