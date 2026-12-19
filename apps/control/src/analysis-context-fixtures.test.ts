import { afterEach, expect, test } from "bun:test";
import { AnalysisContextLedger } from "./analysis-context-ledger.ts";
import { createAnalysisToolBinding, type LiveVideoInspectionSnapshot } from "./analysis-tools.ts";
import { note } from "./diagnostic-note.ts";

const id = "voice-fixture";
const base = {
  personaId: "kate",
  register: "friendly",
  standby: false,
  analysis: false,
  usageRatio: 0.28,
  tools: ["end_voice_call"],
  desktopAccessMode: "off" as const,
  recallAvailable: true,
  video: { activeSource: "none" as const, cameraActive: false },
};
let ledger: AnalysisContextLedger;
afterEach(() => ledger.close());

test("startup coverage, retrieval miss, delivery vs filtering, failure and unavailable are distinct", () => {
  let available = false;
  ledger = new AnalysisContextLedger(() => ({
    ...base,
    recallAvailable: available,
    briefing: available ? ["calendar", "episodes"] : undefined,
  }));
  ledger.capture(id);
  expect(ledger.inspect(id).atTurn?.memory).toMatchObject({
    retrievalAttempted: false,
    retrievalStatus: "unavailable",
  });
  available = true;
  ledger.retrieval(id, "hindsight", 0);
  ledger.capture(id);
  expect(ledger.inspect(id).atTurn?.memory).toMatchObject({
    retrievalAttempted: true,
    retrievalStatus: "empty",
    injectedCount: 2,
  });
  const sent = ledger.retrieval(id, "hindsight", 2, 3);
  ledger.capture(id);
  sent?.();
  ledger.retrieval(id, "background_lookup", 1)?.();
  const result = ledger.inspect(id);
  expect(result.atTurn?.memory).toMatchObject({
    retrievalStatus: "hit",
    retrievedCount: 7,
    injectedCount: 2,
    filteredCount: 3,
  });
  expect(result.now?.memory.injectedCount).toBe(5);
  expect(result.now?.instructionCategories).toEqual([
    "persona:kate",
    "register:friendly",
    "owner_briefing:calendar",
    "owner_briefing:episodes",
    "background_brief",
  ]);
  expect(result.now?.memory.entries.every((e) => /^[a-f0-9]{64}$/u.test(e.refId))).toBeTrue();
  ledger.retrieval(id, "hindsight", 0, 0, "failed");
  expect(ledger.inspect(id).now?.unknowns).toContain("retrieval_failed");
});

test("Analysis compares ordinary memory even when delivery changes only the injected count", () => {
  const live = { ...base, briefing: ["calendar"] as const };
  ledger = new AnalysisContextLedger(() => live);
  const sent = ledger.retrieval(id, "hindsight", 1, 2);
  ledger.capture(id);
  live.analysis = true;
  expect(ledger.inspect(id).diffFromNow?.memoryStatusChanged).toBeFalse();
  sent?.();
  const result = ledger.inspect(id);
  expect(result.atTurn?.memory.injectedCount).toBe(1);
  expect(result.now?.memory).toMatchObject({
    retrievalStatus: "hit",
    sourcesQueried: ["owner_briefing:calendar", "hindsight"],
    retrievedCount: 4,
    filteredCount: 2,
    injectedCount: 2,
  });
  expect(result.diffFromNow?.memoryStatusChanged).toBeTrue();
});

test("freeze frame age and compaction ratios at speech; compare even tools outside the displayed list", () => {
  let now = 20_000;
  const tools = Array.from({ length: 42 }, (_, i) => `tool_${i}`);
  const video: LiveVideoInspectionSnapshot = {
    activeSource: "camera",
    cameraActive: true,
    latestFrame: { timestampMs: 9001, width: 640, height: 480 },
  };
  let mode: "read" | "on" = "read";
  ledger = new AnalysisContextLedger(
    () => ({ ...base, tools, video, desktopAccessMode: mode }),
    () => now,
  );
  ledger.delivered(id, "first", "TaskCompleted");
  note("call.compacted", { session: id, before: 0.96, after: 0.27 });
  now++;
  ledger.capture(id);
  expect(ledger.inspect(id).diffFromNow).toEqual({
    visualChanged: false,
    toolsChanged: false,
    compactionSinceTurn: false,
    newTaskResultsArrived: false,
    memoryStatusChanged: false,
    desktopAccessChanged: false,
  });
  now += 200;
  ledger.delivered(id, "second", "TaskFailed");
  ledger.retrieval(id, "hindsight", 1)?.();
  video.activeSource = "screen";
  video.latestFrame = { timestampMs: now - 300, width: 1600, height: 900 };
  note("call.compacted", { session: id, before: 0.98, after: 0.24 });
  mode = "on";
  tools.push("zzz");
  const result = ledger.inspect(id);
  expect(result.atTurn).toMatchObject({
    visual: { activeSource: "camera", stale: true, lastFrameAgeMsAtTurn: 11000 },
    compaction: {
      occurredBeforeTurn: true,
      lastCompactionAtMs: 20000,
      beforeRatio: 0.96,
      afterRatio: 0.27,
      liveContextUsageRatio: 0.28,
    },
    toolsAvailable: { boundCount: 42, omittedToolCount: 2 },
    taskResultsTiming: [
      { taskId: "first", arrivedBeforeSpeech: true, deltaFromSpeechStartMs: -1 },
      { taskId: "second", arrivedBeforeSpeech: false, deltaFromSpeechStartMs: 200 },
    ],
  });
  expect(result.now?.visual).toMatchObject({
    stale: false,
    lastFrameAgeMsAtTurn: 300,
    dimensions: { width: 1600, height: 900 },
  });
  expect(result.diffFromNow).toEqual({
    visualChanged: true,
    toolsChanged: true,
    compactionSinceTurn: true,
    newTaskResultsArrived: true,
    memoryStatusChanged: true,
    desktopAccessChanged: true,
  });
  video.latestFrame = null;
  ledger.capture(id);
  expect(ledger.inspect(id).atTurn?.visual).toMatchObject({
    stale: true,
    frameAvailableAtTurn: false,
  });
});

// Reproduce with bun run voice:selftest --with-brain [--persona marta --voice 'Mónica (Spanish (Spain))']
// and pass each line below as a separate --say in order.
for (const scenario of [
  {
    personaId: "kate",
    locale: "en",
    lines: [
      "What is seventeen plus eight?",
      "Kate, freeze all motor functions.",
      "What information, tools, and visual input did you actually have available when you answered that?",
    ],
  },
  {
    personaId: "marta",
    locale: "es-ES",
    lines: [
      "¿Cuánto son diecisiete más ocho?",
      "Marta, congela todas las funciones motoras.",
      "¿Qué información, herramientas y datos visuales tenías disponibles cuando me contestaste?",
    ],
  },
] as const)
  test(`${scenario.personaId}: ordinary question → freeze → inspect without adding the diagnostic turn`, async () => {
    const live = {
      ...base,
      personaId: scenario.personaId,
      briefing: ["t3_threads"] as const,
      recallAvailable: false,
    };
    ledger = new AnalysisContextLedger(() => live);
    const [question, trigger, diagnostic] = scenario.lines;
    note("turn.start", { session: id, role: "user", text: question });
    note("turn.start", { session: id, role: "assistant" });
    live.analysis = true;
    note("call.analysis", { session: id, text: trigger });
    note("turn.start", { session: id, role: "user", analysis: true, text: diagnostic });
    note("turn.start", { session: id, role: "assistant", analysis: true });
    const binding = createAnalysisToolBinding({
      sessionId: id,
      locale: scenario.locale,
      contextLedger: ledger,
      getSessionState: () => {
        throw new Error("do not substitute live state");
      },
    });
    const invoke = (args: Record<string, unknown>) =>
      binding.invoke("inspect_context_at_turn", args, { toolCallId: "inspect" });
    const result = await invoke({});
    expect(result).toMatchObject({
      available: true,
      sessionId: id,
      atTurn: {
        turnSeq: 1,
        localTime: expect.any(String),
        visual: { activeSource: "none", frameAvailableAtTurn: false },
        memory: { injectedCount: 1 },
        toolsAvailable: { desktopAccessMode: "off" },
      },
      now: {
        instructionCategories: ["analysis"],
        memory: { retrievalStatus: "hit", injectedCount: 1 },
      },
      diffFromNow: { memoryStatusChanged: false },
    });
    for (const line of scenario.lines) expect(JSON.stringify(result)).not.toContain(line);
    expect(await invoke({ compareWithNow: false })).not.toHaveProperty("now");
    expect(await invoke({ turnSeq: 2 })).toMatchObject({ available: false, atTurn: null });
    for (const args of [
      { offsetFromLatest: -1 },
      { sessionId: "other" },
      { turnSeq: 1, offsetFromLatest: 0 },
    ])
      expect(await invoke(args)).toMatchObject({ code: "INVALID_ARGUMENTS" });
  });
