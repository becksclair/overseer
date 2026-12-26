/**
 * She heard the owner, and hands over what she wants done. A judge that takes the same words for talk
 * can hold that back, but not if it thought of work as well. Otherwise she says that she will check,
 * and nobody does.
 */
import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { FakeSocket } from "./gateway-fixture.ts";
import { type FunctionCall, type LiveGatewayOptions, OpenAiLiveGateway } from "./index.ts";
import { createDecisionsClassifier } from "./intent.ts";
import { openAiPrompts } from "./prompts/index.ts";

ownClock();

const { notWork } = openAiPrompts("en");
const ASKED = "My hands are wet. By the way, what did Ilse write me this morning?";
const LETTER = "Send Nora the letter";

type Verdict = {
  choice: string;
  confidence: number;
  probabilities?: { value: string; probability: number }[];
};

/** A call on which the judge answers as told. `state` is whether the words ask how things stand. */
async function call(
  intent: Verdict,
  {
    state,
    channel,
    ...options
  }: Partial<LiveGatewayOptions> & { state?: Verdict; channel?: "phone_call" } = {},
) {
  const calls: FunctionCall[] = [];
  const errors: unknown[] = [];
  const sent: Record<string, unknown>[] = [];
  let socket = new FakeSocket();
  let judged = 0;
  let atMs = 0;
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    fetch: async () =>
      Response.json({ session: { id: "provider" }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      socket = new FakeSocket();
      socket.send = (raw) => void sent.push(JSON.parse(raw));
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    classify: createDecisionsClassifier({
      apiKey: "fixture",
      fetch: (async (_url: string, init: RequestInit) => {
        judged += 1;
        const { questions } = JSON.parse(String(init.body));
        return Response.json({
          answers: questions.map(({ name }: { name: string }) =>
            name === "intent"
              ? intent
              : name === "asks_state"
                ? state
                : { choice: "nothing", confidence: 0.9 },
          ),
        });
      }) as unknown as typeof fetch,
    }),
    onFunctionCall: async (input) => void calls.push(input),
    onError: (error) => errors.push(error),
    workingNudges: "off",
    ...(state && { openWork: () => [] }),
    ...options,
  });
  await gateway.createCall({
    voiceSessionId: "session",
    sdp: "v=0\r\n",
    ...(channel && { sessionChannel: channel }),
    persona: { effectiveLiveInstructions: "Be Kate.", assistantName: "Kate", voice: "marin" },
  });
  const push = (type: string, data: object) =>
    socket.emit({ type, event_id: crypto.randomUUID(), ...data });
  return {
    calls,
    errors,
    judged: () => judged,
    says: (delta: string) =>
      push("session.input_transcript.delta", {
        delta,
        start_ms: (atMs += 5_000),
        end_ms: atMs + 500,
      }),
    sheHandsOver: () =>
      push("session.delegation.created", {
        delegation: { id: "item", type: "delegation", target: "client" },
      }),
    /** What her handoff came back with. */
    told: () =>
      sent.flatMap(({ type, delegation_id, content }) =>
        type === "session.commentary.append" && delegation_id === "item" ? [String(content)] : [],
      ),
  };
}

/** Taken for talk, with so much left for each other choice. */
const talk = (others: Record<string, number>) => ({
  choice: "none",
  confidence: 0.63,
  probabilities: Object.entries(others).map(([value, probability]) => ({ value, probability })),
});
const TALK = talk({ steer: 0.27, delegate: 0.27 });
const NO = { choice: "no", confidence: 0.9 };
const running = { activeTask: () => LETTER };

test.each([
  ["beside other work", running, "steer_operator"],
  ["with nothing running", {}, "delegate_to_operator"],
] as const)("what she hands over is done if the judge is unsure, %s", async (_, state, name) => {
  const c = await call(TALK, state);
  c.says(ASKED);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect(c.calls).toMatchObject([{ name, instruction: ASKED }]);
  // If the work waits for an answer, this is not known to be it.
  expect(c.calls[0]!.isUnclear).toBe(name === "steer_operator" ? true : undefined);
  expect(c.told()).not.toContain(notWork);
  expect(c.errors).toEqual([]);
});

test("it is done as well if she hands it over once the judge has answered", async () => {
  const c = await call(TALK, running);
  c.says(ASKED);
  await Bun.sleep(2_000);
  expect([c.judged(), c.calls]).toEqual([1, []]);
  c.sheHandsOver();
  await Bun.sleep(4_000);
  expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: ASKED }]);
  expect(c.told()).not.toContain(notWork);
});

test("nothing is done if it can be for either of two things that were said", async () => {
  const c = await call(TALK, running);
  c.says(ASKED);
  await Bun.sleep(2_000);
  c.says("Hm, okay then.");
  await Bun.sleep(2_000);
  expect(c.judged()).toBe(2);
  c.sheHandsOver();
  await Bun.sleep(4_000);
  expect(c.calls).toEqual([]);
  expect(c.told()).toEqual([notWork]);
});

test("a caller's request goes on whichever of their words it was for", async () => {
  const c = await call(TALK, { channel: "phone_call", isExternalPhoneSession: () => true });
  c.says("I am calling about the lemon trees.");
  await Bun.sleep(2_000);
  c.says("Can somebody call me back?");
  await Bun.sleep(5_000);
  expect(c.judged()).toBe(2);
  c.sheHandsOver();
  await Bun.sleep(4_000);
  expect(c.calls).toHaveLength(1);
  expect(c.told()).not.toContain(notWork);
});

test("what she does not hand over stays talk", async () => {
  const c = await call(TALK, running);
  c.says("The water is the hard part.");
  await Bun.sleep(10_000);
  expect(c.calls).toEqual([]);
});

test.each([
  ["a judge that hardly thinks of work holds it back", talk({ steer: 0.1 }), {}, true],
  ["what asks for nothing is no work", talk({ offer: 0.35, cancel: 0.1 }), {}, true],
  ["with the camera on, it is about what she sees", TALK, { cameraOn: () => true }, true],
  [
    "what may ask how things stand is answered with that",
    TALK,
    { state: { choice: "yes", confidence: 0.6 } },
    false,
  ],
  [
    "an answer to an offer stays one",
    TALK,
    {
      waitingTask: () => ({ state: "offered" as const, instruction: LETTER, offerId: "offer" }),
    },
    true,
  ],
] as const)("%s", async (_, verdict, state, isAll) => {
  const c = await call(verdict, { ...("waitingTask" in state ? {} : running), ...state });
  c.says(ASKED);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect(c.calls).toEqual([]);
  expect(c.told()).toHaveLength(1);
  if (isAll) expect(c.told()[0]).toBe(notWork);
  else expect(c.told()[0]).toStartWith(`${notWork}\n`);
});

test("words that do not seem to ask how things stand are work once she hands them over", async () => {
  const c = await call(TALK, { ...running, state: { ...NO, confidence: 0.6 } });
  c.says(ASKED);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: ASKED }]);
});
