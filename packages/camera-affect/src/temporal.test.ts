import { describe, expect, test } from "bun:test";
import { makeAcousticSample, makeVisualSample } from "./fakes.ts";
import type { AffectTriggerSnapshot, BlendshapeScores } from "./contract.ts";
import { createTemporalAffectEngine } from "./temporal.ts";

const STEP_MS = 100;
const WARMUP_MS = 9_000;

function neutralVisual(atMs: number, blendshapes: BlendshapeScores = {}) {
  return makeVisualSample({
    atMs,
    blendshapes,
    headPose: { pitchDeg: 0 },
    eyeOpenness: 0.9,
  });
}

function makeDistressFace(atMs: number) {
  return makeVisualSample({
    atMs,
    blendshapes: {
      browInnerUp: 0.7,
      mouthFrownLeft: 0.55,
      mouthFrownRight: 0.55,
    },
    headPose: { pitchDeg: 6 },
    eyeOpenness: 0.3,
  });
}

function neutralAcoustic(atMs: number) {
  return makeAcousticSample({
    atMs,
    speechActive: false,
    pauseDurationMs: 1_000,
    pitchFlatness: 0.2,
  });
}

function warmBaseline(
  engine: ReturnType<typeof createTemporalAffectEngine>,
  durationMs = WARMUP_MS,
) {
  const triggers: AffectTriggerSnapshot[] = [];
  let atMs = 0;
  for (; atMs <= durationMs; atMs += STEP_MS) {
    engine.pushAcoustic(neutralAcoustic(atMs));
    const trigger = engine.pushVisual(neutralVisual(atMs));
    if (trigger) triggers.push(trigger);
  }
  return { nextMs: atMs, triggers };
}

function runVisualSpan(
  engine: ReturnType<typeof createTemporalAffectEngine>,
  startMs: number,
  durationMs: number,
  makeSample: (atMs: number) => ReturnType<typeof makeVisualSample>,
  makeAcoustic?: (atMs: number) => ReturnType<typeof makeAcousticSample>,
) {
  const triggers: AffectTriggerSnapshot[] = [];
  const endMs = startMs + durationMs;
  for (let atMs = startMs; atMs <= endMs; atMs += STEP_MS) {
    if (makeAcoustic) engine.pushAcoustic(makeAcoustic(atMs));
    const trigger = engine.pushVisual(makeSample(atMs));
    if (trigger) triggers.push(trigger);
  }
  return { endMs, triggers };
}

function expectNonClinicalCues(snapshots: readonly AffectTriggerSnapshot[]) {
  for (const snapshot of snapshots) {
    expect(snapshot.observableCues.length).toBeGreaterThan(0);
    for (const cue of snapshot.observableCues) {
      expect(cue).not.toMatch(
        /\d|%|perclos|blendshape|score|probability|confidence|clinical|diagnos|depress|anxi|panic/iu,
      );
    }
    expect(snapshot.hypotheses.length).toBeLessThanOrEqual(3);
    expect(snapshot.recentDialogue.length).toBeLessThanOrEqual(6);
    expect(snapshot.microExpressions.length).toBeLessThanOrEqual(8);
  }
}

describe("temporal affect engine", () => {
  test("adapts to a naturally furrowed resting face during warmup without triggering frustration", () => {
    const engine = createTemporalAffectEngine();
    const warm = warmBaseline(engine, 1_500);
    const restingBlendshapes: BlendshapeScores = {
      browDownLeft: 0.22,
      browDownRight: 0.22,
      mouthFrownLeft: 0.1,
      mouthFrownRight: 0.1,
    };
    const run = runVisualSpan(engine, warm.nextMs, 12_000, (atMs) =>
      neutralVisual(atMs, restingBlendshapes),
    );
    expect(warm.triggers).toHaveLength(0);
    expect(run.triggers).toHaveLength(0);
    const debug = engine.state();
    expect(debug.baselineReady).toBe(true);
    expect(debug.deltas.browFurrowDelta).toBeLessThan(0.08);
  });

  test("masks lower-face motion during animated talking and its 250 ms tail", () => {
    const engine = createTemporalAffectEngine();
    const warm = warmBaseline(engine);
    expect(warm.triggers).toHaveLength(0);

    const talkingBlendshapes: BlendshapeScores = {
      jawOpen: 0.85,
      mouthFrownLeft: 0.55,
      mouthFrownRight: 0.55,
      mouthSmileLeft: 0.4,
      mouthSmileRight: 0.4,
      mouthPressLeft: 0.35,
      mouthPressRight: 0.35,
    };

    const run = runVisualSpan(
      engine,
      warm.nextMs,
      10_000,
      (atMs) => neutralVisual(atMs, talkingBlendshapes),
      (atMs) =>
        makeAcousticSample({
          atMs,
          speechActive: true,
          pauseDurationMs: 0,
          pitchFlatness: 0.3,
        }),
    );
    expect(run.triggers).toHaveLength(0);
    expect(engine.state().deltas.jawOpenDelta).toBeCloseTo(0, 5);
    expect(engine.state().deltas.frownDelta).toBeCloseTo(0, 5);
    expect(engine.state().deltas.smileDelta).toBeCloseTo(0, 5);
    expect(engine.state().acousticSummary.speechMaskedRatio).toBeGreaterThan(0.5);
  });

  test("does not trigger on screen squinting, single yawn, sneeze, eye rub, or coffee sip", () => {
    {
      const engine = createTemporalAffectEngine();
      const warm = warmBaseline(engine);
      const run = runVisualSpan(engine, warm.nextMs, 2_000, (atMs) =>
        neutralVisual(atMs, {
          eyeSquintLeft: 0.45,
          eyeSquintRight: 0.45,
          browDownLeft: 0.12,
          browDownRight: 0.12,
        }),
      );
      expect(run.triggers).toHaveLength(0);
    }

    {
      const engine = createTemporalAffectEngine();
      const warm = warmBaseline(engine);
      const run = runVisualSpan(engine, warm.nextMs, 2_300, (atMs) => {
        const yawnNow = atMs >= warm.nextMs + 100 && atMs <= warm.nextMs + 2_000;
        return makeVisualSample({
          atMs,
          blendshapes: yawnNow ? { jawOpen: 0.65 } : {},
          eyeOpenness: yawnNow ? 0.45 : 0.9,
        });
      });
      expect(run.triggers).toHaveLength(0);
      const debug = engine.state();
      expect(debug.fatigue.yawnCount60s).toBeGreaterThanOrEqual(1);
    }

    {
      const engine = createTemporalAffectEngine();
      const warm = warmBaseline(engine);
      const run = runVisualSpan(engine, warm.nextMs, 800, (atMs) => {
        const inBurst = atMs >= warm.nextMs && atMs <= warm.nextMs + 700;
        return makeVisualSample({
          atMs,
          blendshapes: inBurst
            ? {
                browDownLeft: 0.45,
                browDownRight: 0.45,
                eyeSquintLeft: 0.5,
                eyeSquintRight: 0.5,
                mouthStretchLeft: 0.5,
                mouthStretchRight: 0.5,
                jawOpen: 0.45,
              }
            : {},
          eyeOpenness: inBurst ? 0.12 : 0.9,
        });
      });
      expect(run.triggers).toHaveLength(0);
    }

    {
      const engine = createTemporalAffectEngine();
      const warm = warmBaseline(engine);
      const run = runVisualSpan(engine, warm.nextMs, 2_300, (atMs) => {
        const rubbing = atMs >= warm.nextMs + 100 && atMs <= warm.nextMs + 2_100;
        return makeVisualSample({
          atMs,
          blendshapes: rubbing ? { browDownLeft: 0.1, browDownRight: 0.1 } : {},
          eyeOpenness: rubbing ? 0.05 : 0.9,
          handFace: {
            handNearFace: rubbing,
            handCoveringEyes: rubbing,
            handCoveringMouth: false,
            headInHands: false,
            confidence: rubbing ? 0.9 : 0,
          },
        });
      });
      expect(run.triggers).toHaveLength(0);
    }

    {
      const engine = createTemporalAffectEngine();
      const warm = warmBaseline(engine);
      const run = runVisualSpan(engine, warm.nextMs, 2_200, (atMs) => {
        const sipping = atMs >= warm.nextMs + 100 && atMs <= warm.nextMs + 2_000;
        return makeVisualSample({
          atMs,
          blendshapes: sipping ? { jawOpen: 0.3 } : {},
          eyeOpenness: 0.9,
          handFace: {
            handNearFace: sipping,
            handCoveringEyes: false,
            handCoveringMouth: sipping,
            headInHands: false,
            confidence: sipping ? 0.9 : 0,
          },
        });
      });
      expect(run.triggers).toHaveLength(0);
    }
  });

  test("ignores non_owner, unenrolled, and missing faces without polluting the baseline", () => {
    const engine = createTemporalAffectEngine();
    const warm = warmBaseline(engine);
    const before = engine.state();
    expect(before.baselineReady).toBe(true);

    let atMs = warm.nextMs;
    const triggers: AffectTriggerSnapshot[] = [];
    for (const status of ["non_owner", "unenrolled", "no_face"] as const) {
      for (let i = 0; i < 60; i += 1, atMs += STEP_MS) {
        const trigger = engine.pushVisual(
          makeVisualSample({
            atMs,
            ownerGate: { status, faceCount: status === "no_face" ? 0 : 1 },
            facePresent: status !== "no_face",
            blendshapes: {
              browInnerUp: 0.75,
              mouthFrownLeft: 0.65,
              mouthFrownRight: 0.65,
              jawOpen: 0.8,
            },
            eyeOpenness: 0.08,
          }),
        );
        if (trigger) triggers.push(trigger);
      }
    }
    expect(triggers).toHaveLength(0);
    const after = engine.state();
    expect(after.baselineSampleCount).toBe(before.baselineSampleCount);
    expect(after.baseline.browInnerUp).toBeCloseTo(before.baseline.browInnerUp, 5);
    expect(after.deltas.browInnerUpDelta).toBeCloseTo(before.deltas.browInnerUpDelta, 5);
    expect(after.acuteDistressStage1).toBe(false);
  });

  test("allows head-in-hands distress tracking on occluded owner faces right after presence", () => {
    const engine = createTemporalAffectEngine();
    const warm = warmBaseline(engine);
    const baselineCount = engine.state().baselineSampleCount;
    const startMs = warm.nextMs;
    const run = runVisualSpan(engine, startMs, 5_000, (atMs) => {
      // The owner's face is occluded by hands; no blendshapes are used or learned.
      return makeVisualSample({
        atMs,
        ownerGate: { status: "occluded", faceCount: 1 },
        facePresent: true,
        blendshapes: {},
        handFace: {
          handNearFace: true,
          handCoveringEyes: true,
          headInHands: true,
          confidence: 0.9,
        },
        eyeOpenness: 0.9,
      });
    });
    expect(run.triggers.some((t) => t.reason === "acute_distress_candidate")).toBe(true);
    const acute = run.triggers.find((t) => t.reason === "acute_distress_candidate")!;
    expect(acute.acuteDistressStage1).toBe(true);
    expect(acute.observableCues.join(" ")).toMatch(/head bowed|hands near eyes/iu);
    expect(engine.state().baselineSampleCount).toBe(baselineCount);
  });

  test("detects gradual fatigue from PERCLOS, slow blinks, and head droop", () => {
    const engine = createTemporalAffectEngine();
    const warm = warmBaseline(engine);
    const startMs = warm.nextMs;
    const run = runVisualSpan(engine, startMs, 12_000, (atMs) => {
      const elapsed = atMs - startMs;
      const phase = elapsed % 2_000;
      const eyesClosed = phase < 1_300;
      return makeVisualSample({
        atMs,
        blendshapes: {},
        headPose: { pitchDeg: 18 },
        eyeOpenness: eyesClosed ? 0.08 : 0.9,
      });
    });
    const fatigue = run.triggers.find((t) => t.reason === "fatigue_sustained");
    expect(fatigue).toBeDefined();
    expect(fatigue!.fatigue.perclos30s).toBeGreaterThanOrEqual(0.22);
    expect(fatigue!.fatigue.slowBlinkCount30s).toBeGreaterThanOrEqual(3);
    expect(fatigue!.fatigue.headDroopSustainedMs).toBeGreaterThanOrEqual(2_000);
    expectNonClinicalCues(run.triggers);
  });

  test("emits sustained_delta with observable cues for sustained frustration, sadness, and amusement", () => {
    {
      const engine = createTemporalAffectEngine();
      const warm = warmBaseline(engine);
      const run = runVisualSpan(engine, warm.nextMs, 6_000, (atMs) =>
        neutralVisual(atMs, {
          browDownLeft: 0.45,
          browDownRight: 0.45,
          mouthFrownLeft: 0.2,
          mouthFrownRight: 0.2,
          mouthPressLeft: 0.2,
          mouthPressRight: 0.2,
        }),
      );
      const trigger = run.triggers.find((t) => t.reason === "sustained_delta");
      expect(trigger).toBeDefined();
      expect(trigger!.hypotheses[0]!.state).toBe("frustrated");
      expect(trigger!.observableCues.join(" ")).toMatch(/furrow|tense/iu);
      expect(trigger!.acuteDistressStage1).toBe(false);
      expectNonClinicalCues(run.triggers);
    }

    {
      const engine = createTemporalAffectEngine();
      const warm = warmBaseline(engine);
      const run = runVisualSpan(engine, warm.nextMs, 6_000, (atMs) =>
        makeVisualSample({
          atMs,
          blendshapes: {
            browInnerUp: 0.32,
            mouthFrownLeft: 0.25,
            mouthFrownRight: 0.25,
          },
          headPose: { pitchDeg: 14 },
          eyeOpenness: 0.9,
        }),
      );
      const trigger = run.triggers.find((t) => t.reason === "sustained_delta");
      expect(trigger).toBeDefined();
      expect(trigger!.hypotheses[0]!.state).toBe("sad");
      expect(trigger!.acuteDistressStage1).toBe(false);
      expect(trigger!.observableCues.join(" ")).toMatch(/turned down|weighed down|head/iu);
      expectNonClinicalCues(run.triggers);
    }

    {
      const engine = createTemporalAffectEngine();
      const warm = warmBaseline(engine);
      const run = runVisualSpan(engine, warm.nextMs, 6_000, (atMs) =>
        neutralVisual(atMs, { mouthSmileLeft: 0.5, mouthSmileRight: 0.5 }),
      );
      const trigger = run.triggers.find((t) => t.reason === "sustained_delta");
      expect(trigger).toBeDefined();
      expect(trigger!.hypotheses[0]!.state).toBe("amused");
      expect(trigger!.observableCues.join(" ")).toMatch(/smile/iu);
      expectNonClinicalCues(run.triggers);
    }
  });

  test("captures and timestamps a 250 ms micro-expression flash after an assistant turn", () => {
    const engine = createTemporalAffectEngine();
    const warm = warmBaseline(engine);
    const assistantAtMs = warm.nextMs + 100;
    engine.pushDialogue({ role: "assistant", text: "How did that go?", atMs: assistantAtMs });

    const flashStartMs = assistantAtMs + 400;
    runVisualSpan(engine, warm.nextMs + 200, 900, (atMs) => {
      const smiling = atMs >= flashStartMs && atMs <= flashStartMs + 200;
      return neutralVisual(atMs, smiling ? { mouthSmileLeft: 0.5, mouthSmileRight: 0.5 } : {});
    });

    const bursts = engine.state().microExpressions;
    expect(bursts.length).toBeGreaterThanOrEqual(1);
    const smile = bursts.find((burst) => burst.kind === "smile_flash");
    expect(smile).toBeDefined();
    expect(smile!.startedAtMs).toBe(flashStartMs);
    expect(smile!.durationMs).toBeGreaterThanOrEqual(150);
    expect(smile!.durationMs).toBeLessThanOrEqual(500);
    expect(smile!.peakDelta).toBeGreaterThan(0.3);
    expect(smile!.afterAssistantTurnAtMs).toBe(assistantAtMs);

    // Expired after 30 s.
    const lateStart = warm.nextMs + 1_500;
    runVisualSpan(engine, lateStart, 31_000, (atMs) => neutralVisual(atMs));
    expect(engine.state().microExpressions).toHaveLength(0);
  });

  test("detects cross-modal contradictions", () => {
    {
      const engine = createTemporalAffectEngine();
      const warm = warmBaseline(engine);
      engine.pushDialogue({
        role: "user",
        text: "Ugh, this stupid build is broken and I hate it, it's so annoying.",
        atMs: warm.nextMs,
      });
      const run = runVisualSpan(engine, warm.nextMs + STEP_MS, 1_500, (atMs) =>
        neutralVisual(atMs, { mouthSmileLeft: 0.5, mouthSmileRight: 0.5 }),
      );
      const trigger = run.triggers.find((t) => t.reason === "contradiction");
      expect(trigger).toBeDefined();
      expect(trigger!.contradictions).toContain("smiling_while_venting");
      expect(trigger!.observableCues.join(" ")).toMatch(/smiling.*frustrating/iu);
      expectNonClinicalCues(run.triggers);
    }

    {
      const engine = createTemporalAffectEngine();
      const warm = warmBaseline(engine);
      engine.pushDialogue({ role: "user", text: "I'm fine, really, all good.", atMs: warm.nextMs });
      const run = runVisualSpan(engine, warm.nextMs + STEP_MS, 2_000, (atMs) =>
        makeVisualSample({
          atMs,
          blendshapes: { mouthFrownLeft: 0.2, mouthFrownRight: 0.2 },
          headPose: { pitchDeg: 16 },
          eyeOpenness: 0.9,
        }),
      );
      const trigger = run.triggers.find((t) => t.reason === "contradiction");
      expect(trigger).toBeDefined();
      expect(trigger!.contradictions).toContain("verbal_fine_visual_slump");
      expect(trigger!.observableCues.join(" ")).toMatch(/fine.*weighed down/iu);
      expectNonClinicalCues(run.triggers);
    }

    {
      const engine = createTemporalAffectEngine();
      const warm = warmBaseline(engine);
      const run = runVisualSpan(
        engine,
        warm.nextMs + STEP_MS,
        4_500,
        (atMs) =>
          makeVisualSample({
            atMs,
            blendshapes: {},
            eyeOpenness: 0.15,
          }),
        (atMs) =>
          makeAcousticSample({
            atMs,
            speechActive: false,
            pauseDurationMs: 5_000,
            pitchFlatness: 0.8,
          }),
      );
      const trigger = run.triggers.find((t) => t.reason === "contradiction");
      expect(trigger).toBeDefined();
      expect(trigger!.contradictions).toContain("flat_voice_heavy_droop");
      expect(trigger!.acousticSummary.pitchFlatness).toBeGreaterThanOrEqual(0.65);
      expect(trigger!.acousticSummary.longPauseMs).toBeGreaterThanOrEqual(4_000);
      expectNonClinicalCues(run.triggers);
    }

    {
      const engine = createTemporalAffectEngine();
      const warm = warmBaseline(engine);
      const run = runVisualSpan(engine, warm.nextMs + STEP_MS, 1_500, (atMs) =>
        neutralVisual(atMs, {
          mouthSmileLeft: 0.5,
          mouthSmileRight: 0.5,
          browDownLeft: 0.3,
          browDownRight: 0.3,
        }),
      );
      const trigger = run.triggers.find((t) => t.reason === "contradiction");
      expect(trigger).toBeDefined();
      expect(trigger!.contradictions).toContain("laughing_while_tense");
      expectNonClinicalCues(run.triggers);
    }
  });

  test("acute distress Stage 1 requires at least 4.5 s of continuous evidence", () => {
    const engine = createTemporalAffectEngine();
    const warm = warmBaseline(engine);

    const first = runVisualSpan(engine, warm.nextMs + STEP_MS, 3_000, makeDistressFace);
    expect(first.triggers.some((t) => t.reason === "acute_distress_candidate")).toBe(false);
    expect(engine.state().acuteDistressStage1).toBe(false);

    const continuationStart = warm.nextMs + STEP_MS + 3_100;
    const second = runVisualSpan(engine, continuationStart, 2_000, makeDistressFace);
    const acute = second.triggers.find((t) => t.reason === "acute_distress_candidate");
    expect(acute).toBeDefined();
    expect(acute!.acuteDistressStage1).toBe(true);
    expect(acute!.persistenceMs).toBeGreaterThanOrEqual(4_500);
    expect(acute!.reason).toBe("acute_distress_candidate");
    expectNonClinicalCues(second.triggers);
  });

  test("decays old affect by time and neutral user turns, then emits recovery_to_baseline", () => {
    const engine = createTemporalAffectEngine();
    const warm = warmBaseline(engine);
    const frustration = runVisualSpan(engine, warm.nextMs, 6_000, (atMs) =>
      neutralVisual(atMs, {
        browDownLeft: 0.45,
        browDownRight: 0.45,
        mouthFrownLeft: 0.2,
        mouthFrownRight: 0.2,
      }),
    );
    const sustained = frustration.triggers.find((t) => t.reason === "sustained_delta");
    expect(sustained).toBeDefined();
    const scoreBeforeTurn =
      engine.state().hypotheses.find((h) => h.state === "frustrated")?.score ?? 0;
    expect(scoreBeforeTurn).toBeGreaterThan(0.2);

    const turnBase = frustration.endMs + 1_000;
    engine.pushDialogue({ role: "user", text: "Okay, let's just move on.", atMs: turnBase });
    const scoreAfterOneTurn =
      engine.state().hypotheses.find((h) => h.state === "frustrated")?.score ?? 0;
    expect(scoreAfterOneTurn).toBeLessThan(scoreBeforeTurn * 0.8);

    engine.pushDialogue({ role: "user", text: "Anyway, next thing.", atMs: turnBase + 100 });
    engine.pushDialogue({ role: "user", text: "Let's keep going.", atMs: turnBase + 200 });
    const scoreAfterTurns =
      engine.state().hypotheses.find((h) => h.state === "frustrated")?.score ?? 0;
    expect(scoreAfterTurns).toBeLessThan(scoreAfterOneTurn * 0.7);

    // Jump ten minutes ahead and return cleanly to baseline for 15+ seconds.
    const jumpMs = 10 * 60_000;
    const recovery = runVisualSpan(
      engine,
      jumpMs,
      15_500,
      (atMs) => neutralVisual(atMs),
      (atMs) => neutralAcoustic(atMs),
    );
    const recovered = recovery.triggers.find((t) => t.reason === "recovery_to_baseline");
    expect(recovered).toBeDefined();
    expect(recovered!.persistenceMs).toBeGreaterThanOrEqual(15_000);
    expect(
      recovered!.hypotheses[0]!.state === "focused" ||
        recovered!.hypotheses[0]!.state === "relaxed",
    ).toBe(true);
    expect(recovered!.observableCues.join(" ")).toMatch(/eased back|resting/iu);
    expectNonClinicalCues(recovery.triggers);
  });
});
