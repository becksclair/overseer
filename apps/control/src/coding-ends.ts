import type { Database } from "bun:sqlite";

/** The owner has to hear once of the end, so a row waits for it from when the worker is instructed. */
export const awaited = (jobId: string) => `coding:${jobId}`;

export function awaitCodingEnd(
  database: Database,
  job: { job_id: string; session_id: string },
): void {
  database.run(
    "INSERT OR IGNORE INTO job_alerts (task_id, session_id, created_at) VALUES (?, ?, ?)",
    [awaited(job.job_id), job.session_id, new Date().toISOString()],
  );
}

export const awaitsCodingEnd = (database: Database, jobId: string): boolean =>
  database.query("SELECT 1 FROM job_alerts WHERE task_id = ?").get(awaited(jobId)) !== null;
