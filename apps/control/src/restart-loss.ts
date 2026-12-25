import type { Database } from "bun:sqlite";
import { RETURN_APPROVAL_LIFETIME_MS } from "./daemon-tool-approvals.ts";

/** Work that shows no sign of life for as long as a card can wait no longer holds an update up. */
const SILENT_MS = RETURN_APPROVAL_LIFETIME_MS;

/**
 * Whether a restart of the daemon would end work, whichever device it belongs to. Queued requests
 * and coding jobs in T3 go on after a restart, so they are not among it.
 */
export function restartEndsWork(
  database: Database,
  now: number,
  hasOpenCard: (sessionId: string) => boolean,
): boolean {
  const isRecent = (at: string | number) => now - new Date(at).getTime() < SILENT_MS;
  const requestsAndHelpers = database
    .query<{ sessionId: string; at: string }, []>(`
      SELECT d.session_id AS sessionId, max(d.updated_at, coalesce((
        SELECT e.created_at FROM session_events e
        WHERE e.session_id = d.session_id AND e.envelope_json ->> '$.taskId' = d.task_id
        ORDER BY e.sequence DESC LIMIT 1), '')) AS at
      FROM task_dispatches d
      WHERE d.state IN ('dispatching', 'active') AND d.quarantined_session_id IS NULL
      UNION ALL
      SELECT a.voice_session_id, max(a.updated_at, coalesce((
        SELECT entry.committed_at FROM brain_subagent_entries entry
        WHERE entry.agent_id = a.agent_id ORDER BY entry.sequence DESC LIMIT 1), ''))
      FROM brain_subagents a WHERE a.status = 'running'
    `)
    .all();
  const routines = database
    .query<{ at: number }, []>(`
      SELECT coalesce(started_at, claimed_at) AS at FROM routine_executions
      WHERE state IN ('starting', 'running')
    `)
    .all();
  return (
    routines.some(({ at }) => isRecent(at)) ||
    requestsAndHelpers.some(({ sessionId, at }) => isRecent(at) || hasOpenCard(sessionId))
  );
}
