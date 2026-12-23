import { describe, expect, test } from "bun:test";
import {
  analysisContextAtTurnRecordSchema,
  analysisSelectResultControlMessageSchema,
  emptyAnalysisCompanionLiveSnapshot,
  type AnalysisContextAtTurnRecord,
  type AnalysisTurnRecord,
  type AnalysisTurnSummary,
} from "@overseer/protocol";
import {
  AnalysisCompanionStateManager,
  createLedgerCompanionProviders,
} from "./analysis-companion-state.ts";
import { AnalysisContextLedger } from "./analysis-context-ledger.ts";
import { briefingSources } from "./live-context-briefing.ts";
import { AnalysisTurnLedger } from "./analysis-turn-ledger.ts";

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
  test("publishes simulations only for their original turn and rejects publishers retained across teardown", async () => {
    const manager = new AnalysisCompanionStateManager({
      providers: {
        listTurns: () => [sampleSummary, { ...sampleSummary, turnId: "other" }],
        getTurn: (_, turnId) => ({ ...sampleTurn, turnId }),
      },
    });
    const scope = { connectionEpoch: 1, analysisEpoch: 2 };
    await manager.enter("s", scope);
    const publish = manager.simulationPublisher("s", 1, 2);
    const sim = {
      simId: "latest",
      kind: "simulate_policy" as const,
      turnId: "turn-1",
      decisionId: "d",
      label: "Test",
      originalChoice: "delegate",
      simulatedChoice: "unsure",
      threshold: 0.95,
      gatePassed: false,
      provenance: "simulated" as const,
      method: "recorded_score" as const,
      summary: "Below threshold.",
    };
    expect(manager.simulationPublisher("s", 2, 2)(sim)).toBeFalse();
    expect(manager.simulationPublisher("s", 1, 1)(sim)).toBeFalse();
    for (let i = 0; i < 25; i++) expect(publish({ ...sim, simId: String(i) })).toBeTrue();
    expect((await manager.refresh("s"))?.simulations).toEqual([]);
    const selected = await manager.selectFromClient("s", {
      ...scope,
      turnId: "turn-1",
      isOwner: true,
    });
    if (!selected.ok) throw new Error(selected.reason);
    expect(selected.message.simulations).toHaveLength(24);
    expect(selected.message.simulations?.[0]?.simId).toBe("24");
    expect(selected.message.omissions).toContainEqual({
      field: "session simulations",
      reason: "evicted",
      omittedCount: 1,
    });
    manager.exit("s");
    await manager.enter("s", scope);
    expect(publish(sim)).toBeFalse();
  });
  test("only one action can claim an observed decision from the current owning snapshot", async () => {
    let present = true;
    const manager = new AnalysisCompanionStateManager({
      providers: {
        listTurns: () => [sampleSummary],
        getTurn: () =>
          present
            ? { ...sampleTurn, decisions: [{ ...sampleTurn.decisions[0]!, decisionId: "d" }] }
            : null,
      },
    });
    const enter = () => manager.enter("s", { analysisEpoch: 1, connectionEpoch: 3 });
    await enter();
    const request = {
      type: "analysis-mode.action" as const,
      requestId: "req",
      sessionId: "s",
      connectionEpoch: 3,
      analysisEpoch: 1,
      turnId: sampleTurn.turnId,
      revision: 1,
      action: { kind: "simulate_policy" as const, decisionId: "d", threshold: 0.8 },
    };
    const seen: string[] = [];
    const run = () => {
      seen.push("accepted");
      return { ok: true as const };
    };
    for (const patch of [
      { sessionId: "other" },
      { connectionEpoch: 4 },
      { analysisEpoch: 2 },
      { revision: 2 },
      { turnId: "other" },
      { action: { ...request.action, decisionId: "missing" } },
    ]) {
      expect((await manager.runAction({ ...request, ...patch }, run)).ok).toBeFalse();
    }
    present = false;
    expect((await manager.runAction(request, run)).ok).toBeFalse();
    present = true;
    expect(seen).toEqual([]);
    const results = await Promise.all([
      manager.runAction(request, run),
      manager.runAction(request, run),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(seen).toEqual(["accepted"]);
    expect((await manager.runAction(request, run)).ok).toBeFalse();
    await manager.refresh("s");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const pending = manager.runAction({ ...request, revision: 2 }, async (isCurrent) => {
      started.resolve();
      await finish.promise;
      if (isCurrent()) return run();
      return { ok: false, reason: "stale" };
    });
    await started.promise;
    manager.exit("s");
    await enter();
    finish.resolve();
    expect((await pending).ok).toBeFalse();
    expect(seen).toEqual(["accepted"]);
  });
  test("enters, auto-selects latest turn, synchronizes user and assistant selections, resets assistant source on refresh, and fences epochs/owners", async () => {
    const manager = new AnalysisCompanionStateManager({
      providers: {
        getLive: () => ({
          ...emptyAnalysisCompanionLiveSnapshot(),
          register: "focused",
          desktopAccessMode: "read",
          boundToolCount: 12,
          latestQueryTiming: {
            querySeq: 1,
            totalMs: 420,
            stages: [
              { stage: "snapshot", durationMs: 20 },
              { stage: "brain", durationMs: 400 },
            ],
          },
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

    expect(
      await manager.enter("sess-1", { connectionEpoch: 1, analysisEpoch: 1, isOwner: false }),
    ).toBeNull();
    expect(manager.isActive("sess-1")).toBe(false);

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

    const nonOwner = await manager.selectFromClient("sess-1", {
      connectionEpoch: 2,
      analysisEpoch: 3,
      turnId: "turn-1",
      view: "inspector",
      isOwner: false,
    });
    expect(nonOwner).toMatchObject({ ok: false, code: "NOT_OWNER" });

    const staleConn = await manager.selectFromClient("sess-1", {
      connectionEpoch: 1,
      analysisEpoch: 3,
      turnId: "turn-1",
      isOwner: true,
    });
    expect(staleConn).toMatchObject({ ok: false, code: "STALE_CONNECTION_EPOCH" });

    const staleAnalysis = await manager.selectFromClient("sess-1", {
      connectionEpoch: 2,
      analysisEpoch: 2,
      turnId: "turn-1",
      isOwner: true,
    });
    expect(staleAnalysis).toMatchObject({ ok: false, code: "STALE_ANALYSIS_EPOCH" });

    const missingTurn = await manager.selectFromClient("sess-1", {
      connectionEpoch: 2,
      analysisEpoch: 3,
      turnId: `turn:${"x".repeat(512)}:999`,
      isOwner: true,
    });
    expect(missingTurn).toMatchObject({ ok: false, code: "TURN_NOT_FOUND" });
    if (!missingTurn.ok)
      expect(
        analysisSelectResultControlMessageSchema.safeParse({
          type: "analysis-mode.select.result",
          requestId: "expired-pin",
          ok: false,
          reason: missingTurn.reason,
        }).success,
      ).toBe(true);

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

    const pendingEnter = manager.enter("sess-race", {
      connectionEpoch: 1,
      analysisEpoch: 1,
      isOwner: true,
    });
    expect(manager.isActive("sess-race")).toBe(true);
    const teardown1 = manager.exit("sess-race");
    expect(teardown1?.active).toBe(false);
    expect(manager.isActive("sess-race")).toBe(false);

    listGate.resolve([sampleSummary]);
    const lateEnterMsg = await pendingEnter;
    expect(lateEnterMsg).toBeNull();
    expect(manager.isActive("sess-race")).toBe(false);
    expect(manager.getSelection("sess-race")).toBeUndefined();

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

    expect(manager.exit("sess-teardown", { expectedConnectionEpoch: 4 })).toBeNull();
    expect(manager.isActive("sess-teardown")).toBe(true);

    const teardown = manager.exit("sess-teardown", { expectedConnectionEpoch: 5 });
    expect(teardown).not.toBeNull();
    expect(teardown?.active).toBe(false);
    expect(teardown?.selectedTurnId).toBeNull();
    expect(teardown?.timeline).toEqual([]);
    expect(teardown?.inspectedTurn).toBeNull();
    expect(teardown?.inspectedContext).toBeNull();
    expect(manager.isActive("sess-teardown")).toBe(false);
    expect(manager.getSelection("sess-teardown")).toBeUndefined();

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

  test("an intervening tap wins while the assistant is resolving its target", async () => {
    const delayed = Promise.withResolvers<AnalysisTurnSummary[]>();
    const turns = [sampleSummary, { ...sampleSummary, turnId: "new", turnSeq: 2 }];
    let calls = 0;
    const manager = new AnalysisCompanionStateManager({
      providers: {
        listTurns: () => (++calls === 2 ? delayed.promise : turns),
        getTurn: (_, turnId) => ({ ...sampleTurn, turnId }),
      },
    });
    const owner = { connectionEpoch: 1, analysisEpoch: 1, isOwner: true };
    await manager.enter("tap", owner);
    const voice = manager.selectFromAssistant("tap", { turnId: "new" });
    const tap = await manager.selectFromClient("tap", { ...owner, turnId: sampleSummary.turnId });
    delayed.resolve(turns);
    expect(tap.ok).toBeTrue();
    expect((await voice).ok).toBeFalse();
    expect(manager.getSelection("tap")?.selectedTurnId).toBe(sampleSummary.turnId);
  });

  test("summary counts and scores precede projection limits", async () => {
    const ledger = new AnalysisTurnLedger();
    try {
      const id = ledger.startTurn("s")!;
      ledger.recordDecision(id, { kind: "voice_trigger", choice: "none" });
      ledger.recordDecision(id, { kind: "intent", choice: "ask", confidence: 0.91 });
      ledger.recordToolExecution(id, { toolName: "read", gateStatus: "failed" });
      const providers = createLedgerCompanionProviders({
        turnLedger: ledger,
        getSessionState() {
          throw Error("not used");
        },
      });
      const first = await providers.listTurns("s");
      for (let n = 1; n < 48; n++)
        ledger.recordToolExecution(id, { toolName: "read", gateStatus: "allowed" });
      ledger.recordToolExecution(id, { toolName: "write", gateStatus: "denied" });
      expect([first[0], (await providers.listTurns("s"))[0]]).toMatchObject([
        { decisionConfidence: 0.91, toolCount: 1, hasDeniedTool: false },
        { decisionConfidence: 0.91, toolCount: 49, hasDeniedTool: true },
      ]);
      expect((await providers.getTurn("s", id))?.omissions).toContainEqual({
        field: "tools",
        reason: "budget",
        omittedCount: 1,
        totalCount: 49,
        retrieveWith: "inspect_turn",
      });
    } finally {
      ledger.close();
    }
  });

  test("a selected turn expiring does not retarget implicit questions or trap view switches", async () => {
    let timeline = [sampleSummary];
    const manager = new AnalysisCompanionStateManager({
      providers: {
        listTurns: () => timeline,
        getTurn: (_, id) =>
          timeline.some((t) => t.turnId === id) ? { ...sampleTurn, turnId: id } : null,
      },
    });
    const session = "eviction";
    const owner = { analysisEpoch: 1, connectionEpoch: 1, isOwner: true };
    await manager.enter(session, owner);
    timeline = [{ ...sampleSummary, turnId: "new", turnSeq: 2 }];
    const refreshed = await manager.refresh(session);
    expect(refreshed?.selectedTurnId).toBeNull();
    expect(refreshed?.omissions).toContainEqual({ field: "selectedTurn", reason: "evicted" });
    expect((await manager.refresh(session))?.selectedTurnId).toBeNull();
    expect(
      (await manager.selectFromClient(session, { ...owner, turnId: null, view: "timeline" })).ok,
    ).toBeTrue();
    expect(
      (await manager.selectFromClient(session, { ...owner, turnId: "new", view: "inspector" })).ok,
    ).toBeTrue();
  });

  test("a timeline selection inspects the same overlapping turns and evidence as speech", async () => {
    const clock = Date.now();
    const ledger = new AnalysisTurnLedger({ now: () => clock });
    const session = "sess-real-fr";
    const contextLedger = new AnalysisContextLedger(() => ({
      personaId: "kate",
      standby: false,
      analysis: false,
      register: "focused",
      usageRatio: 0.34,
      tools: () => ["desktop_observe"],
      desktopAccessMode: "read",
      recallAvailable: true,
      video: { activeSource: "none", cameraActive: false },
    }));
    try {
      const older = ledger.startTurn(session, { heardTranscript: "Click the submit button" })!;
      const newer = ledger.startTurn(session, { heardTranscript: "What did you hear?" })!;
      ledger.updateTurn(newer, { route: "direct_reply" });
      ledger.updateTurn(older, { route: "delegation" });
      ledger.recordDecision(older, {
        kind: "register",
        choice: "focused",
        confidence: 0.85,
        alternatives: [{ choice: "social", probability: 0.15 }],
      });
      ledger.recordToolExecution(older, { toolName: "desktop_observe", gateStatus: "allowed" });
      ledger.recordToolExecution(older, {
        toolName: "desktop_click",
        gateStatus: "denied",
        gateReason: "read-only",
      });
      ledger.recordDelivery(older, { spokenResponse: "Desktop access is currently read-only." });
      contextLedger.capture(session, older);
      ledger.completeTurn(newer);
      ledger.completeTurn(older);
      const providers = createLedgerCompanionProviders({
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
        turnLedger: ledger,
        contextLedger,
        now: () => clock,
        timeZone: "UTC",
      });

      const live = await providers.getLive("sess-real-fr");
      expect(live.register).toBe("focused");
      expect(live.boundToolCount).toBe(3);
      expect(live.activeTaskCount).toBe(1);
      expect(live.videoSource).toBe("camera");
      expect(live.latestFrameAgeMs).toBe(450);

      const manager = new AnalysisCompanionStateManager({ providers });
      const initial = await manager.enter(session, { connectionEpoch: 1, analysisEpoch: 2 });
      expect(initial?.selectedTurnId).toBe(newer);
      expect(initial?.timeline.map((t) => t.turnId)).toEqual([older, newer]);
      const selected = await manager.selectFromClient(session, {
        connectionEpoch: 1,
        analysisEpoch: 2,
        isOwner: true,
        turnId: older,
        view: "inspector",
      });
      if (!selected.ok) throw new Error(selected.reason);
      const spoken = ledger.inspectTurn(session, { turnId: older })!;
      const turn = selected.message.inspectedTurn!;
      expect(turn.turnId).toBe(spoken.turnId);
      expect(turn.decisions[0]?.decisionId).toBe(spoken.decisions[0]?.evidenceId);
      expect(turn.decisions[0]?.alternatives[0]?.probability).toBe(0.15);
      expect(turn.toolExecutions.map((t) => t.executionId)).toEqual(
        spoken.tools.map((t) => t.evidenceId),
      );
      expect(turn.responseExcerpt).toBe(spoken.delivery?.spokenResponse ?? undefined);
      expect(turn.omissions?.map((o) => o.field)).toContain("No numeric threshold recorded");
      const observed = contextLedger.inspect(session, {
        turnId: older,
        compareWithNow: false,
      }).atTurn!;
      expect(selected.message.inspectedContext?.turnId).toBe(observed.turnId);
      expect(selected.message.inspectedContext?.visual?.source).toBe("none");
      expect(selected.message.inspectedContext?.instructionCategories).toEqual(
        observed.instructionCategories,
      );
      expect(initial?.inspectedContext).toBeNull();
      const back = await manager.selectFromAssistant(session, { turnId: newer });
      expect(back.ok && back.message.inspectedTurn?.route).toBe("direct_reply");
      manager.exit(session);
      expect(manager.getSelection(session)).toBeFalsy();
    } finally {
      ledger.close();
      contextLedger.close();
    }
  });

  test("the client accepts a turn with every source, and each keeps its own state", async () => {
    const metrics = {
      itemsAvailable: 0,
      itemsDelivered: 0,
      deliveries: 0,
      bytesSent: 0,
      itemsRepeated: 0,
      bytesRepeated: 0,
      itemsShared: 0,
      superseded: 0,
    };
    const contextLedger = new AnalysisContextLedger(() => ({
      personaId: "kate",
      standby: false,
      analysis: false,
      desktopAccessMode: "off",
      recallAvailable: true,
      video: { activeSource: "camera", cameraActive: true },
      expected: briefingSources,
      ambient: {
        startedAtMs: 0,
        device: "watch",
        firstSpeechMs: undefined,
        sinceDaemonStart: undefined,
        sources: {
          groceries: { ...metrics, outcome: "offline", itemsAvailable: 2, itemsDelivered: 2 },
          whatsapp: { ...metrics, outcome: "fresh", itemsAvailable: 1, itemsUnsent: 1 },
          deviceCalendar: { ...metrics, outcome: "timeout" },
          shopping: { ...metrics, outcome: "empty" },
          card: { ...metrics, outcome: "disabled" },
        },
      },
    }));
    try {
      contextLedger.lookup("s", "hindsight", { status: "failed" });
      for (let i = 0; i < 20; i++) contextLedger.delivered("s", `task-${i}`, "TaskCompleted");
      const turnId = contextLedger.capture("s")!;
      const context = await createLedgerCompanionProviders({
        getSessionState: () => {
          throw new Error("Not used");
        },
        contextLedger,
      }).getContextAtTurn("s", turnId);
      expect(analysisContextAtTurnRecordSchema.parse(context)).toEqual(context!);
      expect(context?.memory).toMatchObject({
        hitCount: 2,
        injectedCount: 1,
        refs: [
          { source: "groceries", injected: true, label: "groceries: offline, 2 held of 2" },
          {
            source: "whatsapp",
            injected: false,
            label: "whatsapp: fresh, 0 held of 1, update late",
          },
        ],
      });
      const note = context?.memory?.note;
      expect(note).toContain("disabled: card");
      expect(note).toContain("empty: shopping");
      expect(note).toContain("timeout: deviceCalendar");
      expect(note).toContain("failed: hindsight_lookup");
    } finally {
      contextLedger.close();
    }
  });
});
