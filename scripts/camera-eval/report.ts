import {
  addUsage,
  NO_USAGE,
  QUESTION_KINDS,
  truthAt,
} from "../../packages/camera-vision/src/index.ts";
import type {
  Approach,
  ClipQuestion,
  QuestionKind,
  RunResult,
  Verdict,
  VisionUsage,
} from "../../packages/camera-vision/src/index.ts";

export interface KindAccuracy {
  correct: number;
  total: number;
}

export interface LatencySummary {
  samples: number;
  p50: number | null;
  p95: number | null;
}

export interface NotCorrectEntry {
  approach: Approach;
  questionId: string;
  kind: QuestionKind;
  verdict: Verdict;
  question: string;
  expected: string;
  given: string;
  reason: string;
  judge: string;
}

export interface ApproachSummary {
  runId: string;
  clipId: string;
  approach: Approach;
  clipDurationMs: number;
  framesOffered: number;
  settings: Readonly<Record<string, string | number | boolean>>;
  correct: number;
  total: number;
  byKind: Record<QuestionKind, KindAccuracy>;
  falseSightings: number;
  latencyMs: LatencySummary;
  firstTextMs: LatencySummary;
  backgroundCostPerMinuteUsd: number | null;
  meanCostPerQuestionUsd: number | null;
  totalCostUsd: number | null;
  backgroundUsage: VisionUsage;
  judgeUsage: VisionUsage;
  notCorrect: NotCorrectEntry[];
}

export interface RunSummary {
  version: 1;
  approaches: ApproachSummary[];
}

/**
 * Nearest-rank percentile: sort ascending and pick rank ceil(p/100 * n), 1-indexed.
 * No interpolation is performed. Returns null for an empty sample.
 */
export function percentileNearestRank(
  values: readonly number[],
  percentile: number,
): number | null {
  if (!Number.isFinite(percentile) || percentile < 0 || percentile > 100)
    throw new Error("percentile must be between 0 and 100");
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((percentile / 100) * sorted.length)));
  return sorted[rank - 1]!;
}

function summarizeLatency(values: readonly number[]): LatencySummary {
  return {
    samples: values.length,
    p50: percentileNearestRank(values, 50),
    p95: percentileNearestRank(values, 95),
  };
}

function sumUsage(usages: readonly VisionUsage[]): VisionUsage {
  return usages.reduce(addUsage, { ...NO_USAGE });
}

function formatAccuracy(accuracy: KindAccuracy): string {
  if (accuracy.total === 0) return "0/0";
  const percent = Math.round((accuracy.correct / accuracy.total) * 100);
  return `${accuracy.correct}/${accuracy.total} (${percent}%)`;
}

function formatNumber(value: number | null, missing: string): string {
  if (value === null) return missing;
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function formatUsd(value: number | null): string {
  if (value === null) return "unknown";
  const formatted = value.toFixed(6).replace(/\.?0+$/u, "");
  return `$${formatted}`;
}

function escapeCell(value: string): string {
  return value.replace(/\|/gu, "\\|").replace(/\r?\n/gu, " ");
}

function questionMap(questions: readonly ClipQuestion[]): Map<string, ClipQuestion> {
  return new Map(questions.map((question) => [question.id, question]));
}

export function summarizeRuns(
  runs: readonly RunResult[],
  questions: readonly ClipQuestion[] = [],
): RunSummary {
  const byId = questionMap(questions);
  const approaches = runs.map((run): ApproachSummary => {
    const byKind = Object.fromEntries(
      QUESTION_KINDS.map((kind) => [kind, { correct: 0, total: 0 }]),
    ) as Record<QuestionKind, KindAccuracy>;
    let correct = 0;
    let falseSightings = 0;
    const notCorrect: NotCorrectEntry[] = [];
    const latencies: number[] = [];
    const firstTextLatencies: number[] = [];
    const answerUsages: VisionUsage[] = [];

    for (const scored of run.answers) {
      const bucket = byKind[scored.kind];
      bucket.total += 1;
      latencies.push(scored.answer.latencyMs);
      if (scored.answer.firstTextMs !== undefined)
        firstTextLatencies.push(scored.answer.firstTextMs);
      answerUsages.push(scored.answer.usage);
      if (scored.verdict === "correct") {
        correct += 1;
        bucket.correct += 1;
      }
      if (scored.verdict === "false-sighting") falseSightings += 1;
      if (scored.verdict !== "correct") {
        const question = byId.get(scored.questionId);
        const expected = question
          ? (truthAt(question, scored.answer.askedAtMs)?.answer ?? "unknown")
          : "unknown";
        notCorrect.push({
          approach: run.approach,
          questionId: scored.questionId,
          kind: scored.kind,
          verdict: scored.verdict,
          question: question?.text ?? scored.questionId,
          expected,
          given: scored.answer.text,
          reason: scored.reason,
          judge: scored.judge,
        });
      }
    }

    const totalUsage = addUsage(run.backgroundUsage, sumUsage(answerUsages));
    const totalCostUsd = totalUsage.costUsd;
    const backgroundCostPerMinuteUsd =
      run.backgroundUsage.costUsd === null
        ? null
        : run.backgroundUsage.costUsd / (run.clipDurationMs / 60_000);
    const meanCostPerQuestionUsd =
      totalCostUsd === null || run.answers.length === 0 ? null : totalCostUsd / run.answers.length;

    return {
      runId: run.runId,
      clipId: run.clipId,
      approach: run.approach,
      clipDurationMs: run.clipDurationMs,
      framesOffered: run.framesOffered,
      settings: run.settings,
      correct,
      total: run.answers.length,
      byKind,
      falseSightings,
      latencyMs: summarizeLatency(latencies),
      firstTextMs: summarizeLatency(firstTextLatencies),
      backgroundCostPerMinuteUsd,
      meanCostPerQuestionUsd,
      totalCostUsd,
      backgroundUsage: run.backgroundUsage,
      judgeUsage: run.judgeUsage,
      notCorrect,
    };
  });
  return { version: 1, approaches };
}

export function renderMarkdownReport(
  runs: readonly RunResult[],
  questions: readonly ClipQuestion[] = [],
): string {
  const summary = summarizeRuns(runs, questions);
  const kindColumns = QUESTION_KINDS.join(" | ");
  const lines: string[] = [
    "# Camera vision replay report",
    "",
    `| Approach | Overall | ${kindColumns} | False sightings | Latency p50 (ms) | Latency p95 (ms) | First text p50 (ms) | First text p95 (ms) | Background $/min | Mean $/question | Total $ |`,
    `| --- | --- | ${QUESTION_KINDS.map(() => "---").join(" | ")} | --- | --- | --- | --- | --- | --- | --- | --- |`,
  ];

  for (const approach of summary.approaches) {
    const kindCells = QUESTION_KINDS.map((kind) => formatAccuracy(approach.byKind[kind]));
    lines.push(
      [
        `| ${escapeCell(approach.approach)}`,
        formatAccuracy({ correct: approach.correct, total: approach.total }),
        ...kindCells,
        String(approach.falseSightings),
        formatNumber(approach.latencyMs.p50, "n/a"),
        formatNumber(approach.latencyMs.p95, "n/a"),
        formatNumber(approach.firstTextMs.p50, "n/a"),
        formatNumber(approach.firstTextMs.p95, "n/a"),
        formatUsd(approach.backgroundCostPerMinuteUsd),
        formatUsd(approach.meanCostPerQuestionUsd),
        formatUsd(approach.totalCostUsd),
      ].join(" | ") + " |",
    );
  }
  if (summary.approaches.length === 0) lines.push("| (no runs) | 0/0 |");

  lines.push("", "## Not correct answers", "");
  const notCorrect = summary.approaches.flatMap((approach) => approach.notCorrect);
  if (notCorrect.length === 0) {
    lines.push("All answers were correct.");
  } else {
    lines.push(
      "| Approach | Question | Expected | Given | Verdict | Reason |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const entry of notCorrect) {
      lines.push(
        `| ${[
          entry.approach,
          `${entry.questionId}: ${entry.question}`,
          entry.expected,
          entry.given || "(no answer)",
          entry.verdict,
          entry.reason,
        ]
          .map(escapeCell)
          .join(" | ")} |`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function renderJsonSummary(
  runs: readonly RunResult[],
  questions: readonly ClipQuestion[] = [],
): string {
  return `${JSON.stringify(summarizeRuns(runs, questions), null, 2)}\n`;
}
