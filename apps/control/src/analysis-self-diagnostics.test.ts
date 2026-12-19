import { afterEach, describe, expect, test } from "bun:test";
import type {
  OperatorAction,
  OperatorCatalog,
  OperatorContract,
  OperatorDispatchContext,
  OperatorEvent,
  OperatorManagerContract,
  OperatorModelSelection,
  OperatorResult,
  OperatorTarget,
} from "@overseer/operator-contract";
import { OpenAiLiveGateway } from "@overseer/provider-openai";
import { SessionFlightRecorder } from "./analysis-flight-recorder.ts";
import {
  AnalysisSelfDiagnostics,
  sanitizeSelfDiagnosticsNote,
} from "./analysis-self-diagnostics.ts";
import { createAnalysisToolBinding } from "./analysis-tools.ts";
import { Ledger } from "./ledger.ts";
import { createOperatorRuntime } from "./runtime.ts";

const OPERATOR_MODEL: OperatorModelSelection = {
  instanceId: "test",
  model: "test-model",
  options: [],
};

class FakeSocket {
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close() {
    this.readyState = 3;
    this.onclose?.();
  }

  emit(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

class FakeMainOperator implements OperatorContract {
  readonly target = { projectId: "test", threadId: "main-thread", model: OPERATOR_MODEL };
  async reconcile() {
    return undefined;
  }
  async dispatch(action: OperatorAction): Promise<OperatorResult> {
    return { kind: "accepted", commandId: action.commandId };
  }
  async events() {
    return (async function* (): AsyncGenerator<OperatorEvent> {})();
  }
}

class FakeOperatorManager implements OperatorManagerContract {
  constructor(private readonly operator: OperatorContract) {}
  async create() {
    return this.operator;
  }
  async bind() {
    return this.operator;
  }
  async deleteTarget(target: OperatorTarget) {
    return { kind: "verified-absent" as const, target };
  }
  async discard() {}
  settleWhenIdle() {}
  async catalog(): Promise<OperatorCatalog> {
    return {
      providers: [
        {
          instanceId: "test",
          displayName: "Test",
          models: [{ id: "test-model", label: "Test Model", options: [] }],
        },
      ],
    };
  }
}

describe("AnalysisSelfDiagnostics", () => {
  test("records strictly metadata-only stage timings, p50 summary, tool calls, audio gate events, and honest nulls", () => {
    let nowMs = 1_700_000_000_000;
    const diag = new AnalysisSelfDiagnostics({ now: () => nowMs });

    diag.recordSwapOutcome("sess-1", "succeeded", { analysisEpoch: 1 });
    diag.beginQuery("sess-1", {
      analysisEpoch: 1,
      querySeq: 1,
      startedAtMs: nowMs,
      recognitionToDispatchMs: 180,
    });
    diag.recordStages(
      "sess-1",
      1,
      {
        snapshotBuildMs: 14,
        pluginInventoryMs: 2,
        brainTimeToFirstTokenMs: 420,
        brainTotalMs: 910,
      },
      { analysisEpoch: 1, brainCompletedAtMs: nowMs + 930 },
    );
    diag.recordToolCall(
      "sess-1",
      1,
      { toolName: "inspect_session_state", durationMs: 6, ok: true },
      { analysisEpoch: 1 },
    );
    diag.finishQuery("sess-1", 1, "completed", { analysisEpoch: 1 });
    diag.recordReadoutAuthorized("sess-1", 1, { analysisEpoch: 1, atMs: nowMs + 945 });
    diag.recordAudioOnset("sess-1", 1, { analysisEpoch: 1, atMs: nowMs + 1_195 });
    // Second audio onset delta must NOT overwrite first onset.
    diag.recordAudioOnset("sess-1", 1, { analysisEpoch: 1, atMs: nowMs + 1_800 });

    // Second query completes WITHOUT observed audio onset -> observedAudioOnsetMs stays honestly null.
    nowMs += 5_000;
    diag.beginQuery("sess-1", {
      analysisEpoch: 1,
      querySeq: 2,
      startedAtMs: nowMs,
      recognitionToDispatchMs: 240,
    });
    diag.recordStages(
      "sess-1",
      2,
      {
        snapshotBuildMs: 20,
        pluginInventoryMs: 4,
        brainTimeToFirstTokenMs: 500,
        brainTotalMs: 1_050,
      },
      { analysisEpoch: 1, brainCompletedAtMs: nowMs + 1_070 },
    );
    diag.finishQuery("sess-1", 2, "completed", { analysisEpoch: 1 });
    diag.recordReadoutAuthorized("sess-1", 2, { analysisEpoch: 1, atMs: nowMs + 1_090 });

    const snap = diag.query("sess-1");
    expect(snap.available).toBe(true);
    expect(snap.totalRecorded).toBe(2);
    expect(snap.retained).toBe(2);
    expect(snap.evicted).toBe(0);
    expect(snap.summary.count).toBe(2);
    expect(snap.summary.completedCount).toBe(2);
    expect(snap.queries[0]).toMatchObject({
      analysisEpoch: 1,
      querySeq: 1,
      status: "completed",
      swapOutcome: "succeeded",
      stagesMs: {
        recognitionToDispatchMs: 180,
        snapshotBuildMs: 14,
        pluginInventoryMs: 2,
        brainTimeToFirstTokenMs: 420,
        brainTotalMs: 910,
        readoutAuthMs: 15,
        observedAudioOnsetMs: 250,
        totalToReadoutAuthMs: 945,
        totalToAudioOnsetMs: 1_195,
      },
      toolCalls: [{ toolName: "inspect_session_state", durationMs: 6, ok: true }],
      note: null,
    });
    expect(snap.queries[0]?.audioGateEvents).toEqual([
      { phase: "readout", atMs: 1_700_000_000_945, reason: "readout_authorized" },
    ]);
    expect(snap.queries[1]?.stagesMs.observedAudioOnsetMs).toBeNull();
    expect(snap.queries[1]?.stagesMs.totalToAudioOnsetMs).toBeNull();
    expect(snap.summary.p50Ms).toEqual({
      recognitionToDispatchMs: 210,
      snapshotBuildMs: 17,
      pluginInventoryMs: 3,
      brainTimeToFirstTokenMs: 460,
      brainTotalMs: 980,
      readoutAuthMs: 18,
      observedAudioOnsetMs: 250,
      totalToReadoutAuthMs: 1_018,
      totalToAudioOnsetMs: 1_195,
    });
    expect(snap.summary.latestCompleted?.querySeq).toBe(2);
  });

  test("marks prior in-progress queries superseded, handles bounded eviction, sanitizes notes, and clears on forget/close", () => {
    let nowMs = 1_700_000_000_000;
    const diag = new AnalysisSelfDiagnostics({
      maxQueriesPerSession: 3,
      maxSessions: 2,
      now: () => nowMs,
    });

    // Query 1 stays in_progress when Query 2 starts -> Query 1 automatically becomes superseded.
    diag.beginQuery("sess-a", { analysisEpoch: 1, querySeq: 1, startedAtMs: nowMs });
    nowMs += 50;
    diag.beginQuery("sess-a", { analysisEpoch: 1, querySeq: 2, startedAtMs: nowMs });
    diag.finishQuery("sess-a", 2, "failed", {
      analysisEpoch: 1,
      note: "brain_failed: with spaces\nand 'quotes'",
    });
    nowMs += 50;
    diag.beginQuery("sess-a", { analysisEpoch: 1, querySeq: 3, startedAtMs: nowMs });
    diag.finishQuery("sess-a", 3, "interrupted", { analysisEpoch: 1, note: "interrupted_by_user" });
    nowMs += 50;
    diag.beginQuery("sess-a", { analysisEpoch: 1, querySeq: 4, startedAtMs: nowMs });
    diag.finishQuery("sess-a", 4, "completed", { analysisEpoch: 1 });

    const snapA = diag.query("sess-a");
    expect(snapA.totalRecorded).toBe(4);
    expect(snapA.retained).toBe(3);
    expect(snapA.evicted).toBe(1);
    expect(snapA.queries.map((q) => [q.querySeq, q.status])).toEqual([
      [2, "failed"],
      [3, "interrupted"],
      [4, "completed"],
    ]);
    expect(snapA.queries[0]?.note).toBe("brain_failed:_with_spaces_and_quotes");
    expect(sanitizeSelfDiagnosticsNote("a".repeat(120))).toHaveLength(80);

    // LRU session eviction when exceeding maxSessions=2.
    nowMs += 100;
    diag.beginQuery("sess-b", { analysisEpoch: 1, querySeq: 1, startedAtMs: nowMs });
    nowMs += 100;
    diag.beginQuery("sess-c", { analysisEpoch: 1, querySeq: 1, startedAtMs: nowMs });
    expect(diag.query("sess-a").retained).toBe(0);
    expect(diag.query("sess-b").retained).toBe(1);
    expect(diag.query("sess-c").retained).toBe(1);

    diag.clearSession("sess-b");
    expect(diag.query("sess-b").retained).toBe(0);

    diag.close();
    expect(diag.query("sess-c").retained).toBe(0);
    // Closed recorder ignores further writes.
    diag.beginQuery("sess-d", { analysisEpoch: 1, querySeq: 1, startedAtMs: nowMs });
    expect(diag.query("sess-d").retained).toBe(0);
  });

  test("inspect_analysis_performance never feeds into SessionFlightRecorder and is blocked from replay_tool", async () => {
    const flightRecorder = new SessionFlightRecorder({ environment: {} });
    const selfDiagnostics = new AnalysisSelfDiagnostics();
    try {
      selfDiagnostics.beginQuery("sess-iso", {
        analysisEpoch: 1,
        querySeq: 1,
        recognitionToDispatchMs: 110,
      });
      selfDiagnostics.finishQuery("sess-iso", 1, "completed", { analysisEpoch: 1 });

      const recordedToolCalls: Array<{ toolName: string; durationMs: number; ok: boolean }> = [];
      const binding = createAnalysisToolBinding({
        sessionId: "sess-iso",
        flightRecorder,
        selfDiagnostics,
        onToolTiming: (timing) => recordedToolCalls.push(timing),
        getSessionState: () => ({
          sessionId: "sess-iso",
          analysisMode: true,
          standby: false,
          desktopAccess: { mode: "off", expired: false, held: false },
          camera: { active: false },
          tasks: {},
          availableReplayTools: [],
        }),
      });

      const beforeFlight = flightRecorder.query("sess-iso");
      const perfResult = (await binding.invoke(
        "inspect_analysis_performance",
        {},
        { toolCallId: "perf-1" },
      )) as { available: boolean; queries: Array<{ querySeq: number }> };
      const afterFlight = flightRecorder.query("sess-iso");

      expect(perfResult.available).toBe(true);
      expect(perfResult.queries).toHaveLength(1);
      expect(afterFlight.totalRecorded).toBe(beforeFlight.totalRecorded);
      expect(recordedToolCalls).toHaveLength(1);
      expect(recordedToolCalls[0]?.toolName).toBe("inspect_analysis_performance");
      expect(recordedToolCalls[0]?.ok).toBe(true);

      // Recursive replay of inspect_analysis_performance must be denied.
      const replayed = (await binding.invoke(
        "replay_tool",
        { toolName: "inspect_analysis_performance", reason: "test recursion guard" },
        { toolCallId: "replay-1" },
      )) as { ok: boolean; code: string };
      expect(replayed.ok).toBe(false);
      expect(replayed.code).toBe("ANALYSIS_TOOL_BLOCKED");
    } finally {
      flightRecorder.close();
      selfDiagnostics.close();
    }
  });
});

describe("Analysis Mode end-to-end self-diagnostics & readout control propagation", () => {
  const closers: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  test("propagates analysisEpoch/querySeq/action, measures observed audio onset, cancels superseded readouts, and clears on forget", async () => {
    const ledger = new Ledger(":memory:");
    ledger.operatorDriver = "t3";
    const flightRecorder = new SessionFlightRecorder({ environment: {} });
    const selfDiagnostics = new AnalysisSelfDiagnostics();
    const sockets: FakeSocket[] = [];
    let providerSeq = 0;
    let runtimeRef: Awaited<ReturnType<typeof createOperatorRuntime>> | undefined;

    const gateway = new OpenAiLiveGateway({
      apiKey: "test-key",
      onFunctionCall: () => {},
      timing: {
        userTurnGapMs: 15,
        analysisPhraseGapMs: 15,
        analysisQuestionGapMs: 15,
        assistantTurnGapMs: 15,
        reconnectMinMs: 10,
        reconnectMaxMs: 20,
      },
      onAnalysisModeChanged: (change) => runtimeRef?.recordVoiceAnalysisMode(change),
      onAnalysisQuestion: async (q) => await runtimeRef?.handleAnalysisQuestion(q),
      getAnalysisExitTakeaway: (sessionId) => runtimeRef?.getAnalysisExitTakeaway(sessionId),
      onAnalysisReadoutReady: (ready) => runtimeRef?.notifyAnalysisReadoutReady(ready),
      onTurn: (turn) => runtimeRef?.recordVoiceTurn(turn),
      fetch: async () => {
        const id = `live_perf_${++providerSeq}`;
        return new Response(
          JSON.stringify({ session: { id }, transport: { sdp: `v=0\r\ns=${id}\r\n` } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      socketFactory: async () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        setTimeout(() => socket.onopen?.(), 0);
        return socket;
      },
    });

    let brainTurn = 0;
    let lastPerfInspection: Record<string, unknown> | undefined;
    const ephemeralBrain = {
      target: { threadId: "ephemeral-perf" },
      async dispatch(action: { kind: string; commandId: string }, ctx?: OperatorDispatchContext) {
        if (action.kind === "prompt") {
          brainTurn += 1;
          if (brainTurn === 3 && ctx?.tools) {
            lastPerfInspection = (await ctx.tools.invoke(
              "inspect_analysis_performance",
              {},
              { toolCallId: "self-check-1" },
            )) as Record<string, unknown>;
          }
        }
        return { kind: "accepted" as const, commandId: action.commandId };
      },
      async events() {
        const currentTurn = brainTurn;
        return {
          async *[Symbol.asyncIterator]() {
            await Bun.sleep(10);
            yield {
              kind: "assistant-text" as const,
              text: `Grounded answer ${currentTurn}.`,
            };
            yield { kind: "completed" as const };
          },
        };
      },
    };

    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: new FakeOperatorManager(new FakeMainOperator()),
      openAiRealtime: gateway,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer local-token" ? { kind: "admin" } : false,
      analysisMode: {
        model: OPERATOR_MODEL,
        flightRecorder,
        selfDiagnostics,
        brain: {
          createEphemeral: async () => ephemeralBrain as unknown as OperatorContract,
          discard: async () => {},
        },
      },
    });
    runtimeRef = runtime;
    closers.push(async () => {
      gateway.closeAll();
      await runtime.close();
      flightRecorder.close();
      ledger.close();
    });

    const ws = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      headers: { Authorization: "Bearer local-token", "x-client-id": "desktop-perf" },
    } as never);
    closers.push(() => ws.close());

    const sessionReady = Promise.withResolvers<{ sessionId: string; connectionEpoch: number }>();
    const readoutSignals: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", ({ data }) => {
      const msg = JSON.parse(String(data)) as Record<string, unknown>;
      if (msg.type === "session") {
        sessionReady.resolve({
          sessionId: String(msg.sessionId),
          connectionEpoch: Number(msg.connectionEpoch),
        });
      } else if (msg.type === "analysis-mode.readout") {
        readoutSignals.push(msg);
      }
    });
    await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
    ws.send(
      JSON.stringify({
        type: "start",
        sessionId: "sess-perf-e2e",
        provider: "openai",
        owner: "desktop",
      }),
    );
    const { sessionId, connectionEpoch } = await sessionReady.promise;
    const authHeaders = {
      Authorization: "Bearer local-token",
      "Content-Type": "application/json",
    };

    // Start normal call, then Tier-2 enter Analysis Mode swap.
    expect(
      (
        await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            sessionId,
            connectionEpoch,
            sdp: "v=0\r\n",
            supportsAnalysisSwap: true,
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(
          `http://127.0.0.1:${runtime.port}/v1/sessions/${encodeURIComponent(sessionId)}/analysis-mode`,
          {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ connectionEpoch, active: true }),
          },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            sessionId,
            connectionEpoch,
            sdp: "v=0\r\n",
            supportsAnalysisSwap: true,
            analysisSwap: "enter",
            swapGeneration: 1,
          }),
        })
      ).status,
    ).toBe(200);
    await Bun.sleep(20);

    const analysisSocket = sockets.at(-1)!;

    // Query 1: completes, opens readout, and receives observed output transcript onset!
    analysisSocket.emit({
      type: "session.input_transcript.delta",
      event_id: "p-u1",
      start_ms: 100,
      end_ms: 200,
      delta: "Secret question one with password123",
    });
    analysisSocket.emit({ type: "session.input_audio.speech_stopped" });
    await Bun.sleep(90);

    expect(readoutSignals).toHaveLength(1);
    expect(readoutSignals[0]).toMatchObject({
      type: "analysis-mode.readout",
      sessionId,
      connectionEpoch,
      analysisEpoch: 1,
      action: "open",
    });
    const q1Seq = Number(readoutSignals[0]?.querySeq);

    // Simulate realtime audio/transcript onset for Query 1.
    analysisSocket.emit({
      type: "session.output_transcript.delta",
      event_id: "p-a1",
      start_ms: 300,
      end_ms: 500,
      delta: "Grounded answer 1.",
    });
    await Bun.sleep(25);

    // Query 2: opens readout, then user interrupts BEFORE any audio onset -> emits cancel for Query 2!
    analysisSocket.emit({
      type: "session.input_transcript.delta",
      event_id: "p-u2",
      start_ms: 600,
      end_ms: 700,
      delta: "Second question interrupted before audio",
    });
    analysisSocket.emit({ type: "session.input_audio.speech_stopped" });
    await Bun.sleep(90);
    expect(readoutSignals).toHaveLength(2);
    const q2Seq = Number(readoutSignals[1]?.querySeq);
    expect(q2Seq).toBeGreaterThan(q1Seq);

    // Query 3 arrives while Query 2's readout is still idle -> sends cancel for q2Seq, then open for q3Seq!
    analysisSocket.emit({
      type: "session.input_transcript.delta",
      event_id: "p-u3",
      start_ms: 900,
      end_ms: 1000,
      delta: "How long did your last answer take?",
    });
    analysisSocket.emit({ type: "session.input_audio.speech_stopped" });
    await Bun.sleep(100);

    expect(readoutSignals.some((m) => m.querySeq === q2Seq && m.action === "cancel")).toBe(true);
    expect(readoutSignals.some((m) => Number(m.querySeq) > q2Seq && m.action === "open")).toBe(
      true,
    );

    const perfSnap = selfDiagnostics.query(sessionId);
    const serialized = JSON.stringify(perfSnap);
    // Strict metadata-only privacy check: zero user/assistant text stored anywhere!
    expect(serialized).not.toContain("Secret question");
    expect(serialized).not.toContain("password123");
    expect(serialized).not.toContain("Grounded answer");

    const q1 = perfSnap.queries.find((q) => q.querySeq === q1Seq);
    expect(q1).toBeDefined();
    expect(q1?.status).toBe("completed");
    expect(q1?.swapOutcome).toBe("succeeded");
    expect(q1?.stagesMs.recognitionToDispatchMs).not.toBeNull();
    expect(q1?.stagesMs.snapshotBuildMs).not.toBeNull();
    expect(q1?.stagesMs.brainTimeToFirstTokenMs).not.toBeNull();
    expect(q1?.stagesMs.brainTotalMs).not.toBeNull();
    expect(q1?.stagesMs.readoutAuthMs).not.toBeNull();
    expect(q1?.stagesMs.observedAudioOnsetMs).not.toBeNull();
    expect(q1?.stagesMs.totalToReadoutAuthMs).not.toBeNull();
    expect(q1?.stagesMs.totalToAudioOnsetMs).not.toBeNull();

    const q2 = perfSnap.queries.find((q) => q.querySeq === q2Seq);
    expect(q2?.status).toBe("interrupted");
    expect(q2?.stagesMs.observedAudioOnsetMs).toBeNull();

    // Query 3 inspected performance via tool and recorded the tool call metadata!
    expect(lastPerfInspection).toBeDefined();
    const q3 = perfSnap.queries.find((q) => q.querySeq > q2Seq);
    expect(q3?.toolCalls.some((t) => t.toolName === "inspect_analysis_performance" && t.ok)).toBe(
      true,
    );

    // Exit with forget: true wipes self-diagnostics cleanly!
    expect(
      (
        await fetch(
          `http://127.0.0.1:${runtime.port}/v1/sessions/${encodeURIComponent(sessionId)}/analysis-mode`,
          {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ connectionEpoch, active: false, forget: true }),
          },
        )
      ).status,
    ).toBe(200);
    await Bun.sleep(20);
    expect(selfDiagnostics.query(sessionId).retained).toBe(0);
  });
});
