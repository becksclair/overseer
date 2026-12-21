import { describe, expect, test } from "bun:test";
import { geminiEnabled } from "@overseer/protocol";
import type { GeminiControlClientMessage } from "@overseer/protocol";
import { contextSnapshotToGeminiTurns, GeminiLiveRuntime } from "./live-runtime.ts";
import type {
  GeminiLiveSocket,
  GeminiSocketCloseEvent,
  GeminiSocketMessageEvent,
} from "./live-transport.ts";

class FakeSocket implements GeminiLiveSocket {
  readonly sent: string[] = [];
  readonly #listeners = {
    open: [] as Array<() => void>,
    message: [] as Array<(event: GeminiSocketMessageEvent) => void>,
    close: [] as Array<(event: GeminiSocketCloseEvent) => void>,
    error: [] as Array<() => void>,
  };
  send(data: string) {
    this.sent.push(data);
  }
  close() {}
  addEventListener(type: "open" | "message" | "close" | "error", listener: never) {
    (this.#listeners[type] as never[]).push(listener);
  }
  open() {
    for (const listener of this.#listeners.open) listener();
  }
  message(value: unknown) {
    for (const listener of this.#listeners.message) listener({ data: JSON.stringify(value) });
  }
  closeFromProvider(event: GeminiSocketCloseEvent = {}) {
    for (const listener of this.#listeners.close) listener(event);
  }
  error() {
    for (const listener of this.#listeners.error) listener();
  }
}

function harness() {
  const sockets: FakeSocket[] = [];
  const control: GeminiControlClientMessage[] = [];
  const runtime = new GeminiLiveRuntime({
    logicalCallId: "live-1",
    url: "wss://example.test/live",
    setup: { model: "models/gemini-live" },
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    sendControl: (message) => control.push(message),
  });
  return { runtime, sockets, control };
}

describe.skipIf(!geminiEnabled(process.env))("GeminiLiveRuntime", () => {
  test("maps only finalized snapshot dialogue into chronological native Gemini roles", () => {
    expect(
      contextSnapshotToGeminiTurns({
        schemaVersion: 1,
        snapshotId: "snapshot-1",
        voiceSessionId: "voice-1",
        threadGeneration: 1,
        contextEpoch: 1,
        capturedThroughSequence: 4,
        tag: "overseer_context_snapshot",
        possiblyStale: true,
        dialogue: [
          { sequence: 4, role: "assistant", text: "Latest answer" },
          { sequence: 3, role: "user", text: "Latest question" },
        ],
        tasks: [{ sequence: 2, status: "completed", title: "Private task", summary: "Excluded" }],
        metrics: {
          dialogue: {
            maxItems: 12,
            maxUtf8Bytes: 12_000,
            includedItems: 2,
            includedUtf8Bytes: 28,
            truncatedItems: 0,
          },
          tasks: {
            maxItems: 8,
            maxUtf8Bytes: 4_000,
            includedItems: 1,
            includedUtf8Bytes: 20,
            truncatedItems: 0,
          },
        },
      }),
    ).toEqual([
      { role: "user", parts: [{ text: "Latest question" }] },
      { role: "model", parts: [{ text: "Latest answer" }] },
    ]);
  });

  test("updates standing instructions silently on the current Gemini call", async () => {
    const { runtime, sockets } = harness();
    const connecting = runtime.connect();
    const socket = sockets[0]!;
    socket.open();
    socket.message({ setupComplete: {} });
    await connecting;
    const message = {
      type: "gemini.standing-instructions",
      logicalCallId: "live-1",
      generation: 1,
      instructions: "Use metric.",
    };
    expect(() => runtime.acceptControlMessage({ ...message, generation: 2 })).toThrow();
    runtime.acceptControlMessage(message);
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: message.instructions }] }],
        turnComplete: false,
      },
    });
    runtime.close();
  });

  test("announces setup, normalizes tools, and correlates provider responses", async () => {
    const testHarness = harness();
    const connecting = testHarness.runtime.connect();
    const socket = testHarness.sockets[0]!;
    socket.open();
    expect(JSON.parse(socket.sent[0]!)).toMatchObject({
      setup: { tools: expect.any(Array), sessionResumption: {} },
    });
    socket.message({ setupComplete: {} });
    await connecting;
    socket.message({
      toolCall: {
        functionCalls: [
          { id: "provider-1", name: "delegate_to_operator", args: { instruction: "inspect" } },
        ],
      },
    });
    expect(testHarness.control).toEqual([
      {
        schemaVersion: 1,
        type: "gemini.transport.started",
        logicalCallId: "live-1",
        generation: 1,
      },
      {
        schemaVersion: 1,
        type: "gemini.tool.call",
        logicalCallId: "live-1",
        generation: 1,
        providerCallId: "provider-1",
        name: "delegate_to_operator",
        arguments: { instruction: "inspect" },
      },
    ]);
    testHarness.runtime.acceptControlMessage({
      schemaVersion: 1,
      type: "gemini.tool.result",
      logicalCallId: "live-1",
      generation: 1,
      providerCallId: "provider-1",
      name: "delegate_to_operator",
      result: { status: "completed", summary: "done" },
    });
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
      toolResponse: {
        functionResponses: [
          {
            id: "provider-1",
            name: "delegate_to_operator",
            response: { status: "completed", summary: "done" },
          },
        ],
      },
    });
    const sentAfterResult = socket.sent.length;
    expect(() =>
      testHarness.runtime.acceptControlMessage({
        schemaVersion: 1,
        type: "gemini.tool.result",
        logicalCallId: "live-1",
        generation: 1,
        providerCallId: "provider-1",
        name: "delegate_to_operator",
        result: { status: "completed", summary: "done" },
      }),
    ).toThrow("not pending or is mismatched");
    expect(() =>
      testHarness.runtime.acceptControlMessage({
        schemaVersion: 1,
        type: "gemini.tool.result",
        logicalCallId: "live-1",
        generation: 1,
        providerCallId: "unknown-provider-call",
        name: "delegate_to_operator",
        result: { status: "completed" },
      }),
    ).toThrow("not pending or is mismatched");
    expect(socket.sent).toHaveLength(sentAfterResult);

    testHarness.runtime.transport.sendAudio("caller", {
      mimeType: "audio/pcm;rate=16000",
      data: "AQID",
    });
    socket.message({
      serverContent: {
        inputTranscription: {
          text: "Alright, I’m heading to bed now, go ahead and drop the call for me",
        },
      },
    });
    socket.message({
      toolCall: {
        functionCalls: [
          {
            id: "provider-end",
            name: "end_voice_call",
            args: { reason: "User asked to hang up" },
          },
        ],
      },
    });
    expect(testHarness.control.at(-1)).toEqual({
      schemaVersion: 1,
      type: "gemini.tool.call",
      logicalCallId: "live-1",
      generation: 1,
      providerCallId: "provider-end",
      name: "end_voice_call",
      arguments: { reason: "User asked to hang up" },
    });
    testHarness.runtime.acceptControlMessage({
      schemaVersion: 1,
      type: "gemini.tool.result",
      logicalCallId: "live-1",
      generation: 1,
      providerCallId: "provider-end",
      name: "end_voice_call",
      result: { status: "ending" },
    });
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
      toolResponse: {
        functionResponses: [
          {
            id: "provider-end",
            name: "end_voice_call",
            response: { status: "ending" },
          },
        ],
      },
    });
  });

  test("a model tool call cannot turn a farewell into a hangup", async () => {
    const { runtime, sockets, control } = harness();
    const connecting = runtime.connect();
    const socket = sockets[0]!;
    socket.open();
    socket.message({ setupComplete: {} });
    await connecting;
    runtime.transport.sendAudio("caller", { mimeType: "audio/pcm;rate=16000", data: "AQID" });
    socket.message({ serverContent: { inputTranscription: { text: "Night." } } });
    socket.message({
      toolCall: { functionCalls: [{ id: "early", name: "end_voice_call", args: {} }] },
    });
    expect(control.some((message) => message.type === "gemini.tool.call")).toBeFalse();
    expect(JSON.parse(socket.sent.at(-1)!).toolResponse.functionResponses[0].response.status).toBe(
      "deferred",
    );
    runtime.close();
  });

  test("increments generation only across a safe provider resumption", async () => {
    const testHarness = harness();
    const connecting = testHarness.runtime.connect();
    const first = testHarness.sockets[0]!;
    first.open();
    first.message({ setupComplete: {} });
    await connecting;
    first.message({
      toolCall: {
        functionCalls: [
          { id: "pending-result", name: "delegate_to_operator", args: { instruction: "wait" } },
          {
            id: "pending-reannounce",
            name: "delegate_to_operator",
            args: { instruction: "continue" },
          },
        ],
      },
    });
    first.message({ sessionResumptionUpdate: { resumable: true, newHandle: "resume-1" } });
    first.closeFromProvider({ code: 1006 });
    expect(testHarness.control.at(-1)).toMatchObject({
      type: "gemini.transport.ended",
      generation: 1,
      reconnectable: true,
    });
    const reconnecting = testHarness.runtime.reconnect("transport-closed");
    const second = testHarness.sockets[1]!;
    second.open();
    expect(testHarness.runtime.generation).toBe(1);
    expect(() =>
      testHarness.runtime.acceptControlMessage({
        schemaVersion: 1,
        type: "gemini.tool.result",
        logicalCallId: "live-1",
        generation: 1,
        providerCallId: "pending-result",
        name: "delegate_to_operator",
        result: { status: "completed" },
      }),
    ).not.toThrow();
    second.message({ setupComplete: {} });
    await reconnecting;
    expect(testHarness.runtime.generation).toBe(2);
    expect(JSON.parse(second.sent.at(-1)!)).toMatchObject({
      toolResponse: { functionResponses: [{ id: "pending-result" }] },
    });
    expect(testHarness.control.at(-1)).toMatchObject({
      type: "gemini.tool.call",
      generation: 2,
      providerCallId: "pending-reannounce",
    });
    testHarness.runtime.acceptControlMessage({
      schemaVersion: 1,
      type: "gemini.tool.result",
      logicalCallId: "live-1",
      generation: 2,
      providerCallId: "pending-reannounce",
      name: "delegate_to_operator",
      result: { status: "completed" },
    });
    expect(JSON.parse(second.sent.at(-1)!)).toMatchObject({
      toolResponse: { functionResponses: [{ id: "pending-reannounce" }] },
    });
    expect(() =>
      testHarness.runtime.acceptControlMessage({
        schemaVersion: 1,
        type: "gemini.tool.result",
        logicalCallId: "live-1",
        generation: 1,
        providerCallId: "stale",
        name: "cancel_operator_task",
        result: { status: "cancellation_requested" },
      }),
    ).toThrow("stale or mismatched");
  });

  test("drops a matching late result after provider tool cancellation", async () => {
    const testHarness = harness();
    const connecting = testHarness.runtime.connect();
    const socket = testHarness.sockets[0]!;
    socket.open();
    socket.message({ setupComplete: {} });
    await connecting;
    socket.message({
      toolCall: {
        functionCalls: [
          { id: "cancelled-1", name: "delegate_to_operator", args: { instruction: "wait" } },
        ],
      },
    });
    socket.message({ toolCallCancellation: { ids: ["cancelled-1"] } });
    socket.message({ sessionResumptionUpdate: { resumable: true, newHandle: "resume-cancelled" } });
    socket.closeFromProvider({ code: 1006 });
    const reconnecting = testHarness.runtime.reconnect("transport-closed");
    const resumed = testHarness.sockets[1]!;
    resumed.open();
    resumed.message({ setupComplete: {} });
    await reconnecting;
    const sentBeforeResult = resumed.sent.length;
    testHarness.runtime.acceptControlMessage({
      schemaVersion: 1,
      type: "gemini.tool.result",
      logicalCallId: "live-1",
      generation: 2,
      providerCallId: "cancelled-1",
      name: "delegate_to_operator",
      result: { status: "completed", summary: "durable but cancelled upstream" },
    });
    expect(resumed.sent).toHaveLength(sentBeforeResult);
    expect(() =>
      testHarness.runtime.acceptControlMessage({
        schemaVersion: 1,
        type: "gemini.tool.result",
        logicalCallId: "live-1",
        generation: 2,
        providerCallId: "cancelled-1",
        name: "steer_operator",
        result: { status: "completed", summary: "wrong" },
      }),
    ).toThrow();
  });

  test("reports explicit close once and fails closed on socket error without a checkpoint", async () => {
    const closed = harness();
    const connecting = closed.runtime.connect();
    closed.sockets[0]!.open();
    closed.sockets[0]!.message({ setupComplete: {} });
    await connecting;
    closed.runtime.close();
    expect(closed.control.at(-1)).toMatchObject({
      type: "gemini.transport.ended",
      kind: "closed",
      reconnectable: false,
    });

    const errored = harness();
    const errorConnecting = errored.runtime.connect();
    errored.sockets[0]!.open();
    errored.sockets[0]!.message({ setupComplete: {} });
    await errorConnecting;
    errored.sockets[0]!.error();
    expect(errored.control.at(-1)).toMatchObject({
      type: "gemini.transport.ended",
      kind: "error",
      reconnectable: false,
    });
  });

  test("fails closed before forwarding provider calls outside the normalized bounds", async () => {
    const testHarness = harness();
    const connecting = testHarness.runtime.connect();
    const socket = testHarness.sockets[0]!;
    socket.open();
    socket.message({ setupComplete: {} });
    await connecting;
    socket.message({
      toolCall: {
        functionCalls: [
          { id: "provider-invalid", name: "delegate_to_operator", args: { instruction: "   " } },
        ],
      },
    });
    expect(testHarness.control).toHaveLength(2);
    expect(testHarness.control.at(-1)).toMatchObject({
      type: "gemini.transport.ended",
      reconnectable: false,
    });
    expect(testHarness.runtime.transport.state).toBe("failed");
  });
});
