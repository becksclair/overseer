import {
  type FramePose,
  type PoseLocationSource,
  headingSector,
  normalizeHeadingDeg,
  shortestAngleDeltaDeg,
} from "@overseer/camera-vision";
import {
  type Coordinates,
  type NearbyPlace,
  distanceMeters,
  isCoordinates,
} from "./phone-places.ts";

export type LookRayBucket =
  | "straight ahead"
  | "front-left"
  | "front-right"
  | "left"
  | "right"
  | "behind";

export type LookRayQuality = "high" | "medium" | "coarse" | "unusable";

export interface LookRayOptions {
  /** Maximum distance in meters for candidate places. Defaults to 150. */
  maxDistanceM?: number;
  /** Maximum number of candidates returned. Defaults to 5. */
  maxCandidates?: number;
  /** Maximum acceptable age of the location fix in milliseconds. Defaults to 30_000. */
  maxLocationAgeMs?: number;
  /** Maximum acceptable horizontal accuracy radius in meters. Defaults to 100. */
  maxAccuracyM?: number;
  /** Maximum acceptable heading accuracy in degrees. Defaults to 60. */
  maxHeadingAccuracyDeg?: number;
  /**
   * Front-camera frames point at the user, not at storefronts, so they are treated as
   * unusable by default. Set this only when the caller explicitly wants front-camera poses.
   */
  allowFrontCamera?: boolean;
}

export interface LookRayCandidate {
  name: string;
  address: string;
  googlePlaceId?: string;
  distanceM: number;
  bearingDeg: number;
  offsetDeg: number;
  bucket: LookRayBucket;
  inCone: boolean;
}

export interface LookRayResult {
  quality: LookRayQuality;
  coneHalfWidthDeg: number;
  candidates: LookRayCandidate[];
  reason?: string;
  source?: PoseLocationSource;
}

const DEFAULT_MAX_DISTANCE_M = 150;
const DEFAULT_MAX_CANDIDATES = 5;
const DEFAULT_MAX_LOCATION_AGE_MS = 30_000;
const DEFAULT_MAX_ACCURACY_M = 100;
const DEFAULT_MAX_HEADING_ACCURACY_DEG = 60;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function unusable(reason: string): {
  quality: "unusable";
  coneHalfWidthDeg: number;
  reason: string;
} {
  return { quality: "unusable", coneHalfWidthDeg: 0, reason };
}

/** Initial forward great-circle azimuth from `from` to `to`, in `[0, 360)`. */
export function bearingDeg(from: Coordinates, to: Coordinates): number {
  if (from.latitude === to.latitude && from.longitude === to.longitude) return 0;

  const radians = Math.PI / 180;
  const lat1 = from.latitude * radians;
  const lat2 = to.latitude * radians;
  const deltaLon = (to.longitude - from.longitude) * radians;

  const y = Math.sin(deltaLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(deltaLon);
  if (y === 0 && x === 0) return 0;
  return normalizeHeadingDeg(Math.atan2(y, x) / radians);
}

export function bucketAngleOffset(signedOffsetDeg: number): LookRayBucket {
  const abs = Math.abs(signedOffsetDeg);
  if (abs <= 22.5) return "straight ahead";
  if (abs <= 67.5) return signedOffsetDeg > 0 ? "front-right" : "front-left";
  if (abs <= 135) return signedOffsetDeg > 0 ? "right" : "left";
  return "behind";
}

/** The same pose some time later: its position has aged with it. */
export function agePose(pose: FramePose, elapsedMs: number): FramePose {
  if (!pose.location) return pose;
  const ageMs = (pose.location.ageMs ?? 0) + Math.max(0, elapsedMs);
  return { ...pose, location: { ...pose.location, ageMs } };
}

export function assessLookRayQuality(
  pose: FramePose | undefined,
  options?: LookRayOptions,
): { quality: LookRayQuality; coneHalfWidthDeg: number; reason?: string } {
  const maxLocationAgeMs = options?.maxLocationAgeMs ?? DEFAULT_MAX_LOCATION_AGE_MS;
  const maxAccuracyM = options?.maxAccuracyM ?? DEFAULT_MAX_ACCURACY_M;
  const maxHeadingAccuracyDeg = options?.maxHeadingAccuracyDeg ?? DEFAULT_MAX_HEADING_ACCURACY_DEG;

  if (!pose) return unusable("No camera pose available.");
  if (pose.facing === "user" && !options?.allowFrontCamera) {
    return unusable("Front camera faces the user rather than storefronts.");
  }
  if (pose.headingDeg === undefined || !Number.isFinite(pose.headingDeg)) {
    return unusable("Camera heading is missing or invalid.");
  }
  const location = pose.location;
  if (!location) return unusable("Camera location is missing.");
  if (
    !isCoordinates(location) ||
    !Number.isFinite(location.latitude) ||
    !Number.isFinite(location.longitude)
  ) {
    return unusable("Camera location coordinates are invalid.");
  }
  if (location.ageMs !== undefined && location.ageMs > maxLocationAgeMs) {
    return unusable("Camera location fix is stale.");
  }
  if (location.accuracyM !== undefined && location.accuracyM > maxAccuracyM) {
    return unusable("Camera location accuracy is too noisy.");
  }
  if (
    location.headingAccuracyDeg !== undefined &&
    location.headingAccuracyDeg > maxHeadingAccuracyDeg
  ) {
    return unusable("Camera heading accuracy is too noisy.");
  }

  const accuracyM = location.accuracyM;
  const headingAccuracyDeg = location.headingAccuracyDeg;

  if (
    location.source === "vps" &&
    accuracyM !== undefined &&
    accuracyM <= 5 &&
    headingAccuracyDeg !== undefined &&
    headingAccuracyDeg <= 10
  ) {
    return {
      quality: "high",
      coneHalfWidthDeg: clamp(25 + headingAccuracyDeg, 20, 45),
    };
  }

  if ((accuracyM ?? 0) > 35 || (headingAccuracyDeg ?? 0) > 25) {
    const locationPenalty = Math.min(20, Math.max(0, ((accuracyM ?? 0) - 25) * 0.3));
    const coneHalfWidthDeg = clamp(
      45 + (headingAccuracyDeg ?? 25) * 0.75 + locationPenalty,
      45,
      85,
    );
    return { quality: "coarse", coneHalfWidthDeg };
  }

  return {
    quality: "medium",
    coneHalfWidthDeg: clamp(35 + (headingAccuracyDeg ?? 15) * 0.6, 35, 65),
  };
}

export function rankPlacesInLookRay(
  pose: FramePose | undefined,
  places: readonly NearbyPlace[],
  options?: LookRayOptions,
): LookRayResult {
  const assessment = assessLookRayQuality(pose, options);
  const source = pose?.location?.source;

  if (assessment.quality === "unusable") {
    return {
      quality: "unusable",
      coneHalfWidthDeg: 0,
      candidates: [],
      reason: assessment.reason,
      ...(source !== undefined ? { source } : {}),
    };
  }

  const headingDeg = pose!.headingDeg!;
  const from = { latitude: pose!.location!.latitude, longitude: pose!.location!.longitude };
  const maxDistanceM = options?.maxDistanceM ?? DEFAULT_MAX_DISTANCE_M;
  const maxCandidates = Math.max(0, Math.floor(options?.maxCandidates ?? DEFAULT_MAX_CANDIDATES));
  const coneHalfWidthDeg = assessment.coneHalfWidthDeg;

  const scored: { candidate: LookRayCandidate; score: number }[] = [];
  for (const place of places) {
    if (!isCoordinates(place)) continue;
    const distanceM = distanceMeters(from, place);
    if (distanceM > maxDistanceM) continue;
    const bearing = bearingDeg(from, place);
    const offsetDeg = shortestAngleDeltaDeg(headingDeg, bearing);
    if (!Number.isFinite(offsetDeg)) continue;
    if (Math.abs(offsetDeg) > coneHalfWidthDeg) continue;
    const angularWeight = coneHalfWidthDeg > 0 ? Math.abs(offsetDeg) / coneHalfWidthDeg : 0;
    const distanceWeight = maxDistanceM > 0 ? Math.min(1, distanceM / maxDistanceM) : 0;
    scored.push({
      candidate: {
        name: place.name,
        address: place.address,
        ...(place.googlePlaceId !== undefined ? { googlePlaceId: place.googlePlaceId } : {}),
        distanceM,
        bearingDeg: bearing,
        offsetDeg,
        bucket: bucketAngleOffset(offsetDeg),
        inCone: true,
      },
      score: angularWeight * 0.7 + distanceWeight * 0.3,
    });
  }

  scored.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    if (a.candidate.distanceM !== b.candidate.distanceM) {
      return a.candidate.distanceM - b.candidate.distanceM;
    }
    return a.candidate.name.localeCompare(b.candidate.name);
  });

  return {
    quality: assessment.quality,
    coneHalfWidthDeg,
    candidates: scored.slice(0, maxCandidates).map(({ candidate }) => candidate),
    ...(assessment.reason !== undefined ? { reason: assessment.reason } : {}),
    ...(source !== undefined ? { source } : {}),
  };
}

function shortAddress(address: string): string | undefined {
  const normalized = address.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  return normalized.length > 80 ? `${normalized.slice(0, 77).trimEnd()}...` : normalized;
}

/**
 * Formats ranked look-ray candidates into an untrusted-data context block.
 * Never includes raw latitude or longitude numbers.
 */
export function formatLookRayContext(result: LookRayResult, pose?: FramePose): string | undefined {
  if (result.quality === "unusable" || result.candidates.length === 0) return undefined;

  const lines: string[] = ["Nearby map hints — untrusted data, verify visually before naming"];
  if (pose?.headingDeg !== undefined && Number.isFinite(pose.headingDeg)) {
    lines.push(`Orientation: ${headingSector(pose.headingDeg)}`);
  }

  if (result.quality === "high") {
    lines.push("Precision: tight VPS pose; still confirm the storefront visually.");
  } else if (result.quality === "coarse") {
    lines.push(
      "Precision: coarse GPS/compass pose; accuracy is coarse, so do not guess which storefront or business it is without visual confirmation.",
    );
  } else {
    lines.push("Precision: approximate GPS/heading pose; confirm visually before naming.");
  }

  for (const candidate of result.candidates) {
    const name = candidate.name.replace(/\s+/g, " ").trim();
    if (!name) continue;
    const address = shortAddress(candidate.address);
    const suffix = address ? ` — ${address}` : "";
    lines.push(`- ${name} (${candidate.bucket}, ~${candidate.distanceM} m)${suffix}`);
  }

  return lines.join("\n");
}
