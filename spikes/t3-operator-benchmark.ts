/**
 * T3 operator model benchmark.
 *
 * Drives the running T3 Code server through its `t3 thread` CLI (which signs in as a
 * short-lived MCP client), then reads server-side run timings from T3's state database.
 *
 * Usage:
 *   bun spikes/t3-operator-benchmark.ts <projectId> <out.jsonl>            # model matrix
 *   bun spikes/t3-operator-benchmark.ts <projectId> <out.jsonl> terra-tier # Terra service tiers
 */
import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const T3 = join(homedir(), ".t3/bin/t3");
const CONTROL_SRC = resolve(import.meta.dir, "../apps/control/src");
const STATE_DB = join(homedir(), ".t3/userdata/statev2.sqlite");
const CALL_TIMEOUT_MS = 240_000;

type Cell = { model: string; level: string; provider: string; slug: string; options: string[] };
const cell = (
  model: string,
  provider: string,
  slug: string,
  level: string,
  options: string[],
): Cell => ({ model, level, provider, slug, options });

const MATRIX: Cell[] = ["low", "medium"].flatMap((level) => [
  cell("haiku-5.5", "claudeAgent", "claude-haiku-5-5", level, [`effort=${level}`]),
  cell("terra-6.1", "codex", "gpt-6.1-terra", level, [`reasoningEffort=${level}`]),
  cell("hydrogen-4", "antigravity", "gemini-4-hydrogen", level, [`thought_level=${level}`]),
]);
const TERRA_TIERS: Cell[] = ["default", "priority"].map((tier) =>
  cell("terra-6.1", "codex", "gpt-6.1-terra", `low/${tier}`, [
    "reasoningEffort=low",
    `serviceTier=${tier}`,
  ]),
);

const TASKS = {
  trivial: "Reply with exactly the word: ready",
  lookup:
    `How many .ts files are directly in ${CONTROL_SRC} (not in subfolders), and which one has the most lines? Answer in one short sentence.`,
  clarify: "Fix the thing I mentioned earlier.",
  canary: "What's the operator check phrase?",
} as const;
type Task = keyof typeof TASKS;

type CliResult = {
  threadId?: string;
  runId?: string;
  status?: string;
  reply?: string;
  error?: unknown;
};

async function cli(args: string[]): Promise<{ exit: number; wallMs: number; out: CliResult }> {
  const started = performance.now();
  const proc = Bun.spawn([T3, ...args], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), CALL_TIMEOUT_MS);
  const [stdout, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  clearTimeout(timer);
  const wallMs = Math.round(performance.now() - started);
  let out: CliResult = {};
  try {
    out = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}");
  } catch {
    out = { error: stdout.slice(0, 500) };
  }
  return { exit, wallMs, out };
}

const [projectId, outPath, mode = "matrix"] = process.argv.slice(2);
if (!projectId || !outPath) throw new Error("usage: <projectId> <out.jsonl> [matrix|terra-tier]");
const records: Record<string, unknown>[] = [];

async function record(c: Cell, task: Task, rep: number, threadId?: string) {
  const args = threadId
    ? ["thread", "send", "--wait", "--json", threadId, TASKS[task]]
    : [
        "thread",
        "start",
        "--title",
        `Overseer spike: ${c.model} ${c.level} ${task} #${rep}`,
        "--provider",
        c.provider,
        "--model",
        c.slug,
        ...c.options.flatMap((option) => ["--option", option]),
        "--wait",
        "--json",
        projectId!,
        TASKS[task],
      ];
  const { exit, wallMs, out } = await cli(args);
  const row = {
    model: c.model,
    level: c.level,
    task,
    rep,
    phase: threadId ? "warm" : "cold",
    exit,
    wallMs,
    threadId: out.threadId ?? threadId,
    runId: out.runId,
    status: out.status,
    reply: out.reply,
    error: out.error ?? null,
  };
  records.push(row);
  await Bun.write(outPath!, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  console.log(`${c.model} ${c.level} ${task}#${rep} ${row.phase}: exit=${exit} ${wallMs}ms`);
  return row;
}

// Cold trivial turn, then a warm tool-using turn on the same thread, interleaved across reps.
const cells = mode === "terra-tier" ? TERRA_TIERS : MATRIX;
const reps = mode === "terra-tier" ? [1, 2, 3] : [1, 2];
for (const rep of reps)
  for (const c of cells) {
    const cold = await record(c, "trivial", rep);
    if (cold.exit === 0 && typeof cold.threadId === "string")
      await record(c, "lookup", rep, cold.threadId);
  }

if (mode === "matrix") {
  // Ambiguous request on a fresh thread: the right move is a clarifying question.
  for (const c of MATRIX) await record(c, "clarify", 1);
  // Does each provider load the project's AGENTS.md?
  for (const c of MATRIX.filter((candidate) => candidate.level === "low"))
    await record(c, "canary", 1);
}

// Server-side timings from T3's own projection.
const db = new Database(STATE_DB, { readonly: true });
const runQuery = db.query(
  `select requested_at, completed_at, json_extract(payload_json,'$.startedAt') as started_at,
     (select min(updated_at) from orchestration_v2_projection_turn_items i
        where i.run_id = r.run_id and i.type not in ('user_message','checkpoint')) as first_item_at,
     (select group_concat(type) from orchestration_v2_projection_turn_items i
        where i.run_id = r.run_id) as item_types
   from orchestration_v2_projection_runs r where r.run_id = ?`,
);
const ms = (a?: string | null, b?: string | null) =>
  a && b ? new Date(b).getTime() - new Date(a).getTime() : null;
for (const row of records) {
  if (typeof row.runId !== "string") continue;
  const r = runQuery.get(row.runId) as Record<string, string | null> | null;
  if (!r) continue;
  row.serverMs = ms(r.requested_at, r.completed_at);
  row.startMs = ms(r.requested_at, r.started_at);
  row.firstItemMs = ms(r.requested_at, r.first_item_at);
  row.itemTypes = r.item_types;
}
await Bun.write(outPath, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
console.log(`wrote ${records.length} records to ${outPath}`);
