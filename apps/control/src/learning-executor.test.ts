import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { brainRunReceipt, DEFAULT_SUBAGENT_MAX_TURNS } from "@overseer/brain-operator";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { PROCEDURE_TOOL_NAMES } from "./learning/discovery.ts";
import { type LearnedChanges, readRecentWorkToolName } from "./learning/review.ts";
import { procedureWriting } from "./learning/save-procedure.ts";
import { parseSkillFrontmatter, readSkill } from "./learning/skill.ts";
import { skillUses } from "./learning/skill-uses.ts";
import {
  LEARNING_NOW,
  learningParts,
  reviewProvider,
  scheduleLearning,
  seedWork,
  type LearningPaths,
  type ReviewStep,
  type ReviewTurn,
  goneOwner,
  tandem as reviewTandem,
} from "./learning-executor-fixture.ts";
import { Ledger } from "./ledger.ts";
import { createControlService } from "./service.ts";
import { recordSources } from "./source-labels.ts";
import { WatchRulesBroker } from "./watch-rules.ts";
import { WatchRuleStore } from "./watch-rule-store.ts";
import type { RoutineExecutor, RoutineTandems } from "./routine-runs.ts";
import { currentOwner, ownerLost, routineThreadId } from "./routine-transcripts.ts";
import { until } from "@overseer/test-support";

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.toReversed()) await cleanup();
  cleanups = [];
});

const WORK = "Resume playback on the kitchen speaker";
const NEXT = `call:${readRecentWorkToolName} {"id":"c1","step":1}`;

const configured = new Map([["learning", reviewTandem]]);

async function harness(tandems?: RoutineTandems) {
  const fixture = startCodexSseFixture();
  cleanups.push(() => fixture.stop());
  const baseUrl = fixture.baseUrl;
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
  seedWork(ledger, "c1", WORK);
  const runId = scheduleLearning(ledger, tandems);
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
  return { directory, paths, ledger, runId, execution, pausedBy, fixture };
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

const position = (paths: LearningPaths) => join(dirname(paths.state), "reviewed-until");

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

      seedWork(h.ledger, "c2");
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
    expect(output).toBe("There is no such tool here, so nothing was done.");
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
    const read = await tools.invoke(
      readRecentWorkToolName,
      { id: "c1" },
      { toolCallId: "control" },
    );
    expect(JSON.stringify(read)).toContain(WORK);
    // ...but refuses the foreground effect tools by name.
    const draft = { recipient: "Fixture", channel: "fixture", body: "Inert fixture body" };
    for (const [name, args] of [
      ["remove_watch_rule", { ruleId: rule.id }],
      ["draft_message", draft],
    ] as const) {
      expect(await tools.invoke(name, args, { toolCallId: `forged-${name}` })).toEqual({
        kind: "denied",
        reason: `Unknown tool "${name}".`,
      });
    }
    expect(h.execution().state).toBe("running");
    release.resolve();
    await until(() => h.execution().state === "completed");

    expect(tools.tools.map(({ name }) => name)).not.toContain("remove_watch_rule");
    expect(h.fixture.requests[0]!.tools).not.toContain("remove_watch_rule");
    expect(h.fixture.requests[0]!.tools).not.toContain("draft_message");
    expect(h.fixture.requests[1]!.toolOutputs).toEqual([
      "There is no such tool here, so nothing was done.",
    ]);
    expect(watchRules.listRules()).toEqual([rule]);
    for (const table of ["daemon_tool_approvals", "daemon_drafts"]) {
      expect(h.ledger.database.query(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
  });

  test("a run reads real work only once it is recorded running, and its tools end with it", async () => {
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
    expect(h.fixture.requests[0]!.tools).toContain(readRecentWorkToolName);
    expect(h.execution()).toMatchObject({ ref: routineThreadId(h.runId) });
    const [output] = h.fixture.requests[1]!.toolOutputs;
    expect(output).toContain('source="recent-work"');
    expect(output).toContain(WORK);

    // The run's transcript is its own; no session transcript was written.
    expect(h.ledger.routineTranscripts.records(h.runId).length).toBeGreaterThan(0);
    expect(
      h.ledger.database.query("SELECT count(*) AS n FROM brain_transcript_entries").get(),
    ).toEqual({ n: 0 });

    // Once the run has ended, its tools answer nothing.
    expect(
      await offered[0]!.invoke(readRecentWorkToolName, { id: "c1" }, { toolCallId: "late" }),
    ).toMatchObject({ kind: "denied" });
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
    expect(existsSync(position(h.paths))).toBe(false);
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
      expect(existsSync(position(h.paths))).toBe(false);
    },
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
    "a %s dispatch fails the run without a notice, a pause or a second attempt",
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
      await until(() => h.execution().state === "failed");
      expect(h.execution().ref).toBe(routineThreadId(h.runId));
      const peer = daemon(h, "recover");
      expect(await peer.next()).toMatchObject({ state: "failed", notices: 0 });
      expect(await peer.child.exited).toBe(0);
      await runner.reconcile();
      runner.drain();
      expect(h.ledger.reminders.unacknowledged()).toEqual([]);
      expect(h.pausedBy()).toBeNull();
      expect(attempts).toBe(1);
      expect(h.fixture.requests).toHaveLength(0);
    },
  );

  test("a live run whose record no longer says it is running is denied its tools", async () => {
    const h = await harness();
    const { executor, offered } = inProcess(h, "Done");
    // The run goes on while its tools are called.
    h.fixture.pause();
    const routines = h.ledger.reminders.routineRunner({ learning: executor });
    cleanups.push(() => routines.stop());
    routines.drain();
    await until(() => h.execution().state === "running");
    const [tools] = offered;
    const call = { toolCallId: "direct" };
    expect(await tools!.invoke(readRecentWorkToolName, { id: "c1" }, call)).toMatchObject({
      kind: "untrusted",
      data: { about: WORK },
    });
    // A peer settled it meanwhile: the run may still be going, but nothing more is read.
    h.ledger.database.exec("UPDATE routine_executions SET state = 'indeterminate'");
    for (const name of [readRecentWorkToolName, ...PROCEDURE_TOOL_NAMES])
      expect(await tools!.invoke(name, { id: "c1" }, call)).toMatchObject({ kind: "denied" });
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
        records: () => (reads++ === 0 ? first() : later()),
      });
      cleanups.push(() => parts.manager.close());
      return parts.executor;
    };
    expect(await recovering(() => records).reconcile(claim, null, gone)).toEqual({
      status: "completed",
    });
    expect(await recovering(() => unfinished).reconcile(claim, null, gone)).toEqual({
      status: "failed",
      error: "The learning run stopped before it finished",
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
const steps = "1. Select the speaker again.\n2. Press play.";
const playback = {
  name: "resume-playback",
  title: "resuming playback",
  description: "Resume playback on a speaker.",
  procedure: steps,
};
const reads = { calls: [{ name: readRecentWorkToolName, args: { id: "c1" } }] };
const calls = (name: string, args: object) => ({ calls: [{ name, args }] });
const ended = { text: "I kept how playback is resumed." };

/** The daemon's review with a stand-in for the model that takes these turns, one run each time. */
async function reviews(...turns: ReviewTurn[] | [ReviewStep]) {
  const h = await harness();
  recordSources(h.ledger.database, "voice-1", "task-c1", [{ kind: "mail" }]);
  const [first] = turns;
  const provider = reviewProvider(typeof first === "function" ? first : (turns as ReviewTurn[]));
  cleanups.push(() => provider.stop());
  const told: LearnedChanges[] = [];
  const paths = { ...h.paths, baseUrl: provider.baseUrl };
  const parts = learningParts(h.ledger, paths, currentOwner(), {
    onChanged: (changes) => told.push(changes),
  });
  cleanups.push(() => parts.manager.close());
  const runner = h.ledger.reminders.routineRunner({ learning: parts.executor });
  cleanups.push(() => runner.stop());
  return {
    h,
    told,
    requests: provider.requests,
    skill: async (name: string) => (await readSkill(h.paths.workspace, name)).content,
    async run() {
      runner.drain();
      await until(() => ["completed", "failed"].includes(h.execution().state));
      return h.execution().state;
    },
    /** The review of the next day. */
    async again() {
      const tomorrow = LEARNING_NOW + 24 * 60 * 60_000;
      h.ledger.database.run("DELETE FROM routine_executions");
      h.ledger.reminders.fireDue(tomorrow, tomorrow - 2 * 60 * 60_000);
      return this.run();
    },
  };
}

describe("a review", () => {
  test("keeps what the work taught, tells of it once, and looks at that work no more", async () => {
    const at = await reviews(reads, calls("save_procedure", playback), ended);
    expect(await at.run()).toBe("completed");

    const sent = at.requests.map((request) => JSON.stringify(request));
    expect(sent[0]).toContain(WORK);
    expect(sent[0]).not.toContain("recent-work");
    const content = await at.skill(playback.name);
    expect(content).toContain(steps);
    expect(parseSkillFrontmatter(content!)?.from).toEqual(["mail"]);
    expect(at.told).toEqual([
      { learned: [playback.title], corrected: [], setAside: [], broughtBack: [] },
    ]);

    expect(await at.again()).toBe("completed");
    expect(at.requests).toHaveLength(3);
    expect(at.told).toHaveLength(1);
    const records = at.h.ledger.routineTranscripts.records(
      at.h.ledger.database
        .query<{ id: string }, []>("SELECT run_id AS id FROM routine_executions")
        .get()!.id,
    );
    expect(JSON.stringify(records)).toContain("nothing-new");
  });

  test("knows that what she opened before the counting is unknown", async () => {
    const at = await reviews(ended);
    await procedureWriting(at.h.paths.workspace)
      .bind({ isCurrent: () => true, isWithheld: () => false, known: new Map() })
      .invoke("save_procedure", playback, { toolCallId: "save", sources: [] });

    expect(await at.run()).toBe("completed");
    const asked = JSON.stringify(at.requests[0]);
    expect(asked).toContain(
      "No opening has been counted yet, and what you opened before is unknown",
    );
  });

  test("makes one skill out of two and corrects it, and the other can come back", async () => {
    const other = { ...playback, name: "play-again", title: "playing again" };
    const whole = { ...playback, procedure: `${steps}\n3. Listen.` };
    const at = await reviews(
      reads,
      calls("read_procedure", { name: playback.name }),
      calls("read_procedure", { name: other.name }),
      calls("save_procedure", whole),
      calls("change_procedure", { name: other.name, action: "forget" }),
      ended,
    );
    const writing = procedureWriting(at.h.paths.workspace).bind({
      isCurrent: () => true,
      isWithheld: () => false,
      known: new Map(),
    });
    for (const skill of [playback, other])
      await writing.invoke("save_procedure", skill, { toolCallId: skill.name, sources: [] });

    await skillUses(at.h.paths.workspace).add(other.name, "2027-01-01T08:00:00.000Z");

    expect(await at.run()).toBe("completed");
    // She sees what she has, and how much use it was.
    const asked = JSON.stringify(at.requests[0]);
    expect(asked).toContain(
      "counted since 2027-01-01T08:00:00.000Z. What you opened before then is unknown",
    );
    expect(asked).toMatch(/play-again.+?uses\W+1,/);
    expect(await at.skill(playback.name)).toContain("3. Listen.");
    expect(await at.skill(other.name)).toBeNull();
    expect(at.told).toEqual([
      { learned: [], corrected: [playback.title], setAside: [other.title], broughtBack: [] },
    ]);
    const back = { name: other.name, action: "bring_back" };
    await writing.invoke("change_procedure", back, { toolCallId: "back", sources: [] });
    expect(await at.skill(other.name)).toContain(steps);
  });

  test("that uses up its turns leaves the rest to the next one", async () => {
    let asked = 0;
    const at = await reviews((input) => {
      asked++;
      const isAsked = JSON.stringify(input.at(-1)).includes("Tools are disabled");
      return isAsked || asked > DEFAULT_SUBAGENT_MAX_TURNS ? ended : reads;
    });
    seedWork(at.h.ledger, "c2", "Find the other speaker");
    expect(await at.run()).toBe("completed");
    expect(asked).toBe(DEFAULT_SUBAGENT_MAX_TURNS);

    await at.again();
    const next = JSON.stringify(at.requests[DEFAULT_SUBAGENT_MAX_TURNS]);
    expect(next).toContain("Find the other speaker");
    expect(next).not.toContain(WORK);
  });

  test("leaves a skill alone that was corrected meanwhile, and tells of one it brings back", async () => {
    const other = { ...playback, name: "play-again", title: "playing again" };
    let step = 0;
    const at = await reviews(async () => {
      step++;
      if (step === 1) return calls("read_procedure", { name: playback.name });
      if (step === 2) {
        await save({ ...playback, procedure: "Ask which speaker." });
        return calls("change_procedure", { name: playback.name, action: "forget" });
      }
      return step === 3
        ? calls("change_procedure", { name: other.name, action: "bring_back" })
        : ended;
    });
    const writing = procedureWriting(at.h.paths.workspace).bind({
      isCurrent: () => true,
      isWithheld: () => false,
      known: new Map(),
    });
    const save = (skill: object) =>
      writing.invoke("save_procedure", skill, { toolCallId: "save", sources: [] });
    await save(playback);
    await save(other);
    const forget = { name: other.name, action: "forget" };
    await writing.invoke("change_procedure", forget, { toolCallId: "forget", sources: [] });

    expect(await at.run()).toBe("completed");
    expect(await at.skill(playback.name)).toContain("Ask which speaker.");
    expect(at.told).toEqual([
      { learned: [], corrected: [], setAside: [], broughtBack: [other.title] },
    ]);
  });

  test("that breaks off tells what it wrote, and the next one looks at the same work", async () => {
    // The stand-in answers the third request with an error.
    const at = await reviews(reads, calls("save_procedure", playback));
    expect(await at.run()).toBe("failed");
    expect(at.told).toEqual([
      { learned: [playback.title], corrected: [], setAside: [], broughtBack: [] },
    ]);
    expect(existsSync(position(at.h.paths))).toBe(false);
  });
});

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
      expect(request.tools.toSorted()).toEqual(
        [readRecentWorkToolName, ...PROCEDURE_TOOL_NAMES].toSorted(),
      );
    }
    expect(h.fixture.requests[1]!.toolOutputs[0]).toContain(WORK);
  });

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
    expect(h.fixture.requests[1]!.toolOutputs[0]).toContain(WORK);
  });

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
    expect(h.fixture.requests[1]!.toolOutputs[0]).toContain(WORK);
  });

  test("a run killed between a skill write and its receipt ends, and the routine goes on", async () => {
    const h = await harness();
    const write = `call:save_procedure ${JSON.stringify({
      name: "retry-playback",
      description: "Use when playback fails.",
      title: "retrying playback",
      procedure: "Reselect the speaker before resuming playback.",
    })}`;
    const owner = daemon(h, "run", { LEARNING_PROMPT: write, LEARNING_CRASH_AFTER_SAVE: "1" });
    expect(await owner.child.exited).not.toBe(0);
    expect(owner.child.signalCode).toBe("SIGKILL");

    const saved = await readSkill(h.paths.workspace, "retry-playback");
    expect(saved).toMatchObject({ learned: true });
    expect(h.execution()).toMatchObject({ state: "running", ref: routineThreadId(h.runId) });
    const sent = h.fixture.requests.length;
    expect(sent).toBe(1);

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
      state: "failed",
      error: "The learning run stopped before it finished",
    });
    // The owner hears nothing of it, and the next review looks at the same work.
    expect(h.pausedBy()).toBeNull();
    expect(h.ledger.reminders.unacknowledged()).toEqual([]);
    expect(
      h.ledger.database.query("SELECT paused_at, next_due_at > 0 AS isDue FROM routines").get(),
    ).toEqual({ paused_at: null, isDue: 1 });
    expect(existsSync(position(h.paths))).toBe(false);
    expect(h.fixture.requests).toHaveLength(sent);
    expect(await readSkill(h.paths.workspace, "retry-playback")).toEqual(saved);
  });
});
