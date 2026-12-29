/**
 * Time limits that stand still while a lab books a request.
 *
 * In the app a request leaves at once, and its time limit runs only for the provider. In a lab it
 * first waits for its place in the books, and a judge that waited there would count as a slow one.
 */

type Clock = { stop(): void; go(): void };

export function labTimeLimits(any: typeof AbortSignal.any = AbortSignal.any) {
  const clocks = new WeakMap<AbortSignal, readonly Clock[]>();

  /** Stands in for `AbortSignal.timeout`. */
  const timeout = (ms: number): AbortSignal => {
    const limit = new AbortController();
    let left = ms;
    let since = 0;
    let stops = 0;
    let timer: Timer | undefined;
    const run = () => {
      since = performance.now();
      timer = setTimeout(
        () => limit.abort(new DOMException("The operation timed out.", "TimeoutError")),
        Math.max(0, left),
      );
      timer.unref();
    };
    run();
    const clock: Clock = {
      stop() {
        if (stops++) return;
        clearTimeout(timer);
        left -= performance.now() - since;
      },
      go() {
        if (--stops || limit.signal.aborted) return;
        run();
      },
    };
    clocks.set(limit.signal, [clock]);
    return limit.signal;
  };

  return {
    timeout,
    /** Stands in for `AbortSignal.any`, and knows the limits behind the signal it gives. */
    any(signals: Iterable<AbortSignal>): AbortSignal {
      const given = [...signals];
      const signal = any.call(AbortSignal, given);
      clocks.set(
        signal,
        given.flatMap((one) => clocks.get(one) ?? []),
      );
      return signal;
    },
    /** Runs `book` while the limits behind `signal` stand still. */
    async stopped<T>(signal: AbortSignal | null | undefined, book: () => Promise<T>): Promise<T> {
      const behind = (signal && clocks.get(signal)) || [];
      for (const clock of behind) clock.stop();
      try {
        return await book();
      } finally {
        for (const clock of behind) clock.go();
      }
    },
  };
}
