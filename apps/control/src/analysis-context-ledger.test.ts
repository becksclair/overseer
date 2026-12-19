import { afterEach, expect, test } from "bun:test";
import { AnalysisContextLedger } from "./analysis-context-ledger.ts";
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
