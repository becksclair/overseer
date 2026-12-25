import type { Database } from "bun:sqlite";
import { brainThreadId } from "./brain-transcript-store.ts";
import { withdrawPointer } from "./leg-reads.ts";

type Recap = { pointerId: string; sessionId: string };

/**
 * Schema 88. Takes back what threads have of recaps that are kept out now, and so closed to every
 * session. A session's own reads were not recorded before, so its Brain thread is searched for where
 * it first had each recap, by the ID of its pointer. Belongs in a transaction.
 */
export function withdrawKeptOutRecaps(database: Database): void {
  const recaps = database
    .query<Recap, []>(`
      SELECT pointer_id AS pointerId, parent_session_id AS sessionId FROM context_pointers
      WHERE kind IN ('episode', 'live_fork') AND sources IS '"kept-out"'
    `)
    .all();
  const bySession = new Map<string, Set<string>>();
  for (const { sessionId, pointerId } of recaps)
    bySession.set(sessionId, (bySession.get(sessionId) ?? new Set()).add(pointerId));
  for (const [sessionId, pointerIds] of bySession) recordOwnReads(database, sessionId, pointerIds);
  for (const { pointerId } of recaps) withdrawPointer(database, pointerId);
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

type Job = { jobId: string; threadId: string };

/** Whether a record is a tool call of the thread that names the job, as to send it more. */
function namesInCall(payload: string, { jobId, threadId }: Job): boolean {
  if (!payload.includes(jobId) && !payload.includes(threadId)) return false;
  const { message } = JSON.parse(payload) as {
    message?: { role: string; content: { type: string; arguments?: unknown }[] };
  };
  return (
    message?.role === "assistant" &&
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
    for (const [pointerId] of payload.matchAll(/ptr_[\w-]+/g))
      if (unread.delete(pointerId)) {
        record.run(sessionId, brainThreadId(sessionId, generation), sequence - 1, pointerId);
        had.push(pointerId);
        // What the thread gave instructions to from then on can repeat it.
        for (const { thread } of instructed.all(sessionId, at))
          record.run(sessionId, thread, 0, pointerId);
      }
    if (had.length === 0) continue;
    for (const job of jobs)
      if (namesInCall(payload, job))
        for (const pointerId of had)
          record.run(sessionId, `t3_thread:${job.threadId}`, 0, pointerId);
  }
}
