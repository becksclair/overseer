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
  constructor(threadId = "operator-session") {
    this.target = { projectId: "/project", threadId, model: OPERATOR_MODEL };
  }
  async dispatch(action: OperatorAction): Promise<OperatorResult> {
    return { kind: "accepted", commandId: action.commandId };
  }
  async reconcile(): Promise<OperatorResult | undefined> {
    return undefined;
  }
  async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
    return {
      [Symbol.asyncIterator]: () => ({
        async next() {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { done: true as const, value: undefined };
        },
      }),
    };
  }
}

class FakeOperatorManager implements OperatorManagerContract {
  readonly projectId = "/project";
  readonly operators = new Map<string, FakeOperator>();
  constructor(private readonly primary: FakeOperator) {}
  async create(
    voiceSessionId: string,
    threadGeneration: number,
    _model: OperatorModelSelection,
    _runtimeMode: OperatorThreadMode,
  ): Promise<OperatorContract> {
    const op = new FakeOperator(`operator-${voiceSessionId}-g${threadGeneration}`);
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
    expect(await startRes.json()).toEqual({ answerSdp: "v=0\r\ns=live_rt_1\r\n" });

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
    expect(await enterSwapRes.json()).toEqual({ answerSdp: "v=0\r\ns=live_rt_2\r\n" });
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
    expect(await exitSwapRes.json()).toEqual({ answerSdp: "v=0\r\ns=live_rt_3\r\n" });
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
});
