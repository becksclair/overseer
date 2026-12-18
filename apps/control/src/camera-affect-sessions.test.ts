import { describe, expect, test } from "bun:test";
import {
  AFFECT_NOTE_END,
  AFFECT_NOTE_HEADER,
  AFFECT_NOTE_START,
  affectNoteHeader,
  affectStandingInstruction,
  createFakeAffectJudge,
  type AffectDiagnosticEvent,
  type AffectTriggerSnapshot,
  type CameraFrame,
} from "@overseer/camera-affect";
import type { CameraAffectVoiceNote } from "@overseer/provider-openai";
import { AffectTraceRing } from "./analysis-affect-trace.ts";
import { SpatialTraceRing } from "./analysis-spatial-trace.ts";
import {
  CameraAffectSessions,
  parseAffectSessionStatus,
  parseAffectTriggerSnapshot,
} from "./camera-affect-sessions.ts";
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

    const spanish = sanitize({
      providerError: `Echo: ${affectNoteHeader("es-ES")}\n${AFFECT_NOTE_START}\nse la ve agotada\n${AFFECT_NOTE_END}`,
    });
    expect(spanish.providerError).toBe("Echo: [omitted affect note]");
    expect(spanish.providerError).not.toContain("agotada");
  });

  test("uses personaLanguage for the es-ES standing instruction and decision locale", async () => {
    const notes: CameraAffectVoiceNote[] = [];
    const seenLocales: Array<string | undefined> = [];
    const judge = createFakeAffectJudge({
      decide: (input) => {
        seenLocales.push(input.locale);
        return {
          perceivedState: "tired",
          socialAction: "soft_inquire",
          effectiveAction: "soft_inquire",
          directInquireVerified: false,
        };
      },
    });
    const sessions = new CameraAffectSessions({
      createJudge: () => judge,
      recentFrames: () => [],
      personaLanguage: () => "es-ES",
      noteAffect: (_sid, note) => {
        notes.push(note);
        return true;
      },
    });

    const outcome = await sessions.handleTrigger("s-es", "cam-1", sampleSnapshot());
    expect(outcome).toEqual({ accepted: true, effectiveAction: "soft_inquire" });
    expect(seenLocales).toEqual(["es-ES"]);
    expect(notes[0]).toEqual({
      kind: "enabled",
      instruction: affectStandingInstruction("es-ES"),
    });
    expect(notes[1]?.kind).toBe("soft_inquire");
    if (notes[1]?.kind === "soft_inquire") {
      expect(notes[1].text).toContain(affectNoteHeader("es-ES"));
    }
  });

  test("records evaluations into RAM-only AffectTraceRing while suppressing Live injection in Analysis Mode, and wipes on closeSession", async () => {
    const notes: CameraAffectVoiceNote[] = [];
    const affectTrace = new AffectTraceRing();
    let inAnalysis = true;
    const sessions = new CameraAffectSessions({
      createJudge: () =>
        createFakeAffectJudge({
          decide: () => ({
            perceivedState: "tired",
            stateConfidence: 0.84,
            socialAction: "soft_inquire",
            effectiveAction: "soft_inquire",
            actionConfidence: 0.81,
            directInquireVerified: false,
          }),
        }),
      recentFrames: () => [],
      isAnalysisMode: () => inAnalysis,
      affectTrace,
      noteAffect: (_sessionId, note) => {
        notes.push(note);
        return true;
      },
    });

    const outcome = await sessions.handleTrigger(
      "s-analysis",
      "cam-1",
      sampleSnapshot({ atMs: 12_000, reason: "fatigue_sustained" }),
    );
    expect(outcome).toEqual({
      accepted: true,
      effectiveAction: "remain_silent",
      suppressedReason: "analysis_mode",
    });
    expect(notes).toHaveLength(0);

    const queried = affectTrace.query("s-analysis");
    expect(queried.entries).toHaveLength(1);
    expect(queried.entries[0]).toMatchObject({
      triggerReason: "fatigue_sustained",
      baselineReady: true,
      topState: "tired",
      socialAction: "soft_inquire",
      effectiveAction: "remain_silent",
      suppressedReason: "analysis_mode",
      analysisSuppressed: true,
    });
    expect(queried.entries[0]!.perceivedState?.tired).toBeGreaterThan(0.7);

    // Exiting analysis mode resumes Live injections.
    inAnalysis = false;
    const afterExit = await sessions.handleTrigger(
      "s-analysis",
      "cam-1",
      sampleSnapshot({ atMs: 120_000, reason: "fatigue_sustained" }),
    );
    expect(afterExit).toEqual({ accepted: true, effectiveAction: "soft_inquire" });
    expect(notes.some((n) => n.kind === "soft_inquire")).toBe(true);
    expect(affectTrace.size("s-analysis")).toBe(2);

    // Closing the camera session clears the RAM trace immediately.
    sessions.closeSession("s-analysis");
    expect(affectTrace.size("s-analysis")).toBe(0);
    expect(affectTrace.query("s-analysis").entries).toEqual([]);
  });

  test("pauses affect inference on rear camera and IMU shake without invoking Layer 4 judge", async () => {
    let judgeCalls = 0;
    let lastHeadPitchDroop = 0;
    const notes: CameraAffectVoiceNote[] = [];
    const affectTrace = new AffectTraceRing();
    const spatialTrace = new SpatialTraceRing();
    let activePose:
      | { facing?: "user" | "environment"; angularVelDegPerSec?: number; pitchDeg?: number }
      | undefined = { facing: "environment", angularVelDegPerSec: 5 };

    const sessions = new CameraAffectSessions({
      createJudge: () => ({
        mode: "decisions-image",
        async judge(input) {
          judgeCalls += 1;
          lastHeadPitchDroop = input.snapshot.deltas.headPitchDroopDeg;
          return {
            ok: true,
            decision: {
              atMs: input.snapshot.atMs,
              mode: "decisions-image",
              perceivedState: "tired",
              stateConfidence: 0.8,
              stateProbabilities: {
                focused: 0.05,
                relaxed: 0.05,
                amused: 0,
                tired: 0.8,
                frustrated: 0.05,
                sad: 0.05,
                distressed: 0,
                unclear: 0,
              },
              socialAction: "attune",
              actionConfidence: 0.8,
              actionProbabilities: {
                remain_silent: 0.1,
                attune: 0.8,
                soft_inquire: 0.1,
                direct_inquire: 0,
              },
              directInquireVerified: false,
              effectiveAction: "attune",
              cueText: "User looks slightly tired.",
              latencyMs: 5,
              usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, costUsd: 0 },
            },
          };
        },
      }),
      recentFrames: () => [],
      latestPose: () => activePose,
      affectTrace,
      spatialTrace,
      noteAffect: (_sessionId, note) => {
        notes.push(note);
        return true;
      },
    });

    // Rear camera (walking outdoors) must never run affect inference on passersby or mark session active.
    const rear = await sessions.handleTrigger("s-walk", "cam-1", sampleSnapshot({ atMs: 1_000 }));
    expect(rear).toEqual({
      accepted: true,
      effectiveAction: "remain_silent",
      suppressedReason: "rear_camera",
    });
    expect(sessions.sessionStatus("s-walk")).toEqual({ active: false, baselineReady: false });
    expect(judgeCalls).toBe(0);
    expect(notes).toHaveLength(0);

    // Front camera with heavy walking shake holds triggers without calling Layer 4.
    activePose = { facing: "user", angularVelDegPerSec: 42 };
    const shook = await sessions.handleTrigger("s-walk", "cam-1", sampleSnapshot({ atMs: 2_000 }));
    expect(shook).toEqual({
      accepted: true,
      effectiveAction: "remain_silent",
      suppressedReason: "imu_shake",
    });
    expect(judgeCalls).toBe(0);

    // Mild walking motion (25..35 deg/s) scales deltas down before passing to Layer 4.
    activePose = { facing: "user", angularVelDegPerSec: 32.5 };
    const gentle = await sessions.handleTrigger("s-walk", "cam-1", sampleSnapshot({ atMs: 3_000 }));
    expect(gentle.accepted).toBe(true);
    expect(judgeCalls).toBe(1);
    expect(lastHeadPitchDroop).toBeCloseTo(sampleSnapshot().deltas.headPitchDroopDeg * 0.5, 4);

    const spatial = spatialTrace.query("s-walk");
    expect(spatial.counters.rearAffectPauses).toBe(1);
    expect(spatial.counters.shakeHolds).toBe(1);
    expect(spatial.entries.map((e) => e.affectGate?.suppressedReason)).toEqual([
      "rear_camera",
      "imu_shake",
      undefined,
    ]);
  });

  test("defensively filters rear-camera frames before passing them to Layer 4 judge", async () => {
    let seenFrameIds: string[] = [];
    const sessions = new CameraAffectSessions({
      createJudge: () => ({
        mode: "decisions-image",
        async judge(input) {
          seenFrameIds = (input.frames ?? []).map((f) => f.id);
          return {
            ok: true,
            decision: {
              atMs: input.snapshot.atMs,
              mode: "decisions-image",
              perceivedState: "focused",
              stateConfidence: 0.9,
              stateProbabilities: {
                focused: 0.9,
                relaxed: 0.1,
                amused: 0,
                tired: 0,
                frustrated: 0,
                sad: 0,
                distressed: 0,
                unclear: 0,
              },
              socialAction: "remain_silent",
              actionConfidence: 0.9,
              actionProbabilities: {
                remain_silent: 0.9,
                attune: 0.1,
                soft_inquire: 0,
                direct_inquire: 0,
              },
              directInquireVerified: false,
              effectiveAction: "remain_silent",
              latencyMs: 1,
              usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: 0 },
            },
          };
        },
      }),
      recentFrames: () => [
        {
          id: "f-rear",
          atMs: 500,
          mime: "image/jpeg",
          bytes: new Uint8Array([0xff, 0xd8]),
          width: 640,
          height: 360,
          pose: { facing: "environment" },
        },
        {
          id: "f-front",
          atMs: 2_500,
          mime: "image/jpeg",
          bytes: new Uint8Array([0xff, 0xd8]),
          width: 640,
          height: 360,
          pose: { facing: "user" },
        },
      ],
      latestPose: () => ({ facing: "user", angularVelDegPerSec: 4 }),
      noteAffect: () => true,
    });

    await sessions.handleTrigger("s-flip", "cam-1", sampleSnapshot({ atMs: 2_500 }));
    expect(seenFrameIds).toEqual(["f-front"]);
  });

  test("tracks zero-cost affect session status and baseline readiness before any trigger fires", () => {
    let judgeCalls = 0;
    const sessions = new CameraAffectSessions({
      createJudge: () => ({
        mode: "decisions-image",
        async judge() {
          judgeCalls += 1;
          throw new Error("judge should not run for status updates");
        },
      }),
      recentFrames: () => [],
      noteAffect: () => true,
    });

    expect(parseAffectSessionStatus({ active: true, baselineReady: false }).ok).toBe(true);
    expect(parseAffectSessionStatus({ active: "yes", baselineReady: false }).ok).toBe(false);

    // Before any producer reports status, session is inactive (prevents Analysis Mode exit leak).
    expect(sessions.sessionStatus("s-ipad")).toEqual({ active: false, baselineReady: false });

    expect(
      sessions.noteStatus("s-ipad", "cam-1", {
        active: true,
        baselineReady: false,
        ownerGateStatus: "disabled",
      }),
    ).toEqual({ accepted: true });
    expect(sessions.sessionStatus("s-ipad")).toEqual({
      active: true,
      baselineReady: false,
      ownerGateStatus: "disabled",
    });

    sessions.noteStatus("s-ipad", "cam-1", {
      active: true,
      baselineReady: true,
      baselineSampleCount: 150,
      ownerGateStatus: "disabled",
    });
    expect(sessions.sessionStatus("s-ipad")).toEqual({
      active: true,
      baselineReady: true,
      ownerGateStatus: "disabled",
    });

    // Flipping to rear camera clears active and baselineReady without invoking the judge.
    sessions.noteStatus("s-ipad", "cam-1", {
      active: false,
      baselineReady: true,
      ownerGateStatus: "disabled",
    });
    expect(sessions.sessionStatus("s-ipad")).toEqual({
      active: false,
      baselineReady: false,
      ownerGateStatus: "disabled",
    });
    expect(judgeCalls).toBe(0);
  });
});
