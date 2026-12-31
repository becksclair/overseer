import type { Database } from "bun:sqlite";
import type { LateBackground } from "@overseer/operator-contract";
import { asCarried, joinSources } from "@overseer/protocol";
import { z } from "zod";
import { scrubOwnerPointerText } from "./context-pointers.ts";
import { EVENT_BEHIND, EVENT_TASK } from "./main-conversation.ts";
import { clockIn } from "./owner-clock.ts";
import {
  CANCELLED_BY_OWNER,
  drawsOnOutside,
  END_REASON,
  endOf,
  type Failure,
} from "./said-elsewhere.ts";

/*
 * Of a turn that an event began the threads keep nothing, and she can have acted in it before it
 * broke off. So whatever comes next is told of it, also on a call and at the next event.
 */

/** What one prompt told: the events of the ends. */
const markSchema = z.object({ failedEvents: z.array(z.number()) });

/**
 * The turns of a session that events began and that failed or were ended, with what she had done by
 * then. Undefined if there is none that `told` leaves out. With `since`, only those from then on.
 */
export function readFailedEvents(
  database: Database,
  sessionId: string,
  {
    told = [],
    since = "",
    timeZone,
  }: { told?: readonly unknown[]; since?: string | undefined; timeZone?: string | undefined },
): (LateBackground & { text: string; stated: readonly string[] }) | undefined {
  const known = told.flatMap((mark) => markSchema.safeParse(mark).data?.failedEvents ?? []);
  const failures = database
    .query<Failure & { sequence: number; at: string; shown: string }, [string, string, string]>(`
      SELECT * FROM (
        SELECT e.sequence, e.created_at AS at, ${EVENT_TASK("e")} AS taskId,
          e.envelope_json ->> '$.payload.code' AS code, coalesce(${END_REASON("e")}, '') AS message,
          ${EVENT_BEHIND("e")} AS shown, ${CANCELLED_BY_OWNER("e")} AS isCancelled
        FROM session_events e INDEXED BY session_events_type
        WHERE e.session_id = ?1 AND e.event_type IN ('TaskFailed', 'TaskCancelled')
          AND e.created_at >= ?2
          AND e.sequence > coalesce((SELECT context_start_sequence FROM operator_thread_bindings
            WHERE voice_session_id = ?1 AND lane = 'work' AND status = 'active'), 0)
          AND e.sequence NOT IN (SELECT value FROM json_each(?3))
      ) WHERE shown IS NOT NULL ORDER BY sequence
    `)
    .all(sessionId, since, JSON.stringify(known));
  if (failures.length === 0) return;

  const clock = clockIn(timeZone, true);
  const ends = failures.map((failure) => endOf(database, sessionId, failure, true, timeZone));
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
    told: { failedEvents: failures.map(({ sequence }) => sequence) } satisfies z.infer<
      typeof markSchema
    >,
    untrusted: drawsOnOutside(sources) ? ["background"] : [],
    stated: ends.flatMap(({ stated }) => stated),
  };
}
