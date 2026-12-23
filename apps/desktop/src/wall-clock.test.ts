import { afterEach, expect, spyOn, test } from "bun:test";
import { fromWallTime, toWallTime } from "./wall-clock.ts";

const spies: { mockRestore(): void }[] = [];
afterEach(() => spies.splice(0).forEach((spy) => spy.mockRestore()));

test("a frame keeps its age in a page whose clock stopped while the computer slept", () => {
  const sleptMs = 7 * 3_600_000;
  const page = performance.now();
  const main = page + sleptMs;
  const wall = Date.now();
  spies.push(spyOn(Date, "now").mockReturnValue(wall));
  const clock = spyOn(performance, "now").mockReturnValue(main);
  spies.push(clock);
  const sent = toWallTime(main - 80);

  clock.mockReturnValue(page);
  expect(page - fromWallTime(sent)).toBeCloseTo(80, 3);
  expect(toWallTime(fromWallTime(sent))).toBeCloseTo(sent, 3);
});
