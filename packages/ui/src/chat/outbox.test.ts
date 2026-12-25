import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { commandEnvelopeSchema } from "@overseer/protocol";
import {
  createOutbox,
  Interrupted,
  NeverArrived,
  type MessageCommand,
  type UnsentMessage,
  type UnsentStore,
} from "./outbox.ts";

ownClock();

/** A phone with its storage, and a daemon that takes messages while it can be reached. */
function setup(store: UnsentStore = memory()) {
  const phone = {
    isConnected: true,
    /** Sent, but the daemon's answer to it is lost with the connection. */
    losesAnswer: false,
    refuses: undefined as string | undefined,
    arrived: [] as string[],
    /** The chat has heard of these. */
    heard: new Set<string>(),
    /** The daemon forgot these commands, because it never had them. */
    unknown: new Set<string>(),
    settled: [] as string[],
  };
  const taken = new Set<string>();
  const files = new Map<string, string[]>();
  const outbox = createOutbox({
    store,
    canSend: () => phone.isConnected,
    hasArrived: ({ taskId }) => phone.heard.has(taskId),
    async prepare(message) {
      files.set(
        message.taskId,
        message.files.map(({ name }) => name),
      );
      return commandOf(message);
    },
    async send({ commandId, taskId, payload }) {
      await Bun.sleep(100);
      if (!phone.isConnected) throw new Interrupted("gone");
      if (phone.unknown.delete(commandId)) throw new NeverArrived("unknown");
      const { instruction } = payload;
      if (instruction === phone.refuses) throw new Error("Refused");
      if (!taken.has(commandId))
        phone.arrived.push([instruction, ...(files.get(taskId!) ?? [])].join(" + "));
      taken.add(commandId);
      if (!phone.losesAnswer) return;
      phone.isConnected = false;
      phone.losesAnswer = false;
      throw new Interrupted("gone");
    },
    onSettled: ({ text }, error) =>
      phone.settled.push(error === undefined ? text : `${text}: ${(error as Error).message}`),
    onChange() {},
  });
  const waiting = () => outbox.waiting().map(({ title }) => title);
  return { phone, outbox, waiting, store };
}
/** Storage that fails as often as it is told to. */
function memory() {
  let saved: UnsentMessage[] = [];
  const store = {
    failingLoads: 0,
    failingSaves: 0,
    async load() {
      if (store.failingLoads-- > 0) throw new Error("Aborted");
      store.failingLoads = 0;
      return saved;
    },
    async save(messages: readonly UnsentMessage[]) {
      const copy = messages.map((message) => ({ ...message }));
      if (store.failingSaves-- > 0) throw new Error("Aborted");
      store.failingSaves = 0;
      saved = copy;
    },
  };
  return store;
}
let commands = 0;
function commandOf({ taskId, text }: UnsentMessage): MessageCommand {
  const commandId = `command-${++commands}`;
  return commandEnvelopeSchema.parse({
    protocolVersion: 1,
    sessionId: "phone",
    provider: "openai",
    connectionEpoch: 1,
    eventId: commandId,
    commandId,
    taskId,
    source: "android",
    ingestionPolicy: "eligible",
    createdAt: new Date().toISOString(),
    type: "TaskSteer",
    payload: { instruction: text },
  }) as MessageCommand;
}

async function started(store?: UnsentStore) {
  const all = setup(store);
  await all.outbox.restore();
  return all;
}

test("a message goes at once, and what is written without a connection goes in order later", async () => {
  const { phone, outbox, waiting } = await started();
  outbox.add("Now", []);
  expect(waiting()).toEqual([]);
  await Bun.sleep(200);
  expect(phone.settled).toEqual(["Now"]);

  phone.isConnected = false;
  const one = outbox.add("One", [new File(["x"], "photo.jpg")]);
  outbox.add("Two", []);
  const taken = outbox.add("Never mind", []);
  expect(waiting()).toEqual(["One", "Two", "Never mind"]);
  expect(outbox.cancel(taken.taskId)).toBe(true);
  phone.isConnected = true;
  void outbox.flush();
  // It keeps its row until it arrived, and cannot be taken back any more.
  expect(waiting()).toEqual(["One", "Two"]);
  expect(outbox.cancel(one.taskId)).toBe(false);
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
  phone.heard.add(heard.taskId);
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
  expect(after.phone.arrived).toEqual([]);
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

test("a message that may have arrived goes again as exactly the same command, also after a restart", async () => {
  const { phone, outbox, store } = await started();
  phone.losesAnswer = true;
  outbox.add("Once", []);
  await Bun.sleep(1_000);
  const [kept] = await store.load();

  const after = setup(store);
  const again: MessageCommand[] = [];
  after.phone.isConnected = false;
  await after.outbox.restore();
  expect(after.outbox.has(kept!.taskId)).toBe(true);
  const sender = createOutbox({
    store,
    canSend: () => true,
    hasArrived: () => false,
    prepare: () => Promise.reject(new Error("It has a command already")),
    send: async (command) => again.push(command),
    onSettled() {},
    onChange() {},
  });
  await sender.restore();
  await Bun.sleep(100);
  expect(again).toEqual([kept!.command!]);
  expect(await store.load()).toEqual([]);
});

test("a command that certainly never arrived is replaced", async () => {
  const { phone, outbox } = await started();
  phone.unknown.add(`command-${commands + 1}`);
  outbox.add("Second try", []);
  await Bun.sleep(1_000);
  expect(phone.arrived).toEqual(["Second try"]);
  expect(phone.settled).toEqual(["Second try"]);
});

test("a message that is not stored yet is known as such, and storing it is tried again", async () => {
  const store = memory();
  const { phone, outbox } = await started(store);
  phone.isConnected = false;
  store.failingSaves = 2;
  const message = outbox.add("Keep this", []);
  await Bun.sleep(100);
  expect(outbox.unstored()).toEqual([message]);
  expect(await store.load()).toEqual([]);

  await Bun.sleep(5_000);
  expect(outbox.unstored()).toEqual([]);
  expect((await store.load()).map(({ text }) => text)).toEqual(["Keep this"]);
});

test("a stored message does not go with a command that is not stored", async () => {
  const store = memory();
  const { phone, outbox } = await started(store);
  phone.isConnected = false;
  outbox.add("Only once", []);
  await Bun.sleep(100);
  store.failingSaves = 1;
  phone.isConnected = true;
  void outbox.flush();
  await Bun.sleep(300);
  expect(phone.arrived).toEqual([]);
  await Bun.sleep(5_000);
  expect(phone.arrived).toEqual(["Only once"]);
});

test("what could not be read is not overwritten, and comes back once it can be", async () => {
  const store = memory();
  const before = await started(store);
  before.phone.isConnected = false;
  before.outbox.add("From before", []);
  await Bun.sleep(100);

  store.failingLoads = 3;
  const { phone, outbox } = setup(store);
  void outbox.restore();
  await Bun.sleep(100);
  // New messages do not wait for the storage.
  const fresh = outbox.add("New", []);
  expect(outbox.unstored()).toEqual([fresh]);
  await Bun.sleep(300);
  expect(phone.arrived).toEqual(["New"]);
  await Bun.sleep(5_000);
  expect(phone.arrived).toEqual(["New", "From before"]);
});
