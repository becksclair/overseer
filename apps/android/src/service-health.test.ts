import { expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { watchServiceHealth } from "./service-health.ts";

const origin = "https://service.invalid";
const ok = { status: 200, data: { ok: true }, headers: {}, url: origin + "/health" };

test("each interval with control traffic saves one probe, silence and disconnects restore it", async () => {
  using clock = stoppedClock();
  let ready = true;
  let requests = 0;
  let online = false;
  const watch = watchServiceHealth(
    origin,
    (up) => (online = up),
    () => ready && online,
    async () => {
      requests++;
      return ok;
    },
  );
  for (let i = 0; i < 30; i++) {
    watch.heardFromService();
    await clock.pass(2000);
  }
  expect(requests).toBe(1);
  await clock.pass(2000);
  expect(requests).toBe(2);

  watch.heardFromService();
  ready = false;
  await clock.pass(2000);
  expect(requests).toBe(3);
  await watch.stop();
  await clock.pass(4000);
  expect(requests).toBe(3);
});

test("a failed HTTP probe still gets a recovery edge, even while control works", async () => {
  using clock = stoppedClock();
  const results: boolean[] = [];
  const watch = watchServiceHealth(
    origin,
    (online) => results.push(online),
    () => results.at(-1) === true,
    async () => {
      if (!results.length) throw new Error("offline");
      return ok;
    },
  );
  watch.heardFromService();
  await clock.pass(2001);
  expect(results).toEqual([false, true]);
  await watch.stop();
});

test("signing out waits for the bounded native request and discards late results", async () => {
  using clock = stoppedClock();
  const results: boolean[] = [];
  const delayed = Promise.withResolvers<typeof ok>();
  const watch = watchServiceHealth(
    origin,
    (up) => results.push(up),
    () => false,
    () => delayed.promise,
  );
  await clock.pass(2001);
  expect(results).toEqual([false]);
  const pending = watch.stop();
  expect(pending).toBeDefined();
  delayed.resolve(ok);
  await pending;
  expect(results).toEqual([false]);
});
