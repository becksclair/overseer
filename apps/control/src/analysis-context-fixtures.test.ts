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
  tools: () => ["end_voice_call"],
  desktopAccessMode: "off" as const,
  recallAvailable: true,
  video: { activeSource: "none" as const, cameraActive: false },
};
let ledger: AnalysisContextLedger;
afterEach(() => ledger.close());

test("lookups keep a miss, a failure, filtering, sending and being switched off apart", () => {
  const live = { ...base, recallAvailable: false, providerSessionId: "first" };
  ledger = new AnalysisContextLedger(() => live);
  const lookups = () => ledger.inspect(id).now!.lookups;
  ledger.capture(id);
  expect(lookups().hindsight?.latest).toBe("disabled");
  expect(ledger.inspect(id).atTurn?.unknowns).toEqual([]);

  live.recallAvailable = true;
  expect(lookups().hindsight?.latest).toBe("not_run");
  ledger.lookup(id, "hindsight", { status: "timeout" });
  ledger.lookup(id, "hindsight", { status: "failed" });
  ledger.lookup(id, "hindsight", { status: "empty" });
  ledger.lookup(id, "background_lookup", { status: "empty" });
  expect(lookups()).toMatchObject({
    hindsight: { latest: "empty", failed: 1, timeout: 1, empty: 1, found: 0 },
    background_lookup: { latest: "empty", failed: 0, empty: 1 },
  });
  // A later answer does not hide that an earlier lookup failed.
  expect(ledger.inspect(id).now?.unknowns).toEqual(["hindsight:lookup_failed"]);

  const sent = ledger.lookup(id, "hindsight", {
    status: "found",
    selected: 2,
    filtered: 3,
    bytes: 40,
    providerSessionId: "first",
  });
  ledger.capture(id);
  sent?.();
  sent?.();
  const result = ledger.inspect(id);
  expect(result.atTurn?.lookups.hindsight).toMatchObject({
    itemsFound: 5,
    itemsFiltered: 3,
    itemsSent: 0,
    itemsHeldAtAnswer: 0,
  });
  expect(result.now?.lookups.hindsight).toMatchObject({
    itemsSent: 2,
    bytesSent: 40,
    itemsHeldAtAnswer: 2,
  });
  expect(result.deliveredLater).toEqual([
    { source: "hindsight", deliveries: 2, latestAfterMs: expect.any(Number) },
  ]);
  expect(result.diffFromNow?.contextChanged).toBeTrue();
  expect(result.now?.instructionCategories).toContain("background_brief");
});

test("what a lookup found is held until compaction or a new provider session", () => {
  const live = { ...base, providerSessionId: "first" };
  ledger = new AnalysisContextLedger(() => live);
  const find = (providerSessionId: string) =>
    ledger.lookup(id, "hindsight", { status: "found", selected: 1, providerSessionId })?.();
  const held = () => {
    ledger.capture(id);
    return ledger.inspect(id).atTurn?.lookups.hindsight;
  };
  find("first");
  expect(held()).toMatchObject({ itemsSent: 1, itemsHeldAtAnswer: 1 });
  note("call.compacted", { session: id, before: 0.9, after: 0.2 });
  expect(held()).toMatchObject({ itemsSent: 1, itemsHeldAtAnswer: 0 });
  find("first");
  live.providerSessionId = "second";
  expect(held()).toMatchObject({ itemsSent: 2, itemsHeldAtAnswer: 0 });
  find("second");
  expect(held()).toMatchObject({ itemsSent: 3, itemsHeldAtAnswer: 1 });
  // Analysis runs in its own session and reports on the call it interrupted.
  Object.assign(live, { analysis: true, providerSessionId: "analysis" });
  expect(ledger.inspect(id).diffFromNow?.contextChanged).toBeFalse();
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
    () => ({ ...base, tools: () => tools, video, desktopAccessMode: mode }),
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
    contextChanged: false,
    desktopAccessChanged: false,
  });
  now += 200;
  ledger.delivered(id, "second", "TaskFailed");
  ledger.lookup(id, "hindsight", { status: "found", selected: 1 })?.();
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
    contextChanged: true,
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
        speech: { basis: "first_words", localTime: expect.any(String) },
        lookups: { hindsight: { latest: "disabled" } },
        toolsAvailable: { desktopAccessMode: "off" },
      },
      now: {
        instructionCategories: ["analysis"],
        speech: null,
      },
      diffFromNow: { contextChanged: false },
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
