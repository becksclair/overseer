import { describe, expect, test } from "bun:test";
import {
  isCurrentControlRecord,
  permitsDesktopMedia,
  resolveGeminiProviderConfiguration,
  resolveVoiceProviderConfiguration,
} from "./desktop-host-policy.ts";

describe("desktop host policy", () => {
  test("keeps OpenAI as the no-provider default and fails closed for incomplete Gemini config", () => {
    expect(resolveVoiceProviderConfiguration({})).toEqual({ provider: "openai", available: true });
    expect(resolveVoiceProviderConfiguration({ OVERSEER_VOICE_PROVIDER: "gemini" })).toEqual({
      provider: "gemini",
      available: false,
      reason: "Gemini API key is absent",
    });
    expect(() =>
      resolveVoiceProviderConfiguration({ OVERSEER_VOICE_PROVIDER: "arbitrary" }),
    ).toThrow("must be openai or gemini");
    expect(
      resolveGeminiProviderConfiguration({
        OVERSEER_VOICE_PROVIDER: "openai",
        GEMINI_API_KEY: "secret",
      }),
    ).toMatchObject({ available: true });
  });

  test("allows media only to the local renderer owned by the window", () => {
    expect(permitsDesktopMedia(7, 7, "media", "file:///opt/overseer/renderer.html")).toBe(true);
    expect(permitsDesktopMedia(7, 8, "media", "file:///opt/overseer/renderer.html")).toBe(false);
    expect(permitsDesktopMedia(7, 7, "media", "https://example.test/")).toBe(false);
    expect(permitsDesktopMedia(7, 7, "geolocation", "file:///opt/overseer/renderer.html")).toBe(
      false,
    );
  });

  test("publishes a control close only for the current socket record", () => {
    const current = { socket: "replacement" };
    const superseded = { socket: "old" };
    expect(isCurrentControlRecord(current, current)).toBe(true);
    expect(isCurrentControlRecord(current, superseded)).toBe(false);
    expect(isCurrentControlRecord(undefined, superseded)).toBe(false);
  });
});
