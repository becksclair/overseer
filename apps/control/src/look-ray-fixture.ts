import type { FramePose } from "@overseer/camera-vision";
import type { NearbyPlace } from "./phone-places.ts";

export const origin = { latitude: 37.7749, longitude: -122.4194 };

export function pose(overrides: Partial<FramePose> = {}): FramePose {
  return {
    facing: "environment",
    headingDeg: 0,
    location: {
      latitude: origin.latitude,
      longitude: origin.longitude,
      accuracyM: 8,
      headingAccuracyDeg: 10,
      ageMs: 1_000,
      source: "gps",
    },
    ...overrides,
  };
}

export function place(
  near: { latitude: number; longitude: number },
  name: string,
  address = "",
): NearbyPlace {
  return { ...near, name, address };
}

// ~11.1 m north, east, south, west of origin.
export const north = { latitude: origin.latitude + 0.0001, longitude: origin.longitude };

export const east = { latitude: origin.latitude, longitude: origin.longitude + 0.0001 };

export const south = { latitude: origin.latitude - 0.0001, longitude: origin.longitude };

export const west = { latitude: origin.latitude, longitude: origin.longitude - 0.0001 };
