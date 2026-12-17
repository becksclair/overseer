import { describe, expect, test } from "bun:test";
import type { FramePose } from "@overseer/camera-vision";
import {
  type SpatialTraceInput,
  SpatialTraceRing,
  summarizeFramePose,
  summarizeLookRayResult,
} from "./analysis-spatial-trace.ts";
import type { LookRayResult } from "./look-ray.ts";

const framePose: FramePose = {
  facing: "environment",
  headingDeg: 42.3456,
  pitchDeg: -5.678,
  rollDeg: 1.234,
  angularVelDegPerSec: 12.345,
  location: {
    latitude: 37.774929,
    longitude: -122.419418,
    altitudeM: 12.5,
    accuracyM: 4.2,
    headingAccuracyDeg: 8.1,
    ageMs: 1500.7,
    source: "vps",
  },
  relativePosition: { x: 0.1, y: 0.2, z: 0.3, tracking: "limited" },
};

describe("summarizeFramePose", () => {
  test("extracts only privacy-safe pose fields and no coordinates", () => {
    const summary = summarizeFramePose(framePose, true);
    expect(summary).toEqual({
      facing: "environment",
      headingDeg: 42.35,
      headingSector: "facing NE (~42°)",
      pitchDeg: -5.68,
      rollDeg: 1.23,
      angularVelDegPerSec: 12.35,
      motionStable: true,
      locationSource: "vps",
      accuracyM: 4.2,
      headingAccuracyDeg: 8.1,
      locationAgeMs: 1501,
      tracking: "limited",
    });
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("37.774929");
    expect(serialized).not.toContain("-122.419418");
    expect(serialized).not.toContain("latitude");
    expect(serialized).not.toContain("longitude");
    expect(serialized).not.toContain("altitude");
  });

  test("returns undefined for missing pose and omits non-finite numbers", () => {
    expect(summarizeFramePose(undefined)).toBeUndefined();
    expect(
      summarizeFramePose({ headingDeg: Number.NaN, pitchDeg: Infinity, location: undefined }),
    ).toBeUndefined();
  });
});

describe("summarizeLookRayResult", () => {
  const result: LookRayResult = {
    quality: "high",
    coneHalfWidthDeg: 33.3333,
    source: "vps",
    reason: "  tight\n vps pose ",
    candidates: Array.from({ length: 7 }, (_, index) => ({
      name: `Cafe ${index + 1}`,
      address: "123 Secret Street",
      googlePlaceId: "place-id",
      distanceM: 12.345 + index,
      bearingDeg: 10 + index,
      offsetDeg: index,
      bucket: "straight ahead",
      inCone: true,
    })),
  };

  test("keeps up to five labels with names, buckets, and distances only", () => {
    const summary = summarizeLookRayResult(result);
    expect(summary.quality).toBe("high");
    expect(summary.coneHalfWidthDeg).toBe(33.33);
    expect(summary.source).toBe("vps");
    expect(summary.candidateCount).toBe(7);
    expect(summary.reason).toBe("tight vps pose");
    expect(summary.topCandidates).toEqual([
      "Cafe 1 (straight ahead, ~12.3 m)",
      "Cafe 2 (straight ahead, ~13.3 m)",
      "Cafe 3 (straight ahead, ~14.3 m)",
      "Cafe 4 (straight ahead, ~15.3 m)",
      "Cafe 5 (straight ahead, ~16.3 m)",
    ]);
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("Secret Street");
    expect(serialized).not.toContain("place-id");
    expect(serialized).not.toContain("bearingDeg");
    expect(serialized).not.toContain("offsetDeg");
    expect(serialized).not.toContain("latitude");
    expect(serialized).not.toContain("longitude");
  });
});

describe("SpatialTraceRing", () => {
  test("stores whitelisted fields only and strips coordinates and image bytes", () => {
    const ring = new SpatialTraceRing({ now: () => 1_000_000 });
    const unsafeInput = {
      kind: "pose",
      pose: {
        facing: "environment",
        headingDeg: 90,
        locationSource: "vps",
        accuracyM: 3,
        latitude: 37.774929,
        longitude: -122.419418,
      },
      latitude: 37.774929,
      longitude: -122.419418,
      bytes: new Uint8Array([1, 2, 3]),
      jpeg: "data:image/jpeg;base64,AAAA",
    } as unknown as SpatialTraceInput;

    ring.record("s1", unsafeInput);
    const query = ring.query("s1");
    const entry = query.entries[0]!;
    expect(entry.pose).toEqual({
      facing: "environment",
      headingDeg: 90,
      headingSector: "facing E (~90°)",
      locationSource: "vps",
      accuracyM: 3,
    });
    expect(Object.keys(entry).toSorted()).toEqual(["at", "kind", "pose", "seq", "timestampMs"]);
    const serialized = JSON.stringify(query);
    expect(serialized).not.toContain("37.774929");
    expect(serialized).not.toContain("-122.419418");
    expect(serialized).not.toContain("latitude");
    expect(serialized).not.toContain("longitude");
    expect(serialized).not.toContain("base64");
    expect(serialized).not.toContain("bytes");
  });

  test("sanitizes string fields and credentials", () => {
    const ring = new SpatialTraceRing({ now: () => 1_000 });
    const entry = ring.record("s1", {
      kind: "turn",
      turnDescription: "turned left\nBearer abcdefgh12345678",
      lookRay: {
        quality: "unusable",
        coneHalfWidthDeg: 0,
        candidateCount: 0,
        topCandidates: [],
        reason: "token=sk-abcdefghijklmnopqrstuvwx",
      },
      affectGate: {
        allowInference: false,
        pauseReason: "   rear\ncamera   ",
        shakeHold: true,
        deltaWeight: 0.25,
        suppressedReason: "motion  blur",
      },
    });
    expect(entry.turnDescription).toBe("turned left Bearer [redacted]");
    expect(entry.lookRay?.reason).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(entry.affectGate).toEqual({
      allowInference: false,
      pauseReason: "rear camera",
      shakeHold: true,
      deltaWeight: 0.25,
      suppressedReason: "motion blur",
    });
  });

  test("tracks counters and latest pose", () => {
    const ring = new SpatialTraceRing({ now: () => 5_000 });
    ring.record("s1", {
      kind: "pose",
      pose: summarizeFramePose(framePose, true)!,
      timestampMs: 1_000,
    });
    ring.record("s1", { kind: "blur_drop", timestampMs: 1_500 });
    ring.record("s1", { kind: "turn", turnDescription: "right turn", timestampMs: 2_000 });
    ring.record("s1", {
      kind: "vps_state",
      pose: { locationSource: "gps", accuracyM: 20 },
      timestampMs: 2_500,
    });
    ring.record("s1", {
      kind: "look_ray",
      lookRay: summarizeLookRayResult({
        quality: "medium",
        coneHalfWidthDeg: 40,
        source: "gps",
        candidates: [],
      }),
      timestampMs: 3_000,
    });
    ring.record("s1", {
      kind: "affect_pose_gate",
      affectGate: {
        allowInference: false,
        pauseReason: "rear camera",
        shakeHold: true,
        deltaWeight: 0.1,
      },
      timestampMs: 3_500,
    });

    const result = ring.query("s1");
    expect(result.totalRecorded).toBe(6);
    expect(result.retained).toBe(6);
    expect(result.evicted).toBe(0);
    expect(result.counters).toEqual({
      framesWithPose: 1,
      blurDrops: 1,
      significantTurns: 1,
      vpsSamples: 1,
      gpsSamples: 1,
      lookRayQueries: 1,
      rearAffectPauses: 1,
      shakeHolds: 1,
    });
    expect(result.latestPose).toEqual({
      locationSource: "gps",
      accuracyM: 20,
    });
    expect(ring.latest("s1")).toEqual({ locationSource: "gps", accuracyM: 20 });
    expect(ring.latest("missing")).toBeUndefined();
  });

  test("enforces per-session FIFO eviction and keeps sequence numbers", () => {
    const ring = new SpatialTraceRing({ maxEntriesPerSession: 3, now: () => 100 });
    for (let index = 0; index < 5; index++) {
      ring.record("s1", { kind: "turn", turnDescription: `turn ${index}`, timestampMs: index });
    }
    const result = ring.query("s1");
    expect(result.totalRecorded).toBe(5);
    expect(result.retained).toBe(3);
    expect(result.evicted).toBe(2);
    expect(result.entries.map((entry) => entry.seq)).toEqual([3, 4, 5]);
    expect(result.entries.map((entry) => entry.turnDescription)).toEqual([
      "turn 2",
      "turn 3",
      "turn 4",
    ]);
    expect(ring.size("s1")).toBe(3);
  });

  test("evicts oldest sessions beyond maxSessions", () => {
    const ring = new SpatialTraceRing({ maxSessions: 2, now: () => 100 });
    ring.record("a", { kind: "turn", turnDescription: "a" });
    ring.record("b", { kind: "turn", turnDescription: "b" });
    ring.record("c", { kind: "turn", turnDescription: "c" });
    expect(ring.size("a")).toBe(0);
    expect(ring.size("b")).toBe(1);
    expect(ring.size("c")).toBe(1);
    expect(ring.query("a").entries).toEqual([]);
    expect(ring.query("a").counters.framesWithPose).toBe(0);
  });

  test("filters queries by kind, sinceSeconds, and clamped limit", () => {
    let now = 10_000;
    const ring = new SpatialTraceRing({ maxEntriesPerSession: 100, now: () => now });
    ring.record("s1", { kind: "pose", timestampMs: 1_000 });
    ring.record("s1", { kind: "turn", turnDescription: "old", timestampMs: 2_000 });
    ring.record("s1", { kind: "turn", turnDescription: "new", timestampMs: 9_000 });
    ring.record("s1", { kind: "pose", timestampMs: 9_500 });

    const recent = ring.query("s1", { sinceSeconds: 2 });
    expect(recent.entries.map((entry) => entry.turnDescription ?? entry.kind)).toEqual([
      "new",
      "pose",
    ]);

    const turns = ring.query("s1", { kind: "turn" });
    expect(turns.entries.map((entry) => entry.turnDescription)).toEqual(["old", "new"]);

    const all = ring.query("s1", { kind: "all" });
    expect(all.entries).toHaveLength(4);

    expect(ring.query("s1", { limit: 0 }).entries).toHaveLength(1);
    expect(ring.query("s1", { limit: -5 }).entries).toHaveLength(1);
    expect(ring.query("s1", { limit: 2 }).entries.map((entry) => entry.seq)).toEqual([3, 4]);
    expect(ring.query("s1", { limit: 500 }).entries).toHaveLength(4);
    expect(ring.query("s1").entries).toHaveLength(4);
    now = 11_000;
  });

  test("returns deep clones so callers cannot mutate ring state", () => {
    const ring = new SpatialTraceRing({ now: () => 1_000 });
    const recorded = ring.record("s1", {
      kind: "pose",
      pose: { headingDeg: 10, locationSource: "gps" },
    });
    recorded.pose!.headingDeg = 999;

    const first = ring.query("s1");
    first.entries[0]!.pose!.headingDeg = 888;
    first.latestPose!.headingDeg = 777;
    first.counters.framesWithPose = 50;

    const second = ring.query("s1");
    expect(second.entries[0]!.pose!.headingDeg).toBe(10);
    expect(second.latestPose!.headingDeg).toBe(10);
    expect(second.counters.framesWithPose).toBe(1);

    const latest = ring.latest("s1");
    latest!.headingDeg = 666;
    expect(ring.latest("s1")!.headingDeg).toBe(10);
  });

  test("clears one session or all sessions", () => {
    const ring = new SpatialTraceRing({ now: () => 1_000 });
    ring.record("a", { kind: "turn", turnDescription: "a" });
    ring.record("b", { kind: "turn", turnDescription: "b" });
    ring.clearSession("a");
    expect(ring.size("a")).toBe(0);
    expect(ring.size("b")).toBe(1);
    ring.clearAll();
    expect(ring.size("b")).toBe(0);
    expect(ring.latest("b")).toBeUndefined();
  });

  test("defaults limit to 20 and caps it at 60", () => {
    const ring = new SpatialTraceRing({ maxEntriesPerSession: 80, now: () => 1_000 });
    for (let index = 0; index < 80; index++) {
      ring.record("s1", { kind: "turn", turnDescription: `t${index}`, timestampMs: index });
    }
    expect(ring.query("s1").entries).toHaveLength(20);
    expect(ring.query("s1", { limit: 1_000 }).entries).toHaveLength(60);
    expect(ring.query("s1", { limit: 1_000 }).entries[0]!.seq).toBe(21);
  });
});
