import type { Database } from "bun:sqlite";
import { voiceTurnLeg } from "@overseer/protocol";
import { limitCall, moveLimits } from "./call-limits.ts";
import { ContextPointerStore } from "./context-pointers.ts";
import { type Opened, type Withdrawal, withdrawPointer, workThread } from "./leg-reads.ts";
import { hasMainConversation, tableExists } from "./main-conversation.ts";
import { isSaidPointer, rangesOf, saidPiece, withdrawSaidOnCall } from "./said-reads.ts";
import { callOf, relabelSince } from "./source-labels.ts";

/**
 * Schema 89. What the words that a call was told came from. A call cannot lose what it knows, so
 * once one of these is taken back, less of what it says is told on. The rows are written right
 * before the words go out and stay as they are, whatever is read later. A call that lost its
 * connection or its daemon keeps them, because it can go on. One that hung up has none.
 */
export function createCallTold(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS call_told (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      -- The whole call, over all its connections. Until it is accepted, the ID of what it is offered.
      call_id TEXT NOT NULL,
      source_session_id TEXT NOT NULL,
      -- A pointer, or the words that a name from 'said:' stands for. Empty for the session as a
      -- whole, where nothing says which part of it.
      pointer_id TEXT NOT NULL,
      -- The last event of the session of the call before it was first told this.
      after_sequence INTEGER NOT NULL,
      -- 1 while it is not known whether the work that it had this from had it itself.
      uncertain INTEGER NOT NULL CHECK (uncertain IN (0, 1)),
      PRIMARY KEY (session_id, call_id, source_session_id, pointer_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS call_told_source ON call_told (source_session_id);
    CREATE INDEX IF NOT EXISTS call_told_pointer ON call_told (pointer_id);
    -- The connections of a call. A session can have thousands of them.
    CREATE INDEX IF NOT EXISTS voice_call_usage_call
      ON voice_call_usage (voice_session_id, COALESCE(logical_call_id, provider_session_id));
  `);
  if (tableExists(database, "call_reads"))
    database.exec(`
      INSERT OR IGNORE INTO call_told
      SELECT r.session_id, COALESCE(u.logical_call_id, r.provider_session_id), r.source_session_id,
        '', s.last_event_sequence, 0
      FROM call_reads r JOIN sessions s USING (session_id) LEFT JOIN voice_call_usage u
        ON u.voice_session_id = r.session_id AND u.provider_session_id = r.provider_session_id;
      DROP TABLE call_reads;
    `);
  carryWorkTold(database);
}

/**
 * The versions before schema 89 did not write down what a call was told by the work that it asked
 * for. This does, for the calls that can go on after the upgrade. Ask before anything is taken back,
 * since a thread that loses what it read no longer shows that the call was told of it.
 */
export function carryWorkTold(database: Database): void {
  if (tableExists(database, "call_records"))
    for (const { threads, ...call } of database
      .query<Call & { threads: string }, []>(`
        SELECT r.voice_session_id AS sessionId, r.call_id AS callId,
          json_group_array(DISTINCT ${THREAD_OF_WORK}) AS threads
        FROM call_records r JOIN delegations d ON d.session_id = r.voice_session_id
        LEFT JOIN voice_call_usage u ON u.voice_session_id = d.session_id
          AND u.provider_session_id = d.provider_session_id
        WHERE r.call_id = COALESCE(u.logical_call_id, d.provider_session_id)
          -- A daemon that stops ends its calls too, and they go on with the next one. That can only
          -- be the last call of a session, and it has no brief: one is written after a hang-up.
          AND (r.ended_at IS NULL OR r.brief IS NULL AND NOT EXISTS (
            SELECT 1 FROM call_records later
            WHERE later.voice_session_id = r.voice_session_id AND later.started_at > r.started_at))
        GROUP BY r.voice_session_id, r.call_id
      `)
      .all())
      recordCallTold(database, call, [], JSON.parse(threads) as string[]);
  if (tableExists(database, "objective_sources"))
    database.exec(`
      -- An objective repeats what it was made from, also to another objective.
      WITH RECURSIVE told (session_id, call_id, source_session_id) AS (
        SELECT session_id, call_id, source_session_id FROM call_told
        UNION
        SELECT told.session_id, told.call_id, o.session_id
        FROM told JOIN objective_sources o ON o.objective_id = told.source_session_id
      )
      INSERT OR IGNORE INTO call_told
      SELECT told.*, '', s.last_event_sequence, 0 FROM told JOIN sessions s USING (session_id)
      WHERE (told.session_id, told.call_id, told.source_session_id) NOT IN (
        SELECT session_id, call_id, source_session_id FROM call_told);
    `);
  // Nothing says when the call was told, so it can have been before its first words.
  database.exec(`
    UPDATE call_told SET after_sequence = coalesce((
      SELECT min(e.sequence) - 1 FROM voice_call_usage u CROSS JOIN session_events e
        ON e.event_id > 'voice:' || u.provider_session_id || ':'
          AND e.event_id < 'voice:' || u.provider_session_id || ';'
      WHERE u.voice_session_id = call_told.session_id AND e.session_id = call_told.session_id
        AND COALESCE(u.logical_call_id, u.provider_session_id) = call_told.call_id
    ), after_sequence);
  `);
}

const isUpgraded = (database: Database) =>
  database
    .query<{ version: number }, []>("SELECT user_version AS version FROM pragma_user_version")
    .get()!.version >= 89;

/** Databases known to have the table, which is never removed. */
const ready = new WeakSet<Database>();
/**
 * Without the main conversation no call is told of another session, and there is no table. With it, a
 * missing table would hide what calls were told, so that is an error once the upgrade made it.
 */
function hasCallTold(database: Database): boolean {
  if (ready.has(database)) return true;
  const isThere = tableExists(database, "call_told");
  if (isThere) ready.add(database);
  else if (isUpgraded(database) && hasMainConversation(database))
    throw new Error("The ledger has no record of what calls were told");
  return isThere;
}

export type Call = { sessionId: string; callId: string };
/** The thread that was active when work was asked for did it. One from before a Reset had no part. */
const THREAD_OF_WORK = `d.session_id || '/' || (
  SELECT max(b.thread_generation) FROM operator_thread_bindings b
  WHERE b.voice_session_id = d.session_id AND b.created_at <= d.created_at)`;
const isRecap = (kind: string) => kind === "episode" || kind === "live_fork";

/** A recap that was written from no words says only that there was a call. */
const SAYS_SOMETHING = `NOT EXISTS (
  SELECT 1 FROM context_pointers p
  WHERE p.pointer_id = told.pointer AND p.kind IN ('episode', 'live_fork') AND coalesce((
    SELECT min(w.source = 'nothing') FROM work_sources w
    WHERE w.session_id = p.parent_session_id AND w.kind = 'episode' AND w.ref_id = p.ref_id), 0))`;
/** A call that lost its connection has a recap already, which tells it nothing that it did not say. */
const IS_OWN_RECAP = `EXISTS (
  SELECT 1 FROM context_pointers p
  JOIN call_episode_summaries e ON e.episode_id = p.ref_id AND e.voice_session_id = ?1
  LEFT JOIN voice_call_usage u
    ON u.voice_session_id = ?1 AND u.provider_session_id = e.provider_session_id
  WHERE p.pointer_id = told.pointer AND p.kind IN ('episode', 'live_fork')
    AND COALESCE(u.logical_call_id, e.provider_session_id) = ?5)`;

/**
 * Records what a call is about to be told: the pieces that the words came from, and all that the
 * work behind those pieces had, or a thread that worked for the call. What a call said itself, and
 * what else is of its own session, counts only if it can be kept out later: recaps and other calls.
 * `as` is the ID to record it under, if the call does not have its own yet.
 */
export function recordCallTold(
  database: Database,
  { sessionId, callId, as = callId }: Call & { as?: string },
  pieces: readonly Opened[],
  threads: readonly string[] = [],
): void {
  if (!hasCallTold(database)) return;
  const readers = JSON.stringify([...threads, ...pieces.map(workThread)]);
  const ofOwnCalls = database
    .query<{ pointerId: string; uncertain: number }, [string, string]>(`
      SELECT pointer_id AS pointerId, uncertain FROM leg_reads
      WHERE thread_id IN (SELECT value FROM json_each(?)) AND source_session_id = ?
        AND pointer_id GLOB 'said:*'
    `)
    .all(readers, sessionId);
  const given: [source: string, pointer: string, uncertain: number][] = [];
  for (const { pointerId, parentSessionId, kind } of pieces)
    if (parentSessionId !== sessionId || isRecap(kind)) given.push([parentSessionId, pointerId, 0]);
    else if (isSaidPointer(pointerId)) ofOwnCalls.push({ pointerId, uncertain: 0 });
  for (const { pointerId, uncertain } of ofOwnCalls) {
    const ofOthers = saidOnOtherCalls(database, sessionId, callId, pointerId);
    if (ofOthers) given.push([sessionId, ofOthers, uncertain]);
  }
  database
    .query(`
      INSERT INTO call_told
      SELECT ?1, ?2, told.source, told.pointer, s.last_event_sequence, min(told.uncertain)
      FROM (
        SELECT value ->> 0 AS source, value ->> 1 AS pointer, value ->> 2 AS uncertain
        FROM json_each(?3)
        UNION ALL
        SELECT source_session_id, pointer_id, uncertain FROM leg_reads
        WHERE thread_id IN (SELECT value FROM json_each(?4))
          AND NOT (source_session_id = ?1 AND pointer_id GLOB 'said:*')
      ) told JOIN sessions s ON s.session_id = ?1
      WHERE ${SAYS_SOMETHING}
        ${tableExists(database, "call_episode_summaries") ? `AND NOT ${IS_OWN_RECAP}` : "AND ?5 = ?5"}
      GROUP BY told.source, told.pointer
      -- What it said before this can repeat it already, so the first time counts.
      ON CONFLICT DO UPDATE SET uncertain = min(uncertain, excluded.uncertain)
    `)
    .run(sessionId, as, JSON.stringify(given), readers, callId);
}

/** The part of these words that was said on calls of the session other than this one. */
function saidOnOtherCalls(
  database: Database,
  sessionId: string,
  callId: string,
  pointerId: string,
): string | undefined {
  const calls = new Map<string, string>();
  const sequences = database
    .query<{ sequence: number; eventId: string }, [string, string]>(`
      SELECT e.sequence, e.event_id AS eventId FROM json_each(?) range
      CROSS JOIN session_events e ON e.session_id = ?
        AND e.sequence BETWEEN range.value ->> 0 AND range.value ->> 1
      ORDER BY e.sequence
    `)
    .all(JSON.stringify(rangesOf(pointerId)), sessionId)
    .flatMap(({ sequence, eventId }) => {
      const leg = voiceTurnLeg(eventId);
      if (leg === undefined) return [];
      if (!calls.has(leg)) calls.set(leg, callOf(database, sessionId, leg));
      return calls.get(leg) === callId ? [] : sequence;
    });
  return sequences.length > 0 ? saidPiece(sessionId, sequences).pointerId : undefined;
}

/**
 * Records what a call is told by work that it asked for: all that the thread behind it has had by
 * now. Belongs in the transaction that completes the work, or right before a part of it is told. A
 * call that hung up gets nothing of it.
 */
export function recordWorkTold(database: Database, sessionId: string, taskId: string): void {
  if (!hasCallTold(database) || !tableExists(database, "call_records")) return;
  const work = database
    .query<{ callId: string; thread: string }, [string, string]>(`
      SELECT r.call_id AS callId, ${THREAD_OF_WORK} AS thread
      FROM delegations d LEFT JOIN voice_call_usage u ON u.voice_session_id = d.session_id
        AND u.provider_session_id = d.provider_session_id
      JOIN call_records r ON r.voice_session_id = d.session_id
        AND r.call_id = COALESCE(u.logical_call_id, d.provider_session_id) AND r.ended_at IS NULL
      WHERE d.session_id = ? AND d.task_id = ?
    `)
    .get(sessionId, taskId);
  if (work) recordCallTold(database, { sessionId, callId: work.callId }, [], [work.thread]);
}

/** The call hung up, or this was never accepted. Nobody can hear any of it from there. */
export function forgetCallTold(database: Database, { sessionId, callId }: Call): void {
  if (hasCallTold(database))
    database
      .query("DELETE FROM call_told WHERE session_id = ? AND call_id = ?")
      .run(sessionId, callId);
}

/**
 * What a call is offered counts for the call once that is accepted. It has no ID to count for
 * before, and what it does not accept it never heard. Something can be taken back in between.
 */
export class CallOffer {
  readonly #id = crypto.randomUUID();

  constructor(
    private readonly database: Database,
    private readonly sessionId: string,
    /** The call that it goes on with, if that is known. */
    private readonly callId: string | undefined,
  ) {}

  /** The next offer takes the place of this one. Ask right before it goes out. */
  record(pieces: readonly Opened[]): void {
    this.database.transaction(() => {
      this.drop();
      const { sessionId, callId = this.#id } = this;
      recordCallTold(this.database, { sessionId, callId, as: this.#id }, pieces);
    })();
  }

  drop(): void {
    const { database, sessionId } = this;
    forgetCallTold(database, { sessionId, callId: this.#id });
    moveLimits(database, sessionId, this.#id);
  }

  accept(callId: string): void {
    const { database, sessionId } = this;
    database.transaction(() => {
      if (hasCallTold(database)) {
        database
          .query("UPDATE OR IGNORE call_told SET call_id = ? WHERE session_id = ? AND call_id = ?")
          .run(callId, sessionId, this.#id);
        // A session has one call at a time, so the others are over.
        database
          .query("DELETE FROM call_told WHERE session_id = ? AND call_id <> ?")
          .run(sessionId, callId);
      }
      moveLimits(database, sessionId, this.#id, callId);
    })();
  }
}

/** The recaps of these calls. One without a pointer can only be taken back with its session. */
export const recapPieces = (database: Database, episodeIds: readonly string[]): Opened[] =>
  hasCallTold(database)
    ? database
        .query<Opened, [string]>(`
          SELECT coalesce(p.pointer_id, '') AS pointerId, e.voice_session_id AS parentSessionId,
            'episode' AS kind, e.episode_id AS refId
          FROM call_episode_summaries e LEFT JOIN context_pointers p
            ON p.parent_session_id = e.voice_session_id AND p.ref_id = e.episode_id
              AND p.kind IN ('episode', 'live_fork')
          WHERE e.episode_id IN (SELECT value FROM json_each(?))
        `)
        .all(JSON.stringify(episodeIds))
    : [];

/** Whether a call was told anything of another session. */
export const heardOthers = (database: Database, { sessionId, callId }: Call): boolean =>
  hasCallTold(database) &&
  database
    .query(
      "SELECT 1 FROM call_told WHERE session_id = ?1 AND call_id = ?2 AND source_session_id <> ?1",
    )
    .get(sessionId, callId) !== null;

/** Something was taken back, and these calls were told of it. Belongs in the same transaction. */
export function withdrawFromCalls(
  database: Database,
  where: string,
  param: string,
  why: Withdrawal,
): void {
  if (!hasCallTold(database)) return;
  const calls = database
    .query<Call & { after: number }, [string]>(`
      SELECT session_id AS sessionId, call_id AS callId, min(after_sequence) AS after
      FROM call_told WHERE ${where} GROUP BY session_id, call_id
    `)
    .all(param);
  if (calls.length === 0) return;
  // What is only kept out can still be cleared, and then the owner's words go too.
  if (why === "cleared") database.query(`DELETE FROM call_told WHERE ${where}`).run(param);
  for (const call of calls) limitCallThatKnows(database, call, why);
}

/**
 * The call knows something that was taken back, and goes on. After a Reset none of its words are
 * told to a later model. Otherwise the owner's stay, and so do her replies from before she was told.
 * What was told of the others is taken back.
 */
function limitCallThatKnows(
  database: Database,
  { sessionId, callId, after }: Call & { after: number },
  why: Withdrawal,
): void {
  if (why === "cleared") limitCall(database, sessionId, callId, "reset");
  // Two calls can know of each other. Each is only limited once for the same.
  else if (!limitCall(database, sessionId, callId, "context", after)) return;
  const legs = database
    .query<{ leg: string }, [string, string]>(`
      SELECT provider_session_id AS leg FROM voice_call_usage
      WHERE voice_session_id = ? AND COALESCE(logical_call_id, provider_session_id) = ?
    `)
    .all(sessionId, callId)
    .map(({ leg }) => leg);
  for (const leg of new Set([callId, ...legs])) {
    withdrawSaidOnCall(database, sessionId, leg, why);
    if (why === "cleared") removeRecaps(database, sessionId, leg);
  }
  // A recap that was written from one of the replies since then is kept out by its label.
  if (why === "kept-out") relabelSince(database, sessionId, after);
}

/** Written when the connection dropped. The recap at the end of the call replaces it. */
function removeRecaps(database: Database, sessionId: string, leg: string): void {
  if (!tableExists(database, "call_episode_summaries")) return;
  const pointers = new ContextPointerStore(database, { ensureSchema: false });
  for (const { id } of database
    .query<{ id: string }, [string, string]>(`
      DELETE FROM call_episode_summaries
      WHERE voice_session_id = ? AND provider_session_id = ? RETURNING episode_id AS id
    `)
    .all(sessionId, leg))
    for (const kind of ["episode", "live_fork"] as const) {
      const pointer = pointers.getByRef(sessionId, kind, id);
      if (!pointer) continue;
      withdrawPointer(database, pointer.pointerId, { why: "cleared" });
      pointers.deletePointer(pointer.pointerId);
    }
}
