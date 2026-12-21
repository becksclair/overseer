import { describe, expect, jest, test } from "bun:test";
import { geminiEnabled, SpokenFarewell } from "@overseer/protocol";
import type { GeminiLiveSocket } from "@overseer/provider-gemini";
import { AndroidGeminiHost } from "./gemini-host.ts";

class FakeSocket implements GeminiLiveSocket {
  sent: string[] = [];
  listeners = new Map<string, Array<(event?: any) => void>>();
  send(value: string) {
    this.sent.push(value);
  }
  close() {}
  addEventListener(type: string, listener: (event?: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event?: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  message(value: unknown) {
    this.emit("message", { data: JSON.stringify(value) });
  }
}

function fixture(farewell?: SpokenFarewell) {
  const sockets: FakeSocket[] = [];
  const control: unknown[] = [];
  const events: unknown[] = [];
  let target = "";
  const host = new AndroidGeminiHost({
    token: "ephemeral-value",
    model: "models/gemini-3.1-flash-live-preview",
    logicalCallId: "android-call",
    systemInstruction: "Test live system.",
    voice: "Kore",
    socketFactory: (url) => {
      target = url;
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    sendControl: (message) => control.push(message),
    onProviderEvent: (event) => {
      if (event.kind === "turn-released")
        farewell?.completeTurn(event.hangupRequested ? event.turn.input : undefined);
      if (event.kind === "server-content" && event.turnComplete && !event.interrupted)
        farewell?.completeOutput();
    },
    onEvent: (event) => {
      if (event.type === "transcript") farewell?.hear(event.role, event.text);
      if (event.type === "interrupted") farewell?.reset();
      events.push(event);
    },
    settleMs: 2,
  });
  return { host, sockets, control, events, target: () => target };
}

function fixtureWithHistory(initialHistory: any[]) {
  // Recreate with the same deterministic socket/control harness and explicit history.
  const sockets: FakeSocket[] = [];
  const control: unknown[] = [];
  const events: unknown[] = [];
  const host = new AndroidGeminiHost({
    token: "ephemeral-value",
    model: "models/gemini-3.1-flash-live-preview",
    logicalCallId: "android-call",
    systemInstruction: "Test live system.",
    voice: "Kore",
    initialHistory,
    socketFactory: (_url) => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    sendControl: (message) => control.push(message),
    onEvent: (event) => events.push(event),
    settleMs: 2,
  });
  return { host, sockets, control, events };
}

async function ready(value: ReturnType<typeof fixture>) {
  const promise = value.host.start();
  value.sockets[0]!.emit("open");
  value.sockets[0]!.message({ setupComplete: {} });
  await promise;
  return value.sockets[0]!;
}

const audioFrame = (data: string) => ({
  serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data } }] },
  },
});

describe.skipIf(!geminiEnabled(process.env))("AndroidGeminiHost", () => {
  test("starts fresh without client history", async () => {
    const value = fixtureWithHistory([]);
    const promise = value.host.start();
    value.sockets[0]!.emit("open");
    const setup = JSON.parse(value.sockets[0]!.sent[0]!);
    expect(setup.setup).toMatchObject({
      systemInstruction: { parts: [{ text: "Test live system." }] },
      generationConfig: {
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
      },
    });
    expect(setup.setup.historyConfig).toBeUndefined();
    expect(value.sockets[0]!.sent).toHaveLength(1);
    value.sockets[0]!.message({ setupComplete: {} });
    await promise;
  });

  test("sends finalized initial history exactly once on a fresh call", async () => {
    const value = fixtureWithHistory([
      { role: "user", parts: [{ text: "hello" }] },
      { role: "model", parts: [{ text: "hi" }] },
    ]);
    const promise = value.host.start();
    value.sockets[0]!.emit("open");
    const setup = JSON.parse(value.sockets[0]!.sent[0]!);
    expect(setup.setup.historyConfig).toEqual({ initialHistoryInClientContent: true });
    value.sockets[0]!.message({ setupComplete: {} });
    expect(JSON.parse(value.sockets[0]!.sent[1]!)).toEqual({
      clientContent: {
        turns: [
          { role: "user", parts: [{ text: "hello" }] },
          { role: "model", parts: [{ text: "hi" }] },
        ],
        turnComplete: true,
      },
    });
    expect(value.sockets[0]!.sent.filter((item) => item.includes("clientContent"))).toHaveLength(1);
    await promise;
  });

  test("uses only the ephemeral access token and releases a settled completed turn", async () => {
    const value = fixture();
    const socket = await ready(value);
    expect(new URL(value.target()).searchParams.get("access_token")).toBe("ephemeral-value");
    value.host.sendAudio("AQI=");
    socket.message({ serverContent: { turnComplete: true } });
    socket.message({ serverContent: { outputTranscription: { text: "late" } } });
    await Bun.sleep(10);
    expect(value.events.filter((event: any) => event.type === "closed")).toEqual([]);
    value.host.sendAudio("AQI=");
    expect(value.control).toContainEqual(
      expect.objectContaining({ type: "gemini.transport.started" }),
    );
  });

  test("reconnects with the provider checkpoint on the same logical call", async () => {
    const value = fixture();
    const first = await ready(value);
    first.message({ sessionResumptionUpdate: { resumable: true, newHandle: "checkpoint" } });
    first.message({ goAway: { timeLeft: "5s" } });
    await Bun.sleep(0);
    const second = value.sockets[1]!;
    second.emit("open");
    const setup = JSON.parse(second.sent[0]!);
    expect(setup.setup.sessionResumption.handle).toBe("checkpoint");
    second.message({ setupComplete: {} });
    await Bun.sleep(0);
    expect(second.sent.some((item) => item.includes("clientContent"))).toBe(false);
    expect(value.control).toContainEqual(
      expect.objectContaining({ type: "gemini.transport.started", generation: 2 }),
    );
  });

  test("suppresses the interrupted turn's remaining audio and admits the next turn", async () => {
    const value = fixture();
    const socket = await ready(value);
    value.host.sendAudio("AQI=");
    socket.message(audioFrame("AQI="));
    expect(value.events).toContainEqual(expect.objectContaining({ type: "audio", data: "AQI=" }));

    value.host.interrupt();
    socket.message(audioFrame("AwQ="));
    socket.message({ serverContent: { outputTranscription: { text: "old reply" } } });
    expect(value.events).toContainEqual({ type: "interrupted" });
    expect(value.events).not.toContainEqual({
      type: "transcript",
      role: "assistant",
      text: "old reply",
    });
    expect(value.events).not.toContainEqual(
      expect.objectContaining({ type: "audio", data: "AwQ=" }),
    );

    socket.message({ serverContent: { generationComplete: true } });
    socket.message({ serverContent: { turnComplete: true } });
    await Bun.sleep(10);
    value.host.sendAudio("BQY=");
    socket.message(audioFrame("BQY="));
    expect(value.events).toContainEqual(expect.objectContaining({ type: "audio", data: "BQY=" }));
  });

  test("delivers both speakers' deltas and waits for the reply's completion through a gap in audio", async () => {
    const value = fixture();
    const socket = await ready(value);
    value.host.sendAudio("AQI=");
    socket.message({ serverContent: { inputTranscription: { text: "Bye, Kate." } } });
    socket.message({ serverContent: { outputTranscription: { text: "Bye!" } } });
    expect(value.events).toContainEqual({ type: "transcript", role: "user", text: "Bye, Kate." });
    expect(value.events).toContainEqual({ type: "transcript", role: "assistant", text: "Bye!" });
    expect(value.host.awaitingOutputCompletion).toBeTrue();
    socket.message(audioFrame("AQI="));
    socket.message({ serverContent: { turnComplete: true } });
    expect(value.host.awaitingOutputCompletion).toBeFalse();
    socket.message({ serverContent: { outputTranscription: { text: " See you." } } });
    expect(value.host.awaitingOutputCompletion).toBeFalse();
    value.host.close();
  });

  test.each([
    ["Marta hang", " up.", 1],
    ["I'm heading to bed.", " Go ahead and drop the call for me.", 1],
    ["I'm heading to bed.", " Don't drop the call for me.", 0],
    ["Marta hang", " up the picture.", 0],
    ["Me voy ya, Marta", " cuelga.", 1],
    ["Night", ".", 0],
  ] as const)(
    "checks late caller words before ending a Gemini call: %s%s",
    async (start, end, count) => {
      let ended = 0;
      const farewell = new SpokenFarewell(() => ended++, undefined, {
        locale: "es-ES",
        assistantName: "Marta",
      });
      const value = fixture(farewell);
      const socket = await ready(value);
      jest.useFakeTimers();
      try {
        value.host.sendAudio("AQI=");
        socket.message({
          toolCall: { functionCalls: [{ id: "early", name: "end_voice_call", args: {} }] },
        });
        socket.message({ serverContent: { inputTranscription: { text: start } } });
        socket.message({ serverContent: { outputTranscription: { text: "Goodnight." } } });
        socket.message({ serverContent: { generationComplete: true, turnComplete: true } });
        socket.message({ serverContent: { inputTranscription: { text: end } } });
        jest.advanceTimersByTime(3000);
        expect(ended).toBe(count);
        expect(value.control).toHaveLength(1);
      } finally {
        value.host.close();
        farewell.close();
        jest.useRealTimers();
      }
    },
  );

  test("interrupting before release cancels a deferred hangup", async () => {
    let ended = 0;
    const farewell = new SpokenFarewell(() => ended++);
    const value = fixture(farewell);
    const socket = await ready(value);
    jest.useFakeTimers();
    try {
      value.host.sendAudio("AQI=");
      socket.message({
        toolCall: { functionCalls: [{ id: "early", name: "end_voice_call", args: {} }] },
      });
      socket.message({ serverContent: { inputTranscription: { text: "Drop the call." } } });
      socket.message({ serverContent: { generationComplete: true, turnComplete: true } });
      value.host.interrupt();
      jest.advanceTimersByTime(3000);
      expect(ended).toBe(0);
    } finally {
      value.host.close();
      farewell.close();
      jest.useRealTimers();
    }
  });

  test("a deferred hangup leaves the mic open for the caller's answer", async () => {
    const value = fixture();
    const socket = await ready(value);
    value.host.sendAudio("AQI=");
    socket.message({ serverContent: { inputTranscription: { text: "Night." } } });
    socket.message({
      toolCall: { functionCalls: [{ id: "early", name: "end_voice_call", args: {} }] },
    });
    socket.message({
      serverContent: {
        outputTranscription: { text: "Heading off?" },
        generationComplete: true,
        turnComplete: true,
      },
    });
    expect(value.host.sendAudio("AwQ=")).toBeTrue();
    value.host.close();
  });

  test("ends and pauses live audio while a synchronous tool call is pending", async () => {
    const value = fixture();
    const socket = await ready(value);
    value.host.sendAudio("AQI=");
    socket.message({
      toolCall: {
        functionCalls: [
          { id: "provider-1", name: "delegate_to_operator", args: { instruction: "inspect" } },
        ],
      },
    });
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
      realtimeInput: { audioStreamEnd: true },
    });
    const pausedFrames = socket.sent.length;
    value.host.sendAudio("AwQ=");
    expect(socket.sent).toHaveLength(pausedFrames);

    value.host.acceptControl({
      schemaVersion: 1,
      type: "gemini.tool.result",
      logicalCallId: "android-call",
      generation: 1,
      providerCallId: "provider-1",
      name: "delegate_to_operator",
      result: { status: "completed", summary: "done" },
    });
    value.host.sendAudio("BQY=");
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
      realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "BQY=" } },
    });
  });

  test("tracks a cancelled tool-call batch across checkpoint reconnect", async () => {
    const value = fixture();
    const first = await ready(value);
    value.host.sendAudio("AQI=");
    first.message({
      toolCall: {
        functionCalls: [
          { id: "provider-1", name: "delegate_to_operator", args: { instruction: "inspect" } },
          { id: "provider-2", name: "steer_operator", args: { instruction: "focus" } },
        ],
      },
    });
    expect(JSON.parse(first.sent.at(-1)!)).toEqual({
      realtimeInput: { audioStreamEnd: true },
    });

    first.message({ toolCallCancellation: { ids: ["provider-1"] } });
    const pausedFrames = first.sent.length;
    expect(value.host.sendAudio("AwQ=")).toBe(false);
    expect(first.sent).toHaveLength(pausedFrames);

    first.message({ sessionResumptionUpdate: { resumable: true, newHandle: "batch-checkpoint" } });
    first.message({ goAway: { timeLeft: "5s" } });
    await Bun.sleep(0);
    const second = value.sockets[1]!;
    second.emit("open");
    expect(JSON.parse(second.sent[0]!)).toMatchObject({
      setup: { sessionResumption: { handle: "batch-checkpoint" } },
    });
    second.message({ setupComplete: {} });
    await Bun.sleep(0);
    expect(value.control).toContainEqual(
      expect.objectContaining({
        type: "gemini.tool.call",
        generation: 2,
        providerCallId: "provider-2",
      }),
    );
    expect(value.control).not.toContainEqual(
      expect.objectContaining({
        type: "gemini.tool.call",
        generation: 2,
        providerCallId: "provider-1",
      }),
    );

    const sentBeforeLateResult = second.sent.length;
    value.host.acceptControl({
      schemaVersion: 1,
      type: "gemini.tool.result",
      logicalCallId: "android-call",
      generation: 2,
      providerCallId: "provider-1",
      name: "delegate_to_operator",
      result: { status: "completed", summary: "late" },
    });
    expect(second.sent).toHaveLength(sentBeforeLateResult);
    expect(value.host.sendAudio("BQY=")).toBe(false);

    second.message({ toolCallCancellation: { ids: ["provider-2"] } });
    expect(value.host.sendAudio("Bwg=")).toBe(true);
    expect(JSON.parse(second.sent.at(-1)!)).toEqual({
      realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "Bwg=" } },
    });
  });
});
