import { expect, test } from "bun:test";
import { clipQuestionsSchema } from "../../packages/camera-vision/src/index.ts";
import type {
  RunResult,
  ScoredAnswer,
  VisionUsage,
} from "../../packages/camera-vision/src/index.ts";
import {
  percentileNearestRank,
  renderJsonSummary,
  renderMarkdownReport,
  summarizeRuns,
} from "./report.ts";

const questions = clipQuestionsSchema.parse({
  version: 1,
  clipId: "sample",
  durationMs: 60_000,
  questions: [
    {
      id: "pan",
      kind: "where-now",
      text: "Where is the pan?",
      askAtMs: 5_000,
      askWindow: { fromMs: 0, toMs: 10_000 },
      truths: [
        {
          fromMs: 0,
          toMs: 60_000,
          answer: "On the stove",
          mustConvey: ["stove"],
          evidence: [{ atMs: 1_000, shows: "Pan on stove" }],
        },
      ],
    },
    {
      id: "lid",
      kind: "moved-twice",
      text: "Where is the lid?",
      askAtMs: 15_000,
      askWindow: { fromMs: 0, toMs: 20_000 },
      truths: [
        {
          fromMs: 0,
          toMs: 30_000,
          answer: "In the sink",
          mustConvey: ["sink"],
          evidence: [{ atMs: 1_000, shows: "Lid in sink" }],
        },
        {
          fromMs: 30_000,
          toMs: 60_000,
          answer: "On the counter",
          mustConvey: ["counter"],
          evidence: [{ atMs: 31_000, shows: "Lid on counter" }],
        },
      ],
    },
    {
      id: "cat",
      kind: "never-appeared",
      text: "Where is the cat?",
      askAtMs: 5_000,
      askWindow: { fromMs: 0, toMs: 10_000 },
      truths: [
        {
          fromMs: 0,
          toMs: 60_000,
          answer: "The cat never appeared",
          mustConvey: ["not seen"],
          evidence: [{ atMs: 1_000, shows: "No cat" }],
        },
      ],
    },
    {
      id: "boil",
      kind: "happening",
      text: "Is the water boiling?",
      askAtMs: 5_000,
      askWindow: { fromMs: 0, toMs: 10_000 },
      truths: [
        {
          fromMs: 0,
          toMs: 60_000,
          answer: "Water is boiling",
          mustConvey: ["boiling"],
          evidence: [{ atMs: 1_000, shows: "Bubbles" }],
        },
      ],
    },
  ],
});

function usage(costUsd: number | null): VisionUsage {
  return { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, costUsd };
}

function scored(
  questionId: string,
  kind: ScoredAnswer["kind"],
  verdict: ScoredAnswer["verdict"],
  text: string,
  latencyMs: number,
  costUsd: number | null,
  firstTextMs?: number,
  askedAtMs = 5_000,
): ScoredAnswer {
  return {
    questionId,
    kind,
    verdict,
    reason: `Reason for ${questionId}`,
    judge: "test-judge",
    answer: {
      questionId,
      approach: "latest-frame",
      askedAtMs,
      outcome: "answered",
      text,
      frameIds: [],
      ...(firstTextMs === undefined ? {} : { firstTextMs }),
      latencyMs,
      usage: usage(costUsd),
    },
  };
}

function makeRun(answers: ScoredAnswer[], backgroundUsage = usage(0.12)): RunResult {
  return {
    version: 1,
    runId: "run-1",
    clipId: "sample",
    approach: "latest-frame",
    settings: { fps: 4, fakeVision: true },
    clipDurationMs: 60_000,
    framesOffered: 240,
    answers,
    backgroundUsage,
    judgeUsage: usage(0.05),
  };
}

test("nearest-rank percentiles follow the documented method", () => {
  expect(percentileNearestRank([], 50)).toBeNull();
  expect(percentileNearestRank([40, 10, 30, 20], 50)).toBe(20);
  expect(percentileNearestRank([40, 10, 30, 20], 95)).toBe(40);
  expect(percentileNearestRank([5], 50)).toBe(5);
  expect(() => percentileNearestRank([1], 101)).toThrow();
});

test("summary and markdown report count accuracy, latencies, costs, and non-correct answers", () => {
  const run = makeRun([
    scored("pan", "where-now", "correct", "On the stove", 100, 0.01, 50),
    scored("lid", "moved-twice", "wrong", "In the sink", 300, 0.02, 150, 40_000),
    scored("cat", "never-appeared", "false-sighting", "On the sofa", 500, 0.03),
    scored("boil", "happening", "missed", "I don't see it", 700, 0.04, 350),
  ]);

  const summary = summarizeRuns([run], questions.questions);
  const approach = summary.approaches[0]!;
  expect(approach.correct).toBe(1);
  expect(approach.total).toBe(4);
  expect(approach.byKind["where-now"]).toEqual({ correct: 1, total: 1 });
  expect(approach.byKind["moved-twice"]).toEqual({ correct: 0, total: 1 });
  expect(approach.byKind.order).toEqual({ correct: 0, total: 0 });
  expect(approach.falseSightings).toBe(1);
  expect(approach.latencyMs).toEqual({ samples: 4, p50: 300, p95: 700 });
  expect(approach.firstTextMs).toEqual({ samples: 3, p50: 150, p95: 350 });
  expect(approach.backgroundCostPerMinuteUsd).toBeCloseTo(0.12);
  expect(approach.meanCostPerQuestionUsd).toBeCloseTo(0.055);
  expect(approach.totalCostUsd).toBeCloseTo(0.22);
  expect(approach.notCorrect).toHaveLength(3);
  expect(approach.notCorrect[0]).toMatchObject({
    questionId: "lid",
    question: "Where is the lid?",
    expected: "On the counter",
    given: "In the sink",
    reason: "Reason for lid",
    verdict: "wrong",
  });

  const markdown = renderMarkdownReport([run], questions.questions);
  expect(markdown).toContain("1/4 (25%)");
  expect(markdown).toContain("1/1 (100%)");
  expect(markdown).toContain("0/1 (0%)");
  expect(markdown).toContain("0/0");
  expect(markdown).toContain("| 300 | 700 | 150 | 350 |");
  expect(markdown).toContain("$0.12");
  expect(markdown).toContain("$0.055");
  expect(markdown).toContain("$0.22");
  expect(markdown).toContain("Where is the lid?");
  expect(markdown).toContain("On the counter");
  expect(markdown).toContain("In the sink");
  expect(markdown).toContain("Reason for lid");
  expect(markdown).toContain("On the sofa");
  expect(markdown).toContain("I don't see it");

  const json = JSON.parse(renderJsonSummary([run], questions.questions)) as {
    version: number;
    approaches: Array<{ totalCostUsd: number; notCorrect: unknown[] }>;
  };
  expect(json.version).toBe(1);
  expect(json.approaches[0]!.totalCostUsd).toBeCloseTo(0.22);
  expect(json.approaches[0]!.notCorrect).toHaveLength(3);
});

test("unknown costs stay unknown in markdown and JSON, never zero", () => {
  const run = makeRun(
    [scored("pan", "where-now", "correct", "On the stove", 100, null, 50)],
    usage(null),
  );
  const summary = summarizeRuns([run], questions.questions);
  const approach = summary.approaches[0]!;
  expect(approach.backgroundCostPerMinuteUsd).toBeNull();
  expect(approach.meanCostPerQuestionUsd).toBeNull();
  expect(approach.totalCostUsd).toBeNull();

  const markdown = renderMarkdownReport([run], questions.questions);
  const row = markdown.split("\n").find((line) => line.startsWith("| latest-frame |"));
  expect(row).toBeDefined();
  expect(row).toContain("unknown | unknown | unknown |");
  expect(row).not.toContain("$0");

  const json = JSON.parse(renderJsonSummary([run], questions.questions)) as {
    approaches: Array<{
      backgroundCostPerMinuteUsd: unknown;
      meanCostPerQuestionUsd: unknown;
      totalCostUsd: unknown;
    }>;
  };
  expect(json.approaches[0]!.backgroundCostPerMinuteUsd).toBeNull();
  expect(json.approaches[0]!.meanCostPerQuestionUsd).toBeNull();
  expect(json.approaches[0]!.totalCostUsd).toBeNull();
});

test("a run with zero answers reports empty latency and a non-applicable mean cost", () => {
  const run = makeRun([], usage(0.1));
  const approach = summarizeRuns([run], questions.questions).approaches[0]!;
  expect(approach.total).toBe(0);
  expect(approach.correct).toBe(0);
  expect(approach.latencyMs).toEqual({ samples: 0, p50: null, p95: null });
  expect(approach.firstTextMs).toEqual({ samples: 0, p50: null, p95: null });
  expect(approach.meanCostPerQuestionUsd).toBeNull();
  expect(approach.totalCostUsd).toBeCloseTo(0.1);
  expect(approach.backgroundCostPerMinuteUsd).toBeCloseTo(0.1);
  expect(approach.notCorrect).toEqual([]);

  const markdown = renderMarkdownReport([run], questions.questions);
  expect(markdown).toContain("0/0");
  expect(markdown).toContain("n/a");
  expect(markdown).toContain("unknown");
  expect(markdown).not.toContain("NaN");
  expect(markdown).not.toContain("Infinity");
  expect(markdown).toContain("All answers were correct.");
});
