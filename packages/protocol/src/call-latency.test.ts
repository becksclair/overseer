import { describe, expect, test } from "bun:test";
import {
  CALL_CONNECT_MODES,
  CALL_CONNECT_SURFACES,
  calculateLatencyMetricStats,
  callConnectLatencySampleSchema,
  callConnectLatencySummarySchema,
  compareCallConnectLatency,
  computeCallConnectLatencyDeltas,
  summarizeCallConnectLatency,
  summarizeCallConnectLatencyBySurface,
  type CallConnectLatencySample,
} from "./index.ts";

function makeSample(overrides: Partial<CallConnectLatencySample> = {}): CallConnectLatencySample {
  return {
    surface: "desktop",
    connectMode: "direct",
    recordedAt: "2026-12-19T15:00:00.000Z",
    tapToOfferReadyMs: 120,
    offerToAnswerAppliedMs: 680,
    answerToChannelOpenMs: 410,
    channelToSessionStartedMs: 140,
    tapToSessionStartedMs: 1350,
    tapToFirstAudioMs: 1620,
    ...overrides,
  };
}

describe("call-latency protocol contract", () => {
  test("validates all surfaces, connect modes, and strict sample fields", () => {
    expect(CALL_CONNECT_SURFACES).toEqual(["desktop", "android", "ios", "watch"]);
    expect(CALL_CONNECT_MODES).toEqual(["direct", "instant_connect", "instant_connect_fallback"]);

    for (const surface of CALL_CONNECT_SURFACES) {
      for (const connectMode of CALL_CONNECT_MODES) {
        const parsed = callConnectLatencySampleSchema.parse(
          makeSample({
            sampleId: `sample-${surface}-${connectMode}`,
            voiceSessionId: "sess-1",
            callId: "call-1",
            surface,
            connectMode,
            ticketAgeMs: connectMode === "instant_connect" ? 45_000 : undefined,
            fallbackReason: connectMode === "instant_connect_fallback" ? "expired" : undefined,
          }),
        );
        expect(parsed.surface).toBe(surface);
        expect(parsed.connectMode).toBe(connectMode);
      }
    }

    expect(() =>
      callConnectLatencySampleSchema.parse({
        ...makeSample(),
        tapToSessionStartedMs: -1,
      }),
    ).toThrow();

    expect(() =>
      callConnectLatencySampleSchema.parse({
        ...makeSample(),
        unexpectedField: true,
      }),
    ).toThrow();
  });

  test("computes stage deltas for direct and pre-warmed instant connect timestamps", () => {
    const directDeltas = computeCallConnectLatencyDeltas({
      tapAtMs: 1_000,
      offerReadyAtMs: 1_140,
      answerAppliedAtMs: 1_820,
      channelOpenAtMs: 2_310,
      sessionStartedAtMs: 2_450,
      firstAudioAtMs: 2_720,
    });
    expect(directDeltas).toEqual({
      tapToOfferReadyMs: 140,
      offerToAnswerAppliedMs: 680,
      answerToChannelOpenMs: 490,
      channelToSessionStartedMs: 140,
      tapToSessionStartedMs: 1450,
      tapToFirstAudioMs: 1720,
    });

    // Pre-warmed offer happened 10 minutes before tap; post-tap deltas should not include dwell time.
    const instantDeltas = computeCallConnectLatencyDeltas({
      offerReadyAtMs: 10_000,
      tapAtMs: 610_000,
      answerAppliedAtMs: 610_008,
      channelOpenAtMs: 610_534,
      sessionStartedAtMs: 610_658,
      firstAudioAtMs: 610_910,
    });
    expect(instantDeltas).toEqual({
      tapToOfferReadyMs: 0,
      offerToAnswerAppliedMs: 8,
      answerToChannelOpenMs: 526,
      channelToSessionStartedMs: 124,
      tapToSessionStartedMs: 658,
      tapToFirstAudioMs: 910,
    });
  });

  test("calculates min, p50, p95, max, and count accurately including empty and single-item sets", () => {
    expect(calculateLatencyMetricStats([])).toEqual({
      count: 0,
      minMs: null,
      p50Ms: null,
      p95Ms: null,
      maxMs: null,
    });

    expect(calculateLatencyMetricStats([658])).toEqual({
      count: 1,
      minMs: 658,
      p50Ms: 658,
      p95Ms: 658,
      maxMs: 658,
    });

    // 1..100 sorted: index for p50 = 49.5 -> 50.5, index for p95 = 94.05 -> 95.05
    const range = Array.from({ length: 100 }, (_, i) => i + 1);
    const stats = calculateLatencyMetricStats(range);
    expect(stats).toEqual({
      count: 100,
      minMs: 1,
      p50Ms: 50.5,
      p95Ms: 95.05,
      maxMs: 100,
    });
  });

  test("summarizes by surface/mode and compares before vs after benchmarks", () => {
    const samples: CallConnectLatencySample[] = [
      makeSample({
        surface: "desktop",
        connectMode: "direct",
        tapToSessionStartedMs: 1800,
        tapToFirstAudioMs: 2100,
      }),
      makeSample({
        surface: "desktop",
        connectMode: "direct",
        tapToSessionStartedMs: 2000,
        tapToFirstAudioMs: 2300,
      }),
      makeSample({
        surface: "desktop",
        connectMode: "instant_connect",
        tapToOfferReadyMs: 0,
        offerToAnswerAppliedMs: 8,
        tapToSessionStartedMs: 650,
        tapToFirstAudioMs: 900,
      }),
      makeSample({
        surface: "watch",
        connectMode: "instant_connect",
        tapToOfferReadyMs: 0,
        offerToAnswerAppliedMs: 12,
        tapToSessionStartedMs: 720,
        tapToFirstAudioMs: 980,
      }),
    ];

    const bySurface = summarizeCallConnectLatencyBySurface(samples);
    expect(bySurface.desktop.sampleCount).toBe(3);
    expect(bySurface.watch.sampleCount).toBe(1);
    expect(bySurface.android.sampleCount).toBe(0);
    expect(bySurface.ios.sampleCount).toBe(0);

    const parsedSummary = callConnectLatencySummarySchema.parse(
      summarizeCallConnectLatency(samples, { surface: "desktop", connectMode: "direct" }),
    );
    expect(parsedSummary.sampleCount).toBe(2);
    expect(parsedSummary.tapToSessionStartedMs).toEqual({
      count: 2,
      minMs: 1800,
      p50Ms: 1900,
      p95Ms: 1990,
      maxMs: 2000,
    });

    const comparison = compareCallConnectLatency(
      samples.filter((s) => s.connectMode === "direct"),
      samples.filter((s) => s.connectMode === "instant_connect"),
      "desktop",
    );
    expect(comparison.before.sampleCount).toBe(2);
    expect(comparison.after.sampleCount).toBe(1);
    expect(comparison.deltas.tapToSessionStartedMs.p50DeltaMs).toBe(-1250);
    expect(comparison.deltas.tapToSessionStartedMs.p50ReductionPct).toBe(65.79);
  });

  test("caps extreme millisecond values against overflow and normalizes -0 to +0", () => {
    expect(() =>
      callConnectLatencySampleSchema.parse({
        ...makeSample(),
        tapToFirstAudioMs: 1e308,
      }),
    ).toThrow();

    expect(() =>
      callConnectLatencySampleSchema.parse({
        ...makeSample(),
        tapToFirstAudioMs: Number.MAX_SAFE_INTEGER,
      }),
    ).toThrow();

    const zeroStats = calculateLatencyMetricStats([-0]);
    expect(Object.is(zeroStats.minMs, 0)).toBe(true);
    expect(Object.is(zeroStats.p50Ms, 0)).toBe(true);
    expect(Object.is(zeroStats.p95Ms, 0)).toBe(true);
    expect(Object.is(zeroStats.maxMs, 0)).toBe(true);

    const hugeStats = calculateLatencyMetricStats([1e308]);
    expect(Number.isFinite(hugeStats.minMs)).toBe(true);
    expect(Number.isFinite(hugeStats.p50Ms)).toBe(true);
    expect(Number.isFinite(hugeStats.maxMs)).toBe(true);

    const deltas = computeCallConnectLatencyDeltas({
      tapAtMs: -0,
      offerReadyAtMs: -0,
      answerAppliedAtMs: -0,
    });
    expect(Object.is(deltas.tapToOfferReadyMs, 0)).toBe(true);
    expect(Object.is(deltas.offerToAnswerAppliedMs, 0)).toBe(true);
  });
});
