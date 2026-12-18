export type AnalysisModeSwapDirection = "enter" | "exit";

export type AnalysisModeSwapRequest = {
  mode: AnalysisModeSwapDirection;
  generation: number;
};

export type AnalysisModeSwapContext = {
  mode: AnalysisModeSwapDirection;
  generation: number;
  signal: AbortSignal;
  /** True only while this exact swap is still the latest requested swap for the active call. */
  isCurrent: () => boolean;
};

export type AnalysisModeSwapQueueOptions = {
  perform: (ctx: AnalysisModeSwapContext) => Promise<void>;
  onError?: (error: unknown, request: AnalysisModeSwapRequest) => void;
};

export type AnalysisModeSwapQueue = {
  /** Enqueue a monotonic Analysis Mode WebRTC swap; supersedes any older in-flight swap. */
  schedule: (mode: AnalysisModeSwapDirection, generation: number) => void;
  /** Cancel any in-flight or queued swap and reset generation tracking for a new call. */
  reset: () => void;
  /** True while a swap is actively executing or queued to run. */
  isSwapping: () => boolean;
  /** Resolves once any currently running/pending swap finishes draining (for tests & teardown). */
  idle: () => Promise<void>;
};

/**
 * Coalescing, generation-fenced serializer for Analysis Mode WebRTC hot-swaps.
 * Guarantees at most one swap executes at a time, aborts superseded swaps immediately,
 * and never installs a stale peer after a newer toggle or call teardown.
 */
export function createAnalysisModeSwapQueue(
  options: AnalysisModeSwapQueueOptions,
): AnalysisModeSwapQueue {
  let callToken = 0;
  let lastSeenGeneration = 0;
  let pending: AnalysisModeSwapRequest | undefined;
  let activeController: AbortController | undefined;
  let activeGeneration = 0;
  let draining: Promise<void> | undefined;

  const drain = async (token: number): Promise<void> => {
    for (;;) {
      if (token !== callToken || !pending) return;
      const request = pending;
      pending = undefined;
      const controller = new AbortController();
      activeController = controller;
      activeGeneration = request.generation;
      const isCurrent = () =>
        token === callToken &&
        !controller.signal.aborted &&
        pending === undefined &&
        activeGeneration === request.generation;
      try {
        await options.perform({
          mode: request.mode,
          generation: request.generation,
          signal: controller.signal,
          isCurrent,
        });
      } catch (error) {
        if (token === callToken && !controller.signal.aborted && pending === undefined) {
          options.onError?.(error, request);
        }
      } finally {
        if (activeController === controller) {
          activeController = undefined;
          activeGeneration = 0;
        }
      }
    }
  };

  const startDrain = () => {
    if (draining || !pending) return;
    const token = callToken;
    draining = drain(token).finally(() => {
      draining = undefined;
      if (pending) startDrain();
    });
  };

  return {
    schedule(mode, generation) {
      if (!Number.isInteger(generation) || generation < 1) return;
      if (generation <= lastSeenGeneration) return;
      lastSeenGeneration = generation;
      pending = { mode, generation };
      activeController?.abort();
      startDrain();
    },
    reset() {
      callToken += 1;
      lastSeenGeneration = 0;
      pending = undefined;
      activeGeneration = 0;
      activeController?.abort();
      activeController = undefined;
    },
    isSwapping() {
      return activeController !== undefined || pending !== undefined;
    },
    async idle() {
      for (;;) {
        const current = draining;
        if (!current) return;
        await current;
      }
    },
  };
}
