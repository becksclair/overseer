import { describe, expect, test } from "bun:test";
import {
  normalizeActionProbabilities,
  normalizeStateProbabilities,
  type AffectDecision,
  type AffectDecisionInput,
  type AffectDecisionResult,
  type AffectDiagnosticEvent,
  type AffectJudge,
  type AffectTriggerSnapshot,
  type PerceivedState,
  type SocialAction,
} from "./contract.ts";
import { createAffectPolicyController } from "./policy.ts";

function sampleSnapshot(overrides: Partial<AffectTriggerSnapshot> = {}): AffectTriggerSnapshot {
  return {
    atMs: 30_000,
    reason: "sustained_delta",
    persistenceMs: 6_000,
    baselineReady: true,
    baselineSampleCount: 150,
    deltas: {
      smileDelta: 0,
      frownDelta: 0.25,
      browFurrowDelta: 0.3,
      browInnerUpDelta: 0.2,
      squintDelta: 0.05,
      jawOpenDelta: 0,
      eyeClosureDelta: 0.15,
      headPitchDroopDeg: 6,
      gazeAwayRatio: 0.2,
    },
    fatigue: {
      perclos30s: 0.25,
      slowBlinkCount30s: 3,
      meanBlinkDurationMs: 420,
      yawnCount60s: 0,
      headDroopSustainedMs: 5_000,
    },
    microExpressions: [],
    contradictions: [],
    hypotheses: [{ state: "tired", score: 0.72, evidence: ["eyes look heavy"] }],
    uncertainty: 0.28,
    acousticSummary: {
      speechMaskedRatio: 0.1,
      longPauseMs: 4_500,
      pitchFlatness: 0.65,
      sniffleSobBurstCount: 0,
    },
    recentDialogue: [],
    acuteDistressStage1: false,
    observableCues: ["eyes look heavy", "blinking slowly"],
    ...overrides,
  };
}

type DecisionOverrides = Partial<AffectDecision> & {
  perceivedState?: PerceivedState;
  socialAction?: SocialAction;
};

function makeDecision(
  input: AffectDecisionInput,
  overrides: DecisionOverrides = {},
): AffectDecision {
  const perceivedState = overrides.perceivedState ?? "tired";
  const socialAction = overrides.socialAction ?? "attune";
  const directInquireVerified =
    overrides.directInquireVerified ?? socialAction === "direct_inquire";
  const effectiveAction = overrides.effectiveAction ?? socialAction;
  return {
    atMs: input.snapshot.atMs,
    mode: "decisions-text",
    perceivedState,
    stateConfidence: 0.8,
    stateProbabilities: normalizeStateProbabilities({ [perceivedState]: 0.8, unclear: 0.2 }),
    socialAction,
    actionConfidence: 0.8,
    actionProbabilities: normalizeActionProbabilities({
      [socialAction]: 0.8,
      remain_silent: 0.2,
    }),
    directInquireVerified,
    effectiveAction,
    cueText: "UNIQUE_CUE_TEXT_MARKER (camera note)",
    latencyMs: 123,
    usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 0, costUsd: 0.00004 },
    ...overrides,
  };
}

function stubJudge(
  produce: (input: AffectDecisionInput) => DecisionOverrides | AffectDecisionResult,
): AffectJudge {
  return {
    mode: "decisions-text",
    async judge(input: AffectDecisionInput): Promise<AffectDecisionResult> {
      const produced = produce(input);
      if ("ok" in produced) return produced;
      return { ok: true, decision: makeDecision(input, produced) };
    },
  };
}

const snapshotAt = (atMs: number) => sampleSnapshot({ atMs });

describe("affect policy controller", () => {
  test("enforces the 10-minute direct_inquire cooldown on scene time", async () => {
    const judge = stubJudge(() => ({
      perceivedState: "distressed",
      socialAction: "direct_inquire",
      effectiveAction: "direct_inquire",
      directInquireVerified: true,
      stateConfidence: 0.9,
      stateProbabilities: normalizeStateProbabilities({ distressed: 0.9, sad: 0.1 }),
      actionProbabilities: normalizeActionProbabilities({
        direct_inquire: 0.9,
        remain_silent: 0.1,
      }),
    }));
    const controller = createAffectPolicyController({ judge });

    const first = await controller.evaluate({ snapshot: snapshotAt(100_000) });
    expect(first.ok && first.decision.effectiveAction).toBe("direct_inquire");

    const blocked = await controller.evaluate({ snapshot: snapshotAt(100_000 + 599_999) });
    expect(blocked.ok).toBe(true);
    if (!blocked.ok) return;
    expect(blocked.decision.effectiveAction).toBe("remain_silent");
    expect(blocked.decision.suppressedReason).toBe("cooldown");
    expect(blocked.decision.directInquireVerified).toBe(false);
    expect(blocked.decision.cueText).toBeUndefined();

    const allowed = await controller.evaluate({ snapshot: snapshotAt(100_000 + 600_000) });
    expect(allowed.ok && allowed.decision.effectiveAction).toBe("direct_inquire");
  });

  test("enforces the 90-second soft_inquire cooldown on scene time", async () => {
    const judge = stubJudge(() => ({
      perceivedState: "sad",
      socialAction: "soft_inquire",
      effectiveAction: "soft_inquire",
    }));
    const controller = createAffectPolicyController({ judge });

    const first = await controller.evaluate({ snapshot: snapshotAt(10_000) });
    expect(first.ok && first.decision.effectiveAction).toBe("soft_inquire");
    expect(first.ok && first.decision.cueText).toContain("UNIQUE_CUE_TEXT_MARKER");

    const blocked = await controller.evaluate({ snapshot: snapshotAt(10_000 + 89_999) });
    expect(blocked.ok && blocked.decision.effectiveAction).toBe("remain_silent");
    expect(blocked.ok && blocked.decision.suppressedReason).toBe("cooldown");

    const allowed = await controller.evaluate({ snapshot: snapshotAt(10_000 + 90_000) });
    expect(allowed.ok && allowed.decision.effectiveAction).toBe("soft_inquire");
  });

  test("enforces the 25-second attune cooldown on scene time", async () => {
    let state: PerceivedState = "tired";
    const judge = stubJudge(() => ({
      perceivedState: state,
      socialAction: "attune",
      effectiveAction: "attune",
      stateConfidence: 0.9,
      stateProbabilities: normalizeStateProbabilities({ [state]: 0.9, unclear: 0.1 }),
    }));
    const controller = createAffectPolicyController({ judge });

    const first = await controller.evaluate({ snapshot: snapshotAt(50_000) });
    expect(first.ok && first.decision.effectiveAction).toBe("attune");

    state = "frustrated";
    const blocked = await controller.evaluate({ snapshot: snapshotAt(50_000 + 24_999) });
    expect(blocked.ok && blocked.decision.effectiveAction).toBe("remain_silent");
    expect(blocked.ok && blocked.decision.suppressedReason).toBe("cooldown");

    const allowed = await controller.evaluate({ snapshot: snapshotAt(50_000 + 25_000) });
    expect(allowed.ok && allowed.decision.effectiveAction).toBe("attune");
  });

  test("cooldowns are tracked independently per tier", async () => {
    let tier: SocialAction = "soft_inquire";
    const judge = stubJudge(() => {
      if (tier === "soft_inquire")
        return {
          perceivedState: "sad",
          socialAction: "soft_inquire",
          effectiveAction: "soft_inquire",
        };
      return {
        perceivedState: "tired",
        socialAction: "attune",
        effectiveAction: "attune",
        stateConfidence: 0.9,
      };
    });
    const controller = createAffectPolicyController({ judge });

    const soft = await controller.evaluate({ snapshot: snapshotAt(10_000) });
    expect(soft.ok && soft.decision.effectiveAction).toBe("soft_inquire");

    tier = "attune";
    const attune = await controller.evaluate({ snapshot: snapshotAt(11_000) });
    expect(attune.ok && attune.decision.effectiveAction).toBe("attune");
  });

  describe("attune hysteresis", () => {
    test("waits for two consecutive agreeing moderate-confidence verdicts", async () => {
      const judge = stubJudge(() => ({
        perceivedState: "tired",
        socialAction: "attune",
        effectiveAction: "attune",
        stateConfidence: 0.6,
        stateProbabilities: normalizeStateProbabilities({ tired: 0.6, focused: 0.4 }),
      }));
      const controller = createAffectPolicyController({ judge });

      const first = await controller.evaluate({ snapshot: snapshotAt(1_000) });
      expect(first.ok && first.decision.effectiveAction).toBe("remain_silent");
      expect(first.ok && first.decision.suppressedReason).toBe("hysteresis");
      expect(first.ok && first.decision.cueText).toBeUndefined();

      const second = await controller.evaluate({ snapshot: snapshotAt(2_000) });
      expect(second.ok && second.decision.effectiveAction).toBe("attune");
      expect(second.ok && second.decision.suppressedReason).toBeUndefined();
      expect(second.ok && second.decision.cueText).toContain("UNIQUE_CUE_TEXT_MARKER");
    });

    test("switches immediately at high confidence", async () => {
      const judge = stubJudge(() => ({
        perceivedState: "frustrated",
        socialAction: "attune",
        effectiveAction: "attune",
        stateConfidence: 0.72,
        stateProbabilities: normalizeStateProbabilities({ frustrated: 0.72, tired: 0.28 }),
      }));
      const controller = createAffectPolicyController({ judge });
      const result = await controller.evaluate({ snapshot: snapshotAt(1_000) });
      expect(result.ok && result.decision.effectiveAction).toBe("attune");
    });

    test("never switches on repeated low-confidence verdicts", async () => {
      const judge = stubJudge(() => ({
        perceivedState: "tired",
        socialAction: "attune",
        effectiveAction: "attune",
        stateConfidence: 0.54,
        stateProbabilities: normalizeStateProbabilities({ tired: 0.54, focused: 0.46 }),
      }));
      const controller = createAffectPolicyController({ judge });
      for (const atMs of [1_000, 2_000, 3_000]) {
        const result = await controller.evaluate({ snapshot: snapshotAt(atMs) });
        expect(result.ok && result.decision.effectiveAction).toBe("remain_silent");
        expect(result.ok && result.decision.suppressedReason).toBe("hysteresis");
      }
    });

    test("moderate verdicts must be consecutive and for the same state", async () => {
      const states: PerceivedState[] = ["tired", "frustrated", "tired", "tired"];
      const judge = stubJudge(() => {
        const state = states.shift()!;
        return {
          perceivedState: state,
          socialAction: "attune",
          effectiveAction: "attune",
          stateConfidence: 0.6,
          stateProbabilities: normalizeStateProbabilities({ [state]: 0.6, focused: 0.4 }),
        };
      });
      const controller = createAffectPolicyController({ judge });

      for (const atMs of [1_000, 2_000, 3_000]) {
        const result = await controller.evaluate({ snapshot: snapshotAt(atMs) });
        expect(result.ok && result.decision.effectiveAction).toBe("remain_silent");
        expect(result.ok && result.decision.suppressedReason).toBe("hysteresis");
      }
      const switched = await controller.evaluate({ snapshot: snapshotAt(4_000) });
      expect(switched.ok && switched.decision.effectiveAction).toBe("attune");
    });

    test("deduplicates identical consecutive attune states", async () => {
      let confidence = 0.9;
      const judge = stubJudge(() => ({
        perceivedState: "tired",
        socialAction: "attune",
        effectiveAction: "attune",
        stateConfidence: confidence,
        stateProbabilities: normalizeStateProbabilities({
          tired: confidence,
          focused: 1 - confidence,
        }),
      }));
      const controller = createAffectPolicyController({ judge });

      const first = await controller.evaluate({ snapshot: snapshotAt(1_000) });
      expect(first.ok && first.decision.effectiveAction).toBe("attune");

      confidence = 0.6;
      const duplicate = await controller.evaluate({ snapshot: snapshotAt(40_000) });
      expect(duplicate.ok && duplicate.decision.effectiveAction).toBe("remain_silent");
      expect(duplicate.ok && duplicate.decision.suppressedReason).toBe("hysteresis");

      const duplicateHigh = await controller.evaluate({ snapshot: snapshotAt(80_000) });
      expect(duplicateHigh.ok && duplicateHigh.decision.effectiveAction).toBe("remain_silent");
      expect(duplicateHigh.ok && duplicateHigh.decision.suppressedReason).toBe("hysteresis");
    });
  });

  test("standby suppresses all non-silent actions without consuming cooldown", async () => {
    const judge = stubJudge((input) => ({
      perceivedState: "distressed",
      socialAction: "direct_inquire",
      effectiveAction: "direct_inquire",
      directInquireVerified: !input.standby,
      stateConfidence: 0.9,
      stateProbabilities: normalizeStateProbabilities({ distressed: 0.9, sad: 0.1 }),
      actionProbabilities: normalizeActionProbabilities({
        direct_inquire: 0.9,
        remain_silent: 0.1,
      }),
    }));
    const controller = createAffectPolicyController({ judge });

    const standby = await controller.evaluate({
      snapshot: snapshotAt(5_000),
      standby: true,
    });
    expect(standby.ok).toBe(true);
    if (!standby.ok) return;
    expect(standby.decision.effectiveAction).toBe("remain_silent");
    expect(standby.decision.suppressedReason).toBe("standby");
    expect(standby.decision.directInquireVerified).toBe(false);
    expect(standby.decision.cueText).toBeUndefined();

    const live = await controller.evaluate({ snapshot: snapshotAt(6_000) });
    expect(live.ok && live.decision.effectiveAction).toBe("direct_inquire");
  });

  test("diagnostic events are strictly non-content", async () => {
    const events: AffectDiagnosticEvent[] = [];
    const judge = stubJudge(() => ({
      perceivedState: "frustrated",
      socialAction: "soft_inquire",
      effectiveAction: "soft_inquire",
      cueText: "UNIQUE_CUE_TEXT_MARKER sensitive cue narration",
      latencyMs: 321,
      usage: { inputTokens: 50, cachedInputTokens: 0, outputTokens: 0, costUsd: 0.00004 },
    }));
    const controller = createAffectPolicyController({
      judge,
      onDiagnostic: (event) => events.push(event),
    });

    const secretSnapshot = sampleSnapshot({
      atMs: 10_000,
      observableCues: ["UNIQUE_OBSERVABLE_CUE_SECRET", "blendshape browDownLeft 0.9"],
      hypotheses: [{ state: "frustrated", score: 0.9, evidence: ["FRESH_EVIDENCE_SECRET"] }],
      recentDialogue: [{ role: "user", text: "DIALOGUE_SECRET", atMs: 9_000 }],
    });
    const frame = {
      id: "frame-secret-id",
      atMs: 10_000,
      mime: "image/jpeg" as const,
      bytes: new Uint8Array([0xff, 0xd8, 0xde, 0xad, 0xbe, 0xef]),
      width: 640,
      height: 360,
    };

    const first = await controller.evaluate({ snapshot: secretSnapshot, frames: [frame] });
    expect(first.ok && first.decision.effectiveAction).toBe("soft_inquire");
    const second = await controller.evaluate({
      snapshot: { ...secretSnapshot, atMs: 11_000 },
      frames: [frame],
    });
    expect(second.ok && second.decision.suppressedReason).toBe("cooldown");
    expect(events).toHaveLength(2);

    const allowedKeys = new Set([
      "kind",
      "atMs",
      "reason",
      "mode",
      "tier",
      "effectiveTier",
      "suppressedReason",
      "ownerGateStatus",
      "latencyMs",
      "costUsd",
    ]);
    const serialized = JSON.stringify(events);
    for (const forbidden of [
      "UNIQUE_CUE_TEXT_MARKER",
      "UNIQUE_OBSERVABLE_CUE_SECRET",
      "browDownLeft",
      "FRESH_EVIDENCE_SECRET",
      "DIALOGUE_SECRET",
      "frame-secret-id",
      "frustrated",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    for (const event of events) {
      for (const key of Object.keys(event)) expect(allowedKeys.has(key)).toBe(true);
      expect(event.latencyMs).toBe(321);
      expect(event.costUsd).toBe(0.00004);
    }
    expect(events[0]).toMatchObject({
      kind: "affect.decision",
      tier: "soft_inquire",
      effectiveTier: "soft_inquire",
      mode: "decisions-text",
    });
    expect(events[0]!.suppressedReason).toBeUndefined();
    expect(events[1]).toMatchObject({
      kind: "affect.suppressed",
      tier: "soft_inquire",
      effectiveTier: "remain_silent",
      suppressedReason: "cooldown",
    });
  });

  test("reset clears cooldowns and hysteresis state", async () => {
    const judge = stubJudge(() => ({
      perceivedState: "tired",
      socialAction: "attune",
      effectiveAction: "attune",
      stateConfidence: 0.9,
    }));
    const controller = createAffectPolicyController({ judge });

    const first = await controller.evaluate({ snapshot: snapshotAt(1_000) });
    expect(first.ok && first.decision.effectiveAction).toBe("attune");
    const duplicate = await controller.evaluate({ snapshot: snapshotAt(30_000) });
    expect(duplicate.ok && duplicate.decision.suppressedReason).toBe("hysteresis");

    controller.reset();

    const afterReset = await controller.evaluate({ snapshot: snapshotAt(31_000) });
    expect(afterReset.ok && afterReset.decision.effectiveAction).toBe("attune");
  });

  test("judge failures pass through safely and emit a non-content diagnostic", async () => {
    const events: AffectDiagnosticEvent[] = [];
    const judge = stubJudge(() => ({
      ok: false,
      reason: "timeout",
      message: "No answer within 8000 ms",
      latencyMs: 8_000,
    }));
    const controller = createAffectPolicyController({
      judge,
      onDiagnostic: (event) => events.push(event),
    });
    const result = await controller.evaluate({ snapshot: snapshotAt(2_000) });
    expect(result).toEqual({
      ok: false,
      reason: "timeout",
      message: "No answer within 8000 ms",
      latencyMs: 8_000,
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "affect.decision",
      atMs: 2_000,
      mode: "decisions-text",
      latencyMs: 8_000,
    });
  });

  test("preserves judge safety-lock suppressedReason when allowing a downgraded soft_inquire", async () => {
    const events: AffectDiagnosticEvent[] = [];
    const judge = stubJudge(() => ({
      perceivedState: "distressed",
      socialAction: "direct_inquire",
      effectiveAction: "soft_inquire",
      suppressedReason: "stage2_unverified",
      stateConfidence: 0.82,
      actionConfidence: 0.75,
    }));
    const controller = createAffectPolicyController({
      judge,
      onDiagnostic: (event) => events.push(event),
    });

    const result = await controller.evaluate({ snapshot: snapshotAt(5_000) });
    expect(result.ok && result.decision.effectiveAction).toBe("soft_inquire");
    expect(result.ok && result.decision.suppressedReason).toBe("stage2_unverified");
    expect(events[0]?.suppressedReason).toBe("stage2_unverified");
  });
});
