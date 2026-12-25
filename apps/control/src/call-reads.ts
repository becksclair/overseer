import type { Database } from "bun:sqlite";
import { limitCallAtReset } from "./call-limits.ts";
import { ContextPointerStore } from "./context-pointers.ts";
import { withdrawPointer } from "./leg-reads.ts";
import { tableExists } from "./main-conversation.ts";
import { withdrawSaidOnCall } from "./said-reads.ts";

/**
 * Schema 87. Which other sessions each call was told something of. What a call knows cannot be taken
 * back, so once such a session is Reset, a call that is still up counts as one that had the Reset.
 * A call that hung up has no rows. One that lost its connection or its daemon keeps them, because it
 * can go on.
 */
export function createCallReads(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS call_reads (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      -- The connection that was told. It holds for the whole call.
      provider_session_id TEXT NOT NULL,
      source_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      PRIMARY KEY (session_id, provider_session_id, source_session_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS call_reads_source ON call_reads (source_session_id);
    -- The connections of a call. A session can have thousands of them.
    CREATE INDEX IF NOT EXISTS voice_call_usage_call
      ON voice_call_usage (voice_session_id, COALESCE(logical_call_id, provider_session_id));
  `);
}

/** Without the main conversation no call is told of another session, and the table may be missing. */
const hasCallReads = (database: Database) => tableExists(database, "call_reads");

type Told = { sessionId: string; providerSessionId: string };

/**
 * Records what a call was told of other sessions. With `readAt`, it was read then and is told only
 * now, so a Reset in between counts too.
 */
export function recordCallReads(
  database: Database,
  { sessionId, providerSessionId }: Told,
  sources: Iterable<string>,
  readAt?: string,
): void {
  if (!hasCallReads(database)) return;
  const others = new Set(sources);
  others.delete(sessionId);
  if (others.size === 0) return;
  const listed = JSON.stringify([...others]);
  database.transaction(() => {
    database
      .query(`
        INSERT OR IGNORE INTO call_reads
        SELECT ?, ?, session_id FROM sessions WHERE session_id IN (SELECT value FROM json_each(?))
      `)
      .run(sessionId, providerSessionId, listed);
    if (
      readAt &&
      database
        .query(`
          SELECT 1 FROM conversation_legs
          WHERE session_id IN (SELECT value FROM json_each(?)) AND cleared_at >= ?
        `)
        .get(listed, readAt)
    )
      limitCallAtReset(database, sessionId, providerSessionId);
  })();
}

/** The call hung up, so it cannot tell anything any more. */
export function forgetCallReads(database: Database, sessionId: string, callId: string): void {
  if (!hasCallReads(database)) return;
  database
    .query(`
      DELETE FROM call_reads WHERE session_id = ?1 AND provider_session_id IN (
        SELECT provider_session_id FROM voice_call_usage
        WHERE voice_session_id = ?1 AND COALESCE(logical_call_id, provider_session_id) = ?2)
    `)
    .run(sessionId, callId);
}

/**
 * The sessions that these recaps are from. One that was written from nothing, as when a Reset
 * cleared all of its call, says only that there was a call, and so tells of no session.
 */
export const recapSessions = (database: Database, episodeIds: readonly string[]): string[] =>
  hasCallReads(database)
    ? database
        .query<{ id: string }, [string]>(`
          SELECT DISTINCT voice_session_id AS id FROM call_episode_summaries e
          WHERE episode_id IN (SELECT value FROM json_each(?)) AND NOT coalesce((
            SELECT min(w.source = 'nothing') FROM work_sources w
            WHERE w.session_id = e.voice_session_id AND w.kind = 'episode' AND w.ref_id = e.episode_id
          ), 0)
        `)
        .all(JSON.stringify(episodeIds))
        .map(({ id }) => id)
    : [];

/**
 * A Reset of one session reaches the calls that are up in others and were told of it, directly or by
 * the Brain that they gave work, if that had opened something of it. Belongs in the transaction of
 * the Reset, before what was read of the session is withdrawn.
 */
export function limitCallsThatHeard(database: Database, sourceSessionId: string): void {
  if (!hasCallReads(database) || !tableExists(database, "call_records")) return;
  const calls = database
    .query<Told, [string]>(`
      -- An objective repeats what it was made from, also to another objective.
      WITH RECURSIVE cleared (id) AS (
        SELECT ?1 UNION SELECT o.objective_id
        FROM objective_sources o JOIN cleared ON o.session_id = cleared.id
      ), heard (session_id, call_id) AS (
        SELECT told.session_id, COALESCE(u.logical_call_id, told.provider_session_id)
        FROM call_reads told LEFT JOIN voice_call_usage u
          ON u.voice_session_id = told.session_id
            AND u.provider_session_id = told.provider_session_id
        WHERE told.source_session_id IN cleared
        UNION
        SELECT r.voice_session_id, r.call_id
        FROM call_records r
        JOIN voice_call_usage u ON u.voice_session_id = r.voice_session_id
          AND COALESCE(u.logical_call_id, u.provider_session_id) = r.call_id
        JOIN delegations d ON d.session_id = r.voice_session_id
          AND d.provider_session_id = u.provider_session_id
        -- The thread that was active then did the work. One from before a Reset had no part in it.
        JOIN leg_reads opened ON opened.source_session_id IN cleared
          AND opened.thread_id = d.session_id || '/' || (
            SELECT max(b.thread_generation) FROM operator_thread_bindings b
            WHERE b.voice_session_id = d.session_id AND b.created_at <= d.created_at)
        WHERE r.ended_at IS NULL
      )
      SELECT heard.session_id AS sessionId,
        COALESCE(u.provider_session_id, heard.call_id) AS providerSessionId
      FROM heard LEFT JOIN voice_call_usage u ON u.voice_session_id = heard.session_id
        AND COALESCE(u.logical_call_id, u.provider_session_id) = heard.call_id
      WHERE heard.session_id <> ?1
    `)
    .all(sourceSessionId);
  const pointers = new ContextPointerStore(database, { ensureSchema: false });
  for (const { sessionId, providerSessionId } of calls) {
    limitCallAtReset(database, sessionId, providerSessionId);
    withdrawSaidOnCall(database, sessionId, providerSessionId);
    // Written when its connection dropped. The recap at the end of the call replaces it.
    for (const { id } of database
      .query<{ id: string }, [string, string]>(`
        DELETE FROM call_episode_summaries
        WHERE voice_session_id = ? AND provider_session_id = ? RETURNING episode_id AS id
      `)
      .all(sessionId, providerSessionId))
      for (const kind of ["episode", "live_fork"] as const) {
        const pointer = pointers.getByRef(sessionId, kind, id);
        if (!pointer) continue;
        withdrawPointer(database, pointer.pointerId);
        pointers.deletePointer(pointer.pointerId);
      }
  }
}
