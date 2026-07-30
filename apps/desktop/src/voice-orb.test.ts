import { describe, expect, test } from "bun:test";
import { resolveVoiceOrbState } from "./voice-orb.ts";

describe("resolveVoiceOrbState", () => {
  test("maps inactive, starting, listening, thinking, and speaking states", () => {
    expect(resolveVoiceOrbState("inactive", "idle")).toEqual({
      listen: 0,
      think: 0,
      speak: 0,
    });
    expect(resolveVoiceOrbState("starting", "idle")).toEqual({
      listen: 0,
      think: 1,
      speak: 0,
    });
    expect(resolveVoiceOrbState("active", "listening")).toEqual({
      listen: 1,
      think: 0,
      speak: 0,
    });
    expect(resolveVoiceOrbState("active", "thinking")).toEqual({
      listen: 0.65,
      think: 1,
      speak: 0,
    });
    expect(resolveVoiceOrbState("active", "speaking")).toEqual({
      listen: 0.2,
      think: 0,
      speak: 1,
    });
  });
});
