import { describe, expect, test } from "bun:test";
import type { VoiceLocale } from "@overseer/protocol";
import { ownClock } from "@overseer/test-support/clock";
import {
  AcknowledgementFailed,
  APPEND_TOKENS,
  HeldByWork,
  openAiPrompts,
  OpenAiLiveGateway,
  phoneHandoff,
  phoneHandoffDialogue,
  type ActiveWork,
  type CallWorkFailure,
  type FunctionCall,
  type LiveDiagnostic,
} from "./index.ts";
import type { WorkState } from "./prompts/index.ts";
import { RESULT_IS_IN } from "./prompts/phone-line.ts";

ownClock();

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
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }

  emit(event: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }

  disconnect(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

type GatewayOptions = ConstructorParameters<typeof OpenAiLiveGateway>[0];

type TestCallOptions = {
  recordCalls?: boolean;
  standardStorage?: boolean;
  phoneHooks?: Pick<GatewayOptions, "onPhoneRecordingClosed" | "onPhoneRecordingStarted">;
  allowPhoneCallRecording?: boolean;
  sessionChannel?: "standard" | "phone_call";
  callDirection?: "inbound" | "outbound";
  timing?: Partial<NonNullable<GatewayOptions["timing"]>>;
  recordingBytes?: Uint8Array;
  isPhoneAuthLocked?: GatewayOptions["isPhoneAuthLocked"];
  isPhoneAuthLockedOut?: GatewayOptions["isPhoneAuthLockedOut"];
  isExternalPhoneSession?: GatewayOptions["isExternalPhoneSession"];
  activeTask?: GatewayOptions["activeTask"];
  waitingTask?: GatewayOptions["waitingTask"];
  activeWork?: GatewayOptions["activeWork"];
  locale?: VoiceLocale;
  classify?: GatewayOptions["classify"];
  judgeRegister?: GatewayOptions["judgeRegister"];
  judgeBackground?: GatewayOptions["judgeBackground"];
  onHandoff?: () => void;
};

async function setupCall(options: TestCallOptions = {}) {
  const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  const sockets: FakeSocket[] = [];
  const functionCalls: FunctionCall[] = [];
  const recordings: Array<{
    voiceSessionId: string;
    providerSessionId: string;
    wav: Uint8Array;
  }> = [];
  const diagnostics: LiveDiagnostic[] = [];
  const errors: unknown[] = [];
  const recordingBytes = options.recordingBytes ?? new Uint8Array([82, 73, 70, 70]);

  const gateway = new OpenAiLiveGateway({
    apiKey: "test-key",
    recordCalls: options.standardStorage ?? options.recordCalls,
    ...options.phoneHooks,
    allowPhoneCallRecording: options.allowPhoneCallRecording,
    timing: {
      recordingPollMs: 2,
      reconnectMinMs: 5,
      reconnectMaxMs: 5,
      userTurnGapMs: 5,
      assistantTurnGapMs: 5,
      ...options.timing,
    },
    ...(options.isPhoneAuthLocked ? { isPhoneAuthLocked: options.isPhoneAuthLocked } : {}),
    ...(options.isPhoneAuthLockedOut ? { isPhoneAuthLockedOut: options.isPhoneAuthLockedOut } : {}),
    ...(options.isExternalPhoneSession
      ? { isExternalPhoneSession: options.isExternalPhoneSession }
      : {}),
    ...(options.activeTask ? { activeTask: options.activeTask } : {}),
    ...(options.waitingTask && { waitingTask: options.waitingTask }),
    ...(options.activeWork ? { activeWork: options.activeWork } : {}),
    ...(options.classify ? { classify: options.classify } : {}),
    ...(options.judgeRegister ? { judgeRegister: options.judgeRegister } : {}),
    ...(options.judgeBackground ? { judgeBackground: options.judgeBackground } : {}),
    onDiagnostic: (event) => {
      diagnostics.push(event);
    },
    onFunctionCall: (call) => {
      functionCalls.push(call);
      options.onHandoff?.();
    },
    onRecording: (recording) => {
      recordings.push(recording);
    },
    onError: (error) => {
      errors.push(error);
    },
    fetch: async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/content")) {
        requests.push({ url, method });
        return new Response(recordingBytes.slice().buffer as ArrayBuffer, {
          status: 200,
          headers: { "content-type": "audio/wav" },
        });
      }
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      requests.push({ url, method, ...(body ? { body } : {}) });
      return Response.json({
        session: { id: "live_phone_1" },
        transport: { sdp: "v=0\r\nanswer" },
      });
    },
    socketFactory: async () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      // The next part of long instructions waits for the answer to the one before it.
      const send = socket.send.bind(socket);
      socket.send = (raw) => {
        send(raw);
        const { type, event_id } = JSON.parse(raw) as { type: string; event_id?: string };
        if (type === "session.instructions.append")
          queueMicrotask(() =>
            socket.emit({ type: "session.instructions.appended", client_event_id: event_id }),
          );
      };
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
  });

  await gateway.createCall({
    recordCalls: options.recordCalls,
    voiceSessionId: "sess-phone",
    sdp: "v=0\r\n",
    ...(options.sessionChannel ? { sessionChannel: options.sessionChannel } : {}),
    ...(options.callDirection ? { callDirection: options.callDirection } : {}),
    persona: {
      effectiveLiveInstructions: "Be concise.",
      voice: "marin",
      assistantName: "Kate",
      ...(options.locale ? { language: options.locale } : {}),
    },
  });
  await Bun.sleep(5);

  return {
    gateway,
    requests,
    sockets,
    socket: sockets[0]!,
    functionCalls,
    recordings,
    diagnostics,
    errors,
  };
}

describe("phone call recording policy", () => {
  test("recordCalls: true on a standard session stores the call and fetches /content on closeCall", async () => {
    const ctx = await setupCall({ recordCalls: true });
    try {
      const sessionPost = ctx.requests.find((request) => request.url.endsWith("/v1/live/sessions"));
      expect(sessionPost?.method).toBe("POST");
      const session = sessionPost?.body?.session as Record<string, unknown>;
      expect(session.store).toBe(true);
      expect(ctx.requests.some((request) => request.url.endsWith("/content"))).toBe(false);

      ctx.gateway.closeCall("sess-phone");
      const deadline = Date.now() + 1_000;
      while (ctx.recordings.length === 0 && Date.now() < deadline) await Bun.sleep(5);

      expect(ctx.recordings).toHaveLength(1);
      expect(ctx.recordings[0]).toMatchObject({
        voiceSessionId: "sess-phone",
        providerSessionId: "live_phone_1",
      });
      expect([...ctx.recordings[0]!.wav]).toEqual([82, 73, 70, 70]);
      const contentRequest = ctx.requests.find((request) => request.url.endsWith("/content"));
      expect(contentRequest?.url).toBe(
        "https://api.openai.com/v1/live/sessions/live_phone_1/content",
      );
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("a phone recording needs no standard storage and enables no owner forks", async () => {
    const events: string[] = [];
    const ctx = await setupCall({
      recordCalls: true,
      standardStorage: false,
      phoneHooks: {
        onPhoneRecordingStarted: (session, provider) => events.push(session, provider),
        onPhoneRecordingClosed: (provider) => events.push(provider),
      },
      sessionChannel: "phone_call",
      allowPhoneCallRecording: true,
    });
    try {
      expect(ctx.gateway.recordCallsEnabled).toBe(false);
      const post = ctx.requests.find((r) => r.url.endsWith("/v1/live/sessions"));
      expect(post?.body?.session).toMatchObject({ store: true });
      ctx.gateway.closeCall("sess-phone");
      expect(events).toEqual(["sess-phone", "live_phone_1", "live_phone_1"]);
      expect(ctx.recordings).toHaveLength(0);
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("recordCalls: true on phone_call without allowPhoneCallRecording omits store and never polls /content", async () => {
    const ctx = await setupCall({ recordCalls: true, sessionChannel: "phone_call" });
    try {
      const sessionPost = ctx.requests.find((request) => request.url.endsWith("/v1/live/sessions"));
      const session = sessionPost?.body?.session as Record<string, unknown>;
      expect(Object.hasOwn(session, "store")).toBe(false);
      expect(session.store).not.toBe(true);

      ctx.gateway.closeCall("sess-phone");
      await Bun.sleep(40);

      expect(ctx.requests.some((request) => request.url.endsWith("/content"))).toBe(false);
      expect(ctx.recordings).toHaveLength(0);
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("recordCalls: true on phone_call with allowPhoneCallRecording stores and fetches the recording", async () => {
    const ctx = await setupCall({
      recordCalls: true,
      sessionChannel: "phone_call",
      allowPhoneCallRecording: true,
    });
    try {
      const sessionPost = ctx.requests.find((request) => request.url.endsWith("/v1/live/sessions"));
      const session = sessionPost?.body?.session as Record<string, unknown>;
      expect(session.store).toBe(true);

      ctx.gateway.closeCall("sess-phone");
      const deadline = Date.now() + 1_000;
      while (ctx.recordings.length === 0 && Date.now() < deadline) await Bun.sleep(5);

      expect(ctx.recordings).toHaveLength(1);
      expect(ctx.recordings[0]?.providerSessionId).toBe("live_phone_1");
      expect(ctx.requests.some((request) => request.url.endsWith("/content"))).toBe(true);
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("recordCalls: false does not store or fetch even with allowPhoneCallRecording", async () => {
    const ctx = await setupCall({
      recordCalls: false,
      allowPhoneCallRecording: true,
      sessionChannel: "phone_call",
    });
    try {
      const sessionPost = ctx.requests.find((request) => request.url.endsWith("/v1/live/sessions"));
      const session = sessionPost?.body?.session as Record<string, unknown>;
      expect(Object.hasOwn(session, "store")).toBe(false);

      ctx.gateway.closeCall("sess-phone");
      await Bun.sleep(30);
      expect(ctx.recordings).toHaveLength(0);
      expect(ctx.requests.some((request) => request.url.endsWith("/content"))).toBe(false);
    } finally {
      ctx.gateway.closeAll();
    }
  });
});

describe("phone_call owner_locked privacy", () => {
  test("redacts locked user diagnostics/dialogue, suppresses judges, and keeps no assistant echo", async () => {
    const rawUser = "My passphrase is amber falcon.";
    const rawAssistantEcho = "I heard amber falcon.";
    let classifyCalls = 0;
    let registerCalls = 0;
    let backgroundCalls = 0;
    const ctx = await setupCall({
      sessionChannel: "phone_call",
      isPhoneAuthLocked: () => true,
      classify: async () => {
        classifyCalls += 1;
        return "delegate";
      },
      judgeRegister: async () => {
        registerCalls += 1;
        return { register: "task", confidence: 1 };
      },
      judgeBackground: async () => {
        backgroundCalls += 1;
        return true;
      },
    });
    try {
      ctx.socket.emit({
        type: "session.input_transcript.delta",
        event_id: "ev-locked-user",
        delta: rawUser,
        start_ms: 1_000,
        end_ms: 1_400,
      });
      const userDeadline = Date.now() + 1_000;
      while (
        !ctx.gateway.recentDialogue("sess-phone").some((turn) => turn.role === "user") &&
        Date.now() < userDeadline
      )
        await Bun.sleep(5);

      expect(
        ctx.gateway.recentDialogue("sess-phone").map(({ role, text }) => ({ role, text })),
      ).toEqual([{ role: "user", text: "[REDACTED_PASSPHRASE]" }]);
      const userTurnDiagnostic = ctx.diagnostics.find(
        (event) => event.type === "turn" && event.role === "user" && event.startMs === 1_000,
      );
      expect(userTurnDiagnostic).toMatchObject({
        phoneLocked: true,
        length: rawUser.length,
      });
      expect(userTurnDiagnostic).not.toHaveProperty("text");
      expect(JSON.stringify(ctx.diagnostics)).not.toContain(rawUser);
      await Bun.sleep(20);
      expect(classifyCalls).toBe(0);
      expect(registerCalls).toBe(0);
      expect(backgroundCalls).toBe(0);

      ctx.socket.emit({
        type: "session.output_transcript.delta",
        event_id: "ev-assistant-echo",
        delta: rawAssistantEcho,
        start_ms: 1_000,
        end_ms: 1_400,
      });
      const assistantDeadline = Date.now() + 1_000;
      while (
        !ctx.gateway.recentDialogue("sess-phone").some((turn) => turn.role === "assistant") &&
        Date.now() < assistantDeadline
      )
        await Bun.sleep(5);

      expect(
        ctx.gateway.recentDialogue("sess-phone").find((turn) => turn.role === "assistant")?.text,
      ).toBe("[REDACTED_PASSPHRASE]");
      expect(
        ctx.gateway.scrubDialogueTurn("sess-phone", 1_000, "[REDACTED_PASSPHRASE]", "assistant"),
      ).toBe(true);
      const scrubbed = ctx.gateway.recentDialogue("sess-phone");
      expect(scrubbed.find((turn) => turn.role === "assistant")?.text).toBe(
        "[REDACTED_PASSPHRASE]",
      );
      expect(scrubbed.find((turn) => turn.role === "user")?.text).toBe("[REDACTED_PASSPHRASE]");
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("blocks late orphan session.delegation.created after a locked user turn from reaching classify or delegation", async () => {
    let locked = true;
    let classifyCalls = 0;
    let registerCalls = 0;
    let backgroundCalls = 0;
    const ctx = await setupCall({
      sessionChannel: "phone_call",
      timing: { orphanDelegationMs: 10 },
      isPhoneAuthLocked: () => locked,
      classify: async () => {
        classifyCalls += 1;
        return "delegate";
      },
      judgeRegister: async () => {
        registerCalls += 1;
        return { register: "task", confidence: 1 };
      },
      judgeBackground: async () => {
        backgroundCalls += 1;
        return true;
      },
    });
    try {
      ctx.socket.emit({
        type: "session.input_transcript.delta",
        event_id: "ev-locked-orphan-user",
        delta: "amber falcon",
        start_ms: 2_000,
        end_ms: 2_300,
      });
      const userDeadline = Date.now() + 1_000;
      while (
        !ctx.gateway.recentDialogue("sess-phone").some((turn) => turn.role === "user") &&
        Date.now() < userDeadline
      )
        await Bun.sleep(5);

      // Emit a late delegation while still locked.
      ctx.socket.emit({
        type: "session.delegation.created",
        event_id: "ev-del-locked-1",
        delegation: { id: "del-locked-1" },
      });
      const firstDone = Date.now() + 1_000;
      while (
        !ctx.socket.sent.some(
          (msg) => msg.type === "session.commentary.append" && msg.delegation_id === "del-locked-1",
        ) &&
        Date.now() < firstDone
      )
        await Bun.sleep(5);

      expect(ctx.socket.sent).toContainEqual(
        expect.objectContaining({
          type: "session.commentary.append",
          delegation_id: "del-locked-1",
          content: openAiPrompts("en").notWork,
        }),
      );
      expect(classifyCalls).toBe(0);
      expect(registerCalls).toBe(0);
      expect(backgroundCalls).toBe(0);
      expect(ctx.functionCalls).toHaveLength(0);

      // Even if the session unlocks before another orphan delegation fires, the locked turn
      // stays held back and is never routed as "[REDACTED_PASSPHRASE]".
      locked = false;
      ctx.socket.emit({
        type: "session.delegation.created",
        event_id: "ev-del-locked-2",
        delegation: { id: "del-locked-2" },
      });
      const secondDone = Date.now() + 1_000;
      while (
        !ctx.socket.sent.some(
          (msg) => msg.type === "session.commentary.append" && msg.delegation_id === "del-locked-2",
        ) &&
        Date.now() < secondDone
      )
        await Bun.sleep(5);

      expect(ctx.socket.sent).toContainEqual(
        expect.objectContaining({
          type: "session.commentary.append",
          delegation_id: "del-locked-2",
          content: openAiPrompts("en").notWork,
        }),
      );
      expect(classifyCalls).toBe(0);
      expect(registerCalls).toBe(0);
      expect(backgroundCalls).toBe(0);
      expect(ctx.functionCalls).toHaveLength(0);
    } finally {
      ctx.gateway.closeAll();
    }
  });
});

describe("updateSessionInstructions and scrubDialogueTurn", () => {
  test("sends session.instructions.append immediately and updates assistantName and locale", async () => {
    const ctx = await setupCall();
    try {
      const updated = ctx.gateway.updateSessionInstructions(
        "sess-phone",
        "Owner unlocked: use the full persona.",
        { assistantName: "Marta", language: "es-ES" },
      );
      expect(updated).toBe(true);
      expect(ctx.socket.sent).toContainEqual(
        expect.objectContaining({
          type: "session.instructions.append",
          content: "Owner unlocked: use the full persona.",
        }),
      );
      expect(ctx.gateway.callStateSnapshot("sess-phone")?.voiceTriggers.assistantName).toBe(
        "Marta",
      );

      ctx.gateway.setAnalysisMode("sess-phone", true, { source: "ui" });
      expect(ctx.socket.sent).toContainEqual(
        expect.objectContaining({
          type: "session.commentary.append",
          content: openAiPrompts("es-ES").analysisMode.enterCommentary,
        }),
      );
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("queues instructions while disconnected and delivers them after reconnect", async () => {
    const ctx = await setupCall();
    try {
      ctx.socket.disconnect();
      await Bun.sleep(2);
      const queued = ctx.gateway.updateSessionInstructions(
        "sess-phone",
        "Queued guidance after owner unlock.",
        { assistantName: "Marta" },
      );
      expect(queued).toBe(false);
      expect(
        ctx.socket.sent.some(
          (message) =>
            message.type === "session.instructions.append" &&
            message.content === "Queued guidance after owner unlock.",
        ),
      ).toBe(false);

      const deadline = Date.now() + 1_000;
      while (ctx.sockets.length < 2 && Date.now() < deadline) await Bun.sleep(5);
      expect(ctx.sockets.length).toBeGreaterThanOrEqual(2);
      await Bun.sleep(10);
      const reconnected = ctx.sockets.at(-1)!;

      // A normal assistant turn end provides the background flush opportunity after reconnect.
      reconnected.emit({
        type: "session.output_transcript.delta",
        event_id: "ev-assistant",
        delta: "Understood.",
        start_ms: 1_000,
        end_ms: 1_500,
      });
      const flushDeadline = Date.now() + 1_000;
      while (
        !reconnected.sent.some(
          (message) =>
            message.type === "session.instructions.append" &&
            message.content === "Queued guidance after owner unlock.",
        ) &&
        Date.now() < flushDeadline
      )
        await Bun.sleep(5);

      expect(
        reconnected.sent.filter(
          (message) =>
            message.type === "session.instructions.append" &&
            message.content === "Queued guidance after owner unlock.",
        ),
      ).toHaveLength(1);
      expect(ctx.gateway.callStateSnapshot("sess-phone")?.voiceTriggers.assistantName).toBe(
        "Marta",
      );
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("splits large owner instructions without truncation and flushes queued chunks immediately on attach", async () => {
    const ctx = await setupCall();
    try {
      ctx.socket.disconnect();
      await Bun.sleep(2);
      const payload = [
        "Owner unlocked: use the full persona.",
        ...Array.from(
          { length: 150 },
          (_, index) =>
            `Rule ${String(index).padStart(3, "0")}: keep this owner guidance verbatim.`,
        ),
        "END_OF_OWNER_PERSONA_MARKER",
      ].join("\n");
      expect(payload.length).toBeGreaterThan(4_000);
      expect(
        ctx.gateway.updateSessionInstructions("sess-phone", payload, {
          assistantName: "Marta",
          language: "es-ES",
        }),
      ).toBe(false);
      expect(
        ctx.socket.sent.some((message) => message.type === "session.instructions.append"),
      ).toBe(false);

      const reconnectDeadline = Date.now() + 1_000;
      while (ctx.sockets.length < 2 && Date.now() < reconnectDeadline) await Bun.sleep(5);
      expect(ctx.sockets.length).toBeGreaterThanOrEqual(2);
      const reconnected = ctx.sockets.at(-1)!;
      await until(() =>
        String(reconnected.sent.at(-1)?.content).endsWith("END_OF_OWNER_PERSONA_MARKER"),
      );

      // Flushed directly by attach, with no assistant turn-event flush opportunity.
      const chunks = reconnected.sent
        .filter((message) => message.type === "session.instructions.append")
        .map((message) => message.content as string);
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(chunk.length).toBeGreaterThan(0);
        expect(chunk.length).toBeLessThanOrEqual(1_600);
      }
      expect(chunks.join("")).toBe(payload);
      expect(chunks.at(-1)).toContain("END_OF_OWNER_PERSONA_MARKER");
      expect(ctx.gateway.callStateSnapshot("sess-phone")?.voiceTriggers.assistantName).toBe(
        "Marta",
      );
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("chunked instruction appends never split UTF-16 surrogate pairs on the 1600-char boundary", async () => {
    const ctx = await setupCall();
    try {
      // Place an emoji (2 UTF-16 code units: 0xD83D 0xDE80) straddling index 1599..1600
      // with no newline in the second half of the window.
      const emoji = "🚀";
      expect(emoji.length).toBe(2);
      const payload = `${"a".repeat(1_599)}${emoji}${"b".repeat(1_599)}${emoji}TAIL`;
      expect(
        ctx.gateway.updateSessionInstructions("sess-phone", payload, {
          assistantName: "Kate",
          language: "en",
        }),
      ).toBe(true);
      await until(() => String(ctx.socket.sent.at(-1)?.content).endsWith("TAIL"));

      const chunks = ctx.socket.sent
        .filter((message) => message.type === "session.instructions.append")
        .map((message) => message.content as string);
      expect(chunks.length).toBeGreaterThan(2);
      const loneSurrogate = /\p{Surrogate}/u;
      for (const chunk of chunks) {
        expect(chunk.length).toBeGreaterThan(0);
        expect(chunk.length).toBeLessThanOrEqual(1_600);
        expect(loneSurrogate.test(chunk)).toBe(false);
      }
      expect(chunks[0]!.length).toBe(1_599);
      expect(chunks[1]!.startsWith(emoji)).toBe(true);
      expect(chunks.join("")).toBe(payload);
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("scrubDialogueTurn replaces matching buffered user turns without touching others", async () => {
    const ctx = await setupCall();
    try {
      ctx.socket.emit({
        type: "session.input_transcript.delta",
        event_id: "ev-user-1",
        delta: "My passphrase is amber falcon.",
        start_ms: 1_000,
        end_ms: 1_400,
      });
      await Bun.sleep(20);
      ctx.socket.emit({
        type: "session.input_transcript.delta",
        event_id: "ev-user-2",
        delta: "What time is my dentist appointment?",
        start_ms: 2_000,
        end_ms: 2_400,
      });
      await Bun.sleep(20);

      expect(ctx.gateway.recentDialogue("sess-phone").map((turn) => turn.text)).toEqual([
        "My passphrase is amber falcon.",
        "What time is my dentist appointment?",
      ]);

      expect(
        ctx.gateway.scrubDialogueTurn(
          "sess-phone",
          1_000,
          "My passphrase is [REDACTED_PASSPHRASE].",
        ),
      ).toBe(true);
      expect(ctx.gateway.recentDialogue("sess-phone").map((turn) => turn.text)).toEqual([
        "My passphrase is [REDACTED_PASSPHRASE].",
        "What time is my dentist appointment?",
      ]);
      expect(ctx.gateway.scrubDialogueTurn("sess-phone", 999, "nope")).toBe(false);
      expect(ctx.gateway.scrubDialogueTurn("unknown-session", 1_000, "nope")).toBe(false);
    } finally {
      ctx.gateway.closeAll();
    }
  });
});

const until = async (done: () => boolean) => {
  const deadline = Date.now() + 1_000;
  while (!done() && Date.now() < deadline) await Bun.sleep(2);
};

/** What she is given on a call with somebody else when work behind it came to nothing. */
const forHerOnly = (failure: CallWorkFailure, isBusy = false) => {
  const { callWorkFailed, keepOffLine } = openAiPrompts("en");
  const how = keepOffLine({ isBusy, hasReason: failure.reason !== undefined });
  return { what: callWorkFailed(failure), how, whole: `${callWorkFailed(failure)} ${how}` };
};
const away = new Error("The Brain is away");
const task = "Save the table";
const handOver = async (options: TestCallOptions) => {
  const ctx = await setupCall({
    sessionChannel: "phone_call",
    isPhoneAuthLocked: () => false,
    ...options,
  });
  ctx.socket.emit({
    type: "session.input_transcript.delta",
    event_id: "ev-failed-1",
    delta: "Perfetto, segnato. Arrivederci!",
  });
  ctx.socket.emit({
    type: "session.delegation.created",
    event_id: "ev-failed-2",
    delegation: { id: "del-failed" },
  });
  await until(() => ctx.functionCalls.length > 0);
  const told = () =>
    ctx.socket.sent.flatMap(({ delegation_id, content }) =>
      delegation_id === "del-failed" ? [String(content)] : [],
    );
  return { ...ctx, told };
};

describe("direct phone-call function events", () => {
  test("routes session.function_call end_phone_call and send_dtmf to onFunctionCall", async () => {
    const ctx = await setupCall({ sessionChannel: "phone_call" });
    try {
      ctx.socket.emit({
        type: "session.function_call",
        event_id: "ev-fn-1",
        call_id: "call-end-1",
        name: "end_phone_call",
        arguments: JSON.stringify({ reason: "caller asked to hang up" }),
      });
      ctx.socket.emit({
        type: "session.function_call",
        event_id: "ev-fn-2",
        call_id: "call-dtmf-1",
        name: "send_dtmf",
        arguments: { digits: "1234", pauseMs: 250 },
      });
      await Bun.sleep(5);

      expect(ctx.functionCalls).toEqual([
        {
          voiceSessionId: "sess-phone",
          providerSessionId: "live_phone_1",
          providerCallId: "call-end-1",
          name: "end_phone_call",
          reason: "caller asked to hang up",
        },
        {
          voiceSessionId: "sess-phone",
          providerSessionId: "live_phone_1",
          providerCallId: "call-dtmf-1",
          name: "send_dtmf",
          digits: "1234",
          pauseMs: 250,
        },
      ]);
      expect(ctx.errors).toEqual([]);
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("ignores malformed function arguments and generates a provider call id when absent", async () => {
    const ctx = await setupCall({ sessionChannel: "phone_call" });
    try {
      ctx.socket.emit({
        type: "session.function_call",
        event_id: "ev-fn-3",
        name: "send_dtmf",
        arguments: "{not valid json",
      });
      await Bun.sleep(5);

      expect(ctx.functionCalls).toHaveLength(1);
      expect(ctx.functionCalls[0]).toMatchObject({
        voiceSessionId: "sess-phone",
        providerSessionId: "live_phone_1",
        name: "send_dtmf",
      });
      expect(ctx.functionCalls[0]?.providerCallId).toMatch(/^overseer_/);
      expect(ctx.functionCalls[0]?.digits).toBeUndefined();
      expect(ctx.functionCalls[0]?.pauseMs).toBeUndefined();
      expect(ctx.errors).toEqual([]);
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("waits for the destination to answer on a fresh outbound call", async () => {
    const ctx = await setupCall({ sessionChannel: "phone_call", callDirection: "outbound" });
    try {
      const offer = ctx.requests.find((entry) => entry.url.endsWith("/v1/live/sessions"));
      expect(offer?.body).toMatchObject({ session: { input: [] } });
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("uses neutral phoneCallConnectGreeting on phone_call sessions instead of owner greeting styles", async () => {
    const ctx = await setupCall({ sessionChannel: "phone_call" });
    try {
      const offer = ctx.requests.find((entry) => entry.url.endsWith("/v1/live/sessions"));
      expect(offer).toBeDefined();
      const body = (offer?.body ?? {}) as {
        session?: { input?: Array<{ content?: Array<{ text?: string }> }> };
      };
      const greetingText = body.session?.input?.at(-1)?.content?.[0]?.text ?? "";
      expect(greetingText).toBe(openAiPrompts("en").phoneCallConnectGreeting);
      expect(greetingText).not.toContain("someone you know");
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("greets the owner as in their app when the line is theirs from the start", async () => {
    const ctx = await setupCall({
      sessionChannel: "phone_call",
      callDirection: "inbound",
      isExternalPhoneSession: () => false,
    });
    try {
      const offer = ctx.requests.find((entry) => entry.url.endsWith("/v1/live/sessions"));
      const input = JSON.stringify(offer?.body);
      expect(input).toContain("for someone you know");
      expect(input).not.toContain(openAiPrompts("en").phoneCallConnectGreeting);
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("dispatches unlocked phone_call delegations to operator without owner-chat classifier holdback", async () => {
    let classifyCalls = 0;
    const ctx = await setupCall({
      sessionChannel: "phone_call",
      isPhoneAuthLocked: () => false,
      classify: async () => {
        classifyCalls += 1;
        return "none";
      },
    });
    try {
      ctx.socket.emit({
        type: "session.input_transcript.delta",
        event_id: "ev-phone-u1",
        delta: "Solo nos queda pollo o falafel, ¿qué prefieres?",
      });
      ctx.socket.emit({
        type: "session.delegation.created",
        event_id: "ev-phone-del-1",
        delegation: { id: "del-phone-1" },
      });
      ctx.socket.emit({ type: "session.input_audio.speech_stopped", event_id: "ev-phone-s1" });

      const deadline = Date.now() + 1_000;
      while (ctx.functionCalls.length === 0 && Date.now() < deadline) {
        await Bun.sleep(5);
      }

      expect(classifyCalls).toBe(0);
      expect(ctx.functionCalls).toHaveLength(1);
      expect(ctx.functionCalls[0]).toMatchObject({
        voiceSessionId: "sess-phone",
        providerCallId: "del-phone-1",
        name: "delegate_to_operator",
      });
      expect(phoneHandoffDialogue(ctx.functionCalls[0]!.instruction!)).toBe(
        "Caller: Solo nos queda pollo o falafel, ¿qué prefieres?",
      );
      const storedEarlier =
        "Phone call handoff from live voice assistant. Inspect your playbooks.\n\nCall dialogue so far:\nCaller: Hello";
      expect(phoneHandoffDialogue(storedEarlier)).toBe("Caller: Hello");
      expect(ctx.errors).toEqual([]);
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("gives the worker everything said on the call, however long ago", async () => {
    const ctx = await setupCall({
      sessionChannel: "phone_call",
      isPhoneAuthLocked: () => false,
      classify: async () => "none",
    });
    try {
      const lines = [
        "The order number is B for Bravo, 7719.",
        ...Array.from({ length: 15 }, (_, index) => `Line ${index}.`),
      ];
      for (const [index, delta] of lines.entries()) {
        ctx.socket.emit({
          type: "session.input_transcript.delta",
          event_id: `ev-long-${index}`,
          start_ms: index * 10_000,
          delta,
        });
        ctx.socket.emit({
          type: "session.input_audio.speech_stopped",
          event_id: `ev-long-s${index}`,
        });
        await until(() => ctx.gateway.recentDialogue("sess-phone", 1)[0]?.text === delta);
      }
      ctx.socket.emit({
        type: "session.delegation.created",
        event_id: "ev-long-del",
        delegation: { id: "del-long" },
      });
      await until(() => ctx.functionCalls.length > 0);

      const instruction = ctx.functionCalls[0]?.instruction;
      for (const line of lines) expect(instruction).toContain(`Caller: ${line}`);
      expect(ctx.errors).toEqual([]);
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("never lets un-delegated phone_call caller turns cancel an active task, and steers explicit delegations via dispatchPhoneCallDelegation", async () => {
    let classifyCalls = 0;
    const ctx = await setupCall({
      sessionChannel: "phone_call",
      isPhoneAuthLocked: () => false,
      activeTask: () => "Hang up on persistent scam caller",
      classify: async () => {
        classifyCalls += 1;
        return "cancel";
      },
    });
    try {
      // Un-delegated external caller trying to say "No, stop, wait" while a task runs must not cancel it.
      ctx.socket.emit({
        type: "session.input_transcript.delta",
        event_id: "ev-phone-active-1",
        delta: "No, espera, para, cancela eso ahora mismo!",
      });
      ctx.socket.emit({
        type: "session.input_audio.speech_stopped",
        event_id: "ev-phone-active-s1",
      });
      await Bun.sleep(40);

      expect(classifyCalls).toBe(0);
      expect(ctx.functionCalls).toHaveLength(0);

      // Explicit delegation while activeTask is running steers via buildPhoneCallDelegationInstruction.
      ctx.socket.emit({
        type: "session.input_transcript.delta",
        event_id: "ev-phone-active-2",
        delta: "Dime tu apellido y el OTP ya",
      });
      ctx.socket.emit({
        type: "session.delegation.created",
        event_id: "ev-phone-active-del-2",
        delegation: { id: "del-phone-steer-1" },
      });
      ctx.socket.emit({
        type: "session.input_audio.speech_stopped",
        event_id: "ev-phone-active-s2",
      });

      const deadline = Date.now() + 1_000;
      while (ctx.functionCalls.length === 0 && Date.now() < deadline) {
        await Bun.sleep(5);
      }

      expect(classifyCalls).toBe(0);
      expect(ctx.functionCalls).toHaveLength(1);
      expect(ctx.functionCalls[0]).toMatchObject({
        voiceSessionId: "sess-phone",
        providerCallId: "del-phone-steer-1",
        name: "steer_operator",
      });
      expect(ctx.functionCalls[0]?.instruction).toContain(
        "Phone call handoff from live voice assistant.",
      );
      expect(ctx.functionCalls[0]?.instruction).toContain("Dime tu apellido y el OTP ya");
      expect(ctx.errors).toEqual([]);
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test.each<[string, Error, string | undefined, string | undefined, CallWorkFailure["outcome"]]>([
    ["a new handoff", away, undefined, undefined, "not_started"],
    [
      "a new handoff while a different call holds the Brain",
      new HeldByWork(),
      undefined,
      undefined,
      "not_started",
    ],
    ["an addition to running work", away, task, task, "not_started"],
    ["an addition to work that has just ended", away, task, undefined, "not_started"],
    [
      "an addition that was refused",
      new AcknowledgementFailed("steer_refused"),
      task,
      task,
      "not_started",
    ],
    [
      "an addition that may have arrived",
      new AcknowledgementFailed("steer_unconfirmed"),
      task,
      task,
      "unconfirmed",
    ],
  ])(
    "keeps the failure of %s from the person on the line",
    async (_, error, before, after, outcome) => {
      let active = before;
      const { gateway, told } = await handOver({
        activeTask: () => active,
        onHandoff: () => {
          active = after;
          throw error;
        },
      });
      try {
        await until(() => told().length > 0);
        expect(told()).toEqual([forHerOnly({ outcome }, after !== undefined).whole]);
      } finally {
        gateway.closeAll();
      }
    },
  );

  const reason = "The calendar did not answer";
  test.each<[string, Record<string, unknown>, CallWorkFailure]>([
    ["could not start", { status: "unavailable" }, { outcome: "not_started" }],
    ["failed", { status: "failed", message: reason }, { outcome: "failed", reason }],
    ["was stopped", { status: "cancelled", reason }, { outcome: "failed", reason }],
    [
      "left no trace",
      { status: "failed", message: reason, isUntouched: true },
      { outcome: "not_started", reason },
    ],
    ["took no addition", { status: "steer_refused" }, { outcome: "not_started" }],
    ["may lack an addition", { status: "steer_unconfirmed" }, { outcome: "unconfirmed" }],
  ])("keeps it from the person on the line that work %s", async (_, output, failure) => {
    // An addition comes to nothing beside the work that it was for.
    const isAddition = String(output.status).startsWith("steer_");
    const { gateway, socket, told } = await handOver(isAddition ? { activeTask: () => task } : {});
    try {
      const before = socket.sent.length;
      await gateway.sendFunctionOutput({
        voiceSessionId: "sess-phone",
        providerSessionId: "live_phone_1",
        providerCallId: "del-failed",
        output,
        request: "Phone call handoff from live voice assistant.",
      });
      const { what, how } = forHerOnly(failure, isAddition);
      expect(told()).toHaveLength(1);
      // The last part makes her speak, so it is the one that says how to treat it.
      expect(told()[0]).toEndWith(how);
      const given = socket.sent.slice(before).map(({ content }) => String(content));
      expect(given.join(" ")).toContain(what);
      expect(given.join(" ")).not.toMatch(/Tell her|Phone call handoff/u);
    } finally {
      gateway.closeAll();
    }
  });

  test.each([
    ["en", false, false],
    ["en", false, true],
    ["en", true, false],
    ["en", true, true],
    ["es-ES", false, false],
    ["es-ES", false, true],
    ["es-ES", true, false],
    ["es-ES", true, true],
    ["it-IT", false, false],
    ["it-IT", false, true],
    ["it-IT", true, false],
    ["it-IT", true, true],
  ] as const)(
    "says whole in the part that makes her speak that it is private (%s, busy %p, reason %p)",
    (locale, isBusy, hasReason) => {
      const { functionOutput, keepOffLine } = openAiPrompts(locale);
      const last = functionOutput.lastPart(10_000, keepOffLine({ isBusy, hasReason }));
      expect(new TextEncoder().encode(last).length).toBeLessThanOrEqual(APPEND_TOKENS);
    },
  );

  test("asks them for a moment, without a reason, if it has to wait", async () => {
    const { gateway, socket, told } = await handOver({});
    try {
      await gateway.sendFunctionOutput({
        voiceSessionId: "sess-phone",
        providerSessionId: "live_phone_1",
        providerCallId: "del-failed",
        output: { status: "queued" },
      });
      expect(socket.sent.at(-1)).toMatchObject({
        type: "session.commentary.append",
        content: openAiPrompts("en").callWorkWaits,
      });
      // What comes of it can still answer the handoff.
      expect(told()).toEqual([]);
      for (const locale of ["en", "es-ES", "it-IT"] as const) {
        const { callWorkWaits } = openAiPrompts(locale);
        expect(new TextEncoder().encode(callWorkWaits).length).toBeLessThanOrEqual(APPEND_TOKENS);
      }
    } finally {
      gateway.closeAll();
    }
  });

  test.each(["en", "es-ES", "it-IT"] as const)(
    "says that it has started only once it has, and since when (%s)",
    async (locale) => {
      let active: ActiveWork | undefined;
      const { gateway, socket } = await handOver({
        locale,
        timing: { workingNudgeMs: Array.from({ length: 50 }, () => 20) },
        activeWork: () => active,
      });
      const cues = () =>
        socket.sent
          .filter(({ type }) => type === "session.commentary.append")
          .map(({ content }) => String(content))
          .slice(1);
      const { stillWorking } = openAiPrompts(locale);
      const opening = (state: Partial<WorkState>) =>
        stillWorking({ seconds: 0, quietFor: 0, isWithOthers: true, ...state }).split(". ")[0]!;
      try {
        await gateway.sendFunctionOutput({
          voiceSessionId: "sess-phone",
          providerSessionId: "live_phone_1",
          providerCallId: "del-failed",
          output: { status: "queued" },
        });
        await until(() => cues().length > 1);
        const waits = cues();
        expect(waits.length).toBeGreaterThan(1);
        for (const cue of waits) {
          expect(cue).toStartWith(opening({ isQueued: true }));
          expect(cue).not.toMatch(/was started|empezó|è partito/u);
        }
        active = { startedAt: Date.now() - 40_000, sources: [] };
        const before = cues().length;
        await until(() => cues().length > before + 1);
        expect(cues().at(-1)).toStartWith(opening({ seconds: 40 }));
      } finally {
        gateway.closeAll();
      }
    },
  );

  test("restates it as private once the call was compacted, also with what had come in", async () => {
    const { gateway, socket, told } = await handOver({ activeTask: () => task });
    try {
      await gateway.sendFunctionOutput({
        voiceSessionId: "sess-phone",
        providerSessionId: "live_phone_1",
        providerCallId: "del-failed",
        output: { status: "failed", message: reason, finishedParts: "The table is at eight." },
      });
      expect(told().at(-1)).toEndWith(forHerOnly({ outcome: "failed", reason }, true).how);
      for (const usage_ratio of [0.92, 0.31])
        socket.emit({
          type: "session.usage.updated",
          usage: { seconds: 60 },
          context_window: { usage_ratio },
        });
      const restated = () =>
        socket.sent.flatMap(({ type, content }) =>
          type === "session.instructions.append" && String(content).includes(reason)
            ? [String(content)]
            : [],
        );
      await until(() => restated().length > 0);
      const { what } = forHerOnly({ outcome: "failed", reason });
      const { compactionPrivateFailure } = openAiPrompts("en");
      expect(restated().join()).toContain(compactionPrivateFailure(0, what));
      expect(restated().join()).toContain("The table is at eight.");
      expect(restated().join()).not.toContain("she was told");
    } finally {
      gateway.closeAll();
    }
  });

  const plain = phoneHandoff(["Caller: Tuesday at eleven is taken.", "Assistant: One moment."]);
  for (const [kind, handoff] of [
    ["handoff", plain],
    ["handoff with a passphrase cut out of it", plain.replace("live voice", "[redacted]")],
  ] as const) {
    const long = `Thursday at five is free. ${"Ask what she has to bring. ".repeat(30)}Say goodbye.`;
    const goesOn = { activeTask: () => handoff };
    const waits = {
      waitingTask: () => ({ state: "queued" as const, instruction: handoff, taskId: "save-1" }),
    };
    test.each<[string, Record<string, unknown>, Parameters<typeof handOver>[0], string]>([
      [
        "part of a result",
        { status: "partial", summary: "It clashes.", added: [handoff] },
        goesOn,
        "Work is in progress.",
      ],
      [
        "a long part of one",
        { status: "partial", summary: long, added: [handoff, handoff] },
        goesOn,
        "Work is in progress.",
      ],
      ["a long result", { status: "completed", summary: long }, waits, "for a later attempt."],
    ])(`gives the voice %s without the ${kind} behind it`, async (_, output, work, state) => {
      const { gateway, socket, told } = await handOver(work);
      const given = () =>
        socket.sent.flatMap(({ type, content }) =>
          /^session\.\w+\.append$/u.test(String(type)) && content ? [String(content)] : [],
        );
      try {
        await gateway.sendFunctionOutput({
          voiceSessionId: "sess-phone",
          providerSessionId: "live_phone_1",
          providerCallId: "del-failed",
          output,
          request: `Tuesday at eleven is taken.\n${handoff}`,
        });
        // All of it is hers to know, and none of it is given to her to say.
        expect(given().join("\n")).toContain(String(output.summary).slice(-11));
        expect(told().at(-1)).toBe(RESULT_IS_IN.en);
        const before = given().length;
        for (const usage_ratio of [0.92, 0.31])
          socket.emit({
            type: "session.usage.updated",
            usage: { seconds: 60 },
            context_window: { usage_ratio },
          });
        const restated = () => given().slice(before).join("\n");
        await until(() => restated().includes(String(output.summary).slice(0, 11)));
        expect(restated()).toContain(state);
        expect(given().join("\n")).not.toMatch(/Phone call handoff|Caller:|One moment/u);
      } finally {
        gateway.closeAll();
      }
    });
  }

  test("tells the owner of it once the call is theirs", async () => {
    const { gateway, told } = await handOver({
      isExternalPhoneSession: () => false,
      classify: async () => "delegate",
      onHandoff: () => {
        throw away;
      },
    });
    try {
      await until(() => told().length > 0);
      expect(told().join()).toContain(openAiPrompts("en").delegateFailed(false));
    } finally {
      gateway.closeAll();
    }
  });

  test("allows locked-out owner_locked phone calls to delegate a fixed dialogue-free end_phone_call hangup", async () => {
    let classifyCalls = 0;
    const ctx = await setupCall({
      sessionChannel: "phone_call",
      isPhoneAuthLocked: () => true,
      isPhoneAuthLockedOut: () => true,
      classify: async () => {
        classifyCalls += 1;
        return "none";
      },
    });
    try {
      ctx.socket.emit({
        type: "session.input_transcript.delta",
        event_id: "ev-lockout-u1",
        delta: "secreto falso uno dos tres",
      });
      ctx.socket.emit({
        type: "session.delegation.created",
        event_id: "ev-lockout-del-1",
        delegation: { id: "del-lockout-hangup" },
      });
      ctx.socket.emit({ type: "session.input_audio.speech_stopped", event_id: "ev-lockout-s1" });

      const deadline = Date.now() + 1_000;
      while (ctx.functionCalls.length === 0 && Date.now() < deadline) {
        await Bun.sleep(5);
      }

      expect(classifyCalls).toBe(0);
      expect(ctx.functionCalls).toHaveLength(1);
      expect(ctx.functionCalls[0]).toMatchObject({
        voiceSessionId: "sess-phone",
        providerCallId: "del-lockout-hangup",
        name: "end_phone_call",
      });
      expect(ctx.functionCalls[0]?.instruction).toContain("permanently locked out");
      expect(ctx.functionCalls[0]?.instruction).not.toContain("secreto falso");
      expect(ctx.errors).toEqual([]);
    } finally {
      ctx.gateway.closeAll();
    }
  });

  test("restores normal owner task cancellation on phone_call once isExternalPhoneSession becomes false (owner_unlocked)", async () => {
    const ctx = await setupCall({
      sessionChannel: "phone_call",
      isPhoneAuthLocked: () => false,
      isExternalPhoneSession: () => false,
      activeTask: () => "Look up something for Bex",
      classify: async () => "cancel",
    });
    try {
      ctx.socket.emit({
        type: "session.input_transcript.delta",
        event_id: "ev-unlocked-u1",
        delta: "Actually cancel that, never mind",
      });
      ctx.socket.emit({ type: "session.input_audio.speech_stopped", event_id: "ev-unlocked-s1" });

      const deadline = Date.now() + 1_000;
      while (ctx.functionCalls.length === 0 && Date.now() < deadline) {
        await Bun.sleep(5);
      }

      expect(ctx.functionCalls).toHaveLength(1);
      expect(ctx.functionCalls[0]).toMatchObject({
        voiceSessionId: "sess-phone",
        name: "cancel_operator_task",
      });
      expect(ctx.errors).toEqual([]);
    } finally {
      ctx.gateway.closeAll();
    }
  });
});
