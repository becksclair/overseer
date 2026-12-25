import { setTimeout as realSleep } from "node:timers/promises";

/** Set by `stoppedClock`, so that a wait for real work knows no time passes on its own. */
export const time = { stopped: false };

/**
 * How long a test waits for something that must happen before it calls it lost. It only ends a run
 * that would hang, so it is far beyond what the slowest machine needs. It is no claim about speed.
 */
export const GIVE_UP_MS = 120_000;

/**
 * Overseer gives a service, a script or a person a second or more to answer. No test sits such a
 * limit out in real time: one about a limit moves a clock of its own. In any other test it can only
 * run out because the machine is slow, so on the real clock it never does. A test that such a limit
 * does not apply must therefore stop the clock too, or it checks nothing.
 */
export const LIMIT_MS = 1_000;
/** The longest a timer can wait. */
export const NEVER_MS = 2 ** 31 - 1;

/**
 * Runs `lost` once the time is up, unless the function it returns is called first. It is always real
 * time, whatever a test does to its own.
 */
export function giveUpAfter(ms: number, lost: () => void): () => void {
  const over = new AbortController();
  void realSleep(ms, undefined, { signal: over.signal, ref: false }).then(lost, () => {});
  return () => over.abort();
}
