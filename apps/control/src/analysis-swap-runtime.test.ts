import { afterEach, describe, expect, spyOn, test } from "bun:test";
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
import { intentSnapshot, OpenAiLiveGateway, type CausalObserver } from "@overseer/provider-openai";
import { SessionFlightRecorder } from "./analysis-flight-recorder.ts";
import { SpatialTraceRing } from "./analysis-spatial-trace.ts";
import { CameraSessions } from "./camera-sessions.ts";
import { Ledger } from "./ledger.ts";
import { configureHindsight } from "./hindsight-daemon.ts";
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

test.each(["exit", "forget", "reconnect"])(
  "Analysis questions replay an observed intent without dispatching work and reject results after %s",
  async (change) => {
    const ledger = new Ledger(":memory:");
    const sessionId = "replay-owner".padEnd(160, "x");
    const providerSessionId = "replay-provider";
    const primary = new FakeOperator();
    const stop = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const input: string[] = [];
    const results: unknown[] = [];
    const scratchpadResults: unknown[] = [];
    let observe: CausalObserver | undefined;
    let actions = 0;
    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: new FakeOperatorManager(primary),
      authenticate: () => ({ kind: "admin" }),
      openAiRealtime: {
        setCausalObserver: (sink) => {
          observe = sink;
        },
        createCall: async () => ({ answerSdp: "v=0\r\n", providerSessionId }),
        waitUntilConnected: async () => {},
        sendFunctionOutput: async () => {
          actions++;
        },
        closeCall() {},
        closeAll() {},
      },
      analysisMode: {
        model: OPERATOR_MODEL,
        classify: async ({ dialogue, onAnswer }) => {
          input.push(dialogue[0]!.text);
          if (input.length === 2) {
            started.resolve();
            await stop.promise;
          }
          onAnswer?.({ choice: "none", confidence: 0.96, probabilities: {} });
          return "none";
        },
        brain: {
          discard: async () => {},
          createEphemeral: async () => {
            const brain = new FakeOperator("ephemeral-analysis");
            return {
              target: brain.target,
              events: (signal) => brain.events(signal),
              reconcile: () => brain.reconcile(),
              async dispatch(action, context) {
                if (action.kind === "prompt" && context?.tools) {
                  const call = { toolCallId: "simulation" };
                  const { turn } = (await context.tools.invoke("inspect_turn", {}, call)) as {
                    turn: { turnId: string; decisions: { evidenceId: string }[] };
                  };
                  const target = { turnId: turn.turnId, decisionId: turn.decisions[0]!.evidenceId };
                  if (results.length === 0) {
                    const pinned = await context.tools.invoke(
                      "pin_analysis_finding",
                      { label: "Temporary", summary: "Private probe" },
                      call,
                    );
                    const selected = await context.tools.invoke(
                      "select_analysis_turn",
                      { turnId: turn.turnId, view: "inspector" },
                      call,
                    );
                    const discarded = await context.tools.invoke(
                      "discard_analysis_finding",
                      { discardAll: true },
                      call,
                    );
                    scratchpadResults.push(pinned, selected, discarded);
                  }
                  results.push(
                    await context.tools.invoke(
                      "replay_decision",
                      { ...target, wording: "What does the word branch mean?" },
                      call,
                    ),
                  );
                  results.push(
                    await context.tools.invoke(
                      "simulate_policy",
                      { ...target, threshold: 0.9 },
                      call,
                    ),
                  );
                  brain.emit({
                    kind: "assistant-text",
                    eventId: "t",
                    threadId: "ephemeral-analysis",
                    messageID: "m",
                    text: "Done.",
                    finalized: true,
                  });
                  brain.emit({
                    kind: "completed",
                    eventId: "d",
                    threadId: "ephemeral-analysis",
                  });
                }
                return { kind: "accepted", commandId: action.commandId };
              },
            };
          },
        },
      },
    });
    closers.push(async () => {
      stop.resolve();
      await runtime.close();
      ledger.close();
    });

    const ws = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      headers: { "x-client-id": "desktop-replay" },
    } as never);
    closers.unshift(async () => ws.close());
    const ready = Promise.withResolvers<number>();
    ws.addEventListener("message", ({ data }) => {
      const msg = JSON.parse(String(data));
      if (msg.type === "session") ready.resolve(msg.connectionEpoch);
    });
    ws.addEventListener(
      "open",
      () =>
        ws.send(JSON.stringify({ type: "start", provider: "openai", owner: "desktop", sessionId })),
      { once: true },
    );
    const connectionEpoch = await ready.promise;
    const res = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, connectionEpoch, sdp: "v=0\r\n" }),
    });
    expect(res.status, await res.text()).toBe(200);

    const heardTranscript = "Which git branch is the overseer project on right now?";
    const sink = observe!({ sessionId, heardTranscript, startedAtMs: Date.now() })!;
    sink({
      type: "decision",
      decision: {
        kind: "intent",
        choice: "delegate",
        confidence: 0.83,
        outcome: "delegate",
        configSnapshot: intentSnapshot({
          dialogue: [{ role: "user", text: heardTranscript }],
          allowHangup: true,
        }),
      },
    });
    sink({ type: "status", status: "completed" });

    const call = { voiceSessionId: sessionId, providerSessionId };
    const mode = (eventId: string, active: boolean) =>
      runtime.recordVoiceAnalysisMode({
        ...call,
        eventId,
        active,
        forget: !active && change === "forget",
        source: "ui",
      });
    mode("enter", true);
    const ask = () =>
      runtime.handleAnalysisQuestion({
        ...call,
        text: "Compare the intent and gate for: What does the word branch mean?",
      });
    expect(await ask()).toBe("Done.");
    expect(scratchpadResults).toMatchObject([{ ok: true }, { ok: true }, { ok: true }]);
    expect(results).toMatchObject([
      {
        ok: true,
        simulation: {
          originalChoice: "delegate",
          simulatedChoice: "none",
          simulatedConfidence: 0.96,
        },
      },
      {
        ok: true,
        simulation: { originalChoice: "delegate", method: "recorded_score", gatePassed: false },
      },
    ]);
    expect(input).toEqual(["What does the word branch mean?"]);

    const pending = ask();
    await started.promise;
    const frames: Record<string, any>[] = [];
    const resumed = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      headers: { "x-client-id": "desktop-replay-next" },
    } as never);
    closers.unshift(async () => resumed.close());
    const waitFrame = async (predicate: (msg: Record<string, any>) => boolean) => {
      for (let i = 0; i < 200; i++) {
        const frame = frames.findLast(predicate);
        if (frame) return frame;
        await Bun.sleep(5);
      }
      throw new Error(
        "Missing frame: " + JSON.stringify(frames.map((m) => [m.type, m.ok, m.reason, m.revision])),
      );
    };
    resumed.addEventListener("message", ({ data }) => frames.push(JSON.parse(String(data))));
    if (change === "reconnect") {
      await new Promise((resolve) => resumed.addEventListener("open", resolve, { once: true }));
      resumed.send(
        JSON.stringify({ type: "resume", sessionId, provider: "openai", owner: "desktop" }),
      );
      await waitFrame((m) => m.type === "session" && m.connectionEpoch > connectionEpoch);
    } else {
      mode(change, false);
      mode("re-enter", true);
    }
    stop.resolve();
    await pending;
    expect(results.slice(2)).toMatchObject([{ ok: false }, { ok: false }]);
    if (change === "reconnect") {
      expect(await ask()).toBe("Done.");
      expect(results.slice(4)).toMatchObject([{ ok: true }, { ok: true }]);
      const view = await waitFrame(
        (m) => m.type === "analysis-mode.companion" && m.simulations?.length === 2,
      );
      const act = async (frame: Record<string, any>, action: unknown, override = {}) => {
        const requestId = crypto.randomUUID();
        const { analysisEpoch, revision, selectedTurnId: turnId } = frame;
        resumed.send(
          JSON.stringify({
            type: "analysis-mode.action",
            requestId,
            sessionId,
            connectionEpoch: frame.connectionEpoch,
            analysisEpoch,
            revision,
            turnId,
            action,
            ...override,
          }),
        );
        return await waitFrame(
          (m) => m.type === "analysis-mode.action.result" && m.requestId === requestId,
        );
      };
      const pin = { kind: "pin", label: "Blue Lantern", summary: "Synthetic private finding" };
      expect((await act(view, pin, { connectionEpoch })).ok).toBeFalse();
      expect((await act(view, pin, { analysisEpoch: view.analysisEpoch + 1 })).ok).toBeFalse();
      expect(await act(view, pin)).toMatchObject({ ok: true });
      const pinned = await waitFrame((m) => m.pins?.length === 1);
      expect(pinned.pins[0]).toMatchObject({ turnId: view.selectedTurnId, label: pin.label });
      expect((await act(view, pin)).ok).toBeFalse();
      const decisionId = view.simulations[0].decisionId;
      expect(
        await act(pinned, { kind: "simulate_policy", decisionId, threshold: 0.75 }),
      ).toMatchObject({ ok: true });
      const gate = await waitFrame((m) => m.simulations?.length === 3);
      expect(gate.simulations[0]).toMatchObject({ originalChoice: "delegate", gatePassed: true });
      expect(
        await act(gate, { kind: "replay_decision", decisionId, wording: "Define branch." }),
      ).toMatchObject({ ok: true });
      const estimated = await waitFrame((m) => m.simulations?.length === 4);
      expect(input.at(-1)).toBe("Define branch.");
      expect(
        await act(estimated, { kind: "discard", findingId: pinned.pins[0].findingId }),
      ).toMatchObject({ ok: true });
      await waitFrame((m) => m.revision > estimated.revision && !m.pins?.length);
      mode("done", false);
      const closed = await waitFrame((m) => m.type === "analysis-mode.companion" && !m.active);
      expect(closed.simulations?.length ?? 0).toBe(0);
      expect(JSON.stringify(ledger.replay(sessionId, 0))).not.toMatch(
        /Blue Lantern|Synthetic private finding|Define branch/,
      );
    }
    expect(primary.actions).toEqual([]);
    expect(actions).toBe(0);
    expect(JSON.stringify(ledger.replay(sessionId, 0))).not.toContain(
      "What does the word branch mean?",
    );
    expect(ledger.database.query("SELECT * FROM brain_transcript_entries").all()).toEqual([]);
  },
);

describe("Control runtime Analysis Mode WebRTC hot-swap", () => {
  test("executes Enter and Exit hot-swaps via /v1/openai/calls while preserving camera, traces, and coordinator, and validates invalid swap requests", async () => {
    const ledger = new Ledger(":memory:");
    const manager = new FakeOperatorManager(new FakeOperator());
    const spatialTrace = new SpatialTraceRing();
    const flightRecorder = new SessionFlightRecorder();
    closers.push(async () => {
      flightRecorder.close();
    });
    const cameraClosedSessions: string[] = [];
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
        activateProviderLeg: () => {},
        pauseProviderLeg: () => {},
        setStandby: () => {},
        isActive: () => true,
      } as never,
      analysisMode: {
        model: OPERATOR_MODEL,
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
    expect(
      runtime.analysisScratchpad!.pin(sessionId, {
        label: "teardown-pin",
        summary: "private-hangup",
      }).ok,
    ).toBe(true);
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
    expect(runtime.analysisScratchpad!.listPins(sessionId)).toEqual([]);
    expect(runtime.getAnalysisExitTakeaway(sessionId)).toBeUndefined();
    expect(ledger.database.serialize().toString()).not.toContain("private-hangup");
    expect(cameraClosedSessions).toEqual([sessionId]);
    expect(spatialTrace.query(sessionId, {}).retained).toBe(0);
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
    // Private turns must not advance the ordinary dialogue timeline.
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
      spokenFarewellClientActive: false,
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

  const exits = test.each([
    "ordinary",
    "selected",
    "forget",
    "forget-hangup",
    "stale",
    "stale-failed",
    "active-reset",
    "active-reset-failed",
    "closed",
    "recovery",
    "parked",
    "lazy-park",
    "sealed-timeout",
    "slow-failure",
    "recorded",
    "discard",
    "discard-one",
  ]);
  exits("broadcasts analysis-mode.readout before commentary and wires %s exit", async (mode) => {
    const ledger = new Ledger(":memory:");
    ledger.operatorDriver = "t3";
    const operator = new FakeOperator();
    const manager = new FakeOperatorManager(operator);
    const sockets: FakeSocket[] = [];
    const createBodies: Array<{ session?: { input?: Array<Record<string, unknown>> } }> = [];
    let providerSeq = 0;
    let runtimeRef: Awaited<ReturnType<typeof createOperatorRuntime>> | undefined;

    const diagnostics: unknown[] = [];
    let failNext = false;
    const checkVideo = ["lazy-park", "sealed-timeout", "slow-failure"].includes(mode);
    let videoClock = 1_000;
    const camera = new CameraSessions({
      note: () => false,
      providerSessionId: (id) => runtimeRef?.activeOpenAiProviderSessionId(id),
      now: () => videoClock,
    });
    const gateway = new OpenAiLiveGateway({
      apiKey: "test-key",
      onFunctionCall: (call) => {
        diagnostics.push(call);
      },
      recordCalls: mode === "recorded",
      onDiagnostic: (event) => diagnostics.push(event),
      // The judge's verdicts for the words these scenes speak. The Analysis Mode and recall
      // judges hear the caller's private words; the ordinary judge must never see them.
      classify: async (req) => {
        if (req.analysis !== "active" && req.analysis !== "recall") diagnostics.push(req);
        const text = req.dialogue.at(-1)?.text;
        if (req.analysis === "active" && text === "Kate, exit analysis mode and forget this.")
          return "analysis_forget";
        if (req.analysis === "recall" && text === "What labeled findings did we keep?")
          return "analysis_recall";
        return "none";
      },
      timing: {
        userTurnGapMs: 15,
        analysisQuestionGapMs: 15,
        assistantTurnGapMs: 15,
        callEndPlayoutBufferMs: 1,
        missedDelegationMs: 5,
        swapParkTimeoutMs:
          mode === "slow-failure"
            ? 150
            : mode === "parked" || mode === "sealed-timeout"
              ? 45
              : 15000,
        reconnectMinMs: 10,
        reconnectMaxMs: 20,
      },
      onAnalysisModeChanged: (change) => runtimeRef?.recordVoiceAnalysisMode(change),
      onAnalysisQuestion: async (q) => await runtimeRef?.handleAnalysisQuestion(q),
      getAnalysisExitTakeaway: (sessionId) => runtimeRef?.getAnalysisExitTakeaway(sessionId),
      onAnalysisSwapCancelled: (cancel) => runtimeRef?.handleAnalysisSwapCancelled(cancel),
      onAnalysisReadoutReady: (ready) => runtimeRef?.notifyAnalysisReadoutReady(ready),
      onTurn: (turn) => runtimeRef?.recordVoiceTurn(turn),
      fetch: async (_url, init) => {
        if (init?.body && typeof init.body === "string") {
          createBodies.push(JSON.parse(init.body));
        }
        if (failNext) {
          failNext = false;
          if (mode === "slow-failure") await Bun.sleep(85);
          return new Response("", { status: 500 });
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

    const memory = configureHindsight(
      ledger.database,
      {
        OVERSEER_HINDSIGHT_MCP_URL: "http://127.0.0.1/mcp/fixture/",
        OVERSEER_HINDSIGHT_CAPTURE: "1",
        OVERSEER_HINDSIGHT_FIXTURE_BANK: "fixture",
      },
      (message) => {
        throw new Error(message);
      },
    )!;
    const pinChanges: string[] = [];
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
      camera: checkVideo ? camera : undefined,
      hindsight: {
        bind: () => ({
          tools: [],
          invoke: async () => ({ kind: "unavailable" as const, reason: "fixture" }),
        }),
        beginLiveCapture: (id) => memory.beginLiveCapture(id),
      },
      analysisMode: {
        model: OPERATOR_MODEL,
        onPinsChanged: (id) => pinChanges.push(id),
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

    const post = (path: string, body: object) =>
      fetch(`http://127.0.0.1:${runtime.port}/v1/${path}`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ sessionId, connectionEpoch, ...body }),
      });
    const offer = (analysisSwap?: "enter" | "exit", swapGeneration?: number) =>
      post("openai/calls", {
        sdp: "v=0\r\n",
        supportsAnalysisSwap: true,
        analysisSwap,
        swapGeneration,
      });
    const toggle = (active: boolean, forget = false) =>
      post(`sessions/${encodeURIComponent(sessionId)}/analysis-mode`, { active, forget });
    expect((await offer()).status).toBe(200);
    const entry = await toggle(true);
    if (mode === "recorded") {
      expect(entry.ok).toBe(false);
      expect(await entry.text()).toMatch(/record/i);
      expect(gateway.isAnalysisMode(sessionId)).toBe(false);
      return;
    }
    expect(entry.status).toBe(200);
    expect((await offer("enter", 1)).status).toBe(200);
    await Bun.sleep(20);

    const analysisSocket = sockets.at(-1)!;
    analysisSocket.emit({
      type: "session.input_transcript.delta",
      event_id: "rt-u1",
      start_ms: 100,
      end_ms: 200,
      delta: "Inspect private-query-41.",
    });
    analysisSocket.emit({ type: "session.input_audio.speech_stopped" });
    await Bun.sleep(80);

    analysisSocket.emit({
      type: "session.output_transcript.delta",
      start_ms: 220,
      end_ms: 221,
      delta: "private-diagnosis-52",
    });
    await Bun.sleep(35);
    expect(readoutSignals).toHaveLength(1);
    expect(readoutSignals[0]).toMatchObject({
      type: "analysis-mode.readout",
      sessionId,
      connectionEpoch,
    });
    if (mode.startsWith("discard")) {
      const pad = runtime.analysisScratchpad!;
      expect(
        pad.pin(sessionId, { label: "Original", summary: "Camera was off, so I saw nothing." }).ok,
      ).toBe(true);
    }
    if (mode !== "ordinary" && mode !== "discard") {
      expect(
        runtime.analysisScratchpad!.pin(sessionId, {
          label: "Blue Lantern",
          summary: "Probe succeeded",
          certainty: "confirmed",
        }).ok,
      ).toBe(true);
    }

    const speak = (direction: "input" | "output", start: number, delta: string) =>
      sockets.at(-1)!.emit({
        type: `session.${direction}_transcript.delta`,
        start_ms: start,
        end_ms: start + 1,
        delta,
      });
    const privateData =
      /private-query-41|private-diagnosis-52|Blue Lantern|Probe succeeded|labeled findings|private-paraphrase-74|private-action-85|Camera was off|FORGET-CANARY|STALE-CANARY/iu;
    const assertClean = () => {
      expect(ledger.database.serialize().toString()).not.toMatch(privateData);
      expect(JSON.stringify([diagnostics, gateway.recentDialogue(sessionId, 12)])).not.toMatch(
        privateData,
      );
      const binding = ledger.operatorGeneration(sessionId)!;
      expect(
        JSON.stringify(
          runtime.captureContextSnapshot({
            snapshotId: "clean-check",
            voiceSessionId: sessionId,
            connectionEpoch,
            expectedThreadGeneration: binding.threadGeneration,
            expectedContextEpoch: binding.contextEpoch,
          }).snapshot,
        ),
      ).not.toMatch(privateData);
    };
    if (mode.startsWith("active-reset")) {
      speak("input", 240, "STALE-CANARY before reset");
      expect((await toggle(true)).ok).toBe(true);
      expect(runtime.analysisScratchpad!.listPins(sessionId)).toEqual([]);
      if (mode === "active-reset-failed") {
        failNext = true;
        expect((await offer("enter", 2)).ok).toBe(false);
      }
      await Bun.sleep(60);
      expect(readoutSignals).toHaveLength(1);
      speak("input", 270, "STALE-CANARY delayed input");
      await Bun.sleep(60);
      expect(readoutSignals).toHaveLength(1);
      expect(runtime.getAnalysisExitTakeaway(sessionId)).toBeUndefined();
      expect((await offer("enter", 2)).ok).toBe(true);
      speak("input", 300, "fresh question");
      await Bun.sleep(65);
      expect(readoutSignals).toHaveLength(2);
      expect(runtime.getAnalysisExitTakeaway(sessionId)).toContain("fresh question");
      assertClean();
      return;
    }
    if (mode === "recovery") {
      const response = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: authHeaders,
        body: JSON.stringify({ sessionId, connectionEpoch, reason: "media-recovery" }),
      });
      expect(response.ok).toBe(true);
      failNext = true;
      expect((await offer()).ok).toBe(false);
      expect(runtime.analysisScratchpad!.listPins(sessionId)).toEqual([]);
      expect(runtime.getAnalysisExitTakeaway(sessionId)).toBeUndefined();
      assertClean();
      return;
    }
    if (checkVideo) {
      const provider = runtime.activeOpenAiProviderSessionId(sessionId)!;
      const stats = async (swapGeneration: number, framesSent: number) => {
        ws.send(
          JSON.stringify({
            type: "client.live_video.stats",
            sessionId,
            connectionEpoch,
            swapGeneration,
            activeSource: "screen",
            stats: {
              bytesSent: framesSent * 1000,
              framesSent,
              framesEncoded: framesSent,
              fps: 10,
              codec: "video/H264",
              currentDirection: "sendonly",
            },
          }),
        );
        await Bun.sleep(15);
      };
      await stats(1, 10);
      expect(camera.isVideoTransmitting(sessionId)).toBeTrue();
      expect((await toggle(false, true)).ok).toBeTrue();
      if (mode === "lazy-park") {
        expect((await toggle(true)).ok).toBeTrue();
        runtime.analysisScratchpad!.pin(sessionId, {
          label: "parked",
          summary: "private-query-41",
        });
        const now = Date.now();
        const clock = spyOn(Date, "now").mockReturnValue(now + 7_500);
        try {
          analysisSocket.emit({ type: "session.closed" });
          clock.mockReturnValue(now + 15_001);
          ws.send(
            JSON.stringify({
              type: "client.analysis_swap.cancelled",
              sessionId,
              connectionEpoch,
              swapGeneration: 3,
            }),
          );
          await Bun.sleep(20);
          expect(runtime.analysisCompanion.isActive(sessionId)).toBeFalse();
          expect(runtime.analysisScratchpad!.listPins(sessionId)).toEqual([]);
        } finally {
          clock.mockRestore();
        }
      } else if (mode === "slow-failure") {
        analysisSocket.emit({ type: "session.closed" });
        failNext = true;
        expect((await offer("exit", 2)).ok).toBeFalse();
        // The failed offer grants a fresh gateway window, not a restorable peer.
        await Bun.sleep(30);
        expect(gateway.hasPendingAnalysisSwap(sessionId)).toBeTrue();
      } else {
        await Bun.sleep(130);
      }
      expect(camera.getVideoSenderState(sessionId)?.paused).toBeTrue();
      const billed = camera.videoActiveSeconds(sessionId, provider);
      await stats(1, 20);
      videoClock += 2_000;
      await stats(1, 30);
      expect(camera.isVideoTransmitting(sessionId)).toBeFalse();
      expect(camera.videoActiveSeconds(sessionId, provider)).toBe(billed);
      if (mode === "slow-failure") {
        expect((await offer("exit", 2)).ok).toBeTrue();
        await stats(2, 10);
      } else {
        expect(runtime.activeOpenAiProviderSessionId(sessionId)).toBeUndefined();
        expect((await offer()).ok).toBeTrue();
        await stats(0, 10);
      }
      expect(camera.isVideoTransmitting(sessionId)).toBeTrue();
      expect(runtime.activeOpenAiProviderSessionId(sessionId)).not.toBe(provider);
      return;
    }
    if (mode === "closed" || mode === "parked") {
      if (mode === "parked") {
        expect((await toggle(false, true)).ok).toBe(true);
        expect((await toggle(true)).ok).toBe(true);
        runtime.analysisScratchpad!.pin(sessionId, {
          label: "parked",
          summary: "private-query-41",
        });
      }
      expect(runtime.analysisCompanion.isActive(sessionId)).toBeTrue();
      analysisSocket.emit({ type: "session.closed" });
      if (mode === "parked") await Bun.sleep(90);
      expect(runtime.analysisCompanion.isActive(sessionId)).toBeFalse();
      expect(runtime.analysisScratchpad!.listPins(sessionId)).toEqual([]);
      expect(runtime.getAnalysisExitTakeaway(sessionId)).toBeUndefined();
      expect((await offer()).ok).toBe(true);
      assertClean();
      return;
    }
    if (mode.startsWith("forget")) {
      speak("input", 240, "Kate, exit analysis mode and forget this.");
      speak("output", 245, "FORGET-CANARY");
      if (mode === "forget-hangup") gateway.closeCall(sessionId);
      await Bun.sleep(50);
      assertClean();
      if (mode === "forget-hangup") return;
    } else {
      if (mode.startsWith("discard")) {
        const pad = runtime.analysisScratchpad!;
        pad.discard(sessionId, { findingId: pad.listPins(sessionId)[0]!.findingId });
        if (mode === "discard") expect(runtime.getAnalysisExitTakeaway(sessionId)).toBeUndefined();
        else
          expect(runtime.getAnalysisExitTakeaway(sessionId)).toBe(
            "[confirmed] Blue Lantern: Probe succeeded",
          );
      }
      if (mode.startsWith("stale")) speak("input", 240, "STALE-CANARY already open");
      expect((await toggle(false, mode.startsWith("stale"))).ok).toBe(true);
    }
    if (mode.startsWith("stale")) {
      expect((await toggle(true)).ok).toBe(true);
      if (mode === "stale-failed") {
        failNext = true;
        expect((await offer("enter", 3)).ok).toBe(false);
      }
      speak("input", 250, "STALE-CANARY");
      await Bun.sleep(65);
      expect(runtime.getAnalysisExitTakeaway(sessionId)).toBeUndefined();
      expect(readoutSignals).toHaveLength(1);
      expect((await offer("enter", 3)).ok).toBe(true);
      expect(runtime.analysisScratchpad!.listPins(sessionId)).toEqual([]);
      runtime.analysisScratchpad!.pin(sessionId, { label: "fresh", summary: "fresh pin" });
      analysisSocket.emit({ type: "session.closed" });
      expect(runtime.analysisScratchpad!.listPins(sessionId)).toHaveLength(1);
      assertClean();
      return;
    }
    expect((await offer("exit", 2)).ok).toBe(true);
    expect(JSON.stringify(createBodies.at(-1))).not.toMatch(privateData);
    expect(runtime.analysisScratchpad!.listPins(sessionId)).toEqual([]);
    expect(runtime.getAnalysisExitTakeaway(sessionId)).toBeUndefined();
    expect(pinChanges).toEqual(
      Array(mode === "ordinary" ? 0 : mode === "discard-one" ? 4 : 2).fill(sessionId),
    );

    if (mode === "selected" || mode === "ordinary" || mode === "discard-one") {
      speak("input", 300, "What labeled findings did we keep?");
      await Bun.sleep(55);
      expect(ledger.replay(sessionId, 0).events.at(-1)?.payload).toMatchObject({
        swap: "exit",
        swapGeneration: 3,
      });
      expect((await offer("exit", 3)).ok).toBe(true);
      const readout = JSON.stringify(createBodies.at(-1));
      expect(readout.includes("Camera was off, so I saw nothing.")).toBe(mode === "ordinary");
      expect(readout.includes("[confirmed] Blue Lantern: Probe succeeded")).toBe(
        mode !== "ordinary",
      );
      sockets.at(-1)!.emit({
        type: "session.function_call",
        name: "end_voice_call",
        arguments: { reason: "private-action-85" },
      });
      speak("output", 305, "private-paraphrase-74");
      await Bun.sleep(55);
      expect(ledger.replay(sessionId, 0).events.at(-1)?.payload).toMatchObject({
        swap: "exit",
        swapGeneration: 4,
      });
      expect((await offer("exit", 4)).ok).toBe(true);
      expect(JSON.stringify(createBodies.at(-1))).not.toMatch(privateData);
    }
    assertClean();
    expect(JSON.stringify(diagnostics)).not.toMatch(privateData);
    expect(
      ledger.database.query("SELECT COUNT(*) AS n FROM brain_transcript_entries").get(),
    ).toEqual({ n: 0 });
    expect(ledger.database.query("SELECT * FROM hindsight_live_queue").all()).toEqual([]);
    speak("input", 400, "ordinary-weather-96");
    await Bun.sleep(45);
    speak("output", 420, "ordinary-sunny-107");
    await Bun.sleep(45);
    const ordinary = ledger
      .replay(sessionId, 0)
      .events.filter(
        (event) => event.type === "UserTurnFinal" || event.type === "AssistantTurnFinal",
      );
    expect(ordinary.map((event) => event.payload.text)).toEqual([
      "ordinary-weather-96",
      "ordinary-sunny-107",
    ]);
    // The existing post-swap policy allows only the caller into automatic Hindsight
    // capture. Both ordinary turns still belong in the task tail and reconnect snapshot.
    gateway.closeCall(sessionId);
    expect(ledger.database.query("SELECT sequence FROM hindsight_live_queue").all()).toEqual([
      { sequence: ordinary[0]!.sequence },
    ]);
    const binding = ledger.operatorGeneration(sessionId)!;
    const { snapshot } = runtime.captureContextSnapshot({
      snapshotId: "openai-reconnect:clean",
      voiceSessionId: sessionId,
      connectionEpoch,
      expectedThreadGeneration: binding.threadGeneration,
      expectedContextEpoch: binding.contextEpoch,
    });
    expect(snapshot.dialogue.map((turn) => turn.text)).toEqual([
      "ordinary-sunny-107",
      "ordinary-weather-96",
    ]);
    ws.send(
      JSON.stringify({
        protocolVersion: 1,
        sessionId,
        provider: "openai",
        connectionEpoch,
        eventId: "tail-steer-event",
        commandId: "tail-steer-command",
        taskId: "tail-task",
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "TaskSteer",
        payload: { instruction: "Continue the plan", includeTranscriptTail: true },
      }),
    );
    for (let i = 0; i < 100 && !operator.actions.length; i++) await Bun.sleep(10);
    expect(operator.actions[0]).toMatchObject({
      kind: "prompt",
      transcriptTail: {
        items: [
          { role: "user", text: "ordinary-weather-96" },
          { role: "assistant", text: "ordinary-sunny-107" },
        ],
      },
    });
    // Scan all SQLite pages including raw event envelopes, snapshots and dispatch tails.
    const pages = ledger.database.serialize().toString();
    expect(pages).toContain("ordinary-sunny-107");
    expect(pages).not.toMatch(privateData);
    expect(JSON.stringify([operator.actions, diagnostics])).not.toMatch(privateData);
  });

  test("Neon review regressions (P0 #1, P0 #2, P1 #4): swap failure/retry/restore rollback, media-recovery swapGeneration reset, and screen-only disconnect/compaction/camera->screen sync", async () => {
    const ledger = new Ledger(":memory:");
    const manager = new FakeOperatorManager(new FakeOperator());
    const sockets: FakeSocket[] = [];
    let providerSeq = 0;
    let failNextCallCreate = false;
    let clock = 1_000;
    let runtimeRef: Awaited<ReturnType<typeof createOperatorRuntime>> | undefined;
    let gatewayRef: OpenAiLiveGateway | undefined;

    const cameras = new CameraSessions({
      note: (sessionId, note) => gatewayRef?.noteCamera(sessionId, note) ?? false,
      providerSessionId: (sessionId) => runtimeRef?.activeOpenAiProviderSessionId(sessionId),
      now: () => clock,
      videoMeterFlushMs: 1_000,
      onVideoSenderStopped: ({ sessionId, previousSource }) => {
        if (previousSource === "screen" && !cameras.isOn(sessionId)) {
          gatewayRef?.noteVideoTransmitting(sessionId, { active: false, source: "none" });
        }
      },
    });

    const gateway = new OpenAiLiveGateway({
      apiKey: "test-key",
      onFunctionCall: () => {},
      cameraOn: (sessionId) => cameras.isOn(sessionId),
      videoTransmitting: (sessionId) => cameras.isVideoTransmitting(sessionId),
      timing: {
        userTurnGapMs: 15,
        assistantTurnGapMs: 15,
        reconnectMinMs: 10,
        reconnectMaxMs: 20,
        swapParkTimeoutMs: 70,
      },
      onAnalysisModeChanged: (change) => runtimeRef?.recordVoiceAnalysisMode(change),
      onAnalysisSwapCancelled: (cancel) => runtimeRef?.handleAnalysisSwapCancelled(cancel),
      onAnalysisQuestion: async (q) => await runtimeRef?.handleAnalysisQuestion(q),
      onTurn: (turn) => runtimeRef?.recordVoiceTurn(turn),
      fetch: async () => {
        if (failNextCallCreate) {
          failNextCallCreate = false;
          return new Response(JSON.stringify({ error: { message: "private-offer-echo" } }), {
            status: 429,
            headers: { "retry-after": "0" },
          });
        }
        const id = `live_neon_${++providerSeq}`;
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
    gatewayRef = gateway;

    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: manager,
      openAiRealtime: gateway,
      camera: cameras,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer local-token" ? { kind: "admin" } : false,
      analysisMode: {
        model: OPERATOR_MODEL,
        brain: {
          createEphemeral: async () => new FakeOperator("analysis-brain-neon"),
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

    const openDesktopWs = async (clientId: string, requestedSessionId: string) => {
      const socket = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
        headers: { Authorization: "Bearer local-token", "x-client-id": clientId },
      } as never);
      closers.push(async () => {
        if (socket.readyState <= 1) socket.close();
      });
      const ready = Promise.withResolvers<{ sessionId: string; connectionEpoch: number }>();
      socket.addEventListener("message", ({ data }) => {
        const msg = JSON.parse(String(data)) as Record<string, unknown>;
        if (msg.type === "session") {
          ready.resolve({
            sessionId: String(msg.sessionId),
            connectionEpoch: Number(msg.connectionEpoch),
          });
        }
      });
      await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
      socket.send(
        JSON.stringify({
          type: "start",
          sessionId: requestedSessionId,
          provider: "openai",
          owner: "desktop",
        }),
      );
      return { socket, ...(await ready.promise) };
    };

    const authHeaders = {
      Authorization: "Bearer local-token",
      "Content-Type": "application/json",
    };

    const conn1 = await openDesktopWs("desktop-neon-1", "sess-neon-swap");
    const { sessionId, connectionEpoch } = conn1;

    // Start initial call on provider leg live_neon_1.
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
    await Bun.sleep(15);

    const sendStats = (
      socket: WebSocket,
      epoch: number,
      swapGeneration: number,
      activeSource: "screen" | "camera" | null,
      bytesSent?: number,
      framesSent?: number,
    ) => {
      socket.send(
        JSON.stringify({
          type: "client.live_video.stats",
          sessionId,
          connectionEpoch: epoch,
          swapGeneration,
          activeSource,
          stats:
            activeSource && bytesSent !== undefined && framesSent !== undefined
              ? {
                  bytesSent,
                  framesEncoded: framesSent,
                  framesSent,
                  fps: 10,
                  codec: "video/H264",
                  currentDirection: "sendonly",
                }
              : null,
        }),
      );
    };

    // Stream screen video on initial call (swapGeneration: 0).
    sendStats(conn1.socket, connectionEpoch, 0, "screen", 15_000, 10);
    await Bun.sleep(25);
    expect(cameras.isVideoTransmitting(sessionId)).toBe(true);

    // P0 #1 (a): Enter Analysis Mode triggers swap, but Desktop fails BEFORE calling /v1/openai/calls.
    // Gateway swapParkTimeoutMs (70ms) expires -> fires onAnalysisSwapCancelled -> clears swapInProgress & paused!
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
    await Bun.sleep(20);
    expect(cameras.isAnalysisSwapInProgress(sessionId)).toBe(true);
    expect(cameras.getVideoSenderState(sessionId)?.paused).toBe(true);

    await Bun.sleep(90);
    expect(cameras.isAnalysisSwapInProgress(sessionId)).toBe(false);
    expect(cameras.getVideoSenderState(sessionId)?.paused).toBe(false);

    // Resumed stats at swapGeneration: 0 MUST be accepted and meter cleanly!
    clock = 5_000;
    sendStats(conn1.socket, connectionEpoch, 0, "screen", 45_000, 30);
    await Bun.sleep(25);
    expect(cameras.isVideoTransmitting(sessionId)).toBe(true);

    // Exit requires a clean peer even if an older client asks to resume the private one.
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
    // A stale restore must not reopen a sealed source or its video metering.
    conn1.socket.send(
      JSON.stringify({
        type: "client.analysis_swap.cancelled",
        sessionId,
        connectionEpoch,
        swapGeneration: 2,
      }),
    );
    await Bun.sleep(10);
    expect(cameras.isAnalysisSwapInProgress(sessionId)).toBe(true);
    expect(cameras.getVideoSenderState(sessionId)?.paused).toBe(true);
    expect(gateway.hasPendingAnalysisSwap(sessionId)).toBe(true);
    const cleanExit = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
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
    expect(cleanExit.status).toBe(200);
    expect(cameras.isAnalysisSwapInProgress(sessionId)).toBe(false);

    clock = 9_000;
    sendStats(conn1.socket, connectionEpoch, 2, "screen", 80_000, 50);
    await Bun.sleep(25);
    expect(cameras.isVideoTransmitting(sessionId)).toBe(true);

    // P0 #1 (b): Attempt 1 of /v1/openai/calls fails (500) during swap -> pendingSwap stays active so
    // preSwapSnapshot & swapInProgress are NOT clobbered during retry backoff -> attempt 2 succeeds!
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
    await Bun.sleep(15);
    failNextCallCreate = true;
    const failedAttempt = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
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
    expect(failedAttempt.status).toBe(429);
    expect(failedAttempt.headers.get("retry-after")).toBe("0");
    expect(await failedAttempt.text()).not.toContain("private-offer-echo");
    // Still parked with preSwapSnapshot intact between retries!
    expect(cameras.isAnalysisSwapInProgress(sessionId)).toBe(true);
    expect(cameras.inspectLiveVideo(sessionId).preSwapSnapshot).not.toBeNull();

    // A stale client.analysis_swap.cancelled for an earlier generation (1) MUST NOT cancel the
    // active swapGeneration 3 in either the gateway or CameraSessions.
    conn1.socket.send(
      JSON.stringify({
        type: "client.analysis_swap.cancelled",
        sessionId,
        connectionEpoch,
        swapGeneration: 1,
      }),
    );
    await Bun.sleep(25);
    expect(gateway.hasPendingAnalysisSwap(sessionId)).toBe(true);
    expect(cameras.isAnalysisSwapInProgress(sessionId)).toBe(true);
    expect(cameras.inspectLiveVideo(sessionId).preSwapSnapshot).not.toBeNull();

    const retryAttempt = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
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
    expect(retryAttempt.status).toBe(200);
    expect(cameras.inspectLiveVideo(sessionId).preSwapSnapshot).not.toBeNull();
    expect(cameras.getVideoSenderState(sessionId)?.swapGeneration).toBe(3);

    // Exit Analysis Mode cleanly (swapGeneration = 4).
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
            swapGeneration: 4,
          }),
        })
      ).status,
    ).toBe(200);
    expect(cameras.getVideoSenderState(sessionId)?.swapGeneration).toBe(4);

    // P0 #2: Same-epoch media-recovery teardown + stray late swapGen 4 packet + fresh non-swap call
    // MUST reset both CameraSessions.swapGeneration AND service.liveVideoTelemetry.swapGeneration to 0!
    expect(
      (
        await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
          method: "DELETE",
          headers: authHeaders,
          body: JSON.stringify({ sessionId, connectionEpoch, reason: "media-recovery" }),
        })
      ).status,
    ).toBe(200);
    // Simulate a late pre-recovery packet repopulating liveVideoTelemetry with swapGeneration: 4.
    sendStats(conn1.socket, connectionEpoch, 4, "screen", 120_000, 75);
    await Bun.sleep(20);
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
    await Bun.sleep(15);
    const recoveredSocket = sockets.at(-1)!;
    expect(cameras.getVideoSenderState(sessionId)?.swapGeneration).toBe(0);

    clock = 15_000;
    sendStats(conn1.socket, connectionEpoch, 0, "screen", 12_000, 6);
    await Bun.sleep(25);
    clock = 20_000;
    sendStats(conn1.socket, connectionEpoch, 0, "screen", 52_000, 26);
    await Bun.sleep(25);
    expect(cameras.isVideoTransmitting(sessionId)).toBe(true);
    expect(
      cameras.videoActiveSeconds(sessionId, runtime.activeOpenAiProviderSessionId(sessionId)),
    ).toBeCloseTo(5, 3);

    // P1 #4: Context compaction on screen-only call -> next steady-state screen stats packet
    // MUST re-send screenVideoOnNote, and control WS disconnect MUST send screenVideoOffNote!
    const thinkingTexts = (sock: FakeSocket) =>
      sock.sent
        .filter((msg) => msg.type === "session.thinking.append")
        .map((msg) => String(msg.content ?? ""));
    const onBeforeCompaction = thinkingTexts(recoveredSocket).filter((t) =>
      t.includes("live screen share is now on"),
    ).length;
    recoveredSocket.emit({
      type: "session.usage.updated",
      event_id: "ev-rt-compact-high",
      context_window: { usage_ratio: 0.92 },
    });
    recoveredSocket.emit({
      type: "session.usage.updated",
      event_id: "ev-rt-compact-low",
      context_window: { usage_ratio: 0.2 },
    });
    clock = 23_000;
    sendStats(conn1.socket, connectionEpoch, 0, "screen", 90_000, 45);
    await Bun.sleep(25);
    expect(
      thinkingTexts(recoveredSocket).filter((t) => t.includes("live screen share is now on"))
        .length,
    ).toBe(onBeforeCompaction + 1);

    // Camera -> screen switch race: camera is ON when screen stats arrive, then DELETE /v1/sessions/:id/camera
    // turns camera OFF, then next steady-state screen stats packet syncs screenVideoOnNote!
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const luma = new Uint8Array(64).fill(128);
    const frameBody = new Uint8Array(luma.length + jpeg.length);
    frameBody.set(luma, 0);
    frameBody.set(jpeg, luma.length);
    const camId = "cam-race-1234";
    const frameRes = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/sessions/${encodeURIComponent(sessionId)}/camera`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer local-token",
          "x-client-id": "desktop-neon-1",
          "x-connection-epoch": String(connectionEpoch),
          "x-camera-id": camId,
          "x-frame-at-ms": "100",
          "x-frame-size": "640x480",
          "x-luma-size": "8x8",
        },
        body: frameBody,
      },
    );
    expect(frameRes.status).toBe(204);
    expect(cameras.isOn(sessionId)).toBe(true);

    // Screen stats arrive BEFORE DELETE camera -> camera is still ON so screenVideoOnNote is deferred.
    clock = 25_000;
    sendStats(conn1.socket, connectionEpoch, 0, "screen", 110_000, 55);
    await Bun.sleep(25);
    const onBeforeDelete = thinkingTexts(recoveredSocket).filter((t) =>
      t.includes("live screen share is now on"),
    ).length;

    // DELETE camera -> camera turns OFF.
    const delRes = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/sessions/${encodeURIComponent(sessionId)}/camera`,
      {
        method: "DELETE",
        headers: {
          Authorization: "Bearer local-token",
          "x-client-id": "desktop-neon-1",
          "x-connection-epoch": String(connectionEpoch),
          "x-camera-id": camId,
        },
      },
    );
    expect(delRes.status).toBe(204);
    expect(cameras.isOn(sessionId)).toBe(false);

    // Next steady-state screen stats packet syncs screenVideoOnNote!
    clock = 27_000;
    sendStats(conn1.socket, connectionEpoch, 0, "screen", 130_000, 65);
    await Bun.sleep(25);
    expect(
      thinkingTexts(recoveredSocket).filter((t) => t.includes("live screen share is now on"))
        .length,
    ).toBe(onBeforeDelete + 1);

    // Disconnect control WS -> MUST stop video sender and send screenVideoOffNote!
    conn1.socket.close();
    await Bun.sleep(40);
    expect(cameras.isVideoTransmitting(sessionId)).toBe(false);
    expect(
      thinkingTexts(recoveredSocket).some((t) => t.includes("live screen share is now off")),
    ).toBe(true);
  });
});
