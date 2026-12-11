import type { Database } from "bun:sqlite";
import type { ReminderTransaction } from "./reminders.ts";

/**
 * Durable execution of scheduled routines (ADR 0004). The clock claims an occurrence and pins what
 * to run in one transaction; the runner then starts it at most once and settles it from the
 * executor's receipt. Once a start may have happened, recovery only ever asks the executor what
 * became of that run ID; it never starts the work again.
 */

/** What an executor receives: fixed at claim, untouched by later edits to the routine. */
export type RoutineClaim = {
  runId: string;
  routineId: string;
  title: string;
  executor: string;
  action: unknown;
  dueAt: string;
  claimedAt: string;
};

export type RoutineOutcome = { status: "completed" } | { status: "failed"; error: string };

export type RoutineExecutor = {
  /**
   * Starts the run identified by `claim.runId`. Throw `RoutineNotStartedError` only when nothing
   * can have happened; any other failure is treated as an uncertain effect.
   */
  start(claim: RoutineClaim): Promise<{ ref: string; settled: Promise<RoutineOutcome> }>;
  /** Reports what became of a run, from its receipt. Must never start work. */
  reconcile(
    claim: RoutineClaim,
    ref: string | null,
  ): Promise<RoutineOutcome | { status: "running" } | { status: "unknown" }>;
};

/** Thrown by `RoutineExecutor.start` when it is certain the run did not begin. */
export class RoutineNotStartedError extends Error {}

export type RoutineExecutionState =
  | "claimed"
  | "starting"
  | "running"
  | "indeterminate"
  | "completed"
  | "failed";

export type RoutineExecution = RoutineClaim & {
  state: RoutineExecutionState;
  ref?: string;
  error?: string;
};

const OPEN_STATES = "('claimed', 'starting', 'running', 'indeterminate')";
/** How often runs this process did not start (or lost track of) are reconciled. */
const RECONCILE_MS = 60_000;
const STOP_GRACE_MS = 5_000;

/** Schema 42: what a routine runs, and each run's execution state and receipt. */
export function migrateRoutineExecutions(database: Database): void {
  const columns = new Set(
    database
      .query<{ name: string }, []>("PRAGMA table_info(routines)")
      .all()
      .map(({ name }) => name),
  );
  if (!columns.has("action"))
    database.exec(
      "ALTER TABLE routines ADD COLUMN action TEXT CHECK (action IS NULL OR json_valid(action))",
    );
  // The run whose unknown outcome paused the routine, kept until the routine is enabled again.
  if (!columns.has("paused_by_run"))
    database.exec("ALTER TABLE routines ADD COLUMN paused_by_run TEXT");
  database.exec(`
    CREATE TABLE IF NOT EXISTS routine_executions (
      run_id TEXT PRIMARY KEY REFERENCES routine_runs(run_id),
      routine_id TEXT NOT NULL REFERENCES routines(routine_id),
      title TEXT NOT NULL,
      executor TEXT NOT NULL,
      action_json TEXT NOT NULL CHECK (json_valid(action_json)),
      due_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN
        ('claimed', 'starting', 'running', 'indeterminate', 'completed', 'failed')),
      ref TEXT,
      error TEXT,
      claimed_at INTEGER NOT NULL,
      started_at INTEGER,
      settled_at INTEGER
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS routine_executions_one_open ON routine_executions(routine_id)
      WHERE state IN ${OPEN_STATES};
  `);
}

/** The action a routine runs: `{ executor, input }`, validated when the routine is created. */
export type RoutineAction = { executor: string; input?: unknown };

export function validAction(value: RoutineAction): string {
  if (
    !value ||
    typeof value.executor !== "string" ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(value.executor)
  )
    throw new Error("action.executor must be a lowercase name");
  const json = JSON.stringify({ executor: value.executor, input: value.input ?? null });
  if (json.length > 16_384) throw new Error("action is too large");
  return json;
}

/** A routine's latest run, as an operator sees it while deciding whether to resume the routine. */
export type RoutineRunStatus = {
  runId: string;
  dueAt: string;
  state: RoutineExecutionState;
  error?: string;
  settledAt?: string;
};

/** The open run if there is one (it is what blocks enabling), else the latest by claim time. */
export function latestExecution(database: Database, routineId: string): RoutineRunStatus | null {
  const row = database
    .query<
      {
        run_id: string;
        due_at: number;
        state: RoutineExecutionState;
        error: string | null;
        settled_at: number | null;
      },
      [string]
    >(
      `SELECT run_id, due_at, state, error, settled_at FROM routine_executions
        WHERE routine_id = ?
        ORDER BY state IN ${OPEN_STATES} DESC, claimed_at DESC, run_id DESC LIMIT 1`,
    )
    .get(routineId);
  if (!row) return null;
  return {
    runId: row.run_id,
    dueAt: new Date(row.due_at).toISOString(),
    state: row.state,
    ...(row.error === null ? {} : { error: row.error }),
    ...(row.settled_at === null ? {} : { settledAt: new Date(row.settled_at).toISOString() }),
  };
}

export function hasOpenExecution(database: Database, routineId: string): boolean {
  return !!database
    .query(`SELECT 1 FROM routine_executions WHERE routine_id = ? AND state IN ${OPEN_STATES}`)
    .get(routineId);
}

/** Records the claim for a run inside the clock's claiming transaction. */
export function claimExecution(
  database: Database,
  claim: {
    runId: string;
    routineId: string;
    title: string;
    action: string;
    dueAt: number;
    now: number;
  },
): void {
  const { executor } = JSON.parse(claim.action) as RoutineAction;
  database
    .query(
      `INSERT INTO routine_executions (run_id, routine_id, title, executor, action_json, due_at,
         state, claimed_at)
       VALUES (?, ?, ?, ?, ?, ?, 'claimed', ?)`,
    )
    .run(claim.runId, claim.routineId, claim.title, executor, claim.action, claim.dueAt, claim.now);
}

type ExecutionRow = {
  run_id: string;
  routine_id: string;
  title: string;
  executor: string;
  action_json: string;
  due_at: number;
  state: RoutineExecutionState;
  ref: string | null;
  error: string | null;
  claimed_at: number;
};

const EXECUTION_COLUMNS = `run_id, routine_id, title, executor, action_json, due_at, state, ref,
  error, claimed_at`;

function claimOf(row: ExecutionRow): RoutineClaim {
  const { input } = JSON.parse(row.action_json) as RoutineAction;
  return {
    runId: row.run_id,
    routineId: row.routine_id,
    title: row.title,
    executor: row.executor,
    action: input ?? null,
    dueAt: new Date(row.due_at).toISOString(),
    claimedAt: new Date(row.claimed_at).toISOString(),
  };
}

function execution(row: ExecutionRow): RoutineExecution {
  return {
    ...claimOf(row),
    state: row.state,
    ...(row.ref === null ? {} : { ref: row.ref }),
    ...(row.error === null ? {} : { error: row.error }),
  };
}

export type RoutineRunnerOptions = {
  now?: () => number;
  onError?: (error: unknown) => void;
  /** How long `stop()` waits for starts already underway. */
  stopGraceMs?: number;
};

/** Starts claimed runs once each, and settles them from their executors' receipts. */
export class RoutineRunner {
  readonly #database: Database;
  readonly #transaction: ReminderTransaction;
  readonly #executors: ReadonlyMap<string, RoutineExecutor>;
  readonly #now: () => number;
  readonly #onError?: (error: unknown) => void;
  readonly #stopGraceMs: number;
  readonly #inFlight = new Set<Promise<void>>();
  /** Runs this process started and is still awaiting; others are reconciled instead. */
  readonly #watching = new Set<string>();
  #timer: ReturnType<typeof setInterval> | undefined;
  /** No new starts or reconciles. */
  #stopped = false;
  /** Past the stop grace: the ledger may be closing, so answers that arrive now are not written. */
  #closed = false;

  constructor(
    database: Database,
    transaction: ReminderTransaction,
    executors: Readonly<Record<string, RoutineExecutor>>,
    options: RoutineRunnerOptions = {},
  ) {
    this.#database = database;
    this.#transaction = transaction;
    this.#executors = new Map(Object.entries(executors));
    this.#now = options.now ?? Date.now;
    this.#onError = options.onError;
    this.#stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;
  }

  /**
   * Call before the clock arms. A run left `starting` may have reached its executor, so it becomes
   * indeterminate: its routine pauses and the user is told. Then every run that may still be
   * outstanding is reconciled from its receipt.
   */
  recover(): void {
    const now = this.#now();
    for (const row of this.#rows("starting"))
      this.#markIndeterminate(row, now, "Interrupted while starting");
    this.#track(this.reconcile());
    this.#timer = setInterval(() => this.#track(this.reconcile()), RECONCILE_MS);
    this.#timer.unref?.();
  }

  /** Starts every claimed run. Safe to call often and from several daemons. */
  drain(): void {
    if (this.#stopped) return;
    for (const row of this.#rows("claimed")) {
      const now = this.#now();
      const reserved = this.#database
        .query(
          `UPDATE routine_executions SET state = 'starting', started_at = ?
            WHERE run_id = ? AND state = 'claimed'`,
        )
        .run(now, row.run_id).changes;
      if (!reserved) continue;
      const executor = this.#executors.get(row.executor);
      if (!executor) {
        this.#settle(row.run_id, ["starting"], {
          status: "failed",
          error: `No executor named ${row.executor}`,
        });
        continue;
      }
      this.#track(this.#start(executor, row));
    }
  }

  /**
   * Stops starting runs, and waits a bounded time for starts already underway, recording their
   * answers. It never waits for a run to finish: after the grace nothing more is written, and the
   * next boot settles a running run from its receipt and treats a start that had not answered as
   * indeterminate.
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#timer);
    const { promise: grace, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, this.#stopGraceMs);
    await Promise.race([Promise.allSettled(this.#inFlight), grace]);
    clearTimeout(timer);
    this.#closed = true;
  }

  executions(): RoutineExecution[] {
    return this.#database
      .query<ExecutionRow, []>(
        `SELECT ${EXECUTION_COLUMNS} FROM routine_executions ORDER BY claimed_at ASC, run_id ASC`,
      )
      .all()
      .map(execution);
  }

  async #start(executor: RoutineExecutor, row: ExecutionRow): Promise<void> {
    const claim = claimOf(row);
    let started: Awaited<ReturnType<RoutineExecutor["start"]>>;
    try {
      started = await executor.start(claim);
    } catch (error) {
      if (this.#closed) return;
      // A peer's recovery may already have marked this start indeterminate; the answer still counts.
      if (error instanceof RoutineNotStartedError)
        this.#settle(row.run_id, ["starting", "indeterminate"], {
          status: "failed",
          error: error.message,
        });
      else this.#markIndeterminate(row, this.#now(), describe(error));
      return;
    }
    if (this.#closed) return;
    // A peer's recovery may already have marked this run indeterminate, or recorded it running
    // from a receipt without knowing its ref. A settled outcome that won the race stands.
    const running = this.#database
      .query(
        `UPDATE routine_executions SET state = 'running', ref = ?
          WHERE run_id = ? AND (state IN ('starting', 'indeterminate')
            OR (state = 'running' AND ref IS NULL))`,
      )
      .run(started.ref, row.run_id).changes;
    if (!running) return;
    // Awaited outside the start, so a long run does not hold up `stop()`.
    this.#watching.add(row.run_id);
    void started.settled
      .then((outcome) => {
        if (!this.#closed) this.#settle(row.run_id, ["running"], outcome);
      })
      // The run began but its outcome was lost, or could not be recorded; its receipt decides later.
      .catch((error: unknown) => this.#onError?.(error))
      .finally(() => this.#watching.delete(row.run_id));
  }

  /** Settles outstanding runs this process is not already awaiting, from their receipts. */
  async reconcile(): Promise<void> {
    if (this.#stopped) return;
    const rows = [...this.#rows("indeterminate"), ...this.#rows("running")].filter(
      ({ run_id }) => !this.#watching.has(run_id),
    );
    for (const row of rows) {
      const executor = this.#executors.get(row.executor);
      if (!executor) continue;
      try {
        const result = await executor.reconcile(claimOf(row), row.ref);
        if (this.#closed) return;
        if (result.status === "completed" || result.status === "failed")
          this.#settle(row.run_id, [row.state], result);
        else if (result.status === "running" && row.state === "indeterminate")
          this.#database
            .query(`UPDATE routine_executions SET state = 'running'
                WHERE run_id = ? AND state = 'indeterminate'`)
            .run(row.run_id);
      } catch (error) {
        this.#onError?.(error);
      }
    }
  }

  /** Finishes a run from `from`; the routine's pause and any attention item stay as they are. */
  #settle(runId: string, from: RoutineExecutionState[], outcome: RoutineOutcome): void {
    const now = this.#now();
    this.#transaction(() => {
      const changed = this.#database
        .query(
          `UPDATE routine_executions SET state = ?, error = ?, settled_at = ?
            WHERE run_id = ? AND state IN (SELECT value FROM json_each(?))`,
        )
        .run(
          outcome.status,
          outcome.status === "failed" ? outcome.error.slice(0, 500) : null,
          now,
          runId,
          JSON.stringify(from),
        ).changes;
      if (changed)
        this.#database
          .query("UPDATE routine_runs SET state = 'completed', completed_at = ? WHERE run_id = ?")
          .run(now, runId);
    });
  }

  /**
   * The run may or may not have happened. Pause its routine and leave one item for the user; the
   * run is reconciled from its receipt, never started again.
   */
  #markIndeterminate(row: ExecutionRow, now: number, reason: string): void {
    this.#transaction(() => {
      const changed = this.#database
        .query(
          `UPDATE routine_executions SET state = 'indeterminate', error = ?
            WHERE run_id = ? AND state IN ('starting', 'running')`,
        )
        .run(reason.slice(0, 500), row.run_id).changes;
      if (!changed) return;
      this.#database
        .query(
          `UPDATE routines SET paused_at = coalesce(paused_at, ?),
             paused_by_run = coalesce(paused_by_run, ?), next_due_at = NULL
            WHERE routine_id = ?`,
        )
        .run(now, row.run_id, row.routine_id);
      this.#database
        .query(
          `INSERT INTO reminder_items (run_id, title, timezone, fired_at, overdue, missed_slots)
           SELECT ?, ?, timezone, ?, 0, 0 FROM routines WHERE routine_id = ?
           ON CONFLICT (run_id) DO NOTHING`,
        )
        .run(
          row.run_id,
          `${row.title}: paused, its last run may not have finished`,
          now,
          row.routine_id,
        );
    });
  }

  #rows(state: RoutineExecutionState): ExecutionRow[] {
    return this.#database
      .query<ExecutionRow, [string]>(
        `SELECT ${EXECUTION_COLUMNS} FROM routine_executions WHERE state = ?
          ORDER BY claimed_at ASC, run_id ASC`,
      )
      .all(state);
  }

  #track(work: Promise<void>): void {
    const tracked = work.catch((error: unknown) => this.#onError?.(error));
    this.#inFlight.add(tracked);
    void tracked.finally(() => this.#inFlight.delete(tracked));
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : "Executor failed";
}
