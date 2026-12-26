import type { Database } from "bun:sqlite";
import { voiceTurnLeg } from "@overseer/protocol";
import { readCleared } from "./call-limits.ts";
import type { TaskDispatch } from "./ledger.ts";
import { EVENT_TASK } from "./main-conversation.ts";
import { clockIn, conversationOf, isShared, readLegs } from "./said-elsewhere.ts";
import { voiceStarts } from "./spoken-order.ts";

type Reply = { sequence: number; eventId: string };

/** The replies that this thread gave after a request was made. */
const repliesHere = (database: Database, sessionId: string, taskId: string) => {
  const cleared = readCleared(database, sessionId);
  const replies = database
    .query<Reply & { task: string }, [string, string]>(`
      SELECT e.sequence, e.event_id AS eventId, ${EVENT_TASK("e")} AS task FROM session_events e
      WHERE e.session_id = ?1 AND e.event_type = 'AssistantTurnFinal'
        AND e.event_id NOT GLOB 'voice:*' AND ${EVENT_TASK("e")} IS NOT NULL
        AND e.sequence > (SELECT min(asked.sequence) FROM session_events asked
          INDEXED BY session_events_task_projection
          WHERE asked.session_id = ?1 AND asked.event_type = 'TaskAccepted'
            AND ${EVENT_TASK("asked")} = ?2)
    `)
    .all(sessionId, taskId);
  return new Set(replies.flatMap((reply) => (cleared.hides(reply) ? [] : [reply.task]))).size;
};

/** The replies since then that this thread is told of: on calls and on other devices. */
function repliesElsewhere(database: Database, readerId: string, since: string) {
  const conversationId = conversationOf(database, readerId);
  if (conversationId === undefined) return 0;
  const query = database.query<Reply & { at: string }, [string]>(`
    SELECT e.sequence, e.event_id AS eventId, e.created_at AS at
    FROM session_events e JOIN conversation_legs leg ON leg.session_id = e.session_id
    WHERE e.session_id = ? AND e.event_type = 'AssistantTurnFinal' AND ${isShared(database)}
    ORDER BY e.sequence DESC
  `);
  let count = 0;
  for (const { sessionId, lastAt } of readLegs(database, conversationId)) {
    if (lastAt <= since) continue;
    const cleared = readCleared(database, sessionId);
    const startOf = voiceStarts(database, sessionId);
    for (const reply of query.iterate(sessionId)) {
      if (reply.at <= since) break;
      const isSpoken = voiceTurnLeg(reply.eventId) !== undefined;
      if ((sessionId === readerId && !isSpoken) || cleared.hides(reply)) continue;
      // Speech is recorded when it ends, or later.
      if (startOf(reply.eventId, reply.at) > Date.parse(since)) count += 1;
    }
  }
  return count;
}

const last = (count: number) => (count === 1 ? "last reply" : `last ${count} replies`);

/**
 * For a message that the owner typed and that had to wait: when they wrote it, and which replies
 * came only after that. The thread reads it behind those replies, as if it were an answer to them.
 * Undefined if nothing came in between. Everything is in the ledger, so a restart changes nothing.
 */
export function describeWait(
  database: Database,
  { sessionId, taskId, createdAt }: Pick<TaskDispatch, "sessionId" | "taskId" | "createdAt">,
  { withElsewhere, timeZone }: { withElsewhere: boolean; timeZone: string | undefined },
): string | undefined {
  const here = repliesHere(database, sessionId, taskId);
  const elsewhere = withElsewhere ? repliesElsewhere(database, sessionId, createdAt) : 0;
  if (here + elsewhere === 0) return;
  const replies = [
    here > 0 && `your ${last(here)} here`,
    elsewhere > 0 && `your ${last(elsewhere)} on a call or another device`,
  ];
  const clock = clockIn(timeZone);
  return `The owner wrote this message on ${clock.day(createdAt)} at ${clock.time(createdAt)} (${clock.zone}), and it waited until now. When they wrote it, ${replies.filter(Boolean).join(" and ")} ${here + elsewhere === 1 ? "was" : "were"} not finished yet.`;
}
