import { describe, expect, test } from "bun:test";
import {
  applyVoiceWorkStatusDelivery,
  androidDeviceListResponseSchema,
  androidEnrollmentQrResponseSchema,
  CONTACT_LOOKUP_INSTRUCTION,
  DRIVE_LOOKUP_INSTRUCTION,
  WINDOW_LOOKUP_INSTRUCTION,
  DEFAULT_VOICE_SETTINGS,
  OPENAI_REALTIME_MODELS,
  LEGACY_OPENAI_REALTIME_MODELS,
  OPENAI_SPEECH_EAGERNESS,
  SETTINGS_CAPABILITIES_BASE,
  geminiEnabled,
  operatorReasoningChoice,
  contextSnapshotRequestSchema,
  contextSnapshotSchema,
  defaultSettingsRecordSchema,
  parseCommandEnvelope,
  parseEventEnvelope,
  parseGeminiControlClientMessage,
  parseGeminiControlServerMessage,
  selectableVoiceSettingsSchema,
  settingsCapabilitiesSchema,
  sessionCatalogPageSchema,
  sessionCatalogCursorSchema,
  sessionCatalogStatusSchema,
  TASK_STEER_TRANSCRIPT_TAIL_LIMITS,
  taskSteerTranscriptTailSchema,
  voiceUpdateBatchSchema,
  voiceUpdateProjectionRequestSchema,
  voiceSettingsSchema,
  COORDINATOR_REPORT_LIMITS,
  CLIENT_DELIVERY_LIMITS,
  LATE_OUTCOME_LIMITS,
  coordinatorWorkerReportConsumeSchema,
  coordinatorWorkerReportSchema,
  coordinatorWorkerTaskIssueSchema,
  consumedVoiceProgressUpdates,
  consumeVoiceWorkStatusDeliveries,
  clientDeliveryAckSchema,
  clientDeliveryBatchSchema,
  clientDeliveryEnqueueSchema,
  clientDeliverySchema,
  deletionOperationSchema,
  deletionPreviewRequestSchema,
  deletionPreviewResponseSchema,
  historyDeletionScopeSchema,
  lateOutcomeCandidateCreateSchema,
  lateOutcomeCandidateSchema,
  lateOutcomeExplicitRetrievalRequestSchema,
  lateOutcomeMaterializationSchema,
  lateOutcomeRecoveryEmptySchema,
  lateOutcomeRecoveryRequestSchema,
  lateOutcomePresentationRequestSchema,
  owningClientSessionSchema,
  voiceWorkStatusLabel,
  workerReportSubmissionSchema,
} from "./index.ts";

test("Android enrollment management responses are strict and bounded", () => {
  const qr = {
    version: 1 as const,
    origin: "https://overseer.example.ts/",
    displayName: "Silver Otter",
    ticket: "x".repeat(43),
    expiresAt: "2026-08-01T12:05:00.000Z",
  };
  expect(androidEnrollmentQrResponseSchema.parse({ qr })).toEqual({ qr });
  const device = {
    deviceId: "5194aab1-84a4-4b2e-88e4-ff525df139dd",
    displayName: "Silver Otter",
    status: "active" as const,
    createdAt: "2026-08-01T12:00:00.000Z",
  };
  expect(androidDeviceListResponseSchema.parse({ devices: [device] })).toEqual({
    devices: [device],
  });
  expect(() => androidEnrollmentQrResponseSchema.parse({ qr, token: "secret" })).toThrow();
  expect(() =>
    androidDeviceListResponseSchema.parse({ devices: [{ ...device, extra: true }] }),
  ).toThrow();
});

describe("owning-client delivery contract", () => {
  const fence = {
    voiceSessionId: "voice-1",
    recipientId: "desktop-1",
    owner: "desktop" as const,
    connectionEpoch: 2,
    expectedThreadGeneration: 1,
    expectedContextEpoch: 1,
  };
  const payload = {
    kind: "late_outcome" as const,
    outcome: { policyVersion: 1 as const, information: "The result is ready." },
  };
  const delivery = clientDeliverySchema.parse({
    schemaVersion: 1,
    deliveryId: "delivery-1",
    voiceSessionId: fence.voiceSessionId,
    recipientId: fence.recipientId,
    owner: fence.owner,
    connectionEpoch: fence.connectionEpoch,
    threadGeneration: fence.expectedThreadGeneration,
    contextEpoch: fence.expectedContextEpoch,
    cursor: 1,
    payload,
    createdAt: "2026-07-30T08:00:00.000Z",
  });

  test("accepts only established bounded payload kinds and local receipt acknowledgement", () => {
    expect(
      clientDeliveryEnqueueSchema.parse({ ...fence, deliveryId: "delivery-1", payload }),
    ).toMatchObject({ deliveryId: "delivery-1", payload });
    expect(
      clientDeliveryAckSchema.parse({
        ...fence,
        throughCursor: 1,
        receipt: "local_client",
      }),
    ).toMatchObject({ throughCursor: 1, receipt: "local_client" });
    expect(() =>
      clientDeliveryEnqueueSchema.parse({
        ...fence,
        deliveryId: "delivery-2",
        payload: { kind: "provider_frame", raw: true },
      }),
    ).toThrow();
    expect(() =>
      clientDeliveryAckSchema.parse({
        ...fence,
        throughCursor: 1,
        receipt: "provider_consumed",
      }),
    ).toThrow();
  });

  test("enforces batch bounds, identities, ordering, and cursor honesty", () => {
    const batch = {
      schemaVersion: 1 as const,
      voiceSessionId: fence.voiceSessionId,
      recipientId: fence.recipientId,
      owner: fence.owner,
      connectionEpoch: fence.connectionEpoch,
      threadGeneration: fence.expectedThreadGeneration,
      contextEpoch: fence.expectedContextEpoch,
      afterCursor: 0,
      acknowledgedThroughCursor: 0,
      throughCursor: 1,
      deliveries: [delivery],
    };
    expect(clientDeliveryBatchSchema.parse(batch)).toEqual(batch);
    expect(() =>
      clientDeliveryBatchSchema.parse({
        ...batch,
        deliveries: [{ ...delivery, recipientId: "other-client" }],
      }),
    ).toThrow("recipientId");
    expect(() => clientDeliveryBatchSchema.parse({ ...batch, throughCursor: 2 })).toThrow(
      "through cursor",
    );
    expect(() =>
      clientDeliveryBatchSchema.parse({
        ...batch,
        throughCursor: CLIENT_DELIVERY_LIMITS.maxBatch + 1,
        deliveries: Array.from({ length: CLIENT_DELIVERY_LIMITS.maxBatch + 1 }, (_, index) => ({
          ...delivery,
          deliveryId: `delivery-${index + 1}`,
          cursor: index + 1,
        })),
      }),
    ).toThrow();
  });

  test("reduces only strictly fenced content-free voice work status", () => {
    const identity = owningClientSessionSchema.parse({
      type: "session",
      sessionId: "voice-1",
      connectionEpoch: 2,
      provider: "openai",
      recipientId: "desktop-1",
      owner: "desktop",
      threadGeneration: 1,
      contextEpoch: 1,
      persona: { id: "sky", revision: 1, displayName: "Sky" },
      livePersona: { provider: "openai", voice: "marin" },
    });
    const workDelivery = {
      schemaVersion: 1 as const,
      deliveryId: "voice-update-1",
      voiceSessionId: identity.sessionId,
      recipientId: identity.recipientId,
      owner: identity.owner,
      connectionEpoch: identity.connectionEpoch,
      threadGeneration: identity.threadGeneration,
      contextEpoch: identity.contextEpoch,
      cursor: 1,
      createdAt: "2026-07-30T08:00:00.000Z",
      payload: {
        kind: "voice_update_batch" as const,
        batch: {
          policyVersion: 1 as const,
          voiceSessionId: identity.sessionId,
          delegationId: "delegation-1",
          taskId: "task-1",
          threadGeneration: identity.threadGeneration,
          contextEpoch: identity.contextEpoch,
          connectionEpoch: identity.connectionEpoch,
          afterSourceSequence: 0,
          throughSourceSequence: 3,
          updates: [
            {
              policyVersion: 1 as const,
              voiceSessionId: identity.sessionId,
              delegationId: "delegation-1",
              taskId: "task-1",
              threadGeneration: identity.threadGeneration,
              contextEpoch: identity.contextEpoch,
              connectionEpoch: identity.connectionEpoch,
              sourceSequence: 1,
              kind: "accepted" as const,
              terminal: false,
            },
            {
              policyVersion: 1 as const,
              voiceSessionId: identity.sessionId,
              delegationId: "delegation-1",
              taskId: "task-1",
              threadGeneration: identity.threadGeneration,
              contextEpoch: identity.contextEpoch,
              connectionEpoch: identity.connectionEpoch,
              sourceSequence: 3,
              kind: "progress" as const,
              terminal: false,
            },
          ],
          metrics: {
            retainedUpdates: 2,
            returnedUpdates: 2,
            admittedProgress: 1,
            coalescedProgress: 0,
            admittedWaiting: 0,
            coalescedWaiting: 0,
          },
        },
      },
    };
    const applied = applyVoiceWorkStatusDelivery(undefined, identity, workDelivery);
    expect(applied.applied).toBeTrue();
    expect(applied.status).toMatchObject({
      deliveryCursor: 1,
      delegationId: "delegation-1",
      taskId: "task-1",
      kind: "progress",
    });
    expect(voiceWorkStatusLabel(applied.status)).toBe("");
    expect(voiceWorkStatusLabel({ ...applied.status!, kind: "completed" })).toBe("");
    expect(voiceWorkStatusLabel({ ...applied.status!, kind: "waiting_for_question" })).toBe(
      "Waiting for your answer",
    );
    expect(JSON.stringify(applied.status)).not.toContain("message");
    expect(applyVoiceWorkStatusDelivery(applied.status, identity, workDelivery)).toMatchObject({
      applied: false,
      status: applied.status,
    });
    expect(() =>
      applyVoiceWorkStatusDelivery(applied.status, identity, {
        ...workDelivery,
        deliveryId: "cross-session",
        voiceSessionId: "voice-2",
        cursor: 2,
      }),
    ).toThrow("voiceSessionId");
    expect(() =>
      applyVoiceWorkStatusDelivery(applied.status, identity, {
        ...workDelivery,
        deliveryId: "stale-generation",
        threadGeneration: 2,
        cursor: 2,
      }),
    ).toThrow("threadGeneration");

    const directGap = consumeVoiceWorkStatusDeliveries(undefined, identity, 0, [
      { ...workDelivery, deliveryId: "voice-update-2", cursor: 2 },
    ]);
    expect(directGap).toMatchObject({
      status: undefined,
      throughCursor: 0,
      applied: 0,
      blocked: true,
    });
    const mixed = consumeVoiceWorkStatusDeliveries(undefined, identity, 0, [
      {
        ...workDelivery,
        deliveryId: "late-outcome-1",
        cursor: 1,
        payload: {
          kind: "late_outcome",
          outcome: { policyVersion: 1, information: "A bounded result." },
        },
      },
      { ...workDelivery, deliveryId: "voice-update-2", cursor: 2 },
    ]);
    expect(mixed).toMatchObject({
      status: undefined,
      throughCursor: 0,
      applied: 0,
      blocked: true,
    });

    const firstProgress = { ...workDelivery, deliveryId: "voice-progress-1", cursor: 1 };
    const laterProgress = { ...workDelivery, deliveryId: "voice-progress-3", cursor: 3 };
    const admitted = consumeVoiceWorkStatusDeliveries(undefined, identity, 0, [
      firstProgress,
      laterProgress,
    ]);
    expect(admitted).toMatchObject({ throughCursor: 1, applied: 1, blocked: true });
    expect(
      consumedVoiceProgressUpdates(identity, 0, admitted.throughCursor, [
        firstProgress,
        laterProgress,
      ]),
    ).toHaveLength(1);
    expect(
      consumedVoiceProgressUpdates(identity, 1, admitted.throughCursor, [firstProgress]),
    ).toEqual([]);
  });
});

describe("session catalog contract", () => {
  test("strictly validates versioned cursors and status blockers", () => {
    const oversizedSessionId = `session-${"x".repeat(1_500)}`;
    const oversizedCursor = {
      v: 1,
      updatedAt: "2026-07-29T00:01:00.000Z",
      sessionId: oversizedSessionId,
    } as const;
    const encodedOversizedCursor = Buffer.from(JSON.stringify(oversizedCursor)).toString(
      "base64url",
    );
    expect(sessionCatalogCursorSchema.parse(oversizedCursor)).toEqual(oversizedCursor);
    expect(
      sessionCatalogPageSchema.parse({
        sessions: [],
        nextCursor: encodedOversizedCursor,
        hasMore: true,
      }),
    ).toMatchObject({ nextCursor: encodedOversizedCursor, hasMore: true });
    expect(
      sessionCatalogCursorSchema.parse({
        v: 1,
        updatedAt: "2026-07-29T00:01:00.000Z",
        sessionId: "voice-1",
      }),
    ).toEqual({ v: 1, updatedAt: "2026-07-29T00:01:00.000Z", sessionId: "voice-1" });
    for (const cursor of [
      { v: 2, updatedAt: "2026-07-29T00:01:00.000Z", sessionId: "voice-1" },
      { v: 1, updatedAt: "2026-07-29T01:01:00+01:00", sessionId: "voice-1" },
      { v: 1, updatedAt: "2026-07-29T00:01:00.000Z", sessionId: "" },
      { v: 1, updatedAt: "2026-07-29T00:01:00.000Z", sessionId: "voice-1", deviceId: "secret" },
    ])
      expect(() => sessionCatalogCursorSchema.parse(cursor)).toThrow();
    expect(
      sessionCatalogStatusSchema.parse({
        hasSessions: false,
        hasOutstandingWork: false,
        hasNonFinalizedDeletions: false,
        deleteAllEligible: false,
        deleteAllBlockers: ["empty_catalog"],
      }),
    ).toMatchObject({ deleteAllEligible: false });
    expect(() =>
      sessionCatalogStatusSchema.parse({
        hasSessions: true,
        hasOutstandingWork: false,
        hasNonFinalizedDeletions: false,
        deleteAllEligible: false,
        deleteAllBlockers: ["empty_catalog"],
      }),
    ).toThrow();
  });

  test("accepts only bounded lifecycle metadata without provider or thread secrets", () => {
    const value = sessionCatalogPageSchema.parse({
      sessions: [
        {
          sessionId: "voice-1",
          provider: "openai",
          createdAt: "2026-07-29T00:00:00.000Z",
          updatedAt: "2026-07-29T00:01:00.000Z",
          lastSequence: 4,
          threadGeneration: 2,
          contextEpoch: 2,
          contextStartSequence: 3,
          hasOutstandingWork: false,
          persona: { id: "base", revision: 1, displayName: "Base" },
          deletion: {
            deletionOperationId: "delete-1",
            scope: { kind: "session", sessionId: "voice-1" },
            state: "indeterminate",
            sessionCount: 1,
            targetCount: 1,
            counts: { pending: 0, "verified-absent": 0, failed: 0, indeterminate: 1 },
          },
        },
      ],
      nextCursor: null,
      hasMore: false,
    });
    expect(sessionCatalogPageSchema.parse(value)).toEqual(value);
    expect(() =>
      sessionCatalogPageSchema.parse({
        sessions: [{ ...value.sessions[0], opencodeSessionId: "must-not-cross" }],
        nextCursor: null,
        hasMore: false,
      }),
    ).toThrow();
    expect(() =>
      sessionCatalogPageSchema.parse({
        sessions: [{ ...value.sessions[0], providerFrame: { raw: true } }],
        nextCursor: null,
        hasMore: false,
      }),
    ).toThrow();
  });
});

test("turns Gemini on only for OVERSEER_ENABLE_GEMINI=1", () => {
  expect(geminiEnabled({})).toBe(false);
  expect(geminiEnabled({ OVERSEER_ENABLE_GEMINI: "0" })).toBe(false);
  expect(geminiEnabled({ OVERSEER_ENABLE_GEMINI: "true" })).toBe(false);
  expect(geminiEnabled({ OVERSEER_ENABLE_GEMINI: "1" })).toBe(true);
});

describe.skipIf(!geminiEnabled(process.env))("Gemini normalized control contract", () => {
  test("accepts bounded lifecycle/tool messages and rejects provider payload leakage", () => {
    expect(
      parseGeminiControlClientMessage({
        schemaVersion: 1,
        type: "gemini.tool.call",
        logicalCallId: "live-1",
        generation: 2,
        providerCallId: "call-1",
        name: "delegate_to_operator",
        arguments: { instruction: "Inspect the repository" },
      }),
    ).toMatchObject({ name: "delegate_to_operator", generation: 2 });
    expect(() =>
      parseGeminiControlClientMessage({
        schemaVersion: 1,
        type: "gemini.transport.started",
        logicalCallId: "live-1",
        generation: 1,
        rawFrame: { setupComplete: {} },
      }),
    ).toThrow();
    expect(
      parseGeminiControlServerMessage({
        schemaVersion: 1,
        type: "gemini.tool.result",
        logicalCallId: "live-1",
        generation: 1,
        providerCallId: "call-1",
        name: "delegate_to_operator",
        result: { status: "completed", summary: "Done" },
      }),
    ).toMatchObject({ result: { status: "completed" } });
    expect(() =>
      parseGeminiControlServerMessage({
        schemaVersion: 1,
        type: "gemini.tool.result",
        logicalCallId: "live-1",
        generation: 1,
        providerCallId: "call-1",
        name: "cancel_operator_task",
        result: { status: "completed", summary: "wrong contract" },
      }),
    ).toThrow();
    expect(
      parseGeminiControlClientMessage({
        schemaVersion: 1,
        type: "gemini.tool.call",
        logicalCallId: "live-1",
        generation: 1,
        providerCallId: "call-end",
        name: "end_voice_call",
        arguments: { reason: "User asked to hang up" },
      }),
    ).toMatchObject({ name: "end_voice_call", arguments: { reason: "User asked to hang up" } });
    expect(
      parseGeminiControlServerMessage({
        schemaVersion: 1,
        type: "gemini.tool.result",
        logicalCallId: "live-1",
        generation: 1,
        providerCallId: "call-end",
        name: "end_voice_call",
        result: { status: "ending" },
      }),
    ).toMatchObject({ name: "end_voice_call", result: { status: "ending" } });
  });
});

function transcriptTailMetrics(includedItems: number, includedUtf8Bytes: number) {
  return {
    maxItems: TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxItems,
    maxItemUtf8Bytes: TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxItemUtf8Bytes,
    maxUtf8Bytes: TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxUtf8Bytes,
    includedItems,
    includedUtf8Bytes,
    truncatedItems: 0,
  };
}

describe("voice update projection contract", () => {
  const request = {
    voiceSessionId: "voice-1",
    delegationId: "delegation-1",
    taskId: "task-1",
    connectionEpoch: 2,
    expectedThreadGeneration: 1,
    expectedContextEpoch: 1,
    afterSourceSequence: 0,
  } as const;
  const accepted = {
    policyVersion: 1,
    voiceSessionId: "voice-1",
    delegationId: "delegation-1",
    taskId: "task-1",
    threadGeneration: 1,
    contextEpoch: 1,
    connectionEpoch: 2,
    sourceSequence: 1,
    kind: "accepted",
    terminal: false,
  } as const;

  test("accepts only strict payload-free identity-fenced batches", () => {
    expect(voiceUpdateProjectionRequestSchema.parse(request)).toEqual(request);
    expect(
      voiceUpdateBatchSchema.parse({
        policyVersion: 1,
        voiceSessionId: "voice-1",
        delegationId: "delegation-1",
        taskId: "task-1",
        threadGeneration: 1,
        contextEpoch: 1,
        connectionEpoch: 2,
        afterSourceSequence: 0,
        throughSourceSequence: 1,
        updates: [accepted],
        metrics: {
          retainedUpdates: 1,
          returnedUpdates: 1,
          admittedProgress: 0,
          coalescedProgress: 0,
          admittedWaiting: 0,
          coalescedWaiting: 0,
        },
      }).updates,
    ).toEqual([accepted]);
    expect(() => voiceUpdateProjectionRequestSchema.parse({ ...request, extra: true })).toThrow();
    expect(() =>
      voiceUpdateBatchSchema.parse({
        policyVersion: 1,
        ...request,
        threadGeneration: 1,
        contextEpoch: 1,
        throughSourceSequence: 1,
        updates: [{ ...accepted, message: "raw progress" }],
        metrics: {
          retainedUpdates: 1,
          returnedUpdates: 1,
          admittedProgress: 0,
          coalescedProgress: 0,
          admittedWaiting: 0,
          coalescedWaiting: 0,
        },
      }),
    ).toThrow();
  });

  test("rejects duplicate terminals, over-budget progress, and dishonest cursors", () => {
    const metrics = {
      retainedUpdates: 1,
      returnedUpdates: 1,
      admittedProgress: 0,
      coalescedProgress: 0,
      admittedWaiting: 0,
      coalescedWaiting: 0,
    };
    const batch = {
      policyVersion: 1,
      voiceSessionId: "voice-1",
      delegationId: "delegation-1",
      taskId: "task-1",
      threadGeneration: 1,
      contextEpoch: 1,
      connectionEpoch: 2,
      afterSourceSequence: 0,
      throughSourceSequence: 1,
      updates: [accepted],
      metrics,
    };
    const terminal = (sequence: number) => ({
      ...accepted,
      sourceSequence: sequence,
      kind: "completed" as const,
      terminal: true,
    });
    expect(() =>
      voiceUpdateBatchSchema.parse({
        ...batch,
        throughSourceSequence: 3,
        updates: [terminal(2), terminal(3)],
        metrics: { ...metrics, retainedUpdates: 2, returnedUpdates: 2 },
      }),
    ).toThrow("terminal repeated");
    expect(() =>
      voiceUpdateBatchSchema.parse({
        ...batch,
        throughSourceSequence: 9,
        updates: Array.from({ length: 9 }, (_, index) => ({
          ...accepted,
          sourceSequence: index + 1,
          kind: "progress",
        })),
        metrics: { ...metrics, retainedUpdates: 9, returnedUpdates: 9 },
      }),
    ).toThrow();
    expect(() => voiceUpdateBatchSchema.parse({ ...batch, throughSourceSequence: 2 })).toThrow(
      "through sequence",
    );
  });
});

describe("coordinator worker report contract", () => {
  const identity = {
    voiceSessionId: "voice-1",
    delegationId: "delegation-1",
    taskId: "task-1",
    coordinatorOpenCodeSessionId: "session-1",
    expectedThreadGeneration: 2,
    expectedContextEpoch: 3,
    workerTaskId: "worker-task-1",
    workerPrincipalId: "worker-1",
  } as const;
  const provenance = { verificationState: "passed" as const, artifactRefs: ["artifact://1"] };

  test("accepts strict issue/submission and normalized report without raw capability", () => {
    expect(coordinatorWorkerTaskIssueSchema.parse(identity)).toEqual(identity);
    const submission = {
      ...identity,
      reportCapability: "c".repeat(43),
      reportId: "report-1",
      sequence: 1,
      kind: "completed" as const,
      summary: "done",
      provenance,
    };
    expect(() => workerReportSubmissionSchema.parse({ ...submission, extra: true })).toThrow();
    expect(() =>
      workerReportSubmissionSchema.parse({ ...submission, rawCapability: "leak" }),
    ).toThrow();
    for (const forbiddenField of [
      "rawTranscript",
      "toolOutput",
      "reasoning",
      "credential",
      "approval",
    ])
      expect(() =>
        workerReportSubmissionSchema.parse({
          ...submission,
          [forbiddenField]: "must not persist",
        }),
      ).toThrow();
    const report = coordinatorWorkerReportSchema.parse({
      ...identity,
      policyVersion: 1,
      reportId: "report-1",
      sequence: 1,
      kind: "completed",
      summary: "done",
      provenance,
      metrics: { summaryUtf8Bytes: 4, artifactCount: 1, artifactUtf8Bytes: 12 },
      deliveryState: "pending",
      acceptedAt: "2026-07-28T14:00:00Z",
    });
    expect(report).not.toHaveProperty("reportCapability");
    expect(() =>
      coordinatorWorkerReportSchema.parse({ ...report, reportCapability: "raw" }),
    ).toThrow();
    expect(() =>
      coordinatorWorkerReportSchema.parse({
        ...report,
        deliveryState: "consumed",
      }),
    ).toThrow("consumedAt");
    expect(() =>
      coordinatorWorkerReportSchema.parse({
        ...report,
        consumedAt: "2026-07-28T14:01:00Z",
      }),
    ).toThrow("consumedAt");
    expect(
      coordinatorWorkerReportConsumeSchema.parse({ ...identity, reportId: "report-1" }),
    ).toEqual({ ...identity, reportId: "report-1" });
  });

  test("enforces UTF-8, artifact, kind, and sequence bounds", () => {
    const base = {
      ...identity,
      reportCapability: "c".repeat(43),
      reportId: "report-1",
      sequence: 1,
      kind: "status" as const,
      summary: "x".repeat(COORDINATOR_REPORT_LIMITS.maxSummaryUtf8Bytes),
      provenance: { verificationState: "not_run" as const, artifactRefs: [] },
    };
    expect(workerReportSubmissionSchema.parse(base).summary).toHaveLength(2048);
    expect(() => workerReportSubmissionSchema.parse({ ...base, summary: "   " })).toThrow();
    expect(() =>
      workerReportSubmissionSchema.parse({ ...base, summary: `${"x".repeat(2047)}😀` }),
    ).toThrow();
    expect(() => workerReportSubmissionSchema.parse({ ...base, kind: "unknown" })).toThrow();
    expect(() => workerReportSubmissionSchema.parse({ ...base, sequence: 0 })).toThrow();
    expect(() =>
      workerReportSubmissionSchema.parse({
        ...base,
        reportId: `${"r".repeat(COORDINATOR_REPORT_LIMITS.maxReportIdUtf8Bytes - 1)}😀`,
      }),
    ).toThrow("UTF-8");
    expect(() =>
      coordinatorWorkerReportConsumeSchema.parse({
        ...identity,
        reportId: `${"r".repeat(COORDINATOR_REPORT_LIMITS.maxReportIdUtf8Bytes - 1)}😀`,
      }),
    ).toThrow("UTF-8");
    expect(() =>
      workerReportSubmissionSchema.parse({
        ...base,
        provenance: { verificationState: "passed", artifactRefs: Array(9).fill("x") },
      }),
    ).toThrow();
    expect(() =>
      workerReportSubmissionSchema.parse({
        ...base,
        provenance: { verificationState: "passed", artifactRefs: ["😀".repeat(129)] },
      }),
    ).toThrow();
  });
});

describe("late outcome relevance projection contract", () => {
  const identity = {
    candidateId: "candidate-1",
    voiceSessionId: "voice-1",
    delegationId: "delegation-1",
    taskId: "task-1",
    terminalEventSequence: 12,
    expectedThreadGeneration: 2,
    expectedContextEpoch: 3,
  } as const;

  test("accepts strict creation, presentation, retrieval, and materialization shapes", () => {
    expect(
      lateOutcomeCandidateCreateSchema.parse({
        ...identity,
        outcomeKind: "compile",
        originCallExpired: true,
      }),
    ).toEqual({ ...identity, outcomeKind: "compile", originCallExpired: true });
    expect(
      lateOutcomePresentationRequestSchema.parse({
        ...identity,
        currentVoiceSessionId: "voice-1",
        connectionEpoch: 4,
        expectedCurrentThreadGeneration: 2,
        expectedCurrentContextEpoch: 3,
        causalDelegationIds: ["delegation-1"],
        causalTaskIds: ["task-1"],
        relevance: "direct",
      }),
    ).toMatchObject({ relevance: "direct" });
    expect(lateOutcomeExplicitRetrievalRequestSchema.parse(identity)).toEqual(identity);
    expect(
      lateOutcomeMaterializationSchema.parse({
        policyVersion: 1,
        information: "The project builds successfully.",
      }),
    ).toEqual({ policyVersion: 1, information: "The project builds successfully." });
    expect(() =>
      lateOutcomeCandidateCreateSchema.parse({
        ...identity,
        outcomeKind: "compile",
        originCallExpired: false,
      }),
    ).toThrow();
    expect(() =>
      lateOutcomeCandidateCreateSchema.parse({
        ...identity,
        outcomeKind: "compile",
        originCallExpired: true,
        rawToolOutput: "must not cross",
      }),
    ).toThrow();
  });

  test("enforces the materialization UTF-8 budget and claimed-state invariants", () => {
    const base = {
      policyVersion: 1,
      ...identity,
      originEventSequence: 1,
      outcomeKind: "research",
      terminalKind: "TaskCompleted",
      information: "x".repeat(LATE_OUTCOME_LIMITS.maxInformationUtf8Bytes),
      informationUtf8Bytes: LATE_OUTCOME_LIMITS.maxInformationUtf8Bytes,
      state: "hidden",
      createdAt: "2026-07-28T14:00:00Z",
      updatedAt: "2026-07-28T14:00:00Z",
    } as const;
    expect(lateOutcomeCandidateSchema.parse(base).state).toBe("hidden");
    expect(() =>
      lateOutcomeCandidateSchema.parse({ ...base, information: `${"x".repeat(2047)}😀` }),
    ).toThrow();
    expect(() =>
      lateOutcomeCandidateSchema.parse({ ...base, claimedAt: base.createdAt }),
    ).toThrow();
    expect(
      lateOutcomeCandidateSchema.parse({
        ...base,
        state: "presented",
        claimedAt: base.createdAt,
      }).state,
    ).toBe("presented");
  });

  test("fences explicit owning-client recovery without exposing candidate identity", () => {
    const request = {
      requestId: "6da24166-8005-4f98-bbfc-d171378902a1",
      voiceSessionId: "voice-1",
      recipientId: "desktop-client-1",
      owner: "desktop",
      connectionEpoch: 4,
      expectedThreadGeneration: 2,
      expectedContextEpoch: 3,
    } as const;
    expect(lateOutcomeRecoveryRequestSchema.parse(request)).toEqual(request);
    expect(lateOutcomeRecoveryEmptySchema.parse(request)).toEqual(request);
    expect(() =>
      lateOutcomeRecoveryRequestSchema.parse({ ...request, candidateId: "hidden" }),
    ).toThrow();
  });
});

describe("context snapshot contract", () => {
  test("requires exact generation fencing and content-free metrics", () => {
    const request = contextSnapshotRequestSchema.parse({
      snapshotId: "snapshot-1",
      voiceSessionId: "session-1",
      connectionEpoch: 2,
      expectedThreadGeneration: 3,
      expectedContextEpoch: 3,
    });
    expect(request.expectedContextEpoch).toBe(3);
    expect(() => contextSnapshotRequestSchema.parse({ ...request, extra: true })).toThrow();
    expect(
      contextSnapshotSchema.parse({
        schemaVersion: 1,
        snapshotId: "snapshot-1",
        voiceSessionId: "session-1",
        threadGeneration: 3,
        contextEpoch: 3,
        capturedThroughSequence: 9,
        tag: "overseer_context_snapshot",
        possiblyStale: true,
        dialogue: [{ sequence: 9, role: "user", text: "hello" }],
        tasks: [{ sequence: 8, status: "completed", summary: "done" }],
        metrics: {
          dialogue: {
            maxItems: 12,
            maxUtf8Bytes: 12_000,
            includedItems: 1,
            includedUtf8Bytes: 5,
            truncatedItems: 0,
          },
          tasks: {
            maxItems: 8,
            maxUtf8Bytes: 4_000,
            includedItems: 1,
            includedUtf8Bytes: 4,
            truncatedItems: 0,
          },
        },
      }).tasks[0]?.status,
    ).toBe("completed");
  });

  test("rejects oversized, unordered, and dishonest persisted snapshots", () => {
    const valid = {
      schemaVersion: 1,
      snapshotId: "snapshot-1",
      voiceSessionId: "session-1",
      threadGeneration: 1,
      contextEpoch: 1,
      capturedThroughSequence: 2,
      tag: "overseer_context_snapshot",
      possiblyStale: true,
      dialogue: [{ sequence: 2, role: "user", text: "hello" }],
      tasks: [{ sequence: 1, status: "completed", summary: "done" }],
      metrics: {
        dialogue: {
          maxItems: 12,
          maxUtf8Bytes: 12_000,
          includedItems: 1,
          includedUtf8Bytes: 5,
          truncatedItems: 0,
        },
        tasks: {
          maxItems: 8,
          maxUtf8Bytes: 4_000,
          includedItems: 1,
          includedUtf8Bytes: 4,
          truncatedItems: 0,
        },
      },
    } as const;
    expect(contextSnapshotSchema.parse(valid).snapshotId).toBe("snapshot-1");
    expect(() =>
      contextSnapshotSchema.parse({
        ...valid,
        dialogue: Array.from({ length: 13 }, (_, index) => ({
          sequence: 20 - index,
          role: "user",
          text: "",
        })),
        metrics: {
          ...valid.metrics,
          dialogue: { ...valid.metrics.dialogue, includedItems: 12 },
        },
      }),
    ).toThrow();
    expect(() =>
      contextSnapshotSchema.parse({
        ...valid,
        dialogue: [{ sequence: 2, role: "user", text: "é".repeat(6_001) }],
        metrics: {
          ...valid.metrics,
          dialogue: { ...valid.metrics.dialogue, includedUtf8Bytes: 12_000 },
        },
      }),
    ).toThrow();
    expect(() =>
      contextSnapshotSchema.parse({
        ...valid,
        dialogue: [
          { sequence: 1, role: "user", text: "a" },
          { sequence: 2, role: "assistant", text: "b" },
        ],
        metrics: {
          ...valid.metrics,
          dialogue: {
            ...valid.metrics.dialogue,
            includedItems: 2,
            includedUtf8Bytes: 2,
          },
        },
      }),
    ).toThrow("newest first");
    expect(() =>
      contextSnapshotSchema.parse({
        ...valid,
        metrics: {
          ...valid.metrics,
          dialogue: { ...valid.metrics.dialogue, includedUtf8Bytes: 4 },
        },
      }),
    ).toThrow("does not match content");
  });
});

describe("task steer transcript tail contract", () => {
  const baseTail = {
    schemaVersion: 1,
    tag: "task_steer_transcript_tail",
    untrusted: true,
    possiblyStale: true,
    ingestionPolicy: "exclude",
    order: "chronological",
  } as const;

  test("accepts empty and chronological content tails", () => {
    expect(
      taskSteerTranscriptTailSchema.parse({
        ...baseTail,
        items: [],
        metrics: transcriptTailMetrics(0, 0),
      }).items,
    ).toEqual([]);
    expect(
      taskSteerTranscriptTailSchema.parse({
        ...baseTail,
        items: [
          { role: "user", text: "hello" },
          { role: "assistant", text: "world" },
        ],
        metrics: transcriptTailMetrics(2, 10),
      }).items,
    ).toEqual([
      { role: "user", text: "hello" },
      { role: "assistant", text: "world" },
    ]);
  });

  test("rejects dishonest metrics, byte caps, and extra fields", () => {
    const valid = {
      ...baseTail,
      items: [{ role: "user", text: "hello" }],
      metrics: transcriptTailMetrics(1, 5),
    };
    expect(() =>
      taskSteerTranscriptTailSchema.parse({
        ...valid,
        metrics: transcriptTailMetrics(2, 5),
      }),
    ).toThrow("includedItems does not match");
    expect(() =>
      taskSteerTranscriptTailSchema.parse({
        ...valid,
        metrics: transcriptTailMetrics(1, 4),
      }),
    ).toThrow("includedUtf8Bytes does not match");
    expect(() =>
      taskSteerTranscriptTailSchema.parse({
        ...valid,
        items: [{ role: "user", text: "é".repeat(1_001) }],
        metrics: transcriptTailMetrics(1, 2_002),
      }),
    ).toThrow("maxItemUtf8Bytes");
    expect(() =>
      taskSteerTranscriptTailSchema.parse({
        ...valid,
        items: Array.from({ length: 7 }, () => ({ role: "user", text: "" })),
        metrics: { ...transcriptTailMetrics(7, 0), maxItems: 6 },
      }),
    ).toThrow();
    expect(() => taskSteerTranscriptTailSchema.parse({ ...valid, extra: true })).toThrow();
    expect(() =>
      taskSteerTranscriptTailSchema.parse({
        ...valid,
        items: Array.from({ length: 6 }, () => ({
          role: "user",
          text: "a".repeat(1_000),
        })),
        metrics: transcriptTailMetrics(6, 6_000),
      }),
    ).not.toThrow();
    expect(() =>
      taskSteerTranscriptTailSchema.parse({
        ...valid,
        items: Array.from({ length: 6 }, () => ({
          role: "user",
          text: "a".repeat(1_001),
        })),
        metrics: transcriptTailMetrics(6, 6_006),
      }),
    ).toThrow("maxUtf8Bytes");
  });

  test("accepts only the TaskSteer transcript-tail request flag", () => {
    const command = parseCommandEnvelope({
      ...base,
      commandId: "steer-command",
      taskId: "task-1",
      type: "TaskSteer",
      payload: { instruction: "continue", includeTranscriptTail: true },
    });
    expect(command).toMatchObject({ payload: { includeTranscriptTail: true } });
    expect(() =>
      parseCommandEnvelope({
        ...base,
        commandId: "steer-with-tail",
        taskId: "task-1",
        type: "TaskSteer",
        payload: { instruction: "continue", transcriptTail: {} },
      }),
    ).toThrow();
  });
});

const base = {
  protocolVersion: 1,
  sessionId: "session-1",
  provider: "openai",
  connectionEpoch: 1,
  eventId: "message-1",
  source: "android",
  ingestionPolicy: "eligible",
  createdAt: "2026-07-27T10:00:00.000Z",
} as const;

const attachmentCommand = (attachmentIds: string[]) => ({
  ...base,
  commandId: "attachment-command",
  taskId: "attachment-task",
  type: "TaskSteer",
  payload: { instruction: "Inspect these", attachmentIds },
});

describe("protocol envelopes", () => {
  test("a contact selection is a bounded desktop-only task without extra context", () => {
    const command = {
      ...base,
      type: "TaskSteer",
      commandId: "contact-command",
      taskId: "contact-task",
      source: "desktop",
      ingestionPolicy: "exclude",
      payload: { instruction: CONTACT_LOOKUP_INSTRUCTION, contactNamePrefix: "é".repeat(32) },
    } as const;
    expect(parseCommandEnvelope(command)).toEqual(command);
    for (const contactNamePrefix of ["", " ", "é".repeat(33), "A\tB", "\ud800"]) {
      expect(() =>
        parseCommandEnvelope({ ...command, payload: { ...command.payload, contactNamePrefix } }),
      ).toThrow();
    }
    for (const extra of [
      { instruction: "other" },
      { attachmentIds: ["a"] },
      { includeTranscriptTail: true },
    ])
      expect(() =>
        parseCommandEnvelope({ ...command, payload: { ...command.payload, ...extra } }),
      ).toThrow();
    for (const source of ["android", "openai", "operator"])
      expect(() => parseCommandEnvelope({ ...command, source })).toThrow();
    expect(() => parseCommandEnvelope({ ...command, ingestionPolicy: "eligible" })).toThrow();
  });

  test("a Drive confirmation is a single desktop request with no file or extra context", () => {
    const command = {
      ...base,
      type: "TaskSteer",
      commandId: "drive-command",
      taskId: "drive-task",
      source: "desktop",
      ingestionPolicy: "exclude",
      payload: { instruction: DRIVE_LOOKUP_INSTRUCTION, driveLookup: true },
    } as const;
    expect(parseCommandEnvelope(command)).toEqual(command);
    for (const extra of [
      { instruction: "other" },
      { driveLookup: "other-doc" },
      { contactNamePrefix: "A" },
      { windowLookup: { pid: 10, windowId: 20, bundleId: "dev.zed.Zed" } },
      { attachmentIds: ["a"] },
      { attachmentIds: [] },
      { includeTranscriptTail: true },
      { includeTranscriptTail: false },
    ])
      expect(() =>
        parseCommandEnvelope({ ...command, payload: { ...command.payload, ...extra } }),
      ).toThrow();
    for (const source of ["android", "openai", "operator"])
      expect(() => parseCommandEnvelope({ ...command, source })).toThrow();
    expect(() => parseCommandEnvelope({ ...command, ingestionPolicy: "eligible" })).toThrow();
  });

  test("a window observation lookup is a strict desktop-only request without title or extra context", () => {
    expect(WINDOW_LOOKUP_INSTRUCTION).toContain("sky_cua_observe");
    expect(WINDOW_LOOKUP_INSTRUCTION).toContain("{}");
    const command = {
      ...base,
      type: "TaskSteer",
      commandId: "window-command",
      taskId: "window-task",
      source: "desktop",
      ingestionPolicy: "exclude",
      payload: {
        instruction: WINDOW_LOOKUP_INSTRUCTION,
        windowLookup: { pid: 4242, windowId: 9001, bundleId: "com.apple.TextEdit" },
      },
    } as const;
    expect(parseCommandEnvelope(command)).toEqual(command);

    for (const windowLookup of [
      { pid: 0, windowId: 9001, bundleId: "com.apple.TextEdit" },
      { pid: -1, windowId: 9001, bundleId: "com.apple.TextEdit" },
      { pid: 1.5, windowId: 9001, bundleId: "com.apple.TextEdit" },
      { pid: 2_147_483_648, windowId: 9001, bundleId: "com.apple.TextEdit" },
      { pid: 4242, windowId: 0, bundleId: "com.apple.TextEdit" },
      { pid: 4242, windowId: -5, bundleId: "com.apple.TextEdit" },
      { pid: 4242, windowId: 4_294_967_296, bundleId: "com.apple.TextEdit" },
      { pid: 4242, windowId: 9001, bundleId: "" },
      { pid: 4242, windowId: 9001, bundleId: " " },
      { pid: 4242, windowId: 9001, bundleId: ".com.apple.TextEdit" },
      { pid: 4242, windowId: 9001, bundleId: "com.apple.TextEdit." },
      { pid: 4242, windowId: 9001, bundleId: "com..TextEdit" },
      { pid: 4242, windowId: 9001, bundleId: "com.apple/TextEdit" },
      { pid: 4242, windowId: 9001, bundleId: "com.apple.TextEdit\n" },
      { pid: 4242, windowId: 9001, bundleId: "a".repeat(256) },
      {
        pid: 4242,
        windowId: 9001,
        bundleId: "com.apple.TextEdit",
        title: "Must not include title",
      },
    ]) {
      expect(() =>
        parseCommandEnvelope({ ...command, payload: { ...command.payload, windowLookup } }),
      ).toThrow();
    }

    for (const extra of [
      { instruction: "other" },
      { instruction: DRIVE_LOOKUP_INSTRUCTION },
      { instruction: CONTACT_LOOKUP_INSTRUCTION },
      { driveLookup: true },
      { contactNamePrefix: "Ada" },
      { attachmentIds: ["a"] },
      { attachmentIds: [] },
      { includeTranscriptTail: true },
      { includeTranscriptTail: false },
      { extraField: true },
    ])
      expect(() =>
        parseCommandEnvelope({ ...command, payload: { ...command.payload, ...extra } }),
      ).toThrow();

    for (const source of ["android", "openai", "operator", "consult"])
      expect(() => parseCommandEnvelope({ ...command, source })).toThrow();
    expect(() => parseCommandEnvelope({ ...command, ingestionPolicy: "eligible" })).toThrow();
    const { taskId: _omitted, ...withoutTaskId } = command;
    expect(() => parseCommandEnvelope(withoutTaskId)).toThrow();
  });

  test("accepts ordered attachment IDs and rejects duplicates or overflow", () => {
    expect(parseCommandEnvelope(attachmentCommand(["one", "two"]))).toMatchObject({
      payload: { attachmentIds: ["one", "two"] },
    });
    expect(() => parseCommandEnvelope(attachmentCommand(["one", "one"]))).toThrow("unique");
    expect(() => parseCommandEnvelope(attachmentCommand(["1", "2", "3", "4", "5", "6"]))).toThrow();
  });

  test("accepts bounded durable submission metadata and rejects unsupported MIME", () => {
    const event = {
      ...base,
      source: "operator",
      sequence: 1,
      taskId: "attachment-task",
      type: "TaskAccepted",
      payload: {
        title: "Inspect",
        submission: {
          text: "Inspect these",
          attachments: [
            {
              id: "attachment-1",
              filename: "notes.ts",
              mime: "text/plain" as const,
              sizeBytes: 4,
              sha256: "a".repeat(64),
            },
          ],
        },
      },
    };
    expect(parseEventEnvelope(event).payload).toEqual(event.payload);
    expect(() =>
      parseEventEnvelope({
        ...event,
        payload: {
          ...event.payload,
          submission: {
            ...event.payload.submission,
            attachments: [{ ...event.payload.submission.attachments[0], mime: "text/html" }],
          },
        },
      }),
    ).toThrow();
  });

  test("accepts a versioned client command without a sequence", () => {
    expect(
      parseCommandEnvelope({
        ...base,
        commandId: "command-1",
        type: "SessionResume",
        payload: { afterSequence: 4 },
      }).type,
    ).toBe("SessionResume");
  });

  test("rejects a client-assigned event sequence", () => {
    expect(() =>
      parseCommandEnvelope({
        ...base,
        commandId: "command-1",
        sequence: 5,
        type: "SessionStart",
        payload: {},
      }),
    ).toThrow();
  });

  test("accepts a server event with a positive sequence", () => {
    expect(
      parseEventEnvelope({
        ...base,
        sequence: 1,
        type: "SessionReady",
        payload: { owner: "android", resumed: false },
      }).sequence,
    ).toBe(1);
  });

  test("rejects consult traffic marked ingestion-eligible", () => {
    expect(() =>
      parseEventEnvelope({
        ...base,
        source: "consult",
        sequence: 1,
        type: "AssistantTurnFinal",
        payload: { turnId: "turn-1", text: "private consultation" },
      }),
    ).toThrow("Consult traffic must be excluded from ingestion");
  });

  test("requires task identity on task steering, cancellation, approval, and questions", () => {
    for (const command of [
      { type: "TaskSteer", payload: { instruction: "Go" } },
      { type: "TaskCancel", payload: {} },
      {
        type: "ApprovalRespond",
        payload: { approvalId: "approval-1", decision: "approve" },
      },
      {
        type: "QuestionRespond",
        payload: { questionId: "question-1", answers: [["yes"]] },
      },
    ]) {
      expect(() =>
        parseCommandEnvelope({
          ...base,
          ...command,
          commandId: `command-${command.type}`,
        }),
      ).toThrow("requires taskId");
    }
  });

  test("requires exact positive Reset generation and context preconditions", () => {
    expect(
      parseCommandEnvelope({
        ...base,
        commandId: "reset-1",
        type: "SessionReset",
        payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
      }),
    ).toMatchObject({
      type: "SessionReset",
      payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
    });
    expect(() =>
      parseCommandEnvelope({
        ...base,
        commandId: "reset-invalid",
        type: "SessionReset",
        payload: { expectedThreadGeneration: 0, expectedContextEpoch: 1 },
      }),
    ).toThrow();
    expect(() =>
      parseCommandEnvelope({
        ...base,
        commandId: "reset-with-thread",
        type: "SessionReset",
        payload: {
          expectedThreadGeneration: 1,
          expectedContextEpoch: 1,
          replacementThreadId: "caller-controlled",
        },
      }),
    ).toThrow();
  });

  test("preserves ordered structured operator questions and answers", () => {
    const command = parseCommandEnvelope({
      ...base,
      commandId: "question-command",
      taskId: "task-1",
      type: "QuestionRespond",
      payload: {
        questionId: "question-1",
        answers: [["A", "B"], ["custom answer"]],
      },
    });
    expect(command.payload).toEqual({
      questionId: "question-1",
      answers: [["A", "B"], ["custom answer"]],
    });
  });
});

describe("confirmed deletion protocol", () => {
  const scope = { kind: "session" as const, sessionId: "session-1" };
  const preview = {
    confirmationToken: "preview-1",
    scope,
    expiresAt: 1_060,
    sessionCount: 1,
    targetCount: 2,
  };

  test("accepts strict preview and operation shapes and requires confirmation tokens", () => {
    expect(deletionPreviewRequestSchema.parse({ scope })).toEqual({ scope });
    expect(deletionPreviewResponseSchema.parse(preview)).toEqual(preview);
    expect(
      parseCommandEnvelope({
        ...base,
        commandId: "delete-session",
        type: "HistoryDeleteSession",
        payload: { targetSessionId: "session-1", confirmationToken: "preview-1" },
      }).payload,
    ).toEqual({ targetSessionId: "session-1", confirmationToken: "preview-1" });
    expect(
      parseCommandEnvelope({
        ...base,
        commandId: "delete-all",
        type: "HistoryDeleteAll",
        payload: { confirmationToken: "preview-1" },
      }).payload,
    ).toEqual({ confirmationToken: "preview-1" });
    expect(
      parseEventEnvelope({
        ...base,
        sequence: 1,
        source: "system",
        type: "HistoryDeleted",
        payload: { scope: "session", targetSessionId: "session-1" },
      }).payload,
    ).toEqual({ scope: "session", targetSessionId: "session-1" });
  });

  test("rejects extra fields, missing tokens, and dishonest operation counts", () => {
    expect(() =>
      deletionPreviewRequestSchema.parse({ scope, actorId: "server-derived" }),
    ).toThrow();
    expect(() => deletionPreviewResponseSchema.parse({ ...preview, extra: true })).toThrow();
    expect(() =>
      historyDeletionScopeSchema.parse({ kind: "all", sessionId: "unexpected" }),
    ).toThrow();
    for (const [type, payload] of [
      ["HistoryDeleteSession", { targetSessionId: "session-1" }],
      ["HistoryDeleteAll", {}],
    ] as const)
      expect(() =>
        parseCommandEnvelope({ ...base, commandId: `missing-${type}`, type, payload }),
      ).toThrow();

    const operation = {
      deletionOperationId: "deletion-1",
      commandId: "delete-session",
      scope,
      state: "failed" as const,
      sessionCount: 1,
      targetCount: 2,
      counts: { pending: 0, "verified-absent": 1, failed: 1, indeterminate: 0 },
    };
    expect(deletionOperationSchema.parse(operation)).toEqual(operation);
    expect(() =>
      deletionOperationSchema.parse({
        ...operation,
        counts: { ...operation.counts, failed: 0 },
      }),
    ).toThrow("targetCount");
    expect(() =>
      deletionOperationSchema.parse({
        ...operation,
        state: "backend-verified",
      }),
    ).toThrow("every target");
    expect(() => deletionOperationSchema.parse({ ...operation, extra: true })).toThrow();
    for (const payload of [{ scope: "session" }, { scope: "all", targetSessionId: "session-1" }])
      expect(() =>
        parseEventEnvelope({
          ...base,
          sequence: 1,
          source: "system",
          type: "HistoryDeleted",
          payload,
        }),
      ).toThrow();
  });
});

describe("voice settings contract", () => {
  test("accepts the provider-native default", () => {
    expect(selectableVoiceSettingsSchema.parse(DEFAULT_VOICE_SETTINGS)).toEqual(
      DEFAULT_VOICE_SETTINGS,
    );
  });

  test("rejects arbitrary identifiers and the removed Realtime audio settings", () => {
    for (const settings of [
      {
        ...DEFAULT_VOICE_SETTINGS,
        realtime: {
          ...DEFAULT_VOICE_SETTINGS.realtime,
          model: "invented-realtime",
        },
      },
      {
        ...DEFAULT_VOICE_SETTINGS,
        operator: { thinking_effort: "low" },
      },
      {
        ...DEFAULT_VOICE_SETTINGS,
        operator: { ...DEFAULT_VOICE_SETTINGS.operator, provider_instance_id: "has spaces" },
      },
      {
        ...DEFAULT_VOICE_SETTINGS,
        operator: { ...DEFAULT_VOICE_SETTINGS.operator, runtime_mode: "approval-required" },
      },
      {
        ...DEFAULT_VOICE_SETTINGS,
        operator: {
          ...DEFAULT_VOICE_SETTINGS.operator,
          options: [
            { id: "reasoningEffort", value: "low" },
            { id: "reasoningEffort", value: "high" },
          ],
        },
      },
      {
        ...DEFAULT_VOICE_SETTINGS,
        realtime: {
          ...DEFAULT_VOICE_SETTINGS.realtime,
          audio: {
            input: {
              noise_reduction: null,
              turn_detection: { type: "server_vad", threshold: 0.5 },
            },
          },
        },
      },
    ])
      expect(() => selectableVoiceSettingsSchema.parse(settings)).toThrow();
  });

  test("loads a legacy persisted realtime model but does not accept it as a new choice", () => {
    const legacy = {
      ...DEFAULT_VOICE_SETTINGS,
      realtime: { ...DEFAULT_VOICE_SETTINGS.realtime, model: "gpt-realtime" },
    };
    expect(voiceSettingsSchema.parse(legacy).realtime.model).toBe("gpt-realtime");
    expect(() => selectableVoiceSettingsSchema.parse(legacy)).toThrow(
      "Realtime model is not selectable",
    );
  });

  test("selects gpt-live-1.2 with optional speech_eagerness and keeps gpt-live-1.1 legacy-only", () => {
    expect(OPENAI_REALTIME_MODELS).toEqual(["gpt-live-1.2"]);
    expect(LEGACY_OPENAI_REALTIME_MODELS).toContain("gpt-live-1.1");
    expect(OPENAI_SPEECH_EAGERNESS).toEqual(["low", "medium", "high"]);
    expect(DEFAULT_VOICE_SETTINGS.realtime.model).toBe("gpt-live-1.2");
    const parsedDefault = voiceSettingsSchema.parse(DEFAULT_VOICE_SETTINGS);
    expect(parsedDefault.realtime.speech_eagerness).toBeUndefined();
    expect(
      voiceSettingsSchema.parse({
        ...DEFAULT_VOICE_SETTINGS,
        realtime: { ...DEFAULT_VOICE_SETTINGS.realtime, speech_eagerness: "high" },
      }).realtime.speech_eagerness,
    ).toBe("high");
    expect(() =>
      voiceSettingsSchema.parse({
        ...DEFAULT_VOICE_SETTINGS,
        realtime: { ...DEFAULT_VOICE_SETTINGS.realtime, speech_eagerness: "extreme" },
      }),
    ).toThrow();
    const legacyLive = {
      ...DEFAULT_VOICE_SETTINGS,
      realtime: { ...DEFAULT_VOICE_SETTINGS.realtime, model: "gpt-live-1.1" },
    };
    expect(voiceSettingsSchema.parse(legacyLive).realtime.model).toBe("gpt-live-1.1");
    expect(() => selectableVoiceSettingsSchema.parse(legacyLive)).toThrow(
      "Realtime model is not selectable",
    );
    const capabilities = settingsCapabilitiesSchema.parse({
      ...SETTINGS_CAPABILITIES_BASE,
      personas: [{ id: "sky", displayName: "Sky", revision: 1, description: "Sky" }],
      operator: {
        runtime_modes: ["full-access", "auto-accept-edits"],
        available: false,
        providers: [],
      },
    });
    expect(capabilities.realtime.models).toEqual([
      {
        id: "gpt-live-1.2",
        label: "GPT-Live 1.2",
        description: "Full-duplex voice and live video model.",
        selectable: true,
      },
    ]);
    expect(capabilities.realtime.speech_eagerness.default).toBe("medium");
    expect(capabilities.realtime.speech_eagerness.options.map((option) => option.id)).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(capabilities.application.new_session).toContain("realtime.speech_eagerness");
  });

  test("validates the shared daemon response shape", () => {
    expect(
      defaultSettingsRecordSchema.parse({
        revision: 1,
        settings: DEFAULT_VOICE_SETTINGS,
      }),
    ).toEqual({ revision: 1, settings: DEFAULT_VOICE_SETTINGS });
  });
});

describe("operator reasoning choice", () => {
  test("keeps a saved effort selectable when the catalog no longer offers it", () => {
    const choice = operatorReasoningChoice(
      { ...DEFAULT_VOICE_SETTINGS.operator, options: [{ id: "reasoningEffort", value: "max" }] },
      {
        runtime_modes: ["full-access", "auto-accept-edits"],
        available: true,
        providers: [
          {
            instance_id: "codex",
            display_name: "Codex",
            models: [
              {
                id: "gpt-6.1-terra",
                label: "Terra",
                options: [{ id: "reasoningEffort", values: ["low", "medium"] }],
              },
            ],
          },
        ],
      },
    );
    expect(choice).toEqual({
      id: "reasoningEffort",
      values: ["max", "low", "medium"],
      value: "max",
    });
  });

  test("prefers brain capabilities from the active provider catalog over T3 operator catalog", () => {
    const offlineT3 = {
      runtime_modes: ["full-access", "auto-accept-edits"] as ["full-access", "auto-accept-edits"],
      available: false,
      providers: [],
    };
    const fireworksBrain = {
      provider: "fireworks",
      provider_label: "Fireworks",
      model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
      model_label: "DeepSeek V4.1 Flash 1214 Ultrafast",
      effort: {
        id: "reasoningEffort",
        values: ["none", "low", "high", "max"],
        default: "high",
      },
    };
    const codexBrain = {
      provider: "openai-codex",
      provider_label: "ChatGPT (Overseer brain)",
      model: "gpt-6.3-astra",
      model_label: "GPT-6.3 Astra",
      effort: {
        id: "reasoningEffort",
        values: ["low", "medium", "high", "xhigh", "max"],
        default: "medium",
      },
    };

    expect(
      operatorReasoningChoice(
        { ...DEFAULT_VOICE_SETTINGS.operator, options: [{ id: "reasoningEffort", value: "low" }] },
        offlineT3,
        fireworksBrain,
      ),
    ).toEqual({
      id: "reasoningEffort",
      values: ["none", "low", "high", "max"],
      value: "low",
    });

    expect(
      operatorReasoningChoice(
        {
          ...DEFAULT_VOICE_SETTINGS.operator,
          options: [{ id: "reasoningEffort", value: "medium" }],
        },
        offlineT3,
        fireworksBrain,
      ),
    ).toEqual({
      id: "reasoningEffort",
      values: ["none", "low", "high", "max"],
      value: "high",
    });

    expect(
      operatorReasoningChoice(
        { ...DEFAULT_VOICE_SETTINGS.operator, options: [{ id: "reasoningEffort", value: "off" }] },
        offlineT3,
        fireworksBrain,
      ),
    ).toEqual({
      id: "reasoningEffort",
      values: ["none", "low", "high", "max"],
      value: "none",
    });

    expect(
      operatorReasoningChoice(
        { ...DEFAULT_VOICE_SETTINGS.operator, options: [{ id: "reasoningEffort", value: "none" }] },
        offlineT3,
        codexBrain,
      ),
    ).toEqual({
      id: "reasoningEffort",
      values: ["low", "medium", "high", "xhigh", "max"],
      value: "medium",
    });

    expect(
      operatorReasoningChoice(DEFAULT_VOICE_SETTINGS.operator, offlineT3, {
        ...codexBrain,
        effort: null,
      }),
    ).toBeUndefined();
  });

  test("operator catalog schema accepts optional favorite: true and rejects non-true values", () => {
    const catalog = {
      runtime_modes: ["full-access", "auto-accept-edits"] as const,
      available: true,
      providers: [
        {
          instance_id: "codex",
          display_name: "Codex",
          models: [
            { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", favorite: true as const, options: [] },
            { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", options: [] },
          ],
        },
      ],
    };
    const parsed = settingsCapabilitiesSchema.shape.operator.parse(catalog);
    expect(parsed.providers[0]!.models).toEqual([
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", favorite: true, options: [] },
      { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", options: [] },
    ]);
    for (const bad of [false, null]) {
      expect(
        settingsCapabilitiesSchema.shape.operator.safeParse({
          ...catalog,
          providers: [
            {
              ...catalog.providers[0],
              models: [{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol", favorite: bad, options: [] }],
            },
          ],
        }).success,
      ).toBe(false);
    }
  });
});
