import type { Database } from "bun:sqlite";

/**
 * A job stays with the session generation and the T3 worker binding that started it. `launching`
 * has no submitted task yet, `cancelling` waits for T3 to confirm the stop, and `manual` can no longer
 * be reached from here. An unconfirmed send keeps its client request id and text so it can be
 * resent under the same id, which T3 deduplicates within the same binding, before anything else.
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

/**
 * Schema 52 predates stock full-access threads. Mark provenance before the lane can reach T3,
 * even offline. Only a new launch sets the marker. An older writer still defaults to restricted,
 * and its opaque namespace could match a stock binding exactly.
 */
export function prepareCodingWorkerJobs(
  database: Database,
  options: { releaseAll: boolean },
): void {
  database
    .transaction(() => {
      const marked = database
        .query<{ name: string }, []>("PRAGMA table_info(coding_worker_jobs)")
        .all()
        .some(({ name }) => name === "stock_full_access");
      if (!marked)
        database.exec(`
          ALTER TABLE coding_worker_jobs ADD COLUMN stock_full_access INTEGER NOT NULL
            DEFAULT 0 CHECK (stock_full_access IN (0, 1));
        `);

      // Without the opt-in the owner must resolve even stock threads in T3.
      database.run(
        `UPDATE coding_worker_jobs
         SET state = CASE WHEN thread_id IS NULL THEN 'stopped' ELSE 'manual' END,
           delivery_unknown = CASE WHEN send_id IS NULL THEN delivery_unknown ELSE 1 END,
           send_id = NULL,
           send_text = NULL
         WHERE state IN ('launching', 'open', 'cancelling') AND (stock_full_access = 0 OR ?)`,
        [Number(options.releaseAll)],
      );
    })
    .immediate();
}
