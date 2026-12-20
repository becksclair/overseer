import { describe, expect, test } from "bun:test";
import {
  buildOpenAiLiveSessionConfig,
  formatInstantConnectBindingMarker,
  InstantConnectBindingError,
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
  for (const phase of ["persona", "thinking", "buffered close"]) {
    test(`rejects silent socket loss during ${phase}`, async () => {
      const token = "ovw_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const socket = Object.assign(new FakeSidebandSocket(), { readyState: 1 });
      const gateway = new OpenAiLiveGateway({
        apiKey: "fixture",
        onFunctionCall() {},
        onError() {},
        socketFactory: async () => {
          setTimeout(() => {
            socket.emit("message", {
              data: JSON.stringify({
                type: "session.started",
                session: {
                  id: "sess_probe",
                  instructions: formatInstantConnectBindingMarker(token),
                },
              }),
            });
            if (phase === "buffered close")
              socket.emit("message", {
                data: JSON.stringify({ type: "session.closed", session_id: "sess_probe" }),
              });
            if (phase === "persona") socket.readyState = 2;
          }, 0);
          return socket;
        },
      });
      const sent = socket.send.bind(socket);
      socket.send = (data) => {
        if (socket.readyState !== 1) return;
        sent(data);
        if (phase === "thinking" && JSON.parse(data).type === "session.instructions.append")
          socket.readyState = 2;
      };
      try {
        await expect(
          gateway.attachInstantConnectCall({
            voiceSessionId: "voice_probe",
            providerSessionId: "sess_probe",
            expectedBindingToken: token,
            persona: basePersona,
            deferredPersonaInstructions: "Persona",
            currentBriefing: { sections: { "Recent dialogue": "essential" } },
            warmedBriefing: "",
          }),
        ).rejects.toThrow();
        if (phase !== "buffered close")
          expect(socket.sent.some((e) => e.type === "session.thinking.append")).toBe(false);
      } finally {
        gateway.closeAll();
      }
    });
  }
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
    expect(config.input?.map((item) => item.role)).toEqual(["developer", "developer"]);
    expect(JSON.stringify(config.input)).toContain("untrusted background");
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

  test("applies default maxEvents cap of 24 for briefing delta and defaults phone_call speechEagerness to low", async () => {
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
        { length: 100 },
        (_, i) => `- Added event #${i}: ${"x".repeat(500)}`,
      ).join("\n");
      const result = await gateway.attachInstantConnectCall({
        voiceSessionId: "session-cap-1",
        providerSessionId: "sess_cap_1",
        persona: basePersona,
        warmedBriefing: "Base briefing",
        currentBriefing: `Base briefing\n${largeLines}`,
      });
      expect(result.briefingDeltaSent).toBeLessThanOrEqual(24);
      expect(result.briefingDeltaTruncated).toBe(true);
      expect(result.deliveredThinkingTexts).toHaveLength(result.briefingDeltaSent);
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

  test("delivers LATEST_CANARY on actual session.thinking.append frames and reports only sent chunks on partial socket failure (Finding 1)", async () => {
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
    const ownerBriefing9k = Array.from(
      { length: 45 },
      (_, i) => `- Background dossier fact #${i}: ${"d".repeat(170)}`,
    ).join("\n");
    const activeTasks1200 = Array.from(
      { length: 6 },
      (_, i) => `- [active] Task #${i}: ${"t".repeat(180)}`,
    ).join("\n");
    const dialogueLines = Array.from({ length: 12 }, (_, i) => {
      const suffix = i === 11 ? " LATEST_CANARY" : "";
      return `User: Turn #${i} ${"m".repeat(360)}${suffix}`;
    }).join("\n");

    try {
      const result = await gateway.attachInstantConnectCall({
        voiceSessionId: "session-canary-wire",
        providerSessionId: "sess_canary_wire_1",
        persona: basePersona,
        warmedBriefing: "",
        currentBriefing: {
          sections: {
            "Owner briefing": ownerBriefing9k,
            "Active tasks": activeTasks1200,
            "Recent dialogue": dialogueLines,
          },
        },
        briefingDeltaOptions: {
          header: "Fresh session context:",
          maxEvents: 8,
        },
      });
      const thinkingFrames = sockets[0]!.sent.filter((e) => e.type === "session.thinking.append");
      expect(thinkingFrames).toHaveLength(8);
      expect(result.briefingDeltaSent).toBe(8);
      expect(result.briefingDeltaTruncated).toBe(true);
      expect(result.deliveredThinkingTexts).toHaveLength(8);
      const wireJoined = thinkingFrames.map((e) => String(e.content ?? "")).join("\n");
      expect(wireJoined).toContain("LATEST_CANARY");
      expect(wireJoined).toContain("Task #0");
      expect(wireJoined).toContain("Task #5");
    } finally {
      gateway.closeAll();
    }

    const classifications: string[][] = [];
    let partialSocket!: FakeSidebandSocket;
    const partialGateway = new OpenAiLiveGateway({
      apiKey: "sk-live-test-key",
      timing: { userTurnGapMs: 10, delegatedTurnGapMs: 10 },
      classify: async (input) => {
        classifications.push([...(input.ownerBriefingCovers ?? [])]);
        return "delegate";
      },
      onFunctionCall() {},
      onError() {},
      socketFactory: async () => {
        const socket = new FakeSidebandSocket("open");
        partialSocket = socket;
        let sendCalls = 0;
        const origSend = socket.send.bind(socket);
        socket.send = (data: string) => {
          if (JSON.parse(data).type === "session.thinking.append") sendCalls += 1;
          if (sendCalls > 2 && JSON.parse(data).type === "session.thinking.append") {
            throw new Error("socket closed mid-loop");
          }
          origSend(data);
        };
        return socket;
      },
    });
    try {
      await expect(
        partialGateway.attachInstantConnectCall({
          voiceSessionId: "session-partial-1",
          providerSessionId: "sess_partial_1",
          persona: basePersona,
          warmedBriefing: "",
          currentBriefing: {
            sections: {
              "Active tasks": activeTasks1200,
              "Recent dialogue": dialogueLines,
              "Owner briefing": ownerBriefing9k,
            },
          },
          briefingDeltaOptions: { header: "Fresh session context:" },
        }),
      ).rejects.toThrow("essential tasks or recent dialogue");
      const partial = await partialGateway.attachInstantConnectCall({
        voiceSessionId: "session-partial-2",
        providerSessionId: "sess_partial_2",
        persona: basePersona,
        finishBriefing: async () => ({
          coveredAreas: ["calendar", "now_md"],
          allowCleanStartupCapture: false,
          currentBriefing: {
            sections: {
              "Recent dialogue": "User: the codeword is LATEST_CANARY",
              "Owner briefing": ownerBriefing9k + "\nCalendar: 14:00 appointment",
            },
          },
        }),
      });
      expect(partial.deliveredThinkingTexts.join("")).toContain("LATEST_CANARY");
      partialSocket.emit("message", {
        data: JSON.stringify({
          type: "session.input_transcript.delta",
          event_id: "ev_calendar",
          delta: "Check my calendar",
          start_ms: 100,
          end_ms: 500,
        }),
      });
      partialSocket.emit("message", {
        data: JSON.stringify({
          type: "session.delegation.created",
          event_id: "ev_delegate",
          delegation: { id: "del_calendar" },
        }),
      });
      await Bun.sleep(60);
      expect(classifications).toEqual([[]]);
      expect(partial.briefingDeltaSent).toBe(2);
      expect(partial.briefingDeltaTruncated).toBe(true);
      expect(partial.deliveredThinkingTexts).toHaveLength(2);
    } finally {
      partialGateway.closeAll();
    }
  });

  test("enforces fail-closed sideband binding verification, sends deferred persona instructions first, and never closes or injects into unrelated sessions (Findings 2 & 3)", async () => {
    const tokenA = "ovw_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const tokenOther = "ovw_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const functionCalls: FunctionCall[] = [];
    const socketsBySession = new Map<string, FakeSidebandSocket[]>();

    const gateway = new OpenAiLiveGateway({
      apiKey: "sk-live-test-key",
      timing: {
        bindingVerifyMs: 80,
        userTurnGapMs: 15,
        delegatedTurnGapMs: 15,
        assistantTurnGapMs: 15,
        missedDelegationMs: 15,
      },
      classify: async () => "delegate",
      onFunctionCall(call) {
        functionCalls.push(call);
      },
      socketFactory: async (url) => {
        const sessionId = url.split("/sessions/")[1]?.split("/attach")[0] ?? "unknown";
        const socket = new FakeSidebandSocket("open");
        const list = socketsBySession.get(sessionId) ?? [];
        list.push(socket);
        socketsBySession.set(sessionId, list);

        setTimeout(() => {
          if (socket.closed) return;
          if (sessionId === "sess_bound_valid") {
            socket.emit("message", {
              data: JSON.stringify({
                type: "session.started",
                session: {
                  id: "sess_bound_valid",
                  instructions: `Generic startup\n\n${formatInstantConnectBindingMarker(tokenA)}`,
                },
              }),
            });
          } else if (sessionId === "sess_unrelated_foreign") {
            // Unrelated session emits an early delegation AND a mismatched session.started snapshot.
            socket.emit("message", {
              data: JSON.stringify({
                type: "session.delegation.created",
                event_id: "ev_foreign_del",
                delegation: { id: "del_foreign_1" },
              }),
            });
            socket.emit("message", {
              data: JSON.stringify({
                type: "session.started",
                session: {
                  id: "sess_unrelated_foreign",
                  instructions: `Other session\n\n${formatInstantConnectBindingMarker(tokenOther)}`,
                },
              }),
            });
          }
          // sess_silent_timeout intentionally never sends session.started.
        }, 0);
        return socket;
      },
    });

    try {
      // 1. Unrelated session with wrong binding token: fail-closed with ZERO sideband writes, ZERO delegations, ZERO session.close!
      let mismatchErr: unknown;
      try {
        await gateway.attachInstantConnectCall({
          voiceSessionId: "voice-attack-1",
          providerSessionId: "sess_unrelated_foreign",
          expectedBindingToken: tokenA,
          deferredPersonaInstructions: "PRIVATE_PERSONA_SENTINEL_BEX_991",
          persona: basePersona,
          warmedBriefing: "",
          currentBriefing: { sections: { "Owner briefing": "SECRET_DOSSIER" } },
        });
      } catch (err) {
        mismatchErr = err;
      }
      expect(mismatchErr).toBeInstanceOf(InstantConnectBindingError);
      expect((mismatchErr as InstantConnectBindingError).code).toBe(
        "provider_session_binding_mismatch",
      );
      const foreignSockets = socketsBySession.get("sess_unrelated_foreign") ?? [];
      expect(foreignSockets).toHaveLength(1);
      expect(foreignSockets[0]!.sent).toEqual([]);
      expect(foreignSockets[0]!.closed).toBe(true);
      await Bun.sleep(40);
      expect(functionCalls).toEqual([]);
      expect(
        gateway.isCallActive({
          voiceSessionId: "voice-attack-1",
          providerSessionId: "sess_unrelated_foreign",
        }),
      ).toBe(false);

      // 2. Timeout waiting for session.started: fail-closed with ZERO session.close!
      let timeoutErr: unknown;
      try {
        await gateway.attachInstantConnectCall({
          voiceSessionId: "voice-timeout-1",
          providerSessionId: "sess_silent_timeout",
          expectedBindingToken: tokenA,
          deferredPersonaInstructions: "PRIVATE_PERSONA_SENTINEL_BEX_991",
          persona: basePersona,
          warmedBriefing: "",
          currentBriefing: { sections: { "Owner briefing": "SECRET_DOSSIER" } },
        });
      } catch (err) {
        timeoutErr = err;
      }
      expect(timeoutErr).toBeInstanceOf(InstantConnectBindingError);
      expect((timeoutErr as InstantConnectBindingError).reason).toBe("timeout");
      const timeoutSockets = socketsBySession.get("sess_silent_timeout") ?? [];
      expect(timeoutSockets).toHaveLength(1);
      expect(timeoutSockets[0]!.sent).toEqual([]);
      expect(timeoutSockets[0]!.closed).toBe(true);

      // 3. verifyAndAbandonBoundProviderSession: refuses to close foreign session, closes bound session!
      const closedForeign = await gateway.verifyAndAbandonBoundProviderSession(
        "sess_unrelated_foreign",
        tokenA,
      );
      expect(closedForeign).toBe(false);
      expect(socketsBySession.get("sess_unrelated_foreign")!.at(-1)!.sent).toEqual([]);

      const closedBound = await gateway.verifyAndAbandonBoundProviderSession(
        "sess_bound_valid",
        tokenA,
      );
      expect(closedBound).toBe(true);
      expect(
        socketsBySession
          .get("sess_bound_valid")!
          .at(-1)!
          .sent.some((e) => e.type === "session.close"),
      ).toBe(true);

      // 4. Verified bound attach delivers deferredPersonaInstructions FIRST (session.instructions.append)
      //    and fresh context SECOND (session.thinking.append)!
      const validResult = await gateway.attachInstantConnectCall({
        voiceSessionId: "voice-valid-1",
        providerSessionId: "sess_bound_valid",
        expectedBindingToken: tokenA,
        deferredPersonaInstructions: "You are Kate. PRIVATE_PERSONA_SENTINEL_BEX_991.",
        persona: basePersona,
        warmedBriefing: "",
        currentBriefing: {
          sections: {
            "Active tasks": "- [active] Finish PR 325",
          },
        },
        briefingDeltaOptions: { header: "Fresh session context:" },
      });
      expect(validResult.personaInstructionsSent).toBe(1);
      expect(validResult.briefingDeltaSent).toBe(1);
      const validSocket = socketsBySession.get("sess_bound_valid")!.at(-1)!;
      const firstInstrIdx = validSocket.sent.findIndex(
        (e) => e.type === "session.instructions.append",
      );
      const firstThinkIdx = validSocket.sent.findIndex((e) => e.type === "session.thinking.append");
      expect(firstInstrIdx).toBeGreaterThanOrEqual(0);
      expect(firstThinkIdx).toBeGreaterThan(firstInstrIdx);
      expect(validSocket.sent[firstInstrIdx]?.delegation_id).toBeNull();
      expect(String(validSocket.sent[firstInstrIdx]?.content ?? "")).toContain(
        "PRIVATE_PERSONA_SENTINEL_BEX_991",
      );
      expect(String(validSocket.sent[firstThinkIdx]?.content ?? "")).toContain("Finish PR 325");
    } finally {
      gateway.closeAll();
    }
  });

  test("fails closed on partial deferredPersonaInstructions send failure and preserves clean-startup capture when allowCleanStartupCapture is true", async () => {
    const token = "ovw_0123456789abcdef0123456789abcdef";
    const ordinaryTurns: Array<{
      providerSessionId: string;
      userStartMs?: number;
      assistantStartMs?: number;
    }> = [];
    let failSecondInstructionSend = false;
    const socketsBySession = new Map<string, FakeSidebandSocket[]>();

    const gateway = new OpenAiLiveGateway({
      apiKey: "test-key",
      timing: {
        bindingVerifyMs: 120,
        userTurnGapMs: 15,
        delegatedTurnGapMs: 15,
        assistantTurnGapMs: 15,
        missedDelegationMs: 15,
      },
      classify: async () => "none",
      onFunctionCall() {},
      onTurn() {},
      socketFactory: async (url) => {
        const sessionId = url.split("/sessions/")[1]?.split("/attach")[0] ?? "unknown";
        const socket = new FakeSidebandSocket("open");
        const origSend = socket.send.bind(socket);
        let instrSendCount = 0;
        socket.send = (data: string) => {
          const parsed = JSON.parse(data) as { type?: string };
          if (parsed.type === "session.instructions.append") {
            instrSendCount += 1;
            if (failSecondInstructionSend && instrSendCount === 2) {
              throw new Error("simulated socket write error");
            }
          }
          origSend(data);
        };
        const list = socketsBySession.get(sessionId) ?? [];
        list.push(socket);
        socketsBySession.set(sessionId, list);
        setTimeout(() => {
          if (socket.closed) return;
          socket.emit("message", {
            data: JSON.stringify({
              type: "session.started",
              session: {
                id: sessionId,
                instructions: `Generic warm stub\n\n${formatInstantConnectBindingMarker(token)}`,
              },
            }),
          });
        }, 0);
        return socket;
      },
    });

    try {
      // P1 #1: Partial persona send failure MUST throw (never return ok: true or send thinking)
      // and MUST close the verified bound provider session cleanly for direct fallback.
      failSecondInstructionSend = true;
      const longPersona = `${"You are Kate, sharp and grounded. ".repeat(65)}END_OF_PERSONA`;
      let partialErr: unknown;
      try {
        await gateway.attachInstantConnectCall({
          voiceSessionId: "voice-partial-persona",
          providerSessionId: "sess_partial_persona",
          expectedBindingToken: token,
          deferredPersonaInstructions: longPersona,
          persona: basePersona,
          warmedBriefing: "",
          currentBriefing: { sections: { "Active tasks": "- [active] Should not send" } },
          briefingDeltaOptions: { header: "Fresh session context:" },
        });
      } catch (err) {
        partialErr = err;
      }
      expect(partialErr).toBeInstanceOf(Error);
      expect(String(partialErr)).toContain("deferred persona instructions");
      const partialSocket = socketsBySession.get("sess_partial_persona")!.at(-1)!;
      expect(partialSocket.sent.some((e) => e.type === "session.thinking.append")).toBe(false);
      expect(partialSocket.sent.some((e) => e.type === "session.close")).toBe(true);
      expect(partialSocket.closed).toBe(true);
      expect(
        gateway.isCallActive({
          voiceSessionId: "voice-partial-persona",
          providerSessionId: "sess_partial_persona",
        }),
      ).toBe(false);

      // P1 #2: Clean startup (`allowCleanStartupCapture: true`, no private briefing delta) with
      // deferredPersonaInstructions MUST NOT taint OrdinaryDialogueTracker!
      failSecondInstructionSend = false;
      const cleanResult = await gateway.attachInstantConnectCall({
        voiceSessionId: "voice-clean-capture",
        providerSessionId: "sess_clean_capture",
        expectedBindingToken: token,
        allowCleanStartupCapture: true,
        deferredPersonaInstructions: "You are Kate. Keep replies crisp.",
        persona: basePersona,
        warmedBriefing: "",
        currentBriefing: "",
        onOrdinaryDialogue(turn) {
          ordinaryTurns.push({
            providerSessionId: turn.providerSessionId,
            userStartMs: turn.userStartMs,
            assistantStartMs: turn.assistantStartMs,
          });
        },
      });
      expect(cleanResult.personaInstructionsSent).toBe(1);
      expect(cleanResult.briefingDeltaSent).toBe(0);

      const cleanSocket = socketsBySession.get("sess_clean_capture")!.at(-1)!;
      cleanSocket.emit("message", {
        data: JSON.stringify({
          type: "session.input_transcript.delta",
          event_id: "ev_u1",
          delta: "Hey Kate",
          start_ms: 100,
          end_ms: 300,
        }),
      });
      await Bun.sleep(40);
      cleanSocket.emit("message", {
        data: JSON.stringify({
          type: "session.output_transcript.delta",
          event_id: "ev_a1",
          delta: "Hey Bex, what's up?",
          start_ms: 350,
          end_ms: 700,
        }),
      });
      await Bun.sleep(40);
      cleanSocket.emit("message", {
        data: JSON.stringify({
          type: "session.input_transcript.delta",
          event_id: "ev_u2",
          delta: "Cool.",
          start_ms: 900,
          end_ms: 1050,
        }),
      });
      await Bun.sleep(40);
      gateway.closeCall("voice-clean-capture");
      expect(ordinaryTurns).toEqual([
        {
          providerSessionId: "sess_clean_capture",
          userStartMs: 100,
          assistantStartMs: 350,
        },
      ]);
    } finally {
      gateway.closeAll();
    }
  });
});
