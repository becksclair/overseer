import { z } from "zod";

export const CALL_CONNECT_SURFACES = ["desktop", "android", "ios", "watch"] as const;
export const callConnectSurfaceSchema = z.enum(CALL_CONNECT_SURFACES);
export type CallConnectSurface = z.infer<typeof callConnectSurfaceSchema>;

export const CALL_CONNECT_LATENCY_METRICS = [
  "tapToOfferReadyMs",
  "offerToAnswerAppliedMs",
  "answerToChannelOpenMs",
  "channelToSessionStartedMs",
  "tapToSessionStartedMs",
  "tapToFirstAudioMs",
] as const;
export type CallConnectLatencyMetricKey = (typeof CALL_CONNECT_LATENCY_METRICS)[number];

const MAX_NON_NEGATIVE_MS = Math.floor(Number.MAX_SAFE_INTEGER / 100);
const nonNegativeMsSchema = z.number().finite().nonnegative().max(MAX_NON_NEGATIVE_MS);

export const callConnectStageTimestampsSchema = z
  .object({
    tapAtMs: nonNegativeMsSchema.optional(),
    offerReadyAtMs: nonNegativeMsSchema.optional(),
    answerAppliedAtMs: nonNegativeMsSchema.optional(),
    channelOpenAtMs: nonNegativeMsSchema.optional(),
    sessionStartedAtMs: nonNegativeMsSchema.optional(),
    firstAudioAtMs: nonNegativeMsSchema.optional(),
  })
  .strict();
export type CallConnectStageTimestamps = z.infer<typeof callConnectStageTimestampsSchema>;

export const callConnectLatencySampleSchema = z
  .object({
    sampleId: z.string().min(1).max(128).optional(),
    voiceSessionId: z.string().min(1).max(128).optional(),
    callId: z.string().min(1).max(128).optional(),
    surface: callConnectSurfaceSchema,
    recordedAt: z.iso.datetime({ offset: true }),
    stageTimestampsMs: callConnectStageTimestampsSchema.optional(),
    tapToOfferReadyMs: nonNegativeMsSchema.optional(),
    offerToAnswerAppliedMs: nonNegativeMsSchema.optional(),
    answerToChannelOpenMs: nonNegativeMsSchema.optional(),
    channelToSessionStartedMs: nonNegativeMsSchema.optional(),
    tapToSessionStartedMs: nonNegativeMsSchema.optional(),
    tapToFirstAudioMs: nonNegativeMsSchema.optional(),
  })
  .strict();
export type CallConnectLatencySample = z.infer<typeof callConnectLatencySampleSchema>;

export const callConnectLatencyMetricStatsSchema = z
  .object({
    count: z.number().int().nonnegative(),
    minMs: nonNegativeMsSchema.nullable(),
    p50Ms: nonNegativeMsSchema.nullable(),
    p95Ms: nonNegativeMsSchema.nullable(),
    maxMs: nonNegativeMsSchema.nullable(),
  })
  .strict();
export type CallConnectLatencyMetricStats = z.infer<typeof callConnectLatencyMetricStatsSchema>;

export const callConnectLatencySummarySchema = z
  .object({
    sampleCount: z.number().int().nonnegative(),
    surface: callConnectSurfaceSchema.optional(),
    tapToOfferReadyMs: callConnectLatencyMetricStatsSchema,
    offerToAnswerAppliedMs: callConnectLatencyMetricStatsSchema,
    answerToChannelOpenMs: callConnectLatencyMetricStatsSchema,
    channelToSessionStartedMs: callConnectLatencyMetricStatsSchema,
    tapToSessionStartedMs: callConnectLatencyMetricStatsSchema,
    tapToFirstAudioMs: callConnectLatencyMetricStatsSchema,
  })
  .strict();
export type CallConnectLatencySummary = z.infer<typeof callConnectLatencySummarySchema>;

export type CallConnectLatencyDeltas = Pick<CallConnectLatencySample, CallConnectLatencyMetricKey>;

function roundMs(value: number): number {
  if (!Number.isFinite(value)) return value;
  if (Math.abs(value) > MAX_NON_NEGATIVE_MS) return value + 0;
  return Math.round(value * 100) / 100 + 0;
}

function isFiniteNonNegative(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Computes per-stage tap-to-audio connect latency deltas from monotonic stage timestamps.
 */
export function computeCallConnectLatencyDeltas(
  marks: CallConnectStageTimestamps,
): CallConnectLatencyDeltas {
  const deltas: CallConnectLatencyDeltas = {};
  const tap = isFiniteNonNegative(marks.tapAtMs) ? marks.tapAtMs : undefined;
  const offerReady = isFiniteNonNegative(marks.offerReadyAtMs) ? marks.offerReadyAtMs : undefined;
  const answerApplied = isFiniteNonNegative(marks.answerAppliedAtMs)
    ? marks.answerAppliedAtMs
    : undefined;
  const channelOpen = isFiniteNonNegative(marks.channelOpenAtMs)
    ? marks.channelOpenAtMs
    : undefined;
  const sessionStarted = isFiniteNonNegative(marks.sessionStartedAtMs)
    ? marks.sessionStartedAtMs
    : undefined;
  const firstAudio = isFiniteNonNegative(marks.firstAudioAtMs) ? marks.firstAudioAtMs : undefined;

  if (tap !== undefined && offerReady !== undefined) {
    deltas.tapToOfferReadyMs = roundMs(Math.max(0, offerReady - tap));
  }

  if (offerReady !== undefined && answerApplied !== undefined) {
    if (answerApplied >= offerReady) {
      deltas.offerToAnswerAppliedMs = roundMs(answerApplied - offerReady);
    }
  }

  if (answerApplied !== undefined && channelOpen !== undefined && channelOpen >= answerApplied) {
    deltas.answerToChannelOpenMs = roundMs(channelOpen - answerApplied);
  }

  if (channelOpen !== undefined && sessionStarted !== undefined && sessionStarted >= channelOpen) {
    deltas.channelToSessionStartedMs = roundMs(sessionStarted - channelOpen);
  }

  if (tap !== undefined && sessionStarted !== undefined && sessionStarted >= tap) {
    deltas.tapToSessionStartedMs = roundMs(sessionStarted - tap);
  }

  if (tap !== undefined && firstAudio !== undefined && firstAudio >= tap) {
    deltas.tapToFirstAudioMs = roundMs(firstAudio - tap);
  }

  return deltas;
}

/**
 * Computes a linear-interpolated percentile (`0 <= percentile <= 1`) on a pre-sorted array.
 */
function percentileSorted(sorted: readonly number[], percentile: number): number {
  if (sorted.length === 1) return roundMs(sorted[0]!);
  const index = percentile * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return roundMs(sorted[lower]!);
  const weight = index - lower;
  return roundMs(sorted[lower]! * (1 - weight) + sorted[upper]! * weight);
}

/** Computes `count`, `minMs`, `p50Ms`, `p95Ms`, and `maxMs` over finite non-negative values. */
export function calculateLatencyMetricStats(
  values: readonly number[],
): CallConnectLatencyMetricStats {
  const valid = values.filter((value) => Number.isFinite(value) && value >= 0);
  if (valid.length === 0) {
    return {
      count: 0,
      minMs: null,
      p50Ms: null,
      p95Ms: null,
      maxMs: null,
    };
  }
  valid.sort((a, b) => a - b);
  return {
    count: valid.length,
    minMs: roundMs(valid[0]!),
    p50Ms: percentileSorted(valid, 0.5),
    p95Ms: percentileSorted(valid, 0.95),
    maxMs: roundMs(valid[valid.length - 1]!),
  };
}

/** Summarizes tap-to-audio connect latency samples, optionally for one surface. */
export function summarizeCallConnectLatency(
  samples: readonly CallConnectLatencySample[],
  surface?: CallConnectSurface,
): CallConnectLatencySummary {
  const filtered = surface ? samples.filter((sample) => sample.surface === surface) : samples;
  const collect = (key: CallConnectLatencyMetricKey) =>
    calculateLatencyMetricStats(filtered.flatMap((sample) => sample[key] ?? []));

  return {
    sampleCount: filtered.length,
    ...(surface ? { surface } : {}),
    tapToOfferReadyMs: collect("tapToOfferReadyMs"),
    offerToAnswerAppliedMs: collect("offerToAnswerAppliedMs"),
    answerToChannelOpenMs: collect("answerToChannelOpenMs"),
    channelToSessionStartedMs: collect("channelToSessionStartedMs"),
    tapToSessionStartedMs: collect("tapToSessionStartedMs"),
    tapToFirstAudioMs: collect("tapToFirstAudioMs"),
  };
}

/** Produces a per-surface latency rollup across all four client surfaces. */
export function summarizeCallConnectLatencyBySurface(
  samples: readonly CallConnectLatencySample[],
): Record<CallConnectSurface, CallConnectLatencySummary> {
  return {
    desktop: summarizeCallConnectLatency(samples, "desktop"),
    android: summarizeCallConnectLatency(samples, "android"),
    ios: summarizeCallConnectLatency(samples, "ios"),
    watch: summarizeCallConnectLatency(samples, "watch"),
  };
}
