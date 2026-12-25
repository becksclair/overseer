import type { Database } from "bun:sqlite";
import { hasLegReads, type Opened, withdrawPointer } from "./leg-reads.ts";
import { readCleared } from "./call-limits.ts";
import {
  EVENT_TASK,
  HISTORY_EVENT_TYPES,
  isSharedEvent,
  KEEPS_TASK_OUT_OF_RECAPS,
} from "./main-conversation.ts";
import { isHiddenReply } from "./source-labels.ts";

/*
 * What a thread was told word for word of another leg is recorded like a pointer that it opened. The
 * name says which events the words are from, so that all of it can be taken back when one of them is
 * kept out later. A Reset, a deletion or a withheld leg takes back everything of its leg.
 */

const PREFIX = "said:";

/** The name for the words of these events, which are in order. */
export function saidPointer(sessionId: string, sequences: readonly number[]): string {
  const ranges: [number, number][] = [];
  for (const sequence of sequences) {
    const last = ranges.at(-1);
    if (last && sequence === last[1] + 1) last[1] = sequence;
    else ranges.push([sequence, sequence]);
  }
  const named = ranges.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`));
  return `${PREFIX}${sessionId}:${named.join(",")}`;
}

export const isSaidPointer = (pointerId: string) => pointerId.startsWith(PREFIX);
const rangesOf = (pointerId: string): [from: number, to: number][] =>
  pointerId
    .slice(pointerId.lastIndexOf(":") + 1)
    .split(",")
    .map((range) => {
      const [from, to = from] = range.split("-").map(Number);
      return [from!, to!];
    });

/** Whether a name stands for one of these events. */
const holds = (pointerId: string, sequences: readonly number[]): boolean =>
  rangesOf(pointerId).some(([from, to]) =>
    sequences.some((sequence) => sequence >= from && sequence <= to),
  );

/** What threads were told of a leg and did not lose since. */
const readTold = (database: Database, sessionId: string): string[] =>
  hasLegReads(database)
    ? database
        .query<{ id: string }, [string, string]>(`
          SELECT DISTINCT pointer_id AS id FROM leg_reads
          WHERE source_session_id = ? AND pointer_id GLOB ? || '*'
        `)
        .all(sessionId, PREFIX)
        .map(({ id }) => id)
    : [];

function withdrawEvents(database: Database, told: readonly string[], hidden: readonly number[]) {
  for (const pointerId of told) if (holds(pointerId, hidden)) withdrawPointer(database, pointerId);
}

/** Those events of a leg for which a condition holds and that another leg may not be told. */
function hiddenAmong(database: Database, sessionId: string, where: string, param: string) {
  const cleared = readCleared(database, sessionId);
  return database
    .query<{ sequence: number; eventId: string; isShared: number }, [string, string]>(`
      SELECT e.sequence, e.event_id AS eventId,
        ${isSharedEvent("e", "leg", (event) => KEEPS_TASK_OUT_OF_RECAPS(database, event))} AS isShared
      FROM session_events e JOIN conversation_legs leg ON leg.session_id = e.session_id
      WHERE e.session_id = ?1 AND (${where})
    `)
    .all(sessionId, param)
    .filter(
      (event) =>
        !event.isShared ||
        cleared.hides(event) ||
        isHiddenReply(database, sessionId, event.eventId),
    )
    .map(({ sequence }) => sequence);
}

/** Takes back the words of a task or turn that another leg may not be told any more. */
export function withdrawSaid(database: Database, sessionId: string, source: string): void {
  const told = readTold(database, sessionId);
  if (told.length === 0) return;
  const ofSource = `e.event_id = ?2
    OR (e.event_type IN (${HISTORY_EVENT_TYPES}) AND ${EVENT_TASK("e")} = ?2)`;
  withdrawEvents(database, told, hiddenAmong(database, sessionId, ofSource, source));
}

/** Whether all these words may still be told. False too if their leg is gone. */
export function isSaidShared(
  database: Database,
  { pointerId, parentSessionId }: Pick<Opened, "pointerId" | "parentSessionId">,
): boolean {
  if (!database.query("SELECT 1 FROM conversation_legs WHERE session_id = ?").get(parentSessionId))
    return false;
  const inRanges = `EXISTS (SELECT 1 FROM json_each(?2)
    WHERE e.sequence BETWEEN value ->> 0 AND value ->> 1)`;
  const ranges = JSON.stringify(rangesOf(pointerId));
  return hiddenAmong(database, parentSessionId, inRanges, ranges).length === 0;
}

/** Takes back what was said on a call, once the call counts as one that had a Reset. */
export function withdrawSaidOnCall(database: Database, sessionId: string, leg: string): void {
  const told = readTold(database, sessionId);
  if (told.length === 0) return;
  const cleared = readCleared(database, sessionId);
  const spoken = database
    .query<{ sequence: number; eventId: string }, [string, string, string]>(`
      SELECT sequence, event_id AS eventId FROM session_events
      WHERE session_id = ? AND event_id >= ? AND event_id < ?
    `)
    .all(sessionId, `voice:${leg}:`, `voice:${leg};`)
    .filter((event) => cleared.hides(event));
  withdrawEvents(
    database,
    told,
    spoken.map(({ sequence }) => sequence),
  );
}
