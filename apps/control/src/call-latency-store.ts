import {
  CALL_CONNECT_SURFACES,
  callConnectLatencySampleSchema,
  summarizeCallConnectLatencyBySurface,
  type CallConnectLatencySample,
  type CallConnectSurface,
} from "@overseer/protocol";

const KEPT_PER_SURFACE = 200;

/** The latest connect times on each surface, from the tap to her first sound. Kept in memory. */
export class CallConnectLatencyStore {
  readonly #samples: Record<CallConnectSurface, CallConnectLatencySample[]> = {
    desktop: [],
    android: [],
    ios: [],
    watch: [],
  };

  record(sample: CallConnectLatencySample): CallConnectLatencySample {
    const parsed = callConnectLatencySampleSchema.parse(sample);
    const kept = this.#samples[parsed.surface];
    kept.push(parsed);
    if (kept.length > KEPT_PER_SURFACE) kept.shift();
    return parsed;
  }

  report(surface?: CallConnectSurface) {
    const samples = CALL_CONNECT_SURFACES.flatMap((key) => this.#samples[key]);
    return {
      sampleCount: surface ? this.#samples[surface].length : samples.length,
      bySurface: summarizeCallConnectLatencyBySurface(samples),
    };
  }
}
