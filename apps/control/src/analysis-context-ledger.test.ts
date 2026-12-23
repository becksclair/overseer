import { afterEach, expect, test } from "bun:test";
import { AmbientSlots, type AmbientMessage, type AmbientTotals } from "./ambient-context.ts";
import { AnalysisContextLedger } from "./analysis-context-ledger.ts";
import { AnalysisTurnLedger } from "./analysis-turn-ledger.ts";
import { note, protectText } from "./diagnostic-note.ts";

const live = {
  personaId: "kate",
  register: "friendly",
  standby: false,
  analysis: false,
  usageRatio: 0.34,
  tools: ["look"],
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
  state.recallAvailable = false;
  ledger.capture("s");
  expect(ledger.inspect("s").atTurn?.evidenceGrounding).toBe("unknown");
  ledger.retrieval("s", "background_lookup", 1)?.();
  ledger.capture("s");
  expect(ledger.inspect("s").atTurn?.evidenceGrounding).toBe("partial_evidence");
  state.recallAvailable = true;
  ledger.capture("s");
  expect(ledger.inspect("s").atTurn?.evidenceGrounding).toBe("observed_evidence");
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
    tools: [secret, protectedText, "safe"],
    video: {
      activeSource: "camera" as const,
      cameraActive: true,
      latestFrame: { timestampMs: 1, width: 123, height: 456, ...privateFields },
    },
  };
  ledger = new AnalysisContextLedger(() => state);
  ledger.retrieval("s", "hindsight", 1)?.();
  for (const role of ["user", "assistant"])
    note("turn.start", { session: "s", role, ...privateFields });
  const first = ledger.inspect("s").atTurn!;
  expect(first.toolsAvailable.boundTools).toContain(protectedText);
  first.toolsAvailable.boundTools.push("mutation");
  protectText(protectedText);
  ledger.capture("s");
  for (const turnSeq of [1, 2]) {
    const result = ledger.inspect("s", { turnSeq });
    expect(result.atTurn?.memory.injectedCount).toBe(1);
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

test("Analysis freezes delivery before first speech and counts each spoken call once", () => {
  const totals: AmbientTotals = {};
  const queue: AmbientMessage[] = [];
  const begin = () =>
    new AmbientSlots({
      locale: "en",
      device: "phone",
      totals,
      send: (message) => queue.push(message),
    });
  const card = {
    source: "card",
    outcome: "cached",
    items: [{ key: "fact", text: "Photographs birds" }],
    trust: "owner_memory",
    observedAtMs: 0,
  } as const;
  const slots = begin();
  ledger = new AnalysisContextLedger(() => ({ ...live, ambient: slots.snapshot() }));
  slots.update(card);
  slots.firstSpeech();
  ledger.capture("s");
  queue.shift()!.onSent();
  slots.firstSpeech();
  ledger.capture("s");
  const earlier = ledger.inspect("s", { turnSeq: 1 }).atTurn?.ambient;
  expect(earlier?.sources.card).toMatchObject({
    outcome: "cached",
    itemsAvailable: 1,
    itemsDelivered: 0,
    sentBeforeFirstSpeech: false,
  });
  expect(earlier?.sources.card?.path).toBeUndefined();
  expect(ledger.inspect("s").atTurn?.ambient?.sources.card).toMatchObject({
    path: "late",
    itemsDelivered: 1,
    sentBeforeFirstSpeech: false,
  });
  const next = begin();
  next.started(new Map([["card", card.items]]));
  next.firstSpeech();
  expect(next.snapshot().sinceDaemonStart).toEqual({
    phone: { spokenCalls: 2, cardBeforeFirstSpeech: 1 },
  });
  expect(JSON.stringify(ledger.inspect("s"))).not.toContain("Photographs");
  expect(earlier?.sinceDaemonStart).toEqual({
    phone: { spokenCalls: 1, cardBeforeFirstSpeech: 0 },
  });
});
