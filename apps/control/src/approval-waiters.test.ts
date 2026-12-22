import { expect, test } from "bun:test";
import { WaiterRegistry, sharedWaiterRegistry, waitForChange } from "./approval-waiters.ts";

test("a notify wakes every waiter on its key at once and leaves nothing registered", async () => {
  const waiters = new WaiterRegistry();
  const first = waiters.wait("a", { timeoutMs: 60_000 });
  const second = waiters.wait("a");
  const other = waiters.wait("b", { timeoutMs: 60_000 });
  expect(waiters.size()).toBe(3);

  // Both are woken inside the call, so no timer or poll stands between a decision and its reader.
  waiters.notify("a");
  expect(waiters.size()).toBe(1);
  const order: string[] = [];
  const nextTimer = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
    order.push("timer");
  });
  const woken = Promise.all([first, second]).then((outcomes) => {
    order.push(...outcomes);
  });
  await Promise.all([nextTimer, woken]);
  expect(order).toEqual(["notified", "notified", "timer"]);

  // A notify with nobody waiting is not remembered for a later wait.
  waiters.notify("missing");
  waiters.notifyAll();
  expect(await other).toBe("notified");
  expect(waiters.size()).toBe(0);
});

test("a timeout or abort ends one wait and removes its timer and listener", async () => {
  const waiters = new WaiterRegistry();
  expect(await waiters.wait("a", { timeoutMs: 5 })).toBe("timeout");
  expect(await waiters.wait("a", { timeoutMs: -10 })).toBe("timeout");
  expect(waiters.size()).toBe(0);

  const controller = new AbortController();
  const removed: string[] = [];
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.removeEventListener = ((type: string, listener: EventListener) => {
    removed.push(type);
    remove(type, listener);
  }) as typeof controller.signal.removeEventListener;
  const aborted = waiters.wait("a", { signal: controller.signal, timeoutMs: 60_000 });
  controller.abort();
  expect(await aborted).toBe("aborted");
  expect(removed).toEqual(["abort"]);
  expect(waiters.size()).toBe(0);

  expect(await waiters.wait("a", { signal: controller.signal })).toBe("aborted");
  expect(waiters.size()).toBe(0);

  // A notified wait detaches from its signal, so a later abort changes nothing.
  const later = new AbortController();
  const notified = waiters.wait("a", { signal: later.signal });
  waiters.notify("a");
  expect(await notified).toBe("notified");
  later.abort();
  expect(waiters.size()).toBe(0);
});

test("an infinite or missing timeout waits for a notify without a timer", async () => {
  const waiters = new WaiterRegistry();
  const timers: unknown[] = [];
  const original = globalThis.setTimeout;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    timers.push(args[1]);
    return original(...args);
  }) as typeof setTimeout;
  try {
    const forever = waiters.wait("a", { timeoutMs: Number.POSITIVE_INFINITY });
    const untimed = waiters.wait("a");
    const huge = waiters.wait("b", { timeoutMs: 10 * 2_147_483_647 });
    expect(timers).toEqual([2_147_483_647]);
    waiters.notifyAll();
    expect(await Promise.all([forever, untimed, huge])).toEqual([
      "notified",
      "notified",
      "notified",
    ]);
  } finally {
    globalThis.setTimeout = original;
  }
  expect(waiters.size()).toBe(0);
});

test("waitForChange ends on a notify, an abort, the deadline, or a caller that stopped caring", async () => {
  const waiters = new WaiterRegistry();
  let probes = 0;
  let current = true;
  const isCurrent = () => {
    probes += 1;
    return current;
  };

  const notified = waitForChange(waiters, "a", () => 60_000, { isCurrent });
  waiters.notify("a");
  expect(await notified).toBe("notified");
  expect(probes).toBe(2);

  expect(await waitForChange(waiters, "a", () => 0, { isCurrent })).toBe("timeout");
  expect(await waitForChange(waiters, "a", () => 5, { isCurrent })).toBe("timeout");

  const controller = new AbortController();
  const aborted = waitForChange(waiters, "a", () => 60_000, {
    isCurrent,
    signal: controller.signal,
  });
  controller.abort();
  expect(await aborted).toBe("aborted");

  // Zero periodic polling while idle: isCurrent() is not polled until notified.
  probes = 0;
  const stale = waitForChange(waiters, "a", () => 60_000, { isCurrent });
  await Bun.sleep(30);
  expect(probes).toBe(1);
  current = false;
  waiters.notify("a");
  expect(await stale).toBe("stale");
  expect(waiters.size()).toBe(0);
});

test("a shared registry is one per owner and namespace", () => {
  const owner = {};
  expect(sharedWaiterRegistry(owner, "x")).toBe(sharedWaiterRegistry(owner, "x"));
  expect(sharedWaiterRegistry(owner, "x")).not.toBe(sharedWaiterRegistry(owner, "y"));
  expect(sharedWaiterRegistry({}, "x")).not.toBe(sharedWaiterRegistry(owner, "x"));
});
