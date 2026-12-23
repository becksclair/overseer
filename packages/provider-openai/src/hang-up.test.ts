import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { OpenAiLiveGateway, type FunctionCall, type TurnIntent } from "./index.ts";

const ASK = "Look up whether the museum is open on Friday. I'm off, bye!";

/** A private call. `judge` settles what each of her turns means. */
async function call(
  judge: (text: string) => TurnIntent | Promise<TurnIntent>,
  { activeTask, turnGapMs = 5_000 }: { activeTask?: string; turnGapMs?: number } = {},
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
  const errors: unknown[] = [];
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    timing: {
      userTurnGapMs: turnGapMs,
      delegatedTurnGapMs: turnGapMs,
      missedDelegationMs: 5_000,
      workingNudgeMs: [],
    },
    fetch: async () =>
      Response.json({ session: { id: "provider" }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    classify: async ({ dialogue }) => {
      const { text } = dialogue.at(-1)!;
      judged.push(text);
      return judge(text);
    },
    activeTask: () => activeTask,
    onFunctionCall: async (request) => void requests.push(request),
    onError: (error) => errors.push(error),
  });
  await gateway.createCall({
    voiceSessionId: "session",
    sdp: "v=0\r\n",
    isMediaReconnect: false,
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
    errors,
    say: (text: string) =>
      emit("session.input_transcript.delta", { delta: text, start_ms: 1_000, end_ms: 4_000 }),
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
      voiceSessionId: "session",
      providerSessionId: "provider",
      providerCallId: expect.any(String),
      name: "delegate_to_operator",
      instruction: ASK,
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
