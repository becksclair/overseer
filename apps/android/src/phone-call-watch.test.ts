import { expect, test } from "bun:test";
import type { ActivePhoneCallSnapshot } from "@overseer/protocol";
import { stoppedClock } from "@overseer/test-support/clock";
import { watchServiceHealth } from "./service-health.ts";
import { watchPhoneCalls } from "./phone-call-live-client.ts";

const idle: ActivePhoneCallSnapshot = {
  active: false,
  phase: "idle",
  sessionId: null,
  callerNumber: null,
  callDirection: null,
  personaId: null,
  personaDisplayName: null,
  authState: null,
  startedAt: null,
  transcript: [],
  vocalis: { status: "disconnected" },
  recordCalls: false,
};
const active: ActivePhoneCallSnapshot = {
  ...idle,
  active: true,
  phase: "active",
  sessionId: "line",
};
const negotiated = { phoneCallAlerts: 1 } as const;

test("no periodic reads while idle, immediate start and full updates until the call ends", async () => {
  using clock = stoppedClock();
  let current = idle;
  const seen: ActivePhoneCallSnapshot[] = [];
  let reads = 0;
  const sync = watchPhoneCalls(
    {
      async getActiveCall() {
        reads++;
        if (reads === 2) throw new Error("temporary disconnect");
        return current;
      },
    },
    (value) => seen.push(value),
  );
  sync(negotiated);
  await clock.pass(60_000);
  expect(reads).toBe(1);
  current = active;
  sync(negotiated);
  expect(reads).toBe(2);
  await clock.pass(4001);
  current = idle;
  await clock.pass(60_000);
  expect(seen).toEqual([idle, active, active, idle]);
  expect(reads).toBe(5);
  sync({});
  await clock.pass(60_000);
  expect(reads).toBe(36);
  sync(undefined);
  await clock.pass(60_000);
  expect(reads).toBe(36);
});

test("a stale idle reply cannot hide a new call or stop a resumed connection", async () => {
  using clock = stoppedClock();
  const slow = Promise.withResolvers<ActivePhoneCallSnapshot>();
  let reads = 0;
  const seen: ActivePhoneCallSnapshot[] = [];
  const sync = watchPhoneCalls(
    { getActiveCall: async () => (++reads === 1 ? slow.promise : active) },
    (value) => seen.push(value),
  );
  sync(negotiated);
  sync(negotiated);
  slow.resolve(idle);
  await clock.pass(2001);
  expect(seen).toEqual([active, active]);
  sync(undefined);
  await clock.pass(60_000);
  expect(reads).toBe(3);
  sync(negotiated);
  await clock.pass(1);
  expect(reads).toBe(4);
  sync(undefined);
});

test("an idle minute costs only the initial snapshot and health probe together", async () => {
  using clock = stoppedClock();
  let requests = 0;
  let online = false;
  const watch = watchServiceHealth(
    "https://service.invalid",
    (up) => (online = up),
    () => online,
    async ({ url }) => {
      requests++;
      return { status: 200, data: { ok: true }, headers: {}, url };
    },
  );
  const sync = watchPhoneCalls(
    {
      async getActiveCall() {
        requests++;
        return idle;
      },
    },
    () => {},
  );
  sync(negotiated);
  await clock.pass(60_000);
  expect(requests).toBe(2);
  sync(undefined);
  await watch.stop();
  await clock.pass(60_000);
  expect(requests).toBe(2);
});
