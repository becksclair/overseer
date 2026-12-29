import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { androidEnrollmentQrSchema, reminderListResponseSchema } from "@overseer/protocol";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { Ledger } from "./ledger.ts";
import {
  MAX_COUNTED_SLOTS,
  ReminderClock,
  ReminderConflictError,
  ReminderGoneError,
  ReminderNotFoundError,
  type ReminderItem,
} from "./reminders.ts";
import type { RoutineClaim, RoutineExecutor } from "./routine-runs.ts";
import { createControlService } from "./service.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function ledgerPath() {
  const directory = await mkdtemp(join(tmpdir(), "overseer-reminders-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "ledger.sqlite");
}

const HOUR = 60 * 60_000;
const DESKTOP = "desktop-token";
const PHONE = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function call(base: string, token: string, route: string, init: RequestInit = {}) {
  return fetch(`${base}${route}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });
}
const T0 = Date.parse("2026-12-11T09:00:00.000Z");
const reminderIds = (entries: { id: string }[]) => entries.map(({ id }) => id);

test("the foreground routine list pages only anonymous action schedules without advancing them", () => {
  const ledger = new Ledger(":memory:");
  try {
    const store = ledger.reminders;
    const routine = {
      title: "Synthetic /private/path",
      timezone: "UTC",
      cron: "0 10 * * *",
      action: { executor: "fixture", input: { note: "synthetic input" } },
    };
    const active = (hour: number) => ({
      state: "active" as const,
      nextDueAt: new Date(T0 + (hour - 9) * HOUR).toISOString(),
    });
    const paused = { state: "paused" } as const;
    const changes = () => ledger.database.query("SELECT total_changes() AS n").get();
    expect(store.foregroundRoutines()).toEqual({ entries: [], hasMore: false });
    store.stageRoutine({ ...routine, clientRequestId: "stage" }, T0);
    const id = store.createRoutine(routine, T0 + 1);
    store.pauseRoutine(id, 1, T0 + 2);
    const tied = [13, 11].map((hour) => ({
      id: store.createRoutine({ ...routine, cron: `0 ${hour} * * *` }, T0 + 3),
      entry: active(hour),
    }));
    tied.sort((a, b) => a.id.localeCompare(b.id));
    store.createRoutine(routine, T0 + 4);
    const { reminder } = store.create({ title: "Reminder", dueAt: active(12).nextDueAt }, T0 + 5);
    const entries = [active(10), ...tied.map(({ entry }) => entry), paused, paused];
    const before = changes();
    expect(store.foregroundRoutines()).toEqual({ entries, hasMore: false });
    expect(changes()).toEqual(before);
    store.update(reminder.id, { revision: reminder.revision, enabled: false }, T0 + 6);
    expect(store.foregroundRoutines()).toEqual({ entries, hasMore: false });
    store.createRoutine({ ...routine, cron: "0 14 * * *" }, T0 + 7);
    expect(store.foregroundRoutines()).toEqual({
      entries: [active(14), ...entries.slice(0, 4)],
      hasMore: true,
    });
  } finally {
    ledger.close();
  }
});

test("the foreground reminder list preserves UI ordering and leaves the HTTP list unbounded", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const store = ledger.reminders;
    const firstCreatedAt = Date.now();
    for (let index = 0; index < 26; index++) {
      const now = firstCreatedAt + index;
      const dueAt = new Date(now + HOUR).toISOString();
      const title = index === 25 ? "🧪".repeat(125) : `Scheduled ${index}`;
      const { reminder } = store.create({ title, dueAt, timezone: "UTC" }, now);
      if (index < 6) store.runNow(reminder.id, `foreground-item-${index}`, now);
      const { reminder: paused } = store.create({ title: `Paused ${index}`, dueAt }, now);
      store.update(paused.id, { revision: paused.revision, enabled: false }, now);
    }
    const scheduled = store.scheduled();
    const paused = store.paused();
    const unread = store.unacknowledged();
    const read = store.foregroundList();

    expect(scheduled).toHaveLength(26);
    expect(paused).toHaveLength(26);
    expect(unread).toHaveLength(6);
    expect(reminderIds(read.reminders.entries)).toEqual(reminderIds(scheduled).slice(0, 25));
    expect(reminderIds(read.pausedReminders.entries)).toEqual(reminderIds(paused).slice(0, 25));
    expect(reminderIds(read.items.entries)).toEqual(reminderIds(unread).slice(0, 5));
    expect([read.reminders.hasMore, read.pausedReminders.hasMore, read.items.hasMore]).toEqual([
      true,
      true,
      true,
    ]);
    expect(read.reminders.entries[0]).toMatchObject({
      title: "🧪".repeat(120),
      titleTruncated: true,
    });
    const service = createControlService({
      ledger,
      authenticate: (request) => request.headers.get("authorization") === `Bearer ${DESKTOP}`,
    });
    try {
      const response = await call(
        `http://127.0.0.1:${service.server.port}`,
        DESKTOP,
        "/v1/reminders",
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        reminders: scheduled,
        pausedReminders: paused,
        items: unread,
      });
    } finally {
      await service.close();
    }
  } finally {
    ledger.close();
  }
});

test("the foreground reminder list budgets escaped bytes even for legacy text fields", () => {
  const ledger = new Ledger(":memory:");
  try {
    const store = ledger.reminders;
    const dueAt = new Date(T0 + HOUR).toISOString();
    const { reminder: legacy } = store.create({ title: "Legacy metadata", dueAt }, T0);
    const { reminder: normal } = store.create({ title: "Short metadata", dueAt }, T0 + 1);
    ledger.database
      .query("UPDATE routines SET timezone = ? WHERE routine_id = ?")
      .run("<".repeat(3000), legacy.id);

    const read = store.foregroundList();
    expect(read.reminders).toMatchObject({ entries: [{ id: normal.id }], hasMore: true });
    expect(Buffer.byteLength(JSON.stringify(read).replaceAll("<", "\\u003c"))).toBeLessThanOrEqual(
      16 * 1024,
    );
    expect(store.scheduled().map(({ id }) => id)).toEqual([normal.id, legacy.id]);
  } finally {
    ledger.close();
  }
});

/** Rewinds a fresh ledger's reminder tables to schema 35 with pending, delivered and acked rows. */
function seedSchema35(ledger: Ledger) {
  ledger.database.exec(`
    DROP TABLE routine_executions;
    DROP TABLE reminder_items; DROP TABLE routine_runs; DROP TABLE routines;
    DROP TABLE reminder_request_tombstones;
    PRAGMA user_version = 33;
  `);
  ledger.reminders.migrate();
  ledger.database.exec(`
    INSERT INTO routines VALUES
      ('pending', 'once', 'Pending', 'Europe/Oslo', ${T0 + HOUR}, ${T0 + HOUR}, 'req-1', ${T0}),
      ('fired', 'once', 'Fired', 'Europe/Oslo', ${T0 - HOUR}, NULL, NULL, ${T0 - 2 * HOUR}),
      ('acked', 'once', 'Acked', 'Europe/Oslo', ${T0}, NULL, NULL, ${T0 - 2 * HOUR});
    INSERT INTO routine_runs VALUES
      ('run-fired', 'fired', 'once:${T0 - HOUR}', ${T0 - HOUR}, 'completed', ${T0}, ${T0}),
      ('run-acked', 'acked', 'once:${T0}', ${T0}, 'completed', ${T0}, ${T0});
    INSERT INTO reminder_items VALUES ('run-fired', ${T0}, 1, NULL), ('run-acked', ${T0}, 0, ${T0});
    PRAGMA user_version = 35;
  `);
}

async function contendedClock() {
  const path = await ledgerPath();
  const ledger = new Ledger(path);
  ledger.database.exec("PRAGMA busy_timeout = 0");
  const peer = new Database(path);
  const store = ledger.reminders;
  const fired: ReminderItem[] = [];
  const errors: unknown[] = [];
  const settled = jest.fn();
  const clock = new ReminderClock(store, {
    onFired: (items) => fired.push(...items),
    onSettled: settled,
    onError: (error) => errors.push(error),
  });
  cleanups.push(() => {
    clock.stop();
    jest.useRealTimers();
    peer.close();
    ledger.close();
  });
  jest.useFakeTimers({ now: T0 });
  return { clock, peer, store, fired, errors, settled };
}

describe("reminder clock refresh retries", () => {
  test.each(["empty", "later"])(
    "replaces a stale %s hint after a committed create",
    async (hint) => {
      const { clock, peer, store, fired, errors, settled } = await contendedClock();
      if (hint === "later")
        store.create({ title: "Later", dueAt: new Date(T0 + HOUR).toISOString() }, T0);
      clock.start();
      // Take the writer lock between the committed insert and the clock's immediate refresh.
      const create = store.create.bind(store);
      store.create = (input, now) => {
        const result = create(input, now);
        peer.exec("BEGIN IMMEDIATE");
        return result;
      };
      const dueAt = new Date(T0 + 2500).toISOString();
      const { reminder } = clock.create({ title: "Soon", dueAt });
      peer.exec("ROLLBACK");
      expect(errors).toMatchObject([{ code: "SQLITE_BUSY" }]);
      jest.advanceTimersByTime(2499);
      expect(fired).toHaveLength(0);
      jest.advanceTimersByTime(1);
      expect(fired).toMatchObject([
        { reminderId: reminder.id, dueAt, firedAt: dueAt, overdue: false },
      ]);
      expect(settled).toHaveBeenCalledTimes(3);
      // Successful recovery restores the normal idle backstop.
      jest.advanceTimersByTime(599_999);
      expect(settled).toHaveBeenCalledTimes(3);
      jest.advanceTimersByTime(1);
      expect(settled).toHaveBeenCalledTimes(4);
      expect(fired).toHaveLength(1);
      expect(store.unacknowledged()).toEqual(fired);
    },
  );

  test("spaces retries when a due item stays locked and cancels them on stop", async () => {
    const { clock, peer, store, fired, errors } = await contendedClock();
    store.create({ title: "Locked", dueAt: new Date(T0 + 2500).toISOString() }, T0);
    clock.start();
    peer.exec("BEGIN IMMEDIATE");
    jest.advanceTimersByTime(2500);
    expect(errors).toMatchObject([{ code: "SQLITE_BUSY" }]);
    jest.advanceTimersByTime(999);
    expect(errors).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(errors).toHaveLength(2);
    jest.advanceTimersByTime(999);
    expect(errors).toHaveLength(2);
    clock.stop();
    peer.exec("ROLLBACK");
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(30_000);
    expect(fired).toHaveLength(0);
  });
});

/** Fails the claimed → starting reservation on the clock's own connection until `heal`. */
const FAIL_RESERVATION = `CREATE TEMP TRIGGER fail_reservation
  BEFORE UPDATE OF state ON routine_executions WHEN NEW.state = 'starting'
  BEGIN SELECT RAISE(ABORT, 'reservation write failed'); END`;

async function drainingClock(cron: string, afterError?: () => void) {
  const ledger = new Ledger(await ledgerPath());
  const store = ledger.reminders;
  const starts: RoutineClaim[] = [];
  const executor: RoutineExecutor = {
    async start(claim) {
      starts.push(claim);
      return { ref: `ref-${claim.runId}`, settled: Promise.resolve({ status: "completed" }) };
    },
    async reconcile() {
      return { status: "unknown" };
    },
  };
  const routines = store.routineRunner({ stub: executor });
  const errors: unknown[] = [];
  const fired: ReminderItem[] = [];
  const drained = jest.fn(() => routines.drain());
  const clock = new ReminderClock(store, {
    onFired: (items) => fired.push(...items),
    onSettled: drained,
    onError: (error) => {
      errors.push(error);
      afterError?.();
    },
  });
  cleanups.push(async () => {
    clock.stop();
    jest.useRealTimers();
    await routines.stop();
    ledger.close();
  });
  jest.useFakeTimers({ now: T0 });
  store.createRoutine({ title: "Stub", cron, timezone: "UTC", action: { executor: "stub" } }, T0);
  ledger.database.exec(FAIL_RESERVATION);
  const heal = () => ledger.database.exec("DROP TRIGGER fail_reservation");
  const executions = () =>
    ledger.database
      .query<{ state: string }, []>(
        "SELECT state FROM routine_executions ORDER BY claimed_at, run_id",
      )
      .all()
      .map(({ state }) => state);
  return { store, clock, starts, errors, fired, drained, heal, executions };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("reminder clock drain retries", () => {
  test.each([
    ["daily", "0 10 * * *", HOUR],
    ["one-minute", "* * * * *", 60_000],
  ])(
    "a %s routine run whose start could not be reserved starts a second later, once",
    async (_, cron, period) => {
      const { clock, starts, errors, drained, heal, executions } = await drainingClock(cron);
      clock.start();
      jest.advanceTimersByTime(period);
      expect(errors).toMatchObject([{ message: "reservation write failed" }]);
      expect(starts).toHaveLength(0);
      expect(executions()).toEqual(["claimed"]);
      heal();
      jest.advanceTimersByTime(999);
      expect(starts).toHaveLength(0);
      jest.advanceTimersByTime(1);
      expect(starts).toHaveLength(1);
      await flush();
      expect(executions()).toEqual(["completed"]);
      expect(errors).toHaveLength(1);
      // Recovery restores the normal schedule: nothing more is read until a wake needs it.
      const calls = drained.mock.calls.length;
      if (period === HOUR) {
        jest.advanceTimersByTime(599_999);
        expect(drained).toHaveBeenCalledTimes(calls);
        jest.advanceTimersByTime(1);
        expect(drained).toHaveBeenCalledTimes(calls + 1);
        expect(starts).toHaveLength(1);
      } else {
        // The next slot starts on time rather than being skipped as an overlap.
        jest.advanceTimersByTime(58_999);
        expect(drained).toHaveBeenCalledTimes(calls);
        jest.advanceTimersByTime(1);
        expect(starts).toHaveLength(2);
        await flush();
        expect(executions()).toEqual(["completed", "completed"]);
      }
    },
  );

  test("retries a lasting reservation failure once a second without starting twice, until stopped", async () => {
    const { clock, starts, errors, heal, executions } = await drainingClock("0 10 * * *");
    clock.start();
    jest.advanceTimersByTime(HOUR);
    expect(errors).toHaveLength(1);
    for (let retry = 2; retry <= 4; retry++) {
      jest.advanceTimersByTime(999);
      expect(errors).toHaveLength(retry - 1);
      jest.advanceTimersByTime(1);
      expect(errors).toHaveLength(retry);
    }
    heal();
    jest.advanceTimersByTime(6000);
    expect(starts).toHaveLength(1);
    await flush();
    expect(executions()).toEqual(["completed"]);
    clock.stop();
    expect(jest.getTimerCount()).toBe(0);
  });

  test("a stop during a failed drain leaves no retry armed", async () => {
    const { clock, starts, errors } = await drainingClock("0 10 * * *", () => clock.stop());
    clock.start();
    jest.advanceTimersByTime(HOUR);
    expect(errors).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(HOUR);
    expect(starts).toHaveLength(0);
  });

  test.each(["succeeds", "fails"])(
    "an edit that %s after its settle could not reserve a start still retries it",
    async (edit) => {
      const { store, clock, starts, errors, heal, executions } = await drainingClock("0 10 * * *");
      const other = store.create(
        { title: "Other", dueAt: new Date(T0 + 2 * HOUR).toISOString() },
        T0,
      ).reminder;
      clock.start();
      // Reach the slot without the timer firing, so the edit's own settle claims it.
      jest.setSystemTime(T0 + HOUR);
      const update = () =>
        clock.update(edit === "succeeds" ? other.id : "missing", {
          revision: other.revision,
          title: "Renamed",
        });
      if (edit === "succeeds") expect(update().title).toBe("Renamed");
      else expect(update).toThrow(ReminderNotFoundError);
      // The edit's own settle fails to drain, and a successful edit's refresh fails again.
      const failure = { message: "reservation write failed" };
      expect(errors).toMatchObject(edit === "succeeds" ? [failure, failure] : [failure]);
      expect(executions()).toEqual(["claimed"]);
      heal();
      jest.advanceTimersByTime(999);
      expect(starts).toHaveLength(0);
      jest.advanceTimersByTime(1);
      expect(starts).toHaveLength(1);
      await flush();
      expect(executions()).toEqual(["completed"]);
    },
  );
  test.each(["succeeds", "fails"])(
    "an edit that %s after a failed drain keeps an item due sooner than the retry on time",
    async (edit) => {
      const { store, clock, starts, fired, heal } = await drainingClock("0 10 * * *");
      const dueAt = new Date(T0 + HOUR + 200).toISOString();
      const soon = store.create({ title: "Soon", dueAt }, T0).reminder;
      clock.start();
      jest.setSystemTime(T0 + HOUR);
      const update = () =>
        clock.update(edit === "succeeds" ? soon.id : "missing", {
          revision: soon.revision,
          title: "Renamed",
        });
      if (edit === "succeeds") update();
      else expect(update).toThrow(ReminderNotFoundError);
      heal();
      jest.advanceTimersByTime(199);
      expect(fired).toHaveLength(0);
      expect(starts).toHaveLength(0);
      // The retry settles at the item's due time, starting the claimed run with it.
      jest.advanceTimersByTime(1);
      expect(fired).toMatchObject([{ reminderId: soon.id, dueAt }]);
      expect(starts).toHaveLength(1);
    },
  );
});

describe("one-shot reminders", () => {
  test("a reminder due while the daemon was stopped is delivered once on restart as overdue", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    const { reminder } = ledger.reminders.create(
      { title: "Call the vet", dueAt: new Date(T0 + HOUR).toISOString(), timezone: "Europe/Oslo" },
      T0,
    );
    ledger.close();

    ledger = new Ledger(path);
    const fired: ReminderItem[] = [];
    const clock = new ReminderClock(ledger.reminders, {
      now: () => T0 + 3 * HOUR,
      onFired: (items) => fired.push(...items),
    });
    clock.start();
    clock.stop();
    expect(fired).toEqual([
      {
        id: expect.any(String),
        reminderId: reminder.id,
        title: "Call the vet",
        dueAt: "2026-12-11T10:00:00.000Z",
        timezone: "Europe/Oslo",
        firedAt: "2026-12-11T12:00:00.000Z",
        overdue: true,
        missedSlots: 1,
      },
    ]);
    expect(clock.list()).toEqual({ reminders: [], pausedReminders: [], items: fired });
    ledger.close();

    // A later restart finds the same item and does not fire the occurrence again.
    ledger = new Ledger(path);
    const again = new ReminderClock(ledger.reminders, { now: () => T0 + 4 * HOUR });
    again.start();
    again.stop();
    expect(again.list().items).toEqual(fired);
    expect(again.acknowledge(fired[0]!.id)).toBe(true);
    expect(again.list().items).toEqual([]);
    ledger.close();
  });

  test("two daemons on one database claim an occurrence once", async () => {
    const path = await ledgerPath();
    const first = new Ledger(path);
    const second = new Ledger(path);
    cleanups.push(() => {
      first.close();
      second.close();
    });
    first.reminders.create({ title: "Stretch", dueAt: new Date(T0 + 3000).toISOString() }, T0);
    const fired = first.reminders.fireDue(T0 + 3000, T0);
    expect(fired).toHaveLength(1);
    expect(fired[0]!.overdue).toBe(false);
    expect(second.reminders.fireDue(T0 + 4000, T0)).toEqual([]);
    expect(second.reminders.unacknowledged()).toEqual(fired);
    expect(() =>
      second.database
        .query(
          `INSERT INTO routine_runs (run_id, routine_id, occurrence_key, due_at, state, claimed_at)
           SELECT 'duplicate', routine_id, occurrence_key, due_at, 'claimed', 0 FROM routine_runs`,
        )
        .run(),
    ).toThrow("UNIQUE");
  });

  test("creation rejects past times and deduplicates retries", () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    expect(() =>
      ledger.reminders.create({ title: "Late", dueAt: new Date(T0).toISOString() }, T0),
    ).toThrow("dueAt must be in the future");
    expect(() =>
      ledger.reminders.create(
        { title: "Zone", dueAt: new Date(T0 + 1).toISOString(), timezone: "Mars/Olympus" },
        T0,
      ),
    ).toThrow("IANA");
    expect(() =>
      ledger.reminders.create(
        { title: "Floating", dueAt: "2026-12-12T09:00:00", timezone: "America/New_York" },
        T0,
      ),
    ).toThrow("UTC offset");
    // Due one second before the daemon started: it was stopped at the due time.
    ledger.reminders.create({ title: "Missed", dueAt: new Date(T0 + 1).toISOString() }, T0);
    expect(ledger.reminders.fireDue(T0 + 1000, T0 + 2)[0]).toMatchObject({ overdue: true });
    const input = {
      title: "Water plants",
      dueAt: new Date(T0 + HOUR).toISOString(),
      clientRequestId: "voice-1",
    };
    const created = ledger.reminders.create(input, T0);
    const retried = ledger.reminders.create(input, T0 + 2 * HOUR);
    expect(created.created).toBe(true);
    expect(retried).toEqual({ reminder: created.reminder, created: false });
    expect(ledger.reminders.scheduled()).toHaveLength(1);
  });

  test("a populated schema 35 ledger upgrades to recurring reminders", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    seedSchema35(ledger);
    ledger.close();

    ledger = new Ledger(path);
    cleanups.push(() => ledger.close());
    expect(
      ledger.database.query<{ user_version: number }, []>("PRAGMA user_version").get(),
    ).toEqual({ user_version: SCHEMA_VERSION });
    expect(ledger.database.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(ledger.reminders.scheduled()).toEqual([
      {
        id: "pending",
        kind: "once",
        title: "Pending",
        dueAt: new Date(T0 + HOUR).toISOString(),
        timezone: "Europe/Oslo",
        createdAt: new Date(T0).toISOString(),
        revision: 1,
        runCount: 0,
      },
    ]);
    expect(ledger.reminders.unacknowledged()).toEqual([
      {
        id: "run-fired",
        reminderId: "fired",
        title: "Fired",
        dueAt: new Date(T0 - HOUR).toISOString(),
        timezone: "Europe/Oslo",
        firedAt: new Date(T0).toISOString(),
        overdue: true,
        missedSlots: 1,
      },
    ]);
    expect(
      ledger.database
        .query(
          `SELECT r.routine_id, r.run_count, r.last_fired_at, i.acknowledged_at, i.missed_slots
             FROM routines r
             LEFT JOIN routine_runs u ON u.routine_id = r.routine_id
             LEFT JOIN reminder_items i ON i.run_id = u.run_id
            ORDER BY r.routine_id`,
        )
        .all(),
    ).toEqual([
      {
        routine_id: "acked",
        run_count: 1,
        last_fired_at: T0,
        acknowledged_at: T0,
        missed_slots: 0,
      },
      {
        routine_id: "fired",
        run_count: 1,
        last_fired_at: T0,
        acknowledged_at: null,
        missed_slots: 1,
      },
      {
        routine_id: "pending",
        run_count: 0,
        last_fired_at: null,
        acknowledged_at: null,
        missed_slots: null,
      },
    ]);
    expect(
      ledger.reminders.create(
        { title: "Pending", dueAt: "2030-01-01T00:00:00Z", clientRequestId: "req-1" },
        T0,
      ).created,
    ).toBe(false);
    expect(ledger.reminders.fireDue(T0 + HOUR, T0)).toHaveLength(1);
  });

  test("a failed schema 36 rebuild rolls back and restores foreign key enforcement", () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    seedSchema35(ledger);
    const before = ledger.database.query("SELECT * FROM reminder_items").all();
    // Fails after two staging tables were created and filled.
    ledger.database.exec("CREATE TABLE reminder_items_v36 (blocker INTEGER)");
    expect(() => ledger.reminders.migrateRecurring()).toThrow("reminder_items_v36");
    expect(ledger.database.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(ledger.database.query("PRAGMA user_version").get()).toEqual({ user_version: 35 });
    expect(ledger.database.query("SELECT * FROM reminder_items").all()).toEqual(before);
    expect(
      ledger.database
        .query("SELECT name FROM sqlite_master WHERE name IN ('routines_v36', 'routine_runs_v36')")
        .all(),
    ).toEqual([]);

    ledger.database.exec("DROP TABLE reminder_items_v36");
    ledger.reminders.migrateRecurring();
    expect(ledger.database.query("PRAGMA user_version").get()).toEqual({ user_version: 36 });
    expect(ledger.reminders.unacknowledged()).toHaveLength(1);
  });

  test("the running clock fires a reminder at its due time", async () => {
    const ledger = new Ledger(":memory:");
    const fired = Promise.withResolvers<ReminderItem[]>();
    const clock = new ReminderClock(ledger.reminders, { onFired: fired.resolve });
    cleanups.push(() => {
      clock.stop();
      ledger.close();
    });
    clock.start();
    clock.create({ title: "Tea", dueAt: new Date(Date.now() + 100).toISOString() });
    const [item] = await fired.promise;
    expect(item).toMatchObject({ title: "Tea", overdue: false });
    expect(clock.list()).toEqual({ reminders: [], pausedReminders: [], items: [item!] });
  });

  test("the daemon API shares one item across clients and a restart, and ack clears it", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    const qr = androidEnrollmentQrSchema.parse(
      JSON.parse(
        ledger.createAndroidEnrollmentTicket({
          origin: "https://overseer.example.ts/",
          displayName: "Test phone",
        }).payload,
      ),
    );
    ledger.enrollAndroidDevice({
      ticket: qr.ticket,
      deviceId: "8aacdf44-29aa-4a1f-bd7d-45f5d62c9c4e",
      displayName: qr.displayName,
      credential: PHONE,
    });
    const start = () => {
      const current = ledger;
      const service = createControlService({
        ledger: current,
        authenticate: (request) => {
          const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
          if (token === DESKTOP) return { kind: "admin" };
          const device = current.authenticateAndroidDevice(token);
          return device ? { kind: "device", deviceId: device.deviceId } : false;
        },
      });
      return { service, base: `http://127.0.0.1:${service.server.port}` };
    };

    let { service, base } = start();
    expect((await fetch(`${base}/v1/reminders`)).status).toBe(401);
    const past = await call(base, DESKTOP, "/v1/reminders", {
      method: "POST",
      body: JSON.stringify({ title: "Past", dueAt: "2020-01-01T00:00:00Z" }),
    });
    expect(past.status).toBe(400);
    const dueAt = new Date(Date.now() + 60_000).toISOString();
    const body = JSON.stringify({
      title: "Take the bread out",
      dueAt,
      timezone: "America/New_York",
      clientRequestId: "retry-1",
    });
    const created = await call(base, PHONE, "/v1/reminders", { method: "POST", body });
    expect(created.status).toBe(201);
    const { reminder } = (await created.json()) as { reminder: { id: string; dueAt: string } };
    expect(reminder.dueAt).toBe(dueAt);
    const retried = await call(base, PHONE, "/v1/reminders", { method: "POST", body });
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual({ reminder });
    const listed = (await (await call(base, DESKTOP, "/v1/reminders")).json()) as {
      reminders: Array<{ id: string }>;
    };
    expect(listed.reminders.map(({ id }) => id)).toEqual([reminder.id]);
    const unwanted = (await (
      await call(base, DESKTOP, "/v1/reminders", {
        method: "POST",
        body: JSON.stringify({
          title: "Never mind",
          dueAt: new Date(Date.now() + HOUR).toISOString(),
        }),
      })
    ).json()) as { reminder: { id: string } };
    const cancel = await call(base, PHONE, `/v1/reminders/${unwanted.reminder.id}`, {
      method: "DELETE",
    });
    expect(cancel.status).toBe(204);
    await service.close();
    ledger.close();

    // Stopped across the due time.
    setSystemTime(Date.parse(dueAt) + 200);
    cleanups.push(() => void setSystemTime());
    ledger = new Ledger(path);
    ({ service, base } = start());
    cleanups.push(async () => {
      await service.close();
      ledger.close();
    });
    const desktop = (await (await call(base, DESKTOP, "/v1/reminders")).json()) as {
      reminders: unknown[];
      items: Array<{ id: string; reminderId: string; dueAt: string }>;
    };
    const phone = await (await call(base, PHONE, "/v1/reminders")).json();
    expect(desktop.reminders).toEqual([]);
    expect(desktop.items).toHaveLength(1);
    expect(desktop.items[0]).toMatchObject({ reminderId: reminder.id, dueAt, overdue: true });
    expect(phone).toEqual(desktop);
    // The desktop and Android clients read this response through the shared protocol schema.
    expect(reminderListResponseSchema.parse(desktop).items).toHaveLength(1);

    const ack = `/v1/reminder-items/${desktop.items[0]!.id}/ack`;
    expect((await call(base, PHONE, ack, { method: "POST" })).status).toBe(204);
    const cleared = { reminders: [], pausedReminders: [], items: [] };
    expect(await (await call(base, DESKTOP, "/v1/reminders")).json()).toEqual(cleared);
    expect(await (await call(base, PHONE, "/v1/reminders")).json()).toEqual(cleared);
    expect((await call(base, DESKTOP, ack, { method: "POST" })).status).toBe(204);
    const unknown = `/v1/reminder-items/${crypto.randomUUID()}/ack`;
    expect((await call(base, DESKTOP, unknown, { method: "POST" })).status).toBe(404);
  });
});

const MADRID = "Europe/Madrid";
/** 09:00 in Madrid (UTC+1 in December) on the given December 2026 day. */
const nineInMadrid = (day: number) => Date.UTC(2026, 11, day, 8);

/** Fires a New York daily reminder on time for `slots` slots and returns their due times. */
function fireEach(cron: string, from: number, slots: number) {
  const ledger = new Ledger(":memory:");
  cleanups.push(() => ledger.close());
  const { reminder } = ledger.reminders.create(
    { title: cron, cron, timezone: "America/New_York" },
    from,
  );
  const fired: string[] = [];
  for (let index = 0; index < slots; index += 1) {
    const due = Date.parse(
      ledger.reminders.scheduled().find(({ id }) => id === reminder.id)!.dueAt,
    );
    const [item] = ledger.reminders.fireDue(due, from);
    expect(item).toMatchObject({ overdue: false, missedSlots: 0 });
    fired.push(item!.dueAt);
  }
  return fired;
}

function createPolicies(ledger: Ledger, cron: string, now: number, timezone = MADRID) {
  const create = (missedRunPolicy: "coalesce" | "run_once" | "skip") =>
    ledger.reminders.create({ title: missedRunPolicy, cron, timezone, missedRunPolicy }, now)
      .reminder.id;
  return { coalesce: create("coalesce"), run_once: create("run_once"), skip: create("skip") };
}

/** Each policy's runs as "key state slot_count", oldest first. */
function runs(ledger: Ledger, ids: ReturnType<typeof createPolicies>) {
  const of = (id: string) =>
    ledger.database
      .query<{ run: string }, [string]>(
        `SELECT occurrence_key || ' ' || state || ' ' || slot_count AS run FROM routine_runs
          WHERE routine_id = ? ORDER BY due_at, occurrence_key`,
      )
      .all(id)
      .map(({ run }) => run);
  return { coalesce: of(ids.coalesce), run_once: of(ids.run_once), skip: of(ids.skip) };
}

describe("recurring reminders", () => {
  test("daily slots across both DST transitions fire once each at the right instant", () => {
    // 02:30 does not exist on 8 March: it fires at 03:30 EDT, then 02:30 EDT again.
    expect(fireEach("30 2 * * *", Date.parse("2026-03-07T12:00:00Z"), 3)).toEqual([
      "2026-03-08T07:30:00.000Z",
      "2026-03-09T06:30:00.000Z",
      "2026-03-10T06:30:00.000Z",
    ]);
    // 01:30 happens twice on 1 November: it fires once, at the first (EDT) instance.
    expect(fireEach("30 1 * * *", Date.parse("2026-10-31T12:00:00Z"), 3)).toEqual([
      "2026-11-01T05:30:00.000Z",
      "2026-11-02T06:30:00.000Z",
      "2026-11-03T06:30:00.000Z",
    ]);
  });

  test("three slots missed while stopped are settled by each policy on restart", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    const ids = createPolicies(ledger, "0 9 * * *", nineInMadrid(13) + HOUR);
    ledger.close();

    // Stopped Monday 08:00 to Wednesday 10:00 Madrid time: Mon, Tue and Wed 09:00 were missed.
    ledger = new Ledger(path);
    const wednesday = nineInMadrid(16) + HOUR;
    const clock = new ReminderClock(ledger.reminders, { now: () => wednesday });
    clock.start();
    clock.stop();
    const { reminders, items } = clock.list();
    const at = (day: number) => new Date(nineInMadrid(day)).toISOString();
    expect(
      items.map(({ reminderId, dueAt, overdue, missedSlots }) => ({
        reminderId,
        dueAt,
        overdue,
        missedSlots,
      })),
    ).toEqual([
      { reminderId: ids.coalesce, dueAt: at(14), overdue: true, missedSlots: 3 },
      { reminderId: ids.run_once, dueAt: at(16), overdue: true, missedSlots: 1 },
    ]);
    expect(runs(ledger, ids)).toEqual({
      coalesce: [`coalesce:${nineInMadrid(14)} completed 3`],
      run_once: [`skip:${nineInMadrid(14)} skipped 2`, `slot:${nineInMadrid(16)} completed 1`],
      skip: [`skip:${nineInMadrid(14)} skipped 3`],
    });
    expect(
      reminders
        .map(({ id, dueAt, runCount }) => ({ id, dueAt, runCount }))
        .toSorted((left, right) => left.id.localeCompare(right.id)),
    ).toEqual(
      [
        { id: ids.coalesce, dueAt: at(17), runCount: 1 },
        { id: ids.run_once, dueAt: at(17), runCount: 1 },
        { id: ids.skip, dueAt: at(17), runCount: 0 },
      ].toSorted((left, right) => left.id.localeCompare(right.id)),
    );
    ledger.close();

    // Restarting again does not settle the same slots twice.
    ledger = new Ledger(path);
    cleanups.push(() => ledger.close());
    expect(ledger.reminders.fireDue(wednesday + 1000, wednesday + 1000)).toEqual([]);
    expect(ledger.reminders.unacknowledged()).toEqual(items);
  });

  test("a slot that is on time fires once beside a missed backlog under every policy", () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    const ids = createPolicies(ledger, "0 9 * * *", nineInMadrid(13) + HOUR);
    // Started at 08:59:30 on Wednesday after missing Monday and Tuesday; Wednesday is on time.
    const started = nineInMadrid(16) - 30_000;
    const items = ledger.reminders.fireDue(nineInMadrid(16) + 5_000, started);
    const at = (day: number) => new Date(nineInMadrid(day)).toISOString();
    expect(
      items
        .map(({ reminderId, dueAt, missedSlots }) => `${reminderId} ${dueAt} ${missedSlots}`)
        .toSorted(),
    ).toEqual(
      [
        `${ids.coalesce} ${at(14)} 2`,
        `${ids.coalesce} ${at(16)} 0`,
        `${ids.run_once} ${at(15)} 1`,
        `${ids.run_once} ${at(16)} 0`,
        `${ids.skip} ${at(16)} 0`,
      ].toSorted(),
    );
    expect(
      items.filter(({ missedSlots }) => missedSlots === 0).every(({ overdue }) => !overdue),
    ).toBe(true);
    expect(runs(ledger, ids)).toEqual({
      coalesce: [
        `coalesce:${nineInMadrid(14)} completed 2`,
        `slot:${nineInMadrid(16)} completed 1`,
      ],
      run_once: [
        `skip:${nineInMadrid(14)} skipped 1`,
        `slot:${nineInMadrid(15)} completed 1`,
        `slot:${nineInMadrid(16)} completed 1`,
      ],
      skip: [`skip:${nineInMadrid(14)} skipped 2`, `slot:${nineInMadrid(16)} completed 1`],
    });
  });

  test("a recurring slot a full minute late is missed, but a one-shot needs more than a minute", () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    const nine = Date.parse("2026-12-11T09:00:00Z");
    ledger.reminders.create({ title: "Once", dueAt: new Date(nine).toISOString() }, nine - HOUR);
    const ids = createPolicies(ledger, "* * * * *", nine - 30_000, "UTC");
    ledger.reminders.fireDue(nine, nine - HOUR);
    // The clock was held up: at 09:02:00 the 09:01 slot is exactly 60 seconds late.
    const items = ledger.reminders.fireDue(nine + 120_000, nine - HOUR);
    expect(
      items
        .map(
          ({ reminderId, dueAt, missedSlots }) =>
            `${reminderId} ${dueAt.slice(11, 16)} ${missedSlots}`,
        )
        .toSorted(),
    ).toEqual(
      [
        `${ids.coalesce} 09:01 1`,
        `${ids.coalesce} 09:02 0`,
        `${ids.run_once} 09:01 1`,
        `${ids.run_once} 09:02 0`,
        `${ids.skip} 09:02 0`,
      ].toSorted(),
    );
    // While running continuously, a one-shot exactly 60 s late is still on time (#24's contract);
    // one millisecond more is overdue, and anything due while stopped is overdue at once.
    const oneShot = (firedAt: number, runningSince: number) => {
      const late = new Ledger(":memory:");
      cleanups.push(() => late.close());
      late.reminders.create({ title: "Late", dueAt: new Date(nine).toISOString() }, nine - HOUR);
      return late.reminders.fireDue(firedAt, runningSince).map(({ overdue }) => overdue);
    };
    expect(oneShot(nine + 60_000, nine - HOUR)).toEqual([false]);
    expect(oneShot(nine + 60_001, nine - HOUR)).toEqual([true]);
    expect(oneShot(nine + 1, nine + 1)).toEqual([true]);
  });

  test("two daemons on one database settle a slot once", async () => {
    const path = await ledgerPath();
    const first = new Ledger(path);
    const second = new Ledger(path);
    cleanups.push(() => {
      first.close();
      second.close();
    });
    first.reminders.create(
      { title: "Daily", cron: "0 9 * * *", timezone: MADRID },
      nineInMadrid(13),
    );
    const due = nineInMadrid(14);
    const fired = first.reminders.fireDue(due, due - HOUR);
    expect(fired).toHaveLength(1);
    expect(second.reminders.fireDue(due + 1000, due - HOUR)).toEqual([]);
    expect(second.reminders.unacknowledged()).toEqual(fired);
    expect(() =>
      second.database
        .query(
          `INSERT INTO routine_runs (run_id, routine_id, occurrence_key, due_at, state, claimed_at)
           SELECT 'duplicate', routine_id, occurrence_key, due_at, 'claimed', 0 FROM routine_runs`,
        )
        .run(),
    ).toThrow("UNIQUE");
  });

  test("an outage past the counting bound reports a lower bound and catches up once", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    const ids = createPolicies(ledger, "* * * * *", T0, "UTC");
    ledger.close();

    ledger = new Ledger(path);
    const later = T0 + 2000 * 60_000 + 30_000;
    const latest = new Date(later - 30_000).toISOString();
    const items = ledger.reminders.fireDue(later, later);
    expect(
      items.map(({ reminderId, dueAt, missedSlots, missedSlotsLowerBound }) => ({
        reminderId,
        dueAt,
        missedSlots,
        missedSlotsLowerBound,
      })),
    ).toEqual([
      {
        reminderId: ids.coalesce,
        dueAt: new Date(T0 + 60_000).toISOString(),
        missedSlots: MAX_COUNTED_SLOTS,
        missedSlotsLowerBound: true,
      },
      { reminderId: ids.run_once, dueAt: latest, missedSlots: 1, missedSlotsLowerBound: undefined },
    ]);
    expect(runs(ledger, ids)).toEqual({
      coalesce: [`coalesce:${T0 + 60_000} completed ${MAX_COUNTED_SLOTS}`],
      run_once: [
        `skip:${T0 + 60_000} skipped ${MAX_COUNTED_SLOTS - 1}`,
        `slot:${later - 30_000} completed 1`,
      ],
      skip: [`skip:${T0 + 60_000} skipped ${MAX_COUNTED_SLOTS}`],
    });
    for (const reminder of ledger.reminders.scheduled())
      expect(reminder.dueAt).toBe(new Date(later + 30_000).toISOString());
    ledger.close();

    ledger = new Ledger(path);
    cleanups.push(() => ledger.close());
    expect(ledger.reminders.fireDue(later + 1000, later + 1000)).toEqual([]);
  });

  test("run_once after a long weekend outage delivers the last weekday slot", () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    const monday = Date.parse("2026-12-07T00:00:00Z");
    ledger.reminders.create(
      { title: "Weekdays", cron: "* * * * 1-5", timezone: "UTC", missedRunPolicy: "run_once" },
      monday,
    );
    const sunday = Date.parse("2026-12-13T12:00:00Z");
    expect(ledger.reminders.fireDue(sunday, sunday)).toMatchObject([
      { dueAt: "2026-12-11T23:59:00.000Z", missedSlots: 1 },
    ]);
    expect(
      ledger.database
        .query("SELECT occurrence_key, slot_count_lower_bound FROM routine_runs ORDER BY due_at")
        .all(),
    ).toEqual([
      { occurrence_key: `skip:${monday + 60_000}`, slot_count_lower_bound: 1 },
      { occurrence_key: `slot:${Date.parse("2026-12-11T23:59:00Z")}`, slot_count_lower_bound: 0 },
    ]);
    expect(ledger.reminders.scheduled()[0]!.dueAt).toBe("2026-12-14T00:00:00.000Z");
  });

  test("edits keep run state unless the schedule changes, and stale or deleted edits fail", () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    const { reminder } = ledger.reminders.create(
      { title: "Daily", cron: "0 9 * * *", timezone: MADRID },
      nineInMadrid(13),
    );
    ledger.reminders.fireDue(nineInMadrid(14), nineInMadrid(13));
    const fired = ledger.reminders.scheduled()[0]!;
    expect(fired).toMatchObject({
      revision: 1,
      runCount: 1,
      dueAt: new Date(nineInMadrid(15)).toISOString(),
    });

    // Tuesday 09:00 is due but not yet fired; renaming must not skip it.
    const renamed = ledger.reminders.update(
      reminder.id,
      { revision: 1, title: "Stand-up", missedRunPolicy: "skip" },
      nineInMadrid(15) + HOUR,
    );
    expect(renamed).toEqual({ ...fired, title: "Stand-up", missedRunPolicy: "skip", revision: 2 });
    expect(() =>
      ledger.reminders.update(reminder.id, { revision: 1, title: "Stale" }, nineInMadrid(14)),
    ).toThrow(ReminderConflictError);

    const moved = ledger.reminders.update(
      reminder.id,
      { revision: 2, cron: "30 17 * * *" },
      nineInMadrid(15) + HOUR,
    );
    expect(moved).toMatchObject({
      cron: "30 17 * * *",
      dueAt: "2026-12-15T16:30:00.000Z",
      runCount: 1,
      revision: 3,
    });
    expect(() =>
      ledger.reminders.update(reminder.id, { revision: 3, cron: "0 0 30 2 *" }, nineInMadrid(14)),
    ).toThrow("cron never fires");
    expect(() =>
      ledger.reminders.create({ title: "Bad", cron: "0 9 * * mon-fri-sat", timezone: MADRID }, T0),
    ).toThrow("cron is invalid");
    expect(() =>
      ledger.reminders.create({ title: "Macro", cron: "@hourly", timezone: MADRID }, T0),
    ).toThrow("five fields");
    expect(() =>
      ledger.reminders.create(
        { title: "Both", cron: "0 9 * * *", dueAt: "2030-01-01T00:00:00Z" },
        T0,
      ),
    ).toThrow("exactly one");

    expect(ledger.reminders.cancel(reminder.id, nineInMadrid(16))).toBe(true);
    expect(() =>
      ledger.reminders.update(reminder.id, { revision: 3, title: "Back" }, nineInMadrid(14)),
    ).toThrow(ReminderNotFoundError);
    expect(ledger.reminders.scheduled()).toEqual([]);
    // The delivered item keeps what it showed through the rename and the deletion.
    const [item] = ledger.reminders.unacknowledged();
    expect(item).toMatchObject({ reminderId: reminder.id, title: "Daily", timezone: MADRID });
    expect(ledger.reminders.acknowledge(item!.id, nineInMadrid(16))).toBe(true);
    expect(ledger.reminders.unacknowledged()).toEqual([]);
  });

  test("a replayed create of a cancelled reminder is gone, durably, for both kinds", async () => {
    const path = await ledgerPath();
    const authenticate = (request: Request) =>
      request.headers.get("authorization") === `Bearer ${DESKTOP}`
        ? { kind: "admin" as const }
        : false;
    let service = createControlService({ ledgerPath: path, authenticate });
    let base = `http://127.0.0.1:${service.server.port}`;
    const creates = {
      once: JSON.stringify({
        title: "Once",
        dueAt: new Date(Date.now() + HOUR).toISOString(),
        clientRequestId: "once-1",
      }),
      recurring: JSON.stringify({
        title: "Daily",
        cron: "0 9 * * *",
        timezone: MADRID,
        clientRequestId: "daily-1",
      }),
    };
    for (const body of Object.values(creates)) {
      const created = await call(base, DESKTOP, "/v1/reminders", { method: "POST", body });
      const { reminder } = (await created.json()) as { reminder: { id: string } };
      const route = `/v1/reminders/${reminder.id}`;
      expect((await call(base, DESKTOP, route, { method: "DELETE" })).status).toBe(204);
      expect((await call(base, DESKTOP, route, { method: "DELETE" })).status).toBe(404);
    }
    await service.close();

    service = createControlService({ ledgerPath: path, authenticate });
    cleanups.push(() => service.close());
    base = `http://127.0.0.1:${service.server.port}`;
    for (const body of Object.values(creates)) {
      const replay = await call(base, DESKTOP, "/v1/reminders", { method: "POST", body });
      expect(replay.status).toBe(410);
      expect(await replay.json()).toMatchObject({ error: { code: "gone" } });
    }
    expect(await (await call(base, DESKTOP, "/v1/reminders")).json()).toEqual({
      reminders: [],
      pausedReminders: [],
      items: [],
    });
    const fresh = await call(base, DESKTOP, "/v1/reminders", {
      method: "POST",
      body: creates.recurring.replace("daily-1", "daily-2"),
    });
    expect(fresh.status).toBe(201);
  });

  test("the daemon API creates, edits and deletes a recurring reminder", async () => {
    const service = createControlService({
      ledgerPath: await ledgerPath(),
      authenticate: (request) =>
        request.headers.get("authorization") === `Bearer ${DESKTOP}` ? { kind: "admin" } : false,
    });
    cleanups.push(() => service.close());
    const base = `http://127.0.0.1:${service.server.port}`;
    const created = await call(base, DESKTOP, "/v1/reminders", {
      method: "POST",
      body: JSON.stringify({ title: "Stand-up", cron: "0 9 * * 1-5", timezone: MADRID }),
    });
    expect(created.status).toBe(201);
    const { reminder } = (await created.json()) as { reminder: { id: string; revision: number } };
    expect(reminder).toMatchObject({
      kind: "recurring",
      cron: "0 9 * * 1-5",
      missedRunPolicy: "coalesce",
      revision: 1,
      runCount: 0,
    });
    reminderListResponseSchema.parse(await (await call(base, DESKTOP, "/v1/reminders")).json());
    const route = `/v1/reminders/${reminder.id}`;
    const patch = (body: unknown) =>
      call(base, DESKTOP, route, { method: "PATCH", body: JSON.stringify(body) });
    const edited = await patch({ revision: 1, missedRunPolicy: "run_once" });
    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({
      reminder: { missedRunPolicy: "run_once", revision: 2 },
    });
    expect((await patch({ revision: 1, title: "Stale" })).status).toBe(409);
    expect((await patch({ revision: 2, cron: null })).status).toBe(400);
    const wrongType = await call(base, DESKTOP, "/v1/reminders", {
      method: "POST",
      body: JSON.stringify({ title: "Typed", cron: "0 9 * * *", dueAt: 7, missedRunPolicy: false }),
    });
    expect(wrongType.status).toBe(400);
    expect((await patch({ revision: 2, missedRunPolicy: "sometimes" })).status).toBe(400);
    expect((await call(base, DESKTOP, route, { method: "DELETE" })).status).toBe(204);
    expect((await patch({ revision: 2, title: "Gone" })).status).toBe(404);
    expect(await (await call(base, DESKTOP, "/v1/reminders")).json()).toEqual({
      reminders: [],
      pausedReminders: [],
      items: [],
    });
  });
});

describe("manual runs", () => {
  test("a manual run of a one-shot leaves its scheduled firing and due time alone", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    const { reminder } = ledger.reminders.create(
      { title: "Call the vet", dueAt: new Date(T0 + HOUR).toISOString(), timezone: "Europe/Oslo" },
      T0,
    );
    const first = ledger.reminders.runNow(reminder.id, "run-1", T0 + 1000);
    expect(first).toEqual({
      created: true,
      item: {
        id: expect.any(String),
        reminderId: reminder.id,
        title: "Call the vet",
        dueAt: new Date(T0 + 1000).toISOString(),
        timezone: "Europe/Oslo",
        firedAt: new Date(T0 + 1000).toISOString(),
        overdue: false,
        missedSlots: 0,
        manual: true,
      },
    });
    expect(ledger.reminders.runNow(reminder.id, " run-1 ", T0 + 2000)).toEqual({
      ...first,
      created: false,
    });
    expect(ledger.reminders.scheduled()).toMatchObject([
      { id: reminder.id, dueAt: new Date(T0 + HOUR).toISOString(), runCount: 1 },
    ]);
    ledger.close();

    // After a restart the retry still finds its run, and the clock fires the original occurrence.
    ledger = new Ledger(path);
    cleanups.push(() => ledger.close());
    expect(ledger.reminders.runNow(reminder.id, "run-1", T0 + 3000)).toEqual({
      ...first,
      created: false,
    });
    const clock = new ReminderClock(ledger.reminders, { now: () => T0 + HOUR });
    clock.start();
    clock.stop();
    const items = clock.list().items;
    expect(items).toEqual([
      first.item,
      {
        id: expect.any(String),
        reminderId: reminder.id,
        title: "Call the vet",
        dueAt: new Date(T0 + HOUR).toISOString(),
        timezone: "Europe/Oslo",
        firedAt: new Date(T0 + HOUR).toISOString(),
        overdue: false,
        missedSlots: 0,
      },
    ]);
    // Spent: a new manual run has nothing to run, but the earlier request still answers.
    expect(() => ledger.reminders.runNow(reminder.id, "run-2", T0 + HOUR + 1)).toThrow(
      ReminderNotFoundError,
    );
    expect(ledger.reminders.runNow(reminder.id, "run-1", T0 + HOUR + 1).item).toEqual(first.item);
    expect(() => ledger.reminders.runNow(reminder.id, " ", T0)).toThrow("clientRequestId");
  });

  test("a manual run of a recurring reminder is its own occurrence beside the clock's", async () => {
    const path = await ledgerPath();
    const first = new Ledger(path);
    const second = new Ledger(path);
    cleanups.push(() => {
      first.close();
      second.close();
    });
    const { reminder } = first.reminders.create(
      { title: "Stand up", cron: "0 9 * * *", timezone: MADRID, missedRunPolicy: "skip" },
      nineInMadrid(10),
    );
    // Two daemons take the same retried request: one item between them.
    const manual = first.reminders.runNow(reminder.id, "now", nineInMadrid(11) - HOUR);
    expect(second.reminders.runNow(reminder.id, "now", nineInMadrid(11) - HOUR + 5)).toEqual({
      ...manual,
      created: false,
    });
    expect(second.reminders.scheduled()[0]).toMatchObject({
      dueAt: new Date(nineInMadrid(11)).toISOString(),
      runCount: 1,
      lastFiredAt: new Date(nineInMadrid(11) - HOUR).toISOString(),
    });
    // The 09:00 slot is still on time and is not treated as already run.
    const fired = second.reminders.fireDue(nineInMadrid(11), nineInMadrid(10));
    expect(fired).toMatchObject([
      { dueAt: new Date(nineInMadrid(11)).toISOString(), overdue: false, missedSlots: 0 },
    ]);
    expect(fired[0]).not.toHaveProperty("manual");
    expect(first.reminders.unacknowledged().map(({ id }) => id)).toEqual([
      manual.item.id,
      fired[0]!.id,
    ]);
    expect(first.reminders.scheduled()[0]).toMatchObject({
      dueAt: new Date(nineInMadrid(12)).toISOString(),
      runCount: 2,
    });
  });

  test("the daemon API runs a reminder now, and its item outlives cancellation", async () => {
    const path = await ledgerPath();
    const authenticate = (request: Request) =>
      request.headers.get("authorization") === `Bearer ${DESKTOP}`
        ? { kind: "admin" as const }
        : false;
    let service = createControlService({ ledgerPath: path, authenticate });
    let base = `http://127.0.0.1:${service.server.port}`;
    const run = (id: string, body: unknown) =>
      call(base, DESKTOP, `/v1/reminders/${id}/run`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    const reminders: Record<"once" | "recurring", { id: string; dueAt: string }> = {
      once: (
        (await (
          await call(base, DESKTOP, "/v1/reminders", {
            method: "POST",
            body: JSON.stringify({
              title: "Once",
              dueAt: new Date(Date.now() + HOUR).toISOString(),
            }),
          })
        ).json()) as { reminder: { id: string; dueAt: string } }
      ).reminder,
      recurring: (
        (await (
          await call(base, DESKTOP, "/v1/reminders", {
            method: "POST",
            body: JSON.stringify({ title: "Daily", cron: "0 9 * * *", timezone: MADRID }),
          })
        ).json()) as { reminder: { id: string; dueAt: string } }
      ).reminder,
    };
    const items: Record<string, unknown> = {};
    for (const [kind, reminder] of Object.entries(reminders)) {
      expect((await run(reminder.id, {})).status).toBe(400);
      expect((await run(reminder.id, { clientRequestId: 7 })).status).toBe(400);
      const created = await run(reminder.id, { clientRequestId: `${kind}-run` });
      expect(created.status).toBe(201);
      const { item } = (await created.json()) as { item: { id: string; manual: boolean } };
      expect(item).toMatchObject({ reminderId: reminder.id, manual: true, overdue: false });
      items[kind] = item;
      const retry = await run(reminder.id, { clientRequestId: `${kind}-run` });
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ item });
      // The clients' parser keeps the marker on the first delivery and on the replayed one.
      const parsed = reminderListResponseSchema.parse(
        await (await call(base, DESKTOP, "/v1/reminders")).json(),
      );
      expect(parsed.items.find(({ id }) => id === item.id)?.manual).toBe(true);
      const route = `/v1/reminders/${reminder.id}`;
      expect((await call(base, DESKTOP, route, { method: "DELETE" })).status).toBe(204);
    }
    expect((await run(crypto.randomUUID(), { clientRequestId: "x" })).status).toBe(404);
    await service.close();

    service = createControlService({ ledgerPath: path, authenticate });
    cleanups.push(() => service.close());
    base = `http://127.0.0.1:${service.server.port}`;
    const listed = reminderListResponseSchema.parse(
      await (await call(base, DESKTOP, "/v1/reminders")).json(),
    );
    expect(listed.reminders).toEqual([]);
    expect(listed.items.map(({ manual }) => manual)).toEqual([true, true]);
    expect(listed.items.map(({ id }) => id).toSorted()).toEqual(
      Object.values(items)
        .map((item) => (item as { id: string }).id)
        .toSorted(),
    );
    for (const [kind, reminder] of Object.entries(reminders)) {
      const replay = await run(reminder.id, { clientRequestId: `${kind}-run` });
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({ item: items[kind] });
      expect((await run(reminder.id, { clientRequestId: `${kind}-new` })).status).toBe(404);
      const { id } = items[kind] as { id: string };
      expect(
        (await call(base, DESKTOP, `/v1/reminder-items/${id}/ack`, { method: "POST" })).status,
      ).toBe(204);
    }
    // Acknowledged and cancelled, the original request still answers with its item.
    for (const [kind, reminder] of Object.entries(reminders)) {
      const replay = await run(reminder.id, { clientRequestId: `${kind}-run` });
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({ item: items[kind] });
    }
    expect(await (await call(base, DESKTOP, "/v1/reminders")).json()).toEqual({
      reminders: [],
      pausedReminders: [],
      items: [],
    });
  });

  test("request IDs SQLite cannot store exactly, and a busy store, are refused distinctly", async () => {
    const path = await ledgerPath();
    const ledger = new Ledger(path);
    ledger.database.exec("PRAGMA busy_timeout = 50");
    const service = createControlService({
      ledger,
      authenticate: (request) =>
        request.headers.get("authorization") === `Bearer ${DESKTOP}` ? { kind: "admin" } : false,
    });
    cleanups.push(async () => {
      await service.close();
      ledger.close();
    });
    const base = `http://127.0.0.1:${service.server.port}`;
    const post = (route: string, body: unknown) =>
      call(base, DESKTOP, route, { method: "POST", body: JSON.stringify(body) });
    const created = await post("/v1/reminders", {
      title: "Daily",
      cron: "0 9 * * *",
      timezone: MADRID,
    });
    const { reminder } = (await created.json()) as { reminder: { id: string } };
    const route = `/v1/reminders/${reminder.id}/run`;
    // A lone surrogate would be stored as U+FFFD and swallow that later, distinct request.
    expect((await post(route, { clientRequestId: "\ud800" })).status).toBe(400);
    // U+FFFD itself and a well-formed surrogate pair are ordinary, distinct IDs.
    expect((await post(route, { clientRequestId: "\ufffd" })).status).toBe(201);
    expect((await post(route, { clientRequestId: "\ud83d\ude00" })).status).toBe(201);
    const lone = { title: "Once", cron: "0 9 * * *", clientRequestId: "a\udfff" };
    expect((await post("/v1/reminders", lone)).status).toBe(400);

    const other = new Ledger(path);
    other.database.exec("BEGIN IMMEDIATE");
    try {
      const locked = await post(route, { clientRequestId: "while-locked" });
      expect(locked.status).toBe(503);
      expect(await locked.json()).toMatchObject({ error: { code: "unavailable" } });
      expect(
        (await call(base, DESKTOP, `/v1/reminders/${reminder.id}`, { method: "DELETE" })).status,
      ).toBe(503);
    } finally {
      other.database.exec("ROLLBACK");
      other.close();
    }
    // Retrying with the same ID after the transient 503 delivers exactly one item.
    const retried = await post(route, { clientRequestId: "while-locked" });
    expect(retried.status).toBe(201);
    const { item } = (await retried.json()) as { item: { id: string } };
    const again = await post(route, { clientRequestId: "while-locked" });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { item: { id: string } }).item.id).toBe(item.id);
    expect(
      reminderListResponseSchema
        .parse(await (await call(base, DESKTOP, "/v1/reminders")).json())
        .items.map(({ manual }) => manual),
    ).toEqual([true, true, true]);
  });
});

/** The routes over a ledger of its own, for a desktop and a phone. */
async function served() {
  const path = await ledgerPath();
  const ledger = new Ledger(path);
  ledger.database.exec("PRAGMA busy_timeout = 50");
  const qr = androidEnrollmentQrSchema.parse(
    JSON.parse(
      ledger.createAndroidEnrollmentTicket({
        origin: "https://overseer.example.ts/",
        displayName: "Test phone",
      }).payload,
    ),
  );
  ledger.enrollAndroidDevice({
    ticket: qr.ticket,
    deviceId: "8aacdf44-29aa-4a1f-bd7d-45f5d62c9c4e",
    displayName: qr.displayName,
    credential: PHONE,
  });
  const service = createControlService({
    ledger,
    authenticate: (request) => {
      const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      if (token === DESKTOP) return { kind: "admin" };
      const device = ledger.authenticateAndroidDevice(token);
      return device ? { kind: "device", deviceId: device.deviceId } : false;
    },
  });
  cleanups.push(async () => {
    await service.close();
    ledger.close();
  });
  const base = `http://127.0.0.1:${service.server.port}`;
  return { path, ledger, base };
}

describe("ledger contention", () => {
  const BUSY = {
    error: { code: "unavailable", message: "The ledger is busy; retry the request" },
  };
  const RULE = JSON.stringify({ name: "Builds", source: "any", action: "badge" });
  const CREATE = JSON.stringify({ title: "Daily", cron: "0 9 * * *", clientRequestId: "c1" });

  test("with the log, a peer that writes keeps no read waiting, and one that reads no write", async () => {
    const { path, base } = await served();
    const peer = new Database(path);
    const create = () => call(base, DESKTOP, "/v1/reminders", { method: "POST", body: CREATE });

    peer.exec("BEGIN EXCLUSIVE");
    try {
      for (const token of [DESKTOP, PHONE])
        expect((await call(base, token, "/v1/reminders")).status).toBe(200);
      const blocked = await create();
      expect(blocked.status).toBe(503);
      expect(await blocked.json()).toEqual(BUSY);
    } finally {
      peer.exec("ROLLBACK");
    }

    peer.exec("BEGIN");
    peer.query("SELECT count(*) FROM routines").get();
    try {
      expect((await create()).status).toBe(201);
    } finally {
      peer.exec("COMMIT");
      peer.close();
    }
  });

  // A ledger keeps its rollback journal if someone was in it when the daemon started.
  test("without the log, a held lock is a retryable 503 on every route, never a client error", async () => {
    const { path, ledger, base } = await served();
    ledger.database.exec("PRAGMA journal_mode = DELETE");

    // Unlocked, malformed requests and unknown tokens keep their own answers.
    const malformed = await call(base, DESKTOP, "/v1/watch-rules", { method: "POST", body: "{" });
    expect(malformed.status).toBe(400);
    expect((await call(base, "not-a-token", "/v1/reminders")).status).toBe(401);
    expect((await call(base, PHONE, "/v1/reminders")).status).toBe(200);

    // A peer holds the lock exclusively: reads, device authentication and a non-reminder write
    // are all contention, not the caller's fault.
    const peer = new Database(path);
    peer.exec("BEGIN EXCLUSIVE");
    try {
      for (const [token, route, init] of [
        [DESKTOP, "/v1/reminders", {}],
        [PHONE, "/v1/reminders", {}],
        [DESKTOP, "/v1/watch-rules", { method: "POST", body: RULE }],
        // Session-scoped routes whose own checks used to answer 404 and 403.
        [DESKTOP, "/v1/sessions/voice-1/assets/asset-1", {}],
        [DESKTOP, "/v1/sessions/voice-1/operator-model", {}],
      ] as const) {
        const response = await call(base, token, route, init);
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual(BUSY);
      }
      // A body that never reaches the ledger is still the caller's fault.
      expect(
        (await call(base, DESKTOP, "/v1/watch-rules", { method: "POST", body: "{" })).status,
      ).toBe(400);
    } finally {
      peer.exec("ROLLBACK");
    }

    // A peer reading keeps a write from committing; it is rolled back and a retry applies once.
    peer.exec("BEGIN");
    peer.query("SELECT count(*) FROM routines").get();
    try {
      const blocked = await call(base, DESKTOP, "/v1/reminders", { method: "POST", body: CREATE });
      expect(blocked.status).toBe(503);
      expect(await blocked.json()).toEqual(BUSY);
    } finally {
      peer.exec("COMMIT");
      peer.close();
    }
    const retried = await call(base, DESKTOP, "/v1/reminders", { method: "POST", body: CREATE });
    expect(retried.status).toBe(201);
    const again = await call(base, DESKTOP, "/v1/reminders", { method: "POST", body: CREATE });
    expect(again.status).toBe(200);
    expect(
      ((await (await call(base, PHONE, "/v1/reminders")).json()) as { reminders: [] }).reminders,
    ).toHaveLength(1);
  });
});

test("attachments recover when the ledger was busy during their startup sweep", async () => {
  const path = await ledgerPath();
  const ledger = new Ledger(path);
  ledger.database.exec("PRAGMA busy_timeout = 50");
  // With the log the sweep's read would not have to wait.
  ledger.database.exec("PRAGMA journal_mode = DELETE");
  const service = createControlService({
    ledger,
    authenticate: (request) =>
      request.headers.get("authorization") === `Bearer ${DESKTOP}` ? { kind: "admin" } : false,
  });
  // Taken before the attachment store's sweep runs, after its directory is created.
  const peer = new Database(path);
  peer.exec("BEGIN EXCLUSIVE");
  cleanups.push(async () => {
    await service.close();
    ledger.close();
  });
  const base = `http://127.0.0.1:${service.server.port}`;
  const asset = "/v1/sessions/voice-1/assets/asset-1";
  expect((await call(base, DESKTOP, asset)).status).toBe(503);
  peer.exec("ROLLBACK");
  peer.close();
  // The sweep is retried rather than its failure cached: an unknown asset is simply not found.
  expect((await call(base, DESKTOP, asset)).status).toBe(404);
});

describe("shared wire contract", () => {
  test("the clients' parser keeps everything the daemon sends about both kinds", async () => {
    const ledger = new Ledger(":memory:");
    const long = Date.parse("2026-01-05T09:00:00.000Z");
    const { reminder: daily } = ledger.reminders.create(
      { title: "Every minute", cron: "* * * * *", timezone: "UTC", missedRunPolicy: "coalesce" },
      long,
    );
    // An outage past the counting bound leaves a coalesced item with a lower-bound count.
    ledger.reminders.fireDue(long + 2000 * 60_000, long + 2000 * 60_000);
    ledger.reminders.runNow(daily.id, "manual-1", long + 2000 * 60_000 + 1);
    ledger.reminders.create(
      { title: "Once", dueAt: new Date(Date.now() + HOUR).toISOString(), timezone: MADRID },
      Date.now(),
    );
    const service = createControlService({
      ledger,
      authenticate: (request) =>
        request.headers.get("authorization") === `Bearer ${DESKTOP}` ? { kind: "admin" } : false,
    });
    cleanups.push(async () => {
      await service.close();
      ledger.close();
    });
    const raw = (await (
      await call(`http://127.0.0.1:${service.server.port}`, DESKTOP, "/v1/reminders")
    ).json()) as {
      reminders: Array<Record<string, unknown>>;
      items: Array<Record<string, unknown>>;
    };
    expect<unknown>(reminderListResponseSchema.parse(raw)).toEqual(raw);
    expect(raw.reminders.map(({ kind }) => kind).toSorted()).toEqual(["once", "recurring"]);
    expect(raw.reminders.find(({ kind }) => kind === "recurring")).toMatchObject({
      cron: "* * * * *",
      missedRunPolicy: "coalesce",
      revision: 1,
      runCount: expect.any(Number),
      lastFiredAt: expect.any(String),
    });
    expect(raw.items).toContainEqual(
      expect.objectContaining({ missedSlots: MAX_COUNTED_SLOTS, missedSlotsLowerBound: true }),
    );
    expect(raw.items).toContainEqual(expect.objectContaining({ manual: true, missedSlots: 0 }));
  });
});

describe("pausing and enabling", () => {
  test("a paused recurring reminder skips its slots, survives a restart, and resumes in its zone", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    // Paused across Madrid's spring change (29 March 2026): 09:00 moves from 08:00Z to 07:00Z.
    const { reminder } = ledger.reminders.create(
      { title: "Stand up", cron: "0 9 * * *", timezone: MADRID, missedRunPolicy: "coalesce" },
      Date.parse("2026-03-20T12:00:00Z"),
    );
    const paused = ledger.reminders.update(
      reminder.id,
      { revision: 1, enabled: false },
      Date.parse("2026-03-21T12:00:00Z"),
    );
    expect(paused).toEqual({
      id: reminder.id,
      kind: "recurring",
      title: "Stand up",
      timezone: MADRID,
      createdAt: "2026-03-20T12:00:00.000Z",
      revision: 2,
      runCount: 0,
      cron: "0 9 * * *",
      missedRunPolicy: "coalesce",
      pausedAt: "2026-03-21T12:00:00.000Z",
    });
    expect(ledger.reminders.scheduled()).toEqual([]);
    expect(ledger.reminders.nextDueAt()).toBeUndefined();
    // Pausing again keeps the original pause time.
    expect(
      ledger.reminders.update(
        reminder.id,
        { revision: 2, enabled: false },
        Date.parse("2026-03-22T12:00:00Z"),
      ),
    ).toMatchObject({ revision: 3, pausedAt: "2026-03-21T12:00:00.000Z" });
    ledger.close();

    ledger = new Ledger(path);
    cleanups.push(() => ledger.close());
    // A week of slots passes while paused, with the daemon running throughout: none fire.
    expect(
      ledger.reminders.fireDue(
        Date.parse("2026-03-28T12:00:00Z"),
        Date.parse("2026-03-20T12:00:00Z"),
      ),
    ).toEqual([]);
    expect(ledger.reminders.paused()).toMatchObject([{ id: reminder.id, revision: 3 }]);
    const enabled = ledger.reminders.update(
      reminder.id,
      { revision: 3, enabled: true },
      Date.parse("2026-03-28T12:00:00Z"),
    );
    expect(enabled).toMatchObject({ dueAt: "2026-03-29T07:00:00.000Z", revision: 4 });
    expect(enabled).not.toHaveProperty("pausedAt");
    expect(ledger.reminders.paused()).toEqual([]);
    expect(
      ledger.reminders.fireDue(
        Date.parse("2026-03-29T07:00:00Z"),
        Date.parse("2026-03-20T12:00:00Z"),
      ),
    ).toMatchObject([{ dueAt: "2026-03-29T07:00:00.000Z", overdue: false, missedSlots: 0 }]);
  });

  test("a paused one-shot keeps its due time, and cannot be enabled once it has passed", () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    const create = (title: string) =>
      ledger.reminders.create({ title, dueAt: new Date(T0 + 2 * HOUR).toISOString() }, T0).reminder;
    const early = create("Early");
    const late = create("Late");
    for (const { id } of [early, late])
      expect(ledger.reminders.update(id, { revision: 1, enabled: false }, T0)).toMatchObject({
        dueAt: new Date(T0 + 2 * HOUR).toISOString(),
        pausedAt: new Date(T0).toISOString(),
      });
    expect(
      ledger.reminders.update(early.id, { revision: 2, enabled: true }, T0 + HOUR),
    ).toMatchObject({ dueAt: new Date(T0 + 2 * HOUR).toISOString(), revision: 3 });
    expect(ledger.reminders.fireDue(T0 + 2 * HOUR, T0)).toMatchObject([
      { reminderId: early.id, overdue: false },
    ]);
    expect(() =>
      ledger.reminders.update(late.id, { revision: 2, enabled: true }, T0 + 3 * HOUR),
    ).toThrow("dueAt has passed");
    expect(ledger.reminders.paused()).toMatchObject([{ id: late.id, revision: 2 }]);
  });

  test("a paused reminder can be edited, run now, cancelled, and replayed without waking", () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    const { reminder } = ledger.reminders.create(
      { title: "Water plants", cron: "0 9 * * *", timezone: MADRID, clientRequestId: "plants" },
      nineInMadrid(10),
    );
    ledger.reminders.update(reminder.id, { revision: 1, enabled: false }, nineInMadrid(10) + 1);
    expect(() =>
      ledger.reminders.update(reminder.id, { revision: 1, enabled: true }, nineInMadrid(11)),
    ).toThrow(ReminderConflictError);
    // Edits leave it paused, including a new schedule.
    expect(
      ledger.reminders.update(
        reminder.id,
        { revision: 2, title: "Water the plants", cron: "0 18 * * *" },
        nineInMadrid(11),
      ),
    ).toMatchObject({
      title: "Water the plants",
      cron: "0 18 * * *",
      revision: 3,
      pausedAt: expect.any(String),
    });
    expect(() =>
      ledger.reminders.update(reminder.id, { revision: 3, cron: "0 0 30 2 *" }, nineInMadrid(11)),
    ).toThrow("cron never fires");
    // A manual run delivers once, and adds no automatic occurrence.
    const { item } = ledger.reminders.runNow(reminder.id, "now", nineInMadrid(11) + 5);
    expect(item).toMatchObject({ manual: true, title: "Water the plants" });
    expect(ledger.reminders.paused()).toMatchObject([{ id: reminder.id, runCount: 1 }]);
    expect(ledger.reminders.nextDueAt()).toBeUndefined();
    expect(ledger.reminders.fireDue(nineInMadrid(13), nineInMadrid(10))).toEqual([]);
    // A replayed create returns it as it is, still paused.
    expect(
      ledger.reminders.create(
        { title: "Water plants", cron: "0 9 * * *", timezone: MADRID, clientRequestId: "plants" },
        nineInMadrid(12),
      ),
    ).toMatchObject({
      created: false,
      reminder: { id: reminder.id, pausedAt: expect.any(String) },
    });
    expect(ledger.reminders.cancel(reminder.id, nineInMadrid(12))).toBe(true);
    expect(ledger.reminders.paused()).toEqual([]);
    expect(ledger.reminders.cancel(reminder.id, nineInMadrid(12))).toBe(false);
    expect(() =>
      ledger.reminders.update(reminder.id, { revision: 3, enabled: true }, nineInMadrid(12)),
    ).toThrow(ReminderNotFoundError);
    expect(() =>
      ledger.reminders.create(
        { title: "Water plants", cron: "0 9 * * *", timezone: MADRID, clientRequestId: "plants" },
        nineInMadrid(12),
      ),
    ).toThrow(ReminderGoneError);
    expect(ledger.reminders.unacknowledged()).toEqual([item]);
    expect(ledger.reminders.runNow(reminder.id, "now", nineInMadrid(12)).item).toEqual(item);
  });

  test("pausing when a slot is due but the timer has not run yet settles that slot first", () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    let now = T0 - 10_000;
    const fired: ReminderItem[] = [];
    const clock = new ReminderClock(ledger.reminders, {
      now: () => now,
      onFired: (items) => fired.push(...items),
    });
    const { reminder: minute } = ledger.reminders.create(
      { title: "Every minute", cron: "* * * * *", timezone: "UTC" },
      T0 - 30_000,
    );
    const { reminder: once } = ledger.reminders.create(
      { title: "Once", dueAt: new Date(T0).toISOString() },
      T0 - HOUR,
    );
    clock.start();
    cleanups.push(() => clock.stop());
    expect(fired).toEqual([]);
    // Woken late: both are due, and the timer has not fired yet when the pause arrives.
    now = T0 + 20_000;
    expect(clock.update(minute.id, { revision: 1, enabled: false })).toMatchObject({
      pausedAt: new Date(T0 + 20_000).toISOString(),
      runCount: 1,
    });
    expect(fired.map(({ reminderId, dueAt }) => [reminderId, dueAt])).toEqual(
      expect.arrayContaining([
        [minute.id, new Date(T0).toISOString()],
        [once.id, new Date(T0).toISOString()],
      ]),
    );
    // The one-shot was delivered, so there is nothing left to pause.
    expect(() => clock.update(once.id, { revision: 1, enabled: false })).toThrow(
      ReminderNotFoundError,
    );
    expect(clock.list().items).toHaveLength(2);
  });

  test("a populated schema 37 ledger upgrades to pausable reminders", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    const { reminder } = ledger.reminders.create(
      { title: "Daily", cron: "0 9 * * *", timezone: MADRID, clientRequestId: "daily" },
      nineInMadrid(10),
    );
    const [fired] = ledger.reminders.fireDue(nineInMadrid(11), nineInMadrid(10));
    ledger.database.exec("ALTER TABLE routines DROP COLUMN paused_at; PRAGMA user_version = 37;");
    ledger.close();

    ledger = new Ledger(path);
    cleanups.push(() => ledger.close());
    expect(ledger.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(ledger.reminders.scheduled()).toMatchObject([
      { id: reminder.id, dueAt: new Date(nineInMadrid(12)).toISOString(), runCount: 1 },
    ]);
    expect(ledger.reminders.paused()).toEqual([]);
    expect(ledger.reminders.unacknowledged()).toEqual([fired!]);
    expect(
      ledger.reminders.create({ title: "x", cron: "0 9 * * *", clientRequestId: "daily" }, 0),
    ).toMatchObject({ created: false, reminder: { id: reminder.id } });
    expect(
      ledger.reminders.update(reminder.id, { revision: 1, enabled: false }, nineInMadrid(11)),
    ).toMatchObject({ pausedAt: new Date(nineInMadrid(11)).toISOString() });
  });

  test("the daemon API pauses and enables a reminder across a restart", async () => {
    const path = await ledgerPath();
    const authenticate = (request: Request) =>
      request.headers.get("authorization") === `Bearer ${DESKTOP}`
        ? { kind: "admin" as const }
        : false;
    let service = createControlService({ ledgerPath: path, authenticate });
    let base = `http://127.0.0.1:${service.server.port}`;
    const created = await call(base, DESKTOP, "/v1/reminders", {
      method: "POST",
      body: JSON.stringify({ title: "Daily", cron: "0 9 * * *", timezone: MADRID }),
    });
    const { reminder } = (await created.json()) as { reminder: { id: string; dueAt: string } };
    const once = (await (
      await call(base, DESKTOP, "/v1/reminders", {
        method: "POST",
        body: JSON.stringify({ title: "Once", dueAt: new Date(Date.now() + HOUR).toISOString() }),
      })
    ).json()) as { reminder: { id: string } };
    const patch = (id: string, body: unknown) =>
      call(base, DESKTOP, `/v1/reminders/${id}`, { method: "PATCH", body: JSON.stringify(body) });
    expect((await patch(reminder.id, { revision: 1, enabled: "no" })).status).toBe(400);
    const paused = await patch(reminder.id, { revision: 1, enabled: false });
    expect(paused.status).toBe(200);
    expect(await paused.json()).toMatchObject({
      reminder: { id: reminder.id, pausedAt: expect.any(String), revision: 2 },
    });
    expect((await patch(reminder.id, { revision: 1, enabled: true })).status).toBe(409);
    await call(base, DESKTOP, `/v1/reminders/${reminder.id}/run`, {
      method: "POST",
      body: JSON.stringify({ clientRequestId: "now" }),
    });
    await service.close();

    service = createControlService({ ledgerPath: path, authenticate });
    cleanups.push(() => service.close());
    base = `http://127.0.0.1:${service.server.port}`;
    const raw = (await (await call(base, DESKTOP, "/v1/reminders")).json()) as {
      reminders: Array<{ id: string; dueAt: string }>;
      pausedReminders: Array<Record<string, unknown>>;
      items: unknown[];
    };
    // Every active entry still has a due time, so clients that require one keep working.
    expect(raw.reminders.map(({ id }) => id)).toEqual([once.reminder.id]);
    expect(raw.pausedReminders).toEqual([
      expect.objectContaining({ id: reminder.id, kind: "recurring", runCount: 1 }),
    ]);
    expect(raw.pausedReminders[0]).not.toHaveProperty("dueAt");
    expect<unknown>(reminderListResponseSchema.parse(raw)).toEqual(raw);
    const enabled = await patch(reminder.id, { revision: 2, enabled: true });
    expect(enabled.status).toBe(200);
    expect(await enabled.json()).toEqual({
      reminder: expect.objectContaining({
        id: reminder.id,
        dueAt: expect.any(String),
        revision: 3,
      }),
    });
    const after = (await (await call(base, DESKTOP, "/v1/reminders")).json()) as {
      reminders: Array<{ id: string }>;
      pausedReminders: unknown[];
    };
    expect(after.reminders.map(({ id }) => id).toSorted()).toEqual(
      [reminder.id, once.reminder.id].toSorted(),
    );
    expect(after.pausedReminders).toEqual([]);

    // A paused one-shot whose time passes cannot be enabled; a replayed create shows it paused,
    // and deleting it stops it once.
    const soonBody = JSON.stringify({
      title: "Soon",
      dueAt: new Date(Date.now() + 60_000).toISOString(),
      clientRequestId: "soon",
    });
    const soon = (await (
      await call(base, DESKTOP, "/v1/reminders", { method: "POST", body: soonBody })
    ).json()) as { reminder: { id: string } };
    expect((await patch(soon.reminder.id, { revision: 1, enabled: false })).status).toBe(200);
    const replay = await call(base, DESKTOP, "/v1/reminders", { method: "POST", body: soonBody });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      reminder: { id: soon.reminder.id, pausedAt: expect.any(String) },
    });
    setSystemTime(Date.now() + 61_000);
    cleanups.push(() => void setSystemTime());
    const late = await patch(soon.reminder.id, { revision: 2, enabled: true });
    expect(late.status).toBe(400);
    expect(await late.json()).toMatchObject({ error: { code: "invalid_request" } });
    const route = `/v1/reminders/${soon.reminder.id}`;
    expect((await call(base, DESKTOP, route, { method: "DELETE" })).status).toBe(204);
    expect((await call(base, DESKTOP, route, { method: "DELETE" })).status).toBe(404);
  });
});

const NEW_YORK = "America/New_York";
const at = (offset: number) => new Date(T0 + offset).toISOString();

function rescheduleFixture() {
  const ledger = new Ledger(":memory:");
  cleanups.push(() => ledger.close());
  const move = (
    id: string,
    bound: { revision: number; nextDueAt: number },
    dueAt: number,
    now: number,
  ) =>
    ledger.database
      .transaction(() => ledger.reminders.rescheduleBound(id, bound, dueAt, now))
      .immediate();
  const occurrences = (id: string) =>
    ledger.database
      .query("SELECT occurrence_key FROM routine_runs WHERE routine_id = ? ORDER BY claimed_at")
      .all(id);
  return { ledger, move, occurrences };
}

describe("moving a one-shot an owner approved", () => {
  test("keeps its identity and history, and fires once at the new time only", () => {
    const { ledger, move, occurrences } = rescheduleFixture();
    const body = {
      title: "Call back",
      dueAt: at(2 * HOUR),
      timezone: NEW_YORK,
      clientRequestId: "move-1",
    };
    const { reminder } = ledger.reminders.create(body, T0);
    ledger.reminders.runNow(reminder.id, "manual-1", T0 + 1000);

    expect(
      move(reminder.id, { revision: 1, nextDueAt: T0 + 2 * HOUR }, T0 + 3 * HOUR, T0 + 60_000),
    ).toBe("moved");
    const moved = {
      id: reminder.id,
      kind: "once",
      title: "Call back",
      timezone: NEW_YORK,
      createdAt: at(0),
      revision: 2,
      runCount: 1,
      dueAt: at(3 * HOUR),
    };
    expect(ledger.reminders.scheduled()).toEqual([expect.objectContaining(moved)]);
    // Replaying the original create keeps the identity and shows where it now is.
    expect(ledger.reminders.create(body, T0 + 120_000)).toEqual({
      reminder: expect.objectContaining(moved),
      created: false,
    });

    expect(ledger.reminders.fireDue(T0 + 2 * HOUR, T0)).toEqual([]);
    expect(ledger.reminders.fireDue(T0 + 3 * HOUR, T0)).toMatchObject([
      { title: "Call back", dueAt: at(3 * HOUR), overdue: false },
    ]);
    expect(ledger.reminders.fireDue(T0 + 4 * HOUR, T0)).toEqual([]);
    expect(occurrences(reminder.id)).toEqual([
      { occurrence_key: "manual:manual-1" },
      { occurrence_key: `once:${T0 + 3 * HOUR}` },
    ]);
    expect(ledger.reminders.unacknowledged()).toHaveLength(2);
  });

  test("a moved reminder paused and enabled again keeps the new time and fires once", () => {
    const { ledger, move } = rescheduleFixture();
    const { reminder } = ledger.reminders.create({ title: "Dentist", dueAt: at(2 * HOUR) }, T0);
    expect(move(reminder.id, { revision: 1, nextDueAt: T0 + 2 * HOUR }, T0 + HOUR, T0)).toBe(
      "moved",
    );
    ledger.reminders.update(reminder.id, { revision: 2, enabled: false }, T0 + 1000);
    expect(
      ledger.reminders.update(reminder.id, { revision: 3, enabled: true }, T0 + 2000),
    ).toMatchObject({
      dueAt: at(HOUR),
      revision: 4,
    });
    expect(ledger.reminders.fireDue(T0 + HOUR, T0)).toHaveLength(1);
    expect(ledger.reminders.fireDue(T0 + 2 * HOUR, T0)).toEqual([]);
  });

  test("refuses anything but the exact unfired one-shot the card showed, writing nothing", () => {
    const { ledger, move, occurrences } = rescheduleFixture();
    const create = (title: string, offset = 2 * HOUR) =>
      ledger.reminders.create({ title, dueAt: at(offset) }, T0).reminder;
    const bound = { revision: 1, nextDueAt: T0 + 2 * HOUR };

    const target = create("Target");
    expect(move(target.id, bound, T0 + 1000, T0 + 1000)).toBe("elapsed");
    expect(() => move(target.id, bound, T0 + 2 * HOUR, T0)).toThrow("different exact instant");
    expect(() => move(target.id, bound, Number.NaN, T0)).toThrow("different exact instant");
    expect(() => move(target.id, bound, Date.UTC(10000, 0, 1), T0)).toThrow(
      "different exact instant",
    );
    expect(() => ledger.reminders.rescheduleBound(target.id, bound, T0 + 3 * HOUR, T0)).toThrow(
      "approval transaction",
    );
    // A card bound to a slot the reminder does not have.
    expect(move(target.id, { revision: 1, nextDueAt: T0 + HOUR }, T0 + 3 * HOUR, T0)).toBe("stale");
    // Edited while the card waited.
    ledger.reminders.update(target.id, { revision: 1, title: "Target edited" }, T0);
    expect(move(target.id, bound, T0 + 3 * HOUR, T0)).toBe("stale");
    expect(ledger.reminders.scheduled()).toMatchObject([
      { id: target.id, revision: 2, dueAt: at(2 * HOUR) },
    ]);

    // Its slot arrived before the clock fired it: stale, then it fires once at the old time.
    const racing = create("Racing", HOUR);
    expect(move(racing.id, { revision: 1, nextDueAt: T0 + HOUR }, T0 + 3 * HOUR, T0 + HOUR)).toBe(
      "stale",
    );
    expect(ledger.reminders.fireDue(T0 + HOUR, T0)).toMatchObject([
      { title: "Racing", dueAt: at(HOUR) },
    ]);
    // Once delivered it can no longer move.
    expect(move(racing.id, { revision: 1, nextDueAt: T0 + HOUR }, T0 + 3 * HOUR, T0 + HOUR)).toBe(
      "absent",
    );
    expect(occurrences(racing.id)).toEqual([{ occurrence_key: `once:${T0 + HOUR}` }]);

    const paused = create("Paused");
    ledger.reminders.update(paused.id, { revision: 1, enabled: false }, T0);
    expect(move(paused.id, bound, T0 + 3 * HOUR, T0)).toBe("stale");
    expect(move(paused.id, { revision: 2, nextDueAt: T0 + 2 * HOUR }, T0 + 3 * HOUR, T0)).toBe(
      "stale",
    );

    const recurring = ledger.reminders.create(
      { title: "Daily", cron: "0 9 * * *", timezone: NEW_YORK },
      T0,
    ).reminder as { id: string; dueAt: string };
    const next = Date.parse(recurring.dueAt);
    expect(move(recurring.id, { revision: 1, nextDueAt: next }, next + HOUR, T0)).toBe("stale");

    const cancelled = create("Cancelled");
    ledger.reminders.cancel(cancelled.id, T0);
    expect(move(cancelled.id, bound, T0 + 3 * HOUR, T0)).toBe("absent");
    expect(move("00000000-0000-4000-8000-000000000000", bound, T0 + 3 * HOUR, T0)).toBe("absent");

    expect(ledger.reminders.paused()).toMatchObject([
      { id: paused.id, revision: 2, dueAt: at(2 * HOUR) },
    ]);
    const scheduled = ledger.reminders.scheduled();
    expect(scheduled).toHaveLength(2);
    expect(scheduled).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: target.id, dueAt: at(2 * HOUR), revision: 2 }),
        expect.objectContaining({ id: recurring.id, dueAt: recurring.dueAt, revision: 1 }),
      ]),
    );
  });
});

test("lists the next times reminders come due, without letting a frequent one crowd out others", () => {
  const ledger = new Ledger(":memory:");
  const now = Date.UTC(2026, 11, 24, 10, 0, 30);
  const create = (input: { title: string; dueAt?: string; cron?: string }) =>
    ledger.reminders.create({ ...input, timezone: "Europe/Madrid" }, now).reminder.id;
  try {
    const often = create({ title: "Drink", cron: "* * * * *" });
    const once = create({ title: "Vet", dueAt: "2026-12-26T09:00:00.000Z" });
    const paused = create({ title: "Paused", dueAt: "2026-12-24T11:00:00.000Z" });
    ledger.reminders.update(paused, { revision: 1, enabled: false }, now);
    expect(ledger.reminders.upcoming(4)).toEqual([
      { reminderId: often, title: "Drink", dueAt: "2026-12-24T10:01:00.000Z" },
      { reminderId: once, title: "Vet", dueAt: "2026-12-26T09:00:00.000Z" },
      { reminderId: often, title: "Drink", dueAt: "2026-12-24T10:02:00.000Z" },
      { reminderId: often, title: "Drink", dueAt: "2026-12-24T10:03:00.000Z" },
    ]);
    expect(ledger.reminders.upcoming(1)).toHaveLength(1);
  } finally {
    ledger.close();
  }
});
