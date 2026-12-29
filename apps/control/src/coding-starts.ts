import type { Database } from "bun:sqlite";
import { tableExists } from "./main-conversation.ts";

/** The first instruction stays with its job, even when a check ends before it gets the receipt. */
export function createCodingStarts(database: Database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS coding_job_starts (
      job_id TEXT PRIMARY KEY REFERENCES coding_worker_jobs(job_id) ON DELETE CASCADE,
      task TEXT NOT NULL, started_from TEXT NOT NULL, goal_id TEXT, stopping INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coding_questions (
      dedupe_key TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES coding_worker_jobs(job_id) ON DELETE CASCADE,
      request_id TEXT NOT NULL, content TEXT NOT NULL, UNIQUE(job_id,request_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS coding_jobs_by_goal ON coding_job_starts(goal_id) WHERE goal_id IS NOT NULL;
  `);
}

export const goalCodingJobs = (database: Database, goalId: string) =>
  !tableExists(database, "coding_job_starts")
    ? []
    : database
        .query<{ jobId: string; task: string; job: string; unconfirmed: number }, [string]>(`
    SELECT job_id AS jobId, task, state AS job, (send_id IS NOT NULL OR delivery_unknown) AS unconfirmed
    FROM coding_job_starts JOIN coding_worker_jobs USING(job_id)
    WHERE goal_id=? ORDER BY created_at DESC
  `)
        .all(goalId);

const wakeForStop = new WeakMap<Database, () => void>();
export function onGoalStop(database: Database, wake: () => void) {
  wakeForStop.set(database, wake);
  return () => {
    if (wakeForStop.get(database) === wake) wakeForStop.delete(database);
  };
}

/** Commit this with the goal. The sweep also sees it if the daemon stops before the callback. */
export function stopGoalCoding(database: Database, goalId: string) {
  if (!tableExists(database, "coding_job_starts")) return;
  const { changes } = database.run(
    `
    UPDATE coding_job_starts SET stopping=1 WHERE goal_id=? AND job_id IN
      (SELECT job_id FROM coding_worker_jobs WHERE state IN ('open','cancelling'))
  `,
    [goalId],
  );
  if (changes) queueMicrotask(() => wakeForStop.get(database)?.());
}

export const codingQuestion = (database: Database, key: string) =>
  key.startsWith("coding:")
    ? database
        .query<
          { jobId: string; requestId: string; content: string; task: string | null },
          [string]
        >(
          "SELECT job_id AS jobId,request_id AS requestId,content,task FROM coding_questions LEFT JOIN coding_job_starts USING(job_id) WHERE dedupe_key=?",
        )
        .get(key)
    : undefined;
