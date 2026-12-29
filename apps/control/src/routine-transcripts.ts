import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import type { BrainTranscriptRecord, BrainTranscripts } from "@overseer/brain-operator";
import { ledgerHint } from "./ledger-hint.ts";
import { wordsDeleted } from "./ledger-log.ts";

/**
 * Brain transcripts of scheduled routine runs (ADR 0001, ADR 0004). They belong to their run, not
 * to a voice session: nothing here is offered to memory capture, and a settled run's payloads are
 * pruned once they leave the learning evidence window. Execution outcomes are never pruned.
 */

type Transaction = <T>(operation: () => T) => T;

/** Settled runs keep their transcripts this long; open and indeterminate runs keep theirs. */
export const ROUTINE_TRANSCRIPT_RETENTION_MS = 7 * 24 * 60 * 60_000;

const PREFIX = "routine:";

/** A routine run's brain thread. Run IDs are daemon-issued, and no session thread lacks `/<n>`. */
export function routineThreadId(runId: string): string {
  return `${PREFIX}${runId}`;
}

function runIdOf(threadId: string): string {
  const runId = threadId.startsWith(PREFIX) ? threadId.slice(PREFIX.length) : "";
  if (!runId || runId.includes("/")) throw new Error(`Invalid routine thread ${threadId}`);
  return runId;
}

/** Schema 43: routine transcripts, who started each run, and which runs certainly stopped. */
export function migrateRoutineTranscripts(database: Database): void {
  const columns = new Set(
    database
      .query<{ name: string }, []>("PRAGMA table_info(routine_executions)")
      .all()
      .map(({ name }) => name),
  );
  // Written in the same compare-and-set that reserves the start, before anything is dispatched.
  if (!columns.has("owner"))
    database.exec(
      "ALTER TABLE routine_executions ADD COLUMN owner TEXT CHECK (owner IS NULL OR json_valid(owner))",
    );
  // Set only when its owner certainly stopped without an outcome; the user then decides.
  if (!columns.has("interrupted_at"))
    database.exec("ALTER TABLE routine_executions ADD COLUMN interrupted_at INTEGER");
  database.exec(`
    CREATE TABLE IF NOT EXISTS routine_transcript_entries (
      run_id TEXT NOT NULL REFERENCES routine_executions(run_id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL CHECK (sequence > 0),
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      committed_at TEXT NOT NULL,
      PRIMARY KEY (run_id, sequence)
    ) STRICT;
  `);
}

/** Which process started a run, so a later daemon can tell a live owner from a lost one. */
export type RoutineOwner = { host: string; pid: number; started: string; instance: string };

/** This process's identity; `started` is its start time as the process table reports it. */
export function currentOwner(instance: string = crypto.randomUUID()): RoutineOwner {
  return {
    host: hostname(),
    pid: process.pid,
    started: processStarted(process.pid) ?? "",
    instance,
  };
}

/**
 * When `pid` started, as a stable string, or undefined when no such process exists. Linux gives it
 * in clock ticks since boot; elsewhere `ps` prints it, in UTC so a zone change cannot alter it.
 */
export function processStarted(pid: number): string | undefined {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The command name may hold spaces or parentheses; fields resume after its last `)`.
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    } catch {
      return undefined;
    }
  }
  const result = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], {
    env: { LC_ALL: "C", TZ: "UTC", PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  const started = result.stdout.toString().trim();
  return result.exitCode === 0 && started ? started : undefined;
}

/**
 * True only when the process that reserved a run's start is certainly gone: this process, which
 * no longer has it, or a process on this host that has exited or whose pid now names another
 * process. Anything that cannot be verified counts as possibly live.
 */
export function ownerLost(runOwner: RoutineOwner | null, self: RoutineOwner): boolean {
  if (!runOwner || runOwner.host !== self.host) return false;
  if (runOwner.instance === self.instance) return true;
  try {
    process.kill(runOwner.pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
  const started = processStarted(runOwner.pid);
  return !!runOwner.started && !!started && started !== runOwner.started;
}

export class RoutineTranscriptStore {
  readonly #database: Database;
  readonly #transaction: Transaction;
  readonly #oldestSettled: () => number | null;

  constructor(database: Database, transaction: Transaction) {
    this.#database = database;
    this.#transaction = transaction;
    this.#oldestSettled = ledgerHint(
      database,
      () =>
        database
          .query<{ oldest: number | null }, []>(`
          SELECT min(settled_at) AS oldest FROM routine_executions AS e
          WHERE state IN ('completed', 'failed')
            AND EXISTS (SELECT 1 FROM routine_transcript_entries WHERE run_id = e.run_id)
        `)
          .get()!.oldest,
    );
  }

  /** The brain operator's view, for routine threads only. */
  readonly transcripts: BrainTranscripts = {
    load: (threadId) => this.records(runIdOf(threadId)),
    commit: (threadId, record) => this.#commit(runIdOf(threadId), record),
  };

  /** Every committed record of a run, oldest first. Read-only. */
  records(runId: string): BrainTranscriptRecord[] {
    return this.#database
      .query<{ kind: string; payload: string }, [string]>(
        "SELECT kind, payload FROM routine_transcript_entries WHERE run_id = ? ORDER BY sequence",
      )
      .all(runId);
  }

  /** Drops the payloads of runs settled more than the retention before `now`. Outcomes stay. */
  prune(now: number): number {
    const oldest = this.#oldestSettled();
    if (oldest === null || oldest >= now - ROUTINE_TRANSCRIPT_RETENTION_MS) return 0;
    const { changes } = this.#database
      .query(
        `DELETE FROM routine_transcript_entries WHERE run_id IN (
           SELECT run_id FROM routine_executions
            WHERE state IN ('completed', 'failed') AND settled_at < ?)`,
      )
      .run(now - ROUTINE_TRANSCRIPT_RETENTION_MS);
    if (changes > 0) wordsDeleted(this.#database);
    return changes;
  }

  #commit(runId: string, record: BrainTranscriptRecord): void {
    // Capture is never kept: routine runs are not offered to memory.
    this.#transaction(() => {
      const next =
        (this.#database
          .query<{ last: number | null }, [string]>(
            "SELECT MAX(sequence) AS last FROM routine_transcript_entries WHERE run_id = ?",
          )
          .get(runId)?.last ?? 0) + 1;
      // A run with no execution row fails its foreign key, so nothing is recorded for it.
      this.#database
        .query(
          `INSERT INTO routine_transcript_entries (run_id, sequence, kind, payload, committed_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(runId, next, record.kind, record.payload, new Date().toISOString());
    });
  }
}
