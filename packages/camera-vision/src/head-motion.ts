/**
 * Where a head is along one axis and how fast it goes, in degrees and degrees per second. `spread`
 * is how unsure that is: the variance of the place, of the speed, and what the two share.
 */
export interface HeadMotion {
  at: number;
  angle: number;
  speed: number;
  /** How fast the speed changes, smoothed. */
  change: number;
  spread: { place: number; shared: number; speed: number };
}

/** How far off one look at a face usually is, in degrees. */
const LOOK_ERROR = 0.35;
/** How hard people usually speed up and slow down, in degrees per second per second. */
const USUAL_ACCELERATION = 60;
/** People stop. Without news, this is how long a speed takes to fade to about a third. */
const FADE_MS = 2000;
/** A look this many times further off than expected is a sudden move. */
const SURPRISE = 3;
/** A sudden move changes the speed this many times harder than usual. */
const SUDDEN = 5;
const MAX_SPEED = 90;
/** The first speed is unknown. */
const FIRST_SPEED_ERROR = 10;
const CHANGE_MS = 60;
/** Every step someone takes changes their speed a little. Only more than this is braking, */
const GAIT = 10;
/** and nobody is expected to brake for longer than this. */
const BRAKING_MS = 400;

/** The seconds of travel at the current speed that fit in this time, while that speed fades. */
const travelSeconds = (ms: number) => (FADE_MS / 1000) * (1 - Math.exp(-ms / FADE_MS));

const speedShare = (ms: number) => Math.exp(-ms / FADE_MS);

/**
 * How far someone gets in this time, and their speed by then. Who brakes gets less far, or a camera
 * that looks ahead would still go the old way when they turn around. They never go back by this.
 */
export function onward({ speed, change }: HeadMotion, ms: number) {
  const direction = Math.sign(speed);
  const braking = Math.max(0, -change * direction - GAIT);
  const seconds = Math.min(ms, BRAKING_MS) / 1000;
  const size = Math.abs(speed);
  return {
    travel: direction * Math.max(0, size * travelSeconds(ms) - (braking * seconds ** 2) / 2),
    speed: direction * Math.max(0, size * speedShare(ms) - braking * seconds),
  };
}

export const firstLook = (at: number, angle: number): HeadMotion => ({
  at,
  angle,
  speed: 0,
  change: 0,
  spread: { place: LOOK_ERROR ** 2, shared: 0, speed: FIRST_SPEED_ERROR ** 2 },
});

/** A Kalman filter: it moves the last estimate on and corrects it by how much each look can be trusted. */
export function nextLook(last: HeadMotion, at: number, angle: number): HeadMotion {
  const elapsed = at - last.at;
  const seconds = elapsed / 1000;
  const travel = travelSeconds(elapsed);
  const kept = speedShare(elapsed);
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
    ahead = spreadAfter(SUDDEN * USUAL_ACCELERATION);

  const total = ahead.place + LOOK_ERROR ** 2;
  const trust = ahead.place / total;
  const speedTrust = ahead.shared / total;
  const measured = kept * last.speed + speedTrust * error;
  const speed = Math.min(MAX_SPEED, Math.max(-MAX_SPEED, measured));
  const newer = 1 - Math.exp(-elapsed / CHANGE_MS);
  return {
    at,
    angle: expected + trust * error,
    speed,
    change: last.change + newer * ((speed - last.speed) / seconds - last.change),
    spread: {
      place: ahead.place * (1 - trust),
      shared: ahead.shared * (1 - trust),
      speed: ahead.speed - speedTrust * ahead.shared,
    },
  };
}
