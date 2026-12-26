import type { Database } from "bun:sqlite";
import { voiceTurnLeg, type EventEnvelope } from "@overseer/protocol";
import { tableExists } from "./main-conversation.ts";

type Leg = {
  began: string;
  /** At the end of its call, or once the next leg was up. */
  ended: string;
  /** For each of its turns, the first event that holds something it said later. */
  firstLater: Map<string, number>;
};
type Spoken = { event: EventEnvelope; leg: Leg; startMs: number; firstLater: number };

const startOf = (eventId: string) => Number(eventId.slice(eventId.lastIndexOf(":") + 1));
const inOrder = (a: Spoken, b: Spoken) =>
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
    .query<{ eventId: string; sequence: number }, [string, string, string]>(`
      SELECT event_id AS eventId, sequence FROM session_events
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
  return { ...times, firstLater };
}

/**
 * Gives events, newest first, in the order in which they were said. Words that wait for a judgment
 * are recorded late, after what was said since, or even when another call is up. They go back to
 * their place in their own call. What was not spoken keeps its place in the timeline.
 *
 * The provider counts the start of a turn on a clock of its own, which can be seconds off. So that
 * start only orders the turns of one leg. Against the time of a written message it is an estimate,
 * which can never put spoken words in another order.
 */
export function* inSpokenOrder(
  database: Database,
  sessionId: string,
  newestFirst: Iterable<EventEnvelope>,
): Generator<EventEnvelope> {
  const legs = new Map<string, Leg | null>();
  const legOf = ({ eventId }: EventEnvelope) => {
    const id = voiceTurnLeg(eventId);
    if (id === undefined) return null;
    if (!legs.has(id)) legs.set(id, readLeg(database, sessionId, id));
    return legs.get(id)!;
  };

  /** Turns that were recorded late, the one said last first, until what came before them is met. */
  let late: Spoken[] = [];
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
    const cameBefore = (words: Spoken) =>
      turn
        ? inOrder(turn, words) < 0
        : event.sequence < words.firstLater &&
          event.createdAt <= words.leg.ended &&
          Date.parse(event.createdAt) <= Date.parse(words.leg.began) + words.startMs;
    const after = late.slice(0, late.findLastIndex(cameBefore) + 1);
    late = late.slice(after.length);
    yield* after.map((words) => words.event);
    yield event;
  }
  yield* late.map((words) => words.event);
}
