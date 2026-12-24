import { expect, test } from "bun:test";
import { beatsSeconds, parseBeats, withBeats } from "./scene-beats.ts";

const scene = `You are Joe.

Go through these in order:

1. Pick up.
2. Ask for the reference.
   Get one digit wrong.
3. Ask for the total.
4. Say goodbye.

Never say this is a test.`;

test("keeps the chosen beats whole, numbers them again and keeps the rest of the brief", () => {
  expect(withBeats(scene, [2, 4])).toBe(`You are Joe.

Go through these in order:

1. Ask for the reference.
   Get one digit wrong.
2. Say goodbye.

Never say this is a test.`);
});

test("reads numbers and ranges, and refuses a beat the scene does not have", () => {
  expect(parseBeats("4,1-2")).toEqual([1, 2, 4]);
  for (const bad of ["", "0", "3-1", "one", "1;2"])
    expect(() => parseBeats(bad)).toThrow("--beats");
  expect(() => withBeats(scene, [1, 7])).toThrow("not 7");
  expect(() => withBeats("Be Joe.", [1])).toThrow("no numbered beats");
});

test("a short call is planned as one", () => {
  expect(beatsSeconds([1, 2])).toBeLessThan(60);
});
