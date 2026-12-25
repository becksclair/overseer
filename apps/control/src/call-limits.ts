import type { Database } from "bun:sqlite";
import { voiceTurnLeg } from "@overseer/protocol";

const LIMITS = "hindsight_call_limits";

/**
 * From where on memory keeps less of a call. Nothing else says so: whoever reads a reply compares
 * its place in the session with these rows.
 */
export function createCallLimits(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${LIMITS} (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      -- The connection on which it came up. It holds for the whole call.
      provider_session_id TEXT NOT NULL,
      -- 'context': the call was given something that may not be named. 'unrecorded': it was given
      -- something from before sources were recorded, which only memory has to leave out. 'reset': it
      -- still knows what was cleared, so the owner's words stay out too. Otherwise the ID of a turn
      -- that may be about the screen. Only a verdict that it was not removes a row, and only that
      -- one.
      cause TEXT NOT NULL,
      -- The last event before it came up.
      after_sequence INTEGER NOT NULL,
      PRIMARY KEY (session_id, provider_session_id, cause)
    ) STRICT, WITHOUT ROWID;
  `);
  // Nothing says what the calls from before the update have seen, and one of them may go on.
  database.exec(`
    INSERT OR IGNORE INTO ${LIMITS}
    SELECT s.session_id, u.provider_session_id,
      CASE WHEN EXISTS (
        SELECT 1 FROM operator_thread_bindings b
        WHERE b.voice_session_id = s.session_id AND b.status = 'active'
          AND b.thread_generation > 1 AND b.created_at >= u.first_seen_at
      ) THEN 'reset' ELSE 'context' END,
      s.last_event_sequence
    FROM voice_call_usage u JOIN sessions s ON s.session_id = u.voice_session_id
  `);
}

/** Databases known to have the table, which is never removed. */
const ready = new WeakSet<Database>();

/** A ledger whose move to the main conversation failed has no limits. */
function hasLimits(database: Database): boolean {
  if (ready.has(database)) return true;
  const isThere = database.query("SELECT 1 FROM sqlite_master WHERE name = ?").get(LIMITS) !== null;
  if (isThere) ready.add(database);
  return isThere;
}

/** What is said on the call from here on is limited, for what its context got or for one turn. */
export function limitCall(
  database: Database,
  sessionId: string,
  providerSessionId: string,
  cause: "context" | "unrecorded" | { turnId: string },
): void {
  if (!hasLimits(database)) return;
  database
    .query(`
      INSERT OR IGNORE INTO ${LIMITS}
      SELECT session_id, ?, ?, last_event_sequence FROM sessions WHERE session_id = ?
    `)
    .run(providerSessionId, typeof cause === "string" ? cause : cause.turnId, sessionId);
}

/** A Reset: a call that goes on still knows what was cleared, so memory keeps nothing more of it. */
export function limitCallsAtReset(database: Database, sessionId: string): void {
  if (!hasLimits(database)) return;
  database
    .query(`
      INSERT OR IGNORE INTO ${LIMITS}
      SELECT s.session_id, u.provider_session_id, 'reset', s.last_event_sequence
      FROM voice_call_usage u JOIN sessions s ON s.session_id = u.voice_session_id
      WHERE s.session_id = ?
    `)
    .run(sessionId);
}

/** The turn was not about the screen. Returns the event after which it had limited the call. */
export function liftLimit(
  database: Database,
  sessionId: string,
  providerSessionId: string,
  turnId: string,
): number | undefined {
  if (!hasLimits(database)) return;
  return database
    .query<{ after: number }, [string, string, string]>(`
      DELETE FROM ${LIMITS} WHERE session_id = ? AND provider_session_id = ? AND cause = ?
      RETURNING after_sequence AS after
    `)
    .get(sessionId, providerSessionId, turnId)?.after;
}

/**
 * The last events of a call up to which memory may keep what each speaker said. Up to `keptOut`,
 * her replies hold nothing that a later model may not be told.
 */
export type CallLimit = { user: number; assistant: number; keptOut: number };
const UNLIMITED: CallLimit = { user: Infinity, assistant: Infinity, keptOut: Infinity };

/** The earliest limits from any connection of a call. */
export function callLimit(database: Database, sessionId: string, callId: string): CallLimit {
  if (!hasLimits(database)) return UNLIMITED;
  const { user, assistant, keptOut } = database
    .query<Record<keyof CallLimit, number | null>, [string, string]>(`
      SELECT min(l.after_sequence) FILTER (WHERE l.cause = 'reset') AS user,
        min(l.after_sequence) AS assistant,
        min(l.after_sequence) FILTER (WHERE l.cause <> 'unrecorded') AS keptOut
      FROM ${LIMITS} l LEFT JOIN voice_call_usage u
        ON u.voice_session_id = l.session_id AND u.provider_session_id = l.provider_session_id
      WHERE l.session_id = ? AND COALESCE(u.logical_call_id, l.provider_session_id) = ?
    `)
    .get(sessionId, callId)!;
  return {
    user: user ?? Infinity,
    assistant: assistant ?? Infinity,
    keptOut: keptOut ?? Infinity,
  };
}

/** For every limited call of a session at once: up to where her replies may be told later. */
export function keptOutLimits(database: Database, sessionId: string): Map<string, number> {
  if (!hasLimits(database)) return new Map();
  return new Map(
    database
      .query<{ callId: string; keptOut: number }, [string]>(`
        SELECT COALESCE(u.logical_call_id, l.provider_session_id) AS callId,
          min(l.after_sequence) AS keptOut
        FROM ${LIMITS} l LEFT JOIN voice_call_usage u
          ON u.voice_session_id = l.session_id AND u.provider_session_id = l.provider_session_id
        WHERE l.session_id = ? AND l.cause <> 'unrecorded'
        GROUP BY 1
      `)
      .all(sessionId)
      .map(({ callId, keptOut }) => [callId, keptOut]),
  );
}

/** The same for the call that a connection belongs to. One from before logical calls is its own. */
export function legLimit(database: Database, sessionId: string, leg: string): CallLimit {
  if (!hasLimits(database)) return UNLIMITED;
  const call = database
    .query<{ callId: string | null }, [string, string]>(`
      SELECT logical_call_id AS callId FROM voice_call_usage
      WHERE voice_session_id = ? AND provider_session_id = ?
    `)
    .get(sessionId, leg);
  return callLimit(database, sessionId, call?.callId ?? leg);
}

/** What a limit of its call makes of a spoken reply from after it. */
export function replyLimit(
  database: Database,
  sessionId: string,
  eventId: string,
): "kept-out" | "unknown" | undefined {
  const leg = voiceTurnLeg(eventId);
  if (leg === undefined) return;
  const { assistant, keptOut } = legLimit(database, sessionId, leg);
  if (assistant === Infinity) return;
  const reply = database
    .query<{ sequence: number }, [string, number]>(`
      SELECT sequence FROM session_events
      WHERE event_id = ? AND event_type = 'AssistantTurnFinal' AND sequence > ?
    `)
    .get(eventId, assistant);
  if (!reply) return;
  return reply.sequence > keptOut ? "kept-out" : "unknown";
}
