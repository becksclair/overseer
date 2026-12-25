import type { Database } from "bun:sqlite";
import { areNamed, eventEnvelopeSchema, joinSources, voiceTurnLeg } from "@overseer/protocol";
import type {
  HindsightReceipts,
  HindsightRetainRequest,
  HindsightScope,
} from "./hindsight-receipts.ts";
import { tableExists } from "./main-conversation.ts";
import { isMemorable, type MemorableTurn, type Turn } from "./private-memory.ts";
import { hasSourceLabels, parseSources } from "./source-labels.ts";
import { UsageStore } from "./usage-store.ts";

const POSITIONS = "hindsight_speech_positions";
const LIMITS = "hindsight_call_limits";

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
    -- What memory may still keep of a call until it is hung up. Every connection that takes over
    -- finds here what the ones before it knew.
    CREATE TABLE IF NOT EXISTS ${LIMITS} (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      -- The connection on which it came up. It holds for the whole call.
      provider_session_id TEXT NOT NULL,
      -- The last event before it did.
      after_sequence INTEGER NOT NULL,
      -- The owner's words, or nothing. While it is undecided whether a turn was about the screen,
      -- the row stands for the owner's words, and an ordinary verdict removes it.
      keeps TEXT NOT NULL CHECK (keeps IN ('undecided', 'owner', 'nothing')),
      PRIMARY KEY (session_id, provider_session_id)
    ) STRICT;
  `);
  const hasEpoch = database
    .query("SELECT 1 FROM pragma_table_info('hindsight_capture_policy') WHERE name = 'epoch'")
    .get();
  if (hasEpoch) database.exec("ALTER TABLE hindsight_capture_policy DROP COLUMN epoch");
  skipSpeech(database);
  // Nothing says what the calls from before the update have seen, and one of them may go on.
  database.exec(`
    INSERT OR IGNORE INTO ${LIMITS}
    SELECT s.session_id, u.provider_session_id, s.last_event_sequence,
      CASE WHEN EXISTS (
        SELECT 1 FROM operator_thread_bindings b
        WHERE b.voice_session_id = s.session_id AND b.status = 'active'
          AND b.thread_generation > 1 AND b.created_at >= u.first_seen_at
      ) THEN 'nothing' ELSE 'owner' END
    FROM voice_call_usage u JOIN sessions s ON s.session_id = u.voice_session_id
  `);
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

/** A Reset: a call that goes on still knows what was cleared, so memory keeps nothing more of it. */
export function keepCallsOut(database: Database, sessionId: string) {
  if (!tableExists(database, LIMITS)) return;
  database
    .query(`
      INSERT INTO ${LIMITS}
      SELECT s.session_id, u.provider_session_id, s.last_event_sequence, 'nothing'
      FROM voice_call_usage u JOIN sessions s ON s.session_id = u.voice_session_id
      WHERE s.session_id = ?
      ON CONFLICT DO UPDATE SET keeps = excluded.keeps
    `)
    .run(sessionId);
}

/**
 * The call holds something without a name, so memory keeps only the owner's words from here on. It
 * is `undecided` while nobody knows whether a turn was about the screen.
 */
export function keepRepliesOut(
  database: Database,
  sessionId: string,
  providerSessionId: string,
  keeps: "undecided" | "owner" = "owner",
) {
  if (!tableExists(database, LIMITS)) return;
  database
    .query(`
      INSERT INTO ${LIMITS}
      SELECT session_id, ?, last_event_sequence, ? FROM sessions WHERE session_id = ?
      ON CONFLICT DO UPDATE SET keeps = excluded.keeps WHERE keeps = 'undecided'
    `)
    .run(providerSessionId, keeps, sessionId);
}

/** Every turn of the connection is decided. One that was about the screen has left its limit. */
export function settleReplies(database: Database, sessionId: string, providerSessionId: string) {
  if (!tableExists(database, LIMITS)) return;
  database
    .query(`
      DELETE FROM ${LIMITS}
      WHERE session_id = ? AND provider_session_id = ? AND keeps = 'undecided'
    `)
    .run(sessionId, providerSessionId);
}

type CallLimit = { leg: string; after: number; keeps: "undecided" | "owner" | "nothing" };

/** What came up on any connection of a call. One from before logical calls has only itself. */
export function callLimits(database: Database, sessionId: string, callId: string): CallLimit[] {
  if (!tableExists(database, LIMITS)) return [];
  return database
    .query<CallLimit, [string, string]>(`
      SELECT l.provider_session_id AS leg, l.after_sequence AS after, l.keeps
      FROM ${LIMITS} l LEFT JOIN voice_call_usage u
        ON u.voice_session_id = l.session_id AND u.provider_session_id = l.provider_session_id
      WHERE l.session_id = ? AND COALESCE(u.logical_call_id, l.provider_session_id) = ?
    `)
    .all(sessionId, callId);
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

type Position = { user: number; assistant: number };
/** What one speaker said in a stretch of a call. */
export type Speech = MemorableTurn & {
  /** The same after a restart, and different for every record. */
  id: string;
  occurredAt: string;
  /** Where the session stands once this is saved. */
  position: Position;
};

/**
 * Saves what was said on calls, from the committed turns of the ledger. Each turn is judged by what
 * the ledger says when its stretch is read, which happens again right before it is sent.
 */
export class HindsightSpeech {
  readonly #isReady: boolean;

  constructor(private readonly receipts: HindsightReceipts) {
    // A ledger whose move to the main conversation failed has no labels either.
    this.#isReady = tableExists(receipts.database, POSITIONS);
  }

  /** The conversations with speech that is not saved yet. */
  pending(sessionId: string | null = null): HindsightScope[] {
    if (!this.#isReady) return [];
    return this.receipts.database
      .query<HindsightScope, [string | null]>(`
        SELECT b.voice_session_id AS sessionId, b.thread_generation AS threadGeneration
        FROM operator_thread_bindings b LEFT JOIN ${POSITIONS} p ON p.session_id = b.voice_session_id
        WHERE b.status = 'active' AND (?1 IS NULL OR b.voice_session_id = ?1) AND EXISTS (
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
        WHERE b.voice_session_id = ? AND b.thread_generation = ? AND b.status = 'active'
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

      const said = [...this.#turns(sessionId, from, through)].flatMap(({ kept }) =>
        kept?.role === role ? kept : [],
      );
      const sources = joinSources(said.map((turn) => turn.sources));
      if (said.length > 0 && areNamed(sources))
        return {
          id: `voice:${role}:${from}`,
          role,
          text: said.map(({ text }) => text).join("\n"),
          sources,
          occurredAt: said[0]!.occurredAt,
          position: { user, assistant },
        };
    }
  }

  /** Counts a record as saved, in one commit with its receipt, unless anything about it changed. */
  reserve(request: HindsightRetainRequest, speech: Speech, open?: OpenCall): boolean {
    const { database } = this.receipts;
    return database
      .transaction(() => {
        if (!Bun.deepEquals(this.next(request.scope, open), speech)) return false;
        if (!this.receipts.reserve(request)) throw new Error("Speech already has a retain receipt");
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

  /** The last event of the stretch that begins after `from`, or undefined while it can still grow. */
  #stretchEnd(sessionId: string, from: number, open?: OpenCall) {
    const bytes = { user: 0, assistant: 0 };
    let first: string | undefined;
    let end: number | undefined;
    for (const { sequence, leg, kept } of this.#turns(sessionId, from, Infinity)) {
      first ??= leg;
      if (leg !== first) return end;
      if (kept) {
        bytes[kept.role] += Buffer.byteLength(kept.text) + 1;
        if (end !== undefined && bytes[kept.role] > STRETCH_BYTES) return end;
      }
      end = sequence;
    }
    return open?.providerSessionId === first ? undefined : end;
  }

  /** The spoken turns of a session, each with what memory may keep of it now. */
  *#turns(sessionId: string, from: number, through: number) {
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
    const usage = new UsageStore(database);
    const limits = new Map<string, CallLimit[]>();
    for (const row of rows) {
      const event = eventEnvelopeSchema.safeParse(JSON.parse(row.envelope)).data;
      if (event?.type !== "UserTurnFinal" && event?.type !== "AssistantTurnFinal") continue;
      const leg = voiceTurnLeg(event.eventId);
      if (leg === undefined) continue;
      if (!limits.has(leg))
        limits.set(
          leg,
          callLimits(database, sessionId, usage.logicalCallForLeg(sessionId, leg) ?? leg),
        );

      const isUser = event.type === "UserTurnFinal";
      const turn: Turn & { occurredAt: string } = {
        role: isUser ? "user" : "assistant",
        text: event.payload.text,
        // Whatever the call holds, the owner's words are their own.
        sources: isUser ? [] : parseSources(row.labels),
        occurredAt: event.createdAt,
      };
      const mayKeep =
        event.source === "openai" &&
        event.ingestionPolicy === "eligible" &&
        !event.taskId &&
        !(event.type === "AssistantTurnFinal" && event.payload.displayed) &&
        // Replies on the connection where it came up have a label of their own that says so, unless
        // the daemon stopped before it was decided.
        !limits
          .get(leg)!
          .some(
            (limit) =>
              limit.keeps === "nothing" ||
              (!isUser &&
                (limit.leg !== leg || limit.keeps === "undecided") &&
                limit.after < row.sequence),
          );
      yield { sequence: row.sequence, leg, kept: mayKeep && isMemorable(turn) ? turn : undefined };
    }
  }
}
