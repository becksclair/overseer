import { expect, test } from "bun:test";
import type { ConversationLeg } from "@overseer/protocol";
import { ownClock } from "@overseer/test-support/clock";
import { createLegConnection } from "./leg-connection.ts";

ownClock();

function setup() {
  const phone = {
    named: "one",
    isReachable: true,
    isAllowed: true,
    current: undefined as string | undefined,
    connected: [] as string[],
    asked: 0,
    onAsked: () => {},
  };
  const connection = createLegConnection({
    async next(): Promise<ConversationLeg> {
      phone.asked += 1;
      const sessionId = phone.named;
      phone.onAsked();
      if (!phone.isReachable) throw new Error("offline");
      return { sessionId, provider: "openai", mode: "resume", afterSequence: 0 };
    },
    async connect({ sessionId }) {
      phone.connected.push(sessionId);
      phone.current = sessionId;
    },
    current: () => phone.current,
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
