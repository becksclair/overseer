import type { Database } from "bun:sqlite";
import { ledgerHint } from "./ledger-hint.ts";
import type { ReminderTransaction } from "./reminders.ts";
import type { RoutineOwner } from "./routine-transcripts.ts";

/**
 * Durable execution of scheduled routines (ADR 0004). The clock claims an occurrence and pins what
 * to run in one transaction; the runner then starts it at most once and settles it from the
 * executor's receipt. Once a start may have happened, recovery only ever asks the executor what
 * became of that run ID; it never starts the work again.
 */

/** Startup policy by executor. The clock snapshots the tuple, never a mutable config name. */
export type RoutineTandems = ReadonlyMap<
  string,
  Readonly<{ provider: string; model: string; effort: string }>
>;

/** What an executor receives: fixed at claim, untouched by later edits to the routine. */
export type RoutineClaim = {
  runId: string;
  routineId: string;
  title: string;
  executor: string;
  action: unknown;
  /** Stored separately from action input. Each executor validates it before starting. */
  tandem?: unknown;
  dueAt: string;
  claimedAt: string;
};

export type RoutineOutcome = { status: "completed" } | { status: "failed"; error: string };

/** An executor that dispatches after admission may still get an uncertain start response. */
export type RoutineSettlement = RoutineOutcome | { status: "indeterminate"; reason: string };

/** What the runner tells a start about its own bookkeeping. */
export type RoutineStart = {
  /**
   * True once this run is durably recorded as running under the ref `start` returned; false if
   * that never happens (a peer settled or superseded it, or the daemon stopped first). Authority the
   * run hands out, such as its tools, should wait for this; `start` itself must not.
   */
  admitted: Promise<boolean>;
};

export type RoutineExecutor = {
  /**
   * Starts the run identified by `claim.runId`. Throw `RoutineNotStartedError` only when nothing
   * can have happened; any other failure is treated as an uncertain effect.
   */
  start(
    claim: RoutineClaim,
    run: RoutineStart,
  ): Promise<{ ref: string; settled: Promise<RoutineSettlement> }>;
  /**
   * Reports what became of a run, from its receipt and `owner`, the process that reserved its
   * start. Must never start work. `unknown` leaves the run alone (its owner may still be live);
   * `interrupted` means the run certainly stopped without an outcome its receipts can settle, so
   * it stays open and its routine pauses.
   */
  reconcile(
    claim: RoutineClaim,
    ref: string | null,
    owner: RoutineOwner | null,
  ): Promise<
    | RoutineOutcome
    | { status: "running" }
    | { status: "unknown" }
    | { status: "interrupted"; reason: string }
  >;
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

/** The one that continues an objective. See `objective-wakes.ts`. */
export const OBJECTIVE_EXECUTOR = "objective";

export const OPEN_STATES = "('claimed', 'starting', 'running', 'indeterminate')";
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

export type RoutineRunStatus = {
  runId: string;
  dueAt: string;
  state: RoutineExecutionState;
  error?: string;
  settledAt?: string;
  /** When its owner was found to have stopped without an outcome; only then may it be acknowledged. */
  interruptedAt?: string;
};

/** One run's status, as an operator sees it while deciding whether to resume its routine. */
export function executionStatus(database: Database, runId: string): RoutineRunStatus | null {
  const row = database
    .query<
      {
        run_id: string;
        due_at: number;
        state: RoutineExecutionState;
        error: string | null;
        settled_at: number | null;
        interrupted_at: number | null;
      },
      [string]
    >(
      `SELECT run_id, due_at, state, error, settled_at, interrupted_at FROM routine_executions
        WHERE run_id = ?`,
    )
    .get(runId);
  if (!row) return null;
  return {
    runId: row.run_id,
    dueAt: new Date(row.due_at).toISOString(),
    state: row.state,
    ...(row.error === null ? {} : { error: row.error }),
    ...(row.settled_at === null ? {} : { settledAt: new Date(row.settled_at).toISOString() }),
    ...(row.interrupted_at === null
      ? {}
      : { interruptedAt: new Date(row.interrupted_at).toISOString() }),
  };
}

/**
 * Closes `runId`, open since its owner certainly stopped without an outcome, as failed: the user
 * has acknowledged it, and its explanation stays. Anything else, including a run whose owner may
 * still be live, is left open. Call inside the transaction that resumes its routine.
 */
export function closeInterruptedRun(
  database: Database,
  routineId: string,
  runId: string,
  now: number,
): boolean {
  const closed = database
    .query(
      `UPDATE routine_executions SET state = 'failed', settled_at = ?
        WHERE run_id = ? AND routine_id = ? AND state = 'indeterminate'
          AND interrupted_at IS NOT NULL`,
    )
    .run(now, runId, routineId).changes;
  if (closed)
    database
      .query("UPDATE routine_runs SET state = 'completed', completed_at = ? WHERE run_id = ?")
      .run(now, runId);
  return closed > 0;
}

/** How many slots a run stands for: more than one when missed slots coalesced. */
type SlotCount = { slotCount: number; slotCountIsLowerBound?: true };

/**
 * What became of a routine's recent runs, for its administrator: the newest occurrence, the run
 * still open (at most one), and the newest result. Carries no errors, actions or run IDs.
 */
export type RoutineRunSummary = {
  latest?: SlotCount & {
    occurrence: "run" | "overlap" | "skipped";
    dueAt: string;
    /** A claimed run with no execution record, which the clock never leaves. */
    execution?: "unknown";
  };
  open?: SlotCount & {
    dueAt: string;
    state: "claimed" | "starting" | "running" | "indeterminate";
    /** Still indeterminate after its process was found stopped; only then may it be acknowledged. */
    interrupted?: true;
  };
  lastSettled?: SlotCount & { dueAt: string; state: "completed" | "failed"; settledAt: string };
};

type SummaryRow = {
  due_at: number;
  slot_count: number;
  slot_count_lower_bound: number;
};

const slotCount = (row: SummaryRow): SlotCount => ({
  slotCount: row.slot_count,
  ...(row.slot_count_lower_bound === 1 && { slotCountIsLowerBound: true as const }),
});

const NEWEST = "ORDER BY r.due_at DESC, r.claimed_at DESC, r.run_id LIMIT 1";

/**
 * Reads an executor routine's run summary. Reads only: call it inside a read transaction to see it
 * with the routine.
 */
export function routineRunSummary(database: Database, routineId: string): RoutineRunSummary {
  const latest = database
    .query<SummaryRow & { occurrence_key: string; executed: number }, [string]>(
      `SELECT r.occurrence_key, r.due_at, r.slot_count, r.slot_count_lower_bound,
              e.run_id IS NOT NULL AS executed
         FROM routine_runs r LEFT JOIN routine_executions e ON e.run_id = r.run_id
        WHERE r.routine_id = ? ${NEWEST}`,
    )
    .get(routineId);
  const newestExecution = (states: string) =>
    database
      .query<
        SummaryRow & {
          state: RoutineExecutionState;
          settled_at: number | null;
          interrupted_at: number | null;
        },
        [string]
      >(
        `SELECT e.due_at, e.state, e.settled_at, e.interrupted_at, r.slot_count,
                r.slot_count_lower_bound
           FROM routine_executions e JOIN routine_runs r ON r.run_id = e.run_id
          WHERE e.routine_id = ? AND e.state IN ${states} ${NEWEST}`,
      )
      .get(routineId);
  const open = newestExecution(OPEN_STATES);
  const settled = newestExecution("('completed', 'failed')");
  const occurrence = latest?.occurrence_key.startsWith("overlap:")
    ? "overlap"
    : latest?.occurrence_key.startsWith("skip:")
      ? "skipped"
      : "run";
  return {
    ...(latest && {
      latest: {
        occurrence,
        dueAt: new Date(latest.due_at).toISOString(),
        ...slotCount(latest),
        ...(occurrence === "run" && !latest.executed && { execution: "unknown" as const }),
      },
    }),
    ...(open && {
      open: {
        dueAt: new Date(open.due_at).toISOString(),
        state: open.state as NonNullable<RoutineRunSummary["open"]>["state"],
        ...slotCount(open),
        // A reconcile that later finds it running leaves interrupted_at behind.
        ...(open.state === "indeterminate" &&
          open.interrupted_at !== null && { interrupted: true as const }),
      },
    }),
    ...(settled && {
      lastSettled: {
        dueAt: new Date(settled.due_at).toISOString(),
        state: settled.state as "completed" | "failed",
        settledAt: new Date(settled.settled_at!).toISOString(),
        ...slotCount(settled),
      },
    }),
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
  tandems?: RoutineTandems,
): void {
  const action = JSON.parse(claim.action) as RoutineAction;
  const { executor } = action;
  const tandem = tandems?.get(executor);
  const snapshot = tandem ? JSON.stringify({ ...action, tandem }) : claim.action;
  database
    .query(
      `INSERT INTO routine_executions (run_id, routine_id, title, executor, action_json, due_at,
         state, claimed_at)
       VALUES (?, ?, ?, ?, ?, ?, 'claimed', ?)`,
    )
    .run(claim.runId, claim.routineId, claim.title, executor, snapshot, claim.dueAt, claim.now);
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
  owner: string | null;
};

const EXECUTION_COLUMNS = `run_id, routine_id, title, executor, action_json, due_at, state, ref,
  error, claimed_at, owner`;

function claimOf(row: ExecutionRow): RoutineClaim {
  const { input, tandem } = JSON.parse(row.action_json) as RoutineAction & { tandem?: unknown };
  return {
    runId: row.run_id,
    routineId: row.routine_id,
    title: row.title,
    executor: row.executor,
    action: input ?? null,
    ...(tandem !== undefined && { tandem }),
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
  /** This process, recorded with each start it reserves. */
  owner?: RoutineOwner;
  /** Runs on each reconcile tick, for housekeeping such as transcript retention. */
  onReconcile?: (now: number) => void;
  /** Runs once a run is settled, so that one which waited for it can be claimed. */
  onSettled?: () => void;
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
  readonly #owner: string | null;
  readonly #onReconcile?: (now: number) => void;
  readonly #onSettled?: () => void;
  readonly #hasOutstanding: () => boolean;
  readonly #inFlight = new Set<Promise<void>>();
  /** Runs this process started and is still awaiting; others are reconciled instead. */
  readonly #watching = new Set<string>();
  /** Runs this runner is starting: their executor has not yet answered. */
  readonly #starting = new Set<string>();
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
    this.#owner = options.owner ? JSON.stringify(options.owner) : null;
    this.#onReconcile = options.onReconcile;
    this.#onSettled = options.onSettled;
    this.#hasOutstanding = ledgerHint(
      database,
      () =>
        !!database
          .query(`SELECT 1 FROM routine_executions WHERE state IN ${OPEN_STATES} LIMIT 1`)
          .get(),
    );
  }

  /**
   * Call before the clock arms. A run left `starting` may have reached its executor, so it becomes
   * indeterminate: its routine pauses and the user is told. Then every run that may still be
   * outstanding is reconciled from its receipt.
   */
  recover(): void {
    const now = this.#now();
    // A start recorded without its owner may have reached its executor; one with an owner is
    // left to its executor's receipt, since that owner may still be starting it. With no executor
    // to ask, it is treated as interrupted.
    for (const row of this.#rows("starting"))
      if (row.owner === null || !this.#executors.has(row.executor))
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
          `UPDATE routine_executions SET state = 'starting', started_at = ?, owner = ?
            WHERE run_id = ? AND state = 'claimed'`,
        )
        .run(now, this.#owner, row.run_id).changes;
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
    const { promise: admitted, resolve: admit } = Promise.withResolvers<boolean>();
    this.#starting.add(row.run_id);
    try {
      await this.#startOnce(executor, row, admitted, admit);
    } finally {
      this.#starting.delete(row.run_id);
      // Every path that did not record this run as running denies its admission.
      admit(false);
    }
  }

  async #startOnce(
    executor: RoutineExecutor,
    row: ExecutionRow,
    admitted: Promise<boolean>,
    admit: (value: boolean) => void,
  ): Promise<void> {
    const claim = claimOf(row);
    let started: Awaited<ReturnType<RoutineExecutor["start"]>>;
    try {
      started = await executor.start(claim, { admitted });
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
    // Observe rejection even if recording admission throws. Only an admitted run is watched below.
    void started.settled.catch(() => {});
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
    admit(true);
    // Awaited outside the start, so a long run does not hold up `stop()`.
    this.#watching.add(row.run_id);
    void started.settled
      .then((outcome) => {
        if (this.#closed) return;
        if (outcome.status === "indeterminate")
          this.#markIndeterminate(row, this.#now(), outcome.reason);
        else this.#settle(row.run_id, ["running"], outcome);
      })
      // The run began but its outcome was lost, or could not be recorded; its receipt decides later.
      .catch((error: unknown) => this.#onError?.(error))
      .finally(() => this.#watching.delete(row.run_id));
  }

  /** Settles outstanding runs this process is not already awaiting, from their receipts. */
  async reconcile(): Promise<void> {
    if (this.#stopped) return;
    try {
      this.#onReconcile?.(this.#now());
    } catch (error) {
      this.#onError?.(error);
    }
    // Receipts can change outside the ledger. Only an empty queue can sleep through a tick.
    if (!this.#hasOutstanding()) return;
    const rows = this.#database
      .query<ExecutionRow, []>(`
        SELECT ${EXECUTION_COLUMNS} FROM routine_executions
        WHERE state IN ${OPEN_STATES} AND state != 'claimed' AND (state != 'starting' OR owner IS NOT NULL)
        ORDER BY state, claimed_at, run_id
      `)
      .all()
      .filter(({ run_id }) => !this.#watching.has(run_id) && !this.#starting.has(run_id));
    for (const row of rows) {
      const executor = this.#executors.get(row.executor);
      if (!executor) continue;
      try {
        const result = await executor.reconcile(claimOf(row), row.ref, ownerOf(row));
        if (this.#closed) return;
        if (result.status === "completed" || result.status === "failed")
          this.#settle(row.run_id, [row.state], result);
        // Stopped without an outcome its receipts can settle: keep it open and pause its routine.
        else if (result.status === "interrupted")
          this.#markIndeterminate(row, this.#now(), result.reason, true);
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
    const settled = this.#transaction(() => {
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
      return changed > 0;
    });
    if (settled) this.#onSettled?.();
  }

  /**
   * The run may or may not have happened. Pause its routine and leave one item for the user; the
   * run is reconciled from its receipt, never started again.
   */
  /**
   * Keeps a run open and pauses its routine, telling the user once. `interrupted` records that its
   * owner certainly stopped, which only an explicit acknowledgement may close.
   */
  #markIndeterminate(row: ExecutionRow, now: number, reason: string, interrupted = false): void {
    this.#transaction(() => {
      const error = reason.slice(0, 500);
      const changed = this.#database
        .query(
          `UPDATE routine_executions SET state = 'indeterminate', error = ?, interrupted_at = ?
            WHERE run_id = ? AND state IN ('starting', 'running')`,
        )
        .run(error, interrupted ? now : null, row.run_id).changes;
      if (!changed) {
        // Already open and paused: only the interruption is new.
        if (interrupted)
          this.#database
            .query(
              `UPDATE routine_executions SET error = ?, interrupted_at = ?
                WHERE run_id = ? AND state = 'indeterminate' AND interrupted_at IS NULL`,
            )
            .run(error, now, row.run_id);
        return;
      }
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

/** The recorded owner, or null when absent or not in the expected shape. */
function ownerOf(row: ExecutionRow): RoutineOwner | null {
  if (row.owner === null) return null;
  const owner = JSON.parse(row.owner) as Partial<RoutineOwner>;
  return typeof owner.host === "string" &&
    Number.isSafeInteger(owner.pid) &&
    typeof owner.started === "string" &&
    typeof owner.instance === "string"
    ? (owner as RoutineOwner)
    : null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : "Executor failed";
}
