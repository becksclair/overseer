/**
 * A machine twenty times slower: `bun run test:slow -- <files>`.
 *
 * Loaded after `test-preload.ts`, it cuts every timer, sleep and `AbortSignal.timeout` on the real
 * clock to a twentieth, while the work in between takes as long as before. A test that sleeps for as
 * long as some work usually takes, or gives it a tight limit, then fails here every time. Tests on a
 * clock of their own notice nothing. CI runs the tests that a pull request changes this way.
 */
import { jest } from "bun:test";
import { LIMIT_MS } from "../packages/test-support/src/time.ts";

const TIMES_SLOWER = 20;
const real = {
  setTimeout: globalThis.setTimeout,
  setInterval: globalThis.setInterval,
  sleep: Bun.sleep,
  timeout: AbortSignal.timeout,
  now: performance.now.bind(performance),
};
const onRealClock = () => !(jest as unknown as { isFakeTimers(): boolean }).isFakeTimers();
/** A cut wait still lasts into another millisecond: some tests sleep only to get a later time. */
const NEXT_MS = 2;
const slower = (ms: number) =>
  onRealClock() ? Math.max(ms / TIMES_SLOWER, Math.min(ms, NEXT_MS)) : ms;
/** `test-preload.ts` already makes the longer ones never run out. */
const cut = (ms: number) => (ms < LIMIT_MS ? slower(ms) : ms);

globalThis.setTimeout = Object.assign(
  ((run: () => void, ms = 0, ...rest: []) =>
    real.setTimeout(run, cut(ms), ...rest)) as typeof setTimeout,
  real.setTimeout,
);
globalThis.setInterval = ((run: () => void, ms = 0, ...rest: []) =>
  real.setInterval(run, cut(ms), ...rest)) as typeof setInterval;
Bun.sleep = (until) => real.sleep(typeof until === "number" ? slower(until) : until);
AbortSignal.timeout = (ms) => real.timeout.call(AbortSignal, Math.ceil(cut(ms)));
const start = real.now();
performance.now = () => (onRealClock() ? start + (real.now() - start) * TIMES_SLOWER : real.now());
