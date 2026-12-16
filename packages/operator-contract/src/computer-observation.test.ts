import { expect, jest, test } from "bun:test";
import { computerObservation, consumeComputerObservation, desktopObservation } from "./index.ts";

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

test("the desktop lease covers a speech hold but still expires at native freshness", async () => {
  jest.useFakeTimers();
  try {
    const png = new Uint8Array([5]);
    let active = true;
    const token = desktopObservation({ png, data: {}, isCurrent: () => active });
    await consumeComputerObservation(
      token,
      async ({ isCurrent, signal }) => {
        jest.advanceTimersByTime(21_000);
        expect(signal.aborted).toBe(false);
        expect(isCurrent()).toBe(true);
        expect(png[0]).toBe(5);
        active = false;
        expect(isCurrent()).toBe(false);
        jest.advanceTimersByTime(99_000);
        expect(signal.aborted).toBe(true);
        expect(png[0]).toBe(0);
      },
      "desktop",
    );
  } finally {
    jest.useRealTimers();
  }
});

test("desktop metadata requires a fresh desktop token and cannot cross into a one-look grant", async () => {
  const data = { kind: "refused" };
  const make = (png?: Uint8Array) => desktopObservation({ data, png, isCurrent: () => true });
  const result = make();
  expect(() => JSON.stringify(result)).toThrow();
  expect(() => structuredClone(result)).toThrow();
  const claim = consumeComputerObservation(
    result,
    async (input) => {
      expect(input.png).toBeUndefined();
      return input.data;
    },
    "desktop",
  );
  expect(consumeComputerObservation(result, unused, "desktop")).toBeUndefined();
  expect(await claim).toBe(data);

  const first = new Uint8Array([5]);
  await expect(consumeComputerObservation(make(first), unused)).rejects.toThrow(
    "Wrong observation kind",
  );
  expect(first[0]).toBe(0);
  const second = new Uint8Array([6]);
  const look = computerObservation({ png: second, isCurrent: () => true });
  await expect(consumeComputerObservation(look, unused, "desktop")).rejects.toThrow(
    "Wrong observation kind",
  );
  expect(second[0]).toBe(0);
});
