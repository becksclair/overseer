import type { Database } from "bun:sqlite";
import {
  isCallersThread,
  sourcesBeforeLabels,
  type BrainTranscriptRecord,
  type BrainTranscripts,
} from "@overseer/brain-operator";
import type { Sources } from "@overseer/protocol";
import { legChanged } from "./leg-changes.ts";
import { onLegReadsWithdrawn } from "./leg-reads.ts";
import { EVENT_TASK, KEEPS_TASK_OUT } from "./main-conversation.ts";
import { OP_RESOLVE_SECRET_TOOL_NAME } from "./onepassword-secrets.ts";
import {
  brainMessageSource,
  hasSourceLabels,
  parseSources,
  recordSources,
} from "./source-labels.ts";
import { splitVoiceNote, withoutMark } from "./voice-note.ts";

type Transaction = <T>(operation: () => T) => T;

/** A brain generation's transcript, as memory capture addresses it. */
export type BrainCaptureScope = { voiceSessionId: string; threadGeneration: number };

/**
 * One committed transcript row as memory capture sees it. `capture` is the finalized text memory
 * may keep, or null for everything else, so a reader's cursor still moves past it.
 */
export type BrainCaptureRow = {
  /** Order within the generation, from 1, without gaps. */
  sequence: number;
  capture: { role: "user" | "assistant"; text: string; sources: Sources } | null;
};

/** A committed turn that memory may keep, announced once its row commits. */
export type BrainTurn = {
  voiceSessionId: string;
  threadGeneration: number;
  /** Order within the generation, from 1. */
  sequence: number;
  role: "user" | "assistant";
  text: string;
};

type Row = {
  thread_generation: number;
  sequence: number;
  kind: string;
  payload: string;
  capture_role: "user" | "assistant" | null;
  capture_text: string | null;
};

/**
 * Schema 39: the generation's pinned driver, and the brain's canonical transcript. Rows hold the
 * operator's opaque records in commit order; only rows with capture fields are finalized
 * user/assistant turns that memory may read.
 */
export function migrateBrainSchema(database: Database): void {
  const hasDriver = database
    .query<{ name: string }, []>("PRAGMA table_info(operator_thread_bindings)")
    .all()
    .some(({ name }) => name === "driver");
  // Generations from before schema 39 all ran on T3, which the default records.
  if (!hasDriver)
    database.exec(`
      ALTER TABLE operator_thread_bindings
        ADD COLUMN driver TEXT NOT NULL DEFAULT 't3' CHECK (driver IN ('t3', 'brain'));
    `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS brain_transcript_entries (
      voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
      sequence INTEGER NOT NULL CHECK (sequence > 0),
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      capture_role TEXT CHECK (capture_role IN ('user', 'assistant')),
      capture_text TEXT,
      committed_at TEXT NOT NULL,
      PRIMARY KEY (voice_session_id, thread_generation, sequence),
      CHECK ((capture_role IS NULL) = (capture_text IS NULL))
    ) STRICT;
  `);
}

/** Brain thread IDs are `${voiceSessionId}/${threadGeneration}`. */
export function brainThreadId(voiceSessionId: string, threadGeneration: number): string {
  return `${voiceSessionId}/${threadGeneration}`;
}

export function parseThreadId(threadId: string): {
  voiceSessionId: string;
  threadGeneration: number;
} {
  const slash = threadId.lastIndexOf("/");
  const threadGeneration = Number(threadId.slice(slash + 1));
  if (slash < 1 || !Number.isSafeInteger(threadGeneration) || threadGeneration < 1)
    throw new Error(`Invalid brain thread ${threadId}`);
  return { voiceSessionId: threadId.slice(0, slash), threadGeneration };
}

/**
 * What an answer of a thread that has no labels drew on: the records of the thread before the given
 * number still say it. Only an older daemon left such answers, so the last thread asked for is all
 * that is kept.
 */
function readSourcesBeforeLabels(database: Database) {
  let read: { threadId: string; through: number; sources: (before: number) => Sources } | undefined;
  return ({ voiceSessionId, threadGeneration }: BrainCaptureScope, before: number): Sources => {
    const threadId = brainThreadId(voiceSessionId, threadGeneration);
    if (read?.threadId !== threadId || before > read.through) {
      const records = database
        .query<Pick<Row, "sequence" | "kind" | "payload">, [string, number]>(`
          SELECT sequence, kind, payload FROM brain_transcript_entries
          WHERE voice_session_id = ? AND thread_generation = ? ORDER BY sequence
        `)
        .all(voiceSessionId, threadGeneration);
      const through = records.at(-1)?.sequence ?? 0;
      read = { threadId, through, sources: sourcesBeforeLabels(records) };
    }
    return read.sources(before);
  };
}

/**
 * Whether the owner has kept out of memory a task that a message belongs to, or anything of it. A
 * message from before they named their requests could belong to any task since the last Reset.
 */
const IS_KEPT_OUT = `capture_role IS NOT NULL AND EXISTS (
  SELECT 1 FROM session_events hidden INDEXED BY session_events_kept_out
  WHERE hidden.session_id = voice_session_id AND ${KEEPS_TASK_OUT("hidden")}
    AND CASE WHEN json_type(payload, '$.requests') IS NULL
      THEN ${EVENT_TASK("hidden")} IS NOT NULL AND hidden.sequence > (
        SELECT coalesce(max(context_start_sequence), 0) FROM operator_thread_bindings binding
        WHERE binding.voice_session_id = brain_transcript_entries.voice_session_id
          AND binding.thread_generation = brain_transcript_entries.thread_generation)
      ELSE ${EVENT_TASK("hidden")} IN (
        SELECT task.task_id FROM json_each(payload, '$.requests') request
        JOIN task_dispatches task
          ON task.command_id = request.value AND task.session_id = voice_session_id) END)`;

export class BrainTranscriptStore {
  readonly #database: Database;
  readonly #transaction: Transaction;
  readonly #listeners = new Set<(turn: BrainTurn) => void>();
  readonly #sourcesBeforeLabels: ReturnType<typeof readSourcesBeforeLabels>;

  constructor(database: Database, transaction: Transaction) {
    this.#database = database;
    this.#transaction = transaction;
    this.#sourcesBeforeLabels = readSourcesBeforeLabels(database);
  }

  /** The brain operator's view: entries keyed by its thread ID. */
  readonly transcripts: BrainTranscripts = {
    load: (threadId) => this.#load(threadId),
    commit: (threadId, record) => this.#commit(threadId, record),
    onCut: (listener) => onLegReadsWithdrawn(this.#database, ({ threadId }) => listener(threadId)),
  };

  /**
   * Calls `listener` with each capturable turn after its SQLite commit, in commit order. It is a
   * wake-up: rows committed while nobody listened are read with `readPage`.
   */
  onCommitted(listener: (turn: BrainTurn) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Whether this Brain thread has taken a request, or goes on from one that has. Its setup alone is
   * recorded too.
   */
  hasTurns({ voiceSessionId, threadGeneration }: BrainCaptureScope): boolean {
    return (
      this.#database
        .query<{ found: 1 }, [string, number]>(
          `SELECT 1 AS found FROM brain_transcript_entries
           WHERE voice_session_id = ? AND thread_generation = ? AND (kind = 'admission'
             OR kind = 'message' AND payload ->> '$.commandId' IS NOT NULL) LIMIT 1`,
        )
        .get(voiceSessionId, threadGeneration) !== null
    );
  }

  /** Whether this Brain thread was made for somebody who called, and not for the owner. */
  isCallers({ voiceSessionId, threadGeneration }: BrainCaptureScope): boolean {
    const first = this.#database
      .query<BrainTranscriptRecord, [string, number]>(`
        SELECT kind, payload FROM brain_transcript_entries
        WHERE voice_session_id = ? AND thread_generation = ? ORDER BY sequence LIMIT 1
      `)
      .get(voiceSessionId, threadGeneration);
    return first !== null && isCallersThread(first);
  }

  /**
   * Up to `limit` rows of one generation after `afterSequence`, in sequence order, by what the owner
   * wants kept out of memory now.
   */
  readPage(scope: BrainCaptureScope, afterSequence: number, limit: number): BrainCaptureRow[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error(`Invalid page limit ${limit}`);
    const [labels, isKeptOut] = hasSourceLabels(this.#database)
      ? [
          `(SELECT labels FROM source_labels WHERE session_id = voice_session_id
            AND source = 'brain:' || thread_generation || ':' || sequence)`,
          IS_KEPT_OUT,
        ]
      : ["NULL", "0"];
    return this.#database
      .query<
        Pick<Row, "sequence" | "capture_role" | "capture_text"> & {
          labels: string | null;
          isKeptOut: number;
        },
        [string, number, number, number]
      >(`
        SELECT sequence, capture_role, capture_text, ${labels} AS labels, ${isKeptOut} AS isKeptOut
        FROM brain_transcript_entries
        WHERE voice_session_id = ? AND thread_generation = ? AND sequence > ?
        ORDER BY sequence
        LIMIT ?
      `)
      .all(scope.voiceSessionId, scope.threadGeneration, afterSequence, limit)
      .map(({ sequence, capture_role: role, capture_text: text, ...row }) => {
        if (role === null || text === null || row.isKeptOut) return { sequence, capture: null };
        const recorded = parseSources(row.labels);
        const sources =
          recorded !== "unknown"
            ? recorded
            : role === "user"
              ? []
              : this.#sourcesBeforeLabels(scope, sequence);
        return { sequence, capture: { role, text, sources } };
      });
  }

  #load(threadId: string): BrainTranscriptRecord[] {
    const { voiceSessionId, threadGeneration } = parseThreadId(threadId);
    return this.#database
      .query<Pick<Row, "kind" | "payload">, [string, number]>(`
        SELECT kind, payload FROM brain_transcript_entries
        WHERE voice_session_id = ? AND thread_generation = ?
        ORDER BY sequence
      `)
      .all(voiceSessionId, threadGeneration);
  }

  #commit(threadId: string, record: BrainTranscriptRecord): void {
    const { voiceSessionId, threadGeneration } = parseThreadId(threadId);
    const sources = record.capture?.sources ?? [];
    // What was left for the voice is no part of what was said here. The record keeps it.
    const reply =
      record.capture?.role === "assistant" &&
      splitVoiceNote(record.capture.text, voiceSessionId).text;
    const said = record.capture && {
      ...record.capture,
      text: reply === false ? record.capture.text : withoutMark(reply),
    };
    // Without its label, memory would take what someone else said for the assistant's own knowledge.
    const capture =
      (sources.length > 0 && !hasSourceLabels(this.#database)) || !said?.text ? undefined : said;
    const sequence = this.#transaction(() => {
      const next =
        (this.#database
          .query<{ last: number | null }, [string, number]>(`
            SELECT MAX(sequence) AS last FROM brain_transcript_entries
            WHERE voice_session_id = ? AND thread_generation = ?
          `)
          .get(voiceSessionId, threadGeneration)?.last ?? 0) + 1;
      // A deleted session fails its foreign key, so nothing is recorded for it.
      this.#database
        .query(`
          INSERT INTO brain_transcript_entries (
            voice_session_id, thread_generation, sequence, kind, payload, capture_role,
            capture_text, committed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          voiceSessionId,
          threadGeneration,
          next,
          record.kind,
          record.payload,
          capture?.role ?? null,
          capture?.text ?? null,
          new Date().toISOString(),
        );
      if (capture)
        recordSources(
          this.#database,
          voiceSessionId,
          brainMessageSource(threadGeneration, next),
          sources,
        );
      // Other devices may see less of the leg from here on, also if no event follows.
      if (record.payload.includes(OP_RESOLVE_SECRET_TOOL_NAME))
        legChanged(this.#database, voiceSessionId, "rules");
      return next;
    });
    if (capture === undefined) return;
    const turn: BrainTurn = {
      voiceSessionId,
      threadGeneration,
      sequence,
      role: capture.role,
      text: capture.text,
    };
    for (const listener of this.#listeners) {
      try {
        listener(turn);
      } catch {
        // A consumer's failure must not undo or fail a committed turn; it re-reads with readPage.
      }
    }
  }
}
