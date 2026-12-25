import { describe, expect, test } from "bun:test";
import { onOwnClock, ownClock } from "./clock.ts";

/** The machine is busy with something else for this long. */
const stall = (ms: number) => Bun.sleepSync(ms);

describe("a test on its own clock", () => {
  const clock = ownClock();

  test("wakes on time however slow the machine is", async () => {
    const order: string[] = [];
    setTimeout(() => {
      stall(30);
      order.push("product at 10");
    }, 10);
    setTimeout(() => order.push("product at 20"), 20);

    const start = [Date.now(), performance.now()];
    await Bun.sleep(15);
    order.push("test at 15");
    stall(30);
    await Bun.sleep(10);
    expect(order).toEqual(["product at 10", "test at 15", "product at 20"]);
    expect([Date.now(), performance.now()].map((now, i) => Math.round(now - start[i]!))).toEqual([
      25, 25,
    ]);
  });

  test("lets a chain of work finish before time moves on", async () => {
    const order: string[] = [];
    setTimeout(async () => {
      for (let step = 0; step < 50; step++) await Promise.resolve();
      order.push("chain");
    }, 5);
    setTimeout(() => order.push("next millisecond"), 6);
    await Bun.sleep(10);
    expect(order).toEqual(["chain", "next millisecond"]);
  });

  test("stands still while something real is held", async () => {
    using server = Bun.serve({ port: 0, fetch: () => new Response("answer") });
    const start = Date.now();
    const signal = AbortSignal.timeout(1);
    const answer = await clock.hold(fetch(server.url).then((response) => response.text()));
    expect(answer).toBe("answer");
    expect(Date.now()).toBe(start);
    expect(signal.aborted).toBeFalse();
    await Bun.sleep(2);
    expect(signal.aborted).toBeTrue();
  });
});

test("only the part on its own clock leaves real time", async () => {
  const start = Date.now();
  await onOwnClock(async () => {
    await Bun.sleep(10_000);
    expect(Date.now() - start).toBeGreaterThanOrEqual(10_000);
  });
  expect(Date.now() - start).toBeLessThan(10_000);
});
