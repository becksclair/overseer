import { afterEach, beforeEach, jest } from "bun:test";

/** Runs what is already set off to its end. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

function startClock() {
  const held = new Set<Promise<unknown>>();
  let running = true;
  jest.useFakeTimers();
  void (async () => {
    for (;;) {
      await settle();
      if (!running) return;
      if (held.size === 0) jest.advanceTimersByTime(1);
    }
  })();
  return {
    async hold<T>(work: Promise<T>): Promise<T> {
      held.add(work);
      try {
        return await work;
      } finally {
        held.delete(work);
      }
    },
    stop() {
      running = false;
      jest.useRealTimers();
    },
  };
}

/**
 * Puts every test of the file, or of the `describe` it is called in, on a clock of its own. The
 * clock moves on by a millisecond only when everything set off so far has run to its end, so the
 * speed of the machine cannot decide what comes first, and a test that sleeps does not really wait.
 *
 * It covers timers, `Bun.sleep`, `AbortSignal.timeout`, `Date` and `performance.now`. Sockets,
 * files and other processes keep to real time. `hold` stops the clock while one of those works.
 */
export function ownClock() {
  let clock: ReturnType<typeof startClock>;
  beforeEach(() => {
    clock = startClock();
  });
  afterEach(() => clock.stop());
  return {
    /** No time passes until this work is done. */
    hold: <T>(work: Promise<T>): Promise<T> => clock.hold(work),
  };
}

/**
 * Runs one part of a test on a clock of its own, as `ownClock` does for a whole test. Timers that
 * are already set keep to real time, and those the part leaves behind never fire.
 */
export async function onOwnClock<T>(part: () => Promise<T>): Promise<T> {
  const clock = startClock();
  try {
    return await part();
  } finally {
    clock.stop();
  }
}
