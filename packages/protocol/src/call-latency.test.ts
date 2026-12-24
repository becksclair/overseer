import { describe, expect, test } from "bun:test";
import {
  CALL_CONNECT_SURFACES,
  calculateLatencyMetricStats,
  callConnectLatencySampleSchema,
  callConnectLatencySummarySchema,
  computeCallConnectLatencyDeltas,
  summarizeCallConnectLatency,
  summarizeCallConnectLatencyBySurface,
  type CallConnectLatencySample,
} from "./index.ts";

function makeSample(overrides: Partial<CallConnectLatencySample> = {}): CallConnectLatencySample {
  return {
    surface: "desktop",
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
  test("validates all surfaces and strict sample fields", () => {
    for (const surface of CALL_CONNECT_SURFACES) {
      const sample = makeSample({
        sampleId: `sample-${surface}`,
        voiceSessionId: "sess-1",
        surface,
      });
      expect(callConnectLatencySampleSchema.parse(sample)).toEqual(sample);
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

  test("computes stage deltas from timestamps", () => {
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

  test("summarizes by surface", () => {
    const samples = [
      makeSample({ tapToSessionStartedMs: 1800 }),
      makeSample({ tapToSessionStartedMs: 2000 }),
      makeSample({ surface: "watch", tapToSessionStartedMs: 720 }),
    ];
    const { desktop, watch, android, ios } = summarizeCallConnectLatencyBySurface(samples);
    expect(
      [desktop, watch, android, ios].map(
        (summary) => callConnectLatencySummarySchema.parse(summary).sampleCount,
      ),
    ).toEqual([2, 1, 0, 0]);
    expect(desktop.tapToSessionStartedMs).toEqual({
      count: 2,
      minMs: 1800,
      p50Ms: 1900,
      p95Ms: 1990,
      maxMs: 2000,
    });
    expect(summarizeCallConnectLatency(samples).sampleCount).toBe(3);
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
