import { expect, test } from "bun:test";
import { createRange } from "./range.ts";

const count = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => `${from + index}`);
const ends = (items: readonly string[]) => [items[0], items.at(-1)];

test("a long chat opens at its end, and what arrives is laid out", () => {
  const range = createRange<string>((item) => item);
  expect(ends(range.apply(count(1, 300)))).toEqual(["261", "300"]);
  expect(range.above()).toBe(260);
  expect(range.apply(count(1, 301)).at(-1)).toBe("301");
  expect(range.apply([])).toEqual([]);
});

test("the reader gets older items, and none is lost when more of the history arrives", () => {
  const range = createRange<string>((item) => item);
  range.apply(count(101, 300));
  expect(range.older()).toBe(true);
  expect(ends(range.apply(count(101, 300)))).toEqual(["253", "300"]);
  expect(ends(range.apply(count(1, 300)))).toEqual(["253", "300"]);
  // The first item can become part of another one.
  const joined = count(1, 300).filter((item) => item !== "253");
  expect(range.apply(joined)).toHaveLength(48);
});

test("far items are left out, and come back on the way to the end", () => {
  const range = createRange<string>((item) => item);
  const all = count(1, 300);
  range.apply(all);
  range.older(20);
  expect(ends(range.apply(all))).toEqual(["253", "280"]);
  expect(range.reachesEnd()).toBe(false);
  // What arrives now is beyond what the reader sees.
  expect(range.apply(count(1, 310)).at(-1)).toBe("280");
  while (range.newer(4)) range.apply(all);
  expect(range.reachesEnd()).toBe(true);
  expect(range.shown().at(-1)).toBe("300");
  range.reset();
  expect(ends(range.apply(all))).toEqual(["261", "300"]);
});

test("a search result is laid out with what is around it", () => {
  const range = createRange<string>((item) => item);
  const all = count(1, 300);
  range.apply(all);
  range.around((item) => item === "50");
  expect(ends(range.apply(all))).toEqual(["42", "58"]);
  range.around((item) => item === "gone");
  expect(ends(range.apply(all))).toEqual(["42", "58"]);
  range.around((item) => item === "2");
  expect(ends(range.apply(all))).toEqual(["1", "10"]);
  expect(range.older()).toBe(false);
});

test("what a reader sees stays laid out, however much arrives and also if its first item goes", () => {
  const range = createRange<string>((item) => item);
  range.apply(count(1, 300));
  expect(ends(range.apply(count(1, 360), true, 120))).toEqual(["261", "360"]);
  // Only so many are laid out at once. The rest comes on the way to the end.
  expect(ends(range.apply(count(1, 900), true, 120))).toEqual(["261", "380"]);
  expect(range.reachesEnd()).toBe(false);
  const deleted = count(1, 900).filter((item) => Number(item) < 255 || Number(item) > 270);
  expect(range.apply(deleted, true, 120)).toContain("271");
  expect(range.apply(deleted, true, 120)).toContain("380");
});

test("a chat that was read anew and was empty in between begins at its end again", () => {
  const range = createRange<string>((item) => item);
  range.apply(count(1, 300));
  range.older();
  range.apply(count(1, 300));
  range.apply([]);
  expect(range.apply(count(1, 300)).at(-1)).toBe("300");
  expect(range.shown().length).toBeGreaterThan(40);
});
