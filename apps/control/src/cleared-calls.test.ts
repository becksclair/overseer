import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ContextSnapshot } from "@overseer/protocol";
import { readBtwContextSnapshot } from "./btw-mode.ts";
import { fastPeekPointers, recallVoiceTurns } from "./context-pointer-peek.ts";
import { Ledger } from "./ledger.ts";
import {
  append,
  exchange,
  pointerTools,
  reset,
  saveCall,
  startSession,
} from "./main-conversation-fixture.ts";

const HOME = "home";
let ledger: Ledger;
let epoch: number;
beforeEach(() => {
  ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  epoch = startSession(ledger, HOME);
});
afterEach(() => ledger.close());

const connect = (leg: string, callId: string) =>
  ledger.usage.upsertVoiceUsage({
    voiceSessionId: HOME,
    providerSessionId: leg,
    logicalCallId: callId,
    seconds: 1,
  });
let spoken = 0;
const say = (leg: string, role: "user" | "assistant", text: string) => {
  const turnId = `voice:${leg}:${role}:${++spoken}`;
  append(ledger, HOME, {
    eventId: turnId,
    source: "openai",
    type: role === "user" ? "UserTurnFinal" : "AssistantTurnFinal",
    payload: { turnId, text },
  });
};
/** Lets the clock move on, so that nothing falls into the instant of the Reset. */
const clear = async () => {
  await Bun.sleep(2);
  reset(ledger, HOME);
  await Bun.sleep(2);
};
/** A call that a Reset interrupts, on a connection that is then replaced. */
const interruptedCall = async () => {
  connect("first", "call-1");
  say("first", "user", "The surprise is a kayak.");
  await clear();
  say("first", "user", "And now the garden.");
  connect("second", "call-1");
  say("second", "assistant", "Beside the kayak, then.");
};
const SINCE = ["And now the garden.", "Beside the kayak, then."];

const snapshotFor = (callId: string | undefined): ContextSnapshot => {
  const { threadGeneration, contextEpoch } = ledger.operatorGeneration(HOME)!;
  return ledger.captureContextSnapshot(
    {
      snapshotId: crypto.randomUUID(),
      voiceSessionId: HOME,
      connectionEpoch: epoch,
      expectedThreadGeneration: threadGeneration,
      expectedContextEpoch: contextEpoch,
    },
    { callId },
  ).snapshot;
};
const started = (callId?: string) =>
  snapshotFor(callId)
    .dialogue.map(({ text }) => text)
    .toReversed();

const accept = (taskId: string, title: string) =>
  append(ledger, HOME, { type: "TaskAccepted", taskId, payload: { title } });
const complete = (taskId: string, summary: string) =>
  append(ledger, HOME, { type: "TaskCompleted", taskId, payload: { summary } });

const asked = (callId?: string) =>
  readBtwContextSnapshot(ledger.database, HOME, 12, callId).map(({ text }) => text);

const tail = (source: "openai" | "desktop") => {
  const commandId = crypto.randomUUID();
  ledger.commitCommand({
    protocolVersion: 1,
    sessionId: HOME,
    provider: "openai",
    connectionEpoch: epoch,
    eventId: `event-${commandId}`,
    commandId,
    taskId: `task-${commandId}`,
    source,
    ingestionPolicy: "eligible",
    createdAt: new Date().toISOString(),
    type: "TaskSteer",
    payload: { instruction: "Plan the garden", includeTranscriptTail: true },
  });
  const { transcriptTail } = ledger.taskDispatchForCommand(commandId)!;
  // Only one task can be under way.
  ledger.database.run("DELETE FROM task_dispatches");
  return transcriptTail!.items.map(({ text }) => text);
};

describe("what a model is given of a call that had a Reset", () => {
  test("a start context has it only for the call itself", async () => {
    await interruptedCall();
    expect(started("call-1")).toEqual(SINCE);
    expect(started("call-2")).toEqual([]);
    expect(started()).toEqual([]);

    connect("third", "call-2");
    say("third", "user", "Good morning");
    expect(started("call-3")).toEqual(["Good morning"]);
    // What is left out leaves its room to what came before it.
    exchange(ledger, HOME, "Water the ferns", "Watered.");
    connect("long", "call-4");
    for (let turn = 0; turn < 40; turn++) say("long", "user", `Kayak number ${turn}`);
    await clear();
    expect(started("call-5")).toEqual([]);
    exchange(ledger, HOME, "Feed the cat", "Fed.");
    for (let turn = 0; turn < 40; turn++) say("long", "user", `Kayak number ${turn}`);
    expect(started("call-5")).toEqual(["Fed."]);
    expect(snapshotFor("call-5").metrics.dialogue.truncatedItems).toBe(40);
  });

  test("a task from before the Reset stays out when it ends after it", async () => {
    accept("before", "Order the kayak");
    await clear();
    accept("after", "Order the tulips");
    complete("before", "The kayak is ordered.");
    complete("after", "The tulips are ordered.");
    expect(snapshotFor("call-1").tasks).toMatchObject([
      { title: "Order the tulips", summary: "The tulips are ordered." },
    ]);
  });

  test("a side question has it only while that call is up", async () => {
    await interruptedCall();
    expect(asked("call-1")).toEqual(SINCE);
    expect(asked()).toEqual([]);
    expect(asked("call-2")).toEqual([]);
  });

  test("a task gets it from that call and from no other", async () => {
    await interruptedCall();
    ledger.liveCallId = () => "call-1";
    expect(tail("openai")).toEqual(SINCE);
    expect(tail("desktop")).toEqual([]);
    connect("third", "call-2");
    // It can hand over work before anything said in it is saved.
    ledger.liveCallId = () => "call-2";
    expect(tail("openai")).toEqual([]);
    say("third", "user", "Plan it now, please.");
    expect(tail("openai")).toEqual(["Plan it now, please."]);
  });
});

const reached = async (pointerId: string, words: string) => {
  const store = ledger.contextPointers;
  const { peek, search } = pointerTools(ledger, HOME);
  const found = [
    ...store.listPointers(HOME).map((pointer) => pointer.pointerId),
    ...store.tellableIds(HOME, [store.getPointer(pointerId)!]),
    ...fastPeekPointers({ store, parentSessionId: HOME, utterance: words }).hits.map(
      ({ pointer }) => pointer.pointerId,
    ),
    JSON.stringify(await search(words)),
  ].filter((text) => text.includes(pointerId)).length;
  return [found, ((await peek(pointerId)) as { kind: string }).kind];
};

describe("pointers of the session that had the Reset", () => {
  test("it does not find what it cleared, and what came later as always", async () => {
    const before = saveCall(ledger, HOME, "kayak");
    expect(await reached(before.pointerId, "kayak")).toEqual([4, "ok"]);
    await clear();
    // An older daemon may have written this one from a call that the Reset interrupted.
    const late = saveCall(ledger, HOME, "paddles", { at: before.createdAt });
    const after = saveCall(ledger, HOME, "tulips");
    expect(await reached(before.pointerId, "kayak")).toEqual([0, "denied"]);
    expect(await reached(late.pointerId, "paddles")).toEqual([0, "denied"]);
    expect(await reached(after.pointerId, "tulips")).toEqual([4, "ok"]);
    await clear();
    expect(await reached(after.pointerId, "tulips")).toEqual([0, "denied"]);
  });

  test("the recap of the rest of a call opens to what was done, and says that words are missing", async () => {
    append(ledger, HOME, {
      type: "TaskAccepted",
      taskId: "before",
      payload: { title: "Order the kayak" },
    });
    await interruptedCall();
    const at = new Date().toISOString();
    append(ledger, HOME, {
      type: "TaskAccepted",
      taskId: "after",
      payload: { title: "Order the tulips" },
    });
    append(ledger, HOME, {
      type: "TaskCompleted",
      taskId: "before",
      payload: { summary: "The kayak is ordered." },
    });
    await Bun.sleep(2);
    const recap = ledger.contextPointers.upsertPointer({
      parentSessionId: HOME,
      kind: "episode",
      refId: "recap",
      providerSessionId: "second",
      title: "A call",
      summary: "Part of this call is not shown here.",
      state: "completed",
      trust: "owner_memory",
      createdAt: at,
      completedAt: new Date().toISOString(),
    });
    startSession(ledger, "elsewhere");
    for (const reader of [HOME, "elsewhere"]) {
      const opened = JSON.stringify(await pointerTools(ledger, reader).peek(recap.pointerId));
      expect(opened).toContain("Note: Part of this call is not shown here.");
      expect(opened).toContain("Order the tulips");
      expect(opened).not.toMatch(/kayak|garden/u);
    }
    expect(
      recallVoiceTurns(ledger.database, ledger.contextPointers, HOME, "part call garden number"),
    ).toEqual([]);
  });
});
