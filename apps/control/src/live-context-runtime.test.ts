import { eventEnvelopeSchema, type Sources } from "@overseer/protocol";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { placeOutboundPhoneErrandToolName } from "./outbound-errand.ts";
import { describe, expect, spyOn, test } from "bun:test";
import type { OperatorAction, OperatorContract, OperatorResult } from "@overseer/operator-contract";
import { until } from "@overseer/test-support";
import { IdleOperatorManager, openSocket } from "./live-context-test-support.ts";
import { OpenAiLiveGateway } from "@overseer/provider-openai";
import { onOwnClock, stoppedClock } from "@overseer/test-support/clock";
import { AnalysisContextLedger } from "./analysis-context-ledger.ts";
import { renderPointerIndex } from "./context-pointers.ts";
import { errandTexts } from "./errand-texts.ts";
import { Ledger } from "./ledger.ts";
import { startSession } from "./main-conversation-fixture.ts";
import { OwnerClock } from "./owner-clock.ts";
import { OPERATOR_MODEL } from "./runtime-fixture.ts";
import { createOperatorRuntime, isQuietNothingRelevant } from "./runtime.ts";

describe("GPT-Live owner context integration", () => {
  test("injects desktop localClock, cross-session call episodes, and mid-call owner_memory recall while isolating external phone calls", async () => {
    const ledger = new Ledger(":memory:");
    const createdCalls: Array<{
      voiceSessionId: string;
      instructions: string;
      greetingHint?: string;
      startup?: { sources: Sources };
      ownerBriefingCovers?: readonly string[];
      analysisSwap?: "enter" | "exit";
    }> = [];
    const backgrounds: Array<{
      voiceSessionId: string;
      providerSessionId: string;
      brief: string;
      trust?: "untrusted" | "owner_memory" | "daemon";
    }> = [];
    let callCounter = 0;

    const updates: string[] = [];
    const updateSources: (Sources | undefined)[] = [];
    let analysis = false;
    const fakeRealtime = {
      isAnalysisMode: () => analysis,
      updateSessionInstructions(id: string, text: string, options?: { sources?: Sources }) {
        updates.push(id + " " + text);
        updateSources.push(options?.sources);
        return true;
      },
      async createCall(input: {
        voiceSessionId: string;
        persona: { effectiveLiveInstructions: string };
        greetingHint?: string;
        startup?: { sources: Sources };
        ownerBriefingCovers?: readonly string[];
        analysisSwap?: "enter" | "exit";
      }) {
        callCounter += 1;
        createdCalls.push({
          voiceSessionId: input.voiceSessionId,
          instructions: input.persona.effectiveLiveInstructions,
          greetingHint: input.greetingHint,
          startup: input.startup,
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
            decidedBy: "turn_judge" as const,
            recentEvaluations: [],
          },
        };
      },
      addBackground(input: {
        voiceSessionId: string;
        providerSessionId: string;
        brief: string;
        trust?: "untrusted" | "owner_memory" | "daemon";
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
        ownerCard: [{ authority: "source_reported", text: "Repairs vintage telescopes" }],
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
      const snapshot = ledger.personaSnapshot("sess-1");
      snapshot.raw.live =
        "You are Kate. The user's name is Bex. Use her name sparingly.\n\nKeep my saved voice.";
      ledger.database
        .query("UPDATE session_persona_snapshots SET snapshot_json = ? WHERE session_id = ?")
        .run(JSON.stringify({ ...snapshot, revision: 15 }), "sess-1");
      const res1 = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-1", connectionEpoch: s1.epoch, sdp: "v=0\r\n" }),
      });
      expect(res1.status).toBe(200);
      expect(createdCalls[0]!.instructions).toContain(
        "Local date and time when this context was prepared:",
      );
      expect(createdCalls[0]!.instructions).toContain("Time zone: Europe/Madrid (UTC+0");
      expect(createdCalls[0]!.instructions).toContain("Rebecca Clair");
      expect(createdCalls[0]!.instructions).toContain("Keep my saved voice.");
      expect(createdCalls[0]!.instructions).toContain("Repairs vintage telescopes");
      expect(createdCalls[0]!.instructions).toContain("Bex builds Overseer");
      expect(createdCalls[0]!.instructions).toContain("cursed plans");
      expect(createdCalls[0]!.instructions).toContain("Auth middleware cleanup");
      // Notes and coding threads are in her instructions, so what she says may draw on them.
      expect(createdCalls[0]!.startup?.sources).toEqual([
        { kind: "notes", isCarried: true },
        { kind: "coding", isCarried: true },
      ]);

      const endpoint = `http://127.0.0.1:${runtime.port}/v1/settings/standing-instructions`;
      const rule =
        "For private draft reviews, " +
        "preserve all details, ".repeat(30) +
        "and wait for final approval.";
      const saved = await fetch(endpoint, {
        method: "PUT",
        body: JSON.stringify({ action: "add", text: rule }),
      });
      expect(saved.ok).toBe(true);
      expect(updates.at(-1)).toContain(rule);
      // Else nothing that she says from then on is kept, or read for what she promises.
      expect(updateSources.at(-1)).toEqual([]);
      // Simulate finalized spoken turns on call 1 + mid-call prepare_context recall (even with T3 offline!).
      runtime.recordVoiceTurn({
        voiceSessionId: "sess-1",
        providerSessionId: "live_1",
        role: "user",
        text: "Still need to decide whether to delete the legacy retry shim tomorrow.",
        sources: [],
        startMs: 100,
      });
      runtime.recordVoiceTurn({
        voiceSessionId: "sess-1",
        providerSessionId: "live_1",
        role: "assistant",
        text: "Let's sleep on it and nuke it in the morning if tests stay green.",
        sources: [],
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
        "Recent calls & open loops (across sessions). The calendar is newer than these",
      );
      expect(createdCalls[1]!.instructions).toContain("delete the legacy retry shim");
      expect(createdCalls[1]!.instructions).toContain(rule);
      expect(createdCalls[1]!.greetingHint).toContain("stressed or drained");
      const before = backgrounds.length;
      runtime.handleOpenAiContextCompacted({
        voiceSessionId: "sess-2",
        providerSessionId: "live_2",
      });
      await Bun.sleep(20);
      const restored = (text: string) =>
        backgrounds.slice(before).filter((entry) => entry.brief.includes(text));
      // The recap of the first call is also listed among the pointers.
      for (const [text, ...trusts] of [
        ["Bex builds Overseer", "untrusted"],
        ["delete the legacy retry shim", "untrusted", "owner_memory"],
        ["Auth middleware cleanup", "untrusted"],
      ] as const)
        expect(restored(text)).toMatchObject(trusts.map((trust) => ({ trust, volatile: true })));
      expect(restored("stressed or drained")).toEqual([]);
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
      expect(createdCalls[2]!.instructions).not.toContain("Repairs vintage telescopes");
      expect(createdCalls[2]!.instructions).not.toContain("overseer_owner_briefing");
      expect(createdCalls[2]!.instructions).not.toContain("legacy retry shim");
      expect(createdCalls[2]!.instructions).not.toContain(rule);
      expect(createdCalls[2]!.instructions).not.toContain("standing instructions. This complete");
      const { id, revision } = ledger.standingInstructions.list()[0]!;
      const beforeDelete = updates.length;
      analysis = true;
      const deleted = await fetch(endpoint, {
        method: "PUT",
        body: JSON.stringify({ action: "delete", id, revision }),
      });
      expect(deleted.ok).toBe(true);
      expect(updates).toHaveLength(beforeDelete);
      expect(updates.some((text) => text.startsWith("phone-ext "))).toBe(false);
      expect(createdCalls[2]!.instructions).not.toContain("Auth middleware cleanup");
      expect(createdCalls[2]!.instructions).not.toContain("Bex builds Overseer");
      expect(createdCalls[2]!.greetingHint).toBeUndefined();
      runtime.handleOpenAiContextCompacted({
        voiceSessionId: "phone-ext",
        providerSessionId: "live_3",
      });
      await Bun.sleep(20);
      expect(backgrounds.some((entry) => entry.voiceSessionId === "phone-ext")).toBe(false);
      sExt.close();
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("the owner's own memory leaves her replies fit for memory, and an unnamed briefing does not", async () => {
    using timers = stoppedClock();
    const turns = new Map<string, unknown>();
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
      onTurn: ({ text, sources }) => void turns.set(text, sources),
    });

    await gw.createCall({
      voiceSessionId: "cap-1",
      sdp: "v=0\r\n",
      persona: { effectiveLiveInstructions: "Be Kate.", voice: "marin" },
      startup: { sources: [] },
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
    await timers.pass(60);

    push({
      type: "session.input_transcript.delta",
      start_ms: 300,
      end_ms: 340,
      delta: "What else?",
    });
    await timers.pass(30);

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
    await timers.pass(60);
    gw.closeCall("cap-1");

    expect(turns.get("From Lisbon?")).toEqual([]);
    expect(turns.get("Not much.")).toBe("unknown");
  });

  test("only the exact quiet-lookup sentinel counts as no facts", () => {
    expect(isQuietNothingRelevant("Nothing relevant")).toBe(true);
    expect(isQuietNothingRelevant(" Nothing relevant. ")).toBe(true);
    expect(isQuietNothingRelevant("")).toBe(true);
    // Any other wording is the model's own report and reaches the live model as background.
    expect(
      isQuietNothingRelevant("Nothing relevant to the trip, but Sara moved (Collective)"),
    ).toBe(false);
    expect(isQuietNothingRelevant("No calendar plugins are connected, so ask Bex directly.")).toBe(
      false,
    );
    expect(isQuietNothingRelevant("Brave Architecture Sync at 11:00 (calendar)")).toBe(false);
  });

  test("triggers immediate spoken-only onMemoryRecall even when macOS desktopMode provisionalVisual is active", async () => {
    using timers = stoppedClock();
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
    await timers.pass(50);
    gw.closeCall("mac-1");

    expect(recalled).toHaveLength(1);
    expect(recalled[0]).toContain("Sara just texted");
  });

  test("preserves clean capture, Analysis exit briefing/taint, episode exclusions, multi-segment episodes, and fixture/lateBriefs isolation", async () => {
    const ledger = new Ledger(":memory:");
    const ownPointers = (sessionId: string) =>
      ledger.contextPointers
        .listPointers(sessionId)
        .filter((pointer) => pointer.parentSessionId === sessionId);
    const createdCalls: Array<{
      voiceSessionId: string;
      instructions: string;
      startup?: { sources: Sources };
      ownerBriefingCovers?: readonly string[];
      analysisSwap?: "enter" | "exit";
    }> = [];
    const backgrounds: Array<{
      voiceSessionId: string;
      providerSessionId: string;
      brief: string;
      trust?: "untrusted" | "owner_memory" | "daemon";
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
        startup?: { sources: Sources };
        ownerBriefingCovers?: readonly string[];
        analysisSwap?: "enter" | "exit";
      }) {
        callCounter += 1;
        createdCalls.push({
          voiceSessionId: input.voiceSessionId,
          instructions: input.persona.effectiveLiveInstructions,
          startup: input.startup,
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
            decidedBy: "turn_judge" as const,
            recentEvaluations: [],
          },
        };
      },
      addBackground(input: {
        voiceSessionId: string;
        providerSessionId: string;
        brief: string;
        trust?: "untrusted" | "owner_memory" | "daemon";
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
        spoke() {},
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
      // 1. The owner's own memory is no outside source.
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
      expect(createdCalls[0]!.startup?.sources).toEqual([]);
      expect(createdCalls[0]!.ownerBriefingCovers).toEqual(["memory", "calendar"]);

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
        sources: [],
        startMs: 100,
      });
      runtime.recordVoiceTurn({
        voiceSessionId: "sess-clean",
        providerSessionId: "live_edge_1",
        role: "assistant",
        text: "Got it, we will check the retry shim.",
        sources: [{ kind: "mail" }],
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
      expect(createdCalls[1]!.startup?.sources).toBe("unknown");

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
      expect(createdCalls[2]!.startup?.sources).toBe("unknown");
      expect(createdCalls[2]!.instructions).toContain("Bex loves dry humor.");
      expect(createdCalls[2]!.ownerBriefingCovers).toEqual(["memory", "calendar"]);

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

      // The next call starts with the dialogue of this one, and with its sources.
      await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-clean",
          connectionEpoch: s1.epoch,
          sdp: "v=0\r\n",
        }),
      });
      expect(createdCalls[3]!.startup?.sources).toEqual([{ kind: "mail", isCarried: true }]);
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
      const restored = (text: string) =>
        backgrounds.slice(beforeCompaction).filter(({ brief }) => brief.includes(text));
      expect(restored(indexed[0]!.pointerId)).toHaveLength(1);
      await Bun.sleep(20);
      expect(restored("Bex loves dry humor.")).toHaveLength(1);
      runtime.handleOpenAiMemoryRecall({ ...peek, conversation: peek.instruction });
      expect(restored(indexed[0]!.pointerId)).toHaveLength(2);

      for (const analysisSwap of ["enter", "exit"]) {
        const response = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sessionId: "sess-clean",
            connectionEpoch: s1.epoch,
            sdp: "v=0\r\n",
            analysisSwap,
          }),
        });
        expect(response.ok).toBe(true);
      }
      await Bun.sleep(20);
      // Leaving Analysis opens a session that already has it, so it does not follow again.
      expect(createdCalls[5]!.instructions).toContain("Bex loves dry humor.");
      expect(
        backgrounds.filter(
          (entry) =>
            entry.providerSessionId === "live_edge_6" &&
            entry.brief.includes("Bex loves dry humor."),
        ),
      ).toEqual([]);
      expect(backgrounds.some((entry) => entry.providerSessionId === "live_edge_5")).toBe(false);
      // The list of recent pointers does, because only the session before was told it.
      expect(
        backgrounds.filter(
          (entry) =>
            entry.providerSessionId === "live_edge_6" &&
            entry.brief.includes(indexed[0]!.pointerId),
        ),
      ).toHaveLength(1);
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
        sources: [],
        startMs: 100,
      });
      runtime.recordVoiceTurn({
        voiceSessionId: "sess-secret",
        providerSessionId: `live_edge_${callCounter}`,
        role: "assistant",
        text: "Keeping this out of memory.",
        sources: [],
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
      expect(ownPointers("sess-secret")).toEqual([]);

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
        sources: [],
        startMs: 100,
      });
      runtime.recordVoiceTurn({
        voiceSessionId: "sess-drop",
        providerSessionId: dropProviderId,
        role: "assistant",
        text: "Got it, we will look at the tunnel disconnect logs.",
        sources: [],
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
      expect(ownPointers("sess-drop")).toEqual([]);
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
      expect(ownPointers("sess-drop")).toHaveLength(1);
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test.each(["normal", "pending", "queued"])(
    "late memory deduplicates recall and an older read never replaces a newer one (%s)",
    async (phase) => {
      const startup = Promise.withResolvers<void>();
      const refreshed = Promise.withResolvers<void>();
      const queued = Promise.withResolvers<void>();
      const ledger = new Ledger(":memory:");
      type Background = {
        brief: string;
        trust?: "untrusted" | "owner_memory" | "daemon";
        volatile?: boolean;
        isCurrent?: () => boolean;
        onSent?: () => void;
      };
      const backgrounds: Background[] = [];
      const fakeRealtime = {
        async createCall() {
          return { answerSdp: "v=0\r\nanswer", providerSessionId: "live_late_1" };
        },
        async waitUntilConnected() {},
        async sendFunctionOutput() {},
        closeCall() {},
        closeAll() {},
        addBackground(input: Background) {
          backgrounds.push(input);
          if (input.brief.includes("Sara moved")) queued.resolve();
          if (input.brief.includes("Porto")) refreshed.resolve();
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
          spoke() {},
          recallBackground: async () => {
            callNum += 1;
            if (callNum === 1) await startup.promise;
            else if (phase !== "normal")
              return [{ text: "Sara now lives in Porto.", domain: "relationship:kate" }];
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
        if (phase !== "pending") {
          startup.resolve();
          await queued.promise;
        }
        if (phase !== "normal") {
          runtime.handleOpenAiContextCompacted({
            voiceSessionId: "sess-late",
            providerSessionId: "live_late_1",
          });
          await refreshed.promise;
          startup.resolve();
          await new Promise<void>((resolve) => setImmediate(resolve));
          const late = backgrounds.filter((item) => item.brief.includes("Sara moved"));
          expect(late.length > 0).toBe(phase === "queued");
          expect(late.some((item) => item.isCurrent?.())).toBe(false);
          expect(backgrounds.at(-1)).toMatchObject({
            brief: expect.stringContaining("Porto"),
            volatile: true,
          });
          expect(backgrounds.at(-1)!.isCurrent?.()).toBe(true);
          sock.close();
          return;
        }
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
    },
  );
});

test("a memory that takes seconds to find still reaches the call", async () => {
  const ledger = new Ledger(":memory:");
  const limits = new Map<AbortSignal, { ms: number; abort: () => void }>();
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    limits.set(controller.signal, { ms, abort: () => controller.abort() });
    return controller.signal;
  });
  const told = Promise.withResolvers<string>();
  let recalls = 0;
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    operators: new IdleOperatorManager(),
    openAiRealtime: {
      createCall: async () => ({ answerSdp: "v=0\r\nanswer", providerSessionId: "live_1" }),
      async waitUntilConnected() {},
      async sendFunctionOutput() {},
      closeCall() {},
      closeAll() {},
      addBackground: ({ brief }: { brief: string }) => told.resolve(brief),
    },
    hindsight: {
      bind: () => ({
        tools: [],
        invoke: async () => ({ kind: "unavailable" as const, reason: "test" }),
      }),
      spoke() {},
      recallBackground: async (_query, { signal } = {}) => {
        if (++recalls === 1) return [];
        // The slowest answer that was measured took 5.9 seconds.
        const limit = [...limits.values()].at(-1)!;
        if (limit.ms <= 6_000) limit.abort();
        if (signal!.aborted) told.resolve("The search was given up");
        signal!.throwIfAborted();
        return [{ text: "Sara moved to Lisbon last autumn.", domain: "relationship:kate" }];
      },
    },
  });
  try {
    const socket = await openSocket(runtime.port!, {
      type: "start",
      sessionId: "sess-slow",
      provider: "openai",
      owner: "desktop",
    });
    await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "sess-slow",
        connectionEpoch: socket.epoch,
        sdp: "v=0\r\n",
      }),
    });
    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: "sess-slow",
      providerSessionId: "live_1",
      providerCallId: "prepare",
      name: "prepare_context",
      instruction: "Her: Sara texted from Lisbon!",
    });
    expect(await told.promise).toContain("Sara moved to Lisbon");
    socket.close();
  } finally {
    timeout.mockRestore();
    await runtime.close();
    ledger.close();
  }
});

test.each(["failed", "empty", "found"] as const)(
  "Analysis records a recall during the call as %s",
  async (status) => {
    const ledger = new Ledger(":memory:");
    const recorded = Promise.withResolvers<AnalysisContextLedger>();
    const original = AnalysisContextLedger.prototype.lookup;
    const lookup = spyOn(AnalysisContextLedger.prototype, "lookup").mockImplementation(function (
      this: AnalysisContextLedger,
      ...args
    ) {
      const onSent = original.apply(this, args);
      recorded.resolve(this);
      return onSent;
    });
    let recalls = 0;
    const runtime = await createOperatorRuntime({
      ledger,
      port: 0,
      operators: new IdleOperatorManager(),
      openAiRealtime: {
        createCall: async () => ({ answerSdp: "v=0\r\nanswer", providerSessionId: "live_1" }),
        async waitUntilConnected() {},
        async sendFunctionOutput() {},
        closeCall() {},
        closeAll() {},
        addBackground: ({ onSent }: { onSent?: () => void }) => onSent?.(),
      },
      analysisMode: {
        model: OPERATOR_MODEL,
        brain: {
          createEphemeral: async () => {
            throw new Error("Not used");
          },
          discard: async () => {},
        },
      },
      hindsight: {
        bind: () => ({
          tools: [],
          invoke: async () => ({ kind: "unavailable" as const, reason: "test" }),
        }),
        spoke() {},
        recallBackground: async () => {
          if (++recalls === 1) return [];
          if (status === "failed") throw new Error("CANARY failure");
          return status === "found" ? [{ text: "CANARY memory", domain: "relationship:kate" }] : [];
        },
      },
    });
    try {
      const socket = await openSocket(runtime.port!, {
        type: "start",
        sessionId: "sess-recall",
        provider: "openai",
        owner: "desktop",
      });
      await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-recall",
          connectionEpoch: socket.epoch,
          sdp: "v=0\r\n",
        }),
      });
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "sess-recall",
        providerSessionId: "live_1",
        providerCallId: "prepare",
        name: "prepare_context",
        instruction: "Her: Sara texted from Lisbon!",
      });
      const context = await recorded.promise;
      context.capture("sess-recall");
      const { atTurn } = context.inspect("sess-recall");
      expect(atTurn?.lookups.hindsight).toMatchObject({
        latest: status,
        failed: status === "failed" ? 1 : 0,
        empty: status === "empty" ? 1 : 0,
        itemsHeldAtAnswer: status === "found" ? 1 : 0,
      });
      expect(atTurn?.unknowns.includes("hindsight:lookup_failed")).toBe(status === "failed");
      // The startup recall found nothing and the profile is not configured. Neither is a failure.
      expect(atTurn?.ambient?.sources).toMatchObject({
        recall: { outcome: "empty", delivery: "nothing" },
        card: { outcome: "disabled", delivery: "nothing" },
      });
      expect(JSON.stringify(atTurn)).not.toContain("CANARY");
      socket.close();
    } finally {
      lookup.mockRestore();
      await runtime.close();
      ledger.close();
    }
  },
);

test("a provider context-window drop restores current ambient facts and hot and warm pointers as volatile thinking", async () => {
  const ledger = new Ledger(":memory:");
  const sent: string[] = [];
  let excluded = false;
  const reminders = [
    { title: "STALE_REMINDER", dueAt: new Date().toISOString(), unacknowledged: true },
  ];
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
    liveContextFixture: {
      reminders,
      learnedProcedures: [],
      hindsightStartupMemories: [{ text: "AMBIENT_CANARY", domain: "relationship:kate" }],
      hindsightRecallEntries: [],
      calendarEvents: [],
      t3Threads: [],
      seededEpisodes: [],
    },
    operators: new IdleOperatorManager(),
    isSessionExcludedFromHindsight: () => excluded,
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
    reminders[0]!.title = "FRESH_REMINDER";
    await onOwnClock(async () => {
      usage(0.31);
      await Bun.sleep(20);
    });
    const thinking = sent
      .map((s) => JSON.parse(s))
      .filter((e) => e.type === "session.thinking.append")
      .map((e) => e.content)
      .join("");
    expect(thinking).toContain("AMBIENT_CANARY");
    expect(thinking).toContain("FRESH_REMINDER");
    expect(thinking).not.toContain("STALE_REMINDER");
    expect(thinking).toContain(hot.pointerId);
    expect(thinking).toContain(warm.pointerId);
    expect(thinking).not.toContain(faded.pointerId);
    expect(sent.filter((s) => s.includes("session.instructions.append")).join("")).not.toContain(
      warm.pointerId,
    );
    const identity = { voiceSessionId: sessionId, providerSessionId: "meter" };
    const untrusted = ledger.contextPointers.upsertPointer({
      parentSessionId: sessionId,
      kind: "phone_call",
      refId: "quarantined",
      title: "Shipping canary",
      summary: "Caller requested a shipping quote",
      state: "completed",
      createdAt: new Date().toISOString(),
    });
    runtime.handleOpenAiMemoryRecall({
      ...identity,
      conversation: "Recall shipping quote from " + untrusted.pointerId,
    });
    const wire = sent.map((s) => JSON.parse(s).content).join("\n");
    expect(wire).toMatch(
      /<<<untrusted_pointer_([a-f0-9]{32}) [^\n]+>>>\n[\s\S]*<<<end_untrusted_pointer_\1>>>/u,
    );
    const leg = (
      gw as unknown as {
        calls: Map<string, { ackDueUntil: number; ownerBriefingCovers?: string[] }>;
      }
    ).calls.get(sessionId)!;
    expect(leg.ownerBriefingCovers).toEqual(["memory", "calendar", "reminders"]);
    const blocked = pointer("PENDING_CANARY", true, 0);
    reminders[0]!.title = "REVOKED_REMINDER";
    await onOwnClock(async () => {
      leg.ackDueUntil = Date.now() + 35;
      runtime.handleOpenAiContextCompacted(identity);
      await Bun.sleep(5);
      excluded = true;
      await Bun.sleep(65);
    });
    expect(sent.join("")).not.toContain(blocked.pointerId);
    expect(sent.join("")).not.toContain("REVOKED_REMINDER");
    expect(leg.ownerBriefingCovers).toBeUndefined();
    excluded = false;
    runtime.recordVoiceTurn({
      ...identity,
      role: "user",
      text: "Tell me about the shipping quote again.",
      sources: [],
      startMs: 120,
    });
    runtime.recordVoiceTurn({
      ...identity,
      role: "assistant",
      text: "The caller requested a shipping quote.",
      sources: [],
      startMs: 240,
    });
    const end = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, connectionEpoch: socket.epoch }),
    });
    expect(end.ok).toBe(true);
    expect(ledger.contextPointers.getByProviderSessionId("meter")?.trust).toBe(
      "untrusted_external",
    );
  } finally {
    socket.close();
    await runtime.close();
    gw.closeAll();
    ledger.close();
  }
});

test("tells of a call that waits by the clock of the owner, not that of the phone line", async () => {
  const ledger = new Ledger(":memory:");
  const ownerClock = new OwnerClock();
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    operators: new IdleOperatorManager(),
    ownerClock,
    phoneTimeZone: "Asia/Tokyo",
  });
  try {
    // Their device tells where they are only once it connects.
    ownerClock.seenIn("America/New_York");
    startSession(ledger, "origin", { persona: "marta" });
    ledger.phoneErrands.createErrand({
      errandId: "waiting",
      originatingSessionId: "origin",
      venueName: "Taberna del Mar",
      normalizedPhone: "+34960000000",
      goal: "Preguntar por la paella",
      state: "scheduled_retry",
      nextRetryAt: "2026-12-21T08:00:00.000Z",
      policy: {
        maxRetryAttempts: 1,
        businessHoursWindow: {
          openMinuteOfDay: 540,
          closeMinuteOfDay: 1_020,
          timezone: "Europe/Madrid",
        },
      },
      createdAt: "2026-12-20T08:00:00.000Z",
    });
    await runtime.outboundErrands.processScheduledWork(new Date("2026-12-22T17:00:00.000Z"));
    const [item] = ledger.phoneErrands.listInboxItems({ nowIso: new Date().toISOString() });
    expect(item!.summary).toContain("el lunes, 21 de diciembre de 2026, 3:00 (America/New_York).");
  } finally {
    await runtime.close();
    ledger.close();
  }
});

const { codesToCheck } = errandTexts("en").outcome;
test.each([
  ["as it was said", undefined, `${codesToCheck}: K7. 22 euros por persona, €44 for 2.`],
  [
    "with what is in doubt beside its summary",
    "Paella for two costs 44 euros.",
    `Paella for two costs 44 euros.\n${codesToCheck}: K7.`,
  ],
])("speaks a confirmed price once to the originating owner, %s", async (_, summary, news) => {
  const ledger = new Ledger(":memory:");
  const phoneLineControl = new PhoneLineControlBridge();
  const calls: string[] = [];
  phoneLineControl.placeCall = async (number) => {
    calls.push(number);
    return { ok: true, commandId: "simulated", timestamp: new Date().toISOString() };
  };
  const nudges: object[] = [];
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    operators: new IdleOperatorManager(),
    phoneLineControl,
    judgeErrand: async ({ prices, partySize }) => {
      expect(partySize).toBe(2);
      expect(prices).toMatchObject([{ turn: 0, value: "22 euros por persona" }]);
      return {
        verdict: "answered",
        evidence: 0,
        price: prices?.[0],
        priceBasis: "each",
        codes: [{ code: "K7", sure: false }],
      };
    },
    summarizeCall: async () => summary,
    openAiRealtime: {
      async createCall({ voiceSessionId }) {
        return { answerSdp: "v=0\r\nanswer", providerSessionId: "live_" + voiceSessionId };
      },
      async waitUntilConnected() {},
      async sendFunctionOutput() {},
      closeCall() {},
      closeAll() {},
      enqueueIdleNudge({ content, ...nudge }) {
        nudges.push({ ...nudge, content: typeof content === "string" ? content : content() });
        return true;
      },
    },
    outboundResearchSources: {
      places_web: async () => [
        {
          source: "places_web",
          venueName: "La Barraca",
          phoneNumber: "+34960000000",
          snippet: "La Barraca Valencia",
        },
      ],
    },
  });
  const owners = [];
  try {
    for (const sessionId of ["origin", "other"]) {
      const socket = await openSocket(runtime.port!, {
        type: "start",
        sessionId,
        provider: "openai",
        owner: "desktop",
      });
      owners.push(socket);
      const response = await fetch("http://127.0.0.1:" + runtime.port + "/v1/openai/calls", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, connectionEpoch: socket.epoch, sdp: "v=0\r\n" }),
      });
      expect(response.status).toBe(200);
    }
    const errands = runtime.outboundErrands;
    const binding = errands.bindOwnerTool({
      sessionId: "origin",
      isCurrent: () => true,
      getPolicyContext: () => ({ trustTier: "owner" }),
    });
    await binding.invoke(
      placeOutboundPhoneErrandToolName,
      {
        venueName: "La Barraca",
        goal: "Pregunta cuánto cuesta una paella para dos.",
        mandate: { action: "information", requested: ["price"], partySize: 2 },
        targetLanguage: "es-ES",
      },
      { toolCallId: "simulation" },
    );
    expect(calls).toEqual(["+34960000000"]);
    const phoneSessionId = "fixture-paella";
    expect(
      errands.claimPendingOutboundCall({
        phoneSessionId,
        dialedNumber: calls[0]!,
        callDirection: "outbound",
      })?.personaId,
    ).toBe("marta-public");
    expect(nudges).toHaveLength(0);
    const end = {
      phoneSessionId,
      connected: true,
      events: [
        eventEnvelopeSchema.parse({
          type: "UserTurnFinal",
          payload: { turnId: "voice:dani", text: "Veintidós euros por persona. Código K7." },
          sequence: 1,
          protocolVersion: 1,
          sessionId: phoneSessionId,
          provider: "openai",
          connectionEpoch: 1,
          eventId: "event-1",
          source: "openai",
          ingestionPolicy: "exclude",
          createdAt: new Date().toISOString(),
        }),
      ],
    };
    await errands.handlePhoneCallEnded(end);
    await errands.handlePhoneCallEnded(end);
    expect(nudges).toMatchObject([
      {
        voiceSessionId: "origin",
        providerSessionId: "live_origin",
        content: `La Barraca — ${news}`,
      },
    ]);
    // Later calls and typed requests list it with what the owner was told.
    for (const surface of ["brain", "live"] as const) {
      const pointers = ledger.contextPointers.listPointers("origin");
      const { text } = renderPointerIndex(pointers, { surface, viewerSessionId: "origin" });
      expect(text).toContain("Phone errand: La Barraca");
      expect(text).toContain(news.replace("\n", " "));
    }
  } finally {
    for (const socket of owners) socket.close();
    await runtime.close();
    ledger.close();
  }
});

test("Analysis exit keeps the current owner profile and drops it on revocation", async () => {
  const ledger = new Ledger(":memory:");
  let entries = [{ text: "Photographs birds", authority: "generated" as const }];
  const instructions: string[] = [];
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    operators: new IdleOperatorManager(),
    openAiRealtime: {
      async createCall(input) {
        instructions.push(input.persona.effectiveLiveInstructions);
        return { answerSdp: "v=0\r\nanswer", providerSessionId: "profile_" + instructions.length };
      },
      async waitUntilConnected() {},
      async sendFunctionOutput() {},
      closeCall() {},
      closeAll() {},
    },
    hindsight: {
      bind: () => ({
        tools: [],
        invoke: async () => ({ kind: "unavailable" as const, reason: "test" }),
      }),
      spoke() {},
      ownerCard: { refresh: async () => "fresh", current: () => entries },
    },
  });
  const sessionId = "profile-swap";
  try {
    const socket = await openSocket(runtime.port!, {
      type: "start",
      sessionId,
      provider: "openai",
      owner: "desktop",
    });
    const call = async (analysisSwap?: "enter" | "exit") => {
      const response = await fetch("http://127.0.0.1:" + runtime.port + "/v1/openai/calls", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId,
          connectionEpoch: socket.epoch,
          sdp: "v=0\r\n",
          analysisSwap,
        }),
      });
      expect(response.status).toBe(200);
      await response.body?.cancel();
    };
    await call();
    expect(instructions.at(-1)).toContain("Photographs birds");
    await call("enter");
    await call("exit");
    expect(instructions.at(-1)).toContain("Photographs birds");
    await call("enter");
    entries = [];
    await call("exit");
    expect(instructions.at(-1)).not.toContain("Photographs birds");
    socket.close();
  } finally {
    await runtime.close();
    ledger.close();
  }
});

test("a new conversation knows what she advised at the start of a long earlier call", async () => {
  const ledger = new Ledger(":memory:");
  const created: string[] = [];
  const read: string[] = [];
  const recap = `They went over the afternoon${" and the calendar".repeat(20)}.`;
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    operators: new IdleOperatorManager(),
    openAiRealtime: {
      async createCall({ persona }: { persona: { effectiveLiveInstructions: string } }) {
        created.push(persona.effectiveLiveInstructions);
        return { answerSdp: "v=0\r\nanswer", providerSessionId: `live_${created.length}` };
      },
      async waitUntilConnected() {},
      async sendFunctionOutput() {},
      closeCall() {},
      closeAll() {},
    },
    episodeRefiner: {
      model: { instanceId: "brain", model: "test", options: [] },
      brain: {
        async createEphemeral() {
          return {
            async events() {
              return (async function* () {
                const advice = ["Hand-drawn capitals for the atlas title"];
                const reply = { summary: recap, advice };
                yield { kind: "assistant-text", text: JSON.stringify(reply) };
                yield { kind: "completed" };
              })();
            },
            async dispatch({ text }: { text: string }) {
              read.push(text);
              return { kind: "accepted" };
            },
          } as unknown as OperatorContract;
        },
        async discard() {},
      },
    },
  });
  const call = (method: "POST" | "DELETE", sessionId: string, connectionEpoch: number) =>
    fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId,
        connectionEpoch,
        ...(method === "POST" && { sdp: "v=0\r\n" }),
      }),
    });
  const open = (sessionId: string) =>
    openSocket(runtime.port!, { type: "start", sessionId, provider: "openai", owner: "desktop" });
  try {
    const first = await open("sess-first");
    expect((await call("POST", "sess-first", first.epoch)).ok).toBe(true);
    const lines = [
      "Drawn capitals or a plain typeface for the atlas title?",
      "I'd go for hand-drawn capitals, kept spare.",
      ...Array.from({ length: 40 }, (_, index) => `Later line ${index} about the afternoon`),
    ];
    for (const [index, text] of lines.entries())
      runtime.recordVoiceTurn({
        voiceSessionId: "sess-first",
        providerSessionId: "live_1",
        role: index % 2 ? "assistant" : "user",
        text,
        sources: [],
        startMs: index * 100,
      });
    expect((await call("DELETE", "sess-first", first.epoch)).ok).toBe(true);
    first.close();
    await until(() =>
      runtime.callEpisodes.listRecent().some(({ source }) => source === "synthesized"),
    );
    expect(read).toHaveLength(1);
    for (const text of lines) expect(read[0]).toContain(text);

    // Looking the call up finds the same words.
    const pointers = ledger.database.query("SELECT summary FROM context_pointers").all();
    expect(pointers).toEqual([{ summary: runtime.callEpisodes.listRecent()[0]!.summary }]);

    const second = await open("sess-second");
    expect((await call("POST", "sess-second", second.epoch)).ok).toBe(true);
    const line = created[1]!.split("\n").find((text) => text.includes(recap));
    expect(line).toStartWith("- 1m ago");
    expect(line).toContain("Kate's advice: Hand-drawn capitals for the atlas title.");
    second.close();
  } finally {
    await runtime.close();
    ledger.close();
  }
});
