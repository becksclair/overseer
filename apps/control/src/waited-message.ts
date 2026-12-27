import type { Database } from "bun:sqlite";
import { voiceTurnLeg } from "@overseer/protocol";
import { readCleared } from "./call-limits.ts";
import type { TaskDispatch } from "./ledger.ts";
import { EVENT_TASK, HISTORY_EVENT_TYPES } from "./main-conversation.ts";
import { clockIn } from "./owner-clock.ts";
import { conversationOf, isShared } from "./said-elsewhere.ts";
import { callOf, LATER_WORDS_NOT_SHOWN } from "./source-labels.ts";
import { hiddenAfterTurns, voiceStarts } from "./spoken-order.ts";

/** Where the owner's request is in the events of its session. */
const askedAt = (database: Database, sessionId: string, taskId: string) =>
  database
    .query<{ sequence: number }, [string, string]>(`
      SELECT sequence FROM session_events e
        INDEXED BY session_events_task_projection
      WHERE session_id = ? AND event_type = 'TaskAccepted' AND ${EVENT_TASK("e")} = ?
      ORDER BY sequence LIMIT 1
    `)
    .get(sessionId, taskId)?.sequence;

/** The owner's words that no model is shown and that have followed this request until now. */
export function hiddenAfterRequest(
  database: Database,
  { sessionId, taskId }: Pick<TaskDispatch, "sessionId" | "taskId">,
): readonly number[] {
  const asked = askedAt(database, sessionId, taskId);
  if (asked === undefined) return [];
  const cleared = readCleared(database, sessionId);
  const found = hiddenAfterTurns(database, sessionId, [asked], { cleared, withTyped: true });
  return found.get(asked) ?? [];
}

/** The requests that this thread answered after this one was made. */
const answeredHere = (database: Database, sessionId: string, asked: number) => {
  const cleared = readCleared(database, sessionId);
  const replies = database
    .query<{ sequence: number; eventId: string; task: string }, [string, number]>(`
      SELECT e.sequence, e.event_id AS eventId, ${EVENT_TASK("e")} AS task FROM session_events e
      WHERE e.session_id = ? AND e.sequence > ? AND e.event_type = 'AssistantTurnFinal'
        AND e.event_id NOT GLOB 'voice:*' AND ${EVENT_TASK("e")} IS NOT NULL
    `)
    .all(sessionId, asked);
  return new Set(replies.flatMap((reply) => (cleared.hides(reply) ? [] : [reply.task])));
};

const NONE_ELSEWHERE = { count: 0, isExact: true, isExactHere: true };
/**
 * How many replies this thread is told of came since then, on calls and on other devices. The result
 * of a request from a call can be written and spoken, so of each call the larger number counts, and
 * of one here only what is more than the results that count here already. Nothing says which words
 * told which result, so a count with a call in it is not `isExact`. Nor is that of the results here
 * once anything was spoken on their call, as that can have been something else.
 */
function countElsewhere(
  database: Database,
  readerId: string,
  since: string,
  here: ReadonlySet<string>,
) {
  const conversationId = conversationOf(database, readerId);
  if (conversationId === undefined) return NONE_ELSEWHERE;
  const replies = database
    .query<
      { sessionId: string; sequence: number; eventId: string; at: string; task: string | null },
      [string, string]
    >(`
      SELECT e.session_id AS sessionId, e.sequence, e.event_id AS eventId, e.created_at AS at,
        ${EVENT_TASK("e")} AS task
      FROM session_events e INDEXED BY session_events_history
      JOIN conversation_legs leg ON leg.session_id = e.session_id
      WHERE e.event_type IN (${HISTORY_EVENT_TYPES}) AND e.event_type = 'AssistantTurnFinal'
        AND e.created_at > ? AND leg.conversation_id = ? AND leg.kind <> 'objective'
        AND ${isShared(database)}
    `)
    .all(since, conversationId);

  const askedOn = database.query<{ leg: string }, [string, string]>(
    "SELECT provider_session_id AS leg FROM delegations WHERE session_id = ? AND task_id = ?",
  );
  const typed = new Set<string>();
  const calls = new Map<string, { isHere: boolean; spoken: number; written: Set<string> }>();
  const sessions = new Map(
    [...new Set(replies.map(({ sessionId }) => sessionId))].map((id) => [
      id,
      { cleared: readCleared(database, id), startOf: voiceStarts(database, id) },
    ]),
  );
  for (const reply of replies) {
    const { sessionId, eventId, task } = reply;
    const { cleared, startOf } = sessions.get(sessionId)!;
    if (cleared.hides(reply)) continue;
    const isHere = sessionId === readerId;
    const spokenOn = voiceTurnLeg(eventId);
    // Speech is recorded when it ends, or later.
    if (spokenOn !== undefined && startOf(eventId, reply.at) <= Date.parse(since)) continue;
    if (spokenOn === undefined && isHere && !here.has(task ?? "")) continue;
    const leg = spokenOn ?? (task ? askedOn.get(sessionId, task)?.leg : undefined);
    if (leg === undefined) {
      if (!isHere) typed.add(task ?? eventId);
      continue;
    }
    const key = JSON.stringify([sessionId, callOf(database, sessionId, leg)]);
    const call = calls.get(key) ?? { isHere, spoken: 0, written: new Set() };
    calls.set(key, call);
    if (spokenOn === undefined) call.written.add(task!);
    else call.spoken += 1;
  }
  const onCalls = [...calls.values()].reduce(
    (count, { isHere, spoken, written }) =>
      count + (isHere ? Math.max(0, spoken - written.size) : Math.max(spoken, written.size)),
    0,
  );
  return {
    count: typed.size + onCalls,
    isExact: onCalls === 0,
    isExactHere: [...calls.values()].every(
      ({ isHere, spoken, written }) => !isHere || spoken === 0 || written.size === 0,
    ),
  };
}

const last = (count: number, isExact = true) =>
  count === 1
    ? `${isExact ? "" : "at least "}your last reply`
    : `${isExact ? "" : "about "}your last ${count} replies`;

/**
 * For a message that the owner typed and that had to wait: when they wrote it, and which replies
 * came only after that. The thread reads it behind those replies, as if it were an answer to them.
 * It also says if words that are not shown followed the message. Undefined if there was neither.
 * `hidden` names those words. Everything is in the ledger, so a restart changes nothing.
 */
export function describeWait(
  database: Database,
  { sessionId, taskId, createdAt }: Pick<TaskDispatch, "sessionId" | "taskId" | "createdAt">,
  { withElsewhere, timeZone }: { withElsewhere: boolean; timeZone: string | undefined },
): { text: string; hidden: readonly number[] } | undefined {
  const asked = askedAt(database, sessionId, taskId);
  if (asked === undefined) return;
  const answered = answeredHere(database, sessionId, asked);
  const here = answered.size;
  const elsewhere = withElsewhere
    ? countElsewhere(database, sessionId, createdAt, answered)
    : NONE_ELSEWHERE;
  const hidden = hiddenAfterRequest(database, { sessionId, taskId });
  const count = here + elsewhere.count;
  if (count === 0 && hidden.length === 0) return;
  const replies = [
    here > 0 && `${last(here, elsewhere.isExactHere)} here`,
    elsewhere.count > 0 &&
      `${last(elsewhere.count, elsewhere.isExact)} on a call or another device`,
  ];
  const clock = clockIn(timeZone);
  const missing = `When they wrote it, ${replies.filter(Boolean).join(" and ")} ${count === 1 ? "was" : "were"} not finished yet.`;
  const text = [
    `The owner wrote this message on ${clock.day(createdAt)} at ${clock.time(createdAt)} (${clock.zone}), and it waited until now.`,
    ...(count > 0 ? [missing] : []),
    ...(hidden.length > 0 ? [LATER_WORDS_NOT_SHOWN] : []),
  ].join(" ");
  return { text, hidden };
}
