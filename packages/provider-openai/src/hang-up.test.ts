import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { until } from "@overseer/test-support";
import {
  OpenAiLiveGateway,
  type FunctionCall,
  type TurnIntent,
  type WaitingTask,
} from "./index.ts";
import type { LastWordsJudge, TurnIntentRequest } from "./intent.ts";

ownClock();

const ASK = "Look up whether the museum is open on Friday. I'm off, bye!";

/** A private call. `judge` settles what each of her turns means. */
async function call(
  judge: (text: string, request: TurnIntentRequest) => TurnIntent | Promise<TurnIntent>,
  {
    activeTask,
    waitingTask,
    turnGapMs = 5_000,
    lateHangUpMs = 60_000,
    judgeLastWords,
    starts,
    phone,
  }: {
    phone?: () => "owner" | "locked" | "caller";
    activeTask?: string | (() => string | undefined);
    waitingTask?: WaitingTask;
    turnGapMs?: number;
    lateHangUpMs?: number;
    judgeLastWords?: LastWordsJudge;
    /** Ends once the work that was asked for has begun. */
    starts?: Promise<void>;
  } = {},
) {
  const socket = {
    readyState: 1,
    onmessage: null as ((event: { data: string }) => void) | null,
    onopen: null as (() => void) | null,
    onclose: null as (() => void) | null,
    onerror: null as (() => void) | null,
    send() {},
    close() {},
  };
  const requests: FunctionCall[] = [];
  const judged: string[] = [];
  const dropped: string[] = [];
  const errors: unknown[] = [];
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    isExternalPhoneSession: () => !!phone && phone() !== "owner",
    isPhoneAuthLocked: () => phone?.() === "locked",
    timing: {
      userTurnGapMs: turnGapMs,
      delegatedTurnGapMs: turnGapMs,
      missedDelegationMs: 5_000,
      workingNudgeMs: [],
      lateHangUpMs,
    },
    fetch: async () =>
      Response.json({ session: { id: "provider" }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    classify: async (request) => {
      const { text } = request.dialogue.at(-1)!;
      judged.push(text);
      return judge(text, request);
    },
    activeTask: () => (typeof activeTask === "function" ? activeTask() : activeTask),
    waitingTask: () => waitingTask,
    judgeLastWords,
    onRequestDropped: ({ text }) => dropped.push(text),
    onFunctionCall: async (request) => {
      requests.push(request);
      await starts;
    },
    onError: (error) => errors.push(error),
  });
  await gateway.createCall({
    voiceSessionId: "session",
    sdp: "v=0\r\n",
    isMediaReconnect: false,
    ...(phone && { sessionChannel: "phone_call" as const }),
    persona: { effectiveLiveInstructions: "Be Kate.", assistantName: "Kate", voice: "marin" },
  });
  const emit = (type: string, data: object) =>
    socket.onmessage?.({
      data: JSON.stringify({ type, event_id: crypto.randomUUID(), ...data }),
    });
  return {
    gateway,
    requests,
    judged,
    dropped,
    errors,
    say: (text: string) =>
      emit("session.input_transcript.delta", { delta: text, start_ms: 1_000, end_ms: 4_000 }),
    providerEnds: () => emit("session.closed", { session: { id: "provider" } }),
    handOff: () => emit("session.delegation.created", { delegation: { id: "item_handoff" } }),
    hangUp: () => gateway.closeCall("session", { hungUp: true }),
  };
}

test.each([
  ["with the hand-off on its way", true, "delegate"],
  ["with a hand-off that the judge is unsure about", true, "unsure"],
  ["before the voice model handed it off", false, "delegate"],
] as const)("work asked for in her last words starts after she hangs up, %s", async (...row) => {
  const [, handedOff, intent] = row;
  const c = await call(() => intent);
  c.say(ASK);
  if (handedOff) c.handOff();
  c.hangUp();
  await until(() => c.requests.length > 0);
  await Bun.sleep(20);
  expect(c.requests).toEqual([
    {
      beganAt: expect.any(Number),
      voiceSessionId: "session",
      providerSessionId: "provider",
      providerCallId: expect.any(String),
      name: "delegate_to_operator",
      instruction: ASK,
      said: [{ providerSessionId: "provider", role: "user", startMs: 1000 }],
      afterHangUp: true,
    },
  ]);
  expect(c.errors).toEqual([]);
});

test("a hand-off that was still being judged when she hung up starts once", async () => {
  const verdict = Promise.withResolvers<TurnIntent>();
  const c = await call(() => verdict.promise, { turnGapMs: 1 });
  c.say(ASK);
  c.handOff();
  await until(() => c.judged.length === 1);
  c.hangUp();
  verdict.resolve("delegate");
  await until(() => c.requests.length > 0);
  await Bun.sleep(20);
  expect(c.requests).toMatchObject([{ name: "delegate_to_operator", afterHangUp: true }]);
});

test("what she adds before she hangs up waits for the work to begin", async () => {
  const { promise: starts, resolve: begin } = Promise.withResolvers<void>();
  let running: string | undefined;
  const c = await call(() => (running ? "steer" : "delegate"), {
    activeTask: () => running,
    starts,
    turnGapMs: 1,
  });
  c.say(ASK);
  c.handOff();
  await until(() => c.requests.length === 1);
  running = ASK;
  c.say("Look for Saturday too.");
  c.hangUp();
  await until(() => c.judged.length === 2);
  await Bun.sleep(1_000);
  expect(c.requests).toHaveLength(1);
  begin();
  await until(() => c.requests.length === 2);
  expect(c.requests[1]).toMatchObject({ name: "steer_operator", afterHangUp: true });
  expect(c.errors).toEqual([]);
});

test("a request that already went out is not sent again", async () => {
  const c = await call(() => "delegate", { turnGapMs: 1 });
  c.say(ASK);
  c.handOff();
  await until(() => c.requests.length === 1);
  c.hangUp();
  await Bun.sleep(20);
  expect(c.requests).toHaveLength(1);
  expect(c.requests[0]!.afterHangUp).toBeUndefined();
});

test.each([
  ["steer", "steer_operator"],
  ["delegate", "steer_operator"],
  ["cancel", "cancel_operator_task"],
] as const)("with work running, %s in her last words is %s", async (intent, name) => {
  const c = await call(() => intent, { activeTask: "Compare hotels" });
  c.say(ASK);
  c.hangUp();
  await until(() => c.requests.length > 0);
  expect(c.requests).toMatchObject([{ name, afterHangUp: true }]);
});

test.each(["hangup", "none", "offer", "unsure"] as const)(
  "last words judged %s start nothing",
  async (intent) => {
    const c = await call(() => intent);
    c.say("Thanks, bye!");
    c.hangUp();
    await until(() => c.judged.length === 1);
    await Bun.sleep(20);
    expect(c.requests).toEqual([]);
  },
);

test("a call that ends any other way acts on nothing", async () => {
  const c = await call(() => "delegate");
  c.say(ASK);
  c.handOff();
  c.gateway.closeCall("session");
  await Bun.sleep(20);
  expect(c.judged).toEqual([]);
  expect(c.requests).toEqual([]);
});

test("last words survive the provider ending the call before the app reports the hang-up", async () => {
  const c = await call(() => "delegate");
  c.say(ASK);
  c.providerEnds();
  await Bun.sleep(20);
  // A lost call alone starts nothing.
  expect(c.judged).toEqual([]);
  c.hangUp();
  await until(() => c.requests.length > 0);
  c.hangUp();
  await Bun.sleep(20);
  expect(c.requests).toMatchObject([
    { name: "delegate_to_operator", instruction: ASK, afterHangUp: true },
  ]);
});

test.each([
  ["the call was closed for another reason first", 60_000, true],
  ["the hang-up came too late", 1, false],
])("the provider ended the call and %s: nothing starts", async (_case, lateHangUpMs, closed) => {
  const c = await call(() => "delegate", { lateHangUpMs });
  c.say(ASK);
  c.providerEnds();
  await Bun.sleep(20);
  if (closed) c.gateway.closeCall("session");
  c.hangUp();
  await Bun.sleep(20);
  expect(c.judged).toEqual([]);
  expect(c.requests).toEqual([]);
});

test("she can take back or add to what she asked for before anything starts", async () => {
  const seen: Array<string | undefined> = [];
  const take = async (last: string, intent: TurnIntent) => {
    let hungUp = false;
    const c = await call(
      (text, { activeTask }) => {
        // She is gone before the call itself could settle either turn.
        if (!hungUp) return new Promise(() => {});
        seen.push(activeTask);
        return text === ASK ? "delegate" : intent;
      },
      { turnGapMs: 1 },
    );
    c.say(ASK);
    c.handOff();
    await until(() => c.judged.length === 1);
    c.say(last);
    hungUp = true;
    c.hangUp();
    await until(() => c.judged.length === 3);
    await Bun.sleep(20);
    return c.requests.map(({ name, instruction }) => ({ name, instruction }));
  };
  expect(await take("Actually, leave it.", "cancel")).toEqual([]);
  expect(await take("And the ticket price.", "steer")).toEqual([
    { name: "delegate_to_operator", instruction: `${ASK}\nAnd the ticket price.` },
  ]);
  // The second turn is judged against the request that is about to start.
  expect(seen).toEqual([undefined, ASK, undefined, ASK]);
});

test.each([
  [
    { state: "queued", instruction: "Compare hotels", taskId: "task" },
    "cancel",
    { taskId: "task" },
  ],
  [{ state: "offered", instruction: "Compare hotels", offerId: "o" }, "cancel", { offerId: "o" }],
  [{ state: "offered", instruction: "Compare hotels", offerId: "o" }, "queue", { offerId: "o" }],
] as const)("her last words settle work that was %j: %s", async (waitingTask, intent, target) => {
  const c = await call((_text, request) => (request.waitingTask ? intent : "none"), {
    waitingTask,
  });
  c.say(ASK);
  c.hangUp();
  await until(() => c.requests.length > 0);
  expect(c.requests).toMatchObject([
    { name: `${intent}_operator_task`, ...target, afterHangUp: true },
  ]);
});

test.each(["desktop", "visual"] as const)(
  "a last request for her screen, judged %s, is reported instead of started",
  async (intent) => {
    const c = await call(() => intent);
    c.say("Close that window for me. Bye!");
    c.hangUp();
    await until(() => c.dropped.length > 0);
    expect(c.dropped).toEqual(["Close that window for me. Bye!"]);
    expect(c.requests).toEqual([]);
  },
);

test.each([
  ["a correction of finished work", true, 1],
  ["a goodbye", false, 0],
])("%s that the router sees no work in", async (_case, open, requests) => {
  const heard: string[] = [];
  const c = await call((_text, { allowHangup }) => (allowHangup ? "hangup" : "none"), {
    activeTask: "Compare hotels",
    judgeLastWords: async (dialogue) => {
      heard.push(dialogue.at(-1)!.text);
      return open;
    },
  });
  c.say("Oh, this evening, actually. Bye!");
  c.hangUp();
  await until(() => heard.length > 0);
  await Bun.sleep(20);
  expect(c.requests).toHaveLength(requests);
  if (open)
    expect(c.requests).toMatchObject([
      { name: "steer_operator", instruction: "Oh, this evening, actually. Bye!" },
    ]);
});

test.each([true, false])(
  "the unlocked owner's last phone request survives hang-up, already handed off %p",
  async (handed) => {
    const c = await call(() => "delegate", { phone: () => "owner" });
    const text = "Don't buy them. Bye.";
    c.say(text);
    if (handed) c.handOff();
    c.hangUp();
    await until(() => c.requests.length > 0);
    expect(c.requests).toMatchObject([
      {
        name: "delegate_to_operator",
        instruction: text,
        afterHangUp: true,
        said: [{ role: "user", startMs: 1000, providerSessionId: "provider" }],
      },
    ]);
    expect(c.errors).toEqual([]);
  },
);

test.each(["locked", "caller"] as const)(
  "a %s turn cannot become the owner's last request at hang-up",
  async (kind) => {
    let unlocked = false;
    const c = await call(() => "delegate", { phone: () => (unlocked ? "owner" : kind) });
    c.say("Buy them now.");
    unlocked = true;
    await c.hangUp();
    expect(c.judged).toEqual([]);
    expect(c.requests).toEqual([]);
    expect(c.errors).toEqual([]);
  },
);
