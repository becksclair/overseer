/**
 * Where a head is along one axis and how fast it goes, in degrees and degrees per second. `spread`
 * is how unsure that is: the variance of the place, of the speed, and what the two share.
 */
export interface HeadMotion {
  at: number;
  angle: number;
  speed: number;
  spread: { place: number; shared: number; speed: number };
}

/** How far off one look at a face usually is, in degrees. */
const LOOK_ERROR = 0.35;
/** How hard people usually speed up and slow down, in degrees per second per second. */
const USUAL_ACCELERATION = 60;
/** People stop. Without news, this is how long a speed takes to fade to about a third. */
const FADE_MS = 2000;
/** A look this many times further off than expected is a sudden move, so the speed may change fast. */
const SURPRISE = 3;
const MAX_SPEED = 90;
/** The first speed is unknown. */
const FIRST_SPEED_ERROR = 10;

/** The seconds of travel at the current speed that fit in this time, while that speed fades. */
const travelSeconds = (ms: number) => (FADE_MS / 1000) * (1 - Math.exp(-ms / FADE_MS));

export const speedAfter = (speed: number, ms: number) => speed * Math.exp(-ms / FADE_MS);
export const travelAfter = (speed: number, ms: number) => speed * travelSeconds(ms);

export const firstLook = (at: number, angle: number): HeadMotion => ({
  at,
  angle,
  speed: 0,
  spread: { place: LOOK_ERROR ** 2, shared: 0, speed: FIRST_SPEED_ERROR ** 2 },
});

/** A Kalman filter: it moves the last estimate on and corrects it by how much each look can be trusted. */
export function nextLook(last: HeadMotion, at: number, angle: number): HeadMotion {
  const elapsed = at - last.at;
  const seconds = elapsed / 1000;
  const travel = travelSeconds(elapsed);
  const kept = speedAfter(1, elapsed);
  const expected = last.angle + travel * last.speed;
  const error = angle - expected;

  const { spread } = last;
  const spreadAfter = (acceleration: number) => ({
    place:
      spread.place +
      2 * travel * spread.shared +
      travel ** 2 * spread.speed +
      (acceleration * seconds ** 2) ** 2 / 4,
    shared: kept * (spread.shared + travel * spread.speed) + (acceleration ** 2 * seconds ** 3) / 2,
    speed: kept ** 2 * spread.speed + (acceleration * seconds) ** 2,
  });
  let ahead = spreadAfter(USUAL_ACCELERATION);
  if (Math.abs(error) > SURPRISE * Math.sqrt(ahead.place + LOOK_ERROR ** 2))
    ahead = spreadAfter(SURPRISE * USUAL_ACCELERATION);

  const total = ahead.place + LOOK_ERROR ** 2;
  const trust = ahead.place / total;
  const speedTrust = ahead.shared / total;
  const speed = kept * last.speed + speedTrust * error;
  return {
    at,
    angle: expected + trust * error,
    speed: Math.min(MAX_SPEED, Math.max(-MAX_SPEED, speed)),
    spread: {
      place: ahead.place * (1 - trust),
      shared: ahead.shared * (1 - trust),
      speed: ahead.speed - speedTrust * ahead.shared,
    },
  };
}
