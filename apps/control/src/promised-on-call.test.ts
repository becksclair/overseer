/**
 * What the voice promised on a call that lost its line, when the owner has asked for the same since.
 * With the real gateway, daemon runtime and ledger, and scripted models.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  createDecisionsClassifier,
  createPromiseJudge,
  createRuleChangeJudge,
  OpenAiLiveGateway,
} from "@overseer/provider-openai";
import type { StandingInstruction } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { enrollPhone, onCleanup, outcomes, reset, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { working as helping } from "./chat-lane-fixture.ts";
import { withoutCredentialsIn } from "./kept-for-owner.ts";
import type { Ledger } from "./ledger.ts";
import { append, excludeTask } from "./main-conversation-fixture.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { CALL_OVER } from "./source-facts.ts";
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
  before,
  isUp = false,
  left = "more",
  ...options
}: {
  judge?: () => Promise<boolean>;
  said?: string;
  reply?: string;
  /** Happens before anything is said. */
  before?: (ledger: Ledger) => void;
  /** The line holds, and nobody acts on what she said yet. */
  isUp?: boolean;
  /** What the judge finds left of the promise once the call is over. */
  left?: "nothing" | "more";
} & Pick<
  OperatorRuntimeOptions,
  "judgeRuleChange" | "isSessionExcludedFromHindsight" | "lastWordsWaitMs"
> = {}) {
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
          choice: { intent: "none", takes_on: "takes_on", left }[name] ?? "no",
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
  const liveGateway = (): OpenAiLiveGateway =>
    new OpenAiLiveGateway({
      apiKey: "synthetic",
      onFunctionCall: (call) => {
        const taken = work.runtime.handleOpenAiFunctionCall(call);
        handedOver.push(taken);
        return taken;
      },
      onTurn: (turn) => work.runtime.recordVoiceTurn(turn),
      activeTask: (session) => work.runtime.activeTaskInstruction(session),
      openWork: (session) => work.runtime.openWork(session),
      doneWork: (session, leg) => work.runtime.doneWork(session, leg),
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
      timing: {
        userTurnGapMs: 20,
        assistantTurnGapMs: 20,
        lateHangUpMs: LATE_MS,
        ...(isUp && { missedDelegationMs: LATE_MS }),
      },
    });
  const parts = { ...options, openAiRealtime: liveGateway() };
  const work = await startTypedWork(parts, { isOn: true });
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
  before?.(work.ledger);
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
  if (!isUp) expect((await call("DELETE", { reason: "media-recovery" })).status).toBe(200);
  const waits = timers.mock.calls.filter(([, ms]) => ms === 60_000 || ms === LATE_MS);
  timers.mockRestore();
  const judgedBefore = judged.length;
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
    /** The daemon stops as for an update, and the next one knows nothing but its ledger. */
    restart: () => work.restart(() => void (parts.openAiRealtime = liveGateway())),
    startOver: async () => {
      mac.socket.send(reset(MAC, mac.socket.epoch, "reset", 1));
      await until(() => work.ledger.operatorGeneration(MAC)?.threadGeneration === 2);
    },
    handOff: () =>
      append(work.ledger, MAC, { type: "SessionOwnerChanged", payload: { owner: "none" } }),
    /** Whatever the gateway handed over so far was taken or turned down. */
    settled: () => Promise.all(handedOver),
    /** What went to a judge since the line dropped. */
    judgedSince: () => judged.slice(judgedBefore),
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

test("a promise does not wait forever for what was typed since, and learns that it still runs", async () => {
  const on = await droppedCall({ lastWordsWaitMs: 0 });
  const finish = on.holdWorkers();
  on.follow([helping("the hotel")]);
  on.type(HOTEL);
  await until(() => on.workers.length === 1);
  on.follow([{ says: "That is under way." }, { says: "It is set." }]);
  on.giveUp();
  await until(() => on.done(MAC) === 1);
  expect(on.requests).toHaveLength(2);
  for (const fact of [DROPPED, "still being worked on", "must not be done again"])
    expect(on.requests[1]!.text).toContain(fact);
  finish();
  await until(() => on.done(PHONE) === 1);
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

test.each([
  ["after the line dropped", false],
  ["while the call is up", true],
])("a promise is kept if the daemon stops %s", async (_, isUp) => {
  const on = await droppedCall({ isUp });
  on.follow([saves("Book the hotel"), { says: "Saved." }]);
  await on.restart();
  await until(() => on.done(MAC) === 1);
  expect(on.accepted()).toBe(1);
  expect(on.reminders()).toEqual(["Book the hotel"]);
  for (const fact of ["told the owner on the call", "must not be done again", HOTEL, PROMISE])
    expect(on.requests[0]!.text).toContain(fact);
});

test("a promise kept over a restart comes with what was typed since", async () => {
  const on = await droppedCall();
  on.follow([
    saves("Book the hotel"),
    { says: "It is set for tomorrow at six." },
    { says: "Nothing is left to do." },
  ]);
  on.type(HOTEL);
  await until(() => on.done(PHONE) === 1);
  await on.restart();
  await until(() => on.done(MAC) === 1);
  for (const fact of ["must not be done again", "You: It is set for tomorrow at six."])
    expect(on.requests[2]!.text).toContain(fact);
  expect(on.reminders()).toEqual(["Book the hotel"]);
});

test.each([
  ["nothing", 0],
  ["more", 1],
] as const)("of a promise to hang up, %s is left once they have", async (left, accepted) => {
  const said = "Hang up, please.";
  const on = await droppedCall({ isUp: true, said, reply: "Sure, I'll hang up.", left });
  on.follow([{ says: "All done." }, { says: "Nothing is left to do." }]);
  await on.hangUp();
  await until(() => on.judgedSince().some(({ names }) => names.includes("takes_on")));
  // The gateway has acted on the verdict by the time that another request is done.
  on.type("Hello");
  await until(() => on.done(PHONE) === 1);
  await on.settled();
  expect(on.accepted()).toBe(accepted);
  if (!accepted) return expect(on.requests).toHaveLength(1);
  // The work is accepted a moment before the model is asked for it.
  const work = () => on.requests.find(({ text }) => text.includes("told the owner on the call"));
  await until(() => work() !== undefined);
  expect(work()!.text).toContain(CALL_OVER);
});

test("a promise is no addition to work of the same call that ends with the daemon", async () => {
  const on = await droppedCall({ isUp: true });
  const finish = on.keepBusy();
  on.follow([{ says: "The flowers are ordered." }]);
  await on.runtime.handleOpenAiFunctionCall({
    voiceSessionId: MAC,
    providerSessionId: "live-1",
    providerCallId: "flowers",
    name: "delegate_to_operator",
    instruction: "Order the flowers",
  });
  await until(() => on.requests.length === 1);
  on.follow([saves("Book the hotel"), { says: "Saved." }]);
  await on.restart();
  finish();
  await until(() => on.reminders().length === 1);
  expect(on.accepted()).toBe(2);
});

test("nothing is saved at a stop if she promised nothing", async () => {
  const on = await droppedCall({ judge: async () => false });
  await on.restart();
  expect(on.accepted()).toBe(0);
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
  expect(on.judgedSince().map(({ names }) => names)).toEqual([["takes_on", "left"]]);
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

const CORRECTION = "I named the wrong coffee. What I want is the Marlin, not the Heron.";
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
      said: CORRECTION,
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

test("a correction that is kept late leaves what the owner set while the chat was at work", async () => {
  const on = await droppedCall({
    said: CORRECTION,
    reply: "I'll change that to the Marlin.",
    judgeRuleChange: latestCounts,
    lastWordsWaitMs: 0,
  });
  const store = on.ledger.standingInstructions;
  store.change({ action: "add", text: ofCoffee("Heron") }, "assistant");
  const finish = on.holdWorkers();
  on.follow([helping("the ferns")]);
  on.type("Sort the photos of the ferns.");
  await until(() => on.workers.length === 1);
  const typed = Date.now();
  await until(() => Date.now() > typed);
  store.change({ ...store.list()[0]!, action: "update", text: ofCoffee("Finch") }, "owner");
  const { id, revision } = store.list()[0]!;
  on.follow([
    ["list_standing_instructions"],
    ["update_standing_instruction", { id, revision, text: ofCoffee("Marlin") }],
    { says: "That is how it stands." },
    { says: "They are sorted." },
  ]);
  on.giveUp();
  await until(() => on.done(MAC) === 1);
  expect(store.list()).toMatchObject([{ text: ofCoffee("Finch") }]);
  finish();
  await until(() => on.done(PHONE) === 1);
});

/**
 * No model may read this call. The owner corrects a rule on it, the line drops, and then they set
 * that rule to the Finch in Settings.
 */
async function correctedInPrivate(how: "withheld" | "excluded") {
  const judged: string[] = [];
  const on = await droppedCall({
    said: CORRECTION,
    reply: "I'll change that to the Marlin.",
    judgeRuleChange: async (input) => void judged.push(JSON.stringify(input.dialogue)),
    // Outside the main conversation, only that check knows of it.
    ...(how === "excluded" && { isSessionExcludedFromHindsight: (id: string) => id === MAC }),
    before: ({ conversation }) =>
      how === "excluded" ? conversation.leave(MAC) : conversation.withhold(MAC),
  });
  const store = on.ledger.standingInstructions;
  store.change({ action: "add", text: ofCoffee("Heron") }, "assistant");
  store.change({ ...store.list()[0]!, action: "update", text: ofCoffee("Finch") }, "owner");
  const [{ id, revision, updatedAt }] = store.list() as [StandingInstruction];
  await until(() => Date.now() > Date.parse(updatedAt));
  return {
    ...on,
    judged,
    rule: () => store.list()[0]!.text,
    /** What the Brain does with the next request. */
    triesMarlin: (...before: Call[]) =>
      on.follow([
        ...before,
        ["list_standing_instructions"],
        ["update_standing_instruction", { id, revision, text: ofCoffee("Marlin") }],
        { says: "That is how it stands." },
      ]),
  };
}

describe.each(["withheld", "excluded"] as const)("on a call that is %s", (how) => {
  test("a correction that is kept late does not go over a later change in Settings", async () => {
    const on = await correctedInPrivate(how);
    on.triesMarlin();
    on.giveUp();
    await until(() => on.done(MAC) === 1);
    expect(on.rule()).toBe(ofCoffee("Finch"));
    expect(on.requests.at(-1)!.text).toContain("by hand in Settings");
    expect(on.judged).toEqual([]);
  });

  test("nor does it if the daemon stopped meanwhile", async () => {
    const on = await correctedInPrivate(how);
    on.triesMarlin();
    await on.restart();
    // Outside the main conversation it waits for the app that it was asked in.
    await on.owner(MAC);
    await until(() => on.done(MAC) === 1);
    expect(on.rule()).toBe(ofCoffee("Finch"));
    expect(on.judged).toEqual([]);
  });

  test("nor does it as an addition to work asked for since", async () => {
    const on = await correctedInPrivate(how);
    // Its first call is not started, because it has not read the addition yet.
    on.triesMarlin(["list_standing_instructions"]);
    await on.comesBack();
    const finish = on.keepBusy();
    const call = { voiceSessionId: MAC, providerSessionId: "live-2" };
    const working = on.runtime.handleOpenAiFunctionCall({
      ...call,
      name: "delegate_to_operator",
      providerCallId: "ferns",
      instruction: "Water the ferns.",
    });
    await until(() => on.requests.length === 1);
    await on.runtime.handleOpenAiFunctionCall({
      ...call,
      name: "steer_operator",
      providerCallId: "coffee",
      instruction: CORRECTION,
      promised: [{ reply: "I'll change that.", at: Date.now() - 60_000, isDropped: true }],
    });
    finish();
    await working;
    await until(() => on.done(MAC) === 1);
    expect(on.rule()).toBe(ofCoffee("Finch"));
    expect(on.requests.at(-1)!.text).toContain("by hand in Settings");
    expect(on.judged).toEqual([]);
  });

  test("what the owner asks for after that change is saved", async () => {
    const on = await correctedInPrivate(how);
    on.triesMarlin();
    on.typeHere("Make it the Marlin after all.");
    await until(() => on.done(MAC) === 1);
    expect(on.rule()).toBe(ofCoffee("Marlin"));
  });
});

test("with something else said since, the judge learns of the change but not of the call", async () => {
  const on = await correctedInPrivate("withheld");
  on.follow([{ says: "Morning." }]);
  on.type("Good morning.");
  await until(() => on.done(PHONE) === 1);
  on.triesMarlin();
  on.giveUp();
  await until(() => on.done(MAC) === 1);
  expect(on.judged).toHaveLength(1);
  expect(JSON.parse(on.judged[0]!)).toEqual([
    { role: "settings", action: "update" },
    { role: "user", text: "Good morning." },
    { role: "assistant", text: "Morning." },
  ]);
  expect(on.rule()).toBe(ofCoffee("Finch"));
});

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
