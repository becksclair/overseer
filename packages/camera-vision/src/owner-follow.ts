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
/** Close enough. The head rests until the face leaves this zone. */
const DEAD_ZONE = 2;
const SETTLED = 0.5;
const MAX_SPEED = 60;
const MAX_ACCELERATION = 600;
/**
 * Someone who stands up fast leaves the picture. The head finishes that move, at most this far.
 * It has to stay below 20 degrees even when the motors are slower than the model.
 */
const COAST_DEGREES = 17;
const COAST_MS = 900;
const COAST_MIN_SPEED = 10;
/** The command rests this long before a difference counts as someone else moving the head. */
const UNEXPECTED_AFTER_MS = 800;
const UNEXPECTED_DEGREES = 5;

/**
 * Measured on a PIXY: the delay and time constant of the motors, the picture's width or height in
 * degrees at 1x zoom, and how close to that edge a face counts as leaving.
 */
const AXES = {
  pan: { delayMs: 110, tauMs: 226, view: 1280 / 25, limit: 145, low: 0.07, high: 0.93 },
  tilt: { delayMs: 80, tauMs: 222, view: 720 / 17.9, limit: 55, low: 0.14, high: 0.9 },
} as const;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** Which way the head has to go to catch a face leaving by the near edge of the picture. */
const edge = (start: number, end: number, axis: { low: number; high: number }) =>
  start < axis.low ? 1 : end > axis.high ? -1 : 0;

function createAxis(name: AxisName, start: number) {
  const { delayMs, tauMs, limit } = AXES[name];
  /** Where the model says the head was. It covers the time since the last true angle. */
  const path: { at: number; angle: number }[] = [];
  const commands: { at: number; angle: number }[] = [{ at: -Infinity, angle: start }];
  let modelAt: number | undefined;
  let modelled = start;
  let measured: { at: number; angle: number } | undefined;
  let face: { at: number; angle: number; speed: number } | undefined;
  let coast: { until: number; angle: number } | undefined;
  let command = start;
  let rate = 0;
  let moving = false;
  let steppedAt: number | undefined;
  let restingSince: number | undefined;

  function advance(now: number) {
    modelAt ??= now - 500;
    while (modelAt + 5 <= now) {
      modelAt += 5;
      const due = commands.findLast(({ at }) => at <= modelAt! - delayMs)!.angle;
      modelled += ((due - modelled) * 5) / tauMs;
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
    (measured && now - measured.at < 200
      ? clamp(measured.angle - modelAtTime(measured.at), -6, 6)
      : 0);

  return {
    measured(at: number, angle: number) {
      if (!measured || at > measured.at) measured = { at, angle };
    },
    /** `offset` is how far the face is from its place in the picture, in degrees. */
    see(at: number, now: number, offset: number) {
      coast = undefined;
      advance(now);
      const angle = headAt(at, now) + offset;
      const elapsed = face ? at - face.at : Infinity;
      if (elapsed < SAME_PICTURE_MS) return;
      if (!face || elapsed > 300) face = { at, angle, speed: 0 };
      else {
        const expected = face.angle + (face.speed * elapsed) / 1000;
        const error = angle - expected;
        face = {
          at,
          angle: expected + 0.55 * error,
          speed: clamp(face.speed + (0.16 * error * 1000) / elapsed, -60, 60),
        };
      }
    },
    /**
     * Where the head is and where it is still going. `leaving` is the way a face next to the edge
     * of the picture was going, or 0.
     */
    lost(now: number, leaving: -1 | 0 | 1) {
      advance(now);
      const catching =
        face && leaving && face.speed * leaving > COAST_MIN_SPEED && now - face.at < FACE_TTL_MS;
      const end = catching ? face!.angle + face!.speed * 0.45 : command;
      face = undefined;
      moving = false;
      return { head: headAt(now, now), end };
    },
    finish(now: number, angle: number) {
      coast = { until: now + COAST_MS, angle };
    },
    step(now: number) {
      const seconds = clamp(now - (steppedAt ?? now - 10), 0, 50) / 1000;
      steppedAt = now;
      let wanted = 0;
      if (face && now - face.at < FACE_TTL_MS) {
        const lead = (now - face.at + Math.min(200, delayMs + tauMs / 2)) / 1000;
        const error = face.angle + face.speed * lead - command;
        if (!moving && Math.abs(error) > DEAD_ZONE) moving = true;
        if (moving && Math.abs(error) < SETTLED && Math.abs(face.speed) < 2.5) moving = false;
        if (moving) wanted = clamp(error * 9, -MAX_SPEED, MAX_SPEED);
      } else if (coast) {
        if (now < coast.until) wanted = clamp((coast.angle - command) * 7, -MAX_SPEED, MAX_SPEED);
        else coast = undefined;
      }
      const change = MAX_ACCELERATION * seconds;
      rate = wanted ? rate + clamp(wanted - rate, -change, change) : 0;
      // A person can leave the head beyond the limits. It stays there until it has to come back.
      command = clamp(
        command + rate * seconds,
        Math.min(-limit, command),
        Math.max(limit, command),
      );
      commands.push({ at: now, angle: command });
      if (Math.abs(rate) >= 1) restingSince = undefined;
      else restingSince ??= now;
      return command;
    },
    /** The head is somewhere this controller did not send it. */
    unexpected(now: number) {
      return (
        restingSince !== undefined &&
        measured !== undefined &&
        measured.at - restingSince > UNEXPECTED_AFTER_MS &&
        now - measured.at < 200 &&
        Math.abs(measured.angle - command) > UNEXPECTED_DEGREES
      );
    },
  };
}

/**
 * Keeps one face near the middle of the picture. It decides angles only. Whether it may steer at
 * all, and whose face this is, are for the caller. Times are in milliseconds on one clock.
 */
export function createOwnerFollow(start: HeadAngles) {
  const pan = createAxis("pan", start.pan);
  const tilt = createAxis("tilt", start.tilt);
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
      pan.see(at, now, ((0.5 - x) * AXES.pan.view) / magnification);
      tilt.see(at, now, ((height - y) * AXES.tilt.view) / magnification);
    },
    /** The match is gone. At most this finishes a move the person had already started. */
    lost(now: number) {
      if (!last) return;
      const across = pan.lost(now, edge(last.xMin, last.xMax, AXES.pan));
      const up = tilt.lost(now, edge(last.yMin, last.yMax, AXES.tilt));
      last = undefined;
      // One limit for the whole turn, in whichever direction.
      const turn = Math.hypot(across.end - across.head, up.end - up.head);
      const share = Math.min(1, COAST_DEGREES / turn);
      pan.finish(now, across.head + (across.end - across.head) * share);
      tilt.finish(now, up.head + (up.end - up.head) * share);
    },
    step: (now: number): HeadAngles => ({ pan: pan.step(now), tilt: tilt.step(now) }),
    unexpected: (now: number) => pan.unexpected(now) || tilt.unexpected(now),
  };
}
