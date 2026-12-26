/**
 * What the voice promised on a call that lost its line, when the owner has asked for the same since.
 * With the real gateway, daemon runtime and ledger, and scripted models.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createDecisionsClassifier,
  createPromiseJudge,
  OpenAiLiveGateway,
} from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { enrollPhone, onCleanup, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { withoutCredentialsIn } from "./kept-for-owner.ts";
import { excludeTask } from "./main-conversation-fixture.ts";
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
async function droppedCall({ judge = async () => true } = {}) {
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
  const gateway: OpenAiLiveGateway = new OpenAiLiveGateway({
    apiKey: "synthetic",
    onFunctionCall: (call) => work.runtime.handleOpenAiFunctionCall(call),
    onTurn: (turn) => work.runtime.recordVoiceTurn(turn),
    activeTask: (session) => work.runtime.activeTaskInstruction(session),
    openWork: (session) => work.runtime.openWork(session),
    classify: createDecisionsClassifier(decisions),
    judgePromise: async (...input) => (await promise(...input)) && judge(),
    fetch: async () =>
      Response.json({ session: { id: "live" }, transport: { sdp: "v=0\r\nanswer" } }),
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
  const work = await startTypedWork({ openAiRealtime: gateway }, { isOn: true });
  enrollPhone(work.ledger, "handset");
  const mac = await work.owner(MAC);
  const phone = await work.owner(PHONE, "handset");
  const call = (method: "POST" | "DELETE", extra: object) =>
    fetch(`http://127.0.0.1:${work.runtime.port}/v1/openai/calls`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: MAC, connectionEpoch: mac.socket.epoch, ...extra }),
    });
  expect((await call("POST", { sdp: "v=0\r\n" })).status).toBe(200);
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
  say("input", HOTEL, 1_000);
  await until(() => spoken() === 1);
  say("output", PROMISE, 3_000);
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
