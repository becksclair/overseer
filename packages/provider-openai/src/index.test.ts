import { describe, expect, test } from "bun:test";
import { DEFAULT_VOICE_SETTINGS } from "@overseer/protocol";
import {
  createBargeInController,
  MAX_STEER_INSTRUCTION_CHARS,
  OpenAiRealtimeGateway,
  parseRealtimeEvent,
  REALTIME_TOOLS,
  sidebandUrl,
} from "./index.ts";

describe("OpenAI realtime transport", () => {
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
              turn_detection: { type: "server_vad", threshold: 0.5 },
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
      gateway.createCall({ voiceSessionId: "voice-1", sdp: "v=0\r\n" }),
    ).resolves.toEqual({ answerSdp: "v=0\r\nanswer", providerSessionId: "call_1" });
    const event = JSON.stringify({
      type: "response.function_call_arguments.done",
      call_id: "fc1",
      name: "delegate_to_operator",
      arguments: JSON.stringify({ instruction: "inspect" }),
    });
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

  test("maps the selectable mini model and provider-native initial audio without translation", async () => {
    const gateway = new OpenAiRealtimeGateway({
      apiKey: "sk-test",
      onFunctionCall: () => {},
      fetch: async (_url, init) => {
        const session = JSON.parse(String((init!.body as FormData).get("session")));
        expect(session).toMatchObject({
          model: "gpt-realtime-2.1-mini",
          audio: {
            input: {
              noise_reduction: { type: "near_field" },
              turn_detection: { type: "server_vad", threshold: 0.7 },
            },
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
    await gateway.createCall({ voiceSessionId: "voice-steer", sdp: "v=0\r\n" });
    const event = JSON.stringify({
      type: "response.function_call_arguments.done",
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
    await gateway.createCall({ voiceSessionId: "voice-bound", sdp: "v=0\r\n" });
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
    await gateway.createCall({ voiceSessionId: "voice-args", sdp: "v=0\r\n" });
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
    await gateway.createCall({ voiceSessionId: "v", sdp: "v=0" });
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
    await gateway.createCall({ voiceSessionId: "closed-voice", sdp: "v=0" });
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
    await gateway.createCall({ voiceSessionId: "settings-voice", sdp: "v=0" });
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
    await Bun.sleep(1);
    expect(sockets[0].sent[0]).toMatchObject({
      type: "session.update",
      session: { audio },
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
    await Bun.sleep(1);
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
});
