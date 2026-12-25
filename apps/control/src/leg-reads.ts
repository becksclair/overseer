import type { Database } from "bun:sqlite";
import { withdrawFromRecords } from "@overseer/brain-operator";

/**
 * What the Brain thread of one leg holds of the other legs: what it opened or found by a tool call,
 * and what the index in a prompt listed. Once a source stops sharing something, it is taken out of
 * those threads again, together with what may repeat it. See `withdrawFromRecords` for what stays.
 */
const TABLE = `
  CREATE TABLE IF NOT EXISTS leg_reads (
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    -- A tool call, the command of a prompt, or '' for a helper, which was given it.
    part TEXT NOT NULL,
    how TEXT NOT NULL CHECK (how IN ('opened', 'listed')),
    -- Both are empty once it was withdrawn. The row stays for an answer that is still to come.
    source_session_id TEXT NOT NULL,
    pointer_id TEXT NOT NULL,
    PRIMARY KEY (thread_id, part, source_session_id, pointer_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS leg_reads_source ON leg_reads (source_session_id);
  CREATE INDEX IF NOT EXISTS leg_reads_pointer ON leg_reads (pointer_id);
  CREATE INDEX IF NOT EXISTS leg_reads_session ON leg_reads (session_id);
`;

/** Databases known to have the table, which is never removed. */
const ready = new WeakSet<Database>();

export const createLegReads = (database: Database) => void database.exec(TABLE);

/** Without the main conversation there is no table, and nothing of another leg to be read. */
function hasLegReads(database: Database): boolean {
  if (ready.has(database)) return true;
  const isThere =
    database.query("SELECT 1 FROM sqlite_master WHERE name = 'leg_reads'").get() !== null;
  if (isThere) ready.add(database);
  return isThere;
}

type Source = { pointerId: string; parentSessionId: string };
type Reader = { sessionId: string; threadId: string; part: string };
export type WithdrawnRead = { threadId: string; sessionId: string; helper?: string };

const listeners = new WeakMap<Database, Set<(withdrawn: WithdrawnRead) => void>>();
const HELPER = "subagent:";
export const helperThread = (agentId: string) => `${HELPER}${agentId}`;

/** Called inside the transaction that hides the source, so it must not write or throw. */
export function onLegReadsWithdrawn(
  database: Database,
  listener: (withdrawn: WithdrawnRead) => void,
): () => void {
  const all = listeners.get(database) ?? new Set();
  listeners.set(database, all.add(listener));
  return () => void all.delete(listener);
}

/** Belongs before the thread gets the content. What it reads of its own session is not recorded. */
export function recordLegReads(
  database: Database,
  { sessionId, threadId, part }: Reader,
  how: "opened" | "listed",
  sources: Iterable<Source>,
): void {
  const foreign = [...sources].filter((source) => source.parentSessionId !== sessionId);
  if (foreign.length === 0) return;
  const record = database.query("INSERT OR IGNORE INTO leg_reads VALUES (?, ?, ?, ?, ?, ?)");
  database.transaction(() => {
    for (const { pointerId, parentSessionId } of foreign)
      record.run(sessionId, threadId, part, how, parentSessionId, pointerId);
  })();
}

/** Whether this part of the thread was withdrawn. What it goes on to do must not use it. */
export function isWithdrawnRead(database: Database, threadId: string, part: string): boolean {
  return (
    hasLegReads(database) &&
    database
      .query("SELECT 1 FROM leg_reads WHERE thread_id = ? AND part = ? AND source_session_id = ''")
      .get(threadId, part) !== null
  );
}

/**
 * Records that a helper gets instructions from a thread. Whatever that thread has opened by then
 * can be in them.
 */
export function lendToHelper(
  database: Database,
  { sessionId, threadId, agentId }: { sessionId: string; threadId: string; agentId: string },
): void {
  if (!hasLegReads(database)) return;
  database
    .query(`
      INSERT OR IGNORE INTO leg_reads
      SELECT DISTINCT ?, ?, '', 'opened', source_session_id, pointer_id FROM leg_reads
      WHERE thread_id = ? AND how = 'opened' AND source_session_id <> ''
    `)
    .run(sessionId, helperThread(agentId), threadId);
}

type Row = { session_id: string; thread_id: string; part: string; how: "opened" | "listed" };

function withdraw(database: Database, where: string, ...params: string[]): void {
  const threads = new Map<string, Row[]>();
  for (const row of database
    .query<Row, string[]>(`
      SELECT DISTINCT r.session_id, r.thread_id, r.part, r.how FROM leg_reads r WHERE ${where}
    `)
    .all(...params)) {
    const rows = threads.get(row.thread_id);
    if (rows) rows.push(row);
    else threads.set(row.thread_id, [row]);
  }
  for (const [threadId, rows] of threads) {
    const sessionId = rows[0]!.session_id;
    const helper = threadId.startsWith(HELPER) ? threadId.slice(HELPER.length) : undefined;
    if (helper !== undefined) removeHelper(database, sessionId, helper);
    else cleanTranscript(database, threadId, rows);
    for (const listener of listeners.get(database) ?? []) listener({ threadId, sessionId, helper });
  }
}

/** A helper worked with nothing but what it was given, so all of it goes. */
function removeHelper(database: Database, sessionId: string, agentId: string): void {
  database.query("DELETE FROM leg_reads WHERE thread_id = ?").run(helperThread(agentId));
  const pointer = database
    .query<{ pointer_id: string }, [string, string]>(`
      SELECT pointer_id FROM context_pointers
      WHERE parent_session_id = ? AND kind = 'subagent' AND ref_id = ?
    `)
    .get(sessionId, agentId);
  if (pointer) {
    // Other legs can have opened what the helper found.
    withdrawPointer(database, pointer.pointer_id);
    database.query("DELETE FROM context_pointers WHERE pointer_id = ?").run(pointer.pointer_id);
  }
  database.query("DELETE FROM brain_subagents WHERE agent_id = ?").run(agentId);
}

function cleanTranscript(database: Database, threadId: string, rows: readonly Row[]): void {
  const parts = (how: Row["how"]) =>
    new Set(rows.filter((row) => row.how === how).map(({ part }) => part));
  const opened = parts("opened");
  const slash = threadId.lastIndexOf("/");
  const scope = [threadId.slice(0, slash), Number(threadId.slice(slash + 1))] as const;
  const records = database
    .query<{ sequence: number; kind: string; payload: string }, [string, number]>(`
      SELECT sequence, kind, payload FROM brain_transcript_entries
      WHERE voice_session_id = ? AND thread_generation = ? ORDER BY sequence
    `)
    .all(...scope);
  const { changed, unanswered } = withdrawFromRecords(records, { opened, listed: parts("listed") });

  const write = database.query(`
    UPDATE brain_transcript_entries SET payload = ?
    WHERE voice_session_id = ? AND thread_generation = ? AND sequence = ?
  `);
  for (const [index, payload] of changed) write.run(payload, ...scope, records[index]!.sequence);

  const forget = database.query("DELETE FROM leg_reads WHERE thread_id = ? AND part = ?");
  for (const { part } of rows) forget.run(threadId, part);
  const mark = database.query("INSERT OR IGNORE INTO leg_reads VALUES (?, ?, ?, 'opened', '', '')");
  for (const part of new Set([...opened, ...unanswered]))
    mark.run(rows[0]!.session_id, threadId, part);
}

/** A leg was cleared, withheld or removed, so nothing that was read of it before may stay. */
export const withdrawLeg = (database: Database, sessionId: string): void =>
  withdraw(database, "r.source_session_id = ?", sessionId);

/** Deletion begins. These sessions go together, so what they read of each other is not looked at. */
export function withdrawDeletedLegs(database: Database, sessionIds: readonly string[]): void {
  if (!hasLegReads(database)) return;
  const forget = database.query("DELETE FROM leg_reads WHERE session_id = ?");
  for (const sessionId of sessionIds) forget.run(sessionId);
  for (const sessionId of sessionIds) withdrawLeg(database, sessionId);
}

/** What a pointer opened to was written again, as an archive is without an excluded task. */
export const withdrawPointer = (database: Database, pointerId: string): void =>
  withdraw(database, "r.pointer_id = ?", pointerId);
