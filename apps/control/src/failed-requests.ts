import type { Database } from "bun:sqlite";
import type { LateBackground, OperatorLane } from "@overseer/operator-contract";
import { areNamed, asCarried, joinSources } from "@overseer/protocol";
import { z } from "zod";
import { readCleared } from "./call-limits.ts";
import { scrubOwnerPointerText } from "./context-pointers.ts";
import { ASKED_BY_CALLER, EVENT_TASK } from "./main-conversation.ts";
import { IS_IN_LANE } from "./operator-lanes.ts";
import { clockIn } from "./owner-clock.ts";
import {
  beginning,
  CANCELLED_BY_OWNER,
  drawsOnOutside,
  END_REASON,
  endOf,
  type Failure,
  historyThrough,
  MESSAGE_BYTES,
  openableOwn,
  requestsInThread,
  SAID_BYTES,
  STOPPED,
  wasSent,
} from "./said-elsewhere.ts";
import { askedSources, isHiddenTask, LATER_WORDS_NOT_SHOWN } from "./source-labels.ts";
import { hiddenAfterTurns } from "./spoken-order.ts";

/*
 * Of a request that failed or that Overseer stopped, a Brain thread holds what was asked, or nothing
 * if that never got there. The reason is only in the ledger and in the chat, and what was asked for
 * on a call may have ended after it, so the next typed request brings it. What was told is recorded
 * with the prompt that carried it, as in `said-elsewhere.ts`.
 */

/** What one prompt told: the events of the failures. */
const markSchema = z.object({ failed: z.array(z.number()) });

/** The thread has the whole of a request that was sent, so its beginning is enough to name it. */
const NAMED_BY = 300;
const moreCharacters = (left: number) => `${left} more characters`;

/** Only what was typed is stored with the words as they were sent. */
const typedRequest = (event: string, column = "envelope_json") => `(
  SELECT accepted.${column}
  FROM session_events accepted INDEXED BY session_events_task_projection
  WHERE accepted.session_id = ${event}.session_id AND accepted.event_type = 'TaskAccepted'
    AND ${EVENT_TASK("accepted")} = ${EVENT_TASK(event)} AND accepted.sequence < ${event}.sequence
    AND accepted.envelope_json ->> '$.payload.submission.text' IS NOT NULL
  ORDER BY accepted.sequence DESC LIMIT 1)`;

/** The connection of the call that asked for it, unless an outside caller did. */
const askedOnCall = (event: string) => `(
  SELECT d.provider_session_id FROM delegations d
  WHERE d.session_id = ${event}.session_id AND d.task_id = ${EVENT_TASK(event)}
    AND NOT EXISTS (SELECT 1 FROM command_receipts receipt
      WHERE receipt.command_id = d.command_id AND ${ASKED_BY_CALLER("receipt")}))`;

const IS_LOOKUP = ["Contact", "Drive", "Window"]
  .map((what) => `receipt.envelope_json ->> '$.requires${what}Selection' = 1`)
  .concat("receipt.envelope_json ->> '$.requiresDesktopDispatch' = 1")
  .join(" OR ");

/**
 * The requests that a thread of a session had, itself or in the history that it began with, that
 * failed or were stopped, and that it has not heard of. One that the owner cancelled is not among
 * them. Undefined if there is none. `stated` are the approvals of which it says what became, or the
 * results of `workersToldOf` beside it do. `requests` are the typed ones it names, and `signed` the
 * words that are not shown and of which it says that they followed one of them.
 */
export function readFailedRequests(
  database: Database,
  {
    sessionId,
    lane = "work",
    timeZone,
  }: { sessionId: string; lane?: OperatorLane; timeZone?: string | undefined },
  told: readonly unknown[],
  workersToldOf?: ReadonlySet<string>,
):
  | (LateBackground & {
      stated: readonly string[];
      requests: ReadonlySet<number>;
      signed: readonly number[];
    })
  | undefined {
  const known = told.flatMap((mark) => markSchema.safeParse(mark).data?.failed ?? []);
  const isHeard = (event: string) => `(${event}.sequence <= ?3 OR ${IS_IN_LANE(event, lane)})`;
  // A typed request that was answered since has told of the failures before it, or an older version
  // left them out and they are long past. A lookup has a prompt of its own and tells nothing.
  const failures = database
    .query<
      Failure & {
        sequence: number;
        at: string;
        request: string;
        askedAt: string | null;
        /** Of a typed request. */
        requestSequence: number | null;
        call: string | null;
      },
      [string, string, number]
    >(`
      SELECT * FROM (
        SELECT e.sequence, e.created_at AS at, ${EVENT_TASK("e")} AS taskId,
          e.envelope_json ->> '$.payload.code' AS code,
          ${END_REASON("e")} AS message,
          coalesce(${typedRequest("e")} ->> '$.payload.submission.text',
            (SELECT instruction FROM task_dispatches
              WHERE session_id = ?1 AND task_id = ${EVENT_TASK("e")})) AS request,
          ${typedRequest("e")} ->> '$.createdAt' AS askedAt,
          ${typedRequest("e", "sequence")} AS requestSequence,
          ${askedOnCall("e")} AS call
        FROM session_events e INDEXED BY session_events_type
        WHERE e.session_id = ?1 AND (e.event_type = 'TaskFailed' OR ${STOPPED("e")})
          AND ${isHeard("e")}
          AND e.sequence > max(
            coalesce((SELECT context_start_sequence FROM operator_thread_bindings
              WHERE voice_session_id = ?1 AND lane = 'work' AND status = 'active'), 0),
            coalesce((SELECT answered.sequence
              FROM session_events answered INDEXED BY session_events_type
              WHERE answered.session_id = ?1 AND answered.event_type = 'TaskCompleted'
                AND ${typedRequest("answered")} IS NOT NULL AND ${isHeard("answered")}
                AND NOT EXISTS (SELECT 1 FROM command_receipts receipt
                  WHERE receipt.command_id = answered.command_id AND (${IS_LOOKUP}))
              ORDER BY answered.sequence DESC LIMIT 1), 0))
          AND e.sequence NOT IN (SELECT value FROM json_each(?2))
          AND NOT ${CANCELLED_BY_OWNER("e")}
      ) WHERE requestSequence IS NOT NULL OR call IS NOT NULL ORDER BY sequence
    `)
    .all(sessionId, JSON.stringify(known), historyThrough(told));
  if (failures.length === 0) return;

  const requests = new Set(failures.flatMap(({ requestSequence }) => requestSequence ?? []));
  const hidden = hiddenAfterTurns(database, sessionId, requests, {
    cleared: readCleared(database, sessionId),
    withTyped: true,
  });
  const clock = clockIn(timeZone, true);
  const ends = failures.map((failure) =>
    endOf(database, sessionId, failure, false, timeZone, workersToldOf),
  );
  const inThread = requestsInThread(database, sessionId, lane);
  const has = (failure: Failure) => wasSent(failure) && inThread.has(failure.taskId ?? "");
  const openable = openableOwn(database, sessionId, requests);
  const unsent = failures.filter((failure) => !has(failure)).length;
  const limit = Math.min(MESSAGE_BYTES, Math.floor(SAID_BYTES / (unsent || 1)));
  /** When each of these happened, so that the same one is told once. */
  const lines = new Map<string, string[]>();
  const drawn = ends.map((end) => end.sources);
  const nameOf = (failure: (typeof failures)[number]) => {
    const { taskId, request, requestSequence, at, askedAt, call } = failure;
    const isTyped = askedAt !== null;
    if (!isTyped) {
      // Her voice wrote what a call asked for, so that can repeat what the call drew on.
      const asked = isHiddenTask(database, sessionId, taskId)
        ? "kept-out"
        : askedSources(database, sessionId, call!);
      if (!areNamed(asked)) return "Something that a call asked for, which is not repeated here";
      drawn.push(asked);
    }
    const words = scrubOwnerPointerText(request, { preserveNewlines: true });
    const left = words.length - NAMED_BY;
    // The chat keeps the whole of what was typed. Only what the thread does not have has to be
    // opened to read it, and what is kept from later models does not open.
    const opens = requestSequence !== null && openable.has(requestSequence);
    const { text, more } = !has(failure)
      ? beginning(words, limit, askedAt ?? at, opens ? undefined : moreCharacters)
      : left > 0
        ? { text: words.slice(0, NAMED_BY), more: moreCharacters(left) }
        : { text: words };
    return `${JSON.stringify(text)}${more ? ` (${more})` : ""}${isTyped ? "" : ", asked for on a call"}`;
  };
  for (const [index, failure] of failures.entries()) {
    const { at, requestSequence } = failure;
    const isFollowed = requestSequence !== null && hidden.get(requestSequence)?.length;
    const line = `${nameOf(failure)}${wasSent(failure) ? "." : " never reached you."} ${ends[index]!.text}${isFollowed ? ` ${LATER_WORDS_NOT_SHOWN}` : ""}`;
    lines.set(line, [...(lines.get(line) ?? []), `${clock.day(at)}, ${clock.time(at)}`]);
  }
  const sources = joinSources(drawn);
  return {
    text: [
      `Requests that the owner typed here or made on a call, and that ended without an answer, which you were not told of before. Something that was said elsewhere can have come after one of them, so compare the times, which are in ${clock.zone}.`,
      ...[...lines].map(
        ([line, times]) =>
          `- ${times.length > 1 ? `${times.length} times, last on ` : ""}${times.at(-1)}: ${line}`,
      ),
    ].join("\n"),
    sources: asCarried(sources),
    told: { failed: failures.map(({ sequence }) => sequence) } satisfies z.infer<typeof markSchema>,
    untrusted: drawsOnOutside(sources) ? ["background"] : [],
    stated: ends.flatMap(({ stated }) => stated),
    requests,
    signed: [...hidden.values()].flat(),
  };
}
