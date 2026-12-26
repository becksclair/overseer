import { expect, test } from "bun:test";
import { growth } from "./growth.ts";

const count = (steps: number) => {
  let sum = 0;
  for (let step = 0; step < steps; step++) sum ^= step;
  return sum;
};

test("linear and quadratic work are told apart", async () => {
  expect(await growth((size) => count(size), 50_000)).toBeLessThan(8);
  expect(await growth((size) => count(size * size), 300)).toBeGreaterThan(8);
});
