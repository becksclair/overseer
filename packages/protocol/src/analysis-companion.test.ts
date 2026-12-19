import { describe, expect, test } from "bun:test";
import {
  analysisCompanionControlMessageSchema,
  analysisContextAtTurnRecordSchema,
  analysisDecisionRecordSchema,
  analysisOmissionSchema,
  analysisPinViewSchema,
  analysisSelectClientMessageSchema,
  analysisSelectResultControlMessageSchema,
  analysisSelfQueryTimingSchema,
  analysisSimulationViewSchema,
  analysisTurnRecordSchema,
  emptyAnalysisCompanionLiveSnapshot,
} from "./analysis-companion.ts";

describe("analysis-companion protocol schemas", () => {
  test("validates a rich server->client analysis-mode.companion payload including Wave 2 hooks", () => {
    const payload = {
      type: "analysis-mode.companion",
      sessionId: "sess-live-1",
      connectionEpoch: 3,
      analysisEpoch: 2,
      revision: 7,
      active: true,
      selectedTurnId: "turn-42",
      selectedView: "inspector",
      selectionSource: "assistant",
      live: {
        register: "focused",
        standby: false,
        liveContextUsageRatio: 0.42,
        desktopAccessMode: "read",
        cameraActive: true,
        videoSource: "camera",
        latestFrameAgeMs: 1_250,
        boundToolCount: 14,
        activeTaskCount: 1,
        callCostFormatted: "14 cents",
        callDurationFormatted: "4 minutes and 12 seconds",
        latestQueryTiming: {
          querySeq: 3,
          totalMs: 612,
          stages: [
            { stage: "snapshot", durationMs: 18 },
            { stage: "brain", durationMs: 540 },
            { stage: "render", durationMs: 54 },
          ],
          recordedAtMs: 1_760_000_000_000,
        },
      },
      timeline: [
        {
          turnId: "turn-42",
          turnSeq: 4,
          localTime: "7:14 PM",
          heardExcerpt: "Check why desktop click was denied",
          route: "delegation",
          status: "completed",
          decisionConfidence: 0.88,
          decisionProvenance: "observed",
          durationMs: 1_320,
          toolCount: 2,
          hasDeniedTool: true,
        },
      ],
      inspectedTurn: {
        turnId: "turn-42",
        turnSeq: 4,
        localTime: "7:14 PM",
        heardTranscript: "Check why desktop click was denied",
        route: "delegation",
        status: "completed",
        durationMs: 1_320,
        decisions: [
          {
            decisionId: "dec-1",
            kind: "route",
            label: "Operator delegation gate",
            chosen: "delegate_operator",
            confidence: 0.88,
            threshold: 0.72,
            alternatives: [
              { choice: "delegate_operator", probability: 0.88, selected: true },
              { choice: "direct_reply", probability: 0.12, selected: false },
            ],
            provenance: "observed",
            summary: "Delegated to operator because desktop inspection was requested.",
          },
        ],
        toolExecutions: [
          {
            executionId: "exec-1",
            toolName: "desktop_click",
            gateStatus: "denied",
            durationMs: 4,
            code: "DESKTOP_READ_ONLY",
            reason: "Desktop access is read-only.",
            provenance: "observed",
          },
        ],
        provenance: "observed",
      },
      inspectedContext: {
        turnId: "turn-42",
        memory: {
          hitCount: 3,
          injectedCount: 2,
          refs: [
            {
              refId: "mem-1",
              source: "hindsight",
              score: 0.91,
              injected: true,
              label: "Window preference",
            },
          ],
          provenance: "observed",
        },
        visual: {
          source: "camera",
          active: true,
          frameAgeMs: 4_800,
          stale: true,
          freshnessLabel: "Stale (4.8s old)",
          provenance: "observed",
        },
        instructionCategories: ["persona", "desktop_policy", "memory_context"],
        compactionBeforeTurn: false,
        taskTimings: [
          {
            taskId: "task-9",
            label: "Inspect window tree",
            state: "completed",
            durationMs: 840,
            arrivedAfterTurn: false,
          },
        ],
        grounding: "grounded",
        provenance: "observed",
      },
      simulations: [
        {
          simId: "sim-1",
          turnId: "turn-42",
          decisionId: "dec-42-policy",
          method: "recorded_score",
          gatePassed: true,
          kind: "simulate_policy",
          label: "If desktop access were 'on'",
          originalChoice: "denied",
          simulatedChoice: "allowed",
          simulatedConfidence: 0.95,
          threshold: 0.75,
          provenance: "simulated",
          summary: "With write desktop access enabled, desktop_click would clear the policy gate.",
        },
      ],
      pins: [
        {
          findingId: "pin-1",
          turnId: "turn-42",
          label: "Read-only desktop gate blocked click",
          summary: "desktop_click failed with DESKTOP_READ_ONLY while mode was 'read'.",
          certainty: "confirmed",
          pinnedAtMs: 1_760_000_005_000,
        },
      ],
      omissions: [
        {
          field: "inspectedTurn.decisions[0].alternatives",
          reason: "budget",
          omittedCount: 2,
          totalCount: 4,
          retrieveWith: "inspect_flight_recorder",
        },
      ],
    };

    const parsed = analysisCompanionControlMessageSchema.parse(payload);
    expect(parsed.selectedTurnId).toBe("turn-42");
    expect(parsed.simulations?.[0]?.provenance).toBe("simulated");
    expect(parsed.pins?.[0]?.certainty).toBe("confirmed");
    expect(parsed.omissions?.[0]?.reason).toBe("budget");
  });

  test("validates teardown payload with active=false and empty live snapshot", () => {
    const teardown = analysisCompanionControlMessageSchema.parse({
      type: "analysis-mode.companion",
      sessionId: "sess-1",
      connectionEpoch: 2,
      analysisEpoch: 1,
      revision: 9,
      active: false,
      selectedTurnId: null,
      live: emptyAnalysisCompanionLiveSnapshot(),
      timeline: [],
      inspectedTurn: null,
      inspectedContext: null,
    });
    expect(teardown.active).toBe(false);
    expect(teardown.timeline).toEqual([]);
    expect(teardown.inspectedTurn).toBeNull();
  });

  test("validates client->server analysis-mode.select and rejects extra fields or invalid epochs", () => {
    expect(
      analysisSelectClientMessageSchema.parse({
        type: "analysis-mode.select",
        requestId: "req-1",
        analysisEpoch: 3,
        turnId: "turn-9",
        view: "inspector",
      }),
    ).toEqual({
      type: "analysis-mode.select",
      requestId: "req-1",
      analysisEpoch: 3,
      turnId: "turn-9",
      view: "inspector",
    });

    expect(
      analysisSelectClientMessageSchema.safeParse({
        type: "analysis-mode.select",
        requestId: "req-2",
        analysisEpoch: 0,
        turnId: null,
      }).success,
    ).toBe(false);

    expect(
      analysisSelectClientMessageSchema.safeParse({
        type: "analysis-mode.select",
        requestId: "req-3",
        analysisEpoch: 1,
        turnId: "turn-1",
        spoofed: true,
      }).success,
    ).toBe(false);

    expect(
      analysisSelectResultControlMessageSchema.parse({
        type: "analysis-mode.select.result",
        requestId: "req-1",
        ok: true,
        revision: 4,
      }).ok,
    ).toBe(true);
  });

  test("rejects out-of-range probabilities and non-simulated provenance in simulation views", () => {
    expect(
      analysisDecisionRecordSchema.safeParse({
        kind: "route",
        chosen: "direct",
        confidence: 1.5,
        alternatives: [],
        provenance: "observed",
      }).success,
    ).toBe(false);

    expect(
      analysisSimulationViewSchema.safeParse({
        simId: "sim-bad",
        turnId: "turn-42",
        decisionId: "dec-42-policy",
        method: "alternative_wording",
        kind: "replay_decision",
        label: "Bad provenance",
        originalChoice: "a",
        simulatedChoice: "b",
        provenance: "observed",
        summary: "Must be simulated",
      }).success,
    ).toBe(false);

    expect(
      analysisOmissionSchema.safeParse({
        field: "memory",
        reason: "unknown_reason",
      }).success,
    ).toBe(false);

    expect(
      analysisPinViewSchema.safeParse({
        findingId: "f-1",
        label: "Finding",
        summary: "Summary",
        certainty: "confirmed",
        pinnedAtMs: 123,
      }).success,
    ).toBe(true);

    expect(
      analysisSelfQueryTimingSchema.safeParse({
        querySeq: 1,
        totalMs: 250,
        stages: [{ stage: "snapshot", durationMs: 25 }],
      }).success,
    ).toBe(true);

    expect(
      analysisTurnRecordSchema.safeParse({
        turnId: "t-1",
        turnSeq: 1,
        localTime: "7:00 PM",
        heardTranscript: "Hello",
        status: "completed",
        decisions: [],
        toolExecutions: [],
      }).success,
    ).toBe(true);

    expect(
      analysisContextAtTurnRecordSchema.safeParse({
        turnId: "t-1",
        instructionCategories: [],
        taskTimings: [],
        grounding: "unknown",
        provenance: "unknown",
      }).success,
    ).toBe(true);
  });
});
