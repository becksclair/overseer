import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HindsightReceipts, hindsightRetainRequest } from "./hindsight-receipts.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { Ledger } from "./ledger.ts";
import { ReminderNotFoundError } from "./reminders.ts";
import { createControlService } from "./service.ts";
import {
  RoutineNotStartedError,
  type RoutineClaim,
  type RoutineExecutor,
  type RoutineOutcome,
  type RoutineStart,
} from "./routine-runs.ts";
import { settle } from "./runtime-fixture.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function ledgerPath() {
  const directory = await mkdtemp(join(tmpdir(), "overseer-routines-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "ledger.sqlite");
}

const HOUR = 60 * 60_000;
const MADRID = "Europe/Madrid";
/** 09:00 in Madrid (UTC+1 in December) on the given December 2026 day. */
const nineInMadrid = (day: number) => Date.UTC(2026, 11, day, 8);
type Receipt =
  | RoutineOutcome
  | { status: "running" }
  | { status: "unknown" }
  | { status: "interrupted"; reason: string };

/**
 * Stands in for an external system: its receipts outlive any one daemon process, so a reopened
 * ledger can reconcile against them.
 */
class FixtureExecutor implements RoutineExecutor {
  readonly starts: RoutineClaim[] = [];
  /** Each start's admission, with the run's recorded state when it resolved. */
  readonly admissions: Array<Promise<boolean>> = [];
  readonly reconciles: Array<[string, string | null]> = [];
  /** The owner evidence each reconcile was given. */
  readonly owners: unknown[] = [];
  readonly receipts = new Map<string, Receipt>();
  readonly #finish = new Map<string, (outcome: RoutineOutcome) => void>();
  onStart: "run" | "hang" | "fail" | "refuse" = "run";
  /** Runs inside `start`, before it answers, to interleave another daemon. */
  beforeStart?: () => void;
  /** When set, `start` answers only once this resolves. */
  gate?: Promise<void>;

  async start(claim: RoutineClaim, run: RoutineStart) {
    this.starts.push(claim);
    this.admissions.push(run.admitted);
    this.beforeStart?.();
    await this.gate;
    if (this.onStart === "hang") return new Promise<never>(() => {});
    if (this.onStart === "fail") throw new Error("connection reset");
    if (this.onStart === "refuse") throw new RoutineNotStartedError("workspace is not configured");
    const { promise, resolve } = Promise.withResolvers<RoutineOutcome>();
    this.#finish.set(claim.runId, resolve);
    this.receipts.set(claim.runId, { status: "running" });
    return { ref: `ref-${claim.runId}`, settled: promise };
  }

  finish(runId: string, outcome: RoutineOutcome = { status: "completed" }) {
    this.receipts.set(runId, outcome);
    this.#finish.get(runId)?.(outcome);
  }

  reconcile(claim: RoutineClaim, ref: string | null, owner?: unknown) {
    this.reconciles.push([claim.runId, ref]);
    this.owners.push(owner);
    return Promise.resolve(this.receipts.get(claim.runId) ?? { status: "unknown" as const });
  }
}

function learning(ledger: Ledger, now = nineInMadrid(10) - HOUR, cron = "0 9 * * *") {
  return ledger.reminders.createRoutine(
    {
      title: "Daily learning review",
      cron,
      timezone: MADRID,
      action: { executor: "fixture", input: { limit: 12 } },
    },
    now,
  );
}

function runner(ledger: Ledger, executor: RoutineExecutor) {
  const routines = ledger.reminders.routineRunner({ fixture: executor });
  cleanups.push(() => routines.stop());
  return routines;
}

const interruptedAt = (ledger: Ledger, runId: string) =>
  ledger.database
    .query<{ at: number | null }, [string]>(
      "SELECT interrupted_at AS at FROM routine_executions WHERE run_id = ?",
    )
    .get(runId)!.at;

const routineState = (ledger: Ledger, id: string) =>
  ledger.database
    .query<
      { paused_at: number | null; next_due_at: number | null; paused_by_run: string | null },
      [string]
    >("SELECT paused_at, next_due_at, paused_by_run FROM routines WHERE routine_id = ?")
    .get(id)!;

describe("routine runs", () => {
  test("a one-time run that comes due during the last one waits until that is settled", async () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    const { reminders, database } = ledger;
    const schedule = (at: number) =>
      database
        .query(`
          INSERT INTO routines (routine_id, kind, title, timezone, run_at, next_due_at, created_at, action)
          VALUES ('once', 'once', 'Look', 'UTC', ?1, ?1, 0, '{"executor":"fixture","input":null}')
          ON CONFLICT (routine_id) DO UPDATE SET run_at = ?1, next_due_at = ?1
        `)
        .run(at);
    const executor = new FixtureExecutor();
    let settled = 0;
    const routines = reminders.routineRunner(
      { fixture: executor },
      { onSettled: () => void settled++ },
    );
    cleanups.push(() => routines.stop());
    const fire = async (now: number) => {
      reminders.fireDue(now, 0);
      routines.drain();
      await settle();
    };

    schedule(10);
    await fire(10);
    schedule(20);
    await fire(30);
    expect(executor.starts).toHaveLength(1);
    expect(reminders.nextDueAt()).toBeUndefined();
    expect(settled).toBe(0);

    executor.finish(executor.starts[0]!.runId);
    await settle();
    expect(settled).toBe(1);
    expect(reminders.nextDueAt()).toBe(20);
    await fire(30);
    expect(executor.starts.map(({ dueAt }) => Date.parse(dueAt))).toEqual([10, 20]);
  });

  test("a scheduled run reaches its executor once, with what to run pinned at claim", async () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    const id = learning(ledger);
    expect(ledger.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR)).toEqual([]);
    // An edit after the claim cannot change the pending run.
    ledger.database
      .query(
        `UPDATE routines SET title = 'Renamed', action = '{"executor":"other","input":null}'
          WHERE routine_id = ?`,
      )
      .run(id);
    const executor = new FixtureExecutor();
    const routines = runner(ledger, executor);
    routines.recover();
    routines.drain();
    routines.drain();
    await settle();
    expect(executor.starts).toEqual([
      {
        runId: expect.any(String),
        routineId: id,
        title: "Daily learning review",
        executor: "fixture",
        action: { limit: 12 },
        dueAt: new Date(nineInMadrid(10)).toISOString(),
        claimedAt: new Date(nineInMadrid(10)).toISOString(),
      },
    ]);
    const { runId } = executor.starts[0]!;
    expect(routines.executions()).toMatchObject([{ runId, state: "running", ref: `ref-${runId}` }]);
    executor.finish(runId);
    await settle();
    expect(routines.executions()).toMatchObject([{ runId, state: "completed" }]);
    expect(
      ledger.database.query("SELECT state FROM routine_runs WHERE run_id = ?").get(runId),
    ).toEqual({ state: "completed" });
    // Nothing reaches the reminder feed, and the next slot is due tomorrow.
    expect(ledger.reminders.unacknowledged()).toEqual([]);
    expect(ledger.reminders.nextDueAt()).toBe(nineInMadrid(11));
  });

  test("only future claims pick up a new tandem and the schedule input stays unchanged", async () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    learning(ledger);
    const executor = new FixtureExecutor();
    const routines = runner(ledger, executor);
    const a = { provider: "openai-codex", model: "review", effort: "high" };
    const b = { ...a, effort: "low" };
    const routes = new Map([["other", a]]);
    for (const [index, next] of [a, b, undefined].entries()) {
      const now = nineInMadrid(10 + index);
      ledger.reminders.fireDue(now, now - HOUR, routes);
      // Reconfigure before draining. An earlier unpinned claim must stay unpinned too.
      if (next) routes.set("fixture", next);
      else routes.delete("fixture");
      routines.drain();
      await settle();
      const claim = executor.starts[index]!;
      expect(claim.action).toEqual({ limit: 12 });
      expect(claim.tandem).toEqual([undefined, a, b][index]);
      executor.finish(claim.runId);
      await settle();
    }
    expect(ledger.reminders.executorRoutine("fixture")?.action).toEqual({
      executor: "fixture",
      input: { limit: 12 },
    });
  });

  test("two daemons draining the same claim start it once", async () => {
    const path = await ledgerPath();
    const first = new Ledger(path);
    const second = new Ledger(path);
    cleanups.push(() => {
      first.close();
      second.close();
    });
    learning(first);
    learning(first);
    first.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
    const one = new FixtureExecutor();
    const two = new FixtureExecutor();
    const a = runner(first, one);
    const b = runner(second, two);
    // The second daemon drains after the first has read both claims but reserved only one.
    one.beforeStart = () => {
      one.beforeStart = undefined;
      b.drain();
    };
    a.drain();
    b.drain();
    await settle();
    const started = [...one.starts, ...two.starts].map(({ runId }) => runId);
    expect(started).toHaveLength(2);
    expect(new Set(started).size).toBe(2);
    expect(two.starts).toHaveLength(1);
  });

  test("a run claimed but not yet reserved starts once after a restart", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    learning(ledger);
    ledger.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
    ledger.close(); // The daemon stops before its runner reserved the start.

    ledger = new Ledger(path);
    cleanups.push(() => ledger.close());
    const executor = new FixtureExecutor();
    const routines = runner(ledger, executor);
    routines.recover();
    expect(routines.executions()).toMatchObject([{ state: "claimed" }]);
    routines.drain();
    await settle();
    expect(executor.starts).toHaveLength(1);
    expect(executor.reconciles).toEqual([]);
    expect(ledger.reminders.unacknowledged()).toEqual([]);
  });

  test("once a start is reserved, recovery pauses the routine and only reconciles", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    const id = learning(ledger);
    ledger.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
    const lost = new FixtureExecutor();
    lost.onStart = "hang";
    ledger.reminders.routineRunner({ fixture: lost }).drain();
    await settle();
    expect(lost.starts).toHaveLength(1);
    ledger.close(); // Killed with the start reserved and its outcome unknown.

    // The external system kept no receipt: the run may or may not have happened.
    const executor = new FixtureExecutor();
    for (let restart = 0; restart < 2; restart++) {
      ledger = new Ledger(path);
      const routines = ledger.reminders.routineRunner({ fixture: executor });
      routines.recover();
      routines.drain();
      await settle();
      await routines.stop();
      expect(routines.executions()).toMatchObject([
        { state: "indeterminate", error: "Interrupted while starting" },
      ]);
      ledger.close();
    }
    expect(executor.starts).toEqual([]);
    const runId = lost.starts[0]!.runId;
    expect(executor.reconciles).toEqual([
      [runId, null],
      [runId, null],
    ]);

    ledger = new Ledger(path);
    cleanups.push(() => ledger.close());
    // Paused with one item for the user, and the clock moves on without it.
    expect(routineState(ledger, id)).toEqual({
      paused_at: expect.any(Number),
      next_due_at: null,
      paused_by_run: runId,
    });
    const [attention, ...rest] = ledger.reminders.unacknowledged();
    expect(rest).toEqual([]);
    expect(attention).toMatchObject({
      id: runId,
      reminderId: id,
      title: "Daily learning review: paused, its last run may not have finished",
    });
    expect(ledger.reminders.fireDue(nineInMadrid(12), nineInMadrid(10))).toEqual([]);

    // Its receipt turns up: the run settles, and the routine stays paused until enabled.
    executor.receipts.set(runId, { status: "completed" });
    const routines = runner(ledger, executor);
    routines.recover();
    await routines.reconcile();
    expect(routines.executions()).toMatchObject([{ runId, state: "completed" }]);
    expect(executor.starts).toEqual([]);
    expect(ledger.reminders.acknowledge(attention!.id, nineInMadrid(12))).toBe(true);
    expect(ledger.reminders.unacknowledged()).toEqual([]);
    expect(routineState(ledger, id).paused_at).not.toBeNull();
  });

  test("an uncertain start pauses its routine; a certain refusal or a missing executor fails", async () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    const uncertain = learning(ledger);
    const refused = ledger.reminders.createRoutine(
      { title: "Refused", cron: "0 9 * * *", timezone: MADRID, action: { executor: "refuse" } },
      nineInMadrid(10) - HOUR,
    );
    const missing = ledger.reminders.createRoutine(
      { title: "Missing", cron: "0 9 * * *", timezone: MADRID, action: { executor: "missing" } },
      nineInMadrid(10) - HOUR,
    );
    ledger.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
    const failing = new FixtureExecutor();
    failing.onStart = "fail";
    const refusing = new FixtureExecutor();
    refusing.onStart = "refuse";
    const routines = ledger.reminders.routineRunner({ fixture: failing, refuse: refusing });
    cleanups.push(() => routines.stop());
    routines.drain();
    await settle();
    const byRoutine = Object.fromEntries(
      routines.executions().map(({ routineId, state, error }) => [routineId, { state, error }]),
    );
    expect(byRoutine).toEqual({
      [uncertain]: { state: "indeterminate", error: "connection reset" },
      [refused]: { state: "failed", error: "workspace is not configured" },
      [missing]: { state: "failed", error: "No executor named missing" },
    });
    expect(routineState(ledger, uncertain).paused_at).not.toBeNull();
    expect(routineState(ledger, refused)).toEqual({
      paused_at: null,
      next_due_at: nineInMadrid(11),
      paused_by_run: null,
    });
    expect(ledger.reminders.unacknowledged().map(({ reminderId }) => reminderId)).toEqual([
      uncertain,
    ]);
  });

  test("a slot that comes due while a run is open is skipped as an overlap", async () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    const T0 = Date.parse("2026-12-11T09:00:00Z");
    const id = learning(ledger, T0 - 30_000, "* * * * *");
    const executor = new FixtureExecutor();
    const routines = runner(ledger, executor);
    ledger.reminders.fireDue(T0, T0 - HOUR);
    routines.drain();
    await settle();
    ledger.reminders.fireDue(T0 + 60_000, T0 - HOUR);
    routines.drain();
    await settle();
    expect(executor.starts).toHaveLength(1);
    expect(
      ledger.database
        .query(
          "SELECT occurrence_key, state FROM routine_runs WHERE routine_id = ? ORDER BY due_at",
        )
        .all(id),
    ).toEqual([
      { occurrence_key: `slot:${T0}`, state: "claimed" },
      { occurrence_key: `overlap:${T0 + 60_000}`, state: "skipped" },
    ]);
    executor.finish(executor.starts[0]!.runId);
    await settle();
    ledger.reminders.fireDue(T0 + 120_000, T0 - HOUR);
    routines.drain();
    await settle();
    expect(executor.starts).toHaveLength(2);
  });

  test("a run that was running when its daemon stopped settles from its receipt", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    const id = learning(ledger);
    ledger.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
    const executor = new FixtureExecutor();
    ledger.reminders.routineRunner({ fixture: executor }).drain();
    await settle();
    ledger.close();
    const runId = executor.starts[0]!.runId;
    executor.receipts.set(runId, { status: "failed", error: "review found nothing to write" });

    ledger = new Ledger(path);
    cleanups.push(() => ledger.close());
    const routines = runner(ledger, executor);
    routines.recover();
    await settle();
    expect(routines.executions()).toMatchObject([
      { runId, state: "failed", error: "review found nothing to write" },
    ]);
    expect(executor.reconciles).toEqual([[runId, `ref-${runId}`]]);
    expect(executor.starts).toHaveLength(1);
    expect(routineState(ledger, id).paused_at).toBeNull();
  });

  test("stopping does not wait for a long run or a start that never answers", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    const long = learning(ledger);
    const hung = ledger.reminders.createRoutine(
      { title: "Hung", cron: "0 9 * * *", timezone: MADRID, action: { executor: "hung" } },
      nineInMadrid(10) - HOUR,
    );
    ledger.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
    const executor = new FixtureExecutor();
    const hanging = new FixtureExecutor();
    hanging.onStart = "hang";
    const routines = ledger.reminders.routineRunner(
      { fixture: executor, hung: hanging },
      { stopGraceMs: 20 },
    );
    routines.drain();
    await settle();
    await routines.stop();
    // A run that finishes after the stop writes nothing to a closing ledger.
    executor.finish(executor.starts[0]!.runId);
    await settle();
    ledger.close();

    ledger = new Ledger(path);
    cleanups.push(() => ledger.close());
    const next = ledger.reminders.routineRunner({ fixture: executor, hung: new FixtureExecutor() });
    cleanups.push(() => next.stop());
    next.recover();
    await settle();
    const byRoutine = Object.fromEntries(
      next.executions().map(({ routineId, state }) => [routineId, state]),
    );
    expect(byRoutine).toEqual({ [long]: "completed", [hung]: "indeterminate" });
    expect(executor.starts).toHaveLength(1);
  });

  test("a start that answers during the stop grace is still recorded", async () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    const accepted = learning(ledger);
    const refused = ledger.reminders.createRoutine(
      { title: "Refused", cron: "0 9 * * *", timezone: MADRID, action: { executor: "refuse" } },
      nineInMadrid(10) - HOUR,
    );
    ledger.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
    const { promise: answer, resolve } = Promise.withResolvers<void>();
    const executor = new FixtureExecutor();
    const refusing = new FixtureExecutor();
    refusing.onStart = "refuse";
    executor.gate = refusing.gate = answer;
    const routines = ledger.reminders.routineRunner(
      { fixture: executor, refuse: refusing },
      { stopGraceMs: 1_000 },
    );
    routines.drain();
    const stopped = routines.stop();
    resolve();
    await stopped;
    const byRoutine = Object.fromEntries(
      routines.executions().map(({ routineId, state, ref }) => [routineId, { state, ref }]),
    );
    expect(byRoutine).toEqual({
      [accepted]: { state: "running", ref: `ref-${executor.starts[0]!.runId}` },
      [refused]: { state: "failed", ref: undefined },
    });
    expect(ledger.reminders.unacknowledged()).toEqual([]);
  });

  test.each([
    ["unknown", "running", `ref-`],
    ["running", "running", `ref-`],
    ["completed", "completed", undefined],
  ] as const)(
    "a start that answers after a peer's recovery found its receipt %s keeps its ref and outcome",
    async (receipt, settledBeforeFinish, refPrefix) => {
      const path = await ledgerPath();
      const first = new Ledger(path);
      const second = new Ledger(path);
      cleanups.push(() => {
        first.close();
        second.close();
      });
      learning(first);
      first.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
      const { promise: answer, resolve } = Promise.withResolvers<void>();
      const executor = new FixtureExecutor();
      executor.gate = answer;
      runner(first, executor).drain();
      const runId = executor.starts[0]!.runId;
      // A second daemon boots while the first is still waiting on the executor.
      const peer = new FixtureExecutor();
      if (receipt !== "unknown") peer.receipts.set(runId, { status: receipt });
      const recovering = runner(second, peer);
      recovering.recover();
      await settle();
      resolve();
      await settle();
      const [run] = recovering.executions();
      expect(run).toMatchObject({ runId, state: settledBeforeFinish });
      expect(run!.ref).toBe(refPrefix && `${refPrefix}${runId}`);
      executor.finish(runId);
      await settle();
      expect(recovering.executions()).toMatchObject([{ runId, state: "completed" }]);
      expect(peer.starts).toEqual([]);
      // The pause and its one item stay until the user acts.
      expect(second.reminders.unacknowledged()).toHaveLength(1);
    },
  );

  test("a run is admitted only once it is recorded running under its ref", async () => {
    const path = await ledgerPath();
    const ledger = new Ledger(path);
    cleanups.push(() => ledger.close());
    const kinds = ["run", "refuse", "fail", "superseded", "late"] as const;
    for (const kind of kinds)
      ledger.reminders.createRoutine(
        { title: kind, cron: "0 9 * * *", timezone: MADRID, action: { executor: kind } },
        nineInMadrid(10) - HOUR,
      );
    ledger.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
    const executors = Object.fromEntries(kinds.map((kind) => [kind, new FixtureExecutor()]));
    executors.refuse!.onStart = "refuse";
    executors.fail!.onStart = "fail";
    // A peer settles this run while its start is still answering.
    executors.superseded!.beforeStart = () =>
      ledger.database
        .query("UPDATE routine_executions SET state = 'failed' WHERE run_id = ?")
        .run(executors.superseded!.starts[0]!.runId);
    // This start answers only after the stop grace has passed.
    const { promise: late, resolve: answerLate } = Promise.withResolvers<void>();
    executors.late!.gate = late;
    const routines = ledger.reminders.routineRunner(executors, { stopGraceMs: 10 });
    // What the run looked like at the moment its admission resolved.
    const seen = (kind: string) =>
      executors[kind]!.admissions[0]!.then((admitted) => ({
        admitted,
        row: ledger.database
          .query("SELECT state, ref FROM routine_executions WHERE run_id = ?")
          .get(executors[kind]!.starts[0]!.runId),
      }));
    routines.drain();
    const run = seen("run");
    const { runId } = executors.run!.starts[0]!;
    expect(await run).toEqual({ admitted: true, row: { state: "running", ref: `ref-${runId}` } });
    for (const kind of ["refuse", "fail", "superseded"])
      expect((await seen(kind)).admitted).toBe(false);
    await routines.stop();
    answerLate();
    expect(await seen("late")).toEqual({ admitted: false, row: { state: "starting", ref: null } });
  });

  test("a failed running write still observes a late settlement rejection", async () => {
    const ledger = new Ledger(await ledgerPath());
    cleanups.push(() => ledger.close());
    learning(ledger);
    ledger.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
    ledger.database
      .exec(`CREATE TEMP TRIGGER deny_running BEFORE UPDATE OF state ON routine_executions
      WHEN NEW.state = 'running' BEGIN SELECT RAISE(ABORT, 'running write failed'); END`);
    const late = Promise.withResolvers<RoutineOutcome>();
    const admission = Promise.withResolvers<boolean>();
    const errors: unknown[] = [];
    const routines = ledger.reminders.routineRunner(
      {
        fixture: {
          async start(_claim, run) {
            admission.resolve(run.admitted);
            return { ref: "fixture", settled: late.promise };
          },
          async reconcile() {
            return { status: "unknown" };
          },
        },
      },
      { onError: (error) => errors.push(error) },
    );
    cleanups.push(() => routines.stop());
    routines.drain();
    expect(await admission.promise).toBe(false);
    late.reject(new Error("late rejection"));
    await settle();
    expect(errors.map(String)).toEqual([expect.stringContaining("running write failed")]);
    expect(routines.executions()).toMatchObject([{ state: "starting" }]);
  });

  test("an owned start is left to its receipt, and never reconciled by the runner starting it", async () => {
    const path = await ledgerPath();
    const first = new Ledger(path);
    cleanups.push(() => first.close());
    const id = learning(first);
    first.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
    const owner = {
      host: "host-a",
      pid: 4242,
      started: "Thu Dec 10 09:00:00 2026",
      instance: "i-1",
    };
    const executor = new FixtureExecutor();
    const { promise: answer, resolve: answerStart } = Promise.withResolvers<void>();
    executor.gate = answer;
    const routines = first.reminders.routineRunner({ fixture: executor }, { owner });
    cleanups.push(() => routines.stop());
    routines.drain();
    await settle();
    const { runId } = executor.starts[0]!;
    // Whatever its receipt says, the runner still waiting for the start's answer does not ask.
    executor.receipts.set(runId, { status: "failed", error: "Not started yet" });
    await routines.reconcile();
    expect(executor.reconciles).toEqual([]);

    // A daemon booting beside it leaves a possibly live owner's start to the receipt.
    const second = new Ledger(path);
    cleanups.push(() => second.close());
    const peer = new FixtureExecutor();
    const recovering = second.reminders.routineRunner({ fixture: peer });
    recovering.recover();
    await recovering.stop();
    expect(peer.owners).toEqual([owner]);
    expect(recovering.executions()).toMatchObject([{ runId, state: "starting" }]);
    expect(routineState(second, id).paused_at).toBeNull();
    expect(second.reminders.unacknowledged()).toEqual([]);

    answerStart();
    await settle();
    expect(routines.executions()).toMatchObject([{ runId, state: "running", ref: `ref-${runId}` }]);
  });

  test("an owned start whose executor is not registered here is treated as interrupted", async () => {
    const path = await ledgerPath();
    const first = new Ledger(path);
    cleanups.push(() => first.close());
    const id = learning(first);
    first.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
    const owner = {
      host: "host-a",
      pid: 4242,
      started: "Thu Dec 10 09:00:00 2026",
      instance: "i-1",
    };
    const executor = new FixtureExecutor();
    executor.onStart = "hang";
    const routines = first.reminders.routineRunner(
      { fixture: executor },
      { owner, stopGraceMs: 0 },
    );
    routines.drain();
    await routines.stop();

    const second = new Ledger(path);
    cleanups.push(() => second.close());
    const recovering = second.reminders.routineRunner({});
    recovering.recover();
    await recovering.stop();
    expect(recovering.executions()).toMatchObject([
      { state: "indeterminate", error: "Interrupted while starting" },
    ]);
    expect(routineState(second, id).paused_at).not.toBeNull();
  });

  test("a start records its owner, and only an interrupted receipt pauses a running run", async () => {
    const path = await ledgerPath();
    const first = new Ledger(path);
    cleanups.push(() => first.close());
    const id = learning(first);
    first.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
    const owner = {
      host: "host-a",
      pid: 4242,
      started: "Thu Dec 10 09:00:00 2026",
      instance: "i-1",
    };
    const executor = new FixtureExecutor();
    const routines = first.reminders.routineRunner({ fixture: executor }, { owner });
    cleanups.push(() => routines.stop());
    routines.drain();
    await settle();
    const { runId } = executor.starts[0]!;
    expect(
      first.database.query("SELECT owner FROM routine_executions WHERE run_id = ?").get(runId),
    ).toEqual({ owner: JSON.stringify(owner) });
    await routines.stop();

    // A second daemon finds the run open and asks its executor, which sees who started it.
    const second = new Ledger(path);
    cleanups.push(() => second.close());
    const peer = new FixtureExecutor();
    const ticks: number[] = [];
    const recovering = second.reminders.routineRunner(
      { fixture: peer },
      { onReconcile: (now) => ticks.push(now) },
    );
    cleanups.push(() => recovering.stop());
    peer.receipts.set(runId, { status: "unknown" });
    await recovering.reconcile();
    expect(peer.owners).toEqual([owner]);
    expect(ticks).toHaveLength(1);
    // A possibly live owner leaves the run alone.
    expect(recovering.executions()).toMatchObject([{ runId, state: "running" }]);
    expect(routineState(second, id).paused_at).toBeNull();
    expect(second.reminders.unacknowledged()).toEqual([]);
    expect(interruptedAt(second, runId)).toBeNull();

    // A run that certainly stopped without a settled outcome pauses, once, and stays open.
    peer.receipts.set(runId, { status: "interrupted", reason: "The daemon stopped mid-run" });
    await recovering.reconcile();
    await recovering.reconcile();
    expect(recovering.executions()).toMatchObject([
      { runId, state: "indeterminate", error: "The daemon stopped mid-run" },
    ]);
    expect(routineState(second, id)).toMatchObject({ paused_by_run: runId, next_due_at: null });
    expect(second.reminders.unacknowledged()).toHaveLength(1);
    expect(interruptedAt(second, runId)).not.toBeNull();
    expect(peer.starts).toEqual([]);
  });

  test("a run already open as uncertain is marked interrupted once its owner certainly stopped", async () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    learning(ledger);
    ledger.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
    const executor = new FixtureExecutor();
    executor.onStart = "fail";
    const routines = runner(ledger, executor);
    routines.drain();
    await settle();
    const { runId } = executor.starts[0]!;
    expect(routines.executions()).toMatchObject([
      { state: "indeterminate", error: "connection reset" },
    ]);
    expect(interruptedAt(ledger, runId)).toBeNull();

    executor.receipts.set(runId, { status: "interrupted", reason: "The daemon stopped mid-run" });
    await routines.reconcile();
    expect(routines.executions()).toMatchObject([
      { state: "indeterminate", error: "The daemon stopped mid-run" },
    ]);
    expect(interruptedAt(ledger, runId)).not.toBeNull();
    expect(ledger.reminders.unacknowledged()).toHaveLength(1);
  });

  test("the reminder API cannot see or change a routine", () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    const id = learning(ledger);
    expect(ledger.reminders.scheduled()).toEqual([]);
    expect(ledger.reminders.paused()).toEqual([]);
    expect(() =>
      ledger.reminders.update(id, { revision: 1, enabled: false }, nineInMadrid(10) - HOUR),
    ).toThrow(ReminderNotFoundError);
    expect(ledger.reminders.cancel(id, nineInMadrid(10) - HOUR)).toBe(false);
    expect(() => ledger.reminders.runNow(id, "now", nineInMadrid(10) - HOUR)).toThrow(
      ReminderNotFoundError,
    );
    expect(() =>
      ledger.reminders.createRoutine(
        { title: "Bad", cron: "0 9 * * *", timezone: MADRID, action: { executor: "Bad Name" } },
        0,
      ),
    ).toThrow("action.executor");
  });

  test("an operator resumes a routine only once its last run's outcome is known", async () => {
    const path = await ledgerPath();
    const DAY = 24 * HOUR;
    const created = Date.now() - 3 * DAY;
    let ledger = new Ledger(path);
    const id = learning(ledger, created, "0 9 * * *");
    const plain = ledger.reminders.create(
      { title: "Plain", cron: "0 9 * * *", timezone: MADRID, clientRequestId: "plain" },
      created,
    ).reminder.id;
    ledger.reminders.fireDue(created + DAY, created);
    const lost = new FixtureExecutor();
    lost.onStart = "hang";
    ledger.reminders.routineRunner({ fixture: lost }).drain();
    await settle();
    // Killed with the start reserved; the next boot, two days ago, paused the routine.
    const earlier = ledger.reminders.routineRunner(
      { fixture: new FixtureExecutor() },
      { now: () => created + DAY + 60_000 },
    );
    earlier.recover();
    await earlier.stop();
    ledger.close();
    const runId = lost.starts[0]!.runId;

    const executor = new FixtureExecutor();
    const token = "operator-token";
    const authenticate = (request: Request) =>
      request.headers.get("authorization") === `Bearer ${token}`
        ? { kind: "admin" as const }
        : false;
    let service = createControlService({
      ledgerPath: path,
      authenticate,
      routineExecutors: { fixture: executor },
    });
    const call = (route: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${service.server.port}${route}`, {
        ...init,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      });
    const paused = async () =>
      ((await (await call("/v1/routines/paused")).json()) as { routines: unknown[] }).routines;
    const enable = (revision: number, routine = id, acknowledgeRun?: string) =>
      call(`/v1/routines/${routine}/enable`, {
        method: "POST",
        body: JSON.stringify({ revision, acknowledgeRun }),
      });
    const restart = async () => {
      await service.close();
      service = createControlService({
        ledgerPath: path,
        authenticate,
        routineExecutors: { fixture: executor },
      });
      await settle();
    };
    cleanups.push(() => service.close());
    await settle();

    // The user sees the notification, not the routine, and acknowledging only clears it.
    const list = (await (await call("/v1/reminders")).json()) as {
      reminders: Array<{ id: string }>;
      items: Array<{ id: string }>;
    };
    expect(list.reminders.map((reminder) => reminder.id)).toEqual([plain]);
    expect(list.items.map((item) => item.id)).toContain(runId);
    expect((await call(`/v1/reminder-items/${runId}/ack`, { method: "POST" })).status).toBe(204);
    await restart();
    const items = ((await (await call("/v1/reminders")).json()) as { items: Array<{ id: string }> })
      .items;
    expect(items.map((item) => item.id)).not.toContain(runId);
    expect(await paused()).toEqual([
      {
        id,
        title: "Daily learning review",
        cron: "0 9 * * *",
        timezone: MADRID,
        revision: 1,
        pausedAt: expect.any(String),
        pausedBy: {
          runId,
          dueAt: expect.any(String),
          state: "indeterminate",
          error: "Interrupted while starting",
        },
      },
    ]);

    // Unresolved: enabling is refused and the pause stays.
    const unresolved = await enable(1);
    expect(unresolved.status).toBe(409);
    expect(await unresolved.json()).toMatchObject({ error: { code: "conflict" } });
    expect(await paused()).toHaveLength(1);
    // Nor can it be acknowledged: nothing shows this run stopped, so it may still be live.
    expect((await enable(1, id, runId)).status).toBe(409);
    expect(await paused()).toMatchObject([{ revision: 1, pausedBy: { state: "indeterminate" } }]);

    // The receipt settles while paused; the routine still waits for the operator.
    executor.receipts.set(runId, { status: "completed" });
    await restart();
    expect(await paused()).toMatchObject([
      { id, revision: 1, pausedBy: { runId, state: "completed", settledAt: expect.any(String) } },
    ]);

    // Wrong revision, a plain reminder and an unknown ID are refused; then it resumes.
    expect((await enable(0)).status).toBe(409);
    expect((await enable(1, plain)).status).toBe(404);
    expect((await enable(1, crypto.randomUUID())).status).toBe(404);
    const before = Date.now();
    const enabled = await enable(1);
    expect(enabled.status).toBe(200);
    const { routine } = (await enabled.json()) as {
      routine: { id: string; revision: number; nextDueAt: string };
    };
    expect(routine).toMatchObject({ id, revision: 2 });
    const next = Date.parse(routine.nextDueAt);
    expect(next).toBeGreaterThan(before);
    expect(next - before).toBeLessThanOrEqual(DAY);
    expect(await paused()).toEqual([]);
    expect((await enable(2)).status).toBe(409);

    // Nothing that passed while paused ran, and the old run never started again.
    await restart();
    expect(executor.starts).toEqual([]);
    ledger = new Ledger(path);
    cleanups.push(() => ledger.close());
    expect(
      ledger.database
        .query("SELECT count(*) AS runs FROM routine_runs WHERE routine_id = ?")
        .get(id),
    ).toEqual({ runs: 1 });
    expect(routineState(ledger, id)).toMatchObject({ paused_at: null, paused_by_run: null });
  });

  test("the paused list keeps the run that caused the pause through settlement, ack and reopen", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    const id = learning(ledger, nineInMadrid(10) - HOUR, "* * * * *");
    const executor = new FixtureExecutor();
    ledger.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
    ledger.reminders.routineRunner({ fixture: executor }, { now: () => nineInMadrid(10) }).drain();
    await settle();
    const earlier = executor.starts[0]!.runId;
    executor.finish(earlier);
    await settle();
    // The wall clock steps back; the run that pauses the routine is claimed "before" the other.
    ledger.database
      .query("UPDATE routine_executions SET claimed_at = claimed_at + 120000 WHERE run_id = ?")
      .run(earlier);
    executor.onStart = "fail";
    ledger.reminders.fireDue(nineInMadrid(10) + 60_000, nineInMadrid(10) - HOUR);
    const routines = ledger.reminders.routineRunner({ fixture: executor });
    routines.drain();
    await settle();
    const cause = executor.starts[1]!.runId;
    expect(ledger.reminders.pausedRoutines()).toMatchObject([
      { id, pausedBy: { runId: cause, state: "indeterminate" } },
    ]);

    executor.receipts.set(cause, { status: "failed", error: "review never began" });
    await routines.reconcile();
    await routines.stop();
    expect(ledger.reminders.acknowledge(cause, nineInMadrid(11))).toBe(true);
    ledger.close();
    ledger = new Ledger(path);
    cleanups.push(() => ledger.close());
    expect(ledger.reminders.pausedRoutines()).toMatchObject([
      { id, pausedBy: { runId: cause, state: "failed", error: "review never began" } },
    ]);
  });

  test("a populated schema 41 ledger upgrades to routine runs with its memory receipts intact", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    // Schema 41's Hindsight state: a capture destination, a cursor, and settled and reserved retains.
    ledger.startSessionConnection("voice-1", "openai", "desktop");
    const scope = { sessionId: "voice-1", threadGeneration: 1 };
    const receipts = new HindsightReceipts(ledger.database);
    receipts.configureCapture("bank-a");
    const captured = hindsightRetainRequest(scope, "capture", "c1", "bank-a", "synthetic turn");
    expect(receipts.accountCapture(scope, 0, 1, captured)).toBe(true);
    receipts.settle(captured.id, "completed");
    const pending = hindsightRetainRequest(scope, "tool", "c2", "bank-a", "synthetic note");
    expect(receipts.reserve(pending)).toBe(true);
    const memory = () =>
      ["hindsight_capture_policy", "hindsight_capture_cursors", "hindsight_retain_receipts"].map(
        (table) => ledger.database.query(`SELECT * FROM ${table} ORDER BY 1, 2`).all(),
      );
    const before = memory();
    const { reminder } = ledger.reminders.create(
      { title: "Daily", cron: "0 9 * * *", timezone: MADRID, clientRequestId: "daily" },
      nineInMadrid(10) - HOUR,
    );
    const [item] = ledger.reminders.fireDue(nineInMadrid(10), nineInMadrid(10) - HOUR);
    ledger.reminders.update(reminder.id, { revision: 1, enabled: false }, nineInMadrid(10) + 1);
    ledger.database.exec(`
      DROP TABLE routine_transcript_entries;
      DROP TABLE routine_executions;
      ALTER TABLE routines DROP COLUMN action;
      ALTER TABLE routines DROP COLUMN paused_by_run;
      PRAGMA user_version = 41;
    `);
    ledger.close();

    ledger = new Ledger(path);
    cleanups.push(() => ledger.close());
    expect(ledger.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(ledger.database.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(memory()).toEqual(before);
    expect(before[2]).toHaveLength(2);
    const upgraded = new HindsightReceipts(ledger.database);
    expect(upgraded.captureDestination()).toBe("bank-a");
    expect(upgraded.cursor(scope)).toBe(1);
    expect(upgraded.find(captured.id)).toMatchObject({ status: "completed" });
    expect(upgraded.find(pending.id)).toMatchObject({ status: "reserved" });
    expect(ledger.reminders.paused()).toMatchObject([{ id: reminder.id, runCount: 1 }]);
    expect(ledger.reminders.unacknowledged()).toEqual([item!]);
    expect(
      ledger.reminders.create({ title: "x", cron: "0 9 * * *", clientRequestId: "daily" }, 0),
    ).toMatchObject({ created: false, reminder: { id: reminder.id } });
    learning(ledger);
  });
});
