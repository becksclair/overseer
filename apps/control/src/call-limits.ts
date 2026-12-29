import type { Database } from "bun:sqlite";
import { voiceTurnLeg } from "@overseer/protocol";
import { legChanged } from "./leg-changes.ts";

const LIMITS = "hindsight_call_limits";

/**
 * From where on memory keeps less of a call. Nothing else says so: whoever reads a reply compares
 * its place in the session with these rows.
 */
export function createCallLimits(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${LIMITS} (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      -- The connection on which it came up, or the ID of the call. It holds for the whole call.
      provider_session_id TEXT NOT NULL,
      -- 'context': the call was given something that may not be named. 'unrecorded': it was given
      -- something from before sources were recorded, which only memory has to leave out. 'reset': it
      -- still knows what was cleared, so the owner's words stay out too. Older screen judgments
      -- can also have a row by turn ID. Existing limits still apply.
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
        WHERE b.voice_session_id = s.session_id AND b.lane = 'work' AND b.status = 'active'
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

/** Says from where on replies are limited now. Without a limit that is new nothing changed. */
function reportLimits(database: Database, sessionId: string, added: readonly [number][]): void {
  if (added.length) legChanged(database, sessionId, { limitedAfter: Math.min(...added.flat()) });
}

/**
 * What is said on a call is limited from here on, or after an earlier event: for what its context
 * got, for one turn, or since it knows what was cleared. It is named by a connection or its own ID.
 * Returns whether that limits it more than before.
 */
export function limitCall(
  database: Database,
  sessionId: string,
  callOrLeg: string,
  cause: "context" | "unrecorded" | "reset" | { turnId: string },
  after?: number,
): boolean {
  if (!hasLimits(database)) return false;
  const added = database
    .query(`
      INSERT INTO ${LIMITS}
      SELECT session_id, ?, ?, coalesce(?, last_event_sequence) FROM sessions WHERE session_id = ?
      ON CONFLICT DO UPDATE SET after_sequence = excluded.after_sequence
        WHERE excluded.after_sequence < after_sequence
      RETURNING after_sequence
    `)
    .values(
      callOrLeg,
      typeof cause === "string" ? cause : cause.turnId,
      after ?? null,
      sessionId,
    ) as [number][];
  reportLimits(database, sessionId, added);
  return added.length > 0;
}

/** What limited a call before it had its ID limits it under that. Without an ID it came to nothing. */
export function moveLimits(
  database: Database,
  sessionId: string,
  from: string,
  callId?: string,
): void {
  if (!hasLimits(database)) return;
  for (const { cause, after } of database
    .query<{ cause: "context" | "reset"; after: number }, [string, string]>(`
      DELETE FROM ${LIMITS} WHERE session_id = ? AND provider_session_id = ?
      RETURNING cause, after_sequence AS after
    `)
    .all(sessionId, from))
    if (callId !== undefined) limitCall(database, sessionId, callId, cause, after);
}

/** A Reset: a call that goes on still knows what was cleared, so memory keeps nothing more of it. */
export function limitCallsAtReset(database: Database, sessionId: string): void {
  if (!hasLimits(database)) return;
  const added = database
    .query(`
      INSERT OR IGNORE INTO ${LIMITS}
      SELECT s.session_id, u.provider_session_id, 'reset', s.last_event_sequence
      FROM voice_call_usage u JOIN sessions s ON s.session_id = u.voice_session_id
      WHERE s.session_id = ?
      RETURNING after_sequence
    `)
    .values(sessionId) as [number][];
  reportLimits(database, sessionId, added);
}

/** The turn was resolved. Returns the event after which it had limited the call. */
export function liftLimit(
  database: Database,
  sessionId: string,
  providerSessionId: string,
  turnId: string,
): number | undefined {
  if (!hasLimits(database)) return;
  const lifted = database
    .query<{ after: number }, [string, string, string]>(`
      DELETE FROM ${LIMITS} WHERE session_id = ? AND provider_session_id = ? AND cause = ?
      RETURNING after_sequence AS after
    `)
    .get(sessionId, providerSessionId, turnId);
  if (lifted) legChanged(database, sessionId, { limitedAfter: lifted.after });
  return lifted?.after;
}

/**
 * The owner has unlocked the phone line. The words from before are on record without what was said,
 * and out of memory, so what the call held until then limits nothing that comes after.
 */
export function liftLimitAtUnlock(database: Database, sessionId: string, callId: string): void {
  if (!hasLimits(database)) return;
  const lifted = database
    .query(`
      DELETE FROM ${LIMITS} WHERE session_id = ?1 AND cause = 'context'
        AND (provider_session_id = ?2 OR provider_session_id IN (
          SELECT provider_session_id FROM voice_call_usage
          WHERE voice_session_id = ?1 AND logical_call_id = ?2))
      RETURNING after_sequence
    `)
    .values(sessionId, callId) as [number][];
  reportLimits(database, sessionId, lifted);
}

/** The calls that had a Reset, each with the last event before its first one. */
export const resetCalls = (database: Database, sessionId: string): ReadonlyMap<string, number> =>
  new Map(
    hasLimits(database)
      ? (database
          .query(`
            SELECT COALESCE(u.logical_call_id, l.provider_session_id) AS call, min(l.after_sequence)
            FROM ${LIMITS} l LEFT JOIN voice_call_usage u
              ON u.voice_session_id = l.session_id AND u.provider_session_id = l.provider_session_id
            WHERE l.session_id = ? AND l.cause = 'reset' GROUP BY call
          `)
          .values(sessionId) as [string, number][])
      : [],
  );

/** Whether a connection limits the call that it belongs to. */
export const isLimitedConnection = (
  database: Database,
  sessionId: string,
  providerSessionId: string,
): boolean =>
  hasLimits(database) &&
  database
    .query(`SELECT 1 FROM ${LIMITS} WHERE session_id = ? AND provider_session_id = ? LIMIT 1`)
    .get(sessionId, providerSessionId) !== null;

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

/**
 * For every limited call of a session at once: up to where her replies may be told later. With
 * `forGood`, only by the limits that no verdict on a turn can lift.
 */
export function keptOutLimits(
  database: Database,
  sessionId: string,
  forGood = false,
): Map<string, number> {
  if (!hasLimits(database)) return new Map();
  return new Map(
    database
      .query<{ callId: string; keptOut: number }, [string]>(`
        SELECT COALESCE(u.logical_call_id, l.provider_session_id) AS callId,
          min(l.after_sequence) AS keptOut
        FROM ${LIMITS} l LEFT JOIN voice_call_usage u
          ON u.voice_session_id = l.session_id AND u.provider_session_id = l.provider_session_id
        WHERE l.session_id = ? AND l.cause ${forGood ? "IN ('context', 'reset')" : "<> 'unrecorded'"}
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

/**
 * What a Reset cleared, for whoever reads a session on behalf of a model. A call that had one gives
 * none of its words to a later model: those from before are cleared, and those after it may repeat
 * them, because the call still knew them.
 */
export type Cleared = {
  /** When the last Reset was. Empty if there was none. */
  at: string;
  /** The last event before it. */
  through: number;
  /** The connections of the calls that had a Reset, or were told what another session cleared. */
  legs: ReadonlySet<string>;
  hides(turn: { eventId: string; sequence: number }): boolean;
};
const NOTHING_CLEARED: Cleared = { at: "", through: 0, legs: new Set(), hides: () => false };

/** `currentCallId` names the call that asks, if one does. It keeps what was said in it since. */
export function readCleared(
  database: Database,
  sessionId: string,
  currentCallId?: string,
): Cleared {
  if (!hasLimits(database)) return NOTHING_CLEARED;
  const { at, through } =
    database
      .query<Pick<Cleared, "at" | "through">, [string]>(`
      SELECT cleared_at AS at, cleared_through_sequence AS through
      FROM conversation_legs WHERE session_id = ?
    `)
      .get(sessionId) ?? NOTHING_CLEARED;
  // Every Reset leaves a row for each connection there was until then. A later one of the same call
  // has none of its own.
  const legs = new Set(
    database
      .query<{ leg: string }, [string, string | null]>(`
        SELECT COALESCE(other.provider_session_id, l.provider_session_id) AS leg
        FROM ${LIMITS} l
        LEFT JOIN voice_call_usage u
          ON u.voice_session_id = l.session_id AND u.provider_session_id = l.provider_session_id
        LEFT JOIN voice_call_usage other ON other.voice_session_id = l.session_id
          AND COALESCE(other.logical_call_id, other.provider_session_id)
            = COALESCE(u.logical_call_id, l.provider_session_id)
        WHERE l.session_id = ? AND l.cause = 'reset'
          AND COALESCE(u.logical_call_id, l.provider_session_id) IS NOT ?
      `)
      .all(sessionId, currentCallId ?? null)
      .map(({ leg }) => leg),
  );
  return {
    at,
    through,
    legs,
    hides({ eventId, sequence }) {
      const leg = voiceTurnLeg(eventId);
      // What was typed, or said on a connection of which no usage is known, has only its place.
      return sequence <= through || (leg !== undefined && legs.has(leg));
    },
  };
}
