import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_MOTION_STABLE_DEG_PER_SEC,
  isMotionStable,
  normalizeHeadingDeg,
  parseFramePose,
  shortestAngleDeltaDeg,
} from "../../packages/camera-vision/src/index.ts";
import type {
  FrameCandidate,
  FramePose,
  FramePoseLocation,
  FrameRelativePosition,
  SceneMs,
  TrackingState,
} from "../../packages/camera-vision/src/index.ts";
import { EVAL_DATA } from "./spend.ts";

export interface PoseTrackSample {
  atMs: SceneMs;
  pose: FramePose;
}

export interface PoseTrack {
  samples: readonly PoseTrackSample[];
  durationMs: number;
  sourcePath?: string;
}

export type PoseAttachedCandidate = FrameCandidate & { pose?: FramePose };

export interface PoseTrackSummary {
  sampleCount: number;
  durationMs: number;
  stableSamples: number;
  unstableSamples: number;
  frontSamples: number;
  rearSamples: number;
  gpsSamples: number;
  vpsSamples: number;
  totalHeadingTurnDeg: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function malformed(lineNumber: number, reason: string): Error {
  return new Error(`Pose track line ${lineNumber}: ${reason}`);
}

/**
 * Parses newline-delimited pose JSON into a track. Each line carries an `atMs` timestamp and either
 * a nested `pose` object or flat pose fields. Samples must be in non-decreasing `atMs` order.
 */
export function parsePoseTrackJsonl(content: string, sourcePath?: string): PoseTrack {
  const samples: PoseTrackSample[] = [];
  const lines = content.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.trim()) continue;
    const lineNumber = index + 1;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw malformed(lineNumber, `invalid JSON (${message})`);
    }
    if (!isPlainObject(record)) throw malformed(lineNumber, "expected a JSON object");

    const atMs = record.atMs;
    if (typeof atMs !== "number" || !Number.isFinite(atMs) || atMs < 0) {
      throw malformed(lineNumber, "atMs must be a finite number >= 0");
    }

    const previous = samples.at(-1);
    if (previous && atMs < previous.atMs) {
      throw malformed(
        lineNumber,
        `atMs ${atMs} goes backwards from ${previous.atMs}; samples must be in time order`,
      );
    }

    let poseInput: unknown;
    if ("pose" in record) {
      poseInput = record.pose;
    } else {
      const { atMs: _atMs, ...flat } = record;
      poseInput = flat;
    }
    const parsed = parseFramePose(poseInput);
    if (!parsed.ok) throw malformed(lineNumber, parsed.reason);
    samples.push({ atMs, pose: parsed.pose });
  }

  const first = samples[0];
  const last = samples.at(-1);
  const durationMs = first && last ? last.atMs - first.atMs : 0;
  return {
    samples,
    durationMs,
    ...(sourcePath !== undefined ? { sourcePath } : {}),
  };
}

/** Reads a pose track JSONL file from disk. Line numbers in errors refer to the file's lines. */
export function loadPoseTrack(jsonlPath: string): PoseTrack {
  return parsePoseTrackJsonl(readFileSync(jsonlPath, "utf8"), jsonlPath);
}

function cloneLocation(location: FramePoseLocation): FramePoseLocation {
  return { ...location };
}

function cloneRelativePosition(relativePosition: FrameRelativePosition): FrameRelativePosition {
  return { ...relativePosition };
}

function clonePose(pose: FramePose): FramePose {
  return {
    ...pose,
    ...(pose.location !== undefined ? { location: cloneLocation(pose.location) } : {}),
    ...(pose.relativePosition !== undefined
      ? { relativePosition: cloneRelativePosition(pose.relativePosition) }
      : {}),
  };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpOptional(a: number | undefined, b: number | undefined, t: number): number | undefined {
  if (a === undefined && b === undefined) return undefined;
  if (a === undefined) return b;
  if (b === undefined) return a;
  return lerp(a, b, t);
}

function interpolateTrackedState(a: TrackingState, b: TrackingState): TrackingState {
  const rank: Record<TrackingState, number> = { none: 0, limited: 1, normal: 2 };
  return rank[a] <= rank[b] ? a : b;
}

function interpolateLocation(
  previous: FramePoseLocation,
  next: FramePoseLocation,
  t: number,
): FramePoseLocation {
  const location: FramePoseLocation = {
    latitude: lerp(previous.latitude, next.latitude, t),
    longitude: lerp(previous.longitude, next.longitude, t),
    source: t < 0.5 ? previous.source : next.source,
  };
  const accuracyM = lerpOptional(previous.accuracyM, next.accuracyM, t);
  if (accuracyM !== undefined) location.accuracyM = accuracyM;
  const altitudeM = lerpOptional(previous.altitudeM, next.altitudeM, t);
  if (altitudeM !== undefined) location.altitudeM = altitudeM;
  const headingAccuracyDeg = lerpOptional(previous.headingAccuracyDeg, next.headingAccuracyDeg, t);
  if (headingAccuracyDeg !== undefined) location.headingAccuracyDeg = headingAccuracyDeg;
  const ageMs = lerpOptional(previous.ageMs, next.ageMs, t);
  if (ageMs !== undefined) location.ageMs = ageMs;
  return location;
}

/**
 * Interpolates a pose on the scene clock using binary search over the track samples.
 *
 * Outside the track's time span, or across a gap wider than `maxGapMs`, returns the nearest edge
 * sample only when it is within `maxGapMs`. A front/rear lens change is never interpolated across.
 */
export function interpolatePoseAt(
  track: PoseTrack,
  atMs: SceneMs,
  options: { maxGapMs?: number } = {},
): FramePose | undefined {
  const samples = track.samples;
  if (samples.length === 0 || !Number.isFinite(atMs)) return undefined;
  const maxGapMs = options.maxGapMs ?? 1_000;
  if (!Number.isFinite(maxGapMs) || maxGapMs < 0) return undefined;

  const first = samples[0]!;
  const last = samples[samples.length - 1]!;
  if (atMs <= first.atMs) {
    return Math.abs(atMs - first.atMs) <= maxGapMs ? clonePose(first.pose) : undefined;
  }
  if (atMs >= last.atMs) {
    return Math.abs(atMs - last.atMs) <= maxGapMs ? clonePose(last.pose) : undefined;
  }

  let low = 0;
  let high = samples.length - 1;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (samples[mid]!.atMs < atMs) low = mid + 1;
    else high = mid;
  }
  const next = samples[low]!;
  if (next.atMs === atMs) return clonePose(next.pose);
  const previous = samples[low - 1]!;

  if (next.atMs - previous.atMs > maxGapMs) {
    const previousDistance = atMs - previous.atMs;
    const nextDistance = next.atMs - atMs;
    const previousInRange = previousDistance <= maxGapMs;
    const nextInRange = nextDistance <= maxGapMs;
    if (previousInRange && (!nextInRange || previousDistance <= nextDistance)) {
      return clonePose(previous.pose);
    }
    if (nextInRange) return clonePose(next.pose);
    return undefined;
  }

  const t = (atMs - previous.atMs) / (next.atMs - previous.atMs);
  if (previous.pose.facing !== next.pose.facing) {
    return clonePose(t < 0.5 ? previous.pose : next.pose);
  }

  const a = previous.pose;
  const b = next.pose;
  const pose: FramePose = {};

  const facing = a.facing ?? b.facing;
  if (facing !== undefined) pose.facing = facing;

  if (a.headingDeg !== undefined && b.headingDeg !== undefined) {
    pose.headingDeg = normalizeHeadingDeg(
      a.headingDeg + shortestAngleDeltaDeg(a.headingDeg, b.headingDeg) * t,
    );
  } else {
    const headingDeg = a.headingDeg ?? b.headingDeg;
    if (headingDeg !== undefined) pose.headingDeg = headingDeg;
  }

  const pitchDeg = lerpOptional(a.pitchDeg, b.pitchDeg, t);
  if (pitchDeg !== undefined) pose.pitchDeg = pitchDeg;
  const rollDeg = lerpOptional(a.rollDeg, b.rollDeg, t);
  if (rollDeg !== undefined) pose.rollDeg = rollDeg;
  const angularVelDegPerSec = lerpOptional(a.angularVelDegPerSec, b.angularVelDegPerSec, t);
  if (angularVelDegPerSec !== undefined) pose.angularVelDegPerSec = angularVelDegPerSec;

  if (a.location !== undefined && b.location !== undefined) {
    pose.location = interpolateLocation(a.location, b.location, t);
  } else if (a.location !== undefined && Math.abs(atMs - previous.atMs) <= maxGapMs) {
    pose.location = cloneLocation(a.location);
  } else if (b.location !== undefined && Math.abs(atMs - next.atMs) <= maxGapMs) {
    pose.location = cloneLocation(b.location);
  }

  if (
    a.relativePosition !== undefined &&
    b.relativePosition !== undefined &&
    a.relativePosition.tracking !== "none" &&
    b.relativePosition.tracking !== "none"
  ) {
    const relative = a.relativePosition;
    const other = b.relativePosition;
    pose.relativePosition = {
      x: lerp(relative.x, other.x, t),
      y: lerp(relative.y, other.y, t),
      z: lerp(relative.z, other.z, t),
      tracking: interpolateTrackedState(relative.tracking, other.tracking),
    };
  } else {
    const relative = t < 0.5 ? a.relativePosition : b.relativePosition;
    if (relative !== undefined) pose.relativePosition = cloneRelativePosition(relative);
  }

  return pose;
}

/** Returns copies of the candidates with the track pose attached at each frame's scene time. */
export function attachPoseTrackToCandidates(
  candidates: readonly FrameCandidate[],
  track: PoseTrack,
  options: { maxGapMs?: number } = {},
): PoseAttachedCandidate[] {
  return candidates.map((candidate) => {
    const pose = interpolatePoseAt(track, candidate.frame.atMs, options);
    return pose === undefined ? { ...candidate } : { ...candidate, pose };
  });
}

/** Offline walk metrics: stability, camera side, location source and cumulative heading turn. */
export function summarizePoseTrack(
  track: PoseTrack,
  motionThresholdDegPerSec = DEFAULT_MOTION_STABLE_DEG_PER_SEC,
): PoseTrackSummary {
  let stableSamples = 0;
  let frontSamples = 0;
  let rearSamples = 0;
  let gpsSamples = 0;
  let vpsSamples = 0;
  let totalHeadingTurnDeg = 0;
  let previousHeadingDeg: number | undefined;

  for (const sample of track.samples) {
    const { pose } = sample;
    if (isMotionStable(pose, motionThresholdDegPerSec)) stableSamples += 1;
    if (pose.facing === "user") frontSamples += 1;
    else if (pose.facing === "environment") rearSamples += 1;
    if (pose.location?.source === "gps") gpsSamples += 1;
    else if (pose.location?.source === "vps") vpsSamples += 1;
    if (pose.headingDeg !== undefined && Number.isFinite(pose.headingDeg)) {
      if (previousHeadingDeg !== undefined) {
        totalHeadingTurnDeg += Math.abs(shortestAngleDeltaDeg(previousHeadingDeg, pose.headingDeg));
      }
      previousHeadingDeg = pose.headingDeg;
    }
  }

  return {
    sampleCount: track.samples.length,
    durationMs: track.durationMs,
    stableSamples,
    unstableSamples: track.samples.length - stableSamples,
    frontSamples,
    rearSamples,
    gpsSamples,
    vpsSamples,
    totalHeadingTurnDeg,
  };
}

/** Resolves a named walk trace directory under `<baseDir>/walks/<traceName>`. */
export function resolveWalkTracePaths(
  traceName: string,
  baseDir = EVAL_DATA,
): { dir: string; videoPath: string; posesPath: string } {
  if (!traceName || !traceName.trim()) throw new Error("Walk trace name must not be empty");
  if (traceName.includes("/") || traceName.includes("\\")) {
    throw new Error(`Walk trace name must not contain path separators: ${traceName}`);
  }
  if (traceName.includes("\0")) {
    throw new Error(`Walk trace name must not contain null bytes: ${traceName}`);
  }
  const segments = traceName.split(/[/\\]/u);
  if (segments.some((segment) => segment === ".." || segment === ".") || traceName === "..") {
    throw new Error(`Walk trace name must not be a traversal segment: ${traceName}`);
  }
  const dir = join(baseDir, "walks", traceName);
  return {
    dir,
    videoPath: join(dir, "video.mp4"),
    posesPath: join(dir, "poses.jsonl"),
  };
}
