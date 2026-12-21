import { describe, expect, test } from "bun:test";
import { CAMERA_DENIED_REASON, resolveCameraAccess } from "./camera-access.ts";

function preferences(status: string, answer = false) {
  const asked: string[] = [];
  return {
    asked,
    getMediaAccessStatus: () => status,
    askForMediaAccess: async (mediaType: "camera") => {
      asked.push(mediaType);
      return answer;
    },
  };
}

describe("camera access", () => {
  test("a shared view never asks for direct device access", async () => {
    for (const status of ["denied", "not-determined"]) {
      const prefs = preferences(status);
      expect(
        await resolveCameraAccess({
          platform: "darwin",
          preferences: prefs,
          synthetic: false,
          source: "shared",
        }),
      ).toEqual({ granted: true, shared: true });
      expect(prefs.asked).toEqual([]);
    }
  });

  test("Auto prefers a shared local camera without requesting device permission", async () => {
    const prefs = preferences("not-determined");
    const options = {
      platform: "darwin" as const,
      preferences: prefs,
      synthetic: false,
      source: "auto" as const,
    };
    expect(await resolveCameraAccess({ ...options, prepareShared: async () => true })).toEqual({
      granted: true,
      shared: true,
    });
    expect(
      await resolveCameraAccess({
        ...options,
        prepareShared: async () => {
          throw Error("timeout");
        },
      }),
    ).toMatchObject({ granted: false });
    expect(prefs.asked).toEqual([]);
    expect(await resolveCameraAccess({ ...options, prepareShared: async () => false })).toEqual({
      granted: false,
      reason: CAMERA_DENIED_REASON,
    });
    expect(prefs.asked).toEqual(["camera"]);
  });

  test("only local Auto probes, never a scripted run, enrollment, or an explicit source", async () => {
    let calls = 0;
    const prefs = preferences("not-determined", true);
    const options = {
      platform: "darwin" as const,
      preferences: prefs,
      synthetic: false,
      prepareShared: async () => {
        calls++;
        return true;
      },
    };
    expect(await resolveCameraAccess({ ...options, source: "auto", synthetic: true })).toEqual({
      granted: true,
      synthetic: true,
    });
    expect(await resolveCameraAccess({ ...options, source: "shared", synthetic: true })).toEqual({
      granted: true,
      synthetic: true,
      shared: true,
    });
    expect(await resolveCameraAccess({ ...options, source: "shared" })).toEqual({
      granted: true,
      shared: true,
    });
    expect(prefs.asked).toEqual([]);
    expect(await resolveCameraAccess({ ...options, source: "device" })).toEqual({ granted: true });
    expect(await resolveCameraAccess(options)).toEqual({ granted: true });
    expect(
      await resolveCameraAccess({ ...options, source: "auto", prepareShared: undefined }),
    ).toEqual({ granted: true });
    expect(prefs.asked).toHaveLength(3);
    expect(calls).toBe(0);
  });

  test("is granted without asking off macOS", async () => {
    const prefs = preferences("denied");
    expect(
      await resolveCameraAccess({ platform: "linux", preferences: prefs, synthetic: false }),
    ).toEqual({ granted: true });
    expect(prefs.asked).toEqual([]);
  });

  test("asks through the system prompt the first time on macOS", async () => {
    const allowed = preferences("not-determined", true);
    expect(
      await resolveCameraAccess({ platform: "darwin", preferences: allowed, synthetic: false }),
    ).toEqual({ granted: true });
    expect(allowed.asked).toEqual(["camera"]);
    const refused = preferences("not-determined", false);
    expect(
      await resolveCameraAccess({ platform: "darwin", preferences: refused, synthetic: false }),
    ).toEqual({ granted: false, reason: CAMERA_DENIED_REASON });
  });

  test("says where to allow a denied camera without asking again", async () => {
    for (const status of ["denied", "restricted"]) {
      const prefs = preferences(status, true);
      expect(
        await resolveCameraAccess({ platform: "darwin", preferences: prefs, synthetic: false }),
      ).toEqual({ granted: false, reason: CAMERA_DENIED_REASON });
      expect(prefs.asked).toEqual([]);
    }
    expect(CAMERA_DENIED_REASON).toContain("System Settings");
  });

  test("passes a camera that is already allowed", async () => {
    const prefs = preferences("granted");
    expect(
      await resolveCameraAccess({ platform: "darwin", preferences: prefs, synthetic: false }),
    ).toEqual({ granted: true });
    expect(prefs.asked).toEqual([]);
  });

  test("scripted runs are marked synthetic and never ask the system", async () => {
    const prefs = preferences("denied");
    expect(
      await resolveCameraAccess({ platform: "darwin", preferences: prefs, synthetic: true }),
    ).toEqual({ granted: true, synthetic: true });
    expect(prefs.asked).toEqual([]);
  });
});
