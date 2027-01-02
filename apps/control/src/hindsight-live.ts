import type { Database } from "bun:sqlite";
import { areNamed, eventEnvelopeSchema, joinSources, voiceTurnLeg } from "@overseer/protocol";
import { createCallLimits, legLimit, type CallLimit } from "./call-limits.ts";
import type {
  HindsightReceipts,
  HindsightRetainRequest,
  HindsightScope,
} from "./hindsight-receipts.ts";
import { tableExists } from "./main-conversation.ts";
import { isMemorable, type MemorableTurn, type Turn } from "./private-memory.ts";
import { hasSourceLabels, parseSources } from "./source-labels.ts";

const POSITIONS = "hindsight_speech_positions";

/** Speech is saved from here on. What was said before the update is not. */
export function migrateHindsightLive(database: Database) {
  database.exec(`
    DROP TRIGGER IF EXISTS hindsight_live_revoke;
    DROP TRIGGER IF EXISTS hindsight_live_reset;
    DROP TABLE IF EXISTS hindsight_live_queue;
    -- The last event up to which the words of each speaker are saved. The assistant's follow the
    -- owner's, so between the two records of a stretch the owner's position marks its end.
    CREATE TABLE IF NOT EXISTS ${POSITIONS} (
      session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
      user_through INTEGER NOT NULL,
      assistant_through INTEGER NOT NULL CHECK (assistant_through <= user_through)
    ) STRICT;
  `);
  const hasEpoch = database
    .query("SELECT 1 FROM pragma_table_info('hindsight_capture_policy') WHERE name = 'epoch'")
    .get();
  if (hasEpoch) database.exec("ALTER TABLE hindsight_capture_policy DROP COLUMN epoch");
  skipSpeech(database);
  createCallLimits(database);
}

/** Passes everything said so far without saving it, in one session or in all. */
export function skipSpeech(database: Database, sessionId: string | null = null) {
  if (!tableExists(database, POSITIONS)) return;
  database
    .query(`
      INSERT INTO ${POSITIONS}
      SELECT session_id, last_event_sequence, last_event_sequence FROM sessions
      WHERE ?1 IS NULL OR session_id = ?1
      ON CONFLICT DO UPDATE SET user_through = excluded.user_through,
        assistant_through = excluded.assistant_through
    `)
    .run(sessionId);
}

/** Goes back to what was said since a time, in a session whose speech was saved before. */
export function resumeSpeech(database: Database, sessionId: string, at: string) {
  if (!tableExists(database, "hindsight_speech_turns")) return;
  database
    .query(`
      WITH said AS (
        SELECT ifnull(max(sequence), 0) AS through FROM session_events
        WHERE session_id = ?1 AND created_at < ?2)
      UPDATE ${POSITIONS} SET user_through = min(user_through, said.through),
        assistant_through = min(assistant_through, said.through)
      FROM said WHERE session_id = ?1 AND EXISTS (
        SELECT 1 FROM hindsight_speech_turns JOIN hindsight_retain_receipts USING (request_id)
        WHERE session_id = ?1)
    `)
    .run(sessionId, at);
}

/**
 * The call that a session is on. While `isSettled` is false, some of its turns can still turn out to
 * be about the screen or not.
 */
export type OpenCall = { providerSessionId: string; isSettled: boolean };

/**
 * A stretch ends before either speaker has said more than this. One document holds 2,700 bytes, and
 * its envelope with a line that names a few sources takes about 1,100.
 */
const STRETCH_BYTES = 1_500;

/** Names a record of a call by who said it and the event that its stretch begins after. */
export const speechId = (role: Turn["role"], from: number) => `voice:${role}:${from}`;

type Position = { user: number; assistant: number };
export type SpeechTurn = {
  eventId: string;
  sequence: number;
  leg: string;
  role: Turn["role"];
  bytes: number;
  occurredAt: string;
  text: string;
  kept?: MemorableTurn & { occurredAt: string };
  reason?: string;
};
/** What one speaker said in a stretch of a call. */
export type Speech = MemorableTurn & {
  /** The same after a restart, and different for every record. */
  id: string;
  occurredAt: string;
  /** Where the session stands once this is saved. */
  position: Position;
  sequences: number[];
};

/** Whether a turn starts another stretch. The first turn always fits, even if split for storage. */
export function stretchBoundary() {
  let leg: string | undefined;
  let bytes = { user: 0, assistant: 0 };
  return (turn: SpeechTurn) => {
    const { role, kept } = turn;
    const next =
      leg !== undefined &&
      (leg !== turn.leg || (!!kept && bytes[role] + turn.bytes > STRETCH_BYTES));
    if (next) bytes = { user: 0, assistant: 0 };
    leg = turn.leg;
    if (kept) bytes[role] += turn.bytes;
    return next;
  };
}

export function speechRecord(turns: SpeechTurn[], role: Turn["role"]) {
  const said = turns.filter((turn) => turn.kept?.role === role);
  const sources = joinSources(said.map(({ kept }) => kept!.sources));
  if (!said.length || !areNamed(sources)) return;
  return {
    role,
    text: said.map(({ text }) => text).join("\n"),
    sources,
    occurredAt: said[0]!.occurredAt,
    sequences: said.map(({ sequence }) => sequence),
  };
}

/**
 * Saves what was said on calls, from the committed turns of the ledger. Each turn is judged by what
 * the ledger says when its stretch is read, which happens again right before it is sent.
 */
export class HindsightSpeech {
  readonly #isReady: boolean;

  constructor(readonly receipts: HindsightReceipts) {
    // A ledger whose move to the main conversation failed has no labels either.
    this.#isReady = tableExists(receipts.database, POSITIONS);
  }

  get database() {
    return this.receipts.database;
  }

  /** The conversations with speech that is not saved yet. It is saved with the thread for work. */
  pending(sessionId: string | null = null): HindsightScope[] {
    if (!this.#isReady) return [];
    return this.receipts.database
      .query<HindsightScope, [string | null]>(`
        SELECT b.voice_session_id AS sessionId, b.thread_generation AS threadGeneration
        FROM operator_thread_bindings b LEFT JOIN ${POSITIONS} p ON p.session_id = b.voice_session_id
        WHERE b.lane = 'work' AND b.status = 'active' AND (?1 IS NULL OR b.voice_session_id = ?1) AND EXISTS (
          SELECT 1 FROM session_events INDEXED BY session_events_type
          WHERE session_id = b.voice_session_id
            AND event_type IN ('UserTurnFinal', 'AssistantTurnFinal')
            AND sequence > max(COALESCE(p.assistant_through, 0), COALESCE(b.context_start_sequence, 0))
            AND event_id >= 'voice:' AND event_id < 'voice;')
      `)
      .all(sessionId);
  }

  /** The next record to save, if a stretch is complete. */
  next({ sessionId, threadGeneration }: HindsightScope, open?: OpenCall): Speech | undefined {
    if (!this.#isReady || open?.isSettled === false) return;
    const start = this.receipts.database
      .query<Position & { reset: number }, [string, number]>(`
        SELECT COALESCE(b.context_start_sequence, 0) AS reset,
               COALESCE(p.user_through, 0) AS user, COALESCE(p.assistant_through, 0) AS assistant
        FROM operator_thread_bindings b LEFT JOIN ${POSITIONS} p ON p.session_id = b.voice_session_id
        WHERE b.voice_session_id = ? AND b.thread_generation = ? AND b.lane = 'work'
          AND b.status = 'active'
      `)
      .get(sessionId, threadGeneration);
    if (!start) return;

    const { reset } = start;
    let user = Math.max(start.user, reset);
    let assistant = Math.max(start.assistant, reset);
    for (;;) {
      const role = user > assistant ? "assistant" : "user";
      const from = assistant;
      const through = role === "assistant" ? user : this.#stretchEnd(sessionId, from, open);
      if (through === undefined) return;
      if (role === "assistant") assistant = through;
      else user = through;

      const record = speechRecord([...this.turns(sessionId, from, through)], role);
      if (record) return { ...record, id: speechId(role, from), position: { user, assistant } };
    }
  }

  /** Counts a record as saved, in one commit with its receipt, unless anything about it changed. */
  reserve(request: HindsightRetainRequest, speech: Speech, open?: OpenCall): boolean {
    const { database } = this.receipts;
    return database
      .transaction(() => {
        if (!Bun.deepEquals(this.next(request.scope, open), speech)) return false;
        if (!this.receipts.reserve(request)) throw new Error("Speech already has a retain receipt");
        // A later withdrawal can make it impossible to reconstruct membership from the digest.
        database.exec(`
          CREATE TABLE IF NOT EXISTS hindsight_speech_turns (
            request_id TEXT PRIMARY KEY REFERENCES hindsight_retain_receipts(request_id) ON DELETE CASCADE,
            sequences TEXT NOT NULL
          ) STRICT
        `);
        database
          .query("INSERT INTO hindsight_speech_turns VALUES (?, ?)")
          .run(request.id, JSON.stringify(speech.sequences));
        const { user, assistant } = speech.position;
        database
          .query(`
            INSERT INTO ${POSITIONS} VALUES (?, ?, ?)
            ON CONFLICT DO UPDATE SET user_through = excluded.user_through,
              assistant_through = excluded.assistant_through
          `)
          .run(request.scope.sessionId, user, assistant);
        return true;
      })
      .immediate();
  }

  savedSequences(requestId: string): number[] | undefined {
    if (!tableExists(this.database, "hindsight_speech_turns")) return;
    const saved = this.database
      .query<{ sequences: string }, [string]>(
        "SELECT sequences FROM hindsight_speech_turns WHERE request_id = ?",
      )
      .get(requestId);
    if (saved) return JSON.parse(saved.sequences);
  }

  /** The last event of the stretch that begins after `from`, or undefined while it can still grow. */
  #stretchEnd(sessionId: string, from: number, open?: OpenCall) {
    const next = stretchBoundary();
    let first: string | undefined;
    let end: number | undefined;
    for (const turn of this.turns(sessionId, from, Infinity)) {
      if (next(turn)) return end;
      first ??= turn.leg;
      end = turn.sequence;
    }
    return open?.providerSessionId === first ? undefined : end;
  }

  /**
   * The turns that a stretch saved earlier can have had. The length of what was taken back since no
   * longer counts, so it can seem to go on for longer than it did. `isSure` says that a turn was in
   * it even if all of that counted.
   */
  *savedStretch(sessionId: string, from: number) {
    const kept = { user: 0, assistant: 0 };
    const all = { user: 0, assistant: 0 };
    let first: string | undefined;
    let isSure = true;
    for (const turn of this.turns(sessionId, from, Infinity)) {
      const { sequence, leg, role, bytes } = turn;
      const isLater = first !== undefined;
      first ??= leg;
      if (turn.kept) kept[role] += bytes;
      all[role] += bytes;
      if (leg !== first || (isLater && turn.kept && kept[role] > STRETCH_BYTES)) return;
      if (isLater && all[role] > STRETCH_BYTES) isSure = false;
      yield { sequence, isSure, role, text: turn.text, kept: !!turn.kept };
    }
  }

  /** How far the speech of a session was saved, for each speaker. */
  position(sessionId: string) {
    if (!this.#isReady) return;
    return (
      this.receipts.database
        .query<Position, [string]>(`
          SELECT user_through AS user, assistant_through AS assistant FROM ${POSITIONS}
          WHERE session_id = ?
        `)
        .get(sessionId) ?? undefined
    );
  }

  /** The spoken turns of a session, each with what memory may keep of it now. */
  *turns(sessionId: string, from: number, through: number): Generator<SpeechTurn> {
    const { database } = this.receipts;
    const labels = hasSourceLabels(database)
      ? `(SELECT labels FROM source_labels
          WHERE session_id = session_events.session_id AND source = event_id)`
      : "NULL";
    const rows = database
      .query<
        { sequence: number; envelope: string; labels: string | null },
        [string, number, number]
      >(`
        SELECT sequence, envelope_json AS envelope, ${labels} AS labels FROM session_events
        WHERE session_id = ? AND sequence > ? AND sequence <= ?
          AND event_type IN ('UserTurnFinal', 'AssistantTurnFinal')
          AND event_id >= 'voice:' AND event_id < 'voice;'
        ORDER BY sequence
      `)
      .iterate(sessionId, from, Math.min(through, Number.MAX_SAFE_INTEGER));
    const limits = new Map<string, CallLimit>();
    for (const row of rows) {
      const event = eventEnvelopeSchema.safeParse(JSON.parse(row.envelope)).data;
      if (event?.type !== "UserTurnFinal" && event?.type !== "AssistantTurnFinal") continue;
      const leg = voiceTurnLeg(event.eventId);
      if (leg === undefined) continue;
      if (!limits.has(leg)) limits.set(leg, legLimit(database, sessionId, leg));

      const isUser = event.type === "UserTurnFinal";
      const turn: Turn & { occurredAt: string } = {
        role: isUser ? "user" : "assistant",
        text: event.payload.text,
        // Whatever the call holds, the owner's words are their own.
        sources: isUser ? [] : parseSources(row.labels),
        occurredAt: event.createdAt,
      };
      let reason: string | undefined;
      if (event.source !== "openai") reason = "source";
      else if (event.ingestionPolicy !== "eligible") reason = "excluded";
      else if (event.taskId) reason = "task";
      else if (event.type === "AssistantTurnFinal" && event.payload.displayed) reason = "displayed";
      else if (row.sequence > limits.get(leg)![turn.role]) reason = "callLimit";
      else if (!areNamed(turn.sources)) reason = turn.sources;
      const kept = !reason && isMemorable(turn) ? turn : undefined;
      yield {
        eventId: event.eventId,
        sequence: row.sequence,
        leg,
        role: turn.role,
        bytes: Buffer.byteLength(turn.text) + 1,
        text: turn.text,
        occurredAt: turn.occurredAt,
        kept,
        reason: kept ? undefined : (reason ?? "text"),
      };
    }
  }
}
