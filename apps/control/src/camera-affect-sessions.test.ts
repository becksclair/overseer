import { describe, expect, test } from "bun:test";
import {
  AFFECT_NOTE_END,
  AFFECT_NOTE_HEADER,
  AFFECT_NOTE_START,
  createFakeAffectJudge,
  type AffectDiagnosticEvent,
  type AffectTriggerSnapshot,
  type CameraFrame,
} from "@overseer/camera-affect";
import type { CameraAffectVoiceNote } from "@overseer/provider-openai";
import { CameraAffectSessions, parseAffectTriggerSnapshot } from "./camera-affect-sessions.ts";
import { sanitize } from "./diagnostic-sanitize.ts";

function sampleSnapshot(overrides: Partial<AffectTriggerSnapshot> = {}): AffectTriggerSnapshot {
  return {
    atMs: 30_000,
    reason: "sustained_delta",
    persistenceMs: 6_000,
    baselineReady: true,
    baselineSampleCount: 120,
    deltas: {
      smileDelta: -0.2,
      frownDelta: 0.05,
      browFurrowDelta: 0.1,
      browInnerUpDelta: 0.2,
      squintDelta: 0.05,
      jawOpenDelta: 0,
      eyeClosureDelta: 0.15,
      headPitchDroopDeg: 4,
      gazeAwayRatio: 0.1,
    },
    fatigue: {
      perclos30s: 0.18,
      slowBlinkCount30s: 2,
      meanBlinkDurationMs: 380,
      yawnCount60s: 0,
      headDroopSustainedMs: 4_000,
    },
    microExpressions: [],
    contradictions: [],
    hypotheses: [{ state: "sad", score: 0.8, evidence: ["mouth corners dropped"] }],
    uncertainty: 0.2,
    acousticSummary: {
      speechMaskedRatio: 0.1,
      longPauseMs: 3_000,
      pitchFlatness: 0.5,
      sniffleSobBurstCount: 0,
    },
    recentDialogue: [],
    acuteDistressStage1: false,
    observableCues: ["expression flattened and eyes look heavy"],
    ...overrides,
  };
}

const sampleFrame: CameraFrame = {
  id: "f-1",
  atMs: 30_000,
  mime: "image/jpeg",
  bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
  width: 640,
  height: 360,
};

describe("CameraAffectSessions", () => {
  test("validates trigger payloads and rejects malformed input", () => {
    expect(parseAffectTriggerSnapshot(sampleSnapshot()).ok).toBe(true);
    expect(parseAffectTriggerSnapshot({ atMs: -1 }).ok).toBe(false);
    expect(parseAffectTriggerSnapshot(null).ok).toBe(false);
  });

  test("delivers standing instruction, routes tiers, enriches dialogue, and logs non-content diagnostics only", async () => {
    const notes: CameraAffectVoiceNote[] = [];
    const diagnostics: AffectDiagnosticEvent[] = [];
    const sessions = new CameraAffectSessions({
      createJudge: () =>
        createFakeAffectJudge({
          decide: (input) =>
            input.snapshot.acuteDistressStage1
              ? {
                  perceivedState: "distressed",
                  socialAction: "direct_inquire",
                  effectiveAction: "direct_inquire",
                  directInquireVerified: true,
                }
              : {
                  perceivedState: "sad",
                  socialAction: "soft_inquire",
                  effectiveAction: "soft_inquire",
                  directInquireVerified: false,
                },
        }),
      recentFrames: () => [sampleFrame],
      recentDialogue: () => [{ role: "user", text: "I'm fine.", atMs: 28_000 }],
      noteAffect: (_sid, note) => {
        notes.push(note);
        return true;
      },
      onDiagnostic: (_sid, event) => diagnostics.push(event),
    });

    const softOutcome = await sessions.handleTrigger("s-1", "cam-1", sampleSnapshot());
    expect(softOutcome).toEqual({ accepted: true, effectiveAction: "soft_inquire" });
    expect(notes[0]!.kind).toBe("enabled");
    expect(notes[1]!.kind).toBe("soft_inquire");

    const directOutcome = await sessions.handleTrigger(
      "s-1",
      "cam-1",
      sampleSnapshot({
        atMs: 45_000,
        reason: "acute_distress_candidate",
        acuteDistressStage1: true,
        observableCues: ["visibly crying with head in hands"],
      }),
    );
    expect(directOutcome).toEqual({ accepted: true, effectiveAction: "direct_inquire" });
    expect(notes.some((n) => n.kind === "direct_inquire")).toBe(true);

    // Second direct_inquire within 10 min is suppressed by cooldown.
    const cooled = await sessions.handleTrigger(
      "s-1",
      "cam-1",
      sampleSnapshot({
        atMs: 90_000,
        reason: "acute_distress_candidate",
        acuteDistressStage1: true,
      }),
    );
    expect(cooled).toEqual({
      accepted: true,
      effectiveAction: "remain_silent",
      suppressedReason: "cooldown",
    });

    // Diagnostics carry zero cue text, zero blendshapes, zero state labels, zero images.
    const serialized = JSON.stringify(diagnostics);
    expect(serialized).not.toContain("expression flattened");
    expect(serialized).not.toContain("visibly crying");
    expect(serialized).not.toContain("I'm fine");
    expect(serialized).not.toContain("distressed");
    expect(serialized).not.toContain("blendshape");
  });

  test("diagnostic sanitizer scrubs echoed affect blocks and sensitive affect keys", () => {
    const cleaned = sanitize({
      providerError: `Echo: ${AFFECT_NOTE_HEADER}\n${AFFECT_NOTE_START}\neyes look heavy and tearing up\n${AFFECT_NOTE_END}`,
      blendshapes: { mouthSmileLeft: 0.42 },
      ownerEmbedding: [0.1, 0.2, 0.3],
      observableCues: ["head bowed"],
      tier: "soft_inquire",
      latencyMs: 185,
    });
    const text = JSON.stringify(cleaned);
    expect(text).toContain("[omitted affect note]");
    expect(text).not.toContain("eyes look heavy");
    expect(text).not.toContain("head bowed");
    expect(text).not.toContain("mouthSmileLeft");
    expect(cleaned.blendshapes).toBe("[redacted]");
    expect(cleaned.ownerEmbedding).toBe("[redacted]");
    expect(cleaned.observableCues).toBe("[redacted]");
    expect(cleaned.tier).toBe("soft_inquire");
    expect(cleaned.latencyMs).toBe(185);
  });
});
