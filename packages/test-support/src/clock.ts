import { afterEach, beforeEach, jest } from "bun:test";
import { setTimeout as realSleep } from "node:timers/promises";
import { roundTrip, until } from "./index.ts";
import { GIVE_UP_MS, giveUpAfter, time } from "./time.ts";

/**
 * Fakes the timers until the function it returns is called. Bun's own limit on a test does not run
 * meanwhile, so a test that hangs fails here.
 */
function fakeTimers(stop: () => void): () => void {
  jest.useFakeTimers({ now: Date.now() });
  const restore = () => {
    ended();
    jest.useRealTimers();
  };
  const ended = giveUpAfter(2 * GIVE_UP_MS, () => {
    stop();
    throw new Error("The test never ended");
  });
  return restore;
}

/** Runs what is already set off to its end. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** `broken` hears of a timer's callback that threw, which ends the clock. */
function startClock(broken?: (error: unknown) => void) {
  const held = new Set<Promise<unknown>>();
  let running = true;
  const stop = () => {
    running = false;
    restore();
  };
  const restore = fakeTimers(stop);
  void (async () => {
    for (;;) {
      await settle();
      if (!running) return;
      if (held.size === 0) jest.advanceTimersByTime(1);
    }
  })().catch((error) => {
    if (!broken) throw error;
    broken(error);
  });
  return {
    async hold<T>(work: Promise<T>): Promise<T> {
      held.add(work);
      try {
        return await work;
      } finally {
        held.delete(work);
      }
    },
    stop,
  };
}

/**
 * Puts every test of the file, or of the `describe` it is called in, on a clock of its own. The
 * clock moves on by a millisecond only when everything set off so far has run to its end, so the
 * speed of the machine cannot decide what comes first, and a test that sleeps does not really wait.
 *
 * It covers timers, `Bun.sleep`, `AbortSignal.timeout`, `Date` and `performance.now`. Work on other
 * threads does not stop it: sockets, files, processes and `crypto.subtle` take as many milliseconds
 * as the machine needs turns. Looking up `localhost` alone can take minutes, so use `127.0.0.1`.
 * `hold` stops the clock while one of those works. A test that is
 * mostly such work should use `stoppedClock`.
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
  const broken = Promise.withResolvers<never>();
  const clock = startClock(broken.reject);
  try {
    return await Promise.race([part(), broken.promise]);
  } finally {
    clock.stop();
  }
}

/** `pass` of a stopped clock. */
async function pass(ms: number, socket?: WebSocket): Promise<void> {
  if (socket) await roundTrip(socket);
  for (let passed = 0; passed < ms; passed++) {
    jest.advanceTimersByTime(1);
    await settle();
  }
  if (socket) await roundTrip(socket);
}

/**
 * Stops time until the test moves it on, for tests that use real sockets, files or processes:
 * however long those take, no deadline comes closer. What is due at once still runs, and `until`
 * and `arrival` still wait. Declare it with `using`: time runs again at the end of the block.
 */
export function stoppedClock() {
  time.stopped = true;
  const start = () => {
    time.stopped = false;
    restore();
  };
  const restore = fakeTimers(start);
  void (async () => {
    for (; time.stopped; await realSleep(0)) jest.advanceTimersByTime(0);
  })();
  return {
    /**
     * Lets `ms` go by, one millisecond at a time, with everything each one sets off. Messages sent
     * on `socket` before it arrive first, and what the time sets off arrives too.
     */
    pass,
    /** Waits as `until` does, and lets a millisecond go by between looks. */
    until: <T>(read: () => T, what?: string) =>
      until(async () => (await read()) || (await pass(1), undefined), what),
    /** Lets time go by until `work` settles, and returns its result. */
    async through<T>(work: Promise<T>): Promise<T> {
      let settled = false;
      const end = () => void (settled = true);
      work.then(end, end);
      await until(
        async () => settled || (await pass(1), settled),
        "work that takes time to settle",
      );
      return work;
    },
    /** The same for work that waits for seconds, where nobody looks at what happens meanwhile. */
    async over<T>(work: Promise<T>): Promise<T> {
      let settled = false;
      const end = () => void (settled = true);
      work.then(end, end);
      await until(
        async () => (settled || (jest.advanceTimersByTime(100), await settle()), settled),
        "work that waits for seconds to settle",
      );
      return work;
    },
    /** Lets hours go by a quarter of a minute at a time, where hardly anything is set off. */
    async skip(ms: number): Promise<void> {
      for (let left = ms; left > 0; left -= 15_000) {
        jest.advanceTimersByTime(Math.min(left, 15_000));
        await settle();
      }
    },
    [Symbol.dispose]: start,
  };
}
