import { expect, test } from "bun:test";
import { createLegConnection } from "@overseer/ui/leg-connection";
import { stoppedClock } from "@overseer/test-support/clock";
import { healthThrough, watchServiceHealth } from "./service-health.ts";

const origin = "https://service.invalid";
const ok = { status: 200, data: { ok: true }, headers: {}, url: origin + "/health" };

test("a ready, quiet control connection needs no further probes until it disconnects", async () => {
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
  await clock.pass(60_000);
  expect(requests).toBe(1);
  ready = false;
  watch.controlChanged();
  await clock.pass(4001);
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

test("a queued message wakes on HTTP recovery even with uninterrupted control replies", async () => {
  using clock = stoppedClock();
  let http = true;
  let online = false;
  const connection = {};
  const leg = createLegConnection({
    async next() {
      if (!http) {
        watch.conversationReadFailed();
        throw new Error("offline");
      }
      return { sessionId: "one", provider: "openai", mode: "resume", afterSequence: 0 };
    },
    connect: async () => {},
    current: () => "one",
    connection: () => connection,
    named: () => "one",
    held: () => undefined,
    isAllowed: () => true,
  });
  const watch = watchServiceHealth(
    origin,
    (up) => {
      if (up && !online) leg.wake();
      online = up;
    },
    () => online,
    async () => {
      if (!http) throw new Error("offline");
      return ok;
    },
  );
  await clock.pass(1001);
  http = false;
  let sent = 0;
  const pending = leg.send(async () => ++sent);
  await clock.pass(33_000);
  expect(sent).toBe(0);
  http = true;
  await clock.pass(2000);
  expect(sent).toBe(1);
  await pending;
  await watch.stop();
});

test("probes end with the first one that reaches the daemon at another address", async () => {
  using clock = stoppedClock();
  let requests = 0;
  let online = false;
  const native = {
    // It chooses the address, as for every other request. The paired one does not answer.
    async getHealth() {
      requests++;
      return { ok: true };
    },
  };
  const watch = watchServiceHealth(
    origin,
    (up) => (online = up),
    () => online,
    healthThrough(native),
  );
  await clock.pass(61_000);
  expect(online).toBeTrue();
  expect(requests).toBe(1);
  await watch.stop();

  const main = await Bun.file(new URL("main.ts", import.meta.url)).text();
  expect(main).toContain(
    'Capacitor.getPlatform() === "android" ? healthThrough(Native) : undefined',
  );
});
