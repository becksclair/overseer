import type { Database } from "bun:sqlite";
import { isSignOfLife } from "@overseer/protocol";

/** A call that is up as far as the daemon knows. It may have missed the end of it. */
export type LiveCall = {
  sessionId: string;
  startedAt: string | undefined;
  /** When someone last spoke in it, also where what they say is not stored. */
  lastTurnAtMs: number | undefined;
};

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
  const isRecent = (at: string | number | null | undefined) => isSignOfLife(at, now);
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
    .query<{ began: number; progress: string | null }, []>(`
      SELECT coalesce(r.started_at, r.claimed_at) AS began, (
        SELECT entry.committed_at FROM routine_transcript_entries entry
        WHERE entry.run_id = r.run_id ORDER BY entry.sequence DESC LIMIT 1) AS progress
      FROM routine_executions r WHERE r.state IN ('starting', 'running')
    `)
    .all();
  return (
    calls.some(
      ({ sessionId, startedAt, lastTurnAtMs }) =>
        isRecent(startedAt) || isRecent(lastTurnAtMs) || isRecent(lastEvent.get(sessionId)?.at),
    ) ||
    routines.some(({ began, progress }) => isRecent(began) || isRecent(progress)) ||
    requestsAndHelpers.some(
      ({ sessionId, changed, progress }) =>
        isRecent(changed) || isRecent(progress) || hasOpenCard(sessionId),
    )
  );
}
