import { describe, expect, test } from "bun:test";
import { firstLook, nextLook, onward } from "./head-motion.ts";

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
    const later = motion.angle + onward(motion, 400).travel;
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
    const motion = { ...firstLook(0, 0), speed: 20 };
    expect(onward(motion, 0)).toEqual({ travel: 0, speed: 20 });
    expect(onward(motion, 4000).speed).toBeLessThan(5);
    expect(onward(motion, 100).travel).toBeCloseTo(2, 0);
    expect(onward(motion, 1e6).travel).toBeCloseTo(40, 0);
  });

  test("someone who brakes gets less far in either direction, and never goes back", () => {
    for (const direction of [-1, 1]) {
      const steady = { ...firstLook(0, 0), speed: 20 * direction };
      const travel = (change: number) =>
        onward({ ...steady, change: change * direction }, 400).travel * direction;
      expect(travel(-60)).toBeLessThan(travel(0) - 3);
      expect(travel(-1000)).toBe(0);
      expect(travel(60)).toBe(travel(0));
      expect(travel(-8)).toBe(travel(0));
    }
  });
});
