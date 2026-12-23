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
  noise?: number;
  visible?: (seconds: number) => boolean;
  push?: (seconds: number) => number;
}) {
  const { person, seconds, zoom = 1, faceEveryMs = 67, latencyMs = 90, noise = 0.002 } = options;
  const tau = options.tau ?? 224;
  const delay = options.delay ?? 95;
  const start = { pan: 12, tilt: -4 };
  const follow = createOwnerFollow(start);
  const head = { ...start };
  const history: { at: number; pan: number; tilt: number }[] = [];
  const sent: (HeadAngles & { at: number })[] = [{ at: -1e9, ...start }];
  const pending: { due: number; run: () => void }[] = [];
  const trace: { at: number; x: number; y: number; head: HeadAngles; command: HeadAngles }[] = [];
  const began = 10_000;
  let seen = false;
  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 2;
  let unexpectedAt: number | undefined;

  for (let at = began; at < began + seconds * 1000; at += 1) {
    const time = (at - began) / 1000;
    const target = sent.findLast((command) => command.at <= at - delay)!;
    const push = options.push?.(time) ?? 0;
    for (const axis of ["pan", "tilt"] as const) {
      const change = ((target[axis] - head[axis]) * 1) / tau;
      head[axis] += Math.min(0.06, Math.max(-0.06, change));
    }
    const real = { pan: head.pan + push, tilt: head.tilt };
    history.push({ at, ...real });
    const where = person(time);
    const x = 0.5 - ((where.pan - real.pan) * zoom) / (1280 / 25);
    const y = 0.42 - ((where.tilt - real.tilt) * zoom) / (720 / 17.9);

    if (Math.floor(at / faceEveryMs) !== Math.floor((at - 1) / faceEveryMs)) {
      const inPicture = x > 0.05 && x < 0.95 && y > 0.1 && y < 0.9;
      const visible = inPicture && (options.visible?.(time) ?? true);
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
          if (visible) follow.see(box, at, at + latencyMs, zoom);
          else if (seen) follow.lost(at + latencyMs);
          seen = visible;
        },
      });
    }
    if (at % 35 === 0) {
      follow.measured("pan", at - 20, history.at(-20)?.pan ?? real.pan);
      follow.measured("tilt", at - 20, history.at(-20)?.tilt ?? real.tilt);
    }
    while (pending[0] && pending[0].due <= at) pending.shift()!.run();
    if (at % 30 === 0) {
      const command = follow.step(at);
      sent.push({ at, ...command });
      trace.push({ at: time, x, y, head: { ...real }, command });
      if (follow.unexpected(at)) unexpectedAt ??= time;
    }
  }
  return { trace, unexpectedAt };
}

const between = (from: number, to: number, start: number, seconds: number) => (time: number) => {
  const part = Math.min(1, Math.max(0, (time - start) / seconds));
  return from + (to - from) * (3 * part ** 2 - 2 * part ** 3);
};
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

  test("someone who jumps up out of the picture is caught, within a bound", () => {
    const { trace } = simulate({
      person: (time) => ({ pan: 12, tilt: -4 + between(0, 26, 0.5, 0.45)(time) }),
      seconds: 5,
    });
    expect(worst(trace.map(({ command }) => command.tilt + 4))).toBeLessThan(50);
    expect(Math.abs(trace.at(-1)!.y - 0.42)).toBeLessThan(0.06);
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
});
