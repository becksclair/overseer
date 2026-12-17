import { describe, expect, test } from "bun:test";
import type { FramePose } from "@overseer/camera-vision";
import type { AffectTriggerSnapshot, HeadPose, VisualSample } from "./contract.ts";
import {
  applyDevicePoseToVisualSample,
  compensateHeadPoseForDevice,
  evaluateAffectPoseGate,
  gateAffectTriggerForDevicePose,
} from "./device-pose.ts";

function closePose(actual: HeadPose, expected: HeadPose): void {
  expect(actual.pitchDeg).toBeCloseTo(expected.pitchDeg, 5);
  expect(actual.yawDeg).toBeCloseTo(expected.yawDeg, 5);
  expect(actual.rollDeg).toBeCloseTo(expected.rollDeg, 5);
}

/** Decomposes `Rz(roll) * Rx(-pitch)` — the camera-frame pose of a gravity-level face when `camToWorld = Rx(pitch) * Rz(-roll)`. */
function decomposeUprightFaceInCamera(devicePitchDeg: number, deviceRollDeg: number): HeadPose {
  const p = (-devicePitchDeg * Math.PI) / 180;
  const r = (deviceRollDeg * Math.PI) / 180;
  const sp = Math.sin(p);
  const cp = Math.cos(p);
  const sr = Math.sin(r);
  const cr = Math.cos(r);
  // M = Rz(r) * Rx(p)
  const m00 = cr;
  const m10 = sr;
  const m20 = 0;
  const m21 = sp;
  const m22 = cp;
  return {
    pitchDeg: (Math.atan2(m21, m22) * 180) / Math.PI,
    yawDeg: (Math.asin(m20) * 180) / Math.PI,
    rollDeg: (Math.atan2(m10, m00) * 180) / Math.PI,
  };
}

function baseSnapshot(overrides: Partial<AffectTriggerSnapshot> = {}): AffectTriggerSnapshot {
  return {
    atMs: 12_000,
    reason: "sustained_delta",
    persistenceMs: 5_000,
    baselineReady: true,
    baselineSampleCount: 120,
    deltas: {
      smileDelta: 0.4,
      frownDelta: 0.2,
      browFurrowDelta: 0.3,
      browInnerUpDelta: 0.5,
      squintDelta: 0.4,
      jawOpenDelta: 0.6,
      eyeClosureDelta: 0.8,
      headPitchDroopDeg: 10,
      gazeAwayRatio: 0.25,
    },
    fatigue: {
      perclos30s: 0.2,
      slowBlinkCount30s: 2,
      meanBlinkDurationMs: 400,
      yawnCount60s: 0,
      headDroopSustainedMs: 5_000,
    },
    microExpressions: [],
    contradictions: [],
    hypotheses: [],
    uncertainty: 0.3,
    acousticSummary: {
      speechMaskedRatio: 0.2,
      longPauseMs: 1_000,
      pitchFlatness: 0.1,
      sniffleSobBurstCount: 0,
    },
    recentDialogue: [],
    acuteDistressStage1: false,
    observableCues: [],
    ...overrides,
  };
}

function visualSample(overrides: Partial<VisualSample> = {}): VisualSample {
  return {
    atMs: 1_000,
    ownerGate: { status: "matched", faceCount: 1, ownerFaceIndex: 0 },
    facePresent: true,
    confidence: 0.9,
    blendshapes: { mouthSmileLeft: 0.4 },
    headPose: { pitchDeg: 10, yawDeg: -5, rollDeg: 3 },
    gaze: { x: 0.1, y: 0.2, onScreen: true },
    handFace: {
      handNearFace: false,
      handCoveringEyes: false,
      handCoveringMouth: false,
      headInHands: false,
      confidence: 0.1,
    },
    eyeOpenness: 0.8,
    ...overrides,
  };
}

describe("compensateHeadPoseForDevice", () => {
  test("returns sanitized head pose unchanged with no device tilt", () => {
    const head: HeadPose = { pitchDeg: 25, yawDeg: -4, rollDeg: 7 };
    expect(compensateHeadPoseForDevice(head, undefined)).toEqual(head);
    expect(compensateHeadPoseForDevice(head, {})).toEqual(head);
  });

  test("does not compensate when facing environment", () => {
    const head = { pitchDeg: 25, yawDeg: 0, rollDeg: 0 };
    const pose: FramePose = { facing: "environment", pitchDeg: 25, rollDeg: 20 };
    expect(compensateHeadPoseForDevice(head, pose)).toEqual(head);
  });

  test("compensates upward desk-stand pitch for an upright face (camera sees chin-up -25°)", () => {
    const pose: FramePose = { facing: "user", pitchDeg: 25 };
    closePose(compensateHeadPoseForDevice({ pitchDeg: -25, yawDeg: 0, rollDeg: 0 }, pose), {
      pitchDeg: 0,
      yawDeg: 0,
      rollDeg: 0,
    });
  });

  test("compensates high downward-angled phone so upright face does not trigger false droop", () => {
    const pose: FramePose = { facing: "user", pitchDeg: -25 };
    closePose(compensateHeadPoseForDevice({ pitchDeg: 25, yawDeg: 0, rollDeg: 0 }, pose), {
      pitchDeg: 0,
      yawDeg: 0,
      rollDeg: 0,
    });
  });

  test("compensates device roll alone", () => {
    const pose: FramePose = { facing: "user", rollDeg: 20 };
    closePose(compensateHeadPoseForDevice({ pitchDeg: 0, yawDeg: 0, rollDeg: 20 }, pose), {
      pitchDeg: 0,
      yawDeg: 0,
      rollDeg: 0,
    });
  });

  test("compensates combined pitch and roll for Rz(+roll) * Rx(-pitch) without yaw bleed", () => {
    const pose: FramePose = { facing: "user", pitchDeg: 25, rollDeg: 15 };
    const head = decomposeUprightFaceInCamera(25, 15);
    closePose(compensateHeadPoseForDevice(head, pose), { pitchDeg: 0, yawDeg: 0, rollDeg: 0 });

    // Even at 90-degree landscape roll on a tilted stand, pitch does not leak into yaw.
    const landscapeStand: FramePose = { facing: "user", pitchDeg: 25, rollDeg: 90 };
    const landscapeHead = decomposeUprightFaceInCamera(25, 90);
    closePose(compensateHeadPoseForDevice(landscapeHead, landscapeStand), {
      pitchDeg: 0,
      yawDeg: 0,
      rollDeg: 0,
    });
  });

  test("recovers real downward head tilt when user looks straight into a +25° desk stand", () => {
    const pose: FramePose = { facing: "user", pitchDeg: 25 };
    closePose(compensateHeadPoseForDevice({ pitchDeg: 0, yawDeg: 0, rollDeg: 0 }, pose), {
      pitchDeg: 25,
      yawDeg: 0,
      rollDeg: 0,
    });
  });

  test("uses only finite tilt fields", () => {
    const pose: FramePose = { facing: "user", pitchDeg: Number.NaN, rollDeg: 20 };
    const result = compensateHeadPoseForDevice({ pitchDeg: 0, yawDeg: 0, rollDeg: 20 }, pose);
    closePose(result, { pitchDeg: 0, yawDeg: 0, rollDeg: 0 });
  });
});

describe("evaluateAffectPoseGate", () => {
  test("is backward compatible for desktop with no pose", () => {
    expect(evaluateAffectPoseGate(undefined)).toEqual({
      allowInference: true,
      shakeHold: false,
      deltaWeight: 1,
    });
    expect(evaluateAffectPoseGate({})).toEqual({
      allowInference: true,
      shakeHold: false,
      deltaWeight: 1,
    });
  });

  test("hard-blocks rear camera inference", () => {
    const decision = evaluateAffectPoseGate({ facing: "environment" });
    expect(decision).toEqual({
      allowInference: false,
      pauseReason: "rear_camera_facing_environment",
      shakeHold: false,
      deltaWeight: 0,
    });
  });

  test("tapers delta weight between soft and hard shake thresholds", () => {
    expect(evaluateAffectPoseGate({ angularVelDegPerSec: 20 }).deltaWeight).toBe(1);
    expect(evaluateAffectPoseGate({ angularVelDegPerSec: 35 })).toEqual({
      allowInference: true,
      shakeHold: true,
      deltaWeight: 1 - 15 / 25,
      angularVelDegPerSec: 35,
    });
    expect(evaluateAffectPoseGate({ angularVelDegPerSec: 45 }).deltaWeight).toBe(0);
    expect(evaluateAffectPoseGate({ angularVelDegPerSec: 60 }).deltaWeight).toBe(0);
  });

  test("recovers immediately when shake stops", () => {
    const moving = evaluateAffectPoseGate({ facing: "user", angularVelDegPerSec: 50 });
    expect(moving.shakeHold).toBe(true);
    expect(moving.deltaWeight).toBe(0);

    const paused = evaluateAffectPoseGate({ facing: "user", angularVelDegPerSec: 5 });
    expect(paused.shakeHold).toBe(false);
    expect(paused.deltaWeight).toBe(1);
  });

  test("treats invalid angular velocity as shake hold and zero weight", () => {
    for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const decision = evaluateAffectPoseGate({ angularVelDegPerSec: invalid });
      expect(decision.shakeHold).toBe(true);
      expect(decision.deltaWeight).toBe(0);
    }
  });
});

describe("applyDevicePoseToVisualSample", () => {
  test("scrubs facial features on rear camera", () => {
    const input = visualSample();
    const { sample, gate } = applyDevicePoseToVisualSample(input, { facing: "environment" });
    expect(gate.allowInference).toBe(false);
    expect(sample).toEqual({
      atMs: input.atMs,
      ownerGate: { status: "disabled", faceCount: 0 },
      facePresent: false,
      confidence: 0,
    });
    expect("blendshapes" in sample).toBe(false);
    expect("headPose" in sample).toBe(false);
    expect("gaze" in sample).toBe(false);
    expect("handFace" in sample).toBe(false);
    expect("eyeOpenness" in sample).toBe(false);
  });

  test("compensates head pose for front camera", () => {
    const input = visualSample({ headPose: { pitchDeg: -15, yawDeg: 0, rollDeg: 0 } });
    const { sample, gate } = applyDevicePoseToVisualSample(input, {
      facing: "user",
      pitchDeg: 25,
    });
    expect(gate.allowInference).toBe(true);
    expect(sample.facePresent).toBe(true);
    closePose(sample.headPose!, { pitchDeg: 10, yawDeg: 0, rollDeg: 0 });
    expect(input.headPose?.pitchDeg).toBe(-15);
  });

  test("preserves sample when no head pose is present", () => {
    const input = visualSample({ headPose: undefined });
    const { sample } = applyDevicePoseToVisualSample(input, { facing: "user", pitchDeg: 25 });
    expect(sample).toBe(input);
  });
});

describe("gateAffectTriggerForDevicePose", () => {
  test("suppresses trigger on rear camera", () => {
    const snapshot = baseSnapshot();
    const result = gateAffectTriggerForDevicePose(snapshot, { facing: "environment" });
    expect(result.allow).toBe(false);
    expect(result.suppressedReason).toBe("rear_camera");
    expect(result.snapshot).toBe(snapshot);
  });

  test("suppresses trigger during shake hold", () => {
    const snapshot = baseSnapshot();
    const result = gateAffectTriggerForDevicePose(snapshot, { angularVelDegPerSec: 40 });
    expect(result.allow).toBe(false);
    expect(result.suppressedReason).toBe("imu_shake");
    expect(result.snapshot).toBe(snapshot);
  });

  test("scales facial deltas by taper weight and preserves gazeAwayRatio", () => {
    const snapshot = baseSnapshot();
    const result = gateAffectTriggerForDevicePose(snapshot, { angularVelDegPerSec: 30 });
    expect(result.allow).toBe(true);
    expect(result.gate.deltaWeight).toBeCloseTo(0.6, 5);
    expect(result.snapshot.deltas.smileDelta).toBeCloseTo(0.24, 5);
    expect(result.snapshot.deltas.frownDelta).toBeCloseTo(0.12, 5);
    expect(result.snapshot.deltas.browFurrowDelta).toBeCloseTo(0.18, 5);
    expect(result.snapshot.deltas.browInnerUpDelta).toBeCloseTo(0.3, 5);
    expect(result.snapshot.deltas.squintDelta).toBeCloseTo(0.24, 5);
    expect(result.snapshot.deltas.jawOpenDelta).toBeCloseTo(0.36, 5);
    expect(result.snapshot.deltas.eyeClosureDelta).toBeCloseTo(0.48, 5);
    expect(result.snapshot.deltas.headPitchDroopDeg).toBeCloseTo(6, 5);
    expect(result.snapshot.deltas.gazeAwayRatio).toBe(0.25);
    expect(snapshot.deltas.smileDelta).toBe(0.4);
  });

  test("returns snapshot unchanged when steady", () => {
    const snapshot = baseSnapshot();
    const result = gateAffectTriggerForDevicePose(snapshot, { angularVelDegPerSec: 10 });
    expect(result.allow).toBe(true);
    expect(result.snapshot).toBe(snapshot);
  });
});
