import { describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { isLockedIn, lockBeforeStart } from "./mac-lock.ts";

const registry = (locked: string) =>
  `+-o Root  <class IORegistryEntry, id 0x100000100, retain 25>\n    {\n      "IOKitBuildVersion" = "Darwin"\n      "IOConsoleLocked" = ${locked}\n    }\n`;

test("the registry says whether the screen is locked", () => {
  expect(isLockedIn(registry("Yes"))).toBe(true);
  expect(isLockedIn(registry("No"))).toBe(false);
  expect(isLockedIn("")).toBe(false);
});

/** macOS answers after a while, or never. */
function mac(state: { locked: boolean; answersAfter?: number }) {
  const asked: number[] = [];
  const start = Date.now();
  const before = lockBeforeStart(async () => {
    asked.push(Date.now() - start);
    const { locked, answersAfter = 0 } = state;
    await (answersAfter === Infinity ? new Promise(() => {}) : Bun.sleep(answersAfter));
    return locked;
  });
  return { ...before, asked, state };
}

describe("a lock from before the start", () => {
  ownClock();

  test("lasts until the owner unlocks the screen, and macOS is not asked after that", async () => {
    const { isLocked, unlocked, asked } = mac({ locked: true });
    expect(await isLocked()).toBe(true);
    expect(await isLocked()).toBe(true);
    unlocked();
    expect(await isLocked()).toBe(false);
    expect(asked).toHaveLength(2);
  });

  test("ends without word of an unlock once macOS says so", async () => {
    const { isLocked, state, asked } = mac({ locked: true });
    expect(await isLocked()).toBe(true);
    state.locked = false;
    expect(await isLocked()).toBe(false);
    // Electron tells of the next lock.
    state.locked = true;
    expect(await isLocked()).toBe(false);
    expect(asked).toHaveLength(2);
  });

  test("is asked for once at a time", async () => {
    const { isLocked, asked } = mac({ locked: true, answersAfter: 1_000 });
    const first = isLocked();
    await Bun.sleep(500);
    expect(await Promise.all([first, isLocked()])).toEqual([true, true]);
    expect(asked).toHaveLength(1);
    await isLocked();
    expect(asked).toHaveLength(2);
  });

  test("is over if the owner unlocks the screen before macOS answers", async () => {
    const { isLocked, unlocked } = mac({ locked: true, answersAfter: 1_000 });
    const answer = isLocked();
    unlocked();
    expect(await answer).toBe(false);
  });

  test.each([false, true])(
    "does not count after five seconds without an answer, if it did before: %p",
    async (wasLocked) => {
      const { isLocked, state, asked } = mac({ locked: true });
      if (wasLocked) expect(await isLocked()).toBe(true);
      state.answersAfter = Infinity;
      const start = Date.now();
      expect(await isLocked()).toBe(false);
      expect(Date.now() - start).toBe(5_000);
      const before = asked.length;
      expect(await isLocked()).toBe(false);
      expect(asked).toHaveLength(before);
    },
  );
});
