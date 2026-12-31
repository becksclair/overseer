import type { Database } from "bun:sqlite";
import type { LateBackground } from "@overseer/operator-contract";
import { asCarried, joinSources } from "@overseer/protocol";
import { z } from "zod";
import { scrubOwnerPointerText } from "./context-pointers.ts";
import { EVENT_BEHIND, EVENT_TASK } from "./main-conversation.ts";
import { clockIn } from "./owner-clock.ts";
import {
  CANCELLED_BY_OWNER,
  conversationOf,
  drawsOnOutside,
  END_REASON,
  endOf,
  type Failure,
  isShared,
} from "./said-elsewhere.ts";
import { lentSources } from "./source-labels.ts";

/*
 * Of a turn that an event began the threads keep nothing, and she can have acted in it before it
 * broke off. So whatever comes next is told of it, also on a call and at the next event.
 */

/** What one prompt told: the events of the ends, as `session:sequence`. */
const markSchema = z.object({ failedEvents: z.array(z.string()) });

/**
 * The turns that events began and that failed or were ended, with what she had done by then. An
 * event's turn runs on the device that the owner used last, so they are those of the whole
 * conversation that the session may read, or with `onlyHere` its own. Undefined if there is none
 * that `told` leaves out. With `since`, only those from then on.
 */
export function readFailedEvents(
  database: Database,
  sessionId: string,
  {
    told = [],
    since = "",
    onlyHere = false,
    timeZone,
  }: {
    told?: readonly unknown[];
    since?: string | undefined;
    onlyHere?: boolean;
    timeZone?: string | undefined;
  },
): (LateBackground & { text: string; stated: readonly string[] }) | undefined {
  const known = told.flatMap((mark) => markSchema.safeParse(mark).data?.failedEvents ?? []);
  const conversationId = onlyHere ? undefined : conversationOf(database, sessionId);
  const others = conversationId === undefined ? [] : [conversationId];
  const failures = database
    .query<
      Failure & { sessionId: string; mark: string; at: string; shown: string },
      [string, string, string, ...string[]]
    >(`
      SELECT * FROM (
        SELECT e.session_id AS sessionId, e.session_id || ':' || e.sequence AS mark,
          e.created_at AS at, ${EVENT_TASK("e")} AS taskId,
          e.envelope_json ->> '$.payload.code' AS code, coalesce(${END_REASON("e")}, '') AS message,
          ${EVENT_BEHIND("e")} AS shown, ${CANCELLED_BY_OWNER("e")} AS isCancelled
        FROM session_events e INDEXED BY session_events_type
        ${others.length ? "LEFT JOIN conversation_legs leg ON leg.session_id = e.session_id" : ""}
        WHERE e.session_id IN (SELECT ?1
            ${others.length ? "UNION SELECT session_id FROM conversation_legs WHERE conversation_id = ?4 AND kind <> 'objective'" : ""})
          AND e.event_type IN ('TaskFailed', 'TaskCancelled') AND e.created_at >= ?2
          AND e.sequence > coalesce((SELECT context_start_sequence FROM operator_thread_bindings
            WHERE voice_session_id = e.session_id AND lane = 'work' AND status = 'active'), 0)
          ${others.length ? `AND (e.session_id = ?1 OR ${isShared(database)})` : ""}
          AND mark NOT IN (SELECT value FROM json_each(?3))
      ) WHERE shown IS NOT NULL ORDER BY at, mark
    `)
    .all(sessionId, since, JSON.stringify(known), ...others);
  if (failures.length === 0) return;

  const clock = clockIn(timeZone, true);
  const ends = failures.map((failure) => {
    const end = endOf(database, failure.sessionId, failure, true, timeZone);
    return failure.sessionId === sessionId ? end : { ...end, sources: lentSources(end.sources) };
  });
  /** When each of these happened, so that the same one is told once. */
  const lines = new Map<string, string[]>();
  for (const [index, { at, shown }] of failures.entries()) {
    const { from, text }: { from: string; text: string } = JSON.parse(shown);
    const line = `After an event of ${from}: ${scrubOwnerPointerText(text)}. ${ends[index]!.text}`;
    lines.set(line, [...(lines.get(line) ?? []), `${clock.day(at)}, ${clock.time(at)}`]);
  }
  const sources = joinSources(ends.map((end) => end.sources));
  return {
    text: [
      `Turns of yours that an event began and that broke off, which this conversation does not have. The times are in ${clock.zone}.`,
      ...[...lines].map(
        ([line, times]) =>
          `- ${times.length > 1 ? `${times.length} times, last on ` : ""}${times.at(-1)}: ${line}`,
      ),
    ].join("\n"),
    sources: asCarried(sources),
    told: { failedEvents: failures.map(({ mark }) => mark) } satisfies z.infer<typeof markSchema>,
    untrusted: drawsOnOutside(sources) ? ["background"] : [],
    stated: ends.flatMap(({ stated }) => stated),
  };
}
