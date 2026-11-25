import { describe, expect, test } from "bun:test";
import { MICROPHONE_DENIED_REASON, resolveMicrophoneAccess } from "./microphone-access.ts";

function preferences(status: string, answer = false) {
  const asked: string[] = [];
  return {
    asked,
    getMediaAccessStatus: () => status,
    askForMediaAccess: async (mediaType: "microphone") => {
      asked.push(mediaType);
      return answer;
    },
  };
}

describe("microphone access", () => {
  test("is granted without asking off macOS", async () => {
    const prefs = preferences("denied");
    expect(await resolveMicrophoneAccess("linux", prefs)).toEqual({ granted: true });
    expect(prefs.asked).toEqual([]);
  });

  test("asks through the system prompt the first time on macOS", async () => {
    const allowed = preferences("not-determined", true);
    expect(await resolveMicrophoneAccess("darwin", allowed)).toEqual({ granted: true });
    expect(allowed.asked).toEqual(["microphone"]);
    const refused = preferences("not-determined", false);
    expect(await resolveMicrophoneAccess("darwin", refused)).toEqual({
      granted: false,
      reason: MICROPHONE_DENIED_REASON,
    });
  });

  test("explains how to fix a denied permission without re-prompting", async () => {
    for (const status of ["denied", "restricted"]) {
      const prefs = preferences(status, true);
      expect(await resolveMicrophoneAccess("darwin", prefs)).toEqual({
        granted: false,
        reason: MICROPHONE_DENIED_REASON,
      });
      expect(prefs.asked).toEqual([]);
    }
  });

  test("uses an existing grant", async () => {
    expect(await resolveMicrophoneAccess("darwin", preferences("granted"))).toEqual({
      granted: true,
    });
  });
});
