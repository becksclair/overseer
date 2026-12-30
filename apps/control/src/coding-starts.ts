import type { Database } from "bun:sqlite";
import { tableExists } from "./main-conversation.ts";

/** The first instruction stays with its job, even when a check ends before it gets the receipt. */
export function createCodingStarts(database: Database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS coding_job_starts (
      job_id TEXT PRIMARY KEY REFERENCES coding_worker_jobs(job_id) ON DELETE CASCADE,
      task TEXT NOT NULL, started_from TEXT NOT NULL, goal_id TEXT,
      check_finished INTEGER NOT NULL DEFAULT 0, stopping INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coding_questions (
      dedupe_key TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES coding_worker_jobs(job_id) ON DELETE CASCADE,
      request_id TEXT NOT NULL, content TEXT NOT NULL, UNIQUE(job_id,request_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS coding_jobs_by_goal ON coding_job_starts(goal_id) WHERE goal_id IS NOT NULL;
  `);
}

/** Only a committed, finished check releases its starts for the next recurrence. */
export function finishGoalCodingCheck(database: Database, goalId: string) {
  if (!tableExists(database, "coding_job_starts")) return;
  database.run(
    "UPDATE coding_job_starts SET check_finished=1 WHERE goal_id=? AND check_finished=0",
    [goalId],
  );
}

/** An open thread can outlive its run. Its completion alert is owed only until the run ends.
 * Reuse a start across interruptions, then allow the next scheduled check to repeat ended work. */
export const goalCodingJobs = (database: Database, goalId: string, retryTask?: string) =>
  !tableExists(database, "coding_job_starts")
    ? []
    : database
        .query<
          { jobId: string; task: string; job: string; unconfirmed: number },
          [string, string | null]
        >(`
    SELECT job_id AS jobId, task,
      CASE WHEN state='open' AND a.task_id IS NULL AND send_id IS NULL
        THEN 'ended' ELSE state END AS job,
      (send_id IS NOT NULL OR delivery_unknown) AS unconfirmed
    FROM coding_job_starts JOIN coding_worker_jobs j USING(job_id)
    LEFT JOIN job_alerts a ON a.task_id='coding:' || j.job_id
    WHERE goal_id=?1 AND (?2 IS NULL OR (task=?2 AND
      (NOT check_finished OR job IN ('open','cancelling') OR (job='manual' AND unconfirmed))))
    ORDER BY j.created_at DESC
  `)
        .all(goalId, retryTask ?? null);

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

/** The keys of the questions that a job still waits with. Undefined before there was any job. */
export const openCodingQuestions = (database: Database): string | undefined =>
  tableExists(database, "coding_questions")
    ? `SELECT dedupe_key FROM coding_questions JOIN coding_worker_jobs USING (job_id)
       WHERE content <> '' AND request_id <> '' AND state = 'open'`
    : undefined;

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
