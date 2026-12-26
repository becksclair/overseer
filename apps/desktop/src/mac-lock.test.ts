import { expect, test } from "bun:test";
import { isLockedIn, lockBeforeStart } from "./mac-lock.ts";

const registry = (locked: string) =>
  `+-o Root  <class IORegistryEntry, id 0x100000100, retain 25>\n    {\n      "IOKitBuildVersion" = "Darwin"\n      "IOConsoleLocked" = ${locked}\n    }\n`;

test("the registry says whether the screen is locked", () => {
  expect(isLockedIn(registry("Yes"))).toBe(true);
  expect(isLockedIn(registry("No"))).toBe(false);
  expect(isLockedIn("")).toBe(false);
});

test("a lock from before the start lasts until the owner unlocks the screen", async () => {
  const before = lockBeforeStart(async () => true);
  expect(before.isLocked()).toBe(false);
  await before.known;
  expect(before.isLocked()).toBe(true);
  before.unlocked();
  expect(before.isLocked()).toBe(false);
});

test("an answer that comes after the owner has unlocked the screen is out of date", async () => {
  const answer = Promise.withResolvers<boolean>();
  const before = lockBeforeStart(() => answer.promise);
  before.unlocked();
  answer.resolve(true);
  await before.known;
  expect(before.isLocked()).toBe(false);
});
