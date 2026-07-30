import { describe, expect, test } from "bun:test";
import { createBoundedLatestPublisher } from "./bounded-latest-publisher.ts";

describe("bounded latest publisher", () => {
  test("serializes delivery and publishes only the latest queued value after the interval", async () => {
    let now = 100;
    let scheduled: (() => void) | undefined;
    let resolveFirst: (() => void) | undefined;
    let inFlight = 0;
    let maximumInFlight = 0;
    const delivered: string[] = [];
    const publisher = createBoundedLatestPublisher<string>({
      intervalMs: 66,
      now: () => now,
      setTimer: (callback) => {
        scheduled = callback;
        return 1;
      },
      clearTimer: () => {
        scheduled = undefined;
      },
      deliver: async (value) => {
        delivered.push(value);
        inFlight += 1;
        maximumInFlight = Math.max(maximumInFlight, inFlight);
        if (value === "first") await new Promise<void>((resolve) => (resolveFirst = resolve));
        inFlight -= 1;
      },
      onScheduledError: (error) => {
        throw error;
      },
    });

    const first = publisher.request("first");
    await publisher.request("stale");
    await publisher.request("latest");
    expect(delivered).toEqual(["first"]);
    resolveFirst?.();
    await first;
    expect(scheduled).toBeDefined();

    now = 166;
    scheduled?.();
    await Promise.resolve();
    expect(delivered).toEqual(["first", "latest"]);
    expect(maximumInFlight).toBe(1);
  });

  test("reset cancels a queued trailing delivery", async () => {
    let scheduled: (() => void) | undefined;
    const delivered: string[] = [];
    const publisher = createBoundedLatestPublisher<string>({
      intervalMs: 66,
      now: () => 0,
      setTimer: (callback) => {
        scheduled = callback;
        return 1;
      },
      clearTimer: () => {
        scheduled = undefined;
      },
      deliver: async (value) => {
        delivered.push(value);
      },
      onScheduledError: (error) => {
        throw error;
      },
    });

    await publisher.request("first");
    await publisher.request("queued");
    expect(scheduled).toBeDefined();
    expect(publisher.reset()).toBe(1);
    expect(scheduled).toBeUndefined();
    expect(delivered).toEqual(["first"]);
  });

  test("assigns a fresh epoch after reset while an older delivery is in flight", async () => {
    let resolveFirst: (() => void) | undefined;
    let scheduled: (() => void) | undefined;
    const delivered: Array<{ value: string; epoch: number }> = [];
    const publisher = createBoundedLatestPublisher<string>({
      intervalMs: 0,
      now: () => 0,
      setTimer: (callback) => {
        scheduled = callback;
        return 1;
      },
      clearTimer: () => undefined,
      deliver: async (value, epoch) => {
        delivered.push({ value, epoch });
        if (value === "old") await new Promise<void>((resolve) => (resolveFirst = resolve));
      },
      onScheduledError: (error) => {
        throw error;
      },
    });

    const old = publisher.request("old");
    expect(publisher.reset()).toBe(1);
    await publisher.request("new");
    resolveFirst?.();
    await old;
    scheduled?.();
    await Promise.resolve();
    expect(delivered).toEqual([
      { value: "old", epoch: 0 },
      { value: "new", epoch: 1 },
    ]);
  });
});
