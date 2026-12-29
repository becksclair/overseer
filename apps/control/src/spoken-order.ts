import type { Database } from "bun:sqlite";
import { voiceTurnLeg, type EventEnvelope } from "@overseer/protocol";
import type { Cleared } from "./call-limits.ts";
import { EVENT_TASK, KEEPS_TASK_OUT_OF_RECAPS, tableExists } from "./main-conversation.ts";

type Recorded = Pick<EventEnvelope, "eventId" | "sequence" | "createdAt">;
type Leg = {
  began: string;
  /** At the end of its call, or once the next leg was up. */
  ended: string;
  /** For each of its turns, the first event that holds something it said later. */
  firstLater: Map<string, number>;
  /** When the clock that its turns are counted on was at zero, at the latest. */
  zeroMs: number;
};
type Spoken<Event> = { event: Event; leg: Leg; startMs: number; firstLater: number };

/** Where a spoken turn began, on the clock of its connection. */
export const startOf = (eventId: string) => Number(eventId.slice(eventId.lastIndexOf(":") + 1));
const inOrder = (a: Spoken<Recorded>, b: Spoken<Recorded>) =>
  a.leg.began.localeCompare(b.leg.began) ||
  a.startMs - b.startMs ||
  a.event.sequence - b.event.sequence;

function readLeg(database: Database, sessionId: string, id: string): Leg | null {
  const callEnd = tableExists(database, "call_records")
    ? `(SELECT ended_at FROM call_records WHERE voice_session_id = leg.voice_session_id
        AND call_id = COALESCE(leg.logical_call_id, leg.provider_session_id))`
    : "NULL";
  const times = database
    .query<Pick<Leg, "began" | "ended">, [string, string]>(`
      SELECT first_seen_at AS began, min(
        coalesce(${callEnd}, '9999'),
        coalesce((SELECT min(first_seen_at) FROM voice_call_usage
                  WHERE voice_session_id = leg.voice_session_id
                    AND first_seen_at > leg.first_seen_at), '9999')
      ) AS ended
      FROM voice_call_usage leg WHERE voice_session_id = ? AND provider_session_id = ?
    `)
    .get(sessionId, id);
  if (!times) return null;
  const turns = database
    .query<Recorded, [string, string, string]>(`
      SELECT event_id AS eventId, sequence, created_at AS createdAt FROM session_events
      WHERE +session_id = ? AND event_id >= ? AND event_id < ?
    `)
    .all(sessionId, `voice:${id}:`, `voice:${id};`)
    .toSorted((a, b) => startOf(b.eventId) - startOf(a.eventId) || b.sequence - a.sequence);
  const firstLater = new Map<string, number>();
  let first = Infinity;
  for (const { eventId, sequence } of turns) {
    firstLater.set(eventId, first);
    first = Math.min(first, sequence);
  }
  const zeroMs = Math.min(
    ...turns.map(({ eventId, createdAt }) => Date.parse(createdAt) - startOf(eventId)),
  );
  return { ...times, firstLater, zeroMs };
}

/**
 * When a spoken turn began, at the latest, as time in milliseconds. One of a leg that has no usage
 * recorded began before it was recorded, and no more is known.
 */
export function voiceStarts(database: Database, sessionId: string) {
  const legs = new Map<string, Leg | null>();
  return (eventId: string, recordedAt: string): number => {
    const id = voiceTurnLeg(eventId);
    if (id !== undefined && !legs.has(id)) legs.set(id, readLeg(database, sessionId, id));
    const leg = id === undefined ? undefined : legs.get(id);
    return leg ? leg.zeroMs + startOf(eventId) : Date.parse(recordedAt);
  };
}

type ShownTurns = {
  cleared?: Pick<Cleared, "hides"> | undefined;
  /** Whether what the owner typed counts as a turn, for a reader that is given it as well. */
  withTyped?: boolean;
};

/** Whether an event is a message that the owner typed and that a later call may be told. */
export const isTypedMessage = (database: Database, event: string) => `(
  ${event}.event_type = 'TaskAccepted'
  AND trim(json_extract(${event}.envelope_json, '$.payload.submission.text')) <> ''
  AND NOT EXISTS (SELECT 1 FROM session_events hidden INDEXED BY session_events_kept_out
    WHERE hidden.session_id = ${event}.session_id
      AND ${KEEPS_TASK_OUT_OF_RECAPS(database, "hidden")}
      AND ${EVENT_TASK("hidden")} = ${EVENT_TASK(event)}))`;

/**
 * The turns of a session that a model may be shown, the one said last first. `hiddenAfter` has the
 * words that the owner spoke between this turn and their next one and that no model is shown.
 * Whoever reads the turn has to know, as what is missing can correct it.
 */
export function* shownTurns(
  database: Database,
  sessionId: string,
  { cleared, withTyped = false }: ShownTurns = {},
): Generator<{ eventId: string; sequence: number; hiddenAfter: readonly number[] }> {
  const rows = database
    .query<Recorded & { type: string; isHidden: number }, [string]>(`
      SELECT e.event_id AS eventId, e.sequence, e.created_at AS createdAt, e.event_type AS type,
        json_extract(e.envelope_json, '$.ingestionPolicy') IS 'exclude' AS isHidden
      FROM session_events e
      WHERE e.session_id = ?
        AND (e.event_type IN ('UserTurnFinal', 'AssistantTurnFinal')
          ${withTyped ? `OR ${isTypedMessage(database, "e")}` : ""})
      ORDER BY e.sequence DESC
    `)
    .iterate(sessionId);
  let hidden: number[] = [];
  for (const row of inSpokenOrder(database, sessionId, rows)) {
    const { eventId, sequence } = row;
    if (cleared?.hides(row)) continue;
    if (row.type === "AssistantTurnFinal") {
      if (!row.isHidden) yield { eventId, sequence, hiddenAfter: [] };
    } else if (!row.isHidden) {
      yield { eventId, sequence, hiddenAfter: hidden };
      hidden = [];
    } else if (voiceTurnLeg(eventId) !== undefined) hidden.push(sequence);
  }
}

/** The words that no model is shown and that followed each of these turns, by its sequence. */
export function hiddenAfterTurns(
  database: Database,
  sessionId: string,
  sequences: Iterable<number>,
  options?: ShownTurns,
): ReadonlyMap<number, readonly number[]> {
  const found = new Map<number, readonly number[]>();
  const waiting = new Set(sequences);
  if (waiting.size === 0) return found;
  for (const { sequence, hiddenAfter } of shownTurns(database, sessionId, options)) {
    if (waiting.delete(sequence)) found.set(sequence, hiddenAfter);
    if (waiting.size === 0) break;
  }
  return found;
}

/**
 * Which of these turns, the one said last first, came first after something private that the voice
 * said. Its words are nowhere on record, so a reader who is not told takes an answer to it for the
 * answer to what was said before. Where that place is not known, it is right before the answer.
 * If the turn at that place may not be shown any more, it is before the next that is.
 *
 * If it is not among these for another reason, there is none: the reader was told earlier, or gets
 * nothing from so long ago. With `orLater` it is then before the oldest, for a reader that asks what
 * was said since.
 */
export function turnsAfterHidden<Turn extends { sequence: number }>(
  database: Database,
  sessionId: string,
  turns: readonly Turn[],
  orLater = false,
): ReadonlySet<Turn> {
  const answers = database
    .query<{ sequence: number; first: number | null; isFirstKeptOut: number }, [string, string]>(`
      SELECT e.sequence, first.sequence AS first,
        first.envelope_json ->> '$.ingestionPolicy' IS 'exclude' AS isFirstKeptOut
      FROM json_each(?2) turn
      JOIN session_events e ON e.session_id = ?1 AND e.sequence = turn.value
      LEFT JOIN session_events first ON first.session_id = ?1
        AND first.event_id = e.envelope_json ->> '$.payload.hiddenBefore'
      WHERE e.event_type = 'UserTurnFinal'
        AND e.envelope_json ->> '$.payload.afterHiddenQuestion'
    `)
    .all(sessionId, JSON.stringify(turns.map(({ sequence }) => sequence)));
  return new Set(
    answers.flatMap(({ sequence, first, isFirstKeptOut }) => {
      const at = (place: number) => turns.find((turn) => turn.sequence === place) ?? [];
      if (first === null) return at(sequence);
      if (!orLater && !isFirstKeptOut) return at(first);
      return turns.findLast((turn) => turn.sequence >= first) ?? at(sequence);
    }),
  );
}

/** Which of these turns are the last of the owner's words before some that no model is shown. */
export function ownerTurnsBeforeHidden(
  database: Database,
  sessionId: string,
  turnIds: Iterable<string>,
  options?: ShownTurns,
): ReadonlySet<string> {
  const found = new Set<string>();
  const waiting = new Set(turnIds);
  if (waiting.size === 0) return found;
  for (const { eventId, hiddenAfter } of shownTurns(database, sessionId, options)) {
    if (waiting.delete(eventId) && hiddenAfter.length > 0) found.add(eventId);
    if (waiting.size === 0) break;
  }
  return found;
}

/**
 * Gives events, newest first, in the order in which they were said. Words that wait for a judgment
 * are recorded late, after what was said since, or even when another call is up. They go back to
 * their place in their own call. What was not spoken keeps its place in the timeline.
 *
 * The provider counts the start of a turn on a clock of its own, which can be seconds off. No turn
 * is recorded before it is said, so the turns of a leg tell when that clock was at zero at the
 * latest. Against the time of a written message that is an estimate, which can never put spoken
 * words in another order.
 */
export function* inSpokenOrder<Event extends Recorded>(
  database: Database,
  sessionId: string,
  newestFirst: Iterable<Event>,
): Generator<Event> {
  const legs = new Map<string, Leg | null>();
  const legOf = ({ eventId }: Event) => {
    const id = voiceTurnLeg(eventId);
    if (id === undefined) return null;
    if (!legs.has(id)) legs.set(id, readLeg(database, sessionId, id));
    return legs.get(id)!;
  };

  /** Turns that were recorded late, the one said last first, until what came before them is met. */
  let late: Spoken<Event>[] = [];
  for (const event of newestFirst) {
    const leg = legOf(event);
    const turn = leg && {
      event,
      leg,
      startMs: startOf(event.eventId),
      firstLater: leg.firstLater.get(event.eventId)!,
    };
    if (turn && (event.createdAt > turn.leg.ended || event.sequence > turn.firstLater)) {
      late = [...late, turn].toSorted((a, b) => inOrder(b, a));
      continue;
    }
    const cameBefore = (words: Spoken<Event>) =>
      turn
        ? inOrder(turn, words) < 0
        : event.sequence < words.firstLater &&
          event.createdAt <= words.leg.ended &&
          Date.parse(event.createdAt) <=
            Math.max(Date.parse(words.leg.began), words.leg.zeroMs + words.startMs);
    const after = late.slice(0, late.findLastIndex(cameBefore) + 1);
    late = late.slice(after.length);
    yield* after.map((words) => words.event);
    yield event;
  }
  yield* late.map((words) => words.event);
}
