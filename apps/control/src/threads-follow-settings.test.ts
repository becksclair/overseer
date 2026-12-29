/** The threads that the owner has on their devices go on with the Brain model picked in Settings. */
import { afterEach, describe, expect, test } from "bun:test";
import { FIREWORKS_BRAIN_MODEL, FIREWORKS_GLM_MODEL } from "@overseer/operator-contract";
import {
  createOwningClientDeliveryController,
  owningClientSessionSchema,
  type VoiceSettings,
  withBrainChoice,
} from "@overseer/protocol";
import { until } from "@overseer/test-support";
import {
  connect,
  enrollPhone,
  onCleanup,
  outcomes,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { reset } from "./main-conversation-fixture.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { CARDS, startTypedWork, write } from "./typed-work-fixture.ts";

const PHONE = "pocket";
const MAC = "mac";
/** The daemon's own default, on which every thread here begins, and another one that it offers. */
const OLD = FIREWORKS_BRAIN_MODEL;
const NEW = FIREWORKS_GLM_MODEL;

useBrainDaemon();

/** What the daemon reported. A thread that keeps its model for a reason is no error. */
const errors: unknown[] = [];
const onError = (error: unknown) => void errors.push(error);
afterEach(() => expect(errors.splice(0)).toEqual([]));

type Work = Awaited<ReturnType<typeof startTypedWork>>;

/** The owner's phone with a thread on the daemon's default model. */
async function begun(openAiRealtime = new FakePhoneRealtime()) {
  const work = await startTypedWork({ onError, openAiRealtime });
  enrollPhone(work.ledger, "phone");
  const phone = await work.owner(PHONE, "phone", { ...CARDS, chatApprovalCards: 1 });
  await phone.say("first", "Ottilie is my aunt", [], ["answers"]);
  expect(modelOf(work)).toBe(OLD);
  return { work, phone };
}

const modelOf = ({ ledger }: Work, sessionId = PHONE) => ledger.operatorBinding(sessionId)?.modelId;

/** The session that the daemon has the phone go on with. */
async function legOf({ runtime }: Work) {
  const page = await fetch(`http://127.0.0.1:${runtime.port}/v1/conversation`, {
    headers: { "x-client-id": "android:phone" },
  });
  return ((await page.json()) as { leg: { sessionId: string; mode: string } }).leg;
}

/** Saves the model in Settings, as an app does. */
async function pick({ runtime }: Work, model: string) {
  const url = `http://127.0.0.1:${runtime.port}/v1/settings/defaults`;
  const { revision, settings } = (await (await fetch(url)).json()) as {
    revision: number;
    settings: VoiceSettings;
  };
  const operator = withBrainChoice(settings.operator, model, undefined);
  const saved = await fetch(url, {
    method: "PATCH",
    body: JSON.stringify({ expectedRevision: revision, settings: { ...settings, operator } }),
  });
  expect(saved.status).toBe(200);
}

/** Does it while no app is there, so that only what comes next can move the thread. */
async function whileAway(
  work: Work,
  phone: Awaited<ReturnType<Work["owner"]>>,
  does: () => Promise<unknown>,
) {
  phone.socket.close();
  await until(() => !work.runtime.appConnected(PHONE));
  await does();
  return work.owner(PHONE, "phone");
}

test("the next request on the phone runs on the picked model, and knows what came before", async () => {
  const { work, phone } = await begun();
  const back = await whileAway(work, phone, () => pick(work, NEW));
  expect(modelOf(work)).toBe(OLD);
  const [asked] = await back.say("next", "Who is Ottilie?", [], ["answers"]);
  expect(modelOf(work)).toBe(NEW);
  expect(asked!.text).toContain("Ottilie is my aunt");
  // It has moved once, and stays from then on.
  await back.say("later", "Thanks", [], ["answers"]);
  expect(work.ledger.operatorGeneration(PHONE)?.threadGeneration).toBe(2);
});

test.each(["session", "archived_session"])(
  "a connected device gets it at once in a %s",
  async (kind) => {
    const { work } = await begun();
    work.ledger.database.run("UPDATE conversation_legs SET kind = ?", [kind]);
    await pick(work, NEW);
    expect(modelOf(work)).toBe(NEW);
  },
);

test("an app that comes back goes on with its leg, which can take over the picked model", async () => {
  const { work, phone } = await begun();
  await whileAway(work, phone, () => pick(work, NEW));
  expect(await legOf(work)).toMatchObject({ sessionId: PHONE, mode: "resume" });
});

test("nothing moves until the owner has picked a model that can run", async () => {
  const { work, phone } = await begun();
  await phone.say("second", "Hello", [], ["answers"]);
  await pick(work, "a-model-of-yesterday");
  await phone.say("third", "Hello again", [], ["answers"]);
  expect(modelOf(work)).toBe(OLD);
  expect(work.ledger.operatorGeneration(PHONE)?.threadGeneration).toBe(1);
});

test("a request that runs keeps its model, and the next one has the picked one", async () => {
  const { work, phone } = await begun();
  const release = work.keepBusy();
  phone.socket.send({
    ...task(PHONE, phone.socket.epoch, "long", "Something long"),
    source: "android",
  });
  await until(() => work.state("long") === "active");
  await pick(work, NEW);
  await phone.leave("waits", "And this", []);
  expect(modelOf(work)).toBe(OLD);
  release();
  await until(() => outcomes(work.ledger, PHONE).length === 3);
  expect(modelOf(work)).toBe(OLD);
  await phone.say("next", "Hello", [], ["answers"]);
  expect(modelOf(work)).toBe(NEW);
});

test("a request that waits for work on another device has the thread of when it was sent", async () => {
  const { work, phone } = await begun();
  const mac = await work.owner(MAC);
  const release = work.keepBusy();
  mac.socket.send(task(MAC, mac.socket.epoch, "long", "Something long"));
  await until(() => work.state("long") === "active");
  await phone.leave("waits", "And this", []);
  await pick(work, NEW);
  expect(modelOf(work)).toBe(OLD);
  release();
  await until(() => outcomes(work.ledger, PHONE).length === 2);
  expect(modelOf(work)).toBe(OLD);
  await phone.say("next", "Hello", [], ["answers"]);
  expect(modelOf(work)).toBe(NEW);
});

test("an open card keeps the thread, and its answer frees it", async () => {
  const { work, phone } = await begun();
  const [name, args] = write("See you at eight");
  await phone.say("write", "Write to Nora", [], [[name, { ...args, wait: false }], "answers"]);
  const card = await phone.card();
  await pick(work, NEW);
  await phone.say("meanwhile", "Is it sent?", [], ["answers"]);
  expect(modelOf(work)).toBe(OLD);
  phone.approve(card);
  await until(() => work.notes.length === 1);
  await until(() => work.ledger.subagents.sessionsAtWork().length === 0);
  await phone.say("after", "And now?", [], ["answers"]);
  expect(modelOf(work)).toBe(NEW);
});

test("a helper that runs keeps the thread until it is done", async () => {
  const { work, phone } = await begun();
  const release = work.holdWorkers();
  await phone.say(
    "note",
    "Note the ferns",
    [],
    [
      [
        "spawn_agent",
        { task_name: "Ferns", message: "Note Ferns", plugins: ["messenger"], wait: false },
      ],
      "answers",
    ],
  );
  await pick(work, NEW);
  await phone.say("meanwhile", "Is it noted?", [], ["answers"]);
  expect(modelOf(work)).toBe(OLD);
  release();
  await until(() => work.ledger.subagents.sessionsAtWork().length === 0);
  const target = work.ledger.subagents.listForSession(PHONE)[0]!.agentId;
  const [asked, sent] = await phone.say(
    "after",
    "Note the moss too",
    [],
    [["send_input", { target, message: "Note Moss" }], "answers"],
  );
  expect(modelOf(work)).toBe(NEW);
  expect(asked!.text).toContain("Ferns");
  // The new thread instructs it from then on.
  expect(work.notes).toEqual(["remember Note Moss"]);
  expect(sent!.text).toContain("remember 1");
});

test("a call of the owner begins on the picked model, and keeps the one that it has", async () => {
  const { work, phone } = await begun();
  const back = await whileAway(work, phone, () => pick(work, NEW));
  const call = { sessionId: PHONE, connectionEpoch: back.socket.epoch };
  const headers = { "x-client-id": "android:phone" };
  const begin = () => openAiCall(work.runtime, "POST", call, headers);
  expect((await begin()).status).toBe(200);
  expect(modelOf(work)).toBe(NEW);

  await pick(work, OLD);
  await back.say("during", "Are you there?", [], ["answers"]);
  expect(modelOf(work)).toBe(NEW);
  expect((await openAiCall(work.runtime, "DELETE", call, headers)).status).toBe(200);
  await back.say("after", "And now?", [], ["answers"]);
  expect(modelOf(work)).toBe(OLD);
});

type Owner = Awaited<ReturnType<Work["owner"]>>;

/** The owner asks for something on a call from their phone, which stays up. */
async function calledOn(work: Work, phone: Owner) {
  const call = { sessionId: PHONE, connectionEpoch: phone.socket.epoch };
  const headers = { "x-client-id": "android:phone" };
  expect((await openAiCall(work.runtime, "POST", call, headers)).status).toBe(200);
  await work.runtime.handleOpenAiFunctionCall({
    voiceSessionId: PHONE,
    providerSessionId: `rtc_${PHONE}`,
    providerCallId: "ferns",
    name: "delegate_to_operator",
    instruction: "Look after the ferns",
  });
  const hangUp = async () =>
    expect((await openAiCall(work.runtime, "DELETE", call, headers)).status).toBe(200);
  return { hangUp };
}

async function called(realtime?: FakePhoneRealtime) {
  const { work, phone } = await begun(realtime);
  return { work, phone, ...(await calledOn(work, phone)) };
}

/** What the ledger has about the results that calls were to be given. */
const callbacks = ({ ledger }: Work) =>
  ledger.database.query("SELECT callback_state AS state, updated_at FROM delegations").all();
const hasCallback = (work: Work, state: string) => () =>
  JSON.stringify(callbacks(work)).includes(`"${state}"`);

describe("once a call is over, a result for it", () => {
  test("that could not be sent holds nothing, stays on record and is not tried again", async () => {
    let tries = 0;
    class Broken extends FakePhoneRealtime {
      override async sendFunctionOutput() {
        tries++;
        throw new Error("The connection broke");
      }
    }
    const { work, phone, hangUp } = await called(new Broken());
    await until(hasCallback(work, "indeterminate"));
    await hangUp();
    expect(errors.splice(0)).toEqual([new Error("The connection broke")]);
    const before = callbacks(work);
    const back = await whileAway(work, phone, () => pick(work, NEW));
    const [asked] = await back.say("next", "And now?", [], ["answers"]);
    expect(modelOf(work)).toBe(NEW);
    expect(asked!.text).toContain("Look after the ferns");
    expect(callbacks(work)).toEqual(before);
    expect(tries).toBe(1);
  });

  test("holds nothing either if the daemon was killed while it was sent", async () => {
    const copies: Uint8Array[] = [];
    class Killed extends FakePhoneRealtime {
      override async sendFunctionOutput() {
        copies.push(work.ledger.database.serialize());
      }
    }
    const { work, phone, hangUp } = await called(new Killed());
    await until(hasCallback(work, "sent"));
    await hangUp();
    phone.socket.close();
    await work.kill(copies[0]!);
    const before = callbacks(work);
    expect(before).toMatchObject([{ state: "sending" }]);
    await pick(work, NEW);
    const back = await work.owner(PHONE, "phone");
    await back.say("next", "And now?", [], ["answers"]);
    expect(modelOf(work)).toBe(NEW);
    expect(callbacks(work)).toEqual(before);
    expect(copies).toHaveLength(1);
  });

  // The record of a result that cannot be told to a later call stays like this for good.
  test("that no later call can be told holds nothing", async () => {
    const { work, hangUp } = await called();
    await until(hasCallback(work, "sent"));
    await hangUp();
    work.ledger.database.run("UPDATE delegations SET callback_state = 'eligible'");
    await pick(work, NEW);
    expect(modelOf(work)).toBe(NEW);
  });

  test("holds the thread while it is still being sent", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    class Slow extends FakePhoneRealtime {
      override sendFunctionOutput = () => promise;
    }
    const { work, phone, hangUp } = await called(new Slow());
    await until(hasCallback(work, "sending"));
    await hangUp();
    await pick(work, NEW);
    expect(modelOf(work)).toBe(OLD);
    // Meanwhile the phone stays in a leg that would end otherwise.
    work.ledger.conversation.withhold(PHONE);
    expect((await legOf(work)).sessionId).toBe(PHONE);
    resolve();
    await until(hasCallback(work, "sent"));
    expect((await legOf(work)).mode).toBe("start");
    await phone.say("next", "And now?", [], ["answers"]);
    expect(modelOf(work)).toBe(NEW);
  });
});

/** An app that reads its results as both apps do: whatever names another thread is refused. */
function appOn({ socket }: Owner) {
  const identity = owningClientSessionSchema.parse(
    socket.messages.find(({ type }) => type === "session"),
  );
  const heard: string[] = [];
  let status: string | undefined;
  const reader = createOwningClientDeliveryController({
    identity: () => identity,
    send: async (message) => socket.send(message),
    onStatus: (now) => (status = now?.kind),
    onLateOutcome({ payload }) {
      heard.push(payload.outcome.information);
      return {};
    },
  });
  const sent = () =>
    socket.messages.filter(({ type }) => String(type).startsWith("client.")) as Record<
      string,
      any
    >[];
  const batches = () => sent().filter(({ type }) => type === "client.delivery.batch");
  let read = 0;
  /** Reads what comes until that is so. */
  const readUntil = async (isDone: () => boolean) => {
    await until(async () => {
      for (; read < sent().length; read++) await reader.handle(sent()[read]);
      return isDone() || socket.errors.length > 0;
    });
    expect(socket.errors).toEqual([]);
  };
  return {
    identity,
    heard,
    reader,
    sent,
    status: () => status,
    readUntil,
    /** Loses what was sent until now, as a connection that breaks for a moment does. */
    lose: () => (read = sent().length),
    /** What the daemon has for the app, once it is asked. */
    async batch() {
      const before = batches().length;
      await reader.read();
      await readUntil(() => batches().length > before);
      return batches().at(-1)!.batch;
    },
    async askForLateResult() {
      let answer: boolean | undefined;
      void reader.requestLateOutcome().then((value) => (answer = value));
      await readUntil(() => answer !== undefined);
      return answer;
    },
  };
}

test("an app that stays connected still gets results after its thread has moved", async () => {
  const { work, phone } = await begun();
  const app = appOn(phone);

  // The call ends before she is done, so the result is kept for later.
  const release = work.keepBusy();
  const { hangUp } = await calledOn(work, phone);
  await hangUp();
  release();
  const isKept = () =>
    work.ledger.database.query("SELECT 1 FROM late_outcome_candidates").get() !== null;
  await until(isKept);
  await pick(work, NEW);
  expect(modelOf(work)).toBe(NEW);

  expect(await app.askForLateResult()).toBe(true);
  expect(app.heard).toEqual(["Done"]);
  // The daemon has the receipt, so there is no more to tell.
  expect(await app.askForLateResult()).toBe(false);

  // A Reset ends the conversation that the app knows, and it gets nothing of the next one.
  reset(work.ledger, PHONE);
  void app.reader.requestLateOutcome();
  await until(() => phone.socket.errors.length > 0);
});

test("an app can still read what it had not confirmed before its thread moved", async () => {
  const { work, phone, hangUp } = await called();
  await until(hasCallback(work, "sent"));
  await hangUp();
  const app = appOn(phone);
  const updates = app.sent().length;
  expect(updates).toBeGreaterThan(1);
  app.lose();
  await pick(work, NEW);
  await pick(work, OLD);
  expect(work.ledger.operatorGeneration(PHONE)?.threadGeneration).toBe(3);

  // An app that names only a part of the thread that it was told of is refused as before.
  const { sessionId, recipientId, owner, connectionEpoch, threadGeneration } = app.identity;
  phone.socket.send({
    type: "client.delivery.read",
    request: {
      voiceSessionId: sessionId,
      recipientId,
      owner,
      connectionEpoch,
      expectedThreadGeneration: threadGeneration,
      expectedContextEpoch: 7,
      afterCursor: 0,
    },
  });
  await until(() => phone.socket.errors.length > 0);
  expect(String(phone.socket.errors.splice(0))).toContain("Stale client delivery");

  expect((await app.batch()).deliveries).toHaveLength(updates);
  expect(app.reader.cursor()).toBe(updates);
  expect(app.status()).toBe("completed");
  const isReceived = () => app.sent().some(({ type }) => type === "client.delivery.receipt");
  await app.readUntil(isReceived);
  await pick(work, NEW);
  expect(await app.batch()).toMatchObject({ acknowledgedThroughCursor: updates, deliveries: [] });
});

test("an app that comes back can read its work status if its thread moves right then", async () => {
  const { work, phone, hangUp } = await called();
  await until(hasCallback(work, "sent"));
  await hangUp();
  const app = appOn(await whileAway(work, phone, async () => {}));
  await until(() => app.sent().length > 0);
  app.lose();
  await pick(work, NEW);
  expect((await app.batch()).deliveries).toHaveLength(1);
  expect(app.status()).toBe("completed");
});

test("nothing from before a Reset is read as part of what came after it", async () => {
  const { work, phone, hangUp } = await called();
  await until(hasCallback(work, "sent"));
  await hangUp();
  const { sessionId, recipientId, owner, connectionEpoch } = appOn(phone).identity;
  reset(work.ledger, PHONE);
  await phone.say("anew", "Hello", [], ["answers"]);
  await pick(work, NEW);
  const now = work.ledger.operatorGeneration(PHONE)!;
  expect(now.threadGeneration).toBe(3);
  const read = () =>
    work.ledger.clientDeliveries({
      voiceSessionId: sessionId,
      recipientId,
      owner,
      connectionEpoch,
      expectedThreadGeneration: now.threadGeneration,
      expectedContextEpoch: now.contextEpoch,
      afterCursor: 0,
    });
  expect(read).toThrow("does not match its batch");
});

test("a session that a caller was on once stays as it is, also for work of the owner", async () => {
  const work = await startTypedWork({ onError });
  const mac = await work.owner(MAC);
  await mac.say("first", "Ottilie is my aunt", [], ["answers"]);
  const hangUp = await work.phoneCall(MAC, mac.socket.epoch);
  await hangUp();
  expect(work.ledger.isCallersThread(MAC)).toBe(false);
  await pick(work, NEW);
  await mac.say("next", "Hello", [], ["answers"]);
  expect(modelOf(work, MAC)).toBe(OLD);
  // A Reset does not make it part of the conversation either.
  reset(work.ledger, MAC);
  await mac.say("anew", "Hello again", [], ["answers"]);
  expect(modelOf(work, MAC)).toBe(OLD);
});

test("a visit to another session moves nothing until the owner asks for something there", async () => {
  const { work, phone } = await begun();
  const now = await work.owner("today", "phone");
  await now.say("today", "Hello", [], ["answers"]);
  phone.socket.close();
  const visit = await work.owner(PHONE, "phone", { ...CARDS, visit: true });
  await pick(work, NEW);
  expect([modelOf(work), modelOf(work, "today")]).toEqual([OLD, NEW]);
  await visit.say("next", "Hello again", [], ["answers"]);
  expect(modelOf(work)).toBe(NEW);
});

test("the thread of somebody who called stays as it is until somebody calls there again", async () => {
  const work = await startTypedWork({ onError });
  const rings = async (type: "start" | "resume") => {
    const caller = await connect(
      work.runtime.port!,
      MAC,
      {
        type,
        owner: "desktop",
        sessionChannel: "phone_call",
        callerNumber: "+34600111222",
        callDirection: "inbound",
      },
      `client-${MAC}`,
    );
    onCleanup(() => caller.close());
    await openCall(work.runtime, MAC, caller.epoch, { sessionChannel: "phone_call" });
    return { sessionId: MAC, connectionEpoch: caller.epoch };
  };
  const asks = async (providerCallId: string) => {
    const ended = outcomes(work.ledger, MAC).length;
    await work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: MAC,
      providerSessionId: `rtc_${MAC}`,
      providerCallId,
      name: "delegate_to_operator",
      instruction: "Please ask for a call back about the lemon trees.",
    });
    await until(() => outcomes(work.ledger, MAC).length > ended);
  };
  const thread = () => work.ledger.operatorBinding(MAC);
  const ownerWrites = async (id: string) => {
    const owner = await work.owner(MAC);
    await owner.say(id, "Any calls?", [], ["answers"]);
    owner.socket.close();
  };

  const first = await rings("start");
  await asks("first");
  expect(work.ledger.isCallersThread(MAC)).toBe(true);
  const ofFirst = thread();
  await pick(work, NEW);
  await openAiCall(work.runtime, "DELETE", first);
  await ownerWrites("after the first");
  expect(thread()).toEqual(ofFirst);

  // Only a new call gets a thread of its own, as it may be with somebody else. The picked model has
  // no part in that, and the thread then stays for the whole call and after it.
  const second = await rings("resume");
  await asks("second");
  const ofSecond = thread();
  expect(ofSecond).toMatchObject({ threadGeneration: 2, modelId: OLD });
  await openAiCall(work.runtime, "DELETE", second);
  await ownerWrites("after the second");
  expect(thread()).toEqual(ofSecond);
});

test("a conversation with a public persona stays as it is", async () => {
  const work = await startTypedWork({ onError });
  const { settings } = work.ledger.defaultSettings();
  const guest = { ...settings, persona_id: "kate-public" };
  work.ledger.startSessionConnection("guest", "openai", "desktop", guest);
  const owner = await work.owner("guest");
  await owner.say("first", "Hello", [], ["answers"]);
  await pick(work, NEW);
  await owner.say("next", "Hello again", [], ["answers"]);
  expect(modelOf(work, "guest")).toBe(OLD);
});

test("after a Reset the conversation begins on the picked model", async () => {
  const { work, phone } = await begun();
  const back = await whileAway(work, phone, async () => {
    await pick(work, NEW);
    reset(work.ledger, PHONE);
  });
  await back.say("next", "Hello", [], ["answers"]);
  expect(modelOf(work)).toBe(NEW);
});

test("a change that fails leaves the request with the present model", async () => {
  const { work, phone } = await begun();
  const back = await whileAway(work, phone, () => pick(work, NEW));
  const { changeBrainModel } = work.ledger;
  work.ledger.changeBrainModel = () => {
    throw new Error("No room for a new thread");
  };
  await back.say("next", "Hello", [], ["answers"]);
  expect(modelOf(work)).toBe(OLD);
  expect(errors.splice(0)).toEqual([new Error("No room for a new thread")]);
  work.ledger.changeBrainModel = changeBrainModel;
  await back.say("later", "Hello again", [], ["answers"]);
  expect(modelOf(work)).toBe(NEW);
});
