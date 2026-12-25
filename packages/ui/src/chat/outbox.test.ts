import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { createOutbox, Interrupted, type UnsentMessage, type UnsentStore } from "./outbox.ts";

ownClock();

/** A phone with its storage, and a daemon that takes messages while it can be reached. */
function setup(store: UnsentStore = memory()) {
  const phone = {
    isConnected: true,
    /** Sent, but the daemon's answer to it is lost with the connection. */
    losesAnswer: false,
    refuses: undefined as string | undefined,
    arrived: [] as string[],
    arrivedIds: new Set<string>(),
    settled: [] as string[],
  };
  const outbox = createOutbox({
    store,
    canSend: () => phone.isConnected,
    hasArrived: ({ taskId }) => phone.arrivedIds.has(taskId),
    async send({ taskId, text, files }) {
      await Bun.sleep(100);
      if (!phone.isConnected) throw new Interrupted("gone");
      if (text === phone.refuses) throw new Error("Refused");
      phone.arrived.push([text, ...files.map(({ name }) => name)].join(" + "));
      phone.arrivedIds.add(taskId);
      if (!phone.losesAnswer) return;
      phone.isConnected = false;
      phone.losesAnswer = false;
      phone.arrivedIds.delete(taskId);
      throw new Interrupted("gone");
    },
    onSettled: ({ text }, error) =>
      phone.settled.push(error === undefined ? text : `${text}: ${(error as Error).message}`),
    onChange() {},
  });
  const waiting = () => outbox.waiting().map(({ title }) => title);
  return { phone, outbox, waiting, store };
}
function memory(): UnsentStore {
  let saved: UnsentMessage[] = [];
  return {
    load: async () => saved,
    save: async (messages) => void (saved = messages.map((message) => ({ ...message }))),
  };
}

async function started(store?: UnsentStore) {
  const all = setup(store);
  await all.outbox.restore();
  return all;
}

test("a message goes at once, and what is written without a connection goes in order later", async () => {
  const { phone, outbox, waiting } = await started();
  const first = outbox.add("Now", []);
  expect(outbox.sending).toBe(first);
  expect(waiting()).toEqual([]);
  await Bun.sleep(200);
  expect(phone.settled).toEqual(["Now"]);

  phone.isConnected = false;
  outbox.add("One", [new File(["x"], "photo.jpg")]);
  outbox.add("Two", []);
  const taken = outbox.add("Never mind", []);
  expect(waiting()).toEqual(["One", "Two", "Never mind"]);
  expect(outbox.cancel(taken.taskId)).toBe(true);
  phone.isConnected = true;
  void outbox.flush();
  // It keeps its row until it arrived, and cannot be taken back any more.
  expect(waiting()).toEqual(["One", "Two"]);
  expect(outbox.cancel(outbox.sending!.taskId)).toBe(false);
  await Bun.sleep(1_000);
  expect(phone.arrived).toEqual(["Now", "One + photo.jpg", "Two"]);
  expect(waiting()).toEqual([]);
});

test("a message whose connection breaks waits, and is not sent twice if it arrived", async () => {
  const { phone, outbox, waiting } = await started();
  const lost = outbox.add("Lost on its way", []);
  phone.isConnected = false;
  await Bun.sleep(1_000);
  expect(waiting()).toEqual(["Lost on its way"]);
  phone.isConnected = true;
  await outbox.flush();
  expect(phone.arrived).toEqual(["Lost on its way"]);
  expect(outbox.has(lost.taskId)).toBe(false);

  phone.losesAnswer = true;
  const heard = outbox.add("Arrived unheard", []);
  await Bun.sleep(1_000);
  expect(waiting()).toEqual(["Arrived unheard"]);
  phone.isConnected = true;
  phone.arrivedIds.add(heard.taskId);
  await outbox.flush();
  expect(phone.arrived).toEqual(["Lost on its way", "Arrived unheard"]);
  expect(phone.settled).toEqual(["Lost on its way", "Arrived unheard"]);
});

test("a refused message is handed back, and the next one still goes", async () => {
  const { phone, outbox } = await started();
  phone.refuses = "Too much";
  outbox.add("Too much", []);
  outbox.add("Fine", []);
  await Bun.sleep(1_000);
  expect(phone.settled).toEqual(["Too much: Refused", "Fine"]);
});

test("what was not sent is still there after the app was closed, until the device is signed out", async () => {
  const before = await started();
  before.phone.isConnected = false;
  before.outbox.add("Before", []);

  const after = setup(before.store);
  after.outbox.add("After", []);
  expect(after.outbox.sending).toBeUndefined();
  await after.outbox.restore();
  await Bun.sleep(1_000);
  expect(after.phone.arrived).toEqual(["Before", "After"]);
  expect(await after.store.load()).toEqual([]);

  after.phone.isConnected = false;
  after.outbox.add("Private", []);
  after.outbox.clear();
  expect(await after.store.load()).toEqual([]);
  expect(after.waiting()).toEqual([]);

  const signedOut = setup(before.store);
  before.outbox.add("Of the last owner", []);
  const restoring = signedOut.outbox.restore();
  signedOut.outbox.clear();
  await restoring;
  expect(signedOut.waiting()).toEqual([]);
  expect(await signedOut.store.load()).toEqual([]);
});
