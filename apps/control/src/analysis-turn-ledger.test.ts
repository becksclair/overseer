import { afterEach, expect, test } from "bun:test";
import { AnalysisTurnLedger } from "./analysis-turn-ledger.ts";
import {
  buildAnalysisTurnSnapshot,
  createAnalysisToolBinding,
  type AnalysisToolDeps,
} from "./analysis-tools.ts";
import { note, protectText } from "./diagnostic-note.ts";
import { withToolDiagnostics } from "./diagnostic-tools.ts";
import type { OperatorToolBinding } from "@overseer/operator-contract";

const sessionId = "session:one";
let now = Date.parse("2026-06-01T08:00:00Z");
const ledger = () =>
  new AnalysisTurnLedger({
    now: () => now,
    maxSessions: 2,
    maxTurnsPerSession: 3,
    maxAgeMs: 1000,
    environment: { OPENAI_API_KEY: "fixture-secret-only" },
  });
let ring: AnalysisTurnLedger;
afterEach(() => ring.close());

test("independent rings, stable opaque selectors, duration, expiry and teardown", () => {
  ring = ledger();
  const ids = Array.from({ length: 4 }, () => ring.startTurn(sessionId)!);
  expect(ids[0]).toBe("turn:session:one:1");
  expect(ring.inspectTurn(sessionId, { turnId: ids[0] })).toBeUndefined();
  now += 123;
  ring.completeTurn(ids[1]!);
  ring.interruptTurn(ids[2]!);
  ring.supersedeTurn(ids[3]!);
  expect(ring.inspectTurn(sessionId, { offsetFromLatest: 2 })).toMatchObject({
    durationMs: 123,
    status: "completed",
  });
  expect(ring.inspectTurn(sessionId, { turnSeq: 3 })).toMatchObject({
    interrupted: true,
    status: "interrupted",
  });
  expect(ring.inspectTurn(sessionId)?.status).toBe("superseded");
  expect(ring.inspectTurn("foreign", { turnId: ids[2] })).toBeUndefined();
  now += 1001;
  expect(ring.listTurns(sessionId)).toEqual([]);
  ring.swapTurn(ring.startTurn(sessionId)!);
  expect(ring.inspectTurn(sessionId)).toMatchObject({ status: "swapped", turnSeq: 5 });
  ring.startTurn("b");
  ring.startTurn("c");
  expect(ring.inspectTurn(sessionId)).toBeUndefined();
  ring.clearSession("b");
  expect(ring.inspectTurn("b")).toBeUndefined();
  ring.close();
  expect(ring.inspectTurn("c")).toBeUndefined();
  expect(ring.startTurn("d")).toBeUndefined();
});

test("real diagnostic tool and report gates follow the originating request even after another task starts", async () => {
  ring = ledger();
  const observe = ring.observe(
    { sessionId, startedAtMs: now, heardTranscript: "Check the branch" },
    ["waiting", "running"],
  )!;
  const request = {
    name: "delegate_to_operator",
    voiceSessionId: sessionId,
    providerSessionId: "live",
    providerCallId: "call",
  } as const;
  observe({ type: "request", request });
  ring.linkRequest(request, "first", "cmd");
  observe({ type: "status", status: "completed" });
  const newer = ring.startTurn(sessionId, { concurrentTaskIds: ["first"] })!;
  ring.linkTaskToTurn(newer, "second", "cmd2");
  const tool = withToolDiagnostics<OperatorToolBinding>(
    {
      tools: [],
      invoke: async (name) => ({
        ok: name === "lookup",
        outcome: name === "lookup" ? "allowed" : "denied",
        text: "private-output",
      }),
    },
    { sessionId, commandId: "cmd", taskId: "first" },
  );
  await tool.invoke("lookup", {}, { toolCallId: "one" });
  await tool.invoke("desktop_type_text", { text: "never store typed text" }, { toolCallId: "two" });
  note("report.withheld", { session: sessionId, task: "cmd", claim: "effect" });
  note("tool", { session: sessionId, task: "cmd2", name: "other", outcome: "approval_required" });
  note("tool", { session: sessionId, task: "unrelated", name: "unrelated", outcome: "completed" });
  note("judge.reply", { session: sessionId, task: "cmd", outcome: "partial" });
  const first = ring.inspectTurn(sessionId, { turnSeq: 1 })!;
  expect(first.concurrentTaskIds).toEqual(["waiting", "running"]);
  expect(first.tools.map((t) => t.gateStatus)).toEqual(["allowed", "denied", "withheld"]);
  expect(first.tools[0]).toMatchObject({
    taskId: "first",
    evidenceId: `${first.turnId}:tool:1`,
    provenance: "observed",
  });
  expect(first.delivery?.withheldReason).toContain("withheld");
  expect(first.decisions).toMatchObject([{ kind: "other", choice: "partial" }]);
  expect(JSON.stringify(first)).not.toMatch(/private-output|never store typed text/u);
  expect(ring.inspectTurn(sessionId)?.tools.map((t) => t.gateStatus)).toEqual([
    "approval_required",
  ]);
  ring.clearSession(sessionId);
  ring.startTurn(sessionId);
  observe({ type: "delivery", spokenResponse: "stale" });
  expect(ring.inspectTurn(sessionId)?.delivery).toBeUndefined();
});

test("delayed desktop reports and tools stay with the visual request across turns", async () => {
  ring = ledger();
  const observe = ring.observe({ sessionId, startedAtMs: now, heardTranscript: "Read it" }, [])!;
  const question = {
    voiceSessionId: sessionId,
    providerSessionId: "provider",
    turnId: "desktop-turn",
    question: "Read it",
    trigger: "voice",
    desktopMode: "read",
  } as const;
  observe({ type: "request", request: question });
  ring.startTurn(sessionId);
  ring.linkRequest(question, "desktop-task", "desktop-command");
  const scope = { session: sessionId, task: "desktop-command" };
  const binding = withToolDiagnostics<OperatorToolBinding>(
    { tools: [], invoke: async () => ({ kind: "result" }) },
    { sessionId, commandId: scope.task, taskId: "desktop-task" },
  );
  await binding.invoke("desktop_look", {}, { toolCallId: "look" });
  note("report.withheld", scope);
  note("report.allowed", scope);
  const first = ring.inspectTurn(sessionId, { turnSeq: 1 })!;
  expect(first.tools.map((t) => [t.toolName, t.gateStatus, t.taskId])).toEqual([
    ["desktop_look", "allowed", "desktop-task"],
    ["desktop_report", "withheld", "desktop-task"],
    ["desktop_report", "allowed", "desktop-task"],
  ]);
  expect(ring.inspectTurn(sessionId)?.tools).toEqual([]);
});

test("approved reminder edits and expired requests use the daemon receipt outcomes", () => {
  ring = ledger();
  ring.linkTaskToTurn(ring.startTurn(sessionId)!, "task");
  for (const outcome of ["created", "paused", "moved", "elapsed", "stale"]) {
    note("tool", {
      session: sessionId,
      task: "task",
      name: "reminder",
      result: { kind: "approval", outcome },
    });
  }
  expect(ring.inspectTurn(sessionId)?.tools.map((t) => t.gateStatus)).toEqual(
    (["allowed", "allowed", "allowed", "cancelled", "cancelled"] as const).flatMap((s) => [
      "approval_required" as const,
      s,
    ]),
  );
});

test("protect scrubs past and future records, desktop handles, sensitive config and detached reads", () => {
  ring = ledger();
  const secret = "typed-private-value";
  const id = ring.startTurn(sessionId, {
    heardTranscript: `${secret} fixture-secret-only ${"a ".repeat(4500)}`,
  })!;
  ring.recordDecision(id, {
    kind: "intent",
    choice: "none",
    configSnapshot: { apiKey: "hidden-config", dialogue: [{ text: secret }] },
    alternatives: [
      { choice: "delegate", probability: 0.1 },
      { choice: "none", probability: 0.9 },
    ],
  });
  const handle = crypto.randomUUID();
  ring.recordToolExecution(id, {
    toolName: "desktop_look",
    gateStatus: "unknown",
    resultSummary: `${handle} ${secret}`,
  });
  protectText(secret);
  ring.recordDelivery(id, { spokenResponse: `Heard ${secret}` });
  const turn = ring.inspectTurn(sessionId)!;
  expect(turn.heardTranscriptTruncated).toBe(true);
  expect(turn.decisions[0]?.alternatives[0]?.choice).toBe("none");
  expect(JSON.stringify(turn)).not.toMatch(
    /fixture-secret-only|typed-private-value|hidden-config/u,
  );
  expect(JSON.stringify(turn)).not.toContain(handle);
  turn.decisions.length = 0;
  expect(ring.inspectTurn(sessionId)?.decisions).toHaveLength(1);
});

test("inspect_turn stays session-scoped, labels unknowns, localizes evidence and only hydrates summaries", async () => {
  ring = ledger();
  const id = ring.startTurn(sessionId, { heardTranscript: "not-in-snapshot protected-in-tool" })!;
  ring.recordDecision(id, { kind: "route", choice: "NOT_ASKED", outcome: "withheld" });
  const deps: AnalysisToolDeps = {
    sessionId,
    turnLedger: ring,
    now: () => now,
    timeZone: "Europe/Madrid",
    getSecrets: () => ["protected-in-tool"],
    getSessionState: () => ({
      sessionId,
      analysisMode: true,
      standby: false,
      register: "friendly",
      liveContextUsageRatio: null,
      desktopAccess: { mode: "off", expired: false, held: false },
      camera: { active: false },
      tasks: { active: null, waiting: null },
      availableReplayTools: [],
    }),
  };
  const binding = createAnalysisToolBinding(deps);
  const invoke = (args: unknown) => binding.invoke("inspect_turn", args, { toolCallId: "inspect" });
  expect(binding.tools.map((t) => t.name)).toContain("inspect_turn");
  const result = await invoke({ includeList: true });
  expect(result).toMatchObject({
    available: true,
    provenance: "observed",
    turn: {
      turnId: id,
      decisions: [
        { localTime: expect.any(String), evidenceId: `${id}:decision:1`, threshold: null },
      ],
      unknowns: expect.arrayContaining([
        "No recorded intent classification",
        "No numeric threshold recorded",
        "Tool gate not recorded",
        "No spoken response recorded",
      ]),
    },
    recentTurns: [{ route: "withheld" }],
  });
  expect(JSON.stringify(result)).not.toContain("protected-in-tool");
  expect(await invoke({ turnSeq: 100 })).toMatchObject({
    available: false,
    turn: null,
    provenance: "unknown",
  });
  for (const invalid of [
    { sessionId: "other" },
    { turnSeq: 1, turnId: id },
    { offsetFromLatest: -1 },
  ])
    expect(await invoke(invalid)).toMatchObject({ code: "INVALID_ARGUMENTS" });
  const snapshot = await buildAnalysisTurnSnapshot(deps);
  expect(snapshot).toContain(id);
  expect(snapshot).not.toContain("not-in-snapshot");
});
