import { afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { brainRunReceipt } from "@overseer/brain-operator";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { learnFromPreviousToolName } from "./learning/brain-learning-tools.ts";
import { health, model, nextBrainEvidence, setup, voice } from "./learning/brain-test-fixture.ts";
import { learningRoutineTools } from "./learning/routine-tools.ts";
import { listSkills, withWriteLock } from "./learning/skill.ts";
import { cleanup } from "./learning/test-fixture.ts";
import {
  learningExecutor,
  type LearningExecutorOptions,
  MAX_NIGHTLY_LESSONS,
} from "./learning-executor.ts";
import { seedEvidence, tandem } from "./learning-executor-fixture.ts";
import type { RoutineClaim } from "./routine-runs.ts";
import { routineThreadId } from "./routine-transcripts.ts";

afterEach(cleanup);

// No review here is about its time limit, so none of them comes any closer to it.
let stopwatch: Mock<typeof performance.now>;
beforeEach(() => {
  stopwatch = spyOn(performance, "now").mockReturnValue(performance.now());
});
afterEach(() => stopwatch.mockRestore());

const owner = { host: "fixture", instance: "instance", pid: 1, started: "fixture" };
function fixture() {
  const h = setup();
  const { ledger, paths } = h;
  const { database, routineTranscripts: transcripts } = ledger;
  const controller = new AbortController();
  const calls = { catalog: 0, opened: 0, dispatched: 0 };
  const hooks: {
    open?: () => Promise<void>;
    dispatch?: (tools: OperatorToolBinding) => Promise<void>;
  } = {};
  const options: LearningExecutorOptions = {
    database,
    owner,
    transcripts,
    signal: controller.signal,
    nativePaths: paths,
    model: { instanceId: "unused", model: "unused", options: [] },
    tools: learningRoutineTools(paths),
    brain: {
      async catalog() {
        calls.catalog++;
        return {
          providers: [
            {
              instanceId: tandem.provider,
              displayName: "fixture",
              models: [
                {
                  id: tandem.model,
                  label: "fixture",
                  options: [{ id: "reasoningEffort", values: ["high"] }],
                },
              ],
            },
          ],
        };
      },
      async createRoutine(runId, selection) {
        calls.opened++;
        expect(selection).toEqual({
          instanceId: tandem.provider,
          model: tandem.model,
          options: [{ id: "reasoningEffort", value: "high" }],
        });
        await hooks.open?.();
        const threadId = routineThreadId(runId);
        return {
          target: { threadId, projectId: "fixture", model: selection },
          async dispatch(action, context) {
            calls.dispatched++;
            expect(action).toMatchObject({ kind: "prompt", ingestionPolicy: "exclude" });
            await hooks.dispatch?.(context!.tools!);
            return { kind: "accepted", commandId: runId };
          },
          async reconcile() {
            return undefined;
          },
          async events() {
            return (async function* () {
              yield { kind: "completed" as const, threadId, eventId: "done" };
            })();
          },
        };
      },
      async discard() {},
    },
  };
  const legacy = () => {
    ledger.operatorDriver = "t3";
    const ref = seedEvidence(ledger);
    ledger.operatorDriver = "brain";
    return ref;
  };
  let n = 0;
  // A synthetic already-claimed execution. No routine clock or service runs in these tests.
  function claim(limit = 12) {
    const runId = "review-" + ++n;
    const ref = routineThreadId(runId);
    database
      .query(
        "INSERT INTO routines (routine_id,kind,title,timezone,run_at,created_at) VALUES (?, 'once','fixture','UTC',1,0)",
      )
      .run(runId);
    database
      .query(
        "INSERT INTO routine_runs(run_id,routine_id,occurrence_key,due_at,state,claimed_at) VALUES (?,?,'once',1,'claimed',0)",
      )
      .run(runId, runId);
    database
      .query(`INSERT INTO routine_executions(run_id,routine_id,title,executor,action_json,due_at,state,claimed_at,ref,owner)
      VALUES (?,?,'fixture','learning',?,1,'running',0,?,?)`)
      .run(runId, runId, JSON.stringify({ limit }), ref, JSON.stringify(owner));
    const input: RoutineClaim = {
      runId,
      routineId: runId,
      title: "fixture",
      executor: "learning",
      action: { limit },
      dueAt: "",
      claimedAt: "",
      tandem,
    };
    const records = () => transcripts.records(runId);
    return {
      start: async (admitted = Promise.resolve(true)) =>
        (await learningExecutor(options).start(input, { admitted })).settled,
      reconcile: () => learningExecutor(options).reconcile(input, ref, owner),
      records,
      summary: () => JSON.parse(records().at(-1)!.payload).review,
    };
  }
  return { ...h, controller, calls, hooks, legacy, claim, options };
}

const noModel = { catalog: 0, opened: 0, dispatched: 0 };

test("without native paths the original review still runs but cannot take a Brain source", async () => {
  const h = fixture();
  delete h.options.nativePaths;
  await h.run("Check the model", [voice, model]);
  h.hooks.dispatch = async (tools) => {
    const call = { toolCallId: "read" };
    expect(await tools.invoke("learning_next_evidence", {}, call)).toEqual({ kind: "empty" });
    expect(await tools.invoke("learning_skip_record", {}, call)).toMatchObject({ kind: "denied" });
  };
  expect(await h.claim().start()).toEqual({ status: "completed" });
  expect(h.calls).toEqual({ catalog: 1, opened: 1, dispatched: 1 });
  expect(await nextBrainEvidence(h.db)).not.toBeNull();
});

// A T3 task's wording is the reviewing model's to read; only structure rules it out here.
test.each(["wrong source", "excluded"])("no legacy dispatch for %s", async (change) => {
  const h = fixture();
  const ref = h.legacy();
  const database = h.ledger.database;
  if (change === "wrong source")
    database.query("UPDATE session_events SET event_id='brain:foreign' WHERE event_id=?").run(ref);
  if (change === "excluded")
    database.exec(
      "UPDATE command_receipts SET envelope_json=json_set(envelope_json,'$.ingestionPolicy','exclude') WHERE command_id='c1'",
    );
  const run = h.claim();
  expect(await run.start()).toEqual({ status: "completed" });
  expect(run.summary().reason).toBe("no-eligible");
  expect(h.calls).toEqual(noModel);
});

test("a missing terminal receipt leaves an interrupted run and never repeats a published write", async () => {
  const h = fixture();
  await h.run("Check model", [voice, model]);
  const store = h.ledger.routineTranscripts;
  h.options.transcripts = {
    records: (id) => store.records(id),
    transcripts: {
      load: store.transcripts.load,
      commit(threadId, record) {
        if (record.kind === "event") throw new Error("synthetic storage error");
        store.transcripts.commit(threadId, record);
      },
    },
  };
  const run = h.claim();
  expect(await run.start()).toEqual({
    status: "indeterminate",
    reason: "The learning receipt is unavailable",
  });
  expect(await run.reconcile()).toMatchObject({ status: "interrupted" });
  expect(await run.start()).toMatchObject({ status: "indeterminate" });
  expect(run.records()).toHaveLength(1);
  expect(await nextBrainEvidence(h.db)).toBeNull();
  expect(await listSkills(h.workspace)).toHaveLength(1);
  expect(h.calls).toEqual(noModel);
});

test("a bounded native batch resumes from the checkpoint and never opens a model thread", async () => {
  const h = fixture();
  await h.run("Check the session voice", [voice]);
  await h.run("Check the model and the voice", [voice, model]);
  await h.run("Check the model", [voice, model]);
  const first = h.claim(1);
  expect(await first.start()).toEqual({ status: "completed" });
  expect(first.summary()).toMatchObject({ reason: "record-limit", unchanged: 0, saved: 1 });
  expect(await listSkills(h.workspace)).toHaveLength(1);
  const rest = h.claim();
  expect(await rest.start()).toEqual({ status: "completed" });
  expect(rest.summary()).toEqual({
    reason: "exhausted",
    saved: 0,
    updated: 0,
    unchanged: 1,
    legacyDeferred: false,
  });
  expect(await listSkills(h.workspace)).toHaveLength(1);
  expect(await rest.reconcile()).toEqual({ status: "completed" });
  expect(await rest.start()).toMatchObject({ status: "indeterminate" });
  expect(rest.records()).toHaveLength(2);
  expect(JSON.stringify(rest.records())).not.toContain("synthetic");
  expect(brainRunReceipt(rest.records())).toMatchObject({
    terminal: { kind: "completed" },
    open: false,
  });
  const empty = h.claim();
  expect(await empty.start()).toEqual({ status: "completed" });
  expect(empty.summary().reason).toBe("no-eligible");
  expect(h.calls).toEqual(noModel);
});

test("ineligible history, a learning request and failed reads never trigger a model review", async () => {
  const h = fixture();
  await h.run("Check the model", [model], { excluded: true });
  await h.run("Check the model", [model], { failed: true });
  // A learning request runs the unstamped learning tool, so it is never evidence itself.
  await h.run("Kate, learn that", [learnFromPreviousToolName]);
  const run = h.claim();
  expect(await run.start()).toEqual({ status: "completed" });
  expect(run.summary().reason).toBe("no-eligible");
  expect(h.db.query("SELECT * FROM reviewed").all()).toHaveLength(0);
  expect(h.calls).toEqual(noModel);
});

test("legacy work defers for a native skip, then runs with the claimed tandem and T3-only tools", async () => {
  const h = fixture();
  const ref = h.legacy();
  await h.run("Check the current model", [voice, model]);
  await h.run("Check the model", [voice, model]);
  const first = h.claim();
  expect(await first.start()).toEqual({ status: "completed" });
  expect(first.summary()).toMatchObject({
    reason: "legacy-deferred",
    saved: 1,
    unchanged: 1,
    legacyDeferred: true,
  });
  expect(h.calls).toEqual(noModel);
  const call = { toolCallId: "call" };
  h.hooks.dispatch = async (tools) => {
    await h.run("Check the current model", [voice, model]);
    expect(await tools.invoke("learning_next_evidence", {}, call)).toMatchObject({
      data: { sourceRef: ref },
    });
    expect(await tools.invoke("learning_skip_record", {}, call)).toEqual({ kind: "skipped" });
    expect(await tools.invoke("learning_next_evidence", {}, call)).toEqual({ kind: "empty" });
    expect(await tools.invoke("learning_skip_record", {}, call)).toMatchObject({ kind: "denied" });
  };
  expect(await h.claim().start()).toEqual({ status: "completed" });
  expect(h.calls).toEqual({ catalog: 1, opened: 1, dispatched: 1 });
  expect(await nextBrainEvidence(h.db)).not.toBeNull();
  expect(await h.claim().start()).toEqual({ status: "completed" });
  expect(await listSkills(h.workspace)).toHaveLength(1);
  expect(h.calls.dispatched).toBe(1);
});

test("a routine Brain read alone starts no review and does not hold up legacy work", async () => {
  const h = fixture();
  const task = await h.run("Check the model", [model]);
  const idle = h.claim();
  expect(await idle.start()).toEqual({ status: "completed" });
  expect(idle.summary().reason).toBe("no-eligible");
  expect(h.calls).toEqual(noModel);

  h.legacy();
  expect(await h.claim().start()).toEqual({ status: "completed" });
  expect(h.calls).toEqual({ catalog: 1, opened: 1, dispatched: 1 });
  expect(await nextBrainEvidence(h.db, { dispatchId: task })).not.toBeNull();
  expect(h.db.query("SELECT * FROM reviewed").all()).toEqual([]);
});

test.each(["acknowledged", "native arrived"])(
  "rechecks before a legacy dispatch when work changed (%s)",
  async (change) => {
    const h = fixture();
    const ref = h.legacy();
    h.hooks.open = async () => {
      if (change === "acknowledged") h.db.query("INSERT INTO reviewed VALUES (?)").run(ref);
      else await h.run("Check model", [voice, model]);
    };
    const run = h.claim();
    expect(await run.start()).toEqual({ status: "completed" });
    expect(run.summary().reason).toBe(
      change === "acknowledged" ? "no-eligible" : "native-deferred",
    );
    expect(h.calls).toEqual({ catalog: 1, opened: 1, dispatched: 0 });
  },
);

test("no work starts before admission, without ownership or with a forged limit", async () => {
  const h = fixture();
  await h.run("Check model", [voice, model]);
  const run = h.claim();
  const gate = Promise.withResolvers<boolean>();
  const outcome = run.start(gate.promise);
  await Bun.sleep(5);
  expect(run.records()).toEqual([]);
  gate.resolve(false);
  expect(await outcome).toMatchObject({ status: "failed" });
  expect(await h.claim(13).start()).toMatchObject({ status: "failed" });
  const lost = h.claim();
  h.ledger.database.exec("UPDATE routine_executions SET owner=NULL");
  expect(await lost.start()).toMatchObject({ status: "failed" });
  expect(lost.records()).toEqual([]);
  expect(await nextBrainEvidence(h.db)).not.toBeNull();
  expect(h.calls).toEqual(noModel);
});

test("an unreadable checkpoint fails safely, survives reconciliation and preserves evidence", async () => {
  const h = fixture();
  await h.run("Check model", [voice, model]);
  h.options.nativePaths = { ...h.paths, statePath: h.workspace };
  const run = h.claim();
  const result = await run.start();
  expect(result).toEqual({
    status: "failed",
    error: "The learning review could not read its evidence",
  });
  expect(await run.reconcile()).toMatchObject(result);
  expect(run.summary().reason).toBe("failed");
  expect(JSON.stringify(run.records())).not.toContain(h.workspace);
  expect(await nextBrainEvidence(h.db)).not.toBeNull();
  expect(h.calls).toEqual(noModel);
});

test.each(["cancel", "owner", "deadline", "changed source"])(
  "revalidates %s while a native write waits",
  async (change) => {
    const h = fixture();
    await h.run("Check model", [voice, model]);
    const run = h.claim();
    let outcome!: ReturnType<typeof run.start>;
    const clock = spyOn(performance, "now");
    try {
      await withWriteLock(h.workspace, 0, async () => {
        outcome = run.start();
        const path = join(
          h.workspace,
          ".agents",
          "skills",
          "check-current-model-and-session-voice",
        );
        await until(() => existsSync(path), "the skill to be prepared");
        expect(brainRunReceipt(run.records()).open).toBe(true);
        if (change === "cancel") h.controller.abort();
        if (change === "owner") h.ledger.database.exec("UPDATE routine_executions SET owner=NULL");
        if (change === "deadline") clock.mockReturnValue(Number.MAX_SAFE_INTEGER);
        if (change === "changed source")
          h.ledger.database.exec("DELETE FROM brain_learning_actions");
      });
      const result = await outcome;
      expect(result.status).toBe(change === "owner" ? "indeterminate" : "failed");
      if (change !== "owner") expect(await run.reconcile()).toMatchObject(result);
      expect(h.db.query("SELECT * FROM reviewed").all()).toHaveLength(0);
      if (change === "changed source") expect(run.summary().reason).toBe("invalidated");
      else expect(await nextBrainEvidence(h.db)).not.toBeNull();
      expect(await listSkills(h.workspace)).toHaveLength(0);
      expect(h.calls).toEqual(noModel);
    } finally {
      clock.mockRestore();
    }
  },
);

test("a nightly native run stops at five supported lessons with a clean lesson-cap finish", async () => {
  expect(MAX_NIGHTLY_LESSONS).toBe(5);
  const h = fixture();
  // Single routine reads are passed over; each distinct set of reads and the recheck is a lesson.
  await h.run("Check the session voice", [voice]);
  await h.run("No, I meant the current model", [model]);
  await h.run("Check the current model and the session voice", [model, voice]);
  await h.run("Check daemon health and operator availability.", [health, health], {
    snapshots: [{ status: "connecting" }, { status: "available" }],
  });
  await h.run("Check current model and daemon health", [model, health]);
  await h.run("Check session voice and daemon health", [voice, health]);
  await h.run("Check current model, session voice and daemon health", [model, voice, health]);
  const run = h.claim(12);
  expect(await run.start()).toEqual({ status: "completed" });
  expect(run.summary()).toMatchObject({ reason: "lesson-cap", saved: 5, updated: 0 });
  expect(await listSkills(h.workspace)).toHaveLength(5);
  expect(h.db.query("SELECT COUNT(*) AS n FROM reviewed").get()).toEqual({ n: 5 });
  expect(h.calls).toEqual(noModel);
});

test("scheduled native triage routing to routine skips review without a model write", async () => {
  const h = fixture();
  await h.run("Check current model and daemon health", [model, health]);
  let triageCalls = 0;
  h.options.triage = async (proof) => {
    triageCalls++;
    expect(proof.sourceRef).toBeString();
    return "routine" as const;
  };
  const run = h.claim();
  expect(await run.start()).toEqual({ status: "completed" });
  expect(triageCalls).toBe(1);
  expect(run.summary()).toMatchObject({ reason: "exhausted", unchanged: 1, saved: 0 });
  expect(await listSkills(h.workspace)).toHaveLength(0);
  expect(h.calls).toEqual(noModel);
});
