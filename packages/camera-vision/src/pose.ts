import { z } from "zod";

export type CameraFacing = "user" | "environment";
export type PoseLocationSource = "gps" | "vps";
export type TrackingState = "normal" | "limited" | "none";

export interface FramePoseLocation {
  latitude: number;
  longitude: number;
  /** Horizontal 1-sigma accuracy radius in meters, if reported by the platform. */
  accuracyM?: number;
  /** Altitude in meters above WGS84 ellipsoid / sea level, if reported. */
  altitudeM?: number;
  /** Compass or VPS heading 1-sigma accuracy in degrees, if reported. */
  headingAccuracyDeg?: number;
  source: PoseLocationSource;
  /** Age of this fix in milliseconds at frame capture time, when known. */
  ageMs?: number;
}

export interface FrameRelativePosition {
  x: number;
  y: number;
  z: number;
  tracking: TrackingState;
}

/**
 * Optional, backward-compatible spatial pose attached to a camera frame.
 *
 * Conventions:
 * - `headingDeg`: compass bearing of the active camera optical axis in `[0, 360)`
 *   (`0` = North, `90` = East, `180` = South, `270` = West).
 * - `pitchDeg`: camera optical-axis elevation relative to the gravity horizon in `[-90, 90]`
 *   (`> 0` aimed upward toward the sky, `< 0` aimed downward toward the ground).
 * - `rollDeg`: device roll relative to gravity in `[-180, 180]`
 *   (`> 0` top of the captured image tilted clockwise relative to upright gravity).
 * - `angularVelDegPerSec`: non-negative rotational motion magnitude in degrees per second.
 *
 * Privacy: `location` and pose streams stay in memory only; never log raw coordinates or
 * persist them to diagnostics, transcripts, or memory stores.
 */
export interface FramePose {
  facing?: CameraFacing;
  headingDeg?: number;
  pitchDeg?: number;
  rollDeg?: number;
  angularVelDegPerSec?: number;
  location?: FramePoseLocation;
  relativePosition?: FrameRelativePosition;
}

/** Default IMU rotational-speed cutoff above which a frame is likely motion-blurred. */
export const DEFAULT_MOTION_STABLE_DEG_PER_SEC = 45;

/** Default heading change in degrees that counts as a meaningful camera turn. */
export const DEFAULT_TURN_THRESHOLD_DEG = 35;

export const COMPASS_DIRECTIONS = [
  "N",
  "NNE",
  "NE",
  "ENE",
  "E",
  "ESE",
  "SE",
  "SSE",
  "S",
  "SSW",
  "SW",
  "WSW",
  "W",
  "WNW",
  "NW",
  "NNW",
] as const;

export type CompassDirection = (typeof COMPASS_DIRECTIONS)[number];

const finite = z.number().finite();

export const FramePoseLocationSchema = z.object({
  latitude: finite.min(-90).max(90),
  longitude: finite.min(-180).max(180),
  accuracyM: finite.min(0).max(100_000).optional(),
  altitudeM: finite.min(-1_000).max(100_000).optional(),
  headingAccuracyDeg: finite.min(0).max(180).optional(),
  source: z.enum(["gps", "vps"]),
  ageMs: finite.min(0).max(86_400_000).optional(),
});

export const FrameRelativePositionSchema = z.object({
  x: finite,
  y: finite,
  z: finite,
  tracking: z.enum(["normal", "limited", "none"]),
});

export const FramePoseSchema = z.object({
  facing: z.enum(["user", "environment"]).optional(),
  headingDeg: finite.min(-360).max(720).optional(),
  pitchDeg: finite.min(-90).max(90).optional(),
  rollDeg: finite.min(-180).max(180).optional(),
  angularVelDegPerSec: finite.min(0).max(3_600).optional(),
  location: FramePoseLocationSchema.optional(),
  relativePosition: FrameRelativePositionSchema.optional(),
});

/** Validates and normalizes an untrusted wire pose payload. */
export function parseFramePose(
  input: unknown,
): { ok: true; pose: FramePose } | { ok: false; reason: string } {
  const parsed = FramePoseSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: "Invalid camera pose payload" };
  const data = parsed.data;
  return {
    ok: true,
    pose: {
      ...data,
      ...(data.headingDeg !== undefined
        ? { headingDeg: normalizeHeadingDeg(data.headingDeg) }
        : {}),
    },
  };
}

/** Wraps any finite angle in degrees into `[0, 360)`. Returns `NaN` for non-finite input. */
export function normalizeHeadingDeg(deg: number): number {
  if (!Number.isFinite(deg)) return Number.NaN;
  const wrapped = ((deg % 360) + 360) % 360;
  return wrapped === 360 || Object.is(wrapped, -0) ? 0 : wrapped;
}

/**
 * Signed shortest angular offset from `fromDeg` to `toDeg` in `(-180, 180]`.
 * Positive means turning clockwise (right); negative means turning counter-clockwise (left).
 */
export function shortestAngleDeltaDeg(fromDeg: number, toDeg: number): number {
  if (!Number.isFinite(fromDeg) || !Number.isFinite(toDeg)) return Number.NaN;
  const from = normalizeHeadingDeg(fromDeg);
  const to = normalizeHeadingDeg(toDeg);
  let delta = ((to - from + 540) % 360) - 180;
  if (delta === -180) delta = 180;
  return Object.is(delta, -0) ? 0 : delta;
}

/**
 * Pure IMU motion-blur gate.
 *
 * Returns `true` when no pose or angular velocity is reported (backward-compatible desktop webcams),
 * and `false` when rotational speed exceeds `thresholdDegPerSec` or is non-finite/negative.
 */
export function isMotionStable(
  pose: FramePose | undefined,
  thresholdDegPerSec = DEFAULT_MOTION_STABLE_DEG_PER_SEC,
): boolean {
  if (!pose || pose.angularVelDegPerSec === undefined) return true;
  if (!Number.isFinite(thresholdDegPerSec) || thresholdDegPerSec < 0) return false;
  const velocity = pose.angularVelDegPerSec;
  return Number.isFinite(velocity) && velocity >= 0 && velocity <= thresholdDegPerSec;
}

/** Maps a compass heading in degrees to one of the 16 compass sectors. */
export function compassCardinal(headingDeg: number): CompassDirection {
  const normalized = normalizeHeadingDeg(headingDeg);
  if (!Number.isFinite(normalized)) {
    throw new RangeError(`Expected finite headingDeg, received ${headingDeg}`);
  }
  const index = Math.floor((normalized + 11.25) / 22.5) % 16;
  return COMPASS_DIRECTIONS[index]!;
}

/** Formats a heading as a compact scene-log label, e.g. `"facing NNE (~25°)"`. */
export function headingSector(headingDeg: number): string {
  const normalized = normalizeHeadingDeg(headingDeg);
  if (!Number.isFinite(normalized)) {
    throw new RangeError(`Expected finite headingDeg, received ${headingDeg}`);
  }
  const rounded = Math.round(normalized) % 360;
  return `facing ${compassCardinal(rounded)} (~${rounded}°)`;
}

/** Signed heading turn in degrees from `previous` to `next`, or `undefined` if either lacks heading. */
export function signedHeadingTurnDeg(
  previous: FramePose | undefined,
  next: FramePose | undefined,
): number | undefined {
  if (
    previous?.headingDeg === undefined ||
    next?.headingDeg === undefined ||
    !Number.isFinite(previous.headingDeg) ||
    !Number.isFinite(next.headingDeg)
  ) {
    return undefined;
  }
  return shortestAngleDeltaDeg(previous.headingDeg, next.headingDeg);
}

/** Absolute turn magnitude in `[0, 180]` between two poses, or `undefined` if heading is absent. */
export function angularTurnDeg(
  previous: FramePose | undefined,
  next: FramePose | undefined,
): number | undefined {
  const delta = signedHeadingTurnDeg(previous, next);
  return delta === undefined ? undefined : Math.abs(delta);
}

/** True when heading changed by at least `thresholdDeg` between two frames. */
export function hasSignificantTurn(
  previous: FramePose | undefined,
  next: FramePose | undefined,
  thresholdDeg = DEFAULT_TURN_THRESHOLD_DEG,
): boolean {
  if (!Number.isFinite(thresholdDeg) || thresholdDeg < 0) return false;
  const turn = angularTurnDeg(previous, next);
  return turn !== undefined && turn >= thresholdDeg;
}

/**
 * Concise turn summary when the user rotated significantly between two frames,
 * helping scene logs and re-examination avoid left/right confusion after turns.
 */
export function describeTurnBetween(
  previous: FramePose | undefined,
  next: FramePose | undefined,
  thresholdDeg = DEFAULT_TURN_THRESHOLD_DEG,
): string | undefined {
  const delta = signedHeadingTurnDeg(previous, next);
  if (delta === undefined || !Number.isFinite(thresholdDeg) || Math.abs(delta) < thresholdDeg) {
    return undefined;
  }
  const abs = Math.round(Math.abs(delta));
  const fromCardinal = compassCardinal(previous!.headingDeg!);
  const toCardinal = compassCardinal(next!.headingDeg!);
  if (abs >= 150) return `turned around ~${abs}° (${fromCardinal} -> ${toCardinal})`;
  const direction = delta > 0 ? "right" : "left";
  return `turned ${direction} ~${abs}° (${fromCardinal} -> ${toCardinal})`;
}

/**
 * Privacy-safe orientation summary for scene logs (never includes raw GPS coordinates).
 */
export function formatPoseTag(pose: FramePose | undefined): string | undefined {
  if (!pose) return undefined;
  const parts: string[] = [];
  if (pose.facing === "user") parts.push("front camera");
  else if (pose.facing === "environment") parts.push("rear camera");
  if (pose.headingDeg !== undefined && Number.isFinite(pose.headingDeg)) {
    parts.push(headingSector(pose.headingDeg));
  }
  return parts.length > 0 ? parts.join(", ") : undefined;
}
