import type { Database } from "bun:sqlite";
import { RETURN_APPROVAL_LIFETIME_MS } from "./daemon-tool-approvals.ts";

/** Work that shows no sign of life for as long as a card can wait no longer holds an update up. */
const SILENT_MS = RETURN_APPROVAL_LIFETIME_MS;
/** A sign of life further ahead than this is from before the clock was set back. */
const AHEAD_MS = 5 * 60_000;

/** A call that is up as far as the daemon knows. It may have missed the end of it. */
export type LiveCall = { sessionId: string; startedAt: string | undefined };

/**
 * Whether a restart of the daemon would end work, whichever device it belongs to. Queued requests
 * and coding jobs in T3 go on after a restart, so they are not among it.
 */
export function restartEndsWork(
  database: Database,
  now: number,
  calls: readonly LiveCall[],
  hasOpenCard: (sessionId: string) => boolean,
): boolean {
  const isRecent = (at: string | number | null | undefined) => {
    const age = now - new Date(at ?? NaN).getTime();
    return age < SILENT_MS && age > -AHEAD_MS;
  };
  const lastEvent = database.query<{ at: string }, [string]>(
    "SELECT created_at AS at FROM session_events WHERE session_id = ? ORDER BY sequence DESC LIMIT 1",
  );
  const requestsAndHelpers = database
    .query<{ sessionId: string; changed: string; progress: string | null }, []>(`
      SELECT d.session_id AS sessionId, d.updated_at AS changed, (
        SELECT e.created_at FROM session_events e
        WHERE e.session_id = d.session_id AND e.envelope_json ->> '$.taskId' = d.task_id
        ORDER BY e.sequence DESC LIMIT 1) AS progress
      FROM task_dispatches d
      WHERE d.state IN ('dispatching', 'active') AND d.quarantined_session_id IS NULL
      UNION ALL
      SELECT a.voice_session_id, a.updated_at, (
        SELECT entry.committed_at FROM brain_subagent_entries entry
        WHERE entry.agent_id = a.agent_id ORDER BY entry.sequence DESC LIMIT 1)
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
    calls.some((call) => isRecent(call.startedAt) || isRecent(lastEvent.get(call.sessionId)?.at)) ||
    routines.some(({ at }) => isRecent(at)) ||
    requestsAndHelpers.some(
      ({ sessionId, changed, progress }) =>
        isRecent(changed) || isRecent(progress) || hasOpenCard(sessionId),
    )
  );
}
