import { afterEach, expect, test } from "bun:test";
import {
  createDecisionsClassifier,
  intentSnapshot,
  type TurnClassifier,
} from "@overseer/provider-openai";
import { createAnalysisReplay, type AnalysisSimulation } from "./analysis-replay.ts";
import { AnalysisTurnLedger } from "./analysis-turn-ledger.ts";
import { createAnalysisToolBinding } from "./analysis-tools.ts";
import { addDiagnosticSink } from "./diagnostic-note.ts";
import { noteBrain } from "./diagnostic-sources.ts";

const sessionId = "owner";
const configSnapshot = intentSnapshot({
  dialogue: [{ role: "assistant", text: "private conversation" }],
  allowHangup: true,
  ownerBriefingCovers: ["calendar"],
});
let ledger: AnalysisTurnLedger;
afterEach(() => ledger?.close());
function setup(classify?: TurnClassifier) {
  ledger = new AnalysisTurnLedger({ environment: {} });
  const turnId = ledger.startTurn(sessionId, { heardTranscript: "Which git branch?" })!;
  const decisionId = `${turnId}:decision:1`;
  const record = () =>
    ledger.recordDecision(turnId, {
      kind: "intent",
      choice: "delegate",
      outcome: "unsure",
      confidence: 0.73,
      configSnapshot: {
        ...configSnapshot,
        dialogue: [{ role: "assistant", text: "private conversation" }],
        untrustedTools: ["delete_file"],
        apiKey: "not-an-option",
      },
    });
  record();
  ledger.recordDecision(turnId, { kind: "route", choice: "no_handoff", outcome: "conversation" });
  const published: AnalysisSimulation[] = [];
  const scope = { current: true, selected: turnId };
  const run = createAnalysisReplay({
    ledger,
    sessionId,
    classify,
    selectedTurnId: () => scope.selected,
    isCurrent: () => scope.current,
    publish: (sim) => published.push(sim),
  });
  const replay = {
    kind: "replay_decision" as const,
    decisionId,
    wording: "What does the word branch mean?",
  };
  const policy = { kind: "simulate_policy" as const, decisionId, threshold: 0.9 };
  return { run, scope, published, turnId, replay, policy, record };
}

test("real Decisions request uses only allowlisted flags and changed wording; gate uses original raw choice and score", async () => {
  const requests: unknown[] = [];
  const classify = createDecisionsClassifier({
    apiKey: "fake",
    fetch: (async (url, init) => {
      requests.push({ url, body: JSON.parse(String(init?.body)) });
      return Response.json({ answers: [{ choice: "none", confidence: 0.97 }] });
    }) as typeof fetch,
  });
  const { run, published, turnId, replay, policy } = setup(classify);
  expect(configSnapshot).not.toHaveProperty("dialogue");
  const before = ledger.inspectTurn(sessionId);
  expect(await run(undefined, replay)).toMatchObject({
    ok: true,
    simulation: {
      turnId,
      decisionId: replay.decisionId,
      provenance: "simulated",
      method: "alternative_wording",
      originalChoice: "delegate",
      simulatedChoice: "none",
      simulatedConfidence: 0.97,
    },
  });
  expect(await run(turnId, policy)).toMatchObject({
    ok: true,
    simulation: {
      method: "recorded_score",
      gatePassed: false,
      threshold: 0.9,
      originalChoice: "delegate",
      simulatedChoice: "withheld",
    },
  });
  expect(published[1]?.summary).toContain("No numeric threshold recorded");
  expect(published[1]?.summary).toContain("0.73");
  expect(published[1]?.summary).toContain("unsure");
  expect(published[1]).not.toHaveProperty("simulatedConfidence");
  expect(await run(turnId, { ...policy, threshold: 0.73 })).toMatchObject({
    simulation: { gatePassed: true, simulatedChoice: "delegate" },
  });
  expect(new Set(published.map(({ simId }) => simId)).size).toBe(3);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ url: "https://api.openai.com/v1/decisions" });
  expect(JSON.stringify(requests)).toContain(replay.wording);
  expect(JSON.stringify(requests)).toContain("hangup");
  expect(JSON.stringify(requests)).not.toMatch(
    /private conversation|Which git branch|delete_file|not-an-option/u,
  );
  expect(JSON.stringify(published)).not.toContain(replay.wording);
  expect(ledger.inspectTurn(sessionId)).toEqual(before);
});

test("missing score, non-observations, mismatched session/turn, private task and protected data never dispatch or fall back", async () => {
  let calls = 0;
  const { run, turnId, replay, policy, published } = setup(async () => {
    calls++;
    return "delegate";
  });
  const foreign = ledger.startTurn("another")!;
  ledger.recordDecision(foreign, {
    kind: "intent",
    choice: "delegate",
    confidence: 1,
    configSnapshot,
  });
  expect(await run(foreign, { ...replay, decisionId: `${foreign}:decision:1` })).toMatchObject({
    ok: false,
  });
  const other = ledger.startTurn(sessionId)!;
  expect(await run(other, replay)).toMatchObject({ ok: false });
  ledger.recordDecision(other, {
    kind: "intent",
    choice: "delegate",
    confidence: null,
    configSnapshot: { ...configSnapshot, hasActiveTask: true },
  });
  ledger.recordDecision(other, {
    kind: "intent",
    choice: "delegate",
    confidence: 0.99,
    provenance: "estimated",
  });
  expect(await run(other, { ...policy, decisionId: `${other}:decision:1` })).toMatchObject({
    ok: false,
    reason: expect.stringContaining("confidence"),
  });
  expect(await run(other, { ...policy, decisionId: `${other}:decision:2` })).toMatchObject({
    ok: false,
  });
  expect(await run(other, { ...replay, decisionId: `${other}:decision:1` })).toMatchObject({
    ok: false,
  });
  expect(await run(turnId, { ...policy, decisionId: `${turnId}:decision:2` })).toMatchObject({
    ok: false,
  });
  for (const threshold of [-1, NaN, Infinity, 1.1])
    expect(await run(turnId, { ...policy, threshold })).toMatchObject({ ok: false });
  ledger.protect("canary-private");
  for (const wording of ["  ", "x".repeat(2001), "echo canary-private", "token=hidden"])
    expect(await run(turnId, { ...replay, wording })).toMatchObject({ ok: false });
  const binding = createAnalysisToolBinding({
    sessionId,
    simulate: run,
    getSessionState() {
      throw new Error("unexpected session access");
    },
    getSessionToolBinding() {
      calls++;
      return undefined;
    },
  });
  const args = { turnId, decisionId: replay.decisionId, wording: replay.wording };
  for (const extra of [
    { endpoint: "https://example.com" },
    { model: "other" },
    { arguments: {} },
    { kind: "simulate_policy" },
  ])
    expect(
      await binding.invoke("replay_decision", { ...args, ...extra }, { toolCallId: "invalid" }),
    ).toMatchObject({ ok: false });
  expect(
    await binding.invoke(
      "replay_tool",
      { toolName: "replay_decision", arguments: args },
      { toolCallId: "blocked" },
    ),
  ).toMatchObject({ ok: false });
  expect(calls).toBe(0);
  expect(published).toEqual([]);
});

for (const change of ["abort", "selection", "epoch", "clear"] as const)
  test(`delayed estimate cannot publish after ${change}, even when IDs are reused`, async () => {
    const gate = Promise.withResolvers<void>();
    const { run, scope, replay, turnId, published, policy, record } = setup(
      async ({ onAnswer }) => {
        await gate.promise;
        onAnswer?.({ choice: "none", confidence: 0.8, probabilities: {} });
        return "none";
      },
    );
    const controller = new AbortController();
    const pending = run(undefined, replay, controller.signal);
    expect(await run(turnId, policy)).toMatchObject({ ok: true });
    if (change === "abort") controller.abort();
    if (change === "selection") scope.selected = ledger.startTurn(sessionId)!;
    if (change === "epoch") scope.current = false;
    if (change === "clear") {
      ledger.clearSession(sessionId);
      expect(ledger.startTurn(sessionId)).toBe(turnId);
      record();
    }
    gate.resolve();
    expect(await pending).toMatchObject({ ok: false });
    expect(published.map((s) => s.kind)).toEqual(["simulate_policy"]);
  });

test("no evidence from classifier failures or missing raw answers; analysis arguments stay out of logs", async () => {
  let calls = 0;
  const { run, replay, turnId, published } = setup(async ({ dialogue }) => {
    if (++calls === 1) throw new Error(JSON.stringify(dialogue));
    return "delegate";
  });
  for (let i = 0; i < 2; i++) {
    const result = await run(turnId, replay);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(replay.wording);
  }
  expect(published).toEqual([]);
  const logs: unknown[] = [];
  const detach = addDiagnosticSink({
    record(_type, fields) {
      logs.push(fields);
    },
    protect() {},
  });
  try {
    noteBrain({
      type: "model.end",
      threadId: "ephemeral:analysis-owner-1",
      commandId: "analysis-1-1",
      toolCalls: [{ id: "call", name: replay.kind, arguments: replay }],
    });
    expect(JSON.stringify(logs)).toContain(replay.kind);
    expect(JSON.stringify(logs)).not.toContain(replay.wording);
  } finally {
    detach();
  }
});
