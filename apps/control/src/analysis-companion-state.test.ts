import { describe, expect, test } from "bun:test";
import {
  emptyAnalysisCompanionLiveSnapshot,
  type AnalysisContextAtTurnRecord,
  type AnalysisTurnRecord,
  type AnalysisTurnSummary,
} from "@overseer/protocol";
import {
  AnalysisCompanionStateManager,
  createFlightRecorderCompanionProviders,
} from "./analysis-companion-state.ts";

const sampleSummary: AnalysisTurnSummary = {
  turnId: "turn-1",
  turnSeq: 1,
  localTime: "7:05 PM",
  heardExcerpt: "Open Safari and check the build",
  route: "delegation",
  status: "completed",
  decisionConfidence: 0.92,
  decisionProvenance: "observed",
  durationMs: 910,
  toolCount: 1,
  hasDeniedTool: false,
};

const sampleTurn: AnalysisTurnRecord = {
  turnId: "turn-1",
  turnSeq: 1,
  localTime: "7:05 PM",
  heardTranscript: "Open Safari and check the build",
  route: "delegation",
  status: "completed",
  durationMs: 910,
  decisions: [
    {
      kind: "route",
      chosen: "delegate_operator",
      confidence: 0.92,
      threshold: 0.75,
      alternatives: [
        { choice: "delegate_operator", probability: 0.92, selected: true },
        { choice: "direct_reply", probability: 0.08, selected: false },
      ],
      provenance: "observed",
    },
  ],
  toolExecutions: [
    {
      toolName: "desktop_observe",
      gateStatus: "allowed",
      durationMs: 120,
      summary: "Captured Safari window tree",
      provenance: "observed",
    },
  ],
  provenance: "observed",
};

const sampleContext: AnalysisContextAtTurnRecord = {
  turnId: "turn-1",
  memory: {
    hitCount: 2,
    injectedCount: 1,
    refs: [{ refId: "mem-1", source: "hindsight", score: 0.87, injected: true }],
    provenance: "observed",
  },
  visual: {
    source: "screen",
    active: true,
    frameAgeMs: 420,
    stale: false,
    provenance: "observed",
  },
  instructionCategories: ["persona", "desktop_policy"],
  compactionBeforeTurn: false,
  taskTimings: [],
  grounding: "grounded",
  provenance: "observed",
};

describe("AnalysisCompanionStateManager", () => {
  test("enters, auto-selects latest turn, synchronizes user and assistant selections, and fences epochs and owners", async () => {
    const manager = new AnalysisCompanionStateManager({
      providers: {
        getLive: () => ({
          ...emptyAnalysisCompanionLiveSnapshot(),
          register: "focused",
          desktopAccessMode: "read",
          boundToolCount: 12,
        }),
        listTurns: () => [
          sampleSummary,
          { ...sampleSummary, turnId: "turn-2", turnSeq: 2, heardExcerpt: "Why did that fail?" },
        ],
        getTurn: (_sid, turnId) =>
          turnId === "turn-1"
            ? sampleTurn
            : turnId === "turn-2"
              ? {
                  ...sampleTurn,
                  turnId: "turn-2",
                  turnSeq: 2,
                  heardTranscript: "Why did that fail?",
                }
              : null,
        getContextAtTurn: (_sid, turnId) => ({ ...sampleContext, turnId }),
      },
    });

    // Non-owner cannot enter.
    expect(
      await manager.enter("sess-1", { connectionEpoch: 1, analysisEpoch: 1, isOwner: false }),
    ).toBeNull();
    expect(manager.isActive("sess-1")).toBe(false);

    // Owner enters: auto-selects latest turn ("turn-2").
    const entered = await manager.enter("sess-1", {
      connectionEpoch: 2,
      analysisEpoch: 3,
      isOwner: true,
    });
    expect(entered).not.toBeNull();
    expect(entered?.active).toBe(true);
    expect(entered?.selectedTurnId).toBe("turn-2");
    expect(entered?.selectionSource).toBe("auto");
    expect(entered?.revision).toBe(1);
    expect(manager.getSelection("sess-1")?.selectedTurnId).toBe("turn-2");

    // Non-owner selection is rejected.
    const nonOwner = await manager.selectFromClient("sess-1", {
      connectionEpoch: 2,
      analysisEpoch: 3,
      turnId: "turn-1",
      view: "inspector",
      isOwner: false,
    });
    expect(nonOwner).toMatchObject({ ok: false, code: "NOT_OWNER" });

    // Stale connection epoch is rejected.
    const staleConn = await manager.selectFromClient("sess-1", {
      connectionEpoch: 1,
      analysisEpoch: 3,
      turnId: "turn-1",
      isOwner: true,
    });
    expect(staleConn).toMatchObject({ ok: false, code: "STALE_CONNECTION_EPOCH" });

    // Stale analysis epoch is rejected.
    const staleAnalysis = await manager.selectFromClient("sess-1", {
      connectionEpoch: 2,
      analysisEpoch: 2,
      turnId: "turn-1",
      isOwner: true,
    });
    expect(staleAnalysis).toMatchObject({ ok: false, code: "STALE_ANALYSIS_EPOCH" });

    // Unknown turn ID is rejected.
    const missingTurn = await manager.selectFromClient("sess-1", {
      connectionEpoch: 2,
      analysisEpoch: 3,
      turnId: "turn-999",
      isOwner: true,
    });
    expect(missingTurn).toMatchObject({ ok: false, code: "TURN_NOT_FOUND" });

    // Valid client selection updates state and increments revision.
    const userSelected = await manager.selectFromClient("sess-1", {
      connectionEpoch: 2,
      analysisEpoch: 3,
      turnId: "turn-1",
      view: "inspector",
      isOwner: true,
    });
    expect(userSelected.ok).toBe(true);
    if (userSelected.ok) {
      expect(userSelected.message.selectedTurnId).toBe("turn-1");
      expect(userSelected.message.selectedView).toBe("inspector");
      expect(userSelected.message.selectionSource).toBe("user");
      expect(userSelected.message.revision).toBe(2);
      expect(userSelected.message.inspectedTurn?.turnId).toBe("turn-1");
    }

    // Assistant selection overrides selectionSource to "assistant" and defaults view to inspector.
    const assistantSelected = await manager.selectFromAssistant("sess-1", {
      turnId: "turn-2",
    });
    expect(assistantSelected.ok).toBe(true);
    if (assistantSelected.ok) {
      expect(assistantSelected.message.selectedTurnId).toBe("turn-2");
      expect(assistantSelected.message.selectedView).toBe("inspector");
      expect(assistantSelected.message.selectionSource).toBe("assistant");
      expect(assistantSelected.message.revision).toBe(3);
    }

    // Recording self-query timing attaches to live snapshot on refresh.
    expect(
      manager.recordQueryTiming("sess-1", {
        querySeq: 1,
        totalMs: 420,
        stages: [
          { stage: "snapshot", durationMs: 20 },
          { stage: "brain", durationMs: 400 },
        ],
      }),
    ).toBe(true);
    const refreshed = await manager.refresh("sess-1");
    expect(refreshed?.live.latestQueryTiming?.totalMs).toBe(420);
    expect(refreshed?.revision).toBe(4);
  });

  test("teardown clears RAM state immediately and emits active=false with empty payload", async () => {
    const manager = new AnalysisCompanionStateManager({
      providers: {
        listTurns: () => [sampleSummary],
        getTurn: () => sampleTurn,
        getContextAtTurn: () => sampleContext,
      },
    });
    await manager.enter("sess-teardown", { connectionEpoch: 5, analysisEpoch: 2 });
    expect(manager.isActive("sess-teardown")).toBe(true);

    // Mismatched expectedConnectionEpoch must not tear down a newer connection.
    expect(manager.exit("sess-teardown", { expectedConnectionEpoch: 4 })).toBeNull();
    expect(manager.isActive("sess-teardown")).toBe(true);

    // Matching teardown clears state and returns empty active=false message.
    const teardown = manager.exit("sess-teardown", { expectedConnectionEpoch: 5 });
    expect(teardown).not.toBeNull();
    expect(teardown?.active).toBe(false);
    expect(teardown?.selectedTurnId).toBeNull();
    expect(teardown?.timeline).toEqual([]);
    expect(teardown?.inspectedTurn).toBeNull();
    expect(teardown?.inspectedContext).toBeNull();
    expect(manager.isActive("sess-teardown")).toBe(false);
    expect(manager.getSelection("sess-teardown")).toBeUndefined();

    // Subsequent select requests fail as INACTIVE.
    const afterExit = await manager.selectFromClient("sess-teardown", {
      connectionEpoch: 5,
      analysisEpoch: 2,
      turnId: "turn-1",
      isOwner: true,
    });
    expect(afterExit).toMatchObject({ ok: false, code: "INACTIVE" });
  });

  test("scrubs secrets from companion payloads before returning", async () => {
    const secret = "sk-live-super-secret-token-999999";
    const manager = new AnalysisCompanionStateManager({
      getSecrets: () => [secret],
      providers: {
        listTurns: () => [
          {
            ...sampleSummary,
            heardExcerpt: `Using token ${secret} now`,
          },
        ],
        getTurn: () => ({
          ...sampleTurn,
          heardTranscript: `Using token ${secret} now`,
        }),
        getContextAtTurn: () => sampleContext,
      },
    });

    const msg = await manager.enter("sess-scrub", { connectionEpoch: 1, analysisEpoch: 1 });
    expect(msg).not.toBeNull();
    expect(JSON.stringify(msg)).not.toContain(secret);
  });

  test("flight-recorder adapter builds grounded baseline turns and marks unavailable fields explicitly", async () => {
    const providers = createFlightRecorderCompanionProviders({
      getSessionState: () => ({
        sessionId: "sess-fr",
        analysisMode: true,
        standby: false,
        register: "casual",
        liveContextUsageRatio: 0.35,
        desktopAccess: { mode: "read", expired: false, held: false },
        camera: { active: true },
        tasks: { active: { taskId: "task-1", state: "active" }, waiting: null },
        availableReplayTools: ["desktop_observe"],
        boundSessionTools: ["desktop_observe", "desktop_click", "end_voice_call"],
        callCost: {
          totalCostUsd: 0.12,
          voiceCostUsd: 0.08,
          llmCostUsd: 0.04,
          voiceActiveSeconds: 95,
          voicePausedSeconds: 0,
          totalTokens: 1200,
          cachedInputTokens: 300,
          subscriptionTokens: 0,
          callCostFormatted: "12 cents",
          callDurationFormatted: "1 minute and 35 seconds",
        },
      }),
      inspectLiveVideo: () => ({
        activeSource: "camera",
        cameraActive: true,
        latestFrame: { timestampMs: 1_760_000_000_000, ageMs: 450, width: 640, height: 480 },
      }),
      flightRecorder: {
        query: () => ({
          events: [
            {
              seq: 1,
              timestampMs: 1_760_000_000_000,
              category: "gateway",
              event: "user_turn_final",
              data: { turnId: "t-10", transcript: "Click the submit button", route: "delegation" },
            },
            {
              seq: 2,
              timestampMs: 1_760_000_000_200,
              category: "judge",
              event: "route_judge",
              data: { choice: "delegate_operator", confidence: 0.85, threshold: 0.7 },
              summary: "Routed to operator",
            },
            {
              seq: 3,
              timestampMs: 1_760_000_000_500,
              category: "desktop",
              event: "desktop_click_denied",
              data: {
                toolName: "desktop_click",
                outcome: "denied",
                code: "READ_ONLY",
                durationMs: 5,
              },
              summary: "Blocked by read-only mode",
            },
          ],
        }),
      },
      now: () => 1_760_000_001_000,
      timeZone: "UTC",
    });

    const live = await providers.getLive("sess-fr");
    expect(live.register).toBe("casual");
    expect(live.boundToolCount).toBe(3);
    expect(live.activeTaskCount).toBe(1);
    expect(live.latestFrameAgeMs).toBe(450);

    const timeline = await providers.listTurns("sess-fr");
    expect(timeline).toHaveLength(1);
    expect(timeline[0]?.turnId).toBe("t-10");
    expect(timeline[0]?.hasDeniedTool).toBe(true);

    const turn = await providers.getTurn("sess-fr", "t-10");
    expect(turn?.decisions[0]?.chosen).toBe("delegate_operator");
    expect(turn?.toolExecutions[0]?.gateStatus).toBe("denied");
    expect(turn?.omissions?.[0]?.reason).toBe("unavailable");

    const ctx = await providers.getContextAtTurn("sess-fr", "t-10");
    expect(ctx?.visual?.source).toBe("camera");
    expect(ctx?.omissions?.some((o) => o.field === "inspectedContext.memory")).toBe(true);
  });
});
