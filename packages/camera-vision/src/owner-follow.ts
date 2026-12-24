import { firstLook, type HeadMotion, nextLook, onward } from "./head-motion.ts";
import { createHeadStop, type HeadReach, OFF_DEGREES } from "./head-stop.ts";
import type { OwnerFaceBox } from "./owner-identity.ts";

/** Degrees the motors report and take. A positive pan moves the scene right, a positive tilt moves it down. */
export interface HeadAngles {
  pan: number;
  tilt: number;
}
type AxisName = keyof HeadAngles;

/** How long a face position may steer. After that the head finishes nothing and stays put. */
const FACE_TTL_MS = 250;
/** A track is reported again once it is verified. Looks this close together are the same picture. */
const SAME_PICTURE_MS = 10;
/**
 * People sway while they sit and talk. The head rests until the face leaves this zone, then brings
 * it back near the middle and rests again. In degrees at 1x zoom, where the picture is 51 wide.
 */
const DEAD_ZONE = 5;
/** Someone who stands up or walks off is no longer swaying. The head reacts to them sooner. */
const QUICK_DEAD_ZONE = 2;
/** A calm correction goes to the middle of the sway. This averages the face's recent places. */
const SWAY_MS = 1500;
const SETTLED = 1;
/** Someone who moves slowly is followed without stops until they are this close to standing still. */
const STILL = 2.5;
/** The fastest the motors turn, in degrees a second. Commands may run ahead of them. */
const MOTOR_SPEED = 60;
const MAX_SPEED = 100;
/** A small, slow correction eases in. Someone who leaves fast gets the full response. */
const CALM = { gain: 3, acceleration: 120 };
const URGENT_ACCELERATION = 800;
/**
 * Someone who stands up fast leaves the picture. The head finishes that move, at most this far.
 * It has to stay within 12 degrees sideways and 24 up or down, also when the motors are slower than
 * the model and their angles arrive late. Each direction has its own limit, so that a step aside
 * does not use up the way up.
 */
const COAST_DEGREES = { pan: 8, tilt: 19.5 };
const COAST_MS = 900;
const COAST_MIN_SPEED = 10;
/** Movement blurs a face before it reaches the edge. It counts as leaving if it gets there this soon. */
const LEAVING_SECONDS = 0.25;
/** A face this close to the edge of the picture is on its way out, also a slow one. */
const EDGE = 0.02;
/**
 * How long the last true angle still corrects the model. Without it a slow camera seems further
 * ahead than it is, and then it could go past the limits above.
 */
const ANGLE_TTL_MS = 500;
/** The command rests this long before a difference counts as someone else moving the head. */
const UNEXPECTED_AFTER_MS = 800;

/** How long after the last fast way down the dip below still applies. */
const DIP_MS = 500;
/**
 * People who go down fast often come up again at once. The look-ahead goes at most this many real
 * degrees below them, or the way back up would be longer than the head may go after it loses them.
 */
const DOWN_AHEAD = 9;

/**
 * Measured on a PIXY: the delay and time constant of the motors, the picture's width or height in
 * degrees at 1x zoom, and how close to that edge a face counts as leaving. `dip` is measured on a
 * person: they lean forward before they stand up. A head that went down with them would then be too
 * low to catch them, so it lets a face that goes down fast get this far below the middle.
 *
 * A jittery face looks fast too, mostly at 30 looks a second. Speed counts only `going` degrees from
 * where the person has been. That is more sideways, where turning their head moves the face, and
 * less upwards, where they leave the picture soonest. For the same reason `urgent`, the strongest
 * response, is gentler sideways. `ramp` is the extra speed over which that response comes in.
 */
const AXES = {
  pan: {
    delayMs: 110,
    tauMs: 226,
    view: 1280 / 25,
    limit: 145,
    low: 0.07,
    high: 0.93,
    dip: 0,
    going: 3,
    ramp: 10,
    urgent: 5,
  },
  tilt: {
    delayMs: 80,
    tauMs: 222,
    view: 720 / 17.9,
    limit: 55,
    low: 0.14,
    high: 0.9,
    dip: 9,
    going: 1,
    ramp: 5,
    urgent: 9,
  },
} as const;

/** Where the head has to turn to bring this face to a good place in the picture. */
export function headTowards(
  head: HeadAngles,
  box: OwnerFaceBox,
  magnification: number,
): HeadAngles {
  const [x, y] = [(box.xMin + box.xMax) / 2, (box.yMin + box.yMax) / 2];
  return {
    pan: head.pan + ((0.5 - x) * AXES.pan.view) / magnification,
    tilt: head.tilt + ((0.42 - y) * AXES.tilt.view) / magnification,
  };
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const within = (value: number, most: number) => clamp(value, -most, most);

function createAxis(name: AxisName, start: number, reach?: HeadReach) {
  const { delayMs, tauMs, limit, view, low, high, dip, going, ramp, urgent } = AXES[name];
  /** Where the model says the head was. It covers the time since the last true angle. */
  const path: { at: number; angle: number }[] = [];
  const commands: { at: number; angle: number }[] = [{ at: -Infinity, angle: start }];
  let modelAt: number | undefined;
  let modelled = start;
  let measured: { at: number; angle: number } | undefined;
  let face: (HeadMotion & { middle: number; home: number }) | undefined;
  /** A face that flickers keeps its speed. Without it the head would not finish their move. */
  let inSight = false;
  let coast: { until: number; angle: number } | undefined;
  let command = start;
  let rate = 0;
  let moving = false;
  let dippedAt = -Infinity;
  let steppedAt: number | undefined;
  let restingSince: number | undefined;
  let zoom = 1;
  const stop = createHeadStop(start, reach);
  let heldByHand = false;

  /** 0 for someone who sways, 1 for someone who is going somewhere. In degrees at 1x zoom. */
  const quickness = (speed: number, travelled: number) =>
    Math.min(clamp((Math.abs(speed) - 5) / ramp, 0, 1), clamp(Math.abs(travelled) - going, 0, 1));

  function advance(now: number) {
    modelAt ??= now - 500;
    while (modelAt + 5 <= now) {
      modelAt += 5;
      const due = commands.findLast(({ at }) => at <= modelAt! - delayMs)!.angle;
      modelled += 5 * within((due - modelled) / tauMs, MOTOR_SPEED / 1000);
      path.push({ at: modelAt, angle: modelled });
    }
    path.splice(0, path.length - 200);
    commands.splice(0, commands.length - 200);
  }
  const modelAtTime = (at: number) =>
    path.reduce((best, step) => (Math.abs(step.at - at) < Math.abs(best.at - at) ? step : best))
      .angle;

  /** The model bridges the gap between the last true angle and the time asked for. */
  const headAt = (at: number, now: number) =>
    modelAtTime(at) +
    (measured && now - measured.at < ANGLE_TTL_MS
      ? clamp(measured.angle - modelAtTime(measured.at), -6, 6)
      : 0);

  return {
    reach: stop.reach,
    measured(at: number, angle: number) {
      if (!measured || at > measured.at) measured = { at, angle };
      stop.measured(at, angle);
    },
    /** `offset` is how far the face is from its place in the picture, in degrees. */
    see(at: number, now: number, offset: number, magnification: number) {
      zoom = magnification;
      coast = undefined;
      inSight = true;
      advance(now);
      const angle = headAt(at, now) + offset;
      const elapsed = face ? at - face.at : Infinity;
      if (elapsed < SAME_PICTURE_MS) return;
      if (!face || elapsed > 300) face = { ...firstLook(at, angle), middle: angle, home: angle };
      else {
        const next = nextLook(face, at, angle);
        const { angle: place, speed } = next;
        const share = elapsed / SWAY_MS;
        const home = face.home + (place - face.home) * share;
        const quick = quickness(speed * zoom, (place - home) * zoom);
        const middle = face.middle + (place - face.middle) * Math.max(quick, share);
        face = { ...next, middle, home };
        if (dip && speed * zoom < -5) dippedAt = at;
      }
    },
    /**
     * Where the head is and where it is still going. `from` and `to` are the sides of the face
     * when it was last seen, in the picture. `out` is the way they left it, 0 if they did not.
     */
    lost(now: number, from: number, to: number) {
      advance(now);
      let target = command;
      let out = from < EDGE ? 1 : to > 1 - EDGE ? -1 : 0;
      if (face && Math.abs(face.speed) > COAST_MIN_SPEED && now - face.at < FACE_TTL_MS) {
        // A positive speed goes towards the start of the picture.
        const ahead = (face.speed * LEAVING_SECONDS * zoom) / view;
        const leaving = face.speed > 0 ? from - ahead < low : to - ahead > high;
        if (leaving) {
          target = face.angle + face.speed * 0.45;
          out = Math.sign(face.speed);
        }
      }
      inSight = false;
      return { head: headAt(now, now), end: target, out };
    },
    /** The motors are behind the command, so one that is already too far ahead comes back at once. */
    finish(now: number, head: number, end: number, most: number) {
      command = head + within(command - head, most);
      coast = { until: now + COAST_MS, angle: head + within(end - head, most) };
    },
    step(now: number) {
      const seconds = clamp(now - (steppedAt ?? now - 10), 0, 50) / 1000;
      steppedAt = now;
      let wanted = 0;
      let urgency = 1;
      if (face && inSight && now - face.at < FACE_TTL_MS) {
        const lead = now - face.at + delayMs + tauMs;
        const travelled = Math.abs(face.angle - face.home) * zoom;
        const quick = quickness(face.speed * zoom, travelled);
        const next = onward(face, lead);
        const travel = next.travel * Math.max(quick, 0.5);
        const down = now - dippedAt < DIP_MS;
        let ahead = face.angle + (down ? Math.max(travel, -DOWN_AHEAD) : travel);
        const dipping = down && ahead < command;
        if (dipping) ahead = Math.min(command, ahead + dip / zoom);
        const distance = Math.abs(ahead - command) * zoom;
        const zone = DEAD_ZONE + quick * (QUICK_DEAD_ZONE - DEAD_ZONE);
        if (!moving && distance > zone) moving = true;
        urgency = Math.max(quick, clamp((distance - 6) / 6, 0, 1));
        const along = Math.max(urgency, clamp((travelled - 1) / 2, 0, 1));
        const aim = dipping ? ahead : face.middle + along * (ahead - face.middle);
        const error = aim - command;
        const settled = Math.abs(error) * zoom < SETTLED && travelled < STILL;
        if (moving && settled && quick === 0) moving = false;
        const gain = CALM.gain + urgency * (urgent - CALM.gain);
        // Someone who keeps going is matched in speed, or the head would always trail them.
        const pace = dipping ? 0 : urgency * quick * next.speed;
        if (moving) wanted = clamp(error * gain + pace, -MAX_SPEED, MAX_SPEED);
      } else if (coast) {
        if (now < coast.until)
          wanted = clamp((coast.angle - command) * 7, -MOTOR_SPEED, MOTOR_SPEED);
        else coast = undefined;
      }
      const change =
        (CALM.acceleration + urgency * (URGENT_ACCELERATION - CALM.acceleration)) * seconds;
      rate = wanted ? rate + clamp(wanted - rate, -change, change) : 0;
      // A person can leave the head beyond the limits. It stays there until it has to come back.
      const next = clamp(
        command + rate * seconds,
        Math.min(Math.max(-limit, stop.reach.low), command),
        Math.max(Math.min(limit, stop.reach.high), command),
      );
      if (next === command) rate = 0;
      command = next;
      const stuck = stop.stuck();
      if (stuck) {
        if (stuck.byHand) heldByHand = true;
        command = modelled = stuck.angle;
        rate = 0;
        coast = face = undefined;
      }
      stop.sent(now, command);
      commands.push({ at: now, angle: command });
      if (Math.abs(rate) >= 1) restingSince = undefined;
      else restingSince ??= now;
      return command;
    },
    /** The head is somewhere this controller did not send it. */
    unexpected(now: number) {
      if (heldByHand) return true;
      return (
        restingSince !== undefined &&
        measured !== undefined &&
        measured.at - restingSince > UNEXPECTED_AFTER_MS &&
        now - measured.at < 200 &&
        !stop.short() &&
        Math.abs(measured.angle - command) > OFF_DEGREES
      );
    },
  };
}

/**
 * Keeps one face near the middle of the picture. It decides angles only. Whether it may steer at
 * all, and whose face this is, are for the caller. Times are in milliseconds on one clock.
 */
export function createOwnerFollow(start: HeadAngles, reach?: Record<AxisName, HeadReach>) {
  const pan = createAxis("pan", start.pan, reach?.pan);
  const tilt = createAxis("tilt", start.tilt, reach?.tilt);
  /** The height the face had at first, within the comfortable part of the picture. */
  let height: number | undefined;
  let last: OwnerFaceBox | undefined;

  return {
    measured(axis: AxisName, at: number, angle: number) {
      (axis === "pan" ? pan : tilt).measured(at, angle);
    },
    see(box: OwnerFaceBox, at: number, now: number, magnification: number) {
      const x = (box.xMin + box.xMax) / 2;
      const y = (box.yMin + box.yMax) / 2;
      height ??= clamp(y, 0.35, 0.5);
      last = box;
      pan.see(at, now, ((0.5 - x) * AXES.pan.view) / magnification, magnification);
      tilt.see(at, now, ((height - y) * AXES.tilt.view) / magnification, magnification);
    },
    /**
     * The match is gone. At most this finishes a move the person had already started. Says which
     * way they left the picture, if they did.
     */
    lost(now: number): HeadAngles | undefined {
      if (!last) return undefined;
      const across = pan.lost(now, last.xMin, last.xMax);
      const up = tilt.lost(now, last.yMin, last.yMax);
      last = undefined;
      pan.finish(now, across.head, across.end, COAST_DEGREES.pan);
      tilt.finish(now, up.head, up.end, COAST_DEGREES.tilt);
      return across.out || up.out ? { pan: across.out, tilt: up.out } : undefined;
    },
    /** How far the head can go, as far as is known. */
    reach: { pan: pan.reach, tilt: tilt.reach },
    step: (now: number): HeadAngles => ({ pan: pan.step(now), tilt: tilt.step(now) }),
    unexpected: (now: number) => pan.unexpected(now) || tilt.unexpected(now),
  };
}
