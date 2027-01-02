import type { Database } from "bun:sqlite";
import {
  claimExecution,
  closeInterruptedRun,
  hasOpenExecution,
  executionStatus,
  OBJECTIVE_EXECUTOR,
  OPEN_STATES,
  RoutineRunner,
  validAction,
  type RoutineAction,
  type RoutineExecutor,
  type RoutineRunnerOptions,
  type RoutineRunStatus,
  type RoutineTandems,
} from "./routine-runs.ts";
import { noteWork } from "./requests.ts";

export type ReminderTransaction = <T>(operation: () => T) => T;

/**
 * Lateness allowed while the daemon is running. A one-shot is overdue only when more than this late.
 * A recurring slot is missed when at least this late: cron slots are at least a minute apart, so
 * the half-open window leaves at most one slot on time. Anything due while the daemon was stopped
 * is overdue regardless.
 */
export const REMINDER_OVERDUE_GRACE_MS = 60_000;

/** The last instant whose ISO string keeps the four-digit year every protocol instant requires. */
export const LAST_REMINDER_INSTANT = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const MAX_TITLE_LENGTH = 500;
const MAX_CLIENT_REQUEST_ID_LENGTH = 200;
const FOREGROUND_LIST_LIMIT = 5;
/** What the model cannot find, the owner cannot have changed. The byte limit still holds. */
const FOREGROUND_REMINDER_LIMIT = 25;
const FOREGROUND_TITLE_LIMIT = 120;
const FOREGROUND_LIST_BYTES = 16 * 1024;
/** Re-check the clock at least this often so a sleeping host catches up soon after waking. */
const WAKE_CHECK_MS = 30_000;
/** A failed settle leaves the cached due time unreliable, even when it was empty. */
const SETTLE_RETRY_MS = 1_000;
/** Re-read the next due time this often even when nothing changed through this process. */
const DUE_HINT_BACKSTOP_MS = 10 * 60_000;
/** Missed recurring slots counted at most in one catch-up; past it the count is a lower bound. */
export const MAX_COUNTED_SLOTS = 1000;

const MISSED_RUN_POLICIES = ["coalesce", "skip", "run_once"] as const;
export type MissedRunPolicy = (typeof MISSED_RUN_POLICIES)[number];

export class ReminderNotFoundError extends Error {}
export class ReminderConflictError extends Error {}
/** The request ID created a reminder that was later cancelled; replaying it creates nothing. */
export class ReminderGoneError extends Error {}
/** A paused routine's last run has no known outcome yet, so it stays paused. */
export class RoutineUnresolvedError extends ReminderConflictError {}

/** A routine that runs something, paused by a run with an unknown outcome. */
export type PausedRoutine = {
  id: string;
  title: string;
  cron: string;
  timezone: string;
  revision: number;
  pausedAt: string;
  /**
   * The run whose unknown outcome paused it, as that run stands now. Until it settles, the routine
   * cannot be enabled.
   */
  pausedBy: RoutineRunStatus | null;
};

/**
 * The one routine that runs a given executor, as its administrator manages it. It is created
 * paused and runs only once activated; `pausedBy` is null while staged or paused by the
 * administrator, otherwise the run that paused it.
 */
export type ExecutorRoutine = {
  id: string;
  title: string;
  cron: string;
  timezone: string;
  revision: number;
  action: RoutineAction;
  state: "active" | "paused";
  nextDueAt?: string;
  pausedAt?: string;
  pausedBy?: RoutineRunStatus | null;
};

/** A reminder exactly as a pause card shows and binds it. Times are epoch milliseconds. */
export type PausableReminder = {
  id: string;
  revision: number;
  title: string;
  kind: "once" | "recurring";
  timezone: string;
  cron?: string;
  nextDueAt: number;
  createdAt: number;
  /** Other live reminders with the same title, so the owner can tell which one this is. */
  sameTitleCount: number;
};

export type ScheduledReminder = {
  id: string;
  kind: "once" | "recurring";
  title: string;
  /** The next instant it fires. */
  dueAt: string;
  timezone: string;
  createdAt: string;
  revision: number;
  runCount: number;
  lastFiredAt?: string;
  cron?: string;
  missedRunPolicy?: MissedRunPolicy;
};

/**
 * A reminder that will not fire until enabled. A paused one-shot keeps its due time; a paused
 * recurring reminder has no next slot until it is enabled, so it carries none.
 */
export type PausedReminder = Omit<ScheduledReminder, "dueAt"> & {
  pausedAt: string;
  /** One-shots only: when it fires if enabled before then. */
  dueAt?: string;
};

export type ReminderDefinition = ScheduledReminder | PausedReminder;

export type ReminderItem = {
  id: string;
  reminderId: string;
  title: string;
  dueAt: string;
  timezone: string;
  firedAt: string;
  overdue: boolean;
  /** Missed slots this item stands for: 0 on time, 1 for one missed slot, more when coalesced. */
  missedSlots: number;
  /** Present when more slots were missed than one catch-up counts; `missedSlots` is a minimum. */
  missedSlotsLowerBound?: true;
  /** Present when the item came from a manual run, not the schedule; `dueAt` is the request time. */
  manual?: true;
};

/** One time that a scheduled reminder comes due. */
export type UpcomingReminder = { reminderId: string; title: string; dueAt: string };

/** Exactly one of `dueAt` (one-shot) or `cron` (recurring). */
export type ReminderCreate = {
  title: string;
  dueAt?: string;
  cron?: string;
  timezone?: string;
  missedRunPolicy?: string;
  clientRequestId?: string;
};

export type ReminderUpdate = {
  revision: number;
  /** false pauses; true enables a paused reminder from its next slot after now. */
  enabled?: boolean;
  title?: string;
  /** One-shots only: the new instant, still ahead. A paused one stays paused until enabled. */
  dueAt?: number;
  cron?: string;
  timezone?: string;
  missedRunPolicy?: string;
};

type RoutineRow = {
  routine_id: string;
  kind: "once" | "recurring";
  title: string;
  run_at: number | null;
  next_due_at: number | null;
  cron: string | null;
  missed_run_policy: MissedRunPolicy | null;
  timezone: string;
  created_at: number;
  revision: number;
  run_count: number;
  last_fired_at: number | null;
  client_request_id: string | null;
  paused_at: number | null;
  /** Set for routines that run something; NULL for reminders. */
  action: string | null;
  /** The run whose unknown outcome paused this routine, until it is enabled again. */
  paused_by_run: string | null;
};

/** A one-time run has no later slot to make up for it, so it waits while the last one is open. */
const IS_FREE = `NOT (kind = 'once' AND action IS NOT NULL AND EXISTS (
  SELECT 1 FROM routine_executions e
  WHERE e.routine_id = routines.routine_id AND e.state IN ${OPEN_STATES}))`;

/** Objectives show their own checks. */
const IS_ROUTINE = `json_extract(action, '$.executor') <> '${OBJECTIVE_EXECUTOR}'`;

const ROUTINE_COLUMNS = `routine_id, kind, title, run_at, next_due_at, cron, missed_run_policy,
  timezone, created_at, revision, run_count, last_fired_at, client_request_id, paused_at, action, paused_by_run`;

type ItemRow = {
  run_id: string;
  occurrence_key: string;
  routine_id: string;
  title: string;
  due_at: number;
  timezone: string;
  fired_at: number;
  overdue: number;
  missed_slots: number;
  missed_slots_lower_bound: number;
};

const ITEM_COLUMNS = `i.run_id, u.occurrence_key, u.routine_id, i.title, u.due_at, i.timezone,
  i.fired_at, i.overdue, i.missed_slots, i.missed_slots_lower_bound`;
/** Occurrence-key prefix of a manual run; the client's request ID follows it. */
const MANUAL_KEY = "manual:";

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * A reminder the reminder API can act on: active (a next due time) or paused, and not a routine
 * that runs something, which has its own surface.
 */
const live = (row: RoutineRow | null): row is RoutineRow =>
  row !== null && row.action === null && (row.next_due_at !== null || row.paused_at !== null);

function reminderDefinition(row: RoutineRow): ReminderDefinition {
  if (row.paused_at === null) return scheduledReminder(row);
  return {
    ...definitionFields(row),
    pausedAt: iso(row.paused_at),
    ...(row.kind === "once" ? { dueAt: iso(row.run_at!) } : {}),
  };
}

function scheduledReminder(row: RoutineRow): ScheduledReminder {
  return { ...definitionFields(row), dueAt: iso(row.next_due_at ?? row.run_at!) };
}

function definitionFields(row: RoutineRow): Omit<ScheduledReminder, "dueAt"> {
  return {
    id: row.routine_id,
    kind: row.kind,
    title: row.title,
    timezone: row.timezone,
    createdAt: iso(row.created_at),
    revision: row.revision,
    runCount: row.run_count,
    ...(row.last_fired_at === null ? {} : { lastFiredAt: iso(row.last_fired_at) }),
    ...(row.kind === "recurring"
      ? { cron: row.cron!, missedRunPolicy: row.missed_run_policy! }
      : {}),
  };
}

function reminderItem(row: ItemRow): ReminderItem {
  return {
    id: row.run_id,
    reminderId: row.routine_id,
    title: row.title,
    dueAt: iso(row.due_at),
    timezone: row.timezone,
    firedAt: iso(row.fired_at),
    overdue: row.overdue === 1,
    missedSlots: row.missed_slots,
    ...(row.missed_slots_lower_bound === 1 ? { missedSlotsLowerBound: true as const } : {}),
    ...(row.occurrence_key.startsWith(MANUAL_KEY) ? { manual: true as const } : {}),
  };
}

function foregroundTitle(title: string) {
  const clipped = Array.from(title).slice(0, FOREGROUND_TITLE_LIMIT).join("");
  return { title: clipped, ...(clipped !== title && { titleTruncated: true }) };
}

function foregroundPage<Row, Entry>(
  rows: Row[],
  project: (row: Row) => Entry,
  limit = FOREGROUND_LIST_LIMIT,
) {
  return { entries: rows.slice(0, limit).map(project), hasMore: rows.length > limit };
}

/** The wall-clock time at an instant in a zone, as `2026-12-24T18:00:00`. */
export function wallClock(instant: number, timeZone: string) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    dateStyle: "short",
    timeStyle: "medium",
  })
    .format(instant)
    .replace(" ", "T");
}

/** The instant on the clock of a zone, as a change has to write it: `2026-12-24T18:00:00+01:00`. */
export function zonedIso(at: string, timeZone: string): string {
  const instant = Date.parse(at);
  try {
    const offset = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
      .formatToParts(instant)
      .find(({ type }) => type === "timeZoneName")!.value;
    return wallClock(instant, timeZone) + (offset.slice("GMT".length) || "+00:00");
  } catch {
    // One row with a zone this machine cannot read must not cost the owner the whole list.
    return at;
  }
}

function foregroundDefinition(reminder: ReminderDefinition, madeByYou: boolean) {
  const { id, revision, title, kind, dueAt, cron, timezone } = reminder;
  return {
    id,
    revision,
    ...foregroundTitle(title),
    kind,
    dueAt: dueAt && zonedIso(dueAt, timezone),
    cron,
    timezone,
    ...(madeByYou && { madeByYou }),
  };
}

function foregroundRoutine(row: RoutineRow & { action: string }) {
  return {
    title: row.title,
    runs: JSON.parse(row.action) as RoutineAction,
    cron: row.cron!,
    timezone: row.timezone,
    ...(row.paused_at === null
      ? { state: "active" as const, nextDueAt: iso(row.next_due_at!) }
      : { state: "paused" as const }),
  };
}

/** With the `u` flag a valid surrogate pair is one code point, so this matches only lone halves. */
const LONE_SURROGATE = /\p{Cs}/u;

/** A request ID SQLite stores exactly: a lone surrogate would be bound as U+FFFD and collide. */
function validRequestId(value: string): string {
  const id = value.trim();
  if (!id || id.length > MAX_CLIENT_REQUEST_ID_LENGTH || LONE_SURROGATE.test(id))
    throw new Error("clientRequestId must be well-formed text of 1 to 200 characters");
  return id;
}

function validTitle(value: string): string {
  const title = value.trim();
  if (!title || title.length > MAX_TITLE_LENGTH)
    throw new Error(`title must be 1-${MAX_TITLE_LENGTH} characters`);
  return title;
}

function validCron(value: string): string {
  const cron = value.trim();
  if (cron.split(/\s+/).length !== 5)
    throw new Error("cron must have five fields: minute hour day month weekday");
  return cron;
}

function validPolicy(value: string): MissedRunPolicy {
  if (!(MISSED_RUN_POLICIES as readonly string[]).includes(value))
    throw new Error(`missedRunPolicy must be one of ${MISSED_RUN_POLICIES.join(", ")}`);
  return value as MissedRunPolicy;
}

/** The next `count` slots after `after` for a valid cron and time zone, for a preview. */
export function upcomingSlots(
  cron: string,
  timezone: string,
  after: number,
  count: number,
): string[] {
  const expression = validCron(cron);
  const zone = validTimezone(timezone);
  const slots: string[] = [];
  for (let at = after; slots.length < count;) {
    const next = nextSlot(expression, at, zone);
    if (next === undefined) break;
    slots.push(iso(next));
    at = next;
  }
  if (!slots.length) throw new Error("cron never fires");
  return slots;
}

/** The first slot strictly after `after`, or undefined when the expression never fires again. */
function nextSlot(cron: string, after: number, timezone: string): number | undefined {
  let next: Date | null;
  try {
    next = Bun.cron.parse(cron, new Date(after), { tz: timezone });
  } catch (error) {
    throw new Error(`cron is invalid: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  return next?.getTime();
}

type DueSlots = {
  first: number;
  last: number;
  /** The slot before `last`, when there is one. */
  previous?: number;
  count: number;
  lowerBound: boolean;
  /** The first slot after `now`, or undefined when the expression is spent. */
  next?: number;
};

/** The slots of `cron` from `first` through `now`, counting at most MAX_COUNTED_SLOTS. */
function dueSlots(cron: string, timezone: string, first: number, now: number): DueSlots {
  let previous: number | undefined;
  let last = first;
  let count = 1;
  let next = nextSlot(cron, last, timezone);
  while (next !== undefined && next <= now && count < MAX_COUNTED_SLOTS) {
    previous = last;
    last = next;
    count += 1;
    next = nextSlot(cron, last, timezone);
  }
  if (next === undefined || next > now)
    return { first, last, previous, count, lowerBound: false, next };
  // Too many to count: find the latest slot through `now` and the one before it by bisection.
  const latest = latestSlotBefore(cron, timezone, last, now + 1);
  return {
    first,
    last: latest,
    previous: latestSlotBefore(cron, timezone, last, latest),
    count: MAX_COUNTED_SLOTS,
    lowerBound: true,
    next: nextSlot(cron, now, timezone),
  };
}

/**
 * The latest slot after `floor` (itself a slot) and strictly before `bound`, or `floor` when there
 * is none. The next slot after a time only moves forward as the time does, so the latest time
 * whose next slot is still before `bound` is found by bisection.
 */
function latestSlotBefore(cron: string, timezone: string, floor: number, bound: number): number {
  const before = (time: number) => (nextSlot(cron, time, timezone) ?? Infinity) < bound;
  if (!before(floor)) return floor;
  let low = floor;
  let high = bound;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (before(middle)) low = middle;
    else high = middle;
  }
  return nextSlot(cron, low, timezone)!;
}

function validTimezone(timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: timezone }).resolvedOptions().timeZone;
  } catch {
    throw new Error("timezone must be an IANA time zone");
  }
}

const soonest = (a: ScheduledReminder, b: ScheduledReminder) => a.dueAt.localeCompare(b.dueAt);

/** Durable one-shot and recurring reminders on the ledger's shared connection (ADR 0004). */
export class ReminderStore {
  readonly #database: Database;
  readonly #transaction: ReminderTransaction;

  constructor(database: Database, transaction: ReminderTransaction) {
    this.#database = database;
    this.#transaction = transaction;
  }

  migrate(): void {
    this.#transaction(() => {
      this.#database.exec(`
        CREATE TABLE IF NOT EXISTS routines (
          routine_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind = 'once'),
          title TEXT NOT NULL,
          timezone TEXT NOT NULL,
          run_at INTEGER NOT NULL,
          next_due_at INTEGER,
          client_request_id TEXT UNIQUE,
          created_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS routines_next_due
          ON routines(next_due_at) WHERE next_due_at IS NOT NULL;
        CREATE TABLE IF NOT EXISTS routine_runs (
          run_id TEXT PRIMARY KEY,
          routine_id TEXT NOT NULL REFERENCES routines(routine_id) ON DELETE CASCADE,
          occurrence_key TEXT NOT NULL,
          due_at INTEGER NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('claimed', 'completed')),
          claimed_at INTEGER NOT NULL,
          completed_at INTEGER,
          UNIQUE (routine_id, occurrence_key)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS reminder_items (
          run_id TEXT PRIMARY KEY REFERENCES routine_runs(run_id) ON DELETE CASCADE,
          fired_at INTEGER NOT NULL,
          overdue INTEGER NOT NULL CHECK (overdue IN (0, 1)),
          acknowledged_at INTEGER
        ) STRICT;
        PRAGMA user_version = 34;
      `);
    });
  }

  /** Schema 40: a paused reminder keeps its definition and history but has no next due time. */
  migratePause(): void {
    this.#transaction(() => {
      const applied = this.#database
        .query<{ name: string }, []>("PRAGMA table_info(routines)")
        .all()
        .some(({ name }) => name === "paused_at");
      if (!applied) this.#database.exec("ALTER TABLE routines ADD COLUMN paused_at INTEGER");
      this.#database.exec("PRAGMA user_version = 40");
    });
  }

  /** Schema 36: recurring routines, ranged runs, and items that keep what they showed. */
  migrateRecurring(): void {
    const applied = this.#database
      .query<{ name: string }, []>("PRAGMA table_info(routines)")
      .all()
      .some(({ name }) => name === "cron");
    if (applied) {
      this.#database.exec("PRAGMA user_version = 36");
      return;
    }
    // Rebuilding a parent table with foreign keys on would cascade-delete its runs and items.
    this.#database.exec("PRAGMA foreign_keys = OFF");
    try {
      this.#transaction(() => {
        this.#database.exec(`
          CREATE TABLE routines_v36 (
            routine_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK (kind IN ('once', 'recurring')),
            title TEXT NOT NULL,
            timezone TEXT NOT NULL,
            run_at INTEGER,
            cron TEXT,
            missed_run_policy TEXT CHECK (missed_run_policy IN ('coalesce', 'skip', 'run_once')),
            next_due_at INTEGER,
            client_request_id TEXT UNIQUE,
            created_at INTEGER NOT NULL,
            revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
            run_count INTEGER NOT NULL DEFAULT 0 CHECK (run_count >= 0),
            last_fired_at INTEGER,
            CHECK (
              (kind = 'once' AND run_at IS NOT NULL AND cron IS NULL AND missed_run_policy IS NULL)
              OR (kind = 'recurring' AND run_at IS NULL AND cron IS NOT NULL
                  AND missed_run_policy IS NOT NULL)
            )
          ) STRICT;
          INSERT INTO routines_v36 (
            routine_id, kind, title, timezone, run_at, next_due_at, client_request_id, created_at,
            run_count, last_fired_at
          )
          SELECT r.routine_id, r.kind, r.title, r.timezone, r.run_at, r.next_due_at,
                 r.client_request_id, r.created_at,
                 (SELECT count(*) FROM routine_runs u
                   WHERE u.routine_id = r.routine_id AND u.state = 'completed'),
                 (SELECT max(u.completed_at) FROM routine_runs u
                   WHERE u.routine_id = r.routine_id AND u.state = 'completed')
            FROM routines r;

          CREATE TABLE routine_runs_v36 (
            run_id TEXT PRIMARY KEY,
            routine_id TEXT NOT NULL REFERENCES routines(routine_id) ON DELETE CASCADE,
            occurrence_key TEXT NOT NULL,
            due_at INTEGER NOT NULL,
            slot_count INTEGER NOT NULL DEFAULT 1 CHECK (slot_count >= 1),
            slot_count_lower_bound INTEGER NOT NULL DEFAULT 0
              CHECK (slot_count_lower_bound IN (0, 1)),
            state TEXT NOT NULL CHECK (state IN ('claimed', 'completed', 'skipped')),
            claimed_at INTEGER NOT NULL,
            completed_at INTEGER,
            UNIQUE (routine_id, occurrence_key)
          ) STRICT;
          INSERT INTO routine_runs_v36
            (run_id, routine_id, occurrence_key, due_at, state, claimed_at, completed_at)
          SELECT run_id, routine_id, occurrence_key, due_at, state, claimed_at, completed_at
            FROM routine_runs;

          CREATE TABLE reminder_items_v36 (
            run_id TEXT PRIMARY KEY REFERENCES routine_runs(run_id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            timezone TEXT NOT NULL,
            fired_at INTEGER NOT NULL,
            overdue INTEGER NOT NULL CHECK (overdue IN (0, 1)),
            missed_slots INTEGER NOT NULL CHECK (missed_slots >= 0),
            missed_slots_lower_bound INTEGER NOT NULL DEFAULT 0
              CHECK (missed_slots_lower_bound IN (0, 1)),
            acknowledged_at INTEGER
          ) STRICT;
          INSERT INTO reminder_items_v36
            (run_id, title, timezone, fired_at, overdue, missed_slots, acknowledged_at)
          SELECT i.run_id, r.title, r.timezone, i.fired_at, i.overdue, i.overdue, i.acknowledged_at
            FROM reminder_items i
            JOIN routine_runs u ON u.run_id = i.run_id
            JOIN routines r ON r.routine_id = u.routine_id;

          DROP TABLE reminder_items;
          DROP TABLE routine_runs;
          DROP TABLE routines;
          ALTER TABLE routines_v36 RENAME TO routines;
          ALTER TABLE routine_runs_v36 RENAME TO routine_runs;
          ALTER TABLE reminder_items_v36 RENAME TO reminder_items;
          CREATE INDEX routines_next_due ON routines(next_due_at) WHERE next_due_at IS NOT NULL;
          CREATE TABLE IF NOT EXISTS reminder_request_tombstones (
            client_request_id TEXT PRIMARY KEY,
            routine_id TEXT NOT NULL,
            cancelled_at INTEGER NOT NULL
          ) STRICT;
          PRAGMA user_version = 36;
        `);
        if (this.#database.query("PRAGMA foreign_key_check").all().length > 0)
          throw new Error("Reminder migration left dangling references");
      });
    } finally {
      this.#database.exec("PRAGMA foreign_keys = ON");
    }
  }

  #routine(id: string): RoutineRow | null {
    return this.#database
      .query<RoutineRow, [string]>(`SELECT ${ROUTINE_COLUMNS} FROM routines WHERE routine_id = ?`)
      .get(id);
  }

  create(input: ReminderCreate, now: number): { reminder: ReminderDefinition; created: boolean } {
    const title = validTitle(input.title);
    if ((input.dueAt === undefined) === (input.cron === undefined))
      throw new Error("Send exactly one of dueAt or cron");
    if (input.cron === undefined && input.missedRunPolicy !== undefined)
      throw new Error("missedRunPolicy applies only to recurring reminders");
    // Without an offset the daemon's zone would silently decide the instant.
    const runAt =
      input.dueAt === undefined
        ? undefined
        : /(?:Z|[+-]\d{2}:\d{2})$/i.test(input.dueAt)
          ? Date.parse(input.dueAt)
          : NaN;
    if (runAt !== undefined && !Number.isFinite(runAt))
      throw new Error("dueAt must be an ISO 8601 time with Z or a UTC offset");
    const cron = input.cron === undefined ? undefined : validCron(input.cron);
    const policy = cron === undefined ? null : validPolicy(input.missedRunPolicy ?? "coalesce");
    const timezone = validTimezone(
      input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
    const clientRequestId = input.clientRequestId?.trim()
      ? validRequestId(input.clientRequestId)
      : null;
    return this.#transaction(() => {
      if (clientRequestId) {
        const existing = this.#database
          .query<RoutineRow, [string]>(
            `SELECT ${ROUTINE_COLUMNS} FROM routines WHERE client_request_id = ?`,
          )
          .get(clientRequestId);
        if (existing) {
          // A routine's request ID is never answered with, or reused for, a reminder.
          if (existing.action !== null)
            throw new ReminderConflictError("That request ID is already in use");
          return { reminder: reminderDefinition(existing), created: false };
        }
        if (
          this.#database
            .query("SELECT 1 FROM reminder_request_tombstones WHERE client_request_id = ?")
            .get(clientRequestId)
        )
          throw new ReminderGoneError("The reminder this request created was cancelled");
      }
      let nextDueAt: number;
      if (runAt !== undefined) {
        if (runAt <= now) throw new Error("dueAt must be in the future");
        nextDueAt = runAt;
      } else {
        const next = nextSlot(cron!, now, timezone);
        if (next === undefined) throw new Error("cron never fires");
        nextDueAt = next;
      }
      const id = crypto.randomUUID();
      this.#database
        .query(
          `INSERT INTO routines (routine_id, kind, title, timezone, run_at, cron, missed_run_policy,
             next_due_at, client_request_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          cron === undefined ? "once" : "recurring",
          title,
          timezone,
          runAt ?? null,
          cron ?? null,
          policy,
          nextDueAt,
          clientRequestId,
          now,
        );
      noteWork(this.#database, { kind: "reminder", id });
      return { reminder: reminderDefinition(this.#routine(id)!), created: true };
    });
  }

  /** Paused routines that run something, with each one's latest run. */
  pausedRoutines(): PausedRoutine[] {
    return this.#database
      .query<RoutineRow, []>(
        `SELECT ${ROUTINE_COLUMNS} FROM routines
          WHERE paused_at IS NOT NULL AND action IS NOT NULL AND paused_by_run IS NOT NULL
            AND ${IS_ROUTINE}
          ORDER BY paused_at DESC, routine_id ASC`,
      )
      .all()
      .map((row) => ({
        id: row.routine_id,
        title: row.title,
        cron: row.cron!,
        timezone: row.timezone,
        revision: row.revision,
        pausedAt: iso(row.paused_at!),
        pausedBy:
          row.paused_by_run === null ? null : executionStatus(this.#database, row.paused_by_run),
      }));
  }

  /**
   * Resumes a paused routine at `revision` from its next slot after now; occurrences that passed
   * while paused are never run. Refused while its last run's outcome is unknown, since enabling
   * could then run it a second time, unless that run certainly stopped and `acknowledgeRun` names
   * it: it is then closed as failed, its explanation kept, and never run again. A routine staged
   * or paused by its administrator, with no pausing run, resumes only through `administrator`.
   */
  enableRoutine(
    id: string,
    revision: number,
    now: number,
    acknowledgeRun?: string,
    administrator = false,
  ): { id: string; revision: number; nextDueAt: string } {
    return this.#transaction(() => {
      const row = this.#routine(id);
      if (!row || row.action === null || (row.paused_at === null && row.next_due_at === null))
        throw new ReminderNotFoundError("No routine with that ID");
      if (row.revision !== revision)
        throw new ReminderConflictError(`Routine is at revision ${row.revision}`);
      if (row.paused_at === null) throw new ReminderConflictError("Routine is not paused");
      if (row.paused_by_run === null && !administrator)
        throw new ReminderConflictError("Routine was paused by its administrator");
      if (acknowledgeRun !== undefined) {
        if (row.paused_by_run !== acknowledgeRun)
          throw new ReminderConflictError("The routine was not paused by that run");
        if (!closeInterruptedRun(this.#database, id, acknowledgeRun, now))
          throw new RoutineUnresolvedError(
            "That run is not known to have stopped; it stays open until it settles",
          );
      }
      if (hasOpenExecution(this.#database, id))
        throw new RoutineUnresolvedError(
          "The routine's last run has no known outcome yet; it stays paused until it settles",
        );
      const next = nextSlot(row.cron!, now, row.timezone);
      if (next === undefined) throw new Error("cron never fires");
      this.#database
        .query(
          `UPDATE routines SET paused_at = NULL, paused_by_run = NULL, next_due_at = ?,
             revision = revision + 1
            WHERE routine_id = ?`,
        )
        .run(next, id);
      return { id, revision: row.revision + 1, nextDueAt: iso(next) };
    });
  }

  #executorRoutineRow(executor: string): RoutineRow | null {
    return this.#database
      .query<RoutineRow, [string]>(
        `SELECT ${ROUTINE_COLUMNS} FROM routines
          WHERE action IS NOT NULL AND json_extract(action, '$.executor') = ?
            AND (next_due_at IS NOT NULL OR paused_at IS NOT NULL)
          ORDER BY created_at, routine_id`,
      )
      .get(executor);
  }

  #executorRoutine(row: RoutineRow): ExecutorRoutine {
    return {
      id: row.routine_id,
      title: row.title,
      cron: row.cron!,
      timezone: row.timezone,
      revision: row.revision,
      action: JSON.parse(row.action!) as RoutineAction,
      ...(row.paused_at === null
        ? { state: "active" as const, nextDueAt: iso(row.next_due_at!) }
        : {
            state: "paused" as const,
            pausedAt: iso(row.paused_at),
            pausedBy:
              row.paused_by_run === null
                ? null
                : executionStatus(this.#database, row.paused_by_run),
          }),
    };
  }

  /** The routine that runs `executor`, active or paused, or null when there is none. */
  executorRoutine(executor: string): ExecutorRoutine | null {
    const row = this.#executorRoutineRow(executor);
    return row && this.#executorRoutine(row);
  }

  /**
   * Creates the one routine that runs `action.executor`, paused until its administrator activates
   * it. A retry with the same request ID returns the routine it created; any other request is
   * refused while that executor has a routine.
   */
  stageRoutine(
    input: {
      title: string;
      cron: string;
      timezone: string;
      action: RoutineAction;
      clientRequestId: string;
    },
    now: number,
  ): { routine: ExecutorRoutine; created: boolean } {
    const title = validTitle(input.title);
    const cron = validCron(input.cron);
    const timezone = validTimezone(input.timezone);
    const action = validAction(input.action);
    const { executor } = input.action;
    // Prefixed to keep apart from reminder request IDs; a reminder that holds it anyway is refused.
    const requestId = `routine:${validRequestId(input.clientRequestId)}`;
    if (nextSlot(cron, now, timezone) === undefined) throw new Error("cron never fires");
    return this.#transaction(() => {
      const previous = this.#database
        .query<RoutineRow, [string]>(
          `SELECT ${ROUTINE_COLUMNS} FROM routines WHERE client_request_id = ?`,
        )
        .get(requestId);
      if (
        previous?.action === null ||
        this.#database
          .query("SELECT 1 FROM reminder_request_tombstones WHERE client_request_id = ?")
          .get(requestId)
      )
        throw new ReminderConflictError("That request ID is in use by a reminder");
      if (previous) {
        if (
          previous.action !== action ||
          previous.cron !== cron ||
          previous.timezone !== timezone ||
          previous.title !== title
        )
          throw new ReminderConflictError("That request ID created a different routine");
        return { routine: this.#executorRoutine(previous), created: false };
      }
      if (this.#executorRoutineRow(executor))
        throw new ReminderConflictError(`A routine already runs ${executor}`);
      const id = crypto.randomUUID();
      this.#database
        .query(
          `INSERT INTO routines (routine_id, kind, title, timezone, cron, missed_run_policy,
             paused_at, client_request_id, created_at, action)
           VALUES (?, 'recurring', ?, ?, ?, 'coalesce', ?, ?, ?, ?)`,
        )
        .run(id, title, timezone, cron, now, requestId, now, action);
      return { routine: this.#executorRoutine(this.#routine(id)!), created: true };
    });
  }

  /**
   * Pauses a routine at `revision` as its administrator, so nothing it schedules runs until it is
   * activated again. Refused while any run is open, so a paused routine has nothing in flight.
   * `acknowledgeRun` names the interrupted run that paused it: that run is closed as failed, its
   * explanation kept, in the same step, so the routine never has to be reactivated first.
   */
  pauseRoutine(
    id: string,
    revision: number,
    now: number,
    acknowledgeRun?: string,
  ): ExecutorRoutine {
    return this.#transaction(() => {
      const row = this.#routine(id);
      if (!row || row.action === null || (row.paused_at === null && row.next_due_at === null))
        throw new ReminderNotFoundError("No routine with that ID");
      if (row.revision !== revision)
        throw new ReminderConflictError(`Routine is at revision ${row.revision}`);
      if (acknowledgeRun !== undefined) {
        if (row.paused_by_run !== acknowledgeRun)
          throw new ReminderConflictError("The routine was not paused by that run");
        if (!closeInterruptedRun(this.#database, id, acknowledgeRun, now))
          throw new RoutineUnresolvedError(
            "That run is not known to have stopped; it stays open until it settles",
          );
      }
      if (hasOpenExecution(this.#database, id))
        throw new RoutineUnresolvedError(
          "A run of this routine is still open; pause it once that run settles",
        );
      this.#database
        .query(
          `UPDATE routines SET paused_at = coalesce(paused_at, ?), paused_by_run = NULL,
             next_due_at = NULL, revision = revision + 1
            WHERE routine_id = ?`,
        )
        .run(now, id);
      return this.#executorRoutine(this.#routine(id)!);
    });
  }

  /** The runner that starts and settles this store's claimed routine runs. */
  routineRunner(
    executors: Readonly<Record<string, RoutineExecutor>>,
    options: RoutineRunnerOptions = {},
  ): RoutineRunner {
    return new RoutineRunner(this.#database, this.#transaction, executors, options);
  }

  /**
   * Creates a recurring routine that runs `action` instead of delivering an item. Internal: the
   * public reminder API never creates or shows these. It does not check that `action.executor` has
   * no other routine; `stageRoutine` is the operator's way to create one.
   */
  createRoutine(
    input: {
      title: string;
      cron: string;
      timezone: string;
      missedRunPolicy?: string;
      action: RoutineAction;
    },
    now: number,
  ): string {
    const title = validTitle(input.title);
    const cron = validCron(input.cron);
    const timezone = validTimezone(input.timezone);
    const policy = validPolicy(input.missedRunPolicy ?? "coalesce");
    const action = validAction(input.action);
    const next = nextSlot(cron, now, timezone);
    if (next === undefined) throw new Error("cron never fires");
    const id = crypto.randomUUID();
    this.#database
      .query(
        `INSERT INTO routines (routine_id, kind, title, timezone, cron, missed_run_policy,
           next_due_at, created_at, action)
         VALUES (?, 'recurring', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, title, timezone, cron, policy, next, now, action);
    return id;
  }

  /**
   * The reminder a pause card would bind, read as its owner sees it now: an active reminder whose
   * next slot is still ahead. Null for anything else, including a routine that runs an action, a
   * paused, cancelled or delivered reminder, and one whose slot is already due.
   */
  pausableReminder(id: string, now: number): PausableReminder | null {
    const row = this.#routine(id);
    if (!live(row) || row.paused_at !== null || row.next_due_at === null || row.next_due_at <= now)
      return null;
    const { count } = this.#database
      .query<{ count: number }, [string, string]>(
        `SELECT count(*) AS count FROM routines
          WHERE action IS NULL AND title = ? AND routine_id != ?
            AND (next_due_at IS NOT NULL OR paused_at IS NOT NULL)`,
      )
      .get(row.title, id)!;
    return {
      id,
      revision: row.revision,
      title: row.title,
      kind: row.kind,
      timezone: row.timezone,
      ...(row.kind === "recurring" ? { cron: row.cron! } : {}),
      nextDueAt: row.next_due_at,
      createdAt: row.created_at,
      sameTitleCount: count,
    };
  }

  /**
   * Creates the one-off reminder an owner approved exactly as a card showed it. Runs inside the
   * caller's transaction, which holds the approval's claim and receipt, so the reminder and its
   * receipt commit together. A request ID that is already taken, even by an identical reminder,
   * is never mistaken for this approval's creation.
   */
  createBound(
    approved: { title: string; runAt: number; timezone: string; requestId: string },
    now: number,
  ): { status: "created"; reminderId: string } | { status: "elapsed" | "collision" } {
    if (!this.#database.inTransaction)
      throw new Error("A bound create requires its approval transaction");
    const { title, runAt, timezone, requestId } = approved;
    if (
      validTitle(title) !== title ||
      validTimezone(timezone) !== timezone ||
      validRequestId(requestId) !== requestId ||
      !Number.isSafeInteger(runAt)
    )
      throw new Error("The approved reminder is not exactly representable");
    if (runAt <= now) return { status: "elapsed" };
    const taken =
      this.#database.query("SELECT 1 FROM routines WHERE client_request_id = ?").get(requestId) ??
      this.#database
        .query("SELECT 1 FROM reminder_request_tombstones WHERE client_request_id = ?")
        .get(requestId);
    if (taken) return { status: "collision" };
    const reminderId = crypto.randomUUID();
    this.#database
      .query(
        `INSERT INTO routines (routine_id, kind, title, timezone, run_at, next_due_at,
           client_request_id, created_at)
         VALUES (?, 'once', ?, ?, ?, ?, ?, ?)`,
      )
      .run(reminderId, title, timezone, runAt, runAt, requestId, now);
    noteWork(this.#database, { kind: "reminder", id: reminderId });
    return { status: "created", reminderId };
  }

  /**
   * Saves the one-off reminder an owner asked for, once. `exists` if another request saved one with
   * the same title and time before.
   */
  saveOnce(
    reminder: { title: string; runAt: number; timezone: string; requestId: string },
    now: number,
  ): "created" | "exists" | "elapsed" | "collision" {
    return this.#transaction(() => {
      const existing = this.#database
        .query<{ client_request_id: string | null }, [string, number]>(
          `SELECT client_request_id FROM routines
            WHERE kind = 'once' AND action IS NULL AND title = ? AND next_due_at = ?`,
        )
        .get(reminder.title, reminder.runAt);
      if (!existing) return this.createBound(reminder, now).status;
      return existing.client_request_id === reminder.requestId ? "created" : "exists";
    });
  }

  /**
   * Pauses the reminder only if it is still exactly as a card showed it: the same revision, the
   * same next slot, and that slot still ahead. Runs inside the caller's transaction, which holds
   * the approval's claim and receipt, so the pause and its receipt commit together. Delivered
   * items are never touched.
   */
  pauseBound(
    id: string,
    bound: { revision: number; nextDueAt: number },
    now: number,
  ): "paused" | "stale" | "absent" {
    if (!this.#database.inTransaction)
      throw new Error("A bound pause requires its approval transaction");
    const paused = this.#database
      .query(
        `UPDATE routines SET next_due_at = NULL, paused_at = ?, revision = revision + 1
          WHERE routine_id = ? AND action IS NULL AND paused_at IS NULL AND revision = ?
            AND next_due_at = ? AND next_due_at > ?`,
      )
      .run(now, id, bound.revision, bound.nextDueAt, now).changes;
    if (paused) return "paused";
    return live(this.#routine(id)) ? "stale" : "absent";
  }

  /**
   * Moves an active one-off reminder that has not fired to `dueAt`, only if it is still exactly as
   * a card showed it: the same revision, the same next slot, and that slot still ahead. Its ID,
   * title, zone, request ID and history stay; the original due time moves too, so pausing and
   * enabling it later keeps the new time. Runs inside the caller's approval transaction.
   */
  rescheduleBound(
    id: string,
    bound: { revision: number; nextDueAt: number },
    dueAt: number,
    now: number,
  ): "moved" | "elapsed" | "stale" | "absent" {
    if (!this.#database.inTransaction)
      throw new Error("A bound reschedule requires its approval transaction");
    if (!Number.isSafeInteger(dueAt) || dueAt > LAST_REMINDER_INSTANT || dueAt === bound.nextDueAt)
      throw new Error("The approved time is not a different exact instant");
    if (dueAt <= now) return "elapsed";
    const moved = this.#database
      .query(
        `UPDATE routines SET run_at = ?, next_due_at = ?, revision = revision + 1
          WHERE routine_id = ? AND kind = 'once' AND action IS NULL AND paused_at IS NULL
            AND revision = ? AND next_due_at = ? AND next_due_at > ?`,
      )
      .run(dueAt, dueAt, id, bound.revision, bound.nextDueAt, now).changes;
    if (moved) return "moved";
    return live(this.#routine(id)) ? "stale" : "absent";
  }

  /**
   * Edits an active or paused reminder at `revision`. Only a new due time, cron or time zone, or
   * enabling, moves its next due time; run history and a due time the clock advanced concurrently
   * are never overwritten. Pausing clears the next due time; enabling a recurring reminder resumes
   * from its next slot after now, so slots that passed while paused are neither delivered nor missed.
   */
  update(id: string, patch: ReminderUpdate, now: number): ReminderDefinition {
    return this.#transaction(() => {
      const row = this.#routine(id);
      if (!live(row)) throw new ReminderNotFoundError("No scheduled reminder with that ID");
      if (row.revision !== patch.revision)
        throw new ReminderConflictError(`Reminder is at revision ${row.revision}`);
      if (row.kind === "once" && (patch.cron !== undefined || patch.missedRunPolicy !== undefined))
        throw new Error("cron and missedRunPolicy apply only to recurring reminders");
      if (patch.dueAt !== undefined) {
        if (row.kind !== "once") throw new Error("dueAt applies only to one-off reminders");
        if (patch.dueAt <= now) throw new Error("dueAt must be in the future");
      }
      const runAt = patch.dueAt ?? row.run_at;
      const title = patch.title === undefined ? row.title : validTitle(patch.title);
      const timezone = patch.timezone === undefined ? row.timezone : validTimezone(patch.timezone);
      const cron = patch.cron === undefined ? row.cron : validCron(patch.cron);
      const policy =
        patch.missedRunPolicy === undefined
          ? row.missed_run_policy
          : validPolicy(patch.missedRunPolicy);
      const enabled = patch.enabled ?? row.paused_at === null;
      let nextDueAt = row.next_due_at;
      let pausedAt = row.paused_at;
      if (!enabled) {
        nextDueAt = null;
        pausedAt ??= now;
      } else if (row.kind === "once") {
        if (pausedAt !== null && runAt! <= now)
          throw new Error("dueAt has passed; create a new reminder instead");
        nextDueAt = runAt;
        pausedAt = null;
      } else if (pausedAt !== null || cron !== row.cron || timezone !== row.timezone) {
        const next = nextSlot(cron!, now, timezone);
        if (next === undefined) throw new Error("cron never fires");
        nextDueAt = next;
        pausedAt = null;
      }
      if (!enabled && row.kind === "recurring" && nextSlot(cron!, now, timezone) === undefined)
        throw new Error("cron never fires");
      this.#database
        .query(
          `UPDATE routines SET title = ?, timezone = ?, run_at = ?, cron = ?, missed_run_policy = ?,
             next_due_at = ?, paused_at = ?, revision = revision + 1
           WHERE routine_id = ?`,
        )
        .run(title, timezone, runAt, cron, policy, nextDueAt, pausedAt, id);
      return reminderDefinition(this.#routine(id)!);
    });
  }

  /**
   * Cancels a one-shot reminder that has not fired, or stops a recurring one. Items it already
   * delivered, including manual runs, stay readable and acknowledgeable. A cancelled reminder's
   * request ID is remembered so a replay of its create cannot bring it back. With a `revision`,
   * only that version is cancelled.
   */
  cancel(id: string, now: number, revision?: number): boolean {
    return this.#transaction(() => {
      const row = this.#routine(id);
      if (!live(row)) return false;
      if (revision !== undefined && row.revision !== revision)
        throw new ReminderConflictError(`Reminder is at revision ${row.revision}`);
      if (row.client_request_id !== null)
        this.#database
          .query("INSERT INTO reminder_request_tombstones VALUES (?, ?, ?)")
          .run(row.client_request_id, id, now);
      this.#database
        .query(
          `UPDATE routines SET next_due_at = NULL, paused_at = NULL, client_request_id = NULL
            WHERE routine_id = ?`,
        )
        .run(id);
      return true;
    });
  }

  scheduled(limit = -1): ScheduledReminder[] {
    return this.#database
      .query<RoutineRow, [number]>(
        `SELECT ${ROUTINE_COLUMNS} FROM routines
          WHERE next_due_at IS NOT NULL AND action IS NULL
          ORDER BY created_at DESC, routine_id ASC LIMIT ?`,
      )
      .all(limit)
      .map(scheduledReminder);
  }

  /**
   * The next `limit` times that scheduled reminders come due. Each reminder's next one goes first,
   * so that a frequent one cannot crowd out the others.
   */
  upcoming(limit: number): UpcomingReminder[] {
    const next = this.scheduled();
    const later = next.flatMap((reminder) => {
      if (!reminder.cron) return [];
      const slots: ScheduledReminder[] = [];
      let at = Date.parse(reminder.dueAt);
      while (slots.length < limit - next.length) {
        const slot = nextSlot(reminder.cron, at, reminder.timezone);
        if (slot === undefined) break;
        slots.push({ ...reminder, dueAt: iso((at = slot)) });
      }
      return slots;
    });
    return [...next.toSorted(soonest), ...later.toSorted(soonest)]
      .slice(0, limit)
      .map(({ id, title, dueAt }) => ({ reminderId: id, title, dueAt }));
  }

  /**
   * Delivers one item for a scheduled reminder now, without touching its next due time, so a
   * one-shot still fires at its original time. `clientRequestId` names the run: a retry with the
   * same ID returns the first item, even once acknowledged or after the reminder was cancelled.
   */
  runNow(
    id: string,
    clientRequestId: string,
    now: number,
  ): { item: ReminderItem; created: boolean } {
    const key = MANUAL_KEY + validRequestId(clientRequestId);
    return this.#transaction(() => {
      const previous = this.#database
        .query<ItemRow, [string, string]>(
          `SELECT ${ITEM_COLUMNS} FROM routine_runs u JOIN reminder_items i ON i.run_id = u.run_id
            WHERE u.routine_id = ? AND u.occurrence_key = ?`,
        )
        .get(id, key);
      if (previous) return { item: reminderItem(previous), created: false };
      const row = this.#routine(id);
      if (!live(row)) throw new ReminderNotFoundError("No scheduled reminder with that ID");
      const runId = crypto.randomUUID();
      this.#database
        .query(
          `INSERT INTO routine_runs (run_id, routine_id, occurrence_key, due_at, state, claimed_at,
             completed_at)
           VALUES (?, ?, ?, ?, 'completed', ?, ?)`,
        )
        .run(runId, id, key, now, now, now);
      this.#database
        .query(
          `INSERT INTO reminder_items (run_id, title, timezone, fired_at, overdue, missed_slots)
           VALUES (?, ?, ?, ?, 0, 0)`,
        )
        .run(runId, row.title, row.timezone, now);
      this.#database
        .query(
          "UPDATE routines SET run_count = run_count + 1, last_fired_at = ? WHERE routine_id = ?",
        )
        .run(now, id);
      const item = this.#database
        .query<ItemRow, [string]>(
          `SELECT ${ITEM_COLUMNS} FROM reminder_items i JOIN routine_runs u ON u.run_id = i.run_id
            WHERE i.run_id = ?`,
        )
        .get(runId)!;
      return { item: reminderItem(item), created: true };
    });
  }

  paused(limit = -1): PausedReminder[] {
    return this.#database
      .query<RoutineRow, [number]>(
        `SELECT ${ROUTINE_COLUMNS} FROM routines
          WHERE paused_at IS NOT NULL AND action IS NULL
          ORDER BY created_at DESC, routine_id ASC LIMIT ?`,
      )
      .all(limit)
      .map((row) => reminderDefinition(row) as PausedReminder);
  }

  /** Items every client shows until one of them acknowledges it. */
  unacknowledged({ limit = -1, includeRoutineAlerts = true } = {}): ReminderItem[] {
    // Interruption alerts share the UI inbox but still belong to action routine executions.
    const excludeRoutineAlerts = includeRoutineAlerts
      ? ""
      : "AND NOT EXISTS (SELECT 1 FROM routine_executions e WHERE e.run_id = i.run_id)";
    return this.#database
      .query<ItemRow, [number]>(
        `SELECT ${ITEM_COLUMNS}
           FROM reminder_items i
           JOIN routine_runs u ON u.run_id = i.run_id
          WHERE i.acknowledged_at IS NULL ${excludeRoutineAlerts}
          ORDER BY u.due_at ASC, i.run_id ASC LIMIT ?`,
      )
      .all(limit)
      .map(reminderItem);
  }

  /** The owner's routines. Reading them must not settle due slots. */
  foregroundRoutines() {
    return this.#database
      .query<RoutineRow & { action: string }, []>(
        `SELECT ${ROUTINE_COLUMNS} FROM routines
          WHERE action IS NOT NULL AND (next_due_at IS NOT NULL OR paused_at IS NOT NULL)
            AND ${IS_ROUTINE}
          ORDER BY created_at DESC, routine_id ASC`,
      )
      .all()
      .map(foregroundRoutine);
  }

  /** Current reminder state for the foreground tool, with no scheduler side effects. */
  foregroundList() {
    // Only what she saves has the command of her request in its ID, "voice:" on calls before v16.5.2.
    const hers = this.#database.query<{ id: string }, [string]>(
      `SELECT routine_id AS id FROM routines WHERE routine_id = ?
        AND (client_request_id GLOB 'request:*' OR client_request_id GLOB 'voice:*')`,
    );
    const page = (reminders: ReminderDefinition[]) =>
      foregroundPage(
        reminders,
        (one) => foregroundDefinition(one, hers.get(one.id) !== null),
        FOREGROUND_REMINDER_LIMIT,
      );
    const result = {
      reminders: page(this.scheduled(FOREGROUND_REMINDER_LIMIT + 1)),
      pausedReminders: page(this.paused(FOREGROUND_REMINDER_LIMIT + 1)),
      items: foregroundPage(
        this.unacknowledged({ limit: FOREGROUND_LIST_LIMIT + 1, includeRoutineAlerts: false }),
        ({ id, title, dueAt, timezone, overdue }) => ({
          id,
          ...foregroundTitle(title),
          dueAt: zonedIso(dueAt, timezone),
          timezone,
          overdue,
        }),
      ),
    };
    // Count JSON bytes the model will receive, including the Brain adapter's escaping of '<'.
    const payloadBytes = () => Buffer.byteLength(JSON.stringify(result).replaceAll("<", "\\u003c"));
    for (const section of [result.items, result.pausedReminders, result.reminders]) {
      while (section.entries.length && payloadBytes() > FOREGROUND_LIST_BYTES) {
        section.entries.pop();
        section.hasMore = true;
      }
    }
    return result;
  }

  /** Clears the item for every client; repeating it is harmless. Returns false for unknown IDs. */
  acknowledge(id: string, now: number): boolean {
    this.#database
      .query(
        "UPDATE reminder_items SET acknowledged_at = ? WHERE run_id = ? AND acknowledged_at IS NULL",
      )
      .run(now, id);
    return !!this.#database.query("SELECT 1 FROM reminder_items WHERE run_id = ?").get(id);
  }

  nextDueAt(): number | undefined {
    return (
      this.#database
        .query<{ due: number | null }, []>(
          `SELECT min(next_due_at) AS due FROM routines WHERE ${IS_FREE}`,
        )
        .get()?.due ?? undefined
    );
  }

  /**
   * Settles every due slot in one transaction, so each slot yields at most one item even across a
   * crash or a second daemon on the same file. A slot is missed when it came due before
   * `runningSince` (the daemon was stopped) or is past the grace period (see
   * `REMINDER_OVERDUE_GRACE_MS` for the two boundaries). Missed slots follow
   * the reminder's missed-run policy; a slot that is on time always fires once.
   */
  fireDue(now: number, runningSince: number, tandems?: RoutineTandems): ReminderItem[] {
    const lateOnce = (slot: number) =>
      slot < runningSince || now - slot > REMINDER_OVERDUE_GRACE_MS;
    const missed = (slot: number) => slot < runningSince || now - slot >= REMINDER_OVERDUE_GRACE_MS;
    return this.#transaction(() => {
      const due = this.#database
        .query<RoutineRow, [number]>(
          `SELECT ${ROUTINE_COLUMNS} FROM routines
            WHERE next_due_at IS NOT NULL AND next_due_at <= ? AND ${IS_FREE}
            ORDER BY next_due_at ASC, routine_id ASC`,
        )
        .all(now);
      const fired: string[] = [];
      for (const row of due) {
        const record = (
          key: string,
          dueAt: number,
          slots: number,
          lowerBound: boolean,
          item?: { missedSlots: number },
        ) => {
          const runId = crypto.randomUUID();
          // A routine already running (or awaiting reconciliation) skips this slot instead.
          const executes = item !== undefined && row.action !== null;
          const overlaps = executes && hasOpenExecution(this.#database, row.routine_id);
          const claimed = this.#database
            .query(
              `INSERT INTO routine_runs (run_id, routine_id, occurrence_key, due_at, slot_count,
                 slot_count_lower_bound, state, claimed_at, completed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (routine_id, occurrence_key) DO NOTHING`,
            )
            .run(
              runId,
              row.routine_id,
              overlaps ? `overlap:${dueAt}` : key,
              dueAt,
              slots,
              lowerBound ? 1 : 0,
              item && !overlaps ? "claimed" : "skipped",
              now,
              item && !overlaps ? null : now,
            ).changes;
          if (!claimed || !item || overlaps) return;
          if (executes) {
            // Pin what runs now; later edits to the routine cannot change this run.
            claimExecution(
              this.#database,
              {
                runId,
                routineId: row.routine_id,
                title: row.title,
                action: row.action!,
                dueAt,
                now,
              },
              tandems,
            );
            this.#database
              .query(
                "UPDATE routines SET run_count = run_count + 1, last_fired_at = ? WHERE routine_id = ?",
              )
              .run(now, row.routine_id);
            return;
          }
          this.#database
            .query(
              `INSERT INTO reminder_items (run_id, title, timezone, fired_at, overdue, missed_slots,
                 missed_slots_lower_bound)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              runId,
              row.title,
              row.timezone,
              now,
              item.missedSlots > 0 ? 1 : 0,
              item.missedSlots,
              lowerBound ? 1 : 0,
            );
          this.#database
            .query("UPDATE routine_runs SET state = 'completed', completed_at = ? WHERE run_id = ?")
            .run(now, runId);
          this.#database
            .query(
              "UPDATE routines SET run_count = run_count + 1, last_fired_at = ? WHERE routine_id = ?",
            )
            .run(now, row.routine_id);
          fired.push(runId);
        };

        if (row.kind === "once") {
          const slot = row.next_due_at!;
          this.#database
            .query("UPDATE routines SET next_due_at = NULL WHERE routine_id = ?")
            .run(row.routine_id);
          record(`once:${slot}`, slot, 1, false, { missedSlots: lateOnce(slot) ? 1 : 0 });
          continue;
        }
        const slots = dueSlots(row.cron!, row.timezone, row.next_due_at!, now);
        this.#database
          .query("UPDATE routines SET next_due_at = ? WHERE routine_id = ?")
          .run(slots.next ?? null, row.routine_id);
        const onTime = missed(slots.last) ? undefined : slots.last;
        const missedCount = slots.count - (onTime === undefined ? 0 : 1);
        if (missedCount > 0) {
          const latestMissed = onTime === undefined ? slots.last : slots.previous!;
          if (row.missed_run_policy === "coalesce")
            record(`coalesce:${slots.first}`, slots.first, missedCount, slots.lowerBound, {
              missedSlots: missedCount,
            });
          else if (row.missed_run_policy === "skip")
            record(`skip:${slots.first}`, slots.first, missedCount, slots.lowerBound);
          else {
            if (missedCount > 1)
              record(`skip:${slots.first}`, slots.first, missedCount - 1, slots.lowerBound);
            record(`slot:${latestMissed}`, latestMissed, 1, false, { missedSlots: 1 });
          }
        }
        if (onTime !== undefined) record(`slot:${onTime}`, onTime, 1, false, { missedSlots: 0 });
      }
      if (fired.length === 0) return [];
      const firedIds = new Set(fired);
      return this.unacknowledged().filter((item) => firedIds.has(item.id));
    });
  }
}

export type ReminderClockOptions = {
  routineTandems?: RoutineTandems;
  now?: () => number;
  onFired?: (items: ReminderItem[]) => void;
  /** Runs after every settle, so claimed routine runs can be started. */
  onSettled?: () => void;
  onError?: (error: unknown) => void;
};

/**
 * The daemon's clock for reminders. It catches up on anything that came due while the
 * daemon was stopped before arming, and between due times it touches SQLite only on writes made
 * through it or the backstop.
 */
export class ReminderClock {
  readonly #store: ReminderStore;
  readonly #routineTandems?: RoutineTandems;
  readonly #now: () => number;
  readonly #onFired?: (items: ReminderItem[]) => void;
  readonly #onSettled?: () => void;
  readonly #onError?: (error: unknown) => void;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #nextDueAt: number | undefined;
  #hintReadAt = 0;
  #startedAt = 0;
  #running = false;

  constructor(store: ReminderStore, options: ReminderClockOptions = {}) {
    this.#store = store;
    this.#routineTandems = options.routineTandems;
    this.#now = options.now ?? Date.now;
    this.#onFired = options.onFired;
    this.#onSettled = options.onSettled;
    this.#onError = options.onError;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#startedAt = this.#now();
    this.#tick(true);
  }

  stop(): void {
    this.#running = false;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** Reschedules the timer after a change made outside this clock, such as an approved pause. */
  changed(): void {
    this.#tick(true);
  }

  create(input: ReminderCreate) {
    const result = this.#store.create(input, this.#now());
    this.#tick(true);
    return result;
  }

  now(): number {
    return this.#now();
  }

  /** Saves what `ReminderStore.saveOnce` does, on this clock. */
  saveOnce(reminder: Parameters<ReminderStore["saveOnce"]>[0]) {
    const now = this.#now();
    const status = this.#store.saveOnce(reminder, now);
    this.#tick(true);
    return { status, now };
  }

  /**
   * Settles anything already due first, so a pause or a new schedule cannot swallow a slot the
   * timer has not reached yet (up to a wake check late after sleep). A one-shot that fires here is
   * spent, and the edit then finds nothing to change.
   */
  update(id: string, patch: ReminderUpdate): ReminderDefinition {
    const now = this.#now();
    const drained = !this.#running || this.#settle(now);
    let reminder: ReminderDefinition;
    try {
      reminder = this.#store.update(id, patch, now);
    } catch (error) {
      // A failed edit leaves the timer alone, unless its settle left a claimed run unstarted.
      // The retry still settles by the next due time that settle just read.
      if (!drained) {
        clearTimeout(this.#timer);
        this.#timer = undefined;
        this.#rearm(now, false);
      }
      throw error;
    }
    this.#tick(true);
    return reminder;
  }

  cancel(id: string, revision?: number): boolean {
    const cancelled = this.#store.cancel(id, this.#now(), revision);
    this.#tick(true);
    return cancelled;
  }

  runNow(id: string, clientRequestId: string) {
    const result = this.#store.runNow(id, clientRequestId, this.#now());
    if (result.created) this.#onFired?.([result.item]);
    return result;
  }

  acknowledge(id: string): boolean {
    return this.#store.acknowledge(id, this.#now());
  }

  pausedRoutines(): PausedRoutine[] {
    return this.#store.pausedRoutines();
  }

  enableRoutine(id: string, revision: number, acknowledgeRun?: string, administrator = false) {
    const enabled = this.#store.enableRoutine(
      id,
      revision,
      this.#now(),
      acknowledgeRun,
      administrator,
    );
    this.#tick(true);
    return enabled;
  }

  executorRoutine(executor: string) {
    return this.#store.executorRoutine(executor);
  }

  /** The next `count` slots after now on this clock, for a preview. */
  upcomingSlots(cron: string, timezone: string, count: number) {
    return upcomingSlots(cron, timezone, this.#now(), count);
  }

  stageRoutine(input: Parameters<ReminderStore["stageRoutine"]>[0]) {
    return this.#store.stageRoutine(input, this.#now());
  }

  pauseRoutine(id: string, revision: number, acknowledgeRun?: string) {
    const routine = this.#store.pauseRoutine(id, revision, this.#now(), acknowledgeRun);
    this.#tick(true);
    return routine;
  }

  list() {
    return {
      reminders: this.#store.scheduled(),
      pausedReminders: this.#store.paused(),
      items: this.#store.unacknowledged(),
    };
  }

  /** Returns false when the drain failed, so a claimed run may be waiting to start. */
  #settle(now: number): boolean {
    const fired = this.#store.fireDue(now, this.#startedAt, this.#routineTandems);
    this.#nextDueAt = this.#store.nextDueAt();
    this.#hintReadAt = now;
    if (fired.length > 0) this.#onFired?.(fired);
    // A failed drain must not fail the edit that settled; a retry settles and drains again.
    try {
      this.#onSettled?.();
      return true;
    } catch (error) {
      this.#onError?.(error);
      return false;
    }
  }

  #tick(readHint: boolean): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#running) return;
    const now = this.#now();
    let drained = true;
    try {
      if (
        readHint ||
        now - this.#hintReadAt >= DUE_HINT_BACKSTOP_MS ||
        (this.#nextDueAt !== undefined && this.#nextDueAt <= now)
      ) {
        drained = this.#settle(now);
      }
    } catch (error) {
      this.#onError?.(error);
      this.#arm(SETTLE_RETRY_MS, true);
      return;
    }
    this.#rearm(now, drained);
  }

  /** Arms for the next due time or wake check, or sooner to retry a failed drain. */
  #rearm(now: number, drained: boolean): void {
    const delay =
      this.#nextDueAt === undefined
        ? WAKE_CHECK_MS
        : Math.min(Math.max(this.#nextDueAt - now, 0), WAKE_CHECK_MS);
    if (drained) this.#arm(delay, false);
    else this.#arm(Math.min(delay, SETTLE_RETRY_MS), true);
  }

  #arm(delay: number, readHint: boolean): void {
    // A callback may already have stopped or rescheduled the clock.
    if (!this.#running || this.#timer !== undefined) return;
    this.#timer = setTimeout(() => this.#tick(readHint), delay);
    this.#timer.unref?.();
  }
}
