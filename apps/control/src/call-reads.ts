import type { Database } from "bun:sqlite";
import { limitCallAtReset } from "./call-limits.ts";
import { ContextPointerStore } from "./context-pointers.ts";
import { withdrawPointer } from "./leg-reads.ts";
import { tableExists } from "./main-conversation.ts";

/**
 * Schema 87. Which other sessions each call was told something of. What a call knows cannot be taken
 * back, so once such a session is Reset, a call that is still up counts as one that had the Reset.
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

/** The sessions that these recaps are from. */
export const recapSessions = (database: Database, episodeIds: readonly string[]): string[] =>
  database
    .query<{ id: string }, [string]>(`
      SELECT DISTINCT voice_session_id AS id FROM call_episode_summaries
      WHERE episode_id IN (SELECT value FROM json_each(?))
    `)
    .all(JSON.stringify(episodeIds))
    .map(({ id }) => id);

/**
 * A Reset of one session reaches the calls that are up in others and were told of it, directly or by
 * a Brain that opened something of it for them. Belongs in the transaction of the Reset, before what
 * was read of the session is withdrawn.
 */
export function limitCallsThatHeard(database: Database, sourceSessionId: string): void {
  if (!hasCallReads(database) || !tableExists(database, "call_records")) return;
  const calls = database
    .query<Told, [string]>(`
      -- An objective repeats what it was made from, also to another objective.
      WITH RECURSIVE cleared (id) AS (
        SELECT ?1 UNION SELECT o.objective_id
        FROM objective_sources o JOIN cleared ON o.session_id = cleared.id
      )
      SELECT DISTINCT u.voice_session_id AS sessionId, u.provider_session_id AS providerSessionId
      FROM call_records r JOIN voice_call_usage u ON u.voice_session_id = r.voice_session_id
        AND COALESCE(u.logical_call_id, u.provider_session_id) = r.call_id
      JOIN voice_call_usage heard ON heard.voice_session_id = r.voice_session_id
        AND COALESCE(heard.logical_call_id, heard.provider_session_id) = r.call_id
      WHERE r.ended_at IS NULL AND r.voice_session_id <> ?1 AND (
        EXISTS (SELECT 1 FROM call_reads told
          WHERE told.session_id = r.voice_session_id AND told.source_session_id IN cleared
            AND told.provider_session_id = heard.provider_session_id)
        OR EXISTS (SELECT 1 FROM delegations d
          WHERE d.session_id = r.voice_session_id
            AND d.provider_session_id = heard.provider_session_id)
          AND EXISTS (SELECT 1 FROM leg_reads opened
            WHERE opened.session_id = r.voice_session_id AND opened.source_session_id IN cleared))
    `)
    .all(sourceSessionId);
  const pointers = new ContextPointerStore(database, { ensureSchema: false });
  for (const { sessionId, providerSessionId } of calls) {
    limitCallAtReset(database, sessionId, providerSessionId);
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
