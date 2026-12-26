import type { Database } from "bun:sqlite";
import { inOneTransaction } from "./leg-reads.ts";
import { settleDelivery, tableExists } from "./main-conversation.ts";

/**
 * A job stays with the session generation and the T3 worker binding that started it. `launching`
 * has no submitted task yet, `cancelling` waits for T3 to confirm the stop, and `manual` can no longer
 * be reached from here. An unconfirmed send keeps its client request id and text so it can be
 * resent under the same id, which T3 deduplicates within the same binding, before anything else.
 * A Cancel of the request that wrote it drops it, since a resend can be its first delivery.
 */
export function migrateCodingWorkerJobs(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS coding_worker_jobs (
      job_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      thread_generation INTEGER NOT NULL,
      namespace TEXT NOT NULL,
      project_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      thread_id TEXT,
      state TEXT NOT NULL
        CHECK (state IN ('launching', 'open', 'cancelling', 'stopped', 'manual')),
      send_id TEXT,
      send_text TEXT,
      delivery_unknown INTEGER NOT NULL DEFAULT 0 CHECK (delivery_unknown IN (0, 1)),
      created_at INTEGER NOT NULL,
      CHECK ((send_id IS NULL) = (send_text IS NULL)),
      CHECK (state IN ('launching', 'stopped') OR thread_id IS NOT NULL),
      CHECK (state IN ('launching', 'open') OR send_id IS NULL)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS coding_worker_jobs_outstanding
      ON coding_worker_jobs (session_id) WHERE state IN ('launching', 'open', 'cancelling');
  `);
}

/** Names the request that wrote a waiting instruction, so that its Cancel can call it off. */
export function addCodingSendTask(database: Database): void {
  const marked = database
    .query<{ name: string }, []>("PRAGMA table_info(coding_worker_jobs)")
    .all()
    .some(({ name }) => name === "send_task");
  if (!marked) database.exec("ALTER TABLE coding_worker_jobs ADD COLUMN send_task TEXT");
}

/** The coding jobs of a session that have not been stopped, oldest first. */
export function openCodingJobs(database: Database, sessionId: string, generation: number) {
  return database
    .query<
      { project: string; state: "launching" | "open" | "cancelling"; createdAt: number },
      [string, number]
    >(
      `SELECT project_id AS project, state, created_at AS createdAt FROM coding_worker_jobs
       WHERE session_id = ? AND thread_generation = ? AND state IN ('launching', 'open', 'cancelling')
       ORDER BY created_at`,
    )
    .all(sessionId, generation);
}

type PendingSend = { job_id: string; session_id: string; thread_id: string | null };

/**
 * Takes back a saved instruction, so that nothing sends it again. It was saved just before its
 * send, so whether it arrived stays unknown.
 */
export function dropPendingSend(database: Database, job: PendingSend): void {
  inOneTransaction(database, () => {
    database
      .query(
        "UPDATE coding_worker_jobs SET send_id = NULL, send_text = NULL, delivery_unknown = 1 WHERE job_id = ?",
      )
      .run(job.job_id);
    settleDelivery(
      database,
      { sessionId: job.session_id, kind: "t3_thread", refId: job.thread_id! },
      true,
    );
  });
}

/**
 * Drops what still waits to be sent for the running request `taskId`, and returns how many
 * instructions that was. Belongs in the transaction that records the request's Cancel.
 */
export function dropCancelledSends(database: Database, sessionId: string, taskId: string): number {
  const waiting = database
    .query<PendingSend, [string, string]>(`
      SELECT job_id, session_id, thread_id FROM coding_worker_jobs
      WHERE session_id = ?1 AND send_id IS NOT NULL AND send_task IN (
        SELECT command_id FROM task_dispatches
        WHERE session_id = ?1 AND task_id = ?2
          AND state NOT IN ('completed', 'failed', 'cancelled'))
    `)
    .all(sessionId, taskId);
  for (const job of waiting) dropPendingSend(database, job);
  return waiting.length;
}

/** Full access is granted only to new jobs. Retire restricted work even with T3 offline. */
export function migrateStockCodingJobs(database: Database): void {
  const marked = database
    .query<{ name: string }, []>("PRAGMA table_info(coding_worker_jobs)")
    .all()
    .some(({ name }) => name === "stock_full_access");
  if (marked) return;
  database.exec(`
    ALTER TABLE coding_worker_jobs ADD COLUMN stock_full_access INTEGER NOT NULL
      DEFAULT 0 CHECK (stock_full_access IN (0, 1));
  `);
  handOffCodingJobs(database);
}

/** Leave started threads with their owner, without keeping any instructions to replay. */
export function handOffCodingJobs(database: Database): void {
  inOneTransaction(database, () => {
    database.run(`
      UPDATE coding_worker_jobs
      SET state = CASE WHEN thread_id IS NULL THEN 'stopped' ELSE 'manual' END,
        delivery_unknown = CASE WHEN send_id IS NULL THEN delivery_unknown ELSE 1 END,
        send_id = NULL,
        send_text = NULL
      WHERE state IN ('launching', 'open', 'cancelling')
    `);
    // Nothing will ever tell whether these instructions arrived.
    if (!tableExists(database, "work_sources")) return;
    for (const work of database
      .query<{ sessionId: string; refId: string }, []>(`
        SELECT DISTINCT session_id AS sessionId, ref_id AS refId FROM work_sources
        WHERE uncertain = 1
      `)
      .all())
      settleDelivery(database, { ...work, kind: "t3_thread" }, true);
  });
}
