/** The head is where it was sent, give or take what a motor settles beside its goal. */
const THERE_DEGREES = 2;
const STILL_DEGREES = 1;
/** A motor starts about 0.3 s after its order and then moves until it is there. */
const STUCK_MS = 600;
/** Further from the goal than this is no longer the motor settling. */
export const OFF_DEGREES = 5;

export interface HeadReach {
  low: number;
  high: number;
}

/**
 * Watches one axis for a head that stops on its way because something in the way holds it up. A
 * person's hand is something else: it takes the head back from where it already was, or holds it
 * against both directions.
 */
export function createHeadStop(start: number, known?: HeadReach) {
  /** How far the head can go to each side, as far as that is known. */
  const reach = { low: -Infinity, high: Infinity, ...known };
  let command = start;
  let angle = start;
  /** The angle the head has not left, and since when. */
  let still = { at: -Infinity, angle: start };
  let measuredAt = -Infinity;
  /** The turn it is on: which way, since when, and the furthest it got. */
  let turn = { side: 0, at: -Infinity, best: start };
  let news: { angle: number; side: number; byHand: boolean } | undefined;

  function update(now: number, before = angle) {
    const side = Math.sign(command - angle);
    if (Math.abs(command - angle) <= THERE_DEGREES) turn = { side, at: now, best: command };
    else if (side !== turn.side)
      turn = { side, at: now, best: side * Math.max(side * before, side * angle) };
    else turn.best = side * Math.max(side * turn.best, side * angle);
  }
  const off = () => Math.abs(command - angle) > OFF_DEGREES;
  const takenBack = () => turn.side * (turn.best - angle) > OFF_DEGREES;
  /** The head is short of its goal and nobody took it back from where it was. */
  const short = () => off() && !takenBack();

  return {
    reach,
    short,
    sent(now: number, to: number) {
      command = to;
      update(now);
    },
    measured(at: number, to: number) {
      if (at <= measuredAt) return;
      measuredAt = at;
      const before = angle;
      angle = to;
      if (Math.abs(angle - still.angle) >= STILL_DEGREES) still = { at, angle };
      update(at, before);
      if (!off() || at - Math.max(still.at, turn.at) < STUCK_MS) return;
      const { side } = turn;
      if (!takenBack()) reach[side > 0 ? "high" : "low"] = angle;
      news = { angle, side, byHand: takenBack() || reach.high - reach.low < OFF_DEGREES };
    },
    /** Where something newly held the head up, and on the way to which side. */
    stuck() {
      const found = news;
      news = undefined;
      return found;
    },
  };
}
