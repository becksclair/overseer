import { afterEach, describe, expect, test } from "bun:test";
import type {
  OperatorAction,
  OperatorCatalog,
  OperatorContract,
  OperatorEvent,
  OperatorManagerContract,
  OperatorModelSelection,
  OperatorResult,
  OperatorTarget,
  OperatorThreadMode,
} from "@overseer/operator-contract";
import { OpenAiLiveGateway } from "@overseer/provider-openai";
import { AffectTraceRing } from "./analysis-affect-trace.ts";
import { SessionFlightRecorder } from "./analysis-flight-recorder.ts";
import { SpatialTraceRing } from "./analysis-spatial-trace.ts";
import { Ledger } from "./ledger.ts";
import { createOperatorRuntime } from "./runtime.ts";

const OPERATOR_MODEL: OperatorModelSelection = {
  instanceId: "codex",
  model: "gpt-6.1-terra",
  options: [],
};

class FakeOperator implements OperatorContract {
  readonly target: OperatorTarget;
  readonly actions: OperatorAction[] = [];
  readonly #events: OperatorEvent[] = [];
  #wake: (() => void) | undefined;
  constructor(threadId = "operator-session") {
    this.target = { projectId: "/project", threadId, model: OPERATOR_MODEL };
  }
  async dispatch(action: OperatorAction): Promise<OperatorResult> {
    this.actions.push(action);
    return { kind: "accepted", commandId: action.commandId };
  }
  async reconcile(): Promise<OperatorResult | undefined> {
    return undefined;
  }
  emit(event: OperatorEvent): void {
    this.#events.push(event);
    this.#wake?.();
    this.#wake = undefined;
  }
  async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
    const queue = this.#events;
    const wait = () =>
      new Promise<void>((resolve) => {
        this.#wake = resolve;
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    return {
      [Symbol.asyncIterator]: () => ({
        async next() {
          for (;;) {
            if (signal?.aborted) return { done: true as const, value: undefined };
            const ev = queue.shift();
            if (ev) return { done: false as const, value: ev };
            await wait();
          }
        },
      }),
    };
  }
}

class FakeOperatorManager implements OperatorManagerContract {
  readonly projectId = "/project";
  readonly operators = new Map<string, FakeOperator>();
  #primaryUsed = false;
  constructor(private readonly primary: FakeOperator) {}
  async create(
    voiceSessionId: string,
    threadGeneration: number,
    _model: OperatorModelSelection,
    _runtimeMode: OperatorThreadMode,
  ): Promise<OperatorContract> {
    const op =
      !this.#primaryUsed && !voiceSessionId.endsWith(":background")
        ? ((this.#primaryUsed = true), this.primary)
        : new FakeOperator(`operator-${voiceSessionId}-g${threadGeneration}`);
    this.operators.set(op.target.threadId, op);
    return op;
  }
  async bind(target: OperatorTarget): Promise<OperatorContract> {
    return this.operators.get(target.threadId) ?? this.primary;
  }
  async deleteTarget(target: OperatorTarget) {
    this.operators.delete(target.threadId);
    return { kind: "verified-absent" as const, target };
  }
  async discard(operator: OperatorContract): Promise<void> {
    this.operators.delete(operator.target.threadId);
  }
  settleWhenIdle(): void {}
  async catalog(): Promise<OperatorCatalog> {
    return {
      providers: [
        {
          instanceId: "codex",
          displayName: "Codex",
          models: [{ id: "gpt-6.1-terra", label: "GPT-6.1 Terra", options: [] }],
        },
      ],
    };
  }
}

class FakeSocket {
  readonly sent: Array<Record<string, unknown>> = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  readyState = 1;

  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }
  emit(event: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

describe("Control runtime Analysis Mode WebRTC hot-swap", () => {
  test("executes Enter and Exit hot-swaps via /v1/openai/calls while preserving camera, traces, and coordinator, and validates invalid swap requests", async () => {
    const ledger = new Ledger(":memory:");
    const manager = new FakeOperatorManager(new FakeOperator());
    const affectTrace = new AffectTraceRing();
    const spatialTrace = new SpatialTraceRing();
    const flightRecorder = new SessionFlightRecorder();
    closers.push(async () => {
      flightRecorder.close();
    });
    const cameraClosedSessions: string[] = [];
    const cameraAffectClosedSessions: string[] = [];
    const sockets: FakeSocket[] = [];
    let providerSeq = 0;
    let holdNextOffer: ReturnType<typeof Promise.withResolvers<void>> | undefined;

    let runtimeRef: Awaited<ReturnType<typeof createOperatorRuntime>> | undefined;
    const gateway = new OpenAiLiveGateway({
      apiKey: "test-key",
      onFunctionCall: () => {},
      timing: {
        userTurnGapMs: 15,
        assistantTurnGapMs: 15,
        reconnectMinMs: 10,
        reconnectMaxMs: 20,
      },
      onAnalysisModeChanged: (change) => runtimeRef?.recordVoiceAnalysisMode(change),
      onAnalysisQuestion: async (q) => await runtimeRef?.handleAnalysisQuestion(q),
      onTurn: (turn) => runtimeRef?.recordVoiceTurn(turn),
      fetch: async (_url, init) => {
        if (holdNextOffer) {
          const gate = holdNextOffer;
          holdNextOffer = undefined;
          await Promise.race([
            gate.promise,
            new Promise<void>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
                once: true,
              });
            }),
          ]);
        }
        const id = `live_rt_${++providerSeq}`;
        return new Response(
          JSON.stringify({
            session: { id },
            transport: { sdp: `v=0\r\ns=${id}\r\n` },
          }),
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

    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: manager,
      openAiRealtime: gateway,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer local-token" ? { kind: "admin" } : false,
      camera: {
        closeSession: (sessionId: string) => {
          cameraClosedSessions.push(sessionId);
        },
        closeConnection: () => {},
        closeAll: () => {},
        isActive: () => true,
      } as never,
      cameraAffect: {
        closeSession: (sessionId: string) => {
          cameraAffectClosedSessions.push(sessionId);
        },
        closeAll: () => {},
        sessionStatus: () => ({ active: false }),
      } as never,
      analysisMode: {
        model: OPERATOR_MODEL,
        affectTrace,
        spatialTrace,
        flightRecorder,
        brain: {
          createEphemeral: async () => new FakeOperator("analysis-brain"),
          discard: async () => {},
        },
      },
    });
    runtimeRef = runtime;
    closers.push(async () => {
      gateway.closeAll();
      await runtime.close();
      ledger.close();
    });

    // Connect a local desktop control socket to establish the session & epoch.
    const ws = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      headers: { Authorization: "Bearer local-token", "x-client-id": "desktop-1" },
    } as never);
    closers.push(async () => {
      ws.close();
    });

    const sessionReady = Promise.withResolvers<{ sessionId: string; connectionEpoch: number }>();
    const modeEvents: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", ({ data }) => {
      const msg = JSON.parse(String(data)) as Record<string, unknown>;
      if (msg.type === "session") {
        sessionReady.resolve({
          sessionId: String(msg.sessionId),
          connectionEpoch: Number(msg.connectionEpoch),
        });
      } else if (msg.type === "event") {
        const ev = msg.event as Record<string, unknown>;
        if (ev.type === "VoiceAnalysisModeChanged")
          modeEvents.push(ev.payload as Record<string, unknown>);
      }
    });
    await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
    ws.send(
      JSON.stringify({
        type: "start",
        sessionId: "sess-swap-rt",
        provider: "openai",
        owner: "desktop",
      }),
    );
    const { sessionId, connectionEpoch } = await sessionReady.promise;

    const authHeaders = {
      Authorization: "Bearer local-token",
      "Content-Type": "application/json",
    };

    // Start initial call advertising supportsAnalysisSwap: true.
    const startRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sessionId,
        connectionEpoch,
        sdp: "v=0\r\n",
        supportsAnalysisSwap: true,
      }),
    });
    expect(startRes.status).toBe(200);
    expect(await startRes.json()).toEqual({
      answerSdp: "v=0\r\ns=live_rt_1\r\n",
      outputGainDb: 6,
    });

    // Seed RAM-only telemetry that must survive across Enter & Exit hot-swaps.
    affectTrace.record(sessionId, { triggerReason: "frame_tick", baselineReady: true });
    spatialTrace.record(sessionId, { kind: "pose", pose: { headingDeg: 90 } });
    flightRecorder.record("turn", { session: sessionId, role: "user", text: "hi" });

    // Validation rejects bad swap requests with 400.
    const badDirection = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sessionId,
        connectionEpoch,
        sdp: "v=0\r\n",
        analysisSwap: "bogus",
      }),
    });
    expect(badDirection.status).toBe(400);

    const badGenWithoutSwap = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sessionId,
        connectionEpoch,
        sdp: "v=0\r\n",
        swapGeneration: 1,
      }),
    });
    expect(badGenWithoutSwap.status).toBe(400);

    // Enter Analysis Mode via HTTP endpoint -> publishes VoiceAnalysisModeChanged with swap: "enter".
    const enterToggle = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/sessions/${encodeURIComponent(sessionId)}/analysis-mode`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ connectionEpoch, active: true }),
      },
    );
    expect(enterToggle.status).toBe(200);
    await Bun.sleep(25);
    expect(modeEvents).toContainEqual({ active: true, swap: "enter", swapGeneration: 1 });

    // Perform Enter WebRTC hot-swap -> new provider session live_rt_2, zero session teardown!
    const enterSwapRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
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
    });
    expect(enterSwapRes.status).toBe(200);
    expect(await enterSwapRes.json()).toEqual({
      answerSdp: "v=0\r\ns=live_rt_2\r\n",
      outputGainDb: 6,
    });
    expect(cameraClosedSessions).toEqual([]);
    expect(cameraAffectClosedSessions).toEqual([]);
    expect(affectTrace.query(sessionId, {}).retained).toBe(1);
    expect(spatialTrace.query(sessionId, {}).retained).toBe(1);
    expect(flightRecorder.query(sessionId, {}).retained).toBeGreaterThanOrEqual(1);
    expect(flightRecorder.query(sessionId, {}).events.some((event) => event.type === "turn")).toBe(
      true,
    );

    // Exit Analysis Mode -> publishes VoiceAnalysisModeChanged with swap: "exit".
    const exitToggle = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/sessions/${encodeURIComponent(sessionId)}/analysis-mode`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ connectionEpoch, active: false, forget: false }),
      },
    );
    expect(exitToggle.status).toBe(200);
    await Bun.sleep(25);
    expect(modeEvents).toContainEqual({ active: false, swap: "exit", swapGeneration: 2 });

    // Perform Exit WebRTC hot-swap -> new clean normal session live_rt_3, still zero teardown!
    const exitSwapRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sessionId,
        connectionEpoch,
        sdp: "v=0\r\n",
        supportsAnalysisSwap: true,
        analysisSwap: "exit",
        swapGeneration: 2,
      }),
    });
    expect(exitSwapRes.status).toBe(200);
    expect(await exitSwapRes.json()).toEqual({
      answerSdp: "v=0\r\ns=live_rt_3\r\n",
      outputGainDb: 6,
    });
    expect(cameraClosedSessions).toEqual([]);
    expect(cameraAffectClosedSessions).toEqual([]);
    expect(affectTrace.query(sessionId, {}).retained).toBe(1);
    expect(spatialTrace.query(sessionId, {}).retained).toBe(1);
    expect(flightRecorder.query(sessionId, {}).retained).toBeGreaterThanOrEqual(1);
    expect(flightRecorder.query(sessionId, {}).events.some((event) => event.type === "turn")).toBe(
      true,
    );

    // Hangup mid-swap must abort the pending swap AND close the active outgoing call cleanly!
    const reenterToggle = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/sessions/${encodeURIComponent(sessionId)}/analysis-mode`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ connectionEpoch, active: true }),
      },
    );
    expect(reenterToggle.status).toBe(200);
    holdNextOffer = Promise.withResolvers<void>();
    const pendingSwap = fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sessionId,
        connectionEpoch,
        sdp: "v=0\r\n",
        supportsAnalysisSwap: true,
        analysisSwap: "enter",
        swapGeneration: 3,
      }),
    });
    await Bun.sleep(20);
    const hangupRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "DELETE",
      headers: authHeaders,
      body: JSON.stringify({ sessionId, connectionEpoch }),
    });
    expect(hangupRes.status).toBe(200);
    expect(await hangupRes.json()).toEqual({ closed: true });
    const swapAfterHangup = await pendingSwap;
    expect(swapAfterHangup.ok).toBe(false);
    expect(cameraClosedSessions).toEqual([sessionId]);
    expect(cameraAffectClosedSessions).toEqual([sessionId]);
    expect(affectTrace.query(sessionId, {}).retained).toBe(0);
    expect(
      gateway.isCallActive({ voiceSessionId: sessionId, providerSessionId: "live_rt_3" }),
    ).toBe(false);
  });

  test("defers late-outcome delivery during Analysis Mode until Exit swap completes and exposes formatted callCost in inspect_session_state", async () => {
    const ledger = new Ledger(":memory:");
    ledger.operatorDriver = "t3";
    const operator = new FakeOperator();
    const manager = new FakeOperatorManager(operator);
    const sockets: FakeSocket[] = [];
    let providerSeq = 0;
    let runtimeRef: Awaited<ReturnType<typeof createOperatorRuntime>> | undefined;
    let capturedSessionState: Record<string, unknown> | undefined;

    const gateway = new OpenAiLiveGateway({
      apiKey: "test-key",
      onFunctionCall: () => {},
      timing: {
        userTurnGapMs: 15,
        assistantTurnGapMs: 15,
        reconnectMinMs: 10,
        reconnectMaxMs: 20,
      },
      onAnalysisModeChanged: (change) => runtimeRef?.recordVoiceAnalysisMode(change),
      onAnalysisQuestion: async (q) => await runtimeRef?.handleAnalysisQuestion(q),
      onTurn: (turn) => runtimeRef?.recordVoiceTurn(turn),
      fetch: async () => {
        const id = `live_defer_${++providerSeq}`;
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

    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: manager,
      openAiRealtime: gateway,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer local-token" ? { kind: "admin" } : false,
      analysisMode: {
        model: OPERATOR_MODEL,
        brain: {
          createEphemeral: async () => {
            return {
              target: { projectId: "/project", threadId: "ephemeral-1", model: OPERATOR_MODEL },
              async dispatch(action, context) {
                if (action.kind === "prompt" && context?.tools) {
                  capturedSessionState = (await context.tools.invoke(
                    "inspect_session_state",
                    {},
                    { toolCallId: "tc-1" },
                  )) as Record<string, unknown>;
                }
                return { kind: "accepted", commandId: action.commandId };
              },
              async reconcile() {
                return undefined;
              },
              async events() {
                return {
                  [Symbol.asyncIterator]: () => {
                    let step = 0;
                    return {
                      async next() {
                        if (step === 0) {
                          step = 1;
                          return {
                            done: false as const,
                            value: {
                              kind: "assistant-text" as const,
                              eventId: "ev-analysis-text-1",
                              threadId: "ephemeral-1",
                              messageID: "msg-analysis-1",
                              text: "Done.",
                              finalized: true as const,
                            },
                          };
                        }
                        if (step === 1) {
                          step = 2;
                          return {
                            done: false as const,
                            value: {
                              kind: "completed" as const,
                              eventId: "ev-analysis-done-1",
                              threadId: "ephemeral-1",
                              summary: "Done.",
                            },
                          };
                        }
                        return { done: true as const, value: undefined };
                      },
                    };
                  },
                };
              },
            };
          },
          discard: async () => {},
        },
      },
    });
    runtimeRef = runtime;
    closers.push(async () => {
      gateway.closeAll();
      await runtime.close();
      ledger.close();
    });

    const ws = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      headers: { Authorization: "Bearer local-token", "x-client-id": "desktop-2" },
    } as never);
    closers.push(async () => {
      ws.close();
    });
    const sessionReady = Promise.withResolvers<{ sessionId: string; connectionEpoch: number }>();
    const deliveries: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", ({ data }) => {
      const msg = JSON.parse(String(data)) as Record<string, unknown>;
      if (msg.type === "session") {
        sessionReady.resolve({
          sessionId: String(msg.sessionId),
          connectionEpoch: Number(msg.connectionEpoch),
        });
      } else if (msg.type === "client.delivery") {
        const payload = (msg.delivery as { payload?: { kind?: string } } | undefined)?.payload;
        if (payload?.kind === "late_outcome") deliveries.push(msg);
      } else if (msg.type === "client.delivery.batch") {
        const items = (msg.deliveries as Array<{ payload?: { kind?: string } }> | undefined) ?? [];
        for (const item of items) {
          if (item.payload?.kind === "late_outcome")
            deliveries.push(item as unknown as Record<string, unknown>);
        }
      }
    });
    await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
    ws.send(
      JSON.stringify({
        type: "start",
        sessionId: "sess-defer-rt",
        provider: "openai",
        owner: "desktop",
      }),
    );
    const { sessionId, connectionEpoch } = await sessionReady.promise;
    const authHeaders = {
      Authorization: "Bearer local-token",
      "Content-Type": "application/json",
    };

    const startRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sessionId,
        connectionEpoch,
        sdp: "v=0\r\n",
        supportsAnalysisSwap: true,
      }),
    });
    expect(startRes.status).toBe(200);

    // Start a real operator task from pre-Analysis call live_defer_1.
    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: sessionId,
      providerSessionId: "live_defer_1",
      providerCallId: "call-bg-1",
      name: "delegate_to_operator",
      instruction: "Run background check",
    });
    await Bun.sleep(25);
    expect(operator.actions.some((action) => action.kind === "prompt")).toBe(true);

    // Enter Analysis Mode & swap to bare Dolores session (live_defer_2).
    const enterRes = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/sessions/${encodeURIComponent(sessionId)}/analysis-mode`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ connectionEpoch, active: true }),
      },
    );
    expect(enterRes.status).toBe(200);
    const enterSwap = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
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
    });
    expect(enterSwap.status).toBe(200);

    // Emit realistic bare Dolores announcement + spoken Analysis Q&A turns on sockets[1]
    // so session_events records real UserTurnFinal/AssistantTurnFinal (with analysis: true).
    const analysisSocket = sockets[1]!;
    analysisSocket.emit({
      type: "session.output_transcript.delta",
      event_id: "ev-dolores-active",
      delta: "Analysis mode active.",
      start_ms: 100,
      end_ms: 400,
    });
    await Bun.sleep(35);
    analysisSocket.emit({
      type: "session.input_transcript.delta",
      event_id: "ev-dolores-q",
      delta: "How much did this call cost?",
      start_ms: 600,
      end_ms: 900,
    });
    await Bun.sleep(45);
    const callCost = (capturedSessionState as { callCost?: Record<string, unknown> } | undefined)
      ?.callCost;
    expect(callCost?.callCostFormatted).toBe("0 cents");
    expect(callCost?.callDurationFormatted).toBe("0 seconds");
    const replayTools = (capturedSessionState as { availableReplayTools?: string[] } | undefined)
      ?.availableReplayTools;
    const boundSessionTools = (capturedSessionState as { boundSessionTools?: string[] } | undefined)
      ?.boundSessionTools;
    const voiceCallControls = (
      capturedSessionState as {
        voiceCallControls?: {
          endVoiceCallBoundOnOperator: boolean;
          gatewayHangupRoutingEnabled: boolean;
          spokenFarewellClientActive: boolean;
        };
      }
    )?.voiceCallControls;
    expect(replayTools).not.toContain("end_voice_call");
    expect(boundSessionTools).toContain("end_voice_call");
    expect(voiceCallControls).toEqual({
      endVoiceCallBoundOnOperator: true,
      gatewayHangupRoutingEnabled: true,
      spokenFarewellClientActive: true,
    });

    analysisSocket.emit({
      type: "session.output_transcript.delta",
      event_id: "ev-dolores-a",
      delta: "Done.",
      start_ms: 1000,
      end_ms: 1200,
    });
    await Bun.sleep(35);

    // Complete the pre-Analysis operator task while still in Analysis Mode!
    operator.emit({
      kind: "assistant-text",
      eventId: "ev-op-text-1",
      threadId: operator.target.threadId,
      messageID: "msg-op-1",
      text: "Background build finished.",
      finalized: true,
    });
    operator.emit({
      kind: "completed",
      eventId: "ev-op-done-1",
      threadId: operator.target.threadId,
    });
    await Bun.sleep(40);
    // Must NOT deliver into bare Dolores while Analysis Mode is active!
    expect(deliveries).toEqual([]);

    // Exit Analysis Mode and complete Exit swap -> Analysis turns (analysis: true) must NOT supersede
    // the deferred pre-Analysis late outcome, which drains cleanly on Exit!
    const exitRes = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/sessions/${encodeURIComponent(sessionId)}/analysis-mode`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ connectionEpoch, active: false }),
      },
    );
    expect(exitRes.status).toBe(200);
    const exitSwap = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sessionId,
        connectionEpoch,
        sdp: "v=0\r\n",
        supportsAnalysisSwap: true,
        analysisSwap: "exit",
        swapGeneration: 2,
      }),
    });
    expect(exitSwap.status).toBe(200);
    await Bun.sleep(40);
    expect(deliveries.length).toBeGreaterThanOrEqual(1);
  });

  test("defers pre-Enter-swap terminal callback until Enter swap materializes it and Exit swap delivers it", async () => {
    const ledger = new Ledger(":memory:");
    ledger.operatorDriver = "t3";
    const operator = new FakeOperator();
    const manager = new FakeOperatorManager(operator);
    const sockets: FakeSocket[] = [];
    let providerSeq = 0;
    let runtimeRef: Awaited<ReturnType<typeof createOperatorRuntime>> | undefined;

    const gateway = new OpenAiLiveGateway({
      apiKey: "test-key",
      onFunctionCall: () => {},
      timing: {
        userTurnGapMs: 15,
        assistantTurnGapMs: 15,
        reconnectMinMs: 10,
        reconnectMaxMs: 20,
      },
      onAnalysisModeChanged: (change) => runtimeRef?.recordVoiceAnalysisMode(change),
      onAnalysisQuestion: async (q) => await runtimeRef?.handleAnalysisQuestion(q),
      onTurn: (turn) => runtimeRef?.recordVoiceTurn(turn),
      fetch: async () => {
        const id = `live_preswap_${++providerSeq}`;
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

    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: manager,
      openAiRealtime: gateway,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer local-token" ? { kind: "admin" } : false,
      analysisMode: {
        model: OPERATOR_MODEL,
        brain: {
          createEphemeral: async () => new FakeOperator("ephemeral-preswap"),
          discard: async () => {},
        },
      },
    });
    runtimeRef = runtime;
    closers.push(async () => {
      gateway.closeAll();
      await runtime.close();
      ledger.close();
    });

    const ws = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      headers: { Authorization: "Bearer local-token", "x-client-id": "desktop-3" },
    } as never);
    closers.push(async () => {
      ws.close();
    });
    const sessionReady = Promise.withResolvers<{ sessionId: string; connectionEpoch: number }>();
    const lateDeliveries: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", ({ data }) => {
      const msg = JSON.parse(String(data)) as Record<string, unknown>;
      if (msg.type === "session") {
        sessionReady.resolve({
          sessionId: String(msg.sessionId),
          connectionEpoch: Number(msg.connectionEpoch),
        });
      } else if (msg.type === "client.delivery") {
        const payload = (msg.delivery as { payload?: { kind?: string } } | undefined)?.payload;
        if (payload?.kind === "late_outcome") lateDeliveries.push(msg);
      } else if (msg.type === "client.delivery.batch") {
        const items = (msg.deliveries as Array<{ payload?: { kind?: string } }> | undefined) ?? [];
        for (const item of items) {
          if (item.payload?.kind === "late_outcome")
            lateDeliveries.push(item as unknown as Record<string, unknown>);
        }
      }
    });
    await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
    ws.send(
      JSON.stringify({
        type: "start",
        sessionId: "sess-preswap-rt",
        provider: "openai",
        owner: "desktop",
      }),
    );
    const { sessionId, connectionEpoch } = await sessionReady.promise;
    const authHeaders = {
      Authorization: "Bearer local-token",
      "Content-Type": "application/json",
    };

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

    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: sessionId,
      providerSessionId: "live_preswap_1",
      providerCallId: "call-pre-1",
      name: "delegate_to_operator",
      instruction: "Check staging logs",
    });
    await Bun.sleep(25);

    // Enter Analysis Mode, then complete the task BEFORE the Enter swap POST runs!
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
    const socket1SentBeforeDone = sockets[0]!.sent.length;
    operator.emit({
      kind: "assistant-text",
      eventId: "ev-pre-text-1",
      threadId: operator.target.threadId,
      messageID: "msg-pre-1",
      text: "Staging logs are clean.",
      finalized: true,
    });
    operator.emit({
      kind: "completed",
      eventId: "ev-pre-done-1",
      threadId: operator.target.threadId,
    });
    await Bun.sleep(40);
    // Must NOT speak into the muted/outgoing pre-swap session!
    expect(
      sockets[0]!.sent
        .slice(socket1SentBeforeDone)
        .some(
          (m) => m.type === "session.commentary.append" && String(m.content).includes("Staging"),
        ),
    ).toBe(false);
    expect(lateDeliveries).toEqual([]);

    // Enter swap materializes the held terminal delegation cleanly (still hidden while in Analysis Mode).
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
    await Bun.sleep(30);
    expect(lateDeliveries).toEqual([]);

    // Exit Analysis Mode & Exit swap -> now delivered cleanly!
    expect(
      (
        await fetch(
          `http://127.0.0.1:${runtime.port}/v1/sessions/${encodeURIComponent(sessionId)}/analysis-mode`,
          {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ connectionEpoch, active: false }),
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
            analysisSwap: "exit",
            swapGeneration: 2,
          }),
        })
      ).status,
    ).toBe(200);
    await Bun.sleep(40);
    expect(lateDeliveries.length).toBeGreaterThanOrEqual(1);
  });

  test("broadcasts analysis-mode.readout over control WS before readout commentary and wires plain Exit takeaway", async () => {
    const ledger = new Ledger(":memory:");
    ledger.operatorDriver = "t3";
    const operator = new FakeOperator();
    const manager = new FakeOperatorManager(operator);
    const sockets: FakeSocket[] = [];
    const createBodies: Array<{ session?: { input?: Array<Record<string, unknown>> } }> = [];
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
      fetch: async (_url, init) => {
        if (init?.body && typeof init.body === "string") {
          createBodies.push(JSON.parse(init.body));
        }
        const id = `live_rt_readout_${++providerSeq}`;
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

    const ephemeralBrain = {
      target: { threadId: "ephemeral-readout" },
      async dispatch(action: { kind: string; commandId: string }) {
        return { kind: "accepted" as const, commandId: action.commandId };
      },
      async events() {
        return {
          async *[Symbol.asyncIterator]() {
            yield {
              kind: "assistant-text" as const,
              text: "Camera was off, so I saw nothing.",
            };
            yield { kind: "completed" as const };
          },
        };
      },
    };
    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: manager,
      openAiRealtime: gateway,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer local-token" ? { kind: "admin" } : false,
      analysisMode: {
        model: OPERATOR_MODEL,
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
      ledger.close();
    });

    const ws = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      headers: { Authorization: "Bearer local-token", "x-client-id": "desktop-4" },
    } as never);
    closers.push(async () => {
      ws.close();
    });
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
        sessionId: "sess-rt-readout",
        provider: "openai",
        owner: "desktop",
      }),
    );
    const { sessionId, connectionEpoch } = await sessionReady.promise;
    const authHeaders = {
      Authorization: "Bearer local-token",
      "Content-Type": "application/json",
    };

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
    analysisSocket.emit({
      type: "session.input_transcript.delta",
      event_id: "rt-u1",
      start_ms: 100,
      end_ms: 200,
      delta: "Why did you say that?",
    });
    analysisSocket.emit({ type: "session.input_audio.speech_stopped" });
    await Bun.sleep(80);

    expect(readoutSignals).toHaveLength(1);
    expect(readoutSignals[0]).toMatchObject({
      type: "analysis-mode.readout",
      sessionId,
      connectionEpoch,
    });

    expect(
      (
        await fetch(
          `http://127.0.0.1:${runtime.port}/v1/sessions/${encodeURIComponent(sessionId)}/analysis-mode`,
          {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ connectionEpoch, active: false, forget: false }),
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
            analysisSwap: "exit",
            swapGeneration: 2,
          }),
        })
      ).status,
    ).toBe(200);
    const exitPayload = JSON.stringify(createBodies.at(-1)?.session?.input ?? []);
    expect(exitPayload).toContain("<<<takeaway");
    expect(exitPayload).toContain("Camera was off, so I saw nothing.");
  });
});
