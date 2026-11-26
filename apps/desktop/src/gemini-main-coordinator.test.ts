import { describe, expect, test } from "bun:test";
import { geminiEnabled } from "@overseer/protocol";
import type {
  GeminiLiveSocket,
  GeminiSocketCloseEvent,
  GeminiSocketMessageEvent,
} from "@overseer/provider-gemini";
import type { GeminiControlClientMessage } from "@overseer/protocol";
import {
  DesktopGeminiCoordinator,
  GeminiContextSnapshotStage,
  type DesktopControlIdentity,
  type GeminiRendererTarget,
} from "./gemini-main-coordinator.ts";

const livePersona = {
  provider: "gemini" as const,
  voice: "Kore",
  systemInstruction: "Test live system.",
  promptHash: "a".repeat(64),
};

const snapshot = {
  schemaVersion: 1 as const,
  snapshotId: "snap",
  voiceSessionId: "voice",
  threadGeneration: 1,
  contextEpoch: 1,
  capturedThroughSequence: 2,
  tag: "overseer_context_snapshot" as const,
  possiblyStale: true as const,
  dialogue: [
    { sequence: 2, role: "assistant" as const, text: "world" },
    { sequence: 1, role: "user" as const, text: "hello" },
  ],
  tasks: [],
  metrics: {
    dialogue: {
      maxItems: 12,
      maxUtf8Bytes: 12000,
      includedItems: 2,
      includedUtf8Bytes: 10,
      truncatedItems: 0,
    },
    tasks: {
      maxItems: 8,
      maxUtf8Bytes: 4000,
      includedItems: 0,
      includedUtf8Bytes: 0,
      truncatedItems: 0,
    },
  },
};

class FakeSocket implements GeminiLiveSocket {
  readonly sent: string[] = [];
  readonly listeners = new Map<string, Array<(event?: any) => void>>();
  closed = false;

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

function fixture(environment: NodeJS.ProcessEnv = {}) {
  const sockets: FakeSocket[] = [];
  const control: GeminiControlClientMessage[] = [];
  const renderer: string[] = [];
  let identity: DesktopControlIdentity = { sessionId: "voice", connectionEpoch: 1, livePersona };
  const coordinator = new DesktopGeminiCoordinator({
    environment: {
      OVERSEER_VOICE_PROVIDER: "gemini",
      GEMINI_API_KEY: "secret",
      ...environment,
    },
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    currentControlIdentity: () => identity,
    sendControl: (_id, message) => {
      control.push(message);
      return true;
    },
    createLogicalCallId: () => "logical-call",
  });
  const target: GeminiRendererTarget = {
    id: 7,
    isDestroyed: () => false,
    send: (_channel, message) => renderer.push(message),
  };
  return {
    coordinator,
    sockets,
    control,
    renderer,
    target,
    setIdentity: (value: DesktopControlIdentity) => (identity = value),
  };
}

async function start(value: ReturnType<typeof fixture>) {
  const starting = value.coordinator.start(value.target, {
    sessionId: "voice",
    connectionEpoch: 1,
    livePersona,
  });
  const socket = value.sockets[0];
  socket?.emit("open");
  socket?.message({ setupComplete: {} });
  expect(await starting).toEqual({ available: true });
  return socket as FakeSocket;
}

describe.skipIf(!geminiEnabled(process.env))("DesktopGeminiCoordinator", () => {
  test("stages, deduplicates, consumes, and fences context delivery", () => {
    const stage = new GeminiContextSnapshotStage();
    const identity = { sessionId: "voice", connectionEpoch: 1 };
    const delivery = {
      schemaVersion: 1,
      deliveryId: "d1",
      voiceSessionId: "voice",
      recipientId: "desktop",
      owner: "desktop" as const,
      connectionEpoch: 1,
      threadGeneration: 1,
      contextEpoch: 1,
      cursor: 1,
      payload: { kind: "context_snapshot" as const, snapshot },
      createdAt: "2026-07-30T08:00:00.000Z",
    };
    expect(stage.stage(7, delivery, identity, "desktop")).toBe("staged");
    expect(stage.stage(7, delivery, identity, "desktop")).toBe("duplicate");
    expect(() => stage.stage(7, { ...delivery, deliveryId: "d2" }, identity, "desktop")).toThrow(
      "duplicate mismatch",
    );
    expect(stage.consume(7, identity).dialogue[0]?.text).toBe("world");
    expect(() => stage.consume(7, identity)).toThrow("required");
    expect(() =>
      stage.stage(7, delivery, { sessionId: "other", connectionEpoch: 1 }, "desktop"),
    ).toThrow("stale");
  });
  test("starts a recorded Gemini session when the new-session default is OpenAI", async () => {
    const value = fixture({ OVERSEER_VOICE_PROVIDER: "openai" });
    expect(await start(value)).toBeDefined();
  });

  test("fences a superseded control close after replacement authentication", async () => {
    const value = fixture();
    const socket = await start(value);
    value.setIdentity({ sessionId: "voice", connectionEpoch: 2, livePersona });
    value.coordinator.controlConnected(7, "voice", 2);
    value.coordinator.controlDisconnected(7, 1);
    socket.message({
      toolCall: {
        functionCalls: [{ id: "provider-call", name: "cancel_operator_task", args: {} }],
      },
    });
    expect(value.control.at(-1)).toMatchObject({
      type: "gemini.tool.call",
      providerCallId: "provider-call",
    });
  });

  test("validates identity and audio inside the checked coordinator", async () => {
    const value = fixture();
    expect(
      await value.coordinator.start(value.target, {
        sessionId: "other",
        connectionEpoch: 1,
        livePersona,
      }),
    ).toEqual({
      available: false,
      reason: "Gemini control identity is stale or mismatched",
    });
    await start(value);
    expect(
      value.coordinator.sendAudio(7, { mimeType: "audio/pcm;rate=24000", data: "AQI=" }),
    ).toEqual({
      accepted: false,
      reason: "Gemini audio IPC payload is invalid",
    });
  });
});
