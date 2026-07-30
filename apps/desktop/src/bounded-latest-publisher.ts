export interface BoundedLatestPublisher<T> {
  request(value: T): Promise<void>;
  reset(): number;
}

export function createBoundedLatestPublisher<T>(options: {
  intervalMs: number;
  now: () => number;
  setTimer: (callback: () => void, delay: number) => number;
  clearTimer: (timer: number) => void;
  deliver: (value: T, epoch: number) => Promise<void>;
  onScheduledError: (error: unknown) => void;
}): BoundedLatestPublisher<T> {
  let inFlight = false;
  let lastDeliveryAt = Number.NEGATIVE_INFINITY;
  let latest: T | undefined;
  let queued = false;
  let timer: number | undefined;
  let epoch = 0;

  function schedule(): void {
    if (inFlight || timer !== undefined || !queued) return;
    const delay = Math.max(0, options.intervalMs - (options.now() - lastDeliveryAt));
    timer = options.setTimer(() => {
      timer = undefined;
      void flush().catch(options.onScheduledError);
    }, delay);
  }

  async function flush(): Promise<void> {
    if (inFlight || !queued) return;
    const delay = options.intervalMs - (options.now() - lastDeliveryAt);
    if (delay > 0) {
      schedule();
      return;
    }
    const value = latest as T;
    const deliveryEpoch = epoch;
    queued = false;
    inFlight = true;
    lastDeliveryAt = options.now();
    try {
      await options.deliver(value, deliveryEpoch);
    } finally {
      inFlight = false;
      if (queued) schedule();
    }
  }

  return {
    request(value) {
      latest = value;
      queued = true;
      return flush();
    },
    reset() {
      epoch += 1;
      queued = false;
      latest = undefined;
      lastDeliveryAt = Number.NEGATIVE_INFINITY;
      if (timer !== undefined) options.clearTimer(timer);
      timer = undefined;
      return epoch;
    },
  };
}
