import { expect, spyOn, test } from "bun:test";
import { growth } from "./growth.ts";

const count = (steps: number) => {
  let sum = 0;
  for (let step = 0; step < steps; step++) sum ^= step;
  return sum;
};

test("linear and quadratic work are told apart", async () => {
  expect(await growth(50_000, (size) => size, count)).toBeLessThan(8);
  expect(await growth(300, (size) => size * size, count)).toBeGreaterThan(8);
});

test("what it costs to prepare the work is not counted", async () => {
  const slowly = (size: number) => {
    count(size * size * 10);
    return size * 100;
  };
  expect(await growth(300, slowly, count)).toBeLessThan(8);
});

test("work that takes no time of this process is refused, not repeated for ever", async () => {
  using usage = spyOn(process, "cpuUsage").mockReturnValue({ user: 0, system: 0 });
  await expect(growth(1, (size) => size, count)).rejects.toThrow("no processor time");
  expect(usage).toHaveBeenCalled();
});
