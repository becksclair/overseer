import type { Database } from "bun:sqlite";
import { voiceTurnLeg, type EventEnvelope } from "@overseer/protocol";
import { tableExists } from "./main-conversation.ts";

/** When a leg began, and when it was over: at the end of its call, or once the next leg was up. */
type Leg = { began: string; ended: string };
type Spoken = { event: EventEnvelope; leg: Leg; startMs: number };

const startOf = ({ eventId }: EventEnvelope) => Number(eventId.slice(eventId.lastIndexOf(":") + 1));

/**
 * Gives events, newest first, in the order in which they were said. Words that are judged only
 * after their call are recorded late, when another call can be up. They go back to the end of their
 * own call, before what followed it. Everything else keeps the order of the timeline.
 */
export function* inSpokenOrder(
  database: Database,
  sessionId: string,
  newestFirst: Iterable<EventEnvelope>,
): Generator<EventEnvelope> {
  const ended = tableExists(database, "call_records")
    ? `(SELECT ended_at FROM call_records
        WHERE voice_session_id = leg.voice_session_id AND call_id = leg.logical_call_id)`
    : "NULL";
  const readLeg = database.query<Leg, [string, string]>(`
    SELECT first_seen_at AS began, min(
      coalesce(${ended}, '9999'),
      coalesce((SELECT min(first_seen_at) FROM voice_call_usage
                WHERE voice_session_id = leg.voice_session_id
                  AND first_seen_at > leg.first_seen_at), '9999')
    ) AS ended
    FROM voice_call_usage leg WHERE voice_session_id = ? AND provider_session_id = ?
  `);
  const legs = new Map<string, Leg | null>();
  const legOf = (event: EventEnvelope) => {
    const id = voiceTurnLeg(event.eventId);
    if (id === undefined) return null;
    if (!legs.has(id)) legs.set(id, readLeg.get(sessionId, id));
    return legs.get(id)!;
  };

  let late: Spoken[] = [];
  const lastSaidFirst = (a: Spoken, b: Spoken) =>
    b.leg.began.localeCompare(a.leg.began) ||
    b.startMs - a.startMs ||
    b.event.sequence - a.event.sequence;
  for (const event of newestFirst) {
    const leg = legOf(event);
    const startMs = startOf(event);
    if (leg && event.createdAt > leg.ended) {
      late.push({ event, leg, startMs });
      continue;
    }
    const isBefore = (words: Spoken) =>
      words.leg === leg ? startMs < words.startMs : event.createdAt <= words.leg.ended;
    yield* late
      .filter(isBefore)
      .toSorted(lastSaidFirst)
      .map((words) => words.event);
    late = late.filter((words) => !isBefore(words));
    yield event;
  }
  yield* late.toSorted(lastSaidFirst).map((words) => words.event);
}
