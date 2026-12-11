import type { Database } from "bun:sqlite";

export type ReminderTransaction = <T>(operation: () => T) => T;

/** A reminder delivered this long after its due time while the daemon was running is overdue. */
export const REMINDER_OVERDUE_GRACE_MS = 60_000;
const MAX_TITLE_LENGTH = 500;
const MAX_CLIENT_REQUEST_ID_LENGTH = 200;
/** Re-check the clock at least this often so a sleeping host catches up soon after waking. */
const WAKE_CHECK_MS = 30_000;
/** Re-read the next due time this often even when nothing changed through this process. */
const DUE_HINT_BACKSTOP_MS = 10 * 60_000;

export type ScheduledReminder = {
  id: string;
  title: string;
  dueAt: string;
  timezone: string;
  createdAt: string;
};

export type ReminderItem = {
  id: string;
  reminderId: string;
  title: string;
  dueAt: string;
  timezone: string;
  firedAt: string;
  overdue: boolean;
};

export type ReminderCreate = {
  title: string;
  dueAt: string;
  timezone?: string;
  clientRequestId?: string;
};

type RoutineRow = {
  routine_id: string;
  title: string;
  run_at: number;
  timezone: string;
  created_at: number;
};

type ItemRow = {
  run_id: string;
  routine_id: string;
  title: string;
  due_at: number;
  timezone: string;
  fired_at: number;
  overdue: number;
};

const iso = (ms: number) => new Date(ms).toISOString();

function scheduledReminder(row: RoutineRow): ScheduledReminder {
  return {
    id: row.routine_id,
    title: row.title,
    dueAt: iso(row.run_at),
    timezone: row.timezone,
    createdAt: iso(row.created_at),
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
  };
}

function validTimezone(timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: timezone }).resolvedOptions().timeZone;
  } catch {
    throw new Error("timezone must be an IANA time zone");
  }
}

/** Durable one-shot reminders on the ledger's shared connection (ADR 0004). */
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

  create(input: ReminderCreate, now: number): { reminder: ScheduledReminder; created: boolean } {
    const title = input.title.trim();
    if (!title || title.length > MAX_TITLE_LENGTH)
      throw new Error(`title must be 1-${MAX_TITLE_LENGTH} characters`);
    // Without an offset the daemon's zone would silently decide the instant.
    const runAt = /(?:Z|[+-]\d{2}:\d{2})$/i.test(input.dueAt) ? Date.parse(input.dueAt) : NaN;
    if (!Number.isFinite(runAt))
      throw new Error("dueAt must be an ISO 8601 time with Z or a UTC offset");
    const timezone = validTimezone(
      input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
    const clientRequestId = input.clientRequestId?.trim() || null;
    if (clientRequestId && clientRequestId.length > MAX_CLIENT_REQUEST_ID_LENGTH)
      throw new Error("clientRequestId is too long");
    return this.#transaction(() => {
      if (clientRequestId) {
        const existing = this.#database
          .query<RoutineRow, [string]>(
            `SELECT routine_id, title, run_at, timezone, created_at FROM routines
              WHERE client_request_id = ?`,
          )
          .get(clientRequestId);
        if (existing) return { reminder: scheduledReminder(existing), created: false };
      }
      if (runAt <= now) throw new Error("dueAt must be in the future");
      const row: RoutineRow = {
        routine_id: crypto.randomUUID(),
        title,
        run_at: runAt,
        timezone,
        created_at: now,
      };
      this.#database
        .query(
          `INSERT INTO routines
             (routine_id, kind, title, timezone, run_at, next_due_at, client_request_id, created_at)
           VALUES (?, 'once', ?, ?, ?, ?, ?, ?)`,
        )
        .run(row.routine_id, title, timezone, runAt, runAt, clientRequestId, now);
      return { reminder: scheduledReminder(row), created: true };
    });
  }

  /** Cancels a reminder that has not fired yet. */
  cancel(id: string): boolean {
    return (
      this.#database
        .query("DELETE FROM routines WHERE routine_id = ? AND next_due_at IS NOT NULL")
        .run(id).changes > 0
    );
  }

  scheduled(): ScheduledReminder[] {
    return this.#database
      .query<RoutineRow, []>(
        `SELECT routine_id, title, run_at, timezone, created_at FROM routines
          WHERE next_due_at IS NOT NULL ORDER BY created_at DESC, routine_id ASC`,
      )
      .all()
      .map(scheduledReminder);
  }

  /** Items every client shows until one of them acknowledges it. */
  unacknowledged(): ReminderItem[] {
    return this.#database
      .query<ItemRow, []>(
        `SELECT i.run_id, r.routine_id, r.title, u.due_at, r.timezone, i.fired_at, i.overdue
           FROM reminder_items i
           JOIN routine_runs u ON u.run_id = i.run_id
           JOIN routines r ON r.routine_id = u.routine_id
          WHERE i.acknowledged_at IS NULL
          ORDER BY u.due_at ASC, i.run_id ASC`,
      )
      .all()
      .map(reminderItem);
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
        .query<{ due: number | null }, []>("SELECT min(next_due_at) AS due FROM routines")
        .get()?.due ?? undefined
    );
  }

  /**
   * Claims each due occurrence and creates its shared item in one transaction, so an occurrence
   * produces exactly one item even across a crash or a second daemon on the same file. Anything
   * due before `runningSince` came due while the daemon was stopped and is overdue.
   */
  fireDue(now: number, runningSince: number): ReminderItem[] {
    return this.#transaction(() => {
      const due = this.#database
        .query<{ routine_id: string; next_due_at: number }, [number]>(
          `SELECT routine_id, next_due_at FROM routines
            WHERE next_due_at IS NOT NULL AND next_due_at <= ?
            ORDER BY next_due_at ASC, routine_id ASC`,
        )
        .all(now);
      const fired: string[] = [];
      for (const { routine_id, next_due_at } of due) {
        const runId = crypto.randomUUID();
        const claimed = this.#database
          .query(
            `INSERT INTO routine_runs (run_id, routine_id, occurrence_key, due_at, state, claimed_at)
             VALUES (?, ?, ?, ?, 'claimed', ?)
             ON CONFLICT (routine_id, occurrence_key) DO NOTHING`,
          )
          .run(runId, routine_id, `once:${next_due_at}`, next_due_at, now).changes;
        this.#database
          .query("UPDATE routines SET next_due_at = NULL WHERE routine_id = ?")
          .run(routine_id);
        if (!claimed) continue;
        this.#database
          .query("INSERT INTO reminder_items (run_id, fired_at, overdue) VALUES (?, ?, ?)")
          .run(
            runId,
            now,
            next_due_at < runningSince || now - next_due_at > REMINDER_OVERDUE_GRACE_MS ? 1 : 0,
          );
        this.#database
          .query("UPDATE routine_runs SET state = 'completed', completed_at = ? WHERE run_id = ?")
          .run(now, runId);
        fired.push(runId);
      }
      if (fired.length === 0) return [];
      const firedIds = new Set(fired);
      return this.unacknowledged().filter((item) => firedIds.has(item.id));
    });
  }
}

export type ReminderClockOptions = {
  now?: () => number;
  onFired?: (items: ReminderItem[]) => void;
  onError?: (error: unknown) => void;
};

/**
 * The daemon's clock for one-shot reminders. It catches up on anything that came due while the
 * daemon was stopped before arming, and between due times it touches SQLite only on writes made
 * through it or the backstop.
 */
export class ReminderClock {
  readonly #store: ReminderStore;
  readonly #now: () => number;
  readonly #onFired?: (items: ReminderItem[]) => void;
  readonly #onError?: (error: unknown) => void;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #nextDueAt: number | undefined;
  #hintReadAt = 0;
  #startedAt = 0;
  #running = false;

  constructor(store: ReminderStore, options: ReminderClockOptions = {}) {
    this.#store = store;
    this.#now = options.now ?? Date.now;
    this.#onFired = options.onFired;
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

  create(input: ReminderCreate) {
    const result = this.#store.create(input, this.#now());
    this.#tick(true);
    return result;
  }

  cancel(id: string): boolean {
    const cancelled = this.#store.cancel(id);
    this.#tick(true);
    return cancelled;
  }

  acknowledge(id: string): boolean {
    return this.#store.acknowledge(id, this.#now());
  }

  list() {
    return { reminders: this.#store.scheduled(), items: this.#store.unacknowledged() };
  }

  #tick(readHint: boolean): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#running) return;
    const now = this.#now();
    try {
      if (
        readHint ||
        now - this.#hintReadAt >= DUE_HINT_BACKSTOP_MS ||
        (this.#nextDueAt !== undefined && this.#nextDueAt <= now)
      ) {
        const fired = this.#store.fireDue(now, this.#startedAt);
        this.#nextDueAt = this.#store.nextDueAt();
        this.#hintReadAt = now;
        if (fired.length > 0) this.#onFired?.(fired);
      }
    } catch (error) {
      this.#onError?.(error);
    }
    const delay =
      this.#nextDueAt === undefined
        ? WAKE_CHECK_MS
        : Math.min(Math.max(this.#nextDueAt - now, 0), WAKE_CHECK_MS);
    this.#timer = setTimeout(() => this.#tick(false), delay);
    this.#timer.unref?.();
  }
}
