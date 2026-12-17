import { describe, expect, test } from "bun:test";
import { PERCEIVED_STATES, SOCIAL_ACTIONS } from "../../packages/camera-affect/src/index.ts";
import { AFFECT_SEQUENCE_CATEGORIES } from "./replay.ts";
import {
  renderJsonSummary,
  renderMarkdownReport,
  summarizeAffectRuns,
  type AffectReportInputRow,
} from "./report.ts";
import type { CategoryScore, ReplayScore } from "./score.ts";

function categoryScores(overrides: Partial<Record<string, CategoryScore>> = {}) {
  const scores = Object.fromEntries(
    AFFECT_SEQUENCE_CATEGORIES.map((category) => [
      category,
      { correct: 0, total: 0, accuracy: null },
    ]),
  ) as Record<(typeof AFFECT_SEQUENCE_CATEGORIES)[number], CategoryScore>;
  for (const [category, value] of Object.entries(overrides)) {
    if (value) scores[category as (typeof AFFECT_SEQUENCE_CATEGORIES)[number]] = value;
  }
  return scores;
}

function makeScore(overrides: Partial<ReplayScore> = {}): ReplayScore {
  const actionCounts = Object.fromEntries(SOCIAL_ACTIONS.map((action) => [action, 0])) as Record<
    (typeof SOCIAL_ACTIONS)[number],
    number
  >;
  const stateCounts = Object.fromEntries(PERCEIVED_STATES.map((state) => [state, 0])) as Record<
    (typeof PERCEIVED_STATES)[number],
    number
  >;
  return {
    durationMs: 60_000,
    sequenceCount: 1,
    triggerCount: 3,
    decisionCount: 3,
    failedDecisionCount: 0,
    categoryAccuracy: categoryScores({
      hard_negative: { correct: 1, total: 2, accuracy: 0.5 },
      gradual_fatigue: { correct: 1, total: 1, accuracy: 1 },
    }),
    overallAccuracy: { correct: 2, total: 3, accuracy: 2 / 3 },
    hardNegativeWindows: 2,
    hardNegativeFalseTriggers: 1,
    hardNegativeFalseTriggerRate: 0.5,
    falseDirectInquireCount: 0,
    directInquireCount: 0,
    stateBrierScore: 0.25,
    actionBrierScore: 0.125,
    stateBrierSamples: 3,
    actionBrierSamples: 3,
    onsetLatency: {
      total: 2,
      matched: 1,
      recall: 0.5,
      medianMs: 1_200,
      p90Ms: 1_200,
      meanMs: 1_200,
    },
    totalCostUsd: 0.0004,
    costPerMinuteUsd: 0.0004,
    triggerRatePerMinute: 3,
    ownerGateLeakageCount: 0,
    actionCounts,
    stateCounts,
    ...overrides,
  };
}

describe("affect report rendering", () => {
  test("renders ablation mode and threshold-sweep comparison tables in markdown", () => {
    const rows: AffectReportInputRow[] = [
      {
        label: "default",
        mode: "local-only" as const,
        settings: {},
        score: makeScore(),
      },
      {
        label: "triggerIntervalMs=4000",
        mode: "decisions-text" as const,
        settings: { triggerIntervalMs: 4_000 },
        score: makeScore({
          overallAccuracy: { correct: 3, total: 3, accuracy: 1 },
          falseDirectInquireCount: 1,
          hardNegativeFalseTriggerRate: 0,
          hardNegativeFalseTriggers: 0,
          onsetLatency: {
            total: 2,
            matched: 2,
            recall: 1,
            medianMs: 800,
            p90Ms: 900,
            meanMs: 850,
          },
        }),
      },
      {
        label: "threshold=0.5",
        mode: "decisions-image" as const,
        settings: { threshold: 0.5, note: "pipe|value" },
        score: makeScore({ costPerMinuteUsd: null, totalCostUsd: null }),
      },
    ];

    const markdown = renderMarkdownReport(rows);
    expect(markdown).toContain("# Camera affect offline evaluation report");
    expect(markdown).toContain("| Config | Mode | Overall |");
    expect(markdown).toContain("| default | local-only |");
    expect(markdown).toContain("| triggerIntervalMs=4000 | decisions-text |");
    expect(markdown).toContain("| threshold=0.5 | decisions-image |");
    expect(markdown).toContain("2/3 (67%)");
    expect(markdown).toContain("1/2 (50%)");
    expect(markdown).toContain("0.250");
    expect(markdown).toContain("0.125");
    expect(markdown).toContain("$0.0004");
    expect(markdown).toContain("unknown");
    expect(markdown).toContain("| 1200 | 1200 | 1/2 (50%) |");
    expect(markdown).toContain("hard_negative");
    expect(markdown).toContain("owner_gate_negative");
    expect(markdown).toContain("triggerIntervalMs=4000");
    expect(markdown).toContain("note=pipe\\|value");
    expect(markdown).not.toContain("NaN");
    expect(markdown).not.toContain("Infinity");
  });

  test("renders an empty report without placeholders that look like data", () => {
    const markdown = renderMarkdownReport([]);
    expect(markdown).toContain("(no runs)");
    expect(markdown).not.toContain("NaN");
    expect(markdown).not.toContain("Infinity");
  });

  test("serializes the same rows as JSON with default settings", () => {
    const summary = summarizeAffectRuns([
      { label: "only", mode: "decisions-image", score: makeScore() },
    ]);
    expect(summary.version).toBe(1);
    expect(summary.rows[0]!.settings).toEqual({});

    const parsed = JSON.parse(
      renderJsonSummary([
        {
          label: "only",
          mode: "decisions-image",
          settings: { triggerIntervalMs: 2_000 },
          score: makeScore(),
        },
      ]),
    ) as {
      version: number;
      rows: Array<{ label: string; mode: string; settings: Record<string, unknown> }>;
    };
    expect(parsed.version).toBe(1);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]).toMatchObject({
      label: "only",
      mode: "decisions-image",
      settings: { triggerIntervalMs: 2_000 },
    });
  });
});
