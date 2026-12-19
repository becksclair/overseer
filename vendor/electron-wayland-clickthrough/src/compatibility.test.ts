import { describe, expect, test } from "bun:test";
import { evaluateRuntimeCompatibility, loadCompatibility } from "./compatibility.ts";
import { getCompatibility } from "./index.ts";

const waylandEnv: NodeJS.ProcessEnv = {
  WAYLAND_DISPLAY: "wayland-0",
  XDG_SESSION_TYPE: "wayland",
};

describe("vendor/electron-wayland-clickthrough ABI compatibility probing", () => {
  test("loads v0.2.0 compatibility metadata with ABI floors and verified Electron versions", () => {
    const file = loadCompatibility();
    expect(file).toEqual({
      schemaVersion: 1,
      platform: "linux",
      arch: "x64",
      session: "wayland",
      electronVersions: ["42.1.0", "45.4.1"],
      verifiedElectronVersions: ["42.1.0", "45.4.1"],
      minimumElectronMajor: 35,
      minimumNapiVersion: 9,
      minimumGlibc: null,
    });
    expect(getCompatibility()).toEqual({
      ...file,
      compatibilityTier: null,
    });
  });

  test("classifies verified, abi-probed, strict allowlist, and unsupported runtimes", () => {
    expect(
      evaluateRuntimeCompatibility(undefined, {
        platform: "linux",
        arch: "x64",
        env: waylandEnv,
        versions: { electron: "45.4.1", napi: "10" },
      }),
    ).toEqual({
      supported: true,
      compatibilityTier: "verified",
      electronVersion: "45.4.1",
      electronMajor: 45,
      napiVersion: 10,
    });

    expect(
      evaluateRuntimeCompatibility(undefined, {
        platform: "linux",
        arch: "x64",
        env: waylandEnv,
        versions: { electron: "46.0.0", napi: "10" },
      }),
    ).toEqual({
      supported: true,
      compatibilityTier: "abi-probed",
      electronVersion: "46.0.0",
      electronMajor: 46,
      napiVersion: 10,
    });

    expect(
      evaluateRuntimeCompatibility(undefined, {
        platform: "linux",
        arch: "x64",
        env: { ...waylandEnv, EWC_STRICT_ELECTRON_ALLOWLIST: "1" },
        versions: { electron: "46.0.0", napi: "10" },
      }),
    ).toMatchObject({ supported: false, compatibilityTier: null });

    for (const bad of [
      {
        platform: "darwin",
        arch: "x64",
        env: waylandEnv,
        versions: { electron: "45.4.1", napi: "10" },
      },
      {
        platform: "linux",
        arch: "arm64",
        env: waylandEnv,
        versions: { electron: "45.4.1", napi: "10" },
      },
      {
        platform: "linux",
        arch: "x64",
        env: { WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "x11" },
        versions: { electron: "45.4.1", napi: "10" },
      },
      {
        platform: "linux",
        arch: "x64",
        env: waylandEnv,
        versions: { electron: "34.9.9", napi: "10" },
      },
      {
        platform: "linux",
        arch: "x64",
        env: waylandEnv,
        versions: { electron: "45.4.1", napi: "8" },
      },
      {
        platform: "linux",
        arch: "x64",
        env: waylandEnv,
        versions: { electron: "045.4.1", napi: "10" },
      },
      {
        platform: "linux",
        arch: "x64",
        env: waylandEnv,
        versions: { electron: "45.4.1", napi: "9a" },
      },
    ]) {
      expect(evaluateRuntimeCompatibility(undefined, bad)).toMatchObject({
        supported: false,
        compatibilityTier: null,
      });
    }
  });
});
