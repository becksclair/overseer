import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { LEARNING_CUTOVER_RUNBOOK } from "./learning-routine.ts";
import {
  claimExecution,
  RoutineNotStartedError,
  type RoutineClaim,
  type RoutineExecutor,
  type RoutineOutcome,
} from "./routine-runs.ts";
import { createControlService } from "./service.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const ADMIN = "admin-token";
const DEVICE = "device-token";
const DAY = 24 * 60 * 60_000;
const SCHEDULE = { cron: "0 9 * * *", timezone: "Europe/Madrid" };

type Routine = {
  id: string;
  revision: number;
  cron: string;
  timezone: string;
  action: { executor: string; input: unknown };
  state: "active" | "paused";
  nextDueAt?: string;
  pausedBy?: unknown;
};

type Runs = {
  latest?: {
    occurrence: "run" | "overlap" | "skipped";
    dueAt: string;
    slotCount: number;
    slotCountIsLowerBound?: true;
    execution?: "unknown";
  };
  open?: { dueAt: string; state: string; slotCount: number; interrupted?: true };
  lastSettled?: {
    dueAt: string;
    state: "completed" | "failed";
    settledAt: string;
    slotCount: number;
  };
};

async function harness() {
  const directory = await mkdtemp(join(tmpdir(), "overseer-learning-routine-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const ledger = new Ledger(join(directory, "ledger.sqlite"));
  cleanups.push(() => ledger.close());
  const service = createControlService({
    ledger,
    authenticate: (request) => {
      const bearer = request.headers.get("authorization");
      if (bearer === `Bearer ${ADMIN}`) return { kind: "admin" };
      if (bearer === `Bearer ${DEVICE}`) return { kind: "device", deviceId: "phone" };
      return false;
    },
  });
  cleanups.push(() => service.close());
  const call = (route: string, method = "GET", body?: object, token = ADMIN) =>
    fetch(`http://127.0.0.1:${service.server.port}${route}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
  const routine = async () =>
    ((await (await call("/v1/routines/learning")).json()) as { routine: Routine | null }).routine;
  const routineRows = () =>
    ledger.database.query("SELECT count(*) AS count FROM routines").get() as { count: number };
  return { directory, ledger, service, call, routine, routineRows };
}

/** Records, as the runner would, that a run whose owner certainly stopped paused the routine. */
function interruptedRun(ledger: Ledger, routineId: string, now: number, interrupted = true) {
  const runId = crypto.randomUUID();
  ledger.database
    .query(
      `INSERT INTO routine_runs (run_id, routine_id, occurrence_key, due_at, state, claimed_at)
       VALUES (?, ?, ?, ?, 'claimed', ?)`,
    )
    .run(runId, routineId, `slot:${now}`, now, now);
  claimExecution(ledger.database, {
    runId,
    routineId,
    title: "Learning review",
    action: JSON.stringify({ executor: "learning", input: null }),
    dueAt: now,
    now,
  });
  ledger.database
    .query(
      `UPDATE routine_executions SET state = 'indeterminate', interrupted_at = ?,
         error = 'The learning run stopped before it finished' WHERE run_id = ?`,
    )
    .run(interrupted ? now : null, runId);
  ledger.database
    .query(
      `UPDATE routines SET paused_at = ?, paused_by_run = ?, next_due_at = NULL
        WHERE routine_id = ?`,
    )
    .run(now, runId, routineId);
  return runId;
}

const errorOf = async (response: Response) =>
  ((await response.json()) as { error: { code: string; message: string } }).error;

describe("learning routine provisioning", () => {
  test("only the administrator can see, preview, provision, activate or pause it", async () => {
    const { call, routineRows } = await harness();
    for (const [route, method] of [
      ["/v1/routines/learning", "GET"],
      ["/v1/routines/learning", "PUT"],
      ["/v1/routines/learning/preview", "POST"],
      ["/v1/routines/learning/activate", "POST"],
      ["/v1/routines/learning/pause", "POST"],
    ] as const) {
      const response = await call(
        route,
        method,
        method === "GET" ? undefined : { ...SCHEDULE, clientRequestId: "x", revision: 0 },
        DEVICE,
      );
      expect(response.status).toBe(403);
    }
    expect(routineRows()).toEqual({ count: 0 });
  });

  test("a preview validates the schedule and shows the runbook without writing anything", async () => {
    const { call, routine, routineRows } = await harness();
    const before = Date.now();
    const response = await call("/v1/routines/learning/preview", "POST", { ...SCHEDULE, limit: 4 });
    expect(response.status).toBe(200);
    const { preview } = (await response.json()) as {
      preview: { routine: null; action: unknown; slots: string[]; runbook: unknown };
    };
    expect(preview).toMatchObject({
      routine: null,
      action: { executor: "learning", input: { limit: 4 } },
      runbook: LEARNING_CUTOVER_RUNBOOK,
    });
    const slots = preview.slots.map(Date.parse);
    expect(slots).toHaveLength(3);
    expect(slots[0]).toBeGreaterThan(before);
    expect(slots[1]! - slots[0]!).toBeLessThanOrEqual(DAY + 60 * 60_000);
    expect(routineRows()).toEqual({ count: 0 });
    expect(await routine()).toBeNull();

    for (const body of [
      { cron: "not a cron", timezone: SCHEDULE.timezone },
      { cron: SCHEDULE.cron, timezone: "Mars/Olympus" },
      { ...SCHEDULE, limit: 13 },
      { ...SCHEDULE, limit: 0 },
      { cron: SCHEDULE.cron },
    ])
      expect((await call("/v1/routines/learning/preview", "POST", body)).status).toBe(400);
  });

  test("provisioning creates one disabled routine, and a retry returns it", async () => {
    const { call, routine, routineRows } = await harness();
    const provision = (body: object) => call("/v1/routines/learning", "PUT", body);
    const created = await provision({ ...SCHEDULE, clientRequestId: "cutover-1" });
    expect(created.status).toBe(201);
    const { routine: staged } = (await created.json()) as { routine: Routine };
    expect(staged).toMatchObject({
      ...SCHEDULE,
      revision: 1,
      state: "paused",
      pausedBy: null,
      action: { executor: "learning", input: null },
    });
    expect(staged.nextDueAt).toBeUndefined();

    const retried = await provision({ ...SCHEDULE, clientRequestId: "cutover-1" });
    expect(retried.status).toBe(200);
    expect(((await retried.json()) as { routine: Routine }).routine.id).toBe(staged.id);
    // The same request ID with another schedule, or a second routine, is refused.
    expect(
      (await provision({ ...SCHEDULE, cron: "0 10 * * *", clientRequestId: "cutover-1" })).status,
    ).toBe(409);
    const second = await provision({ ...SCHEDULE, clientRequestId: "cutover-2" });
    expect(second.status).toBe(409);
    expect((await errorOf(second)).message).toBe("A routine already runs learning");
    expect(routineRows()).toEqual({ count: 1 });
    expect(await routine()).toMatchObject({ id: staged.id, state: "paused" });
  });

  test("a routine and a reminder never answer for each other's request ID", async () => {
    const { ledger, call, routine } = await harness();
    const reminder = (clientRequestId: string) =>
      call("/v1/reminders", "POST", {
        title: "Stretch",
        dueAt: new Date(Date.now() + DAY).toISOString(),
        clientRequestId,
      });
    // A reminder holding a routine's stored request ID keeps the administrator's provision out.
    expect((await reminder("routine:held")).status).toBe(201);
    const held = await call("/v1/routines/learning", "PUT", {
      ...SCHEDULE,
      clientRequestId: "held",
    });
    expect(held.status).toBe(409);
    expect((await errorOf(held)).message).toBe("That request ID is in use by a reminder");
    expect(await routine()).toBeNull();
    // So does a cancelled reminder's, whose replay still reports it gone.
    const cancelled = (await (await reminder("routine:gone")).json()) as {
      reminder: { id: string };
    };
    expect((await call(`/v1/reminders/${cancelled.reminder.id}`, "DELETE")).status).toBe(204);
    const gone = await call("/v1/routines/learning", "PUT", {
      ...SCHEDULE,
      clientRequestId: "gone",
    });
    expect(gone.status).toBe(409);
    expect((await errorOf(gone)).message).toBe("That request ID is in use by a reminder");
    expect((await reminder("routine:gone")).status).toBe(410);
    expect(await routine()).toBeNull();

    // A provisioned routine's stored request ID is never answered as a reminder.
    await call("/v1/routines/learning", "PUT", { ...SCHEDULE, clientRequestId: "cutover" });
    const replay = await reminder("routine:cutover");
    expect(replay.status).toBe(409);
    expect((await errorOf(replay)).message).toBe("That request ID is already in use");
    expect(
      ledger.database.query("SELECT count(*) AS count FROM routines WHERE action IS NULL").get(),
    ).toEqual({ count: 2 });
  });

  test("a staged or paused routine resumes only through its administrator", async () => {
    const { call, routine } = await harness();
    await call("/v1/routines/learning", "PUT", { ...SCHEDULE, clientRequestId: "cutover" });
    const staged = (await routine())!;

    // The generic paused list never offers it, and its enable cannot bypass activation.
    expect(await (await call("/v1/routines/paused")).json()).toEqual({ routines: [] });
    const bypass = await call(`/v1/routines/${staged.id}/enable`, "POST", { revision: 1 });
    expect(bypass.status).toBe(409);
    expect((await errorOf(bypass)).message).toBe("Routine was paused by its administrator");

    const activate = (body: object) => call("/v1/routines/learning/activate", "POST", body);
    expect((await activate({ revision: 1 })).status).toBe(400);
    expect((await activate({ revision: 1, quiesced: "yes" })).status).toBe(400);
    expect((await activate({ revision: 0, quiesced: true })).status).toBe(409);
    const before = Date.now();
    const activated = await activate({ revision: 1, quiesced: true });
    expect(activated.status).toBe(200);
    const { routine: active } = (await activated.json()) as { routine: Routine };
    expect(active).toMatchObject({ id: staged.id, revision: 2, state: "active" });
    const next = Date.parse(active.nextDueAt!);
    expect(next).toBeGreaterThan(before);
    expect(next - before).toBeLessThanOrEqual(DAY);
    expect((await activate({ revision: 2, quiesced: true })).status).toBe(409);

    // Paused again by its administrator, the generic enable is still refused.
    const paused = await call("/v1/routines/learning/pause", "POST", { revision: 2 });
    expect(paused.status).toBe(200);
    expect(((await paused.json()) as { routine: Routine }).routine).toMatchObject({
      revision: 3,
      state: "paused",
      pausedBy: null,
    });
    expect((await call(`/v1/routines/${staged.id}/enable`, "POST", { revision: 3 })).status).toBe(
      409,
    );
    expect(await (await call("/v1/routines/paused")).json()).toEqual({ routines: [] });
    // The same routine is reactivated later, not provisioned again.
    expect((await activate({ revision: 3, quiesced: true })).status).toBe(200);
    expect(await routine()).toMatchObject({ id: staged.id, revision: 4, state: "active" });
  });

  test("a device still resumes it after acknowledging a run-caused interruption", async () => {
    const { ledger, call, routine } = await harness();
    await call("/v1/routines/learning", "PUT", { ...SCHEDULE, clientRequestId: "cutover" });
    await call("/v1/routines/learning/activate", "POST", { revision: 1, quiesced: true });
    const { id } = (await routine())!;
    ledger.database
      .query(
        `INSERT INTO android_devices (device_id, display_name, credential_hash, status, created_at)
         VALUES ('phone', 'Phone', 'fixture-hash', 'active', ?)`,
      )
      .run(new Date().toISOString());
    // A run whose owner certainly stopped paused the routine, as the runner records it.
    const runId = interruptedRun(ledger, id, Date.now());

    const listed = (await (await call("/v1/routines/paused", "GET", undefined, DEVICE)).json()) as {
      routines: Array<{ id: string; revision: number; pausedBy: { interruptedAt?: string } }>;
    };
    expect(listed.routines).toMatchObject([
      { id, revision: 2, pausedBy: { interruptedAt: expect.any(String) } },
    ]);
    // The administrator cannot pause over it while that run is open.
    expect((await call("/v1/routines/learning/pause", "POST", { revision: 2 })).status).toBe(409);
    const resumed = await call(
      `/v1/routines/${id}/enable`,
      "POST",
      { revision: 2, acknowledgeRun: runId },
      DEVICE,
    );
    expect(resumed.status).toBe(200);
    expect(await routine()).toMatchObject({ id, revision: 3, state: "active" });
  });

  test("pausing is refused while a run is open, and nothing is scheduled while paused", async () => {
    const { ledger, call, routine } = await harness();
    await call("/v1/routines/learning", "PUT", { ...SCHEDULE, clientRequestId: "cutover" });
    await call("/v1/routines/learning/activate", "POST", { revision: 1, quiesced: true });
    const { id } = (await routine())!;
    const runId = crypto.randomUUID();
    const now = Date.now();
    ledger.database
      .query(
        `INSERT INTO routine_runs (run_id, routine_id, occurrence_key, due_at, state, claimed_at)
         VALUES (?, ?, ?, ?, 'claimed', ?)`,
      )
      .run(runId, id, `slot:${now}`, now, now);
    claimExecution(ledger.database, {
      runId,
      routineId: id,
      title: "Learning review",
      action: JSON.stringify({ executor: "learning", input: null }),
      dueAt: now,
      now,
    });
    for (const state of ["claimed", "starting", "running", "indeterminate"]) {
      ledger.database
        .query("UPDATE routine_executions SET state = ? WHERE run_id = ?")
        .run(state, runId);
      const refused = await call("/v1/routines/learning/pause", "POST", { revision: 2 });
      expect(refused.status).toBe(409);
      expect((await errorOf(refused)).message).toBe(
        "A run of this routine is still open; pause it once that run settles",
      );
    }
    expect(await routine()).toMatchObject({ revision: 2, state: "active" });

    ledger.database
      .query("UPDATE routine_executions SET state = 'completed', settled_at = ? WHERE run_id = ?")
      .run(now, runId);
    expect((await call("/v1/routines/learning/pause", "POST", { revision: 2 })).status).toBe(200);
    expect(
      ledger.database.query("SELECT next_due_at FROM routines WHERE routine_id = ?").get(id),
    ).toEqual({ next_due_at: null });
  });

  test("pausing with acknowledgeRun closes an interrupted run and leaves the routine paused", async () => {
    const { directory, ledger, service, call, routine } = await harness();
    await call("/v1/routines/learning", "PUT", { ...SCHEDULE, clientRequestId: "cutover" });
    await call("/v1/routines/learning/activate", "POST", { revision: 1, quiesced: true });
    const { id } = (await routine())!;
    const now = Date.now();
    const runId = interruptedRun(ledger, id, now);

    const paused = await call("/v1/routines/learning/pause", "POST", {
      revision: 2,
      acknowledgeRun: runId,
    });
    expect(paused.status).toBe(200);
    const { routine: after } = (await paused.json()) as { routine: Routine };
    expect(after).toMatchObject({ id, revision: 3, state: "paused", pausedBy: null });
    expect(after.nextDueAt).toBeUndefined();
    // The run is closed as failed, keeping its explanation, and never runs again.
    expect(
      ledger.database
        .query("SELECT state, error, interrupted_at FROM routine_executions WHERE run_id = ?")
        .get(runId),
    ).toEqual({
      state: "failed",
      error: "The learning run stopped before it finished",
      interrupted_at: now,
    });
    // Its administrator paused it, so an active device cannot resume it.
    ledger.database
      .query(
        `INSERT INTO android_devices (device_id, display_name, credential_hash, status, created_at)
         VALUES ('phone', 'Phone', 'fixture-hash', 'active', ?)`,
      )
      .run(new Date().toISOString());
    const deviceEnable = await call(`/v1/routines/${id}/enable`, "POST", { revision: 3 }, DEVICE);
    expect(deviceEnable.status).toBe(409);
    expect((await errorOf(deviceEnable)).message).toBe("Routine was paused by its administrator");

    // Nothing is claimed across its next slots, before or after the ledger is reopened.
    const runs = () =>
      ledger.database.query("SELECT count(*) AS count FROM routine_runs").get() as {
        count: number;
      };
    ledger.reminders.fireDue(now + 3 * DAY, now - DAY);
    expect(runs()).toEqual({ count: 1 });
    await service.close();
    ledger.close();
    const reopened = new Ledger(join(directory, "ledger.sqlite"));
    cleanups.push(() => reopened.close());
    reopened.reminders.fireDue(now + 6 * DAY, now + 3 * DAY);
    expect(reopened.database.query("SELECT count(*) AS count FROM routine_runs").get()).toEqual({
      count: 1,
    });
    expect(reopened.reminders.executorRoutine("learning")).toMatchObject({
      revision: 3,
      state: "paused",
      pausedBy: null,
    });
  });

  test("an acknowledging pause that cannot apply changes nothing", async () => {
    const { ledger, call, routine } = await harness();
    await call("/v1/routines/learning", "PUT", { ...SCHEDULE, clientRequestId: "cutover" });
    await call("/v1/routines/learning/activate", "POST", { revision: 1, quiesced: true });
    const { id } = (await routine())!;
    const now = Date.now();
    const state = () => ({
      routines: ledger.database.query("SELECT * FROM routines").all(),
      executions: ledger.database.query("SELECT * FROM routine_executions ORDER BY run_id").all(),
      runs: ledger.database.query("SELECT * FROM routine_runs ORDER BY run_id").all(),
    });
    const pause = (body: object, token = ADMIN) =>
      call("/v1/routines/learning/pause", "POST", body, token);

    // An active routine was paused by no run.
    const active = state();
    const notPausedByRun = await pause({ revision: 2, acknowledgeRun: crypto.randomUUID() });
    expect(notPausedByRun.status).toBe(409);
    expect((await errorOf(notPausedByRun)).message).toBe("The routine was not paused by that run");
    expect(state()).toEqual(active);

    // A run whose owner may still be live stays open.
    const live = interruptedRun(ledger, id, now, false);
    const before = state();
    const unresolved = await pause({ revision: 2, acknowledgeRun: live });
    expect(unresolved.status).toBe(409);
    expect((await errorOf(unresolved)).message).toBe(
      "That run is not known to have stopped; it stays open until it settles",
    );
    expect(state()).toEqual(before);
    ledger.database
      .query("UPDATE routine_executions SET interrupted_at = ? WHERE run_id = ?")
      .run(now, live);
    const acknowledgeable = state();

    for (const [body, token, status] of [
      [{ revision: 1, acknowledgeRun: live }, ADMIN, 409],
      [{ revision: 2, acknowledgeRun: crypto.randomUUID() }, ADMIN, 409],
      [{ revision: 2, acknowledgeRun: 7 }, ADMIN, 400],
      [{ revision: 2, acknowledgeRun: live }, DEVICE, 403],
    ] as const) {
      expect((await pause(body, token)).status).toBe(status);
      expect(state()).toEqual(acknowledgeable);
    }

    // Once that run has settled, another run may be open (the schema allows one per routine).
    // Neither run can be acknowledged: the settled one is not interrupted, the open one did not
    // pause the routine. Nothing changes either way.
    ledger.database
      .query("UPDATE routine_executions SET state = 'failed', settled_at = ? WHERE run_id = ?")
      .run(now, live);
    const other = crypto.randomUUID();
    ledger.database
      .query(
        `INSERT INTO routine_runs (run_id, routine_id, occurrence_key, due_at, state, claimed_at)
         VALUES (?, ?, 'slot:other', ?, 'claimed', ?)`,
      )
      .run(other, id, now, now);
    claimExecution(ledger.database, {
      runId: other,
      routineId: id,
      title: "Learning review",
      action: JSON.stringify({ executor: "learning", input: null }),
      dueAt: now,
      now,
    });
    const withOther = state();
    expect((await pause({ revision: 2, acknowledgeRun: live })).status).toBe(409);
    expect((await pause({ revision: 2, acknowledgeRun: other })).status).toBe(409);
    expect(state()).toEqual(withOther);
  });
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await Bun.sleep(0);
};

/** Starts each claimed run and holds it open until the test settles it. */
class StubLearning implements RoutineExecutor {
  readonly #finish = new Map<string, (outcome: RoutineOutcome) => void>();
  refuse = false;

  start(claim: RoutineClaim) {
    if (this.refuse) return Promise.reject(new RoutineNotStartedError("unsupported selection"));
    const { promise, resolve } = Promise.withResolvers<RoutineOutcome>();
    this.#finish.set(claim.runId, resolve);
    return Promise.resolve({ ref: `ref-${claim.runId}`, settled: promise });
  }

  finish(outcome: RoutineOutcome = { status: "completed" }) {
    for (const resolve of this.#finish.values()) resolve(outcome);
    this.#finish.clear();
  }

  reconcile() {
    return Promise.resolve({ status: "unknown" as const });
  }
}

const iso = (at: number) => new Date(at).toISOString();

/** An activated learning routine, its clock driven by hand and its runs started by a stub. */
async function activatedLearning() {
  const h = await harness();
  await h.call("/v1/routines/learning", "PUT", { ...SCHEDULE, clientRequestId: "cutover" });
  await h.call("/v1/routines/learning/activate", "POST", { revision: 1, quiesced: true });
  const { id, nextDueAt } = (await h.routine())!;
  const executor = new StubLearning();
  const runner = h.ledger.reminders.routineRunner({ learning: executor });
  cleanups.push(() => runner.stop());
  /** Fires what is due at `now` (missed if before `runningSince`), then starts claimed runs. */
  const claim = (now: number, runningSince = now - 1_000) =>
    h.ledger.reminders.fireDue(now, runningSince);
  const fire = async (now: number, runningSince?: number) => {
    claim(now, runningSince);
    runner.drain();
    await settle();
  };
  const finish = async (outcome?: RoutineOutcome) => {
    executor.finish(outcome);
    await settle();
  };
  const runs = async () =>
    ((await (await h.call("/v1/routines/learning")).json()) as { runs?: Runs }).runs;
  const tables = () =>
    Object.fromEntries(
      ["routines", "routine_runs", "routine_executions"].map((table) => [
        table,
        h.ledger.database.query(`SELECT * FROM ${table} ORDER BY rowid`).all(),
      ]),
    );
  return { ...h, id, first: Date.parse(nextDueAt!), executor, claim, fire, finish, runs, tables };
}

describe("learning routine run status", () => {
  test("an active routine shows whether its latest review ran, failed or is still open", async () => {
    const { call, routine, first, executor, claim, fire, finish, runs, tables } =
      await activatedLearning();
    expect(await runs()).toEqual({});

    // Claimed, as at startup before the runner starts it, then running.
    claim(first);
    const day1 = { dueAt: iso(first), slotCount: 1 };
    expect(await runs()).toEqual({
      latest: { occurrence: "run", ...day1 },
      open: { ...day1, state: "claimed" },
    });
    await fire(first);
    expect(await routine()).toMatchObject({ state: "active", nextDueAt: iso(first + DAY) });
    expect(await runs()).toEqual({
      latest: { occurrence: "run", ...day1 },
      open: { ...day1, state: "running" },
    });
    // Reading changes nothing.
    const before = tables();
    await call("/v1/routines/learning");
    expect(tables()).toEqual(before);

    await finish();
    expect(await routine()).toMatchObject({ state: "active" });
    expect(await runs()).toEqual({
      latest: { occurrence: "run", ...day1 },
      lastSettled: { ...day1, state: "completed", settledAt: expect.any(String) },
    });

    // A start that certainly never began fails, and the routine stays active.
    executor.refuse = true;
    await fire(first + DAY);
    const day2 = { dueAt: iso(first + DAY), slotCount: 1 };
    expect(await routine()).toMatchObject({ state: "active", nextDueAt: iso(first + 2 * DAY) });
    expect(await runs()).toEqual({
      latest: { occurrence: "run", ...day2 },
      lastSettled: { ...day2, state: "failed", settledAt: expect.any(String) },
    });

    // A review that fails keeps its error, like a refused start's, out of the summary.
    executor.refuse = false;
    await fire(first + 2 * DAY);
    await finish({ status: "failed", error: "fixture failure detail" });
    const body = await (await call("/v1/routines/learning")).text();
    expect(body).not.toContain("fixture failure detail");
    expect(body).not.toContain("unsupported selection");
    const failed = JSON.parse(body) as { routine: Routine; runs: Runs };
    expect(failed.routine.state).toBe("active");
    expect(failed.runs.lastSettled).toEqual({
      dueAt: iso(first + 2 * DAY),
      slotCount: 1,
      state: "failed",
      settledAt: expect.any(String),
    });
  });

  test("an overlap is the latest occurrence while the review it skipped for stays open", async () => {
    const { first, fire, finish, runs } = await activatedLearning();
    // During the first run, with no previous result.
    await fire(first);
    await fire(first + DAY);
    expect(await runs()).toEqual({
      latest: { occurrence: "overlap", dueAt: iso(first + DAY), slotCount: 1 },
      open: { dueAt: iso(first), slotCount: 1, state: "running" },
    });

    // And again once an earlier review has settled.
    await finish();
    await fire(first + 2 * DAY);
    await fire(first + 3 * DAY);
    expect(await runs()).toEqual({
      latest: { occurrence: "overlap", dueAt: iso(first + 3 * DAY), slotCount: 1 },
      open: { dueAt: iso(first + 2 * DAY), slotCount: 1, state: "running" },
      lastSettled: {
        dueAt: iso(first),
        slotCount: 1,
        state: "completed",
        settledAt: expect.any(String),
      },
    });
  });

  test("missed slots coalesce into one review that counts them", async () => {
    const { first, fire, finish, runs } = await activatedLearning();
    // The daemon was down across three slots and starts after the third.
    const restart = first + 2 * DAY + 60_000;
    await fire(restart, restart);
    const missed = { dueAt: iso(first), slotCount: 3 };
    expect(await runs()).toEqual({
      latest: { occurrence: "run", ...missed },
      open: { ...missed, state: "running" },
    });
    await finish();

    // Too many to count is reported as a lower bound.
    const later = first + 1_100 * DAY + 60_000;
    await fire(later, later);
    const bounded = {
      dueAt: iso(first + 3 * DAY),
      slotCount: 1_000,
      slotCountIsLowerBound: true as const,
    };
    expect(await runs()).toEqual({
      latest: { occurrence: "run", ...bounded },
      open: { ...bounded, state: "running" },
      lastSettled: { ...missed, state: "completed", settledAt: expect.any(String) },
    });
  });

  test("slots skipped by policy are the latest occurrence, with nothing open", async () => {
    const { ledger, id, first, fire, runs } = await activatedLearning();
    ledger.database
      .query("UPDATE routines SET missed_run_policy = 'skip' WHERE routine_id = ?")
      .run(id);
    const restart = first + 2 * DAY + 60_000;
    await fire(restart, restart);
    expect(await runs()).toEqual({
      latest: { occurrence: "skipped", dueAt: iso(first), slotCount: 3 },
    });
  });

  test("a run found running again after an interruption is not reported interrupted", async () => {
    const { ledger, id, first, runs } = await activatedLearning();
    const runId = interruptedRun(ledger, id, first);
    // As a later reconcile records it: running, with interrupted_at left behind.
    ledger.database
      .query("UPDATE routine_executions SET state = 'running' WHERE run_id = ?")
      .run(runId);
    expect((await runs())!.open).toEqual({ dueAt: iso(first), slotCount: 1, state: "running" });
  });

  test("a claimed run without an execution record is unknown, never open", async () => {
    const { ledger, id, first, runs } = await activatedLearning();
    ledger.database
      .query(
        `INSERT INTO routine_runs (run_id, routine_id, occurrence_key, due_at, state, claimed_at)
         VALUES (?, ?, ?, ?, 'claimed', ?)`,
      )
      .run(crypto.randomUUID(), id, `slot:${first}`, first, first);
    expect(await runs()).toEqual({
      latest: { occurrence: "run", dueAt: iso(first), slotCount: 1, execution: "unknown" },
    });
  });

  test("a paused routine keeps pausedBy and shows the run that paused it", async () => {
    const { ledger, call, routine, id, first, fire, finish, runs } = await activatedLearning();
    await fire(first);
    await finish();
    const settled = (await runs())!.lastSettled;

    const later = first + DAY;
    interruptedRun(ledger, id, later);
    const paused = (await routine())!;
    expect(paused).toMatchObject({
      state: "paused",
      pausedBy: {
        dueAt: iso(later),
        state: "indeterminate",
        error: "The learning run stopped before it finished",
        interruptedAt: iso(later),
      },
    });
    expect(await runs()).toEqual({
      latest: { occurrence: "run", dueAt: iso(later), slotCount: 1 },
      open: { dueAt: iso(later), slotCount: 1, state: "indeterminate", interrupted: true },
      lastSettled: settled,
    });

    // Paused by its administrator, the last result is still shown.
    const { runId } = paused.pausedBy as { runId: string };
    await call("/v1/routines/learning/pause", "POST", { revision: 2, acknowledgeRun: runId });
    const acknowledged = (await routine())!;
    expect(acknowledged).toMatchObject({ state: "paused", pausedBy: null });
    expect(await runs()).toEqual({
      latest: { occurrence: "run", dueAt: iso(later), slotCount: 1 },
      lastSettled: {
        dueAt: iso(later),
        slotCount: 1,
        state: "failed",
        settledAt: expect.any(String),
      },
    });
  });

  test("an unprovisioned routine reads as before", async () => {
    const { call } = await harness();
    expect(await (await call("/v1/routines/learning")).json()).toEqual({ routine: null });
  });
});
