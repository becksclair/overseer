import type { Database } from "bun:sqlite";
import type { BrainOperatorManager, BrainTranscriptRecord } from "@overseer/brain-operator";
import type { OperatorLane } from "@overseer/operator-contract";
import { brainThreadId } from "./brain-transcript-store.ts";
import { CALENDAR_STOPPED } from "./call-calendars.ts";
import { hasLegReads } from "./leg-reads.ts";
import { tableExists } from "./main-conversation.ts";
import { knownFromHistory } from "./said-elsewhere.ts";
import { REPLY_IS_FOR_VOICE, splitVoiceNote, voiceNoteTag } from "./voice-note.ts";
import { WorkerResultStore } from "./worker-results.ts";

/** What a thread begins with to go on from these records of another one. */
export type ContinueRecords = (
  records: readonly BrainTranscriptRecord[],
  threadId: string,
) => ReturnType<BrainOperatorManager["continuedRecords"]>;

type Generations = { sessionId: string; from: number; to: number };

/**
 * Writes the first records of a generation that goes on from the history of another one, and what
 * it has read of other sessions by that. It belongs in the transaction that begins the generation.
 * What the other one has open stays with it.
 */
export function writeHistory(
  database: Database,
  { sessionId, from, to }: Generations,
  continueRecords: ContinueRecords,
): void {
  const old = database
    .query<BrainTranscriptRecord, [string, number]>(`
      SELECT kind, payload FROM brain_transcript_entries
      WHERE voice_session_id = ? AND thread_generation = ? ORDER BY sequence
    `)
    .all(sessionId, from);
  const threadId = brainThreadId(sessionId, to);
  const { records, placeOf } = continueRecords(old, threadId);
  const now = new Date().toISOString();
  const write = database.query(`
    INSERT INTO brain_transcript_entries (
      voice_session_id, thread_generation, sequence, kind, payload, committed_at
    ) VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const [index, { kind, payload }] of records.entries())
    write.run(sessionId, to, index + 1, kind, payload, now);

  if (!records.length || !hasLegReads(database)) return;
  const reads = database
    .query<{ after: number }, [string]>(
      "SELECT DISTINCT after_sequence AS after FROM leg_reads WHERE thread_id = ?",
    )
    .all(brainThreadId(sessionId, from));
  const copy = database.query(`
    INSERT INTO leg_reads
    SELECT session_id, ?, ?, source_session_id, pointer_id, uncertain FROM leg_reads
    WHERE thread_id = ? AND after_sequence = ?
  `);
  for (const { after } of reads)
    copy.run(threadId, placeOf(after), brainThreadId(sessionId, from), after);
}

type Copied = {
  message?: {
    role: string;
    content: string | { type: string; text?: string }[];
    timestamp: number;
  };
  removed?: object;
  isCarried?: true;
};

/**
 * A record of the work as the first thread of the chat has it. No voice reads what the chat answers,
 * so what the work was told of the voice goes. A note that the work left is no part of its reply to
 * the owner, and the daemon says that it was left, because they may have read it when the call was
 * over.
 */
function withoutVoiceNotes(record: BrainTranscriptRecord, sessionId: string) {
  const tag = `<${voiceNoteTag(sessionId)}>`;
  const isForVoice = (text: string) => text.includes(tag) || text.includes(REPLY_IS_FOR_VOICE);
  if (record.kind !== "message" || !isForVoice(record.payload)) return [record];
  const payload = JSON.parse(record.payload) as Copied;
  const { message } = payload;
  if (!message || typeof message.content === "string") return [record];
  const written = (copy: Copied) => ({ ...record, payload: JSON.stringify(copy) });

  if (message.role === "user") {
    // The first part is the owner's own words. The device context has a paragraph for each matter.
    // Any other part is data, which can quote the tag and is told of as a whole.
    const content = message.content.map((part, index) =>
      index && part.text?.startsWith("Device context: ")
        ? {
            ...part,
            text: part.text
              .split("\n\n")
              .flatMap((of) => {
                if (!isForVoice(of)) return [of];
                // Up to v17.13.3 this warning stood in one paragraph with the instruction.
                return of.startsWith(CALENDAR_STOPPED) ? [CALENDAR_STOPPED] : [];
              })
              .join("\n\n"),
          }
        : part,
    );
    return [written({ ...payload, message: { ...message, content } })];
  }

  const reply = message.content.map(({ text = "" }) => text).join("");
  const { text, forVoice } = splitVoiceNote(reply, sessionId);
  const { timestamp } = message;
  const parts: Copied[] = [];
  if (text) parts.push({ message: { ...message, content: [{ type: "text", text }] } });
  if (forVoice) {
    const note = `[System update: This note is from the daemon, not from the owner. This was left to the voice assistant of the call, and was no part of the reply to the owner: ${JSON.stringify(forVoice)}. Whether the call dealt with it is not known here.]`;
    const content = [{ type: "text", text: note }];
    parts.push({ message: { role: "user", content, timestamp }, isCarried: true });
  }
  // The tools that the reply called are named once, after all of it.
  const last = parts.pop() ?? { message: undefined, removed: {} };
  return [
    ...parts.map((part) => written({ ...payload, ...part, removed: payload.removed && {} })),
    written({ ...last, ...payload, message: last.message }),
  ];
}

/**
 * Lets the first thread of the chat begin with the history of the work, which goes on beside it. The
 * chat also knows what the work was told of its helpers. All that is open stays with the work, and
 * the session keeps its one plan. Done once, however often the thread is then created.
 */
export function shareHistory(
  database: Database,
  generations: Generations,
  continueRecords: ContinueRecords,
): void {
  const { sessionId, from, to } = generations;
  const isWritten = database
    .query(
      "SELECT 1 FROM brain_transcript_entries WHERE voice_session_id = ? AND thread_generation = ?",
    )
    .get(sessionId, to);
  if (isWritten) return;
  writeHistory(database, generations, (old, threadId) => {
    const { records, placeOf } = continueRecords(old, threadId);
    const [first, ...others] = records;
    if (!first) return { records, placeOf };
    const payload = JSON.parse(first.payload);
    const known = { [threadId]: knownFromHistory(database, { sessionId, lane: "chat" }) };
    Object.assign(payload, { toldBefore: { ...payload.toldBefore, ...known } });
    const copied = [{ ...first, payload: JSON.stringify(payload) }];
    /** How many records there are with each of the old ones and all before it. */
    const through = [0, 1];
    for (const record of others) through.push(copied.push(...withoutVoiceNotes(record, sessionId)));
    return { records: copied, placeOf: (count) => through[placeOf(count)]! };
  });
  if (tableExists(database, "brain_worker_runs"))
    new WorkerResultStore(database).shareTold(sessionId, from);
}

/**
 * Why a thread has to stay the current one for now: something still acts in its name. Every phone
 * errand of the session holds the work, and only its own ones hold the chat.
 */
export function whatHoldsThread(
  database: Database,
  sessionId: string,
  generation: number,
  lane: OperatorLane = "work",
): string | undefined {
  if (
    tableExists(database, "brain_subagents") &&
    database
      .query(`
        SELECT 1 FROM brain_subagents
        WHERE voice_session_id = ? AND thread_generation = ? AND status = 'running' LIMIT 1
      `)
      .get(sessionId, generation)
  )
    return "while a background worker is still at it";
  if (
    tableExists(database, "phone_errands") &&
    database
      .query(`
        SELECT 1 FROM phone_errands
        WHERE originating_session_id = ?1 AND state IN ('pending_dial', 'dialing', 'active')
          AND (?2 = 'work' OR brief_json ->> '$.originatingGeneration' = ?3) LIMIT 1
      `)
      .get(sessionId, lane, generation)
  )
    return "while a phone call is being made for the owner";
}

/** What names the thread that it belongs to, with the column for the session. */
const OPEN_WORK = {
  approved_cards: "voice_session_id",
  brain_subagents: "voice_session_id",
  brain_worker_runs: "voice_session_id",
  coding_worker_jobs: "session_id",
  session_plans: "voice_session_id",
};

/** A result for the next call that a client was given, and has not said that it got. */
const UNACKNOWLEDGED = "kind = 'late_outcome' AND acknowledged_at IS NULL";

/**
 * Gives a generation what the one that it takes the place of had open: the plan, the workers with
 * what she was told of them, coding jobs, answered cards, phone errands and reminders, and the
 * results that the next call is still to be given.
 */
export function moveOpenWork(
  database: Database,
  { sessionId, from, to, contextEpoch }: Generations & { contextEpoch: number },
): void {
  for (const [table, session] of Object.entries(OPEN_WORK))
    if (tableExists(database, table))
      database
        .query(
          `UPDATE ${table} SET thread_generation = ? WHERE ${session} = ? AND thread_generation = ?`,
        )
        .run(to, sessionId, from);
  if (tableExists(database, "phone_errands"))
    database
      .query(`
        UPDATE phone_errands SET brief_json = json_set(brief_json, '$.originatingGeneration', ?)
        WHERE originating_session_id = ? AND brief_json ->> '$.originatingGeneration' = ?
      `)
      .run(to, sessionId, from);
  // One that waits for an answer keeps its place, so that no answer meant for it counts any more.
  if (tableExists(database, "daemon_reminder_creates"))
    database
      .query(`
        UPDATE daemon_reminder_creates SET scope_key = json_set(scope_key, '$[3]', ?)
        WHERE session_id = ? AND status = 'created' AND scope_key ->> '$[3]' = ?
      `)
      .run(to, sessionId, from);
  const late = { late_outcome_candidates: "state = 'hidden'", client_deliveries: UNACKNOWLEDGED };
  for (const [table, isOpen] of Object.entries(late))
    database
      .query(`
        UPDATE ${table} SET thread_generation = ?, context_epoch = ?
        WHERE session_id = ? AND thread_generation = ? AND ${isOpen}
      `)
      .run(to, contextEpoch, sessionId, from);
}
