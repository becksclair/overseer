import { z } from "zod";

export type CameraFacing = "user" | "environment";
export type PoseLocationSource = "gps" | "vps";
export type TrackingState = "normal" | "limited" | "none";
export type SpatialPoseSource = "gps" | "vps" | "arcore-geospatial" | "arkit-world" | "imu";
export type PoseCoordinateFrame = "enu" | "ecef" | "world" | "anchor";

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

export interface EulerRotation {
  headingDeg: number;
  pitchDeg: number;
  rollDeg: number;
}

export interface FrameWorldPose {
  frame: PoseCoordinateFrame;
  positionM: Vec3;
  rotation?: Quat | EulerRotation;
  tracking: TrackingState;
  source: SpatialPoseSource;
  timestampMs?: number;
  /** Confidence in `[0, 1]`, when reported by the spatial provider. */
  confidence?: number;
}

export interface SpatialPlane {
  id: string;
  type: "horizontal" | "vertical" | "other";
  positionM: Vec3;
  rotation?: Quat;
  halfExtentsM?: { x: number; z: number };
  tracking: TrackingState;
  updatedAtMs?: number;
}

export interface SpatialAnchor {
  id: string;
  /** Short sanitized scene label (never raw landmarks or personal guesses). */
  label?: string;
  positionM: Vec3;
  rotation?: Quat;
  tracking: TrackingState;
  updatedAtMs?: number;
}

export interface FrameDepthSummary {
  available: boolean;
  nearM?: number;
  farM?: number;
  confidence?: number;
}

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
 * Privacy: `location`, spatial world poses, planes, anchors, depth summaries and pose streams
 * stay in memory only; never log raw coordinates or persist them to diagnostics, transcripts,
 * or memory stores.
 */
export interface FramePose {
  facing?: CameraFacing;
  headingDeg?: number;
  pitchDeg?: number;
  rollDeg?: number;
  angularVelDegPerSec?: number;
  location?: FramePoseLocation;
  relativePosition?: FrameRelativePosition;
  world?: FrameWorldPose;
  planes?: readonly SpatialPlane[];
  anchors?: readonly SpatialAnchor[];
  depth?: FrameDepthSummary;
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

export const MAX_SPATIAL_PLANES = 32;
export const MAX_SPATIAL_ANCHORS = 32;
const MAX_ANCHOR_LABEL_CHARS = 64;

const SpatialPoseSourceSchema = z.enum(["gps", "vps", "arcore-geospatial", "arkit-world", "imu"]);
const PoseCoordinateFrameSchema = z.enum(["enu", "ecef", "world", "anchor"]);
const TrackingStateSchema = z.enum(["normal", "limited", "none"]);

export const Vec3Schema = z.object({
  x: finite,
  y: finite,
  z: finite,
});

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

export const QuatSchema = z
  .object({
    x: finite,
    y: finite,
    z: finite,
    w: finite,
  })
  .refine(
    (q) => {
      const norm = Math.hypot(q.x, q.y, q.z, q.w);
      return Number.isFinite(norm) && norm > 1e-6;
    },
    { message: "Quaternion must have non-zero norm" },
  )
  .transform((q) => {
    const norm = Math.hypot(q.x, q.y, q.z, q.w);
    return {
      x: normalizeZero(q.x / norm),
      y: normalizeZero(q.y / norm),
      z: normalizeZero(q.z / norm),
      w: normalizeZero(q.w / norm),
    };
  });

export const EulerRotationSchema = z.object({
  headingDeg: finite.min(-360).max(720),
  pitchDeg: finite.min(-90).max(90),
  rollDeg: finite.min(-360).max(720),
});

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
  tracking: TrackingStateSchema,
});

function sanitizeBoundedText(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
}

const boundedId = z
  .string()
  .max(256)
  .transform(sanitizeBoundedText)
  .pipe(z.string().min(1).max(64));

const boundedLabel = z
  .string()
  .max(256)
  .transform(sanitizeBoundedText)
  .pipe(z.string().min(1).max(MAX_ANCHOR_LABEL_CHARS));

export const FrameWorldPoseSchema = z.object({
  frame: PoseCoordinateFrameSchema,
  positionM: Vec3Schema,
  rotation: z.union([QuatSchema, EulerRotationSchema]).optional(),
  tracking: TrackingStateSchema,
  source: SpatialPoseSourceSchema,
  timestampMs: finite.min(0).optional(),
  confidence: finite.min(0).max(1).optional(),
});

export const SpatialPlaneSchema = z.object({
  id: boundedId,
  type: z.enum(["horizontal", "vertical", "other"]),
  positionM: Vec3Schema,
  rotation: QuatSchema.optional(),
  halfExtentsM: z
    .object({
      x: finite.min(0),
      z: finite.min(0),
    })
    .optional(),
  tracking: TrackingStateSchema,
  updatedAtMs: finite.min(0).optional(),
});

export const SpatialAnchorSchema = z.object({
  id: boundedId,
  label: boundedLabel.optional(),
  positionM: Vec3Schema,
  rotation: QuatSchema.optional(),
  tracking: TrackingStateSchema,
  updatedAtMs: finite.min(0).optional(),
});

export const FrameDepthSummarySchema = z
  .object({
    available: z.boolean(),
    nearM: finite.min(0).max(10_000).optional(),
    farM: finite.min(0).max(10_000).optional(),
    confidence: finite.min(0).max(1).optional(),
  })
  .refine((d) => d.nearM === undefined || d.farM === undefined || d.nearM <= d.farM, {
    message: "Depth nearM must be less than or equal to farM",
  });

export const FramePoseSchema = z.object({
  facing: z.enum(["user", "environment"]).optional(),
  headingDeg: finite.min(-360).max(720).optional(),
  pitchDeg: finite.min(-90).max(90).optional(),
  rollDeg: finite.min(-180).max(180).optional(),
  angularVelDegPerSec: finite.min(0).max(3_600).optional(),
  location: FramePoseLocationSchema.optional(),
  relativePosition: FrameRelativePositionSchema.optional(),
  world: FrameWorldPoseSchema.optional(),
  planes: z.array(SpatialPlaneSchema).max(MAX_SPATIAL_PLANES).optional(),
  anchors: z.array(SpatialAnchorSchema).max(MAX_SPATIAL_ANCHORS).optional(),
  depth: FrameDepthSummarySchema.optional(),
});

/** Wraps any finite angle in degrees into `(-180, 180]`. Returns `NaN` for non-finite input. */
function normalizeRollDeg(deg: number): number {
  if (!Number.isFinite(deg)) return Number.NaN;
  const wrapped = ((((deg + 180) % 360) + 360) % 360) - 180;
  const result = wrapped === -180 ? 180 : wrapped;
  return Object.is(result, -0) ? 0 : result;
}

function normalizeEulerRotation(rotation: EulerRotation): EulerRotation {
  return {
    headingDeg: normalizeHeadingDeg(rotation.headingDeg),
    pitchDeg: rotation.pitchDeg,
    rollDeg: normalizeRollDeg(rotation.rollDeg),
  };
}

/** Validates and normalizes an untrusted wire pose payload. */
export function parseFramePose(
  input: unknown,
): { ok: true; pose: FramePose } | { ok: false; reason: string } {
  const parsed = FramePoseSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: "Invalid camera pose payload" };
  const data = parsed.data;
  const world =
    data.world && data.world.rotation && "headingDeg" in data.world.rotation
      ? { ...data.world, rotation: normalizeEulerRotation(data.world.rotation) }
      : data.world;
  return {
    ok: true,
    pose: {
      ...data,
      ...(data.headingDeg !== undefined
        ? { headingDeg: normalizeHeadingDeg(data.headingDeg) }
        : {}),
      ...(world !== undefined ? { world } : {}),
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
