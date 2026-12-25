import type { Database } from "bun:sqlite";
import { brainThreadId } from "./brain-transcript-store.ts";
import { carryWorkTold } from "./call-reads.ts";
import { contextPointerToolNames } from "./context-pointer-peek.ts";
import { pointersToldInIndex } from "./context-pointers.ts";
import { withdrawPointer } from "./leg-reads.ts";

type Recap = { pointerId: string; sessionId: string; isKeptOut: number };

/**
 * Schema 88. A session's reads of its own recaps were not recorded before, so its Brain thread is
 * searched for where it first had the words of each, and that is recorded from here on for a verdict
 * that comes later. What any thread has of a recap that is kept out now, and so closed to every
 * session, is taken back. Belongs in a transaction.
 */
export function settleRecapReads(database: Database): void {
  const recaps = database
    .query<Recap, []>(`
      SELECT pointer_id AS pointerId, parent_session_id AS sessionId,
        sources IS '"kept-out"' AS isKeptOut
      FROM context_pointers WHERE kind IN ('episode', 'live_fork')
    `)
    .all();
  const bySession = new Map<string, Set<string>>();
  for (const { sessionId, pointerId } of recaps)
    bySession.set(sessionId, (bySession.get(sessionId) ?? new Set()).add(pointerId));
  for (const [sessionId, pointerIds] of bySession) recordOwnReads(database, sessionId, pointerIds);
  // A call can have been told of them too.
  carryWorkTold(database);
  for (const { pointerId, isKeptOut } of recaps)
    if (isKeptOut) withdrawPointer(database, pointerId);
}

/**
 * The helpers and coding jobs of the active thread that began or, by a helper's own records, were
 * instructed since a time.
 */
const INSTRUCTED_SINCE = `
  SELECT 'subagent:' || a.agent_id AS thread
  FROM brain_subagents a JOIN operator_thread_bindings b
    ON b.voice_session_id = a.voice_session_id AND b.thread_generation = a.thread_generation
  WHERE a.voice_session_id = ?1 AND b.status = 'active' AND (a.created_at >= ?2 OR EXISTS (
    SELECT 1 FROM brain_subagent_entries e
    WHERE e.agent_id = a.agent_id AND e.kind = 'admission' AND e.committed_at >= ?2))
  UNION ALL
  SELECT 't3_thread:' || j.thread_id
  FROM coding_worker_jobs j JOIN operator_thread_bindings b
    ON b.voice_session_id = j.session_id AND b.thread_generation = j.thread_generation
  WHERE j.session_id = ?1 AND b.status = 'active' AND j.thread_id IS NOT NULL
    AND j.created_at >= unixepoch(?2, 'subsec') * 1000
`;

type Message = {
  role: string;
  toolName?: string;
  isError?: boolean;
  content: string | { type: string; text?: string; arguments?: unknown }[];
};
/** A record of a Brain thread, of which these fields hold messages. */
type Payload = { message?: Message; messages?: { message?: Message }[] };

const OPENING_TOOLS: ReadonlySet<string> = new Set(contextPointerToolNames);

/** The pointers whose words a message has: listed in the index of a prompt, or opened by a tool. */
function pointersToldBy({ role, toolName = "", isError, content }: Message): string[] {
  if (!Array.isArray(content)) return [];
  const texts = content.flatMap(({ type, text }) => (type === "text" && text ? [text] : []));
  // The first block of a prompt is what was said. The index comes after it.
  if (role === "user") return texts.slice(1).flatMap(pointersToldInIndex);
  if (role !== "toolResult" || isError || !OPENING_TOOLS.has(toolName)) return [];
  // Only a field of the result matches, since a quote in one of its texts is escaped.
  return texts.flatMap((text) =>
    Array.from(text.matchAll(/"pointerId":"(ptr_[\w-]+)"/gu), ([, pointerId]) => pointerId!),
  );
}

type Job = { jobId: string; threadId: string };

/** Whether a record is a tool call of the thread that names the job, as to send it more. */
function namesInCall(payload: string, { jobId, threadId }: Job): boolean {
  if (!payload.includes(jobId) && !payload.includes(threadId)) return false;
  const { message } = JSON.parse(payload) as Payload;
  return (
    message?.role === "assistant" &&
    Array.isArray(message.content) &&
    message.content.some((part) => {
      if (part.type !== "toolCall") return false;
      const args = JSON.stringify(part.arguments);
      return args.includes(jobId) || args.includes(threadId);
    })
  );
}

/** Only the thread that is active can still give a model its records. */
function recordOwnReads(database: Database, sessionId: string, unread: Set<string>): void {
  const jobs = database
    .query<Job, [string]>(`
      SELECT job_id AS jobId, thread_id AS threadId FROM coding_worker_jobs
      WHERE session_id = ? AND thread_id IS NOT NULL
    `)
    .all(sessionId);
  const record = database.query("INSERT OR IGNORE INTO leg_reads VALUES (?1, ?2, ?3, ?1, ?4, 0)");
  const instructed = database.query<{ thread: string }, [string, string]>(INSTRUCTED_SINCE);
  /** What the thread has had by the record that is being looked at. */
  const had: string[] = [];
  for (const { generation, sequence, payload, at } of database
    .query<{ generation: number; sequence: number; payload: string; at: string }, [string]>(`
      SELECT e.thread_generation AS generation, e.sequence, e.payload, e.committed_at AS at
      FROM brain_transcript_entries e JOIN operator_thread_bindings b
        ON b.voice_session_id = e.voice_session_id AND b.thread_generation = e.thread_generation
      WHERE e.voice_session_id = ? AND b.status = 'active' ORDER BY e.sequence
    `)
    .iterate(sessionId)) {
    // Parsing is only worth it where a recap that the thread has not had yet is named.
    if (payload.match(/ptr_[\w-]+/g)?.some((pointerId) => unread.has(pointerId))) {
      const { message, messages = [] } = JSON.parse(payload) as Payload;
      for (const each of [message, ...messages.map((item) => item.message)])
        for (const pointerId of each ? pointersToldBy(each) : []) {
          if (!unread.delete(pointerId)) continue;
          record.run(sessionId, brainThreadId(sessionId, generation), sequence - 1, pointerId);
          had.push(pointerId);
          // What the thread gave instructions to from then on can repeat it.
          for (const { thread } of instructed.all(sessionId, at))
            record.run(sessionId, thread, 0, pointerId);
        }
    }
    if (had.length === 0) continue;
    for (const job of jobs)
      if (namesInCall(payload, job))
        for (const pointerId of had)
          record.run(sessionId, `t3_thread:${job.threadId}`, 0, pointerId);
  }
}
