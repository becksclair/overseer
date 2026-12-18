import { describe, expect, test } from "bun:test";
import {
  AFFECT_DEFAULTS,
  AFFECT_NOTE_END,
  AFFECT_NOTE_START,
  ALL_AFFECT_NOTE_HEADERS,
  affectNoteHeader,
  affectStandingInstruction,
  BLENDSHAPE_NAMES,
  PERCEIVED_STATES,
  SOCIAL_ACTIONS,
  createFakeAffectJudge,
  formatAffectCue,
  makeAcousticSample,
  makeVisualSample,
  normalizeActionProbabilities,
  normalizeStateProbabilities,
  sanitizeObservableCue,
  type AffectTriggerSnapshot,
} from "./index.ts";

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
    hypotheses: [{ state: "tired", score: 0.72, evidence: ["eyes look heavy", "blinking slowly"] }],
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

describe("@overseer/camera-affect contract", () => {
  test("lists all 52 canonical ARKit blendshapes without duplicates", () => {
    expect(BLENDSHAPE_NAMES).toHaveLength(52);
    expect(new Set(BLENDSHAPE_NAMES).size).toBe(52);
  });

  test("normalizes perceived_state and social_action probability distributions", () => {
    const states = normalizeStateProbabilities({ tired: 3, focused: 1 });
    expect(Object.keys(states)).toHaveLength(PERCEIVED_STATES.length);
    expect(states.tired).toBeCloseTo(0.75, 6);
    expect(states.focused).toBeCloseTo(0.25, 6);
    expect(states.distressed).toBe(0);

    const actions = normalizeActionProbabilities({});
    expect(Object.keys(actions)).toHaveLength(SOCIAL_ACTIONS.length);
    expect(actions.remain_silent).toBe(1);
  });

  test("scrubs clinical labels and raw numeric scores from observable cues", () => {
    const cleaned = sanitizeObservableCue(
      "user is depressed (0.78) with 84% PERCLOS and heavy eyes",
    );
    expect(cleaned).not.toMatch(/depressed|0\.78|84%|perclos/iu);
    expect(cleaned).toContain("heavy eyes");
  });

  test("formats cues by tier and enforces two-stage verification for direct_inquire", () => {
    const snap = sampleSnapshot();
    expect(
      formatAffectCue(
        {
          effectiveAction: "remain_silent",
          perceivedState: "focused",
          directInquireVerified: false,
        },
        snap,
      ),
    ).toBeUndefined();

    const soft = formatAffectCue(
      { effectiveAction: "soft_inquire", perceivedState: "tired", directInquireVerified: false },
      snap,
    );
    expect(soft).toContain(AFFECT_NOTE_START);
    expect(soft).toContain(AFFECT_NOTE_END);

    expect(
      formatAffectCue(
        {
          effectiveAction: "direct_inquire",
          perceivedState: "distressed",
          directInquireVerified: false,
        },
        snap,
      ),
    ).toBeUndefined();

    const direct = formatAffectCue(
      {
        effectiveAction: "direct_inquire",
        perceivedState: "distressed",
        directInquireVerified: true,
      },
      sampleSnapshot({ observableCues: ["tearing up with head in hands"] }),
    );
    expect(direct).toContain("tearing up with head in hands");
    expect(direct).toContain("without mentioning cameras");
  });

  test("formats es-ES cues with locale catalogs while keeping note markers invariant", () => {
    const snap = sampleSnapshot({ observableCues: ["se le ven los ojos pesados"] });
    expect(ALL_AFFECT_NOTE_HEADERS).toContain(affectNoteHeader("es-ES"));
    expect(ALL_AFFECT_NOTE_HEADERS).toContain(affectNoteHeader("en"));
    expect(affectStandingInstruction("es-ES")).toContain("cámara");

    const attune = formatAffectCue(
      { effectiveAction: "attune", perceivedState: "tired", directInquireVerified: false },
      snap,
      "es-ES",
    );
    expect(attune).toContain("agotada");
    expect(attune).not.toContain(AFFECT_NOTE_START);

    const soft = formatAffectCue(
      {
        effectiveAction: "soft_inquire",
        perceivedState: "tired",
        directInquireVerified: false,
      },
      sampleSnapshot({
        observableCues: ["ojos pesados y diagnóstico clínico con depresión y ansiedad"],
        contradictions: ["verbal_fine_visual_slump"],
      }),
      "es-ES",
    );
    expect(soft).toContain(affectNoteHeader("es-ES"));
    expect(soft).toContain(AFFECT_NOTE_START);
    expect(soft).toContain(AFFECT_NOTE_END);
    expect(soft).toContain("Ha dicho que está bien");
    expect(soft).not.toMatch(/diagnóstico|clínico|depresión|ansiedad/iu);

    const direct = formatAffectCue(
      {
        effectiveAction: "direct_inquire",
        perceivedState: "distressed",
        directInquireVerified: true,
      },
      sampleSnapshot({ observableCues: ["está llorando con puntuación 87% y probabilidad alta"] }),
      "es-ES",
    );
    expect(direct).toContain("Oye… ¿qué pasa?");
    expect(direct).toContain(AFFECT_NOTE_START);
    expect(direct).not.toMatch(/puntuación|probabilidad|87%/iu);

    const scrubbed = sanitizeObservableCue(
      "depresión, deprimida, ansiedad, bipolar, ataque de pánico, clínica, diagnóstico, puntuación, probabilidad, confianza",
    );
    expect(scrubbed).not.toMatch(
      /depresi[oó]n|deprimid[ao]|ansiedad|bipolar|p[aá]nico|cl[ií]nic[ao]|diagn[oó]stic[ao]|puntuaci[oó]n|probabilidad|confianza/iu,
    );
    expect(scrubbed).not.toContain("deprimida");
    const pluralScrubbed = sanitizeObservableCue(
      "diagnósticos, puntuaciones, probabilidades, clínicas, deprimidas, depresivos",
    );
    expect(pluralScrubbed).not.toMatch(
      /diagn[oó]stic|puntuaci|probabilidad|cl[ií]nic|deprimid|depresiv/iu,
    );
  });

  test("es-ES localizes observable cues emitted by temporal affect signals", () => {
    const localized = formatAffectCue(
      {
        effectiveAction: "soft_inquire",
        perceivedState: "frustrated",
        directInquireVerified: false,
      },
      sampleSnapshot({
        observableCues: [
          "brow has stayed furrowed for several seconds",
          "eyes look heavy and blinking slowly",
        ],
        contradictions: [],
      }),
      "es-ES",
    );
    expect(localized).toContain("lleva varios segundos con el ceño fruncido");
    expect(localized).toContain("los ojos se ven pesados y parpadea despacio");
    expect(localized).not.toContain("brow has stayed furrowed for several seconds");
    expect(localized).not.toContain("eyes look heavy and blinking slowly");
  });

  test("fake visual/acoustic helpers and fake judge enforce standby and two-stage lock", async () => {
    const visual = makeVisualSample({
      atMs: 1_000,
      ownerGate: { status: "non_owner", faceCount: 1 },
    });
    expect(visual.facePresent).toBe(false);
    expect(visual.blendshapes).toBeUndefined();

    const acoustic = makeAcousticSample({ atMs: 1_000, speechActive: true });
    expect(acoustic.pauseDurationMs).toBe(0);

    const judge = createFakeAffectJudge();
    const distressedSnap = sampleSnapshot({
      reason: "acute_distress_candidate",
      acuteDistressStage1: true,
      hypotheses: [{ state: "distressed", score: 0.9, evidence: ["visibly crying"] }],
      observableCues: ["visibly crying"],
    });

    // Without a frame, direct_inquire is downgraded to soft_inquire (stage2_unverified).
    const noFrame = await judge.judge({ snapshot: distressedSnap });
    expect(noFrame.ok).toBe(true);
    if (noFrame.ok) {
      expect(noFrame.decision.directInquireVerified).toBe(false);
      expect(noFrame.decision.effectiveAction).toBe("soft_inquire");
      expect(noFrame.decision.suppressedReason).toBe("stage2_unverified");
    }

    // In standby, all interventions are suppressed.
    const standby = await judge.judge({
      snapshot: distressedSnap,
      standby: true,
      frames: [
        {
          id: "f-1",
          atMs: 30_000,
          mime: "image/jpeg",
          bytes: new Uint8Array([0xff, 0xd8, 0xff]),
          width: 640,
          height: 360,
        },
      ],
    });
    expect(standby.ok).toBe(true);
    if (standby.ok) {
      expect(standby.decision.effectiveAction).toBe("remain_silent");
      expect(standby.decision.suppressedReason).toBe("standby");
    }
    expect(AFFECT_DEFAULTS.directInquireCooldownMs).toBe(600_000);
  });
});
