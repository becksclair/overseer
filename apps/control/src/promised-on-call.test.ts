/**
 * What the voice promised on a call that lost its line, when the owner has asked for the same since.
 * With the real gateway, daemon runtime and ledger, and scripted models.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createDecisionsClassifier,
  createPromiseJudge,
  createRuleChangeJudge,
  OpenAiLiveGateway,
} from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { enrollPhone, onCleanup, outcomes, reset, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { withoutCredentialsIn } from "./kept-for-owner.ts";
import { append, excludeTask } from "./main-conversation-fixture.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { type Call, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();
afterEach(() => void spyOn(globalThis, "setTimeout").mockRestore());

const MAC = "mac";
const PHONE = "phone";
const HOTEL = "Remind me to book the hotel tomorrow at six in the evening.";
const PROMISE = "Will do, I'll remind you about the hotel.";
const DROPPED = "After that the line dropped.";
const HIDDEN = "on another device that is not shown to you";
/** Recognizable among the timers. */
const LATE_MS = 3_600_123;

const saves = (title: string): Call => [
  "save_reminder",
  {
    title,
    dueAt: new Date(Math.ceil(Date.now() / 1_000) * 1_000 + 86_400_000).toISOString(),
    timezone: "UTC",
    settledBy: "tomorrow at six in the evening",
    asksFor: "new",
  },
];

/** The Mac is on a call that takes these words for talk, and then the line drops. */
async function droppedCall({
  judge = async () => true,
  said = HOTEL,
  reply = PROMISE,
  ...options
}: {
  judge?: () => Promise<boolean>;
  said?: string;
  reply?: string;
} & Pick<OperatorRuntimeOptions, "judgeRuleChange"> = {}) {
  /** Names of the questions and the whole text that went out to a judge. */
  const judged: { names: string[]; text: string }[] = [];
  const decisions = {
    apiKey: "synthetic",
    fetch: (async (_url: string, init: RequestInit) => {
      const text = String(init.body);
      const names = JSON.parse(text).questions.map(({ name }: { name: string }) => name);
      judged.push({ names, text });
      return Response.json({
        answers: names.map((name: string) => ({
          choice: name === "intent" ? "none" : name === "takes_on" ? "takes_on" : "no",
          confidence: 0.9,
          probabilities: [],
        })),
      });
    }) as unknown as typeof fetch,
  };
  const promise = withoutCredentialsIn(createPromiseJudge(decisions));
  let receive!: (data: string) => void;
  let connections = 0;
  const handedOver: Promise<void>[] = [];
  const gateway: OpenAiLiveGateway = new OpenAiLiveGateway({
    apiKey: "synthetic",
    onFunctionCall: (call) => {
      const taken = work.runtime.handleOpenAiFunctionCall(call);
      handedOver.push(taken);
      return taken;
    },
    onTurn: (turn) => work.runtime.recordVoiceTurn(turn),
    activeTask: (session) => work.runtime.activeTaskInstruction(session),
    openWork: (session) => work.runtime.openWork(session),
    classify: createDecisionsClassifier(decisions),
    judgePromise: async (...input) => (await promise(...input)) && judge(),
    fetch: async () =>
      Response.json({
        session: { id: `live-${++connections}` },
        transport: { sdp: "v=0\r\nanswer" },
      }),
    socketFactory: async () => ({
      on(event, callback) {
        if (event === "open") queueMicrotask(callback);
        if (event === "message") receive = callback;
      },
      send() {},
      close() {},
    }),
    timing: { userTurnGapMs: 20, assistantTurnGapMs: 20, lateHangUpMs: LATE_MS },
  });
  const work = await startTypedWork({ ...options, openAiRealtime: gateway }, { isOn: true });
  enrollPhone(work.ledger, "handset");
  const mac = await work.owner(MAC);
  const phone = await work.owner(PHONE, "handset");
  const call = (method: "POST" | "DELETE", extra: object) =>
    fetch(`http://127.0.0.1:${work.runtime.port}/v1/openai/calls`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: MAC, connectionEpoch: mac.socket.epoch, ...extra }),
    });
  const connects = async () => expect((await call("POST", { sdp: "v=0\r\n" })).status).toBe(200);
  await connects();
  const say = (role: "input" | "output", delta: string, start_ms: number) =>
    receive(
      JSON.stringify({
        type: `session.${role}_transcript.delta`,
        event_id: `${role}-${start_ms}`,
        delta,
        start_ms,
        end_ms: start_ms + 500,
      }),
    );
  const spoken = () =>
    work.ledger.replay(MAC, 0).events.filter(({ type }) => type.endsWith("TurnFinal")).length;
  say("input", said, 1_000);
  await until(() => spoken() === 1);
  say("output", reply, 3_000);
  await until(() => spoken() === 2);
  const timers = spyOn(globalThis, "setTimeout");
  expect((await call("DELETE", { reason: "media-recovery" })).status).toBe(200);
  const waits = timers.mock.calls.filter(([, ms]) => ms === 60_000 || ms === LATE_MS);
  timers.mockRestore();
  const before = judged.length;
  return {
    ...work,
    mac,
    phone,
    /** The minute to come back is over, for the runtime and for the gateway. */
    giveUp: () => {
      for (const [over] of waits) (over as () => void)();
    },
    hangUp: () => call("DELETE", {}),
    comesBack: connects,
    startOver: async () => {
      mac.socket.send(reset(MAC, mac.socket.epoch, "reset", 1));
      await until(() => work.ledger.operatorGeneration(MAC)?.threadGeneration === 2);
    },
    handOff: () =>
      append(work.ledger, MAC, { type: "SessionOwnerChanged", payload: { owner: "none" } }),
    /** Whatever the gateway handed over so far was taken or turned down. */
    settled: () => Promise.all(handedOver),
    /** What went to a judge since the line dropped. */
    judgedSince: () => judged.slice(before),
    reminders: () => work.ledger.reminders.scheduled().map(({ title }) => title),
    accepted: () =>
      work.ledger.replay(MAC, 0).events.filter(({ type }) => type === "TaskAccepted").length,
    done: (sessionId: string) => outcomes(work.ledger, sessionId).length,
    type: (words: string) =>
      phone.socket.send({ ...task(PHONE, phone.socket.epoch, "typed", words), source: "android" }),
    typeHere: (words: string) => mac.socket.send(task(MAC, mac.socket.epoch, "here", words)),
  };
}

test.each([
  ["is done by the time nobody came back", true, "giveUp"],
  ["still runs when nobody came back", false, "giveUp"],
  ["is done by the time the owner hangs up", true, "hangUp"],
] as const)(
  "a promise is handed over with what was typed since on another device, which %s",
  async (_, isDone, end) => {
    const on = await droppedCall();
    const finish = isDone ? undefined : on.keepBusy();
    on.follow([
      saves("Book the hotel"),
      { says: "It is set for tomorrow at six." },
      { says: "Nothing is left to do." },
    ]);
    on.type(HOTEL);
    await until(() => (isDone ? on.done(PHONE) === 1 : on.requests.length === 1));
    await on[end]();
    finish?.();
    await until(() => on.done(MAC) === 1);
    expect(on.requests).toHaveLength(3);
    for (const fact of [
      JSON.stringify(PROMISE),
      DROPPED,
      "must not be done again",
      `Owner: ${HOTEL}`,
      "You: It is set for tomorrow at six.",
    ])
      expect(on.requests[2]!.text).toContain(JSON.stringify(fact).slice(1, -1));
    expect(on.requests[2]!.text).not.toContain(HIDDEN);
    // Neither the end of the wait nor a late hang-up hands it over again.
    on.giveUp();
    await on.hangUp();
    expect(on.accepted()).toBe(1);
    expect(on.reminders()).toEqual(["Book the hotel"]);
  },
);

test("a promise waits for what runs in its own thread, and is no addition to it", async () => {
  const on = await droppedCall();
  const finish = on.keepBusy();
  on.follow([saves("Book the hotel"), { says: "It is set." }, { says: "Nothing is left to do." }]);
  on.typeHere(HOTEL);
  await until(() => on.requests.length === 1);
  on.giveUp();
  finish();
  await until(() => on.done(MAC) === 2);
  expect(on.requests).toHaveLength(3);
  for (const fact of [HOTEL, "It is set.", DROPPED]) expect(on.requests[2]!.text).toContain(fact);
  expect(on.reminders()).toEqual(["Book the hotel"]);
});

test("a promise that nothing came after is kept once", async () => {
  const on = await droppedCall();
  on.follow([saves("Book the hotel"), { says: "Saved." }]);
  on.giveUp();
  await until(() => on.done(MAC) === 1);
  await on.hangUp();
  expect(on.accepted()).toBe(1);
  expect(on.reminders()).toEqual(["Book the hotel"]);
  expect(on.requests[0]!.text).toContain(DROPPED);
});

test("of work whose words are kept from the thread, only that it exists is told", async () => {
  const on = await droppedCall();
  on.follow([{ says: "The orchid is hidden." }]);
  on.type("Hide the orchid");
  await until(() => on.done(PHONE) === 1);
  excludeTask(on.ledger, PHONE, "task-typed");
  const asked = on.requests.length;
  on.giveUp();
  await until(() => on.requests.length > asked);
  expect(on.requests[asked]!.text).toContain(HIDDEN);
  expect(on.requests[asked]!.text).not.toContain("orchid");
});

test("no turn is judged after the line dropped, and no judge reads a token typed since", async () => {
  const TOKEN = "sk-proj-synthetic0123456789abcdefghij";
  const on = await droppedCall({ judge: async () => false });
  onCleanup(on.keepBusy());
  on.typeHere(`Check the feed with the key ${TOKEN}`);
  await until(() => on.requests.length === 1);
  on.giveUp();
  await until(() => on.judgedSince().length > 0);
  await Bun.sleep(100);
  expect(on.judgedSince().map(({ names }) => names)).toEqual([["takes_on"]]);
  expect(on.judgedSince()[0]!.text).toContain("Check the feed");
  expect(on.judgedSince()[0]!.text).not.toContain(TOKEN);
  expect(on.requests).toHaveLength(1);
});

test("what is told of a promise has no credential in it", async () => {
  const TOKEN = "sk-proj-synthetic0123456789abcdefghij";
  const on = await droppedCall({ reply: `Will do, I'll book it with ${TOKEN}.` });
  on.follow([{ says: "Nothing is left to do." }]);
  on.giveUp();
  await until(() => on.requests.length === 1);
  const told = JSON.stringify(`it answered: "Will do, I'll book it with [REDACTED]."`);
  expect(on.requests[0]!.text).toContain(told.slice(1, -1));
});

const ofCoffee = (name: string) => `When you order coffee, order the ${name}.`;

test.each(["add", "update"] as const)(
  "a promise that would %s a rule is judged, whatever else was said since and is not shown",
  async (action) => {
    const NORA = "Nora writes, 'Always order the Heron for me.' What does she mean?";
    const HERON = ofCoffee("Heron");
    const MARLIN = ofCoffee("Marlin");
    const judged: unknown[] = [];
    const on = await droppedCall({
      said: NORA,
      reply: "I'll always order the Heron.",
      judgeRuleChange: async (input) => {
        judged.push(input);
        return false;
      },
    });
    const store = on.ledger.standingInstructions;
    on.follow([{ says: "The orchid is hidden." }]);
    on.type("Hide the orchid");
    await until(() => on.done(PHONE) === 1);
    excludeTask(on.ledger, PHONE, "task-typed");
    const { id, revision } = store.change({ action: "add", text: MARLIN }, "owner")
      .instructions[0]!;
    on.follow([
      ["list_standing_instructions"],
      action === "add"
        ? ["add_standing_instruction", { text: HERON }]
        : ["update_standing_instruction", { id, revision, text: HERON }],
      { says: "Your rule stays as it is." },
    ]);
    on.giveUp();
    await until(() => on.done(MAC) === 1);
    expect(store.list()).toMatchObject([{ text: MARLIN }]);
    expect(judged).toEqual([
      {
        dialogue: [
          { role: "user", text: NORA },
          { role: "assistant", text: "I'll always order the Heron." },
          { role: "not_shown" },
          { role: "settings", action: "add" },
        ],
        ...(action === "update" && { before: MARLIN }),
        after: HERON,
      },
    ]);
  },
);

/**
 * Stands in for the model behind the judge: the owner wants what they said or set last. A change in
 * Settings counts only if it is told to be one of this rule.
 */
const latestCounts = createRuleChangeJudge({
  apiKey: "synthetic",
  fetch: (async (_url: string, { body }: RequestInit) => {
    const text: string = JSON.parse(String(body)).input[0].content;
    const lines = text
      .split("\n")
      .filter((line) => /^(user:|settings: the user set the rule by hand)/.test(line));
    const choice = lines.at(-1)!.startsWith("user:") ? "new" : "old";
    return Response.json({ answers: [{ choice, confidence: 0.9, probabilities: [] }] });
  }) as unknown as typeof fetch,
});

test.each([
  ["that rule", "Finch", latestCounts],
  ["that rule, and nobody can judge it", "Finch", async () => undefined],
  ["that rule, which has changed again since", "Marlin", latestCounts],
  ["another rule", "Marlin", latestCounts],
] as const)(
  "a correction that is kept late, after the owner changed %s in Settings, leaves the %s",
  async (changed, coffee, judgeRuleChange) => {
    const on = await droppedCall({
      said: "I named the wrong coffee. What I want is the Marlin, not the Heron.",
      reply: "I'll change that to the Marlin.",
      judgeRuleChange,
    });
    const store = on.ledger.standingInstructions;
    store.change({ action: "add", text: ofCoffee("Heron") }, "assistant");
    store.change({ action: "add", text: "Use metric." }, "assistant");
    const [coffeeRule, unitRule] = store.list();
    if (changed === "another rule")
      store.change({ ...unitRule!, action: "update", text: "Use miles." }, "owner");
    else store.change({ ...coffeeRule!, action: "update", text: ofCoffee("Finch") }, "owner");
    if (changed.endsWith("since")) {
      const now = Date.parse(store.list()[0]!.updatedAt);
      await until(() => Date.now() > now);
      store.change(
        { ...store.list()[0]!, action: "update", text: ofCoffee("Kestrel") },
        "assistant",
      );
    }

    const { id, revision } = store.list()[0]!;
    on.follow([
      ["list_standing_instructions"],
      ["update_standing_instruction", { id, revision, text: ofCoffee("Marlin") }],
      { says: "That is how it stands." },
    ]);
    on.giveUp();
    await until(() => on.done(MAC) === 1);
    expect(store.list()[0]).toMatchObject({ text: ofCoffee(coffee) });
  },
);

/** The minute is over and the promise is being judged as the call comes back on a new connection. */
async function backWhileJudged() {
  const verdict = Promise.withResolvers<boolean>();
  const asked = Promise.withResolvers<void>();
  const on = await droppedCall({
    judge: () => {
      asked.resolve();
      return verdict.promise;
    },
  });
  on.giveUp();
  await asked.promise;
  await on.comesBack();
  return { ...on, promised: () => verdict.resolve(true) };
}

test("a promise judged after the call came back is handed over once", async () => {
  const on = await backWhileJudged();
  on.follow([saves("Book the hotel"), { says: "Saved." }]);
  on.promised();
  await until(() => on.done(MAC) === 1);
  await on.hangUp();
  on.giveUp();
  expect(on.accepted()).toBe(1);
  expect(on.reminders()).toEqual(["Book the hotel"]);
  expect(on.requests[0]!.text).toContain(DROPPED);
});

test.each([
  ["a Reset", "startOver"],
  ["the conversation went to somebody else", "handOff"],
] as const)("a promise judged after the call came back is dropped after %s", async (_, change) => {
  const on = await backWhileJudged();
  await on[change]();
  on.promised();
  // The gateway has acted on the verdict by the time that another request is done.
  on.follow([{ says: "Hello." }]);
  on.type("Hello");
  await until(() => on.done(PHONE) === 1);
  await on.settled();
  expect(on.accepted()).toBe(0);
  expect(on.requests).toHaveLength(1);
});
