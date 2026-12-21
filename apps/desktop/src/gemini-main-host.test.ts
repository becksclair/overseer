import { describe, expect, test } from "bun:test";
import { geminiEnabled } from "@overseer/protocol";
import type {
  GeminiClientTurn,
  GeminiLiveSocket,
  GeminiSocketCloseEvent,
  GeminiSocketMessageEvent,
} from "@overseer/provider-gemini";
import type { GeminiControlClientMessage } from "@overseer/protocol";
import {
  createBoundedGeminiSocket,
  DesktopGeminiHost,
  buildGeminiLiveUrl,
  MAX_GEMINI_SOCKET_BUFFER_BYTES,
  parseDesktopGeminiAudio,
  type DesktopGeminiEvent,
} from "./gemini-main-host.ts";

class FakeSocket implements GeminiLiveSocket {
  readonly sent: string[] = [];
  readonly listeners = new Map<string, Array<(event?: any) => void>>();
  closed = false;
  bufferedAmount = 0;

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: GeminiSocketMessageEvent) => void): void;
  addEventListener(type: "close", listener: (event: GeminiSocketCloseEvent) => void): void;
  addEventListener(type: "error", listener: () => void): void;
  addEventListener(type: string, listener: (event?: any) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  emit(type: string, event?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  message(value: unknown): void {
    this.emit("message", { data: JSON.stringify(value) });
  }
}

function fixture(turnSettleMs?: number, initialHistory: GeminiClientTurn[] = []) {
  const sockets: FakeSocket[] = [];
  const control: GeminiControlClientMessage[] = [];
  const events: DesktopGeminiEvent[] = [];
  const host = new DesktopGeminiHost({
    sessionId: "voice-session",
    controlEpoch: 1,
    logicalCallId: "desktop-call",
    systemInstruction: "Test live system.",
    voice: "Kore",
    apiKey: "secret-key",
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    sendControl: (message) => {
      control.push(message);
      return true;
    },
    emit: (event) => events.push(event),
    turnSettleMs,
    initialHistory,
  });
  return { host, sockets, control, events };
}

async function ready(value: ReturnType<typeof fixture>) {
  const connecting = value.host.start();
  const socket = value.sockets[0];
  expect(socket).toBeDefined();
  socket?.emit("open");
  socket?.message({ setupComplete: {} });
  await connecting;
  return socket as FakeSocket;
}

describe.skipIf(!geminiEnabled(process.env))("DesktopGeminiHost", () => {
  test("keeps the credential only in the provider URL", () => {
    const url = buildGeminiLiveUrl("a key/with?chars");
    expect(new URL(url).searchParams.get("key")).toBe("a key/with?chars");
    expect(url).not.toContain("a key/with?chars");
  });

  test("sends role-preserving initial history only on the first connection", async () => {
    const value = fixture(undefined, [
      { role: "user", parts: [{ text: "hello" }] },
      { role: "model", parts: [{ text: "world" }] },
    ]);
    const socket = await ready(value);
    const frames = socket.sent.map((entry) => JSON.parse(entry));
    expect(frames).toContainEqual({
      clientContent: {
        turns: [
          { role: "user", parts: [{ text: "hello" }] },
          { role: "model", parts: [{ text: "world" }] },
        ],
        turnComplete: true,
      },
    });
    socket.message({ goAway: { timeLeft: "1s" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(socket.sent.filter((entry) => entry.includes("hello")).length).toBe(1);
  });

  test("starts after setup, forwards bounded audio and emits provider audio", async () => {
    const value = fixture();
    const socket = await ready(value);
    expect(JSON.parse(socket.sent[0] ?? "{}").setup).toMatchObject({
      systemInstruction: { parts: [{ text: "Test live system." }] },
      generationConfig: {
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
      },
    });
    expect(value.control[0]).toMatchObject({ type: "gemini.transport.started", generation: 1 });
    value.host.sendAudio({ mimeType: "audio/pcm;rate=16000", data: "AQI=" });
    expect(JSON.parse(socket.sent.at(-1) ?? "{}")).toEqual({
      realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "AQI=" } },
    });
    socket.message({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AwQ=" } }] },
      },
    });
    expect(value.events).toContainEqual({
      type: "audio",
      mimeType: "audio/pcm;rate=24000",
      data: "AwQ=",
    });
  });

  test("buffers only normalized control while disconnected and flushes once", async () => {
    const value = fixture();
    value.host.setControlConnected(false, 1);
    await ready(value);
    expect(value.control).toHaveLength(0);
    value.host.setControlConnected(true, 2);
    value.host.setControlConnected(false, 1);
    value.host.setControlConnected(true, 2);
    expect(value.control).toHaveLength(1);
    expect(value.control[0]?.type).toBe("gemini.transport.started");
  });

  test.each(["early", "late", "cancelled"])(
    "sends the %s model call end only for the matching settled turn",
    async (order) => {
      const value = fixture(2);
      const socket = await ready(value);
      const request = () =>
        socket.message({
          toolCall: { functionCalls: [{ id: "hint", name: "end_voice_call", args: {} }] },
        });
      value.host.sendAudio({ mimeType: "audio/pcm;rate=16000", data: "AQI=" });
      if (order === "early") request();
      socket.message({ serverContent: { inputTranscription: { text: "Marta hang" } } });
      socket.message({ serverContent: { inputTranscription: { text: " up." } } });
      if (order !== "early") request();
      if (order === "cancelled") socket.message({ toolCallCancellation: { ids: ["hint"] } });
      socket.message({ serverContent: { generationComplete: true, turnComplete: true } });
      await Bun.sleep(10);
      const ends = () =>
        value.control.filter(
          (message: any) =>
            message.type === "gemini.tool.call" && message.name === "end_voice_call",
        );
      expect(value.events.at(-1)).toEqual({ type: "turn-complete", turnNumber: 1 });
      expect(ends()).toMatchObject(order === "cancelled" ? [] : [{ providerCallId: "hint" }]);
      value.host.sendAudio({ mimeType: "audio/pcm;rate=16000", data: "AQI=" });
      socket.message({ serverContent: { generationComplete: true, turnComplete: true } });
      await Bun.sleep(10);
      expect(value.events.at(-1)).toEqual({ type: "turn-complete", turnNumber: 2 });
      expect(ends()).toHaveLength(order === "cancelled" ? 0 : 1);
      value.host.close();
    },
  );

  test("releases a completed turn after late transcript settling and advances once", async () => {
    const value = fixture(5);
    const socket = await ready(value);
    value.host.sendAudio({ mimeType: "audio/pcm;rate=16000", data: "AQI=" });
    socket.message({ serverContent: { generationComplete: true } });
    socket.message({ serverContent: { turnComplete: true } });
    await Bun.sleep(2);
    socket.message({ serverContent: { outputTranscription: { text: "late" } } });
    await Bun.sleep(10);
    expect(value.events.filter((event) => event.type === "turn-complete")).toEqual([
      { type: "turn-complete", turnNumber: 1 },
    ]);

    value.host.sendAudio({ mimeType: "audio/pcm;rate=16000", data: "AwQ=" });
    socket.message({ serverContent: { generationComplete: true, turnComplete: true } });
    await Bun.sleep(10);
    expect(value.events.filter((event) => event.type === "turn-complete")).toEqual([
      { type: "turn-complete", turnNumber: 1 },
      { type: "turn-complete", turnNumber: 2 },
    ]);
  });

  test("signals the end of spoken output before turn release and identifies a late transcript", async () => {
    const value = fixture();
    const socket = await ready(value);
    value.host.sendAudio({ mimeType: "audio/pcm;rate=16000", data: "AQI=" });
    socket.message({ serverContent: { outputTranscription: { text: "Goodbye" } } });
    socket.message({ serverContent: { turnComplete: true } });
    socket.message({ serverContent: { outputTranscription: { text: " for now." } } });
    expect(value.events.slice(-3)).toEqual([
      { type: "output-transcript", text: "Goodbye", serverComplete: false },
      { type: "output-complete" },
      { type: "output-transcript", text: " for now.", serverComplete: true },
    ]);
    expect(value.events.some((event) => event.type === "turn-complete")).toBe(false);
    socket.message({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AwQ=" } }] },
        outputTranscription: { text: "Fresh reply." },
      },
    });
    expect(value.events.slice(-3).map((event) => event.type)).toEqual([
      "output-resumed",
      "output-transcript",
      "audio",
    ]);
    value.host.close();
  });

  test("forwards a reciprocal transcript before audio resumes in a separate frame", async () => {
    const value = fixture();
    try {
      const socket = await ready(value);
      value.host.sendAudio({ mimeType: "audio/pcm;rate=16000", data: "AQI=" });
      socket.message({ serverContent: { turnComplete: true, generationComplete: true } });
      socket.message({ serverContent: { inputTranscription: { text: "Bye." } } });
      socket.message({ serverContent: { outputTranscription: { text: "Goodbye!" } } });
      socket.message({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AwQ=" } }],
          },
        },
      });
      expect(value.events.slice(-4).map((event) => event.type)).toEqual([
        "input-transcript",
        "output-transcript",
        "output-resumed",
        "audio",
      ]);
    } finally {
      value.host.close();
    }
  });

  test("releases an explicitly interrupted terminal turn without generation completion", async () => {
    const value = fixture(0);
    const socket = await ready(value);
    value.host.sendAudio({ mimeType: "audio/pcm;rate=16000", data: "AQI=" });
    socket.message({ serverContent: { interrupted: true } });
    socket.message({ serverContent: { turnComplete: true } });
    await Bun.sleep(2);
    expect(value.events).toContainEqual({ type: "turn-complete", turnNumber: 1 });
  });

  test("validates renderer audio and bounds provider socket buffering", () => {
    expect(parseDesktopGeminiAudio({ mimeType: "audio/pcm;rate=16000", data: "AQI=" })).toEqual({
      mimeType: "audio/pcm;rate=16000",
      data: "AQI=",
    });
    for (const input of [
      null,
      { mimeType: "audio/pcm;rate=24000", data: "AQI=" },
      { mimeType: "audio/pcm;rate=16000", data: "not base64" },
      { mimeType: "audio/pcm;rate=16000", data: "AQI=", extra: true },
    ])
      expect(() => parseDesktopGeminiAudio(input)).toThrow("invalid");

    const socket = new FakeSocket();
    socket.bufferedAmount = MAX_GEMINI_SOCKET_BUFFER_BYTES;
    expect(() => createBoundedGeminiSocket(socket).send("frame")).toThrow("buffer exceeded");
    expect(socket.sent).toHaveLength(0);
  });

  test("resumes only from a provider checkpoint and fences explicit close", async () => {
    const value = fixture(5);
    const first = await ready(value);
    value.host.sendAudio({ mimeType: "audio/pcm;rate=16000", data: "AQI=" });
    first.message({ serverContent: { generationComplete: true, turnComplete: true } });
    first.message({ sessionResumptionUpdate: { resumable: true, newHandle: "checkpoint-1" } });
    first.emit("close", { code: 1006, reason: "drop", wasClean: false });
    await Bun.sleep(0);
    const second = value.sockets[1];
    expect(second).toBeDefined();
    second?.emit("open");
    expect(JSON.parse(second?.sent[0] ?? "{}").setup.sessionResumption).toEqual({
      handle: "checkpoint-1",
    });
    second?.message({ setupComplete: {} });
    await Bun.sleep(0);
    expect(value.control.at(-1)).toMatchObject({
      type: "gemini.transport.started",
      generation: 2,
    });
    await Bun.sleep(10);
    expect(value.events).toContainEqual({ type: "turn-complete", turnNumber: 1 });
    const eventCount = value.events.length;
    first.message({ serverContent: { outputTranscription: { text: "stale" } } });
    expect(value.events).toHaveLength(eventCount);
    value.host.close();
    second?.emit("close", { code: 1006, reason: "late", wasClean: false });
    await Bun.sleep(0);
    expect(value.sockets).toHaveLength(2);
  });
});
