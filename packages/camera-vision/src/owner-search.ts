import { createHeadStop, type HeadReach, OFF_DEGREES } from "./head-stop.ts";
import { type HeadAngles, headTowards } from "./owner-follow.ts";
import type { OwnerFaceBox } from "./owner-identity.ts";

/** How far and how fast a search turns the head, in degrees and degrees a second. */
const PAN_LIMIT = 145;
const TILT_LIMIT = { low: -10, high: 35 };
const SPEED = 60;
const ACCELERATION = 300;
/** While it only passes a view, the next one takes over this far before it, without braking. */
const CORNER = SPEED ** 2 / 2 / ACCELERATION;
/** The head itself comes this close to a view before it turns back from it. */
const TURN = { pan: 10, tilt: 6 };
/** A real head never went over 75 degrees a second for this long. Faster than this a hand turns it. */
const BY_HAND = { ms: 100, speed: 100 };
/** The picture is 51 by 40 degrees at 1x zoom. Neighbouring views overlap by more than a face. */
const PICTURE_TILT = 40;
const PAN_STEP = 40;
const TILT_STEP = 28;
/** The lowest view ends here, and the highest one there. */
const FACES = { low: -25, high: 40 };
/** This far to each side of the middle it looks up and down before it goes on. */
const FRONT = 45;
/**
 * The search turns back after this long, wherever it is, and lets go at the end. At 1x zoom it passes
 * the whole room in about 25 seconds. The rest is for a second look with stops.
 */
const LOOKING_MS = 54_000;
const TOTAL_MS = 60_000;
/** Somebody who just left the picture is not far. After this long it waits where they sat. */
const AGAIN_LOOKING_MS = 10_000;
const AGAIN_TOTAL_MS = 14_000;
/** How far it looks on in the direction they left. */
const ONWARD = { pan: 25, tilt: 15 };
const FACE_TILT = { low: -30, high: 35 };
/** How far to each side of their place it looks. */
const BESIDE = 55;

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
/**
 * The top or bottom edge cuts off a face that reaches it, and then it hardly matches. The box of a
 * real one can end a pixel or two before the edge.
 */
const EDGE = 0.005;
/** Someone's whole face is in a view that is turned at most this far away from them. */
const NEAR = { pan: 15, tilt: 10 };
/** Up to here a view still shows it whole, at its side, and up to there a part of it. */
const IN_VIEW = { pan: 22, tilt: 15 };
const PARTLY = { pan: 22, tilt: 19 };
/** A smaller turn than this does not show more of a face that is cut off. */
const CORRECTION = { pan: 0.2, tilt: 0.2 };

const same = (a: HeadAngles, b: HeadAngles, magnification = 1) =>
  Math.max(Math.abs(a.pan - b.pan), Math.abs(a.tilt - b.tilt)) * magnification < 5;
/** Without the views that look at the same as one before them or one in `seen`. */
function distinct(views: HeadAngles[], seen: HeadAngles[] = [], magnification = 1) {
  const kept: HeadAngles[] = [];
  for (const view of views)
    if (![...seen, ...kept].some((v) => same(v, view, magnification))) kept.push(view);
  return kept;
}
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/**
 * The largest face that the top or bottom edge cuts off. The next view to the side shows a face at
 * the side whole, but the views above come much later.
 */
export function cutOffFace(boxes: readonly OwnerFaceBox[]) {
  return boxes
    .filter(({ yMin, yMax }) => yMin < EDGE || yMax > 1 - EDGE)
    .toSorted((a, b) => b.yMax - b.yMin - (a.yMax - a.yMin))[0];
}

/** About how long the head takes from one place to another, with coming to rest. */
function travelMs(from: HeadAngles, to: HeadAngles) {
  const degrees = Math.max(Math.abs(to.pan - from.pan), Math.abs(to.tilt - from.tilt));
  return (degrees / SPEED) * 1000 + 900;
}

/** The nearest view first, but without swinging past everything already seen for every step. */
function route(views: HeadAngles[], middle: number, from: HeadAngles) {
  const left = [...views];
  const order: HeadAngles[] = [];
  let here = from;
  while (left.length) {
    const cost = (view: HeadAngles) =>
      Math.abs(view.pan - middle) * 1.01 +
      Math.max(Math.abs(view.pan - here.pan), Math.abs(view.tilt - here.tilt));
    left.sort((a, b) => cost(a) - cost(b));
    here = left.shift()!;
    order.push(here);
  }
  return order;
}

/** `looked` is a view that had its time already. */
function plan(looked: HeadAngles | undefined, last: HeadAngles | undefined, magnification: number) {
  const within = ({ pan, tilt }: HeadAngles) => ({
    pan: clamp(pan, -PAN_LIMIT, PAN_LIMIT),
    tilt: clamp(tilt, TILT_LIMIT.low, TILT_LIMIT.high),
  });
  const known = last && within(last);
  // Without a place to begin with, people are in front of the camera, wherever it looks now.
  const middle = known?.pan ?? 0;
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
  const half = PICTURE_TILT / 2 / magnification;
  const low = Math.max(TILT_LIMIT.low, FACES.low + half);
  const high = Math.min(TILT_LIMIT.high, FACES.high - half);
  const steps = Math.max(1, Math.ceil(((high - low) * magnification) / TILT_STEP));
  const rows = Array.from({ length: steps + 1 }, (_, i) => low + ((high - low) * i) / steps);
  const front = across.filter((pan) => Math.abs(pan - middle) <= FRONT);
  const aside = across.filter((pan) => !front.includes(pan));
  let here = known ?? { pan: middle, tilt: 0 };
  // In front of them it looks up and down first. Around the room, sitting people come first.
  const views = [
    front.flatMap((pan) => rows.map((tilt) => ({ pan, tilt }))),
    ...rows
      .toSorted((a, b) => Math.abs(a) - Math.abs(b))
      .map((tilt) => aside.map((pan) => ({ pan, tilt }))),
  ].flatMap((part) => {
    const order = route(part, middle, here);
    here = order.at(-1) ?? here;
    return order;
  });
  return distinct(known ? [known, ...views] : views, looked && [looked], magnification);
}

/** Where they were going, where they sat, and both sides of that. */
function planAgain(
  start: HeadAngles,
  { seat, left }: Again,
  magnification: number,
  reach: Record<keyof HeadAngles, HeadReach>,
) {
  const step = PAN_STEP / magnification;
  const onward = {
    pan: start.pan + (left.pan * ONWARD.pan) / magnification,
    tilt: clamp(
      start.tilt + (left.tilt * ONWARD.tilt) / magnification,
      Math.min(FACE_TILT.low, start.tilt),
      Math.max(FACE_TILT.high, start.tilt),
    ),
  };
  // Of the two sides, the one they left to comes first.
  const side = Math.sign(start.pan - seat.pan) || left.pan || 1;
  const beside: HeadAngles[] = [];
  for (const way of [side, -side])
    // One view at 1x zoom. A narrower picture takes more to cover the same width.
    for (let out = step; out - step / 2 < BESIDE; out += step)
      beside.push({ pan: seat.pan + way * out, tilt: seat.tilt });
  return distinct(
    [onward, seat, ...beside]
      .map(({ pan, tilt }) => ({
        pan: clamp(clamp(pan, -PAN_LIMIT, PAN_LIMIT), reach.pan.low, reach.pan.high),
        tilt: clamp(tilt, reach.tilt.low, reach.tilt.high),
      }))
      // They may be back in their seat by now, also when the round began close to it.
      .filter((view, i) => i === 1 || !same(view, start)),
  );
}

export interface Again {
  /** Where the head rested while they sat still. The round ends there. */
  seat: HeadAngles;
  /** Which way they left the picture, by the sign of each angle. */
  left: HeadAngles;
}

/**
 * Looks around for the owner: passes everything, stops where a face is, then looks at every view
 * once more with a stop, and turns back if nobody matched.
 * It only decides angles. Times are in milliseconds on one clock.
 */
export function createOwnerSearch(input: {
  start: HeadAngles;
  /** Where the owner was last found. */
  last?: HeadAngles;
  now: number;
  magnification: number;
  /** They were followed until a moment ago, so a short round near their place is enough. */
  again?: Again;
  /** How far the head can go, as far as is known. */
  reach?: Record<keyof HeadAngles, HeadReach>;
  /** The faces at the start. They had time to match there. */
  faces?: readonly OwnerFaceBox[];
}) {
  const { start, now: began, again, magnification } = input;
  const stops = {
    pan: createHeadStop(start.pan, input.reach?.pan),
    tilt: createHeadStop(start.tilt, input.reach?.tilt),
  };
  let views = again
    ? planAgain(start, again, magnification, {
        pan: stops.pan.reach,
        tilt: stops.tilt.reach,
      })
    : plan(input.faces?.length ? start : undefined, input.last, magnification);
  /** Where the round ends. */
  const end = again?.seat ?? start;
  const lookingMs = again ? AGAIN_LOOKING_MS : LOOKING_MS;
  const totalMs = again ? AGAIN_TOTAL_MS : TOTAL_MS;
  const command = { ...start };
  const rate = { pan: 0, tilt: 0 };
  /** The latest angle, and since when the head has not left the one it is `still` at. */
  const measured: Partial<
    Record<keyof HeadAngles, { at: number; angle: number; still: number; since: number }>
  > = {};
  /** The latest angles, to know where the head was when a picture was taken. */
  const trail: Record<keyof HeadAngles, { at: number; angle: number }[]> = { pan: [], tilt: [] };
  /** How far the head has been to each side in this round. */
  const been = {
    pan: { low: start.pan, high: start.pan },
    tilt: { low: start.tilt, high: start.tilt },
  };
  /** Where somebody matched on the way, and when the last time was. */
  const passed: HeadAngles[] = [];
  let passedAt = -Infinity;
  /** It is on its way back to such a place. */
  let turnedBack = false;
  /** It looks this long. A match in the last moments gets a proper look before the way home. */
  let untilMs = lookingMs;
  const shows = (view: HeadAngles, place: HeadAngles, most = NEAR) =>
    Math.abs(view.pan - place.pan) * magnification < most.pan &&
    Math.abs(view.tilt - place.tilt) * magnification < most.tilt;
  /** Every place where it may stop to look at a face that has not matched. */
  let grid = views;
  /** The views it still passes without a stop, because a turning camera sees a face as well. */
  let sweep = again ? [] : [...views];
  let sweeping = false;
  /** Pictures with faces from the way, until it is known where the head was then. */
  let glimpses: { capturedAtMs: number; faces: readonly OwnerFaceBox[] }[] = [];
  let goal = start;
  let home = false;
  const visited: HeadAngles[] = [];
  let steppedAt = began;
  /** The command has been at its goal since then. */
  let arrivedAt: number | undefined;
  let restingAt: number | undefined;
  let empty = 0;
  let faceSeen = false;
  let matchedAt: number | undefined;
  let done = false;
  let heldByHand = false;
  const cutAtStart = cutOffFace(input.faces ?? []);
  if (cutAtStart) goal = towards(start, cutAtStart);
  if (same(goal, start)) goOn();

  function towards(head: HeadAngles, box: OwnerFaceBox): HeadAngles {
    const { pan, tilt } = headTowards(head, box, magnification);
    const { low, high } = again ? FACE_TILT : TILT_LIMIT;
    const { reach: across } = stops.pan;
    const { reach: up } = stops.tilt;
    return {
      pan: clamp(clamp(pan, -PAN_LIMIT, PAN_LIMIT), across.low, across.high),
      tilt: clamp(clamp(tilt, Math.min(low, head.tilt), high), up.low, up.high),
    };
  }

  /** Until when it looks at a place where somebody matches. Undefined if it is too late for that. */
  function untilLooked(fromMs: number, place: HeadAngles) {
    const looked = fromMs + (again ? FACE_MS / 2 : FACE_MS);
    if (looked <= lookingMs) return lookingMs;
    return looked + travelMs(place, end) <= totalMs ? looked : undefined;
  }

  /** Before the first report the head has not moved yet. */
  function headAt(at: number): HeadAngles {
    const angle = (axis: keyof HeadAngles) => {
      const after = trail[axis].findIndex((report) => report.at > at);
      const [from, to] = [trail[axis].at(after < 0 ? -1 : after - 1), trail[axis][after]];
      if (!from || after === 0) return start[axis];
      if (!to) return from.angle;
      return from.angle + ((to.angle - from.angle) * (at - from.at)) / (to.at - from.at);
    };
    return { pan: angle("pan"), tilt: angle("tilt") };
  }

  /** The next view to pass, or to look at once it has passed them all. */
  function goOn() {
    // Where it stopped for a face, that face had its time.
    sweep = distinct(sweep, visited, magnification);
    const passes = sweep.length > 0;
    if (!passes && !again) {
      // With stops, all heights in one direction come together, so it crosses the room only once.
      const middle = clamp(input.last?.pan ?? 0, -PAN_LIMIT, PAN_LIMIT);
      views = route(distinct(views, visited, magnification), middle, goal);
    }
    turn(passes ? sweep.shift() : views.shift());
    sweeping = passes;
  }

  /** The view it was going to pass has been in the picture, so the next one can take over. */
  function gotThere() {
    const [next] = sweep;
    // It stops at the last one, because the pictures from there arrive a little later.
    if (!next) return false;
    return (["pan", "tilt"] as const).every((axis) => {
      if (Math.abs(goal[axis] - command[axis]) > CORNER) return false;
      // The head is behind its orders. Before it turns off or back it has to get there itself.
      const left = goal[axis] - (measured[axis]?.angle ?? start[axis]);
      const onward = Math.sign(left) * (next[axis] - goal[axis]);
      const near = onward < 0 ? TURN[axis] : 2 * TURN[axis];
      return onward > 0 || Math.abs(left) * magnification < near;
    });
  }

  /** A stop on the way. The view it was going to comes after that. */
  function interrupt(place: HeadAngles) {
    if (!home) (sweeping ? sweep : views).unshift(goal);
    rate.pan = rate.tilt = 0;
    turn(place);
    turnedBack = true;
  }

  /** Someone it passes gets a stop at the view that shows them best, once. */
  function stopFor(place: HeadAngles) {
    const looked = input.faces?.length ? [start, ...visited] : visited;
    if (looked.some((view) => shows(view, place, IN_VIEW))) return false;
    const away = (view: HeadAngles) =>
      Math.max(
        Math.abs(view.pan - place.pan) / IN_VIEW.pan,
        Math.abs(view.tilt - place.tilt) / IN_VIEW.tilt,
      );
    const view = grid.toSorted((a, b) => away(a) - away(b))[0];
    if (
      !view ||
      !shows(view, place, PARTLY) ||
      visited.some((old) => same(old, view, magnification))
    )
      return false;
    interrupt(view);
    return true;
  }

  function turn(to: HeadAngles | undefined) {
    home = !to;
    sweeping = false;
    goal = to ?? end;
    arrivedAt = restingAt = matchedAt = undefined;
    empty = 0;
    faceSeen = turnedBack = false;
    untilMs = lookingMs;
  }

  /**
   * Something holds the head up. It looks around from there instead of pushing on, and the views
   * behind that place are out of reach for this round.
   */
  function stopAt(axis: keyof HeadAngles, angle: number, side: number) {
    const reach = <T extends HeadAngles>(view: T) =>
      side * (view[axis] - angle) > 0 ? { ...view, [axis]: angle } : view;
    goal = reach(goal);
    command[axis] = angle;
    rate[axis] = 0;
    grid = grid.map(reach);
    sweep = distinct(sweep.map(reach), [goal], magnification);
    views = distinct(views.map(reach), [goal, ...visited], magnification);
  }

  /** Since when both motors have been still where they were sent. */
  function rest(now: number) {
    if (arrivedAt === undefined) return undefined;
    let since = arrivedAt;
    for (const axis of ["pan", "tilt"] as const) {
      const seen = measured[axis];
      if (!seen || seen.at < arrivedAt || seen.at - seen.since < STILL_MS) return undefined;
      const late = now - arrivedAt > SETTLE_MS;
      const off = Math.abs((late ? seen.angle : seen.still) - command[axis]);
      if (off > (late ? OFF_DEGREES : ARRIVED_DEGREES)) return undefined;
      since = Math.max(since, seen.since);
    }
    return since;
  }

  return {
    measured(axis: keyof HeadAngles, at: number, angle: number) {
      const old = measured[axis];
      if (old && at <= old.at) return;
      stops[axis].measured(at, angle);
      been[axis].low = Math.min(been[axis].low, angle);
      been[axis].high = Math.max(been[axis].high, angle);
      trail[axis].push({ at, angle });
      trail[axis].splice(0, trail[axis].length - 60);
      const before = trail[axis].findLast((report) => at - report.at >= BY_HAND.ms);
      if (before && Math.abs(angle - before.angle) * 1000 > BY_HAND.speed * (at - before.at))
        heldByHand = true;
      const still = old && Math.abs(angle - old.still) < STILL_DEGREES;
      // Slow creeping is movement too, so a resting angle stays the one it is compared with.
      measured[axis] = still ? { ...old, at, angle } : { at, angle, still: angle, since: at };
    },
    /** One picture was checked. `faces` are all in it, whoever they are. */
    look(capturedAtMs: number, faces: readonly OwnerFaceBox[]) {
      if (home) return;
      if (restingAt === undefined || capturedAtMs < restingAt) {
        if (sweeping && faces.length) glimpses.push({ capturedAtMs, faces });
        return;
      }
      if (faces.length) faceSeen = true;
      else empty++;
      const spent = capturedAtMs - restingAt;
      const over = faceSeen
        ? spent > (matchedAt === undefined ? FACE_MS : MATCHED_MS)
        : empty >= EMPTY_LOOKS && spent >= EMPTY_MS;
      const cut = cutOffFace(faces);
      // Whole faces beside the one that is cut off are compared first.
      if (cut && (over || (faces.length === 1 && matchedAt === undefined && spent >= EMPTY_MS))) {
        const whole = towards(goal, cut);
        const here = shows(goal, whole, again ? NEAR : CORRECTION);
        if (!here && ![start, ...visited].some((view) => shows(view, whole))) {
          visited.push(goal);
          return turn(whole);
        }
      }
      if (!over) return;
      visited.push(goal);
      goOn();
    },
    /**
     * A strong match in a picture from then. One can be chance, so a round through the room takes
     * two. Somebody who was followed a moment ago needs one, as after any other short loss.
     * On the way a match does not count yet, but the head turns back to look there properly.
     */
    match(strongAtMs: number, { box, capturedAtMs }: { box: OwnerFaceBox; capturedAtMs: number }) {
      if (home || restingAt === undefined || strongAtMs < restingAt) {
        const isNew = strongAtMs >= began && strongAtMs - passedAt > SAME_MATCH_MS;
        if (!isNew) return false;
        passedAt = strongAtMs;
        const place = towards(headAt(capturedAtMs), box);
        const until = untilLooked(capturedAtMs - began + travelMs(command, place), place);
        if (until === undefined) return false;
        if (home || !shows(goal, place)) {
          if (passed.some((view) => shows(view, place))) return false;
          passed.push(place);
          interrupt(place);
        }
        untilMs = until;
        return false;
      }
      const twice = matchedAt !== undefined && strongAtMs - matchedAt > SAME_MATCH_MS;
      if (matchedAt === undefined) untilMs = untilLooked(strongAtMs - began, goal) ?? untilMs;
      matchedAt ??= strongAtMs;
      return twice || !!again;
    },
    step(now: number): HeadAngles {
      if (now - began > totalMs) done = true;
      if (!home && now - began > untilMs) turn(undefined);
      const known = Math.min(measured.pan?.at ?? 0, measured.tilt?.at ?? 0);
      const placed = glimpses.filter(({ capturedAtMs }) => capturedAtMs <= known);
      glimpses = glimpses.filter(({ capturedAtMs }) => capturedAtMs > known);
      for (const { capturedAtMs, faces } of placed)
        if (sweeping) faces.some((box) => stopFor(towards(headAt(capturedAtMs), box)));
      while (sweeping && gotThere()) {
        const from = goal;
        goOn();
        for (const axis of ["pan", "tilt"] as const)
          if ((goal[axis] - command[axis]) * (from[axis] - command[axis]) <= 0) rate[axis] = 0;
      }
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
        const stuck = stops[axis].stuck();
        if (stuck) {
          // The way back was free before, so on it a person holds the camera. That is so on the way
          // home, back to a match, and in a round nearby for every turn towards the seat. A stop
          // right beside the seat is no such turn.
          const free: number[] = home || again ? [end[axis]] : [];
          if (turnedBack || !again) free.push(been[axis].low, been[axis].high);
          const back = free.some((angle) => stuck.side * (angle - stuck.angle) > OFF_DEGREES);
          if (stuck.byHand || back) heldByHand = true;
          else stopAt(axis, stuck.angle, stuck.side);
        }
        stops[axis].sent(now, command[axis]);
      }
      if (command.pan === goal.pan && command.tilt === goal.tilt) arrivedAt ??= now;
      restingAt ??= rest(now);
      if (home && restingAt !== undefined) done = true;
      return { ...command };
    },
    /** A person holds the camera, or turned it. */
    unexpected: () => heldByHand,
    /** What the round learned about how far the head can go. */
    reach: { pan: stops.pan.reach, tilt: stops.tilt.reach },
    /** The round is over and the head is back, or its time is up. */
    done: () => done,
  };
}
