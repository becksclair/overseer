import type { Database } from "bun:sqlite";
import { cutRecords } from "@overseer/brain-operator";

/**
 * What the threads of one leg opened of the others. Once a source takes something back, each thread
 * that opened it keeps its records from before that, and afterwards only what was said.
 */
const TABLE = `
  CREATE TABLE IF NOT EXISTS leg_reads (
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    -- A Brain thread, or 'subagent:<id>' or 't3_thread:<id>' for what it gave to such work, or
    -- 'call:<connection>' for what a call was told.
    thread_id TEXT NOT NULL,
    -- The last record of the thread before it first opened this. Work counts from its beginning.
    after_sequence INTEGER NOT NULL,
    source_session_id TEXT NOT NULL,
    pointer_id TEXT NOT NULL,
    -- 1 while it is not known whether the work received the instruction.
    uncertain INTEGER NOT NULL DEFAULT 0 CHECK (uncertain IN (0, 1)),
    PRIMARY KEY (thread_id, source_session_id, pointer_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS leg_reads_source ON leg_reads (source_session_id);
  CREATE INDEX IF NOT EXISTS leg_reads_pointer ON leg_reads (pointer_id);
  CREATE INDEX IF NOT EXISTS leg_reads_session ON leg_reads (session_id);
`;

/** Databases known to have the table, which is never removed. */
const ready = new WeakSet<Database>();

export const createLegReads = (database: Database) => void database.exec(TABLE);

/** Without the main conversation there is no table, and nothing of another leg to be read. */
export function hasLegReads(database: Database): boolean {
  if (ready.has(database)) return true;
  const isThere =
    database.query("SELECT 1 FROM sqlite_master WHERE name = 'leg_reads'").get() !== null;
  if (isThere) ready.add(database);
  return isThere;
}

type Thread = { sessionId: string; threadId: string };
export type Opened = { pointerId: string; parentSessionId: string; kind: string; refId: string };
/** Work that a thread instructs, by the names that its pointer has. */
export type InstructedWork = { kind: "subagent" | "t3_thread"; refId: string };
export type WithdrawnRead = Thread & { helper?: string };

const workThread = ({ kind, refId }: { kind: string; refId: string }) => `${kind}:${refId}`;
const isWorkThread = /^(subagent|t3_thread|call):(.+)$/s;
/** The name under which it is recorded what a call was told on one of its connections. */
export const callThread = (providerSessionId: string) => `call:${providerSessionId}`;
const IS_WORK = "(thread_id GLOB 'subagent:*' OR thread_id GLOB 't3_thread:*')";

const listeners = new WeakMap<Database, Set<(withdrawn: WithdrawnRead) => void>>();
/** What the open transaction withdrew, by thread. */
const untold = new WeakMap<Database, Map<string, WithdrawnRead>>();

/** Called for each thread that lost something, once that is committed. */
export function onLegReadsWithdrawn(
  database: Database,
  listener: (withdrawn: WithdrawnRead) => void,
): () => void {
  const all = listeners.get(database) ?? new Set();
  listeners.set(database, all.add(listener));
  return () => void all.delete(listener);
}

const takers = new WeakMap<Database, (sessionId: string) => void>();
/** Called in the transaction that takes a leg back, for what else holds something of it. */
export const onLegWithdrawn = (database: Database, take: (sessionId: string) => void): void =>
  void takers.set(database, take);

type Knowers = {
  /** A call was told it, on this connection. */
  call: (call: { sessionId: string; providerSessionId: string }) => void;
  /** A Brain thread had read it. */
  thread: (threadId: string) => void;
};
const knowers = new WeakMap<Database, Knowers>();
/** Called in the transaction that takes something back, for the calls that may go on knowing it. */
export const onReadsWithdrawn = (database: Database, take: Knowers): void =>
  void knowers.set(database, take);

/** One commit for everything a withdrawal changes. Running threads hear of it only afterwards. */
export function inOneTransaction<T>(database: Database, work: () => T): T {
  if (database.inTransaction) return database.transaction(work)();
  let result: T;
  try {
    result = database.transaction(work).immediate();
  } catch (error) {
    untold.delete(database);
    throw error;
  }
  const withdrawn = untold.get(database);
  untold.delete(database);
  const errors: unknown[] = [];
  for (const read of withdrawn?.values() ?? [])
    for (const listener of listeners.get(database) ?? [])
      try {
        listener(read);
      } catch (error) {
        // The others still use what was taken back, so they have to hear of it first.
        errors.push(error);
      }
  if (errors.length > 0) throw new AggregateError(errors, "A running thread could not be told");
  return result;
}

/**
 * Records what a thread is about to open, together with what that work was given by others. Of what is
 * the session's own, only recaps and the words of its calls are recorded, which can be found to be
 * kept out later. What the work may never have been given stays uncertain.
 */
export function recordLegReads(
  database: Database,
  { sessionId, threadId }: Thread,
  opened: readonly Opened[],
): void {
  const slash = threadId.lastIndexOf("/");
  const { after } = database
    .query<{ after: number }, [string, number]>(`
      SELECT coalesce(max(sequence), 0) AS after FROM brain_transcript_entries
      WHERE voice_session_id = ? AND thread_generation = ?
    `)
    .get(threadId.slice(0, slash), Number(threadId.slice(slash + 1)))!;
  // The first read counts, so a later one changes nothing but what was uncertain.
  const record = database.query(`
    INSERT INTO leg_reads
    SELECT ?1, ?2, ?3, ?4, ?5, 0 WHERE ?4 <> ?1 OR ?7
    UNION SELECT ?1, ?2, ?3, source_session_id, pointer_id, uncertain FROM leg_reads
      WHERE thread_id = ?6
    ON CONFLICT DO UPDATE SET uncertain = min(uncertain, excluded.uncertain)
  `);
  database.transaction(() => {
    for (const { pointerId, parentSessionId, ...work } of opened) {
      const isRecorded = ["episode", "live_fork", "said"].includes(work.kind);
      record.run(
        sessionId,
        threadId,
        after,
        parentSessionId,
        pointerId,
        workThread(work),
        Number(isRecorded),
      );
    }
  })();
}

/** Records that work is given instructions, which may repeat whatever the thread has opened. */
export function lendLegReads(
  database: Database,
  { sessionId, threadId }: Thread,
  work: InstructedWork,
  uncertain = false,
): void {
  if (!hasLegReads(database)) return;
  database
    .query(`
      INSERT INTO leg_reads
      SELECT ?1, ?2, 0, source_session_id, pointer_id, ?3 FROM leg_reads WHERE thread_id = ?4
      ON CONFLICT DO UPDATE SET uncertain = min(uncertain, excluded.uncertain)
    `)
    .run(sessionId, workThread(work), Number(uncertain), threadId);
}

/** Settles what `lendLegReads` recorded as uncertain, also for those who read the work meanwhile. */
export function settleLentReads(database: Database, work: InstructedWork, arrived: boolean): void {
  const threadId = workThread(work);
  const unsure = database
    .query<{ pointer_id: string }, [string]>(
      "SELECT pointer_id FROM leg_reads WHERE thread_id = ? AND uncertain = 1",
    )
    .all(threadId);
  // A reader may have it of other work too, whose own instruction is still uncertain.
  const settle = database.query(
    arrived
      ? `UPDATE leg_reads SET uncertain = 0 WHERE pointer_id = ?1 AND uncertain = 1
           AND (thread_id = ?2 OR NOT ${IS_WORK})`
      : `DELETE FROM leg_reads WHERE pointer_id = ?1 AND uncertain = 1
           AND (thread_id = ?2 OR NOT ${IS_WORK} AND NOT EXISTS (
             SELECT 1 FROM leg_reads
             WHERE pointer_id = ?1 AND uncertain = 1 AND thread_id <> ?2 AND ${IS_WORK}))`,
  );
  for (const { pointer_id } of unsure) settle.run(pointer_id, threadId);
}

/** What a thread opened or was given names every source, so nothing has to be followed further. */
function withdraw(database: Database, where: string, param: string): void {
  if (!hasLegReads(database)) return;
  inOneTransaction(database, () => {
    const threads = database
      .query<
        {
          session_id: string;
          thread_id: string;
          after_sequence: number;
          uncertain: number;
          /** Whether it is more than the words of calls of the session itself. */
          isNews: number;
        },
        [string]
      >(`
        SELECT session_id, thread_id, min(after_sequence) AS after_sequence,
          min(uncertain) AS uncertain, max(source_session_id <> session_id OR pointer_id NOT GLOB 'said:*') AS isNews
        FROM leg_reads WHERE ${where} GROUP BY thread_id
      `)
      .all(param);
    const told = untold.get(database) ?? new Map<string, WithdrawnRead>();
    untold.set(database, told);

    for (const {
      session_id: sessionId,
      thread_id: threadId,
      after_sequence,
      uncertain,
      isNews,
    } of threads) {
      const [, kind, refId = ""] = isWorkThread.exec(threadId) ?? [];
      if (kind === "call") {
        // It cannot lose what it heard, so its own words are not told on.
        database.query("DELETE FROM leg_reads WHERE thread_id = ?").run(threadId);
        knowers.get(database)?.call({ sessionId, providerSessionId: refId });
        continue;
      }
      if (kind === "subagent") removeHelper(database, sessionId, refId);
      else if (kind === "t3_thread") {
        hideJob(database, sessionId, refId, uncertain);
        // An instruction that may have arrived can repeat it, so it is not kept to be sent again.
        database
          .query(
            "UPDATE coding_worker_jobs SET send_text = '' WHERE thread_id = ? AND send_text IS NOT NULL",
          )
          .run(refId);
        database
          .query(`DELETE FROM leg_reads WHERE ${where} AND thread_id = ?`)
          .run(param, threadId);
      } else {
        cutThread(database, threadId, after_sequence);
        if (isNews) knowers.get(database)?.thread(threadId);
      }
      told.set(threadId, { sessionId, threadId, ...(kind === "subagent" && { helper: refId }) });
    }
  });
}

/** A helper worked with nothing but what it was given, so all of it goes. */
function removeHelper(database: Database, sessionId: string, agentId: string): void {
  database
    .query("DELETE FROM leg_reads WHERE thread_id = ?")
    .run(workThread({ kind: "subagent", refId: agentId }));
  database
    .query(
      "DELETE FROM context_pointers WHERE parent_session_id = ? AND kind = 'subagent' AND ref_id = ?",
    )
    .run(sessionId, agentId);
  database.query("DELETE FROM brain_subagents WHERE agent_id = ?").run(agentId);
}

/** The thread of a coding job belongs to T3 Code. From here on only its own session reads it. */
function hideJob(database: Database, sessionId: string, refId: string, uncertain: number): void {
  database
    .query(`
      INSERT INTO work_sources VALUES (?, 't3_thread', ?, '', ?)
      ON CONFLICT DO UPDATE SET uncertain = min(uncertain, excluded.uncertain)
    `)
    .run(sessionId, refId, uncertain);
  database
    .query(`
      UPDATE context_pointers SET kept_out = 1
      WHERE parent_session_id = ? AND kind = 't3_thread' AND ref_id = ?
    `)
    .run(sessionId, refId);
}

function cutThread(database: Database, threadId: string, after: number): void {
  const slash = threadId.lastIndexOf("/");
  const scope = [threadId.slice(0, slash), Number(threadId.slice(slash + 1))] as const;
  const records = database
    .query<{ sequence: number; kind: string; payload: string }, [string, number]>(`
      SELECT sequence, kind, payload FROM brain_transcript_entries
      WHERE voice_session_id = ? AND thread_generation = ? ORDER BY sequence
    `)
    .all(...scope);
  const count = records.filter(({ sequence }) => sequence <= after).length;
  const { from, changed } = cutRecords(records, count);

  const write = database.query(`
    UPDATE brain_transcript_entries SET payload = ?
    WHERE voice_session_id = ? AND thread_generation = ? AND sequence = ?
  `);
  for (const [index, payload] of changed) write.run(payload, ...scope, records[index]!.sequence);
  // Whatever else the thread opened from there on went with it.
  database
    .query("DELETE FROM leg_reads WHERE thread_id = ? AND after_sequence >= ?")
    .run(threadId, from < count ? records[from]!.sequence : after);
}

/** A leg was cleared, withheld or removed, so nothing that was read of it before may stay. */
export function withdrawLeg(database: Database, sessionId: string): void {
  // What the session's own threads read of it stays: a Reset gives them up, and nothing else closes it.
  withdraw(database, "source_session_id = ? AND session_id <> source_session_id", sessionId);
  takers.get(database)?.(sessionId);
}

/** Deletion begins. These sessions go together, so what they read of each other is not looked at. */
export function withdrawDeletedLegs(database: Database, sessionIds: readonly string[]): void {
  if (!hasLegReads(database)) return;
  const deleted = JSON.stringify(sessionIds);
  database
    .query("DELETE FROM leg_reads WHERE session_id IN (SELECT value FROM json_each(?))")
    .run(deleted);
  withdraw(database, "source_session_id IN (SELECT value FROM json_each(?))", deleted);
  for (const sessionId of sessionIds) takers.get(database)?.(sessionId);
}

/**
 * What a pointer opens to is kept out now, or was written again without a part of it. With
 * `keepsOwn`, the pointer stays open to its own session, so what that one read of it stays too.
 */
export const withdrawPointer = (database: Database, pointerId: string, keepsOwn = false): void =>
  withdraw(
    database,
    keepsOwn ? "pointer_id = ? AND session_id <> source_session_id" : "pointer_id = ?",
    pointerId,
  );
