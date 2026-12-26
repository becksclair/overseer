import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import type { ContextSnapshot } from "@overseer/protocol";
import { readBtwContextSnapshot } from "./btw-mode.ts";
import { readCleared } from "./call-limits.ts";
import { fastPeekPointers, recallVoiceTurns } from "./context-pointer-peek.ts";
import { Ledger } from "./ledger.ts";
import { recordSources } from "./source-labels.ts";
import {
  append,
  exchange,
  pointerTools,
  reset,
  saveCall,
  startSession,
  tick,
} from "./main-conversation-fixture.ts";

const HOME = "home";
let ledger: Ledger;
let epoch: number;
beforeEach(() => {
  ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  epoch = startSession(ledger, HOME);
});
afterEach(() => {
  ledger.close();
  setSystemTime();
});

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
const clear = () => {
  tick();
  reset(ledger, HOME);
  tick();
};
/** A call that a Reset interrupts, on a connection that is then replaced. */
const interruptedCall = async () => {
  connect("first", "call-1");
  say("first", "user", "The surprise is a kayak.");
  clear();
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

    connect("greeted", "call-1b");
    say("greeted", "assistant", "Good morning, sunshine.");
    // The question before it belongs to the call that had the Reset, so it is not put back in.
    expect(started("call-3")).toEqual(["Good morning, sunshine."]);
    clear();
    connect("third", "call-2");
    say("third", "user", "Good morning");
    expect(started("call-3")).toEqual(["Good morning"]);
    // What is left out leaves its room to what came before it.
    exchange(ledger, HOME, "Water the ferns", "Watered.");
    connect("long", "call-4");
    for (let turn = 0; turn < 40; turn++) say("long", "user", `Kayak number ${turn}`);
    clear();
    expect(started("call-5")).toEqual([]);
    exchange(ledger, HOME, "Feed the cat", "Fed.");
    for (let turn = 0; turn < 40; turn++) say("long", "user", `Kayak number ${turn}`);
    expect(started("call-5")).toEqual(["Feed the cat", "Fed."]);
    expect(snapshotFor("call-5").metrics.dialogue.truncatedItems).toBe(40);
  });

  test("a task from before the Reset stays out when it ends after it", async () => {
    accept("before", "Order the kayak");
    clear();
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
    tick();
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

test("what was typed, or said on a connection without usage, is cleared by its place alone", async () => {
  say("unmetered", "user", "The surprise is a kayak.");
  exchange(ledger, HOME, "Hide the kayak", "Hidden.");
  clear();
  say("unmetered", "user", "And now the garden.");
  exchange(ledger, HOME, "Water the garden", "Watered.");
  const { hides, legs } = readCleared(ledger.database, HOME);
  expect(legs.size).toBe(0);
  const kept = ledger
    .replay(HOME, 0)
    .events.filter((event) => !hides(event) && event.type !== "SessionReady");
  expect(JSON.stringify(kept)).toContain("And now the garden.");
  expect(JSON.stringify(kept)).toContain("Watered.");
  expect(JSON.stringify(kept)).not.toContain("kayak");
});

const handOver = (providerSessionId: string) => {
  const commandId = crypto.randomUUID();
  const taskId = `task-${commandId}`;
  ledger.commitCommand(
    {
      protocolVersion: 1,
      sessionId: HOME,
      provider: "openai",
      connectionEpoch: epoch,
      eventId: `event-${commandId}`,
      commandId,
      taskId,
      source: "openai",
      ingestionPolicy: "eligible",
      createdAt: new Date().toISOString(),
      type: "TaskSteer",
      payload: { instruction: "Plan the garden", includeTranscriptTail: true },
    },
    () => [
      {
        eventId: `accepted-${commandId}`,
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskAccepted",
        taskId,
        payload: { title: "Plan the garden" },
      },
    ],
    undefined,
    {
      delegationId: crypto.randomUUID(),
      sessionId: HOME,
      taskId,
      commandId,
      providerSessionId,
      providerCallId: commandId,
    },
  );
  const { transcriptTail } = ledger.taskDispatchForCommand(commandId)!;
  ledger.database.run("DELETE FROM delegations");
  ledger.database.run("DELETE FROM task_dispatches");
  return transcriptTail!.items.map(({ text }) => text);
};

describe("work that was asked for as the call ended", () => {
  test("it gets what that call said since the Reset, whichever call is up by then", async () => {
    await interruptedCall();
    for (const up of [undefined, "call-1", "call-2"]) {
      ledger.liveCallId = () => up;
      expect(handOver("second")).toEqual(SINCE);
      // The next one can be up, and gets nothing of it.
      expect(handOver("third")).toEqual([]);
    }
  });
});

/** Says something about a topic on a connection, and what a question about it then finds. */
const quotes = (leg: string, topic: string) => {
  say(leg, "user", `The ${topic} paint is in locker lilac.`);
  ledger.contextPointers.upsertPointer({
    parentSessionId: HOME,
    kind: "episode",
    refId: leg,
    providerSessionId: leg,
    title: topic,
    summary: `The ${topic} is ready.`,
    state: "completed",
    trust: "owner_memory",
  });
  return recallVoiceTurns(
    ledger.database,
    ledger.contextPointers,
    HOME,
    `Where is the ${topic} paint?`,
  ).map(({ text }) => text);
};

describe("pointers of the session that had the Reset", () => {
  test("it does not find what it cleared, and what came later as always", async () => {
    const before = saveCall(ledger, HOME, "kayak");
    expect(await reached(before.pointerId, "kayak")).toEqual([4, "ok"]);
    clear();
    // An older daemon may have written this one from a call that the Reset interrupted.
    const late = saveCall(ledger, HOME, "paddles", { at: before.createdAt });
    const after = saveCall(ledger, HOME, "tulips");
    expect(await reached(before.pointerId, "kayak")).toEqual([0, "denied"]);
    expect(await reached(late.pointerId, "paddles")).toEqual([0, "denied"]);
    expect(await reached(after.pointerId, "tulips")).toEqual([4, "ok"]);
    clear();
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
    tick();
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
  });

  test("no quote comes from a call that had a Reset", async () => {
    await interruptedCall();
    expect(quotes("second", "lighthouse mural")).toEqual([]);
    tick();
    connect("third", "call-2");
    expect(quotes("third", "kitchen wall")).toEqual(["The kitchen wall paint is in locker lilac."]);
  });

  test.each([true, false])(
    "nor does a recap fall back to what the Brain read (last connection spoke: %p)",
    async (hasSpoken) => {
      const { threadGeneration } = ledger.operatorGeneration(HOME)!;
      const brainRead = (leg: string, text: string, generation: number) => {
        const createdAt = new Date().toISOString();
        ledger.database
          .query(`
            INSERT INTO brain_transcript_entries (voice_session_id, thread_generation, sequence,
              kind, payload, capture_role, capture_text, committed_at)
            VALUES (?, ?, 1, 'message', '{}', 'user', ?, ?)
          `)
          .run(HOME, generation, text, new Date().toISOString());
        return ledger.contextPointers.upsertPointer({
          parentSessionId: HOME,
          kind: "episode",
          refId: `recap-${leg}`,
          providerSessionId: leg,
          title: "A call",
          summary: "A recap.",
          state: "completed",
          trust: "owner_memory",
          createdAt,
          completedAt: new Date(Date.now() + 1).toISOString(),
        });
      };
      connect("other", "call-0");
      const plain = brainRead("other", "Feed the goldfish.", threadGeneration);
      startSession(ledger, "elsewhere");
      const opened = async (pointerId: string) =>
        JSON.stringify(await pointerTools(ledger, "elsewhere").peek(pointerId));
      expect(await opened(plain.pointerId)).toContain("goldfish");

      connect("first", "call-1");
      say("first", "user", "The surprise is a kayak.");
      clear();
      connect("second", "call-1");
      if (hasSpoken) say("second", "user", "Thanks for the kayak.");
      const recap = brainRead("second", "Hide the kayak.", threadGeneration + 1);
      expect(await opened(recap.pointerId)).toContain("A recap.");
      expect(await opened(recap.pointerId)).not.toContain("kayak");
    },
  );
});

const typed = (commandId: string) =>
  ({
    protocolVersion: 1,
    sessionId: HOME,
    provider: "openai",
    connectionEpoch: epoch,
    eventId: `event-${commandId}`,
    commandId,
    taskId: `task-${commandId}`,
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: new Date().toISOString(),
    type: "TaskSteer",
    payload: { instruction: "Plan the garden", includeTranscriptTail: true },
  }) as const;
const sentFor = (commandId: string) =>
  ledger.transcriptTailNow(commandId)!.items.map(({ text }) => text);
const replyId = () =>
  ledger.replay(HOME, 0).events.findLast(({ type }) => type === "AssistantTurnFinal")!.eventId;

describe("the transcript that a waiting task takes along", () => {
  test("is read with its labels as it is sent, a held one included", () => {
    connect("first", "call-1");
    say("first", "user", "What does the note say?");
    say("first", "assistant", "A marzipan submarine.");
    ledger.commitCommand(typed("asked"), undefined, undefined, undefined, undefined, {
      queued: true,
    });
    const frozen = ["What does the note say?", "A marzipan submarine."];
    expect(sentFor("asked")).toEqual(frozen);

    // Later turns are no part of it, and a verdict on one of its own reaches it.
    const reply = replyId();
    say("first", "assistant", "And a kayak.");
    recordSources(ledger.database, HOME, reply, "kept-out");
    expect(sentFor("asked")).toEqual([
      "What does the note say?",
      "(This reply is not shown here.)",
    ]);
    // The held request takes the same turns along.
    ledger.commitCommand(typed("held"), undefined, undefined, undefined, undefined, {
      queued: true,
      transcriptTailOf: "asked",
    });
    expect(sentFor("held")).toEqual(sentFor("asked"));
  });

  test("gives no reply if it was stored before its turns were kept", () => {
    connect("first", "call-1");
    say("first", "user", "What does the note say?");
    say("first", "assistant", "Ok.");
    ledger.commitCommand(typed("old"), undefined, undefined, undefined, undefined, {
      queued: true,
    });
    ledger.database.run(
      "UPDATE task_dispatches SET transcript_tail_json = json_remove(transcript_tail_json, '$.from')",
    );
    expect(sentFor("old")).toEqual(["What does the note say?", "(This reply is not shown here.)"]);
  });
});
