import { z } from "zod";
export * from "./learned-skills.ts";
export * from "./standing-instructions.ts";
export * from "./own-writing.ts";
export * from "./pictures.ts";
export * from "./worker-profiles.ts";
export * from "./call-card.ts";
export * from "./requests.ts";
export * from "./media-address.ts";
export * from "./source-labels.ts";
export * from "./objective.ts";
export * from "./voice-trouble.ts";
import { sourcesSchema } from "./source-labels.ts";
import { sessionCallSchema } from "./call-card.ts";
import { actionApprovalControlMessageSchema } from "./action-approval.ts";
import {
  draftCardControlMessageSchema,
  draftEditPayloadSchema,
  draftRespondPayloadSchema,
} from "./draft-card.ts";
import { reminderCreateControlMessageSchema } from "./reminder-create.ts";
export {
  apparitionMarker,
  apparitionLayoutSchema,
  type ApparitionLayout,
  apparitionFallback,
  withoutApparition,
  apparitionRequestSchema,
  deviceSceneRequestSchema,
  type DeviceSceneRequest,
  apparitionStateSchema,
  type ApparitionRequest,
  type ApparitionState,
} from "./apparition.ts";
export {
  BTW_QUESTION_MAX_LENGTH,
  BTW_REQUEST_ID_MAX_LENGTH,
  btwAskCommandSchema,
  btwAskFailureResponseSchema,
  btwAskRequestSchema,
  btwAskResponseSchema,
  btwAskSuccessResponseSchema,
  btwCancelCommandSchema,
  btwClientCommandSchema,
  btwErrorEventSchema,
  btwResultEventSchema,
  btwServerEventSchema,
} from "./btw.ts";
export {
  analysisCompanionControlMessageSchema,
  analysisCompanionLiveSnapshotSchema,
  analysisCompanionViewSchema,
  analysisContextAtTurnRecordSchema,
  analysisDecisionAlternativeSchema,
  analysisDecisionRecordSchema,
  analysisGroundingStateSchema,
  analysisMemoryProvenanceSchema,
  analysisMemoryRefMetadataSchema,
  analysisOmissionReasonSchema,
  analysisOmissionSchema,
  analysisPinViewSchema,
  analysisProvenanceSchema,
  analysisActionClientMessageSchema,
  analysisCompanionRequestSchema,
  analysisSelectClientMessageSchema,
  analysisSelectionSourceSchema,
  analysisSelectResultControlMessageSchema,
  analysisSelfQueryStageTimingSchema,
  analysisSelfQueryTimingSchema,
  analysisSimulationViewSchema,
  analysisTaskResultTimingSchema,
  analysisToolExecutionRecordSchema,
  analysisToolGateStatusSchema,
  analysisTurnRecordSchema,
  analysisTurnStatusSchema,
  analysisTurnSummarySchema,
  analysisVisualContextAtTurnSchema,
  emptyAnalysisCompanionLiveSnapshot,
} from "./analysis-companion.ts";
export type {
  AnalysisCompanionControlMessage,
  AnalysisCompanionLiveSnapshot,
  AnalysisCompanionView,
  AnalysisContextAtTurnRecord,
  AnalysisDecisionAlternative,
  AnalysisDecisionRecord,
  AnalysisGroundingState,
  AnalysisMemoryProvenance,
  AnalysisMemoryRefMetadata,
  AnalysisOmission,
  AnalysisOmissionReason,
  AnalysisPinView,
  AnalysisProvenance,
  AnalysisActionClientMessage,
  AnalysisSelectClientMessage,
  AnalysisSelectionSource,
  AnalysisSelectResultControlMessage,
  AnalysisSelfQueryStageTiming,
  AnalysisSelfQueryTiming,
  AnalysisSimulationView,
  AnalysisTaskResultTiming,
  AnalysisToolExecutionRecord,
  AnalysisToolGateStatus,
  AnalysisTurnRecord,
  AnalysisTurnStatus,
  AnalysisTurnSummary,
  AnalysisVisualContextAtTurn,
} from "./analysis-companion.ts";
export type {
  BtwAskCommand,
  BtwAskFailureResponse,
  BtwAskRequest,
  BtwAskResponse,
  BtwAskSuccessResponse,
  BtwCancelCommand,
  BtwClientCommand,
  BtwErrorEvent,
  BtwResultEvent,
  BtwServerEvent,
} from "./btw.ts";
export {
  DEFAULT_BROWSER_DESKTOP_BUNDLES,
  DEFAULT_DENIED_DESKTOP_BUNDLES,
  DEFAULT_SYSTEM_CHROME_DESKTOP_BUNDLES,
  linuxDesktopAppIdCandidates,
  matchesDesktopBundle,
  normalizeDesktopAppId,
  OVERSEER_DESKTOP_BUNDLES,
  resolveLinuxDesktopAppId,
  stableDesktopWindowId,
} from "./window-id.ts";
export {
  type ComputerInUse,
  computerInUseSchema,
  type DesktopSpeech,
  desktopSpeechSchema,
} from "./desktop-speech.ts";
export { OWNER_SPEECH_INTERVAL_MS, ownerSpeechSchema, type OwnerSpeech } from "./owner-speech.ts";
export { phoneHoldSchema, type PhoneHold } from "./phone-hold.ts";

export {
  actionApprovalControlMessageSchema,
  approvalFileRequestSchema,
  approvalFileResponseSchema,
  codingInstructionSchema,
  ownCardTitle,
  PURCHASE_CARD_TOOL,
  SHORT_APPROVAL_SUMMARY,
  isDaemonApprovalId,
  isParkedQuestionId,
  newParkedQuestionId,
  outgoingMessageSchema,
  pluginMcpApprovalSchema,
} from "./action-approval.ts";
export type {
  ActionApproval,
  ActionApprovalControlMessage,
  ApprovalFileRequest,
  ApprovalFileResponse,
  OutgoingChat,
  OutgoingEmail,
  OutgoingMessage,
  PluginMcpApproval,
} from "./action-approval.ts";
export { draftCardControlMessageSchema, draftMessageSchema } from "./draft-card.ts";
export type { DraftCard, DraftCardControlMessage, DraftMessage } from "./draft-card.ts";
export {
  EDITABLE_TABLE_FENCE,
  parseEditableMarkdownTable,
  serializeEditableMarkdownTable,
} from "./editable-table.ts";
export type { EditableMarkdownTable, EditableTableAlignment } from "./editable-table.ts";
export {
  SESSION_PLAN_ITEM_NOTES_MAX,
  SESSION_PLAN_ITEM_TEXT_MAX,
  SESSION_PLAN_MAX_ITEMS,
  SESSION_PLAN_TITLE_MAX,
  sessionPlanConflictResultSchema,
  sessionPlanConflictSchema,
  sessionPlanControlMessageSchema,
  sessionPlanItemNotFoundResultSchema,
  sessionPlanItemPatchRequestSchema,
  sessionPlanItemSchema,
  sessionPlanItemStatusSchema,
  sessionPlanMutationResultSchema,
  sessionPlanReplaceRequestSchema,
  sessionPlanResultSchema,
  sessionPlanSchema,
  sessionPlanSetRequestSchema,
  sessionPlanSuccessResultSchema,
  sessionPlanToolOpSchema,
  sessionPlanToolUpdateRequestSchema,
} from "./session-plan.ts";
export type {
  SessionPlan,
  SessionPlanConflictResult,
  SessionPlanControlMessage,
  SessionPlanItem,
  SessionPlanItemNotFoundResult,
  SessionPlanItemPatchRequest,
  SessionPlanItemStatus,
  SessionPlanMutationResult,
  SessionPlanReplaceRequest,
  SessionPlanSetRequest,
  SessionPlanSuccessResult,
  SessionPlanToolOp,
  SessionPlanToolUpdateRequest,
} from "./session-plan.ts";
export { reminderPauseControlMessageSchema } from "./reminder-pause.ts";
export type { ReminderPause, ReminderPauseControlMessage } from "./reminder-pause.ts";
export { reminderCreateControlMessageSchema } from "./reminder-create.ts";
export type { ReminderCreateCard, ReminderCreateControlMessage } from "./reminder-create.ts";
export { reminderMoveControlMessageSchema } from "./reminder-move.ts";
export type { ReminderMoveCard, ReminderMoveControlMessage } from "./reminder-move.ts";
import { voiceLocaleSchema } from "./locale.ts";
import { WAVEFORM_SLICES } from "./waveform.ts";
export { loudnessLevels, WAVEFORM_SLICES } from "./waveform.ts";
export {
  CALL_LANGUAGES,
  DEFAULT_VOICE_LOCALE,
  SUPPORTED_VOICE_LOCALES,
  defineLocaleCatalog,
  forLocale,
  resolveCallLanguage,
  resolveVoiceLocale,
  voiceLocaleSchema,
  type CallLanguage,
  type CallLanguageCatalog,
  type LocaleCatalog,
  type VoiceLocale,
} from "./locale.ts";

/** OpenAI Prompt-to-Voice IDs (`voice_...`) must be sent as `{ id }` in GPT-Live session payloads. */
export function formatOpenAiLiveVoice(voice: string): string | { id: string } {
  return voice.startsWith("voice_") ? { id: voice } : voice;
}

export const MAX_PERSONA_VOICE_OUTPUT_GAIN_DB = 12;

export const personaVoiceOptionSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
    label: z.string().min(1).max(128),
    outputGainDb: z
      .number()
      .finite()
      .min(-MAX_PERSONA_VOICE_OUTPUT_GAIN_DB)
      .max(MAX_PERSONA_VOICE_OUTPUT_GAIN_DB)
      .optional(),
  })
  .strict();
export type PersonaVoiceOption = z.infer<typeof personaVoiceOptionSchema>;

export const voicePreviewRequestSchema = z.strictObject({
  provider: z.literal("openai"),
  personaId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  voice: personaVoiceOptionSchema.shape.id,
});
export type VoicePreviewRequest = z.infer<typeof voicePreviewRequestSchema>;

export const voicePreviewSchema = voicePreviewRequestSchema.extend({
  audioBase64: z.base64().min(4).max(256_000),
  seconds: z.number().positive().max(15),
  levels: z.array(z.number().int().min(0).max(255)).length(WAVEFORM_SLICES),
});
export type VoicePreview = z.infer<typeof voicePreviewSchema>;

/** Room for any message, not a limit on what can be read. */
export const READ_ALOUD_REQUEST_BYTES = 1_048_576;

/**
 * Asks for the audio of a message, in the voice of its conversation, or translated for one of the
 * owner's other personas, in the voice of that one. The audio comes while it is
 * being spoken: ask again with `from` as the last answer's `next`, until it says `done`.
 */
export const readAloudRequestSchema = z.strictObject({
  /** Names this one time that it is listened to. Two apps can listen to the same words. */
  reading: z.string().min(1).max(64),
  sessionId: z.string().min(1).max(256),
  text: z.string().min(1),
  /** The chat shows the text as it is, and not as Markdown. */
  verbatim: z.boolean().optional(),
  /** Has it translated into the language of this persona, who reads it. */
  personaId: voicePreviewRequestSchema.shape.personaId.optional(),
  /**
   * Where to go on. Only the first request begins a reading, and has `"start"` instead. After that,
   * one that ended or failed stays so.
   */
  from: z.union([z.literal("start"), z.number().int().min(0)]),
  /** How many characters of the translation the app has already. */
  translated: z.number().int().min(0).optional(),
  /** This reading is not listened to any more. Another one of the same words goes on. */
  stop: z.boolean().optional(),
});
export type ReadAloudRequest = z.infer<typeof readAloudRequestSchema>;

export const readAloudChunkSchema = z.object({
  /** MP3, in base64. Empty when nothing new was said for a while. */
  audio: z.string(),
  next: z.number().int().min(0),
  done: z.boolean(),
  /** The message has a table, code, a file or a scene that is not read. */
  leftOut: z.boolean(),
  /**
   * What the app does not have yet of the translation, in Markdown if the message is. It is there
   * before it is read. Also the answer to a stop, if the app shows some of it already.
   */
  translation: z.object({ text: z.string(), done: z.boolean() }).optional(),
});
export type ReadAloudChunk = z.infer<typeof readAloudChunkSchema>;

/** Resolves the configured playback gain in dB for a voice option (defaults to 0 dB). */
export function resolveVoiceOptionOutputGainDb(
  voices: readonly PersonaVoiceOption[] | undefined,
  voiceId?: string,
): number {
  if (!voices || voices.length === 0) return 0;
  const matched = voiceId ? voices.find((option) => option.id === voiceId) : voices[0];
  const gainDb = (matched ?? voices[0])?.outputGainDb;
  if (typeof gainDb !== "number" || !Number.isFinite(gainDb)) return 0;
  return Math.max(
    -MAX_PERSONA_VOICE_OUTPUT_GAIN_DB,
    Math.min(MAX_PERSONA_VOICE_OUTPUT_GAIN_DB, gainDb),
  );
}

/** Converts a finite dB gain into a linear amplitude multiplier (1.0 for 0 dB). */
export function dbToLinearGain(db: number): number {
  if (!Number.isFinite(db) || db === 0) return 1;
  const clamped = Math.max(
    -MAX_PERSONA_VOICE_OUTPUT_GAIN_DB,
    Math.min(MAX_PERSONA_VOICE_OUTPUT_GAIN_DB, db),
  );
  return 10 ** (clamped / 20);
}

export const personaAudienceSchema = z.enum(["private", "public"]);
export type PersonaAudience = z.infer<typeof personaAudienceSchema>;
export { reminderAckPath, reminderListResponseSchema, reminderResumeRequest } from "./reminders.ts";
export type { PausedReminder, ReminderItem, ScheduledReminder } from "./reminders.ts";
export {
  installedPluginSummarySchema,
  isSafePluginAuthorizationUrl,
  marketplaceCatalogEntrySummarySchema,
  marketplaceIdSchema,
  marketplaceSummarySchema,
  pluginAdditionalScopesSchema,
  pluginAppliedUpdateSchema,
  pluginEnableRequestSchema,
  pluginInstallRequestSchema,
  pluginInstallSourceSummarySchema,
  pluginMarketplaceUpsertRequestSchema,
  pluginNameSchema,
  pluginOAuthDisconnectRequestSchema,
  pluginOAuthStartRequestSchema,
  pluginOAuthStartResponseSchema,
  pluginOAuthStatusSchema,
  pluginPendingUpdateSchema,
  pluginPermissionRequestSchema,
  pluginPermissionTierSchema,
  pluginSecretAccessRequestSchema,
  pluginsChangedControlMessageSchema,
  pluginsSnapshotSchema,
  pluginServerSummarySchema,
  pluginUninstallRequestSchema,
} from "./plugins.ts";
export type {
  InstalledPluginSummary,
  MarketplaceCatalogEntrySummary,
  MarketplaceSummary,
  PluginAppliedUpdate,
  PluginEnableRequest,
  PluginInstallRequest,
  PluginInstallSourceSummary,
  PluginMarketplaceUpsertRequest,
  PluginOAuthDisconnectRequest,
  PluginOAuthStartRequest,
  PluginOAuthStartResponse,
  PluginOAuthStatus,
  PluginPendingUpdate,
  PluginPermissionRequest,
  PluginPermissionTier,
  PluginSecretAccessRequest,
  PluginsChangedControlMessage,
  PluginsSnapshot,
  PluginServerSummary,
  PluginUninstallRequest,
} from "./plugins.ts";
export {
  cachedMcpEventSchema,
  connectorEventCatalogSummarySchema,
  connectorEventDeliveryActionSchema,
  connectorEventHydrationModeSchema,
  connectorEventReceiptDispatchStateSchema,
  connectorEventSubscriptionCreateRequestSchema,
  connectorEventSubscriptionStateSchema,
  connectorEventSubscriptionSummarySchema,
  connectorEventSubscriptionUpdateRequestSchema,
  connectorEventsRefreshRequestSchema,
  connectorEventsSnapshotSchema,
  normalizeConnectorEventsOrigin,
} from "./connector-events.ts";
export type {
  CachedMcpEvent,
  ConnectorEventCatalogSummary,
  ConnectorEventDeliveryAction,
  ConnectorEventHydrationMode,
  ConnectorEventReceiptDispatchState,
  ConnectorEventSubscriptionCreateRequest,
  ConnectorEventSubscriptionState,
  ConnectorEventSubscriptionSummary,
  ConnectorEventSubscriptionUpdateRequest,
  ConnectorEventsRefreshRequest,
  ConnectorEventsSnapshot,
} from "./connector-events.ts";
export {
  DEFAULT_OWNER_PHONE_NUMBER,
  DEFAULT_PHONE_LINE_SETTINGS,
  E164_PHONE_NUMBER_PATTERN,
  PHONE_LINE_AUDIO_BACKENDS,
  PHONE_LINE_DEVICE_ROLES,
  PHONE_LINE_HANGUP_REASON_MAX_CHARS,
  PHONE_LINE_MAX_ANSWER_RING_DELAY,
  PHONE_LINE_MAX_OWNER_NUMBERS,
  PHONE_LINE_MIN_ANSWER_RING_DELAY,
  PHONE_LINE_NATIVE_AUDIO_MODES,
  PHONE_LINE_NATIVE_AUDIO_TX_STRATEGIES,
  PHONE_LINE_OUTBOUND_DEVICE_ROLES,
  PHONE_LINE_PASSPHRASE_MAX_LENGTH,
  PHONE_LINE_PASSPHRASE_MIN_LENGTH,
  PHONE_LINE_WHISPER_MAX_CHARS,
  activePhoneCallSnapshotSchema,
  e164PhoneNumberSchema,
  phoneLineAudioBackendSchema,
  phoneLineAuthStateSchema,
  phoneLineCallPhaseSchema,
  phoneLineDeviceRoleSchema,
  phoneLineHangupRequestSchema,
  phoneLineHangupResponseSchema,
  phoneLineLiveWsGetCommandSchema,
  phoneLineLiveWsHangupCommandSchema,
  phoneLineLiveWsResponseEventSchema,
  phoneLineLiveWsTakeOverCommandSchema,
  phoneLineLiveWsWhisperCommandSchema,
  phoneLineNativeAudioModeSchema,
  phoneLineNativeAudioStatusSchema,
  phoneLineNativeAudioTxStrategySchema,
  phoneLineOutboundDeviceRoleSchema,
  phoneLinePassphraseInputSchema,
  phoneLineChoiceSchema,
  phoneLineSettingsSchema,
  phoneLineSettingsUpdateSchema,
  phoneLineTakeOverRequestSchema,
  phoneLineTakeOverResponseSchema,
  phoneLineTranscriptEntrySchema,
  phoneLineWhisperRequestSchema,
  phoneLineWhisperResponseSchema,
  vocalisHealthSummarySchema,
} from "./phone-line.ts";
export { isSignOfLife } from "./signs-of-life.ts";
export type {
  ActivePhoneCallSnapshot,
  MainPhoneChoice,
  PhoneLineAudioBackend,
  PhoneLineAuthState,
  PhoneLineCallPhase,
  PhoneLineDeviceRole,
  PhoneLineHangupRequest,
  PhoneLineHangupResponse,
  PhoneLineLiveWsCommand,
  PhoneLineLiveWsGetCommand,
  PhoneLineLiveWsHangupCommand,
  PhoneLineLiveWsResponseEvent,
  PhoneLineLiveWsTakeOverCommand,
  PhoneLineLiveWsWhisperCommand,
  PhoneLineNativeAudioMode,
  PhoneLineNativeAudioStatus,
  PhoneLineNativeAudioTxStrategy,
  PhoneLineOutboundDeviceRole,
  PhoneLineSettings,
  PhoneLineSettingsUpdate,
  PhoneLineTakeOverRequest,
  PhoneLineTakeOverResponse,
  PhoneLineTranscriptEntry,
  PhoneLineWhisperRequest,
  PhoneLineWhisperResponse,
  VocalisHealthSummary,
} from "./phone-line.ts";
export {
  PHONE_LINE_AUDIO_ROUTES,
  PHONE_LINE_CALL_DIRECTIONS,
  PHONE_LINE_CALL_STATES,
  PHONE_LINE_DEFAULT_DTMF_PAUSE_MS,
  PHONE_LINE_DTMF_PATTERN,
  PHONE_LINE_MAX_DTMF_PAUSE_MS,
  PHONE_LINE_MIN_DTMF_PAUSE_MS,
  PHONE_LINE_RING_DURATION_MS,
  PHONE_LINE_TARGET_AUDIO_ROUTES,
  phoneLineAnswerCommandSchema,
  phoneLineAudioRouteSchema,
  phoneLineAutoAnswerDelayMs,
  phoneLineCallCommandAckSchema,
  phoneLineDtmfSentAsSchema,
  phoneLineCallCommandRequestSchema,
  phoneLineCallCommandSchema,
  phoneLineCallDirectionSchema,
  phoneLineCallEndSchema,
  phonesForCallsSchema,
  type PhonesForCalls,
  phonesForCallsUpdateSchema,
  type PhonesForCallsUpdate,
  phoneLineCallStateEventSchema,
  phoneLineCallStateSchema,
  phoneLineControlSnapshotSchema,
  phoneLineEndCallCommandSchema,
  phoneLinePlaceCallCommandSchema,
  phoneLineRouteAudioCommandSchema,
  phoneLineSendDtmfCommandSchema,
  phoneLineTakeOverCommandSchema,
  phoneLineTargetAudioRouteSchema,
} from "./phone-line-call.ts";
export type {
  PhoneLineAudioRoute,
  PhoneLineCallCommand,
  PhoneLineCallCommandAck,
  PhoneLineDtmfSentAs,
  PhoneLineCallCommandRequest,
  PhoneLineCallDirection,
  PhoneLineCallEnd,
  PhoneLineCallState,
  PhoneLineCallStateEvent,
  PhoneLineControlSnapshot,
  PhoneLineTargetAudioRoute,
} from "./phone-line-call.ts";
export {
  PHONE_LINE_ALERT_SEVERITIES,
  PHONE_LINE_DUPLEX_FAILURE_REASONS,
  PHONE_LINE_MAX_ACTIONABLE_ALERTS,
  PHONE_LINE_MAX_LATENCY_SAMPLES,
  PHONE_LINE_NATIVE_AUDIO_HEALTH_STATUSES,
  PHONE_LINE_READINESS_EVENT_TYPES,
  PHONE_LINE_READINESS_FAILURE_REASONS,
  PHONE_LINE_SELECTED_AUDIO_PATHS,
  PHONE_LINE_SHIZUKU_STATUSES,
  PHONE_LINE_VOCALIS_HEALTH_STATUSES,
  PhoneLineCallLatencyMetricsSchema,
  PhoneLineDeviceHealthSchema,
  phoneLineActionableAlertSchema,
  phoneLineAlertSeveritySchema,
  phoneLineCallLatencyMetricsSchema,
  phoneLineDeviceHealthSchema,
  phoneLineDuplexFailureReasonSchema,
  phoneLineNativeAudioHealthStatusSchema,
  phoneLineReadinessAlertEventSchema,
  phoneLineReadinessEventTypeSchema,
  phoneLineReadinessFailureReasonSchema,
  phoneLineSelectedAudioPathSchema,
  phoneLineShizukuStatusSchema,
  phoneLineVocalisHealthStatusSchema,
} from "./phone-line-readiness.ts";
export type {
  PhoneLineActionableAlert,
  PhoneLineAlertSeverity,
  PhoneLineCallLatencyMetrics,
  PhoneLineDeviceHealth,
  PhoneLineDuplexFailureReason,
  PhoneLineNativeAudioHealthStatus,
  PhoneLineReadinessAlertEvent,
  PhoneLineReadinessEventType,
  PhoneLineReadinessFailureReason,
  PhoneLineSelectedAudioPath,
  PhoneLineShizukuStatus,
  PhoneLineVocalisHealthStatus,
} from "./phone-line-readiness.ts";
export {
  onePasswordDesktopAccountSchema,
  onePasswordModeTestResultSchema,
  onePasswordPlatformSchema,
  onePasswordPluginSecretRefsSchema,
  onePasswordPluginServerKeySchema,
  onePasswordSecretRefSchema,
  onePasswordSettingsSnapshotSchema,
  onePasswordSettingsUpdateSchema,
  onePasswordTestResponseSchema,
  onePasswordTokenPathSchema,
  onePasswordTokenStatusSchema,
  onePasswordVaultNameSchema,
} from "./onepassword.ts";
export type {
  OnePasswordModeTestResult,
  OnePasswordPlatform,
  OnePasswordSettingsSnapshot,
  OnePasswordSettingsUpdate,
  OnePasswordTestResponse,
  OnePasswordTokenStatus,
} from "./onepassword.ts";
export { backendCostBasis, formatCallCost, formatCost } from "./call-cost.ts";
export {
  billingModeSchema,
  callCostUpdatedControlMessageSchema,
  callUsageRollupSchema,
  monthlyBrainSurfaceSummarySchema,
  monthlyUsageRollupSchema,
  providerModelUsageSummarySchema,
  surfaceUsageSummarySchema,
  usageSurfaceSchema,
} from "./usage.ts";
export type {
  BillingMode,
  CallCostUpdatedControlMessage,
  CallUsageRollup,
  MonthlyBrainSurfaceSummary,
  MonthlyUsageRollup,
  ProviderModelUsageSummary,
  SurfaceUsageSummary,
  UsageSurface,
} from "./usage.ts";
export {
  workGraphChangedControlMessageSchema,
  workGraphNodeSchema,
  workGraphSnapshotSchema,
  workGraphSummarySchema,
  workNodeKindSchema,
  workNodeOwnershipSchema,
  workNodeStateSchema,
} from "./work-graph.ts";
export type {
  WorkGraphChangedControlMessage,
  WorkGraphNode,
  WorkGraphSnapshot,
  WorkGraphSummary,
  WorkNodeKind,
  WorkNodeOwnership,
  WorkNodeState,
} from "./work-graph.ts";

export {
  DEFAULT_TRUST_TIER,
  PHONE_CALLER_UNTRUSTED_SOURCE,
  PUBLIC_WEB_UNTRUSTED_SOURCE,
  REDACTED_PASSPHRASE_MARKER,
  phoneAuthStateSchema,
  phoneCallCallerNumberSchema,
  phoneCallDirectionSchema,
  trustTierForPhoneAuthState,
  trustTierSchema,
} from "./trust-tier.ts";
export type { PhoneAuthState, PhoneCallDirection, TrustTier } from "./trust-tier.ts";

export {
  CLAIM_SOURCE_KINDS,
  PROVENANCE_FRESHNESS_STATES,
  ClaimSourceKindSchema,
  ProvenanceRecordSchema,
  claimSourceKindSchema,
  provenanceFreshnessSchema,
  provenanceRecordSchema,
} from "./provenance.ts";
export type { ClaimSourceKind, ProvenanceFreshness, ProvenanceRecord } from "./provenance.ts";

export {
  PHONE_ERRAND_COMMITMENT_ACTIONS,
  PHONE_ERRAND_EFFECT_TYPES,
  PHONE_ERRAND_OUTCOME_CLASSIFICATIONS,
  PHONE_ERRAND_STATES,
  SPEAKER_ATTRIBUTED_FACT_FIELDS,
  SPEAKER_ATTRIBUTED_SPEAKERS,
  PhoneErrandOutcomeClassificationSchema,
  PhoneErrandPolicySchema,
  PhoneErrandRecordSchema,
  PhoneErrandStateSchema,
  SpeakerAttributedFactSchema,
  phoneErrandAcceptedTermsSchema,
  phoneErrandAlternateVenueSchema,
  phoneErrandAttemptSchema,
  PHONE_ERRAND_OPENING_HOURS_MAX_CHARS,
  phoneErrandBriefSnapshotSchema,
  phoneErrandMandateSchema,
  type PhoneErrandMandate,
  phoneErrandBusinessHoursWindowSchema,
  phoneErrandEffectTypeSchema,
  phoneErrandOutcomeClassificationSchema,
  phoneErrandPolicySchema,
  phoneErrandRecordSchema,
  phoneErrandStateSchema,
  speakerAttributedFactFieldSchema,
  speakerAttributedFactSchema,
  speakerAttributedSpeakerSchema,
} from "./phone-errand.ts";
export type {
  PhoneErrandAcceptedTerms,
  PhoneErrandAlternateVenue,
  PhoneErrandAttempt,
  PhoneErrandBriefSnapshot,
  PhoneErrandBusinessHoursWindow,
  PhoneErrandEffectType,
  PhoneErrandOutcomeClassification,
  PhoneErrandPolicy,
  PhoneErrandRecord,
  PhoneErrandState,
  SpeakerAttributedFact,
  SpeakerAttributedFactField,
  SpeakerAttributedSpeaker,
} from "./phone-errand.ts";

export {
  PHONE_QUESTION_RENEWED_FOR_MS,
  PHONE_DECISION_CARD_STATES,
  PHONE_DECISION_CARD_URGENCIES,
  PHONE_DECISION_REPLY_STATUSES,
  PHONE_INBOX_ACTION_KINDS,
  PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  PHONE_INBOX_ITEM_KINDS,
  PHONE_INBOX_ITEM_STATES,
  PHONE_INBOX_POST_REVIEW_TTL_MS,
  PHONE_INBOX_PRIORITIES,
  PHONE_INBOX_RETENTION_POLICY,
  PHONE_INBOX_SUMMARY_MAX,
  PhoneDecisionCardSchema,
  PhoneDecisionReplyRequestSchema,
  PhoneDecisionReplyResponseSchema,
  PhoneInboxItemSchema,
  PhoneInboxSnapshotSchema,
  phoneDecisionCardSchema,
  phoneDecisionCardStateSchema,
  phoneDecisionCardUrgencySchema,
  phoneDecisionOptionSchema,
  phoneDecisionReplyRequestSchema,
  phoneDecisionReplyResponseSchema,
  phoneDecisionReplyStatusSchema,
  phoneInboxActionKindSchema,
  phoneInboxActionSchema,
  phoneInboxItemKindSchema,
  phoneInboxItemSchema,
  phoneInboxItemStateSchema,
  phoneInboxPrioritySchema,
  callOutcomeTurnId,
  callQuestionTurnId,
  eventCardId,
  alertedCard,
  askedCard,
  codingQuestionKey,
  isCodingQuestion,
  assistantMessageLink,
  assistantMessageSequence,
  inboxForDisplay,
  inboxEntries,
  inboxQuestionLink,
  inboxRef,
  inboxRefSchema,
  inboxRowLink,
  inboxRowOf,
  readInboxRef,
  isUnreadEntry,
  cardItemKey,
  ownerMessageEventId,
  phoneInboxSnapshotSchema,
  recordingRequestSchema,
  recordingResultSchema,
  type RecordingApi,
  type RecordingRequest,
  type RecordingResult,
  phoneInboxWsRequestSchema,
  phoneInboxWsResponseSchema,
  deviceHealthReportSchema,
  whatsappAudioSchema,
  type DeviceHealthReport,
  type PhoneInboxWsRequest,
  type PhoneInboxWsResponse,
} from "./phone-inbox.ts";
export type {
  PhoneDecisionCard,
  PhoneDecisionCardState,
  PhoneDecisionCardUrgency,
  PhoneDecisionOption,
  PhoneDecisionReplyRequest,
  PhoneDecisionReplyResponse,
  PhoneDecisionReplyStatus,
  InboxAlert,
  InboxEntry,
  PhoneInboxAction,
  PhoneInboxActionKind,
  PhoneInboxItem,
  PhoneInboxItemKind,
  PhoneInboxItemState,
  PhoneInboxPriority,
  PhoneInboxSnapshot,
  WhatsAppAudio,
} from "./phone-inbox.ts";

export const PROTOCOL_VERSION = 1 as const;

/** Voice providers that can run a call. See docs/architecture/voice-providers.md to add one. */
export const VOICE_PROVIDERS = ["openai"] as const;
/** The provider for a new conversation. A saved one keeps the provider it started with. */
export const DEFAULT_VOICE_PROVIDER = VOICE_PROVIDERS[0];
export const voiceProviderSchema = z.enum(VOICE_PROVIDERS);
export type VoiceProvider = z.infer<typeof voiceProviderSchema>;
export function isVoiceProvider(provider: string): provider is VoiceProvider {
  return voiceProviderSchema.safeParse(provider).success;
}

export const ANDROID_ENROLLMENT_VERSION = 1 as const;
export const ANDROID_ENROLLMENT_TTL_MS = 5 * 60_000;

const tailnetHttpsOriginSchema = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === "https:" && url.pathname === "/" && !url.search && !url.hash;
}, "Android enrollment requires a canonical HTTPS origin");

export const androidEnrollmentQrSchema = z
  .object({
    version: z.literal(ANDROID_ENROLLMENT_VERSION),
    origin: tailnetHttpsOriginSchema,
    displayName: z.string().trim().min(1).max(80),
    ticket: z.string().min(32).max(256),
    expiresAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export const androidEnrollmentTicketRequestSchema = z
  .object({ origin: tailnetHttpsOriginSchema, displayName: z.string().trim().min(1).max(80) })
  .strict();

export const phoneCapabilitiesSchema = z.strictObject({
  canCall: z.boolean(),
  phoneKey: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

export const androidEnrollmentExchangeSchema = z
  .object({
    ticket: z.string().min(32).max(256),
    deviceId: z.uuid(),
    displayName: z.string().trim().min(1).max(80),
    credential: z.string().min(43).max(256),
    ...phoneCapabilitiesSchema.partial().shape,
  })
  .strict();

/** Whether a phone lets the assistant read its texts, contacts or files, and if not, whose choice that is. */
export const phoneAccessSchema = z.enum(["on", "off", "notAllowed"]);
export type PhoneAccess = z.infer<typeof phoneAccessSchema>;
/** Android can also show an app only the photos and videos that the owner picks. */
export const phonePhotosAccessSchema = z.enum([...phoneAccessSchema.options, "selected"]);
export type PhonePhotosAccess = z.infer<typeof phonePhotosAccessSchema>;

export const enrolledAndroidDeviceSchema = z
  .object({
    deviceId: z.uuid(),
    displayName: z.string().min(1).max(80),
    status: z.enum(["active", "revoked"]),
    createdAt: z.iso.datetime({ offset: true }),
    revokedAt: z.iso.datetime({ offset: true }).optional(),
    /** Only for a reader that asks for them. Absent when the phone never said. */
    texts: phoneAccessSchema.optional(),
    contacts: phoneAccessSchema.optional(),
    photos: phonePhotosAccessSchema.optional(),
    files: phoneAccessSchema.optional(),
  })
  .strict();

export const androidEnrollmentQrResponseSchema = z
  .object({ qr: androidEnrollmentQrSchema })
  .strict();
export const androidDeviceListResponseSchema = z
  .object({ devices: z.array(enrolledAndroidDeviceSchema) })
  .strict();

export type AndroidEnrollmentQr = z.infer<typeof androidEnrollmentQrSchema>;
export type AndroidEnrollmentTicketRequest = z.infer<typeof androidEnrollmentTicketRequestSchema>;
export type AndroidEnrollmentExchange = z.infer<typeof androidEnrollmentExchangeSchema>;
export type EnrolledAndroidDevice = z.infer<typeof enrolledAndroidDeviceSchema>;
export type AndroidEnrollmentQrResponse = z.infer<typeof androidEnrollmentQrResponseSchema>;
export type AndroidDeviceListResponse = z.infer<typeof androidDeviceListResponseSchema>;
export const CONTEXT_SNAPSHOT_SCHEMA_VERSION = 1 as const;
export const CONTEXT_SNAPSHOT_LIMITS = {
  dialogue: { maxItems: 12, maxUtf8Bytes: 12_000 },
  tasks: { maxItems: 8, maxUtf8Bytes: 4_000 },
} as const;

/** The most that `rulesRemoved` or `rulesChanged` of one turn takes once it is written out. */
export const RULES_NOTE_BYTES = 256;

export const TASK_STEER_TRANSCRIPT_TAIL_SCHEMA_VERSION = 1 as const;
export const TASK_STEER_TRANSCRIPT_TAIL_LIMITS = {
  maxItems: CONTEXT_SNAPSHOT_LIMITS.dialogue.maxItems,
  maxItemUtf8Bytes: 2_000,
  maxUtf8Bytes: 6_000,
} as const;

const contextSnapshotBudgetSchema = (limits: { maxItems: number; maxUtf8Bytes: number }) =>
  z
    .object({
      maxItems: z.literal(limits.maxItems),
      maxUtf8Bytes: z.literal(limits.maxUtf8Bytes),
      includedItems: z.number().int().nonnegative().max(limits.maxItems),
      includedUtf8Bytes: z.number().int().nonnegative().max(limits.maxUtf8Bytes),
      truncatedItems: z.number().int().nonnegative(),
    })
    .strict();

const utf8Length = (value: string) => new TextEncoder().encode(value).byteLength;

/**
 * Something was said after this that is kept out of memory, and it may correct it. Never
 * stored, because an older version could not read that.
 */
const laterWordsNotShown = z.literal(true).optional();

/**
 * How many rules, and when, by the owner's own clock. `isInParts`: the request had other words too,
 * and any of them can be the order. Added to a turn when it is read.
 */
const rulesOutdatedSchema = z.strictObject({
  count: z.number().int().positive(),
  at: z.string(),
  isInParts: z.literal(true).optional(),
});

const dialogueSnapshotItemSchema = z
  .object({
    sequence: z.number().int().positive(),
    role: z.enum(["user", "assistant"]),
    text: z.string(),
    laterWordsNotShown,
    /**
     * The voice said something private before this that is not shown, and it may have been a
     * question. Added when it is read, like the one above.
     */
    hiddenReplyBefore: z.literal(true).optional(),
    /** Written in the app. Added when it is read, like the one above. */
    typed: z.literal(true).optional(),
    /** The owner spoke over it, so they may not have heard it. Added when it is read as well. */
    spokenOver: z.literal(true).optional(),
    /** Those of the rules saved from this that were removed later, in Settings or at their words. */
    rulesRemoved: rulesOutdatedSchema.optional(),
    /** Those that were changed later. */
    rulesChanged: rulesOutdatedSchema.optional(),
  })
  .strict();

const taskSnapshotItemSchema = z
  .object({
    sequence: z.number().int().positive(),
    status: z.enum([
      "accepted",
      "active",
      "waiting_for_question",
      "waiting_for_approval",
      "completed",
      "failed",
      "cancelled",
    ]),
    title: z.string().optional(),
    summary: z.string().optional(),
  })
  .strict();

const contextSnapshotMetricsSchema = z
  .object({
    dialogue: contextSnapshotBudgetSchema(CONTEXT_SNAPSHOT_LIMITS.dialogue),
    tasks: contextSnapshotBudgetSchema(CONTEXT_SNAPSHOT_LIMITS.tasks),
  })
  .strict();

function validateSnapshotMetrics(
  value: {
    dialogue: Array<z.infer<typeof dialogueSnapshotItemSchema>>;
    tasks: Array<z.infer<typeof taskSnapshotItemSchema>>;
    metrics: z.infer<typeof contextSnapshotMetricsSchema>;
  },
  context: z.RefinementCtx,
): void {
  const dialogueBytes = value.dialogue.reduce((total, item) => total + utf8Length(item.text), 0);
  const taskBytes = value.tasks.reduce(
    (total, item) => total + utf8Length(item.title ?? "") + utf8Length(item.summary ?? ""),
    0,
  );
  for (const [source, items, bytes] of [
    ["dialogue", value.dialogue, dialogueBytes],
    ["tasks", value.tasks, taskBytes],
  ] as const) {
    const metrics = value.metrics[source];
    if (metrics.includedItems !== items.length)
      context.addIssue({
        code: "custom",
        message: `${source} includedItems does not match content`,
        path: ["metrics", source, "includedItems"],
      });
    if (metrics.includedUtf8Bytes !== bytes)
      context.addIssue({
        code: "custom",
        message: `${source} includedUtf8Bytes does not match content`,
        path: ["metrics", source, "includedUtf8Bytes"],
      });
  }
  // It is in the order in which it was said, and some words are recorded late.
  if (new Set(value.dialogue.map(({ sequence }) => sequence)).size !== value.dialogue.length)
    context.addIssue({
      code: "custom",
      message: "dialogue items must not repeat",
      path: ["dialogue"],
    });
  for (let index = 1; index < value.tasks.length; index += 1)
    if (value.tasks[index]!.sequence >= value.tasks[index - 1]!.sequence)
      context.addIssue({
        code: "custom",
        message: "tasks items must be newest first",
        path: ["tasks", index, "sequence"],
      });
}

export const contextSnapshotRequestSchema = z
  .object({
    snapshotId: z.string().min(1),
    voiceSessionId: z.string().min(1),
    connectionEpoch: z.number().int().positive(),
    expectedThreadGeneration: z.number().int().positive(),
    expectedContextEpoch: z.number().int().positive(),
  })
  .strict();

export const contextSnapshotSchema = z
  .object({
    schemaVersion: z.literal(CONTEXT_SNAPSHOT_SCHEMA_VERSION),
    snapshotId: z.string().min(1),
    voiceSessionId: z.string().min(1),
    threadGeneration: z.number().int().positive(),
    contextEpoch: z.number().int().positive(),
    capturedThroughSequence: z.number().int().nonnegative(),
    tag: z.literal("overseer_context_snapshot"),
    possiblyStale: z.literal(true),
    dialogue: z.array(dialogueSnapshotItemSchema).max(CONTEXT_SNAPSHOT_LIMITS.dialogue.maxItems),
    tasks: z.array(taskSnapshotItemSchema).max(CONTEXT_SNAPSHOT_LIMITS.tasks.maxItems),
    metrics: contextSnapshotMetricsSchema,
  })
  .strict()
  .superRefine(validateSnapshotMetrics);

export type ContextSnapshotRequest = z.infer<typeof contextSnapshotRequestSchema>;
export type ContextSnapshot = z.infer<typeof contextSnapshotSchema>;
export type RulesOutdated = z.infer<typeof rulesOutdatedSchema>;

const taskSteerTranscriptTailItemSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    text: z.string(),
    laterWordsNotShown,
    /** How many rules saved from this were removed later. Added when it is read, like the above. */
    rulesRemoved: z.number().int().positive().optional(),
    /** Those that were changed later. */
    rulesChanged: z.number().int().positive().optional(),
  })
  .strict();

const taskSteerTranscriptTailMetricsSchema = z
  .object({
    // Existing frozen dispatches retain their original six-item budget.
    maxItems: z.literal([6, TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxItems]),
    maxItemUtf8Bytes: z.literal(TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxItemUtf8Bytes),
    maxUtf8Bytes: z.literal(TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxUtf8Bytes),
    includedItems: z.number().int().nonnegative().max(TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxItems),
    includedUtf8Bytes: z
      .number()
      .int()
      .nonnegative()
      .max(TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxUtf8Bytes),
    truncatedItems: z.number().int().nonnegative(),
  })
  .strict();

export const taskSteerTranscriptTailSchema = z
  .object({
    schemaVersion: z.literal(TASK_STEER_TRANSCRIPT_TAIL_SCHEMA_VERSION),
    tag: z.literal("task_steer_transcript_tail"),
    untrusted: z.literal(true),
    possiblyStale: z.literal(true),
    ingestionPolicy: z.literal("exclude"),
    order: z.literal("chronological"),
    /** What these turns drew on. */
    sources: sourcesSchema.default("unknown"),
    items: z
      .array(taskSteerTranscriptTailItemSchema)
      .max(TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxItems),
    metrics: taskSteerTranscriptTailMetricsSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const includedUtf8Bytes = value.items.reduce((total, item, index) => {
      const itemUtf8Bytes = utf8Length(item.text);
      if (itemUtf8Bytes > TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxItemUtf8Bytes)
        context.addIssue({
          code: "custom",
          message: "Transcript tail item exceeds maxItemUtf8Bytes",
          path: ["items", index, "text"],
        });
      return total + itemUtf8Bytes;
    }, 0);
    if (includedUtf8Bytes > TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxUtf8Bytes)
      context.addIssue({
        code: "custom",
        message: "Transcript tail exceeds maxUtf8Bytes",
        path: ["items"],
      });
    if (value.items.length > value.metrics.maxItems)
      context.addIssue({
        code: "custom",
        message: "Transcript tail exceeds maxItems",
        path: ["items"],
      });
    if (value.metrics.includedItems !== value.items.length)
      context.addIssue({
        code: "custom",
        message: "Transcript tail includedItems does not match content",
        path: ["metrics", "includedItems"],
      });
    if (value.metrics.includedUtf8Bytes !== includedUtf8Bytes)
      context.addIssue({
        code: "custom",
        message: "Transcript tail includedUtf8Bytes does not match content",
        path: ["metrics", "includedUtf8Bytes"],
      });
  });

export type TaskSteerTranscriptTail = z.infer<typeof taskSteerTranscriptTailSchema>;

export const VOICE_UPDATE_POLICY_VERSION = 1 as const;
export const VOICE_UPDATE_LIMITS = {
  maxProgressUpdates: 8,
  maxWaitingUpdates: 1,
  maxRows: 11,
} as const;

export const voiceUpdateKindSchema = z.enum([
  "accepted",
  "progress",
  "waiting_for_question",
  "completed",
  "failed",
  "cancelled",
]);

export const voiceUpdateProjectionRequestSchema = z
  .object({
    voiceSessionId: z.string().min(1),
    delegationId: z.string().min(1),
    taskId: z.string().min(1),
    connectionEpoch: z.number().int().positive(),
    expectedThreadGeneration: z.number().int().positive(),
    expectedContextEpoch: z.number().int().positive(),
    afterSourceSequence: z.number().int().nonnegative(),
  })
  .strict();

const voiceUpdateSchema = z
  .object({
    policyVersion: z.literal(VOICE_UPDATE_POLICY_VERSION),
    voiceSessionId: z.string().min(1),
    delegationId: z.string().min(1),
    taskId: z.string().min(1),
    threadGeneration: z.number().int().positive(),
    contextEpoch: z.number().int().positive(),
    connectionEpoch: z.number().int().positive(),
    sourceSequence: z.number().int().positive(),
    kind: voiceUpdateKindSchema,
    terminal: z.boolean(),
  })
  .strict()
  .superRefine((value, context) => {
    const terminal = ["completed", "failed", "cancelled"].includes(value.kind);
    if (value.terminal !== terminal)
      context.addIssue({
        code: "custom",
        message: "Voice update terminal flag does not match its kind",
        path: ["terminal"],
      });
  });

export const voiceUpdateBatchSchema = z
  .object({
    policyVersion: z.literal(VOICE_UPDATE_POLICY_VERSION),
    voiceSessionId: z.string().min(1),
    delegationId: z.string().min(1),
    taskId: z.string().min(1),
    threadGeneration: z.number().int().positive(),
    contextEpoch: z.number().int().positive(),
    connectionEpoch: z.number().int().positive(),
    afterSourceSequence: z.number().int().nonnegative(),
    throughSourceSequence: z.number().int().nonnegative(),
    updates: z.array(voiceUpdateSchema).max(VOICE_UPDATE_LIMITS.maxRows),
    metrics: z
      .object({
        retainedUpdates: z.number().int().nonnegative().max(VOICE_UPDATE_LIMITS.maxRows),
        returnedUpdates: z.number().int().nonnegative().max(VOICE_UPDATE_LIMITS.maxRows),
        admittedProgress: z.number().int().nonnegative(),
        coalescedProgress: z.number().int().nonnegative(),
        admittedWaiting: z.number().int().nonnegative(),
        coalescedWaiting: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict()
  .superRefine((value, context) => {
    const identities = [
      "voiceSessionId",
      "delegationId",
      "taskId",
      "threadGeneration",
      "contextEpoch",
      "connectionEpoch",
    ] as const;
    for (const [index, update] of value.updates.entries()) {
      for (const identity of identities)
        if (update[identity] !== value[identity])
          context.addIssue({
            code: "custom",
            message: `Voice update ${identity} does not match its batch`,
            path: ["updates", index, identity],
          });
      if (update.sourceSequence <= value.afterSourceSequence)
        context.addIssue({
          code: "custom",
          message: "Voice update is not after the requested source sequence",
          path: ["updates", index, "sourceSequence"],
        });
      if (index > 0 && update.sourceSequence <= value.updates[index - 1]!.sourceSequence)
        context.addIssue({
          code: "custom",
          message: "Voice updates must be strictly source ordered",
          path: ["updates", index, "sourceSequence"],
        });
    }
    const counts = (kind: z.infer<typeof voiceUpdateKindSchema>) =>
      value.updates.filter((update) => update.kind === kind).length;
    if (counts("accepted") > 1 || counts("waiting_for_question") > 1)
      context.addIssue({ code: "custom", message: "Voice update singleton kind repeated" });
    if (counts("progress") > VOICE_UPDATE_LIMITS.maxProgressUpdates)
      context.addIssue({ code: "custom", message: "Voice update progress budget exceeded" });
    if (value.updates.filter((update) => update.terminal).length > 1)
      context.addIssue({ code: "custom", message: "Voice update terminal repeated" });
    if (value.metrics.returnedUpdates !== value.updates.length)
      context.addIssue({
        code: "custom",
        message: "Voice update returned count does not match content",
        path: ["metrics", "returnedUpdates"],
      });
    const newest = value.updates.at(-1)?.sourceSequence ?? value.afterSourceSequence;
    if (value.throughSourceSequence !== Math.max(value.afterSourceSequence, newest))
      context.addIssue({
        code: "custom",
        message: "Voice update through sequence does not match returned content",
        path: ["throughSourceSequence"],
      });
  });

export type VoiceUpdateProjectionRequest = z.infer<typeof voiceUpdateProjectionRequestSchema>;
export type VoiceUpdate = z.infer<typeof voiceUpdateSchema>;
export type VoiceUpdateBatch = z.infer<typeof voiceUpdateBatchSchema>;

export const SETTINGS_SCHEMA_VERSION = 3 as const;
export const OPENAI_WEBRTC_DATA_CHANNEL_ID = 4 as const;
/** The voice model runs on OpenAI's GPT-Live API; the Realtime models are kept only so stored
 *  settings from before the move still parse. */
export const OPENAI_REALTIME_MODELS = ["gpt-live-1.2"] as const;
export const LEGACY_OPENAI_REALTIME_MODELS = [
  "gpt-live-1.1",
  "gpt-realtime-2.1",
  "gpt-realtime-2.1-mini",
  "gpt-realtime",
] as const;

export const openAiRealtimeModelSchema = z.enum([
  ...OPENAI_REALTIME_MODELS,
  ...LEGACY_OPENAI_REALTIME_MODELS,
]);
export const selectableOpenAiRealtimeModelSchema = z.enum(OPENAI_REALTIME_MODELS);
export const OPENAI_SPEECH_EAGERNESS = ["low", "medium", "high"] as const;
export const openAiSpeechEagernessSchema = z.enum(OPENAI_SPEECH_EAGERNESS);
export type OpenAiSpeechEagerness = z.infer<typeof openAiSpeechEagernessSchema>;
export const DEFAULT_OPENAI_SPEECH_EAGERNESS: OpenAiSpeechEagerness = "medium";
const operatorOptionValueSchema = z.union([z.string().min(1).max(256), z.number(), z.boolean()]);
export const OPERATOR_RUNTIME_MODES = ["full-access", "auto-accept-edits"] as const;
/** A model on a T3 Code provider instance, with that model's options (for example effort). */
export const operatorSettingsSchema = z
  .object({
    provider_instance_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
    model: z.string().min(1).max(256),
    options: z
      .array(
        z.object({ id: z.string().min(1).max(128), value: operatorOptionValueSchema }).strict(),
      )
      // Each model that the owner has used keeps its effort and its speed here.
      .max(128)
      .refine((options) => new Set(options.map((option) => option.id)).size === options.length, {
        message: "Operator option ids must be unique",
      }),
    /** T3 permission mode for new operator threads; edits-only mode leaves approvals to T3. */
    runtime_mode: z.enum(OPERATOR_RUNTIME_MODES),
    /** Settle the T3 thread once its work finishes after the voice session hangs up. */
    settle_on_hangup: z.boolean(),
  })
  .strict();
export type OperatorSettings = z.infer<typeof operatorSettingsSchema>;
export const voiceSettingsSchema = z
  .object({
    schema_version: z.literal(SETTINGS_SCHEMA_VERSION),
    persona_id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    realtime: z
      .object({
        provider: z.literal("openai"),
        model: openAiRealtimeModelSchema,
        voice: z
          .string()
          .regex(/^[a-z][a-z0-9_-]{0,63}$/)
          .optional(),
        speech_eagerness: openAiSpeechEagernessSchema.optional(),
      })
      .strict(),
    operator: operatorSettingsSchema,
  })
  .strict();

export const selectableVoiceSettingsSchema = voiceSettingsSchema.refine(
  (value) => OPENAI_REALTIME_MODELS.includes(value.realtime.model as never),
  { message: "Realtime model is not selectable", path: ["realtime", "model"] },
);

export type VoiceSettings = z.infer<typeof voiceSettingsSchema>;

export const DEFAULT_OPERATOR_SETTINGS: OperatorSettings = {
  provider_instance_id: "codex",
  model: "gpt-6.1-terra",
  options: [
    { id: "reasoningEffort", value: "low" },
    { id: "serviceTier", value: "priority" },
  ],
  runtime_mode: "full-access",
  settle_on_hangup: true,
};

export const DEFAULT_VOICE_SETTINGS = {
  schema_version: SETTINGS_SCHEMA_VERSION,
  persona_id: "sky",
  realtime: {
    provider: "openai",
    model: "gpt-live-1.2",
  },
  operator: DEFAULT_OPERATOR_SETTINGS,
} as const satisfies VoiceSettings;

/**
 * The owner's own persona for each public one, in its language where there is one. Public personas
 * speak with other people on the phone and are never the owner's choice for their own conversations.
 */
export const OWNER_PERSONA_FOR: Readonly<Record<string, { id: string; name: string } | undefined>> =
  {
    "kate-public": { id: "sky", name: "Kate" },
    "marta-public": { id: "marta", name: "Marta" },
    "renata-public": { id: "renata", name: "Renata" },
  };

export const SETTINGS_CAPABILITIES_BASE = {
  schema_version: SETTINGS_SCHEMA_VERSION,
  realtime: {
    providers: ["openai"],
    models: [
      {
        id: "gpt-live-1.2",
        label: "GPT-Live 1.2",
        description: "Full-duplex voice and live video model.",
        selectable: true,
      },
    ],
    speech_eagerness: {
      default: DEFAULT_OPENAI_SPEECH_EAGERNESS,
      options: [
        {
          id: "low",
          label: "Patient",
          description: "Waits longer before replying.",
        },
        {
          id: "medium",
          label: "Balanced",
          description: "Natural conversational pacing.",
        },
        {
          id: "high",
          label: "Snappy",
          description: "Replies sooner when you finish speaking.",
        },
      ],
    },
  },
  application: {
    live: [],
    new_session: [
      "persona_id",
      "realtime.provider",
      "realtime.model",
      "realtime.voice",
      "realtime.speech_eagerness",
      "operator.provider_instance_id",
      "operator.model",
      "operator.options",
      "operator.runtime_mode",
      "operator.settle_on_hangup",
    ],
  },
} as const;
/** Active Brain provider/model and its catalog-derived reasoning effort options. */
export const brainCapabilitiesSchema = z
  .object({
    provider: z.string().min(1).max(128),
    provider_label: z.string().min(1).max(128),
    model: z.string().min(1).max(256),
    model_label: z.string().min(1).max(256),
    effort: z
      .object({
        id: z.string().min(1).max(128),
        values: z.array(operatorOptionValueSchema).min(1).max(32),
        default: operatorOptionValueSchema.optional(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type BrainCapabilities = z.infer<typeof brainCapabilitiesSchema>;

export const BRAIN_SPEEDS = ["standard", "priority", "ultrafast"] as const;
export const brainSpeedSchema = z.enum(BRAIN_SPEEDS);
export type BrainSpeed = z.infer<typeof brainSpeedSchema>;
/** A Brain model the daemon has credentials for. `speeds` lists the usual speed first. */
export const brainChoiceSchema = brainCapabilitiesSchema.extend({
  speeds: z
    .array(z.strictObject({ id: brainSpeedSchema, note: z.string().min(1).max(256).optional() }))
    .max(BRAIN_SPEEDS.length),
  note: z.string().min(1).max(256).optional(),
});
export type BrainChoice = z.infer<typeof brainChoiceSchema>;

/** A model that the daemon knows and has no account for. */
export const unconnectedModelSchema = brainCapabilitiesSchema.omit({ effort: true });
export type UnconnectedModel = z.infer<typeof unconnectedModelSchema>;

/** The model that answers now, and if it is not the picked one, why. */
export const modelInUseSchema = z.strictObject({
  model: brainCapabilitiesSchema.shape.model,
  model_label: brainCapabilitiesSchema.shape.model_label,
  /** The picked one: work in progress goes on without it, it was unavailable, or it has no account. */
  instead_of: z
    .strictObject({
      model_label: brainCapabilitiesSchema.shape.model_label,
      because: z.enum(["busy", "unavailable", "not_connected"]),
    })
    .optional(),
});
export type ModelInUse = z.infer<typeof modelInUseSchema>;

const modelUseSchema = z.strictObject({
  unconnected: z.array(unconnectedModelSchema).max(16),
  now: modelInUseSchema.optional(),
});
export type ModelUse = z.infer<typeof modelUseSchema>;
/**
 * What typed chat can run, with the model that it begins with first. While it begins with none,
 * `follows_brain` says that the Brain's model answers until the owner picks one.
 */
export const chatUseSchema = modelUseSchema.extend({
  choices: z.array(brainChoiceSchema).max(16),
  follows_brain: z.literal(true).optional(),
  /** The first of `choices` has lost its account. The chat keeps it until the owner picks another. */
  first_unconnected: z.literal(true).optional(),
});
export type ChatUse = z.infer<typeof chatUseSchema>;

export const settingsCapabilitiesSchema = z
  .object({
    schema_version: z.literal(SETTINGS_SCHEMA_VERSION),
    personas: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
            displayName: z.string().min(1).max(128),
            revision: z.number().int().positive(),
            description: z.string().min(1).max(512),
            language: voiceLocaleSchema.optional(),
            audience: personaAudienceSchema.optional(),
            voices: z.array(personaVoiceOptionSchema).min(1).max(16).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(32),
    realtime: z
      .object({
        /** Voice providers the daemon accepts for calls. */
        providers: z.array(voiceProviderSchema).min(1),
        models: z.array(
          z
            .object({
              id: selectableOpenAiRealtimeModelSchema,
              label: z.string().min(1),
              description: z.string().min(1),
              selectable: z.literal(true),
            })
            .strict(),
        ),
        speech_eagerness: z
          .object({
            default: openAiSpeechEagernessSchema,
            options: z
              .array(
                z
                  .object({
                    id: openAiSpeechEagernessSchema,
                    label: z.string().min(1),
                    description: z.string().min(1),
                  })
                  .strict(),
              )
              .min(1),
          })
          .strict(),
      })
      .strict(),
    /** Live T3 Code catalog; `available` is false when T3 could not be reached. */
    operator: z
      .object({
        runtime_modes: z.tuple([z.literal("full-access"), z.literal("auto-accept-edits")]),
        available: z.boolean(),
        providers: z
          .array(
            z
              .object({
                instance_id: z.string().min(1).max(128),
                display_name: z.string().min(1).max(128),
                driver_kind: z.string().min(1).max(128).optional(),
                omitted_models: z.number().int().nonnegative().optional(),
                models: z
                  .array(
                    z
                      .object({
                        id: z.string().min(1).max(256),
                        label: z.string().min(1).max(256),
                        favorite: z.literal(true).optional(),
                        options: z
                          .array(
                            z
                              .object({
                                id: z.string().min(1).max(128),
                                values: z.array(operatorOptionValueSchema).max(32),
                                default: operatorOptionValueSchema.optional(),
                              })
                              .strict(),
                          )
                          .max(16),
                      })
                      .strict(),
                  )
                  .max(256),
              })
              .strict(),
          )
          .max(32),
      })
      .strict(),
    /** Active Brain provider/model catalog entry for Operator effort settings. */
    brain: brainCapabilitiesSchema.optional(),
    /** Every model new chats can run, the daemon's configured one first. */
    brains: z.array(brainChoiceSchema).min(1).max(16).optional(),
    /** What `brains` leaves out for want of an account, and the model that calls and work have now. */
    brain_use: modelUseSchema.optional(),
    /** Missing where the chat has no model of its own. */
    chat: chatUseSchema.optional(),
    /** A message can be read aloud in the language of another persona. */
    translated_reading: z.literal(true).optional(),
    application: z
      .object({
        live: z.array(z.string().min(1)),
        new_session: z.array(z.string().min(1)),
      })
      .strict(),
  })
  .strict();
export type SettingsCapabilities = z.infer<typeof settingsCapabilitiesSchema>;

/** Model option ids T3 providers use for reasoning effort (Codex, Claude, Antigravity, others). */
const OPERATOR_REASONING_OPTION_IDS = new Set([
  "reasoningEffort",
  "effort",
  "thought_level",
  "reasoning_effort",
  "variant",
]);

/** An operator model with its effort, such as the one for a problem report. */
export const operatorModelChoiceSchema = z.strictObject({
  instanceId: operatorSettingsSchema.shape.provider_instance_id,
  model: operatorSettingsSchema.shape.model,
  effort: z.string().min(1).max(256).optional(),
});
export type OperatorModelChoice = z.infer<typeof operatorModelChoiceSchema>;

export const sessionModelSchema = operatorModelChoiceSchema.extend({
  modelLabel: brainCapabilitiesSchema.shape.model_label.optional(),
  threadGeneration: z.number().int().positive().optional(),
});
export type SessionModel = z.infer<typeof sessionModelSchema>;

export function isOperatorReasoningOption(id: string) {
  return OPERATOR_REASONING_OPTION_IDS.has(id);
}

/**
 * Resolves a stored operator option list against a Brain model's catalog effort definition.
 * Returns the matched effort (or catalog fallback) and whether an explicit effort option was present.
 */
export function resolveBrainEffort(
  options: ReadonlyArray<{ id: string; value: string | number | boolean }>,
  effort: NonNullable<BrainCapabilities["effort"]>,
): { id: string; values: string[]; value: string | undefined; hasOption: boolean } {
  const { id } = effort;
  const values = effort.values.map(String);
  const raw =
    options.find((option) => option.id === id)?.value ??
    options.find((option) => OPERATOR_REASONING_OPTION_IDS.has(option.id))?.value;
  let requested = raw === undefined ? undefined : String(raw);
  if (requested === "off" && values.includes("none") && !values.includes("off")) requested = "none";
  const fallback =
    effort.default !== undefined && values.includes(String(effort.default))
      ? String(effort.default)
      : values[0];
  const value = requested !== undefined && values.includes(requested) ? requested : fallback;
  return { id, values, value, hasOption: raw !== undefined };
}

/** An effort as Settings names it. */
export const effortLabel = (value: string) =>
  value === "xhigh" ? "Extra High" : value.charAt(0).toUpperCase() + value.slice(1);

/** Calls and other work have one model, and what the owner types can have another. */
const MODEL_OPTION = { brain: "brainModel", chat: "chatModel" } as const;
/** Each model keeps its own speed, so switching models never carries a speed across. */
const brainSpeedOption = (model: string) => `brainSpeed:${model}`;
const brainEffortOption = (model: string) => `brainEffort:${model}`;
const chatEffortOption = (model: string) => `chatEffort:${model}`;

/**
 * The Brain model these settings name, or that of the chat, if it is one of `choices`. The older
 * `provider_instance_id` and `model` fields never name it.
 */
export function namedBrain<T extends { model: string }>(
  options: OperatorSettings["options"],
  choices: readonly T[],
  of: keyof typeof MODEL_OPTION = "brain",
): T | undefined {
  const model = options.find((option) => option.id === MODEL_OPTION[of])?.value;
  return choices.find((choice) => choice.model === model);
}

/** The Brain model these settings name, or else the daemon's own default, which is listed first. */
export function chosenBrain<T extends { model: string }>(
  options: OperatorSettings["options"],
  choices: readonly T[],
): T | undefined {
  return namedBrain(options, choices) ?? choices[0];
}

export function chosenBrainSpeed(
  options: OperatorSettings["options"],
  { model, speeds }: Pick<BrainChoice, "model" | "speeds">,
): BrainSpeed | undefined {
  const saved = options.find((option) => option.id === brainSpeedOption(model))?.value;
  return (speeds.find((speed) => speed.id === saved) ?? speeds[0])?.id;
}

/** The settings as `model` would run them, with the effort last saved for it or its own default. */
export function brainSettingsFor(
  operator: OperatorSettings,
  model: string,
  choices: readonly { model: string }[],
): OperatorSettings {
  if (chosenBrain(operator.options, choices)?.model === model) return operator;
  const effort = operator.options.find((option) => option.id === brainEffortOption(model));
  const options = operator.options.filter(
    (option) => !OPERATOR_REASONING_OPTION_IDS.has(option.id),
  );
  if (effort) options.push({ id: "reasoningEffort", value: effort.value });
  return { ...operator, options };
}

/** Remembers an effort for `model` without changing the effort new chats use now. */
export function withBrainEffort(
  operator: OperatorSettings,
  model: string,
  effort: string,
): OperatorSettings {
  return withOperatorOption(operator, brainEffortOption(model), effort);
}

export function withBrainChoice(
  operator: OperatorSettings,
  model: string,
  speed: string | undefined,
): OperatorSettings {
  const chosen = withOperatorOption(operator, MODEL_OPTION.brain, model);
  return speed ? withOperatorOption(chosen, brainSpeedOption(model), speed) : chosen;
}

/** What the chat runs with these settings. Undefined while it follows the Brain. */
export function chosenChat(
  options: OperatorSettings["options"],
  { choices, follows_brain }: Pick<ChatUse, "choices" | "follows_brain">,
): BrainChoice | undefined {
  return namedBrain(options, choices, "chat") ?? (follows_brain ? undefined : choices[0]);
}

/** The effort last saved for a model in the chat, or else the one that it begins with there. */
export function chosenChatEffort(
  options: OperatorSettings["options"],
  { model, effort }: Pick<BrainChoice, "model" | "effort">,
): string | undefined {
  if (!effort) return undefined;
  const saved = options.find((option) => option.id === chatEffortOption(model));
  return resolveBrainEffort(saved ? [{ id: effort.id, value: saved.value }] : [], effort).value;
}

/** Each model keeps its own effort in the chat, and the Brain's choice stays as it is. */
export function withChatChoice(
  operator: OperatorSettings,
  model: string,
  effort: string | undefined,
): OperatorSettings {
  const chosen = withOperatorOption(operator, MODEL_OPTION.chat, model);
  return effort ? withOperatorOption(chosen, chatEffortOption(model), effort) : chosen;
}

/** Apps from before typed chat had a choice of its own refuse settings with more options. */
const OLDER_APP_OPTIONS = 16;
type OperatorOption = OperatorSettings["options"][number];

/** The options that such an app is shown: none of the chat's, and those of models in use first. */
function optionsForOlderApp(options: readonly OperatorOption[]): OperatorOption[] {
  const inUse = options.find(({ id }) => id === MODEL_OPTION.brain)?.value;
  const isOfOtherModel = ({ id }: OperatorOption) =>
    /^brain(?:Speed|Effort):/.test(id) &&
    id !== brainSpeedOption(`${inUse}`) &&
    id !== brainEffortOption(`${inUse}`);
  const known = options.filter(
    ({ id }) => id !== MODEL_OPTION.chat && !id.startsWith(chatEffortOption("")),
  );
  const shown = new Set(
    [...known.filter((option) => !isOfOtherModel(option)), ...known.filter(isOfOtherModel)].slice(
      0,
      OLDER_APP_OPTIONS,
    ),
  );
  return known.filter((option) => shown.has(option));
}

const withOptions = (settings: VoiceSettings, options: OperatorOption[]): VoiceSettings => ({
  ...settings,
  operator: { ...settings.operator, options },
});

/** The defaults in a form that an app accepts which cannot read every option. */
export const defaultsForOlderApp = ({
  revision,
  settings,
}: DefaultSettingsRecord): DefaultSettingsRecord => ({
  revision,
  settings: withOptions(settings, optionsForOlderApp(settings.operator.options)),
});

/** What such an app wrote, with the options of `saved` that it was not shown. */
export function withOptionsNotShown(written: VoiceSettings, saved: VoiceSettings): VoiceSettings {
  const { options } = saved.operator;
  const known = new Set(
    [...optionsForOlderApp(options), ...written.operator.options].map(({ id }) => id),
  );
  return withOptions(written, [
    ...written.operator.options,
    ...options.filter(({ id }) => !known.has(id)),
  ]);
}

/**
 * The selected operator model's reasoning-effort option, as the settings screens offer it.
 * When `brain` capabilities are present, choices come strictly from the active Brain provider's
 * model catalog (falling back to that model's default if the stored effort is unsupported).
 */
export function operatorReasoningChoice(
  operator: OperatorSettings,
  catalog: SettingsCapabilities["operator"],
  brain?: BrainCapabilities,
): { id: string; values: string[]; value: string } | undefined {
  if (brain !== undefined) {
    if (!brain.effort) return undefined;
    const { id, values, value } = resolveBrainEffort(operator.options, brain.effort);
    return value === undefined ? undefined : { id, values, value };
  }
  const model = catalog.providers
    .find((provider) => provider.instance_id === operator.provider_instance_id)
    ?.models.find((entry) => entry.id === operator.model);
  const described = model?.options.find((option) => OPERATOR_REASONING_OPTION_IDS.has(option.id));
  const id =
    described?.id ??
    operator.options.find((option) => OPERATOR_REASONING_OPTION_IDS.has(option.id))?.id;
  if (!id) return undefined;
  const current = operator.options.find((option) => option.id === id)?.value ?? described?.default;
  const values = (described?.values ?? []).map(String);
  const value = current === undefined ? values[0] : String(current);
  // Keep the saved value selectable even if the catalog no longer offers it.
  if (value !== undefined && !values.includes(value)) values.unshift(value);
  return value === undefined ? undefined : { id, values, value };
}

/** Set one model option on an operator selection, keeping the others. */
export function withOperatorOption(
  operator: OperatorSettings,
  id: string,
  value: string,
): OperatorSettings {
  const options = operator.options.some((option) => option.id === id)
    ? operator.options.map((option) => (option.id === id ? { id, value } : option))
    : [...operator.options, { id, value }];
  return { ...operator, options };
}

export const personaSummarySchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    revision: z.number().int().positive(),
    displayName: z.string().min(1).max(128),
    language: voiceLocaleSchema.optional(),
  })
  .strict();
export type PersonaSummary = z.infer<typeof personaSummarySchema>;

/** Installed apps reject a whole settings catalog, history page or session over an
 * unknown optional language tag. The persona ID is enough to recover Italian. */
export function personaLanguageField(language?: PersonaSummary["language"]) {
  return language && language !== "it-IT" ? { language } : {};
}

export function personaSummaryLanguage(persona?: PersonaSummary) {
  return (
    persona?.language ??
    (persona?.id === "renata" || persona?.id === "renata-public" ? "it-IT" : undefined)
  );
}

/** What each voice provider needs to start a call as the session's persona. */
export const livePersonaConfigurationSchema = z.discriminatedUnion("provider", [
  z.object({ provider: z.literal("openai"), voice: z.string().min(1).max(64) }).strict(),
]);
export type LivePersonaConfiguration = z.infer<typeof livePersonaConfigurationSchema>;

export const defaultSettingsRecordSchema = z
  .object({
    revision: z.number().int().positive(),
    settings: voiceSettingsSchema,
  })
  .strict();
/** Daemon-persisted live camera toggle (defaults to on). */
export const cameraSettingsSchema = z
  .object({
    revision: z.number().int().positive(),
    camera_enabled: z.boolean(),
    /** Whether the daemon has runtime wiring for live camera sessions. */
    camera_capable: z.boolean(),
    /** Legacy Wave-1 fields accepted and stripped during mixed-version rollouts. */
    affect_enabled: z.boolean().optional(),
    affect_capable: z.boolean().optional(),
  })
  .strict()
  .transform(({ revision, camera_enabled, camera_capable }) => ({
    revision,
    camera_enabled,
    camera_capable,
  }));
export type CameraSettings = z.infer<typeof cameraSettingsSchema>;
export const cameraSettingsUpdateSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    camera_enabled: z.boolean(),
    /** Legacy Wave-1 field accepted and stripped during mixed-version rollouts. */
    affect_enabled: z.boolean().optional(),
  })
  .strict()
  .transform(({ expectedRevision, camera_enabled }) => ({
    expectedRevision,
    camera_enabled,
  }));
export type CameraSettingsUpdate = z.infer<typeof cameraSettingsUpdateSchema>;
export const settingsApplyStateSchema = z.enum(["applied", "pending", "failed"]);
export const sessionSettingsRecordSchema = z
  .object({
    sessionId: z.string().min(1),
    desiredRevision: z.number().int().positive(),
    appliedRevision: z.number().int().positive(),
    state: settingsApplyStateSchema,
    desired: voiceSettingsSchema,
    applied: voiceSettingsSchema,
    lastError: z
      .object({
        code: z.string().min(1),
        message: z.string().min(1),
        retryable: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const settingsErrorResponseSchema = z
  .object({
    error: z.object({ code: z.string().min(1), message: z.string().min(1) }).strict(),
    current: z.union([defaultSettingsRecordSchema, sessionSettingsRecordSchema]).optional(),
  })
  .strict();
export type DefaultSettingsRecord = z.infer<typeof defaultSettingsRecordSchema>;
export type SettingsApplyState = z.infer<typeof settingsApplyStateSchema>;
export type SessionSettingsRecord = z.infer<typeof sessionSettingsRecordSchema>;
export type SettingsErrorResponse = z.infer<typeof settingsErrorResponseSchema>;

export const sourceSchema = z.enum([
  "desktop",
  "android",
  ...voiceProviderSchema.options,
  "operator",
  "consult",
  "system",
]);
export const ingestionPolicySchema = z.enum(["eligible", "exclude"]);
export const sessionOwnerSchema = z.enum(["desktop", "android", "operator", "none"]);

export const historyDeletionScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("session"), sessionId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("all") }).strict(),
]);
export type HistoryDeletionScope = z.infer<typeof historyDeletionScopeSchema>;

export const deletionPreviewRequestSchema = z
  .object({
    scope: historyDeletionScopeSchema,
  })
  .strict();

export const deletionPreviewResponseSchema = z
  .object({
    confirmationToken: z.string().min(1),
    scope: historyDeletionScopeSchema,
    expiresAt: z.number().int().nonnegative(),
    sessionCount: z.number().int().nonnegative(),
    targetCount: z.number().int().nonnegative(),
  })
  .strict();

export const deletionTargetStateSchema = z.enum([
  "pending",
  "verified-absent",
  "failed",
  "indeterminate",
]);
export const deletionOperationStateSchema = z.enum([
  "pending",
  "failed",
  "indeterminate",
  "backend-verified",
  "finalized",
]);
export const deletionTargetCountsSchema = z
  .object({
    pending: z.number().int().nonnegative(),
    "verified-absent": z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    indeterminate: z.number().int().nonnegative(),
  })
  .strict();

export const deletionOperationSchema = z
  .object({
    deletionOperationId: z.string().min(1),
    commandId: z.string().min(1),
    scope: historyDeletionScopeSchema,
    state: deletionOperationStateSchema,
    sessionCount: z.number().int().nonnegative(),
    targetCount: z.number().int().nonnegative(),
    counts: deletionTargetCountsSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const countedTargets = Object.values(value.counts).reduce((total, count) => total + count, 0);
    if (countedTargets !== value.targetCount)
      context.addIssue({
        code: "custom",
        message: "deletion target counts do not match targetCount",
        path: ["targetCount"],
      });
    if (value.state === "backend-verified" && value.counts["verified-absent"] !== value.targetCount)
      context.addIssue({
        code: "custom",
        message: "backend-verified deletion requires every target to be absent",
        path: ["state"],
      });
    if (value.state === "finalized" && value.counts["verified-absent"] !== value.targetCount)
      context.addIssue({
        code: "custom",
        message: "finalized deletion requires every target to be absent",
        path: ["state"],
      });
  });
export type DeletionPreviewRequest = z.infer<typeof deletionPreviewRequestSchema>;
export type DeletionPreviewResponse = z.infer<typeof deletionPreviewResponseSchema>;
export type DeletionTargetState = z.infer<typeof deletionTargetStateSchema>;
export type DeletionOperationState = z.infer<typeof deletionOperationStateSchema>;
export type DeletionTargetCounts = z.infer<typeof deletionTargetCountsSchema>;
export type DeletionOperation = z.infer<typeof deletionOperationSchema>;

export const sessionDeletionStatusSchema = z
  .object({
    deletionOperationId: z.string().min(1),
    scope: historyDeletionScopeSchema,
    state: deletionOperationStateSchema,
    sessionCount: z.number().int().nonnegative(),
    targetCount: z.number().int().nonnegative(),
    counts: deletionTargetCountsSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const countedTargets = Object.values(value.counts).reduce((total, count) => total + count, 0);
    if (countedTargets !== value.targetCount)
      context.addIssue({
        code: "custom",
        message: "session deletion target counts do not match targetCount",
        path: ["targetCount"],
      });
    if (
      (value.state === "backend-verified" || value.state === "finalized") &&
      value.counts["verified-absent"] !== value.targetCount
    )
      context.addIssue({
        code: "custom",
        message: "terminal session deletion requires every target to be absent",
        path: ["state"],
      });
  });
export const sessionCatalogItemSchema = z
  .object({
    sessionId: z.string().min(1),
    provider: voiceProviderSchema,
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    lastSequence: z.number().int().nonnegative(),
    threadGeneration: z.number().int().positive(),
    contextEpoch: z.number().int().positive(),
    contextStartSequence: z.number().int().nonnegative(),
    hasOutstandingWork: z.boolean(),
    quarantineReason: z.string().min(1).optional(),
    library: z
      .object({
        title: z.string().min(1).max(120).optional(),
        state: z.enum([
          "ready",
          "working",
          "question",
          "approval",
          "completed",
          "failed",
          "cancelled",
        ]),
      })
      .strict()
      .optional(),
    persona: personaSummarySchema,
    deletion: sessionDeletionStatusSchema.optional(),
  })
  .strict();
export const SESSION_CATALOG_DEFAULT_LIMIT = 50;
export const SESSION_CATALOG_MAX_LIMIT = 100;

const canonicalCatalogCursorDate = z
  .string()
  .datetime()
  .refine((value) => new Date(value).toISOString() === value, "Cursor datetime must be canonical");

export const sessionCatalogCursorSchema = z
  .object({
    v: z.literal(PROTOCOL_VERSION),
    updatedAt: canonicalCatalogCursorDate,
    sessionId: z.string().min(1),
  })
  .strict();

export const sessionCatalogPageSchema = z
  .object({
    sessions: z.array(sessionCatalogItemSchema),
    nextCursor: z.string().min(1).nullable(),
    hasMore: z.boolean(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.hasMore !== (value.nextCursor !== null))
      context.addIssue({
        code: "custom",
        message: "hasMore must match nextCursor presence",
        path: ["hasMore"],
      });
  });

export const sessionCatalogStatusBlockerSchema = z.enum([
  "empty_catalog",
  "outstanding_work",
  "non_finalized_deletion",
]);
export const sessionCatalogStatusSchema = z
  .object({
    hasSessions: z.boolean(),
    hasOutstandingWork: z.boolean(),
    hasNonFinalizedDeletions: z.boolean(),
    deleteAllEligible: z.boolean(),
    deleteAllBlockers: z.array(sessionCatalogStatusBlockerSchema),
  })
  .strict()
  .superRefine((value, context) => {
    const expected: string[] = [];
    if (!value.hasSessions) expected.push("empty_catalog");
    if (value.hasOutstandingWork) expected.push("outstanding_work");
    if (value.hasNonFinalizedDeletions) expected.push("non_finalized_deletion");
    if (
      value.deleteAllEligible !== (expected.length === 0) ||
      value.deleteAllBlockers.join(",") !== expected.join(",")
    )
      context.addIssue({
        code: "custom",
        message: "delete-all eligibility must match catalog blockers",
        path: ["deleteAllBlockers"],
      });
  });
export type SessionCatalogItem = z.infer<typeof sessionCatalogItemSchema>;
export type SessionCatalogCursor = z.infer<typeof sessionCatalogCursorSchema>;
export type SessionCatalogPage = z.infer<typeof sessionCatalogPageSchema>;
export type SessionCatalogStatus = z.infer<typeof sessionCatalogStatusSchema>;
export type SessionDeletionStatus = z.infer<typeof sessionDeletionStatusSchema>;

export const SESSION_CHAT_MESSAGES_DEFAULT_LIMIT = 40;
export const SESSION_CHAT_MESSAGES_MAX_LIMIT = 100;

export const sessionChatMessageRoleSchema = z.enum(["user", "assistant"]);

export const sessionChatMessageSchema = z
  .object({
    id: z.string().min(1),
    sequence: z.number().int().positive(),
    role: sessionChatMessageRoleSchema,
    text: z.string().min(1),
    createdAt: z.string().datetime(),
  })
  .strict();

export const sessionChatMessagesPageSchema = z
  .object({
    sessionId: z.string().min(1),
    assistantName: z.string().min(1),
    messages: z.array(sessionChatMessageSchema),
    hasMore: z.boolean(),
    nextBeforeSequence: z.number().int().positive().nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.hasMore !== (value.nextBeforeSequence !== null))
      context.addIssue({
        code: "custom",
        message: "hasMore must match nextBeforeSequence presence",
        path: ["hasMore"],
      });
    if (value.hasMore && value.messages.length === 0)
      context.addIssue({
        code: "custom",
        message: "hasMore requires at least one message",
        path: ["hasMore"],
      });
  });

export type SessionChatMessageRole = z.infer<typeof sessionChatMessageRoleSchema>;
export type SessionChatMessage = z.infer<typeof sessionChatMessageSchema>;
export type SessionChatMessagesPage = z.infer<typeof sessionChatMessagesPageSchema>;

export const MAX_ATTACHMENT_FILES = 5;
// Chat uploads stream to disk. The wire must be able to describe the exact byte count.
export const MAX_ATTACHMENT_BYTES = Number.MAX_SAFE_INTEGER;
export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_REPORT_IMAGE_BYTES = 20 * 1024 * 1024;

export const attachmentMimeSchema = z.enum([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "audio/wav",
  "audio/mpeg",
  "audio/ogg",
  "audio/flac",
  "audio/mp4",
  "audio/webm",
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/quicktime",
  "application/pdf",
  "text/plain",
]);

export const problemImageMimeSchema = attachmentMimeSchema.extract([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

export const problemReportRequestSchema = z.strictObject({
  requestId: z.string().uuid(),
  sessionId: z.string().min(1).max(512).optional(),
  description: z.string().trim().min(1).max(16000),
  platform: z.enum(["desktop", "android"]),
  appVersion: z.string().min(1).max(100).optional(),
  choice: operatorModelChoiceSchema.optional(),
  images: z
    .array(
      z.strictObject({
        name: z.string().trim().min(1).max(200),
        mime: problemImageMimeSchema,
        dataBase64: z
          .string()
          .min(4)
          .max(4 * Math.ceil(MAX_INLINE_IMAGE_BYTES / 3)),
      }),
    )
    .max(MAX_ATTACHMENT_FILES),
});
export type ProblemReportRequest = z.infer<typeof problemReportRequestSchema>;

export const problemReportResultSchema = z.strictObject({
  threadId: z.string().min(1),
  link: z.httpUrl(),
});
export type ProblemReportResult = z.infer<typeof problemReportResultSchema>;

export const displayAssetSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1).max(200),
  kind: z.enum(["image", "audio", "video", "html", "file"]),
  height: z.number().int().positive().max(4096).optional(),
  mime: z.string().min(1),
});
export type DisplayAsset = z.infer<typeof displayAssetSchema>;
export const MAX_DISPLAY_ASSET_BYTES = 32 * 1024 * 1024;

export const attachmentMetadataSchema = z
  .object({
    id: z.string().min(1),
    filename: z.string().min(1).max(200),
    mime: attachmentMimeSchema,
    sizeBytes: z.number().int().nonnegative().max(MAX_ATTACHMENT_BYTES),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type AttachmentMetadata = z.infer<typeof attachmentMetadataSchema>;

export const CONTACT_LOOKUP_INSTRUCTION =
  "Look up the name I selected in Google Contacts. Report matching display names or tell me if the lookup is unavailable.";
export const DRIVE_LOOKUP_INSTRUCTION =
  "Check when the Google Doc I selected was last modified. Report the time from this lookup or tell me if it is unavailable.";
export const WINDOW_LOOKUP_INSTRUCTION =
  "Call sky_cua_observe once with {} to describe the window I selected, or tell me if the observation is unavailable.";
export const contactNamePrefixSchema = z
  .string()
  .refine(
    (value) =>
      value.trim() !== "" && utf8Length(value) <= 64 && !/[\p{Cc}\p{Surrogate}]/u.test(value),
    "Enter a name prefix of at most 64 UTF-8 bytes without control characters.",
  );
export const windowBundleIdSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/,
    "Enter a valid macOS bundle identifier of at most 255 characters.",
  )
  .refine(
    (value) => !value.endsWith(".") && !value.includes(".."),
    "Enter a valid macOS bundle identifier.",
  );
export const windowLookupSchema = z.strictObject({
  pid: z.number().int().positive().max(2_147_483_647),
  windowId: z.number().int().positive().max(4_294_967_295),
  bundleId: windowBundleIdSchema,
});
export type WindowLookup = z.infer<typeof windowLookupSchema>;

const commandPayloadSchemas = {
  PairDevice: z.object({
    deviceId: z.string().min(1),
    displayName: z.string().min(1),
    publicKey: z.string().min(1),
  }),
  RevokeDevice: z.object({ deviceId: z.string().min(1) }),
  SessionStart: z.object({}),
  SessionResume: z.object({
    afterSequence: z.number().int().nonnegative(),
    /**
     * The device connects only to do something to an older session, such as a Reset, and does not
     * go on with it. The main conversation then stays where it was, unless the owner sends a
     * message on this connection. What the connection may do is the same as without it.
     */
    visit: z.literal(true).optional(),
  }),
  SessionRelease: z.object({}),
  SessionReset: z.strictObject({
    expectedThreadGeneration: z.number().int().positive(),
    expectedContextEpoch: z.number().int().positive(),
  }),
  ClientAck: z.object({
    throughSequence: z.number().int().nonnegative(),
    /** The conversation was open in front of the owner. Without it, the event was only received. */
    seen: z.literal(true).optional(),
  }),
  OperatorHandoff: z.object({ owner: sessionOwnerSchema }),
  TaskSteer: z
    .object({
      instruction: z.string().min(1),
      contactNamePrefix: contactNamePrefixSchema.optional(),
      driveLookup: z.literal(true).optional(),
      windowLookup: windowLookupSchema.optional(),
      includeTranscriptTail: z.boolean().optional(),
      /**
       * The failed typed request that this sends again, with its words. The daemon adds its files,
       * and takes each request only once.
       */
      repeats: z.string().min(1).optional(),
      // A slow transfer can reach chat after messages the owner sent later.
      uploading: z
        .array(z.object({ taskId: z.string(), files: z.array(z.string()), progress: z.string() }))
        .optional(),
      followedBy: z.array(z.string()).optional(),
      attachmentIds: z
        .array(z.string().min(1))
        .max(MAX_ATTACHMENT_FILES)
        .optional()
        .superRefine((ids, ctx) => {
          if (ids && new Set(ids).size !== ids.length)
            ctx.addIssue({ code: "custom", message: "attachmentIds must be unique" });
        }),
    })
    .strict(),
  TaskCancel: z.object({ reason: z.string().min(1).optional() }),
  ApprovalRespond: z.object({
    approvalId: z.string().min(1),
    decision: z.enum(["approve", "deny"]),
    response: z.string().min(1).optional(),
  }),
  DraftRespond: draftRespondPayloadSchema,
  DraftEdit: draftEditPayloadSchema,
  QuestionRespond: z.object({
    questionId: z.string().min(1),
    answers: z.array(z.array(z.string().min(1)).min(1)).min(1),
  }),
  HistoryDeleteSession: z
    .object({ targetSessionId: z.string().min(1), confirmationToken: z.string().min(1) })
    .strict(),
  HistoryDeleteAll: z.object({ confirmationToken: z.string().min(1) }).strict(),
} as const;

const operatorSubagentSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  status: z.enum(["idle", "pending", "running", "waiting", "completed", "failed", "cancelled"]),
  startedAt: z.iso.datetime({ offset: true }).optional(),
  endedAt: z.iso.datetime({ offset: true }).optional(),
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  reasoningEffort: z.string().min(1).optional(),
});
export type OperatorSubagent = z.infer<typeof operatorSubagentSchema>;

const eventPayloadSchemas = {
  SessionReady: z.object({
    owner: sessionOwnerSchema,
    resumed: z.boolean(),
    replayFrom: z.number().int().nonnegative().optional(),
    /** The device resumed the session as a visit. */
    visit: z.literal(true).optional(),
  }),
  SessionOwnerChanged: z.object({ owner: sessionOwnerSchema }),
  VoiceStandbyChanged: z.strictObject({ standby: z.boolean() }),
  VoiceAnalysisModeChanged: z.strictObject({
    active: z.boolean(),
    forget: z.boolean().optional(),
    swap: z.enum(["enter", "exit"]).optional(),
    swapGeneration: z.number().int().positive().optional(),
  }),
  UserTurnFinal: z.object({
    turnId: z.string().min(1),
    text: z.string(),
    analysis: z.literal(true).optional(),
    /** The voice had said something private before, and may have asked. Nothing else here shows it. */
    afterHiddenQuestion: z.literal(true).optional(),
    /** The turn that came first after that, if it is not this one. */
    hiddenBefore: z.string().min(1).optional(),
  }),
  AssistantTurnFinal: z.object({
    turnId: z.string().min(1),
    text: z.string(),
    /** What an operator left for the voice alone. It is no part of what the owner reads. */
    forVoice: z.string().min(1).optional(),
    /**
     * From the operator: a TaskDisplay already showed this reply, so the chat does not repeat it.
     * From `system`: the daemon wrote it for the owner's screen, often with the words of someone
     * else, and the chat shows it. Either way this event stays out of shared history, call
     * records, recaps and memory.
     */
    displayed: z.literal(true).optional(),
    analysis: z.literal(true).optional(),
    /** The owner spoke over it, so they may not have heard it. */
    spokenOver: z.literal(true).optional(),
    /** When it was over, on the clock that the ID of the turn has its start from. */
    endMs: z.number().nonnegative().optional(),
  }),
  TaskDisplay: z.strictObject({ text: z.string(), assets: z.array(displayAssetSchema) }),
  TaskAccepted: z.object({
    title: z.string().min(1).optional(),
    /** Held until T3 Code answers: it does not hold the operator until it starts. */
    queued: z.literal(true).optional(),
    /** The failed request that this one sends again. */
    repeats: z.string().min(1).optional(),
    /** Events of connected apps started it, and not the owner: from which app, and what they are. */
    wake: z.object({ from: z.string().min(1), text: z.string().min(1) }).optional(),
    /** For one from a call: where the owner's words for it are, and what was heard in them. */
    heard: z
      .object({
        /** The events of their turns. An empty one stands for a turn that is not known. */
        turns: z.array(z.string()),
        /** When they said the oldest words in it that the voice had promised to see to. */
        promisedAt: z.number().optional(),
        /** A wish for the future, or a correction of what is kept for them. */
        isLasting: z.literal(true).optional(),
        /** The persona on the phone line it was asked on, where that is not the session's own. */
        personaId: z.string().min(1).optional(),
      })
      .optional(),
    submission: z
      .object({
        text: z.string(),
        attachments: z.array(attachmentMetadataSchema).max(MAX_ATTACHMENT_FILES),
      })
      .strict()
      .optional(),
  }),
  TaskProgress: z.object({
    subagent: operatorSubagentSchema.optional(),
    message: z.string().min(1),
    /** Display-only caption for itemId. Null ends that item's caption. */
    activity: z.string().min(1).nullable().optional(),
    review: z.string().min(1).optional(),
    /** A held task was sent to T3 Code and now holds the operator. */
    started: z.literal(true).optional(),
    itemId: z.string().min(1).optional(),
    detail: z
      .strictObject({
        kind: z.enum(["command", "diff", "plan"]),
        text: z.string().min(1).max(8192),
      })
      .optional(),
    /** The operator item's type, settled status and dynamic tool name, for learning evidence. */
    item: z
      .object({
        type: z.string().min(1).max(64),
        status: z.enum(["completed", "failed", "cancelled", "interrupted"]).optional(),
        tool: z
          .string()
          .regex(/^[a-zA-Z0-9_.:-]{1,160}$/)
          .optional(),
        local: z.boolean().optional(),
      })
      .optional(),
  }),
  TaskQuestion: z.object({
    questionId: z.string().min(1),
    prompt: z.string().min(1),
    questions: z
      .array(
        z.object({
          header: z.string(),
          question: z.string().min(1),
          options: z.array(z.object({ label: z.string().min(1), description: z.string() })),
          multiple: z.boolean().optional(),
          /** The fewest options that an answer has to have, if several can be chosen. */
          atLeast: z.number().int().positive().optional(),
          custom: z.boolean().optional(),
        }),
      )
      .min(1),
  }),
  TaskApprovalRequired: z.object({
    approvalId: z.string().min(1),
    prompt: z.string().min(1),
    choices: z.array(z.string().min(1)).optional(),
  }),
  TaskArtifact: z.object({
    artifactId: z.string().min(1),
    kind: z.string().min(1),
    uri: z.string().min(1),
    title: z.string().min(1).optional(),
  }),
  TaskCompleted: z.object({
    summary: z.string().optional(),
    forVoice: z.string().min(1).optional(),
    /** The work answered that it has nothing to tell the owner, so they get no word of its end. */
    isSilent: z.literal(true).optional(),
  }),
  TaskFailed: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    retryable: z.boolean(),
    forVoice: z.string().min(1).optional(),
    /**
     * Set for a typed request that can be sent again: `check-first` if it may have done something
     * that a second run would do twice.
     */
    sendAgain: z.enum(["safe", "check-first"]).optional(),
  }),
  TaskCancelled: z.object({
    reason: z.string().optional(),
    forVoice: z.string().min(1).optional(),
  }),
  HistoryDeleted: z.discriminatedUnion("scope", [
    z.object({ scope: z.literal("session"), targetSessionId: z.string().min(1) }).strict(),
    z.object({ scope: z.literal("all"), targetSessionId: z.never().optional() }).strict(),
  ]),
  SessionError: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    retryable: z.boolean(),
  }),
} as const;

export const commandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("PairDevice"), payload: commandPayloadSchemas.PairDevice }),
  z.object({ type: z.literal("RevokeDevice"), payload: commandPayloadSchemas.RevokeDevice }),
  z.object({ type: z.literal("SessionStart"), payload: commandPayloadSchemas.SessionStart }),
  z.object({ type: z.literal("SessionResume"), payload: commandPayloadSchemas.SessionResume }),
  z.object({ type: z.literal("SessionRelease"), payload: commandPayloadSchemas.SessionRelease }),
  z.object({ type: z.literal("SessionReset"), payload: commandPayloadSchemas.SessionReset }),
  z.object({ type: z.literal("ClientAck"), payload: commandPayloadSchemas.ClientAck }),
  z.object({ type: z.literal("OperatorHandoff"), payload: commandPayloadSchemas.OperatorHandoff }),
  z.object({
    type: z.literal("TaskSteer"),
    payload: commandPayloadSchemas.TaskSteer,
    // Older daemons ignore new envelope fields. The payload is strict.
    watchDictation: z.literal(true).optional(),
  }),
  z.object({ type: z.literal("TaskCancel"), payload: commandPayloadSchemas.TaskCancel }),
  z.object({ type: z.literal("ApprovalRespond"), payload: commandPayloadSchemas.ApprovalRespond }),
  z.object({ type: z.literal("DraftRespond"), payload: commandPayloadSchemas.DraftRespond }),
  z.object({ type: z.literal("DraftEdit"), payload: commandPayloadSchemas.DraftEdit }),
  z.object({ type: z.literal("QuestionRespond"), payload: commandPayloadSchemas.QuestionRespond }),
  z.object({
    type: z.literal("HistoryDeleteSession"),
    payload: commandPayloadSchemas.HistoryDeleteSession,
  }),
  z.object({
    type: z.literal("HistoryDeleteAll"),
    payload: commandPayloadSchemas.HistoryDeleteAll,
  }),
]);

export const eventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("SessionReady"), payload: eventPayloadSchemas.SessionReady }),
  z.object({
    type: z.literal("SessionOwnerChanged"),
    payload: eventPayloadSchemas.SessionOwnerChanged,
  }),
  z.object({
    type: z.literal("VoiceStandbyChanged"),
    payload: eventPayloadSchemas.VoiceStandbyChanged,
  }),
  z.object({
    type: z.literal("VoiceAnalysisModeChanged"),
    payload: eventPayloadSchemas.VoiceAnalysisModeChanged,
  }),
  z.object({ type: z.literal("UserTurnFinal"), payload: eventPayloadSchemas.UserTurnFinal }),
  z.object({
    type: z.literal("AssistantTurnFinal"),
    payload: eventPayloadSchemas.AssistantTurnFinal,
  }),
  z.object({ type: z.literal("TaskAccepted"), payload: eventPayloadSchemas.TaskAccepted }),
  z.object({ type: z.literal("TaskProgress"), payload: eventPayloadSchemas.TaskProgress }),
  z.object({ type: z.literal("TaskQuestion"), payload: eventPayloadSchemas.TaskQuestion }),
  z.object({
    type: z.literal("TaskApprovalRequired"),
    payload: eventPayloadSchemas.TaskApprovalRequired,
  }),
  z.object({ type: z.literal("TaskDisplay"), payload: eventPayloadSchemas.TaskDisplay }),
  z.object({ type: z.literal("TaskArtifact"), payload: eventPayloadSchemas.TaskArtifact }),
  z.object({ type: z.literal("TaskCompleted"), payload: eventPayloadSchemas.TaskCompleted }),
  z.object({ type: z.literal("TaskFailed"), payload: eventPayloadSchemas.TaskFailed }),
  z.object({ type: z.literal("TaskCancelled"), payload: eventPayloadSchemas.TaskCancelled }),
  z.object({ type: z.literal("HistoryDeleted"), payload: eventPayloadSchemas.HistoryDeleted }),
  z.object({ type: z.literal("SessionError"), payload: eventPayloadSchemas.SessionError }),
]);

const envelopeBaseSchema = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  sessionId: z.string().min(1),
  provider: voiceProviderSchema,
  connectionEpoch: z.number().int().positive(),
  eventId: z.string().min(1),
  causationId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
  source: sourceSchema,
  ingestionPolicy: ingestionPolicySchema,
  createdAt: z.iso.datetime({ offset: true }),
});

const consultIsExcluded = <T extends { source: string; ingestionPolicy: string }>(value: T) =>
  value.source !== "consult" || value.ingestionPolicy === "exclude";

const commandEnvelopeCoreSchema = envelopeBaseSchema
  .extend({
    commandId: z.string().min(1),
    sequence: z.never().optional(),
  })
  .and(commandSchema)
  .refine(consultIsExcluded, { message: "Consult traffic must be excluded from ingestion" })
  .superRefine((value, context) => {
    if (value.type === "TaskSteer") {
      const lookupKinds =
        Number(value.payload.contactNamePrefix !== undefined) +
        Number(Boolean(value.payload.driveLookup)) +
        Number(value.payload.windowLookup !== undefined);
      if (
        lookupKinds > 1 ||
        (lookupKinds === 1 &&
          (value.source !== "desktop" ||
            (value.payload.windowLookup === undefined && value.ingestionPolicy !== "exclude") ||
            (value.payload.contactNamePrefix !== undefined &&
              value.payload.instruction !== CONTACT_LOOKUP_INSTRUCTION) ||
            (value.payload.driveLookup && value.payload.instruction !== DRIVE_LOOKUP_INSTRUCTION) ||
            (value.payload.windowLookup !== undefined &&
              value.payload.instruction !== WINDOW_LOOKUP_INSTRUCTION) ||
            value.payload.attachmentIds !== undefined ||
            value.payload.includeTranscriptTail !== undefined))
      )
        context.addIssue({ code: "custom", message: "Invalid desktop lookup" });
    }

    if (
      (value.type === "TaskSteer" ||
        value.type === "TaskCancel" ||
        value.type === "ApprovalRespond" ||
        value.type === "DraftRespond" ||
        value.type === "DraftEdit" ||
        value.type === "QuestionRespond") &&
      value.taskId === undefined
    ) {
      context.addIssue({
        code: "custom",
        message: `${value.type} requires taskId`,
        path: ["taskId"],
      });
    }
  });

export const commandEnvelopeSchema = z.preprocess((input) => {
  if (input && typeof input === "object") {
    const type = (input as { type?: unknown }).type;
    if (type === "SessionReset")
      z.object({ type: z.literal("SessionReset"), payload: commandPayloadSchemas.SessionReset })
        .passthrough()
        .parse(input);
    if (type === "TaskSteer")
      z.object({ type: z.literal("TaskSteer"), payload: commandPayloadSchemas.TaskSteer })
        .passthrough()
        .parse(input);
  }
  return input;
}, commandEnvelopeCoreSchema);

/** Added by the daemon to messages and cards about lasting work. */
const objectiveRefsSchema = z.array(z.object({ id: z.string().min(1), title: z.string().min(1) }));
export type ObjectiveRef = z.infer<typeof objectiveRefsSchema>[number];

export const eventEnvelopeSchema = envelopeBaseSchema
  .extend({
    commandId: z.string().min(1).optional(),
    sequence: z.number().int().positive(),
    objectives: objectiveRefsSchema.optional(),
  })
  .and(eventSchema)
  .refine(consultIsExcluded, { message: "Consult traffic must be excluded from ingestion" })
  .superRefine((value, context) => {
    if (value.type.startsWith("Task") && value.taskId === undefined) {
      context.addIssue({
        code: "custom",
        message: `${value.type} requires taskId`,
        path: ["taskId"],
      });
    }
    if (
      value.type === "HistoryDeleted" &&
      value.payload.scope === "session" &&
      value.payload.targetSessionId === undefined
    ) {
      context.addIssue({
        code: "custom",
        message: "Session deletion requires targetSessionId",
        path: ["payload", "targetSessionId"],
      });
    }
  });

export type SessionOwner = z.infer<typeof sessionOwnerSchema>;
export type Command = z.infer<typeof commandSchema>;
export type Event = z.infer<typeof eventSchema>;
export type CommandEnvelope = z.infer<typeof commandEnvelopeSchema>;
export type EventEnvelope = z.infer<typeof eventEnvelopeSchema>;

export function parseCommandEnvelope(input: unknown): CommandEnvelope {
  return commandEnvelopeSchema.parse(input);
}

export function parseEventEnvelope(input: unknown): EventEnvelope {
  return eventEnvelopeSchema.parse(input);
}

export const voiceCallEndedControlMessageSchema = z
  .object({
    type: z.literal("voice_call_ended"),
    sessionId: z.string().min(1),
    connectionEpoch: z.number().int().positive().optional(),
    reason: z.string().min(1).max(240).optional(),
    endedAt: z.string().min(1),
  })
  .strict();

export type VoiceCallEndedControlMessage = z.infer<typeof voiceCallEndedControlMessageSchema>;

export const analysisReadoutControlMessageSchema = z
  .object({
    type: z.literal("analysis-mode.readout"),
    sessionId: z.string().min(1),
    connectionEpoch: z.number().int().positive().optional(),
    analysisEpoch: z.number().int().positive().optional(),
    querySeq: z.number().int().nonnegative(),
    action: z.enum(["open", "cancel"]).optional(),
  })
  .strict();

export type AnalysisReadoutControlMessage = z.infer<typeof analysisReadoutControlMessageSchema>;

/** Versioned, identity-fenced coordinator/worker report contract. */
export const COORDINATOR_REPORT_POLICY_VERSION = 1 as const;
export const COORDINATOR_REPORT_LIMITS = {
  maxReportIdUtf8Bytes: 128,
  maxSummaryUtf8Bytes: 2_048,
  maxArtifactRefs: 8,
  maxArtifactRefUtf8Bytes: 256,
  maxPendingNonterminalReports: 8,
} as const;

const coordinatorReportIdSchema = z
  .string()
  .min(1)
  .superRefine((value, context) => {
    if (utf8Length(value) > COORDINATOR_REPORT_LIMITS.maxReportIdUtf8Bytes)
      context.addIssue({ code: "custom", message: "Report ID exceeds max UTF-8 byte length" });
  });

const coordinatorReportIdentitySchema = z
  .object({
    voiceSessionId: z.string().min(1),
    delegationId: z.string().min(1),
    taskId: z.string().min(1),
    coordinatorOpenCodeSessionId: z.string().min(1),
    expectedThreadGeneration: z.number().int().positive(),
    expectedContextEpoch: z.number().int().positive(),
    workerTaskId: z.string().min(1),
    workerPrincipalId: z.string().min(1),
  })
  .strict();

export const coordinatorWorkerTaskIssueSchema = coordinatorReportIdentitySchema;
export type CoordinatorWorkerTaskIssue = z.infer<typeof coordinatorWorkerTaskIssueSchema>;

const coordinatorReportProvenanceSchema = z
  .object({
    verificationState: z.enum(["not_run", "passed", "failed", "partial"]),
    artifactRefs: z.array(z.string().trim().min(1)).max(COORDINATOR_REPORT_LIMITS.maxArtifactRefs),
  })
  .strict()
  .superRefine((value, context) => {
    for (const [index, ref] of value.artifactRefs.entries()) {
      if (utf8Length(ref) > COORDINATOR_REPORT_LIMITS.maxArtifactRefUtf8Bytes)
        context.addIssue({
          code: "custom",
          message: "Artifact reference exceeds max UTF-8 byte length",
          path: ["artifactRefs", index],
        });
    }
  });

const coordinatorReportKindSchema = z.enum(["status", "completed", "blocked", "decision_needed"]);

export const workerReportSubmissionSchema = coordinatorReportIdentitySchema
  .extend({
    reportCapability: z.string().min(32).max(128),
    reportId: coordinatorReportIdSchema,
    sequence: z.number().int().positive(),
    kind: coordinatorReportKindSchema,
    summary: z.string().trim().min(1),
    provenance: coordinatorReportProvenanceSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (utf8Length(value.summary) > COORDINATOR_REPORT_LIMITS.maxSummaryUtf8Bytes)
      context.addIssue({
        code: "custom",
        message: "Summary exceeds max UTF-8 byte length",
        path: ["summary"],
      });
  });
export type WorkerReportSubmission = z.infer<typeof workerReportSubmissionSchema>;

export const coordinatorWorkerReportSchema = coordinatorReportIdentitySchema
  .extend({
    policyVersion: z.literal(COORDINATOR_REPORT_POLICY_VERSION),
    reportId: coordinatorReportIdSchema,
    sequence: z.number().int().positive(),
    kind: coordinatorReportKindSchema,
    summary: z.string().min(1),
    provenance: coordinatorReportProvenanceSchema,
    metrics: z
      .object({
        summaryUtf8Bytes: z
          .number()
          .int()
          .nonnegative()
          .max(COORDINATOR_REPORT_LIMITS.maxSummaryUtf8Bytes),
        artifactCount: z
          .number()
          .int()
          .nonnegative()
          .max(COORDINATOR_REPORT_LIMITS.maxArtifactRefs),
        artifactUtf8Bytes: z
          .number()
          .int()
          .nonnegative()
          .max(
            COORDINATOR_REPORT_LIMITS.maxArtifactRefs *
              COORDINATOR_REPORT_LIMITS.maxArtifactRefUtf8Bytes,
          ),
      })
      .strict(),
    deliveryState: z.enum(["pending", "consumed"]),
    acceptedAt: z.iso.datetime({ offset: true }),
    consumedAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const summaryUtf8Bytes = utf8Length(value.summary);
    const artifactUtf8Bytes = value.provenance.artifactRefs.reduce(
      (total, ref) => total + utf8Length(ref),
      0,
    );
    if (summaryUtf8Bytes > COORDINATOR_REPORT_LIMITS.maxSummaryUtf8Bytes)
      context.addIssue({
        code: "custom",
        message: "Summary exceeds max UTF-8 byte length",
        path: ["summary"],
      });
    if (value.metrics.summaryUtf8Bytes !== summaryUtf8Bytes)
      context.addIssue({
        code: "custom",
        message: "summaryUtf8Bytes does not match summary",
        path: ["metrics", "summaryUtf8Bytes"],
      });
    if (value.metrics.artifactCount !== value.provenance.artifactRefs.length)
      context.addIssue({
        code: "custom",
        message: "artifactCount does not match provenance",
        path: ["metrics", "artifactCount"],
      });
    if (value.metrics.artifactUtf8Bytes !== artifactUtf8Bytes)
      context.addIssue({
        code: "custom",
        message: "artifactUtf8Bytes does not match provenance",
        path: ["metrics", "artifactUtf8Bytes"],
      });
    if ((value.deliveryState === "consumed") !== (value.consumedAt !== undefined))
      context.addIssue({
        code: "custom",
        message: "consumedAt must match consumed delivery state",
        path: ["consumedAt"],
      });
  });
export type CoordinatorWorkerReport = z.infer<typeof coordinatorWorkerReportSchema>;

export const coordinatorWorkerReportConsumeSchema = coordinatorReportIdentitySchema
  .extend({ reportId: coordinatorReportIdSchema })
  .strict();
export type CoordinatorWorkerReportConsume = z.infer<typeof coordinatorWorkerReportConsumeSchema>;

/** Durable, content-bounded projection for a parent outcome whose provider call has expired. */
export const LATE_OUTCOME_POLICY_VERSION = 1 as const;
export const LATE_OUTCOME_LIMITS = {
  maxInformationUtf8Bytes: 2_048,
  maxCausalLinks: 8,
} as const;

export const lateOutcomeKindSchema = z.enum(["compile", "search", "research"]);
export const lateOutcomeTerminalKindSchema = z.enum([
  "TaskCompleted",
  "TaskFailed",
  "TaskCancelled",
]);
export const lateOutcomeStateSchema = z.enum(["hidden", "presented", "explicitly_retrieved"]);
export const lateOutcomeDecisionReasonSchema = z.enum([
  "eligible",
  "explicitly_retrieved",
  "already_presented",
  "context_epoch_mismatch",
  "session_mismatch",
  "unlinked",
  "relevance_not_direct",
]);

const lateOutcomeIdentitySchema = z
  .object({
    candidateId: z.string().min(1),
    voiceSessionId: z.string().min(1),
    delegationId: z.string().min(1),
    taskId: z.string().min(1),
    terminalEventSequence: z.number().int().positive(),
    expectedThreadGeneration: z.number().int().positive(),
    expectedContextEpoch: z.number().int().positive(),
  })
  .strict();

export const lateOutcomeCandidateCreateSchema = lateOutcomeIdentitySchema
  .extend({
    outcomeKind: lateOutcomeKindSchema,
    originCallExpired: z.literal(true),
    originEventSequence: z.number().int().positive().optional(),
  })
  .strict();
export type LateOutcomeCandidateCreate = z.infer<typeof lateOutcomeCandidateCreateSchema>;

export const lateOutcomeCandidateSchema = lateOutcomeIdentitySchema
  .extend({
    originEventSequence: z.number().int().positive(),
    policyVersion: z.literal(LATE_OUTCOME_POLICY_VERSION),
    outcomeKind: lateOutcomeKindSchema,
    terminalKind: lateOutcomeTerminalKindSchema,
    information: z.string().trim().min(1),
    informationUtf8Bytes: z
      .number()
      .int()
      .positive()
      .max(LATE_OUTCOME_LIMITS.maxInformationUtf8Bytes),
    state: lateOutcomeStateSchema,
    createdAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
    claimedAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const informationUtf8Bytes = utf8Length(value.information);
    if (informationUtf8Bytes > LATE_OUTCOME_LIMITS.maxInformationUtf8Bytes)
      context.addIssue({
        code: "custom",
        message: "Late outcome information exceeds max UTF-8 byte length",
        path: ["information"],
      });
    if (value.informationUtf8Bytes !== informationUtf8Bytes)
      context.addIssue({
        code: "custom",
        message: "informationUtf8Bytes does not match information",
        path: ["informationUtf8Bytes"],
      });
    if ((value.state === "hidden") === (value.claimedAt !== undefined))
      context.addIssue({
        code: "custom",
        message: "claimedAt must be absent only while the late outcome is hidden",
        path: ["claimedAt"],
      });
  });
export type LateOutcomeCandidate = z.infer<typeof lateOutcomeCandidateSchema>;

export const lateOutcomePresentationRequestSchema = lateOutcomeIdentitySchema
  .extend({
    currentVoiceSessionId: z.string().min(1),
    connectionEpoch: z.number().int().positive(),
    expectedCurrentThreadGeneration: z.number().int().positive(),
    expectedCurrentContextEpoch: z.number().int().positive(),
    causalDelegationIds: z.array(z.string().min(1)).max(LATE_OUTCOME_LIMITS.maxCausalLinks),
    causalTaskIds: z.array(z.string().min(1)).max(LATE_OUTCOME_LIMITS.maxCausalLinks),
    relevance: z.enum(["direct", "vague", "none"]),
  })
  .strict();
export type LateOutcomePresentationRequest = z.infer<typeof lateOutcomePresentationRequestSchema>;

export const lateOutcomeExplicitRetrievalRequestSchema = lateOutcomeIdentitySchema;
export type LateOutcomeExplicitRetrievalRequest = z.infer<
  typeof lateOutcomeExplicitRetrievalRequestSchema
>;

export const lateOutcomeMaterializationSchema = z
  .object({
    policyVersion: z.literal(LATE_OUTCOME_POLICY_VERSION),
    information: z.string().trim().min(1),
    presentation: z.enum(["explicit_retrieval", "automatic_reentry"]).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (utf8Length(value.information) > LATE_OUTCOME_LIMITS.maxInformationUtf8Bytes)
      context.addIssue({
        code: "custom",
        message: "Late outcome materialization exceeds max UTF-8 byte length",
        path: ["information"],
      });
  });
export type LateOutcomeMaterialization = z.infer<typeof lateOutcomeMaterializationSchema>;
export type LateOutcomeDecisionReason = z.infer<typeof lateOutcomeDecisionReasonSchema>;

export const CLIENT_DELIVERY_SCHEMA_VERSION = 1 as const;
export const CLIENT_DELIVERY_LIMITS = {
  maxPendingPerConnection: 32,
  maxBatch: 16,
} as const;

export const clientDeliveryPayloadSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("voice_update_batch"), batch: voiceUpdateBatchSchema }).strict(),
  z.object({ kind: z.literal("late_outcome"), outcome: lateOutcomeMaterializationSchema }).strict(),
]);

const clientDeliveryFenceSchema = z
  .object({
    voiceSessionId: z.string().min(1),
    recipientId: z.string().min(1),
    owner: sessionOwnerSchema,
    connectionEpoch: z.number().int().positive(),
    expectedThreadGeneration: z.number().int().positive(),
    expectedContextEpoch: z.number().int().positive(),
  })
  .strict();

export const lateOutcomeRecoveryRequestSchema = clientDeliveryFenceSchema
  .extend({ requestId: z.string().uuid() })
  .strict();
export type LateOutcomeRecoveryRequest = z.infer<typeof lateOutcomeRecoveryRequestSchema>;

export const lateOutcomeReentryRequestSchema = lateOutcomeRecoveryRequestSchema
  .extend({
    candidateId: z.string().min(1),
    delegationId: z.string().min(1),
    taskId: z.string().min(1),
    terminalEventSequence: z.number().int().positive(),
  })
  .strict();
export type LateOutcomeReentryRequest = z.infer<typeof lateOutcomeReentryRequestSchema>;

export const lateOutcomeRecoveryEmptySchema = clientDeliveryFenceSchema
  .extend({ requestId: z.string().uuid() })
  .strict();
export type LateOutcomeRecoveryEmpty = z.infer<typeof lateOutcomeRecoveryEmptySchema>;

export const clientDeliveryEnqueueSchema = clientDeliveryFenceSchema
  .extend({
    deliveryId: z.string().min(1),
    payload: clientDeliveryPayloadSchema,
  })
  .strict();

export const clientDeliveryReadSchema = clientDeliveryFenceSchema
  .extend({ afterCursor: z.number().int().nonnegative() })
  .strict();

export const clientDeliverySchema = z
  .object({
    schemaVersion: z.literal(CLIENT_DELIVERY_SCHEMA_VERSION),
    deliveryId: z.string().min(1),
    voiceSessionId: z.string().min(1),
    recipientId: z.string().min(1),
    owner: sessionOwnerSchema,
    connectionEpoch: z.number().int().positive(),
    threadGeneration: z.number().int().positive(),
    contextEpoch: z.number().int().positive(),
    cursor: z.number().int().positive(),
    payload: clientDeliveryPayloadSchema,
    createdAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export const clientDeliveryBatchSchema = z
  .object({
    schemaVersion: z.literal(CLIENT_DELIVERY_SCHEMA_VERSION),
    voiceSessionId: z.string().min(1),
    recipientId: z.string().min(1),
    owner: sessionOwnerSchema,
    connectionEpoch: z.number().int().positive(),
    threadGeneration: z.number().int().positive(),
    contextEpoch: z.number().int().positive(),
    afterCursor: z.number().int().nonnegative(),
    acknowledgedThroughCursor: z.number().int().nonnegative(),
    throughCursor: z.number().int().nonnegative(),
    deliveries: z.array(clientDeliverySchema).max(CLIENT_DELIVERY_LIMITS.maxBatch),
  })
  .strict()
  .superRefine((value, context) => {
    for (const [index, delivery] of value.deliveries.entries()) {
      for (const identity of [
        "voiceSessionId",
        "recipientId",
        "owner",
        "connectionEpoch",
        "threadGeneration",
        "contextEpoch",
      ] as const)
        if (delivery[identity] !== value[identity])
          context.addIssue({
            code: "custom",
            message: `Client delivery ${identity} does not match its batch`,
            path: ["deliveries", index, identity],
          });
      if (delivery.cursor <= value.afterCursor)
        context.addIssue({
          code: "custom",
          message: "Client delivery is not after the requested cursor",
          path: ["deliveries", index, "cursor"],
        });
      if (index > 0 && delivery.cursor <= value.deliveries[index - 1]!.cursor)
        context.addIssue({
          code: "custom",
          message: "Client deliveries must be strictly cursor ordered",
          path: ["deliveries", index, "cursor"],
        });
    }
    const newest = value.deliveries.at(-1)?.cursor ?? value.afterCursor;
    if (
      value.throughCursor !== Math.max(value.afterCursor, value.acknowledgedThroughCursor, newest)
    )
      context.addIssue({
        code: "custom",
        message: "Client delivery through cursor does not match returned content",
        path: ["throughCursor"],
      });
  });

export const clientDeliveryAckSchema = clientDeliveryFenceSchema
  .extend({
    throughCursor: z.number().int().positive(),
    receipt: z.literal("local_client"),
  })
  .strict();

export const clientDeliveryReceiptSchema = clientDeliveryFenceSchema
  .extend({
    throughCursor: z.number().int().positive(),
    receipt: z.literal("local_client"),
    acknowledgedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export const clientDeliveryControlClientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("client.delivery.read"), request: clientDeliveryReadSchema }).strict(),
  z.object({ type: z.literal("client.delivery.ack"), ack: clientDeliveryAckSchema }).strict(),
  z
    .object({
      type: z.literal("client.late_outcome.retrieve"),
      request: lateOutcomeRecoveryRequestSchema,
    })
    .strict(),
]);

export const clientDeliveryControlServerMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("client.delivery"), delivery: clientDeliverySchema }).strict(),
  z.object({ type: z.literal("client.delivery.batch"), batch: clientDeliveryBatchSchema }).strict(),
  z
    .object({ type: z.literal("client.delivery.receipt"), receipt: clientDeliveryReceiptSchema })
    .strict(),
  z
    .object({
      type: z.literal("client.late_outcome.empty"),
      result: lateOutcomeRecoveryEmptySchema,
    })
    .strict(),
]);

export const parseClientDeliveryControlClientMessage = (input: unknown) =>
  clientDeliveryControlClientMessageSchema.parse(input);
export const parseClientDeliveryControlServerMessage = (input: unknown) =>
  clientDeliveryControlServerMessageSchema.parse(input);

/**
 * What a card is shown in, which is the language of the persona that asks. An app that does not know
 * it yet shows the card in English.
 */
const cardLanguageSchema = voiceLocaleSchema.optional().catch(undefined);

export const owningClientSessionSchema = z
  .object({
    type: z.literal("session"),
    sessionId: z.string().min(1),
    connectionEpoch: z.number().int().positive(),
    provider: voiceProviderSchema,
    recipientId: z.string().min(1),
    owner: sessionOwnerSchema,
    threadGeneration: z.number().int().positive(),
    contextEpoch: z.number().int().positive(),
    persona: personaSummarySchema,
    livePersona: livePersonaConfigurationSchema,
    openaiDataChannelId: z.literal(OPENAI_WEBRTC_DATA_CHANNEL_ID).optional(),
    callCalendar: z.literal(1).optional(),
    reminderWatch: z.uuid().optional(),
    objectiveWatch: z.uuid().optional(),
    callCalendarAnswers: z.literal(1).optional(),
    ownerSpeech: z.literal(1).optional(),
    phoneHold: z.literal(1).optional(),
    phoneCallAlerts: z.literal(1).optional(),
    /** For the cards of this session, if the client has `approvalCardLanguage`. */
    cardLanguage: cardLanguageSchema,
  })
  .strict();

export type OwningClientSession = z.infer<typeof owningClientSessionSchema>;

/** The requests that already waited in the session when its owner connected, oldest first. */
export const waitingTasksControlMessageSchema = z
  .object({
    type: z.literal("waiting_tasks"),
    tasks: z.array(z.object({ taskId: z.string().min(1), title: z.string() }).strict()),
  })
  .strict();

export type VoiceWorkStatus = {
  voiceSessionId: string;
  recipientId: string;
  owner: SessionOwner;
  connectionEpoch: number;
  threadGeneration: number;
  contextEpoch: number;
  deliveryCursor: number;
  delegationId: string;
  taskId: string;
  throughSourceSequence: number;
  kind: z.infer<typeof voiceUpdateKindSchema>;
};

type OwningClientFenceValue = {
  voiceSessionId: string;
  recipientId: string;
  owner: SessionOwner;
  connectionEpoch: number;
  threadGeneration?: number;
  contextEpoch?: number;
  expectedThreadGeneration?: number;
  expectedContextEpoch?: number;
};

export function assertOwningClientDeliveryFence(
  identity: OwningClientSession,
  value: OwningClientFenceValue,
): void {
  const expectedFence = {
    voiceSessionId: identity.sessionId,
    recipientId: identity.recipientId,
    owner: identity.owner,
    connectionEpoch: identity.connectionEpoch,
    threadGeneration: identity.threadGeneration,
    contextEpoch: identity.contextEpoch,
  };
  const actualFence = {
    voiceSessionId: value.voiceSessionId,
    recipientId: value.recipientId,
    owner: value.owner,
    connectionEpoch: value.connectionEpoch,
    threadGeneration: value.threadGeneration ?? value.expectedThreadGeneration,
    contextEpoch: value.contextEpoch ?? value.expectedContextEpoch,
  };
  for (const key of Object.keys(expectedFence) as Array<keyof typeof expectedFence>)
    if (actualFence[key] !== expectedFence[key])
      throw new Error(`Voice work status ${key} does not match the active owning client`);
}

export function applyVoiceWorkStatusDelivery(
  current: VoiceWorkStatus | undefined,
  identity: OwningClientSession,
  input: unknown,
): { applied: boolean; status: VoiceWorkStatus | undefined; delivery: ClientDelivery } {
  const delivery = clientDeliverySchema.parse(input);
  assertOwningClientDeliveryFence(identity, delivery);
  if (delivery.payload.kind !== "voice_update_batch")
    return { applied: false, status: current, delivery };
  if (current && delivery.cursor <= current.deliveryCursor)
    return { applied: false, status: current, delivery };
  const batch = delivery.payload.batch;
  const latest = batch.updates.at(-1);
  if (!latest) throw new Error("Voice work status delivery has no update");
  if (current) {
    const sameTask = current.delegationId === batch.delegationId && current.taskId === batch.taskId;
    if (!sameTask) {
      const accepted = batch.updates.find((update) => update.kind === "accepted");
      if (!accepted || accepted.sourceSequence <= current.throughSourceSequence)
        throw new Error("Voice work status changed task without a newer acceptance");
    } else if (batch.throughSourceSequence < current.throughSourceSequence) {
      throw new Error("Voice work status source sequence regressed");
    }
  }
  return {
    applied: true,
    delivery,
    status: {
      voiceSessionId: delivery.voiceSessionId,
      recipientId: delivery.recipientId,
      owner: delivery.owner,
      connectionEpoch: delivery.connectionEpoch,
      threadGeneration: delivery.threadGeneration,
      contextEpoch: delivery.contextEpoch,
      deliveryCursor: delivery.cursor,
      delegationId: batch.delegationId,
      taskId: batch.taskId,
      throughSourceSequence: batch.throughSourceSequence,
      kind: latest.kind,
    },
  };
}

export function consumeVoiceWorkStatusDeliveries(
  current: VoiceWorkStatus | undefined,
  identity: OwningClientSession,
  acknowledgedThroughCursor: number,
  inputs: readonly unknown[],
): {
  status: VoiceWorkStatus | undefined;
  throughCursor: number;
  applied: number;
  blocked: boolean;
} {
  let status = current;
  let throughCursor = acknowledgedThroughCursor;
  let applied = 0;
  for (const input of inputs) {
    const delivery = clientDeliverySchema.parse(input);
    assertOwningClientDeliveryFence(identity, delivery);
    if (delivery.cursor <= throughCursor) continue;
    if (delivery.cursor !== throughCursor + 1 || delivery.payload.kind !== "voice_update_batch")
      return { status, throughCursor, applied, blocked: true };
    const next = applyVoiceWorkStatusDelivery(status, identity, delivery);
    status = next.status;
    throughCursor = delivery.cursor;
    applied += next.applied ? 1 : 0;
  }
  return { status, throughCursor, applied, blocked: false };
}

export function consumedVoiceProgressUpdates(
  identity: OwningClientSession,
  afterCursor: number,
  throughCursor: number,
  inputs: readonly unknown[],
): VoiceUpdate[] {
  if (
    !Number.isInteger(afterCursor) ||
    afterCursor < 0 ||
    !Number.isInteger(throughCursor) ||
    throughCursor < afterCursor
  )
    throw new Error("Consumed delivery cursor range is invalid");
  const updates: VoiceUpdate[] = [];
  for (const input of inputs) {
    const delivery = clientDeliverySchema.parse(input);
    assertOwningClientDeliveryFence(identity, delivery);
    if (
      delivery.cursor <= afterCursor ||
      delivery.cursor > throughCursor ||
      delivery.payload.kind !== "voice_update_batch"
    )
      continue;
    for (const update of delivery.payload.batch.updates)
      if (update.kind === "progress") updates.push(update);
  }
  return updates;
}

/** Only states that need the user get a label. Live captions describe work in progress. */
export function voiceWorkStatusLabel(status: VoiceWorkStatus | undefined): string {
  switch (status?.kind) {
    case "waiting_for_question":
      return "Waiting for your answer";
    case "failed":
      return "Failed";
    default:
      return "";
  }
}

export type ClientDeliveryPayload = z.infer<typeof clientDeliveryPayloadSchema>;
export type ClientDeliveryEnqueue = z.infer<typeof clientDeliveryEnqueueSchema>;
export type ClientDeliveryRead = z.infer<typeof clientDeliveryReadSchema>;
export type ClientDelivery = z.infer<typeof clientDeliverySchema>;
export type ClientDeliveryBatch = z.infer<typeof clientDeliveryBatchSchema>;
export type ClientDeliveryAck = z.infer<typeof clientDeliveryAckSchema>;
export type ClientDeliveryReceipt = z.infer<typeof clientDeliveryReceiptSchema>;
export type ClientDeliveryControlClientMessage = z.infer<
  typeof clientDeliveryControlClientMessageSchema
>;
export type ClientDeliveryControlServerMessage = z.infer<
  typeof clientDeliveryControlServerMessageSchema
>;

export {
  createOwningClientDeliveryController,
  type ClientDeliveryLateOutcomeResult,
  type OwningClientDeliveryController,
  type OwningClientDeliveryControllerOptions,
} from "./client-delivery-controller.ts";
export * from "./call-latency.ts";

/**
 * The owner's one conversation as every device shows it (ADR 0005). Sessions are its legs. A device
 * writes to its own leg only, and reads all of them.
 */

/** Opaque to clients. It outlives a restart of the daemon. */
const positionSchema = z.string().min(1);

/**
 * The leg that this device goes on with. The daemon chooses it, so no client ever asks the owner to
 * pick or begin one. A `start` leg does not exist yet: it begins with its first connection, and
 * until then the daemon names the same one again.
 */
export const conversationLegSchema = z.object({
  sessionId: z.string().min(1),
  provider: voiceProviderSchema,
  mode: z.enum(["start", "resume"]),
  /**
   * What the newest page already holds of this leg. Connecting with it as the replay cursor misses
   * nothing and repeats nothing.
   */
  afterSequence: z.number().int().nonnegative(),
});
export type ConversationLeg = z.infer<typeof conversationLegSchema>;

/** The device that holds a leg, for saying where something waits. */
export const conversationDeviceSchema = z.object({
  sessionId: z.string().min(1),
  /** Not known for every enrolled device. */
  kind: z.enum(["desktop", "phone", "watch", "ipad"]).optional(),
  /** What the owner called it when it was enrolled. */
  name: z.string().min(1).optional(),
  /** Who talks with the owner in this leg. */
  personaId: z.string().min(1).optional(),
});
export type ConversationDevice = z.infer<typeof conversationDeviceSchema>;

/** The devices of all legs in the same answer, except those whose device nobody recorded. */
const devicesSchema = z.array(conversationDeviceSchema);

/** The calls of a leg, each as its card shows it. */
export const conversationCallSchema = z.object({
  sessionId: z.string().min(1),
  call: sessionCallSchema,
});
export type ConversationCall = z.infer<typeof conversationCallSchema>;

/**
 * One page of the conversation, in time order across its legs. It holds events, not messages, so
 * that files, charts, approvals and cards look as they did when they arrived. A request, all that
 * belongs to it, and a call are never split between two pages.
 */
export const conversationPageSchema = z.object({
  leg: conversationLegSchema,
  /** Oldest first. Each names its own session. */
  events: z.array(eventEnvelopeSchema),
  /** Every call that has a turn in `events`, and calls of this time in which nothing was said. */
  calls: z.array(conversationCallSchema),
  devices: devicesSchema,
  /**
   * On the newest page, all that belongs to requests that are not finished and lie further back, of
   * every leg. It tells what still runs or waits. The chat shows it in its place once that page is
   * loaded, so it can arrive twice. Empty on older pages.
   */
  open: z.array(eventEnvelopeSchema),
  /**
   * Pages go by when a request, message or call last moved. This is when the one on this page that
   * rested longest did. All that is later is on this page or a newer one, so the chat is complete
   * down to here. Earlier events of a long request wait until the chat is loaded that far.
   */
  since: z.iso.datetime(),
  /** For the page before this one. Null once nothing older is left. */
  before: positionSchema.nullable(),
  /** Where this read ended, for asking later what came after it. */
  through: positionSchema,
});
export type ConversationPage = z.infer<typeof conversationPageSchema>;

/** What came after a `through`, for a device that was away. */
export const conversationUpdatesSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("current"),
    events: z.array(eventEnvelopeSchema),
    calls: z.array(conversationCallSchema),
    devices: devicesSchema,
    /** More is waiting. Ask again with the new `through`. */
    hasMore: z.boolean(),
    through: positionSchema,
  }),
  /** Something that was shown may be gone, or the position is too old. Read the newest page again. */
  z.object({ state: z.literal("reload") }),
]);
export type ConversationUpdates = z.infer<typeof conversationUpdatesSchema>;

/**
 * Sent on the control connection of each of the owner's devices when another leg changes. Its own
 * leg keeps arriving as `event` and `session.call`.
 */
export const conversationControlMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("conversation.event"),
    event: eventEnvelopeSchema,
    device: conversationDeviceSchema.optional(),
  }),
  conversationCallSchema.extend({
    type: z.literal("conversation.call"),
    device: conversationDeviceSchema.optional(),
  }),
  /** Something that was shown was deleted, cleared or taken out of the history. */
  z.object({ type: z.literal("conversation.reload") }),
]);
export type ConversationControlMessage = z.infer<typeof conversationControlMessageSchema>;

/**
 * The owner has read a leg that this device does not hold, up to an event, so nothing alerts them to
 * it any more. It acknowledges nothing for the device that holds the leg. For its own leg a device
 * sends `ClientAck`.
 */
export const conversationSeenSchema = z.strictObject({
  type: z.literal("conversation.seen"),
  sessionId: z.string().min(1),
  throughSequence: z.number().int().nonnegative(),
});
export type ConversationSeen = z.infer<typeof conversationSeenSchema>;

/** A card that waits for the owner, as the leg that asked shows it. */
const waitingCardSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("action"),
    card: actionApprovalControlMessageSchema.shape.approval.unwrap(),
  }),
  z.object({ kind: z.literal("draft"), card: draftCardControlMessageSchema.shape.draft.unwrap() }),
  z.object({
    kind: z.literal("reminder.create"),
    card: reminderCreateControlMessageSchema.shape.create.unwrap(),
  }),
  z.object({ kind: z.literal("approval"), card: eventPayloadSchemas.TaskApprovalRequired }),
  z.object({ kind: z.literal("question"), card: eventPayloadSchemas.TaskQuestion }),
]);
const cardPlaceSchema = z.object({
  /** The leg that asked. */
  sessionId: z.string().min(1),
  /** Of the approval, the draft or the question. */
  cardId: z.string().min(1),
  /** The device that holds the leg. */
  device: conversationDeviceSchema.optional(),
  language: cardLanguageSchema,
});
export const conversationCardSchema = cardPlaceSchema
  .extend({
    taskId: z.string().min(1),
    connectionEpoch: z.number().int().positive(),
    objectives: objectiveRefsSchema.optional(),
  })
  .and(waitingCardSchema);
export type ConversationCard = z.infer<typeof conversationCardSchema>;

/** Its text may repeat a secret, so it can only be answered on the device that holds the leg. */
export const withheldCardSchema = cardPlaceSchema.extend({ isConnected: z.boolean() });
export type WithheldCard = z.infer<typeof withheldCardSchema>;

export const cardDecisionSchema = z.object({
  sessionId: z.string().min(1),
  cardId: z.string().min(1),
  outcome: z.enum([
    "approved",
    "declined",
    "answered",
    "sending",
    "sent",
    "cancelled",
    "failed",
    /** It was answered, and nobody knows whether that had its effect. */
    "uncertain",
    /** It closed without an answer, because it expired or its request ended or changed. */
    "closed",
  ]),
  /** The device it was answered on, if it is known. */
  device: conversationDeviceSchema.optional(),
  /** Why nothing was sent on it, in the owner's language. It says all there is to say. */
  reason: z.string().min(1).optional(),
});
export type CardDecision = z.infer<typeof cardDecisionSchema>;

/** Every app that starts or resumes with `conversationCards: 1` gets these. */
export const conversationCardsMessageSchema = z.discriminatedUnion("type", [
  /** All that waits in the legs that this connection does not hold. It replaces what came before. */
  z.object({
    type: z.literal("conversation.cards"),
    /** The rest follows at once. A phone closes its connection on a frame that is too long. */
    more: z.literal(true).optional(),
    open: z.array(conversationCardSchema),
    withheld: z.array(withheldCardSchema),
    /**
     * Questions of coding jobs. They are answered in their inbox item, whose key is the ID of the
     * card, and are shown nowhere else.
     */
    inbox: z.array(conversationCardSchema).optional(),
    /** What became of the last card of each leg, also of the device's own, until the next one. */
    decided: z.array(cardDecisionSchema),
  }),
  /** Instead of a receipt, for an answer to a card that was no longer open. */
  z.object({
    type: z.literal("conversation.decided"),
    commandId: z.string().min(1),
    decision: cardDecisionSchema,
  }),
]);
export type ConversationCardsMessage = z.infer<typeof conversationCardsMessageSchema>;

/**
 * The owner answers a card of another leg on this device. The command names that leg and its
 * connection, and comes from this device. `lookup` asks for the receipt and answers nothing.
 */
export const conversationAnswerSchema = z.strictObject({
  type: z.literal("conversation.answer"),
  command: z.unknown(),
  lookup: z.boolean().optional(),
});
export type ConversationAnswer = Omit<z.infer<typeof conversationAnswerSchema>, "command"> & {
  command: CommandEnvelope;
};

/** The error of an answer that did not count. Its message says what became of it, to the owner. */
export const ANSWER_NOT_TAKEN = "answer_not_taken";

/**
 * Whether the owner is at this device now, and the cards they have in front of them there. Sent
 * whenever either changes, so that a card alerts them where they are, and not where they see it.
 */
export const conversationAttentionSchema = z.strictObject({
  type: z.literal("conversation.attention"),
  here: z.boolean(),
  cards: z.array(z.string().min(1)),
});
export type ConversationAttention = z.infer<typeof conversationAttentionSchema>;

/**
 * How the daemon closes a control connection once another one with the control token holds its leg.
 * All desktop apps share the leg, so without this the earlier one could not know. An enrolled
 * device never gets it.
 */
export const CONTROL_TAKEN_OVER = { code: 4009, reason: "Taken over" } as const;

/**
 * The error of a start or resume with the control token while another app has a call in that leg.
 * The control connection stays open without a session, so the app can ask again after the call.
 */
export const CONTROL_CALL_ELSEWHERE = {
  code: "call_elsewhere",
  message: "Another computer is in a call",
} as const;

/** Counts requests, single messages and calls, not events. */
export const CONVERSATION_PAGE_DEFAULT_LIMIT = 40;
export const CONVERSATION_PAGE_MAX_LIMIT = 100;
