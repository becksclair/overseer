/**
 * Judges, after the call, what Kate said when the caller asked how Mac work was going. Having
 * nothing verified is no reason to have nothing to say, so "no update" while that work is under way
 * fails the run. It also reads what the app gave her to answer from, which is kept only here.
 *
 * `requestAnswers` judges her answers to what she was asked to find or do. A file that arrived is
 * not enough if she then said that she could not tell.
 */
import { existsSync, readFileSync } from "node:fs";
import type { PartnerLineReceipt } from "./desktop-partner-cues.ts";
import type { ExpectedAnswer, UtteranceEvent } from "./voice-desktop-harness-evidence.ts";
import type { TraceRow } from "./voice-desktop-harness-interruptions.ts";

export type StatusAnswer = {
  label: string;
  /** In milliseconds since the caller joined. */
  askedMs: number;
  /** A request was dispatched and not over when the caller asked. Null without a whole trace. */
  active: boolean | null;
  /** Kate spoke before that work, or the caller's next line, ended the wait. */
  answered: boolean | null;
  /** She said there was nothing to report. This fails the run. */
  nothing: boolean;
};

const NOTHING = [
  /\bno (?:(?:new|real|further|other|more|verified) )?(?:updates?|news|progress|word)\b/u,
  /\bnothing (?:(?:new|else|much) )?(?:to (?:report|share|tell|say|pass on)|yet|back)\b/u,
  /\b(?:dont|do not|havent|have not) (?:have|got|gotten) (?:any|an|a) (?:\w+ ){0,2}(?:updates?|news|progress|word)\b/u,
  /\b(?:dont|do not|havent|have not) (?:have|got|gotten) anything (?:new|else|yet|back|so far|to (?:report|share|tell|say))\b/u,
  /\b(?:havent|have not) heard\b/u,
  /\bwaiting (?:to hear|(?:on|for) (?:(?:an?|any|the) )?(?:updates?|news|word|status|results?))\b/u,
];

export function saysNothingToReport(text: string): boolean {
  const words = text
    .toLowerCase()
    .replaceAll(/['’]/gu, "")
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ");
  return NOTHING.some((pattern) => pattern.test(words));
}

const ends = ({ kind, status }: TraceRow) =>
  kind === "cancellation" ||
  (kind === "delivery" && status === "final") ||
  (kind === "failure" && status === "failed");

/** One answer for each status question the caller was heard to ask. */
export function statusAnswers({
  trace,
  lines,
  joinedAtMs,
  voiceStartMs,
  voiceEvents,
}: {
  trace: readonly TraceRow[] | undefined;
  lines: readonly PartnerLineReceipt[];
  joinedAtMs: number;
  /** When the first voice event came. The times of `voiceEvents` count from it. */
  voiceStartMs: number;
  voiceEvents: readonly UtteranceEvent[];
}): StatusAnswer[] {
  const spoken = lines.filter(({ firstWordAtMs }) => firstWordAtMs !== null);
  return spoken.flatMap(({ type, label, firstWordAtMs }, index) => {
    if (type !== "status") return [];
    const askedMs = firstWordAtMs!;
    const answer: StatusAnswer = { label, askedMs, active: null, answered: null, nothing: false };
    if (!trace) return [answer];

    const askedAt = joinedAtMs + askedMs;
    const request = trace.findLast(
      ({ kind, status, atMs }) => kind === "request" && status === "start" && atMs <= askedAt,
    );
    const over =
      request &&
      trace.find((row) => row.id === request.id && row.atMs >= request.atMs && ends(row));
    if (!request || (over && over.atMs <= askedAt)) return [{ ...answer, active: false }];

    const next = spoken[index + 1]?.firstWordAtMs;
    const until = Math.min(over?.atMs ?? Infinity, joinedAtMs + (next ?? Infinity));
    // A hum that began before the question can run on into the answer.
    const heard = voiceEvents.filter(
      ({ type: kind, at, endAt }) =>
        kind === "session.output_transcript.delta" &&
        voiceStartMs + (endAt ?? at) >= askedAt &&
        voiceStartMs + at < until,
    );
    const text = heard.map(({ transcript }) => transcript ?? "").join(" ");
    return [
      { ...answer, active: true, answered: heard.length > 0, nothing: saysNothingToReport(text) },
    ];
  });
}

export type RequestAnswer = {
  label: string;
  /** None of the expected words were heard before the caller's next request. */
  missing: string[] | null;
  /** Why no Mac work behind it ended in an answer of its own. */
  failed: string | null;
};

const spelled = (text: string) => text.toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, "");

/**
 * One verdict for each request the caller made, whose answer runs until the next one. It needs a
 * whole trace, because without one a failure would go unseen.
 */
export function requestAnswers({
  trace,
  lines,
  expected,
  joinedAtMs,
  voiceStartMs,
  voiceEvents,
}: Parameters<typeof statusAnswers>[0] & { expected: readonly ExpectedAnswer[] }): RequestAnswer[] {
  if (!trace) throw new Error("No desktop trace");
  const asked = lines.filter(
    ({ type, firstWordAtMs }) => type !== "status" && firstWordAtMs !== null,
  );
  const verdicts = asked.flatMap(({ type, label, firstWordAtMs }, index): RequestAnswer[] => {
    if (type !== "request") return [];
    const from = joinedAtMs + firstWordAtMs!;
    const until = joinedAtMs + (asked[index + 1]?.firstWordAtMs ?? Infinity);
    const started = new Set(
      trace
        .filter(
          ({ kind, status, atMs }) =>
            kind === "request" && status === "start" && atMs >= from && atMs < until,
        )
        .map(({ id }) => id),
    );
    const own = trace.filter(({ id }) => started.has(id));
    const failure = own.find(({ kind, status }) => kind === "failure" && status === "failed");
    const delivered = own.some(({ kind, status }) => kind === "delivery" && status === "final");
    const why = !started.size ? "never started" : delivered ? null : "never finished";
    const heard = spelled(
      voiceEvents
        .filter(
          ({ type: kind, at, endAt }) =>
            kind === "session.output_transcript.delta" &&
            voiceStartMs + (endAt ?? at) >= from &&
            voiceStartMs + at < until,
        )
        .map(({ transcript }) => transcript ?? "")
        .join(" "),
    );
    const says = expected.find(({ line }) => line === label)?.says;
    return [
      {
        label,
        missing: says && !says.some((words) => heard.includes(spelled(words))) ? says : null,
        failed: failure ? (failure.operation ?? "failed") : why,
      },
    ];
  });
  const unasked = expected.filter(({ line }) => !verdicts.some(({ label }) => label === line));
  return [
    ...verdicts,
    ...unasked.map(({ line, says }) => ({ label: line, missing: says, failed: null })),
  ];
}

/**
 * The exact words the app gave her about Mac work: silent `context` and each `reply` to a status
 * question. Null if the app kept none. A last line that was cut off is left out.
 */
export function readStatusReplies(path: string, voiceStartMs: number) {
  if (!existsSync(path)) return null;
  const lines = readFileSync(path, "utf8").split("\n").slice(0, -1);
  return lines.map((line) => {
    const { atMs, kind, content } = JSON.parse(line) as Record<string, unknown>;
    return { at: Number(atMs) - voiceStartMs, kind: String(kind), text: String(content) };
  });
}
