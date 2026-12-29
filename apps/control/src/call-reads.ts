import type { Database } from "bun:sqlite";
import { type ContextSnapshot, voiceTurnLeg } from "@overseer/protocol";
import { limitCall, moveLimits, readCleared } from "./call-limits.ts";
import { IS_FINISHED } from "./call-records.ts";
import { ContextPointerStore } from "./context-pointers.ts";
import { type Opened, type Withdrawal, withdrawPointer, workThread } from "./leg-reads.ts";
import { EVENT_TASK, hasMainConversation, tableExists } from "./main-conversation.ts";
import {
  isKeptOutTask,
  isSaidPointer,
  rangesOf,
  saidPiece,
  taskPiece,
  typedPiece,
  withdrawSaidOnCall,
} from "./said-reads.ts";
import { callOf, relabelSince, REPLY_NOT_SHOWN } from "./source-labels.ts";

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
 * for, by the start of its connections and by late results. This does, for the calls that can go on
 * after the upgrade. Ask before anything is taken back, since a thread that loses what it read no
 * longer shows that a call was told of it.
 */
export function carryWorkTold(database: Database): void {
  if (tableExists(database, "call_records")) {
    // A client can still hold a late result for the next call.
    for (const { sessionId, tasks } of database
      .query<{ sessionId: string; tasks: string }, []>(`
        SELECT session_id AS sessionId, json_group_array(task_id) AS tasks
        FROM late_outcome_candidates
        WHERE claimed_at >= coalesce((
          SELECT max(started_at) FROM call_records WHERE voice_session_id = session_id), '')
        GROUP BY session_id
      `)
      .all())
      recordLateResult(database, { sessionId }, JSON.parse(tasks) as string[]);
    for (const { startedAt, ...call } of database
      .query<Call & { startedAt: string }, []>(`
        SELECT r.voice_session_id AS sessionId, r.call_id AS callId, r.started_at AS startedAt
        FROM call_records r
        -- A daemon that stops ends its calls too, and they go on with the next one. That can only
        -- be the last call of a session, and it has no brief: one is written after a hang-up.
        WHERE r.ended_at IS NULL OR r.brief IS NULL AND NOT EXISTS (
          SELECT 1 FROM call_records later
          WHERE later.voice_session_id = r.voice_session_id AND later.started_at > r.started_at)
      `)
      .all()) {
      const asked = database
        .query<{ taskId: string }, [string, string, string]>(`
          SELECT d.task_id AS taskId FROM delegations d LEFT JOIN voice_call_usage u
            ON u.voice_session_id = d.session_id AND u.provider_session_id = d.provider_session_id
          WHERE d.session_id = ?1 AND COALESCE(u.logical_call_id, d.provider_session_id) = ?2
          UNION
          -- A client told it the late results since the call before it began.
          SELECT task_id FROM late_outcome_candidates
          WHERE session_id = ?1 AND claimed_at >= coalesce((
            SELECT max(started_at) FROM call_records
            WHERE voice_session_id = ?1 AND started_at < ?3), '')
        `)
        .all(call.sessionId, call.callId, startedAt)
        .map(({ taskId }) => taskId);
      recordCallTold(database, call, { tasks: asked });
      // The one that it started with, and those of the connections since.
      for (const { snapshot } of database
        .query<{ snapshot: string }, [string, string]>(`
          SELECT snapshot_json AS snapshot FROM context_snapshots
          WHERE voice_session_id = ?1 AND created_at >= coalesce((
            SELECT max(created_at) FROM context_snapshots
            WHERE voice_session_id = ?1 AND created_at <= ?2), '')
        `)
        .all(call.sessionId, startedAt))
        recordCallTold(
          database,
          call,
          snapshotBasis(database, call.sessionId, JSON.parse(snapshot) as ContextSnapshot),
        );
    }
  }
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
/** What words for a call rest on that can still be taken back. */
export type Basis = {
  /**
   * The pieces that they repeat. What a helper or coding job behind one was given counts too, and
   * for what was typed, the task that it was in.
   */
  pieces?: readonly Opened[];
  /** The tasks of its session that they are of. All that the thread behind one knew counts too. */
  tasks?: readonly string[];
  /** The same of tasks in another session. */
  work?: readonly Work[];
};
/** For words of the daemon, or from outside: neither a Reset nor a verdict takes those back. */
export const NOTHING: Basis = {};

const ENDINGS = "'TaskCompleted', 'TaskFailed', 'TaskCancelled'";
/**
 * The threads that did these tasks, and the last record that each had by the end of one. The thread
 * that was active in its lane when a task was asked for did it. One from before a Reset had no part
 * in it. Without a record, or an end, everything that the thread has read counts.
 */
const THREADS_OF_TASKS = `
  WITH task (leg, lane, asked, ended) AS (
    SELECT w.value ->> 'sessionId',
      coalesce((SELECT lane FROM task_dispatches
        WHERE session_id = w.value ->> 'sessionId' AND task_id = w.value ->> 'taskId'
        ORDER BY created_at DESC LIMIT 1), 'work'),
      coalesce(
        (SELECT created_at FROM delegations
          WHERE session_id = w.value ->> 'sessionId' AND task_id = w.value ->> 'taskId'),
        -- The first request of the chat has the time at which its thread began.
        (SELECT min(created_at) FROM task_dispatches
          WHERE session_id = w.value ->> 'sessionId' AND task_id = w.value ->> 'taskId'),
        (SELECT min(e.created_at) FROM session_events e INDEXED BY session_events_task_projection
          WHERE e.session_id = w.value ->> 'sessionId' AND e.event_type = 'TaskAccepted'
            AND ${EVENT_TASK("e")} = w.value ->> 'taskId')),
      (SELECT max(e.created_at) FROM session_events e INDEXED BY session_events_task_projection
        WHERE e.session_id = w.value ->> 'sessionId' AND e.event_type IN (${ENDINGS})
          AND ${EVENT_TASK("e")} = w.value ->> 'taskId')
    FROM json_each(?) w
  ), work (leg, generation, ended) AS (
    SELECT leg, (SELECT max(b.thread_generation) FROM operator_thread_bindings b
      WHERE b.voice_session_id = leg AND b.lane = task.lane AND b.created_at <= asked), ended
    FROM task
  )
  SELECT leg || '/' || generation AS thread, iif(ended IS NULL, NULL, coalesce((
    SELECT sequence FROM brain_transcript_entries
    WHERE voice_session_id = leg AND thread_generation = generation AND committed_at <= ended
    ORDER BY sequence DESC LIMIT 1), (
    -- All of its records are from later.
    SELECT min(sequence) - 1 FROM brain_transcript_entries
    WHERE voice_session_id = leg AND thread_generation = generation))) AS through
  FROM work WHERE generation IS NOT NULL`;
/** What each of these readers has read, up to a record of it if one is given with it. */
const READS = `
  SELECT l.source_session_id AS source, l.pointer_id AS pointer, l.uncertain
  FROM json_each(?1) reader JOIN leg_reads l ON l.thread_id = reader.value ->> 'thread'
    AND (reader.value ->> 'through' IS NULL OR l.after_sequence < reader.value ->> 'through')`;
type Told = [source: string, pointer: string, uncertain: number];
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
 * Calls of which something that they are about to be told could not be recorded, nor the limit
 * instead. They are told nothing more that needs a record until that limit is written.
 */
const owedLimits = new WeakMap<Database, Set<string>>();
const nameOf = ({ sessionId, callId }: Call) => JSON.stringify([sessionId, callId]);

/**
 * Records what the words rest on that a call is about to be told. All that was read behind them
 * counts, since the call can say it from them, although a finished answer itself stays. Of its own
 * session, everything counts that can be kept out later, but not what the call said itself. `as` is
 * the ID to record it under, if the call does not have its own yet.
 */
export function recordCallTold(
  database: Database,
  { sessionId, callId, as = callId }: Call & { as?: string },
  { pieces = [], tasks = [], work: elsewhere = [] }: Basis,
): void {
  if (!hasCallTold(database)) return;
  if (owedLimits.get(database)?.has(nameOf({ sessionId, callId })))
    limitCall(database, sessionId, as, "context");
  const work = [
    ...tasks.map((taskId) => ({ sessionId, taskId })),
    ...elsewhere,
    ...pieces.flatMap((piece) => (isSaidPointer(piece.pointerId) ? workOf(database, piece) : [])),
  ];
  const readers = JSON.stringify([
    ...pieces.map((piece) => ({ thread: workThread(piece) })),
    ...database.query<object, [string]>(THREADS_OF_TASKS).all(JSON.stringify(work)),
  ]);
  const ofItsOwn = database
    .query<{ pointer: string; uncertain: number }, [string, string]>(
      `SELECT pointer, uncertain FROM (${READS}) WHERE source = ?2 AND pointer GLOB 'said:*'`,
    )
    .all(readers, sessionId);
  const given: Told[] = [
    ...work.map(({ sessionId: leg, taskId }): Told => [leg, taskPiece(leg, taskId), 0]),
    ...typedBefore(database, work),
  ];
  for (const { pointerId, parentSessionId, kind } of pieces)
    if (parentSessionId !== sessionId || isRecap(kind)) given.push([parentSessionId, pointerId, 0]);
    else if (isSaidPointer(pointerId)) ofItsOwn.push({ pointer: pointerId, uncertain: 0 });
  // Its own session can still have the words of a task that is kept out of the others.
  if (work.some(({ sessionId: leg, taskId }) => isKeptOutTask(database, leg, taskId)))
    limitCall(database, sessionId, as, "context");
  for (const { pointer, uncertain } of ofItsOwn) {
    const ofOthers = notSaidOnCall(database, sessionId, callId, pointer);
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
        SELECT source, pointer, uncertain FROM (${READS.replace("?1", "?4")})
        WHERE NOT (source = ?1 AND pointer GLOB 'said:*')
      ) told JOIN sessions s ON s.session_id = ?1
      WHERE ${SAYS_SOMETHING}
        ${tableExists(database, "call_episode_summaries") ? `AND NOT ${IS_OWN_RECAP}` : "AND ?5 = ?5"}
      GROUP BY told.source, told.pointer
      -- What it said before this can repeat it already, so the first time counts.
      ON CONFLICT DO UPDATE SET uncertain = min(uncertain, excluded.uncertain)
    `)
    .run(sessionId, as, JSON.stringify(given), readers, callId);
}

/** The tasks of which a call was told something. */
export function tasksTold(
  database: Database,
  { sessionId, callId }: Call,
): { sessionId: string; taskId: string }[] {
  if (!hasCallTold(database)) return [];
  return database
    .query<{ sessionId: string; taskId: string }, [string, string]>(`
      SELECT source_session_id AS sessionId,
        substr(pointer_id, length('task:' || source_session_id || ':') + 1) AS taskId
      FROM call_told WHERE session_id = ? AND call_id = ? AND pointer_id GLOB 'task:*'
    `)
    .all(sessionId, callId);
}

/** The part of these words of the session that was not said on this call. */
function notSaidOnCall(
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
      if (leg === undefined) return sequence;
      if (!calls.has(leg)) calls.set(leg, callOf(database, sessionId, leg));
      return calls.get(leg) === callId ? [] : sequence;
    });
  return sequences.length > 0 ? saidPiece(sessionId, sequences).pointerId : undefined;
}

type Work = { sessionId: string; taskId: string };
/** The tasks that the answers among these words are of. A request rests on nothing else. */
const workOf = (database: Database, { pointerId, parentSessionId }: Opened): Work[] =>
  database
    .query<Work, [string, string]>(`
      SELECT DISTINCT ?2 AS sessionId, ${EVENT_TASK("e")} AS taskId FROM json_each(?1) range
      CROSS JOIN session_events e ON e.session_id = ?2
        AND e.sequence BETWEEN range.value ->> 0 AND range.value ->> 1
      WHERE ${EVENT_TASK("e")} IS NOT NULL
        AND e.event_type NOT IN ('UserTurnFinal', 'TaskAccepted')
    `)
    .all(JSON.stringify(rangesOf(pointerId)), parentSessionId);

/** What was typed on the legs of these tasks until each was done, or by now if one is not. */
const typedBefore = (database: Database, work: readonly Work[]): Told[] =>
  database
    .query<{ sessionId: string; through: number }, [string]>(`
      SELECT s.session_id AS sessionId, max(coalesce(
        (SELECT max(e.sequence) FROM session_events e INDEXED BY session_events_task_projection
          WHERE e.session_id = s.session_id AND e.event_type IN (${ENDINGS})
            AND ${EVENT_TASK("e")} = w.value ->> 'taskId'),
        s.last_event_sequence)) AS through
      FROM json_each(?) w JOIN sessions s ON s.session_id = w.value ->> 'sessionId' GROUP BY 1
    `)
    .all(JSON.stringify(work))
    .flatMap(({ sessionId, through }) => {
      const since = readCleared(database, sessionId).through + 1;
      return since <= through ? [[sessionId, typedPiece(sessionId, since, through), 0]] : [];
    });

/**
 * Records what a call is told by work that it asked for. Belongs in the transaction that saves a
 * reply of the work or completes it, since the thread behind it can lose what it read before the
 * call is told. A call that hung up gets nothing of it. If this fails, the work goes on all the same
 * and the call is limited, because nothing says any more what it is told.
 */
export function recordWorkTold(database: Database, sessionId: string, taskId: string): void {
  if (!tableExists(database, "call_records")) return;
  const call = database
    .query<{ callId: string }, [string, string]>(`
      SELECT r.call_id AS callId
      FROM delegations d LEFT JOIN voice_call_usage u ON u.voice_session_id = d.session_id
        AND u.provider_session_id = d.provider_session_id
      JOIN call_records r ON r.voice_session_id = d.session_id
        AND r.call_id = COALESCE(u.logical_call_id, d.provider_session_id) AND r.ended_at IS NULL
      WHERE d.session_id = ? AND d.task_id = ?
    `)
    .get(sessionId, taskId);
  if (!call) return;
  const { callId } = call;
  try {
    database.transaction(() =>
      recordCallTold(database, { sessionId, callId }, { tasks: [taskId] }),
    )();
  } catch (error) {
    // An error that ended the transaction around this has undone the work's end as well.
    if (!database.inTransaction) throw error;
    console.error("What work tells a call could not be recorded", error);
    try {
      limitCall(database, sessionId, callId, "context");
    } catch (limitError) {
      if (!database.inTransaction) throw limitError;
      const calls = owedLimits.get(database) ?? new Set();
      owedLimits.set(database, calls.add(nameOf({ sessionId, callId })));
    }
  }
}

/**
 * A client speaks a late result into the call that is up, or else into the next one of the session,
 * so it counts for that one. `cause` limits the call at once, for a result that may not be named.
 */
export function recordLateResult(
  database: Database,
  { sessionId, callId = NEXT_CALL }: { sessionId: string; callId?: string | undefined },
  tasks: readonly string[],
  cause?: "context" | "unrecorded",
): void {
  database.transaction(() => {
    recordCallTold(database, { sessionId, callId }, { tasks });
    if (cause) limitCall(database, sessionId, callId, cause);
  })();
}

/** After a Reset no late result from before it is told. */
export const forgetLateResults = (database: Database, sessionId: string): void =>
  forgetOffer(database, sessionId, NEXT_CALL);

/** The call hung up, or this was never accepted. Nobody can hear any of it from there. */
export function forgetCallTold(database: Database, { sessionId, callId }: Call): void {
  if (hasCallTold(database))
    database
      .query("DELETE FROM call_told WHERE session_id = ? AND call_id = ?")
      .run(sessionId, callId);
}

/** Stands for the next call of a session, which has no ID yet. */
const NEXT_CALL = "next-call";

function forgetOffer(database: Database, sessionId: string, callId: string): void {
  forgetCallTold(database, { sessionId, callId });
  moveLimits(database, sessionId, callId);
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
  record(basis: Basis): void {
    this.database.transaction(() => {
      this.drop();
      const { sessionId, callId = this.#id } = this;
      recordCallTold(this.database, { sessionId, callId, as: this.#id }, basis);
    })();
  }

  drop(): void {
    forgetOffer(this.database, this.sessionId, this.#id);
  }

  /** `cause` limits the call from its start, for one that knows more than the offer said. */
  accept(callId: string, cause?: "context"): void {
    const { database, sessionId } = this;
    database.transaction(() => {
      if (hasCallTold(database)) {
        const move = database.query(
          "UPDATE OR IGNORE call_told SET call_id = ? WHERE session_id = ? AND call_id = ?",
        );
        for (const offered of [NEXT_CALL, this.#id]) move.run(callId, sessionId, offered);
        // A session has one call at a time, so the others are over.
        database
          .query("DELETE FROM call_told WHERE session_id = ? AND call_id <> ?")
          .run(sessionId, callId);
      }
      for (const offered of [NEXT_CALL, this.#id]) moveLimits(database, sessionId, offered, callId);
      if (cause) limitCall(database, sessionId, callId, cause);
    })();
  }
}

/** What the dialogue and the tasks rest on that a call starts with. */
export function snapshotBasis(
  database: Database,
  sessionId: string,
  { dialogue, tasks }: Pick<ContextSnapshot, "dialogue" | "tasks">,
): Required<Pick<Basis, "pieces" | "tasks">> {
  const said = dialogue.flatMap(({ sequence, text }) => (text === REPLY_NOT_SHOWN ? [] : sequence));
  const states = database
    .query<{ taskId: string; requested: number | null; isAnswered: number }, [string, string]>(`
      SELECT ${EVENT_TASK("e")} AS taskId, accepted.sequence AS requested,
        json_extract(state.value, '$.summary') IS NOT NULL AS isAnswered
      FROM json_each(?2) state
      CROSS JOIN session_events e ON e.session_id = ?1
        AND e.sequence = json_extract(state.value, '$.sequence')
      LEFT JOIN session_events accepted INDEXED BY session_events_task_projection
        ON accepted.session_id = ?1 AND accepted.event_type = 'TaskAccepted'
          AND ${EVENT_TASK("accepted")} = ${EVENT_TASK("e")}
    `)
    .all(sessionId, JSON.stringify(tasks));
  // A task is told by its title too, which is of the request.
  const told = [...new Set([...said, ...states.flatMap(({ requested }) => requested ?? [])])];
  return {
    pieces: told.length > 0 ? [saidPiece(sessionId, told)] : [],
    tasks: states.flatMap(({ taskId, isAnswered }) => (isAnswered ? taskId : [])),
  };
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

/**
 * Something was taken back, and these calls were told of it. Belongs in the same transaction. A
 * call that was finished is left as it is, like one that hung up, but keeps its rows: it can go on.
 */
export function withdrawFromCalls(
  database: Database,
  where: string,
  param: string,
  why: Withdrawal,
): void {
  if (!hasCallTold(database)) return;
  const reached = `(${where}) AND NOT ${IS_FINISHED(database, "call_told.session_id", "call_told.call_id")}`;
  const calls = database
    .query<Call & { after: number }, [string]>(`
      SELECT session_id AS sessionId, call_id AS callId, min(after_sequence) AS after
      FROM call_told WHERE ${reached} GROUP BY session_id, call_id
    `)
    .all(param);
  if (calls.length === 0) return;
  // What is only kept out can still be cleared, and then the owner's words go too.
  if (why === "cleared") database.query(`DELETE FROM call_told WHERE ${reached}`).run(param);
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
