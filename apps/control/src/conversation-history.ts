import type { Database } from "bun:sqlite";
import type { OperatorLane } from "@overseer/operator-contract";
import type { SessionChatMessage } from "@overseer/protocol";
import { z } from "zod";
import { readCleared } from "./call-limits.ts";
import { projectSessionChatMessages } from "./ledger-projections.ts";
import {
  EVENT_BEHIND,
  EVENT_TASK,
  HISTORY_EVENT_TYPES,
  isSharedEvent,
  KEEPS_TASK_OUT_OF_RECAPS,
  KEEPS_TASK_OUT,
} from "./main-conversation.ts";
import { IS_IN_LANE } from "./operator-lanes.ts";
import { hiddenReplies, withoutLookedUp } from "./source-labels.ts";
import { ownerTurnsBeforeHidden, turnsAfterHidden } from "./spoken-order.ts";

/** Who asks. A client connection is not enough: a phone names itself and is looked up each time. */
export type HistoryReader = { kind: "admin" } | { kind: "device"; deviceId: string };

export type ConversationMessage = SessionChatMessage & { sessionId: string; legKind: string };

export type ConversationHistoryPage = {
  /** Oldest first. */
  messages: ConversationMessage[];
  /** Pass it as `before` for the page before this one. Null once nothing older is left. */
  before: string | null;
};

export const CONVERSATION_HISTORY_DEFAULT_LIMIT = 50;
export const CONVERSATION_HISTORY_MAX_LIMIT = 200;

/** The place of one event. It names no row number or offset, so it outlives restarts and new messages. */
const positionSchema = z.tuple([z.string().min(1), z.string().min(1), z.number().int().positive()]);
type Position = z.infer<typeof positionSchema>;

const encodePosition = (position: Position) =>
  Buffer.from(JSON.stringify(position)).toString("base64url");

function decodePosition(value: string): Position {
  try {
    return positionSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
  } catch {
    throw new Error("Invalid conversation history position");
  }
}

type EventRow = {
  session_id: string;
  sequence: number;
  created_at: string;
  leg_kind: string;
  /** Where the task that this event completes began, for telling whether its reply was said. */
  begun: number | null;
};

const BEGUN = `CASE e.event_type WHEN 'TaskCompleted' THEN (
    SELECT max(a.sequence) FROM session_events a
    WHERE a.session_id = e.session_id AND a.event_type = 'TaskAccepted'
      AND ${EVENT_TASK("a")} = ${EVENT_TASK("e")} AND a.sequence < e.sequence
  ) END`;

/** The messages that these events of one session show, by sequence. */
function projectEvents(
  database: Database,
  sessionId: string,
  events: readonly Pick<EventRow, "sequence" | "begun">[],
): Map<number, SessionChatMessage> {
  const from = Math.min(...events.map((event) => event.begun ?? event.sequence));
  const to = Math.max(...events.map((event) => event.sequence));
  return new Map(
    projectSessionChatMessages(database, sessionId, to + 1, from).map((message) => [
      message.sequence,
      message,
    ]),
  );
}

/**
 * One page of the conversation in time order, across its legs, ending just before a position. What
 * an objective works out stays in its own leg.
 */
export function readConversationHistory(
  database: Database,
  conversationId: string,
  { limit, before }: { limit: number; before?: string | null },
): ConversationHistoryPage {
  if (!Number.isInteger(limit) || limit < 1 || limit > CONVERSATION_HISTORY_MAX_LIMIT)
    throw new Error(`limit must be between 1 and ${CONVERSATION_HISTORY_MAX_LIMIT}`);

  let position: Position = before ? decodePosition(before) : ["~", "", 1];
  const newestFirst: ConversationMessage[] = [];
  // One more than asked for tells whether there is another page. Some events show no message.
  while (newestFirst.length <= limit) {
    const batch = limit + 1;
    const events = database
      .query<EventRow, [string, string, number, string, number]>(`
        SELECT e.session_id, e.sequence, e.created_at, leg.kind AS leg_kind, ${BEGUN} AS begun
        FROM session_events e INDEXED BY session_events_history
        CROSS JOIN conversation_legs leg ON leg.session_id = e.session_id
        WHERE e.event_type IN (${HISTORY_EVENT_TYPES})
          AND (e.created_at, e.session_id, e.sequence) < (?, ?, ?)
          AND leg.conversation_id = ? AND leg.kind <> 'objective'
          AND ${isSharedEvent("e", "leg", KEEPS_TASK_OUT)}
        ORDER BY e.created_at DESC, e.session_id DESC, e.sequence DESC
        LIMIT ?
      `)
      .all(...position, conversationId, batch);

    const messages = new Map<string, Map<number, SessionChatMessage>>();
    for (const sessionId of new Set(events.map((event) => event.session_id)))
      messages.set(
        sessionId,
        projectEvents(
          database,
          sessionId,
          events.filter((event) => event.session_id === sessionId),
        ),
      );
    for (const event of events) {
      const message = messages.get(event.session_id)?.get(event.sequence);
      if (message)
        newestFirst.push({ ...message, sessionId: event.session_id, legKind: event.leg_kind });
    }

    const oldest = events.at(-1);
    if (!oldest || events.length < batch) break;
    position = [oldest.created_at, oldest.session_id, oldest.sequence];
  }

  const page = newestFirst.slice(0, limit);
  const oldest = page.at(-1);
  return {
    messages: page.toReversed(),
    before:
      oldest && newestFirst.length > limit
        ? encodePosition([oldest.createdAt, oldest.sessionId, oldest.sequence])
        : null,
  };
}

/**
 * `isHidden`: a reply whose words a model may not be shown. `laterWordsNotShown`: the owner said
 * something after this that it may not be shown either. `hiddenReplyBefore`: the voice said something
 * private before this, which is not among the messages.
 */
export type SharedMessage = SessionChatMessage & {
  isHidden?: true;
  laterWordsNotShown?: true;
  hiddenReplyBefore?: true;
};

type SharedEvent = Pick<EventRow, "sequence" | "begun"> & {
  eventId: string;
  type: string;
  taskId: string | null;
};
export type SharedTurn = { event: SharedEvent; message: SharedMessage };

/**
 * Only what was `spoken` on calls or was not, or only what one lane was asked and answered. To that
 * belong the turns that events of apps began, in either lane: neither thread has them in its context.
 */
export type Part = { spoken?: boolean | undefined; lane?: OperatorLane | undefined };
/**
 * The legs that a part is read from. Only a session itself asks for one of its lanes. It can read it
 * if that is withheld from the others too, or if somebody called there, so that it is no leg any
 * more. The threads of both lanes begin with a Reset.
 */
export const LEGS_FOR = ({ lane }: Part) =>
  lane
    ? `(SELECT s.session_id, 0 AS withheld, max(coalesce(l.cleared_through_sequence, 0),
          coalesce(b.context_start_sequence, 0)) AS cleared_through_sequence
        FROM sessions s LEFT JOIN conversation_legs l ON l.session_id = s.session_id
        LEFT JOIN operator_thread_bindings b
          ON b.voice_session_id = s.session_id AND b.lane = 'work' AND b.status = 'active')`
    : "conversation_legs";
export const IS_PART = (event: string, { spoken, lane }: Part) =>
  [
    "1",
    ...(spoken === undefined ? [] : [`${event}.event_id ${spoken ? "" : "NOT"} GLOB 'voice:*'`]),
    ...(lane
      ? [
          `${event}.event_id NOT GLOB 'voice:*'`,
          `(${IS_IN_LANE(event, lane)} OR ${EVENT_BEHIND(event)} IS NOT NULL)`,
        ]
      : []),
  ].join(" AND ");

/** What one leg shares with the others up to an event, oldest first. A model reads it, so what a
 * Reset cleared is not there. The owner finds it in `readConversationHistory` or the session. */
export const readSharedMessages = (
  database: Database,
  sessionId: string,
  through?: number,
): SharedMessage[] =>
  readSharedTurns(database, sessionId, { through }).turns.map(({ message }) => message);

/**
 * The same for a part of the leg, with the event behind each message: what came after one event, and
 * of that only the `newest` events, only what was `spoken` on calls or was not, only the requests of
 * one `lane` with their answers, or only the events that are named. `isAll` says whether nothing
 * older is left in that part.
 */
export function readSharedTurns(
  database: Database,
  sessionId: string,
  {
    after = 0,
    through = Number.MAX_SAFE_INTEGER,
    newest = -1,
    spoken,
    lane,
    sequences,
  }: Part & {
    after?: number;
    through?: number;
    newest?: number;
    sequences?: Iterable<number>;
  },
): { turns: SharedTurn[]; isAll: boolean } {
  const cleared = readCleared(database, sessionId);
  const found = database
    .query<SharedEvent, (string | number)[]>(`
      SELECT e.sequence, e.event_id AS eventId, ${BEGUN} AS begun, e.event_type AS type,
        json_extract(e.envelope_json, '$.taskId') AS taskId
      FROM session_events e JOIN ${LEGS_FOR({ lane })} leg ON leg.session_id = e.session_id
      WHERE e.session_id = ? AND e.sequence > ? AND e.sequence <= ?
        AND e.event_type IN (${HISTORY_EVENT_TYPES}) AND ${IS_PART("e", { spoken, lane })}
        ${sequences ? "AND e.sequence IN (SELECT value FROM json_each(?))" : ""}
        AND ${isSharedEvent("e", "leg", (hidden) => KEEPS_TASK_OUT_OF_RECAPS(database, hidden))}
      ORDER BY e.sequence DESC LIMIT ?
    `)
    .all(sessionId, after, through, ...(sequences ? [JSON.stringify([...sequences])] : []), newest)
    .toReversed();
  const isAll = newest < 0 || found.length < newest;
  const events = found.filter((event) => !cleared.hides(event));
  if (events.length === 0) return { turns: [], isAll };
  const messages = projectEvents(database, sessionId, events);
  const isHidden = hiddenReplies(database, sessionId);
  const saidByOwner = events.filter(({ sequence }) => messages.get(sequence)?.role === "user");
  const marked = ownerTurnsBeforeHidden(
    database,
    sessionId,
    saidByOwner.map(({ eventId }) => eventId),
    { cleared, withTyped: !spoken },
  );
  const isAfterHidden = turnsAfterHidden(database, sessionId, events.toReversed());
  const turns = events.flatMap((event) => {
    const message: SharedMessage | undefined = messages.get(event.sequence);
    if (!message) return [];
    message.text = withoutLookedUp(
      database,
      sessionId,
      event.taskId ?? event.eventId,
      message.text,
    );
    if (isHidden(event)) message.isHidden = true;
    if (marked.has(event.eventId)) message.laterWordsNotShown = true;
    if (isAfterHidden.has(event)) message.hiddenReplyBefore = true;
    return { event, message };
  });
  return { turns, isAll };
}
