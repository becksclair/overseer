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
import { SessionFlightRecorder } from "./analysis-flight-recorder.ts";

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
  test("enters, auto-selects latest turn, synchronizes user and assistant selections, resets assistant source on refresh, and fences epochs/owners", async () => {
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

    // Assistant selection sets selectionSource to "assistant" and defaults view to inspector.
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

    // Routine telemetry refresh resets sticky "assistant" source to "auto" (S8).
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
    expect(refreshed?.selectionSource).toBe("auto");
  });

  test("generation fencing prevents exit during enter() or select() from resurrecting RAM state or emitting late active snapshots (S3)", async () => {
    const listGate = Promise.withResolvers<AnalysisTurnSummary[]>();
    const liveGate = Promise.withResolvers<ReturnType<typeof emptyAnalysisCompanionLiveSnapshot>>();
    let useLiveGate = false;

    const manager = new AnalysisCompanionStateManager({
      providers: {
        listTurns: () => listGate.promise,
        getLive: () => (useLiveGate ? liveGate.promise : emptyAnalysisCompanionLiveSnapshot()),
        getTurn: () => sampleTurn,
        getContextAtTurn: () => sampleContext,
      },
    });

    // Race 1: Immediate exit while enter() is awaiting listTurns.
    const pendingEnter = manager.enter("sess-race", {
      connectionEpoch: 1,
      analysisEpoch: 1,
      isOwner: true,
    });
    // Entry was reserved synchronously so exit() can immediately tear it down and emit active=false.
    expect(manager.isActive("sess-race")).toBe(true);
    const teardown1 = manager.exit("sess-race");
    expect(teardown1?.active).toBe(false);
    expect(manager.isActive("sess-race")).toBe(false);

    listGate.resolve([sampleSummary]);
    const lateEnterMsg = await pendingEnter;
    expect(lateEnterMsg).toBeNull();
    expect(manager.isActive("sess-race")).toBe(false);
    expect(manager.getSelection("sess-race")).toBeUndefined();

    // Race 2: Exit while selectFromClient() is awaiting getLive inside #buildMessage.
    const manager2 = new AnalysisCompanionStateManager({
      providers: {
        listTurns: () => [sampleSummary],
        getLive: () => (useLiveGate ? liveGate.promise : emptyAnalysisCompanionLiveSnapshot()),
        getTurn: () => sampleTurn,
        getContextAtTurn: () => sampleContext,
      },
    });
    const entered = await manager2.enter("sess-race-2", {
      connectionEpoch: 2,
      analysisEpoch: 1,
      isOwner: true,
    });
    expect(entered?.active).toBe(true);

    useLiveGate = true;
    const pendingSelect = manager2.selectFromClient("sess-race-2", {
      connectionEpoch: 2,
      analysisEpoch: 1,
      turnId: "turn-1",
      view: "inspector",
      isOwner: true,
    });
    await Promise.resolve();
    const teardown2 = manager2.exit("sess-race-2");
    expect(teardown2?.active).toBe(false);

    liveGate.resolve(emptyAnalysisCompanionLiveSnapshot());
    const lateSelect = await pendingSelect;
    expect(lateSelect).toMatchObject({ ok: false, code: "INACTIVE" });
    expect(manager2.isActive("sess-race-2")).toBe(false);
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

  test("flight-recorder adapter consumes real SessionFlightRecorder events (type + fields) and keeps live telemetry out of historical context (S2, S9)", async () => {
    let clock = 1_760_000_000_000;
    const recorder = new SessionFlightRecorder({ now: () => clock });
    try {
      recorder.record("turn", {
        session: "sess-real-fr",
        role: "user",
        text: "Click the submit button",
      });
      clock += 100;
      recorder.record("route.selected", {
        session: "sess-real-fr",
        route: "delegation",
      });
      clock += 150;
      recorder.record("judge", {
        session: "sess-real-fr",
        questions: ["register"],
        answer: { answers: [{ choice: "focused", confidence: 0.85 }] },
      });
      clock += 100;
      recorder.record("tool.start", {
        session: "sess-real-fr",
        name: "desktop_observe",
      });
      clock += 50;
      recorder.record("tool", {
        session: "sess-real-fr",
        name: "desktop_observe",
        outcome: "action",
        durationMs: 50,
      });
      clock += 50;
      recorder.record("desktop.click", {
        session: "sess-real-fr",
        name: "desktop_click",
        outcome: "denied",
        code: "READ_ONLY",
        reason: "Desktop access is read-only",
        durationMs: 4,
      });
      clock += 50;
      recorder.record("turn", {
        session: "sess-real-fr",
        role: "assistant",
        text: "Desktop access is currently read-only.",
      });

      const providers = createFlightRecorderCompanionProviders({
        getSessionState: () => ({
          sessionId: "sess-real-fr",
          analysisMode: true,
          standby: false,
          register: "focused",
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
          recentCompaction: { beforeRatio: 0.82, afterRatio: 0.35 },
          latestFrame: { timestampMs: clock - 450, ageMs: 450, width: 640, height: 480 },
        }),
        flightRecorder: recorder,
        now: () => clock,
        timeZone: "UTC",
      });

      // Live view gets current camera + frame age + bound tool count.
      const live = await providers.getLive("sess-real-fr");
      expect(live.register).toBe("focused");
      expect(live.boundToolCount).toBe(3);
      expect(live.activeTaskCount).toBe(1);
      expect(live.videoSource).toBe("camera");
      expect(live.latestFrameAgeMs).toBe(450);

      // Timeline parses real SessionFlightRecorder events (not empty []).
      const timeline = await providers.listTurns("sess-real-fr");
      expect(timeline).toHaveLength(1);
      expect(timeline[0]?.heardExcerpt).toBe("Click the submit button");
      expect(timeline[0]?.route).toBe("delegation");
      expect(timeline[0]?.decisionConfidence).toBe(0.85);
      expect(timeline[0]?.toolCount).toBe(2); // tool.start skipped; desktop_observe + desktop_click counted
      expect(timeline[0]?.hasDeniedTool).toBe(true);

      const turnId = timeline[0]!.turnId;
      const turn = await providers.getTurn("sess-real-fr", turnId);
      expect(turn?.responseExcerpt).toBe("Desktop access is currently read-only.");
      expect(turn?.decisions[0]).toMatchObject({
        kind: "register",
        chosen: "focused",
        confidence: 0.85,
      });
      expect(turn?.toolExecutions.map((t) => [t.toolName, t.gateStatus])).toEqual([
        ["desktop_observe", "allowed"],
        ["desktop_click", "denied"],
      ]);

      // S9: Historical context must NOT stamp current live camera or recent compaction onto turns.
      const ctx = await providers.getContextAtTurn("sess-real-fr", turnId);
      expect(ctx?.visual).toBeNull();
      expect(ctx?.compactionBeforeTurn).toBeNull();
      expect(ctx?.memory).toBeNull();
      expect(ctx?.grounding).toBe("unknown");
      expect(ctx?.omissions?.map((o) => o.field)).toEqual(
        expect.arrayContaining([
          "inspectedContext.memory",
          "inspectedContext.visual",
          "inspectedContext.compactionBeforeTurn",
          "inspectedContext.instructionCategories",
        ]),
      );
    } finally {
      recorder.close();
    }
  });

  test("correlates production provider-openai turn.start, turn.verdict, turn.routed, turn, and ignores assistant turn.start into a single turn record (S2)", async () => {
    let clock = 1_760_000_000_000;
    const startMs = clock;
    const recorder = new SessionFlightRecorder({ now: () => clock });
    try {
      // Exact production sequence emitted by packages/provider-openai/src/index.ts for one utterance:
      recorder.record("turn.start", {
        session: "sess-prod-seq",
        role: "user",
        startMs,
      });
      clock += 240;
      recorder.record("turn.verdict", {
        session: "sess-prod-seq",
        startMs,
        text: "Open Safari and check Vesper",
        intent: "delegate",
        choice: "delegate",
        confidence: 0.89,
        probabilities: { delegate: 0.89, direct: 0.11 },
        latencyMs: 92,
      });
      clock += 180;
      recorder.record("turn.routed", {
        session: "sess-prod-seq",
        startMs,
        text: "Open Safari and check Vesper",
        acted: true,
        handedOff: true,
      });
      clock += 200;
      recorder.record("turn", {
        session: "sess-prod-seq",
        role: "user",
        text: "Open Safari and check Vesper",
        startMs,
        endMs: clock,
        handedOff: true,
      });
      clock += 80;
      // Assistant turn.start + assistant turn must NOT spawn a phantom user timeline entry!
      recorder.record("turn.start", {
        session: "sess-prod-seq",
        role: "assistant",
        startMs: clock,
      });
      clock += 120;
      recorder.record("tool", {
        session: "sess-prod-seq",
        name: "desktop_observe",
        outcome: "action",
        durationMs: 45,
      });
      clock += 100;
      recorder.record("turn", {
        session: "sess-prod-seq",
        role: "assistant",
        text: "Checking Vesper in Safari now.",
        startMs: clock - 220,
        endMs: clock,
      });

      const providers = createFlightRecorderCompanionProviders({
        getSessionState: () => ({
          sessionId: "sess-prod-seq",
          analysisMode: true,
          standby: false,
          desktopAccess: { mode: "read", expired: false, held: false },
          camera: { active: false },
          tasks: {},
          availableReplayTools: [],
        }),
        flightRecorder: recorder,
        now: () => clock,
        timeZone: "UTC",
      });

      const timeline = await providers.listTurns("sess-prod-seq");
      expect(timeline).toHaveLength(1);
      expect(timeline[0]).toMatchObject({
        turnId: `turn-${startMs}`,
        turnSeq: 1,
        heardExcerpt: "Open Safari and check Vesper",
        route: "delegation",
        status: "completed",
        decisionConfidence: 0.89,
        durationMs: 620,
        toolCount: 1,
      });

      const inspected = await providers.getTurn("sess-prod-seq", `turn-${startMs}`);
      expect(inspected?.heardTranscript).toBe("Open Safari and check Vesper");
      expect(inspected?.responseExcerpt).toBe("Checking Vesper in Safari now.");
      expect(inspected?.decisions).toHaveLength(1);
      expect(inspected?.decisions[0]).toMatchObject({
        kind: "turn_verdict",
        chosen: "delegate",
        confidence: 0.89,
      });
      expect(inspected?.decisions[0]?.alternatives).toEqual([
        { choice: "delegate", probability: 0.89, selected: true },
        { choice: "direct", probability: 0.11, selected: false },
      ]);
      expect(inspected?.toolExecutions).toHaveLength(1);
      expect(inspected?.toolExecutions[0]?.toolName).toBe("desktop_observe");
    } finally {
      recorder.close();
    }
  });
});
