import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import type { ContextSnapshot } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { budget } from "./gateway-fixture.ts";
import {
  OpenAiLiveGateway,
  type FunctionCall,
  type LiveDiagnostic,
  type LiveTurn,
  type TurnIntent,
} from "./index.ts";

ownClock();

/** A private call that writes down everything that another model is given. */
async function call({
  judge = () => "none",
  mayInspect = false,
  screenGate,
  startGate,
  contextSnapshot,
  turnGapMs = 1,
  desktopMode,
  connecting,
  analysis = async () => "Done.",
}: {
  judge?: (text: string) => TurnIntent | Promise<TurnIntent>;
  mayInspect?: boolean;
  screenGate?: Promise<void>;
  /** Work that was asked for takes this long to start. */
  startGate?: Promise<void>;
  contextSnapshot?: ContextSnapshot;
  turnGapMs?: number;
  desktopMode?: "read";
  /** Runs while the call connects. */
  connecting?: (gateway: OpenAiLiveGateway) => void;
  analysis?: () => Promise<string>;
} = {}) {
  const given: string[] = [];
  const give = (kind: string, input: unknown) => given.push(`${kind}: ${JSON.stringify(input)}`);
  const requests: FunctionCall[] = [];
  const turns: LiveTurn[] = [];
  const sent: Record<string, unknown>[] = [];
  const noted: LiveDiagnostic[] = [];
  const socket: Record<string, any> = {
    readyState: 1,
    send: (data: string) => void sent.push(JSON.parse(data)),
    close() {},
  };
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    timing: {
      userTurnGapMs: turnGapMs,
      delegatedTurnGapMs: turnGapMs,
      missedDelegationMs: 30,
      workingNudgeMs: [],
    },
    fetch: async () =>
      Response.json({ session: { id: "provider" }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      connecting?.(gateway);
      setTimeout(() => socket.onopen?.(), 0);
      return socket as never;
    },
    classify: async ({ dialogue }) => {
      give("intent", dialogue);
      return judge(dialogue.at(-1)!.text);
    },
    judgeScreen: async (input) => {
      give("screen", input);
      await screenGate;
      return "ordinary";
    },
    judgeBackground: async (dialogue) => {
      give("background", dialogue);
      return true;
    },
    judgeRegister: async (dialogue) => {
      give("register", dialogue);
      return undefined;
    },
    judgeLastWords: async (dialogue) => {
      give("last words", dialogue);
      return true;
    },
    onAnalysisQuestion: ({ text }) => {
      give("analysis", text);
      return analysis();
    },
    onDiagnostic: (event) => void noted.push(event),
    onMemoryRecall: async (input) => void give("memory", input),
    onFunctionCall: async (request) => {
      give("request", request);
      requests.push(request);
      await startGate;
    },
    onTurn: (turn) => turns.push(turn),
    ...(desktopMode && { desktopMode: () => desktopMode }),
    ...(mayInspect && { onVisualQuestion: (question) => void give("look", question) }),
  });
  await gateway.createCall({
    voiceSessionId: "session",
    sdp: "v=0\r\n",
    isMediaReconnect: false,
    persona: { effectiveLiveInstructions: "Be Kate.", assistantName: "Kate", voice: "marin" },
    contextSnapshot,
  });
  let at = 1_000;
  const emit = (type: string, data: object) =>
    socket.onmessage({ data: JSON.stringify({ type, event_id: crypto.randomUUID(), ...data }) });
  const speak = (who: "input" | "output", text: string) =>
    emit(`session.${who}_transcript.delta`, {
      delta: text,
      start_ms: (at += 1_000),
      end_ms: at + 500,
    });
  return {
    gateway,
    given,
    requests,
    turns,
    sent,
    noted,
    emit,
    say: (text: string) => speak("input", text),
    reply: (text: string) => speak("output", text),
    handOff: (id = "item_handoff") => emit("session.delegation.created", { delegation: { id } }),
    /** The owner resets the conversation. Returns what other models are given from then on. */
    reset() {
      gateway.forgetConversation("session");
      const from = given.length;
      return () => given.slice(from);
    },
  };
}

const earlier: ContextSnapshot = {
  schemaVersion: 1,
  snapshotId: "snapshot",
  voiceSessionId: "session",
  threadGeneration: 1,
  contextEpoch: 1,
  capturedThroughSequence: 1,
  tag: "overseer_context_snapshot",
  possiblyStale: true,
  dialogue: [{ sequence: 1, role: "user", text: "The kayak is in the boathouse." }],
  tasks: [],
  metrics: { dialogue: budget(12, 12_000, 1, 30), tasks: budget(8, 4_000, 0, 0) },
};

test("what was said before a Reset goes to no other model afterwards", async () => {
  const c = await call();
  c.say("The kayak is in the boathouse.");
  await until(() => c.given.some((line) => line.startsWith("register")));
  c.reply("The kayak, noted.");
  const since = c.reset();
  c.say("What is a good soup?");
  await until(() => c.requests.length > 0 && since().some((line) => line.startsWith("memory")));
  c.reply("Leek.");
  c.say("And a bread to go with it?");
  await until(() => since().filter((line) => line.startsWith("request")).length > 1);

  // Her reply was still open, so it was finished after the Reset. The caller's words were not.
  expect(since().join("\n")).toContain("good soup");
  expect(since().filter((line) => line.includes("boathouse"))).toEqual([]);
  c.gateway.closeCall("session");
});

test("the words a call started with are left behind too", async () => {
  const c = await call({
    contextSnapshot: earlier,
  });
  const since = c.reset();
  c.say("What is a good soup?");
  await until(() => since().some((line) => line.startsWith("request")));
  expect(since().filter((line) => line.includes("boathouse"))).toEqual([]);
  c.gateway.closeCall("session");
});

test("a call that was connecting at a Reset leaves behind what it was to start with", async () => {
  const c = await call({
    contextSnapshot: earlier,
    connecting: (gateway) => gateway.forgetConversation("session"),
  });
  c.say("What is a good soup?");
  await until(() => c.requests.length > 0);
  expect(c.given.filter((line) => line.includes("boathouse"))).toEqual([]);
  c.gateway.closeCall("session");
});

test("the state of a card from before a Reset is not told again after a compaction", async () => {
  const live = await call();
  const note = (key: string, brief: string, bare: boolean) =>
    live.gateway.noteWatch({
      voiceSessionId: "session",
      providerSessionId: "provider",
      key,
      brief,
      bare,
    });
  note("reminder-card:1", "The card to water the plants is done.", true);
  note("inbox", "The parcel arrived.", false);
  await until(() => live.sent.some(({ content }) => String(content).includes("parcel")));
  live.gateway.forgetConversation("session");
  const before = live.sent.length;
  for (const usage_ratio of [0.92, 0.31])
    live.emit("session.usage.updated", { context_window: { usage_ratio } });
  const restated = JSON.stringify(live.sent.slice(before));
  expect(restated).toContain("The parcel arrived.");
  expect(restated).not.toContain("water the plants");
});

test("updates restated before a Reset are replaced after it, although none is left", async () => {
  const live = await call();
  const compact = () => {
    for (const usage_ratio of [0.92, 0.31])
      live.emit("session.usage.updated", { context_window: { usage_ratio } });
  };
  const blocks = () =>
    live.sent.flatMap(({ type, content }) =>
      type === "session.instructions.append" && String(content).includes("<<<updates")
        ? [String(content)]
        : [],
    );
  const brief = "The card to water the plants is done.";
  live.gateway.noteWatch({
    voiceSessionId: "session",
    providerSessionId: "provider",
    key: "reminder-card:1",
    brief,
    bare: true,
  });
  compact();
  expect(blocks()).toEqual([expect.stringContaining(brief)]);
  live.gateway.forgetConversation("session");
  compact();
  expect(blocks()).toHaveLength(2);
  expect(blocks()[1]).toContain("replacing any earlier block of updates");
  expect(blocks()[1]).not.toContain("water the plants");
});

test("nothing is sent for updates that a Reset takes back while she still speaks", async () => {
  const live = await call();
  live.gateway.noteWatch({
    voiceSessionId: "session",
    providerSessionId: "provider",
    key: "reminder-card:1",
    brief: "The card to water the plants is done.",
    bare: true,
  });
  live.emit("session.output_transcript.delta", { delta: "Let me see", start_ms: 0, end_ms: 400 });
  for (const usage_ratio of [0.92, 0.31])
    live.emit("session.usage.updated", { context_window: { usage_ratio } });
  const instructions = () => live.sent.filter(({ type }) => type === "session.instructions.append");
  expect(instructions()).toEqual([]);
  live.gateway.forgetConversation("session");
  await until(() => instructions().length > 0);
  expect(instructions().map(({ content }) => String(content).includes("just compacted"))).toEqual([
    true,
  ]);
});

test.each([
  ["work", false, "delegate"],
  ["work, where it may be about the screen", true, "delegate"],
  ["a look at the screen", true, "visual"],
  ["a question whether it is about the screen", true, "unsure"],
] as const)("%s that is still being judged at a Reset is not started", async (...row) => {
  const [, mayInspect, intent] = row;
  const verdict = Promise.withResolvers<TurnIntent>();
  const c = await call({ mayInspect, judge: () => verdict.promise });
  c.say("Look up the opening hours of the boathouse.");
  c.handOff();
  await until(() => c.given.some((line) => line.startsWith("intent")));
  const since = c.reset();
  verdict.resolve(intent);
  // The voice model is told, so it does not wait for work that never comes.
  await until(() => c.sent.some((frame) => JSON.stringify(frame).includes("item_handoff")));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(c.requests).toEqual([]);
  expect(since()).toEqual([]);
  c.gateway.closeCall("session");
});

test("a Reset right after the hang-up stops what the last words asked for", async () => {
  const verdicts: ((intent: TurnIntent) => void)[] = [];
  const c = await call({ judge: () => new Promise((resolve) => void verdicts.push(resolve)) });
  c.say("Look up the opening hours of the boathouse.");
  await until(() => c.given.some((line) => line.startsWith("memory")));
  const settled = c.gateway.closeCall("session", { hungUp: true });
  await until(() => verdicts.length > 0);
  const since = c.reset();
  for (const resolve of verdicts) resolve("none");
  await settled;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(since()).toEqual([]);
  expect(c.requests).toEqual([]);
});

test("words from before a Reset are not recorded after it as ordinary ones", async () => {
  const gate = Promise.withResolvers<void>();
  const c = await call({ judge: () => "unsure", mayInspect: true, screenGate: gate.promise });
  c.say("The kayak is in the boathouse.");
  c.reply("The kayak, noted.");
  await until(() => c.given.some((line) => line.startsWith("screen")));
  c.say("What is a good soup?");
  await until(() => c.turns.length > 1);
  c.reset();
  const before = c.turns.length;
  gate.resolve();
  await until(
    () =>
      !c.gateway.hasUnsettledTurns({ voiceSessionId: "session", providerSessionId: "provider" }),
  );
  expect(c.turns.slice(before).filter((turn) => !turn.visual)).toEqual([]);
  c.gateway.closeCall("session");
});

test("a Reset while a later request is judged also stops the one before it", async () => {
  const verdicts: ((intent: TurnIntent) => void)[] = [];
  const c = await call({ judge: () => new Promise((resolve) => void verdicts.push(resolve)) });
  c.say("Look up the opening hours of the boathouse.");
  await until(() => c.given.filter((line) => line.startsWith("memory")).length === 1);
  c.say("And whether the boathouse lends out paddles.");
  await until(() => c.given.filter((line) => line.startsWith("memory")).length === 2);
  const settled = c.gateway.closeCall("session", { hungUp: true });
  await until(() => verdicts.length === 1);
  verdicts[0]!("delegate");
  await until(() => verdicts.length === 2);
  c.reset();
  verdicts[1]!("delegate");
  await settled;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(c.requests).toEqual([]);
});

test.each([
  ["without Computer Use", undefined],
  ["with Computer Use, where words are recorded only once they are judged", "read"],
] as const)("her answer from before a Reset stays out %s", async (_, desktopMode) => {
  const c = await call({ mayInspect: true, turnGapMs: 60_000, desktopMode });
  c.say("The kayak is");
  c.reply("In the boathouse, yes.");
  await new Promise((resolve) => setTimeout(resolve, 20_000));
  c.reset();
  // The words end now, and turn out to be ordinary.
  await new Promise((resolve) => setTimeout(resolve, 120_000));
  expect(c.turns.findLast(({ role }) => role === "user")).toMatchObject({ visual: false });
  expect(c.turns.filter(({ role }) => role === "assistant").map(({ visual }) => visual)).toEqual([
    true,
  ]);
  c.gateway.closeCall("session");
});

test("a request that waits for earlier work to start is not sent after a Reset", async () => {
  const verdicts: ((intent: TurnIntent) => void)[] = [];
  const started = Promise.withResolvers<void>();
  const c = await call({
    judge: () => new Promise((resolve) => void verdicts.push(resolve)),
    startGate: started.promise,
  });
  c.say("Look up a recipe for leek soup.");
  c.handOff("item_soup");
  await until(() => verdicts.length === 1);
  c.say("And the opening hours of the boathouse.");
  c.handOff("item_boathouse");
  await until(() => verdicts.length === 2);
  verdicts[0]!("delegate");
  await until(() => c.requests.length === 1);
  verdicts[1]!("delegate");
  await new Promise((resolve) => setTimeout(resolve, 0));
  c.reset();
  started.resolve();
  await until(() => c.sent.some((frame) => JSON.stringify(frame).includes("item_boathouse")));
  expect(c.requests.map(({ instruction }) => instruction)).toEqual([
    "Look up a recipe for leek soup.",
  ]);
  c.gateway.closeCall("session");
});

test.each([
  ["waits for its delegation", false],
  ["is held up by work that starts, and would wait only after the Reset", true],
] as const)(
  "a request after a Reset keeps its delegation, also if an older turn %s",
  async (...row) => {
    const [, isHeldUp] = row;
    const started = Promise.withResolvers<void>();
    const c = await call({ judge: () => "unsure", startGate: started.promise });
    const heard = (text: string) =>
      until(() => c.given.some((line) => line.startsWith("memory") && line.includes(text)));
    if (isHeldUp) {
      c.say("Look up a recipe for leek soup.");
      c.handOff("item_soup");
      await until(() => c.requests.length === 1);
    } else started.resolve();
    c.say("Nice weather.");
    await heard("weather");
    await new Promise((resolve) => setTimeout(resolve, 0));
    c.reset();
    started.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));

    c.say("Check whether the boathouse is open.");
    await heard("boathouse");
    await new Promise((resolve) => setTimeout(resolve, 0));
    c.handOff("item_boathouse");
    await until(() => c.requests.some(({ instruction }) => instruction?.includes("boathouse")));
    expect(c.requests.at(-1)).toMatchObject({
      name: "delegate_to_operator",
      providerCallId: "item_boathouse",
      instruction: "Check whether the boathouse is open.",
    });
    c.gateway.closeCall("session");
  },
);

test("a late delegation for words from before a Reset does not cost the next request its work", async () => {
  const c = await call({ judge: () => "unsure" });
  c.say("Nice weather.");
  await until(() => c.given.some((line) => line.startsWith("memory")));
  c.reset();
  c.handOff("item_weather");
  c.say("Check whether the boathouse is open.");
  c.handOff("item_boathouse");
  await until(() => c.requests.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  expect(c.requests.map(({ instruction }) => instruction)).toEqual([
    "Check whether the boathouse is open.",
  ]);
  c.gateway.closeCall("session");
});

test("a question for the analysis that is still judged at a Reset is not asked", async () => {
  const verdict = Promise.withResolvers<TurnIntent>();
  const c = await call({
    judge: (text) => (text.includes("kayak") ? verdict.promise : "none"),
  });
  c.gateway.setAnalysisMode("session", true);
  c.say("Why did you buy the kayak?");
  await until(() => c.given.some((line) => line.startsWith("intent")));
  const since = c.reset();
  verdict.resolve("none");
  // Questions are asked in the order they were said.
  c.say("Which model hears me?");
  await until(() => since().some((line) => line.startsWith("analysis")));
  expect(since().filter((line) => line.includes("kayak"))).toEqual([]);
  c.gateway.closeCall("session");
});

test("the answer to a question for the analysis is not read out after a Reset", async () => {
  const answer = Promise.withResolvers<string>();
  const c = await call({ analysis: () => answer.promise });
  const ended: string[] = [];
  c.gateway.subscribeAnalysisTelemetry(({ kind }) => ended.push(kind));
  c.gateway.setAnalysisMode("session", true);
  c.say("Why did you buy the kayak?");
  await until(() => c.given.some((line) => line.startsWith("analysis")));
  c.reset();
  expect(ended).toContain("query_superseded");
  answer.resolve("The kayak was on sale.");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(JSON.stringify(c.sent)).not.toContain("on sale");
  c.gateway.closeCall("session");
});

test("the end of an older turn is noted after a Reset without its words", async () => {
  const c = await call({ judge: () => "unsure" });
  c.say("The kayak is in the boathouse.");
  await until(() => c.given.some((line) => line.startsWith("memory")));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const before = c.noted.length;
  c.reset();
  const after = () => c.noted.slice(before);
  await until(() => after().some(({ type }) => type === "turn.routed"));
  expect(JSON.stringify(after())).not.toContain("kayak");
  c.gateway.closeCall("session");
});
