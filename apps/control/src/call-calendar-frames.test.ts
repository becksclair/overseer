import { afterAll, expect, test } from "bun:test";
import type { SharedCalendar } from "./call-calendar-inbox.ts";
import { createControlService } from "./service.ts";

const SESSION = "calendar-call";
const closers: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const close of closers) await close();
});

type Received = SharedCalendar & { epoch: number; at: number };

async function setup(options: { throws?: boolean } = {}) {
  const received: Received[] = [];
  const errors: unknown[] = [];
  const session = { phoneCall: false, tier: "owner" as "owner" | "external_phone" };
  const service = createControlService({
    port: 0,
    authenticate: () => ({ kind: "device", deviceId: "phone-a" }),
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    isPhoneCallSession: () => session.phoneCall,
    sessionTrustTier: () => session.tier,
    onError: (error) => void errors.push(error),
    onCallCalendar(sessionId, epoch, snapshot, timeZone, scope) {
      expect(sessionId).toBe(SESSION);
      received.push({ epoch, snapshot, timeZone, scope, at: performance.now() });
      if (options.throws) throw new Error("delivery failed");
    },
  });
  closers.push(() => service.close());

  async function connect(type: "start" | "resume" = "start", bootstrap: object = {}) {
    const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: { Authorization: "Bearer phone" },
    } as never);
    const opened = Promise.withResolvers<{ connectionEpoch: number; callCalendar?: number }>();
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data));
      if (message.type === "session") opened.resolve(message);
      if (message.type === "error") opened.reject(new Error(String(data)));
    });
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    socket.send(
      JSON.stringify({
        type,
        ...(type === "resume" && { afterSequence: 0 }),
        sessionId: SESSION,
        provider: "openai",
        owner: "android",
        voiceCallId: crypto.randomUUID(),
        callCalendar: 1,
        ...bootstrap,
      }),
    );
    const { connectionEpoch: epoch, callCalendar } = await opened.promise;
    const send = (titles: string[], extra: object = {}) =>
      socket.send(
        JSON.stringify({
          type: "call.calendar",
          sessionId: SESSION,
          connectionEpoch: epoch,
          events: titles.map((title) => ({
            title,
            allDay: true,
            start: "2026-03-29",
            endExclusive: "2026-03-30",
          })),
          ...extra,
        }),
      );
    const end = () => send([], { shared: false });
    return { socket, epoch, callCalendar, send, end };
  }
  const titles = () =>
    received.map(({ snapshot }) => snapshot && snapshot.events.map((event) => event.title).join());
  const until = async (count: number) => {
    const deadline = Date.now() + 4_000;
    while (received.length < count && Date.now() < deadline) await Bun.sleep(10);
    expect(received).toHaveLength(count);
  };
  return { connect, received, titles, until, errors, session };
}

test.concurrent("one connection delivers each change, an empty calendar and the end of sharing", async () => {
  const { connect, received, titles, until } = await setup();
  const phone = await connect();
  expect(phone.callCalendar).toBe(1);
  phone.send(["Lunch"], { timeZone: "Europe/Madrid" });
  await until(1);
  phone.send(["Dinner"], { timeZone: "Not/AZone" });
  await until(2);
  phone.send([]);
  await until(3);
  phone.end();
  await until(4);
  phone.send(["Lunch"]);
  await until(5);
  expect(titles()).toEqual(["Lunch", "Dinner", "", null, "Lunch"]);
  expect(received.map(({ timeZone }) => timeZone)).toEqual([
    "Europe/Madrid",
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

test.concurrent("a flood keeps the newest valid state and limits deliveries", async () => {
  const { connect, received, titles, until } = await setup();
  const phone = await connect();
  for (let i = 0; i < 300; i++) phone.send([`Lunch ${i}`]);
  phone.send(["Ignored"], { events: [{ title: "No dates" }] });
  await until(2);
  expect(titles()).toEqual(["Lunch 0", "Lunch 299"]);
  expect(received[1]!.at - received[0]!.at).toBeGreaterThan(900);
  await Bun.sleep(1_100);
  expect(received).toHaveLength(2);
});

test.concurrent("the end of sharing drops a waiting change and is delivered at once", async () => {
  const { connect, received, titles, until } = await setup();
  const phone = await connect();
  phone.send(["Lunch"]);
  phone.send(["Dinner"]);
  phone.end();
  phone.end();
  await until(2);
  expect(received[1]!.at - received[0]!.at).toBeLessThan(900);
  await Bun.sleep(1_100);
  expect(titles()).toEqual(["Lunch", null]);
});

test.concurrent("a call that starts without sharing says so once", async () => {
  const { connect, titles, until } = await setup();
  const phone = await connect();
  phone.end();
  phone.end();
  await until(1);
  expect(titles()).toEqual([null]);
});

test.concurrent("only the current epoch of the session is accepted", async () => {
  const { connect, received, titles, until } = await setup();
  const first = await connect();
  first.send(["Wrong epoch"], { connectionEpoch: first.epoch + 1 });
  first.send(["Wrong session"], { sessionId: "other" });
  first.send(["Lunch"]);
  first.send(["Waiting when the connection was replaced"]);
  await until(1);
  const second = await connect("resume");
  first.send(["Stale connection"]);
  second.send(["Stale epoch"], { connectionEpoch: first.epoch });
  second.send(["Lunch"]);
  await until(2);
  await Bun.sleep(1_100);
  expect(titles()).toEqual(["Lunch", "Lunch"]);
  expect(received.map(({ epoch }) => epoch)).toEqual([first.epoch, second.epoch]);
});

test.concurrent("a closed connection delivers nothing it was still holding", async () => {
  const { connect, titles, until } = await setup();
  const phone = await connect();
  phone.send(["Lunch"]);
  phone.send(["Dinner"]);
  await until(1);
  phone.socket.close();
  await Bun.sleep(1_100);
  expect(titles()).toEqual(["Lunch"]);
});

test.concurrent.each([
  ["a phone call", { phoneCall: true }],
  ["someone other than the owner", { tier: "external_phone" as const }],
])("a session that becomes %s stops accepting changes, including a waiting one", async (_, to) => {
  const { connect, titles, until, session } = await setup();
  const phone = await connect();
  phone.send(["Lunch"]);
  phone.send(["Waiting"]);
  await until(1);
  Object.assign(session, to);
  phone.send(["Dinner"]);
  phone.end();
  await Bun.sleep(1_100);
  expect(titles()).toEqual(["Lunch"]);
  const next = await connect("resume");
  expect(next.callCalendar).toBeUndefined();
});

test.concurrent.each([
  ["without a voice call", { voiceCallId: undefined }],
  ["without asking for the calendar", { callCalendar: undefined }],
])("a connection %s cannot share", async (_, bootstrap) => {
  const { connect, received } = await setup();
  const phone = await connect("start", bootstrap);
  expect(phone.callCalendar).toBeUndefined();
  phone.send(["Lunch"]);
  phone.end();
  await Bun.sleep(100);
  expect(received).toHaveLength(0);
});

test.concurrent("a failed delivery is reported and later changes still arrive", async () => {
  const { connect, titles, until, errors } = await setup({ throws: true });
  const phone = await connect();
  phone.send(["Lunch"]);
  phone.send(["Dinner"]);
  await until(2);
  expect(titles()).toEqual(["Lunch", "Dinner"]);
  expect(errors).toHaveLength(2);
});

test.concurrent("hiding a calendar changes the scope, cancelling an event keeps it", async () => {
  const { connect, received, titles, until } = await setup();
  const both = "aaaaaaaaaaaaaaaa";
  const home = "bbbbbbbbbbbbbbbb";
  const phone = await connect();
  phone.send(["Lunch", "Review"], { scope: both });
  await until(1);
  phone.send(["Lunch"], { scope: both });
  await until(2);
  phone.send(["Lunch"], { scope: home });
  await until(3);
  phone.end();
  await until(4);
  const next = await connect("resume");
  next.send(["Lunch"], { scope: home });
  await until(5);
  expect(titles()).toEqual(["Lunch,Review", "Lunch", "Lunch", null, "Lunch"]);
  expect(received.map(({ scope }) => scope)).toEqual([both, both, home, undefined, home]);
});

test.concurrent("a waiting change keeps its own scope and a bad scope rejects the frame", async () => {
  const { connect, received, titles, until } = await setup();
  const phone = await connect();
  phone.send(["No scope"]);
  for (const scope of ["", "ABCDEF", "Home", "a".repeat(65), 12, null]) {
    phone.send(["Dinner"], { scope: "ab12" });
    phone.send(["Rejected"], { scope });
  }
  await until(2);
  expect(titles()).toEqual(["No scope", "Dinner"]);
  expect(received.map(({ scope }) => scope)).toEqual([undefined, "ab12"]);
});
