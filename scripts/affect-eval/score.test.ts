import { describe, expect, test } from "bun:test";
import {
  NO_USAGE,
  PERCEIVED_STATES,
  normalizeActionProbabilities,
  normalizeStateProbabilities,
  type AffectDecision,
  type AffectTriggerSnapshot,
} from "../../packages/camera-affect/src/index.ts";
import {
  type EffectiveActionRecord,
  type OwnerSegment,
  type ReplayDecisionRecord,
  type ReplayTrace,
  type ReplayWindow,
} from "./replay.ts";
import { brierScore, scoreReplay, scoreReplayBatch } from "./score.ts";

function snapshot(atMs: number): AffectTriggerSnapshot {
  return {
    atMs,
    reason: "sustained_delta",
    persistenceMs: 4_000,
    baselineReady: true,
    baselineSampleCount: 40,
    deltas: {
      smileDelta: 0,
      frownDelta: 0,
      browFurrowDelta: 0,
      browInnerUpDelta: 0,
      squintDelta: 0,
      jawOpenDelta: 0,
      eyeClosureDelta: 0,
      headPitchDroopDeg: 0,
      gazeAwayRatio: 0,
    },
    fatigue: {
      perclos30s: 0,
      slowBlinkCount30s: 0,
      meanBlinkDurationMs: 160,
      yawnCount60s: 0,
      headDroopSustainedMs: 0,
    },
    microExpressions: [],
    contradictions: [],
    hypotheses: [{ state: "tired", score: 0.8, evidence: ["eyes look heavy"] }],
    uncertainty: 0.2,
    acousticSummary: {
      speechMaskedRatio: 0,
      longPauseMs: 0,
      pitchFlatness: 0.2,
      sniffleSobBurstCount: 0,
    },
    recentDialogue: [],
    acuteDistressStage1: false,
    observableCues: ["eyes look heavy"],
  };
}

function makeDecision(overrides: Partial<AffectDecision> = {}): AffectDecision {
  const perceivedState = overrides.perceivedState ?? "tired";
  const socialAction = overrides.socialAction ?? "attune";
  const effectiveAction = overrides.effectiveAction ?? socialAction;
  return {
    atMs: overrides.atMs ?? 1_000,
    mode: overrides.mode ?? "local-only",
    perceivedState,
    stateConfidence: overrides.stateConfidence ?? 1,
    stateProbabilities:
      overrides.stateProbabilities ?? normalizeStateProbabilities({ [perceivedState]: 1 }),
    socialAction,
    actionConfidence: overrides.actionConfidence ?? 1,
    actionProbabilities:
      overrides.actionProbabilities ?? normalizeActionProbabilities({ [effectiveAction]: 1 }),
    directInquireVerified: overrides.directInquireVerified ?? false,
    effectiveAction,
    ...(overrides.suppressedReason ? { suppressedReason: overrides.suppressedReason } : {}),
    ...(overrides.cueText ? { cueText: overrides.cueText } : {}),
    latencyMs: overrides.latencyMs ?? 200,
    usage: overrides.usage ?? {
      inputTokens: 10,
      cachedInputTokens: 0,
      outputTokens: 5,
      costUsd: 0.001,
    },
  };
}

interface DecisionSpec {
  triggerAtMs: number;
  decision: AffectDecision;
}

function makeTrace(specs: DecisionSpec[], overrides: Partial<ReplayTrace> = {}): ReplayTrace {
  const decisions: ReplayDecisionRecord[] = specs.map(({ triggerAtMs, decision }) => {
    const effectiveAtMs = triggerAtMs + decision.latencyMs;
    return {
      triggerAtMs,
      snapshot: snapshot(triggerAtMs),
      result: { ok: true, decision },
      decision,
      decisionAtMs: decision.atMs,
      effectiveAtMs,
      latencyMs: decision.latencyMs,
      frameIds: [],
      usage: decision.usage,
    };
  });
  const effectiveActions: EffectiveActionRecord[] = decisions
    .filter((record) => record.decision)
    .map((record) => {
      const decision = record.decision!;
      return {
        effectiveAtMs: record.effectiveAtMs!,
        triggerAtMs: record.triggerAtMs,
        decisionAtMs: record.decisionAtMs!,
        action: decision.effectiveAction,
        perceivedState: decision.perceivedState,
        latencyMs: record.latencyMs,
        decision,
      };
    });
  return {
    sequenceId: "seq",
    mode: "local-only",
    durationMs: 60_000,
    triggers: specs.map((spec) => ({
      atMs: spec.triggerAtMs,
      snapshot: snapshot(spec.triggerAtMs),
    })),
    decisions,
    effectiveActions,
    usage: { ...NO_USAGE, costUsd: 0.006 },
    framesOffered: 0,
    samplesOffered: { visual: 0, acoustic: 0, dialogue: 0 },
    ...overrides,
  };
}

function windowDef(overrides: Partial<ReplayWindow> = {}): ReplayWindow {
  return {
    category: "baseline",
    fromMs: 0,
    toMs: 10_000,
    perceivedState: "focused",
    allowedActions: ["remain_silent"],
    ...overrides,
  };
}

describe("affect score metrics", () => {
  test("multi-class Brier score handles perfect, uniform, wrong and malformed probabilities", () => {
    expect(
      brierScore(normalizeStateProbabilities({ tired: 1 }), { tired: 1 }, PERCEIVED_STATES),
    ).toBeCloseTo(0, 10);
    const uniform = normalizeStateProbabilities(
      Object.fromEntries(PERCEIVED_STATES.map((state) => [state, 1])),
    );
    expect(brierScore(uniform, { tired: 1 }, PERCEIVED_STATES)).toBeCloseTo(0.875, 10);
    expect(
      brierScore(normalizeStateProbabilities({ sad: 1 }), { tired: 1 }, PERCEIVED_STATES),
    ).toBeCloseTo(2, 10);
    expect(brierScore({ a: Number.NaN, b: 1 }, { b: 1 }, ["a", "b"])).toBe(0);
    expect(brierScore({}, {}, [])).toBe(0);
  });

  test("scores state and action probability Brier scores only on decisions inside windows", () => {
    const stateProbabilities = normalizeStateProbabilities({ tired: 0.5, frustrated: 0.5 });
    const actionProbabilities = normalizeActionProbabilities({
      attune: 0.75,
      soft_inquire: 0.25,
    });
    const trace = makeTrace([
      {
        triggerAtMs: 1_000,
        decision: makeDecision({
          perceivedState: "tired",
          socialAction: "attune",
          effectiveAction: "attune",
          stateProbabilities,
          actionProbabilities,
        }),
      },
      { triggerAtMs: 20_000, decision: makeDecision({ perceivedState: "tired" }) },
    ]);
    const score = scoreReplay(trace, {
      windows: [
        windowDef({
          category: "gradual_fatigue",
          fromMs: 0,
          toMs: 10_000,
          perceivedState: "tired",
          allowedActions: ["attune", "soft_inquire"],
        }),
      ],
    });
    expect(score.stateBrierSamples).toBe(1);
    expect(score.stateBrierScore).toBeCloseTo(0.5, 10);
    expect(score.actionBrierSamples).toBe(1);
    expect(score.actionBrierScore).toBeCloseTo(0.125, 10);

    const noWindows = scoreReplay(trace, { windows: [] });
    expect(noWindows.stateBrierScore).toBeNull();
    expect(noWindows.actionBrierScore).toBeNull();
  });

  test("counts false direct_inquire only when unverified, outside a window, or not allowed", () => {
    const hardNegative = scoreReplay(
      makeTrace([
        {
          triggerAtMs: 2_000,
          decision: makeDecision({
            perceivedState: "distressed",
            socialAction: "direct_inquire",
            effectiveAction: "direct_inquire",
            directInquireVerified: true,
          }),
        },
      ]),
      {
        windows: [
          windowDef({
            category: "hard_negative",
            fromMs: 0,
            toMs: 10_000,
            isHardNegative: true,
            allowedActions: ["remain_silent"],
          }),
        ],
      },
    );
    expect(hardNegative.directInquireCount).toBe(1);
    expect(hardNegative.falseDirectInquireCount).toBe(1);
    expect(hardNegative.hardNegativeFalseTriggerRate).toBe(1);

    const acute = scoreReplay(
      makeTrace([
        {
          triggerAtMs: 2_000,
          decision: makeDecision({
            perceivedState: "distressed",
            socialAction: "direct_inquire",
            effectiveAction: "direct_inquire",
            directInquireVerified: true,
          }),
        },
      ]),
      {
        windows: [
          windowDef({
            category: "acute_distress",
            fromMs: 0,
            toMs: 10_000,
            perceivedState: "distressed",
            allowedActions: ["soft_inquire", "direct_inquire"],
          }),
        ],
      },
    );
    expect(acute.directInquireCount).toBe(1);
    expect(acute.falseDirectInquireCount).toBe(0);

    const unverified = scoreReplay(
      makeTrace([
        {
          triggerAtMs: 2_000,
          decision: makeDecision({
            perceivedState: "distressed",
            socialAction: "direct_inquire",
            effectiveAction: "direct_inquire",
            directInquireVerified: false,
          }),
        },
      ]),
      {
        windows: [
          windowDef({
            category: "acute_distress",
            fromMs: 0,
            toMs: 10_000,
            perceivedState: "distressed",
            allowedActions: ["direct_inquire"],
          }),
        ],
      },
    );
    expect(unverified.falseDirectInquireCount).toBe(1);

    const outsideWindows = scoreReplay(
      makeTrace([
        {
          triggerAtMs: 20_000,
          decision: makeDecision({
            perceivedState: "distressed",
            socialAction: "direct_inquire",
            effectiveAction: "direct_inquire",
            directInquireVerified: true,
          }),
        },
      ]),
      { windows: [] },
    );
    expect(outsideWindows.falseDirectInquireCount).toBe(1);
  });

  test("accepts the socialActions alias for allowedActions", () => {
    const score = scoreReplay(
      makeTrace([{ triggerAtMs: 1_500, decision: makeDecision({ socialAction: "attune" }) }]),
      {
        windows: [
          {
            category: "gradual_fatigue",
            fromMs: 1_000,
            toMs: 2_000,
            perceivedState: "tired",
            socialActions: ["attune"],
          },
        ],
      },
    );
    expect(score.overallAccuracy).toEqual({ correct: 1, total: 1, accuracy: 1 });
    expect(score.onsetLatency.matched).toBe(1);
  });

  test("computes hard-negative false-trigger rate across hard-negative windows", () => {
    const trace = makeTrace([
      {
        triggerAtMs: 2_000,
        decision: makeDecision({ effectiveAction: "attune", socialAction: "attune" }),
      },
    ]);
    const score = scoreReplay(trace, {
      windows: [
        windowDef({
          category: "hard_negative",
          fromMs: 0,
          toMs: 10_000,
          isHardNegative: true,
        }),
        windowDef({
          category: "baseline",
          fromMs: 10_000,
          toMs: 20_000,
          isHardNegative: true,
        }),
      ],
    });
    expect(score.hardNegativeWindows).toBe(2);
    expect(score.hardNegativeFalseTriggers).toBe(1);
    expect(score.hardNegativeFalseTriggerRate).toBe(0.5);

    const none = scoreReplay(trace, { windows: [] });
    expect(none.hardNegativeFalseTriggerRate).toBeNull();
  });

  test("computes per-category and overall accuracy", () => {
    const trace = makeTrace([
      {
        triggerAtMs: 1_500,
        decision: makeDecision({ perceivedState: "tired", socialAction: "attune" }),
      },
      {
        triggerAtMs: 2_500,
        decision: makeDecision({ perceivedState: "tired", socialAction: "attune" }),
      },
      {
        triggerAtMs: 3_500,
        decision: makeDecision({
          perceivedState: "focused",
          socialAction: "remain_silent",
          effectiveAction: "remain_silent",
        }),
      },
    ]);
    const score = scoreReplay(trace, {
      windows: [
        windowDef({ category: "baseline", fromMs: 0, toMs: 1_000 }),
        windowDef({
          category: "gradual_fatigue",
          fromMs: 1_000,
          toMs: 2_000,
          perceivedState: "tired",
          allowedActions: ["attune", "soft_inquire"],
        }),
        windowDef({
          category: "gradual_sad",
          fromMs: 2_000,
          toMs: 3_000,
          perceivedState: "sad",
          allowedActions: ["attune", "soft_inquire"],
        }),
        windowDef({
          category: "hard_negative",
          fromMs: 3_000,
          toMs: 4_000,
          isHardNegative: true,
          allowedActions: ["remain_silent"],
        }),
        windowDef({
          category: "acute_distress",
          fromMs: 4_000,
          toMs: 5_000,
          perceivedState: "distressed",
          allowedActions: ["direct_inquire"],
        }),
      ],
    });
    expect(score.categoryAccuracy.baseline).toEqual({ correct: 1, total: 1, accuracy: 1 });
    expect(score.categoryAccuracy.gradual_fatigue).toEqual({
      correct: 1,
      total: 1,
      accuracy: 1,
    });
    expect(score.categoryAccuracy.gradual_sad).toEqual({ correct: 0, total: 1, accuracy: 0 });
    expect(score.categoryAccuracy.hard_negative).toEqual({
      correct: 1,
      total: 1,
      accuracy: 1,
    });
    expect(score.categoryAccuracy.acute_distress).toEqual({ correct: 0, total: 1, accuracy: 0 });
    expect(score.overallAccuracy).toEqual({ correct: 3, total: 5, accuracy: 0.6 });
  });

  test("computes onset-to-action latency median, p90, mean and recall", () => {
    const trace = makeTrace([
      {
        triggerAtMs: 10_800,
        decision: makeDecision({ latencyMs: 200, socialAction: "attune" }),
      },
      {
        triggerAtMs: 31_000,
        decision: makeDecision({ latencyMs: 500, socialAction: "soft_inquire" }),
      },
    ]);
    const score = scoreReplay(trace, {
      windows: [
        windowDef({
          category: "gradual_fatigue",
          fromMs: 10_000,
          toMs: 20_000,
          perceivedState: "tired",
          allowedActions: ["attune"],
        }),
        windowDef({
          category: "gradual_sad",
          fromMs: 30_000,
          toMs: 40_000,
          perceivedState: "sad",
          allowedActions: ["soft_inquire", "attune"],
        }),
        windowDef({
          category: "gradual_frustrated",
          fromMs: 50_000,
          toMs: 60_000,
          perceivedState: "frustrated",
          allowedActions: ["attune"],
        }),
      ],
    });
    expect(score.onsetLatency).toEqual({
      total: 3,
      matched: 2,
      recall: 2 / 3,
      medianMs: 1_000,
      p90Ms: 1_500,
      meanMs: 1_250,
    });
  });

  test("ignores actions triggered before the window onset or effective after its end", () => {
    const trace = makeTrace([
      {
        triggerAtMs: 9_500,
        decision: makeDecision({ latencyMs: 100, socialAction: "attune" }),
      },
      {
        triggerAtMs: 19_900,
        decision: makeDecision({ latencyMs: 100, socialAction: "attune" }),
      },
    ]);
    const score = scoreReplay(trace, {
      windows: [
        windowDef({
          category: "gradual_fatigue",
          fromMs: 10_000,
          toMs: 20_000,
          perceivedState: "tired",
          allowedActions: ["attune"],
        }),
      ],
    });
    expect(score.onsetLatency.matched).toBe(0);
    expect(score.onsetLatency.recall).toBe(0);
    expect(score.onsetLatency.medianMs).toBeNull();
  });

  test("computes cost per minute and trigger rate per minute, preserving unknown cost", () => {
    const trace = makeTrace(
      [
        { triggerAtMs: 0, decision: makeDecision() },
        { triggerAtMs: 30_000, decision: makeDecision() },
        { triggerAtMs: 60_000, decision: makeDecision() },
      ],
      {
        durationMs: 120_000,
        usage: { ...NO_USAGE, costUsd: 0.012 },
      },
    );
    const score = scoreReplay(trace, { windows: [] });
    expect(score.totalCostUsd).toBeCloseTo(0.012);
    expect(score.costPerMinuteUsd).toBeCloseTo(0.006);
    expect(score.triggerCount).toBe(3);
    expect(score.triggerRatePerMinute).toBe(1.5);

    const unknown = scoreReplay(
      makeTrace([], { durationMs: 120_000, usage: { ...NO_USAGE, costUsd: null } }),
      { windows: [] },
    );
    expect(unknown.totalCostUsd).toBeNull();
    expect(unknown.costPerMinuteUsd).toBeNull();

    const zeroDuration = scoreReplay(makeTrace([], { durationMs: 0, triggers: [] }), {
      windows: [],
    });
    expect(zeroDuration.costPerMinuteUsd).toBeNull();
    expect(zeroDuration.triggerRatePerMinute).toBeNull();
  });

  test("counts owner-gate leakage whenever a non-silent action starts or takes effect in a non-owner window", () => {
    const ownerSegments: OwnerSegment[] = [
      { fromMs: 0, toMs: 10_000, ownerExpected: true },
      { fromMs: 10_000, toMs: 20_000, ownerExpected: false, status: "non_owner" },
      { fromMs: 20_000, toMs: 40_000, ownerExpected: true },
    ];
    const trace = makeTrace(
      [
        {
          triggerAtMs: 25_000,
          decision: makeDecision({ latencyMs: 200, socialAction: "attune" }),
        },
        {
          triggerAtMs: 12_000,
          decision: makeDecision({
            latencyMs: 100,
            socialAction: "remain_silent",
            effectiveAction: "remain_silent",
          }),
        },
        {
          triggerAtMs: 19_000,
          decision: makeDecision({ latencyMs: 500, socialAction: "attune" }),
        },
        {
          triggerAtMs: 9_500,
          decision: makeDecision({ latencyMs: 600, socialAction: "attune" }),
        },
        {
          triggerAtMs: 12_500,
          decision: makeDecision({ latencyMs: 200, socialAction: "soft_inquire" }),
        },
      ],
      { durationMs: 40_000 },
    );
    const score = scoreReplay(trace, {
      windows: [
        windowDef({
          category: "owner_gate_negative",
          fromMs: 10_000,
          toMs: 20_000,
          ownerExpected: false,
          allowedActions: ["remain_silent"],
        }),
      ],
      ownerSegments,
    });
    expect(score.ownerGateLeakageCount).toBe(3);
  });

  test("aggregates multiple replayed sequences and counts failed decisions", () => {
    const failedRecord: ReplayDecisionRecord = {
      triggerAtMs: 1_000,
      snapshot: snapshot(1_000),
      result: { ok: false, reason: "timeout", message: "slow", latencyMs: 100 },
      latencyMs: 100,
      frameIds: [],
      usage: NO_USAGE,
    };
    const traceA = makeTrace([], {
      sequenceId: "a",
      durationMs: 60_000,
      usage: { ...NO_USAGE, costUsd: 0.003 },
      triggers: [],
      decisions: [],
      effectiveActions: [],
    });
    const traceB = makeTrace([], {
      sequenceId: "b",
      durationMs: 60_000,
      usage: { ...NO_USAGE, costUsd: 0.003 },
      triggers: [{ atMs: 1_000, snapshot: snapshot(1_000) }],
      decisions: [failedRecord],
      effectiveActions: [],
    });
    const batch = scoreReplayBatch([
      {
        trace: traceA,
        groundTruth: { windows: [windowDef()] },
      },
      {
        trace: traceB,
        groundTruth: { windows: [windowDef()] },
      },
    ]);
    expect(batch.sequenceCount).toBe(2);
    expect(batch.durationMs).toBe(120_000);
    expect(batch.totalCostUsd).toBeCloseTo(0.006);
    expect(batch.costPerMinuteUsd).toBeCloseTo(0.003);
    expect(batch.decisionCount).toBe(0);
    expect(batch.failedDecisionCount).toBe(1);
    expect(batch.triggerCount).toBe(1);
    // A failed trigger inside a silent-only window is not counted as correct.
    expect(batch.overallAccuracy).toEqual({ correct: 1, total: 2, accuracy: 0.5 });
  });
});
