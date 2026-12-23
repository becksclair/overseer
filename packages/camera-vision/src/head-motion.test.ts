import { describe, expect, test } from "bun:test";
import { firstLook, nextLook, speedAfter, travelAfter } from "./head-motion.ts";

const watch = (place: (seconds: number) => number, seconds: number, everyMs = 33, error = 0) => {
  let motion = firstLook(0, place(0));
  for (let at = everyMs, look = 1; at <= seconds * 1000; at += everyMs, look += 1)
    motion = nextLook(motion, at, place(at / 1000) + (look % 2 ? error : -error));
  return motion;
};

describe("head motion", () => {
  test("learns a steady speed at either look rate, also from jittery looks", () => {
    for (const everyMs of [33, 67])
      for (const error of [0, 0.3]) {
        const motion = watch((time) => 20 * time, 1, everyMs, error);
        expect(Math.abs(motion.speed - 20), `${everyMs} ${error}`).toBeLessThan(2.5);
      }
  });

  test("knows where someone who walks on is 0.4 seconds later", () => {
    const motion = watch((time) => 20 * time, 1);
    const later = motion.angle + travelAfter(motion.speed, 400);
    expect(Math.abs(later - 20 * (motion.at / 1000 + 0.4))).toBeLessThan(1.5);
  });

  test("a sudden start is picked up within a quarter of a second", () => {
    const motion = watch((time) => 30 * Math.max(0, time - 1), 1.25);
    expect(motion.speed).toBeGreaterThan(20);
  });

  test("jitter alone is not a speed", () => {
    expect(Math.abs(watch(() => 5, 2, 33, 0.3).speed)).toBeLessThan(2);
  });

  test("a speed fades, and so does the travel it adds", () => {
    expect(speedAfter(20, 0)).toBe(20);
    expect(speedAfter(20, 4000)).toBeLessThan(5);
    expect(travelAfter(20, 100)).toBeCloseTo(2, 0);
    expect(travelAfter(20, 1e6)).toBeCloseTo(40, 0);
  });
});
