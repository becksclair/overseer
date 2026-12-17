import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SpatialTraceRing,
  summarizeFramePose,
  summarizeLookRayResult,
} from "../../apps/control/src/analysis-spatial-trace.ts";
import { formatLookRayContext, rankPlacesInLookRay } from "../../apps/control/src/look-ray.ts";
import type { FrameCandidate, FramePose } from "../../packages/camera-vision/src/index.ts";
import {
  attachPoseTrackToCandidates,
  interpolatePoseAt,
  loadPoseTrack,
  parsePoseTrackJsonl,
  resolveWalkTracePaths,
  summarizePoseTrack,
} from "./pose-track.ts";
import type { PoseTrack } from "./pose-track.ts";

function candidate(id: string, atMs: number): FrameCandidate {
  return {
    frame: {
      id,
      atMs,
      mime: "image/jpeg",
      bytes: new Uint8Array([0xff, 0xd8]),
      width: 2,
      height: 2,
    },
    luma: { width: 2, height: 2, data: new Uint8Array(4) },
  };
}

function track(samples: ReadonlyArray<{ atMs: number; pose: FramePose }>): PoseTrack {
  return {
    samples,
    durationMs: samples.length === 0 ? 0 : samples[samples.length - 1]!.atMs - samples[0]!.atMs,
  };
}

test("parses nested and flat JSONL pose shapes, skipping blanks and normalizing headings", () => {
  const content = [
    JSON.stringify({ atMs: 0, pose: { facing: "environment", headingDeg: 350 } }),
    "",
    JSON.stringify({ atMs: 250, facing: "environment", headingDeg: 370, pitchDeg: -5 }),
    JSON.stringify({ atMs: 500, pose: { headingDeg: 10 } }),
  ].join("\n");

  const parsed = parsePoseTrackJsonl(content, "/tmp/walk/poses.jsonl");
  expect(parsed.sourcePath).toBe("/tmp/walk/poses.jsonl");
  expect(parsed.samples).toHaveLength(3);
  expect(parsed.durationMs).toBe(500);
  expect(parsed.samples[0]?.pose).toEqual({ facing: "environment", headingDeg: 350 });
  expect(parsed.samples[1]?.pose).toEqual({
    facing: "environment",
    headingDeg: 10,
    pitchDeg: -5,
  });
  expect(parsed.samples[2]?.pose).toEqual({ headingDeg: 10 });
});

test("rejects malformed JSON, invalid poses and backward timestamps with line numbers", () => {
  expect(() => parsePoseTrackJsonl('{"atMs": 0}\nnot json')).toThrow(/line 2/u);
  expect(() => parsePoseTrackJsonl('{"atMs": 0, "headingDeg": 9999}')).toThrow(/line 1/u);
  expect(() => parsePoseTrackJsonl('{"atMs": -1}')).toThrow(/line 1/u);
  expect(() => parsePoseTrackJsonl("[]")).toThrow(/line 1/u);
  expect(() =>
    parsePoseTrackJsonl(
      ['{"atMs": 100, "headingDeg": 0}', "", '{"atMs": 50, "headingDeg": 10}'].join("\n"),
    ),
  ).toThrow(/line 3.*backwards/u);
});

test("loadPoseTrack reads a JSONL file and records its source path", () => {
  const dir = mkdtempSync(join(tmpdir(), "pose-track-test-"));
  try {
    const path = join(dir, "poses.jsonl");
    writeFileSync(path, '{"atMs": 0, "headingDeg": 12}\n');
    const loaded = loadPoseTrack(path);
    expect(loaded.sourcePath).toBe(path);
    expect(loaded.durationMs).toBe(0);
    expect(loaded.samples).toEqual([{ atMs: 0, pose: { headingDeg: 12 } }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interpolatePoseAt handles empty tracks, non-finite input and exact sample clones", () => {
  expect(interpolatePoseAt(track([]), 0)).toBeUndefined();
  const one = track([
    {
      atMs: 100,
      pose: { headingDeg: 10, location: { latitude: 1, longitude: 2, source: "gps" } },
    },
  ]);
  expect(interpolatePoseAt(one, Number.NaN)).toBeUndefined();
  expect(interpolatePoseAt(one, Number.POSITIVE_INFINITY)).toBeUndefined();

  const exact = interpolatePoseAt(one, 100);
  expect(exact).toEqual(one.samples[0]!.pose);
  expect(exact).not.toBe(one.samples[0]!.pose);
  expect(exact?.location).not.toBe(one.samples[0]!.pose.location);
  exact!.location!.latitude = 99;
  expect(one.samples[0]!.pose.location?.latitude).toBe(1);
});

test("interpolatePoseAt clamps to edge samples only within maxGapMs", () => {
  const t = track([{ atMs: 1_000, pose: { headingDeg: 20 } }]);
  expect(interpolatePoseAt(t, 500)).toEqual({ headingDeg: 20 });
  expect(interpolatePoseAt(t, 0)).toEqual({ headingDeg: 20 });
  expect(interpolatePoseAt(t, -1)).toBeUndefined();
  expect(interpolatePoseAt(t, 2_000)).toEqual({ headingDeg: 20 });
  expect(interpolatePoseAt(t, 2_001)).toBeUndefined();
  expect(interpolatePoseAt(t, 0, { maxGapMs: 5_000 })).toEqual({ headingDeg: 20 });
});

test("interpolatePoseAt interpolates heading circularly across north and lerps other fields", () => {
  const t = track([
    {
      atMs: 0,
      pose: {
        facing: "environment",
        headingDeg: 350,
        pitchDeg: -10,
        rollDeg: 4,
        angularVelDegPerSec: 10,
      },
    },
    {
      atMs: 1_000,
      pose: {
        facing: "environment",
        headingDeg: 10,
        pitchDeg: 2,
        rollDeg: -4,
        angularVelDegPerSec: 30,
      },
    },
  ]);

  expect(interpolatePoseAt(t, 500)).toEqual({
    facing: "environment",
    headingDeg: 0,
    pitchDeg: -4,
    rollDeg: 0,
    angularVelDegPerSec: 20,
  });
});

test("interpolatePoseAt takes the defined side for one-sided optional numeric fields", () => {
  const t = track([
    { atMs: 0, pose: { headingDeg: 0, pitchDeg: -5 } },
    { atMs: 1_000, pose: { headingDeg: 90 } },
  ]);
  expect(interpolatePoseAt(t, 500)).toEqual({ headingDeg: 45, pitchDeg: -5 });
});

test("interpolatePoseAt snaps across a wide gap and prefers prev on a tie", () => {
  const t = track([
    { atMs: 0, pose: { headingDeg: 0 } },
    { atMs: 5_000, pose: { headingDeg: 90 } },
  ]);
  expect(interpolatePoseAt(t, 500, { maxGapMs: 1_000 })).toEqual({ headingDeg: 0 });
  expect(interpolatePoseAt(t, 1_000, { maxGapMs: 1_000 })).toEqual({ headingDeg: 0 });
  expect(interpolatePoseAt(t, 4_000, { maxGapMs: 1_000 })).toEqual({ headingDeg: 90 });
  expect(interpolatePoseAt(t, 3_999, { maxGapMs: 1_000 })).toBeUndefined();
  expect(interpolatePoseAt(t, 2_500, { maxGapMs: 1_000 })).toBeUndefined();
  expect(interpolatePoseAt(t, 2_500, { maxGapMs: 3_000 })).toEqual({ headingDeg: 0 });
});

test("interpolatePoseAt does not blend angles across a front/rear camera flip", () => {
  const t = track([
    { atMs: 0, pose: { facing: "user", headingDeg: 0 } },
    { atMs: 1_000, pose: { facing: "environment", headingDeg: 90 } },
  ]);
  expect(interpolatePoseAt(t, 499)).toEqual({ facing: "user", headingDeg: 0 });
  expect(interpolatePoseAt(t, 500)).toEqual({ facing: "environment", headingDeg: 90 });
});

test("interpolatePoseAt interpolates location fields and uses the nearest location source", () => {
  const t = track([
    {
      atMs: 0,
      pose: {
        location: {
          latitude: 10,
          longitude: 20,
          accuracyM: 10,
          altitudeM: 100,
          headingAccuracyDeg: 20,
          ageMs: 100,
          source: "vps",
        },
      },
    },
    {
      atMs: 1_000,
      pose: {
        location: {
          latitude: 11,
          longitude: 22,
          accuracyM: 30,
          altitudeM: 110,
          headingAccuracyDeg: 40,
          ageMs: 300,
          source: "gps",
        },
      },
    },
  ]);

  expect(interpolatePoseAt(t, 200)?.location).toEqual({
    latitude: 10.2,
    longitude: 20.4,
    accuracyM: 14,
    altitudeM: 102,
    headingAccuracyDeg: 24,
    ageMs: 140,
    source: "vps",
  });
  expect(interpolatePoseAt(t, 800)?.location).toEqual({
    latitude: 10.8,
    longitude: 21.6,
    accuracyM: 26,
    altitudeM: 108,
    headingAccuracyDeg: 36,
    ageMs: 260,
    source: "gps",
  });
});

test("interpolatePoseAt keeps a one-sided location only within maxGapMs", () => {
  const t = track([
    { atMs: 0, pose: { location: { latitude: 1, longitude: 2, source: "gps" } } },
    { atMs: 1_000, pose: { headingDeg: 10 } },
  ]);
  expect(interpolatePoseAt(t, 600)?.location).toEqual({ latitude: 1, longitude: 2, source: "gps" });
  expect(interpolatePoseAt(t, 600, { maxGapMs: 500 })).toEqual({ headingDeg: 10 });
});

test("interpolatePoseAt interpolates relative position and keeps the more conservative state", () => {
  const t = track([
    { atMs: 0, pose: { relativePosition: { x: 0, y: 0, z: 0, tracking: "normal" } } },
    { atMs: 1_000, pose: { relativePosition: { x: 2, y: 4, z: 6, tracking: "limited" } } },
  ]);
  expect(interpolatePoseAt(t, 500)?.relativePosition).toEqual({
    x: 1,
    y: 2,
    z: 3,
    tracking: "limited",
  });

  const none = track([
    { atMs: 0, pose: { relativePosition: { x: 0, y: 0, z: 0, tracking: "none" } } },
    { atMs: 1_000, pose: { relativePosition: { x: 2, y: 4, z: 6, tracking: "normal" } } },
  ]);
  expect(interpolatePoseAt(none, 200)?.relativePosition).toEqual({
    x: 0,
    y: 0,
    z: 0,
    tracking: "none",
  });
});

test("attachPoseTrackToCandidates attaches poses onto candidate.frame.pose without mutating inputs", () => {
  const candidates = [
    candidate("f-000000", 0),
    candidate("f-000500", 500),
    candidate("f-009000", 9000),
  ];
  const t = track([
    { atMs: 0, pose: { headingDeg: 0 } },
    { atMs: 1_000, pose: { headingDeg: 90 } },
  ]);

  const attached = attachPoseTrackToCandidates(candidates, t);
  expect(attached[0]?.frame.pose).toEqual({ headingDeg: 0 });
  expect(attached[1]?.frame.pose).toEqual({ headingDeg: 45 });
  expect(attached[2]?.frame.pose).toBeUndefined();
  expect("pose" in attached[2]!.frame).toBe(false);
  expect("pose" in candidates[0]!.frame).toBe(false);
  expect(attached[0]).not.toBe(candidates[0]);
  expect(attached[0]?.frame).not.toBe(candidates[0]!.frame);
});

test("summarizePoseTrack counts stability, sides, sources and cumulative heading turn", () => {
  const t: PoseTrack = {
    durationMs: 3_000,
    samples: [
      {
        atMs: 0,
        pose: {
          facing: "environment",
          headingDeg: 350,
          angularVelDegPerSec: 10,
          location: { latitude: 1, longitude: 2, source: "gps" },
        },
      },
      {
        atMs: 1_000,
        pose: {
          facing: "user",
          headingDeg: 10,
          angularVelDegPerSec: 90,
          location: { latitude: 1, longitude: 2, source: "vps" },
        },
      },
      { atMs: 3_000, pose: { facing: "environment", headingDeg: 90 } },
    ],
  };

  expect(summarizePoseTrack(t)).toEqual({
    sampleCount: 3,
    durationMs: 3_000,
    stableSamples: 2,
    unstableSamples: 1,
    frontSamples: 1,
    rearSamples: 2,
    gpsSamples: 1,
    vpsSamples: 1,
    totalHeadingTurnDeg: 100,
  });
  expect(summarizePoseTrack(t, 100).unstableSamples).toBe(0);
});

test("resolveWalkTracePaths resolves under walks and rejects unsafe names", () => {
  expect(resolveWalkTracePaths("walk-001", "/data")).toEqual({
    dir: "/data/walks/walk-001",
    videoPath: "/data/walks/walk-001/video.mp4",
    posesPath: "/data/walks/walk-001/poses.jsonl",
  });
  expect(() => resolveWalkTracePaths("")).toThrow(/empty/u);
  expect(() => resolveWalkTracePaths("   ")).toThrow(/empty/u);
  expect(() => resolveWalkTracePaths("../escape")).toThrow(/separator|traversal/u);
  expect(() => resolveWalkTracePaths("a/b")).toThrow(/separator/u);
  expect(() => resolveWalkTracePaths("a\\b")).toThrow(/separator/u);
  expect(() => resolveWalkTracePaths("..")).toThrow(/traversal/u);
  expect(() => resolveWalkTracePaths(".")).toThrow(/traversal/u);
});

test("walking pose-track replay narrows look-ray cone on ARCore VPS lock and falls back cleanly to GPS", () => {
  const origin = { latitude: 37.7749, longitude: -122.4194 };
  const walkJsonl = [
    JSON.stringify({
      atMs: 0,
      pose: {
        facing: "environment",
        headingDeg: 0,
        pitchDeg: -2,
        rollDeg: 0,
        angularVelDegPerSec: 3,
        location: {
          latitude: origin.latitude,
          longitude: origin.longitude,
          accuracyM: 22,
          headingAccuracyDeg: 25,
          ageMs: 800,
          source: "gps",
        },
      },
    }),
    JSON.stringify({
      atMs: 3_000,
      pose: {
        facing: "environment",
        headingDeg: 0,
        pitchDeg: -2,
        rollDeg: 0,
        angularVelDegPerSec: 2,
        location: {
          latitude: origin.latitude,
          longitude: origin.longitude,
          accuracyM: 1.2,
          altitudeM: 19.4,
          headingAccuracyDeg: 4.5,
          ageMs: 250,
          source: "vps",
        },
      },
    }),
    JSON.stringify({
      atMs: 65_000,
      pose: {
        facing: "environment",
        headingDeg: 0,
        pitchDeg: -1,
        rollDeg: 0,
        angularVelDegPerSec: 4,
        location: {
          latitude: origin.latitude,
          longitude: origin.longitude,
          accuracyM: 48,
          headingAccuracyDeg: 28,
          ageMs: 1_500,
          source: "gps",
        },
      },
    }),
  ].join("\n");

  const parsed = parsePoseTrackJsonl(walkJsonl);
  const nearby = [
    {
      name: "Target Espresso",
      address: "100 Main St",
      latitude: origin.latitude + 0.00035,
      longitude: origin.longitude,
    },
    {
      name: "Adjacent Florist",
      address: "104 Main St",
      latitude: origin.latitude + 0.00029,
      longitude: origin.longitude + 0.00026,
    },
  ];
  const trace = new SpatialTraceRing();

  const gpsPose = interpolatePoseAt(parsed, 0)!;
  const gpsRanked = rankPlacesInLookRay(gpsPose, nearby);
  expect(gpsRanked.quality).toBe("medium");
  expect(gpsRanked.source).toBe("gps");
  expect(gpsRanked.coneHalfWidthDeg).toBeGreaterThan(45);
  expect(gpsRanked.candidates.map((c) => c.name)).toEqual(["Target Espresso", "Adjacent Florist"]);

  const vpsPose = interpolatePoseAt(parsed, 3_000)!;
  const vpsRanked = rankPlacesInLookRay(vpsPose, nearby);
  expect(vpsRanked.quality).toBe("high");
  expect(vpsRanked.source).toBe("vps");
  expect(vpsRanked.coneHalfWidthDeg).toBeLessThan(30);
  expect(vpsRanked.candidates.map((c) => c.name)).toEqual(["Target Espresso"]);

  const vpsContext = formatLookRayContext(vpsRanked, vpsPose)!;
  expect(vpsContext).toContain("VPS");
  expect(vpsContext).toContain("Target Espresso");
  expect(vpsContext).not.toContain("Adjacent Florist");
  expect(vpsContext).not.toContain("37.7749");

  trace.record("s-vps", {
    kind: "look_ray",
    pose: summarizeFramePose(vpsPose),
    lookRay: summarizeLookRayResult(vpsRanked),
  });
  const history = trace.query("s-vps", { limit: 5 });
  expect(history.entries).toHaveLength(1);
  expect(history.entries[0]?.pose?.locationSource).toBe("vps");
  expect(history.entries[0]?.pose?.accuracyM).toBe(1.2);
  expect(history.entries[0]?.pose?.headingAccuracyDeg).toBe(4.5);
  expect(history.entries[0]?.lookRay?.topCandidates).toEqual([
    expect.stringContaining("Target Espresso"),
  ]);
  expect(JSON.stringify(history)).not.toContain("37.7749");

  const fallbackPose = interpolatePoseAt(parsed, 65_000)!;
  const fallbackRanked = rankPlacesInLookRay(fallbackPose, nearby);
  expect(fallbackRanked.quality).toBe("coarse");
  expect(fallbackRanked.source).toBe("gps");
  expect(fallbackRanked.coneHalfWidthDeg).toBeGreaterThan(45);
});
