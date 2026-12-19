import { z } from "zod";

const unitIntervalSchema = z.number().finite().min(0).max(1);

export const analysisOmissionReasonSchema = z.enum([
  "budget",
  "evicted",
  "redacted",
  "unavailable",
]);
export type AnalysisOmissionReason = z.infer<typeof analysisOmissionReasonSchema>;

export const analysisOmissionSchema = z.strictObject({
  field: z.string().min(1).max(160),
  reason: analysisOmissionReasonSchema,
  omittedCount: z.number().int().nonnegative().optional(),
  totalCount: z.number().int().nonnegative().optional(),
  retrieveWith: z.string().min(1).max(200).optional(),
});
export type AnalysisOmission = z.infer<typeof analysisOmissionSchema>;

export const analysisProvenanceSchema = z.enum(["observed", "estimated", "simulated", "unknown"]);
export type AnalysisProvenance = z.infer<typeof analysisProvenanceSchema>;

export const analysisCompanionViewSchema = z.enum(["live", "timeline", "inspector"]);
export type AnalysisCompanionView = z.infer<typeof analysisCompanionViewSchema>;

export const analysisSelectionSourceSchema = z.enum(["user", "assistant", "auto"]);
export type AnalysisSelectionSource = z.infer<typeof analysisSelectionSourceSchema>;

export const analysisDecisionAlternativeSchema = z.strictObject({
  choice: z.string().min(1).max(160),
  probability: unitIntervalSchema.nullable().optional(),
  selected: z.boolean().optional(),
  rationale: z.string().max(400).optional(),
});
export type AnalysisDecisionAlternative = z.infer<typeof analysisDecisionAlternativeSchema>;

export const analysisDecisionRecordSchema = z.strictObject({
  decisionId: z.string().min(1).max(576).optional(),
  kind: z.string().min(1).max(120),
  label: z.string().min(1).max(200).optional(),
  chosen: z.string().min(1).max(160),
  confidence: unitIntervalSchema.nullable().optional(),
  threshold: unitIntervalSchema.nullable().optional(),
  alternatives: z.array(analysisDecisionAlternativeSchema).max(16),
  provenance: analysisProvenanceSchema,
  summary: z.string().max(600).optional(),
  timestampMs: z.number().int().nonnegative().optional(),
});
export type AnalysisDecisionRecord = z.infer<typeof analysisDecisionRecordSchema>;

export const analysisToolGateStatusSchema = z.enum([
  "allowed",
  "denied",
  "withheld",
  "approval",
  "cancelled",
  "failed",
  "unknown",
]);
export type AnalysisToolGateStatus = z.infer<typeof analysisToolGateStatusSchema>;

export const analysisToolExecutionRecordSchema = z.strictObject({
  executionId: z.string().min(1).max(576).optional(),
  toolName: z.string().min(1).max(160),
  gateStatus: analysisToolGateStatusSchema,
  durationMs: z.number().int().nonnegative().nullable().optional(),
  summary: z.string().max(600).optional(),
  code: z.string().max(120).optional(),
  reason: z.string().max(400).optional(),
  provenance: analysisProvenanceSchema.optional(),
  timestampMs: z.number().int().nonnegative().optional(),
});
export type AnalysisToolExecutionRecord = z.infer<typeof analysisToolExecutionRecordSchema>;

export const analysisTurnStatusSchema = z.enum([
  "completed",
  "interrupted",
  "superseded",
  "swapped",
  "failed",
  "in_progress",
  "cancelled",
  "unknown",
]);
export type AnalysisTurnStatus = z.infer<typeof analysisTurnStatusSchema>;

export const analysisTurnSummarySchema = z.strictObject({
  turnId: z.string().min(1).max(576),
  turnSeq: z.number().int().positive(),
  localTime: z.string().min(1).max(64),
  timestampMs: z.number().int().nonnegative().optional(),
  heardExcerpt: z.string().max(280),
  route: z.string().min(1).max(80).nullable().optional(),
  status: analysisTurnStatusSchema,
  interrupted: z.boolean().optional(),
  decisionConfidence: unitIntervalSchema.nullable().optional(),
  decisionProvenance: analysisProvenanceSchema.optional(),
  durationMs: z.number().int().nonnegative().nullable().optional(),
  toolCount: z.number().int().nonnegative().optional(),
  hasDeniedTool: z.boolean().optional(),
});
export type AnalysisTurnSummary = z.infer<typeof analysisTurnSummarySchema>;

export const analysisTurnRecordSchema = z.strictObject({
  turnId: z.string().min(1).max(576),
  turnSeq: z.number().int().positive(),
  localTime: z.string().min(1).max(64),
  timestampMs: z.number().int().nonnegative().optional(),
  heardTranscript: z.string().max(2000),
  responseExcerpt: z.string().max(2000).optional(),
  route: z.string().min(1).max(80).nullable().optional(),
  status: analysisTurnStatusSchema,
  interrupted: z.boolean().optional(),
  interruptionReason: z.string().max(240).optional(),
  durationMs: z.number().int().nonnegative().nullable().optional(),
  decisions: z.array(analysisDecisionRecordSchema).max(24),
  toolExecutions: z.array(analysisToolExecutionRecordSchema).max(48),
  provenance: analysisProvenanceSchema.optional(),
  omissions: z.array(analysisOmissionSchema).optional(),
});
export type AnalysisTurnRecord = z.infer<typeof analysisTurnRecordSchema>;

export const analysisMemoryRefMetadataSchema = z.strictObject({
  refId: z.string().min(1).max(160),
  source: z.string().min(1).max(80).optional(),
  score: unitIntervalSchema.nullable().optional(),
  injected: z.boolean().optional(),
  label: z.string().max(200).optional(),
});
export type AnalysisMemoryRefMetadata = z.infer<typeof analysisMemoryRefMetadataSchema>;

export const analysisMemoryProvenanceSchema = z.strictObject({
  hitCount: z.number().int().nonnegative(),
  injectedCount: z.number().int().nonnegative(),
  refs: z.array(analysisMemoryRefMetadataSchema).max(24),
  provenance: analysisProvenanceSchema,
  note: z.string().max(300).optional(),
});
export type AnalysisMemoryProvenance = z.infer<typeof analysisMemoryProvenanceSchema>;

export const analysisVisualContextAtTurnSchema = z.strictObject({
  source: z.enum(["none", "camera", "screen"]),
  active: z.boolean(),
  frameAgeMs: z.number().int().nonnegative().nullable().optional(),
  stale: z.boolean().optional(),
  freshnessLabel: z.string().max(120).optional(),
  provenance: analysisProvenanceSchema,
});
export type AnalysisVisualContextAtTurn = z.infer<typeof analysisVisualContextAtTurnSchema>;

export const analysisTaskResultTimingSchema = z.strictObject({
  taskId: z.string().min(1).max(128).optional(),
  label: z.string().max(200).optional(),
  state: z.string().min(1).max(80),
  dispatchedAtMs: z.number().int().nonnegative().optional(),
  completedAtMs: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().nullable().optional(),
  arrivedAfterTurn: z.boolean().optional(),
});
export type AnalysisTaskResultTiming = z.infer<typeof analysisTaskResultTimingSchema>;

export const analysisGroundingStateSchema = z.enum([
  "grounded",
  "partial",
  "ungrounded",
  "unknown",
]);
export type AnalysisGroundingState = z.infer<typeof analysisGroundingStateSchema>;

export const analysisContextAtTurnRecordSchema = z.strictObject({
  turnId: z.string().min(1).max(576),
  memory: analysisMemoryProvenanceSchema.nullable().optional(),
  visual: analysisVisualContextAtTurnSchema.nullable().optional(),
  instructionCategories: z.array(z.string().min(1).max(120)).max(32),
  compactionBeforeTurn: z.boolean().nullable().optional(),
  compactionNote: z.string().max(300).optional(),
  taskTimings: z.array(analysisTaskResultTimingSchema).max(16),
  grounding: analysisGroundingStateSchema,
  groundingNote: z.string().max(300).optional(),
  provenance: analysisProvenanceSchema,
  omissions: z.array(analysisOmissionSchema).max(24).optional(),
});
export type AnalysisContextAtTurnRecord = z.infer<typeof analysisContextAtTurnRecordSchema>;

export const analysisSelfQueryStageTimingSchema = z.strictObject({
  stage: z.string().min(1).max(80),
  durationMs: z.number().int().nonnegative(),
});
export type AnalysisSelfQueryStageTiming = z.infer<typeof analysisSelfQueryStageTimingSchema>;

export const analysisSelfQueryTimingSchema = z.strictObject({
  querySeq: z.number().int().nonnegative(),
  totalMs: z.number().int().nonnegative(),
  stages: z.array(analysisSelfQueryStageTimingSchema).max(16),
  recordedAtMs: z.number().int().nonnegative().optional(),
});
export type AnalysisSelfQueryTiming = z.infer<typeof analysisSelfQueryTimingSchema>;

/** Wave 2 Lane F hook for counterfactual replay/policy simulation results. */
export const analysisSimulationViewSchema = z.strictObject({
  simId: z.string().min(1).max(128),
  turnId: z.string().min(1).max(576),
  decisionId: z.string().min(1).max(576),
  method: z.enum(["recorded_score", "alternative_wording", "recorded_wording"]),
  gatePassed: z.boolean().optional(),
  kind: z.enum(["replay_decision", "simulate_policy"]),
  label: z.string().min(1).max(200),
  originalChoice: z.string().min(1).max(160),
  simulatedChoice: z.string().min(1).max(160),
  simulatedConfidence: unitIntervalSchema.optional(),
  threshold: unitIntervalSchema.optional(),
  provenance: z.literal("simulated"),
  summary: z.string().min(1).max(600),
});
export type AnalysisSimulationView = z.infer<typeof analysisSimulationViewSchema>;

/** Wave 2 Lane G hook for pinned diagnostic findings. */
export const analysisPinViewSchema = z.strictObject({
  findingId: z.string().min(1).max(128),
  turnId: z.string().min(1).max(576).optional(),
  label: z.string().min(1).max(200),
  summary: z.string().min(1).max(600),
  certainty: z.enum(["confirmed", "uncertain"]),
  pinnedAtMs: z.number().int().nonnegative(),
});
export type AnalysisPinView = z.infer<typeof analysisPinViewSchema>;

export const analysisCompanionLiveSnapshotSchema = z.strictObject({
  register: z.string().min(1).max(80).nullable(),
  standby: z.boolean(),
  liveContextUsageRatio: unitIntervalSchema.nullable(),
  desktopAccessMode: z.string().min(1).max(64),
  cameraActive: z.boolean(),
  videoSource: z.enum(["none", "camera", "screen"]),
  latestFrameAgeMs: z.number().int().nonnegative().nullable(),
  boundToolCount: z.number().int().nonnegative(),
  activeTaskCount: z.number().int().nonnegative(),
  callCostFormatted: z.string().max(120).nullable().optional(),
  callDurationFormatted: z.string().max(120).nullable().optional(),
  latestQueryTiming: analysisSelfQueryTimingSchema.nullable().optional(),
});
export type AnalysisCompanionLiveSnapshot = z.infer<typeof analysisCompanionLiveSnapshotSchema>;

/** Server -> owning client diagnostic companion state broadcast. */
export const analysisCompanionControlMessageSchema = z.strictObject({
  type: z.literal("analysis-mode.companion"),
  sessionId: z.string().min(1).max(512),
  connectionEpoch: z.number().int().positive().optional(),
  analysisEpoch: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  active: z.boolean(),
  selectedTurnId: z.string().min(1).max(576).nullable(),
  selectedView: analysisCompanionViewSchema.optional(),
  selectionSource: analysisSelectionSourceSchema.optional(),
  live: analysisCompanionLiveSnapshotSchema,
  timeline: z.array(analysisTurnSummarySchema).max(64),
  inspectedTurn: analysisTurnRecordSchema.nullable(),
  inspectedContext: analysisContextAtTurnRecordSchema.nullable(),
  simulations: z.array(analysisSimulationViewSchema).max(24).optional(),
  pins: z.array(analysisPinViewSchema).max(32).optional(),
  omissions: z.array(analysisOmissionSchema).max(32).optional(),
});
export type AnalysisCompanionControlMessage = z.infer<typeof analysisCompanionControlMessageSchema>;

/** Owning client -> server selection request to synchronize inspected turn and view. */
export const analysisSelectClientMessageSchema = z.strictObject({
  type: z.literal("analysis-mode.select"),
  requestId: z.string().trim().min(1).max(128),
  analysisEpoch: z.number().int().positive(),
  turnId: z.string().min(1).max(576).nullable(),
  view: analysisCompanionViewSchema.optional(),
});
export type AnalysisSelectClientMessage = z.infer<typeof analysisSelectClientMessageSchema>;

/** Closed set of ephemeral operations. Never forward a tool name or arbitrary arguments. */
const decisionId = z.string().min(1).max(576);
export const analysisActionClientMessageSchema = z.strictObject({
  type: z.literal("analysis-mode.action"),
  requestId: analysisSelectClientMessageSchema.shape.requestId,
  sessionId: analysisCompanionControlMessageSchema.shape.sessionId,
  connectionEpoch: z.number().int().positive(),
  analysisEpoch: analysisSelectClientMessageSchema.shape.analysisEpoch,
  revision: z.number().int().positive(),
  turnId: analysisSelectClientMessageSchema.shape.turnId,
  action: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("pin"),
      label: z.string().trim().min(1).max(80),
      summary: z.string().trim().min(1).max(360),
    }),
    z.strictObject({ kind: z.literal("discard"), findingId: z.string().min(1).max(128) }),
    z.strictObject({
      kind: z.literal("simulate_policy"),
      decisionId,
      threshold: unitIntervalSchema,
    }),
    z.strictObject({
      kind: z.literal("replay_decision"),
      decisionId,
      wording: z.string().trim().min(1).max(2000),
    }),
  ]),
});
export type AnalysisActionClientMessage = z.infer<typeof analysisActionClientMessageSchema>;
export const analysisCompanionRequestSchema = z.discriminatedUnion("type", [
  analysisSelectClientMessageSchema,
  analysisActionClientMessageSchema,
]);

/** Companion command acknowledgement; actions never enter the durable command stream. */
export const analysisSelectResultControlMessageSchema = z.strictObject({
  type: z.enum(["analysis-mode.select.result", "analysis-mode.action.result"]),
  requestId: z.string().trim().min(1).max(128),
  ok: z.boolean(),
  revision: z.number().int().nonnegative().optional(),
  reason: z.string().max(400).optional(),
});
export type AnalysisSelectResultControlMessage = z.infer<
  typeof analysisSelectResultControlMessageSchema
>;

export function emptyAnalysisCompanionLiveSnapshot(): AnalysisCompanionLiveSnapshot {
  return {
    register: null,
    standby: false,
    liveContextUsageRatio: null,
    desktopAccessMode: "off",
    cameraActive: false,
    videoSource: "none",
    latestFrameAgeMs: null,
    boundToolCount: 0,
    activeTaskCount: 0,
    callCostFormatted: null,
    callDurationFormatted: null,
    latestQueryTiming: null,
  };
}
