/**
 * Device-pose compensation and safety gating for the local camera affect pipeline.
 *
 * Compensates head orientation for tilted/rolled front cameras (desk stands, propped tablets,
 * phones held below eye level), enforces the rear-camera privacy gate so visual affect inference
 * never runs on passersby, and tapers visual facial deltas during IMU-detected walking shake.
 */
import { DEFAULT_MOTION_STABLE_DEG_PER_SEC, type FramePose } from "@overseer/camera-vision";
import type { AffectTriggerSnapshot, HeadPose, VisualSample } from "./contract.ts";

type Mat3 = readonly [number, number, number, number, number, number, number, number, number];

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

function multiply(a: Mat3, b: Mat3): Mat3 {
  const out = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      out[row * 3 + col] =
        a[row * 3]! * b[col]! + a[row * 3 + 1]! * b[3 + col]! + a[row * 3 + 2]! * b[6 + col]!;
    }
  }
  return out as unknown as Mat3;
}

function rotX(deg: number): Mat3 {
  const rad = deg * DEG_TO_RAD;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [1, 0, 0, 0, c, -s, 0, s, c];
}

function rotY(deg: number): Mat3 {
  const rad = deg * DEG_TO_RAD;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [c, 0, s, 0, 1, 0, -s, 0, c];
}

function rotZ(deg: number): Mat3 {
  const rad = deg * DEG_TO_RAD;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function cleanZero(value: number): number {
  return Object.is(value, -0) || value === 0 ? 0 : value;
}

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function sanitizeHeadPose(headPose: HeadPose): HeadPose {
  return {
    pitchDeg: cleanZero(clamp(finiteOrZero(headPose.pitchDeg), -90, 90)),
    yawDeg: cleanZero(clamp(finiteOrZero(headPose.yawDeg), -90, 90)),
    rollDeg: cleanZero(clamp(finiteOrZero(headPose.rollDeg), -180, 180)),
  };
}

function hasDeviceTilt(devicePose: FramePose | undefined): devicePose is FramePose {
  if (!devicePose || devicePose.facing === "environment") return false;
  const pitchRefined = devicePose.pitchDeg !== undefined && Number.isFinite(devicePose.pitchDeg);
  const rollRefined = devicePose.rollDeg !== undefined && Number.isFinite(devicePose.rollDeg);
  return pitchRefined || rollRefined;
}

/**
 * Compensates a camera-relative head pose for device pitch and roll.
 *
 * MediaPipe's camera looks along `-Z_cam`, with `+Z_face` pointing from the face toward the lens:
 * `R_face_to_cam = Rz(roll) * Ry(-yaw) * Rx(pitch)`.
 * For a front camera tilted by `FramePose.pitchDeg` (positive = optical axis aimed upward toward
 * the sky) and rolled by `FramePose.rollDeg` (positive = image top tilted clockwise relative to
 * gravity), `R_cam_to_world = Rx(devicePitch) * Rz(-deviceRoll)` keeps optical-axis elevation free
 * of spurious yaw when rolled, and `R_face_to_world = R_cam_to_world * R_face_to_cam`.
 */
export function compensateHeadPoseForDevice(
  headPose: HeadPose,
  devicePose: FramePose | undefined,
): HeadPose {
  if (!hasDeviceTilt(devicePose)) return sanitizeHeadPose(headPose);

  const sanitized = sanitizeHeadPose(headPose);
  const devicePitch =
    devicePose.pitchDeg !== undefined && Number.isFinite(devicePose.pitchDeg)
      ? devicePose.pitchDeg
      : 0;
  const deviceRoll =
    devicePose.rollDeg !== undefined && Number.isFinite(devicePose.rollDeg)
      ? devicePose.rollDeg
      : 0;

  const faceToCam = multiply(
    multiply(rotZ(sanitized.rollDeg), rotY(-sanitized.yawDeg)),
    rotX(sanitized.pitchDeg),
  );
  const camToWorld = multiply(rotX(devicePitch), rotZ(-deviceRoll));
  const faceToWorld = multiply(camToWorld, faceToCam);

  const yaw = Math.asin(clamp(faceToWorld[6]!, -1, 1)) * RAD_TO_DEG;
  const pitch = Math.atan2(faceToWorld[7]!, faceToWorld[8]!) * RAD_TO_DEG;
  const roll = Math.atan2(faceToWorld[3]!, faceToWorld[0]!) * RAD_TO_DEG;

  return {
    pitchDeg: cleanZero(clamp(pitch, -90, 90)),
    yawDeg: cleanZero(clamp(yaw, -90, 90)),
    rollDeg: cleanZero(clamp(roll, -180, 180)),
  };
}

export interface AffectPoseGateOptions {
  softShakeDegPerSec?: number;
  shakeHoldDegPerSec?: number;
  hardShakeDegPerSec?: number;
}

export interface AffectPoseGateDecision {
  allowInference: boolean;
  pauseReason?: "rear_camera_facing_environment";
  shakeHold: boolean;
  /** Quality weight in `[0, 1]` applied to visual facial deltas. */
  deltaWeight: number;
  angularVelDegPerSec?: number;
}

function validThreshold(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** Evaluates the rear-camera safety gate and IMU-shake delta weighting for a frame pose. */
export function evaluateAffectPoseGate(
  devicePose: FramePose | undefined,
  options?: AffectPoseGateOptions,
): AffectPoseGateDecision {
  const soft = validThreshold(options?.softShakeDegPerSec, 20);
  const hold = validThreshold(options?.shakeHoldDegPerSec, 35);
  const hard = validThreshold(options?.hardShakeDegPerSec, DEFAULT_MOTION_STABLE_DEG_PER_SEC);

  const rearCamera = devicePose?.facing === "environment";
  const rawVelocity = devicePose?.angularVelDegPerSec;
  const velocityValid =
    rawVelocity === undefined || (Number.isFinite(rawVelocity) && rawVelocity >= 0);

  let shakeHold = false;
  let deltaWeight = 1;

  if (rawVelocity !== undefined) {
    if (!velocityValid) {
      shakeHold = true;
      deltaWeight = 0;
    } else {
      shakeHold = rawVelocity >= hold;
      if (rawVelocity <= soft) {
        deltaWeight = 1;
      } else if (rawVelocity >= hard) {
        deltaWeight = 0;
      } else if (hard <= soft) {
        deltaWeight = 0;
      } else {
        deltaWeight = clamp(1 - (rawVelocity - soft) / (hard - soft), 0, 1);
      }
    }
  }

  if (rearCamera) {
    return {
      allowInference: false,
      pauseReason: "rear_camera_facing_environment",
      shakeHold,
      deltaWeight: 0,
      ...(rawVelocity !== undefined ? { angularVelDegPerSec: rawVelocity } : {}),
    };
  }

  return {
    allowInference: true,
    shakeHold,
    deltaWeight,
    ...(rawVelocity !== undefined ? { angularVelDegPerSec: rawVelocity } : {}),
  };
}

/**
 * Applies device-pose gating to a Layer 1 visual sample. Rear-camera frames are scrubbed of all
 * facial features so no passerby features ever enter Layer 3.
 */
export function applyDevicePoseToVisualSample(
  sample: VisualSample,
  devicePose: FramePose | undefined,
  options?: AffectPoseGateOptions,
): { sample: VisualSample; gate: AffectPoseGateDecision } {
  const gate = evaluateAffectPoseGate(devicePose, options);
  if (!gate.allowInference) {
    return {
      sample: {
        atMs: sample.atMs,
        ownerGate: { status: "disabled", faceCount: 0 },
        facePresent: false,
        confidence: 0,
      },
      gate,
    };
  }
  if (sample.headPose) {
    return {
      sample: {
        ...sample,
        headPose: compensateHeadPoseForDevice(sample.headPose, devicePose),
      },
      gate,
    };
  }
  return { sample, gate };
}

/**
 * Gates an affect trigger snapshot for device pose: suppresses on rear camera or shake hold, and
 * scales visual facial deltas by the gate weight while preserving `gazeAwayRatio`.
 */
export function gateAffectTriggerForDevicePose(
  snapshot: AffectTriggerSnapshot,
  devicePose: FramePose | undefined,
  options?: AffectPoseGateOptions,
): {
  allow: boolean;
  suppressedReason?: "rear_camera" | "imu_shake";
  snapshot: AffectTriggerSnapshot;
  gate: AffectPoseGateDecision;
} {
  const gate = evaluateAffectPoseGate(devicePose, options);
  if (!gate.allowInference) {
    return { allow: false, suppressedReason: "rear_camera", snapshot, gate };
  }
  if (gate.shakeHold) {
    return { allow: false, suppressedReason: "imu_shake", snapshot, gate };
  }
  if (gate.deltaWeight === 1) {
    return { allow: true, snapshot, gate };
  }

  const d = snapshot.deltas;
  const weight = gate.deltaWeight;
  const adjusted: AffectTriggerSnapshot = {
    ...snapshot,
    deltas: {
      ...d,
      smileDelta: d.smileDelta * weight,
      frownDelta: d.frownDelta * weight,
      browFurrowDelta: d.browFurrowDelta * weight,
      browInnerUpDelta: d.browInnerUpDelta * weight,
      squintDelta: d.squintDelta * weight,
      jawOpenDelta: d.jawOpenDelta * weight,
      eyeClosureDelta: d.eyeClosureDelta * weight,
      headPitchDroopDeg: d.headPitchDroopDeg * weight,
      gazeAwayRatio: d.gazeAwayRatio,
    },
  };
  return { allow: true, snapshot: adjusted, gate };
}
