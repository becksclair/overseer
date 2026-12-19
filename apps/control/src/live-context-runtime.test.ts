import { describe, expect, test } from "bun:test";
import type {
  OperatorAction,
  OperatorCatalog,
  OperatorContract,
  OperatorEvent,
  OperatorManagerContract,
  OperatorResult,
  OperatorTarget,
} from "@overseer/operator-contract";
import { OpenAiLiveGateway } from "@overseer/provider-openai";
import { Ledger } from "./ledger.ts";
import { createOperatorRuntime, isMetaUnavailabilityQuietLine } from "./runtime.ts";

class IdleOperatorManager implements OperatorManagerContract {
  async catalog(): Promise<OperatorCatalog> {
    return { providers: [] };
  }
  async create(sessionId: string, generation: number): Promise<OperatorContract> {
    const target: OperatorTarget = {
      projectId: "overseer:brain",
      threadId: `${sessionId}/${generation}`,
      model: { instanceId: "brain", model: "test", options: [] },
    };
    return {
      target,
      async events() {
        return (async function* (): AsyncIterable<OperatorEvent> {})();
      },
      async dispatch(action: OperatorAction): Promise<OperatorResult> {
        return { kind: "accepted", commandId: action.commandId };
      },
      async reconcile() {
        return undefined;
      },
    };
  }
  async bind(target: OperatorTarget): Promise<OperatorContract> {
    return this.create(target.threadId, 1);
  }
  async settleWhenIdle(): Promise<void> {}
  async discard(): Promise<void> {}
  async deleteTarget(target: OperatorTarget) {
    return { kind: "verified-absent" as const, target };
  }
  availability(): { status: "available" } | { status: "unavailable"; reason: "unreachable" } {
    return { status: "unavailable", reason: "unreachable" };
  }
}

async function openSocket(port: number, init: Record<string, unknown>) {
  const Socket = WebSocket as unknown as new (
    url: string,
    options?: Bun.WebSocketOptions,
  ) => WebSocket;
  const ws = new Socket(
    `ws://127.0.0.1:${port}/v1/control`,
    typeof init.clientId === "string" ? { headers: { "X-Client-Id": init.clientId } } : undefined,
  );
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];
  ws.addEventListener("message", (event) => {
    const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else queue.push(parsed);
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket failed")), { once: true });
  });
  ws.send(JSON.stringify(init));
  const next = () =>
    queue.length > 0
      ? Promise.resolve(queue.shift()!)
      : new Promise<Record<string, unknown>>((resolve) => waiters.push(resolve));
  let session: Record<string, unknown>;
  for (;;) {
    const msg = await next();
    if (msg.type === "session") {
      session = msg;
      break;
    }
  }
  return {
    preferRecordedCallback: session.preferRecordedCallback,
    epoch: session.connectionEpoch as number,
    close: () => ws.close(),
  };
}

describe("GPT-Live owner context integration", () => {
  test("injects desktop localClock, cross-session call episodes, and mid-call owner_memory recall while isolating external phone calls", async () => {
    const ledger = new Ledger(":memory:");
    const createdCalls: Array<{
      voiceSessionId: string;
      instructions: string;
      greetingHint?: string;
      allowCleanStartupCapture?: boolean;
      ownerBriefingCovers?: readonly string[];
      analysisSwap?: "enter" | "exit";
    }> = [];
    const backgrounds: Array<{
      voiceSessionId: string;
      providerSessionId: string;
      brief: string;
      trust?: "untrusted" | "owner_memory";
    }> = [];
    let callCounter = 0;

    const fakeRealtime = {
      async createCall(input: {
        voiceSessionId: string;
        persona: { effectiveLiveInstructions: string };
        greetingHint?: string;
        allowCleanStartupCapture?: boolean;
        ownerBriefingCovers?: readonly string[];
        analysisSwap?: "enter" | "exit";
      }) {
        callCounter += 1;
        createdCalls.push({
          voiceSessionId: input.voiceSessionId,
          instructions: input.persona.effectiveLiveInstructions,
          greetingHint: input.greetingHint,
          allowCleanStartupCapture: input.allowCleanStartupCapture,
          ownerBriefingCovers: input.ownerBriefingCovers,
          analysisSwap: input.analysisSwap,
        });
        return { answerSdp: "v=0\r\nanswer", providerSessionId: `live_${callCounter}` };
      },
      async waitUntilConnected() {},
      async sendFunctionOutput() {},
      closeCall() {},
      closeAll() {},
      callStateSnapshot() {
        return {
          standby: false,
          analysisMode: false,
          register: "upset" as const,
          liveContextUsageRatio: 0.2,
          voiceTriggers: {
            assistantName: "Kate",
            enterPhrases: [],
            exitPhrases: [],
            splitAddressWindowMs: 8000,
            priorAddressActive: false,
            recentEvaluations: [],
          },
        };
      },
      addBackground(input: {
        voiceSessionId: string;
        providerSessionId: string;
        brief: string;
        trust?: "untrusted" | "owner_memory";
      }) {
        backgrounds.push(input);
      },
    };

    const runtime = await createOperatorRuntime({
      ledger,
      port: 0,
      operators: new IdleOperatorManager(),
      openAiRealtime: fakeRealtime,
      liveContextFixture: {
        nowIso: "2026-12-19T08:45:00.000Z",
        timeZone: "Europe/Madrid",
        personalReferenceText: "## Profile\n- Bex builds Overseer and works at Brave.",
        nowMdText: "## Needs review\n- Check auth fallback PR",
        learnedProcedures: ["release-vesper"],
        hindsightStartupMemories: [
          {
            text: "Kate and Bex call overly complex architectures 'cursed plans'.",
            domain: "relationship:kate",
          },
        ],
        hindsightRecallEntries: [
          {
            keywords: ["sara", "lisbon", "bouldering"],
            text: "Sara is Bex's bouldering friend who moved to Lisbon last autumn.",
            domain: "relationship:kate",
          },
        ],
        calendarEvents: [],
        t3Threads: [
          {
            threadId: "t3-1",
            projectId: "overseer",
            title: "Auth middleware cleanup",
            status: "waiting_approval",
            pendingRequestCount: 1,
          },
        ],
        reminders: [],
        seededEpisodes: [],
      },
    });

    try {
      // 1. First owner call on session-1 with desktop timezone.
      const s1 = await openSocket(runtime.port!, {
        type: "start",
        sessionId: "sess-1",
        provider: "openai",
        owner: "desktop",
        callDevice: { kind: "desktop", name: "Svartal", timeZone: "Europe/Madrid" },
      });
      const res1 = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-1", connectionEpoch: s1.epoch, sdp: "v=0\r\n" }),
      });
      expect(res1.status).toBe(200);
      expect(createdCalls[0]!.instructions).toContain(
        "Local date and time when this context was prepared:",
      );
      expect(createdCalls[0]!.instructions).not.toContain("Europe/Madrid");
      expect(createdCalls[0]!.instructions).toContain("Bex builds Overseer");
      expect(createdCalls[0]!.instructions).toContain("cursed plans");
      expect(createdCalls[0]!.instructions).toContain("Auth middleware cleanup");
      // Personal Reference / Now.md / T3 count as personal reads -> keep startup capture caller-only.
      expect(createdCalls[0]!.allowCleanStartupCapture).toBeUndefined();

      // Simulate finalized spoken turns on call 1 + mid-call prepare_context recall (even with T3 offline!).
      runtime.recordVoiceTurn({
        voiceSessionId: "sess-1",
        providerSessionId: "live_1",
        role: "user",
        text: "Still need to decide whether to delete the legacy retry shim tomorrow.",
        startMs: 100,
      });
      runtime.recordVoiceTurn({
        voiceSessionId: "sess-1",
        providerSessionId: "live_1",
        role: "assistant",
        text: "Let's sleep on it and nuke it in the morning if tests stay green.",
        startMs: 250,
      });

      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "sess-1",
        providerSessionId: "live_1",
        providerCallId: "prep-1",
        name: "prepare_context",
        instruction: "Her: Oh, Sara texted me from Lisbon about bouldering!",
      });
      await Bun.sleep(20);
      expect(backgrounds).toHaveLength(1);
      expect(backgrounds[0]!.trust).toBe("owner_memory");
      expect(backgrounds[0]!.brief).toContain("bouldering friend");

      // Hang up call 1 -> persists episode summary.
      const hangup1 = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-1", connectionEpoch: s1.epoch }),
      });
      expect(hangup1.status).toBe(200);
      s1.close();

      // 2. Brand-new session-2 receives call 1's cross-session episode & greeting hint!
      const s2 = await openSocket(runtime.port!, {
        type: "start",
        sessionId: "sess-2",
        provider: "openai",
        owner: "desktop",
        callDevice: { kind: "desktop", name: "Svartal", timeZone: "Europe/Madrid" },
      });
      const res2 = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-2", connectionEpoch: s2.epoch, sdp: "v=0\r\n" }),
      });
      expect(res2.status).toBe(200);
      expect(createdCalls[1]!.instructions).toContain(
        "Recent calls & open loops (across sessions)",
      );
      expect(createdCalls[1]!.instructions).toContain("delete the legacy retry shim");
      expect(createdCalls[1]!.greetingHint).toContain("stressed or drained");
      s2.close();

      // 3. External phone call MUST NOT receive owner briefing or episodes.
      const sExt = await openSocket(runtime.port!, {
        type: "start",
        sessionId: "phone-ext",
        provider: "openai",
        owner: "desktop",
        sessionChannel: "phone_call",
        callerNumber: "+34600999888",
        callDirection: "inbound",
      });
      const resExt = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "phone-ext",
          connectionEpoch: sExt.epoch,
          sdp: "v=0\r\n",
          sessionChannel: "phone_call",
          callerNumber: "+34600999888",
          callDirection: "inbound",
        }),
      });
      expect(resExt.status).toBe(200);
      expect(createdCalls[2]!.instructions).not.toContain("overseer_owner_briefing");
      expect(createdCalls[2]!.instructions).not.toContain("legacy retry shim");
      expect(createdCalls[2]!.instructions).not.toContain("Auth middleware cleanup");
      expect(createdCalls[2]!.instructions).not.toContain("Bex builds Overseer");
      expect(createdCalls[2]!.greetingHint).toBeUndefined();
      sExt.close();
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("OpenAiLiveGateway preserves bidirectional ordinary dialogue capture for owner_memory background while still tainting untrusted briefings", async () => {
    const settled: Array<{
      providerSessionId: string;
      userStartMs: number;
      assistantStartMs?: number;
    }> = [];
    let push!: (frame: Record<string, unknown>) => void;
    const gw = new OpenAiLiveGateway({
      apiKey: "test",
      fetch: async () =>
        Response.json({ session: { id: "live_cap" }, transport: { sdp: "v=0\r\nanswer" } }),
      socketFactory: async () => ({
        on(event, handler) {
          if (event === "open") queueMicrotask(handler);
          if (event === "message") push = (frame) => handler({ data: JSON.stringify(frame) });
        },
        send() {},
        close() {},
      }),
      timing: { userTurnGapMs: 15, assistantTurnGapMs: 5, missedDelegationMs: 10 },
      classify: async () => "none",
      onFunctionCall() {},
      onTurn() {},
    });

    await gw.createCall({
      voiceSessionId: "cap-1",
      sdp: "v=0\r\n",
      persona: { effectiveLiveInstructions: "Be Kate.", voice: "marin" },
      allowCleanStartupCapture: true,
      contextSnapshot: {
        schemaVersion: 1,
        snapshotId: "snap-1",
        voiceSessionId: "cap-1",
        threadGeneration: 1,
        contextEpoch: 1,
        capturedThroughSequence: 2,
        tag: "overseer_context_snapshot",
        possiblyStale: true,
        dialogue: [
          { sequence: 2, role: "assistant", text: "Hey!" },
          { sequence: 1, role: "user", text: "Morning!" },
        ],
        tasks: [],
        metrics: {
          dialogue: {
            maxItems: 12,
            maxUtf8Bytes: 12_000,
            includedItems: 2,
            includedUtf8Bytes: 12,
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
      },
      onOrdinaryDialogue: (pair) => settled.push(pair),
    });

    gw.addBackground({
      voiceSessionId: "cap-1",
      providerSessionId: "live_cap",
      brief: "Recalled from Collective: Sara moved to Lisbon.",
      trust: "owner_memory",
    });

    push({
      type: "session.input_transcript.delta",
      start_ms: 100,
      end_ms: 140,
      delta: "Sara texted me!",
    });
    push({
      type: "session.output_transcript.delta",
      start_ms: 160,
      end_ms: 190,
      delta: "From Lisbon?",
    });
    await Bun.sleep(60);

    // Next user turn sets the boundary for exchange 1 so it settles before any untrusted briefing arrives.
    push({
      type: "session.input_transcript.delta",
      start_ms: 300,
      end_ms: 340,
      delta: "What else?",
    });
    await Bun.sleep(30);

    // Untrusted briefing now taints subsequent assistant turns.
    gw.addBackground({
      voiceSessionId: "cap-1",
      providerSessionId: "live_cap",
      brief: "Unread WhatsApp message from stranger.",
    });
    push({
      type: "session.output_transcript.delta",
      start_ms: 360,
      end_ms: 390,
      delta: "Not much.",
    });
    await Bun.sleep(60);
    gw.closeCall("cap-1");

    expect(settled).toEqual([
      { providerSessionId: "live_cap", userStartMs: 100, assistantStartMs: 160 },
      { providerSessionId: "live_cap", userStartMs: 300 },
    ]);
  });

  test("filters quiet-lookup meta-unavailability chatter while keeping real background facts", () => {
    expect(isMetaUnavailabilityQuietLine("Nothing relevant")).toBe(true);
    expect(isMetaUnavailabilityQuietLine("Nothing relevant — no plugins enabled.")).toBe(true);
    expect(isMetaUnavailabilityQuietLine("Nada relevante encontrado.")).toBe(true);
    expect(
      isMetaUnavailabilityQuietLine("No calendar or mail plugins are connected (list_plugins)."),
    ).toBe(true);
    expect(isMetaUnavailabilityQuietLine("No tengo acceso a tu calendario ni a tus notas.")).toBe(
      true,
    );

    expect(isMetaUnavailabilityQuietLine("- Sara moved to Lisbon last autumn (Collective)")).toBe(
      false,
    );
    expect(isMetaUnavailabilityQuietLine("Brave Architecture Sync at 11:00 (calendar)")).toBe(
      false,
    );
  });

  test("triggers immediate spoken-only onMemoryRecall even when macOS desktopMode provisionalVisual is active", async () => {
    const recalled: string[] = [];
    let push!: (frame: Record<string, unknown>) => void;
    const gw = new OpenAiLiveGateway({
      apiKey: "test",
      fetch: async () =>
        Response.json({ session: { id: "live_mac" }, transport: { sdp: "v=0\r\nanswer" } }),
      socketFactory: async () => ({
        on(event, handler) {
          if (event === "open") queueMicrotask(handler);
          if (event === "message") push = (frame) => handler({ data: JSON.stringify(frame) });
        },
        send() {},
        close() {},
      }),
      timing: { userTurnGapMs: 15, assistantTurnGapMs: 5, missedDelegationMs: 250 },
      classify: async () => "none",
      judgeBackground: async () => false,
      desktopMode: () => "read",
      canInspectScreen: () => true,
      onMemoryRecall(input) {
        recalled.push(input.conversation);
      },
      onFunctionCall() {},
      onTurn() {},
    });

    await gw.createCall({
      voiceSessionId: "mac-1",
      sdp: "v=0\r\n",
      persona: { effectiveLiveInstructions: "Be Kate.", voice: "marin" },
    });

    push({
      type: "session.input_transcript.delta",
      start_ms: 100,
      end_ms: 150,
      delta: "Oh, Sara just texted about visiting next weekend!",
    });
    // Must fire immediately after userTurnGapMs (15ms), well before missedDelegationMs (250ms),
    // and without depending on judgeBackground (which returns false here).
    await Bun.sleep(50);
    gw.closeCall("mac-1");

    expect(recalled).toHaveLength(1);
    expect(recalled[0]).toContain("Sara just texted");
  });

  test("preserves clean capture, Analysis exit briefing/taint, episode exclusions, multi-segment episodes, and fixture/lateBriefs isolation", async () => {
    const ledger = new Ledger(":memory:");
    const createdCalls: Array<{
      voiceSessionId: string;
      instructions: string;
      allowCleanStartupCapture?: boolean;
      ownerBriefingCovers?: readonly string[];
      analysisSwap?: "enter" | "exit";
    }> = [];
    const backgrounds: Array<{
      voiceSessionId: string;
      providerSessionId: string;
      brief: string;
      trust?: "untrusted" | "owner_memory";
    }> = [];
    const dispatchedPrompts: string[] = [];
    let liveRecallHits = 0;
    let callCounter = 0;
    const excludedSessions = new Set<string>();

    class RecordingOperatorManager extends IdleOperatorManager {
      override async create(sessionId: string, generation: number): Promise<OperatorContract> {
        const base = await super.create(sessionId, generation);
        return {
          ...base,
          async dispatch(action: OperatorAction): Promise<OperatorResult> {
            if (action.kind === "prompt") dispatchedPrompts.push(action.text);
            return { kind: "accepted", commandId: action.commandId };
          },
        };
      }
      override availability() {
        return { status: "available" as const };
      }
    }

    const fakeRealtime = {
      async createCall(input: {
        voiceSessionId: string;
        persona: { effectiveLiveInstructions: string };
        allowCleanStartupCapture?: boolean;
        ownerBriefingCovers?: readonly string[];
        analysisSwap?: "enter" | "exit";
      }) {
        callCounter += 1;
        createdCalls.push({
          voiceSessionId: input.voiceSessionId,
          instructions: input.persona.effectiveLiveInstructions,
          allowCleanStartupCapture: input.allowCleanStartupCapture,
          ownerBriefingCovers: input.ownerBriefingCovers,
          analysisSwap: input.analysisSwap,
        });
        return { answerSdp: "v=0\r\nanswer", providerSessionId: `live_edge_${callCounter}` };
      },
      async waitUntilConnected() {},
      async sendFunctionOutput() {},
      closeCall() {},
      closeAll() {},
      callStateSnapshot() {
        return {
          standby: false,
          analysisMode: false,
          register: "friendly" as const,
          liveContextUsageRatio: 0.1,
          voiceTriggers: {
            assistantName: "Kate",
            enterPhrases: [],
            exitPhrases: [],
            splitAddressWindowMs: 8000,
            priorAddressActive: false,
            recentEvaluations: [],
          },
        };
      },
      addBackground(input: {
        voiceSessionId: string;
        providerSessionId: string;
        brief: string;
        trust?: "untrusted" | "owner_memory";
      }) {
        backgrounds.push(input);
      },
    };

    const runtime = await createOperatorRuntime({
      ledger,
      port: 0,
      operators: new RecordingOperatorManager(),
      openAiRealtime: fakeRealtime,
      isSessionExcludedFromHindsight: (sessionId) => excludedSessions.has(sessionId),
      hindsight: {
        bind: () => ({
          tools: [],
          invoke: async () => ({ kind: "unavailable" as const, reason: "test" }),
        }),
        beginLiveCapture: () => () => {},
        recallBackground: async () => {
          liveRecallHits += 1;
          return [
            { text: "Live host memory that must not bleed into fixture.", domain: "private:kate" },
          ];
        },
      },
      liveContextFixture: {
        nowIso: "2026-12-19T08:45:00.000Z",
        timeZone: "Europe/Madrid",
        learnedProcedures: [],
        hindsightStartupMemories: [{ text: "Bex loves dry humor.", domain: "relationship:kate" }],
        hindsightRecallEntries: [
          {
            keywords: ["sara", "lisbon"],
            text: "Sara moved to Lisbon last autumn.",
            domain: "relationship:kate",
          },
        ],
        calendarEvents: [],
        t3Threads: [],
        reminders: [],
        seededEpisodes: [],
      },
    });

    try {
      // 1. Clean Collective-only startup preserves allowCleanStartupCapture: true.
      const s1 = await openSocket(runtime.port!, {
        type: "start",
        sessionId: "sess-clean",
        provider: "openai",
        owner: "desktop",
        callDevice: { kind: "desktop", name: "Svartal", timeZone: "Europe/Madrid" },
      });
      await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-clean",
          connectionEpoch: s1.epoch,
          sdp: "v=0\r\n",
        }),
      });
      expect(createdCalls[0]!.allowCleanStartupCapture).toBe(true);
      expect(createdCalls[0]!.ownerBriefingCovers).toEqual(["memory"]);

      // Mid-call recall uses fixture only (never calls live hindsight.recallBackground) and
      // does NOT attach owner_memory to delegated Brain UNTRUSTED BACKGROUND.
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "sess-clean",
        providerSessionId: "live_edge_1",
        providerCallId: "prep-s2",
        name: "prepare_context",
        instruction: "Her: Sara texted me from Lisbon!",
      });
      await Bun.sleep(20);
      expect(liveRecallHits).toBe(0);
      expect(backgrounds).toHaveLength(1);
      expect(backgrounds[0]!.trust).toBe("owner_memory");

      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "sess-clean",
        providerSessionId: "live_edge_1",
        providerCallId: "del-s2",
        name: "delegate_to_operator",
        instruction: "Check git status in overseer",
      });
      await Bun.sleep(30);
      expect(dispatchedPrompts.some((p) => p.includes("Sara moved to Lisbon"))).toBe(false);

      // Record pre-swap turn + an excluded task, then Analysis enter + exit -> exit preserves briefing + stays tainted.
      runtime.recordVoiceTurn({
        voiceSessionId: "sess-clean",
        providerSessionId: "live_edge_1",
        role: "user",
        text: "We should remember to review the pre-swap retry shim later.",
        startMs: 100,
      });
      runtime.recordVoiceTurn({
        voiceSessionId: "sess-clean",
        providerSessionId: "live_edge_1",
        role: "assistant",
        text: "Got it, we will check the retry shim.",
        startMs: 200,
      });
      ledger.appendEvent("sess-clean", s1.epoch, {
        eventId: "excl-task-accepted",
        source: "operator",
        taskId: "task-excluded",
        type: "TaskAccepted",
        ingestionPolicy: "exclude",
        payload: { title: "Inspect sensitive desktop window" },
      });
      ledger.appendEvent("sess-clean", s1.epoch, {
        eventId: "excl-task-completed",
        source: "operator",
        taskId: "task-excluded",
        type: "TaskCompleted",
        ingestionPolicy: "eligible",
        payload: { summary: "Saw private banking screen details" },
      });

      const enterRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-clean",
          connectionEpoch: s1.epoch,
          sdp: "v=0\r\n",
          analysisSwap: "enter",
        }),
      });
      expect(enterRes.status).toBe(200);
      expect(createdCalls[1]!.allowCleanStartupCapture).toBeUndefined();

      const exitRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-clean",
          connectionEpoch: s1.epoch,
          sdp: "v=0\r\n",
          analysisSwap: "exit",
        }),
      });
      expect(exitRes.status).toBe(200);
      expect(createdCalls[2]!.allowCleanStartupCapture).toBeUndefined();
      expect(createdCalls[2]!.instructions).toContain("Bex loves dry humor.");
      expect(createdCalls[2]!.ownerBriefingCovers).toEqual(["memory"]);

      // Hang up after swap -> episode preserves pre-swap turns AND omits the excluded desktop task!
      await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-clean", connectionEpoch: s1.epoch }),
      });

      const indexed = ledger.contextPointers.listPointers("sess-clean");
      expect(indexed).toHaveLength(1);
      expect(indexed[0]).toMatchObject({ kind: "episode", state: "completed", forkable: false });
      expect(indexed[0]!.summary).toContain("pre-swap retry shim");
      expect(JSON.stringify(indexed)).not.toContain("private banking screen details");
      expect(JSON.stringify(indexed)).not.toContain("Inspect sensitive desktop window");

      // Second call on the same session without Reset has prior dialogue -> no allowCleanStartupCapture.
      await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-clean",
          connectionEpoch: s1.epoch,
          sdp: "v=0\r\n",
        }),
      });
      expect(createdCalls[3]!.allowCleanStartupCapture).toBeUndefined();
      expect(createdCalls[3]!.instructions).toContain("pre-swap retry shim");
      expect(createdCalls[3]!.instructions).not.toContain("private banking screen details");
      expect(createdCalls[3]!.instructions).not.toContain("Inspect sensitive desktop window");
      expect(backgrounds.at(-1)?.brief).toContain(indexed[0]!.pointerId);
      const beforePeek = backgrounds.length;
      const peek = {
        voiceSessionId: "sess-clean",
        providerSessionId: "live_edge_4",
        providerCallId: "prep-index",
        name: "prepare_context" as const,
        instruction: `Recall the retry shim from ${indexed[0]!.pointerId}`,
      };
      runtime.handleOpenAiMemoryRecall({ ...peek, conversation: peek.instruction });
      expect(backgrounds.at(-1)?.brief).toContain(indexed[0]!.pointerId);
      await runtime.handleOpenAiFunctionCall(peek);
      await runtime.handleOpenAiFunctionCall({ ...peek, providerCallId: "prep-index-again" });
      const references = backgrounds
        .slice(beforePeek)
        .filter((b) => b.brief.includes(indexed[0]!.pointerId));
      expect(references).toHaveLength(1);
      expect(references[0]!.brief).toContain("pre-swap retry shim");
      expect(references[0]!.providerSessionId).toBe("live_edge_4");
      const beforeCompaction = backgrounds.length;
      runtime.handleOpenAiContextCompacted({ ...peek, providerSessionId: "live_edge_1" });
      expect(backgrounds).toHaveLength(beforeCompaction);
      runtime.handleOpenAiContextCompacted(peek);
      expect(backgrounds).toHaveLength(beforeCompaction + 1);
      expect(backgrounds.at(-1)?.brief).toContain(indexed[0]!.pointerId);
      runtime.handleOpenAiMemoryRecall({ ...peek, conversation: peek.instruction });
      expect(backgrounds).toHaveLength(beforeCompaction + 2);
      s1.close();

      // 2. Session excluded from Hindsight (e.g. 1Password secret turn) must NOT persist an episode.
      excludedSessions.add("sess-secret");
      const sSec = await openSocket(runtime.port!, {
        type: "start",
        sessionId: "sess-secret",
        provider: "openai",
        owner: "desktop",
      });
      await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-secret",
          connectionEpoch: sSec.epoch,
          sdp: "v=0\r\n",
        }),
      });
      runtime.recordVoiceTurn({
        voiceSessionId: "sess-secret",
        providerSessionId: `live_edge_${callCounter}`,
        role: "user",
        text: "Private 1Password secret discussion.",
        startMs: 100,
      });
      runtime.recordVoiceTurn({
        voiceSessionId: "sess-secret",
        providerSessionId: `live_edge_${callCounter}`,
        role: "assistant",
        text: "Keeping this out of memory.",
        startMs: 200,
      });
      await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-secret", connectionEpoch: sSec.epoch }),
      });
      sSec.close();
      const secretRows = ledger.database
        .query("SELECT * FROM call_episode_summaries WHERE voice_session_id = ?")
        .all("sess-secret");
      expect(secretRows).toEqual([]);
      expect(ledger.contextPointers.listPointers("sess-secret")).toEqual([]);

      // 3. Unrecovered media-recovery disconnect followed by permanent hangup MUST still persist episode.
      const sDrop = await openSocket(runtime.port!, {
        type: "start",
        sessionId: "sess-drop",
        provider: "openai",
        owner: "desktop",
      });
      await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-drop",
          connectionEpoch: sDrop.epoch,
          sdp: "v=0\r\n",
        }),
      });
      const dropProviderId = `live_edge_${callCounter}`;
      runtime.recordVoiceTurn({
        voiceSessionId: "sess-drop",
        providerSessionId: dropProviderId,
        role: "user",
        text: "Remind me tomorrow to check the tunnel disconnect logs.",
        startMs: 100,
      });
      runtime.recordVoiceTurn({
        voiceSessionId: "sess-drop",
        providerSessionId: dropProviderId,
        role: "assistant",
        text: "Got it, we will look at the tunnel disconnect logs.",
        startMs: 200,
      });
      await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-drop",
          connectionEpoch: sDrop.epoch,
          reason: "media-recovery",
        }),
      });
      // Still recovering -> no episode saved yet.
      expect(ledger.contextPointers.listPointers("sess-drop")).toEqual([]);
      expect(
        ledger.database
          .query("SELECT * FROM call_episode_summaries WHERE voice_session_id = ?")
          .all("sess-drop"),
      ).toEqual([]);
      // Permanent hangup without reconnecting -> episode MUST be persisted now.
      await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-drop", connectionEpoch: sDrop.epoch }),
      });
      sDrop.close();
      const dropRows = ledger.database
        .query<{ summary: string }, [string]>(
          "SELECT summary FROM call_episode_summaries WHERE voice_session_id = ?",
        )
        .all("sess-drop");
      expect(dropRows).toHaveLength(1);
      expect(dropRows[0]!.summary).toContain("tunnel disconnect logs");
      expect(ledger.contextPointers.listPointers("sess-drop")).toHaveLength(1);
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("records lateBriefs line fingerprints onto connection so mid-call recall does not duplicate them", async () => {
    const ledger = new Ledger(":memory:");
    const backgrounds: Array<{ brief: string; trust?: "untrusted" | "owner_memory" }> = [];
    const fakeRealtime = {
      async createCall() {
        return { answerSdp: "v=0\r\nanswer", providerSessionId: "live_late_1" };
      },
      async waitUntilConnected() {},
      async sendFunctionOutput() {},
      closeCall() {},
      closeAll() {},
      addBackground(input: { brief: string; trust?: "untrusted" | "owner_memory" }) {
        backgrounds.push(input);
      },
    };
    let callNum = 0;
    const runtime = await createOperatorRuntime({
      ledger,
      port: 0,
      operators: new IdleOperatorManager(),
      openAiRealtime: fakeRealtime,
      liveContextPreconnectBudgetMs: 15,
      hindsight: {
        bind: () => ({
          tools: [],
          invoke: async () => ({ kind: "unavailable" as const, reason: "test" }),
        }),
        beginLiveCapture: () => () => {},
        recallBackground: async () => {
          callNum += 1;
          if (callNum === 1) await Bun.sleep(45);
          return [{ text: "Sara moved to Lisbon last autumn.", domain: "relationship:kate" }];
        },
      },
    });
    try {
      const sock = await openSocket(runtime.port!, {
        type: "start",
        sessionId: "sess-late",
        provider: "openai",
        owner: "desktop",
      });
      await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-late",
          connectionEpoch: sock.epoch,
          sdp: "v=0\r\n",
        }),
      });
      // Wait for lateBriefs to land after pre-connect timeout.
      await Bun.sleep(90);
      expect(backgrounds).toHaveLength(1);
      expect(backgrounds[0]!.trust).toBe("owner_memory");
      expect(backgrounds[0]!.brief).toContain("Sara moved to Lisbon");

      // Mid-call recall returning the exact same memory must be deduplicated cleanly.
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "sess-late",
        providerSessionId: "live_late_1",
        providerCallId: "prep-late",
        name: "prepare_context",
        instruction: "Her: Sara texted from Lisbon!",
      });
      await Bun.sleep(30);
      expect(backgrounds).toHaveLength(1);
      sock.close();
    } finally {
      await runtime.close();
      ledger.close();
    }
  });
});

test("a provider context-window drop re-seeds only current hot and warm pointers as volatile thinking", async () => {
  const ledger = new Ledger(":memory:");
  const sent: string[] = [];
  let receive!: (data: string) => void;
  const gw = new OpenAiLiveGateway({
    apiKey: "fixture",
    onFunctionCall() {},
    onContextCompacted(event) {
      runtime.handleOpenAiContextCompacted(event);
    },
    fetch: async () =>
      Response.json({ session: { id: "meter" }, transport: { sdp: "v=0\r\nanswer" } }),
    socketFactory: async () => ({
      on(event, cb) {
        if (event === "open") queueMicrotask(cb);
        if (event === "message") receive = cb;
      },
      send(raw) {
        sent.push(raw);
      },
      close() {},
    }),
  });
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    openAiRealtime: gw,
    operators: new IdleOperatorManager(),
  });
  const sessionId = "sess-live-meter";
  const socket = await openSocket(runtime.port!, {
    type: "start",
    provider: "openai",
    sessionId,
    owner: "desktop",
  });
  const usage = (ratio: number) =>
    receive(
      JSON.stringify({
        type: "session.usage.updated",
        usage: { seconds: 60 },
        context_window: { usage_ratio: ratio },
      }),
    );
  const pointer = (title: string, active: boolean, age: number) => {
    const timestamp = new Date(Date.now() - age).toISOString();
    return ledger.contextPointers.upsertPointer({
      parentSessionId: sessionId,
      kind: "episode",
      refId: title,
      title,
      summary: title,
      state: active ? "active" : "completed",
      createdAt: timestamp,
      lastTouchedAt: timestamp,
      updatedAt: timestamp,
      completedAt: active ? null : timestamp,
    });
  };
  try {
    const hot = pointer("HOT_CANARY", true, 0);
    const res = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, connectionEpoch: socket.epoch, sdp: "v=0\r\n" }),
    });
    expect(res.ok).toBe(true);
    expect(sent.join("")).toContain(hot.pointerId);
    sent.length = 0;
    const warm = pointer("WARM_CANARY", false, 1000);
    const faded = pointer("FADED_CANARY", false, 90 * 86400000);
    usage(0.92);
    expect(sent.join("")).not.toContain(warm.pointerId);
    usage(0.31);
    const thinking = sent
      .map((s) => JSON.parse(s))
      .filter((e) => e.type === "session.thinking.append")
      .map((e) => e.content)
      .join("");
    expect(thinking).toContain(hot.pointerId);
    expect(thinking).toContain(warm.pointerId);
    expect(thinking).not.toContain(faded.pointerId);
    expect(sent.filter((s) => s.includes("session.instructions.append")).join("")).not.toContain(
      warm.pointerId,
    );
  } finally {
    socket.close();
    await runtime.close();
    gw.closeAll();
    ledger.close();
  }
});

test("only finalized recorded owner calls fork, with a child pointer back to the same conversation", async () => {
  const ledger = new Ledger(":memory:");
  const offers: string[] = [];
  const requests: Record<string, unknown>[] = [];
  const sent: string[] = [];
  const finalized = Promise.withResolvers<void>();
  const gw = new OpenAiLiveGateway({
    apiKey: "fixture",
    recordCalls: true,
    timing: { recordingPollMs: 1 },
    onFunctionCall() {},
    fetch: async (url, init) => {
      const endpoint = String(url);
      if (endpoint.endsWith("/content")) {
        if (endpoint.includes("parent")) await finalized.promise;
        return new Response(new Uint8Array([82, 73, 70, 70]), {
          headers: { "content-type": "audio/wav" },
        });
      }
      offers.push(endpoint);
      requests.push(JSON.parse(String(init?.body)));
      return Response.json(
        {
          session: { id: offers.length === 1 ? "parent" : "child_" + offers.length, store: true },
          transport: { type: "webrtc", sdp: "v=0\r\nanswer" },
        },
        { status: 201 },
      );
    },
    socketFactory: async () => ({
      on(event, cb) {
        if (event === "open") queueMicrotask(cb);
      },
      send(s) {
        sent.push(s);
      },
      close() {},
    }),
  });
  const reminders = [{ title: "PARENT_CITRUS", dueAt: "2026-12-19T17:00:00+01:00" }];
  let owned = true;
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    openAiRealtime: gw,
    liveForksEnabled: true,
    operators: new IdleOperatorManager(),
    authenticate: () => (owned ? { kind: "admin", ownedDesktop: true } : { kind: "admin" }),
    liveContextFixture: {
      nowIso: "2026-12-19T08:45:00.000Z",
      timeZone: "Europe/Madrid",
      learnedProcedures: [],
      hindsightStartupMemories: [],
      hindsightRecallEntries: [],
      calendarEvents: [],
      t3Threads: [],
      reminders,
      seededEpisodes: [],
    },
  });
  const sessionId = "sess-fork-wire";
  const desktop = {
    sessionId,
    provider: "openai",
    owner: "desktop",
    clientId: "desktop-recorded-test",
  };
  let socket = await openSocket(runtime.port!, { type: "start", ...desktop });
  const call = async (method: string, extra: object = {}) => {
    const res = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId,
        connectionEpoch: socket.epoch,
        ...(method === "POST" ? { sdp: "v=0\r\n" } : {}),
        ...extra,
      }),
    });
    if (!res.ok) throw new Error(await res.text());
  };
  const say = (providerSessionId: string, text: string) => {
    runtime.recordVoiceTurn({
      voiceSessionId: sessionId,
      providerSessionId,
      role: "user",
      text,
      startMs: 100,
    });
    runtime.recordVoiceTurn({
      voiceSessionId: sessionId,
      providerSessionId,
      role: "assistant",
      text: "I have noted this release decision.",
      startMs: 240,
    });
  };
  try {
    await call("POST");
    say("parent", "Remember the violet prototype discussion for the next release.");
    await call("DELETE");
    expect(ledger.contextPointers.getByProviderSessionId("parent")?.forkable).toBe(false);
    finalized.resolve();
    for (
      let i = 0;
      i < 50 && !ledger.contextPointers.getByProviderSessionId("parent")?.forkable;
      i++
    )
      await Bun.sleep(5);
    const parent = ledger.contextPointers.getByProviderSessionId("parent")!;
    expect(parent.forkable).toBe(true);
    socket.close();
    socket = await openSocket(runtime.port!, { ...desktop, type: "resume", afterSequence: 0 });
    expect(socket.preferRecordedCallback).toBe(true);
    expect(JSON.stringify(requests[0])).toContain("PARENT_CITRUS");
    reminders[0]!.title = "CHILD_TANGERINE";
    sent.length = 0;
    await call("POST");
    const refresh = sent
      .map((s) => JSON.parse(s))
      .filter((s) => s.type === "session.thinking.append")
      .map((s) => s.content)
      .join("");
    expect(refresh).toContain("CHILD_TANGERINE");
    expect(refresh).not.toContain("PARENT_CITRUS");
    expect(offers[1]).toEndWith("/parent/fork");
    expect(requests[1]).toMatchObject({
      session: { store: true, delegation: { type: "client" } },
      transport: { type: "webrtc", sdp: "v=0\r\n" },
    });
    expect(JSON.stringify(requests[1])).not.toContain("violet");
    say("child_2", "Our new decision is to ship the heliotrope edition on Tuesday.");
    await call("DELETE");
    const child = ledger.contextPointers.getByProviderSessionId("child_2");
    expect(child).toMatchObject({
      kind: "live_fork",
      parentSessionId: sessionId,
      parentPointerId: parent.pointerId,
    });
    expect(child?.summary).toContain("heliotrope");
    await call("POST", { recordCalls: false });
    expect(offers[2]).toEndWith("/sessions");
    expect(
      sent.some((s) => s.includes("heliotrope") && s.includes("session.thinking.append")),
    ).toBe(true);
    await call("DELETE");
    const topic = { forkPointerId: parent.pointerId };
    const topics = () =>
      fetch(`http://127.0.0.1:${runtime.port}/v1/openai/recorded-topics?sessionId=${sessionId}`);
    const response = await topics();
    expect(response.headers.get("cache-control")).toBe("no-store");
    const choices = (await response.json()) as { pointerId: string }[];
    expect(choices.map((item) => item.pointerId)).toContain(parent.pointerId);
    expect(Object.keys(choices[0]!).toSorted()).toEqual(["closedMs", "pointerId", "title"]);
    owned = false;
    expect((await topics()).status).toBe(403);
    await expect(call("POST", topic)).rejects.toThrow();
    owned = true;
    await expect(call("POST", { ...topic, recordCalls: false })).rejects.toThrow();
    expect(offers.length).toBe(3);
    sent.length = 0;
    reminders.length = 0;
    await call("POST", topic);
    expect(offers[3]).toEndWith("/parent/fork");
    expect(sent.join("")).toContain("Current call snapshot");
    expect(sent.join("")).not.toContain("CHILD_TANGERINE");
  } finally {
    finalized.resolve();
    socket.close();
    await runtime.close();
    gw.closeAll();
    ledger.close();
  }
});
