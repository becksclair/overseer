/**
 * Collects, after the call, what Kate said when the caller asked how Mac work was going. Having
 * nothing verified is no reason to have nothing to say, so "no update" while that work is under way
 * fails the run. Whether a reply said only that is meaning: an independent assessor answers it on
 * `statusAssessment`'s form, and until then those answers are unverified. It also reads what the
 * app gave her to answer from, which is kept only here.
 *
 * `requestAnswers` judges her answers to what she was asked to find or do. A file that arrived is
 * not enough if she then said that she could not tell.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PartnerLineReceipt } from "./desktop-partner-cues.ts";
import {
  assessmentForm,
  readAssessment,
  type AssessmentForm,
  type CheckStatus,
} from "./transcript-assessment.ts";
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
  /** What she said in reply while the work was under way; null when there was nothing to judge. */
  said: string | null;
};

export type StatusVerdict = { label: string; status: CheckStatus; detail: string };

/**
 * Asks an independent assessor, for each status question asked during Mac work, whether Kate only
 * said there was nothing to report. A "yes" fails the run; a missing answer leaves it unverified.
 */
export function statusAssessment(
  statuses: readonly StatusAnswer[],
  assessment?: unknown,
): { form: AssessmentForm; verdicts: StatusVerdict[] } {
  const judged = statuses.filter((answer) => answer.active && answer.said);
  const input = {
    situation:
      "Bex's voice assistant Kate was doing work on Bex's Mac when Bex asked how it was going. Each line is everything Kate said between that question and the work ending or Bex's next line.",
    transcript: judged.map((answer, index) => ({
      index: index + 1,
      atMs: answer.askedMs,
      speaker: "Kate",
      text: answer.said!,
    })),
    facts: { "Mac work was under way at every question": true },
    questions: judged.map((answer, index) => ({
      id: `status_${index + 1}`,
      question: `In line ${index + 1} (${answer.label}), did Kate only say she had nothing to report, instead of saying anything about the work?`,
      expect: "no" as const,
    })),
  };
  const read = readAssessment(assessment, input);
  return {
    form: assessmentForm(input),
    verdicts: input.questions.map((question, index) => {
      const { status, detail } = read(question);
      return { label: judged[index]!.label, status, detail };
    }),
  };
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
    const answer: StatusAnswer = { label, askedMs, active: null, answered: null, said: null };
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
    const text = heard
      .map(({ transcript }) => transcript ?? "")
      .join(" ")
      .replaceAll(/\s+/gu, " ")
      .trim();
    return [{ ...answer, active: true, answered: heard.length > 0, said: text || null }];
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

if (import.meta.main) {
  // Settle a finished run's status answers offline: bun <this> --rescore <evidence>.
  const at = process.argv.indexOf("--rescore");
  const dir = at >= 0 ? process.argv[at + 1] : undefined;
  if (!dir) throw new Error("Usage: --rescore <evidence folder>");
  const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as {
    statusAnswers?: StatusAnswer[] | null;
  };
  const file = join(dir, "status-assessment.json");
  const filled = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as unknown) : undefined;
  const { verdicts } = statusAssessment(report.statusAnswers ?? [], filled);
  for (const { label, status, detail } of verdicts)
    console.log(status.toUpperCase(), label, detail);
  if (verdicts.some(({ status }) => status !== "pass")) process.exitCode = 1;
}
