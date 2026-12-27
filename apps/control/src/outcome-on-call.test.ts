/**
 * A message from the chat is approved while the owner is on a brisk call on another device. With the
 * real gateway, daemon runtime and ledger, and scripted models.
 */
import { describe, expect, test } from "bun:test";
import { type HeardJudge, OpenAiLiveGateway } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { enrollPhone, useBrainDaemon } from "./brain-driver-daemon.ts";
import { session } from "./chat-lane-fixture.ts";
import { openCall } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { write } from "./typed-work-fixture.ts";

useBrainDaemon();

const POCKET = "pocket";
const ASKED = "Tell Nora when it closes";
const BYE = "That's all, bye!";
/** It never gets this quiet, however slow the machine is. */
const NO_PAUSE_MS = 3_600_000;

const OUTCOMES = [
  ["sent", "It closes at ten", "that means accepted for sending", "It went out to Nora."],
  ["refused", "Refused at ten", "No such chat", "The messenger refused it."],
  ["unknown", "It closes at ten", "got no answer", "Nobody knows if it went out."],
] as const;

/** The owner has asked for a message in the chat on the Mac, and is on a call on the phone. */
async function brisk(what: (typeof OUTCOMES)[number][0] = "sent") {
  /** What went to her: silently as "thinking", to say as "commentary". */
  const given: { kind: string; text: string }[] = [];
  /** What the judge takes for the outcome told to them. */
  const telling = new Set<string>();
  const judgeHeard: HeardJudge = async ({ dialogue, results, unread, isReplyDue }) => {
    const settledIn = results.map((_, index) =>
      unread?.[index]?.findLast((turn) => telling.has(dialogue[turn]!.text)),
    );
    const isLeaving = dialogue.at(-1)?.text === BYE;
    return {
      verdicts: settledIn.map((turn) => (turn === undefined ? "awaited" : "told")),
      settledIn,
      doubtful: settledIn.map((turn) => (turn === undefined ? [] : [turn])),
      isMissed: results.map(() => true),
      mayBegin: false,
      ...(isReplyDue && { mayAdd: isLeaving, isLeaving }),
    };
  };
  let receive!: (data: string) => void;
  const push = (type: string, data: object) =>
    receive(JSON.stringify({ type, event_id: crypto.randomUUID(), ...data }));
  const gateway: OpenAiLiveGateway = new OpenAiLiveGateway({
    apiKey: "synthetic",
    onFunctionCall: (call) => all.runtime.handleOpenAiFunctionCall(call),
    onTurn: (turn) => all.runtime.recordVoiceTurn(turn),
    activeTask: (id) => all.runtime.activeTaskInstruction(id),
    activeWork: (id, callId) => all.runtime.activeWork(id, callId),
    openWork: (id) => all.runtime.openWork(id),
    waitingTask: (id) => all.runtime.waitingTask(id),
    classify: async () => "none",
    judgePromise: async () => false,
    judgeHeard,
    fetch: async () =>
      Response.json({ session: { id: "live" }, transport: { sdp: "v=0\r\nanswer" } }),
    socketFactory: async () => ({
      on(event, callback) {
        if (event === "open") queueMicrotask(callback);
        if (event === "message") receive = callback;
      },
      send(data) {
        const { type, content } = JSON.parse(String(data));
        const kind = /^session\.(\w+)\.append$/u.exec(type)?.[1];
        if (kind) given.push({ kind, text: String(content) });
      },
      close() {},
    }),
    timing: { userTurnGapMs: 20, assistantTurnGapMs: 20, idleNudgeQuietMs: NO_PAUSE_MS },
  });
  const all = await session({
    openAiRealtime: gateway,
    judgeJob: async () => ({ told: false, stands: "done" }),
    jobAlertTiming: { seenWaitMs: 60, startDelayMs: 0 },
  });
  const { work } = all;
  if (what === "unknown") work.loseAnswers();
  enrollPhone(work.ledger, "handset");
  const desk = await all.owner();
  const text = OUTCOMES.find(([each]) => each === what)![1];
  await desk.say("nora", ASKED, [], [write(text), { says: "It waits." }]);
  const card = await desk.card();
  const pocket = await work.owner(POCKET, "handset");
  const { epoch } = pocket.socket;
  await openCall(work.runtime, POCKET, epoch);
  let at = 0;
  const speaks = (side: "input" | "output") => async (delta: string) => {
    at += 1_000;
    push(`session.${side}_transcript.delta`, { delta, start_ms: at, end_ms: at + 500 });
    await until(() =>
      work.ledger
        .replay(POCKET, 0)
        .events.some(({ payload }) => (payload as { text?: string }).text === delta),
    );
  };
  return {
    ...all,
    desk,
    card,
    given,
    telling,
    owner: speaks("input"),
    she: speaks("output"),
    /** What reached her in this way with these words. */
    reached: (kind: string, words: string) =>
      given.filter((each) => each.kind === kind && each.text.includes(words)),
    /** She takes what they said for a request. */
    handsOff: (id: string) => push("session.delegation.created", { delegation: { id } }),
    hangUp: () => openAiCall(work.runtime, "DELETE", { sessionId: POCKET, connectionEpoch: epoch }),
    /** What she was given to write about after the call. */
    toWrite: () =>
      work.requests
        .filter(({ tools }) => tools.includes("write_to_owner"))
        .map(({ text: asked }) => asked.slice(asked.lastIndexOf("BEGIN ENDED WORK"))),
  };
}

describe.each(OUTCOMES)("a call without a pause, and the message: %s", (what, _, fact, told) => {
  test("she knows at once, and has it to say as they leave", async () => {
    const c = await brisk(what);
    await c.owner("How is the drawing?");
    await c.she("It has nerve.");
    c.desk.approve(c.card);
    await until(() => c.reached("thinking", fact).length > 0);
    expect(c.reached("thinking", fact)[0]!.text).toContain("It replaces what you were told");
    expect(c.reached("commentary", ASKED)).toEqual([]);
    await c.owner(BYE);
    // What is long goes ahead silently, and the cue names what it is about.
    await until(() => c.reached("commentary", ASKED).length > 0);
    expect(c.reached("thinking", fact).length).toBeGreaterThan(1);
    c.telling.add(told);
    await c.she(told);
    c.desk.socket.close();
    await c.hangUp();
    await Bun.sleep(300);
    expect(c.toWrite()).toEqual([]);
  });

  test("she writes of it after the call if she did not tell them", async () => {
    const c = await brisk(what);
    c.desk.approve(c.card);
    await until(() => c.reached("thinking", fact).length > 0);
    c.desk.socket.close();
    await c.hangUp();
    await until(() => c.toWrite().some((text) => text.includes(ASKED)));
  });
});
