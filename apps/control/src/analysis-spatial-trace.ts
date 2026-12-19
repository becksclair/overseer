import {
  type CameraFacing,
  type FramePose,
  type PoseCoordinateFrame,
  type PoseLocationSource,
  type SpatialPoseSource,
  type TrackingState,
  headingSector,
} from "@overseer/camera-vision";
import { environmentSecrets, sanitize } from "./diagnostic-sanitize.ts";
import { type LookRayQuality, type LookRayResult } from "./look-ray.ts";

export type SpatialTraceKind = "pose" | "blur_drop" | "turn" | "look_ray" | "vps_state";

export interface SpatialPoseSummary {
  facing?: CameraFacing;
  headingDeg?: number;
  headingSector?: string;
  pitchDeg?: number;
  rollDeg?: number;
  angularVelDegPerSec?: number;
  motionStable?: boolean;
  locationSource?: PoseLocationSource;
  accuracyM?: number;
  headingAccuracyDeg?: number;
  locationAgeMs?: number;
  tracking?: TrackingState;
  worldFrame?: PoseCoordinateFrame;
  worldSource?: SpatialPoseSource;
  worldTracking?: TrackingState;
  planeCount?: number;
  anchorCount?: number;
  anchorLabels?: string[];
  depthAvailable?: boolean;
}

export interface SpatialLookRaySummary {
  quality: LookRayQuality;
  coneHalfWidthDeg: number;
  source?: PoseLocationSource;
  candidateCount: number;
  topCandidates: string[];
  reason?: string;
}

export interface SpatialTraceEntry {
  seq: number;
  at: string;
  timestampMs: number;
  kind: SpatialTraceKind;
  pose?: SpatialPoseSummary;
  turnDescription?: string;
  lookRay?: SpatialLookRaySummary;
}

export type SpatialTraceInput = Omit<SpatialTraceEntry, "seq" | "at" | "timestampMs"> & {
  timestampMs?: number;
};

export interface SpatialTraceQuery {
  sinceSeconds?: number;
  kind?: SpatialTraceKind | "all";
  limit?: number;
}

export interface SpatialSessionCounters {
  framesWithPose: number;
  blurDrops: number;
  significantTurns: number;
  vpsSamples: number;
  gpsSamples: number;
  lookRayQueries: number;
}

export interface SpatialTraceQueryResult {
  sessionId: string;
  totalRecorded: number;
  retained: number;
  evicted: number;
  counters: SpatialSessionCounters;
  latestPose?: SpatialPoseSummary;
  entries: SpatialTraceEntry[];
}

export interface SpatialTraceRingOptions {
  maxEntriesPerSession?: number;
  maxSessions?: number;
  now?: () => number;
}

const MAX_LOOK_RAY_CANDIDATES = 5;
const DEFAULT_QUERY_LIMIT = 20;

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function finiteNumber(value: unknown, digits = 2): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return round(value, digits);
}

function isCameraFacing(value: unknown): value is CameraFacing {
  return value === "user" || value === "environment";
}

function isLocationSource(value: unknown): value is PoseLocationSource {
  return value === "gps" || value === "vps";
}

function isTrackingState(value: unknown): value is TrackingState {
  return value === "normal" || value === "limited" || value === "none";
}

function isWorldFrame(value: unknown): value is PoseCoordinateFrame {
  return value === "enu" || value === "ecef" || value === "world" || value === "anchor";
}

function isWorldSource(value: unknown): value is SpatialPoseSource {
  return (
    value === "gps" ||
    value === "vps" ||
    value === "arcore-geospatial" ||
    value === "arkit-world" ||
    value === "imu"
  );
}

function isLookRayQuality(value: unknown): value is LookRayQuality {
  return value === "high" || value === "medium" || value === "coarse" || value === "unusable";
}

function safeText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const { value: sanitized } = sanitize({ value }, environmentSecrets(process.env)) as {
    value: unknown;
  };
  if (typeof sanitized !== "string") return undefined;
  const singleLine = sanitized.replace(/\s+/gu, " ").trim();
  return singleLine.length > 0 ? singleLine : undefined;
}

function sanitizePose(pose: SpatialPoseSummary | undefined): SpatialPoseSummary | undefined {
  if (!pose || typeof pose !== "object") return undefined;
  const summary: SpatialPoseSummary = {};
  if (isCameraFacing(pose.facing)) summary.facing = pose.facing;
  const headingDeg = finiteNumber(pose.headingDeg);
  if (headingDeg !== undefined) {
    summary.headingDeg = headingDeg;
    summary.headingSector = headingSector(headingDeg);
  }
  const pitchDeg = finiteNumber(pose.pitchDeg);
  if (pitchDeg !== undefined) summary.pitchDeg = pitchDeg;
  const rollDeg = finiteNumber(pose.rollDeg);
  if (rollDeg !== undefined) summary.rollDeg = rollDeg;
  const angularVelDegPerSec = finiteNumber(pose.angularVelDegPerSec);
  if (angularVelDegPerSec !== undefined) summary.angularVelDegPerSec = angularVelDegPerSec;
  if (typeof pose.motionStable === "boolean") summary.motionStable = pose.motionStable;
  if (isLocationSource(pose.locationSource)) summary.locationSource = pose.locationSource;
  const accuracyM = finiteNumber(pose.accuracyM);
  if (accuracyM !== undefined) summary.accuracyM = accuracyM;
  const headingAccuracyDeg = finiteNumber(pose.headingAccuracyDeg);
  if (headingAccuracyDeg !== undefined) summary.headingAccuracyDeg = headingAccuracyDeg;
  const locationAgeMs = finiteNumber(pose.locationAgeMs, 0);
  if (locationAgeMs !== undefined) summary.locationAgeMs = locationAgeMs;
  if (isTrackingState(pose.tracking)) summary.tracking = pose.tracking;
  if (isWorldFrame(pose.worldFrame)) summary.worldFrame = pose.worldFrame;
  if (isWorldSource(pose.worldSource)) summary.worldSource = pose.worldSource;
  if (isTrackingState(pose.worldTracking)) summary.worldTracking = pose.worldTracking;
  if (
    typeof pose.planeCount === "number" &&
    Number.isFinite(pose.planeCount) &&
    pose.planeCount >= 0
  ) {
    summary.planeCount = Math.floor(pose.planeCount);
  }
  if (
    typeof pose.anchorCount === "number" &&
    Number.isFinite(pose.anchorCount) &&
    pose.anchorCount >= 0
  ) {
    summary.anchorCount = Math.floor(pose.anchorCount);
  }
  if (Array.isArray(pose.anchorLabels)) {
    const labels = pose.anchorLabels
      .map((label) => safeText(label))
      .filter((label): label is string => label !== undefined)
      .slice(0, MAX_LOOK_RAY_CANDIDATES);
    if (labels.length > 0) summary.anchorLabels = labels;
  }
  if (typeof pose.depthAvailable === "boolean") summary.depthAvailable = pose.depthAvailable;
  return Object.keys(summary).length > 0 ? summary : undefined;
}

function sanitizeLookRay(
  lookRay: SpatialLookRaySummary | undefined,
): SpatialLookRaySummary | undefined {
  if (!lookRay || typeof lookRay !== "object") return undefined;
  if (!isLookRayQuality(lookRay.quality)) return undefined;
  const coneHalfWidthDeg = finiteNumber(lookRay.coneHalfWidthDeg);
  if (coneHalfWidthDeg === undefined) return undefined;
  const topCandidates = Array.isArray(lookRay.topCandidates)
    ? lookRay.topCandidates
        .map((candidate) => safeText(candidate))
        .filter((candidate): candidate is string => candidate !== undefined)
        .slice(0, MAX_LOOK_RAY_CANDIDATES)
    : [];
  const reason = safeText(lookRay.reason);
  return {
    quality: lookRay.quality,
    coneHalfWidthDeg,
    ...(isLocationSource(lookRay.source) ? { source: lookRay.source } : {}),
    candidateCount:
      typeof lookRay.candidateCount === "number" && Number.isFinite(lookRay.candidateCount)
        ? Math.max(0, Math.floor(lookRay.candidateCount))
        : topCandidates.length,
    topCandidates,
    ...(reason !== undefined ? { reason } : {}),
  };
}

/** Extracts only privacy-safe orientation, location, and AR summary metadata from a frame pose. */
export function summarizeFramePose(
  pose: FramePose | undefined,
  motionStable?: boolean,
): SpatialPoseSummary | undefined {
  if (!pose) return undefined;
  const summary: SpatialPoseSummary = {};
  if (isCameraFacing(pose.facing)) summary.facing = pose.facing;
  const headingDeg = finiteNumber(pose.headingDeg);
  if (headingDeg !== undefined) {
    summary.headingDeg = headingDeg;
    summary.headingSector = headingSector(headingDeg);
  }
  const pitchDeg = finiteNumber(pose.pitchDeg);
  if (pitchDeg !== undefined) summary.pitchDeg = pitchDeg;
  const rollDeg = finiteNumber(pose.rollDeg);
  if (rollDeg !== undefined) summary.rollDeg = rollDeg;
  const angularVelDegPerSec = finiteNumber(pose.angularVelDegPerSec);
  if (angularVelDegPerSec !== undefined) summary.angularVelDegPerSec = angularVelDegPerSec;
  if (typeof motionStable === "boolean") summary.motionStable = motionStable;
  const location = pose.location;
  if (location) {
    if (isLocationSource(location.source)) summary.locationSource = location.source;
    const accuracyM = finiteNumber(location.accuracyM);
    if (accuracyM !== undefined) summary.accuracyM = accuracyM;
    const headingAccuracyDeg = finiteNumber(location.headingAccuracyDeg);
    if (headingAccuracyDeg !== undefined) summary.headingAccuracyDeg = headingAccuracyDeg;
    const locationAgeMs = finiteNumber(location.ageMs, 0);
    if (locationAgeMs !== undefined) summary.locationAgeMs = locationAgeMs;
  }
  const tracking = pose.relativePosition?.tracking;
  if (isTrackingState(tracking)) summary.tracking = tracking;
  if (pose.world) {
    if (isWorldFrame(pose.world.frame)) summary.worldFrame = pose.world.frame;
    if (isWorldSource(pose.world.source)) summary.worldSource = pose.world.source;
    if (isTrackingState(pose.world.tracking)) summary.worldTracking = pose.world.tracking;
  }
  if (pose.planes && pose.planes.length > 0) summary.planeCount = pose.planes.length;
  if (pose.anchors && pose.anchors.length > 0) {
    summary.anchorCount = pose.anchors.length;
    const labels = pose.anchors
      .map((anchor) => safeText(anchor.label))
      .filter((label): label is string => label !== undefined)
      .slice(0, MAX_LOOK_RAY_CANDIDATES);
    if (labels.length > 0) summary.anchorLabels = labels;
  }
  if (pose.depth) summary.depthAvailable = pose.depth.available;
  return Object.keys(summary).length > 0 ? summary : undefined;
}

/** Extracts privacy-safe look-ray metadata and candidate labels, never coordinates. */
export function summarizeLookRayResult(result: LookRayResult): SpatialLookRaySummary {
  const topCandidates: string[] = [];
  for (const candidate of result.candidates) {
    if (topCandidates.length >= MAX_LOOK_RAY_CANDIDATES) break;
    const name = safeText(candidate.name);
    if (!name) continue;
    const bucket = safeText(candidate.bucket);
    const distanceM = finiteNumber(candidate.distanceM, 1);
    if (!bucket || distanceM === undefined) continue;
    topCandidates.push(`${name} (${bucket}, ~${distanceM} m)`);
  }
  const reason = safeText(result.reason);
  return {
    quality: result.quality,
    coneHalfWidthDeg: finiteNumber(result.coneHalfWidthDeg) ?? 0,
    ...(isLocationSource(result.source) ? { source: result.source } : {}),
    candidateCount: result.candidates.length,
    topCandidates,
    ...(reason !== undefined ? { reason } : {}),
  };
}

function emptyCounters(): SpatialSessionCounters {
  return {
    framesWithPose: 0,
    blurDrops: 0,
    significantTurns: 0,
    vpsSamples: 0,
    gpsSamples: 0,
    lookRayQueries: 0,
  };
}

interface SessionState {
  entries: SpatialTraceEntry[];
  seq: number;
  totalRecorded: number;
  evicted: number;
  counters: SpatialSessionCounters;
  latestPose?: SpatialPoseSummary;
}

function positiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

/**
 * Bounded, RAM-only ring of privacy-safe spatial inspection summaries per session.
 * Never stores image bytes or raw latitude/longitude coordinates.
 */
export class SpatialTraceRing {
  private readonly maxEntriesPerSession: number;
  private readonly maxSessions: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, SessionState>();

  constructor(options: SpatialTraceRingOptions = {}) {
    this.maxEntriesPerSession = positiveInt(options.maxEntriesPerSession, 60);
    this.maxSessions = positiveInt(options.maxSessions, 64);
    this.now = options.now ?? Date.now;
  }

  private session(sessionId: string): SessionState {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    while (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    const created: SessionState = {
      entries: [],
      seq: 0,
      totalRecorded: 0,
      evicted: 0,
      counters: emptyCounters(),
    };
    this.sessions.set(sessionId, created);
    return created;
  }

  record(sessionId: string, input: SpatialTraceInput): SpatialTraceEntry {
    const state = this.session(sessionId);
    const timestampMs =
      typeof input.timestampMs === "number" && Number.isFinite(input.timestampMs)
        ? input.timestampMs
        : this.now();
    const pose = input.pose !== undefined ? sanitizePose(input.pose) : undefined;
    const lookRay = input.lookRay !== undefined ? sanitizeLookRay(input.lookRay) : undefined;
    const turnDescription = safeText(input.turnDescription);
    const seq = ++state.seq;
    const entry: SpatialTraceEntry = {
      seq,
      at: new Date(timestampMs).toISOString(),
      timestampMs,
      kind: input.kind,
      ...(pose !== undefined ? { pose } : {}),
      ...(turnDescription !== undefined ? { turnDescription } : {}),
      ...(lookRay !== undefined ? { lookRay } : {}),
    };

    state.entries.push(entry);
    state.totalRecorded++;
    while (state.entries.length > this.maxEntriesPerSession) {
      state.entries.shift();
      state.evicted++;
    }

    if (entry.kind === "blur_drop") state.counters.blurDrops++;
    if (entry.kind === "turn") state.counters.significantTurns++;
    if (entry.kind === "pose") {
      if (pose !== undefined) state.counters.framesWithPose++;
    }
    if (entry.kind === "pose" || entry.kind === "vps_state") {
      if (pose?.locationSource === "vps") state.counters.vpsSamples++;
      if (pose?.locationSource === "gps") state.counters.gpsSamples++;
    }
    if (entry.kind === "look_ray") state.counters.lookRayQueries++;

    if (pose !== undefined) state.latestPose = structuredClone(pose);

    return structuredClone(entry);
  }

  query(sessionId: string, filter: SpatialTraceQuery = {}): SpatialTraceQueryResult {
    const state = this.sessions.get(sessionId);
    if (!state) {
      return {
        sessionId,
        totalRecorded: 0,
        retained: 0,
        evicted: 0,
        counters: emptyCounters(),
        entries: [],
      };
    }

    const upper = Math.min(60, this.maxEntriesPerSession);
    const requestedLimit =
      typeof filter.limit === "number" && Number.isFinite(filter.limit)
        ? Math.floor(filter.limit)
        : DEFAULT_QUERY_LIMIT;
    const limit = Math.min(upper, Math.max(1, requestedLimit));

    const kind = filter.kind ?? "all";
    const sinceSeconds =
      typeof filter.sinceSeconds === "number" && Number.isFinite(filter.sinceSeconds)
        ? filter.sinceSeconds
        : undefined;
    const cutoffMs =
      sinceSeconds !== undefined ? this.now() - Math.max(0, sinceSeconds) * 1000 : undefined;

    const filtered = state.entries.filter((entry) => {
      if (kind !== "all" && entry.kind !== kind) return false;
      if (cutoffMs !== undefined && entry.timestampMs < cutoffMs) return false;
      return true;
    });
    const entries = structuredClone(filtered.slice(-limit));

    return {
      sessionId,
      totalRecorded: state.totalRecorded,
      retained: state.entries.length,
      evicted: state.evicted,
      counters: { ...state.counters },
      ...(state.latestPose !== undefined ? { latestPose: structuredClone(state.latestPose) } : {}),
      entries,
    };
  }

  latest(sessionId: string): SpatialPoseSummary | undefined {
    const pose = this.sessions.get(sessionId)?.latestPose;
    return pose !== undefined ? structuredClone(pose) : undefined;
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  clearAll(): void {
    this.sessions.clear();
  }

  size(sessionId: string): number {
    return this.sessions.get(sessionId)?.entries.length ?? 0;
  }
}
