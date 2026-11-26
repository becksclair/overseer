import { describe, expect, test } from "bun:test";
import { geminiEnabled } from "@overseer/protocol";
import {
  GEMINI_LIVE_LIMITS,
  GeminiLiveTransport,
  GeminiLiveTransportError,
  type GeminiClientTurn,
  type GeminiLiveEvent,
  type GeminiLiveSetup,
  type GeminiLiveSocket,
  type GeminiSocketCloseEvent,
  type GeminiSocketMessageEvent,
} from "./live-transport.ts";

class FakeSocket implements GeminiLiveSocket {
  readonly sent: string[] = [];
  readonly closes: Array<{ code?: number; reason?: string }> = [];
  throwOnSend = false;
  readonly #openListeners: Array<() => void> = [];
  readonly #messageListeners: Array<(event: GeminiSocketMessageEvent) => void> = [];
  readonly #closeListeners: Array<(event: GeminiSocketCloseEvent) => void> = [];
  readonly #errorListeners: Array<() => void> = [];

  send(data: string): void {
    if (this.throwOnSend) throw new Error("fake send failure");
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason });
  }

  addEventListener(type: "open" | "message" | "close" | "error", listener: never): void {
    if (type === "open") this.#openListeners.push(listener as unknown as () => void);
    if (type === "message") {
      this.#messageListeners.push(listener as unknown as (event: GeminiSocketMessageEvent) => void);
    }
    if (type === "close") {
      this.#closeListeners.push(listener as unknown as (event: GeminiSocketCloseEvent) => void);
    }
    if (type === "error") this.#errorListeners.push(listener as unknown as () => void);
  }

  open(): void {
    for (const listener of this.#openListeners) listener();
  }

  message(value: unknown): void {
    const data = typeof value === "string" ? value : JSON.stringify(value);
    for (const listener of this.#messageListeners) listener({ data });
  }

  raw(data: unknown): void {
    for (const listener of this.#messageListeners) listener({ data });
  }

  closeFromProvider(event: GeminiSocketCloseEvent = {}): void {
    for (const listener of this.#closeListeners) listener(event);
  }

  error(): void {
    for (const listener of this.#errorListeners) listener();
  }
}

const setup: GeminiLiveSetup = {
  model: "models/gemini-3.1-flash-live-preview",
  generationConfig: { responseModalities: ["AUDIO"] },
  inputAudioTranscription: {},
  outputAudioTranscription: {},
  tools: [
    {
      functionDeclarations: [
        {
          name: "overseer_delegate",
          description: "Delegate bounded work.",
          parameters: { type: "OBJECT", properties: { instruction: { type: "STRING" } } },
        },
      ],
    },
  ],
};

function harness(): {
  transport: GeminiLiveTransport;
  sockets: FakeSocket[];
  events: GeminiLiveEvent[];
} {
  const sockets: FakeSocket[] = [];
  const events: GeminiLiveEvent[] = [];
  const transport = new GeminiLiveTransport({
    url: "wss://example.test/gemini-live",
    setup,
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    onEvent: (event) => events.push(event),
  });
  return { transport, sockets, events };
}

async function connectReady(testHarness: ReturnType<typeof harness>): Promise<FakeSocket> {
  const connecting = testHarness.transport.connect();
  const socket = testHarness.sockets[0];
  expect(socket).toBeDefined();
  socket!.open();
  socket!.message({ setupComplete: {} });
  await connecting;
  return socket!;
}

describe.skipIf(!geminiEnabled(process.env))("GeminiLiveTransport", () => {
  test("sends fresh-call history after setup and before announcing readiness", async () => {
    const events: GeminiLiveEvent[] = [];
    const sockets: FakeSocket[] = [];
    const transport = new GeminiLiveTransport({
      url: "wss://example.test/gemini-live",
      setup,
      initialHistory: [
        { role: "user", parts: [{ text: "old question" }] },
        { role: "model", parts: [{ text: "old answer" }] },
      ],
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onEvent: (event) => events.push(event),
    });
    const connecting = transport.connect();
    sockets[0]!.open();
    expect(JSON.parse(sockets[0]!.sent[0]!)).toMatchObject({
      setup: { historyConfig: { initialHistoryInClientContent: true } },
    });
    sockets[0]!.message({ setupComplete: {} });
    await connecting;
    expect(sockets[0]!.sent.slice(1).map((frame) => JSON.parse(frame))).toEqual([
      {
        clientContent: {
          turns: [
            { role: "user", parts: [{ text: "old question" }] },
            { role: "model", parts: [{ text: "old answer" }] },
          ],
          turnComplete: true,
        },
      },
    ]);
    expect(events.map((event) => event.kind)).toEqual(["setup-complete"]);
  });

  test("empty history does not add config or frame", async () => {
    const testHarness = harness();
    const socket = await connectReady(testHarness);
    expect(JSON.parse(socket.sent[0]!)).not.toHaveProperty("setup.historyConfig");
    expect(socket.sent).toHaveLength(1);
  });

  test("fails startup closed when fresh history send ownership is ambiguous", async () => {
    const sockets: FakeSocket[] = [];
    const events: GeminiLiveEvent[] = [];
    const transport = new GeminiLiveTransport({
      url: "wss://example.test/gemini-live",
      setup,
      initialHistory: [{ role: "user", parts: [{ text: "uncertain history" }] }],
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onEvent: (event) => events.push(event),
    });
    const connecting = transport.connect();
    sockets[0]!.open();
    sockets[0]!.throwOnSend = true;
    sockets[0]!.message({ setupComplete: {} });
    await expect(connecting).rejects.toThrow("fake send failure");
    expect(transport.state).toBe("failed");
    expect(events).toEqual([
      expect.objectContaining({
        kind: "error",
        code: "ambiguous-send",
        reconnect: { kind: "fail-closed", trigger: "transport-closed", reason: "ambiguous-send" },
      }),
    ]);
  });

  test("fails closed when a fresh history frame has no newer provider checkpoint", async () => {
    const sockets: FakeSocket[] = [];
    const events: GeminiLiveEvent[] = [];
    const transport = new GeminiLiveTransport({
      url: "wss://example.test/gemini-live",
      setup,
      initialHistory: [{ role: "user", parts: [{ text: "frozen history" }] }],
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onEvent: (event) => events.push(event),
    });
    const connecting = transport.connect();
    sockets[0]!.open();
    sockets[0]!.message({ setupComplete: {} });
    await connecting;
    sockets[0]!.closeFromProvider({ code: 1006 });

    expect(transport.state).toBe("failed");
    expect(events.at(-1)).toMatchObject({
      kind: "closed",
      reconnect: { kind: "fail-closed", reason: "ambiguous-send" },
    });
    await expect(transport.reconnect("transport-closed")).rejects.toThrow(
      "no matching safe resumption plan",
    );
    expect(sockets).toHaveLength(1);
  });

  test("checkpoint reconnect is exact and never replays fresh-call history", async () => {
    const sockets: FakeSocket[] = [];
    const transport = new GeminiLiveTransport({
      url: "wss://example.test/gemini-live",
      setup,
      initialHistory: [{ role: "model", parts: [{ text: "frozen history" }] }],
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onEvent: () => {},
    });
    const connecting = transport.connect();
    sockets[0]!.open();
    sockets[0]!.message({ setupComplete: {} });
    await connecting;
    sockets[0]!.message({
      sessionResumptionUpdate: { resumable: true, newHandle: "after-history" },
    });
    sockets[0]!.closeFromProvider({ code: 1006 });

    const reconnecting = transport.reconnect("transport-closed");
    sockets[1]!.open();
    expect(sockets[1]!.sent.map((frame) => JSON.parse(frame))).toEqual([
      { setup: { ...setup, sessionResumption: { handle: "after-history" } } },
    ]);
    sockets[1]!.message({ setupComplete: {} });
    await reconnecting;
    expect(sockets[1]!.sent).toHaveLength(1);
  });

  test("history bounds reject before opening", () => {
    expect(
      () =>
        new GeminiLiveTransport({
          url: "wss://example.test/gemini-live",
          setup,
          initialHistory: Array.from({ length: GEMINI_LIVE_LIMITS.clientTurns + 1 }, () => ({
            role: "user",
            parts: [{ text: "x" }],
          })),
          socketFactory: () => new FakeSocket(),
          onEvent: () => {},
        }),
    ).toThrow("turn count");
    expect(
      () =>
        new GeminiLiveTransport({
          url: "wss://example.test/gemini-live",
          setup,
          initialHistory: [
            { role: "user", parts: [{ text: "x".repeat(GEMINI_LIVE_LIMITS.outgoingFrameBytes) }] },
          ],
          socketFactory: () => new FakeSocket(),
          onEvent: () => {},
        }),
    ).toThrow("exceeds");
  });

  test.each([
    [{ role: "assistant", parts: [{ text: "wrong role" }] }],
    [{ role: "user", parts: [] }],
    [{ role: "model", parts: [{ text: "" }] }],
    [{ role: "user", parts: [{ text: "valid", inlineData: "not text-only" }] }],
    [{ role: "user", parts: Array(1) }],
  ])("rejects malformed fresh history before opening a socket", (turn) => {
    let opened = false;
    expect(
      () =>
        new GeminiLiveTransport({
          url: "wss://example.test/gemini-live",
          setup,
          initialHistory: [turn] as unknown as GeminiClientTurn[],
          socketFactory: () => {
            opened = true;
            return new FakeSocket();
          },
          onEvent: () => {},
        }),
    ).toThrow("text-only user/model turns");
    expect(opened).toBe(false);
  });

  test("sends the exact setup first and holds application traffic behind setupComplete", async () => {
    const testHarness = harness();
    const connecting = testHarness.transport.connect();
    const socket = testHarness.sockets[0]!;

    expect(testHarness.transport.state).toBe("setting-up");
    expect(() =>
      testHarness.transport.sendClientContent("turn-1", [
        { role: "user", parts: [{ text: "hello" }] },
      ]),
    ).toThrow("setup is not ready");

    socket.open();
    expect(socket.sent.map((frame) => JSON.parse(frame))).toEqual([
      { setup: { ...setup, sessionResumption: {} } },
    ]);
    expect(testHarness.transport.state).toBe("setting-up");

    socket.message({ setupComplete: {} });
    await connecting;
    expect(testHarness.transport.state).toBe("ready");
    expect(testHarness.events).toEqual([{ kind: "setup-complete", resumed: false }]);
  });

  test("accepts bounded UTF-8 provider frames and rejects malformed binary input", async () => {
    const binaryHarness = harness();
    const connecting = binaryHarness.transport.connect();
    const binarySocket = binaryHarness.sockets[0]!;
    binarySocket.open();
    binarySocket.raw(new TextEncoder().encode(JSON.stringify({ setupComplete: {} })));
    await connecting;
    expect(binaryHarness.transport.state).toBe("ready");

    const invalidHarness = harness();
    const invalidConnecting = invalidHarness.transport.connect();
    const invalidSocket = invalidHarness.sockets[0]!;
    invalidSocket.open();
    invalidSocket.raw(new Uint8Array([0xff]));
    await expect(invalidConnecting).rejects.toThrow("valid UTF-8");
    expect(invalidHarness.transport.state).toBe("failed");

    const oversizedHarness = harness();
    const oversizedConnecting = oversizedHarness.transport.connect();
    const oversizedSocket = oversizedHarness.sockets[0]!;
    oversizedSocket.open();
    oversizedSocket.raw(new Uint8Array(GEMINI_LIVE_LIMITS.incomingFrameBytes + 1));
    await expect(oversizedConnecting).rejects.toThrow("input limit");
    expect(oversizedHarness.transport.state).toBe("failed");
  });

  test("sends bounded client content and provider-native realtime audio", async () => {
    const testHarness = harness();
    const socket = await connectReady(testHarness);

    testHarness.transport.sendClientContent("turn-1", [
      { role: "user", parts: [{ text: "use the tool" }] },
    ]);
    testHarness.transport.sendAudio("turn-1", {
      mimeType: "audio/pcm;rate=16000",
      data: "AQID",
    });
    testHarness.transport.sendAudioStreamEnd("turn-1");

    expect(socket.sent.slice(1).map((frame) => JSON.parse(frame))).toEqual([
      {
        clientContent: {
          turns: [{ role: "user", parts: [{ text: "use the tool" }] }],
          turnComplete: true,
        },
      },
      { realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "AQID" } } },
      { realtimeInput: { audioStreamEnd: true } },
    ]);
    expect(() =>
      testHarness.transport.sendAudio("turn-2", { mimeType: "audio/pcm", data: "AQID" }),
    ).toThrow("only one unreleased local turn");
    expect(() =>
      testHarness.transport.sendAudio("turn-1", {
        mimeType: "audio/pcm",
        data: "a".repeat(GEMINI_LIVE_LIMITS.audioDataCharacters + 1),
      }),
    ).toThrow("invalid or too large");
  });

  test("rejected input does not claim the sole local turn", async () => {
    const testHarness = harness();
    const socket = await connectReady(testHarness);

    expect(() =>
      testHarness.transport.sendAudio("rejected-turn", { mimeType: "text/plain", data: "no" }),
    ).toThrow("invalid or too large");
    expect(testHarness.transport.activeTurn).toBeUndefined();
    expect(() =>
      testHarness.transport.sendClientContent("oversized-turn", [
        {
          role: "user",
          parts: [{ text: "x".repeat(GEMINI_LIVE_LIMITS.outgoingFrameBytes) }],
        },
      ]),
    ).toThrow("exceeds the configured limit");
    expect(testHarness.transport.activeTurn).toBeUndefined();

    testHarness.transport.sendClientContent("accepted-turn", [
      { role: "user", parts: [{ text: "valid" }] },
    ]);
    expect(testHarness.transport.activeTurn).toBe("accepted-turn");
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({
      clientContent: { turnComplete: true },
    });
  });

  test("correlates tool responses by both provider ID and name", async () => {
    const testHarness = harness();
    const socket = await connectReady(testHarness);

    socket.message({
      toolCall: {
        functionCalls: [
          { id: "call-1", name: "overseer_delegate", args: { instruction: "check" } },
        ],
      },
    });
    expect(testHarness.events.at(-1)).toEqual({
      kind: "tool-call",
      calls: [{ id: "call-1", name: "overseer_delegate", args: { instruction: "check" } }],
    });
    expect(() =>
      testHarness.transport.sendToolResponse([
        { id: "call-1", name: "wrong_name", response: { result: "no" } },
      ]),
    ).toThrow("does not match");

    testHarness.transport.sendToolResponse([
      { id: "call-1", name: "overseer_delegate", response: { result: "done" } },
    ]);
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
      toolResponse: {
        functionResponses: [
          { id: "call-1", name: "overseer_delegate", response: { result: "done" } },
        ],
      },
    });
    expect(() =>
      testHarness.transport.sendToolResponse([
        { id: "call-1", name: "overseer_delegate", response: { result: "duplicate" } },
      ]),
    ).toThrow("does not match");
  });

  test("caps unresolved tool calls across provider messages", async () => {
    const testHarness = harness();
    const socket = await connectReady(testHarness);
    socket.message({
      toolCall: {
        functionCalls: Array.from({ length: GEMINI_LIVE_LIMITS.toolCalls }, (_, index) => ({
          id: `call-${index}`,
          name: "overseer_delegate",
          args: {},
        })),
      },
    });
    socket.message({
      toolCall: {
        functionCalls: [{ id: "one-too-many", name: "overseer_delegate", args: {} }],
      },
    });
    expect(testHarness.transport.state).toBe("failed");
    expect(testHarness.events.at(-1)).toMatchObject({
      kind: "error",
      code: "protocol-error",
      message: "Gemini pending tool call count exceeds the configured limit",
    });
  });

  test("retains a completed server stream for deliberately late transcripts", async () => {
    const testHarness = harness();
    const socket = await connectReady(testHarness);
    testHarness.transport.sendClientContent("turn-1", [
      { role: "user", parts: [{ text: "Capital?" }] },
    ]);

    socket.message({
      serverContent: {
        turnComplete: true,
        modelTurn: {
          parts: [
            { text: "Paris" },
            { inlineData: { mimeType: "audio/pcm;rate=24000", data: "BAUG" } },
          ],
        },
      },
    });
    expect(testHarness.transport.retainedTurns).toBe(1);
    expect(testHarness.transport.activeTurn).toBe("turn-1");

    socket.message({ serverContent: { outputTranscription: { text: "Paris" } } });
    socket.message({ serverContent: { inputTranscription: { text: "Capital of France?" } } });
    const released = testHarness.transport.releaseTurn("turn-1");

    expect(released).toEqual({
      turn: "turn-1",
      input: "Capital of France?",
      output: "Paris",
      serverText: "Paris",
      serverComplete: true,
    });
    expect(testHarness.transport.retainedTurns).toBe(0);
    expect(testHarness.transport.activeTurn).toBeUndefined();
    expect(testHarness.events.at(-1)).toEqual({ kind: "turn-released", turn: released });
    const firstServer = testHarness.events.find((event) => event.kind === "server-content");
    expect(firstServer).toMatchObject({
      kind: "server-content",
      turnComplete: true,
      audio: [{ mimeType: "audio/pcm;rate=24000", data: "BAUG" }],
    });
  });

  test("refuses release before server-content completion", async () => {
    const testHarness = harness();
    await connectReady(testHarness);
    testHarness.transport.sendClientContent("turn-1", [
      { role: "user", parts: [{ text: "wait" }] },
    ]);
    expect(() => testHarness.transport.releaseTurn("turn-1")).toThrow(
      "before server-content completion",
    );
  });

  test("caps cumulative retained turn text across individually bounded frames", async () => {
    const testHarness = harness();
    const socket = await connectReady(testHarness);
    testHarness.transport.sendClientContent("turn-1", [
      { role: "user", parts: [{ text: "start" }] },
    ]);
    const chunk = "x".repeat(Math.floor(GEMINI_LIVE_LIMITS.retainedTurnTextBytes / 2));
    socket.message({ serverContent: { outputTranscription: { text: chunk } } });
    socket.message({ serverContent: { outputTranscription: { text: chunk } } });
    expect(testHarness.transport.state).toBe("ready");
    socket.message({ serverContent: { outputTranscription: { text: "x" } } });
    expect(testHarness.transport.state).toBe("failed");
    expect(testHarness.events.at(-1)).toMatchObject({
      kind: "error",
      code: "protocol-error",
      message: "Gemini retained turn text exceeds the configured limit",
    });
  });

  test("reconnects explicitly with the newest provider checkpoint", async () => {
    const testHarness = harness();
    const first = await connectReady(testHarness);
    first.message({ sessionResumptionUpdate: { resumable: true, newHandle: "checkpoint-1" } });
    first.message({ sessionResumptionUpdate: { resumable: true, newHandle: "checkpoint-2" } });
    first.message({ goAway: { timeLeft: "5s" } });

    expect(testHarness.transport.state).toBe("reconnectable");
    expect(testHarness.events.at(-1)).toEqual({
      kind: "go-away",
      timeLeft: "5s",
      reconnect: {
        kind: "resume",
        trigger: "go-away",
        handle: "checkpoint-2",
        sessionResumption: { handle: "checkpoint-2" },
      },
    });

    const reconnecting = testHarness.transport.reconnect("go-away");
    const second = testHarness.sockets[1]!;
    second.open();
    expect(JSON.parse(second.sent[0]!)).toEqual({
      setup: { ...setup, sessionResumption: { handle: "checkpoint-2" } },
    });
    second.message({ setupComplete: {} });
    await reconnecting;
    expect(testHarness.transport.state).toBe("ready");
    expect(testHarness.events.at(-1)).toEqual({ kind: "setup-complete", resumed: true });
  });

  test("forces the same checkpoint-only close path for acceptance", async () => {
    const testHarness = harness();
    const socket = await connectReady(testHarness);
    expect(testHarness.transport.forceTransportDropForTest()).toBe(false);
    // Recreate because the no-checkpoint drop correctly fails closed.
    const resumable = harness();
    const resumableSocket = await connectReady(resumable);
    resumableSocket.message({
      sessionResumptionUpdate: { resumable: true, newHandle: "acceptance-checkpoint" },
    });
    expect(resumable.transport.forceTransportDropForTest()).toBe(true);
    expect(resumable.events.at(-1)).toMatchObject({
      kind: "closed",
      reconnect: { kind: "resume", handle: "acceptance-checkpoint" },
    });
    expect(socket).toBeDefined();
  });

  test("refreshes a GoAway plan from later checkpoint state", async () => {
    const testHarness = harness();
    const first = await connectReady(testHarness);
    first.message({ sessionResumptionUpdate: { resumable: true, newHandle: "checkpoint-1" } });
    first.message({ goAway: { timeLeft: "5s" } });
    first.message({ sessionResumptionUpdate: { resumable: true, newHandle: "checkpoint-2" } });

    const reconnecting = testHarness.transport.reconnect("go-away");
    const second = testHarness.sockets[1]!;
    second.open();
    expect(JSON.parse(second.sent[0]!)).toMatchObject({
      setup: { sessionResumption: { handle: "checkpoint-2" } },
    });
    second.message({ setupComplete: {} });
    await reconnecting;

    const nonresumableHarness = harness();
    const nonresumableSocket = await connectReady(nonresumableHarness);
    nonresumableSocket.message({
      sessionResumptionUpdate: { resumable: true, newHandle: "checkpoint-1" },
    });
    nonresumableSocket.message({ goAway: { timeLeft: "5s" } });
    nonresumableSocket.message({ sessionResumptionUpdate: { resumable: false } });
    expect(nonresumableHarness.transport.state).toBe("failed");
    await expect(nonresumableHarness.transport.reconnect("go-away")).rejects.toThrow(
      "no matching safe resumption plan",
    );
  });

  test.each([
    ["no update", undefined, "no-resumption-update"],
    ["nonresumable", { resumable: false }, "provider-non-resumable"],
    ["invalid", { resumable: true }, "invalid-resumption-update"],
  ] as const)("fails closed after close with %s", async (_name, update, reason) => {
    const testHarness = harness();
    const socket = await connectReady(testHarness);
    if (update) socket.message({ sessionResumptionUpdate: update });
    socket.closeFromProvider({ code: 1011, reason: "provider closed" });

    expect(testHarness.transport.state).toBe("failed");
    expect(testHarness.events.at(-1)).toMatchObject({
      kind: "closed",
      explicit: false,
      reconnect: { kind: "fail-closed", trigger: "transport-closed", reason },
    });
    await expect(testHarness.transport.reconnect("transport-closed")).rejects.toThrow(
      "no matching safe resumption plan",
    );
  });

  test("treats a sent frame as ambiguous until a newer checkpoint", async () => {
    const testHarness = harness();
    const socket = await connectReady(testHarness);
    socket.message({ sessionResumptionUpdate: { resumable: true, newHandle: "before-send" } });
    testHarness.transport.sendClientContent("turn-1", [
      { role: "user", parts: [{ text: "long work" }] },
    ]);
    socket.message({ sessionResumptionUpdate: { resumable: true, newHandle: "before-send" } });
    socket.closeFromProvider({ code: 1006 });

    expect(testHarness.events.at(-1)).toMatchObject({
      kind: "closed",
      reconnect: { kind: "fail-closed", reason: "ambiguous-send" },
    });
  });

  test("permits safe close recovery only after a newer post-send checkpoint", async () => {
    const testHarness = harness();
    const socket = await connectReady(testHarness);
    socket.message({ sessionResumptionUpdate: { resumable: true, newHandle: "before-send" } });
    testHarness.transport.sendClientContent("turn-1", [
      { role: "user", parts: [{ text: "long work" }] },
    ]);
    socket.message({ sessionResumptionUpdate: { resumable: true, newHandle: "after-send" } });
    socket.closeFromProvider({ code: 1006 });

    expect(testHarness.transport.state).toBe("reconnectable");
    expect(testHarness.events.at(-1)).toMatchObject({
      kind: "closed",
      reconnect: { kind: "resume", handle: "after-send" },
    });
  });

  test("normalizes socket errors and socket-send ambiguity without replay", async () => {
    const safeHarness = harness();
    const safeSocket = await connectReady(safeHarness);
    safeSocket.message({
      sessionResumptionUpdate: { resumable: true, newHandle: "safe-checkpoint" },
    });
    safeSocket.error();
    expect(safeHarness.events.at(-1)).toMatchObject({
      kind: "error",
      code: "socket-error",
      reconnect: { kind: "resume", handle: "safe-checkpoint" },
    });

    const ambiguousHarness = harness();
    const ambiguousSocket = await connectReady(ambiguousHarness);
    ambiguousSocket.throwOnSend = true;
    expect(() =>
      ambiguousHarness.transport.sendClientContent("turn-1", [
        { role: "user", parts: [{ text: "might have sent" }] },
      ]),
    ).toThrow(GeminiLiveTransportError);
    expect(ambiguousHarness.events.at(-1)).toMatchObject({
      kind: "error",
      code: "ambiguous-send",
      reconnect: { kind: "fail-closed", reason: "ambiguous-send" },
    });
    expect(ambiguousHarness.sockets).toHaveLength(1);
  });

  test("fails closed on malformed messages and explicit close never reconnects", async () => {
    const malformedHarness = harness();
    const malformedSocket = await connectReady(malformedHarness);
    malformedSocket.message({ setupComplete: {}, goAway: {} });
    expect(malformedHarness.transport.state).toBe("failed");
    expect(malformedHarness.events.at(-1)).toMatchObject({
      kind: "error",
      code: "protocol-error",
      reconnect: { kind: "fail-closed", reason: "protocol-error" },
    });

    const closedHarness = harness();
    await connectReady(closedHarness);
    closedHarness.transport.close();
    expect(closedHarness.transport.state).toBe("closed");
    expect(closedHarness.events.at(-1)).toMatchObject({
      kind: "closed",
      explicit: true,
      reconnect: { kind: "fail-closed", reason: "explicit-close" },
    });
    await expect(closedHarness.transport.reconnect("transport-closed")).rejects.toThrow(
      "no matching safe resumption plan",
    );
  });

  test.each([{ form: null }, { form: {} }])(
    "accepts the provider's empty setup completion form %#",
    async ({ form }) => {
      const testHarness = harness();
      const connecting = testHarness.transport.connect();
      const socket = testHarness.sockets[0]!;
      socket.open();
      socket.message({ setupComplete: form });
      await connecting;
      expect(testHarness.transport.state).toBe("ready");
      expect(testHarness.events).toEqual([{ kind: "setup-complete", resumed: false }]);
    },
  );

  test.each([
    { form: true },
    { form: false },
    { form: 0 },
    { form: "" },
    { form: [] },
    { form: { unexpected: true } },
  ])("rejects malformed or populated setup completion form %#", async ({ form }) => {
    const testHarness = harness();
    const connecting = testHarness.transport.connect();
    const socket = testHarness.sockets[0]!;
    socket.open();
    socket.message({ setupComplete: form });
    await expect(connecting).rejects.toThrow("setup completion is malformed");
    expect(testHarness.transport.state).toBe("failed");
  });

  test("rejects a duplicate empty setup completion", async () => {
    const testHarness = harness();
    const socket = await connectReady(testHarness);
    socket.message({ setupComplete: null });
    expect(testHarness.transport.state).toBe("failed");
    expect(testHarness.events.at(-1)).toMatchObject({
      kind: "error",
      code: "protocol-error",
      reconnect: { kind: "fail-closed", reason: "protocol-error" },
    });
  });
});
