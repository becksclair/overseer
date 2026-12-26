import type { Database } from "bun:sqlite";

/**
 * Whether the owner has stopped this task, from the moment their stop was accepted. It is read from
 * the ledger, so it also holds after a restart. A stop that the operator refused counts for nothing.
 */
export function isTaskStopped(database: Database, sessionId: string, taskId: string): boolean {
  return (
    database
      .query<object, [string, string, string, string]>(
        `SELECT 1 FROM operator_actions
           WHERE session_id = ? AND task_id = ? AND kind = 'abort' AND state != 'failed'
         UNION ALL
         SELECT 1 FROM task_dispatches
           WHERE session_id = ? AND task_id = ? AND state = 'cancelled'
         LIMIT 1`,
      )
      .get(sessionId, taskId, sessionId, taskId) !== null
  );
}
