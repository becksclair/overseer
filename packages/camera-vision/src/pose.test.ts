import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MOTION_STABLE_DEG_PER_SEC,
  MAX_SPATIAL_ANCHORS,
  MAX_SPATIAL_PLANES,
  angularTurnDeg,
  compassCardinal,
  describeTurnBetween,
  formatPoseTag,
  hasSignificantTurn,
  headingSector,
  isMotionStable,
  normalizeHeadingDeg,
  parseFramePose,
  shortestAngleDeltaDeg,
  signedHeadingTurnDeg,
} from "./pose.ts";

describe("normalizeHeadingDeg & shortestAngleDeltaDeg", () => {
  test("wraps negative, overflow, and -0 headings into [0, 360)", () => {
    expect(normalizeHeadingDeg(0)).toBe(0);
    expect(normalizeHeadingDeg(-0)).toBe(0);
    expect(Object.is(normalizeHeadingDeg(-0), -0)).toBe(false);
    expect(normalizeHeadingDeg(360)).toBe(0);
    expect(normalizeHeadingDeg(725)).toBe(5);
    expect(normalizeHeadingDeg(-15)).toBe(345);
    expect(normalizeHeadingDeg(-360)).toBe(0);
    expect(Number.isNaN(normalizeHeadingDeg(Number.NaN))).toBe(true);
    expect(Number.isNaN(normalizeHeadingDeg(Number.POSITIVE_INFINITY))).toBe(true);
  });

  test("computes signed shortest angular delta across 0/360 wrap", () => {
    expect(shortestAngleDeltaDeg(350, 10)).toBe(20);
    expect(shortestAngleDeltaDeg(10, 350)).toBe(-20);
    expect(shortestAngleDeltaDeg(0, 180)).toBe(180);
    expect(shortestAngleDeltaDeg(180, 0)).toBe(180);
    expect(shortestAngleDeltaDeg(90, 90)).toBe(0);
    expect(shortestAngleDeltaDeg(270, 0)).toBe(90);
    expect(shortestAngleDeltaDeg(0, 270)).toBe(-90);
  });
});

describe("isMotionStable", () => {
  test("passes when pose or angularVelDegPerSec is absent (desktop compatibility)", () => {
    expect(isMotionStable(undefined)).toBe(true);
    expect(isMotionStable({})).toBe(true);
    expect(isMotionStable({ facing: "user", headingDeg: 90 })).toBe(true);
  });

  test("gates frames above threshold and rejects invalid velocities", () => {
    expect(isMotionStable({ angularVelDegPerSec: 0 })).toBe(true);
    expect(isMotionStable({ angularVelDegPerSec: DEFAULT_MOTION_STABLE_DEG_PER_SEC })).toBe(true);
    expect(isMotionStable({ angularVelDegPerSec: DEFAULT_MOTION_STABLE_DEG_PER_SEC + 0.1 })).toBe(
      false,
    );
    expect(isMotionStable({ angularVelDegPerSec: 30 }, 25)).toBe(false);
    expect(isMotionStable({ angularVelDegPerSec: 25 }, 25)).toBe(true);
    expect(isMotionStable({ angularVelDegPerSec: -5 })).toBe(false);
    expect(isMotionStable({ angularVelDegPerSec: Number.NaN })).toBe(false);
    expect(isMotionStable({ angularVelDegPerSec: Number.POSITIVE_INFINITY })).toBe(false);
  });
});

describe("headingSector & turn detection", () => {
  test("labels 16 compass sectors and wraps 359.6° cleanly to N (~0°)", () => {
    expect(compassCardinal(0)).toBe("N");
    expect(compassCardinal(25)).toBe("NNE");
    expect(compassCardinal(90)).toBe("E");
    expect(compassCardinal(225)).toBe("SW");
    expect(compassCardinal(359.6)).toBe("N");
    expect(headingSector(25)).toBe("facing NNE (~25°)");
    expect(headingSector(359.6)).toBe("facing N (~0°)");
    expect(headingSector(-90)).toBe("facing W (~270°)");
  });

  test("detects and describes significant turns without losing direction across north", () => {
    const north = { headingDeg: 355 };
    const east = { headingDeg: 85 };
    const west = { headingDeg: 270 };
    const south = { headingDeg: 175 };

    expect(signedHeadingTurnDeg(north, east)).toBe(90);
    expect(angularTurnDeg(north, east)).toBe(90);
    expect(hasSignificantTurn(north, { headingDeg: 15 })).toBe(false);
    expect(hasSignificantTurn(north, east)).toBe(true);
    expect(describeTurnBetween(north, east)).toBe("turned right ~90° (N -> E)");
    expect(describeTurnBetween(north, west)).toBe("turned left ~85° (N -> W)");
    expect(describeTurnBetween(north, south)).toBe("turned around ~180° (N -> S)");
    expect(describeTurnBetween(north, undefined)).toBeUndefined();
  });

  test("formatPoseTag never leaks GPS coordinates", () => {
    const tag = formatPoseTag({
      facing: "environment",
      headingDeg: 25,
      location: { latitude: 37.7749, longitude: -122.4194, source: "vps", accuracyM: 0.8 },
    });
    expect(tag).toBe("rear camera, facing NNE (~25°)");
    expect(tag).not.toContain("37.7749");
    expect(tag).not.toContain("-122.4194");
    expect(formatPoseTag({})).toBeUndefined();
  });
});

describe("parseFramePose", () => {
  test("validates and normalizes valid pose payloads", () => {
    const result = parseFramePose({
      facing: "environment",
      headingDeg: -10,
      pitchDeg: 12,
      rollDeg: -4,
      angularVelDegPerSec: 18.5,
      location: {
        latitude: 48.8566,
        longitude: 2.3522,
        accuracyM: 1.2,
        altitudeM: 35,
        headingAccuracyDeg: 3.5,
        source: "vps",
      },
      relativePosition: { x: 0.1, y: 1.5, z: -2.0, tracking: "normal" },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.pose.headingDeg).toBe(350);
      expect(result.pose.location?.source).toBe("vps");
    }
  });

  test("rejects out-of-range coordinates or negative velocities", () => {
    expect(parseFramePose({ location: { latitude: 95, longitude: 0, source: "gps" } }).ok).toBe(
      false,
    );
    expect(parseFramePose({ angularVelDegPerSec: -1 }).ok).toBe(false);
    expect(parseFramePose({ pitchDeg: 120 }).ok).toBe(false);
  });

  test("keeps legacy payloads backward-compatible with AR fields omitted", () => {
    const result = parseFramePose({ facing: "user", headingDeg: 15 });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.pose).toEqual({ facing: "user", headingDeg: 15 });
      expect(result.pose.world).toBeUndefined();
      expect(result.pose.planes).toBeUndefined();
      expect(result.pose.anchors).toBeUndefined();
      expect(result.pose.depth).toBeUndefined();
    }
  });

  test("parses AR world pose with quaternion or normalized euler rotation", () => {
    const quat = parseFramePose({
      world: {
        frame: "world",
        positionM: { x: 1.5, y: 2.25, z: -3.5 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        tracking: "normal",
        source: "arkit-world",
        timestampMs: 1200,
        confidence: 0.92,
      },
    });
    expect(quat.ok).toBe(true);
    if (quat.ok) {
      expect(quat.pose.world?.source).toBe("arkit-world");
      expect(quat.pose.world?.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 });
      expect(quat.pose.world?.confidence).toBe(0.92);
    }

    const euler = parseFramePose({
      world: {
        frame: "enu",
        positionM: { x: 0, y: 1.6, z: 0 },
        rotation: { headingDeg: -10, pitchDeg: 5, rollDeg: 270 },
        tracking: "limited",
        source: "arcore-geospatial",
      },
    });
    expect(euler.ok).toBe(true);
    if (euler.ok) {
      const rotation = euler.pose.world?.rotation;
      expect(rotation).toHaveProperty("headingDeg", 350);
      expect(rotation).toHaveProperty("pitchDeg", 5);
      expect(rotation).toHaveProperty("rollDeg", -90);
    }
  });

  test("parses planes, anchors (with sanitized labels), and depth summaries", () => {
    const result = parseFramePose({
      world: {
        frame: "anchor",
        positionM: { x: 0, y: 0, z: 0 },
        tracking: "normal",
        source: "vps",
      },
      planes: [
        {
          id: " floor-1 ",
          type: "horizontal",
          positionM: { x: 0, y: -1.2, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          halfExtentsM: { x: 2.5, z: 3.0 },
          tracking: "normal",
          updatedAtMs: 1000,
        },
      ],
      anchors: [
        {
          id: "desk",
          label: "  Bex's\tdesk\u0007 ",
          positionM: { x: 1, y: 0.75, z: -2 },
          tracking: "limited",
          updatedAtMs: 1001,
        },
      ],
      depth: { available: true, nearM: 0.4, farM: 8.5, confidence: 0.8 },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.pose.planes?.[0]?.id).toBe("floor-1");
      expect(result.pose.planes?.[0]?.type).toBe("horizontal");
      expect(result.pose.anchors?.[0]?.label).toBe("Bex's desk");
      expect(result.pose.anchors?.[0]?.positionM).toEqual({ x: 1, y: 0.75, z: -2 });
      expect(result.pose.depth).toEqual({
        available: true,
        nearM: 0.4,
        farM: 8.5,
        confidence: 0.8,
      });
    }
  });

  test("rejects non-finite AR numbers, invalid ranges, blank labels, and oversized arrays", () => {
    expect(
      parseFramePose({
        world: {
          frame: "world",
          positionM: { x: Number.NaN, y: 0, z: 0 },
          tracking: "normal",
          source: "gps",
        },
      }).ok,
    ).toBe(false);
    expect(
      parseFramePose({
        world: {
          frame: "world",
          positionM: { x: 0, y: Number.POSITIVE_INFINITY, z: 0 },
          tracking: "normal",
          source: "gps",
        },
      }).ok,
    ).toBe(false);
    expect(
      parseFramePose({
        world: {
          frame: "world",
          positionM: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: Number.NaN },
          tracking: "normal",
          source: "gps",
        },
      }).ok,
    ).toBe(false);
    expect(
      parseFramePose({
        world: {
          frame: "world",
          positionM: { x: 0, y: 0, z: 0 },
          tracking: "normal",
          source: "gps",
          confidence: 1.1,
        },
      }).ok,
    ).toBe(false);
    expect(
      parseFramePose({
        world: {
          frame: "moon",
          positionM: { x: 0, y: 0, z: 0 },
          tracking: "normal",
          source: "gps",
        },
      }).ok,
    ).toBe(false);
    expect(
      parseFramePose({
        anchors: [
          { id: "a", label: " \u0007\t ", positionM: { x: 0, y: 0, z: 0 }, tracking: "normal" },
        ],
      }).ok,
    ).toBe(false);
    expect(parseFramePose({ depth: { available: true, nearM: -1 } }).ok).toBe(false);
    expect(parseFramePose({ depth: { available: true, nearM: 10, farM: 2 } }).ok).toBe(false);
    expect(
      parseFramePose({
        world: {
          frame: "world",
          positionM: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 0 },
          tracking: "normal",
          source: "arkit-world",
        },
      }).ok,
    ).toBe(false);

    const normalizedQuat = parseFramePose({
      world: {
        frame: "world",
        positionM: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 3, z: 0, w: 4 },
        tracking: "normal",
        source: "arkit-world",
      },
      anchors: [
        {
          id: "a\u00851",
          label: "desk\u202e\u009f lamp",
          positionM: { x: 0, y: 0, z: 0 },
          tracking: "normal",
        },
      ],
    });
    expect(normalizedQuat.ok).toBe(true);
    if (normalizedQuat.ok) {
      expect(normalizedQuat.pose.world?.rotation).toEqual({ x: 0, y: 0.6, z: 0, w: 0.8 });
      expect(normalizedQuat.pose.anchors?.[0]).toMatchObject({ id: "a 1", label: "desk lamp" });
    }

    const tooManyPlanes = Array.from({ length: MAX_SPATIAL_PLANES + 1 }, (_, index) => ({
      id: `p${index}`,
      type: "horizontal" as const,
      positionM: { x: 0, y: 0, z: 0 },
      tracking: "normal" as const,
    }));
    expect(parseFramePose({ planes: tooManyPlanes }).ok).toBe(false);

    const tooManyAnchors = Array.from({ length: MAX_SPATIAL_ANCHORS + 1 }, (_, index) => ({
      id: `a${index}`,
      positionM: { x: 0, y: 0, z: 0 },
      tracking: "normal" as const,
    }));
    expect(parseFramePose({ anchors: tooManyAnchors }).ok).toBe(false);
  });

  test("accepts arrays at the exact spatial bounds", () => {
    const planes = Array.from({ length: MAX_SPATIAL_PLANES }, (_, index) => ({
      id: `p${index}`,
      type: "vertical" as const,
      positionM: { x: 0, y: 0, z: 0 },
      tracking: "normal" as const,
    }));
    const anchors = Array.from({ length: MAX_SPATIAL_ANCHORS }, (_, index) => ({
      id: `a${index}`,
      positionM: { x: 0, y: 0, z: 0 },
      tracking: "normal" as const,
    }));
    const result = parseFramePose({ planes, anchors });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.pose.planes).toHaveLength(MAX_SPATIAL_PLANES);
      expect(result.pose.anchors).toHaveLength(MAX_SPATIAL_ANCHORS);
    }
  });
});
