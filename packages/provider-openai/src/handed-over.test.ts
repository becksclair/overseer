/**
 * She heard the owner, and hands over what she wants done. Whether that takes her computer is not for
 * the judge to overrule: what asks for something goes on. A handoff that is held back as talk goes on
 * when she raises it once more, knowing that. Otherwise she says that she will check, and nobody does.
 */
import type { Sources } from "@overseer/protocol";
import { describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { FakeSocket } from "./gateway-fixture.ts";
import {
  type FunctionCall,
  type LiveGatewayOptions,
  OpenAiLiveGateway,
  type OpenWork,
} from "./index.ts";
import { createDecisionsClassifier } from "./intent.ts";
import { openAiPrompts } from "./prompts/index.ts";

ownClock();

const prompts = openAiPrompts("en");
const { notWork, answerHer, nothingDone, notAsked, handOverAgain, restStands } = prompts;
/** The note on held words says which they are, and, while work is open, that it is not meant. */
const held = (words: string, note = notWork, ...rest: string[]) =>
  [prompts.heldWords(words), note, ...rest].join(" ");
const ASKED = "I’ll try! Oh, and what did Ilse write you this morning?";
const TALK_WORDS = "The water is the hard part.";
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
/** As it is put on the record. */
const NO_VERDICT = { choice: "no", confidence: 0.9 };
const running = { activeTask: () => LETTER };

/**
 * A call on which the judge answers as told. `asked` is whether the words ask for anything, `state`
 * whether they ask how things stand.
 */
async function call(
  intent: Verdict | (() => Verdict),
  {
    asked = YES,
    state,
    calledOff = verdict("nothing", 0.9),
    changesKept = NO,
    lastingWish = NO,
    channel,
    judged,
    aboutScreen = {},
    judges,
    isReconnected = false,
    untouchedRequests,
    ...options
  }: Partial<LiveGatewayOptions> & {
    asked?: Verdict;
    state?: Verdict;
    calledOff?: Verdict;
    /** Whether something that is saved for the owner is wrong now. Asked only with `kept`. */
    changesKept?: Verdict;
    /** Whether the words hold a wish for the future. Asked with it. */
    lastingWish?: Verdict;
    channel?: "phone_call";
    /** What the judge says of the screen, by the name of the question. */
    aboutScreen?: Record<string, Verdict>;
    /** Holds the judge's answer until it settles. */
    judged?: Promise<void>;
    /** Answers for the judge, each request in its own time. What it leaves out is answered as told. */
    judges?: (questions: string[]) => Promise<Record<string, Verdict>>;
    /** It goes on from a connection of which nobody knows what she said last. */
    isReconnected?: boolean;
    /** What the owner wrote before the call and nothing came of. */
    untouchedRequests?: string[];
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
        await judged;
        const given = await judges?.(names);
        return Response.json({
          answers: names.map(
            (name: string) =>
              given?.[name] ??
              (name === "intent"
                ? typeof intent === "function"
                  ? intent()
                  : intent
                : name === "asked"
                  ? asked
                  : name === "asks_state"
                    ? state
                    : name === "changes_kept"
                      ? changesKept
                      : name === "lasting_wish"
                        ? lastingWish
                        : (aboutScreen[name] ?? calledOff)),
          ),
        });
      }) as unknown as typeof fetch,
    }),
    onFunctionCall: async (input) => void calls.push(input),
    onError: (error) => errors.push(error),
    judgePromise: async () => false,
    workingNudges: "off",
    ...(state && { openWork: () => [] }),
    ...options,
  });
  const connect = (isMediaReconnect = false, analysisSwap?: "enter" | "exit") =>
    gateway.createCall({
      voiceSessionId: "session",
      sdp: "v=0\r\n",
      ...(isMediaReconnect && { isMediaReconnect }),
      ...(channel && { sessionChannel: channel }),
      // A swap has another connection for the same call, and nothing is read for it again.
      ...(analysisSwap ? { analysisSwap, supportsAnalysisSwap: true } : { untouchedRequests }),
      persona: { effectiveLiveInstructions: "Be Kate.", assistantName: "Kate", voice: "marin" },
    });
  await connect(isReconnected);
  const push = (type: string, data: object) =>
    socket.emit({ type, event_id: crypto.randomUUID(), ...data });
  const given = (kind: "thinking" | "commentary", id: string) =>
    sent.flatMap(({ type, delegation_id, content }) =>
      type === `session.${kind}.append` && delegation_id === id ? [String(content)] : [],
    );
  return {
    calls,
    errors,
    questions,
    sheSays: (delta: string) =>
      push("session.output_transcript.delta", {
        delta,
        start_ms: (atMs += 5_000),
        end_ms: atMs + 500,
      }),
    hangsUp: () => gateway.closeCall("session", { hungUp: true }),
    resets: () => gateway.forgetConversation("session"),
    /** A rule was saved, and she is given the list of them as it is now. */
    rulesChange: (drawsOn?: { sources: Sources }) =>
      gateway.updateSessionInstructions("session", "Order the Heron.", drawsOn),
    /** The line drops. The app comes back for the same call with `reconnects`. */
    drops: (code?: "out_of_credits") => gateway.closeCall("session", { ...(code && { code }) }),
    reconnects: () => connect(true),
    /** Another call in the same session. */
    redials: () => connect(),
    /** Overseer itself stops. */
    stops: () => gateway.closeAll(),
    /** Goes to Analysis Mode and back, each time on another connection. */
    async visitsAnalysis() {
      gateway.setAnalysisMode("session", true);
      await connect(false, "enter");
      gateway.setAnalysisMode("session", false);
      await connect(false, "exit");
    },
    /** Only what Overseer sends and hears beside the call. It comes back by itself. */
    losesSideband: () => socket.onclose?.(),
    /** The service hears the owner begin, or stop, before any word of it is written. */
    hearsSpeech: (edge: "started" | "stopped") => push(`session.input_audio.speech_${edge}`, {}),
    standsBy() {
      push("session.paused", {});
      push("session.resumed", {});
    },
    /** The service compacted or swapped its engine, and most of the context is gone. */
    forgets() {
      for (const usage_ratio of [0.5, 0.2])
        push("session.usage.updated", { context_window: { usage_ratio } });
    },
    /** On the connection that she is on. */
    entersAnalysis() {
      gateway.setAnalysisMode("session", true);
    },
    says: (delta: string) =>
      push("session.input_transcript.delta", {
        delta,
        start_ms: (atMs += 5_000),
        end_ms: atMs + 500,
      }),
    sheHandsOver: (id = "item") =>
      push("session.delegation.created", {
        delegation: { id, type: "delegation", target: "client" },
      }),
    /** Says it on a Mac call, where the microphone's edges come from the app. */
    saysAtMac(delta: string) {
      const ids = { voiceSessionId: "session", providerSessionId: "provider" };
      gateway.desktopSpeechStarted(ids);
      this.says(delta);
      gateway.desktopSpeechEnded(ids);
    },
    /** The service confirms that she has what was last given to her to say. */
    async result(sources: Sources = [], providerCallId = "earlier") {
      await gateway.sendFunctionOutput({
        voiceSessionId: "session",
        providerSessionId: "provider",
        providerCallId,
        output: { status: "completed", summary: "The ferry leaves at nine." },
        sources,
      });
    },
    sheHasIt: () =>
      push("session.commentary.appended", {
        client_event_id: sent.findLast(({ type }) => type === "session.commentary.append")?.[
          "event_id"
        ],
      }),
    /** What her handoff came back with. */
    told: (id = "item") => given("commentary", id),
    /** What she was given about it without saying it. */
    hinted: (id = "item") => given("thinking", id),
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

test("what she does not hand over stays talk", async () => {
  const c = await call(TALK, running);
  c.says(ASKED);
  await Bun.sleep(10_000);
  expect(c.calls).toEqual([]);
});

test.each([
  ["beside other work", running, "steer_operator"],
  ["with nothing running", {}, "delegate_to_operator"],
] as const)("talk is held, and goes on if she hands it over again, %s", async (_, state, name) => {
  const c = await call(TALK, { ...state, asked: NO });
  c.says(TALK_WORDS);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  // Told that nothing was started for mere talk, she has denied work that was running.
  const rest = name === "steer_operator" ? [restStands] : [];
  expect([c.calls, c.told()]).toEqual([[], [held(TALK_WORDS, answerHer, ...rest)]]);
  expect(c.hinted()).toEqual([handOverAgain]);
  c.sheHasIt();
  c.sheHandsOver("again");
  // Once no words have come for it, it goes, and the judge is not asked again.
  await noWordsCome();
  expect(c.calls).toMatchObject([{ name, instruction: TALK_WORDS, providerCallId: "again" }]);
  expect(c.questions).toHaveLength(1);
  expect(c.calls).toHaveLength(1);
  // Words taken for talk are no sure answer to what the running work may be asking.
  expect(c.calls[0]!.isUnclear).toBe(name === "steer_operator" ? true : undefined);
});

test("a handoff that she raises before she has the note is held like the first", async () => {
  const c = await call(TALK, { ...running, asked: NO });
  c.says(TALK_WORDS);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  c.sheHandsOver("habit");
  // The receipt for the first note arrives only after that handoff.
  c.sheHasIt();
  await Bun.sleep(4_000);
  expect([c.calls, c.told("habit")]).toEqual([[], [held(TALK_WORDS, answerHer, restStands)]]);
});

test("what she hands over after new words is for those, not the ones held before", async () => {
  const c = await call(TALK, { ...running, asked: NO });
  c.says(TALK_WORDS);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  c.sheHasIt();
  c.says("Ha, we will see.");
  await Bun.sleep(2_000);
  c.sheHandsOver("next");
  await Bun.sleep(4_000);
  expect([c.calls, c.told("next")]).toEqual([
    [],
    [held("Ha, we will see.", answerHer, restStands)],
  ]);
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

test("nothing is done if it can be for either of two things, until she hands it over again", async () => {
  const c = await call(TALK, running);
  c.says(ASKED);
  await Bun.sleep(2_000);
  c.says("And did the framer answer?");
  await Bun.sleep(2_000);
  expect(c.questions).toHaveLength(2);
  c.sheHandsOver();
  await Bun.sleep(4_000);
  expect([c.calls, c.told()]).toEqual([
    [],
    [held("And did the framer answer?", notWork, restStands)],
  ]);
  c.sheHasIt();
  c.sheHandsOver("again");
  await Bun.sleep(4_000);
  expect(c.calls).toMatchObject([{ instruction: "And did the framer answer?" }]);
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
  expect([c.calls, c.told()]).toEqual([[], [held("What am I holding here?", notWork, restStands)]]);
  expect(c.questions.flat()).not.toContain("asked");
});

test("with the Mac's screen in reach it is held as before, by the rules of the Mac", async () => {
  const c = await call(TALK, { desktopMode: () => "read" as const });
  c.saysAtMac(TALK_WORDS);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect([c.calls, c.told(), c.hinted()]).toEqual([[], [held(TALK_WORDS)], []]);
  expect(c.questions.flat()).not.toContain("asked");
});

test("what may ask how things stand is answered with that", async () => {
  const c = await call(TALK, { ...running, state: verdict("yes", 0.6) });
  c.says("How are those going?");
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect(c.calls).toEqual([]);
  expect(c.told()).toEqual([expect.stringMatching(/\n./u)]);
  expect(c.told()[0]).toStartWith(`${held("How are those going?")}\n`);
});

test("an answer to an offer stays one, and cannot be pushed through", async () => {
  // She cannot hand it over again, so she has to know that nothing was started.
  const c = await call(TALK, {
    asked: NO,
    waitingTask: () => ({ state: "offered" as const, instruction: LETTER, offerId: "offer" }),
  });
  c.says("Hm, what was that?");
  c.sheHandsOver();
  await Bun.sleep(3_000);
  // Nothing runs, and the offer is not work.
  expect([c.calls, c.told(), c.hinted()]).toEqual([[], [held("Hm, what was that?")], []]);
  c.sheHasIt();
  c.sheHandsOver("again");
  await Bun.sleep(4_000);
  expect(c.calls).toEqual([]);
});

test("words that do not seem to ask how things stand are work once she hands them over", async () => {
  const c = await call(TALK, { ...running, state: verdict("no", 0.6) });
  c.says(ASKED);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: ASKED }]);
});

/** Held words about which she has the note, so that only she can still send them on. */
/** As long as words that are still coming are waited for. */
const noWordsCome = () => Bun.sleep(1_500);

async function heldTalk() {
  const c = await call(TALK, { ...running, asked: NO });
  c.says(TALK_WORDS);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  c.sheHasIt();
  return c;
}

test.each([
  [
    "once she has been quiet after her answer",
    async (c: Awaited<ReturnType<typeof heldTalk>>) => {
      c.sheSays("Ha, it always is.");
      await Bun.sleep(12_000);
    },
  ],
  [
    "while she says something of her own much later",
    async (c: Awaited<ReturnType<typeof heldTalk>>) => {
      await Bun.sleep(12_000);
      c.sheSays("Still with me?");
      await Bun.sleep(3_000);
    },
  ],
  ["long after it, though she said nothing", async () => void (await Bun.sleep(120_000))],
  ["after standby", async (c: Awaited<ReturnType<typeof heldTalk>>) => c.standsBy()],
  [
    "after most of the context is gone",
    async (c: Awaited<ReturnType<typeof heldTalk>>) => c.forgets(),
  ],
  ["in Analysis Mode", (c: Awaited<ReturnType<typeof heldTalk>>) => c.entersAnalysis()],
] as const)("a handoff of her own starts nothing %s", async (_, between) => {
  const c = await heldTalk();
  await between(c);
  c.sheHandsOver("later");
  await Bun.sleep(5_000);
  expect(c.calls).toEqual([]);
});

test("she can still send them on well into her answer to the note", async () => {
  const c = await heldTalk();
  for (let second = 0; second < 8; second += 1) {
    c.sheSays("Oh, hang on, ");
    await Bun.sleep(1_000);
  }
  c.sheHandsOver("again");
  await noWordsCome();
  expect(c.calls).toMatchObject([{ instruction: TALK_WORDS }]);
});

/** As recorded: the note came into a reply, and her handoff came with the next one. */
test("a long reply that the note came into does not use up the second try", async () => {
  const c = await call(TALK, { ...running, asked: NO });
  c.says(TALK_WORDS);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  c.sheSays("Yes, the tide gets to dance, ");
  c.sheHasIt();
  for (let second = 0; second < 8; second += 1) {
    c.sheSays("and on it goes ");
    await Bun.sleep(1_000);
  }
  await Bun.sleep(4_000);
  c.sheHandsOver("again");
  await noWordsCome();
  expect(c.calls).toMatchObject([{ instruction: TALK_WORDS, providerCallId: "again" }]);
});

test("nor does it that she says she will look first", async () => {
  const c = await heldTalk();
  c.sheSays("Let me look that up.");
  await Bun.sleep(4_000);
  c.sheHandsOver("again");
  await noWordsCome();
  expect(c.calls).toMatchObject([{ instruction: TALK_WORDS }]);
});

test("words on their way are waited for, and the handoff is for them", async () => {
  const c = await heldTalk();
  c.hearsSpeech("started");
  c.sheHandsOver("next");
  await Bun.sleep(400);
  c.says("And the framer?");
  await Bun.sleep(6_000);
  expect(c.calls).toEqual([]);
  expect(c.told("next")).toEqual([held("And the framer?", answerHer, restStands)]);
});

const NEW_REQUEST = "Text Nora that I am late.";

/** How long the words take to come, and whether other talk came after the held ones. */
const AHEAD = [
  ["at once", 100],
  ["at once", 300],
  ["at once", 1_000],
  // Held words that are no longer the last get the same wait as any handoff.
  ["after more talk", 1_000],
  ["after more talk", 1_500],
  ["after more talk", 2_500],
] as const;

/** As the rehearsal line sends it: no word of when she begins or stops speaking. */
test.each(
  [
    ["while work runs", running, "steer_operator"],
    ["with nothing running", {}, "delegate_to_operator"],
  ].flatMap(([when, options, name]) =>
    AHEAD.map(([then, lag]) => [then, when, lag, options, name] as const),
  ),
)(
  "%s, a handoff that is ahead of its words is for them %s, by %i ms",
  async (then, _, lag, options, name) => {
    let heard = TALK;
    const c = await call(() => heard, { ...(options as Partial<LiveGatewayOptions>), asked: NO });
    c.says(TALK_WORDS);
    c.sheHandsOver();
    await Bun.sleep(3_000);
    c.sheHasIt();
    if (then === "after more talk") {
      c.says("Ha, true.");
      await Bun.sleep(5_000);
    }
    heard = verdict("delegate", 0.9);
    c.sheHandsOver("next");
    await Bun.sleep(lag);
    c.says(NEW_REQUEST);
    await Bun.sleep(6_000);
    const sent = c.calls.filter((made) => made.name !== "prepare_context");
    expect(sent.map((made) => made.name)).toEqual([name as FunctionCall["name"]]);
    expect(sent[0]!.instruction).toContain(NEW_REQUEST);
    expect(sent[0]!.instruction).not.toContain(TALK_WORDS);
  },
);

test.each([
  ["while work runs", running, ["cancel_operator_task"] as FunctionCall["name"][]],
  ["with nothing running", {}, [] as FunctionCall["name"][]],
])("nor does the held talk start when late words take it back %s", async (_, options, names) => {
  let heard = TALK;
  const c = await call(() => heard, { ...(options as Partial<LiveGatewayOptions>), asked: NO });
  c.says(TALK_WORDS);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  c.sheHasIt();
  heard = verdict("activeTask" in options ? "cancel" : "none", 0.9);
  c.sheHandsOver("next");
  await Bun.sleep(300);
  c.says("No, never mind, leave it.");
  await Bun.sleep(6_000);
  expect(
    c.calls.filter((made) => made.name !== "prepare_context").map((made) => made.name),
  ).toEqual(names);
});

test("two handoffs close together still send the held words, once", async () => {
  const c = await heldTalk();
  c.sheHandsOver("again");
  await Bun.sleep(200);
  c.sheHandsOver("more");
  await noWordsCome();
  expect(c.calls).toMatchObject([{ instruction: TALK_WORDS, providerCallId: "more" }]);
  expect(c.calls).toHaveLength(1);
});

test("a result told in between ends the second try", async () => {
  const c = await heldTalk();
  c.sheSays("Oh, ");
  await c.result();
  c.sheSays("the ferry leaves at nine. ");
  c.sheHandsOver("later");
  await Bun.sleep(5_000);
  expect(c.calls).toEqual([]);
});

/** The judge can be wrong about talk, also long after other words were held. */
test.each([2_000, 60_000, 300_000])(
  "words taken for talk after held ones get a second try of their own, %i ms later",
  async (later) => {
    const c = await heldTalk();
    await Bun.sleep(later);
    c.says("I wonder what Ilse wrote.");
    c.sheHandsOver("next");
    await Bun.sleep(3_000);
    c.sheHasIt();
    c.sheHandsOver("again");
    await noWordsCome();
    expect(c.calls).toMatchObject([{ instruction: "I wonder what Ilse wrote." }]);
  },
);

test("if no words come after all, what was held goes on", async () => {
  const c = await heldTalk();
  c.hearsSpeech("started");
  c.hearsSpeech("stopped");
  c.sheHandsOver("again");
  await Bun.sleep(10);
  expect(c.calls).toEqual([]);
  await Bun.sleep(4_000);
  expect(c.calls).toMatchObject([{ instruction: TALK_WORDS, providerCallId: "again" }]);
});

test("on the phone line, a second handoff of the same words learns how the work ended", async () => {
  const c = await call(TALK, { channel: "phone_call", isExternalPhoneSession: () => true });
  c.says(TALK_WORDS);
  c.sheHandsOver("earlier");
  c.sheHandsOver("again");
  await Bun.sleep(5_000);
  expect(c.calls).toMatchObject([{ name: "delegate_to_operator" }]);
  const [{ providerCallId }] = c.calls as [FunctionCall];
  const other = providerCallId === "earlier" ? "again" : "earlier";
  await c.result([], providerCallId);
  expect(c.told(other)).toEqual([prompts.foldedInto.completed]);
});

test("a phone that has locked meanwhile starts nothing", async () => {
  let isLocked = false;
  const c = await call(TALK, {
    channel: "phone_call",
    asked: NO,
    // The owner, calling in.
    isExternalPhoneSession: () => false,
    isPhoneAuthLocked: () => isLocked,
  });
  c.says(TALK_WORDS);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  c.sheHasIt();
  isLocked = true;
  c.sheHandsOver("again");
  await Bun.sleep(5_000);
  expect([c.calls, c.told("again")]).toEqual([[], [notWork]]);
});

test("words that were Reset meanwhile are not quoted, nor sent on", async () => {
  const judged = Promise.withResolvers<void>();
  const c = await call(TALK, { asked: NO, judged: judged.promise });
  c.says(TALK_WORDS);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  c.resets();
  judged.resolve();
  await Bun.sleep(100);
  expect(c.told().join()).not.toContain(TALK_WORDS);
  expect([c.told().length, c.hinted()]).toEqual([1, []]);
  c.sheHasIt();
  c.sheHandsOver("again");
  await Bun.sleep(5_000);
  expect(c.calls).toEqual([]);
});

test("work ends the look that was started for the words", async () => {
  const c = await call(TALK, { asked: NO, judgeBackground: async () => true });
  c.says(TALK_WORDS);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  c.sheHasIt();
  c.sheHandsOver("again");
  await noWordsCome();
  const [look, work] = c.calls;
  expect([look!.name, work!.name]).toEqual(["prepare_context", "delegate_to_operator"]);
  expect(work!.endsLook).toBe(look!.providerCallId);
});

/** As recorded: words that call something off, with a faint yes to whether anything was asked for. */
test("what calls something off does not become work on the first handoff", async () => {
  const words = "Never mind, forget it.";
  const c = await call(TALK, {
    asked: verdict("yes", 0.51),
    calledOff: verdict("other", 0.8),
  });
  c.says(words);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect([c.calls, c.told()]).toEqual([[], [held(words)]]);
  c.sheHasIt();
  c.sheHandsOver("again");
  await noWordsCome();
  expect(c.calls).toMatchObject([{ name: "delegate_to_operator", instruction: words }]);
});

const listed = (state: "running" | "waits_for_approval" | "stopping") => () => [
  { state, what: LETTER, sources: [] },
];
const STANDS =
  " What is already running or waiting for her is not meant here, and stands as it was.";

/** As rehearsed: she took the note on small talk for the job that was running, and denied it. */
test.each([
  ["a job that runs", { ...running, openWork: listed("running") }, STANDS],
  [
    "a job that has ended and left a card to approve",
    { openWork: listed("waits_for_approval") },
    STANDS,
  ],
  // It was just stopped, so it does not stand as it was.
  ["a job that is being stopped", { ...running, openWork: listed("stopping") }, ""],
])("the note on held small talk, beside %s", async (_, state, stands) => {
  const words = "They’re loose and organic, with the currents doing most of the wandering.";
  const c = await call(TALK, { ...state, asked: NO, state: verdict("no", 0.96) });
  c.says(words);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect(c.told()).toEqual([
    `About her words “${words}”. Answer her yourself, in your own voice.${stands}`,
  ]);
});

describe("words that are taken for talk while work waits for an answer", () => {
  const asking = { ...listed("running")()[0]!, state: "waits_for_answer" as const };
  const asks = { request: "Order the paint", question: "Which colour?" };
  const waiting = {
    openWork: (): OpenWork[] => [
      {
        ...asking,
        question: asks.question,
        questionId: "colour",
        job: { id: "paint", request: asks.request },
      },
    ],
  };
  const words = "I meant the one like the door.";
  /** Says it, and tells what came of it and what the matcher was asked. */
  const said = async (
    answered: number[],
    { isHandedOver = true, ...options }: Parameters<typeof call>[1] & { isHandedOver?: boolean },
  ) => {
    const matched: unknown[] = [];
    const c = await call(TALK, {
      asked: NO,
      matchAnswer: async (input) => {
        matched.push(input);
        return { answered };
      },
      ...options,
    });
    c.says(words);
    if (isHandedOver) c.sheHandsOver();
    // Without a handoff they are judged once none has come.
    await Bun.sleep(10_000);
    expect(c.errors).toEqual([]);
    return { calls: c.calls, matched };
  };

  test.each([
    ["handed over", {}, "delegate_to_operator"],
    ["handed over beside other work", running, "steer_operator"],
    ["not handed over", { isHandedOver: false }, "delegate_to_operator"],
  ])("reach it if they answer it, %s", async (_, options, name) => {
    const { calls, matched } = await said([0], { ...waiting, ...options });
    expect(calls).toMatchObject([
      { name, instruction: words, askedThen: ["colour"], answers: { questionIds: ["colour"] } },
    ]);
    expect(matched).toEqual([{ questions: [asks], said: words }]);
  });

  test.each([
    ["nothing", undefined],
    ["a space", " "],
    ["other words", "Thanks."],
  ])("come with when they were said, if %s is heard while they are matched", async (_, later) => {
    const first = Promise.withResolvers<void>();
    const c = await call(TALK, {
      asked: NO,
      ...waiting,
      async matchAnswer(input) {
        if (input.said === words) await first.promise;
        return { answered: [0] };
      },
    });
    const heardAt = Date.now();
    c.says(words);
    c.sheHandsOver();
    // Long enough for the clock of the call to be off by more than the words took.
    await Bun.sleep(20_000);
    if (later) c.says(later);
    await Bun.sleep(5_000);
    first.resolve();
    await Bun.sleep(5_000);
    expect(c.errors).toEqual([]);
    // Their transcript came as they ended, half a second after they began.
    expect(c.calls.find(({ instruction }) => instruction === words)?.beganAt).toBe(heardAt - 500);
  });

  test("still name the question if it is settled while they are matched", async () => {
    let isOpen = true;
    const c = await call(TALK, {
      asked: NO,
      openWork: () => (isOpen ? waiting.openWork() : []),
      async matchAnswer() {
        isOpen = false;
        return { answered: [0], asksMore: true };
      },
    });
    c.says(words);
    c.sheHandsOver();
    await Bun.sleep(10_000);
    expect(c.errors).toEqual([]);
    expect(c.calls).toMatchObject([
      { askedThen: ["colour"], answers: { questionIds: ["colour"], asksMore: true } },
    ]);
  });

  test("stay talk if they do not", async () => {
    expect((await said([], waiting)).calls).toEqual([]);
  });

  test("are held against nothing while no work asks", async () => {
    const { calls, matched } = await said([0], { openWork: listed("running") });
    expect([calls, matched]).toEqual([[], []]);
  });
});

test("a request names what waiting work asked as it was judged", async () => {
  const asking = listed("running")()[0]!;
  const openWork = (): OpenWork[] => [
    {
      ...asking,
      state: "waits_for_answer",
      question: "Which colour?",
      questionId: "colour",
      job: { id: "paint", request: "Order the paint" },
    },
  ];
  // Only what is no request is matched here.
  const c = await call(verdict("delegate", 0.9), {
    openWork,
    matchAnswer: () => Promise.reject(new Error("Matched")),
  });
  c.says("Text Bob.");
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect(c.errors).toEqual([]);
  expect(c.calls).toMatchObject([{ name: "delegate_to_operator", askedThen: ["colour"] }]);
  expect(c.calls[0]).not.toHaveProperty("answers");
});

/** As rehearsed: she said that she would change it, and did not know that nothing had started. */
test("what may be more than talk is held with word that nothing was done for it", async () => {
  const words = "I named the wrong coffee a moment ago. It is the Marlin.";
  const c = await call(TALK, { asked: verdict("no", 0.02) });
  c.says(words);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect([c.calls, c.told(), c.hinted()]).toEqual([
    [],
    [held(words, nothingDone)],
    [handOverAgain],
  ]);
  c.sheHasIt();
  c.sheHandsOver("again");
  await noWordsCome();
  expect(c.calls).toMatchObject([{ name: "delegate_to_operator", instruction: words }]);
});

test("the hint does not promise that work goes through", async () => {
  const c = await call(TALK, { ...running, asked: NO });
  c.says(TALK_WORDS);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  // While the work waits for an answer, held words that come again are still no answer to it.
  expect(c.hinted()).toEqual([
    "About the handoff you just made: if she did ask for something that has to be looked up or done, hand it over once more, and it will not be held back for the same reason. Never say you will check, or that something isn't there, without doing that.",
  ]);
});

test("what she only mentioned can be handed over once more too", async () => {
  const words = "Ugh, the plants again.";
  const c = await call(verdict("offer", 0.8), { asked: NO });
  c.says(words);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  expect([c.calls, c.told(), c.hinted()]).toEqual([[], [held(words, notAsked)], [handOverAgain]]);
  c.sheHasIt();
  c.sheHandsOver("again");
  await noWordsCome();
  expect(c.calls).toMatchObject([{ name: "delegate_to_operator", instruction: words }]);
});

test("the record says what the judge found asked, and marks a second handoff", async () => {
  const records: [string, Record<string, unknown>][] = [];
  const c = await call(TALK, {
    ...running,
    asked: NO,
    onDiagnostic: ({ type, ...entry }) => void records.push([type, entry]),
  });
  c.says(TALK_WORDS);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  c.sheHasIt();
  c.sheHandsOver("again");
  await noWordsCome();
  expect(
    records.filter(([type]) => type === "turn.verdict" || type === "delegation.again"),
  ).toEqual([
    ["turn.verdict", expect.objectContaining({ asked: NO_VERDICT })],
    ["delegation.again", expect.objectContaining({ delegationId: "again" })],
  ]);
});

test("nothing is looked up beside the work that a second handoff starts", async () => {
  const look = Promise.withResolvers<boolean>();
  const c = await call(TALK, { asked: NO, judgeBackground: () => look.promise });
  c.says(TALK_WORDS);
  c.sheHandsOver();
  await Bun.sleep(3_000);
  c.sheHasIt();
  c.sheHandsOver("again");
  await noWordsCome();
  look.resolve(true);
  await Bun.sleep(1_000);
  expect(c.calls.map(({ name }) => name)).toEqual(["delegate_to_operator"]);
});

const HERON = "Order the Heron beans on Fridays.";
const CORRECTION =
  "I named the wrong coffee a moment ago. What I want is the Marlin, not the Heron.";
const PROMISE = "Marlin it is. I'll update your standing rule.";

const kept = () => [HERON];

describe("a correction of what is saved for the owner", () => {
  test.each([
    ["though she handed it over and it sounds like talk", true, running, "steer_operator"],
    ["though she only answers it", false, running, "steer_operator"],
    ["with nothing running", true, {}, "delegate_to_operator"],
    ["with nothing running, though she only answers it", false, {}, "delegate_to_operator"],
  ] as const)("is work %s", async (_, isHandedOver, work, name) => {
    const c = await call(TALK, { ...work, kept, asked: NO, changesKept: YES });
    c.says(CORRECTION);
    if (isHandedOver) c.sheHandsOver();
    await Bun.sleep(6_000);
    expect(c.questions.flat()).toContain("changes_kept");
    expect(c.calls).toMatchObject([{ name, instruction: CORRECTION }]);
    expect(c.told()).not.toContain(answerHer);
  });

  test("is work when the call ends right after it", async () => {
    const c = await call(TALK, { kept, asked: NO, changesKept: YES });
    c.says(`${CORRECTION} Bye!`);
    c.hangsUp();
    await Bun.sleep(100);
    expect(c.calls).toMatchObject([
      { name: "delegate_to_operator", instruction: `${CORRECTION} Bye!`, afterHangUp: true },
    ]);
  });

  test("is work on a Mac call too", async () => {
    const c = await call(TALK, { kept, asked: NO, changesKept: YES });
    c.saysAtMac(CORRECTION);
    await Bun.sleep(6_000);
    expect(c.calls).toMatchObject([{ name: "delegate_to_operator", instruction: CORRECTION }]);
  });

  test("is not what a plain remark is, and nothing starts for one", async () => {
    const c = await call(TALK, { kept, asked: NO, changesKept: NO });
    c.says("Heron is a lovely name.");
    c.sheHandsOver();
    await Bun.sleep(3_000);
    c.sheSays("Isn't it? Very stately.");
    await Bun.sleep(20_000);
    c.hangsUp();
    await Bun.sleep(100);
    expect(c.calls).toEqual([]);
  });

  test("is asked about on no caller's words", async () => {
    const c = await call(TALK, { kept, channel: "phone_call", isExternalPhoneSession: () => true });
    c.says(CORRECTION);
    await Bun.sleep(6_000);
    expect(c.questions.flat()).not.toContain("changes_kept");
  });
});

describe("a wish for the future said in passing", () => {
  const WISH = "This blue is lovely. Oh, and when you order my coffee, I want the Heron.";

  test.each([
    ["with nothing running", {}, "delegate_to_operator"],
    ["beside other work", running, "steer_operator"],
  ] as const)("is handed over as one that should stay, %s", async (_, work, name) => {
    const c = await call(TALK, { ...work, kept, asked: NO, lastingWish: YES });
    c.says(WISH);
    await Bun.sleep(6_000);
    expect(c.calls).toMatchObject([{ name, instruction: WISH, isLasting: true }]);
  });

  test("is handed over as one that should stay when the call ends right after it", async () => {
    const c = await call(TALK, { kept, asked: NO, lastingWish: YES });
    c.says(WISH);
    c.hangsUp();
    await Bun.sleep(100);
    expect(c.calls).toMatchObject([{ instruction: WISH, isLasting: true, afterHangUp: true }]);
  });

  test("is not what a request for once is", async () => {
    const c = await call(verdict("delegate", 0.8), { kept });
    c.says("Order me the Marlin today, just this once.");
    await Bun.sleep(6_000);
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]).not.toHaveProperty("isLasting");
  });
});

describe("a written wish that failed before the call", () => {
  const WISH = "When you order my coffee, I want the Heron.";
  const ORDER = "Order one bag of the Heron.";
  const NOW = "I've gone off the Heron, what I want is the Marlin.";
  const THANKS = "Thanks, you're a lifesaver.";

  /** What the judge is told of it with each turn, where the words in `lasting` hold a wish. */
  async function heard({
    lasting = [NOW],
    ...options
  }: Parameters<typeof call>[1] & { lasting?: string[] }) {
    const told: [string, readonly string[] | undefined][] = [];
    const c = await call(TALK, {
      kept: () => [],
      untouchedRequests: [ORDER, WISH],
      judgeWish: async (request) => request === WISH,
      classify: async ({ dialogue, unsaved, onLasting }) => {
        const { text } = dialogue.at(-1)!;
        told.push([text, unsaved]);
        if (!lasting.includes(text)) return "none";
        onLasting?.();
        return "delegate";
      },
      ...options,
    });
    const say = async (text: string) => {
      c.says(text);
      await Bun.sleep(6_000);
      c.sheSays("Mm.");
      await Bun.sleep(1_000);
    };
    const toldWith = (words: string) => told.findLast(([text]) => text === words)![1];
    return { ...c, told, toldWith, say };
  }

  test("is told to the judge until the owner says what they want now", async () => {
    const c = await heard({});
    await c.say("The blue is lovely.");
    await c.say(NOW);
    await c.say(THANKS);
    expect(new Map(c.told)).toEqual(
      new Map([
        ["The blue is lovely.", [WISH]],
        [NOW, [WISH]],
        [THANKS, undefined],
      ]),
    );
    expect(c.calls).toMatchObject([{ instruction: NOW, isLasting: true }]);
    expect(c.errors).toEqual([]);
  });

  test("stays out of date on the connection that takes the place of a lost one", async () => {
    const c = await heard({});
    await c.say(NOW);
    c.drops();
    await c.reconnects();
    await c.say(THANKS);
    expect(c.toldWith(THANKS)).toBeUndefined();
  });

  test("is still told after a lost connection, and asked about only once", async () => {
    const asked: string[] = [];
    const c = await heard({
      judgeWish: async (request) => (asked.push(request), request === WISH),
    });
    c.drops();
    await c.reconnects();
    await c.say(NOW);
    expect(c.toldWith(NOW)).toEqual([WISH]);
    expect(asked).toEqual([ORDER, WISH]);
  });

  test("is told though Analysis Mode came before anybody knew what it was", async () => {
    const known = Promise.withResolvers<void>();
    const c = await heard({
      judgeWish: async (request) => (await known.promise, request === WISH),
    });
    await c.visitsAnalysis();
    known.resolve();
    await c.say(NOW);
    expect(c.toldWith(NOW)).toEqual([WISH]);
  });

  test("is told again once the words that replaced it are taken for something else", async () => {
    let judged = 0;
    const told: (readonly string[] | undefined)[] = [];
    const c = await heard({
      classify: async ({ dialogue, unsaved, onLasting }) => {
        told.push(unsaved);
        if (dialogue.at(-1)!.text !== NOW) return "none";
        if (++judged === 1) onLasting?.();
        return "unsure";
      },
    });
    await c.say(NOW);
    c.sheHandsOver();
    await Bun.sleep(6_000);
    expect(judged).toBe(2);
    await c.say(THANKS);
    expect(told.at(-1)).toEqual([WISH]);
  });

  test("is not told after a Reset", async () => {
    const c = await heard({});
    c.resets();
    await c.say("The blue is lovely.");
    expect(c.told.map(([, unsaved]) => unsaved)).toEqual([undefined]);
  });

  test("is not asked about on a caller's line", async () => {
    const asked: string[] = [];
    await heard({
      channel: "phone_call",
      isExternalPhoneSession: () => true,
      judgeWish: async (request) => asked.push(request) > 0,
    });
    expect(asked).toEqual([]);
  });

  test("leaves the call as it is if nobody can tell whether it was one", async () => {
    const c = await heard({
      judgeWish: async () => {
        throw new Error("The judge is out of reach");
      },
    });
    await c.say("The blue is lovely.");
    expect(c.told).toEqual([["The blue is lovely.", []]]);
    expect(c.errors).toHaveLength(2);
  });
});

const outOfReach = (): Verdict => {
  throw new Error("The judge is out of reach");
};

describe("words that nobody could judge", () => {
  test.each([
    ["with nothing running", {}],
    ["beside other work", running],
  ])("start nothing by themselves, %s", async (_, work) => {
    const c = await call(outOfReach, work);
    c.says(TALK_WORDS);
    await Bun.sleep(6_000);
    expect(c.questions).toHaveLength(1);
    c.sheSays("It is.");
    await Bun.sleep(6_000);
    c.hangsUp();
    await Bun.sleep(100);
    expect(c.calls).toEqual([]);
  });

  test("start nothing when the call ends right after them", async () => {
    const c = await call(outOfReach);
    c.says(TALK_WORDS);
    c.hangsUp();
    await Bun.sleep(100);
    expect(c.calls).toEqual([]);
  });

  test.each([
    ["with nothing running", {}, "delegate_to_operator"],
    ["beside other work", running, "steer_operator"],
  ] as const)("are what she took them for if she handed them over, %s", async (_, work, name) => {
    const c = await call(outOfReach, work);
    c.says(CORRECTION);
    c.sheHandsOver();
    await Bun.sleep(6_000);
    expect(c.calls).toMatchObject([{ name, instruction: CORRECTION }]);
    expect(c.calls[0]).not.toHaveProperty("isUnclear");
  });

  test.each([
    ["with nothing running", {}, "delegate_to_operator"],
    ["beside other work", running, "steer_operator"],
  ] as const)("are handed over if she says that it gets done, %s", async (_, work, name) => {
    const c = await call(outOfReach, { ...work, judgePromise: async () => true });
    c.says(CORRECTION);
    await Bun.sleep(3_000);
    c.sheSays("I’ll change that.");
    await Bun.sleep(9_000);
    expect(c.calls).toMatchObject([{ name, instruction: CORRECTION, promised: [{}] }]);
  });
});

const answers = (wish: Verdict, intent = TALK) => [
  Response.json({ answers: [intent, verdict("nothing", 0.9)] }),
  Response.json({ answers: [NO, wish] }),
];
type Settled = ReturnType<typeof Promise.withResolvers<Response>>;
/** Each time the judge is asked, what is saved in a request of its own, waits until it is settled here. */
const withJudge = async () => {
  type Waiting = { signal: AbortSignal; settle: Settled };
  const ofIntent: Waiting[] = [];
  const ofKept: Waiting[] = [];
  const asked = () =>
    ofIntent.map((one, index) => {
      const both = [one, ofKept[index]!];
      return {
        isAborted: both.every(({ signal }) => signal.aborted),
        answer: (responses: Response[]) =>
          both.forEach(({ settle }, at) => settle.resolve(responses[at]!)),
        fail: () => both.forEach(({ settle }) => settle.reject(new Error("The service failed"))),
      };
    });
  const c = await call(TALK, {
    kept: () => [],
    classify: createDecisionsClassifier({
      apiKey: "fixture",
      fetch: ((_: string, { signal, body }: RequestInit) => {
        const settle = Promise.withResolvers<Response>();
        const isOfKept = String(body).includes('"changes_kept"');
        (isOfKept ? ofKept : ofIntent).push({ signal: signal!, settle });
        return settle.promise;
      }) as unknown as typeof fetch,
    }),
  });
  c.says(TALK_WORDS);
  await Bun.sleep(5_000);
  expect(asked()).toHaveLength(1);
  return { ...c, asked };
};

describe("words that are still with the judge", () => {
  test("are not sent to it again after a Reset", async () => {
    const { asked, resets, calls } = await withJudge();
    resets();
    expect(asked()[0]!.isAborted).toBe(true);
    asked()[0]!.fail();
    await Bun.sleep(6_000);
    expect([asked().length, calls]).toEqual([1, []]);
  });

  test.each([
    ["fails", undefined],
    ["finds a wish in them", YES],
  ])("go by the last judgment if the call ends and the one before %s", async (_, wish) => {
    const { asked, hangsUp, calls } = await withJudge();
    hangsUp();
    await Bun.sleep(0);
    expect(asked()).toHaveLength(2);
    const [before, last] = asked();
    if (wish) before!.answer(answers(wish));
    else before!.fail();
    await Bun.sleep(100);
    last!.answer(answers(NO));
    await Bun.sleep(100);
    expect(calls).toEqual([]);
  });

  test("go by the last judgment also if the one before comes after it", async () => {
    const { asked, hangsUp, calls } = await withJudge();
    hangsUp();
    await Bun.sleep(0);
    const [before, last] = asked();
    last!.answer(answers(NO, verdict("delegate", 0.9)));
    before!.answer(answers(YES));
    await Bun.sleep(100);
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty("isLasting");
  });
});

describe("what she promises to words that were taken for talk", () => {
  type Judged = Parameters<NonNullable<LiveGatewayOptions["judgePromise"]>>[0];
  /** Reads her reply as the judge would, and keeps what it was given. */
  const promises = (judged: Judged[] = []) => ({
    asked: NO,
    judgePromise: async (input: Judged) => {
      judged.push(input);
      return input.reply.includes(PROMISE);
    },
  });

  test.each([
    ["while nothing runs", {}, "delegate_to_operator", []],
    [
      "while other work runs",
      { ...running, openWork: (): OpenWork[] => [{ what: LETTER, state: "running", sources: [] }] },
      "steer_operator",
      [LETTER],
    ],
  ] as const)("is done %s", async (_, work, name, askedEarlier) => {
    const judged: Judged[] = [];
    const c = await call(TALK, { ...work, ...promises(judged) });
    c.says(CORRECTION);
    c.sheHandsOver();
    await Bun.sleep(3_000);
    c.sheHasIt();
    c.sheSays(PROMISE);
    await Bun.sleep(20_000);
    expect(judged).toEqual([{ said: CORRECTION, reply: PROMISE, askedEarlier: [...askedEarlier] }]);
    expect(c.calls).toMatchObject([{ name, instruction: CORRECTION }]);
    c.hangsUp();
    await Bun.sleep(100);
    expect(c.calls).toHaveLength(1);
  });

  test("is told from what is done by now, which is not open beside that", async () => {
    const judged: Judged[] = [];
    const COFFEE = "Change the coffee rule to Heron";
    const legs: string[] = [];
    const c = await call(TALK, {
      openWork: (): OpenWork[] => [
        { what: COFFEE, state: "ended", sources: [] },
        { what: LETTER, state: "held", sources: [] },
        // They asked for it once more, in the same words.
        { what: COFFEE, state: "running", sources: [] },
      ],
      doneWork: (_session, leg) => {
        legs.push(leg);
        return [COFFEE];
      },
      ...promises(judged),
    });
    c.says(CORRECTION);
    c.sheHandsOver();
    await Bun.sleep(3_000);
    c.sheHasIt();
    c.sheSays(PROMISE);
    await Bun.sleep(20_000);
    expect(judged).toEqual([
      { said: CORRECTION, reply: PROMISE, askedEarlier: [LETTER, COFFEE], done: [COFFEE] },
    ]);
    expect(legs).toEqual([expect.stringMatching(/./)]);
  });

  test("is done though she never handed the words over", async () => {
    const c = await call(TALK, promises());
    c.says(CORRECTION);
    c.sheSays(PROMISE);
    await Bun.sleep(20_000);
    expect(c.calls).toMatchObject([{ name: "delegate_to_operator", instruction: CORRECTION }]);
  });

  test("is done after the call if that ends first", async () => {
    const c = await call(TALK, promises());
    c.says(CORRECTION);
    c.sheHandsOver();
    await Bun.sleep(3_000);
    c.sheSays(PROMISE);
    c.hangsUp();
    await Bun.sleep(100);
    expect(c.calls).toMatchObject([
      { name: "delegate_to_operator", instruction: CORRECTION, afterHangUp: true },
    ]);
    await Bun.sleep(20_000);
    expect(c.calls).toHaveLength(1);
  });

  test("is done on a Mac call too", async () => {
    const c = await call(TALK, promises());
    c.saysAtMac(CORRECTION);
    c.sheSays(PROMISE);
    await Bun.sleep(20_000);
    expect(c.calls).toMatchObject([{ name: "delegate_to_operator", instruction: CORRECTION }]);
  });

  test("is not lost if the call ends while other work is still starting", async () => {
    const started = Promise.withResolvers<void>();
    const calls: FunctionCall[] = [];
    const c = await call(() => (calls.length ? TALK : verdict("delegate", 0.9)), {
      ...promises(),
      onFunctionCall: async (input) => {
        calls.push(input);
        if (calls.length === 1) await started.promise;
      },
    });
    c.says(LETTER);
    c.sheHandsOver();
    await Bun.sleep(3_000);
    c.says(CORRECTION);
    await Bun.sleep(3_000);
    c.sheSays(PROMISE);
    await Bun.sleep(20_000);
    c.hangsUp();
    started.resolve();
    await Bun.sleep(100);
    expect(calls.map(({ instruction }) => instruction)).toEqual([LETTER, CORRECTION]);
  });

  test("is done if the call ends before the words were judged at all", async () => {
    const c = await call(TALK, promises());
    c.says(CORRECTION);
    c.sheSays(PROMISE);
    c.hangsUp();
    await Bun.sleep(100);
    expect(c.calls).toMatchObject([{ instruction: CORRECTION, afterHangUp: true }]);
  });

  test("is left to her while she can still hand the words over herself, and done once", async () => {
    const c = await call(TALK, promises());
    c.says(CORRECTION);
    c.sheHandsOver();
    await Bun.sleep(3_000);
    c.sheHasIt();
    c.sheSays(PROMISE);
    await Bun.sleep(2_000);
    c.sheHandsOver("again");
    await Bun.sleep(20_000);
    c.hangsUp();
    await Bun.sleep(100);
    expect(c.calls).toMatchObject([{ instruction: CORRECTION, providerCallId: "again" }]);
  });

  test("is read whole, once she has said all of it", async () => {
    const judged: Judged[] = [];
    const c = await call(TALK, promises(judged));
    c.says(TALK_WORDS);
    c.sheHandsOver();
    await Bun.sleep(3_000);
    c.sheSays("Let me look. ");
    await Bun.sleep(4_000);
    c.sheSays("Ha, it always is.");
    await Bun.sleep(20_000);
    expect(judged.map(({ reply }) => reply)).toEqual(["Let me look. Ha, it always is."]);
    expect(c.calls).toEqual([]);
  });

  test("is not read once a Reset has cleared it", async () => {
    const judged: Judged[] = [];
    const c = await call(TALK, promises(judged));
    c.says(CORRECTION);
    c.sheHandsOver();
    await Bun.sleep(3_000);
    c.sheSays(PROMISE);
    c.resets();
    await Bun.sleep(20_000);
    c.hangsUp();
    await Bun.sleep(100);
    expect([judged, c.calls]).toEqual([[], []]);
  });

  test("is not read where it drew on something that no other model is shown", async () => {
    const judged: Judged[] = [];
    const c = await call(TALK, promises(judged));
    await c.result("kept-out");
    c.sheHasIt();
    c.says(CORRECTION);
    c.sheSays(`${PROMISE} The gate opens with 4711.`);
    await Bun.sleep(20_000);
    c.hangsUp();
    await Bun.sleep(100);
    expect([judged, c.calls, c.errors]).toEqual([[], [], []]);
  });

  test.each([
    ["is read after a rule was saved on the same call", { sources: [] }, true],
    ["is not read after instructions of which nobody said what they draw on", undefined, false],
  ] as const)("%s", async (_, options, isKept) => {
    const c = await call(TALK, promises());
    c.rulesChange(options);
    c.says(CORRECTION);
    c.sheHandsOver();
    await Bun.sleep(3_000);
    c.sheSays(PROMISE);
    c.says("That is all, bye!");
    c.hangsUp();
    await Bun.sleep(100);
    expect(c.calls).toMatchObject(isKept ? [{ afterHangUp: true, promised: [{}] }] : []);
    if (isKept) expect(c.calls[0]!.instruction).toContain(CORRECTION);
  });

  const TAKEN_BACK = "Oh, leave it. The Heron was right.";
  const promised = async (
    options: Parameters<typeof call>[1] = {},
    intent: () => Verdict = () => TALK,
  ) => {
    const c = await call(intent, { ...promises(), ...options });
    c.says(CORRECTION);
    await Bun.sleep(5_000);
    c.sheSays(PROMISE);
    return c;
  };

  test.each([
    ["before it was read", 2_000],
    ["while it is read", 8_000],
  ])(
    "starts nothing once the owner has gone on %s, and then goes with all they said",
    async (_, ms) => {
      const read = Promise.withResolvers<void>();
      const c = await promised({
        judgePromise: async ({ reply }) => {
          await read.promise;
          return reply.includes(PROMISE);
        },
      });
      await Bun.sleep(ms);
      c.says(TAKEN_BACK);
      await Bun.sleep(3_000);
      read.resolve();
      await Bun.sleep(20_000);
      expect(c.calls).toEqual([]);
      c.hangsUp();
      await Bun.sleep(100);
      expect(c.calls).toMatchObject([
        { name: "delegate_to_operator", instruction: `${CORRECTION}\n${TAKEN_BACK}` },
      ]);
    },
  );

  test("comes with what newer work was started for, which is not to be done again", async () => {
    const newer = "Sorry, make that the Finch.";
    let intent: Verdict = TALK;
    const c = await promised({}, () => intent);
    await Bun.sleep(1_000);
    intent = verdict("delegate", 0.9);
    c.says(newer);
    c.sheHandsOver();
    await Bun.sleep(20_000);
    expect(c.calls).toMatchObject([{ instruction: newer }]);
    c.hangsUp();
    await Bun.sleep(100);
    expect(c.calls).toMatchObject([
      { instruction: newer },
      { instruction: `${CORRECTION}\n(Said later and already seen to: ${newer})` },
    ]);
  });

  test.each([
    ["the owner hangs up", 30_000, undefined],
    ["the owner hangs up, and the credits are gone", 30_000, "out_of_credits"],
    ["nobody came back in time", 61_000, undefined],
    ["nobody came back in time, and the credits are gone", 61_000, "out_of_credits"],
  ] as const)("is done once after the line dropped, as soon as %s", async (_, ms, code) => {
    let work: OpenWork[] = [];
    let isDown = false;
    const c = await promised({
      openWork: () => work,
      judgePromise: async () => {
        if (isDown) throw new Error("No credits");
        return true;
      },
    });
    await Bun.sleep(1_000);
    c.says("Good, thanks.");
    await Bun.sleep(8_000);
    // Then the judge has none either, and the same words elsewhere are for the work to weigh.
    isDown = code !== undefined;
    work = [{ what: CORRECTION, state: "running", askedOn: { kind: "phone" }, sources: [] }];
    c.drops(code);
    // The app closes what is left before it tries again.
    c.drops();
    const asked = c.questions.length;
    await Bun.sleep(ms);
    expect(c.calls).toHaveLength(ms > 60_000 ? 1 : 0);
    c.hangsUp();
    c.hangsUp();
    await Bun.sleep(100_000);
    expect(c.calls).toEqual([
      expect.objectContaining({
        name: "delegate_to_operator",
        instruction: `${CORRECTION}\nGood, thanks.`,
        afterHangUp: true,
        promised: [{ reply: PROMISE, at: expect.any(Number), isDropped: true }],
      }),
    ]);
    expect(c.questions).toHaveLength(asked);
  });

  test.each([
    ["after the line dropped", true],
    ["during the call", false],
  ])(
    "is handed over before Overseer stops %s, and nothing happens after that",
    async (_, isLost) => {
      const calls: FunctionCall[] = [];
      let reads = 0;
      const c = await promised({
        openWork: () => (reads++, []),
        judgePromise: async () => true,
        onFunctionCall: async (request) => {
          await Bun.sleep(1_000);
          calls.push(request);
        },
      });
      await Bun.sleep(1_000);
      c.says("Good, thanks.");
      await Bun.sleep(8_000);
      if (isLost) c.drops();
      await c.stops();
      const read = reads;
      expect(calls).toMatchObject([
        { name: "delegate_to_operator", promised: [{ reply: PROMISE }], afterHangUp: true },
      ]);
      await Bun.sleep(130_000);
      expect(calls).toHaveLength(1);
      expect(reads).toBe(read);
    },
  );

  test.each([
    ["a promise, and the owner has just hung up", TALK, PROMISE, "hangs up"],
    ["a request that the hang-up overtook", verdict("delegate", 0.9), "Mm-hm.", "hangs up"],
    ["a promise, and nobody came back in time", TALK, PROMISE, "gives up"],
  ] as const)("is waited for at a stop: %s", async (_, intent, reply, end) => {
    const calls: FunctionCall[] = [];
    const c = await call(intent, {
      judgePromise: async () => {
        await Bun.sleep(500);
        return true;
      },
      onFunctionCall: async (request) => {
        await Bun.sleep(1_000);
        calls.push(request);
      },
    });
    c.says(CORRECTION);
    c.sheSays(reply);
    if (end === "hangs up") c.hangsUp();
    else {
      c.drops();
      await Bun.sleep(60_001);
    }
    expect(calls).toEqual([]);
    await c.stops();
    expect(calls).toMatchObject([{ instruction: CORRECTION, afterHangUp: true }]);
  });

  test("does not hold up a stop once a Reset has cleared it", async () => {
    const c = await call(TALK, promises());
    c.says(CORRECTION);
    c.sheSays(PROMISE);
    c.drops();
    await Bun.sleep(1_000);
    c.resets();
    expect(c.stops()).toBeUndefined();
  });

  test("that was none leaves nothing to a stop", async () => {
    let reads = 0;
    const c = await promised({ openWork: () => (reads++, []), judgePromise: async () => false });
    await Bun.sleep(1_000);
    c.drops();
    await c.stops();
    const read = reads;
    await Bun.sleep(130_000);
    expect(c.calls).toEqual([]);
    expect(reads).toBe(read);
  });

  /** As before, nobody starts what was only said when the line dropped. */
  test("is all that a lost call leaves to do, and no turn is judged after it", async () => {
    const c = await call(verdict("delegate", 0.9), promises());
    c.says(CORRECTION);
    c.sheSays("Mm-hm.");
    c.drops();
    await Bun.sleep(1_000);
    const asked = c.questions.length;
    await Bun.sleep(130_000);
    expect(c.questions).toHaveLength(asked);
    expect(c.calls).toEqual([]);
  });

  test.each([true, false])(
    "waits for a connection that is still being made when the time is up, which fails: %p",
    async (fails) => {
      let answer: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
      const c = await promised({
        fetch: (async () =>
          answer
            ? answer.promise
            : Response.json({
                session: { id: "provider" },
                transport: { sdp: "v=0\r\n" },
              })) as unknown as typeof fetch,
      });
      await Bun.sleep(1_000);
      c.says("Good, thanks.");
      c.drops();
      await Bun.sleep(55_000);
      answer = Promise.withResolvers();
      const connecting = Promise.resolve(c.reconnects()).catch(() => {});
      await Bun.sleep(6_000);
      expect(c.calls).toEqual([]);
      answer.resolve(
        fails
          ? new Response("", { status: 500 })
          : Response.json({ session: { id: "next" }, transport: { sdp: "v=0\r\n" } }),
      );
      await connecting;
      await Bun.sleep(100_000);
      expect(c.calls).toHaveLength(fails ? 1 : 0);
      c.hangsUp();
      await Bun.sleep(100);
      expect(c.calls).toHaveLength(1);
    },
  );

  test("is read without the words of work that the call may not have", async () => {
    const judged: Judged[] = [];
    const c = await promised({
      ...promises(judged),
      activeTask: () => "Something withheld",
      openWork: () => [{ state: "running", sources: [] }],
    });
    await Bun.sleep(20_000);
    expect(judged).toEqual([{ said: CORRECTION, reply: PROMISE, askedEarlier: [] }]);
    expect(c.errors).toEqual([]);
  });

  /** On a Mac nobody may read her answer before the words are known not to be about the screen. */
  test.each([
    ["in the call, once they are taken for talk", 30_000, "unsure", [CORRECTION]],
    ["after it, if they were ordinary", 0, "ordinary", [CORRECTION]],
    ["not after it, if they were about the screen", 0, "screen", []],
  ] as const)("is read where a screen can be seen %s", async (_, ms, seen, started) => {
    const judged: Judged[] = [];
    const c = await call(TALK, {
      ...promises(judged),
      onVisualQuestion: () => {},
      judgeScreen: async () => seen,
    });
    c.says(CORRECTION);
    c.sheSays(PROMISE);
    await Bun.sleep(ms);
    c.hangsUp();
    await Bun.sleep(1_000);
    expect(c.calls.map(({ instruction }) => instruction)).toEqual([...started]);
    expect(judged).toHaveLength(started.length);
  });

  test("is not kept if she has said something else by the time it is read", async () => {
    const read = Promise.withResolvers<void>();
    const judged: Judged[] = [];
    const c = await promised({
      judgePromise: async (input) => {
        judged.push(input);
        await read.promise;
        return !input.reply.includes("can't");
      },
    });
    await Bun.sleep(8_000);
    c.sheSays("Hm, no, I can't change that one.");
    await Bun.sleep(3_000);
    read.resolve();
    await Bun.sleep(20_000);
    c.hangsUp();
    await Bun.sleep(100);
    expect(judged.map(({ reply }) => reply)).toEqual([
      PROMISE,
      `${PROMISE} Hm, no, I can't change that one.`,
    ]);
    expect(c.calls).toEqual([]);
  });

  test.each([
    ["after the words were taken for talk", 5_000],
    ["before anybody judged them", 0],
  ])("is kept once if the line drops and comes back %s", async (_, ms) => {
    const c = await call(TALK, promises());
    c.says(CORRECTION);
    await Bun.sleep(ms);
    c.sheSays(PROMISE);
    await Bun.sleep(1_000);
    c.drops();
    await Bun.sleep(1_000);
    await c.reconnects();
    await Bun.sleep(20_000);
    expect(c.calls).toMatchObject([{ name: "delegate_to_operator", instruction: CORRECTION }]);
    c.hangsUp();
    await Bun.sleep(100);
    expect(c.calls).toHaveLength(1);
  });

  test.each([
    ["before the judge has answered", 1_000, 5_000],
    ["after she was told that they are held", 5_000, 1_000],
  ])("is kept once if the sideband drops %s", async (_, before, after) => {
    const judge = Promise.withResolvers<void>();
    const c = await call(TALK, {
      ...running,
      ...promises(),
      asked: verdict("no", 0.42),
      judged: judge.promise,
      timing: { reconnectMinMs: 12_000, reconnectMaxMs: 12_000 },
    });
    c.says(CORRECTION);
    c.sheHandsOver();
    if (before > after) judge.resolve();
    await Bun.sleep(before);
    if (before > after) c.sheHasIt();
    c.sheSays(PROMISE);
    c.losesSideband();
    judge.resolve();
    await Bun.sleep(30_000);
    expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: CORRECTION }]);
    // Something was done for them by then, so nobody tells her that nothing was.
    const isTold = before > after;
    expect(c.told().filter((note) => note.includes(nothingDone))).toHaveLength(isTold ? 1 : 0);
    expect(c.hinted()).toEqual(isTold ? [handOverAgain] : []);
    c.sheHasIt();
    c.sheHandsOver("again");
    await noWordsCome();
    expect(c.calls).toHaveLength(1);
  });

  test("is kept after the call if nobody could tell what was running", async () => {
    let isBusy = false;
    const c = await promised({
      openWork: () => {
        if (isBusy) throw new Error("The ledger is busy");
        return [];
      },
    });
    isBusy = true;
    await Bun.sleep(20_000);
    expect([c.calls, c.errors.length > 0]).toEqual([[], true]);
    isBusy = false;
    c.hangsUp();
    await Bun.sleep(100);
    expect(c.calls).toMatchObject([{ instruction: CORRECTION, afterHangUp: true }]);
  });

  test("is kept after the call though the line dropped and the owner went on", async () => {
    const c = await promised();
    c.says(TAKEN_BACK);
    await Bun.sleep(1_000);
    c.drops();
    await c.reconnects();
    c.says("Good night.");
    await Bun.sleep(20_000);
    expect(c.calls).toEqual([]);
    c.hangsUp();
    await Bun.sleep(100);
    expect(c.calls).toMatchObject([
      { instruction: `${CORRECTION}\n${TAKEN_BACK}\nGood night.`, afterHangUp: true },
    ]);
  });

  test.each(["while the line is down", "once it is back"])(
    "is gone if a Reset or a deletion comes %s",
    async (when) => {
      const c = await promised();
      await Bun.sleep(1_000);
      c.drops();
      if (when === "while the line is down") c.resets();
      await c.reconnects();
      if (when !== "while the line is down") c.resets();
      await Bun.sleep(20_000);
      c.hangsUp();
      await Bun.sleep(100);
      expect(c.calls).toEqual([]);
    },
  );

  test("is asked about once more after the call if nobody could tell", async () => {
    let isDown = true;
    const c = await call(TALK, {
      asked: NO,
      judgePromise: async () => {
        if (isDown) throw new Error("Decisions is down");
        return true;
      },
    });
    c.says(CORRECTION);
    c.sheSays(PROMISE);
    await Bun.sleep(20_000);
    expect(c.calls).toEqual([]);
    isDown = false;
    c.hangsUp();
    await Bun.sleep(100);
    expect(c.calls).toMatchObject([{ instruction: CORRECTION, afterHangUp: true }]);
  });
});

/** As with "no" to the question of a wish. */
describe("a wish in words about the screen of the Mac", () => {
  const WORDS =
    "Click the one on the left of the screen and use it as my default printer from now on.";
  test.each([
    ["on", "desktop", YES],
    ["on", "visual", NO],
    ["read", "desktop", YES],
    ["read", "visual", NO],
  ] as const)(
    "goes nowhere else, with the computer in mode %s, for %s",
    async (mode, intent, operates) => {
      const come = async (lastingWish: Verdict) => {
        const turns: unknown[] = [];
        const c = await call(verdict(intent, 0.93), {
          kept: () => [],
          desktopMode: () => mode,
          lastingWish,
          aboutScreen: { needs_screen: YES, operates_screen: operates },
          onTurn: ({ role, text, visual }) => void turns.push({ role, text, visual }),
        });
        c.saysAtMac(WORDS);
        c.sheHandsOver();
        await Bun.sleep(10_000);
        expect(c.questions.flat()).toContain("lasting_wish");
        expect(c.calls.filter(({ name }) => name === "delegate_to_operator")).toEqual([]);
        expect(turns).not.toContainEqual(expect.objectContaining({ visual: false }));
        return { calls: c.calls, turns, told: c.told() };
      };
      expect(await come(verdict("yes", 0.4))).toEqual(await come(NO));
    },
  );
});

describe("words that are judged again as they hang up", () => {
  const ITSELF = verdict("itself", 0.97);
  const UNKNOWN = verdict("unknown", 0.97);
  const STOPS = { stops: verdict("job", 0.97, { job: 0.97 }), which_job: verdict("job_1", 0.97) };
  const NO_STOP = { stops: verdict("nothing", 0.97, { nothing: 0.97 }) };
  const atWork: OpenWork[] = [
    {
      what: "Check the weather",
      state: "running",
      sources: [],
      job: { id: "t", request: "Check the weather" },
    },
  ];
  type Answers = Record<string, Verdict>;
  /** `intent` stands for the judge of the turn, `jobs` for the one of the jobs. 0 is the earlier. */
  const ORDERS = [
    ["intent 0", "intent 1", "jobs 0", "jobs 1"],
    ["intent 1", "intent 0", "jobs 0", "jobs 1"],
    ["intent 0", "intent 1", "jobs 1", "jobs 0"],
    ["intent 1", "intent 0", "jobs 1", "jobs 0"],
    ["intent 1", "jobs 1", "intent 0", "jobs 0"],
  ] as const;
  const EACH = ORDERS.map((order) => [order.join(", "), order] as const);

  /** What goes out for them if the judge's answers come in that order. */
  const judgedTwice = async (
    choice: string,
    inTurn: Record<(typeof ORDERS)[number][number], Answers>,
    order: (typeof ORDERS)[number],
    { atMac = false, ...options }: Parameters<typeof call>[1] & { atMac?: boolean },
  ) => {
    const requests: Record<string, (given: Answers) => void> = {};
    const count = { intent: 0, jobs: 0 };
    const c = await call(verdict(choice, 0.97), {
      openWork: () => atWork,
      judges: async (questions) => {
        // What the list of requests says has no say here.
        if (questions.includes("listed")) return {};
        const kind = questions.includes("intent") ? "intent" : "jobs";
        const { promise, resolve } = Promise.withResolvers<Answers>();
        requests[`${kind} ${count[kind]++}`] = resolve;
        return promise;
      },
      ...options,
    });
    if (atMac) c.saysAtMac("Yes please.");
    else c.says("Yes please.");
    c.sheHandsOver();
    await Bun.sleep(5_000);
    expect(Object.keys(requests).toSorted()).toEqual(["intent 0", "jobs 0"]);
    c.hangsUp();
    await Bun.sleep(1_000);
    expect(Object.keys(requests).toSorted()).toEqual(["intent 0", "intent 1", "jobs 0", "jobs 1"]);
    for (const name of order) {
      requests[name]!(inTurn[name]);
      await Bun.sleep(100);
    }
    await Bun.sleep(3_000);
    expect(c.errors).toEqual([]);
    return c.calls;
  };

  test.each(EACH)("answer her offer as the last judgment has it, with %s", async (_, order) => {
    const answered = (choice: string, first: Verdict, last: Verdict) =>
      judgedTwice(
        choice,
        {
          "intent 0": { answers_to: first },
          "intent 1": { answers_to: last },
          "jobs 0": NO_STOP,
          "jobs 1": NO_STOP,
        },
        order,
        {
          isReconnected: true,
          waitingTask: () => ({ state: "offered", instruction: LETTER, offerId: "offer" }),
        },
      );
    // Nobody can ask any more what the yes was to.
    expect(await answered("queue", ITSELF, UNKNOWN)).toEqual([]);
    expect(await answered("queue", UNKNOWN, ITSELF)).toMatchObject([
      { name: "queue_operator_task", offerId: "offer" },
    ]);
    expect(await answered("delegate", ITSELF, UNKNOWN)).toMatchObject([
      { name: "delegate_to_operator", afterHiddenQuestion: true, isUnclear: true },
    ]);
    const [known, ...more] = await answered("delegate", UNKNOWN, ITSELF);
    expect(more).toEqual([]);
    expect(known).toMatchObject({ name: "delegate_to_operator" });
    expect(known).not.toHaveProperty("afterHiddenQuestion");
    expect(known).not.toHaveProperty("isUnclear");
  });

  // There the last judgment waits for the one before.
  test.each(EACH)("stop at the Mac what the last judgment heard, with %s", async (_, order) => {
    const stopped = async (first: Answers, last: Answers) =>
      (
        await judgedTwice(
          "none",
          { "intent 0": {}, "intent 1": {}, "jobs 0": first, "jobs 1": last },
          order,
          { atMac: true, desktopMode: () => "on", judgeScreen: async () => "ordinary" },
        )
      ).map(({ name, taskId }) => [name, taskId]);
    expect(await stopped(STOPS, NO_STOP)).toEqual([]);
    expect(await stopped(NO_STOP, STOPS)).toEqual([["cancel_operator_task", "t"]]);
  });
});

/** A plan, and what the gateway asks to have looked into. */
const visiting = (visit: Verdict, looks = true) => {
  const visits: (() => string)[] = [];
  return {
    visits,
    asked: NO,
    aboutScreen: { visit },
    onVisit: ({ conversation }: { conversation: () => string }) => {
      visits.push(conversation);
      // It goes on for as long as a test lasts.
      return looks ? new Promise<void>(() => {}) : undefined;
    },
  };
};

describe("a plan to go somewhere that keeps opening hours", () => {
  const PLAN = "I'll drop by Fernhollow Books tomorrow around seven.";
  test("is looked into, and she knows that it is", async () => {
    const { visits, ...options } = visiting(YES);
    const c = await call(verdict("offer", 0.8), options);
    c.says(PLAN);
    c.sheHandsOver();
    await Bun.sleep(3_000);
    expect([c.calls, c.told()]).toEqual([[], [held(PLAN, prompts.visitToldOf)]]);
    expect(visits.map((now) => now())).toEqual([`Her: ${PLAN}`]);
  });

  test.each([
    ["offer", notAsked],
    ["none", prompts.answerHer],
  ] as const)(
    "is a remark like any other where nobody looks, judged as %s",
    async (intent, note) => {
      const { visits, ...options } = visiting(YES, false);
      const c = await call(verdict(intent, 0.8), options);
      c.says(PLAN);
      c.sheHandsOver();
      await Bun.sleep(3_000);
      expect(visits).toHaveLength(1);
      expect(c.told()).toEqual([held(PLAN, note)]);
    },
  );

  test("is looked into though she does not hand it over", async () => {
    const { visits, ...options } = visiting(YES);
    const c = await call(TALK, options);
    c.says(PLAN);
    await Bun.sleep(6_000);
    expect(visits).toHaveLength(1);
    expect(c.told()).toEqual([]);
  });

  test.each([
    ["none", TALK],
    ["offer", verdict("offer", 0.9)],
  ] as const)(
    "is looked into once, however late she hands it over, judged as %s",
    async (_, judged) => {
      const { visits, ...options } = visiting(YES);
      const c = await call(judged, options);
      c.says(PLAN);
      await Bun.sleep(5_500);
      c.sheHandsOver();
      await Bun.sleep(5_000);
      expect(visits).toHaveLength(1);
      expect(c.told()).toEqual([held(PLAN, prompts.visitToldOf)]);
    },
  );

  test("is not looked into again after the words that put it right", async () => {
    const { visits, ...options } = visiting(YES);
    const c = await call(TALK, options);
    c.says(PLAN);
    await Bun.sleep(2_600);
    c.says("No, I mean noon.");
    c.sheHandsOver();
    await Bun.sleep(7_000);
    expect(visits.map((now) => now())).toEqual([`Her: ${PLAN}\nHer: No, I mean noon.`]);
  });

  test("is looked into again with what they add to it", async () => {
    const { visits, ...options } = visiting(YES);
    const c = await call(TALK, options);
    c.says(PLAN);
    await Bun.sleep(6_000);
    c.says("No, I mean noon.");
    await Bun.sleep(6_000);
    expect(visits).toHaveLength(2);
    expect(visits[1]!()).toBe(`Her: ${PLAN}\nHer: No, I mean noon.`);
  });

  // On a call the plan was put right while its first time was looked up, and she warned of that.
  test("is read as it stands by then, down to the words still being said", async () => {
    const { visits, ...options } = visiting(YES);
    const c = await call(TALK, options);
    c.says(PLAN);
    await Bun.sleep(6_000);
    expect(visits).toHaveLength(1);
    c.says("Never mind, better at eleven,");
    await Bun.sleep(100);
    expect(visits[0]!()).toBe(`Her: ${PLAN}\nHer: Never mind, better at eleven,`);
  });

  test("is read with all that is said on its call, whatever the connection", async () => {
    const { visits, ...options } = visiting(YES);
    const c = await call(TALK, options);
    c.says(PLAN);
    await Bun.sleep(6_000);
    c.says("Better at eleven.");
    await Bun.sleep(100);
    c.drops();
    await c.reconnects();
    const now = () => visits[0]!().split("\n").slice(1);
    expect(now()).toEqual(["Her: Better at eleven."]);
    c.says("Or at noon.");
    await Bun.sleep(100);
    c.drops();
    await c.reconnects();
    c.says("No, at one.");
    await Bun.sleep(100);
    const all = ["Her: Better at eleven.", "Her: Or at noon.", "Her: No, at one."];
    expect(now()).toEqual(all);
    c.hangsUp();
    expect(now()).toEqual(all);
  });

  test("is not read with what is said on the next call", async () => {
    const { visits, ...options } = visiting(YES);
    const c = await call(TALK, options);
    c.says(PLAN);
    await Bun.sleep(6_000);
    c.hangsUp();
    await c.redials();
    c.says("The dentist is at noon.");
    await Bun.sleep(100);
    c.drops();
    await c.reconnects();
    c.says("Not at one.");
    await Bun.sleep(100);
    expect(visits[0]!()).toBe(`Her: ${PLAN}`);
  });

  test("is left to the work that is started for the same words", async () => {
    const { visits, ...options } = visiting(YES);
    const c = await call(verdict("delegate", 0.9), options);
    c.says(`${PLAN} Text Nora that I'll be late.`);
    c.sheHandsOver();
    await Bun.sleep(3_000);
    expect(c.calls).toMatchObject([{ name: "delegate_to_operator" }]);
    expect(visits).toEqual([]);
  });

  test("changes nothing for other remarks", async () => {
    const { visits, ...options } = visiting(NO);
    const words = "Ugh, the plants again.";
    const c = await call(verdict("offer", 0.8), options);
    c.says(words);
    c.sheHandsOver();
    await Bun.sleep(3_000);
    expect([c.told(), visits]).toEqual([[held(words, notAsked)], []]);
  });

  test("is not asked about where nobody can look it up", async () => {
    const c = await call(verdict("offer", 0.8), { asked: NO });
    c.says(PLAN);
    c.sheHandsOver();
    await Bun.sleep(3_000);
    expect(c.questions.flat()).not.toContain("visit");
    expect(c.told()).toEqual([held(PLAN, notAsked)]);
  });
});
