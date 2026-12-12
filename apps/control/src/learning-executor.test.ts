import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brainRunReceipt } from "@overseer/brain-operator";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { openHistory } from "./learning/history.ts";
import { readSkill, sha256 } from "./learning/skill.ts";
import { learnedSkill } from "./learning/test-fixture.ts";
import {
  learningParts,
  reviewProvider,
  scheduleLearning,
  seedEvidence,
  type LearningPaths,
} from "./learning-executor-fixture.ts";
import { Ledger } from "./ledger.ts";
import { createControlService } from "./service.ts";
import { WatchRulesBroker } from "./watch-rules.ts";
import { WatchRuleStore } from "./watch-rule-store.ts";
import type { RoutineExecutor, RoutineTandems } from "./routine-runs.ts";
import {
  currentOwner,
  ownerLost,
  type RoutineOwner,
  routineThreadId,
} from "./routine-transcripts.ts";

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.toReversed()) await cleanup();
  cleanups = [];
});

const NEXT = "call:learning_next_evidence {}";

const reviewTandem = { provider: "openai-codex", model: "gpt-6.2-sol", effort: "high" };
const configured = new Map([["learning", reviewTandem]]);

async function harness(tandems?: RoutineTandems) {
  const fixture = startCodexSseFixture();
  cleanups.push(() => fixture.stop());
  return { ...(await scheduledReview(fixture.baseUrl, 12, tandems)), fixture };
}

async function scheduledReview(baseUrl: string, limit: number, tandems?: RoutineTandems) {
  const directory = mkdtempSync(join(tmpdir(), "overseer-learning-run-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const workspace = join(directory, "project");
  mkdirSync(join(workspace, ".agents", "skills"), { recursive: true });
  const paths: LearningPaths = {
    ledger: join(directory, "ledger.sqlite"),
    state: join(directory, "learning", "reviewed.sqlite"),
    workspace,
    credentials: await fixtureCredentials(),
    baseUrl,
  };
  const ledger = new Ledger(paths.ledger);
  cleanups.push(() => ledger.close());
  const sourceRef = seedEvidence(ledger);
  const runId = scheduleLearning(ledger, limit, tandems);
  const execution = () =>
    ledger.database
      .query<{ state: string; ref: string | null; error: string | null }, []>(
        "SELECT state, ref, error FROM routine_executions",
      )
      .get()!;
  const pausedBy = () =>
    ledger.database
      .query<{ by: string | null }, []>("SELECT paused_by_run AS by FROM routines")
      .get()!.by;
  return { directory, paths, ledger, sourceRef, runId, execution, pausedBy };
}

type Harness = Awaited<ReturnType<typeof harness>>;

/** The daemon's learning executor in this process, and the tools its run is offered. */
function inProcess(h: Harness, prompt: string, owner = currentOwner()) {
  const offered: OperatorToolBinding[] = [];
  const parts = learningParts(h.ledger, h.paths, owner, {
    prompt,
    onOperator(operator) {
      const dispatch = operator.dispatch.bind(operator);
      operator.dispatch = (action, options) => {
        if (options?.tools) offered.push(options.tools);
        return dispatch(action, options);
      };
    },
  });
  cleanups.push(() => parts.manager.close());
  return { ...parts, offered };
}

/** Hold the answer after local setup but before the runner records admission. */
function slowStart(executor: RoutineExecutor) {
  const ready = Promise.withResolvers<Awaited<ReturnType<RoutineExecutor["start"]>>>();
  const gate = Promise.withResolvers<void>();
  const held: RoutineExecutor = {
    async start(claim, run) {
      const started = await executor.start(claim, run);
      ready.resolve(started);
      await gate.promise;
      return started;
    },
    reconcile: (claim, ref, owner) => executor.reconcile(claim, ref, owner),
  };
  return { held, ready: ready.promise, release: gate.resolve };
}

const unreadable = (): never => {
  throw new Error("database is locked");
};

/** A process on this host that has exited. */
async function goneOwner(self: RoutineOwner): Promise<RoutineOwner> {
  const exited = Bun.spawn([process.execPath, "--eval", ""]);
  await exited.exited;
  return { ...self, instance: "gone", pid: exited.pid, started: "Thu Jan  1 00:00:00 2026" };
}

async function until(done: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("condition timeout");
    await Bun.sleep(5);
  }
}

const reviewed = (paths: LearningPaths) => {
  const state = new Database(paths.state, { readonly: true });
  try {
    return {
      reviewed: state.query("SELECT source_ref FROM reviewed").values().flat(),
      intents: state.query("SELECT source_ref, skill FROM skill_writes ORDER BY 1").values(),
    };
  } finally {
    state.close();
  }
};

/** A separate daemon process; each stdout line is one JSON report. */
function daemon(
  h: Pick<Harness, "paths">,
  mode: "run" | "recover" | "reconcile",
  env: Record<string, string> = {},
) {
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "learning-executor-process.ts"), mode],
    {
      cwd: import.meta.dir,
      env: { PATH: process.env.PATH, LEARNING_PATHS: JSON.stringify(h.paths), ...env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  cleanups.push(() => child.kill("SIGKILL"));
  const lines = (async function* () {
    let buffer = "";
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        yield JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
        buffer = buffer.slice(newline + 1);
      }
    }
  })();
  return {
    child,
    /** Lets a start held by `LEARNING_HOLD_START`, or a run held by `LEARNING_HOLD_RUN`, go on. */
    release() {
      child.stdin.write("release\n");
      child.stdin.flush();
    },
    async next() {
      const line = await lines.next();
      if (line.done)
        throw new Error(`The daemon exited: ${await new Response(child.stderr).text()}`);
      return line.value;
    },
  };
}

async function scriptedReview(
  turns: Parameters<typeof reviewProvider>[0],
  tandems?: RoutineTandems,
) {
  const provider = reviewProvider(turns);
  cleanups.push(provider.stop);
  const h = await scheduledReview(provider.baseUrl, 1, tandems);
  return { h, requests: provider.requests };
}

async function review(turns: Parameters<typeof reviewProvider>[0]) {
  const { h, requests } = await scriptedReview(turns);
  const { manager, executor } = learningParts(h.ledger, h.paths, currentOwner());
  cleanups.push(() => manager.close());
  const runner = h.ledger.reminders.routineRunner({ learning: executor });
  cleanups.push(() => runner.stop());
  runner.drain();
  await until(() => ["completed", "failed"].includes(h.execution().state));
  const records = h.ledger.routineTranscripts.records(h.runId);
  const results = records.filter(
    (r) => r.kind === "message" && JSON.parse(r.payload).message.role === "toolResult",
  );
  return { h, requests, receipt: brainRunReceipt(records), results };
}

const UNSERVED = "The learning review could not read its evidence";

/**
 * A scripted review whose evidence read is blocked by a real filesystem error: an earlier run's
 * write for the seeded record waits on a skill directory that cannot be read. With `heal`, the
 * directory is readable again from that tool call on. With `published`, the earlier write holds
 * the skill, so recovery settles the record and the queue is empty; otherwise the record is served.
 */
async function blockedReview(
  turns: Parameters<typeof reviewProvider>[0],
  { published = false, heal }: { published?: boolean; heal?: number } = {},
) {
  const { h, requests } = await scriptedReview(turns);
  const skill = join(h.paths.workspace, ".agents/skills/retry-playback");
  mkdirSync(skill, { recursive: true });
  const content = learnedSkill("Retry.");
  if (published) writeFileSync(join(skill, "SKILL.md"), content);
  mkdirSync(dirname(h.paths.state), { recursive: true });
  const state = openHistory(h.paths.ledger, h.paths.state);
  state
    .query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)")
    .run(h.sourceRef, h.paths.workspace, sha256(content));
  state.close();
  chmodSync(skill, 0o000);
  cleanups.push(() => chmodSync(skill, 0o700));
  let calls = 0;
  const { manager, executor } = learningParts(h.ledger, h.paths, currentOwner(), {
    beforeTool: async () => {
      if (++calls === heal) chmodSync(skill, 0o700);
    },
  });
  cleanups.push(() => manager.close());
  const runner = h.ledger.reminders.routineRunner({ learning: executor });
  cleanups.push(() => runner.stop());
  runner.drain();
  await until(() => ["completed", "failed"].includes(h.execution().state));
  const records = h.ledger.routineTranscripts.records(h.runId);
  const outputs = records
    .filter((r) => r.kind === "message" && JSON.parse(r.payload).message.role === "toolResult")
    .map((r) => JSON.stringify(JSON.parse(r.payload).message.content));
  return { h, requests, receipt: brainRunReceipt(records), outputs, executor };
}

describe("a review that could not read its evidence", () => {
  const next = { name: "learning_next_evidence" };

  test("fails live and in its recorded receipt when the model then finishes", async () => {
    const { h, requests, receipt, outputs, executor } = await blockedReview([
      { calls: [next] },
      { text: "Nothing to learn." },
    ]);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toContain("The tool failed");
    expect(h.execution()).toMatchObject({ state: "failed", error: UNSERVED });
    expect(receipt.terminal).toEqual({ kind: "failed", message: UNSERVED });
    // After a restart, the recorded receipt gives the same outcome.
    const claim = h.ledger.database
      .query<Parameters<typeof executor.reconcile>[0], []>(
        "SELECT run_id AS runId FROM routine_executions",
      )
      .get()!;
    expect(await executor.reconcile(claim, null, null)).toEqual({
      status: "failed",
      error: UNSERVED,
    });
    // Nothing was sent again, and the record and its write stay pending.
    expect(requests).toHaveLength(2);
    expect(reviewed(h.paths)).toEqual({
      reviewed: [],
      intents: [[h.sourceRef, "retry-playback"]],
    });
  });

  test.each([
    ["a record", false],
    ["an empty queue", true],
  ])("completes once a retry in the same run reads %s", async (_, published) => {
    const { h, outputs, receipt } = await blockedReview(
      [{ calls: [next] }, { calls: [next] }, { text: "Done." }],
      { published, heal: 2 },
    );
    expect(outputs[0]).toContain("The tool failed");
    expect(outputs[1]).not.toContain("The tool failed");
    expect(outputs[1]).toContain(published ? "empty" : h.sourceRef);
    expect(h.execution()).toMatchObject({ state: "completed", error: null });
    expect(receipt.terminal).toEqual({ kind: "completed" });
  });

  test("stays failed when only a denial, invalid arguments or another tool follow", async () => {
    const { h, outputs, receipt } = await blockedReview([
      { calls: [next] },
      { calls: [{ name: "learning_list_skills" }] },
      { calls: [{ name: "learning_skip_record" }] },
      { calls: [{ name: "learning_write_skill", args: { name: "retry-playback" } }] },
      { text: "Done." },
    ]);
    expect(outputs).toHaveLength(4);
    expect(outputs[0]).toContain("The tool failed");
    expect(outputs[1]).not.toContain("The tool failed");
    expect(h.execution()).toMatchObject({ state: "failed", error: UNSERVED });
    expect(receipt.terminal).toEqual({ kind: "failed", message: UNSERVED });
  });

  test("keeps a provider failure's own outcome", async () => {
    // The script ends after the read, so the provider refuses the run's next request.
    const { h, receipt } = await blockedReview([{ calls: [next] }]);
    const provider = "The brain's provider returned an error";
    expect(h.execution()).toMatchObject({ state: "failed", error: provider });
    expect(receipt.terminal).toEqual({ kind: "failed", message: provider });
  });
});

describe("scheduled review budgets", () => {
  const list = { name: "learning_list_skills" };
  const next = { name: "learning_next_evidence" };
  const write = {
    name: "learning_write_skill",
    args: {
      name: "retry-playback",
      expected: "absent",
      content: learnedSkill("Reselect the speaker."),
    },
  };
  const final = { text: "Review complete" };

  test("repeated lists stop at the crossing response, before another tool or request", async () => {
    const turn = {
      calls: [list],
      usage: { input_tokens: 25_000, output_tokens: 500, total_tokens: 25_500 },
    };
    const { h, requests, receipt, results } = await review([
      ...Array.from({ length: 16 }, () => turn),
      final,
    ]);
    expect(requests).toHaveLength(7);
    expect(requests[0]!.model).toBe("gpt-6.1-terra");
    expect(requests.map((r) => r.max_output_tokens)).toEqual([
      128000, 128000, 109000, 83500, 58000, 32500, 7000,
    ]);
    expect(results).toHaveLength(6);
    expect(receipt.terminal).toEqual({ kind: "failed", message: "Routine token budget exhausted" });
    expect(h.execution()).toMatchObject({ state: "failed", error: receipt.terminal!.message });
  });

  test("invalid, unknown and denied attempts count before a mixed batch can publish its first write", async () => {
    const { h, requests, receipt, results } = await review([
      {
        calls: [
          { name: "unknown" },
          { name: "learning_read_skill" },
          write,
          list,
          list,
          list,
          list,
        ],
      },
      { calls: [next], text: "Working" },
      { calls: [write, list] },
      final,
    ]);
    expect(requests).toHaveLength(3);
    expect(results).toHaveLength(8);
    expect(receipt.terminal).toEqual({ kind: "failed", message: "Routine tool budget exhausted" });
    expect(reviewed(h.paths)).toEqual({ reviewed: [], intents: [] });
    expect((await readSkill(h.paths.workspace, write.args.name)).sha256).toBeNull();
  });

  test("the ninth call can verify a write and the tenth request can finish exactly at the token limit", async () => {
    const { h, requests, receipt, results } = await review([
      { calls: [next] },
      ...Array.from({ length: 6 }, () => ({ calls: [list] })),
      { calls: [write] },
      { calls: [{ name: "learning_read_skill", args: { name: write.args.name } }] },
      {
        ...final,
        usage: {
          input_tokens: 159_765,
          input_tokens_details: { cached_tokens: 150_000, cache_write_tokens: 9_765 },
          output_tokens: 100,
          output_tokens_details: { reasoning_tokens: 95 },
        },
      },
    ]);
    expect(requests).toHaveLength(10);
    expect(results).toHaveLength(9);
    expect(results[8]!.payload).toContain(sha256(write.args.content));
    expect(receipt.terminal).toEqual({ kind: "completed" });
    expect(reviewed(h.paths)).toEqual({ reviewed: [h.sourceRef], intents: [] });
  });

  test.each([
    ["missing", null],
    ["zero", { input_tokens: 0, output_tokens: 0, total_tokens: 0 }],
    [
      "inconsistent reasoning",
      { input_tokens: 10, output_tokens: 0, output_tokens_details: { reasoning_tokens: 200_000 } },
    ],
  ] as const)("%s usage cannot dispatch a tool, even after earlier text", async (_, usage) => {
    const { h, requests, receipt, results } = await review([
      { calls: [next], text: "Working" },
      { calls: [write], usage },
      final,
    ]);
    expect(receipt.terminal).toEqual({
      kind: "failed",
      message: "Routine token usage unavailable",
    });
    expect(requests).toHaveLength(2);
    expect(results).toHaveLength(1);
    expect(reviewed(h.paths)).toEqual({ reviewed: [], intents: [] });
  });

  test("cancelling as a tool result commits sends no follow-up and preserves its acknowledgement", async () => {
    const { h, requests } = await scriptedReview([{ calls: [next] }, { calls: [write] }, final]);
    const { manager, executor } = learningParts(h.ledger, h.paths, currentOwner());
    cleanups.push(() => manager.close());
    const store = h.ledger.routineTranscripts.transcripts;
    const commit = store.commit;
    store.commit = (id, record) => {
      commit(id, record);
      if (record.kind === "message" && JSON.parse(record.payload).message.toolName === write.name)
        void manager.close();
    };
    const runner = h.ledger.reminders.routineRunner({ learning: executor });
    cleanups.push(() => runner.stop());
    runner.drain();
    await until(() => ["completed", "failed"].includes(h.execution().state));
    expect(brainRunReceipt(h.ledger.routineTranscripts.records(h.runId)).terminal).toEqual({
      kind: "cancelled",
    });
    expect(requests).toHaveLength(2);
    expect(reviewed(h.paths)).toEqual({ reviewed: [h.sourceRef], intents: [] });
  });

  test("recovery settles a budget failure after an acknowledged write without replay", async () => {
    const { h, requests } = await scriptedReview(
      [{ calls: [next] }, { calls: [write] }, { ...final, usage: { total_tokens: 159_971 } }],
      configured,
    );
    // Hold the owner between its durable Brain terminal and the runner's settlement.
    h.ledger.database
      .exec(`CREATE TRIGGER hold_settlement BEFORE UPDATE OF state ON routine_executions
      WHEN NEW.state IN ('failed','completed') BEGIN SELECT RAISE(ABORT, 'held'); END`);
    const owner = daemon(h, "run");
    const receipt = () => brainRunReceipt(h.ledger.routineTranscripts.records(h.runId));
    await until(() => !!receipt().terminal);
    owner.child.kill("SIGKILL");
    await owner.child.exited;
    expect(h.execution().state).toBe("running");
    expect(receipt().terminal).toEqual({
      kind: "failed",
      message: "Routine token budget exhausted",
    });
    h.ledger.database.exec("DROP TRIGGER hold_settlement");
    // A once-supported pin must not be resolved anew just to recover the receipt.
    h.ledger.database.exec(
      "UPDATE routine_executions SET action_json=json_set(action_json,'$.tandem.model','retired')",
    );
    for (let i = 0; i < 2; i++) {
      const peer = daemon(h, "recover");
      expect(await peer.next()).toMatchObject({ state: "failed", pausedBy: null });
      expect(await peer.child.exited).toBe(0);
    }
    expect(h.execution().error).toBe("Routine token budget exhausted");
    expect(requests.map((request) => request.model)).toEqual(Array(3).fill(reviewTandem.model));
    expect(reviewed(h.paths)).toEqual({ reviewed: [h.sourceRef], intents: [] });
    expect(requests).toHaveLength(3);
  }, 20_000);
});

describe("scheduled learning runs", () => {
  test.each([false, true])(
    "startup keeps an earlier claim (pinned: %j) and routes the next catch-up",
    async (pinned) => {
      const h = await harness(pinned ? configured : undefined);
      const { executor } = inProcess(h, NEXT);
      const start = () =>
        createControlService({
          ledger: h.ledger,
          authenticate: () => true,
          routineExecutors: { learning: executor },
          routineTandems: new Map([["learning", { ...reviewTandem, effort: "low" }]]),
        });
      const first = start();
      try {
        await until(() => h.execution().state === "completed");
      } finally {
        await first.close();
      }

      // Let the same schedule miss one more occurrence while the daemon is stopped.
      h.ledger.database.query("UPDATE routines SET next_due_at = ?").run(Date.now() - 60_000);
      const second = start();
      cleanups.push(() => second.close());
      const completed = h.ledger.database.query(
        "SELECT run_id FROM routine_executions WHERE state = 'completed'",
      );
      await until(() => completed.all().length === 2);
      const old = pinned ? [reviewTandem.model, "high"] : ["gpt-6.1-terra", "none"];
      const next = [reviewTandem.model, "low"];
      expect(
        h.fixture.requests.map(({ model, reasoningEffort }) => [model, reasoningEffort]),
      ).toEqual([old, old, next, next]);
    },
    30_000,
  );

  test.each([
    null,
    { provider: "openai-codex", model: "unsupported", effort: "low" },
    { provider: "openai-codex", model: "gpt-6.1-terra", effort: "wrong" },
    { provider: "anthropic", model: "gpt-6.1-terra", effort: "high" },
  ])("an invalid claimed tandem %j fails before admission without fallback", async (tandem) => {
    const h = await harness();
    h.ledger.database
      .query("UPDATE routine_executions SET action_json=json_set(action_json,'$.tandem',json(?))")
      .run(JSON.stringify(tandem));
    const { executor } = inProcess(h, NEXT);
    const runner = h.ledger.reminders.routineRunner({ learning: executor });
    cleanups.push(() => runner.stop());
    runner.drain();
    await until(() => ["failed", "completed"].includes(h.execution().state));
    expect(h.execution()).toEqual({
      state: "failed",
      ref: null,
      error: "Invalid or unsupported claimed learning tandem",
    });
    expect(h.ledger.routineTranscripts.records(h.runId)).toEqual([]);
    expect(h.fixture.requests).toHaveLength(0);
  });

  test("a routine cannot read reminders through the foreground tool name", async () => {
    const h = await harness();
    const now = Date.now();
    h.ledger.reminders.create(
      {
        title: "Synthetic foreground-only reminder",
        dueAt: new Date(now + 3_600_000).toISOString(),
      },
      now,
    );
    const reads = spyOn(h.ledger.reminders, "foregroundList");
    const { executor, offered } = inProcess(h, "call:list_reminders {}");
    const runner = h.ledger.reminders.routineRunner({ learning: executor });
    cleanups.push(() => runner.stop());
    runner.drain();
    await until(() => h.execution().state === "completed");

    expect(h.fixture.requests[0]!.tools).not.toContain("list_reminders");
    const [output] = h.fixture.requests[1]!.toolOutputs;
    expect(output).toBe("The tool failed");
    expect(output).not.toContain("Synthetic foreground-only reminder");
    expect(
      await offered[0]!.invoke("list_reminders", {}, { toolCallId: "forged-routine-tool" }),
    ).toMatchObject({ kind: "denied" });
    expect(reads).not.toHaveBeenCalled();
  });

  test("a routine run cannot propose a watch removal or a draft, while its own read still works", async () => {
    const h = await harness();
    const watchRules = new WatchRulesBroker({ store: new WatchRuleStore(h.ledger.database) });
    const rule = watchRules.addRule({ name: "Disposable fixture watch", action: "badge" });
    const effect = `call:remove_watch_rule ${JSON.stringify({ ruleId: rule.id })}`;
    // The run cannot settle until `release`: its outcome is read from its event stream, which
    // this test holds, so the binding is certainly live while it is probed.
    const release = Promise.withResolvers<void>();
    const dispatched = Promise.withResolvers<OperatorToolBinding>();
    const { executor, manager } = learningParts(h.ledger, h.paths, currentOwner(), {
      prompt: effect,
      onOperator(operator) {
        const dispatch = operator.dispatch.bind(operator);
        const events = operator.events.bind(operator);
        operator.dispatch = (action, options) => {
          if (options?.tools) dispatched.resolve(options.tools);
          return dispatch(action, options);
        };
        operator.events = async (...args) => {
          const stream = await events(...args);
          return (async function* () {
            await release.promise;
            yield* stream;
          })();
        };
      },
    });
    cleanups.push(() => manager.close());
    const runner = h.ledger.reminders.routineRunner({ learning: executor });
    cleanups.push(() => runner.stop());
    runner.drain();

    // While the run is live, its binding still serves the routine's own read (the control)...
    const tools = await dispatched.promise;
    const read = await tools.invoke("learning_next_evidence", {}, { toolCallId: "control" });
    expect(JSON.stringify(read)).toContain(h.sourceRef);
    // ...but refuses the foreground effect tools by name.
    const draft = { recipient: "Fixture", channel: "fixture", body: "Inert fixture body" };
    for (const [name, args] of [
      ["remove_watch_rule", { ruleId: rule.id }],
      ["draft_message", draft],
    ] as const) {
      expect(await tools.invoke(name, args, { toolCallId: `forged-${name}` })).toEqual({
        kind: "denied",
        reason: `Unknown learning tool ${name}`,
      });
    }
    expect(h.execution().state).toBe("running");
    release.resolve();
    await until(() => h.execution().state === "completed");

    expect(tools.tools.map(({ name }) => name)).not.toContain("remove_watch_rule");
    expect(h.fixture.requests[0]!.tools).not.toContain("remove_watch_rule");
    expect(h.fixture.requests[0]!.tools).not.toContain("draft_message");
    expect(h.fixture.requests[1]!.toolOutputs).toEqual(["The tool failed"]);
    expect(watchRules.listRules()).toEqual([rule]);
    for (const table of ["daemon_tool_approvals", "daemon_drafts"]) {
      expect(h.ledger.database.query(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
  });

  test("a run reads real evidence only once it is recorded running, and its tools end with it", async () => {
    const h = await harness();
    const owner = currentOwner();
    const { executor, offered } = inProcess(h, NEXT, owner);
    const start = slowStart(executor);
    const runner = h.ledger.reminders.routineRunner({ learning: start.held }, { owner });
    cleanups.push(() => runner.stop());
    runner.drain();

    await start.ready;
    expect(h.execution()).toMatchObject({ state: "starting", ref: null });
    const peer = daemon(h, "reconcile");
    expect(await peer.next()).toMatchObject({ state: "starting", notices: 0 });
    expect(await peer.child.exited).toBe(0);
    expect(offered).toHaveLength(0);
    expect(h.fixture.requests).toHaveLength(0);

    start.release();
    await until(() => h.execution().state === "completed");
    expect(h.fixture.requests[0]!.tools).toContain("learning_next_evidence");
    expect(h.execution()).toMatchObject({ ref: routineThreadId(h.runId) });
    const [output] = h.fixture.requests[1]!.toolOutputs;
    expect(output).toContain('source="learning"');
    expect(output).toContain(h.sourceRef);
    expect(output).toContain("Resume playback on the kitchen speaker");

    // The run's transcript is its own; no session transcript was written.
    expect(h.ledger.routineTranscripts.records(h.runId).length).toBeGreaterThan(0);
    expect(
      h.ledger.database.query("SELECT count(*) AS n FROM brain_transcript_entries").get(),
    ).toEqual({ n: 0 });

    // Once the run has ended, its tools answer nothing.
    expect(await offered[0]!.invoke("learning_next_evidence", {}, { toolCallId: "late" })).toEqual({
      kind: "denied",
      reason: "The learning run is not active",
    });
    expect(h.fixture.requests).toHaveLength(2);
  });

  test("a start answering after the stop grace never dispatches", async () => {
    const h = await harness();
    const { executor, offered } = inProcess(h, NEXT);
    const start = slowStart(executor);
    const runner = h.ledger.reminders.routineRunner({ learning: start.held }, { stopGraceMs: 0 });
    runner.drain();
    const { settled } = await start.ready;
    // Stopping past its grace, the runner records nothing more for this start.
    await runner.stop();
    start.release();
    expect(await settled).toMatchObject({ status: "failed" });
    expect(offered).toHaveLength(0);
    expect(h.fixture.requests).toHaveLength(0);
    expect(h.execution()).toMatchObject({ state: "starting", ref: null });
    // The review state was never even opened.
    expect(existsSync(h.paths.state)).toBe(false);
  });

  test.each(["owner", "restart"])(
    "a failed running write sends nothing and reconciles as failed (%s)",
    async (recovery) => {
      const h = await harness();
      const owner = currentOwner();
      const { executor, offered } = inProcess(h, NEXT, owner);
      const errors: unknown[] = [];
      const runner = h.ledger.reminders.routineRunner(
        { learning: executor },
        { owner, onError: (error) => errors.push(error) },
      );
      cleanups.push(() => runner.stop());
      h.ledger.database
        .exec(`CREATE TEMP TRIGGER deny_running BEFORE UPDATE OF state ON routine_executions
        WHEN NEW.state = 'running' BEGIN SELECT RAISE(ABORT, 'running write failed'); END`);
      runner.drain();
      await until(() => errors.length > 0);
      h.ledger.database.exec("DROP TRIGGER deny_running");
      expect(String(errors[0])).toContain("running write failed");
      expect(offered).toHaveLength(0);
      expect(brainRunReceipt(h.ledger.routineTranscripts.records(h.runId))).toEqual({
        admitted: [],
        open: false,
      });

      // Another daemon cannot infer denial while the reserving process is still alive.
      const peer = daemon(h, "recover");
      expect(await peer.next()).toMatchObject({ state: "starting", pausedBy: null, notices: 0 });
      expect(await peer.child.exited).toBe(0);
      if (recovery === "restart") {
        await runner.stop();
        h.ledger.database
          .query("UPDATE routine_executions SET owner = ? WHERE run_id = ?")
          .run(JSON.stringify(await goneOwner(owner)), h.runId);
        const restarted = daemon(h, "recover");
        expect(await restarted.next()).toMatchObject({ state: "failed", notices: 0 });
        expect(await restarted.child.exited).toBe(0);
      } else {
        // Even without the local system message, the original owner can settle a denied start.
        h.ledger.database.exec("DELETE FROM routine_transcript_entries");
        await runner.reconcile();
        runner.drain();
      }
      expect(h.execution()).toMatchObject({ state: "failed", ref: null });
      expect(h.fixture.requests).toHaveLength(0);
      expect(existsSync(h.paths.state)).toBe(false);
    },
    20_000,
  );

  test("an admission signal without the matching durable ref cannot dispatch", async () => {
    const h = await harness();
    const { executor, offered } = inProcess(h, NEXT);
    const [claim] = h.ledger.reminders.routineRunner({}).executions();
    h.ledger.database.exec("UPDATE routine_executions SET state = 'running', ref = 'another'");
    const started = await executor.start(claim!, { admitted: Promise.resolve(true) });
    expect(await started.settled).toMatchObject({ status: "failed" });
    expect(offered).toHaveLength(0);
    expect(h.fixture.requests).toHaveLength(0);
    expect(brainRunReceipt(h.ledger.routineTranscripts.records(h.runId))).toEqual({
      admitted: [],
      open: false,
    });
  });

  test("death after recording running but before dispatch recovers without a send", async () => {
    const h = await harness();
    const ref = routineThreadId(h.runId);
    h.ledger.database
      .query("UPDATE routine_executions SET state = 'running', owner = ?, ref = ?")
      .run(JSON.stringify(await goneOwner(currentOwner())), ref);
    for (const mode of ["recover", "reconcile"] as const) {
      const peer = daemon(h, mode);
      expect(await peer.next()).toMatchObject({ state: "failed", pausedBy: null, notices: 0 });
      expect(await peer.child.exited).toBe(0);
    }
    expect(h.execution()).toMatchObject({
      ref,
      error: "The learning run stopped before it was admitted",
    });
    expect(h.fixture.requests).toHaveLength(0);
  });

  test.each(["rejected", "indeterminate", "throw"] as const)(
    "a %s dispatch preserves refusal or uncertain-start attention without redispatch",
    async (kind) => {
      const h = await harness();
      const owner = currentOwner();
      let attempts = 0;
      const { executor, manager } = learningParts(h.ledger, h.paths, owner, {
        onOperator(operator) {
          operator.dispatch = async ({ commandId }) => {
            attempts++;
            if (kind === "throw") throw new Error("lost dispatch");
            return { kind, commandId, reason: "dispatch response" };
          };
        },
      });
      cleanups.push(() => manager.close());
      const runner = h.ledger.reminders.routineRunner({ learning: executor }, { owner });
      cleanups.push(() => runner.stop());
      runner.drain();
      const state = kind === "rejected" ? "failed" : "indeterminate";
      const notices = kind === "rejected" ? 0 : 1;
      await until(() => h.execution().state === state);
      expect(h.execution().ref).toBe(routineThreadId(h.runId));
      const peer = daemon(h, "recover");
      expect(await peer.next()).toMatchObject({ state, notices });
      expect(await peer.child.exited).toBe(0);
      // Only the owner knows it has finished. No admission receipt means no request was sent.
      await runner.reconcile();
      runner.drain();
      expect(h.execution().state).toBe("failed");
      expect(h.ledger.reminders.unacknowledged()).toHaveLength(notices);
      expect(h.pausedBy()).toBe(notices ? h.runId : null);
      expect(attempts).toBe(1);
      expect(h.fixture.requests).toHaveLength(0);
    },
  );

  test("a live run whose record no longer says it is running is denied its tools", async () => {
    const h = await harness();
    // A long answer keeps the run going while its tools are called.
    const { executor, offered } = inProcess(h, "x".repeat(400));
    h.fixture.pace(20);
    const routines = h.ledger.reminders.routineRunner({ learning: executor });
    cleanups.push(() => routines.stop());
    routines.drain();
    await until(() => h.execution().state === "running");
    const [tools] = offered;
    const call = { toolCallId: "direct" };
    expect(await tools!.invoke("learning_next_evidence", {}, call)).toMatchObject({
      kind: "untrusted",
      data: { sourceRef: h.sourceRef },
    });
    // A peer settled it meanwhile: the run may still be going, but nothing more is read.
    h.ledger.database.exec("UPDATE routine_executions SET state = 'indeterminate'");
    expect(await tools!.invoke("learning_list_skills", {}, call)).toEqual({
      kind: "denied",
      reason: "The learning run is no longer active",
    });
  });

  test("recovery settles only from a terminal receipt or an owner known to be gone", async () => {
    const h = await harness();
    const self = currentOwner();
    const { executor } = learningParts(h.ledger, h.paths, self);
    const gone = await goneOwner(self);
    const claim = { runId: h.runId } as Parameters<RoutineExecutor["reconcile"]>[0];

    // Owners whose death cannot be verified here: none, another host's, a live peer, a process
    // this user cannot signal, and a live process with no recorded start.
    expect(ownerLost(null, self)).toBe(false);
    expect(ownerLost({ ...gone, host: "another-host" }, self)).toBe(false);
    expect(ownerLost({ ...self, instance: "peer" }, self)).toBe(false);
    expect(ownerLost({ ...self, instance: "peer", started: "" }, self)).toBe(false);

    const reused = { ...self, instance: "peer", started: gone.started };
    const probe = spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
    });
    try {
      expect(ownerLost(reused, self)).toBe(false);
      expect(probe).toHaveBeenCalledWith(self.pid, 0);
    } finally {
      probe.mockRestore();
    }

    // Owners certainly gone: an exited process, this process's own instance, or a reused pid.
    expect(ownerLost(gone, self)).toBe(true);
    expect(ownerLost(self, self)).toBe(true);
    expect(ownerLost(reused, self)).toBe(true);

    expect(await executor.reconcile(claim, null, { ...gone, host: "another-host" })).toEqual({
      status: "unknown",
    });
    expect(await executor.reconcile(claim, null, gone)).toEqual({
      status: "failed",
      error: "The learning run stopped before it was admitted",
    });
  });

  test("a gone owner's records are read again before its run is classified", async () => {
    const h = await harness();
    const self = currentOwner();
    const { executor, manager } = learningParts(h.ledger, h.paths, self, {
      prompt: "Nothing to review today",
    });
    cleanups.push(() => manager.close());
    const runner = h.ledger.reminders.routineRunner({ learning: executor }, { owner: self });
    cleanups.push(() => runner.stop());
    runner.drain();
    await until(() => h.execution().state === "completed");
    const claim = runner.executions()[0]!;
    const records = h.ledger.routineTranscripts.records(h.runId);
    const end = records.findIndex(
      (_, index) => brainRunReceipt(records.slice(0, index + 1)).terminal !== undefined,
    );
    const unfinished = records.slice(0, end);
    expect(brainRunReceipt(unfinished)).toEqual({ admitted: [h.runId], open: true });
    const gone = await goneOwner(self);

    // The owner recorded the rest between the first read and its exit.
    let reads = 0;
    const recovering = (later: () => typeof records, first: () => typeof records = () => []) => {
      reads = 0;
      const parts = learningParts(h.ledger, h.paths, self, {
        transcripts: { records: () => (reads++ === 0 ? first() : later()) },
      });
      cleanups.push(() => parts.manager.close());
      return parts.executor;
    };
    expect(await recovering(() => records).reconcile(claim, null, gone)).toEqual({
      status: "completed",
    });
    expect(await recovering(() => unfinished).reconcile(claim, null, gone)).toEqual({
      status: "interrupted",
      reason: "The learning run stopped before it finished; a skill write may be incomplete",
    });
    expect(await recovering(unreadable).reconcile(claim, null, gone)).toEqual({
      status: "unknown",
    });
    expect(await recovering(() => records, unreadable).reconcile(claim, null, gone)).toEqual({
      status: "unknown",
    });
    expect(reads).toBe(1);
    // A possibly live owner can still be adding records: nothing is concluded from them.
    const live = { ...self, instance: "peer" };
    expect(await recovering(() => records).reconcile(claim, null, live)).toEqual({
      status: "unknown",
    });
    expect(reads).toBe(1);
  });
});

// Tests that spawn a run child allow 50 s: longer than its two 20 s waits plus setup, so a stalled
// child fails with its own diagnostics on stderr instead of being killed by the test timeout first.
describe("scheduled learning runs across processes", () => {
  test("a claim keeps its model and effort when started without the route", async () => {
    const h = await harness(configured);
    const owner = daemon(h, "run", { LEARNING_PROMPT: NEXT });
    expect(await owner.next()).toMatchObject({ event: "starting" });
    expect(await owner.next()).toMatchObject({ event: "running" });
    expect(await owner.next()).toMatchObject({ event: "settled", state: "completed" });
    expect(await owner.child.exited).toBe(0);
    expect(h.fixture.requests).toHaveLength(2);
    for (const request of h.fixture.requests) {
      expect(request).toMatchObject({ model: reviewTandem.model, reasoningEffort: "high" });
      expect(request.tools.toSorted()).toEqual([
        "learning_list_skills",
        "learning_next_evidence",
        "learning_read_skill",
        "learning_skip_record",
        "learning_write_skill",
      ]);
    }
    expect(h.fixture.requests[1]!.toolOutputs[0]).toContain(h.sourceRef);
  }, 50_000);

  test("a peer daemon leaves a live owner's run alone", async () => {
    const h = await harness();
    // The owner's admitted run waits on its first tool call until the peer has reconciled.
    const firstRequest = h.fixture.nextRequest();
    const owner = daemon(h, "run", { LEARNING_PROMPT: NEXT, LEARNING_HOLD_RUN: "1" });
    expect(await owner.next()).toMatchObject({ event: "starting" });
    expect(await owner.next()).toMatchObject({ event: "running", state: "running" });
    // Acceptance can come before the brain's first request lands, so the peer waits for it.
    await firstRequest;

    const peer = daemon(h, "reconcile");
    expect(await peer.next()).toMatchObject({
      event: "reconciled",
      state: "running",
      pausedBy: null,
    });
    expect(await peer.child.exited).toBe(0);
    // The owner was still running its brain run when the peer looked: its tool call is unanswered.
    expect(owner.child.exitCode).toBeNull();
    expect(h.fixture.requests).toHaveLength(1);

    owner.release();
    expect(await owner.next()).toMatchObject({ event: "settled", state: "completed" });
    expect(await owner.child.exited).toBe(0);
    expect(h.fixture.requests[1]!.toolOutputs[0]).toContain(h.sourceRef);
  }, 50_000);

  test("a peer booting while a live owner is still starting leaves its run alone", async () => {
    const h = await harness();
    // The owner's start answers only once the peer has finished recovering beside it.
    const owner = daemon(h, "run", { LEARNING_PROMPT: NEXT, LEARNING_HOLD_START: "1" });
    expect(await owner.next()).toMatchObject({ event: "starting", state: "starting" });

    const peer = daemon(h, "recover");
    // Still starting when the peer recovered: neither paused nor reported as interrupted.
    expect(await peer.next()).toMatchObject({
      event: "recovered",
      state: "starting",
      pausedBy: null,
      notices: 0,
    });
    expect(await peer.child.exited).toBe(0);
    expect(owner.child.exitCode).toBeNull();
    expect(h.fixture.requests).toHaveLength(0);

    owner.release();
    expect(await owner.next()).toMatchObject({ event: "running", state: "running" });
    expect(await owner.next()).toMatchObject({
      event: "settled",
      state: "completed",
      pausedBy: null,
      notices: 0,
    });
    expect(await owner.child.exited).toBe(0);
    expect(h.fixture.requests[1]!.toolOutputs[0]).toContain(h.sourceRef);
  }, 50_000);

  test("a run killed between a skill write and its receipt pauses, and nothing is sent again", async () => {
    const h = await harness();
    const content = learnedSkill("Reselect the speaker before resuming playback.");
    const write = `call:learning_write_skill ${JSON.stringify({ name: "retry-playback", content, expected: "absent" })}`;
    expect((await readSkill(h.paths.workspace, "retry-playback")).sha256).toBeNull();
    const owner = daemon(h, "run", {
      LEARNING_PROMPT: write,
      LEARNING_CRASH_BEFORE_RECEIPT: "retry-playback",
    });
    expect(await owner.child.exited).not.toBe(0);
    expect(owner.child.signalCode).toBe("SIGKILL");

    // The skill was published and its intent recorded; the record was never acknowledged.
    expect(await readSkill(h.paths.workspace, "retry-playback")).toMatchObject({
      learned: true,
      sha256: sha256(content),
    });
    expect(reviewed(h.paths)).toEqual({
      reviewed: [],
      intents: [[h.sourceRef, "retry-playback"]],
    });
    expect(h.execution()).toMatchObject({ state: "running", ref: routineThreadId(h.runId) });
    const sent = h.fixture.requests.length;
    expect(sent).toBe(1);

    // An unrelated write still waiting for its own run.
    const state = new Database(h.paths.state);
    state
      .query("INSERT INTO skill_writes VALUES ('t3:other', ?, 'other-skill', ?)")
      .run(h.paths.workspace, "0".repeat(64));
    state.close();

    // One owner for the restarted daemon's runner and executor, as the daemon shares it.
    const restartedOwner = currentOwner();
    const restarted = learningParts(h.ledger, h.paths, restartedOwner, { prompt: NEXT });
    cleanups.push(() => restarted.manager.close());
    const runner = h.ledger.reminders.routineRunner(
      { learning: restarted.executor },
      { owner: restartedOwner },
    );
    cleanups.push(() => runner.stop());
    await runner.reconcile();
    await runner.reconcile();
    expect(h.execution()).toMatchObject({
      state: "indeterminate",
      error: "The learning run stopped before it finished; a skill write may be incomplete",
    });
    expect(h.pausedBy()).toBe(h.runId);
    expect(h.ledger.reminders.unacknowledged()).toHaveLength(1);
    expect(
      h.ledger.database
        .query("SELECT interrupted_at IS NOT NULL AS marked FROM routine_executions")
        .get(),
    ).toEqual({ marked: 1 });
    // Nothing was re-prompted, rewritten or acknowledged.
    expect(h.fixture.requests).toHaveLength(sent);
    expect(reviewed(h.paths)).toEqual({
      reviewed: [],
      intents: [
        ["t3:other", "other-skill"],
        [h.sourceRef, "retry-playback"],
      ],
    });
    expect((await readSkill(h.paths.workspace, "retry-playback")).sha256).toBe(sha256(content));

    // The user can resume the routine only by acknowledging this exact run; it is closed, not rerun.
    await runner.stop();
    const service = createControlService({ ledger: h.ledger, authenticate: () => true });
    cleanups.push(() => service.close());
    const call = (route: string, body?: object) =>
      fetch(`http://127.0.0.1:${service.server.port}${route}`, {
        ...(body && { method: "POST", body: JSON.stringify(body) }),
        headers: { "content-type": "application/json" },
      });
    const [paused] = (
      (await (await call("/v1/routines/paused")).json()) as {
        routines: Array<{ id: string; revision: number; pausedBy: Record<string, unknown> }>;
      }
    ).routines;
    expect(paused!.pausedBy).toMatchObject({
      runId: h.runId,
      state: "indeterminate",
      error: "The learning run stopped before it finished; a skill write may be incomplete",
      interruptedAt: expect.any(String),
    });
    const enable = `/v1/routines/${paused!.id}/enable`;
    const { revision } = paused!;
    expect((await call(enable, { revision })).status).toBe(409);
    const wrongRun = await call(enable, { revision, acknowledgeRun: crypto.randomUUID() });
    expect(wrongRun.status).toBe(409);
    expect(await wrongRun.json()).toMatchObject({
      error: { message: "The routine was not paused by that run" },
    });
    expect((await call(enable, { revision: revision + 1, acknowledgeRun: h.runId })).status).toBe(
      409,
    );
    expect(h.execution().state).toBe("indeterminate");
    const enabled = await call(enable, { revision, acknowledgeRun: h.runId });
    expect(enabled.status).toBe(200);
    const { routine } = (await enabled.json()) as { routine: { nextDueAt: string } };
    expect(Date.parse(routine.nextDueAt)).toBeGreaterThan(Date.now());
    expect(h.execution()).toMatchObject({
      state: "failed",
      error: "The learning run stopped before it finished; a skill write may be incomplete",
    });
    expect(h.pausedBy()).toBeNull();
    // Closing it sent nothing and touched no skill or write intent.
    expect(h.fixture.requests).toHaveLength(sent);
    expect(reviewed(h.paths).intents).toHaveLength(2);
    expect((await readSkill(h.paths.workspace, "retry-playback")).sha256).toBe(sha256(content));
  }, 50_000);
});
