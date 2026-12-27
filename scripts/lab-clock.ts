/**
 * Puts a process on another date, for a scene that plays on a given day. Preloaded into the lab's
 * daemon, and called in the lab itself so that both sign and check webhooks by the same clock. Only
 * `Date` moves: timers and `performance.now()` keep measuring real durations.
 */
const RealDate = Date;

/** The time it is, also where this process has been put on another date. */
export const realNow = () => RealDate.now();

export function shiftClock(offsetMs: number) {
  const now = () => RealDate.now() + offsetMs;
  class ShiftedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length) super(...(args as [number]));
      else super(now());
    }
    static override now = now;
  }
  globalThis.Date = ShiftedDate as DateConstructor;
}

const offset = Number(process.env.OVERSEER_LAB_CLOCK_OFFSET_MS);
if (offset) shiftClock(offset);
