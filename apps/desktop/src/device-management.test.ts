import { describe, expect, test } from "bun:test";
import {
  activeDevices,
  newlyEnrolledDevice,
  secondsUntilExpiration,
  shouldApplyDeviceListResponse,
} from "./device-management.ts";

const active = {
  deviceId: "5194aab1-84a4-4b2e-88e4-ff525df139dd",
  displayName: "Silver Otter",
  status: "active" as const,
  createdAt: "2026-08-01T12:00:00.000Z",
};
const revoked = {
  deviceId: "bbf78384-a7e2-4560-bff5-097ebf882ca4",
  displayName: "Copper Comet",
  status: "revoked" as const,
  createdAt: "2026-07-01T12:00:00.000Z",
  revokedAt: "2026-08-01T12:00:00.000Z",
};
const newer = {
  ...active,
  deviceId: "d9e6b376-807f-4fde-9dcc-898a1fab0b33",
  displayName: "New phone",
  createdAt: "2026-08-01T13:00:00.000Z",
};

describe("desktop device management", () => {
  test("invalid device data gives a recovery action without exposing the response", () => {
    expect(() => activeDevices({ devices: [{ displayName: "Unvalidated device" }] })).toThrow(
      "Overseer couldn't read the device list. Try refreshing.",
    );
  });

  test("shows only active devices and detects a newly enrolled identity", () => {
    expect(activeDevices({ devices: [active, revoked, newer] })).toEqual([newer, active]);
    expect(newlyEnrolledDevice([active], new Set())).toEqual(active);
    expect(newlyEnrolledDevice([active], new Set([active.deviceId]))).toBeUndefined();
  });

  test("counts down with ceiling semantics and clamps expired codes", () => {
    expect(
      secondsUntilExpiration("2026-08-01T12:05:00.000Z", Date.parse("2026-08-01T12:04:00.001Z")),
    ).toBe(60);
    expect(
      secondsUntilExpiration("2026-08-01T12:05:00.000Z", Date.parse("2026-08-01T12:05:01.000Z")),
    ).toBe(0);
  });

  test("rejects stale or prior-activation device list responses", () => {
    expect(shouldApplyDeviceListResponse(2, 1, 4, 4)).toBe(true);
    expect(shouldApplyDeviceListResponse(1, 2, 4, 4)).toBe(false);
    expect(shouldApplyDeviceListResponse(3, 2, 3, 4)).toBe(false);
  });

  test("rejects malformed daemon responses", () => {
    expect(() => activeDevices({ devices: [{ ...active, credential: "secret" }] })).toThrow();
  });
});
