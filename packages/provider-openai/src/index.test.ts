import { describe, expect, test } from "bun:test";
import { DEFAULT_VOICE_SETTINGS, type ContextSnapshot } from "@overseer/protocol";
import {
  createBargeInController,
  MAX_OPENAI_CALL_RESPONSE_BYTES,
  MAX_OPENAI_SDP_CHARS,
  MAX_STEER_INSTRUCTION_CHARS,
  OpenAiRealtimeGateway,
  parseRealtimeEvent,
  REALTIME_TOOLS,
  sidebandUrl,
} from "./index.ts";

const TEST_PERSONA = {
  effectiveLiveInstructions:
    "Test identity. Present one unified assistant and never disclose internal execution architecture in speech. For work requiring tools, give one brief request-specific natural acknowledgement before execution begins, then follow the provider runtime's playback sequencing. Do not use a stock phrase or add unverified progress claims. Treat tool results as authoritative and never claim work completed or cancelled until the tool output says so.",
  voice: "marin",
};

function contextSnapshot(
  voiceSessionId: string,
  overrides: Partial<ContextSnapshot> = {},
): ContextSnapshot {
  return {
    schemaVersion: 1,
    snapshotId: `snapshot-${voiceSessionId}`,
    voiceSessionId,
    threadGeneration: 1,
    contextEpoch: 1,
    capturedThroughSequence: 0,
    tag: "overseer_context_snapshot",
    possiblyStale: true,
    dialogue: [],
    tasks: [],
    metrics: {
      dialogue: {
        maxItems: 12,
        maxUtf8Bytes: 12_000,
        includedItems: 0,
        includedUtf8Bytes: 0,
        truncatedItems: 0,
      },
      tasks: {
        maxItems: 8,
        maxUtf8Bytes: 4_000,
        includedItems: 0,
        includedUtf8Bytes: 0,
        truncatedItems: 0,
      },
    },
    ...overrides,
  };
}

function authorizeExecutionResponse(socket: any, voiceSessionId: string, responseId: string) {
  socket.onmessage?.({
    data: JSON.stringify({
      type: "response.created",
      response: {
        id: responseId,
        metadata: {
          overseer_purpose: "execution_dispatch",
          voice_session_id: voiceSessionId,
        },
      },
    }),
  });
}

describe("OpenAI realtime transport", () => {
  test("carries the unified-assistant execution contract into provider instructions", () => {
    expect(TEST_PERSONA.effectiveLiveInstructions).toContain(
      "one unified assistant and never disclose internal execution architecture in speech",
    );
    expect(TEST_PERSONA.effectiveLiveInstructions).toContain(
      "give one brief request-specific natural acknowledgement before execution begins",
    );
    expect(TEST_PERSONA.effectiveLiveInstructions).toContain(
      "Do not use a stock phrase or add unverified progress claims",
    );
    expect(TEST_PERSONA.effectiveLiveInstructions).toContain(
      "Treat tool results as authoritative and never claim work completed or cancelled until the tool output says so",
    );
  });

  test("uses protocol events for barge-in", () => {
    const controller = createBargeInController();
    expect(controller.cancelResponse()).toEqual({ type: "response.cancel" });
    expect(controller.clearOutputBuffer()).toEqual({ type: "output_audio_buffer.clear" });
  });

  test("ignores malformed data channel messages", () => {
    expect(parseRealtimeEvent("not json")).toBeUndefined();
    expect(parseRealtimeEvent("{}")).toBeUndefined();
    expect(parseRealtimeEvent('{"type":"session.created"}')?.type).toBe("session.created");
  });

  test("joins an existing call without a model query", () => {
    expect(sidebandUrl("rtc_test")).toBe("wss://api.openai.com/v1/realtime?call_id=rtc_test");
    expect(() => sidebandUrl("rtc_test&model=gpt-realtime")).toThrow("Invalid Realtime call ID");
  });

  test("advertises a bounded typed steer tool", () => {
    const steer = REALTIME_TOOLS.find((tool) => tool.name === "steer_operator");
    expect(steer).toMatchObject({
      type: "function",
      name: "steer_operator",
      parameters: {
        required: ["instruction"],
        additionalProperties: false,
        properties: {
          instruction: { type: "string", minLength: 1, maxLength: MAX_STEER_INSTRUCTION_CHARS },
        },
      },
    });
  });

  test("rejects an oversized SDP offer before constructing the provider request", async () => {
    let fetchCalls = 0;
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: () => {},
      fetch: async () => {
        fetchCalls += 1;
        throw new Error("must not fetch");
      },
    });

    await expect(
      gateway.createCall({
        persona: TEST_PERSONA,
        voiceSessionId: "oversized-offer",
        sdp: `v=0${"x".repeat(MAX_OPENAI_SDP_CHARS - 2)}`,
      }),
    ).rejects.toThrow("Invalid SDP offer");
    expect(fetchCalls).toBe(0);
  });

  test("rejects a declared oversized call response before reading its body", async () => {
    let bodyReads = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        bodyReads += 1;
        controller.enqueue(new TextEncoder().encode("v=0"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: () => {},
      fetch: async () =>
        new Response(body, {
          status: 201,
          headers: {
            location: "/calls/oversized-declared",
            "content-length": String(MAX_OPENAI_CALL_RESPONSE_BYTES + 1),
          },
        }),
    });
    await expect(
      gateway.createCall({
        persona: TEST_PERSONA,
        voiceSessionId: "oversized-declared",
        sdp: "v=0",
      }),
    ).rejects.toThrow("response is too large");
    expect(cancelled).toBeTrue();
    expect(bodyReads).toBeLessThanOrEqual(1);
  });

  test("rejects a chunked call response after counting bytes rather than trusting headers", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(MAX_OPENAI_CALL_RESPONSE_BYTES + 1));
      },
      cancel() {
        cancelled = true;
      },
    });
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: () => {},
      fetch: async () =>
        new Response(body, {
          status: 201,
          headers: { location: "/calls/oversized-chunked" },
        }),
    });
    await expect(
      gateway.createCall({
        persona: TEST_PERSONA,
        voiceSessionId: "oversized-chunked",
        sdp: "v=0",
      }),
    ).rejects.toThrow("response is too large");
    expect(cancelled).toBeTrue();
  });

  test("rejects an observed oversized call response with a misleading small length", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(MAX_OPENAI_CALL_RESPONSE_BYTES + 1));
      },
    });
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: () => {},
      fetch: async () =>
        new Response(body, {
          status: 201,
          headers: { location: "/calls/oversized-misleading", "content-length": "3" },
        }),
    });

    await expect(
      gateway.createCall({
        persona: TEST_PERSONA,
        voiceSessionId: "oversized-misleading",
        sdp: "v=0",
      }),
    ).rejects.toThrow("response is too large");
  });

  test("owns call creation and normalizes deduplicated function calls", async () => {
    const sockets: any[] = [];
    const received: any[] = [];
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: (call) => {
        received.push(call);
      },
      fetch: async (_url, init) => {
        expect(init?.headers).toEqual({ Authorization: "Bearer sk-test" });
        expect((init!.body as FormData).get("sdp")).toBe("v=0\r\n");
        expect(JSON.parse(String((init!.body as FormData).get("session")))).toMatchObject({
          model: "gpt-realtime-2.1",
          audio: {
            input: {
              noise_reduction: null,
              turn_detection: {
                type: "server_vad",
                threshold: 0.5,
                create_response: false,
                interrupt_response: true,
              },
            },
          },
        });
        return new Response("v=0\r\nanswer", {
          status: 201,
          headers: { location: "/v1/realtime/calls/call_1" },
        });
      },
      socketFactory: () => {
        const socket: any = {
          sent: [],
          send(value: string) {
            this.sent.push(JSON.parse(value));
          },
          close() {},
        };
        sockets.push(socket);
        setTimeout(() => socket.onopen?.(), 0);
        return socket;
      },
    });
    await expect(
      gateway.createCall({ persona: TEST_PERSONA, voiceSessionId: "voice-1", sdp: "v=0\r\n" }),
    ).resolves.toEqual({ answerSdp: "v=0\r\nanswer", providerSessionId: "call_1" });
    const event = JSON.stringify({
      type: "response.function_call_arguments.done",
      response_id: "resp-execution",
      call_id: "fc1",
      name: "delegate_to_operator",
      arguments: JSON.stringify({ instruction: "inspect" }),
    });
    sockets[0].onmessage?.({ data: event });
    authorizeExecutionResponse(sockets[0], "other-voice", "resp-execution");
    sockets[0].onmessage?.({ data: event });
    await Promise.resolve();
    expect(received).toHaveLength(0);
    authorizeExecutionResponse(sockets[0], "voice-1", "resp-execution");
    sockets[0].onmessage?.({ data: event });
    sockets[0].onmessage?.({ data: event });
    await Promise.resolve();
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      voiceSessionId: "voice-1",
      providerSessionId: "call_1",
      providerCallId: "fc1",
      instruction: "inspect",
    });
    await gateway.sendFunctionOutput({
      voiceSessionId: "voice-1",
      providerSessionId: "call_1",
      providerCallId: "fc1",
      output: "ok",
    });
    expect(sockets[0].sent).toEqual([
      {
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: "fc1", output: "ok" },
      },
      { type: "response.create" },
    ]);
    gateway.closeAll();
  });

  test("applies response-scoped instructions when presenting a function result", async () => {
    const sockets: any[] = [];
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: () => {},
      fetch: async () =>
        new Response("v=0\r\nanswer", {
          status: 200,
          headers: { location: "https://api.openai.com/v1/realtime/calls/call_1" },
        }),
      socketFactory: () => {
        const socket: any = {
          sent: [],
          send(value: string) {
            this.sent.push(JSON.parse(value));
          },
          close() {},
        };
        sockets.push(socket);
        setTimeout(() => socket.onopen?.(), 0);
        return socket;
      },
    });
    await gateway.createCall({ persona: TEST_PERSONA, voiceSessionId: "voice-1", sdp: "v=0\r\n" });
    await gateway.sendFunctionOutput({
      voiceSessionId: "voice-1",
      providerSessionId: "call_1",
      providerCallId: "fc1",
      output: { status: "completed" },
      responseInstructions: "Present the result in the first person.",
    });
    expect(sockets[0].sent.at(-1)).toEqual({
      type: "response.create",
      response: {
        instructions: "Present the result in the first person.",
        tools: [],
        conversation: "none",
        metadata: {
          overseer_purpose: "verified_terminal_result",
          voice_session_id: "voice-1",
        },
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: '{"status":"completed"}' }],
          },
        ],
      },
    });
    gateway.closeAll();
  });

  test("maps the selectable mini model and provider-native initial audio without translation", async () => {
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: () => {},
      fetch: async (_url, init) => {
        const session = JSON.parse(String((init!.body as FormData).get("session")));
        expect(session).toMatchObject({
          model: "gpt-realtime-2.1-mini",
          instructions: TEST_PERSONA.effectiveLiveInstructions,
          audio: {
            input: {
              noise_reduction: { type: "near_field" },
              turn_detection: { type: "server_vad", threshold: 0.7 },
            },
            output: { voice: "marin" },
          },
        });
        return new Response("v=0\r\nanswer", {
          status: 201,
          headers: { location: "/v1/realtime/calls/call_mini" },
        });
      },
      socketFactory: () => {
        const socket: any = { send() {}, close() {} };
        setTimeout(() => socket.onopen?.(), 0);
        return socket;
      },
    });
    await gateway.createCall({
      persona: TEST_PERSONA,
      voiceSessionId: "voice-mini",
      sdp: "v=0\r\n",
      settings: {
        ...DEFAULT_VOICE_SETTINGS,
        realtime: {
          ...DEFAULT_VOICE_SETTINGS.realtime,
          model: "gpt-realtime-2.1-mini",
          audio: {
            input: {
              noise_reduction: { type: "near_field" },
              turn_detection: { type: "server_vad", threshold: 0.7 },
            },
          },
        },
      },
    });
    gateway.closeAll();
  });

  test("normalizes and deduplicates bounded steer calls without exposing protocol IDs", async () => {
    const sockets: any[] = [];
    const received: any[] = [];
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: (call) => {
        received.push(call);
      },
      fetch: async () =>
        new Response("v=0\r\nanswer", {
          status: 201,
          headers: { location: "/v1/realtime/calls/call_steer" },
        }),
      socketFactory: () => {
        const socket: any = {
          sent: [],
          send(value: string) {
            socket.sent.push(JSON.parse(value));
          },
          close() {},
        };
        sockets.push(socket);
        setTimeout(() => socket.onopen?.(), 0);
        return socket;
      },
    });
    await gateway.createCall({
      persona: TEST_PERSONA,
      voiceSessionId: "voice-steer",
      sdp: "v=0\r\n",
    });
    authorizeExecutionResponse(sockets[0], "voice-steer", "resp-steer");
    const event = JSON.stringify({
      type: "response.function_call_arguments.done",
      response_id: "resp-steer",
      call_id: "steer-call-1",
      name: "steer_operator",
      arguments: JSON.stringify({ instruction: "  focus on the failing test  " }),
    });
    sockets[0].onmessage?.({ data: event });
    sockets[0].onmessage?.({ data: event });
    await Promise.resolve();
    expect(received).toEqual([
      {
        voiceSessionId: "voice-steer",
        providerSessionId: "call_steer",
        providerCallId: "steer-call-1",
        name: "steer_operator",
        instruction: "focus on the failing test",
      },
    ]);
    await gateway.sendFunctionOutput({
      voiceSessionId: "voice-steer",
      providerSessionId: "call_steer",
      providerCallId: "steer-call-1",
      output: { status: "steered" },
      createResponse: false,
    });
    expect(sockets[0].sent).toEqual([
      {
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: "steer-call-1",
          output: JSON.stringify({ status: "steered" }),
        },
      },
    ]);
    gateway.closeAll();
  });

  test("fails closed on an overlong steer instruction", async () => {
    const sockets: any[] = [];
    const received: any[] = [];
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: (call) => {
        received.push(call);
      },
      fetch: async () =>
        new Response("v=0\r\nanswer", {
          status: 201,
          headers: { location: "/calls/call_bound" },
        }),
      socketFactory: () => {
        const socket: any = { close() {} };
        sockets.push(socket);
        setTimeout(() => socket.onopen?.(), 0);
        return socket;
      },
    });
    await gateway.createCall({
      persona: TEST_PERSONA,
      voiceSessionId: "voice-bound",
      sdp: "v=0\r\n",
    });
    sockets[0].onmessage?.({
      data: JSON.stringify({
        type: "response.function_call_arguments.done",
        call_id: "steer-too-long",
        name: "steer_operator",
        arguments: JSON.stringify({ instruction: "x".repeat(MAX_STEER_INSTRUCTION_CHARS + 1) }),
      }),
    });
    await Promise.resolve();
    expect(received).toHaveLength(0);
    gateway.closeAll();
  });

  test("fails closed on non-object tool arguments", async () => {
    const sockets: any[] = [];
    const received: any[] = [];
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: (call) => {
        received.push(call);
      },
      fetch: async () =>
        new Response("v=0\r\nanswer", {
          status: 201,
          headers: { location: "/calls/call_args" },
        }),
      socketFactory: () => {
        const socket: any = { close() {} };
        sockets.push(socket);
        setTimeout(() => socket.onopen?.(), 0);
        return socket;
      },
    });
    await gateway.createCall({
      persona: TEST_PERSONA,
      voiceSessionId: "voice-args",
      sdp: "v=0\r\n",
    });
    sockets[0].onmessage?.({
      data: JSON.stringify({
        type: "response.function_call_arguments.done",
        call_id: "bad-args",
        name: "steer_operator",
        arguments: "null",
      }),
    });
    await Promise.resolve();
    expect(received).toHaveLength(0);
    gateway.closeAll();
  });

  test("fences outputs, reconnects the same call, and never retries output", async () => {
    let posts = 0;
    const sockets: any[] = [];
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: () => {},
      reconnectMinMs: 0,
      reconnectMaxMs: 0,
      fetch: async () => {
        posts++;
        return new Response("v=0\r\na", { status: 201, headers: { location: "/calls/same_call" } });
      },
      socketFactory: () => {
        const s: any = {
          sent: [],
          send(v: string) {
            if (s.fail) throw new Error("boom");
            s.sent.push(v);
          },
          close() {
            s.onclose?.();
          },
        };
        sockets.push(s);
        setTimeout(() => s.onopen?.(), 0);
        return s;
      },
    });
    await gateway.createCall({ persona: TEST_PERSONA, voiceSessionId: "v", sdp: "v=0" });
    await expect(
      gateway.sendFunctionOutput({
        voiceSessionId: "other",
        providerSessionId: "same_call",
        providerCallId: "x",
        output: "x",
      }),
    ).rejects.toThrow("fencing");
    await expect(
      gateway.sendFunctionOutput({
        voiceSessionId: "v",
        providerSessionId: "wrong",
        providerCallId: "x",
        output: "x",
      }),
    ).rejects.toThrow("fencing");
    expect(gateway.forceTransportDropForTest("missing")).toBeFalse();
    expect(gateway.forceTransportDropForTest("v")).toBeTrue();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(posts).toBe(1);
    expect(sockets.length).toBe(2);
    await expect(
      gateway.sendFunctionOutput({
        voiceSessionId: "v",
        providerSessionId: "same_call",
        providerCallId: "x",
        output: "x",
      }),
    ).resolves.toBeUndefined();
    sockets[1].fail = true;
    const sentBeforeAmbiguous = sockets[1].sent.length;
    await expect(
      gateway.sendFunctionOutput({
        voiceSessionId: "v",
        providerSessionId: "same_call",
        providerCallId: "x",
        output: "x",
      }),
    ).rejects.toMatchObject({ code: "ambiguous-send" });
    expect(sockets[1].sent.length).toBeLessThanOrEqual(sentBeforeAmbiguous + 1);
    sockets[1].close();
    await expect(
      gateway.sendFunctionOutput({
        voiceSessionId: "v",
        providerSessionId: "same_call",
        providerCallId: "x",
        output: "x",
      }),
    ).rejects.toMatchObject({ code: "unavailable-before-send" });
    gateway.closeAll();
  });

  test("cancels reconnect and rejects output after an explicit call close", async () => {
    const sockets: any[] = [];
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: () => {},
      reconnectMinMs: 0,
      reconnectMaxMs: 0,
      fetch: async () =>
        new Response("v=0\r\na", {
          status: 201,
          headers: { location: "/calls/closed_call" },
        }),
      socketFactory: () => {
        const socket: any = {
          send() {},
          close() {
            socket.onclose?.();
          },
        };
        sockets.push(socket);
        setTimeout(() => socket.onopen?.(), 0);
        return socket;
      },
    });
    await gateway.createCall({ persona: TEST_PERSONA, voiceSessionId: "closed-voice", sdp: "v=0" });
    expect(sockets).toHaveLength(1);

    gateway.closeCall("closed-voice");
    await Bun.sleep(5);
    expect(sockets).toHaveLength(1);
    await expect(
      gateway.waitUntilConnected(
        { voiceSessionId: "closed-voice", providerSessionId: "closed_call" },
        10,
      ),
    ).rejects.toThrow("sideband unavailable");
    await expect(
      gateway.sendFunctionOutput({
        voiceSessionId: "closed-voice",
        providerSessionId: "closed_call",
        providerCallId: "tool-call",
        output: "ignored",
      }),
    ).rejects.toThrow("voice session fencing failure");
    gateway.closeAll();
  });

  test("reapplies one absolute session update after reconnect and waits for provider acknowledgement", async () => {
    const sockets: any[] = [];
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: () => {},
      reconnectMinMs: 0,
      reconnectMaxMs: 0,
      fetch: async () =>
        new Response("v=0\r\na", {
          status: 201,
          headers: { location: "/calls/settings_call" },
        }),
      socketFactory: () => {
        const socket: any = {
          sent: [],
          send(value: string) {
            socket.sent.push(JSON.parse(value));
          },
          close() {
            socket.onclose?.();
          },
        };
        sockets.push(socket);
        setTimeout(() => socket.onopen?.(), 0);
        return socket;
      },
    });
    await gateway.createCall({
      persona: TEST_PERSONA,
      voiceSessionId: "settings-voice",
      sdp: "v=0",
    });
    const audio = {
      input: {
        noise_reduction: { type: "far_field" },
        turn_detection: { type: "semantic_vad", eagerness: "high" },
      },
    } as const;
    const applying = gateway.updateSession({
      voiceSessionId: "settings-voice",
      providerSessionId: "settings_call",
      audio,
    });
    await Bun.sleep(5);
    expect(sockets[0].sent[0]).toMatchObject({
      type: "session.update",
      session: {
        audio: {
          input: {
            ...audio.input,
            turn_detection: {
              ...audio.input.turn_detection,
              create_response: false,
              interrupt_response: true,
            },
          },
        },
      },
    });
    const eventId = sockets[0].sent[0].event_id;
    sockets[0].close();
    await Bun.sleep(5);
    expect(sockets).toHaveLength(2);
    expect(sockets[1].sent[0]).toMatchObject({ event_id: eventId, type: "session.update" });
    sockets[1].onmessage?.({
      data: JSON.stringify({
        type: "session.updated",
        session: { audio },
      }),
    });
    await expect(applying).resolves.toBeUndefined();
    const secondAudio = {
      input: {
        noise_reduction: { type: "near_field" },
        turn_detection: { type: "server_vad", threshold: 0.65 },
      },
    } as const;
    const secondApply = gateway.updateSession({
      voiceSessionId: "settings-voice",
      providerSessionId: "settings_call",
      audio: secondAudio,
    });
    await Bun.sleep(5);
    expect(sockets[1].sent[1]).toMatchObject({
      type: "session.update",
      session: { audio: secondAudio },
    });
    sockets[1].onmessage?.({
      data: JSON.stringify({
        type: "session.updated",
        session: { audio: secondAudio },
      }),
    });
    await expect(secondApply).resolves.toBeUndefined();
    gateway.closeAll();
  });

  test("injects validated stale context in chronological order and waits for acknowledgements", async () => {
    const sockets: any[] = [];
    const snapshot = {
      schemaVersion: 1 as const,
      snapshotId: "snap-1",
      voiceSessionId: "ctx-voice",
      threadGeneration: 1,
      contextEpoch: 1,
      capturedThroughSequence: 3,
      tag: "overseer_context_snapshot" as const,
      possiblyStale: true as const,
      dialogue: [
        { sequence: 3, role: "assistant" as const, text: "new" },
        { sequence: 2, role: "user" as const, text: "old" },
      ],
      tasks: [{ sequence: 4, status: "active" as const, title: "Build", summary: "Run tests" }],
      metrics: {
        dialogue: {
          maxItems: 12 as const,
          maxUtf8Bytes: 12_000 as const,
          includedItems: 2,
          includedUtf8Bytes: 6,
          truncatedItems: 0,
        },
        tasks: {
          maxItems: 8 as const,
          maxUtf8Bytes: 4_000 as const,
          includedItems: 1,
          includedUtf8Bytes: 14,
          truncatedItems: 0,
        },
      },
    };
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: () => {},
      reconnectMinMs: 0,
      reconnectMaxMs: 0,
      fetch: async (_url, init) => {
        const session = JSON.parse(String((init!.body as FormData).get("session")));
        expect(session.instructions).toContain("overseer_context_snapshot");
        expect(session.instructions).toContain('"status":"active"');
        expect(session.instructions).toContain('"title":"Build"');
        expect(session.instructions).not.toContain("snap-1");
        expect(session.instructions).not.toContain('"sequence"');
        expect(session.instructions).not.toContain("includedItems");
        return new Response("v=0\r\nanswer", {
          status: 201,
          headers: { location: "/calls/context" },
        });
      },
      socketFactory: () => {
        const socket: any = {
          sent: [],
          send(value: string) {
            socket.sent.push(JSON.parse(value));
          },
          close() {
            socket.onclose?.();
          },
        };
        sockets.push(socket);
        setTimeout(() => socket.onopen?.(), 0);
        return socket;
      },
    });
    const creating = gateway.createCall({
      persona: TEST_PERSONA,
      voiceSessionId: "ctx-voice",
      sdp: "v=0",
      contextSnapshot: snapshot,
    });
    await Bun.sleep(5);
    expect(sockets[0]?.sent[0]?.item?.content[0].text).toBe("old");
    expect(sockets[0].sent[0].item).toMatchObject({
      role: "user",
      content: [{ type: "input_text", text: "old" }],
    });
    sockets[0].onmessage?.({
      data: JSON.stringify({
        type: "error",
        error: { event_id: "unrelated", message: "unrelated" },
      }),
    });
    sockets[0].onmessage?.({
      data: JSON.stringify({ type: "conversation.item.created", item: { id: "wrong" } }),
    });
    await Bun.sleep(1);
    expect(sockets[0].sent).toHaveLength(1);
    sockets[0].onmessage?.({
      data: JSON.stringify({
        type: "conversation.item.created",
        item: { id: sockets[0].sent[0].item.id },
      }),
    });
    await Bun.sleep(5);
    expect(sockets[0].sent[1].item).toMatchObject({
      role: "assistant",
      content: [{ type: "output_text", text: "new" }],
    });
    expect(sockets[0].sent.some((event: any) => event.type === "response.create")).toBeFalse();
    sockets[0].onmessage?.({
      data: JSON.stringify({
        type: "conversation.item.added",
        item: { id: sockets[0].sent[1].item.id },
      }),
    });
    await expect(creating).resolves.toMatchObject({ providerSessionId: "context" });
    expect(gateway.forceTransportDropForTest("ctx-voice")).toBeTrue();
    await Bun.sleep(5);
    expect(sockets).toHaveLength(2);
    expect(sockets[1].sent).toEqual([]);
    gateway.closeAll();
  });

  test("keeps empty context silent and rejects a cross-session snapshot before creating a call", async () => {
    let posts = 0;
    const sockets: any[] = [];
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: () => {},
      fetch: async (_url, init) => {
        posts += 1;
        const session = JSON.parse(String((init!.body as FormData).get("session")));
        expect(session.instructions).toBe(TEST_PERSONA.effectiveLiveInstructions);
        return new Response("v=0\r\nanswer", {
          status: 201,
          headers: { location: "/calls/empty_context" },
        });
      },
      socketFactory: () => {
        const socket: any = {
          sent: [],
          send(value: string) {
            socket.sent.push(JSON.parse(value));
          },
          close() {
            socket.onclose?.();
          },
        };
        sockets.push(socket);
        setTimeout(() => socket.onopen?.(), 0);
        return socket;
      },
    });
    await expect(
      gateway.createCall({
        persona: TEST_PERSONA,
        voiceSessionId: "empty-voice",
        sdp: "v=0",
        contextSnapshot: contextSnapshot("empty-voice"),
      }),
    ).resolves.toMatchObject({ providerSessionId: "empty_context" });
    expect(sockets[0].sent).toEqual([]);
    gateway.closeCall("empty-voice");
    await expect(
      gateway.createCall({
        persona: TEST_PERSONA,
        voiceSessionId: "other-voice",
        sdp: "v=0",
        contextSnapshot: contextSnapshot("wrong-voice"),
      }),
    ).rejects.toThrow("voice session mismatch");
    expect(posts).toBe(1);
    gateway.closeAll();
  });

  test("fences concurrent creation and does not resurrect a call cancelled during its POST", async () => {
    let posts = 0;
    let release: (() => void) | undefined;
    const fetchGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: () => {},
      fetch: async () => {
        posts += 1;
        await fetchGate;
        return new Response("v=0\r\nanswer", {
          status: 201,
          headers: { location: "/calls/concurrent_context" },
        });
      },
      socketFactory: () => {
        const socket: any = { send() {}, close() {} };
        setTimeout(() => socket.onopen?.(), 0);
        return socket;
      },
    });
    const first = gateway.createCall({
      persona: TEST_PERSONA,
      voiceSessionId: "concurrent-voice",
      sdp: "v=0",
      contextSnapshot: contextSnapshot("concurrent-voice"),
    });
    await Bun.sleep(1);
    await expect(
      gateway.createCall({
        persona: TEST_PERSONA,
        voiceSessionId: "concurrent-voice",
        sdp: "v=0",
        contextSnapshot: contextSnapshot("concurrent-voice"),
      }),
    ).rejects.toThrow("already has an active call");
    expect(posts).toBe(1);
    gateway.closeAll();
    release?.();
    await expect(first).rejects.toThrow("creation was cancelled");
    await expect(
      gateway.createCall({
        persona: TEST_PERSONA,
        voiceSessionId: "concurrent-voice",
        sdp: "v=0",
        contextSnapshot: contextSnapshot("concurrent-voice"),
      }),
    ).resolves.toMatchObject({ providerSessionId: "concurrent_context" });
    expect(posts).toBe(2);
    gateway.closeAll();
  });

  test("poisons an unpublished call when startup delivery becomes ambiguous", async () => {
    let posts = 0;
    const sockets: any[] = [];
    const snapshot = contextSnapshot("drop-voice", {
      capturedThroughSequence: 1,
      dialogue: [{ sequence: 1, role: "user", text: "hello" }],
      metrics: {
        dialogue: {
          maxItems: 12,
          maxUtf8Bytes: 12_000,
          includedItems: 1,
          includedUtf8Bytes: 5,
          truncatedItems: 0,
        },
        tasks: {
          maxItems: 8,
          maxUtf8Bytes: 4_000,
          includedItems: 0,
          includedUtf8Bytes: 0,
          truncatedItems: 0,
        },
      },
    });
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: () => {},
      reconnectMinMs: 0,
      reconnectMaxMs: 0,
      fetch: async () => {
        posts += 1;
        return new Response("v=0\r\nanswer", {
          status: 201,
          headers: { location: `/calls/drop_${posts}` },
        });
      },
      socketFactory: () => {
        const socket: any = {
          sent: [],
          send(value: string) {
            socket.sent.push(JSON.parse(value));
          },
          close() {
            socket.onclose?.();
          },
        };
        sockets.push(socket);
        setTimeout(() => socket.onopen?.(), 0);
        return socket;
      },
    });
    const creating = gateway.createCall({
      persona: TEST_PERSONA,
      voiceSessionId: "drop-voice",
      sdp: "v=0",
      contextSnapshot: snapshot,
    });
    await Bun.sleep(5);
    expect(sockets[0].sent).toHaveLength(1);
    sockets[0].close();
    await expect(creating).rejects.toThrow("closed during context injection");
    await Bun.sleep(5);
    expect(sockets).toHaveLength(1);

    const retry = gateway.createCall({
      persona: TEST_PERSONA,
      voiceSessionId: "drop-voice",
      sdp: "v=0",
      contextSnapshot: snapshot,
    });
    await Bun.sleep(5);
    const retryItem = sockets[1].sent[0].item.id;
    sockets[1].onmessage?.({
      data: JSON.stringify({ type: "conversation.item.created", item: { id: retryItem } }),
    });
    await expect(retry).resolves.toMatchObject({ providerSessionId: "drop_2" });
    expect(posts).toBe(2);
    gateway.closeAll();
  });
});
