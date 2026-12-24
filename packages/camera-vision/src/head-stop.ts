/** The head is where it was sent, give or take what a motor settles beside its goal. */
const THERE_DEGREES = 2;
const STILL_DEGREES = 1;
/** A motor starts about 0.3 s after its order and then moves until it is there. */
const STUCK_MS = 600;
/** Reported angles older than this say nothing about now. */
const FRESH_MS = 200;
/** Further from the goal than this is no longer the motor settling. */
export const OFF_DEGREES = 5;

/**
 * Watches one axis for a head that stops on its way because a cable or a wall holds it up. That is
 * not a person who turns the camera: their hand takes it away from where it was sent.
 */
export function createHeadStop(start: number) {
  let seen: { at: number; angle: number; since: number; still: number } | undefined;
  /** Where the head last was with its order, and when. */
  let left = { at: -Infinity, angle: start };

  /** The head is short of `command`, somewhere on the way there. */
  const short = (command: number) => {
    if (!seen || Math.abs(command - seen.angle) <= OFF_DEGREES) return false;
    return Math.sign(command - seen.angle) * (seen.angle - left.angle) >= -THERE_DEGREES;
  };

  return {
    measured(at: number, angle: number) {
      if (seen && at <= seen.at) return;
      const still = seen && Math.abs(angle - seen.still) < STILL_DEGREES;
      seen = still ? { ...seen!, at, angle } : { at, angle, since: at, still: angle };
    },
    /** Where the head is held up and whether it got anywhere. Nothing while it moves or is there. */
    stuck(now: number, command: number) {
      if (!seen || Math.abs(command - seen.angle) <= THERE_DEGREES)
        left = { at: now, angle: seen?.angle ?? left.angle };
      if (!seen || now - seen.at > FRESH_MS || !short(command)) return undefined;
      if (seen.at - Math.max(seen.since, left.at) < STUCK_MS) return undefined;
      return { angle: seen.angle, moved: Math.abs(seen.angle - left.angle) > THERE_DEGREES };
    },
    short,
  };
}
