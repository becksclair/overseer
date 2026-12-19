import { describe, expect, test } from "bun:test";
import {
  buildOpenAiLiveSessionConfig,
  OpenAiLiveGateway,
  type FunctionCall,
  type LiveStandbyChange,
  type LiveTurn,
} from "./index.ts";

class FakeSidebandSocket {
  readonly sent: Record<string, unknown>[] = [];
  closed = false;
  readonly #handlers = new Map<string, Set<(...args: any[]) => void>>();
  readonly #autoEvent?: "open" | "close";
  #autoEmitted = false;

  constructor(autoEvent: "open" | "close" = "open") {
    this.#autoEvent = autoEvent;
  }

  on(event: string, callback: (...args: any[]) => void): void {
    let set = this.#handlers.get(event);
    if (!set) {
      set = new Set();
      this.#handlers.set(event, set);
    }
    set.add(callback);
    if (!this.#autoEmitted && event === this.#autoEvent) {
      this.#autoEmitted = true;
      queueMicrotask(() => this.emit(event));
    }
  }

  emit(event: string, ...args: any[]): void {
    for (const handler of this.#handlers.get(event) ?? []) {
      handler(...args);
    }
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }
}

const basePersona = {
  effectiveLiveInstructions: "Be concise and warm.",
  voice: "marin",
  assistantName: "Kate",
};

describe("OpenAiLiveGateway.attachInstantConnectCall", () => {
  test("attaches sideband via buildInstantConnectSidebandUrl, emits briefing delta, and runs full event lifecycle", async () => {
    const attachedUrls: string[] = [];
    const attachedHeaders: Array<Record<string, string> | undefined> = [];
    const sockets: FakeSidebandSocket[] = [];
    const functionCalls: FunctionCall[] = [];
    const standbyChanges: LiveStandbyChange[] = [];
    const turns: LiveTurn[] = [];
    const compactions: Array<{ before: number; after: number }> = [];

    const gateway = new OpenAiLiveGateway({
      apiKey: "sk-live-test-key",
      baseUrl: "https://live.example.test",
      timing: {
        userTurnGapMs: 20,
        delegatedTurnGapMs: 20,
        assistantTurnGapMs: 20,
        missedDelegationMs: 20,
      },
      audioControlFlags: { serverMuteEnabled: true, reflectedAudioEnabled: true },
      classify: async () => "delegate",
      onFunctionCall(call) {
        functionCalls.push(call);
      },
      onStandby(change) {
        standbyChanges.push(change);
      },
      onTurn(turn) {
        turns.push(turn);
      },
      onContextCompacted(compaction) {
        compactions.push({ before: compaction.before, after: compaction.after });
      },
      socketFactory: async (url, options) => {
        attachedUrls.push(url);
        attachedHeaders.push(options?.headers);
        const socket = new FakeSidebandSocket("open");
        sockets.push(socket);
        return socket;
      },
    });

    try {
      const result = await gateway.attachInstantConnectCall({
        voiceSessionId: "session-ic-1",
        providerSessionId: "sess_ic_live_001",
        speechEagerness: "medium",
        supportsAnalysisSwap: true,
        persona: basePersona,
        warmedBriefing: "Calendar:\n- 10:00 Standup",
        currentBriefing: "Calendar:\n- 10:00 Standup\n- 11:30 Architecture review",
        briefingDeltaOptions: {
          header: "Updates since connection was prepared:",
          eventIdFactory: (index) => `delta_${index}`,
        },
      });

      expect(result.providerSessionId).toBe("sess_ic_live_001");
      expect(result.sidebandUrl).toBe(
        "wss://live.example.test/v1/live/sessions/sess_ic_live_001/attach",
      );
      expect(result.briefingDeltaSent).toBe(1);
      expect(result.briefingDeltaTruncated).toBe(false);
      expect(attachedUrls).toEqual([
        "wss://live.example.test/v1/live/sessions/sess_ic_live_001/attach",
      ]);
      expect(attachedHeaders[0]?.Authorization).toBe("Bearer sk-live-test-key");
      expect(
        gateway.isCallActive({
          voiceSessionId: "session-ic-1",
          providerSessionId: "sess_ic_live_001",
        }),
      ).toBe(true);

      const socket = sockets[0]!;
      expect(socket.sent).toEqual([
        {
          type: "session.thinking.append",
          event_id: "delta_0",
          delegation_id: null,
          content: "Updates since connection was prepared:\n- 11:30 Architecture review",
        },
      ]);

      // Verify server mute control works on attached call.
      const muteSnap = gateway.setInputAudioMuted("session-ic-1", true);
      expect(muteSnap?.desiredMuted).toBe(true);
      const muteEvent = socket.sent.find((event) => event.type === "session.input_audio.mute");
      expect(muteEvent).toBeDefined();
      socket.emit("message", {
        data: JSON.stringify({
          type: "session.input_audio.muted",
          client_event_id: muteEvent?.event_id,
        }),
      });
      expect(gateway.inputAudioMuteState("session-ic-1")?.confirmedMuted).toBe(true);

      // Verify standby lifecycle.
      socket.emit("message", {
        data: JSON.stringify({ type: "session.paused", event_id: "ev_pause" }),
      });
      expect(standbyChanges).toHaveLength(1);
      expect(standbyChanges[0]?.standby).toBe(true);
      socket.emit("message", {
        data: JSON.stringify({ type: "session.resumed", event_id: "ev_resume" }),
      });
      expect(standbyChanges).toHaveLength(2);
      expect(standbyChanges[1]?.standby).toBe(false);

      // Verify compaction detection.
      socket.emit("message", {
        data: JSON.stringify({
          type: "session.usage.updated",
          event_id: "ev_u1",
          context_window: { usage_ratio: 0.92 },
        }),
      });
      socket.emit("message", {
        data: JSON.stringify({
          type: "session.usage.updated",
          event_id: "ev_u2",
          context_window: { usage_ratio: 0.15 },
        }),
      });
      expect(compactions).toHaveLength(1);

      // Verify reflected audio tap observes output PCM.
      socket.emit("message", {
        data: JSON.stringify({
          type: "session.output_audio.delta",
          delta: Buffer.alloc(64, 1).toString("base64"),
        }),
      });
      expect(gateway.reflectedAudioStats("session-ic-1")?.outputChunks).toBe(1);

      // Verify delegation lifecycle.
      socket.emit("message", {
        data: JSON.stringify({
          type: "session.input_transcript.delta",
          event_id: "ev_t1",
          delta: "Check the build status",
          start_ms: 100,
          end_ms: 500,
        }),
      });
      socket.emit("message", {
        data: JSON.stringify({
          type: "session.delegation.created",
          event_id: "ev_d1",
          delegation: { id: "del_1" },
        }),
      });
      await Bun.sleep(60);
      expect(turns.some((turn) => turn.role === "user")).toBe(true);
      expect(functionCalls.some((call) => call.providerCallId === "del_1")).toBe(true);

      gateway.closeCall("session-ic-1");
      expect(
        gateway.isCallActive({
          voiceSessionId: "session-ic-1",
          providerSessionId: "sess_ic_live_001",
        }),
      ).toBe(false);
    } finally {
      gateway.closeAll();
    }
  });

  test("sends zero briefing delta events when warmed and current briefings match", async () => {
    const sockets: FakeSidebandSocket[] = [];
    const gateway = new OpenAiLiveGateway({
      apiKey: "sk-live-test-key",
      onFunctionCall() {},
      socketFactory: async () => {
        const socket = new FakeSidebandSocket("open");
        sockets.push(socket);
        return socket;
      },
    });
    try {
      const result = await gateway.attachInstantConnectCall({
        voiceSessionId: "session-ic-2",
        providerSessionId: "sess_ic_live_002",
        persona: basePersona,
        warmedBriefing: "Same briefing line",
        currentBriefing: "Same briefing line",
      });
      expect(result.briefingDeltaSent).toBe(0);
      expect(sockets[0]!.sent).toHaveLength(0);
    } finally {
      gateway.closeAll();
    }
  });

  test("guards against invalid providerSessionId, duplicate voiceSessionId, and duplicate providerSessionId", async () => {
    const gateway = new OpenAiLiveGateway({
      apiKey: "sk-live-test-key",
      onFunctionCall() {},
      socketFactory: async () => new FakeSidebandSocket("open"),
    });

    try {
      await expect(
        gateway.attachInstantConnectCall({
          voiceSessionId: "session-bad",
          providerSessionId: "",
          persona: basePersona,
        }),
      ).rejects.toThrow("Invalid provider session ID");

      await expect(
        gateway.attachInstantConnectCall({
          voiceSessionId: "session-bad",
          providerSessionId: "../etc/passwd",
          persona: basePersona,
        }),
      ).rejects.toThrow("Invalid provider session ID");

      await gateway.attachInstantConnectCall({
        voiceSessionId: "session-a",
        providerSessionId: "sess_shared_1",
        persona: basePersona,
      });

      // Duplicate activation for same voiceSessionId.
      await expect(
        gateway.attachInstantConnectCall({
          voiceSessionId: "session-a",
          providerSessionId: "sess_other_2",
          persona: basePersona,
        }),
      ).rejects.toThrow("voice session already has an active call");

      // Duplicate activation for same providerSessionId on a different voiceSessionId.
      await expect(
        gateway.attachInstantConnectCall({
          voiceSessionId: "session-b",
          providerSessionId: "sess_shared_1",
          persona: basePersona,
        }),
      ).rejects.toThrow("provider session is already attached");
    } finally {
      gateway.closeAll();
    }
  });

  test("cleans up cleanly if sideband closes or aborts during attach", async () => {
    const gateway = new OpenAiLiveGateway({
      apiKey: "sk-live-test-key",
      onFunctionCall() {},
      socketFactory: async () => new FakeSidebandSocket("close"),
    });
    try {
      await expect(
        gateway.attachInstantConnectCall({
          voiceSessionId: "session-fail",
          providerSessionId: "sess_fail_1",
          persona: basePersona,
        }),
      ).rejects.toThrow("sideband unavailable");
      expect(
        gateway.isCallActive({
          voiceSessionId: "session-fail",
          providerSessionId: "sess_fail_1",
        }),
      ).toBe(false);
    } finally {
      gateway.closeAll();
    }
  });

  test("buildOpenAiLiveSessionConfig produces a valid gpt-live-1.2 session payload", () => {
    const config = buildOpenAiLiveSessionConfig({
      persona: basePersona,
      speechEagerness: "high",
      recordCall: true,
      callDevice: { kind: "desktop", name: "MacBook" },
      dialogue: [{ role: "user", text: "Hi Kate" }],
      greetingHint: "Evening check-in.",
    });
    expect(config.model).toBe("gpt-live-1.2");
    expect(config.speech_eagerness).toBe("high");
    expect(config.store).toBe(true);
    expect(config.delegation).toEqual({ type: "client" });
    expect(config.wake_policy).toEqual({ type: "speech", vad_threshold: 0.5 });
    expect(config.idle_timeout_s).toBe(12);
    expect(config.instructions).toContain("Be concise and warm.");
    expect(config.input?.length).toBeGreaterThanOrEqual(2);
  });

  test("rejects concurrent attachInstantConnectCall calls racing on the same providerSessionId", async () => {
    const firstSocketGate = Promise.withResolvers<FakeSidebandSocket>();
    const gateway = new OpenAiLiveGateway({
      apiKey: "sk-live-test-key",
      onFunctionCall() {},
      socketFactory: async () => firstSocketGate.promise,
    });
    try {
      const first = gateway.attachInstantConnectCall({
        voiceSessionId: "session-race-a",
        providerSessionId: "sess_race_1",
        persona: basePersona,
      });
      await Bun.sleep(5);

      await expect(
        gateway.attachInstantConnectCall({
          voiceSessionId: "session-race-b",
          providerSessionId: "sess_race_1",
          persona: basePersona,
        }),
      ).rejects.toThrow("provider session is already attached");

      firstSocketGate.resolve(new FakeSidebandSocket("open"));
      const attached = await first;
      expect(attached.providerSessionId).toBe("sess_race_1");
      expect(
        gateway.isCallActive({
          voiceSessionId: "session-race-a",
          providerSessionId: "sess_race_1",
        }),
      ).toBe(true);
    } finally {
      gateway.closeAll();
    }
  });

  test("aborted attachInstantConnectCall tears down cleanly and sends remote session.end", async () => {
    const sockets: FakeSidebandSocket[] = [];
    let attempt = 0;
    const abortController = new AbortController();
    const gateway = new OpenAiLiveGateway({
      apiKey: "sk-live-test-key",
      onFunctionCall() {},
      socketFactory: async () => {
        attempt += 1;
        if (attempt === 1) {
          // Hang on the initial attach socket until aborted.
          const manual = {
            sent: [] as Record<string, unknown>[],
            closed: false,
            handlers: new Map<string, Set<(...args: any[]) => void>>(),
            on(event: string, cb: (...args: any[]) => void) {
              let set = this.handlers.get(event);
              if (!set) {
                set = new Set();
                this.handlers.set(event, set);
              }
              set.add(cb);
            },
            send(data: string) {
              this.sent.push(JSON.parse(data) as Record<string, unknown>);
            },
            close() {
              this.closed = true;
            },
          };
          queueMicrotask(() => abortController.abort(new Error("caller cancelled")));
          return manual;
        }
        const hangupSocket = new FakeSidebandSocket("open");
        sockets.push(hangupSocket);
        return hangupSocket;
      },
    });
    try {
      await expect(
        gateway.attachInstantConnectCall({
          voiceSessionId: "session-abort-1",
          providerSessionId: "sess_abort_1",
          persona: basePersona,
          signal: abortController.signal,
        }),
      ).rejects.toThrow("caller cancelled");

      expect(
        gateway.isCallActive({
          voiceSessionId: "session-abort-1",
          providerSessionId: "sess_abort_1",
        }),
      ).toBe(false);
      // Hangup socket should have sent session.close to avoid leaving an orphan OpenAI session.
      expect(sockets.length).toBeGreaterThanOrEqual(1);
      expect(sockets[0]!.sent.some((event) => event.type === "session.close")).toBe(true);
    } finally {
      gateway.closeAll();
    }
  });

  test("taints ordinary dialogue tracker when briefing delta is injected on clean startup", async () => {
    const sockets: FakeSidebandSocket[] = [];
    const ordinaryExchanges: Array<{
      providerSessionId: string;
      userStartMs: number;
      assistantStartMs?: number;
    }> = [];
    const gateway = new OpenAiLiveGateway({
      apiKey: "sk-live-test-key",
      timing: {
        userTurnGapMs: 15,
        delegatedTurnGapMs: 15,
        assistantTurnGapMs: 15,
        missedDelegationMs: 15,
      },
      classify: async () => "none",
      onFunctionCall() {},
      onTurn() {},
      socketFactory: async () => {
        const socket = new FakeSidebandSocket("open");
        sockets.push(socket);
        return socket;
      },
    });
    try {
      const result = await gateway.attachInstantConnectCall({
        voiceSessionId: "session-privacy-1",
        providerSessionId: "sess_privacy_1",
        persona: basePersona,
        allowCleanStartupCapture: true,
        warmedBriefing: "Calendar:\n- 10:00 Standup",
        currentBriefing: "Calendar:\n- 10:00 Standup\n- Private medical appointment at 14:00",
        onOrdinaryDialogue(exchange) {
          ordinaryExchanges.push(exchange);
        },
      });
      expect(result.briefingDeltaSent).toBe(1);

      const socket = sockets[0]!;
      socket.emit("message", {
        data: JSON.stringify({
          type: "session.input_transcript.delta",
          event_id: "ev_u1",
          delta: "What is on my schedule?",
          start_ms: 100,
          end_ms: 400,
        }),
      });
      await Bun.sleep(50);
      socket.emit("message", {
        data: JSON.stringify({
          type: "session.output_transcript.delta",
          event_id: "ev_a1",
          delta: "You have a private appointment at two.",
          start_ms: 500,
          end_ms: 900,
        }),
      });
      await Bun.sleep(50);
      // Second user turn establishes the exchange boundary so the first exchange releases.
      socket.emit("message", {
        data: JSON.stringify({
          type: "session.input_transcript.delta",
          event_id: "ev_u2",
          delta: "Thanks.",
          start_ms: 1000,
          end_ms: 1200,
        }),
      });
      await Bun.sleep(50);
      gateway.closeCall("session-privacy-1");

      expect(ordinaryExchanges).toEqual([
        {
          providerSessionId: "sess_privacy_1",
          userStartMs: 100,
        },
      ]);
    } finally {
      gateway.closeAll();
    }
  });

  test("applies default maxEvents cap of 8 for briefing delta and defaults phone_call speechEagerness to low", async () => {
    const sockets: FakeSidebandSocket[] = [];
    const gateway = new OpenAiLiveGateway({
      apiKey: "sk-live-test-key",
      onFunctionCall() {},
      socketFactory: async () => {
        const socket = new FakeSidebandSocket("open");
        sockets.push(socket);
        return socket;
      },
    });
    try {
      const largeLines = Array.from(
        { length: 40 },
        (_, i) => `- Added event #${i}: ${"x".repeat(500)}`,
      ).join("\n");
      const result = await gateway.attachInstantConnectCall({
        voiceSessionId: "session-cap-1",
        providerSessionId: "sess_cap_1",
        persona: basePersona,
        warmedBriefing: "Base briefing",
        currentBriefing: `Base briefing\n${largeLines}`,
      });
      expect(result.briefingDeltaSent).toBeLessThanOrEqual(8);
      expect(result.briefingDeltaTruncated).toBe(true);
    } finally {
      gateway.closeAll();
    }

    const phoneConfig = buildOpenAiLiveSessionConfig({
      persona: basePersona,
      sessionChannel: "phone_call",
    });
    expect(phoneConfig.speech_eagerness).toBe("low");

    const explicitPhoneConfig = buildOpenAiLiveSessionConfig({
      persona: basePersona,
      sessionChannel: "phone_call",
      speechEagerness: "high",
    });
    expect(explicitPhoneConfig.speech_eagerness).toBe("high");
  });

  test("delivers full fresh private context over sideband when warmedBriefing is empty and protects active calls from abandonProviderSession", async () => {
    const sockets: FakeSidebandSocket[] = [];
    const openedUrls: string[] = [];
    const gateway = new OpenAiLiveGateway({
      apiKey: "sk-live-test-key",
      baseUrl: "https://live.example.test",
      onFunctionCall() {},
      socketFactory: async (url) => {
        openedUrls.push(url);
        const socket = new FakeSidebandSocket("open");
        sockets.push(socket);
        return socket;
      },
    });
    try {
      const result = await gateway.attachInstantConnectCall({
        voiceSessionId: "session-fresh-1",
        providerSessionId: "sess_fresh_live_1",
        persona: basePersona,
        warmedBriefing: "",
        currentBriefing: {
          sections: {
            "Owner briefing": "Private calendar: 14:00 Board review",
            "Active tasks": "- [active] Ship release v12",
            "Recent dialogue": "User: Keep the salary numbers private",
          },
        },
        briefingDeltaOptions: {
          header: "Fresh session context:",
          eventIdFactory: (i) => `fresh_${i}`,
        },
      });
      expect(result.briefingDeltaSent).toBe(1);
      const sentContent = String(sockets[0]!.sent[0]?.content ?? "");
      expect(sentContent).toContain("Private calendar: 14:00 Board review");
      expect(sentContent).toContain("Ship release v12");
      expect(sentContent).toContain("Keep the salary numbers private");

      // Attempting to abandon the currently attached live providerSessionId must be a no-op.
      const urlCountBefore = openedUrls.length;
      await gateway.abandonProviderSession("sess_fresh_live_1");
      expect(openedUrls.length).toBe(urlCountBefore);
      expect(
        gateway.isCallActive({
          voiceSessionId: "session-fresh-1",
          providerSessionId: "sess_fresh_live_1",
        }),
      ).toBe(true);
    } finally {
      gateway.closeAll();
    }
  });
});
