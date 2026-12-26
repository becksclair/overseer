import { afterEach, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { type OperatorToolBinding, desktopObservation } from "@overseer/operator-contract";
import {
  SessionFlightRecorder,
  categorizeFlightEvent,
  type FlightRecorderCategory,
  type FlightRecorderOptions,
} from "./analysis-flight-recorder.ts";
import { CAMERA_LOG_HEADER } from "./camera-sessions.ts";
import { diagnosticsOn, note, protectText, withDiagnosticScope } from "./diagnostic-note.ts";
import { noteBrain, notedJudgeFetch } from "./diagnostic-sources.ts";
import { withToolDiagnostics } from "./diagnostic-tools.ts";

ownClock();

const cleanups: (() => unknown)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
  expect(diagnosticsOn()).toBe(false);
});

function createRecorder(options: FlightRecorderOptions = {}) {
  const recorder = new SessionFlightRecorder({ environment: {}, ...options });
  cleanups.push(() => recorder.close());
  return recorder;
}

test("subscribes to diagnostics without an on-disk log and detaches on close", () => {
  expect(diagnosticsOn()).toBe(false);
  const recorder = createRecorder();
  expect(diagnosticsOn()).toBe(true);
  note("told", { session: "voice", content: "hello" });
  withDiagnosticScope({ session: "voice", task: "command", step: "step" }, () =>
    note("route.selected", { route: "brain" }),
  );
  const result = recorder.query("voice");
  expect(result.events).toHaveLength(2);
  expect(result.events[0]).toMatchObject({
    seq: 0,
    type: "told",
    category: "gateway",
    session: "voice",
    fields: { content: "hello" },
  });
  expect(result.events[0]!.at).toBe(new Date(result.events[0]!.timestampMs).toISOString());
  expect(result.events[1]).toMatchObject({
    type: "route.selected",
    category: "gateway",
    session: "voice",
    task: "command",
    step: "step",
    fields: { route: "brain" },
  });
  recorder.close();
  expect(diagnosticsOn()).toBe(false);
});

test.each([
  ["judge", "judge"],
  ["judge.answer", "judge"],
  ["tool", "tool"],
  ["tool.start", "tool"],
  ["tools.bound", "tool"],
  ["voice_call.tool", "tool"],
  ["phone_call.tool", "tool"],
  ["desktop.click", "desktop"],
  ["DESKTOP_EXPIRED", "desktop"],
  ["computer_use.state", "desktop"],
  ["computer_use.closed", "desktop"],
  ["computer_use.speech", "desktop"],
  ["computer_use.finished", "desktop"],
  ["computer_use.stopped", "desktop"],
  ["computer_use.run", "desktop"],
  ["brain.run_start", "brain"],
  ["report.withheld", "brain"],
  ["report.allowed", "brain"],
  ["proposal.rejected", "brain"],
  ["proposal.corrected", "brain"],
  ["told", "gateway"],
  ["register", "gateway"],
  ["turn", "gateway"],
  ["speech", "gateway"],
  ["request", "gateway"],
  ["request.failed", "gateway"],
  ["analysis.trigger", "gateway"],
  ["analysis.query", "gateway"],
  ["call.standby", "gateway"],
  ["turn.start", "gateway"],
  ["route.selected", "gateway"],
  ["live.event", "gateway"],
  ["voice.delta", "gateway"],
  ["compacted", "gateway"],
  ["log.error", "other"],
] as [string, FlightRecorderCategory][])("categorizes %s as %s", (type, category) => {
  expect(categorizeFlightEvent(type)).toBe(category);
});

test("desktop category queries return the computer_use events desktop access records", () => {
  const recorder = createRecorder();
  note("computer_use.state", { session: "voice", enabled: true, available: true });
  note("computer_use.run", { session: "voice", task: "cu", mode: "on" });
  note("brain.run_start", { session: "voice" });
  const desktop = recorder.query("voice", { category: "desktop" });
  expect(desktop.events.map((event) => event.type)).toEqual([
    "computer_use.state",
    "computer_use.run",
  ]);
  expect(desktop.events.map((event) => event.category)).toEqual(["desktop", "desktop"]);
});

test("records judge, brain, tool and desktop events with structured payloads", async () => {
  const recorder = createRecorder();
  const send = notedJudgeFetch((async () =>
    Response.json({ answers: [{ choice: "casual", confidence: 0.8 }] })) as never);
  await withDiagnosticScope({ session: "voice", task: "command" }, async () => {
    const response = await send("https://example.test", {
      method: "POST",
      body: JSON.stringify({
        input: [{ content: "hi" }],
        questions: [{ name: "register" }],
      }),
    });
    await response.json();
    await Bun.sleep(0);
  });
  noteBrain({
    type: "brain.action",
    threadId: "voice/1",
    commandId: "command",
    kind: "prompt",
  });
  note("brain.run_end", { session: "voice", task: "command", outcome: "answered" });

  const task = { sessionId: "voice", commandId: "command", taskId: "task" };
  const binding: OperatorToolBinding = {
    tools: [],
    desktop: {
      isCurrent: () => true,
      beforeSend: async () => true,
      canReport: () => false,
      onRejected: () => {},
    },
    invoke: async () =>
      desktopObservation({ data: { kind: "action", value: 1 }, isCurrent: () => true }),
  };
  const tools = withToolDiagnostics(binding, task);
  tools.desktop!.canReport!("observed");
  tools.desktop!.onCorrected!("raw_arguments", [{ tool: "desktop_click", arguments: ["x"] }]);
  tools.desktop!.onRejected!("authority");
  await tools.invoke("desktop_read", { observation: "o" }, { toolCallId: "step" });
  note("desktop.click", { session: "voice", target: "button" });
  note("DESKTOP_EXPIRED", { session: "voice", reason: "closed" });

  const events = recorder.query("voice").events;
  const byType = (type: string) => events.filter((event) => event.type === type);
  expect(byType("judge")[0]).toMatchObject({
    category: "judge",
    task: "command",
    fields: {
      questions: ["register"],
      input: [{ content: "hi" }],
      status: 200,
      answer: { answers: [{ choice: "casual", confidence: 0.8 }] },
      latencyMs: expect.any(Number),
    },
  });
  expect(byType("brain.action")[0]).toMatchObject({
    category: "brain",
    session: "voice",
    task: "command",
    fields: { kind: "prompt" },
  });
  expect(byType("brain.run_end")[0]).toMatchObject({
    category: "brain",
    fields: { outcome: "answered" },
  });
  expect(byType("tools.bound")[0]).toMatchObject({
    category: "tool",
    task: "command",
    fields: { taskId: "task", tools: [] },
  });
  expect(byType("tool.start")[0]).toMatchObject({
    category: "tool",
    task: "command",
    step: "step",
    fields: { name: "desktop_read", args: { observation: "o" } },
  });
  expect(byType("tool")[0]).toMatchObject({
    category: "tool",
    step: "step",
    fields: { name: "desktop_read", outcome: "action", result: { value: 1 } },
  });
  expect(byType("report.withheld")[0]).toMatchObject({
    category: "brain",
    fields: { claim: "observed" },
  });
  expect(byType("proposal.corrected")[0]).toMatchObject({
    category: "brain",
    fields: { stage: "raw_arguments", wrong: [{ tool: "desktop_click", arguments: ["x"] }] },
  });
  expect(byType("proposal.rejected")[0]).toMatchObject({
    category: "brain",
    fields: { stage: "authority" },
  });
  expect(byType("desktop.click")[0]).toMatchObject({
    category: "desktop",
    fields: { target: "button" },
  });
  expect(byType("DESKTOP_EXPIRED")[0]).toMatchObject({
    category: "desktop",
    fields: { reason: "closed" },
  });
});

test("tool fields keep typed text as lengths only even for raw callers", () => {
  const recorder = createRecorder();
  note("tool.start", {
    session: "voice",
    name: "desktop_type_text",
    args: { observation: "o", text: "secret typed" },
  });
  note("tool", {
    session: "voice",
    name: "desktop_set_value",
    args: { value: "raw value" },
    outcome: "action",
  });
  const events = recorder.query("voice", { category: "tool" }).events;
  expect(events[0]!.fields).toMatchObject({
    name: "desktop_type_text",
    args: { observation: "o", text: { characters: "secret typed".length } },
  });
  expect(events[1]!.fields).toMatchObject({
    args: { value: { characters: "raw value".length } },
  });
});

test("correlates a task with its session and skips events with no session", () => {
  const recorder = createRecorder();
  note("told", { session: "voice", task: "command", content: "hi" });
  note("tool", { task: "command", name: "read", args: {} });
  note("told", { task: "unknown-task", content: "dropped" });
  noteBrain({ type: "brain.action", threadId: "routine:weather/1" });
  const events = recorder.query("voice").events;
  expect(events).toHaveLength(2);
  expect(events[1]).toMatchObject({ type: "tool", task: "command", session: "voice" });
  expect(recorder.activeSessionCount()).toBe(1);
});

test("keeps at most 500 task mappings", () => {
  const recorder = createRecorder({ maxSessions: 1000 });
  for (let index = 0; index <= 500; index++)
    note("told", { session: `s${index}`, task: `t${index}`, index });
  note("told", { task: "t0", content: "should not correlate" });
  note("told", { task: "t500", content: "still correlates" });
  expect(recorder.query("s0").events).toHaveLength(1);
  expect(recorder.query("s500").events.map((event) => event.fields.content)).toEqual([
    undefined,
    "still correlates",
  ]);
});

test("evicts by per-session count and age", () => {
  let now = 1_000_000;
  const recorder = createRecorder({
    now: () => now,
    maxEventsPerSession: 3,
    maxAgeMs: 10_000,
  });
  for (let index = 0; index < 5; index++) {
    now += 100;
    note("told", { session: "voice", index });
  }
  let result = recorder.query("voice");
  expect(result).toMatchObject({
    sessionId: "voice",
    totalRecorded: 5,
    retained: 3,
    evicted: 2,
  });
  expect(result.events.map((event) => event.fields.index)).toEqual([2, 3, 4]);

  now += 10_001;
  note("told", { session: "voice", index: 5 });
  result = recorder.query("voice");
  expect(result).toMatchObject({
    totalRecorded: 6,
    retained: 1,
    evicted: 5,
  });
  expect(result.events[0]!.fields.index).toBe(5);
});

test("query prunes expired events at the inclusive age boundary", () => {
  let now = 1_000_000;
  const recorder = createRecorder({ now: () => now, maxAgeMs: 10_000 });
  note("told", { session: "voice", index: 0 });
  now += 10_000;
  note("told", { session: "voice", index: 1 });
  expect(recorder.query("voice").events.map((event) => event.fields.index)).toEqual([0, 1]);
  now += 1;
  const result = recorder.query("voice");
  expect(result.events.map((event) => event.fields.index)).toEqual([1]);
  expect(result).toMatchObject({ totalRecorded: 2, retained: 1, evicted: 1 });
});

test("caps sessions at maxSessions, evicting the least recently updated", () => {
  const recorder = createRecorder({ maxSessions: 2 });
  note("told", { session: "a", index: 1 });
  note("told", { session: "b", index: 2 });
  note("told", { session: "a", index: 3 });
  note("told", { session: "c", index: 4 });
  expect(recorder.activeSessionCount()).toBe(2);
  expect(recorder.query("a").events.map((event) => event.fields.index)).toEqual([1, 3]);
  expect(recorder.query("b").retained).toBe(0);
  expect(recorder.query("c").retained).toBe(1);
});

test("filters queries by category, sinceSeconds and newest limit in order", () => {
  let now = 1_000_000;
  const recorder = createRecorder({ now: () => now, maxAgeMs: 60_000 });
  const types = ["told", "tool", "judge", "desktop.click", "call.standby"];
  types.forEach((type, index) => {
    now += 1000;
    note(type, { session: "voice", index });
  });
  expect(
    recorder.query("voice", { category: "gateway" }).events.map((event) => event.type),
  ).toEqual(["told", "call.standby"]);
  const limited = recorder.query("voice", { limit: 2 });
  expect(limited.events.map((event) => event.fields.index)).toEqual([3, 4]);
  expect(limited.events[0]!.seq).toBeLessThan(limited.events[1]!.seq);
  expect(limited.retained).toBe(5);
  expect(
    recorder.query("voice", { sinceSeconds: 2 }).events.map((event) => event.fields.index),
  ).toEqual([2, 3, 4]);
  expect(recorder.query("voice", { category: "all" }).events).toHaveLength(5);
  expect(recorder.query("voice", { limit: 0 }).events).toEqual([]);
});

test("caps query limit at 300 events", () => {
  const recorder = createRecorder({ maxEventsPerSession: 400 });
  for (let index = 0; index < 350; index++) note("told", { session: "voice", index });
  const result = recorder.query("voice", { limit: 1000 });
  expect(result.events).toHaveLength(300);
  expect(result.events[0]!.fields.index).toBe(50);
  expect(result.events.at(-1)!.fields.index).toBe(349);
});

test("scrubs env secrets, credential shapes, data and camera logs", () => {
  const envSecret = "env-secret-value-123456";
  const recorder = createRecorder({
    environment: { OPENAI_API_KEY: envSecret, PATH: "/usr/bin" },
  });
  const scene = [CAMERA_LOG_HEADER, `2 s ago: ${JSON.stringify("Private letter")}`].join("\n");
  note("told", {
    session: "voice",
    env: `key ${envSecret} and sk-proj-${"a1".repeat(12)}`,
    bearer: `Authorization Bearer ${"t".repeat(20)}`,
    jwt: `eyJ${"a".repeat(20)}.${"b".repeat(20)}.${"c".repeat(20)}`,
    image: `data:image/png;base64,${"A".repeat(5000)}`,
    bytes: "QUJD".repeat(2000),
    error: `Bad request: ${scene}\nTrailing`,
  });
  const event = recorder.query("voice").events[0]!;
  const json = JSON.stringify(event);
  expect(json).not.toContain(envSecret);
  expect(json).not.toContain("t".repeat(20));
  expect(json).not.toMatch(/sk-proj|eyJ|AAAA|QUJD|Private letter/u);
  expect(json).toContain("Trailing");
  expect(json).toContain("[omitted camera log]");
});

test("protectText scrubs old and future events recursively", () => {
  const recorder = createRecorder();
  const secret = "hunter22 passphrase";
  note("told", {
    session: "voice",
    content: `I typed ${secret}.`,
    nested: { list: [`again ${secret}`] },
  });
  expect(JSON.stringify(recorder.query("voice").events)).toContain(secret);
  protectText(secret);
  expect(recorder.query("voice").events[0]!.fields).toEqual({
    content: "I typed [redacted].",
    nested: { list: ["again [redacted]"] },
  });
  note("told", { session: "voice", content: `future ${secret}` });
  expect(recorder.query("voice").events[1]!.fields).toEqual({ content: "future [redacted]" });
  note("told", { session: "voice", content: "abc" });
  protectText("abc");
  expect(recorder.query("voice").events[2]!.fields).toEqual({ content: "abc" });
});

test("clearSession drops its ring and task mappings; close wipes everything", () => {
  const recorder = createRecorder();
  note("told", { session: "voice", task: "command", content: "one" });
  note("told", { session: "other", content: "two" });
  expect(recorder.activeSessionCount()).toBe(2);
  recorder.clearSession("voice");
  expect(recorder.activeSessionCount()).toBe(1);
  expect(recorder.query("voice")).toEqual({
    sessionId: "voice",
    totalRecorded: 0,
    retained: 0,
    evicted: 0,
    events: [],
  });
  note("tool", { task: "command", name: "read", args: {} });
  expect(recorder.query("voice").retained).toBe(0);
  expect(recorder.activeSessionCount()).toBe(1);
  recorder.close();
  expect(diagnosticsOn()).toBe(false);
  expect(recorder.activeSessionCount()).toBe(0);
  expect(recorder.query("other").retained).toBe(0);
  note("told", { session: "other", content: "after close" });
  recorder.protect("after close secret");
  recorder.record("told", { session: "other" });
  expect(recorder.activeSessionCount()).toBe(0);
  expect(recorder.query("other").retained).toBe(0);
});

test("an answer to what a judge was asked before clearSession is not kept", () => {
  let now = 1_000;
  const recorder = createRecorder({ now: () => now });
  recorder.clearSession("voice");
  now += 50;
  note("judge", { session: "voice", input: "The kayak is in the boathouse.", latencyMs: 80 });
  note("judge", { session: "voice", input: "What is a good soup?", latencyMs: 20 });
  expect(recorder.query("voice").events.map(({ fields }) => fields.input)).toEqual([
    "What is a good soup?",
  ]);
});

test("captures gateway turn and analysis.trigger while skipping analysis-flagged turns, told, and analysis.query", () => {
  const recorder = createRecorder();
  note("turn", { session: "voice", role: "user", text: "Cate, please, all motor functions" });
  note("analysis.trigger", {
    session: "voice",
    inAnalysisMode: false,
    matched: false,
    reason: "asr_phrase_mismatch",
    rawText: "Cate, please, all motor functions",
    cleanedText: "Cate, please, all motor functions",
  });
  note("turn", { session: "voice", role: "user", analysis: true, length: 44 });
  note("told", { session: "voice", kind: "commentary", analysis: true, scene: true, length: 512 });
  note("analysis.query", {
    session: "voice",
    analysis: true,
    stage: "completed",
    querySeq: 1,
    delegated: false,
    durationMs: 410,
    readoutLength: 120,
  });

  const events = recorder.query("voice", { category: "gateway" }).events;
  expect(events.map((event) => event.type)).toEqual(["turn", "analysis.trigger"]);
  expect(events[1]!.fields).toMatchObject({
    matched: false,
    reason: "asr_phrase_mismatch",
    rawText: "Cate, please, all motor functions",
  });
});
