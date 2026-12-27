import type { Database } from "bun:sqlite";
import { voiceTurnLeg } from "@overseer/protocol";
import { type Opened, type Withdrawal, withdrawPointer } from "./leg-reads.ts";
import { readCleared } from "./call-limits.ts";
import {
  EVENT_TASK,
  HISTORY_EVENT_TYPES,
  isSharedEvent,
  KEEPS_TASK_OUT_OF_RECAPS,
  tableExists,
} from "./main-conversation.ts";
import { isHiddenReply, isHiddenTask } from "./source-labels.ts";

/*
 * What a thread or a call was told word for word of another leg is recorded like a pointer that it opened. The
 * name says which events the words are from, so that all of it can be taken back when one of them is
 * kept out later. A Reset, a deletion or a withheld leg takes back everything of its leg.
 */

const PREFIX = "said:";

/** The words of these events, as a piece that a reader is told. */
export function saidPiece(sessionId: string, sequences: readonly number[]): Opened {
  const ranges: [number, number][] = [];
  for (const sequence of sequences.toSorted((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && sequence === last[1] + 1) last[1] = sequence;
    else ranges.push([sequence, sequence]);
  }
  const named = ranges.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`));
  const pointerId = `${PREFIX}${sessionId}:${named.join(",")}`;
  return { pointerId, parentSessionId: sessionId, kind: "said", refId: pointerId };
}

export const isSaidPointer = (pointerId: string) => pointerId.startsWith(PREFIX);
/** The events that a name stands for. */
export const rangesOf = (pointerId: string): [from: number, to: number][] =>
  pointerId
    .slice(pointerId.lastIndexOf(":") + 1)
    .split(",")
    .map((range) => {
      const [from, to = from] = range.split("-").map(Number);
      return [from!, to!];
    });

const TYPED = "typed:";
/**
 * All that was typed and answered on a leg in a range of events. The thread behind an answer has
 * that from its own work, not as something that it read. What was said on calls, it reads.
 */
export const typedPiece = (sessionId: string, from: number, to: number) =>
  `${TYPED}${sessionId}:${from}-${to}`;

type SaidEvent = { sequence: number; eventId: string };
/** Whether a name stands for one of these events. */
function holds(pointerId: string, events: readonly SaidEvent[]): boolean {
  const isTyped = pointerId.startsWith(TYPED);
  return rangesOf(pointerId).some(([from, to]) =>
    events.some(
      ({ sequence, eventId }) =>
        sequence >= from && sequence <= to && !(isTyped && voiceTurnLeg(eventId) !== undefined),
    ),
  );
}

/** What threads and calls were told of a leg and did not lose since. */
const readTold = (database: Database, sessionId: string): string[] =>
  ["leg_reads", "call_told"]
    .filter((table) => tableExists(database, table))
    .flatMap((table) =>
      database
        .query<{ id: string }, [string, string, string]>(`
          SELECT DISTINCT pointer_id AS id FROM ${table}
          WHERE source_session_id = ? AND (pointer_id GLOB ? || '*' OR pointer_id GLOB ? || '*')
        `)
        .all(sessionId, PREFIX, TYPED)
        .map(({ id }) => id),
    );

/** Takes back those of these events, by a condition on them, that another leg may not be told now. */
function withdrawEvents(
  database: Database,
  sessionId: string,
  where: string,
  param: string,
  why: Withdrawal,
): void {
  const told = new Set(readTold(database, sessionId));
  if (told.size === 0) return;
  const cleared = readCleared(database, sessionId);
  const hidden = database
    .query<SaidEvent & { isShared: number }, [string, string]>(`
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
    );
  for (const pointerId of told)
    if (holds(pointerId, hidden)) withdrawPointer(database, pointerId, { why });
}

/** All that a call was told of a task of its session, under one name whatever its words were. */
export const taskPiece = (sessionId: string, taskId: string) => `task:${sessionId}:${taskId}`;

/**
 * What a request asks for, as a piece that a reader is told without anything that came of it. It
 * stays where the reader has it if the task is kept out later, as a task keeps its request then too.
 * A Reset, a deletion or a withheld leg takes it back.
 */
export function requestPiece(sessionId: string, taskId: string): Opened {
  const pointerId = `request:${sessionId}:${taskId}`;
  return { pointerId, parentSessionId: sessionId, kind: "request", refId: pointerId };
}

/** Takes back the words of a task or turn that another leg may not be told any more. */
export function withdrawSaid(database: Database, sessionId: string, source: string): void {
  withdrawEvents(
    database,
    sessionId,
    `e.event_id = ?2 OR (e.event_type IN (${HISTORY_EVENT_TYPES}) AND ${EVENT_TASK("e")} = ?2)`,
    source,
    "kept-out",
  );
  if (isKeptOutTask(database, sessionId, source))
    withdrawPointer(database, taskPiece(sessionId, source));
}

/** Whether the replies of a task, or all of it, are kept out by now. */
export const isKeptOutTask = (database: Database, sessionId: string, taskId: string): boolean =>
  isHiddenTask(database, sessionId, taskId) ||
  database
    .query(`
      SELECT 1 FROM session_events e INDEXED BY session_events_kept_out
      WHERE e.session_id = ? AND ${EVENT_TASK("e")} = ? AND ${KEEPS_TASK_OUT_OF_RECAPS(database, "e")}
    `)
    .get(sessionId, taskId) !== null;

/** The same for what was said on a connection, once its call is limited. */
export const withdrawSaidOnCall = (
  database: Database,
  sessionId: string,
  leg: string,
  why: Withdrawal,
): void =>
  withdrawEvents(
    database,
    sessionId,
    "e.event_id >= 'voice:' || ?2 || ':' AND e.event_id < 'voice:' || ?2 || ';'",
    leg,
    why,
  );
