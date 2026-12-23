import { afterEach, expect, test } from "bun:test";
import {
  AmbientSlots,
  type AmbientMessage,
  type AmbientOutcome,
  type AmbientSource,
  type AmbientTotals,
} from "./ambient-context.ts";
import { AnalysisContextLedger } from "./analysis-context-ledger.ts";
import { AnalysisTurnLedger } from "./analysis-turn-ledger.ts";
import { note, protectText } from "./diagnostic-note.ts";

const live = {
  personaId: "kate",
  register: "friendly",
  standby: false,
  analysis: false,
  usageRatio: 0.34,
  tools: () => ["look"],
  desktopAccessMode: "read" as const,
  recallAvailable: true,
  video: { activeSource: "none" as const, cameraActive: false },
};
const start = (role: string, analysis = false) =>
  note("turn.start", { session: "s", role, analysis });
let ledger: AnalysisContextLedger;
afterEach(() => ledger.close());

test("only ordinary responses advance the session sequence; accept canonical turn ids across swaps", () => {
  ledger = new AnalysisContextLedger(() => live);
  start("assistant");
  expect(ledger.inspect("s").available).toBeFalse();
  start("user");
  start("assistant");
  start("user");
  note("call.analysis", { session: "s" });
  start("user", true);
  start("assistant", true);
  start("assistant");
  expect(ledger.inspect("s").atTurn?.turnId).toBe("turn:s:1");
  expect(ledger.capture("s", "turn:other:2")).toBeUndefined();
  expect(ledger.capture("s", "turn:s:7")).toBe("turn:s:7");
  expect(ledger.capture("s")).toBe("turn:s:8");
  expect(ledger.inspect("s", { turnSeq: 7 }).atTurn?.turnId).toBe("turn:s:7");
  expect(ledger.inspect("s", { turnId: "turn:s:1" }).atTurn?.turnSeq).toBe(1);
  expect(ledger.inspect("s", { offsetFromLatest: 1 }).atTurn?.turnSeq).toBe(7);
  expect(ledger.inspect("s", { turnId: "turn:other:1" }).available).toBeFalse();
});

test("a delivered task arms one spoken readout without rewriting its acknowledgement", () => {
  let now = 1000;
  ledger = new AnalysisContextLedger(
    () => live,
    () => now,
  );
  start("user");
  start("assistant");
  now += 200;
  ledger.delivered("s", "task", "TaskCompleted");
  now += 50;
  start("assistant");
  start("assistant");
  expect(ledger.inspect("s").atTurn).toMatchObject({
    turnSeq: 2,
    taskResultsTiming: [{ arrivedBeforeSpeech: true, deltaFromSpeechStartMs: -50 }],
    evidenceGrounding: "observed_evidence",
  });
  expect(ledger.inspect("s", { turnSeq: 1 }).atTurn).toMatchObject({
    taskResultsTiming: [{ arrivedBeforeSpeech: false, deltaFromSpeechStartMs: 200 }],
    evidenceGrounding: "no_supporting_evidence",
  });

  ledger.delivered("s", "other", "TaskCompleted");
  note("call.analysis", { session: "s" });
  start("assistant");
  expect(ledger.inspect("s").atTurn?.turnSeq).toBe(2);
});

test("grounding distinguishes missing evidence from incomplete observation at speech start", () => {
  const state = { ...live };
  let hasFrame = false;
  ledger = new AnalysisContextLedger(() => ({
    ...state,
    video: hasFrame
      ? {
          activeSource: "camera",
          cameraActive: true,
          latestFrame: { timestampMs: Date.now() - 100, width: 640, height: 480 },
        }
      : state.video,
  }));
  ledger.capture("s");
  expect(ledger.inspect("s").atTurn?.evidenceGrounding).toBe("no_supporting_evidence");
  hasFrame = true;
  ledger.capture("s");
  expect(ledger.inspect("s").atTurn?.evidenceGrounding).toBe("observed_evidence");
  hasFrame = false;
  // Switched off is a known state. A failed lookup is not.
  state.recallAvailable = false;
  ledger.capture("s");
  expect(ledger.inspect("s").atTurn?.evidenceGrounding).toBe("no_supporting_evidence");
  ledger.lookup("s", "background_lookup", { status: "found", selected: 1 })?.();
  ledger.capture("s");
  expect(ledger.inspect("s").atTurn?.evidenceGrounding).toBe("observed_evidence");
  ledger.lookup("s", "hindsight", { status: "failed" });
  ledger.capture("s");
  expect(ledger.inspect("s").atTurn?.evidenceGrounding).toBe("partial_evidence");
});

test("omitting late results never turns unsupported speech into supported speech", () => {
  let now = 1000;
  ledger = new AnalysisContextLedger(
    () => live,
    () => now,
  );
  ledger.capture("s");
  now++;
  for (let i = 0; i < 65; i++) ledger.delivered("s", String(i), "TaskCompleted");
  const record = ledger.inspect("s").atTurn;
  expect(record?.unknowns).toContain("later_results_omitted");
  expect(record?.evidenceGrounding).toBe("unknown");
});

test("age, capacity, session isolation and teardown bound the in-memory history", () => {
  let now = 1;
  ledger = new AnalysisContextLedger(
    () => live,
    () => now,
  );
  for (let i = 0; i < 65; i++) ledger.capture("s");
  expect(ledger.inspect("s", { turnSeq: 1 }).available).toBeFalse();
  expect(ledger.inspect("s", { turnSeq: 2 }).available).toBeTrue();
  now += 1_800_001;
  expect(ledger.inspect("s").available).toBeFalse();
  expect(ledger.capture("s")).toBe("turn:s:66");
  for (let i = 0; i < 64; i++) ledger.capture(String(i));
  expect(ledger.inspect("s").available).toBeFalse();
  ledger.clearSession("1");
  expect(ledger.inspect("1").available).toBeFalse();
  expect(ledger.inspect("2").available).toBeTrue();
  ledger.close();
  ledger.capture("s");
  expect(ledger.inspect("s").available).toBeFalse();
  expect(ledger.inspect("2").available).toBeFalse();
});

test("project only metadata, detach copies, scrub protected values retroactively and prospectively", () => {
  const secret = "sk-proj-1234567890abcdefghijklmnopqrstuvwxyz";
  const protectedText = "private_field_fixture_590";
  const privateFields = {
    prompt: "SYSTEM PROMPT COPY",
    text: "private memory body",
    reasoning: "hidden reasoning",
    image: "data:image/jpeg;base64,YWJj",
    latitude: 43.650123,
  };
  const state = {
    ...live,
    ...privateFields,
    tools: () => [secret, protectedText, "safe"],
    video: {
      activeSource: "camera" as const,
      cameraActive: true,
      latestFrame: { timestampMs: 1, width: 123, height: 456, ...privateFields },
    },
  };
  ledger = new AnalysisContextLedger(() => state);
  ledger.lookup("s", "hindsight", { status: "found", selected: 1 })?.();
  for (const role of ["user", "assistant"])
    note("turn.start", { session: "s", role, ...privateFields });
  const first = ledger.inspect("s").atTurn!;
  expect(first.toolsAvailable.boundTools).toContain(protectedText);
  first.toolsAvailable.boundTools.push("mutation");
  protectText(protectedText);
  ledger.capture("s");
  for (const turnSeq of [1, 2]) {
    const result = ledger.inspect("s", { turnSeq });
    expect(result.atTurn?.lookups.hindsight?.itemsHeldAtAnswer).toBe(1);
    for (const forbidden of [...Object.values(privateFields), protectedText, secret, "mutation"])
      expect(JSON.stringify(result)).not.toContain(String(forbidden));
  }
});

test("held response context is sampled at onset and published only for a matching ordinary turn", () => {
  let now = 100;
  ledger = new AnalysisContextLedger(
    () => live,
    () => now,
  );
  start("user");
  note("turn.start", { session: "s", role: "assistant", replyId: 11, provisional: true });
  expect(ledger.inspect("s").available).toBeFalse();
  note("turn.discard", { session: "s", replyId: 11 });
  ledger.bindTurnId("s", 11, "turn:s:1");
  expect(ledger.inspect("s").available).toBeFalse();
  start("user");
  now = 200;
  note("turn.start", { session: "s", role: "assistant", replyId: 12, provisional: true });
  now = 300;
  ledger.delivered("s", "late", "done");
  now = 500;
  ledger.bindTurnId("s", 12, "turn:s:2");
  expect(ledger.inspect("s", { turnId: "turn:s:2" })).toMatchObject({
    atTurn: { taskResultsTiming: [{ arrivedBeforeSpeech: false, arrivedAtMs: 300 }] },
    diffFromNow: { newTaskResultsArrived: true },
  });
  expect(ledger.inspect("s", { turnId: "turn:s:2" }).atTurn?.capturedAtMs).toBe(200);
});

test("bindTurnId aligns context captures to canonical AnalysisTurnLedger turnIds across fast replies, silent turns, and delegated readouts", () => {
  let now = 5_000;
  const turnLedger = new AnalysisTurnLedger({ now: () => now });
  ledger = new AnalysisContextLedger(
    () => live,
    () => now,
  );
  try {
    // Turn 1: silent/unanswered user turn — AnalysisTurnLedger records turn:s:1, no assistant speech.
    const t1 = turnLedger.startTurn("s", { heardTranscript: "uh..." })!;
    expect(t1).toBe("turn:s:1");
    ledger.bindTurnId("s", 101, t1);
    expect(ledger.inspect("s", { turnId: t1 }).available).toBeFalse();

    // Turn 2: fast reply — assistant turn.start fires BEFORE finishTurn creates turn:s:2.
    now += 100;
    note("turn.start", { session: "s", role: "user", replyId: 102 });
    now += 50;
    note("turn.start", { session: "s", role: "assistant", replyId: 102 });
    now += 400;
    const t2 = turnLedger.startTurn("s", { heardTranscript: "what time is it" })!;
    expect(t2).toBe("turn:s:2");
    ledger.bindTurnId("s", 102, t2);
    expect(ledger.inspect("s", { turnId: t2 }).atTurn).toMatchObject({
      turnId: "turn:s:2",
      turnSeq: 2,
    });

    // Turn 3: delegated turn — finishTurn creates turn:s:3 BEFORE assistant ack, then follow-up readout arrives.
    now += 200;
    note("turn.start", { session: "s", role: "user", replyId: 103 });
    const t3 = turnLedger.startTurn("s", { heardTranscript: "check my mail" })!;
    expect(t3).toBe("turn:s:3");
    ledger.bindTurnId("s", 103, t3);
    now += 30;
    note("turn.start", { session: "s", role: "assistant", replyId: 103 });
    now += 250;
    ledger.delivered("s", "task-mail", "TaskCompleted");
    now += 40;
    note("turn.start", { session: "s", role: "assistant", replyId: 103 });

    // Looking up canonical turn:s:3 returns the grounded readout, while offsetFromLatest: 1 keeps the ack.
    expect(ledger.inspect("s", { turnId: t3 }).atTurn).toMatchObject({
      turnId: "turn:s:3",
      turnSeq: 3,
      taskResultsTiming: [
        { taskId: "task-mail", arrivedBeforeSpeech: true, deltaFromSpeechStartMs: -40 },
      ],
      evidenceGrounding: "observed_evidence",
    });
    expect(ledger.inspect("s", { offsetFromLatest: 1 }).atTurn).toMatchObject({
      turnId: "turn:s:3",
      turnSeq: 3,
      taskResultsTiming: [
        { taskId: "task-mail", arrivedBeforeSpeech: false, deltaFromSpeechStartMs: 250 },
      ],
      evidenceGrounding: "no_supporting_evidence",
    });

    // Retroactive rebinding when a higher canonical seq arrives after capture.
    now += 100;
    note("turn.start", { session: "s", role: "user", replyId: 109 });
    note("turn.start", { session: "s", role: "assistant", replyId: 109 });
    ledger.bindTurnId("s", 109, "turn:s:7");
    expect(ledger.inspect("s", { turnId: "turn:s:7" }).atTurn).toMatchObject({
      turnId: "turn:s:7",
      turnSeq: 7,
    });
  } finally {
    turnLedger.close();
  }
});

/** One call with real slots, whose messages reach the model only on `flush`. */
function ambientCall(options: { totals?: AmbientTotals; device?: "desktop" | "phone" } = {}) {
  let now = 1_000;
  const queue: AmbientMessage[] = [];
  const slots = new AmbientSlots({
    locale: "en",
    device: options.device ?? "phone",
    totals: options.totals,
    send: (message) => queue.push(message),
    clock: () => now,
  });
  ledger?.close();
  ledger = new AnalysisContextLedger(
    () => ({
      ...live,
      ambient: slots.snapshot(),
      bytesAvailable: Object.fromEntries(
        slots
          .states()
          .map(({ source, items }) => [source, items.map(({ text }) => text).join("\n").length]),
      ),
      complete: slots.knowledge().complete,
      expected: ["card", "recall"],
    }),
    () => now,
  );
  return {
    slots,
    wait: (ms: number) => (now += ms),
    flush() {
      for (const message of queue.splice(0)) if (message.isCurrent()) message.onSent();
    },
    update(source: AmbientSource, outcome: AmbientOutcome, texts: string[] = [], latencyMs = 5) {
      slots.update({
        source,
        outcome,
        latencyMs,
        items: texts.map((text, index) => ({ key: String(index), text })),
        trust: "untrusted",
        observedAtMs: now,
      });
    },
    speak() {
      slots.firstSpeech();
      ledger.speechStarted("s");
      start("user");
    },
    /** The sources as they stood when the latest answer started. */
    answer() {
      start("assistant");
      return ledger.inspect("s").atTurn!.ambient!.sources;
    },
  };
}

test("every outcome of a source stays apart from the others", () => {
  const { slots, update, flush, speak, answer } = ambientCall();
  update("card", "cached", ["CANARY card"]);
  update("reference", "fresh", ["CANARY note"]);
  update("rules", "fresh", ["CANARY rule"]);
  update("episodes", "fresh", ["CANARY call"]);
  update("reminders", "fresh", ["CANARY reminder"]);
  update("now", "empty");
  update("groceries", "disabled");
  update("shopping", "timeout");
  update("calendar", "unavailable");
  update("threads", "cancelled");
  flush();
  update("reference", "fresh", ["CANARY note"]);
  update("rules", "timeout");
  slots.clear("episodes");
  flush();
  update("reminders", "overflow", ["CANARY reminder", "CANARY too much"]);
  update("whatsapp", "fresh", ["CANARY message"]);
  speak();
  const sources = answer();
  const summary = Object.fromEntries(
    Object.entries(sources).map(([source, { outcome, delivery, itemsHeldAtAnswer }]) => [
      source,
      [outcome, delivery, itemsHeldAtAnswer],
    ]),
  );
  expect(summary).toEqual({
    card: ["cached", "before_speech", 1],
    reference: ["unchanged", "before_speech", 1],
    rules: ["offline", "before_speech", 1],
    episodes: ["cleared", "nothing", 0],
    reminders: ["overflow", "before_speech", 1],
    now: ["empty", "nothing", 0],
    groceries: ["disabled", "nothing", 0],
    shopping: ["timeout", "nothing", 0],
    calendar: ["unavailable", "nothing", 0],
    threads: ["cancelled", "nothing", 0],
    whatsapp: ["fresh", "late", 0],
    recall: ["not_ready", "nothing", 0],
  });
  const { unknowns, evidenceGrounding } = ledger.inspect("s").atTurn!;
  // Only what cannot be known. Empty, disabled, withdrawn and late are all known.
  expect(unknowns.toSorted()).toEqual([
    "calendar:unavailable",
    "recall:not_ready",
    "rules:offline",
    "shopping:timeout",
    "threads:cancelled",
  ]);
  expect(evidenceGrounding).toBe("partial_evidence");
  expect(JSON.stringify(ledger.inspect("s"))).not.toContain("CANARY");
});

test("a copy too old to restore after compaction is stale, not late", () => {
  const { slots, wait, flush, speak, answer } = ambientCall();
  slots.update({
    source: "recall",
    outcome: "fresh",
    items: [{ key: "a", text: "CANARY" }],
    trust: "owner_memory",
    observedAtMs: 1_000,
    freshUntilMs: 1_100,
  });
  flush();
  wait(200);
  slots.compacted();
  speak();
  expect(answer().recall).toMatchObject({
    outcome: "stale",
    delivery: "nothing",
    itemsAvailable: 1,
    itemsHeldAtAnswer: 0,
  });
  expect(ledger.inspect("s").atTurn?.unknowns).toContain("recall:stale");
});

test("two sources with opposite results are both reported, whichever came last", () => {
  for (const order of [
    ["calendar", "recall"],
    ["recall", "calendar"],
  ] as const) {
    const { update, flush, speak, answer } = ambientCall();
    for (const source of order)
      if (source === "calendar") update(source, "fresh", ["Lunch"], 40);
      else update(source, "unavailable", [], 900);
    flush();
    speak();
    expect(answer()).toMatchObject({
      calendar: { outcome: "fresh", delivery: "before_speech", latencyMs: 40 },
      recall: { outcome: "unavailable", delivery: "nothing", latencyMs: 900 },
    });
  }
});

test("a turn keeps what she had, whatever arrives later", () => {
  const { slots, update, flush, speak, answer, wait } = ambientCall();
  update("groceries", "fresh", ["Milk"]);
  flush();
  wait(100);
  speak();
  wait(100);
  update("calendar", "fresh", ["Lunch at 14:00"], 200);
  flush();
  wait(100);
  update("groceries", "fresh", ["Milk", "Eggs"]);
  wait(100);
  answer();
  const recorded = () => ledger.inspect("s", { turnSeq: 1, compareWithNow: false }).atTurn;
  const first = structuredClone(recorded()!);
  expect(first).toMatchObject({
    speech: { startedAtMs: 1_100, basis: "voice" },
    capturedAtMs: 1_400,
    ambient: {
      firstSpeechMs: 100,
      sources: {
        groceries: {
          delivery: "late",
          itemsAvailable: 2,
          bytesAvailable: 9,
          itemsHeldAtSpeech: 1,
          itemsHeldAtAnswer: 1,
        },
        calendar: {
          outcome: "fresh",
          outcomeAtSpeech: "not_ready",
          delivery: "during_turn",
          itemsHeldAtSpeech: 0,
          itemsHeldAtAnswer: 1,
          sentMs: 200,
          latencyMs: 200,
          sentBeforeFirstSpeech: false,
        },
      },
    },
  });

  wait(100);
  flush();
  expect(ledger.inspect("s", { turnSeq: 1 }).deliveredLater).toMatchObject([
    { source: "groceries", deliveries: 1 },
  ]);
  speak();
  expect(answer()).toMatchObject({
    groceries: { delivery: "before_speech", itemsHeldAtSpeech: 2, deliveries: 2 },
    calendar: { delivery: "before_speech" },
  });
  slots.clear("groceries");
  slots.compacted();
  flush();
  expect(recorded()).toEqual(first);
});

test("repeated, shared and superseded context is counted per source and for the call", () => {
  const { slots, update, flush, speak, answer } = ambientCall();
  update("groceries", "fresh", ["Milk"]);
  update("groceries", "fresh", ["Oat milk"]);
  flush();
  update("shopping", "fresh", ["Oat milk"]);
  flush();
  slots.compacted();
  flush();
  speak();
  const { groceries, shopping } = answer();
  expect(groceries).toMatchObject({
    path: "compaction",
    deliveries: 2,
    itemsRepeated: 1,
    bytesRepeated: 8,
    superseded: 1,
  });
  expect(shopping).toMatchObject({ delivery: "before_speech", itemsShared: 2 });
  expect(shopping).not.toHaveProperty("bytesSent");
  expect(ledger.inspect("s").atTurn?.ambient?.sent).toEqual({
    bytes: groceries!.bytesSent!,
    bytesRepeated: 8,
    itemsRepeated: 1,
    superseded: 1,
  });
});

test("the first turn uses the detected voice even when only its words were seen here", () => {
  const { slots, update, flush, answer, wait } = ambientCall();
  update("card", "cached", ["Hikes"]);
  flush();
  slots.firstSpeech();
  wait(50);
  update("calendar", "fresh", ["Lunch"]);
  flush();
  start("user");
  expect(answer()).toMatchObject({
    card: { delivery: "before_speech", itemsHeldAtSpeech: 1 },
    calendar: { delivery: "during_turn", itemsHeldAtSpeech: 0 },
  });
});

test("noise before the caller speaks does not count as the start of the turn", () => {
  const { update, flush, answer, wait } = ambientCall();
  ledger.speechStarted("s");
  wait(5_000);
  update("calendar", "fresh", ["Lunch"]);
  flush();
  wait(10);
  ledger.speechStarted("s");
  start("user");
  expect(answer().calendar?.delivery).toBe("before_speech");
  expect(ledger.inspect("s").atTurn?.speech).toEqual({ startedAtMs: 6_010, basis: "voice" });
});

test("a readout nobody asked for has no start of speech", () => {
  const { update, flush, speak, answer } = ambientCall();
  speak();
  answer();
  update("calendar", "fresh", ["Lunch"]);
  flush();
  ledger.delivered("s", "task", "TaskCompleted");
  expect(answer().calendar).toMatchObject({ delivery: "before_answer", itemsHeldAtAnswer: 1 });
  expect(answer().calendar).not.toHaveProperty("itemsHeldAtSpeech");
  expect(ledger.inspect("s").atTurn?.speech).toBeNull();
});

test("counts of what differs decide late, and times place the turn within the call", () => {
  const { slots, update, flush, wait } = ambientCall();
  update("calendar", "fresh", ["Lunch at 14:00"]);
  flush();
  let differs = { itemsUnsent: 1, itemsOutdated: 1, lastReadyMs: 60, partlySent: true };
  ledger.close();
  ledger = new AnalysisContextLedger(
    () => ({
      ...live,
      ambient: {
        ...slots.snapshot(),
        startedAtMs: 1_000,
        sources: { calendar: { ...slots.snapshot().sources.calendar!, ...differs } },
      },
    }),
    () => wait(0),
  );
  wait(100);
  start("user");
  wait(100);
  start("assistant");
  expect(ledger.inspect("s").atTurn).toMatchObject({
    evidenceGrounding: "partial_evidence",
    ambient: {
      speechMs: 100,
      answerMs: 200,
      sources: { calendar: { delivery: "late", ...differs } },
    },
  });
  differs = { ...differs, itemsUnsent: 0, itemsOutdated: 0, partlySent: false };
  wait(50);
  slots.clear("calendar");
  flush();
  expect(ledger.inspect("s")).toMatchObject({
    now: { ambient: { sources: { calendar: { delivery: "nothing" } } } },
    deliveredLater: [{ source: "calendar", deliveries: 1, latestAfterMs: 50 }],
  });
});

test("only known fields leave the slots", () => {
  const { slots } = ambientCall();
  const snapshot = () => ({
    ...slots.snapshot(),
    sources: {
      card: { ...slots.snapshot().sources.card!, title: "CANARY title", itemsDelivered: 1 },
    },
    note: "CANARY note",
  });
  slots.started(new Map([["card", [{ key: "CANARY key", text: "CANARY text" }]]]));
  ledger.close();
  ledger = new AnalysisContextLedger(() => ({ ...live, ambient: snapshot() }));
  ledger.capture("s");
  const result = ledger.inspect("s");
  expect(result.atTurn?.ambient?.sources.card?.itemsHeldAtAnswer).toBe(1);
  expect(JSON.stringify(result)).not.toContain("CANARY");
});

test("the card before the first word is counted once per spoken call and per device", () => {
  const totals: AmbientTotals = {};
  const early = ambientCall({ totals, device: "desktop" });
  early.update("card", "cached", ["Photographs birds"]);
  early.flush();
  early.speak();
  early.answer();
  // Analysis and the return from it keep the same slots.
  early.slots.hold();
  early.slots.started(new Map(early.slots.states().map(({ source, items }) => [source, items])));
  early.speak();
  early.answer();
  expect(ledger.inspect("s").atTurn?.ambient).toMatchObject({
    device: "desktop",
    sinceDaemonStart: { desktop: { spokenCalls: 1, cardBeforeFirstSpeech: 1 } },
  });

  const late = ambientCall({ totals });
  late.update("card", "cached", ["Photographs birds"]);
  late.speak();
  late.answer();
  late.flush();
  expect(ledger.inspect("s")).toMatchObject({
    atTurn: {
      ambient: {
        sources: { card: { outcome: "cached", delivery: "late", itemsHeldAtAnswer: 0 } },
        sinceDaemonStart: {
          desktop: { spokenCalls: 1, cardBeforeFirstSpeech: 1 },
          phone: { spokenCalls: 1, cardBeforeFirstSpeech: 0 },
        },
      },
    },
    now: { ambient: { sources: { card: { path: "late", sentBeforeFirstSpeech: false } } } },
    deliveredLater: [{ source: "card", deliveries: 1 }],
  });
});
