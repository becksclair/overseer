import { describe, expect, test } from "bun:test";
import { geminiEnabled, SETTINGS_CAPABILITIES_BASE } from "@overseer/protocol";
import {
  isCurrentControlRecord,
  permitsDesktopMedia,
  requireDaemonGemini,
  resolveGeminiProviderConfiguration,
  type PublicVoiceProvider,
  resolveVoiceProviderConfiguration,
} from "./desktop-host-policy.ts";

/** Gemini tests run only with OVERSEER_ENABLE_GEMINI=1, the daemon's own switch. */
const geminiTest = test.skipIf(!geminiEnabled(process.env));

function capabilities(providers: readonly string[]) {
  return {
    available: true as const,
    body: {
      ...SETTINGS_CAPABILITIES_BASE,
      realtime: { ...SETTINGS_CAPABILITIES_BASE.realtime, providers },
      personas: [{ id: "sky", displayName: "Kate", revision: 1, description: "Default voice" }],
      operator: {
        runtime_modes: ["full-access", "auto-accept-edits"],
        available: false,
        providers: [],
      },
    },
  };
}

describe("desktop host policy", () => {
  test("offers Gemini only when overseerd lists it as a realtime provider", () => {
    const gemini = { provider: "gemini" as const, available: true as const, model: "models/test" };
    const disabled: PublicVoiceProvider = {
      provider: "gemini",
      available: false,
      reason:
        "Gemini voice is turned off on overseerd (set OVERSEER_ENABLE_GEMINI=1 to turn it on)",
    };
    expect(requireDaemonGemini(gemini, capabilities(["openai", "gemini"]))).toEqual(gemini);
    expect(requireDaemonGemini(gemini, capabilities(["openai"]))).toEqual(disabled);
    expect(requireDaemonGemini(gemini, { available: true, body: { unexpected: true } })).toEqual(
      disabled,
    );
    expect(
      requireDaemonGemini(gemini, { available: false, reason: "overseerd is offline" }),
    ).toEqual({ provider: "gemini", available: false, reason: "overseerd is offline" });
    const openai = { provider: "openai" as const, available: true as const };
    expect(requireDaemonGemini(openai, capabilities(["openai"]))).toBe(openai);
  });

  geminiTest(
    "keeps OpenAI as the no-provider default and fails closed for incomplete Gemini config",
    () => {
      expect(resolveVoiceProviderConfiguration({})).toEqual({
        provider: "openai",
        available: true,
      });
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
    },
  );

  test("allows media only to the local renderer owned by the window", () => {
    expect(permitsDesktopMedia(7, 7, "media", "file:///opt/overseer/renderer.html")).toBe(true);
    expect(permitsDesktopMedia(7, 8, "media", "file:///opt/overseer/renderer.html")).toBe(false);
    expect(permitsDesktopMedia(7, 7, "media", "https://example.test/")).toBe(false);
    expect(permitsDesktopMedia(7, 7, "geolocation", "file:///opt/overseer/renderer.html")).toBe(
      false,
    );
  });

  test("allows the camera and the microphone to the desktop page and to no other window", () => {
    const page = "file:///opt/overseer/renderer.html";
    for (const mediaTypes of [["video"], ["audio"], ["audio", "video"]]) {
      expect(permitsDesktopMedia(7, 7, "media", page, mediaTypes)).toBe(true);
      expect(permitsDesktopMedia(7, 8, "media", page, mediaTypes)).toBe(false);
      expect(permitsDesktopMedia(7, undefined, "media", page, mediaTypes)).toBe(false);
      expect(permitsDesktopMedia(7, 7, "media", "https://example.test/", mediaTypes)).toBe(false);
    }
  });

  test("refuses a media request for anything but audio and video", () => {
    const page = "file:///opt/overseer/renderer.html";
    expect(permitsDesktopMedia(7, 7, "media", page, [])).toBe(false);
    expect(permitsDesktopMedia(7, 7, "media", page, ["video", "screen"])).toBe(false);
    expect(permitsDesktopMedia(7, 7, "media", page, ["unknown"])).toBe(false);
    expect(permitsDesktopMedia(7, 7, "display-capture", page, ["video"])).toBe(false);
  });

  test("publishes a control close only for the current socket record", () => {
    const current = { socket: "replacement" };
    const superseded = { socket: "old" };
    expect(isCurrentControlRecord(current, current)).toBe(true);
    expect(isCurrentControlRecord(current, superseded)).toBe(false);
    expect(isCurrentControlRecord(undefined, superseded)).toBe(false);
  });
});
