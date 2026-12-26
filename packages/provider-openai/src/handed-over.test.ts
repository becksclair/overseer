/**
 * She heard the owner, and hands over what she wants done. Whether that takes her computer is not for
 * the judge to overrule: what asks for something goes on. Otherwise she says that she will check, and
 * nobody does.
 */
import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { FakeSocket } from "./gateway-fixture.ts";
import { type FunctionCall, type LiveGatewayOptions, OpenAiLiveGateway } from "./index.ts";
import { createDecisionsClassifier } from "./intent.ts";
import { openAiPrompts } from "./prompts/index.ts";

ownClock();

const { notWork } = openAiPrompts("en");
const ASKED = "I’ll try! Oh, and what did Ilse write you this morning?";
const LETTER = "Send Nora the letter";

type Verdict = {
  choice: string;
  confidence: number;
  probabilities?: { value: string; probability: number }[];
};

const verdict = (
  choice: string,
  confidence: number,
  probabilities: Record<string, number> = {},
) => ({
  choice,
  confidence,
  probabilities: Object.entries(probabilities).map(([value, probability]) => ({
    value,
    probability,
  })),
});
/** Taken for talk. */
const TALK = verdict("none", 0.72, { cancel: 0.12, steer: 0.11, none: 0.77 });
const YES = verdict("yes", 0.9);
const NO = verdict("no", 0.9);
const running = { activeTask: () => LETTER };

/**
 * A call on which the judge answers as told. `asked` is whether the words ask for anything, `state`
 * whether they ask how things stand.
 */
async function call(
  intent: Verdict,
  {
    asked = YES,
    state,
    channel,
    ...options
  }: Partial<LiveGatewayOptions> & {
    asked?: Verdict;
    state?: Verdict;
    channel?: "phone_call";
  } = {},
) {
  const calls: FunctionCall[] = [];
  const errors: unknown[] = [];
  const sent: Record<string, unknown>[] = [];
  const questions: string[][] = [];
  let socket = new FakeSocket();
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
        const names = JSON.parse(String(init.body)).questions.map(
          ({ name }: { name: string }) => name,
        );
        questions.push(names);
        return Response.json({
          answers: names.map((name: string) =>
            name === "intent"
              ? intent
              : name === "asked"
                ? asked
                : name === "asks_state"
                  ? state
                  : verdict("nothing", 0.9),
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
    questions,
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
    /** Says it on a Mac call, where the microphone's edges come from the app. */
    saysAtMac(delta: string) {
      const ids = { voiceSessionId: "session", providerSessionId: "provider" };
      gateway.desktopSpeechStarted(ids);
      this.says(delta);
      gateway.desktopSpeechEnded(ids);
    },
    /** What her handoff came back with. */
    told: () =>
      sent.flatMap(({ type, delegation_id, content }) =>
        type === "session.commentary.append" && delegation_id === "item" ? [String(content)] : [],
      ),
  };
}

/** As recorded on two calls while a message waited on its card: each time the question was dropped. */
test.each([
  ["at 0.63", verdict("none", 0.63, { cancel: 0.04, steer: 0.27, none: 0.69 })],
  ["at 0.72", TALK],
] as const)(
  "a question she hands over after small talk is looked up, though taken for talk %s",
  async (_, intent) => {
    const c = await call(intent, { ...running, state: verdict("no", 0.96) });
    c.says(ASKED);
    c.sheHandsOver();
    await Bun.sleep(3_000);
    // If the work waits for an answer, this is not known to be it.
    expect(c.calls).toMatchObject([
      { name: "steer_operator", instruction: ASKED, isUnclear: true },
    ]);
    expect(c.told()).not.toContain(notWork);
    expect(c.errors).toEqual([]);
  },
);

test.each([
  ["talk", TALK],
  ["a mere mention", verdict("offer", 0.6)],
] as const)("with nothing running it starts work, though taken for %s", async (_, intent) => {
  const c = await call(intent);
  c.says(ASKED);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect(c.calls).toMatchObject([{ name: "delegate_to_operator", instruction: ASKED }]);
});

test("it is done as well if she hands it over once the judge has answered", async () => {
  const c = await call(TALK, running);
  c.says(ASKED);
  await Bun.sleep(2_000);
  expect([c.questions.length, c.calls]).toEqual([1, []]);
  c.sheHandsOver();
  await Bun.sleep(4_000);
  expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: ASKED }]);
  expect(c.told()).not.toContain(notWork);
});

test("talk that asks for nothing is no work", async () => {
  const c = await call(TALK, { ...running, asked: NO });
  c.says("The water is the hard part.");
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect([c.calls, c.told()]).toEqual([[], [notWork]]);
});

test("what she does not hand over stays talk", async () => {
  const c = await call(TALK, running);
  c.says(ASKED);
  await Bun.sleep(10_000);
  expect(c.calls).toEqual([]);
});

test.each([
  ["a goodbye ends the call", verdict("hangup", 0.9), "end_voice_call"],
  ["a stop stops the work", verdict("cancel", 0.9), "cancel_operator_task"],
] as const)("%s, though she hands it over and it asks for something", async (_, intent, name) => {
  const c = await call(intent, running);
  c.says("That will do for today, thank you.");
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect(c.calls.map((entry) => entry.name)).toEqual([name]);
});

test("nothing is done if it can be for either of two things that were said", async () => {
  const c = await call(TALK, running);
  c.says(ASKED);
  await Bun.sleep(2_000);
  c.says("And did the framer answer?");
  await Bun.sleep(2_000);
  expect(c.questions).toHaveLength(2);
  c.sheHandsOver();
  await Bun.sleep(4_000);
  expect([c.calls, c.told()]).toEqual([[], [notWork]]);
});

test("a caller's request goes on whichever of their words it was for", async () => {
  const c = await call(TALK, { channel: "phone_call", isExternalPhoneSession: () => true });
  c.says("I am calling about the lemon trees.");
  await Bun.sleep(2_000);
  c.says("Can somebody call me back?");
  await Bun.sleep(5_000);
  c.sheHandsOver();
  await Bun.sleep(4_000);
  expect(c.calls).toHaveLength(1);
  expect(c.questions.flat()).not.toContain("asked");
  expect(c.told()).not.toContain(notWork);
});

test("with the camera on it is held as before, as it can be about what she sees", async () => {
  const c = await call(TALK, { ...running, cameraOn: () => true });
  c.says("What am I holding here?");
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect([c.calls, c.told()]).toEqual([[], [notWork]]);
  expect(c.questions.flat()).not.toContain("asked");
});

test("with the Mac's screen in reach it is held as before, by the rules of the Mac", async () => {
  const c = await call(TALK, { desktopMode: () => "read" as const });
  c.saysAtMac("The water is the hard part.");
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect([c.calls, c.told()]).toEqual([[], [notWork]]);
  expect(c.questions.flat()).not.toContain("asked");
});

test("what may ask how things stand is answered with that", async () => {
  const c = await call(TALK, { ...running, state: verdict("yes", 0.6) });
  c.says("How are those going?");
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect(c.calls).toEqual([]);
  expect(c.told()).toEqual([expect.stringMatching(/\n./u)]);
  expect(c.told()[0]).toStartWith(`${notWork}\n`);
});

test("an answer to an offer stays one", async () => {
  const c = await call(TALK, {
    waitingTask: () => ({ state: "offered" as const, instruction: LETTER, offerId: "offer" }),
  });
  c.says("Hm, what was that?");
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect([c.calls, c.told()]).toEqual([[], [notWork]]);
});

test("words that do not seem to ask how things stand are work once she hands them over", async () => {
  const c = await call(TALK, { ...running, state: verdict("no", 0.6) });
  c.says(ASKED);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: ASKED }]);
});
