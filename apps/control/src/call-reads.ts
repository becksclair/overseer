import type { Database } from "bun:sqlite";
import { limitCallAtReset } from "./call-limits.ts";
import { ContextPointerStore } from "./context-pointers.ts";
import {
  callThread,
  hasLegReads,
  inOneTransaction,
  type Opened,
  recordLegReads,
  withdrawPointer,
} from "./leg-reads.ts";
import { tableExists } from "./main-conversation.ts";
import { isSaidPointer, isSaidShared, withdrawSaidOnCall } from "./said-reads.ts";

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

/** The thread that was active then did the work. One from before a Reset had no part in it. */
const SERVED_BY = `d.session_id || '/' || (
  SELECT max(b.thread_generation) FROM operator_thread_bindings b
  WHERE b.voice_session_id = d.session_id AND b.created_at <= d.created_at)`;

/**
 * Records what a call was told of other sessions, and of that the pieces that can be taken back on
 * their own. With `readAt`, it was read then and is told only now, so what was cleared or kept out in
 * between counts too.
 */
export function recordCallReads(
  database: Database,
  call: Told,
  sources: Iterable<string>,
  readAt?: string,
  given: readonly Opened[] = [],
): void {
  if (!hasCallReads(database)) return;
  const { sessionId, providerSessionId } = call;
  const others = new Set(sources);
  others.delete(sessionId);
  if (others.size === 0) return;
  const listed = JSON.stringify([...others]);
  inOneTransaction(database, () => {
    database
      .query(`
        INSERT OR IGNORE INTO call_reads
        SELECT ?, ?, session_id FROM sessions WHERE session_id IN (SELECT value FROM json_each(?))
      `)
      .run(sessionId, providerSessionId, listed);
    if (hasLegReads(database))
      recordLegReads(
        database,
        { sessionId, threadId: callThread(providerSessionId) },
        given.filter(({ parentSessionId }) => others.has(parentSessionId)),
      );
    if (!readAt) return;
    const isCleared = database
      .query(`
        SELECT 1 FROM conversation_legs
        WHERE session_id IN (SELECT value FROM json_each(?)) AND cleared_at >= ?
      `)
      .get(listed, readAt);
    if (isCleared || !given.every((piece) => isStillShared(database, sessionId, piece)))
      limitCallThatKnows(database, call);
  });
}

const isStillShared = (database: Database, readerId: string, piece: Opened) =>
  piece.parentSessionId === readerId ||
  (isSaidPointer(piece.pointerId)
    ? isSaidShared(database, piece)
    : new ContextPointerStore(database, { ensureSchema: false }).getVisiblePointer(
        readerId,
        piece.pointerId,
      ) !== null);

/** The connections of a call, by one of them. One without known usage is its own call. */
const connectionsOf = (database: Database, { sessionId, providerSessionId }: Told): string[] => [
  ...new Set([
    providerSessionId,
    ...database
      .query<{ leg: string }, [string, string]>(`
        SELECT other.provider_session_id AS leg FROM voice_call_usage u
        JOIN voice_call_usage other ON other.voice_session_id = u.voice_session_id
          AND COALESCE(other.logical_call_id, other.provider_session_id)
            = COALESCE(u.logical_call_id, u.provider_session_id)
        WHERE u.voice_session_id = ? AND u.provider_session_id = ?
      `)
      .all(sessionId, providerSessionId)
      .map(({ leg }) => leg),
  ]),
];

/** The call hung up, so it cannot tell anything any more. */
export function forgetCallReads(database: Database, sessionId: string, callId: string): void {
  if (!hasCallReads(database)) return;
  const legs = database
    .query<{ leg: string }, [string, string]>(`
      SELECT provider_session_id AS leg FROM voice_call_usage
      WHERE voice_session_id = ?1 AND COALESCE(logical_call_id, provider_session_id) = ?2
    `)
    .all(sessionId, callId)
    .map(({ leg }) => leg);
  const forget = (table: string, column: string, names: readonly string[]) =>
    database
      .query(
        `DELETE FROM ${table} WHERE session_id = ? AND ${column} IN (SELECT value FROM json_each(?))`,
      )
      .run(sessionId, JSON.stringify(names));
  database.transaction(() => {
    forget("call_reads", "provider_session_id", legs);
    if (hasLegReads(database)) forget("leg_reads", "thread_id", legs.map(callThread));
  })();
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

/** The same recaps as pieces that a call is told, which can be taken back on their own. */
export const recapPieces = (database: Database, episodeIds: readonly string[]): Opened[] =>
  database
    .query<Opened, [string]>(`
      SELECT pointer_id AS pointerId, parent_session_id AS parentSessionId, kind, ref_id AS refId
      FROM context_pointers
      WHERE kind IN ('episode', 'live_fork') AND ref_id IN (SELECT value FROM json_each(?))
    `)
    .all(JSON.stringify(episodeIds));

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
        JOIN leg_reads opened ON opened.source_session_id IN cleared
          AND opened.thread_id = ${SERVED_BY}
        WHERE r.ended_at IS NULL
      )
      SELECT heard.session_id AS sessionId,
        COALESCE(min(u.provider_session_id), heard.call_id) AS providerSessionId
      FROM heard LEFT JOIN voice_call_usage u ON u.voice_session_id = heard.session_id
        AND COALESCE(u.logical_call_id, u.provider_session_id) = heard.call_id
      WHERE heard.session_id <> ?1 GROUP BY heard.session_id, heard.call_id
    `)
    .all(sourceSessionId);
  for (const call of calls) limitCallThatKnows(database, call);
}

/**
 * A thread lost something that it had read of another session. The calls that are up and gave it work
 * may have heard it in an answer.
 */
export function limitCallsServedBy(database: Database, threadId: string): void {
  if (!tableExists(database, "call_records") || !tableExists(database, "delegations")) return;
  for (const call of database
    .query<Told, [string]>(`
      SELECT d.session_id AS sessionId, min(d.provider_session_id) AS providerSessionId
      FROM call_records r
      JOIN voice_call_usage u ON u.voice_session_id = r.voice_session_id
        AND COALESCE(u.logical_call_id, u.provider_session_id) = r.call_id
      JOIN delegations d ON d.session_id = r.voice_session_id
        AND d.provider_session_id = u.provider_session_id
      WHERE r.ended_at IS NULL AND ${SERVED_BY} = ? GROUP BY r.voice_session_id, r.call_id
    `)
    .all(threadId))
    limitCallThatKnows(database, call);
}

/**
 * The call knows something that was taken back, and goes on. From here on none of its words are told
 * to a later model, and what was told of them is taken back.
 */
export function limitCallThatKnows(database: Database, call: Told): void {
  const { sessionId } = call;
  const pointers = new ContextPointerStore(database, { ensureSchema: false });
  limitCallAtReset(database, sessionId, call.providerSessionId);
  for (const providerSessionId of connectionsOf(database, call)) {
    withdrawSaidOnCall(database, sessionId, providerSessionId);
    if (!tableExists(database, "call_episode_summaries")) continue;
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
