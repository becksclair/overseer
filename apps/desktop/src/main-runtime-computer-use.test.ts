import { describe, expect, test } from "bun:test";
import { computerUseControlSchema, desktopSpeechSchema } from "@overseer/protocol";
import {
  CLIENT_ANALYSIS_SWAP_CANCELLED_TYPE,
  CLIENT_COMPUTER_USE_TYPE,
  CLIENT_DESKTOP_SPEECH_TYPE,
  CLIENT_LIVE_VIDEO_STATS_TYPE,
  resolveBubbleCompactFromControlMessage,
  validateClientAnalysisSwapCancelledMessage,
  validateClientComputerUseMessage,
  validateClientDesktopSpeechMessage,
  validateClientLiveVideoStatsMessage,
} from "./main-runtime-computer-use.ts";

describe("main-runtime control bridge validation", () => {
  const identity = { sessionId: "session-1", connectionEpoch: 3 };

  describe("client.computer-use", () => {
    test("accepts valid enable/disable messages for owned local Mac desktop and strips extra fields", () => {
      for (const enabled of [true, false]) {
        const result = validateClientComputerUseMessage(
          {
            type: CLIENT_COMPUTER_USE_TYPE,
            enabled,
            sessionId: identity.sessionId,
            connectionEpoch: identity.connectionEpoch,
            extraField: "must-not-forward",
          },
          { ownedDesktop: true, isMainDesktopWindow: true, identity },
        );
        expect(result).toEqual({
          ok: true,
          payload: {
            type: "client.computer-use",
            enabled,
            sessionId: "session-1",
            connectionEpoch: 3,
          },
        });
        expect(result.ok && computerUseControlSchema.parse(result.payload)).toEqual({
          type: "client.computer-use",
          enabled,
          sessionId: "session-1",
          connectionEpoch: 3,
        });
      }
    });

    test("rejects when not local app-owned desktop or not main desktop window", () => {
      const validBody = {
        type: CLIENT_COMPUTER_USE_TYPE,
        enabled: true,
        sessionId: identity.sessionId,
        connectionEpoch: identity.connectionEpoch,
      };
      expect(
        validateClientComputerUseMessage(validBody, {
          ownedDesktop: false,
          isMainDesktopWindow: true,
          identity,
        }),
      ).toEqual({ ok: false, reason: "Computer Use requires the local desktop app." });
      expect(
        validateClientComputerUseMessage(validBody, {
          ownedDesktop: true,
          isMainDesktopWindow: false,
          identity,
        }),
      ).toEqual({ ok: false, reason: "Computer Use requires the local desktop app." });
    });

    test("rejects missing identity, mismatched session/epoch, or invalid types", () => {
      const cases = [
        {
          message: {
            type: CLIENT_COMPUTER_USE_TYPE,
            enabled: true,
            sessionId: "session-1",
            connectionEpoch: 3,
          },
          current: undefined,
        },
        {
          message: {
            type: CLIENT_COMPUTER_USE_TYPE,
            enabled: true,
            sessionId: "session-other",
            connectionEpoch: 3,
          },
          current: identity,
        },
        {
          message: {
            type: CLIENT_COMPUTER_USE_TYPE,
            enabled: true,
            sessionId: "session-1",
            connectionEpoch: 2,
          },
          current: identity,
        },
        {
          message: {
            type: CLIENT_COMPUTER_USE_TYPE,
            enabled: "true",
            sessionId: "session-1",
            connectionEpoch: 3,
          },
          current: identity,
        },
        {
          message: {
            type: CLIENT_COMPUTER_USE_TYPE,
            enabled: true,
            sessionId: "session-1",
            connectionEpoch: 0,
          },
          current: { sessionId: "session-1", connectionEpoch: 0 },
        },
      ];
      for (const { message, current } of cases) {
        expect(
          validateClientComputerUseMessage(message, {
            ownedDesktop: true,
            isMainDesktopWindow: true,
            identity: current,
          }),
        ).toEqual({ ok: false, reason: "Computer Use toggle is stale" });
      }
    });
  });

  describe("client.desktop-speech", () => {
    test("accepts start and end speech edges matching identity and strips extras", () => {
      for (const phase of ["start", "end"] as const) {
        const result = validateClientDesktopSpeechMessage(
          {
            type: CLIENT_DESKTOP_SPEECH_TYPE,
            phase,
            sessionId: identity.sessionId,
            connectionEpoch: identity.connectionEpoch,
            injected: 123,
          },
          identity,
        );
        expect(result).toEqual({
          ok: true,
          payload: {
            type: "client.desktop-speech",
            phase,
            sessionId: "session-1",
            connectionEpoch: 3,
          },
        });
        expect(result.ok && desktopSpeechSchema.parse(result.payload)).toEqual({
          type: "client.desktop-speech",
          phase,
          sessionId: "session-1",
          connectionEpoch: 3,
        });
      }
    });

    test("fails closed with 'speech edge is stale' when identity, epoch, session, or phase is invalid", () => {
      const invalidCases = [
        {
          message: {
            type: CLIENT_DESKTOP_SPEECH_TYPE,
            phase: "start",
            sessionId: "session-1",
            connectionEpoch: 3,
          },
          current: undefined,
        },
        {
          message: {
            type: CLIENT_DESKTOP_SPEECH_TYPE,
            phase: "start",
            sessionId: "session-2",
            connectionEpoch: 3,
          },
          current: identity,
        },
        {
          message: {
            type: CLIENT_DESKTOP_SPEECH_TYPE,
            phase: "end",
            sessionId: "session-1",
            connectionEpoch: 4,
          },
          current: identity,
        },
        {
          message: {
            type: CLIENT_DESKTOP_SPEECH_TYPE,
            phase: "middle",
            sessionId: "session-1",
            connectionEpoch: 3,
          },
          current: identity,
        },
        {
          message: {
            type: CLIENT_DESKTOP_SPEECH_TYPE,
            phase: "start",
            sessionId: "session-1",
            connectionEpoch: 3.5,
          },
          current: identity,
        },
      ];
      for (const { message, current } of invalidCases) {
        expect(validateClientDesktopSpeechMessage(message, current)).toEqual({
          ok: false,
          reason: "speech edge is stale",
        });
      }
    });
  });

  describe("computer-use.state compact bubble derivation", () => {
    const confirmedOn = {
      type: "computer-use.state",
      enabled: true,
      available: true,
      sessionId: identity.sessionId,
      connectionEpoch: identity.connectionEpoch,
    };

    test("enables compact bubble only for confirmed-on owned macOS/Linux desktop matching current identity", () => {
      for (const platform of ["darwin", "linux"] as const) {
        expect(
          resolveBubbleCompactFromControlMessage(confirmedOn, {
            platform,
            ownedDesktop: true,
            identity,
          }),
        ).toBe(true);

        expect(
          resolveBubbleCompactFromControlMessage(
            { ...confirmedOn, enabled: false },
            { platform, ownedDesktop: true, identity },
          ),
        ).toBe(false);

        expect(
          resolveBubbleCompactFromControlMessage(
            { ...confirmedOn, available: false, reason: "Unavailable" },
            { platform, ownedDesktop: true, identity },
          ),
        ).toBe(false);
      }
    });

    test("ignores unsupported platforms, non-owned desktop, stale session/epoch, and malformed state frames", () => {
      const ignored = [
        {
          message: confirmedOn,
          context: { platform: "win32" as const, ownedDesktop: true, identity },
        },
        {
          message: confirmedOn,
          context: { platform: "darwin" as const, ownedDesktop: false, identity },
        },
        {
          message: confirmedOn,
          context: { platform: "darwin" as const, ownedDesktop: true, identity: undefined },
        },
        {
          message: { ...confirmedOn, sessionId: "session-other" },
          context: { platform: "darwin" as const, ownedDesktop: true, identity },
        },
        {
          message: { ...confirmedOn, connectionEpoch: 2 },
          context: { platform: "darwin" as const, ownedDesktop: true, identity },
        },
        {
          message: { ...confirmedOn, extra: "unexpected" },
          context: { platform: "darwin" as const, ownedDesktop: true, identity },
        },
      ];
      for (const { message, context } of ignored) {
        expect(resolveBubbleCompactFromControlMessage(message, context)).toBeUndefined();
      }
    });
  });

  describe("client.live_video.stats", () => {
    const validStats = {
      bytesSent: 184320,
      framesEncoded: 30,
      framesSent: 30,
      fps: 15.2,
      codec: "video/H264",
      currentDirection: "sendonly" as const,
    };

    test("accepts valid stats payloads, normalizes none to null, and strips extra keys", () => {
      const withStats = validateClientLiveVideoStatsMessage(
        {
          type: CLIENT_LIVE_VIDEO_STATS_TYPE,
          sessionId: identity.sessionId,
          connectionEpoch: identity.connectionEpoch,
          activeSource: "screen",
          stats: { ...validStats, extraStat: "strip-me" },
          extraOuter: "strip-me",
        },
        identity,
      );
      expect(withStats).toEqual({
        ok: true,
        payload: {
          type: "client.live_video.stats",
          sessionId: "session-1",
          connectionEpoch: 3,
          activeSource: "screen",
          stats: validStats,
        },
      });

      const cleared = validateClientLiveVideoStatsMessage(
        {
          type: CLIENT_LIVE_VIDEO_STATS_TYPE,
          sessionId: identity.sessionId,
          connectionEpoch: identity.connectionEpoch,
          activeSource: "none",
          stats: null,
        },
        identity,
      );
      expect(cleared).toEqual({
        ok: true,
        payload: {
          type: "client.live_video.stats",
          sessionId: "session-1",
          connectionEpoch: 3,
          activeSource: null,
          stats: null,
        },
      });
    });

    test("rejects stale identity, invalid activeSource, and malformed outbound stats", () => {
      const base = {
        type: CLIENT_LIVE_VIDEO_STATS_TYPE,
        sessionId: identity.sessionId,
        connectionEpoch: identity.connectionEpoch,
        activeSource: "camera",
        stats: validStats,
      };
      expect(validateClientLiveVideoStatsMessage(base, undefined).ok).toBe(false);
      expect(
        validateClientLiveVideoStatsMessage({ ...base, sessionId: "session-other" }, identity).ok,
      ).toBe(false);
      expect(
        validateClientLiveVideoStatsMessage({ ...base, connectionEpoch: 2 }, identity).ok,
      ).toBe(false);
      expect(
        validateClientLiveVideoStatsMessage({ ...base, activeSource: "webcam" }, identity).ok,
      ).toBe(false);
      expect(
        validateClientLiveVideoStatsMessage(
          { ...base, stats: { ...validStats, bytesSent: -1 } },
          identity,
        ).ok,
      ).toBe(false);
      expect(
        validateClientLiveVideoStatsMessage(
          { ...base, stats: { ...validStats, fps: Number.NaN } },
          identity,
        ).ok,
      ).toBe(false);
      expect(
        validateClientLiveVideoStatsMessage(
          { ...base, stats: { ...validStats, currentDirection: "bogus" } },
          identity,
        ).ok,
      ).toBe(false);
      expect(
        validateClientLiveVideoStatsMessage(
          { ...base, stats: { ...validStats, codec: "not a mime" } },
          identity,
        ).ok,
      ).toBe(false);
    });

    test("validates swapGeneration strictly: accepts non-negative integers and rejects negative/float/NaN/string/null", () => {
      const base = {
        type: CLIENT_LIVE_VIDEO_STATS_TYPE,
        sessionId: identity.sessionId,
        connectionEpoch: identity.connectionEpoch,
        activeSource: "camera" as const,
        stats: validStats,
      };

      for (const swapGeneration of [0, 1, 7]) {
        const res = validateClientLiveVideoStatsMessage({ ...base, swapGeneration }, identity);
        expect(res).toEqual({
          ok: true,
          payload: {
            type: "client.live_video.stats",
            sessionId: identity.sessionId,
            connectionEpoch: identity.connectionEpoch,
            swapGeneration,
            activeSource: "camera",
            stats: validStats,
          },
        });
      }

      const stopWithGen = validateClientLiveVideoStatsMessage(
        { ...base, swapGeneration: 2, activeSource: "none", stats: null },
        identity,
      );
      expect(stopWithGen).toEqual({
        ok: true,
        payload: {
          type: "client.live_video.stats",
          sessionId: identity.sessionId,
          connectionEpoch: identity.connectionEpoch,
          swapGeneration: 2,
          activeSource: null,
          stats: null,
        },
      });

      for (const badSwapGeneration of [
        -1,
        -100,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        "1",
        null,
      ]) {
        expect(
          validateClientLiveVideoStatsMessage(
            { ...base, swapGeneration: badSwapGeneration },
            identity,
          ),
        ).toEqual({ ok: false, reason: "invalid live video swapGeneration" });
      }
    });

    test("main-runtime wires validated client.live_video.stats pass-through in control-send", async () => {
      const main = await Bun.file(new URL("./main-runtime.ts", import.meta.url)).text();
      expect(main).toContain("if (message?.type === CLIENT_LIVE_VIDEO_STATS_TYPE)");
      expect(main).toContain("validateClientLiveVideoStatsMessage(message, record.identity)");
    });
  });

  describe("client.analysis_swap.cancelled", () => {
    test("accepts valid cancellation payloads with/without swapGeneration and strips extra keys", () => {
      expect(
        validateClientAnalysisSwapCancelledMessage(
          {
            type: CLIENT_ANALYSIS_SWAP_CANCELLED_TYPE,
            sessionId: identity.sessionId,
            connectionEpoch: identity.connectionEpoch,
            swapGeneration: 2,
            extraField: "strip-me",
          },
          identity,
        ),
      ).toEqual({
        ok: true,
        payload: {
          type: CLIENT_ANALYSIS_SWAP_CANCELLED_TYPE,
          sessionId: identity.sessionId,
          connectionEpoch: identity.connectionEpoch,
          swapGeneration: 2,
        },
      });

      expect(
        validateClientAnalysisSwapCancelledMessage(
          {
            type: CLIENT_ANALYSIS_SWAP_CANCELLED_TYPE,
            sessionId: identity.sessionId,
            connectionEpoch: identity.connectionEpoch,
          },
          identity,
        ),
      ).toEqual({
        ok: true,
        payload: {
          type: CLIENT_ANALYSIS_SWAP_CANCELLED_TYPE,
          sessionId: identity.sessionId,
          connectionEpoch: identity.connectionEpoch,
        },
      });
    });

    test("rejects stale identity and invalid swapGeneration", () => {
      expect(
        validateClientAnalysisSwapCancelledMessage(
          {
            type: CLIENT_ANALYSIS_SWAP_CANCELLED_TYPE,
            sessionId: identity.sessionId,
            connectionEpoch: identity.connectionEpoch - 1,
            swapGeneration: 1,
          },
          identity,
        ),
      ).toEqual({ ok: false, reason: "analysis swap cancellation session is stale" });

      for (const badSwapGeneration of [-1, 1.5, Number.NaN, "2", null]) {
        expect(
          validateClientAnalysisSwapCancelledMessage(
            {
              type: CLIENT_ANALYSIS_SWAP_CANCELLED_TYPE,
              sessionId: identity.sessionId,
              connectionEpoch: identity.connectionEpoch,
              swapGeneration: badSwapGeneration,
            },
            identity,
          ),
        ).toEqual({ ok: false, reason: "invalid analysis swap cancellation swapGeneration" });
      }
    });

    test("main-runtime wires validated client.analysis_swap.cancelled pass-through in control-send", async () => {
      const main = await Bun.file(new URL("./main-runtime.ts", import.meta.url)).text();
      expect(main).toContain("if (message?.type === CLIENT_ANALYSIS_SWAP_CANCELLED_TYPE)");
      expect(main).toContain(
        "validateClientAnalysisSwapCancelledMessage(message, record.identity)",
      );
    });
  });
});
