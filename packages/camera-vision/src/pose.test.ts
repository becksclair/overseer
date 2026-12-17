import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MOTION_STABLE_DEG_PER_SEC,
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
});
