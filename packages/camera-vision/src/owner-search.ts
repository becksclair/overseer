import { createHeadStop, OFF_DEGREES } from "./head-stop.ts";
import type { HeadAngles } from "./owner-follow.ts";

/** How far and how fast a search turns the head, in degrees and degrees a second. */
const PAN_LIMIT = 145;
const TILT_LIMIT = { low: -10, high: 35 };
const SPEED = 60;
const ACCELERATION = 300;
/** The picture is 51 by 40 degrees at 1x zoom. Neighbouring views overlap by more than a face. */
const PAN_STEP = 40;
const TILT_STEP = 25;
/** A sitting person's face is in a picture at about this height. */
const SITTING = { low: -10, high: 10 };
/**
 * The search turns back after this long, wherever it is, and lets go at the end. At 1x zoom a full
 * round takes 30 to 45 seconds. The rest is for the faces of other people on the way.
 */
const LOOKING_MS = 54_000;
const TOTAL_MS = 60_000;

/** The head is at rest once its reported angles have not changed for this long. */
const STILL_MS = 100;
const STILL_DEGREES = 1;
const ARRIVED_DEGREES = 2;
/** A motor can settle a little beside its goal. After this long that is good enough. */
const SETTLE_MS = 1_500;
/** Looks at an empty view before the head goes on. */
const EMPTY_LOOKS = 3;
const EMPTY_MS = 250;
/** Comparisons are half a second apart. A face has this long for the first match, */
const FACE_MS = 1_500;
/** and this long for the second. */
const MATCHED_MS = 2_500;
/** Reports closer together than this are about the same comparison. */
const SAME_MATCH_MS = 100;

const same = (a: HeadAngles, b: HeadAngles) =>
  Math.abs(a.pan - b.pan) < 5 && Math.abs(a.tilt - b.tilt) < 5;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** The nearest view first, but without swinging past everything already seen for every step. */
function route(views: number[], middle: number, from: number) {
  const left = [...views];
  const order: number[] = [];
  let here = from;
  while (left.length) {
    const cost = (pan: number) => Math.abs(pan - middle) * 1.01 + Math.abs(pan - here);
    left.sort((a, b) => cost(a) - cost(b));
    here = left.shift()!;
    order.push(here);
  }
  return order;
}

function plan(start: HeadAngles, last: HeadAngles | undefined, magnification: number) {
  const within = ({ pan, tilt }: HeadAngles) => ({
    pan: clamp(pan, -PAN_LIMIT, PAN_LIMIT),
    tilt: clamp(tilt, TILT_LIMIT.low, TILT_LIMIT.high),
  });
  const known = last && within(last);
  const { pan: middle, tilt } = within(known ?? start);
  const step = PAN_STEP / magnification;
  const across = [middle];
  for (const side of [-1, 1]) {
    let out = side * middle;
    while (out < PAN_LIMIT) {
      out += step;
      // The last step may be a little longer, which saves a stop at the end.
      if (out > PAN_LIMIT - step / 8) out = PAN_LIMIT;
      across.push(side * out);
    }
  }
  const views = known ? [known] : [];
  let here = middle;
  const low = clamp(tilt, SITTING.low, SITTING.high);
  for (let row = low; row <= TILT_LIMIT.high; row += TILT_STEP / magnification) {
    // The first row starts where they most likely are. The others start where the last one ended.
    const pans = route(across, row === low ? middle : here, here);
    views.push(...pans.map((pan) => ({ pan, tilt: row })));
    here = pans.at(-1)!;
  }
  // The view at the start has had its time already, and so has the last known place.
  return views.filter((view, i) => !same(view, start) && !(known && i > 0 && same(view, known)));
}

/**
 * Looks around once for the owner: turns, stops, looks, goes on, and turns back if nobody matched.
 * It only decides angles. Times are in milliseconds on one clock.
 */
export function createOwnerSearch(input: {
  start: HeadAngles;
  /** Where the owner was last found. */
  last?: HeadAngles;
  now: number;
  magnification: number;
}) {
  const { start, now: began } = input;
  let views = plan(start, input.last, input.magnification);
  const stops = { pan: createHeadStop(start.pan), tilt: createHeadStop(start.tilt) };
  const command = { ...start };
  const rate = { pan: 0, tilt: 0 };
  const measured: Partial<Record<keyof HeadAngles, { at: number; angle: number; since: number }>> =
    {};
  let goal = views.shift() ?? start;
  let home = goal === start;
  let steppedAt = began;
  /** The command has been at its goal since then. */
  let arrivedAt: number | undefined;
  let restingAt: number | undefined;
  let empty = 0;
  let faceSeen = false;
  let matchedAt: number | undefined;
  let done = false;
  /** Whether something held the head up on this turn, and on the one before. */
  let stuck = { now: false, before: false };
  let heldByHand = false;

  function next(to: HeadAngles | undefined) {
    home = !to;
    stuck = { now: false, before: stuck.now };
    goal = to ?? start;
    arrivedAt = restingAt = matchedAt = undefined;
    empty = 0;
    faceSeen = false;
  }

  /**
   * Something holds the head up. It looks around from there instead of pushing on, and the views
   * behind that place are out of reach for this round.
   */
  function stopAt(axis: keyof HeadAngles, angle: number) {
    const side = Math.sign(goal[axis] - angle);
    const reach = <T extends HeadAngles>(view: T) =>
      side * (view[axis] - angle) > 0 ? { ...view, [axis]: angle } : view;
    goal = reach(goal);
    command[axis] = angle;
    rate[axis] = 0;
    views = views
      .map(reach)
      .filter((view, i, all) => !same(view, goal) && !all.slice(0, i).some((v) => same(v, view)));
  }

  /** Since when both motors have been still where they were sent. */
  function rest(now: number) {
    if (arrivedAt === undefined) return undefined;
    let since = arrivedAt;
    for (const axis of ["pan", "tilt"] as const) {
      const seen = measured[axis];
      if (!seen || seen.at < arrivedAt || seen.at - seen.since < STILL_MS) return undefined;
      const off = Math.abs(seen.angle - command[axis]);
      if (off > (now - arrivedAt > SETTLE_MS ? OFF_DEGREES : ARRIVED_DEGREES)) return undefined;
      since = Math.max(since, seen.since);
    }
    return since;
  }

  return {
    measured(axis: keyof HeadAngles, at: number, angle: number) {
      const old = measured[axis];
      if (old && at <= old.at) return;
      stops[axis].measured(at, angle);
      const still = old && Math.abs(angle - old.angle) < STILL_DEGREES;
      // Slow creeping is movement too, so a resting angle stays the one it is compared with.
      measured[axis] = still ? { ...old, at } : { at, angle, since: at };
    },
    /** One picture was checked. `faces` says how many there were, whoever they are. */
    look(capturedAtMs: number, faces: number) {
      if (home || restingAt === undefined || capturedAtMs < restingAt) return;
      if (faces) faceSeen = true;
      else empty++;
      const spent = capturedAtMs - restingAt;
      const over = faceSeen
        ? spent > (matchedAt === undefined ? FACE_MS : MATCHED_MS)
        : empty >= EMPTY_LOOKS && spent >= EMPTY_MS;
      if (over) next(views.shift());
    },
    /** A strong match in a picture from then. One can be chance, so it takes two. */
    match(strongAtMs: number) {
      if (home || restingAt === undefined || strongAtMs < restingAt) return false;
      const again = matchedAt !== undefined && strongAtMs - matchedAt > SAME_MATCH_MS;
      matchedAt ??= strongAtMs;
      return again;
    },
    step(now: number): HeadAngles {
      if (now - began > TOTAL_MS) done = true;
      if (!home && now - began > LOOKING_MS) next(undefined);
      const seconds = clamp(now - steppedAt, 0, 50) / 1000;
      steppedAt = now;
      for (const axis of ["pan", "tilt"] as const) {
        const left = goal[axis] - command[axis];
        const wanted = Math.min(SPEED, Math.sqrt(2 * ACCELERATION * Math.abs(left)));
        rate[axis] = Math.min(wanted, rate[axis] + ACCELERATION * seconds);
        const moved = Math.min(Math.abs(left), rate[axis] * seconds);
        command[axis] += Math.sign(left) * moved;
        if (Math.abs(goal[axis] - command[axis]) < 0.05) {
          command[axis] = goal[axis];
          rate[axis] = 0;
        }
        const at = stops[axis].stuck(now, command[axis]);
        // The way back was free before, so there it is a person who holds the camera.
        if (!at || home) continue;
        // An obstacle leaves the other way free. A hand holds the head wherever it should go.
        if (stuck.before && !at.moved) heldByHand = true;
        stuck.now = true;
        stopAt(axis, at.angle);
      }
      if (command.pan === goal.pan && command.tilt === goal.tilt) arrivedAt ??= now;
      restingAt ??= rest(now);
      if (home && restingAt !== undefined) done = true;
      return { ...command };
    },
    /** The head is somewhere the search did not send it. */
    unexpected(now: number) {
      if (heldByHand) return true;
      if (arrivedAt === undefined || now - arrivedAt < SETTLE_MS) return false;
      return (["pan", "tilt"] as const).some((axis) => {
        const seen = measured[axis];
        return (
          seen !== undefined &&
          now - seen.at < 200 &&
          (home || !stops[axis].short(command[axis])) &&
          Math.abs(seen.angle - command[axis]) > OFF_DEGREES
        );
      });
    },
    /** The round is over and the head is back, or its time is up. */
    done: () => done,
  };
}
