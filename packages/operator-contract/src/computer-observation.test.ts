import { expect, jest, test } from "bun:test";
import { computerObservation, consumeComputerObservation } from "./index.ts";

const unused = async () => "unused";

test("observation authority is local to one identity and spent before the first await", async () => {
  const png = new Uint8Array([1, 2, 3]);
  const token = computerObservation({ png, isCurrent: () => true });
  expect(() => JSON.stringify(token)).toThrow();
  expect(() => structuredClone(token)).toThrow();
  expect(consumeComputerObservation({ ...(token as object) }, unused)).toBeUndefined();
  const result = consumeComputerObservation(token, async (input) => {
    expect(input.png).toBe(png);
    await Promise.resolve();
    throw new Error("failed");
  });
  expect(consumeComputerObservation(token, unused)).toBeUndefined();
  await expect(result).rejects.toThrow("failed");
  expect(png.some(Boolean)).toBe(false);
});

test("expiry erases a claimed observation and aborts its in-flight request", async () => {
  jest.useFakeTimers();
  try {
    const png = new Uint8Array([1]);
    const token = computerObservation({ png, isCurrent: () => true });
    const result = consumeComputerObservation(token, async ({ isCurrent, signal }) => {
      expect(isCurrent()).toBe(true);
      jest.advanceTimersByTime(20_000);
      expect(signal.aborted).toBe(true);
      expect(isCurrent()).toBe(false);
      expect(png[0]).toBe(0);
    });
    await result;
  } finally {
    jest.useRealTimers();
  }
});
