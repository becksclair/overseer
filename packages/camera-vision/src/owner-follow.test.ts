import { describe, expect, test } from "bun:test";
import { createOwnerFollow, type HeadAngles } from "./owner-follow.ts";

/** A camera with the response measured on a real PIXY, and a person at a bearing in degrees. */
function simulate(options: {
  person: (seconds: number) => HeadAngles;
  seconds: number;
  zoom?: number;
  faceEveryMs?: number;
  latencyMs?: number;
  tau?: number;
  delay?: number;
  /** How old the reported angles are when they arrive. */
  readbackMs?: number;
  noise?: number;
  visible?: (seconds: number) => boolean;
  push?: (seconds: number) => number;
  /** Something in the way stops the head at this pan angle. */
  obstacle?: number;
  /** While this gives an angle, a hand has the head there. */
  hand?: (seconds: number, pan: number) => number | undefined;
  /** Every look arrives again a moment later, like a track that is verified after it was drawn. */
  repeatMs?: number;
  neverBack?: boolean;
}) {
  const { person, seconds, zoom = 1, faceEveryMs = 67, latencyMs = 90, noise = 0.002 } = options;
  const tau = options.tau ?? 224;
  const delay = options.delay ?? 95;
  const readback = options.readbackMs ?? 20;
  const start = { pan: 12, tilt: -4 };
  const follow = createOwnerFollow(start);
  const head = { ...start };
  const history: { at: number; pan: number; tilt: number }[] = [];
  const sent: (HeadAngles & { at: number })[] = [{ at: -1e9, ...start }];
  const pending: { due: number; run: () => void }[] = [];
  const trace: { at: number; x: number; y: number; head: HeadAngles; command: HeadAngles }[] = [];
  const began = 10_000;
  let seen = false;
  let left = false;
  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 2;
  let unexpectedAt: number | undefined;
  let lost: { step: number; head: HeadAngles } | undefined;

  for (let at = began; at < began + seconds * 1000; at += 1) {
    const time = (at - began) / 1000;
    const target = sent.findLast((command) => command.at <= at - delay)!;
    const push = options.push?.(time) ?? 0;
    const panBefore = head.pan;
    for (const axis of ["pan", "tilt"] as const) {
      const change = ((target[axis] - head[axis]) * 1) / tau;
      head[axis] += Math.min(0.06, Math.max(-0.06, change));
    }
    head.pan = Math.min(head.pan, options.obstacle ?? Infinity);
    head.pan = options.hand?.(time, panBefore) ?? head.pan;
    const real = { pan: head.pan + push, tilt: head.tilt };
    history.push({ at, ...real });
    const where = person(time);
    const x = 0.5 - ((where.pan - real.pan) * zoom) / (1280 / 25);
    const y = 0.42 - ((where.tilt - real.tilt) * zoom) / (720 / 17.9);

    if (Math.floor(at / faceEveryMs) !== Math.floor((at - 1) / faceEveryMs)) {
      const inPicture = x > 0.05 && x < 0.95 && y > 0.1 && y < 0.9;
      const visible: boolean =
        inPicture && (options.visible?.(time) ?? true) && !(options.neverBack && left);
      left ||= seen && !visible;
      const [cx, cy] = [x + random() * noise, y + random() * noise];
      const box = {
        xMin: Math.max(0, cx - 0.07),
        xMax: Math.min(1, cx + 0.07),
        yMin: Math.max(0, cy - 0.15),
        yMax: Math.min(1, cy + 0.15),
      };
      pending.push({
        due: at + latencyMs,
        run: () => {
          if (visible) {
            follow.see(box, at, at + latencyMs, zoom);
            if (options.repeatMs) follow.see(box, at + options.repeatMs, at + latencyMs, zoom);
          } else if (seen) {
            follow.lost(at + latencyMs);
            lost ??= { step: trace.length, head: { ...head } };
          }
          seen = visible;
        },
      });
    }
    if (at % 35 === 0) {
      follow.measured("pan", at - readback, history.at(-readback)?.pan ?? start.pan);
      follow.measured("tilt", at - readback, history.at(-readback)?.tilt ?? start.tilt);
    }
    while (pending[0] && pending[0].due <= at) pending.shift()!.run();
    if (at % 30 === 0) {
      const command = follow.step(at);
      sent.push({ at, ...command });
      trace.push({ at: time, x, y, head: { ...real }, command });
      if (follow.unexpected(at)) unexpectedAt ??= time;
    }
  }
  return { trace, unexpectedAt, lost };
}

const between = (from: number, to: number, start: number, seconds: number) => (time: number) => {
  const part = Math.min(1, Math.max(0, (time - start) / seconds));
  return from + (to - from) * (3 * part ** 2 - 2 * part ** 3);
};
const sway = (time: number) =>
  Math.sin(time * 0.9) + 0.6 * Math.sin(time * 2.1) + 0.35 * Math.sin(time * 3.7);
const glance = (time: number) =>
  between(0, 2.5, 0, 0.35)(time % 5) - between(0, 2.5, 2, 0.35)(time % 5);
const worst = (values: number[]) => Math.max(...values.map(Math.abs));
const turns = (values: number[]) => {
  const steps = values.slice(1).map((value, i) => value - values[i]!);
  const moves = steps.filter((step) => Math.abs(step) > 0.02).map(Math.sign);
  return moves.slice(1).filter((sign, i) => sign !== moves[i]).length;
};

describe("following a person", () => {
  test("a still person near the middle never moves the head", () => {
    const { trace } = simulate({ person: () => ({ pan: 13, tilt: -4.5 }), seconds: 4 });
    expect(worst(trace.map(({ command }) => command.pan - 12))).toBe(0);
    expect(worst(trace.map(({ command }) => command.tilt + 4))).toBe(0);
  });

  test("someone who sways while they sit and talk does not move the head", () => {
    for (const zoom of [1, 2]) {
      const { trace } = simulate({
        person: (time) => ({
          pan: 12 + (1.6 * sway(time + 1)) / zoom,
          tilt: -4 + sway(time + 4) / zoom,
        }),
        seconds: 20,
        noise: 0.006,
        zoom,
      });
      expect(worst(trace.map(({ command }) => command.pan - 12))).toBe(0);
      expect(worst(trace.map(({ command }) => command.tilt + 4))).toBe(0);
    }
  });

  test("a jittery face does not look like movement, also at 30 looks a second", () => {
    for (const [name, person] of [
      ["sits still", () => 0],
      ["talks", (time: number) => 0.8 * sway(time)],
      ["turns their head", glance],
    ] as const) {
      const { trace } = simulate({
        person: (time) => ({ pan: 12 + person(time), tilt: -4 }),
        seconds: 20,
        faceEveryMs: 33,
        noise: 0.02,
      });
      expect(turns(trace.map(({ command }) => command.pan)), name).toBeLessThan(3);
      expect(turns(trace.map(({ command }) => command.tilt)), name).toBeLessThan(3);
    }
  });

  test("someone who moves over slowly is followed without stops", () => {
    for (const direction of [-1, 1]) {
      const { trace } = simulate({
        person: (time) => ({ pan: 12 + direction * between(0, 20, 1, 6)(time), tilt: -4 }),
        seconds: 10,
        faceEveryMs: 33,
      });
      const steps = trace.slice(1).map(({ command }, i) => command.pan - trace[i]!.command.pan);
      const starts = steps.filter((step, i) => step !== 0 && (steps[i - 1] ?? 0) === 0);
      expect(starts.length).toBe(1);
      const along = trace.map(({ command }) => direction * command.pan);
      const back = along.map((angle, i) => Math.max(...along.slice(0, i + 1)) - angle);
      expect(worst(back)).toBeLessThan(0.5);
      expect(steps.slice(-30).every((step) => step === 0)).toBe(true);
    }
  });

  test("the head comes to rest again for someone who sways after a walk", () => {
    const { trace } = simulate({
      person: (time) => ({
        pan: 12 + between(0, 22, 2, 1.2)(time) + 3 * Math.sin((2 * Math.PI * time) / 3.1),
        tilt: -4,
      }),
      seconds: 16,
    });
    const resting = trace.filter(({ at }) => at > 8).map(({ command }) => command.pan);
    expect(Math.max(...resting) - Math.min(...resting)).toBeLessThan(0.5);
    expect(Math.abs(resting.at(-1)! - 34)).toBeLessThan(3);
  });

  test("someone who walks on at a steady pace is not trailed", () => {
    const { trace } = simulate({
      person: (time) => ({ pan: 12 + 25 * Math.max(0, time - 0.5), tilt: -4 }),
      seconds: 4,
    });
    const walking = trace.filter(({ at }) => at > 2);
    expect(worst(walking.map(({ x }) => (x - 0.5) * 51.2))).toBeLessThan(4);
  });

  test("someone who turns around and walks back stays in the picture", () => {
    for (const zoom of [1, 1.5, 2])
      for (const faceEveryMs of [33, 67]) {
        const { trace, lost } = simulate({
          person: (time) => ({
            pan: 12 + between(0, 20, 0.5, 1)(time) - between(0, 20, 1.5, 1)(time),
            tilt: -4,
          }),
          seconds: 5,
          tau: 226,
          delay: 110,
          faceEveryMs,
          zoom,
        });
        expect(lost, `${zoom}x, ${faceEveryMs} ms`).toBeUndefined();
        expect(Math.abs(trace.at(-1)!.x - 0.5), `${zoom}x, ${faceEveryMs} ms`).toBeLessThan(0.2);
      }
  });

  test("someone tall who stands up quickly is caught", () => {
    const { trace } = simulate({
      person: (time) => ({ pan: 12, tilt: -4 + between(0, 32, 0.5, 1)(time) }),
      seconds: 5,
    });
    expect(Math.abs(trace.at(-1)!.y - 0.42)).toBeLessThan(0.13);
  });

  for (const [name, speed] of [
    ["about 15 looks a second", 67],
    ["about 30 looks a second", 33],
  ] as const)
    for (const zoom of [1, 1.5, 2])
      test(`reaches someone off center once, without hunting, at ${zoom}x and ${name}`, () => {
        const { trace } = simulate({
          person: () => ({ pan: 12 + 12 / zoom, tilt: -4 - 8 / zoom }),
          seconds: 4,
          faceEveryMs: speed,
          zoom,
        });
        const late = trace.filter(({ at }) => at > 1.6);
        expect(worst(late.map(({ x }) => (x - 0.5) * 51.2))).toBeLessThan(2.2 * zoom);
        expect(worst(trace.map(({ command }) => command.pan - 12))).toBeLessThan(12 / zoom + 2);
        expect(turns(trace.map(({ command }) => command.pan))).toBeLessThanOrEqual(2);
        expect(turns(trace.map(({ command }) => command.tilt))).toBeLessThanOrEqual(2);
      });

  test("keeps a person in the picture while they stand up and walk", () => {
    const up = between(0, 26, 0.5, 1);
    const across = between(0, 30, 2.5, 2);
    const { trace } = simulate({
      person: (time) => ({ pan: 12 + across(time), tilt: -4 + up(time) }),
      seconds: 7,
    });
    expect(worst(trace.map(({ x }) => x - 0.5))).toBeLessThan(0.32);
    expect(worst(trace.map(({ y }) => y - 0.42))).toBeLessThan(0.36);
    const end = trace.at(-1)!;
    expect(Math.abs(end.x - 0.5)).toBeLessThan(0.05);
    expect(Math.abs(end.y - 0.42)).toBeLessThan(0.06);
  });

  test("a slower or faster camera than measured stays stable", () => {
    for (const [tau, delay] of [
      [120, 50],
      [320, 160],
    ] as const) {
      const { trace } = simulate({ person: () => ({ pan: 27, tilt: 6 }), seconds: 5, tau, delay });
      const late = trace.filter(({ at }) => at > 3);
      expect(worst(late.map(({ head }) => head.pan - 27))).toBeLessThan(2.5);
      expect(turns(trace.map(({ command }) => command.pan))).toBeLessThanOrEqual(4);
    }
  });

  test("losing the person in the middle of the picture stops the head", () => {
    const { trace } = simulate({
      person: (time) => ({ pan: 12 + 14 * Math.min(time, 1.2), tilt: -4 }),
      seconds: 4,
      visible: (time) => time < 0.8,
    });
    const after = trace.filter(({ at }) => at > 1.2).map(({ command }) => command.pan);
    expect(worst(after.map((pan) => pan - after[0]!))).toBe(0);
  });

  test("someone who blurs out while they stand up is caught, wherever that happens", () => {
    // The face is unreadable from some point in the rise until the head has nearly stopped.
    for (const blurred of [0.62, 0.66, 0.7, 0.74]) {
      const { trace } = simulate({
        person: (time) => ({ pan: 12, tilt: -4 + between(0, 25, 0.4, 0.7)(time) }),
        seconds: 5,
        faceEveryMs: 33,
        visible: (time) => time < blurred || time > blurred + 0.6,
      });
      expect(Math.abs(trace.at(-1)!.y - 0.42), `${blurred}`).toBeLessThan(0.13);
    }
  });

  test("a face that flickers while someone stands up is caught", () => {
    for (const flicker of [0.62, 0.66, 0.7]) {
      const { trace } = simulate({
        person: (time) => ({ pan: 12, tilt: -4 + between(0, 25, 0.4, 0.7)(time) }),
        seconds: 5,
        faceEveryMs: 33,
        // Gone for one look, back for one, then gone until the head has nearly stopped.
        visible: (time) =>
          time < flicker ||
          (time > flicker + 0.034 && time < flicker + 0.068) ||
          time > flicker + 0.65,
      });
      expect(Math.abs(trace.at(-1)!.y - 0.42), `${flicker}`).toBeLessThan(0.13);
    }
  });

  test("someone who leans forward and then stands up is caught", () => {
    // As measured on a real person: down 9 degrees, up 34, unreadable from a third of the way up.
    const lean = between(0, -9, 0.4, 0.4);
    for (const unread of [0.35, 0.5, 0.65]) {
      const { trace } = simulate({
        person: (time) => ({ pan: 12, tilt: -4 + lean(time) + between(0, 34, 0.8, 0.8)(time) }),
        seconds: 6,
        faceEveryMs: 33,
        visible: (time) => time < 1.12 || time > 1.12 + unread,
      });
      expect(Math.abs(trace.at(-1)!.y - 0.42), `${unread}`).toBeLessThan(0.13);
    }
  });

  test("someone who leans down, waits a moment and stands up is found again", () => {
    for (const [down, lean, hold, up, rise] of [
      [15, 0.3, 0.2, 35, 0.5],
      [15, 0.5, 0.2, 35, 0.3],
      [15, 0.5, 0.6, 35, 0.5],
      [25, 0.5, 0.6, 35, 0.3],
      [25, 0.8, 0.2, 35, 0.3],
    ] as const) {
      const start = 0.6 + lean + hold;
      const { trace } = simulate({
        person: (time) => ({
          pan: 12,
          tilt: -4 - between(0, down, 0.6, lean)(time) + between(0, up, start, rise)(time),
        }),
        seconds: 5,
        tau: 222,
        delay: 80,
        latencyMs: 75,
        readbackMs: 50,
        faceEveryMs: 33,
      });
      const name = JSON.stringify({ down, lean, hold, up, rise });
      expect(Math.abs(trace.at(-1)!.y - 0.42), name).toBeLessThan(0.2);
    }
  });

  test("someone who sits down stays in the picture and ends up near the middle", () => {
    for (const seconds of [0.7, 1, 1.5]) {
      const { trace } = simulate({
        person: (time) => ({ pan: 12, tilt: -4 + between(0, -25, 0.5, seconds)(time) }),
        seconds: 6,
        faceEveryMs: 33,
      });
      expect(Math.max(...trace.map(({ y }) => y)), `${seconds}`).toBeLessThan(0.95);
      expect(Math.abs(trace.at(-1)!.y - 0.42), `${seconds}`).toBeLessThan(0.13);
    }
  });

  test("someone who sits down in a zoomed picture is not lost for good", () => {
    const { trace } = simulate({
      person: (time) => ({ pan: 12, tilt: -4 + between(0, -30, 0.5, 1)(time) }),
      seconds: 6,
      zoom: 2,
    });
    expect(Math.abs(trace.at(-1)!.y - 0.42)).toBeLessThan(0.13);
  });

  test("someone who jumps up out of the picture is caught, within a bound", () => {
    const { trace } = simulate({
      person: (time) => ({ pan: 12, tilt: -4 + between(0, 26, 0.5, 0.45)(time) }),
      seconds: 5,
    });
    expect(worst(trace.map(({ command }) => command.tilt + 4))).toBeLessThan(50);
    expect(Math.abs(trace.at(-1)!.y - 0.42)).toBeLessThan(0.06);
  });

  test("someone who stands up and steps aside at once is caught", () => {
    const { trace } = simulate({
      person: (time) => ({
        pan: 12 - between(0, 24, 1, 0.6)(time),
        tilt: -4 + between(0, 28, 1, 0.6)(time),
      }),
      seconds: 6,
      faceEveryMs: 33,
      visible: (time) => time < 1.3 || time > 1.65,
    });
    expect(Math.abs(trace.at(-1)!.x - 0.5)).toBeLessThan(0.12);
    expect(Math.abs(trace.at(-1)!.y - 0.42)).toBeLessThan(0.12);
  });

  test("moves at most 12 degrees sideways and 24 up after it loses someone who leaves fast", () => {
    for (const { pan = 0, tilt = 0, seconds, hidden = Infinity, ...camera } of [
      { tilt: 35, seconds: 0.4 },
      { tilt: 50, seconds: 0.5 },
      { tilt: 26, seconds: 0.3 },
      { pan: 50, tilt: 25, seconds: 1 },
      { pan: 50, seconds: 1, tau: 320, delay: 160 },
      { pan: 50, tilt: 25, seconds: 1, tau: 320, delay: 160 },
      { pan: 60, tilt: 40, seconds: 0.8, tau: 120, delay: 50 },
      // Long enough for the command to get far ahead of the head.
      { pan: 90, seconds: 1.6, tau: 226, delay: 110 },
      { pan: 65, seconds: 1.5, tau: 320, delay: 160 },
      { pan: 65, seconds: 1.5, tau: 320, delay: 160, readbackMs: 160 },
      { pan: 100, tilt: 50, seconds: 1.6, tau: 320, delay: 160, readbackMs: 160, hidden: 2.8 },
      { pan: 50, seconds: 1.5, tau: 320, delay: 160, hidden: 1.6 },
      // The last angle is more than 200 ms old when they are lost.
      { pan: 100, seconds: 3, tau: 320, delay: 160, readbackMs: 170, hidden: 2.5 },
      // Long enough at full speed for a model without the motors' speed limit to run away.
      { pan: 100, seconds: 2.2, tau: 226, delay: 110 },
      { pan: 70, seconds: 1.6, tau: 226, delay: 110, hidden: 2.2 },
    ]) {
      const { trace, lost } = simulate({
        person: (time) => ({
          pan: 12 + between(0, pan, 0.5, seconds)(time),
          tilt: -4 + between(0, tilt, 0.5, seconds)(time),
        }),
        seconds: 4,
        faceEveryMs: 33,
        // They stay unseen, so all later movement is the coast.
        neverBack: true,
        visible: (time) => time < hidden,
        ...camera,
      });
      const name = JSON.stringify({ pan, tilt, hidden, ...camera });
      expect(lost, name).toBeDefined();
      const { step, head: from } = lost!;
      const after = trace.slice(step).map(({ head }) => head);
      expect(worst(after.map((head) => head.pan - from.pan)), name).toBeLessThan(12);
      expect(worst(after.map((head) => head.tilt - from.tilt)), name).toBeLessThan(24);
    }
  });

  test("the same picture reported twice does not look like movement", () => {
    for (const repeatMs of [0.5, 1, -0.5]) {
      const { trace } = simulate({
        person: () => ({ pan: 13, tilt: -4.5 }),
        seconds: 6,
        faceEveryMs: 33,
        noise: 0.004,
        repeatMs,
      });
      expect(worst(trace.map(({ command }) => command.pan - 12))).toBe(0);
    }
  });

  test("starts at rest where the head is, even beyond its own limits", () => {
    const follow = createOwnerFollow({ pan: 148, tilt: -58 });
    expect(follow.step(1_000)).toEqual({ pan: 148, tilt: -58 });
    // The face is further out. The head may only come back.
    follow.see({ xMin: 0.1, xMax: 0.2, yMin: 0.7, yMax: 0.85 }, 1_000, 1_030, 1);
    expect(follow.step(1_060)).toEqual({ pan: 148, tilt: -58 });
    follow.see({ xMin: 0.8, xMax: 0.9, yMin: 0.1, yMax: 0.25 }, 1_060, 1_090, 1);
    for (let at = 1_090; at < 1_300; at += 30) follow.step(at);
    expect(follow.step(1_300).pan).toBeLessThan(148);
    expect(follow.step(1_300).tilt).toBeGreaterThan(-58);
  });

  test("notices when someone else turns the head", () => {
    const still = { person: () => ({ pan: 12, tilt: -4 }), seconds: 5 };
    expect(simulate(still).unexpectedAt).toBeUndefined();
    const { unexpectedAt } = simulate({
      ...still,
      visible: (time) => time < 1,
      push: (time) => (time > 2 ? 12 : 0),
    });
    expect(unexpectedAt).toBeGreaterThan(1.9);
    expect(unexpectedAt).toBeLessThan(2.3);
  });

  test("an obstacle that stops the head is not a person, and following goes on", () => {
    const { trace, unexpectedAt } = simulate({
      // They walk out of reach and come back.
      person: (time) => ({
        pan: between(12, 70, 1, 2)(time) - between(0, 60, 7, 2)(time),
        tilt: -4,
      }),
      seconds: 12,
      obstacle: 40,
    });
    expect(unexpectedAt).toBeUndefined();
    // It does not go on pushing.
    const pushed = trace.filter(
      ({ head, command }) => command.pan - head.pan > 5 && head.pan === 40,
    );
    expect(pushed.length * 30).toBeLessThan(1_500);
    expect(Math.abs(trace.at(-1)!.x - 0.5)).toBeLessThan(0.15);
  });

  test("a head that is turned back while it rests is a person, not an obstacle", () => {
    const { unexpectedAt } = simulate({
      person: (time) => ({ pan: between(12, 40, 1, 2)(time), tilt: -4 }),
      seconds: 9,
      visible: (time) => time < 5,
      push: (time) => (time > 6 ? -15 : 0),
    });
    expect(unexpectedAt).toBeGreaterThan(5.9);
    expect(unexpectedAt).toBeLessThan(6.5);
  });

  test("a hand that turns the head back before it has settled is not an obstacle", () => {
    // 12 to 40 in half a second. The head is still a little short when the hand takes it.
    for (const from of [2, 2.2, 2.5, 4]) {
      const { unexpectedAt } = simulate({
        person: (time) => ({ pan: between(12, 40, 1, 0.5)(time), tilt: -4 }),
        seconds: 7,
        visible: (time) => time < 1.7,
        hand: (time, pan) => (time > from ? Math.max(10, pan - 0.06) : undefined),
      });
      expect(unexpectedAt).toBeGreaterThan(from);
      expect(unexpectedAt).toBeLessThan(from + 1.6);
    }
  });

  test("a hand that holds the head against both directions is a person", () => {
    const { unexpectedAt } = simulate({
      person: (time) => ({
        pan: between(12, 26, 1, 1)(time) - between(0, 28, 4, 1)(time),
        tilt: -4,
      }),
      seconds: 9,
      hand: () => 12,
    });
    expect(unexpectedAt).toBeGreaterThan(4);
    expect(unexpectedAt).toBeLessThan(6.5);
  });

  test("a hand counts too while the person is out of reach behind an obstacle", () => {
    const { unexpectedAt } = simulate({
      person: (time) => ({ pan: between(12, 50, 1, 2)(time), tilt: -4 }),
      seconds: 10,
      obstacle: 40,
      hand: (time, pan) => (time > 6 ? Math.max(28, pan - 0.06) : undefined),
    });
    expect(unexpectedAt).toBeGreaterThan(6);
    expect(unexpectedAt).toBeLessThan(7.5);
  });

  test("a hand that takes the head back while the person stays in sight is noticed", () => {
    const { unexpectedAt, trace } = simulate({
      person: (time) => ({ pan: between(12, 30, 0.5, 0.6)(time), tilt: -4 }),
      seconds: 4,
      hand: (time, pan) => (time > 1.4 ? Math.max(14, pan - 0.06) : undefined),
    });
    expect(unexpectedAt).toBeGreaterThan(1.4);
    expect(unexpectedAt).toBeLessThan(2.8);
    const until = trace.filter(({ at }) => at <= unexpectedAt!);
    expect(Math.max(...until.map(({ command }) => command.pan))).toBeLessThan(75);
  });
});
