import { expect, spyOn, test } from "bun:test";
import { until } from "@overseer/test-support";
import { ownClock } from "@overseer/test-support/clock";
import { commandEnvelopeSchema } from "@overseer/protocol";
import { createDraft } from "./draft.ts";
import { createLegConnection } from "./leg-connection.ts";
import {
  createOutbox,
  deviceUnsentStore,
  Interrupted,
  NeverArrived,
  type MessageCommand,
  type UnsentMessage,
  type UnsentStore,
} from "./outbox.ts";

ownClock();

const OWNER = "enrolment-1";

/** A phone with its storage, and a daemon that takes messages while it can be reached. */
function setup(
  store: UnsentStore = memory(),
  texts = new Texts(),
  filesAreReferences = false,
  stage?: Parameters<typeof createOutbox>[0]["stage"],
) {
  const phone = {
    /** What is in the composer. */
    typed: "",
    /** The names of the files that are in it, or were. */
    files: [] as string[],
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
    /** Every command that was sent. */
    sent: [] as MessageCommand[],
    warnings: [] as string[],
    /** What the app does with a change. */
    onChange() {},
    /** The upload of the files, and how many are on their way. */
    upload: async () => {},
    uploading: 0,
    /** The types of the files that were uploaded. */
    types: [] as string[],
  };
  const draft = createDraft({
    storage: texts,
    key: "draft",
    text: () => phone.typed,
    files: () => phone.files,
    filesAreReferences,
  });
  const connection = {};
  const taken = new Set<string>();
  const files = new Map<string, string[]>();
  const outbox = createOutbox({
    store,
    stage,
    keep: draft.save,
    canSend: () => phone.isConnected,
    leg: createLegConnection({
      next: async () => ({
        sessionId: "phone",
        provider: "openai",
        mode: "resume",
        afterSequence: 0,
      }),
      async connect() {},
      current: () => "phone",
      connection: () => (phone.isConnected ? connection : undefined),
      named: () => "phone",
      held: () => undefined,
      isAllowed: () => phone.isConnected,
    }),
    async askElsewhere() {
      throw new Interrupted("This device has only one leg here");
    },
    hasArrived: ({ taskId }) => phone.heard.has(taskId),
    async prepare(message) {
      files.set(
        message.taskId,
        message.files.map(({ name }) => name),
      );
      phone.types.push(...message.files.map(({ type }) => type));
      phone.uploading++;
      await phone.upload().finally(() => phone.uploading--);
      return commandOf(message);
    },
    async deliver(command, begin) {
      begin();
      const { commandId, taskId, payload } = command;
      phone.sent.push(command);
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
    onChange: () => phone.onChange(),
    warn: (text) => phone.warnings.push(text),
  });
  const waiting = () =>
    outbox.waiting().map(({ title, isEnding }) => (isEnding ? `${title}: cancelling` : title));
  return {
    phone,
    outbox,
    waiting,
    store,
    texts,
    /** What the app does when it starts. */
    async start(owner = OWNER) {
      const kept = draft.open(owner);
      phone.typed = kept.text;
      if (draft.dropSent(await outbox.restore(owner, kept))) phone.typed = "";
    },
    type(text: string) {
      phone.typed = text;
      draft.save(outbox.unstored());
    },
    /** What the app does when the owner sends what they typed. */
    submit() {
      const text = phone.typed.trim();
      const ids = draft.take(text);
      phone.typed = "";
      return outbox.add(text, [], { ids });
    },
    signOut() {
      draft.forget();
      outbox.clear();
    },
  };
}
/** Small storage that can be full, which refuses to write and can still delete. */
class Texts {
  isFull = false;
  readonly kept = new Map<string, string>();
  getItem(key: string) {
    return this.kept.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.isFull) throw new DOMException("Full", "QuotaExceededError");
    this.kept.set(key, value);
  }
  removeItem(key: string) {
    this.kept.delete(key);
  }
  /** What is there if the app is closed now. */
  asOfNow() {
    const copy = new Texts();
    for (const [key, value] of this.kept) copy.setItem(key, value);
    return copy;
  }
}
/** Storage that fails as often as it is told to. */
function memory() {
  const saved = new Map<string, UnsentMessage[]>();
  const store = {
    failingLoads: 0,
    failingSaves: 0,
    async load(owner: string) {
      if (store.failingLoads-- > 0) throw new Error("Aborted");
      store.failingLoads = 0;
      return (saved.get(owner) ?? []).map((message) => Object.assign({}, message));
    },
    async save(owner: string, messages: readonly UnsentMessage[]) {
      const copy = messages.map((message) => ({ ...message }));
      if (store.failingSaves-- > 0) throw new Error("Aborted");
      store.failingSaves = 0;
      saved.clear();
      saved.set(owner, copy);
    },
    async clear() {
      if (store.failingSaves-- > 0) throw new Error("Aborted");
      store.failingSaves = 0;
      saved.clear();
    },
    /** Everything that somebody could read there. */
    left: () => Array.from(saved.values()).flatMap((all) => all.map(({ text }) => text)),
  };
  return store;
}
function commandOf({ taskId, commandId, text }: UnsentMessage): MessageCommand {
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

async function started(store?: UnsentStore, texts?: Texts, filesAreReferences?: boolean) {
  const all = setup(store, texts, filesAreReferences);
  await all.start();
  return all;
}

test("a message goes at once, and what is written without a connection goes in order later", async () => {
  const { phone, outbox, waiting } = await started();
  expect(outbox.isEmpty()).toBe(true);
  outbox.add("Now", []);
  expect(waiting()).toEqual([]);
  expect(outbox.isEmpty()).toBe(false);
  await Bun.sleep(200);
  expect(phone.settled).toEqual(["Now"]);
  expect(outbox.isEmpty()).toBe(true);

  phone.isConnected = false;
  const one = outbox.add("One", [new File(["x"], "photo.jpg")]);
  outbox.add("Two", []);
  const taken = outbox.add("Never mind", []);
  expect(waiting()).toEqual(["One", "Two", "Never mind"]);
  expect(await outbox.cancel(taken.taskId)).toBe(true);
  phone.isConnected = true;
  void outbox.flush();
  await Bun.sleep(10);
  // It keeps its row until it arrived, and cannot be taken back any more.
  expect(waiting()).toEqual(["One", "Two"]);
  expect(await outbox.cancel(one.taskId)).toBe(false);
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

test("a message that cannot go is tried less and less often, and at once when the app calls", async () => {
  const { phone, outbox } = await started();
  let isBroken = true;
  let tries = 0;
  phone.upload = async () => {
    tries++;
    if (isBroken) throw new Interrupted("The daemon has a problem");
  };
  const { taskId } = outbox.add("Book the ferry", []);
  outbox.add("And a cabin", []);
  await Bun.sleep(10_000);
  expect(tries).toBe(5);
  await Bun.sleep(120_000);
  expect(tries).toBeLessThan(12);

  // The connection is back.
  let before = tries;
  void outbox.flush();
  await Bun.sleep(1);
  expect(tries).toBe(before + 1);

  // The next message does not have to wait for the one that is taken back.
  await Bun.sleep(1_000);
  isBroken = false;
  before = tries;
  expect(await outbox.cancel(taskId)).toBe(true);
  await Bun.sleep(200);
  expect(tries).toBe(before + 1);
  expect(phone.arrived).toEqual(["And a cabin"]);
});

test("a call of the app during an attempt that fails later is not forgotten", async () => {
  const { phone, outbox } = await started();
  let isBroken = true;
  phone.upload = async () => {
    if (!isBroken) return;
    await Bun.sleep(1_000);
    throw new Interrupted("The connection is gone");
  };
  outbox.add("Book the ferry", []);
  await Bun.sleep(120_000);
  while (phone.uploading === 0) await Bun.sleep(100);
  isBroken = false;
  void outbox.flush();
  await Bun.sleep(2_000);
  expect(phone.arrived).toEqual(["Book the ferry"]);
});

test("a refused message is handed back, and the next one still goes", async () => {
  const { phone, outbox } = await started();
  phone.refuses = "Too much";
  outbox.add("Too much", []);
  outbox.add("Fine", []);
  await Bun.sleep(1_000);
  expect(phone.settled).toEqual(["Too much: Refused", "Fine"]);
});

test("a request that is sent again is on its way until it is settled, also after a restart", async () => {
  const store = memory();
  const texts = new Texts();
  const { phone, outbox } = await started(store, texts);
  phone.isConnected = false;
  outbox.sendAgain("task-before", "Order the kettle");
  outbox.sendAgain("task-before", "Order the kettle");
  expect([...outbox.repeating()]).toEqual(["task-before"]);
  await Bun.sleep(100);

  const next = await started(store, texts.asOfNow());
  expect([...next.outbox.repeating()]).toEqual(["task-before"]);
  await Bun.sleep(1_000);
  expect(next.phone.settled).toEqual(["Order the kettle"]);
  expect([...next.outbox.repeating()]).toEqual([]);
});

test("what was not sent is still there after the app was closed, until the device is signed out", async () => {
  const before = await started();
  before.phone.isConnected = false;
  before.outbox.add("Before", []);

  const after = setup(before.store);
  after.outbox.add("After", []);
  expect(after.phone.arrived).toEqual([]);
  await after.start();
  await Bun.sleep(1_000);
  expect(after.phone.arrived).toEqual(["Before", "After"]);
  expect(await after.store.load(OWNER)).toEqual([]);

  after.phone.isConnected = false;
  after.outbox.add("Private", []);
  after.outbox.clear();
  expect(await after.store.load(OWNER)).toEqual([]);
  expect(after.waiting()).toEqual([]);

  const signedOut = setup(before.store);
  before.outbox.add("Of the last owner", []);
  const restoring = signedOut.start();
  signedOut.outbox.clear();
  await restoring;
  expect(signedOut.waiting()).toEqual([]);
  expect(await signedOut.store.load(OWNER)).toEqual([]);
});

test("a message that may have arrived goes again as exactly the same command, also after a restart", async () => {
  const { phone, outbox, store } = await started();
  phone.losesAnswer = true;
  const { taskId, commandId } = outbox.add("Once", []);
  await Bun.sleep(1_000);
  expect(await store.load(OWNER)).toEqual([expect.objectContaining({ taskId, commandId })]);

  const after = await started(store);
  await Bun.sleep(1_000);
  expect(after.phone.sent).toEqual(phone.sent.slice(0, 1));
  expect(await store.load(OWNER)).toEqual([]);
});

test("a command that certainly never arrived goes anew, with the same ID", async () => {
  const { phone, outbox } = await started();
  const ids = { taskId: "task", commandId: "command" };
  phone.unknown.add("command");
  outbox.add("Second try", [], { ids });
  await Bun.sleep(1_000);
  expect(phone.sent.map(({ commandId }) => commandId)).toEqual(["command", "command"]);
  expect(phone.sent[1]).not.toBe(phone.sent[0]!);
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
  expect(outbox.unstored()).toEqual({ messages: [message], dropped: [] });
  expect(await store.load(OWNER)).toEqual([]);

  await Bun.sleep(5_000);
  expect(outbox.unstored()).toEqual({ messages: [], dropped: [] });
  expect((await store.load(OWNER)).map(({ text }) => text)).toEqual(["Keep this"]);
});

test("a message goes also if no storage takes it, and sent again after that it is the same", async () => {
  const store = memory();
  const texts = new Texts();
  // Something was typed before the app was closed for the first time, too.
  (await started(store, texts)).type("Book the");
  const before = await started(store, texts);
  before.type("Book the table");
  store.failingSaves = Infinity;
  texts.isFull = true;
  before.phone.losesAnswer = true;
  before.submit();
  await Bun.sleep(300);
  expect(before.phone.arrived).toEqual(["Book the table"]);
  expect(before.phone.warnings).toHaveLength(1);

  // The app was closed. All that is left is what was typed.
  const after = await started(memory(), texts);
  expect(after.phone.typed).toBe("Book the table");
  after.submit();
  await Bun.sleep(300);
  expect(after.phone.sent[0]!.commandId).toBe(before.phone.sent[0]!.commandId);
  expect(after.phone.sent[0]!.taskId).toBe(before.phone.sent[0]!.taskId);
});

test("what the storage does not take is in the draft, with the command it went with", async () => {
  const store = memory();
  const texts = new Texts();
  const before = await started(store, texts);
  store.failingSaves = Infinity;
  before.type("Water the plants");
  before.phone.losesAnswer = true;
  before.submit();
  before.type("Something else");
  await Bun.sleep(300);

  const left = texts.asOfNow();
  const after = await started(memory(), left);
  // It is on its way again, and not in the composer as well.
  expect(after.phone.typed).toBe("Something else");
  await Bun.sleep(300);
  expect(after.phone.sent).toEqual(before.phone.sent.slice(0, 1));
  await Bun.sleep(1_000);
  expect(left.getItem("draft")).not.toContain("Water");
});

test("a message is never in the composer and among those that wait", async () => {
  const store = memory();
  const texts = new Texts();
  const before = await started(store, texts);
  before.phone.isConnected = false;
  before.type("Only once");
  // The app is closed after the storage has it and before the draft is written again.
  texts.isFull = true;
  const { taskId } = before.submit();
  const left = texts.asOfNow();
  await Bun.sleep(100);
  expect(left.getItem("draft")).toContain("Only once");

  const after = setup(store, left);
  after.phone.isConnected = false;
  await after.start();
  expect(after.phone.typed).toBe("");
  expect(after.waiting()).toEqual(["Only once"]);
  expect(after.outbox.has(taskId)).toBe(true);
});

test("an edited text is another message than the one it was before", async () => {
  const texts = new Texts();
  (await started(memory(), texts)).type("Call Mira");
  const ids: string[] = [];
  for (const text of ["Call Mira", "Call Mira ", "Call Mira at noon"]) {
    const after = await started(memory(), texts.asOfNow());
    after.type(text);
    after.submit();
    await Bun.sleep(300);
    ids.push(after.phone.sent[0]!.commandId);
  }
  expect(ids[1]).toBe(ids[0]!);
  expect(ids[2]).not.toBe(ids[0]!);
});

test("a message that lost its files is handed back instead of going without them", async () => {
  const store = memory();
  const texts = new Texts();
  const before = await started(store, texts);
  before.phone.isConnected = false;
  store.failingSaves = Infinity;
  before.outbox.add("Look at this", [new File(["x"], "photo.jpg")]);

  const after = await started(memory(), texts);
  await Bun.sleep(300);
  expect(after.phone.sent).toEqual([]);
  expect(after.phone.settled).toEqual([
    "Look at this: The files of this message were lost. Add them again or remove them, then send it.",
  ]);
});

test("a message is cancelled once nothing can bring it back, and cannot go before that", async () => {
  const store = memory();
  const texts = new Texts();
  const { phone, outbox, waiting } = await started(store, texts);
  phone.isConnected = false;
  const message = outbox.add("Never mind", []);
  outbox.add("Still wanted", []);
  await Bun.sleep(100);
  store.failingSaves = 2;
  texts.isFull = true;
  let isCancelled = false;
  void outbox.cancel(message.taskId).then((done) => (isCancelled = done));
  await Bun.sleep(100);
  expect(isCancelled).toBe(false);
  expect(waiting()).toEqual(["Never mind: cancelling", "Still wanted"]);
  phone.isConnected = true;
  void outbox.flush();
  await Bun.sleep(5_000);
  expect(isCancelled).toBe(true);
  expect(phone.arrived).toEqual(["Still wanted"]);
  expect(waiting()).toEqual([]);
});

test("a message stays cancelled after a restart although the storage still has it", async () => {
  const store = memory();
  const texts = new Texts();
  const before = await started(store, texts);
  before.phone.isConnected = false;
  const message = before.outbox.add("Never mind", []);
  await Bun.sleep(100);
  store.failingSaves = 1;
  expect(await before.outbox.cancel(message.taskId)).toBe(true);
  expect(await store.load(OWNER)).toHaveLength(1);

  const after = await started(store, texts);
  await Bun.sleep(1_000);
  expect(after.phone.sent).toEqual([]);
  expect(await store.load(OWNER)).toEqual([]);
  expect(texts.getItem("draft")).toBeNull();
});

test("nothing that the app does with a message stops the ones after it", async () => {
  const { phone, outbox } = await started();
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    phone.onChange = () => {
      throw new DOMException("Full", "QuotaExceededError");
    };
    outbox.add("One", []);
    outbox.add("Two", []);
    await Bun.sleep(1_000);
    expect(phone.arrived).toEqual(["One", "Two"]);
    expect(errors).toHaveBeenCalled();
  } finally {
    errors.mockRestore();
  }
});

test("new messages wait for the older ones that cannot be read yet", async () => {
  const store = memory();
  const before = await started(store);
  before.phone.isConnected = false;
  before.outbox.add("From before", []);
  await Bun.sleep(100);

  store.failingLoads = 3;
  const { phone, outbox, start } = setup(store);
  void start();
  outbox.add("New", []);
  await Bun.sleep(1_000);
  expect(phone.arrived).toEqual([]);
  await Bun.sleep(4_000);
  expect(phone.arrived).toEqual(["From before", "New"]);
  expect(phone.warnings).toEqual([]);
});

test("they do not wait forever, and the owner is told", async () => {
  const store = memory();
  const before = await started(store);
  before.phone.isConnected = false;
  before.outbox.add("From before", []);
  await Bun.sleep(100);

  store.failingLoads = 7;
  const { phone, outbox, start } = setup(store);
  void start();
  outbox.add("New", []);
  await Bun.sleep(11_000);
  expect(phone.arrived).toEqual(["New"]);
  expect(phone.warnings).toEqual([
    "Messages from before could not be read yet. New ones go first, and the older ones follow.",
  ]);
  await Bun.sleep(60_000);
  // What could not be read was not overwritten.
  expect(phone.arrived).toEqual(["New", "From before"]);
});

test("nothing of an enrolment goes to the next one, also if it cannot be deleted", async () => {
  const store = memory();
  const texts = new Texts();
  const before = await started(store, texts);
  before.phone.isConnected = false;
  before.type("Half a thought");
  before.outbox.add("Private", []);
  await Bun.sleep(100);
  store.failingSaves = Infinity;
  // Not even the draft can be deleted.
  texts.removeItem = () => {
    throw new Error("Aborted");
  };
  before.signOut();
  expect(before.waiting()).toEqual([]);
  await Bun.sleep(100);
  expect(await store.load(OWNER)).toHaveLength(1);
  store.failingSaves = 0;

  const after = setup(store, texts);
  await after.start("enrolment-2");
  await Bun.sleep(1_000);
  expect(after.phone.sent).toEqual([]);
  expect(after.phone.typed).toBe("");
  after.outbox.add("Mine", []);
  await Bun.sleep(100);
  // The first thing that is stored removes it.
  expect(await store.load(OWNER)).toEqual([]);
});

test("a message that was on its way at sign-out does not hold up those of the next enrolment", async () => {
  const { phone, outbox, start, signOut } = await started();
  outbox.add("Old", []);
  await Bun.sleep(50);
  signOut();
  await start("enrolment-2");
  outbox.add("New", []);
  await Bun.sleep(120);
  expect(phone.settled).toEqual(["New"]);
});

test("what is left of an enrolment is deleted once the storage works, also at the next start", async () => {
  const store = memory();
  const before = await started(store);
  before.phone.isConnected = false;
  before.outbox.add("Private", []);
  await Bun.sleep(50);
  expect(store.left()).toEqual(["Private"]);
  store.failingSaves = 3;
  before.signOut();
  await Bun.sleep(100);
  expect(store.left()).toEqual(["Private"]);
  await Bun.sleep(5_000);
  expect(store.left()).toEqual([]);

  // Closed before that worked, the app starts without an enrolment.
  const again = await started(store);
  again.phone.isConnected = false;
  again.outbox.add("Private too", []);
  await Bun.sleep(50);
  setup(store).outbox.clear();
  await Bun.sleep(50);
  expect(store.left()).toEqual([]);
});

test("the names of files that were with a text are known after a restart", async () => {
  const texts = new Texts();
  const before = await started(memory(), texts);
  // Two different files can have the same name.
  before.phone.files = ["map.txt", "map.txt"];
  before.type("Is this the pier?");
  const draft = createDraft({ storage: texts, key: "draft", text: () => "", files: () => [] });
  expect(draft.hasUnsentForAnotherOwner(OWNER)).toBe(false);
  expect(draft.hasUnsentForAnotherOwner(undefined)).toBe(true);
  expect(draft.hasUnsentForAnotherOwner("enrolment-2")).toBe(true);
  expect(draft.open(OWNER)).toMatchObject({
    text: "Is this the pier?",
    lostFiles: ["map.txt", "map.txt"],
  });
  expect(draft.open("enrolment-2")).toMatchObject({ text: "", lostFiles: [] });
});

/** The window opens again at once after a message with a file, which nothing has stored yet. */
async function reopenedWhileStoring(file: File, filesAreReferences: boolean) {
  const store = memory();
  const texts = new Texts();
  const before = await started(store, texts, filesAreReferences);
  before.phone.isConnected = false;
  store.save = () => new Promise(() => {});
  before.outbox.add("Is this the pier?", [file]);
  expect(before.waiting()).toEqual(["Is this the pier?"]);
  expect(store.left()).toEqual([]);

  const after = await started(memory(), texts.asOfNow(), filesAreReferences);
  await Bun.sleep(1_000);
  return after;
}

test("a reference to a file is not lost if the window opens again before it is stored", async () => {
  const file = new File([], "map.txt", { type: "picked-1" });
  const { phone, outbox } = await reopenedWhileStoring(file, true);
  expect(phone.settled).toEqual(["Is this the pier?"]);
  expect(phone.arrived).toEqual(["Is this the pier? + map.txt"]);
  expect(phone.types).toEqual(["picked-1"]);
  expect(outbox.isEmpty()).toBe(true);
});

test("an app that cannot read references still knows from the draft which files a message had", async () => {
  const texts = new Texts();
  const { phone, outbox } = await started(memory(), texts, true);
  phone.isConnected = false;
  outbox.add("Is this the pier?", [new File([], "map.txt", { type: "picked-1" })]);
  const { messages } = JSON.parse(texts.getItem("draft")!);
  expect(messages).toMatchObject([{ text: "Is this the pier?", files: ["map.txt"] }]);
});

test("a file itself does not fit in the draft, and the message says that it is missing", async () => {
  const { phone } = await reopenedWhileStoring(new File(["x"], "map.txt"), false);
  expect(phone.arrived).toEqual([]);
  expect(phone.settled).toEqual([
    "Is this the pier?: The files of this message were lost. Add them again or remove them, then send it.",
  ]);
});

const request = (result: unknown, error?: Error) =>
  Object.assign(new EventTarget(), { result, error });
const tell = (target: EventTarget, what: string) =>
  setTimeout(() => target.dispatchEvent(new Event(what)), 1);
/** A database of which only the parts that `deviceUnsentStore` uses exist. */
function fakeDatabase() {
  /** By owner and position. */
  const kept = new Map<string, UnsentMessage>();
  const database = {
    /** Storing fails, and the transaction never ends, as in WebKit. */
    refusesWrites: false,
    abortsWrites: false,
    aborted: 0,
    commitsAfterError: false,
    abortThrows: false,
    /** Storing fails at once, before there is a request, after so many records. */
    throwsAfter: Infinity,
    /** A transaction ends, and nobody is told. */
    isMute: false,
    isSilent: false,
    /** Connections that nobody closed. One with a transaction that did not end blocks the others. */
    open: 0,
    kept,
  };
  const connect = () => ({
    transaction(_name: string, mode: IDBTransactionMode) {
      /** What will be kept once the transaction is complete, also after the connection is closed. */
      const next = new Map(kept);
      let isOver = false;
      const end = (answer: ReturnType<typeof request>) => {
        tell(answer, answer.error ? "error" : "success");
        if (answer.error) {
          isOver = true;
          tell(transaction, "error");
        }
        return answer;
      };
      const store = {
        getAll: (owner: string) =>
          end(
            request(
              Array.from(next)
                .filter(([key]) => key.startsWith(`${owner}/`))
                .map(([, message]) => message),
            ),
          ),
        clear: () => end(request(next.clear())),
        put(message: UnsentMessage, [owner, position]: [string, number]) {
          if (next.size >= database.throwsAfter)
            throw new DOMException("No copy", "DataCloneError");
          if (database.refusesWrites) return end(request(undefined, new Error("Cannot store it")));
          next.set(`${owner}/${position}`, message);
          if (database.abortThrows) throw new Error("Write already committing");
          if (database.commitsAfterError) tell(transaction, "error");
          return end(request(position));
        },
      };
      const transaction = Object.assign(new EventTarget(), {
        error: null,
        objectStore: () => store,
        abort() {
          if (database.abortThrows) throw new DOMException("Committing", "InvalidStateError");
          isOver = true;
          database.aborted++;
          tell(transaction, "abort");
        },
      });
      setTimeout(() => {
        if (isOver) return;
        if (mode === "readwrite" && database.abortsWrites) return transaction.abort();
        kept.clear();
        for (const [key, value] of next) kept.set(key, value);
        if (!database.isMute) transaction.dispatchEvent(new Event("complete"));
      }, 2);
      return transaction;
    },
    close: () => void database.open--,
  });
  const indexedDB = {
    open() {
      const opening = request(connect());
      if (!database.isSilent && database.open === 0) {
        database.open++;
        tell(opening, "success");
      }
      return opening;
    },
  };
  const IDBKeyRange = { bound: ([owner]: [string, number]) => owner };
  const parts = Object.entries({ indexedDB, IDBKeyRange });
  for (const [name, value] of parts)
    Object.defineProperty(globalThis, name, { value, configurable: true });
  const restore = () => {
    for (const [name] of parts) Reflect.deleteProperty(globalThis, name);
  };
  return Object.assign(database, { [Symbol.dispose]: restore });
}

test("a message that cannot be stored stays with its file, and stops nobody else", async () => {
  using database = fakeDatabase();
  database.refusesWrites = true;
  const { phone, outbox, waiting } = await started(deviceUnsentStore());
  phone.isConnected = false;
  outbox.add("Is this the pier?", [new File(["x"], "map.txt")]);
  await Bun.sleep(100);
  expect(waiting()).toEqual(["Is this the pier?"]);
  expect(database.open).toBe(0);
  phone.isConnected = true;
  void outbox.flush();
  await Bun.sleep(4_000);
  expect(phone.arrived).toEqual(["Is this the pier? + map.txt"]);
  phone.isConnected = false;
  database.refusesWrites = false;
  outbox.add("And after it", []);
  await until(() => database.kept.size, "write after the unanswered transaction");
  expect(Array.from(database.kept.values())).toMatchObject([{ text: "And after it" }]);
  outbox.clear();
  await Bun.sleep(100);
  expect(database.kept.size).toBe(0);
});

test("a write that fails half way leaves what was stored before", async () => {
  using database = fakeDatabase();
  const store = deviceUnsentStore();
  const [one, two, three] = ["One", "Two", "Three"].map((text) => ({
    taskId: text,
    commandId: text,
    text,
    files: [],
  }));
  await store.save(OWNER, [one!, two!]);
  database.throwsAfter = 2;
  await expect(store.save(OWNER, [three!, two!, one!])).rejects.toThrow("No copy");
  await Bun.sleep(100);
  expect((await store.load(OWNER)).map(({ text }) => text)).toEqual(["One", "Two"]);

  database.throwsAfter = Infinity;
  await store.save(OWNER, [three!, two!, one!]);
  expect((await store.load(OWNER)).map(({ text }) => text)).toEqual(["Three", "Two", "One"]);
  expect(await store.load("enrolment-2")).toEqual([]);
  expect(database.open).toBe(0);
});

test("a waiting message says that its files are not stored, until they are", async () => {
  using database = fakeDatabase();
  database.throwsAfter = 0;
  const { phone, outbox } = await started(deviceUnsentStore());
  phone.isConnected = false;
  outbox.add("Is this the pier?", [new File(["x"], "map.txt")]);
  outbox.add("And after it", []);
  await Bun.sleep(100);
  const losing = () => outbox.waiting().map(({ isLosingFiles }) => isLosingFiles);
  expect(losing()).toEqual([true, false]);
  outbox.add("Still pending", [new File(["y"], "route.txt")]);
  expect(losing()).toEqual([true, false, false]);
  database.throwsAfter = Infinity;
  await Bun.sleep(5_000);
  expect(losing()).toEqual([false, false, false]);
  // It is still being stored.
  outbox.add("Or this one?", [new File(["x"], "map.txt")]);
  expect(losing()).toEqual([false, false, false, false]);
});

test("only unreadable files are missing after a successful save", async () => {
  using database = fakeDatabase();
  const { phone, outbox } = await started(deviceUnsentStore());
  phone.isConnected = false;
  const gone = new File(["x"], "route.txt");
  spyOn(gone, "arrayBuffer").mockRejectedValue(new Error("Cannot read"));
  outbox.add("Compare", [new File(["y"], "map.txt"), gone]);
  outbox.add("Check", [new File(["z"], "tide.txt")]);
  await until(() => database.kept.size === 2, "both records stored");
  expect(outbox.waiting().map((row) => row.isLosingFiles)).toEqual([true, false]);
  expect(outbox.waiting()[0]?.unstoredFiles).toEqual(["route.txt"]);
  phone.isConnected = true;
  await outbox.flush();
  expect(phone.arrived).toEqual(["Compare + map.txt + route.txt", "Check + tide.txt"]);
  expect(phone.sent).toHaveLength(2);
});

test("a database that never opens warns about files while delivery continues", async () => {
  using database = fakeDatabase();
  database.isSilent = true;
  const { phone, outbox, start } = setup(deviceUnsentStore());
  phone.isConnected = false;
  const restoring = start();
  outbox.add("Check", [new File(["x"], "map.txt")]);
  await until(() => phone.warnings.length, "read deadline");
  expect(outbox.waiting()[0]?.isLosingFiles).toBe(true);
  phone.isConnected = true;
  await outbox.flush();
  database.isSilent = false;
  await restoring;
  expect(phone.arrived).toEqual(["Check + map.txt"]);
  expect(phone.sent).toHaveLength(1);
});

test("an aborted write cannot bring back a cancellation when neither store works", async () => {
  using database = fakeDatabase();
  database.abortsWrites = true;
  const { phone, outbox, texts } = await started(deviceUnsentStore());
  phone.isConnected = false;
  texts.isFull = true;
  const { taskId } = outbox.add("Never mind", []);
  await until(() => phone.warnings.length, "storage failure");
  const cancelled = outbox.cancel(taskId);
  await until(() => outbox.isEmpty(), "aborted writes settled");
  expect(outbox.waiting()).toEqual([]);
  expect(await cancelled).toBe(true);
  phone.isConnected = true;
  await outbox.flush();
  expect(phone.sent).toEqual([]);
});

for (const fault of ["abortThrows", "commitsAfterError"] as const) {
  test(`cancellation waits for a replacement write when a transaction commits despite ${fault}`, async () => {
    using database = fakeDatabase();
    const store = deviceUnsentStore();
    const { phone, outbox, texts, waiting } = await started(store);
    phone.isConnected = false;
    texts.isFull = true;
    database[fault] = true;
    const { taskId } = outbox.add("Book a boat", []);
    await until(() => database.kept.size, "write committed");
    database[fault] = false;
    database.abortsWrites = true;
    const cancelled = outbox.cancel(taskId);
    expect(waiting()).toEqual(["Book a boat: cancelling"]);
    await until(() => database.aborted > 0 && database.open === 0, "replacement write aborted");
    expect(waiting()).toEqual(["Book a boat: cancelling"]);
    expect(database.kept.get(`${OWNER}/0`)?.taskId).toBe(taskId);
    database.abortsWrites = false;
    expect(await cancelled).toBe(true);
    const restarted = await started(store, texts);
    await restarted.outbox.flush();
    expect(restarted.phone.sent).toEqual([]);
  });
}

test("a store can reject after committing without reporting a transaction outcome", async () => {
  const store = memory();
  const write = store.save;
  const { outbox, texts, phone, waiting } = await started(store);
  phone.isConnected = false;
  texts.isFull = true;
  store.save = async (owner, messages) => {
    if (messages.length) await write(owner, messages);
    throw new Error("Connection lost");
  };
  const { taskId } = outbox.add("Reserve a table", []);
  await until(() => phone.warnings.length, "write failed after committing");
  const cancelled = outbox.cancel(taskId);
  expect(waiting()).toEqual(["Reserve a table: cancelling"]);
  expect(store.left()).toEqual(["Reserve a table"]);
  store.save = write;
  expect(await cancelled).toBe(true);
  expect(store.left()).toEqual([]);
});

for (const references of [false, true]) {
  test(`missing files survive a restart and an aborted save (draft references: ${references})`, async () => {
    using database = fakeDatabase();
    const store = deviceUnsentStore();
    const before = await started(store, new Texts(), references);
    before.phone.isConnected = false;
    const gone = new File(["x"], "route.txt");
    spyOn(gone, "arrayBuffer").mockRejectedValue(new Error("Moved"));
    before.outbox.add("Compare", [new File(["y"], "map.txt"), gone]);
    const draft = references ? before.texts.asOfNow() : new Texts();
    await until(() => database.kept.size, "partial save");
    database.abortsWrites = true;
    const after = setup(store, draft, references);
    after.phone.isConnected = false;
    await after.start();
    const warning = { isLosingFiles: true, unstoredFiles: ["route.txt"] };
    expect(after.outbox.waiting()[0]).toMatchObject(warning);
    await until(() => database.aborted > 0 && database.open === 0, "write aborted");
    expect(after.outbox.waiting()[0]).toMatchObject(warning);
  });
}

test("a failed command save leaves the earlier file on the device", async () => {
  using database = fakeDatabase();
  const { phone, outbox } = await started(deviceUnsentStore());
  phone.isConnected = false;
  outbox.add("Check", [new File(["x"], "map.txt")]);
  await until(() => database.kept.size, "file stored");
  database.abortsWrites = true;
  phone.isConnected = true;
  phone.losesAnswer = true;
  await outbox.flush();
  expect(outbox.unstored().messages).toHaveLength(1);
  expect(outbox.waiting()[0]?.isLosingFiles).toBe(false);
  phone.heard.add(phone.sent[0]!.taskId!);
  phone.isConnected = true;
  await outbox.flush();
  expect(phone.arrived).toEqual(["Check + map.txt"]);
  expect(phone.sent).toHaveLength(1);
});

test("what waits to be stored at sign-out is not stored any more, and nothing waits for it", async () => {
  using database = fakeDatabase();
  const store = deviceUnsentStore();
  const message = { taskId: "task", commandId: "command", text: "Private", files: [] as File[] };
  await store.save(OWNER, [message]);
  const file = new File(["x"], "map.txt");
  const reading = Promise.withResolvers<ArrayBuffer>();
  spyOn(file, "arrayBuffer").mockReturnValue(reading.promise);
  const saves = [1, 2, 3].map(() => store.save(OWNER, [{ ...message, files: [file] }]));
  const ends = Promise.allSettled(saves);
  await Bun.sleep(100);

  void store.clear();
  await Bun.sleep(100);
  expect(database.kept.size).toBe(0);
  await store.save("enrolment-2", [{ ...message, text: "Of the new one" }]);
  reading.resolve(new ArrayBuffer(1));
  expect((await ends).map(({ status }) => status)).toEqual(["rejected", "rejected", "rejected"]);
  expect(Array.from(database.kept.values(), ({ text }) => text)).toEqual(["Of the new one"]);
});

test("a message can be stored although nobody said so, and is not gone before that is settled", async () => {
  using database = fakeDatabase();
  const texts = new Texts();
  const { phone, outbox, waiting } = await started(deviceUnsentStore(), texts);
  await Bun.sleep(100);
  phone.isConnected = false;
  texts.isFull = true;
  database.isMute = true;
  const { taskId } = outbox.add("Book the ferry", []);
  await Bun.sleep(100);
  expect(database.kept.size).toBe(1);
  const cancelled = outbox.cancel(taskId);
  await Bun.sleep(10_000);
  expect(waiting()).toEqual(["Book the ferry: cancelling"]);
  database.isMute = false;
  expect(await cancelled).toBe(true);
  expect(database.kept.size).toBe(0);
});

test("a database that does not answer counts as broken, and works again later", async () => {
  using database = fakeDatabase();
  database.isSilent = true;
  const store = deviceUnsentStore();
  await expect(store.save(OWNER, [])).rejects.toThrow("does not answer");
  await expect(store.load("enrolment-2")).rejects.toThrow("does not answer");
  database.isSilent = false;
  await store.save("enrolment-2", []);
  expect(await store.load("enrolment-2")).toEqual([]);
  expect(database.open).toBe(0);
});

test("files are stored as bytes, read once, and named as lost if that fails", async () => {
  using database = fakeDatabase();
  const store = deviceUnsentStore();
  const map = new File(["Pier 2"], "map.txt", { type: "text/plain", lastModified: 5 });
  const readMap = spyOn(map, "arrayBuffer");
  const gone = new File(["x"], "gone.txt");
  spyOn(gone, "arrayBuffer").mockRejectedValue(new Error("Moved away"));
  const message = { taskId: "task", commandId: "command", text: "Look", files: [map, gone] };
  await store.save(OWNER, [message]);
  await store.save(OWNER, [message]);
  expect(readMap).toHaveBeenCalledTimes(1);
  const files: unknown[] = database.kept.get(`${OWNER}/0`)!.files;
  expect(files).toHaveLength(1);
  expect(files.some((file) => file instanceof File)).toBe(false);

  const [found] = await store.load(OWNER);
  expect(found).toMatchObject({ text: "Look", lostFiles: ["gone.txt"] });
  expect(found!.files).toHaveLength(1);
  const [file] = found!.files;
  expect(file).toMatchObject({ name: "map.txt", lastModified: 5 });
  expect(file!.type).toStartWith("text/plain");
  expect(await file!.text()).toBe("Pier 2");
});

test("an empty file with a type of its own comes back exactly as it was", async () => {
  using database = fakeDatabase();
  const store = deviceUnsentStore();
  // The Mac app knows a picked file by this type, and has its content elsewhere.
  const type = "picked:0b9c1f7e-2f0e-4d51-9d59-1f7a3f9a0c11 #2";
  const files = [new File([], "Über den Fluss.txt", { type, lastModified: 5 })];
  await store.save(OWNER, [{ taskId: "task", commandId: "command", text: "Look", files }]);
  expect(database.kept.size).toBe(1);

  const [found] = await store.load(OWNER);
  expect(found!.lostFiles).toEqual([]);
  expect(found!.files).toHaveLength(1);
  const [file] = found!.files;
  expect(file).toMatchObject({ name: "Über den Fluss.txt", type, size: 0, lastModified: 5 });
});

test.each([true, false])(
  "sending a film leaves the chat free and the message can be cancelled: %s",
  async (cancel) => {
    const done = Promise.withResolvers<void>();
    let stopped = false;
    const { outbox, start, phone } = setup(
      memory(),
      new Texts(),
      false,
      (_message, signal, progress) => {
        progress("45%", "film.mp4", true);
        signal.addEventListener("abort", () => {
          stopped = true;
        });
        return done.promise;
      },
    );
    await start();
    const { taskId } = outbox.add("Watch this", [new File(["uri"], "film.mp4")]);
    const question = outbox.add("Another question", []);
    await Bun.sleep(4_000);
    expect(phone.sent).toEqual([]);
    await until(() => phone.arrived.length === 1);
    expect(phone.arrived).toEqual(["Another question"]);
    expect(phone.sent[0]?.payload.uploading).toEqual([
      { taskId, files: ["film.mp4"], progress: "45%" },
    ]);
    expect(outbox.waiting()[0]).toMatchObject({
      title: "Watch this",
      uploading: "film.mp4",
      progress: "45%",
    });
    if (cancel) {
      expect(await outbox.cancel(taskId)).toBe(true);
      expect(stopped).toBe(true);
    }
    done.resolve();
    await until(() => outbox.isEmpty());
    expect(phone.arrived).toEqual(
      cancel ? ["Another question"] : ["Another question", "Watch this + film.mp4"],
    );
    if (!cancel) expect(phone.sent[1]?.payload.followedBy).toEqual([question.taskId]);
  },
);

test.each([
  ["quote.pdf", "Sum this up", "And keep it short", true],
  ["wall.jpg", "Look here", "Is this mould?", false],
] as const)("a small %s keeps its place", async (name, caption, question, offline) => {
  const { outbox, start, phone } = setup(memory(), new Texts(), false, async () => {
    if (offline) await Bun.sleep(6_000);
  });
  await start();
  if (offline) phone.isConnected = false;
  else outbox.add("One moment", []);
  outbox.add(caption, [new File(["x"], name)]);
  outbox.add(question, []);
  phone.isConnected = true;
  await outbox.flush();
  await until(() => outbox.isEmpty());
  expect(phone.arrived.slice(-2)).toEqual([caption + " + " + name, question]);
});

test("the row names the files without a caption and identifies the one on its way", async () => {
  const done = Promise.withResolvers<void>();
  const { outbox, start } = setup(memory(), new Texts(), false, (_, signal, progress) => {
    progress("45%", "second.mp4");
    signal.addEventListener("abort", () => done.resolve());
    return done.promise;
  });
  await start();
  const { taskId } = outbox.add("", [
    new File(["uri"], "first.pdf"),
    new File(["uri"], "second.mp4"),
  ]);
  expect(outbox.waiting()[0]).toMatchObject({
    title: "first.pdf, second.mp4",
    uploading: "second.mp4",
    progress: "45%",
  });
  await outbox.cancel(taskId);
});
