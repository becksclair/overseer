import { expect, test } from "bun:test";
import type { ConversationLeg } from "@overseer/protocol";
import { ownClock } from "@overseer/test-support/clock";
import { createLegConnection } from "./leg-connection.ts";
import { Interrupted } from "./outbox.ts";

ownClock();

function setup() {
  const phone = {
    named: "one",
    isReachable: true,
    isAllowed: true,
    current: undefined as string | undefined,
    connection: undefined as object | undefined,
    held: undefined as string | undefined,
    /** The leg of a command that has no answer yet. The app stays there, whatever is named. */
    kept: undefined as string | undefined,
    connected: [] as string[],
    asked: 0,
    onAsked: () => {},
  };
  const connection = createLegConnection({
    async next(): Promise<ConversationLeg> {
      phone.asked += 1;
      const sessionId = phone.kept ?? phone.named;
      phone.onAsked();
      if (!phone.isReachable) throw new Error("offline");
      return { sessionId, provider: "openai", mode: "resume", afterSequence: 0 };
    },
    async connect({ sessionId }) {
      phone.connected.push(sessionId);
      phone.current = sessionId;
      phone.connection = {};
    },
    current: () => phone.current,
    connection: () => phone.connection,
    named: () => phone.named,
    held: () => phone.held,
    isAllowed: () => phone.isAllowed,
  });
  return { phone, connection };
}

test("the device connects to the leg it is given, and again only to another one", async () => {
  const { phone, connection } = setup();
  await connection.keep();
  expect(phone.connected).toEqual(["one"]);
  await connection.keep();
  expect(phone.asked).toBe(1);
  await connection.check();
  expect(phone.connected).toEqual(["one"]);
  phone.named = "two";
  await connection.check();
  expect(phone.connected).toEqual(["one", "two"]);
});

test("a first connection is tried until it works, at once when the network is back", async () => {
  const { phone, connection } = setup();
  phone.isReachable = false;
  const connecting = connection.keep();
  await Bun.sleep(4_000);
  // After 1 and 2 more seconds.
  expect(phone.asked).toBe(3);
  await Bun.sleep(600_000);
  const asked = phone.asked;
  expect(asked).toBeLessThan(30);
  phone.isReachable = true;
  connection.wake();
  await connecting;
  expect(phone.asked).toBe(asked + 1);
  expect(phone.connected).toEqual(["one"]);
});

test("a change while the daemon is asked is asked about again before connecting", async () => {
  const { phone, connection } = setup();
  phone.onAsked = () => {
    phone.onAsked = () => {};
    phone.named = "two";
    void connection.check();
  };
  await connection.check();
  expect(phone.connected).toEqual(["two"]);
});

test("nothing connects during a call or in the background", async () => {
  const { phone, connection } = setup();
  phone.isAllowed = false;
  await connection.check();
  expect(phone.asked).toBe(0);

  phone.isAllowed = true;
  phone.onAsked = () => {
    phone.isAllowed = false;
  };
  await connection.check();
  expect(phone.connected).toEqual([]);

  // Waiting for the next try ends, too.
  phone.isAllowed = true;
  phone.isReachable = false;
  phone.onAsked = () => {};
  const connecting = connection.check();
  await Bun.sleep(10);
  phone.isAllowed = false;
  connection.wake();
  await connecting;
  expect(phone.connected).toEqual([]);
});

test("a check says whether the leg is certain, also when a call ends the wait", async () => {
  const { phone, connection } = setup();
  expect(await connection.check()).toBe(true);

  // The daemon names another leg meanwhile, and nobody could ask it.
  phone.named = "two";
  phone.isReachable = false;
  const waiting = connection.check();
  await Bun.sleep(10);
  phone.isAllowed = false;
  connection.wake();
  expect(await waiting).toBe(false);

  phone.held = "two";
  expect(await connection.check()).toBe(true);
});

test("a check is not certain while the app stays on another leg than the one that is named", async () => {
  const { phone, connection } = setup();
  await connection.check();
  phone.kept = "one";
  phone.named = "two";
  expect(await connection.check()).toBe(false);
  expect(phone.connected).toEqual(["one"]);

  phone.kept = undefined;
  expect(await connection.check()).toBe(true);
  expect(phone.connected).toEqual(["one", "two"]);
});

test("a visit waits for the message that is on its way, and new ones wait for the visit", async () => {
  const { connection } = setup();
  const story: string[] = [];
  const step = (name: string) => async () => {
    story.push(`${name} begins`);
    await Bun.sleep(100);
    story.push(`${name} ends`);
  };
  const message = connection.send(step("message"));
  await Bun.sleep(10);
  const visit = connection.visit(step("visit"));
  await expect(connection.send(step("new message"))).rejects.toThrow(Interrupted);
  const again = connection.resend("one", step("message from before"));
  await Promise.all([message, visit, again]);
  expect(story).toEqual([
    "message begins",
    "message ends",
    "visit begins",
    "visit ends",
    "message from before begins",
    "message from before ends",
  ]);
});

test("a call gives up when nobody says where it belongs, and no visit begins meanwhile", async () => {
  const { phone, connection } = setup();
  phone.isReachable = false;
  const connected: string[] = [];
  const call = connection.call(15_000, async ({ sessionId }) => void connected.push(sessionId));
  await expect(connection.visit(async () => {})).rejects.toThrow("End the call first.");
  await expect(call).rejects.toThrow("out of reach");
  phone.isReachable = true;
  await Bun.sleep(60_000);
  expect(connected).toEqual([]);
  await connection.call(15_000, async ({ sessionId }) => void connected.push(sessionId));
  expect(connected).toEqual(["one"]);
});

test("a call has one limit for the answer and the connection, and asks no more after it", async () => {
  const { phone, connection } = setup();
  phone.isReachable = false;
  const from = Date.now();
  await expect(connection.call(15_000, async () => {})).rejects.toThrow("out of reach");
  const { asked } = phone;
  await Bun.sleep(100_000);
  expect(phone.asked).toBe(asked);

  phone.isReachable = true;
  const again = Date.now();
  const silent = new Promise<void>(() => {});
  await expect(connection.call(15_000, () => silent)).rejects.toThrow("out of reach");
  expect(Date.now() - again).toBeLessThan(15_100);
  expect(again - from).toBeGreaterThan(100_000);
});

test("a visit that waited does not begin after the device was signed out", async () => {
  const { connection } = setup();
  let finish!: () => void;
  const message = connection.send(() => new Promise<void>((resolve) => (finish = resolve)));
  await Bun.sleep(10);
  let hasBegun = false;
  const visit = connection.visit(async () => void (hasBegun = true));
  connection.forget();
  await expect(visit).rejects.toThrow("signed out");
  // The next enrolment does not wait for the last one.
  await expect(connection.send(async () => "sent")).resolves.toBe("sent");
  finish();
  await message;
  await Bun.sleep(10);
  expect(hasBegun).toBe(false);
});
