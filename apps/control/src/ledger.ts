import { type AnswerMarks, answeredId, isInWords, type SaidWhen } from "./ask-owner.ts";
import { createCodingStarts } from "./coding-starts.ts";
import { pairPhone } from "./phone-pairing.ts";
import { clockIn } from "./owner-clock.ts";
import { wasSent } from "./said-elsewhere.ts";
import { mayHaveActed } from "./work-on-record.ts";
import {
  inSpokenOrder,
  isTypedMessage,
  ownerTurnsBeforeHidden,
  turnsAfterHidden,
} from "./spoken-order.ts";
import {
  type SaveOutdated,
  savesOutdated,
  StandingInstructionStore,
} from "./standing-instructions.ts";
import {
  operatorTargetSchema,
  type OperatorLane,
  type OperatorTarget,
} from "@overseer/operator-contract";
import { Database } from "bun:sqlite";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  isPrivatePersona,
  isPublicPersona,
  loadBundledPersonas,
  resolvePersonaVoice,
  type PersonaRegistry,
  type PersonaSnapshot,
} from "@overseer/personas";
import { legacyBaseV1Snapshot } from "@overseer/personas/migration";
import {
  DEFAULT_OPERATOR_SETTINGS,
  DEFAULT_VOICE_SETTINGS,
  SETTINGS_SCHEMA_VERSION,
  CLIENT_DELIVERY_LIMITS,
  CLIENT_DELIVERY_SCHEMA_VERSION,
  COORDINATOR_REPORT_POLICY_VERSION,
  COORDINATOR_REPORT_LIMITS,
  CONTEXT_SNAPSHOT_LIMITS,
  RULES_NOTE_BYTES,
  CONTEXT_SNAPSHOT_SCHEMA_VERSION,
  LATE_OUTCOME_LIMITS,
  LATE_OUTCOME_POLICY_VERSION,
  MAX_ATTACHMENT_BYTES,
  OWNER_PERSONA_FOR,
  TASK_STEER_TRANSCRIPT_TAIL_LIMITS,
  VOICE_UPDATE_LIMITS,
  VOICE_UPDATE_POLICY_VERSION,
  contextSnapshotRequestSchema,
  contextSnapshotSchema,
  clientDeliveryAckSchema,
  clientDeliveryBatchSchema,
  clientDeliveryEnqueueSchema,
  clientDeliveryReadSchema,
  clientDeliveryReceiptSchema,
  clientDeliverySchema,
  coordinatorWorkerReportConsumeSchema,
  coordinatorWorkerReportSchema,
  coordinatorWorkerTaskIssueSchema,
  deletionPreviewRequestSchema,
  deletionPreviewResponseSchema,
  deletionOperationSchema,
  SESSION_CATALOG_DEFAULT_LIMIT,
  SESSION_CATALOG_MAX_LIMIT,
  SESSION_CHAT_MESSAGES_DEFAULT_LIMIT,
  SESSION_CHAT_MESSAGES_MAX_LIMIT,
  sessionCatalogCursorSchema,
  sessionCatalogPageSchema,
  sessionCatalogStatusSchema,
  sessionChatMessagesPageSchema,
  lateOutcomeCandidateCreateSchema,
  lateOutcomeCandidateSchema,
  lateOutcomeExplicitRetrievalRequestSchema,
  lateOutcomeMaterializationSchema,
  lateOutcomePresentationRequestSchema,
  lateOutcomeRecoveryRequestSchema,
  lateOutcomeReentryRequestSchema,
  taskSteerTranscriptTailSchema,
  workerReportSubmissionSchema,
  voiceUpdateBatchSchema,
  voiceUpdateProjectionRequestSchema,
  parseCommandEnvelope,
  parseEventEnvelope,
  selectableVoiceSettingsSchema,
  voiceSettingsSchema,
  type VoiceSettings,
  type DefaultSettingsRecord,
  type SessionSettingsRecord,
  type SettingsApplyState,
  type CommandEnvelope,
  type CoordinatorWorkerReport,
  type CoordinatorWorkerReportConsume,
  type CoordinatorWorkerTaskIssue,
  type ContextSnapshot,
  type ContextSnapshotRequest,
  type ClientDelivery,
  type ClientDeliveryAck,
  type ClientDeliveryBatch,
  type ClientDeliveryEnqueue,
  type ClientDeliveryRead,
  type ClientDeliveryReceipt,
  type LateOutcomeCandidate,
  type LateOutcomeDecisionReason,
  type LateOutcomeExplicitRetrievalRequest,
  type LateOutcomeMaterialization,
  type LateOutcomePresentationRequest,
  type LateOutcomeRecoveryRequest,
  type TaskSteerTranscriptTail,
  type VoiceUpdate,
  type VoiceUpdateBatch,
  type Event,
  type EventEnvelope,
  voiceTurnLeg,
  type VoiceProvider,
  type SessionOwner,
  type SessionCatalogCursor,
  type SessionCatalogItem,
  type SessionCatalogPage,
  type SessionCatalogStatus,
  type SessionChatMessagesPage,
  type WorkerReportSubmission,
  type AndroidEnrollmentExchange,
  type AndroidEnrollmentTicketRequest,
  type AttachmentMetadata,
  attachmentMimeSchema,
  isParkedQuestionId,
  resolveVoiceLocale,
  personaLanguageField,
  type EnrolledAndroidDevice,
  type OwnWriting,
} from "@overseer/protocol";
import {
  answerTo,
  latestSessionOwner,
  openTaskRequest,
  pendingTaskRequest,
  projectSessionChatMessages,
} from "./ledger-projections.ts";
import {
  CONVERSATION_HISTORY_DEFAULT_LIMIT,
  readConversationHistory,
  readSharedTurns,
  type SharedTurn,
  type ConversationHistoryPage,
  type HistoryReader,
} from "./conversation-history.ts";
import { HIDDEN_QUESTION, TOOL_INTENT_LIMITS } from "@overseer/provider-openai";
import { createCallTold, recordWorkTold, withdrawFromCalls } from "./call-reads.ts";
import {
  releaseWithheldLegs,
  restoreArchivedWords,
  restoreArchiveSearch,
  rewriteClearedArchives,
  rewriteKeptOutArchives,
  settleIngestion,
} from "./conversation-archive.ts";
import { connectionTime } from "./conversation-leg.ts";
import { inOneTransaction, onWithdrawn } from "./leg-reads.ts";
import { moveToMainConversation, restoreShownWork } from "./conversation-move.ts";
import { settleRecapReads } from "./kept-out-recaps.ts";
import { recallLookedUp } from "./looked-up-passwords.ts";
import {
  ASKED_BY_CALLER,
  CAME_FROM_NO_APP,
  STARTED_BY_EVENT,
  createConversationTables,
  EVENT_TASK,
  hasMainConversation,
  HISTORY_EVENT_TYPES,
  IS_TYPED,
  isSharedEvent,
  readableConversation,
  KEEPS_TASK_OUT_OF_RECAPS,
  MainConversation,
  purgeArchivedTranscripts,
  tableExists,
} from "./main-conversation.ts";
import { backupLedger } from "./ledger-backup.ts";
import { AndroidEnrollmentLedger } from "./ledger-android-enrollment.ts";
import { ledgerDatabase } from "./ledger-database.ts";
import { ReminderStore } from "./reminders.ts";
import { migrateRoutineExecutions } from "./routine-runs.ts";
import { migrateRoutineTranscripts, RoutineTranscriptStore } from "./routine-transcripts.ts";
import {
  type CameraSettingsRecord,
  migrateCameraSettings,
  readCameraSettings,
  writeCameraSettings,
} from "./camera-settings.ts";
import {
  type PhoneLineSettingsRecord,
  type PhoneLineSettingsWrite,
  migratePhoneLineSettings,
  readPhoneLineSettings,
  restorePhoneLineSettings,
  writePhoneLineSettings,
} from "./phone-line-settings.ts";
import { createT3Watches } from "./t3-watch-store.ts";
import { migrateWatchRules } from "./watch-rule-store.ts";
import { migrateJobAlerts } from "./job-alerts.ts";
import { createPhoneAppointments, forgetPhoneAppointments } from "./phone-appointments.ts";
import { forgetPhoneContacts, migratePhoneContacts } from "./phone-contacts.ts";
import { forgetPhoneFiles, migratePhoneFiles } from "./phone-files.ts";
import { forgetPhoneTexts, migratePhoneTexts } from "./phone-texts.ts";
import { IS_LEFT_OUT } from "./own-post-events.ts";
import { migrateOwnWriting, readOwnWriting, writeOwnWriting } from "./own-writing.ts";
import {
  addCodingSendTask,
  addCodingStopId,
  dropCancelledSends,
  migrateCodingWorkerJobs,
  migrateStockCodingJobs,
} from "./worker-jobs.ts";
import { migratePortableMcpGrants } from "./portable-mcp-grants.ts";
import { BrainSubagentStore, migrateBrainSubagents } from "./brain-subagent-store.ts";
import { migrateUsageLedger, UsageStore } from "./usage-store.ts";
import {
  createPluginRecipients,
  migratePluginStateStore,
  migratePluginUpdates,
  PluginStateStore,
} from "./plugin-state-store.ts";
import { ConnectorEventStore, migrateConnectorEventStore } from "./connector-event-store.ts";
import {
  isDaemonApprovalId,
  migrateDaemonToolApprovals,
  purgeDaemonToolApprovals,
} from "./daemon-tool-approvals.ts";
import { migrateDaemonDrafts, purgeDaemonDrafts } from "./daemon-drafts.ts";
import {
  migrateDaemonReminderChanges,
  migrateDaemonReminderPauses,
  purgeDaemonReminderPauses,
} from "./daemon-reminder-pauses.ts";
import {
  migrateDaemonReminderCreates,
  purgeDaemonReminderCreates,
} from "./daemon-reminder-creates.ts";
import { migrateQuietPrepFailovers, purgeQuietPrepFailovers } from "./quiet-prep-failover.ts";
import {
  forgetInObjectives,
  migrateObjectives,
  migrateObjectiveTurns,
  ObjectiveStore,
} from "./objective-store.ts";
import { readEvent, storeEvent } from "./objective-refs.ts";
import { forgetPhonePurchases } from "./objective-purchase-store.ts";
import { purgeObjectiveWake } from "./objective-wakes.ts";
import { purgeSessionPlans } from "./session-plan-store.ts";
import { purgeCallEpisodes } from "./call-episodes.ts";
import type { Wake } from "./event-wakes.ts";
import { noteOwnerWords, purgeApprovedCards } from "./approved-cards.ts";
import { purgeOpenCards } from "./open-cards.ts";
import {
  allCardWaits,
  cardWaitOf,
  createCardWaits,
  forgetCardWait,
  parkCardWait,
  purgeCardWaits,
  resumeCardWait,
  tasksOnCards,
  waitWithQuestion,
} from "./card-waits.ts";
import { listMissing, migrateRequests, noteWork, RequestStore } from "./requests.ts";
import { clearUnheard, purgeCallRecords } from "./call-records.ts";
import {
  ContextPointerStore,
  migrateContextPointers,
  purgeContextPointers,
} from "./context-pointers.ts";
import {
  PhoneErrandStore,
  addQuestionColumns,
  migrateSkyPhoneErrands,
  rebuildPhoneInbox,
} from "./phone-errand-store.ts";
import {
  type ContinueRecords,
  moveOpenWork,
  shareHistory,
  whatHoldsThread,
  writeHistory,
} from "./continued-thread.ts";
import { asOfThread } from "./delivery-thread.ts";
import {
  addOperatorLanes,
  hasOperatorLanes,
  generationsSinceReset,
  type NextThread,
  type ThreadOrigin,
  IS_IN_LANE,
} from "./operator-lanes.ts";
import { migrateTaskEffortChoices } from "./task-effort-choice.ts";
import { BrainTranscriptStore, migrateBrainSchema } from "./brain-transcript-store.ts";
import { migrateHindsightReceipts } from "./hindsight-receipts.ts";
import { limitCallsAtReset, readCleared, type Cleared } from "./call-limits.ts";
import { migrateHindsightLive } from "./hindsight-live.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import {
  createSourceLabels,
  markOutsideRecaps,
  eventSources,
  isHiddenReply,
  isHiddenTask,
  REPLY_NOT_SHOWN,
  type LaterCall,
  areOnly,
  OWNERS_OWN,
} from "./source-labels.ts";
import type { EarlierSaid } from "./owner-asked.ts";
import { wholeReply } from "./voice-note.ts";
import { useLog } from "./ledger-log.ts";

export { SCHEMA_VERSION };

const DELETION_PREVIEW_TTL_MS = 5 * 60 * 1_000;
const LATE_OUTCOME_DECISION_REASONS = [
  "eligible",
  "explicitly_retrieved",
  "already_presented",
  "context_epoch_mismatch",
  "session_mismatch",
  "unlinked",
  "relevance_not_direct",
] as const satisfies readonly LateOutcomeDecisionReason[];

const encodeSessionCatalogCursor = (cursor: SessionCatalogCursor): string =>
  Buffer.from(JSON.stringify(sessionCatalogCursorSchema.parse(cursor))).toString("base64url");

export type { DefaultSettingsRecord, SessionSettingsRecord, SettingsApplyState };

export type AttachmentRecord = AttachmentMetadata & {
  sessionId: string;
  ownerId: string;
  connectionEpoch: number;
  createdAt: number;
  boundCommandId?: string;
  ordinal?: number;
  terminalAt?: number;
};

type AttachmentRow = {
  id: string;
  session_id: string;
  owner_id: string;
  connection_epoch: number;
  filename: string;
  mime: string;
  size_bytes: number;
  sha256: string;
  created_at: number;
  bound_command_id: string | null;
  ordinal: number | null;
  terminal_at: number | null;
};

type DefaultSettingsRow = { revision: number; settings_json: string };
type SessionSettingsRow = {
  session_id: string;
  desired_revision: number;
  applied_revision: number;
  apply_state: SettingsApplyState;
  desired_json: string;
  applied_json: string;
  error_code: string | null;
  error_message: string | null;
  error_retryable: number | null;
};

export type EventDraft = Event & {
  objectives?: EventEnvelope["objectives"];
  eventId: string;
  source: EventEnvelope["source"];
  ingestionPolicy: EventEnvelope["ingestionPolicy"];
  causationId?: string;
  taskId?: string;
  createdAt?: string;
};

export type HeardOnCall = NonNullable<
  Extract<EventEnvelope, { type: "TaskAccepted" }>["payload"]["heard"]
>;

export type CommandOutcome = {
  status: "accepted" | "succeeded" | "failed" | "indeterminate";
  taskState?: "pending" | "queued";
  eventRefs: Array<{ sessionId: string; sequence: number; eventId: string }>;
  deletionEvents?: EventEnvelope[];
  deletion?: {
    deletionOperationId: string;
    commandId: string;
    scope: DeletionScope;
    state: DeletionOperationState;
    sessionCount: number;
    targetCount: number;
    counts: Record<DeletionTargetState, number>;
  };
  reset?: {
    previousThreadGeneration: number;
    threadGeneration: number;
    previousContextEpoch: number;
    contextEpoch: number;
  };
};

export type CommitResult = {
  duplicate: boolean;
  outcome: CommandOutcome;
  events: EventEnvelope[];
};

export type DeletionTargetState = "pending" | "verified-absent" | "failed" | "indeterminate";
export type DeletionOperationState =
  | "pending"
  | "failed"
  | "indeterminate"
  | "backend-verified"
  | "finalized";
export type DeletionScope = { kind: "session"; sessionId: string } | { kind: "all" };
export type DeletionPreview = {
  confirmationToken: string;
  scope: DeletionScope;
  expiresAt: number;
  sessionCount: number;
  targetCount: number;
};
export type DeletionTarget = OperatorBinding & {
  deletionOperationId: string;
  state: DeletionTargetState;
  lastError?: string;
};
export type DeletionOperation = {
  deletionOperationId: string;
  commandId: string;
  scope: DeletionScope;
  state: DeletionOperationState;
  sessionCount: number;
  targetCount: number;
  targets: DeletionTarget[];
  counts: Record<DeletionTargetState, number>;
};
export type DeletionPreparation = { duplicate: boolean; operation: DeletionOperation };
export type DeletionTargetResult = {
  state: Exclude<DeletionTargetState, "pending">;
  error?: string;
};

export type ReplayBatch = {
  resetThrough: number | null;
  events: EventEnvelope[];
};

type SessionRow = {
  session_id: string;
  provider: VoiceProvider;
  history_generation: number;
  last_event_sequence: number;
  connection_epoch: number;
};

type SessionCatalogRow = {
  session_id: string;
  provider: VoiceProvider;
  created_at: string;
  updated_at: string;
  last_event_sequence: number;
  thread_generation: number;
  context_epoch: number;
  context_start_sequence: number;
  persona_id: string;
  persona_revision: number;
  persona_display_name: string;
  persona_language: string | null;
};

type SessionAuthorizationRow = {
  android_device_id: string | null;
};

type ClientDeliverySessionRow = {
  owner: SessionOwner;
  android_device_id: string | null;
  connection_epoch: number;
};

type ClientDeliveryRow = {
  delivery_id: string;
  session_id: string;
  recipient_id: string;
  owner: SessionOwner;
  connection_epoch: number;
  thread_generation: number;
  context_epoch: number;
  cursor: number;
  payload_json: string;
  created_at: string;
};

type ClientDeliveryReceiptRow = {
  session_id: string;
  recipient_id: string;
  owner: SessionOwner;
  connection_epoch: number;
  thread_generation: number;
  context_epoch: number;
  through_cursor: number;
  acknowledged_at: string;
};

type SessionCatalogDeletionRow = {
  session_id: string;
  deletion_operation_id: string;
  scope: "session" | "all";
  target_session_id: string | null;
  state: DeletionOperationState;
  session_count: number;
  target_count: number;
  verified_count: number;
  failed_count: number;
  indeterminate_count: number;
};

/** The backend a generation runs on, pinned when the generation is created. */
export type OperatorDriverName = "t3" | "brain";

/** A voice session's operator context. Reset advances it; its T3 thread is created on first use. */
export type OperatorGeneration = {
  voiceSessionId: string;
  threadGeneration: number;
  contextEpoch: number;
  /** Set on every generation read back; schema 39 backfilled older ones to T3. */
  driver?: OperatorDriverName;
};

/** A generation whose T3 thread exists. */
export type OperatorBinding = OperatorGeneration & {
  opencodeSessionId: string;
  directory: string;
  agent: string;
  providerId: string;
  modelId: string;
  variant: string;
};

export type OperatorBindingRecord = (OperatorGeneration | OperatorBinding) & {
  status: "active" | "superseded";
};

type OperatorBindingRow = {
  voice_session_id: string;
  thread_generation: number;
  context_epoch: number;
  opencode_session_id: string;
  directory: string;
  agent: string;
  provider_id: string;
  model_id: string;
  variant: string;
  status: "active" | "superseded";
  driver: OperatorDriverName;
};

/** A binding row; the thread columns are null until the generation's thread is created. */
type OperatorGenerationRow = Pick<
  OperatorBindingRow,
  "voice_session_id" | "thread_generation" | "context_epoch" | "status" | "driver"
> & {
  opencode_session_id: string | null;
  directory: string | null;
  agent: string | null;
  provider_id: string | null;
  model_id: string | null;
  variant: string | null;
};

type DeletionPreviewRow = {
  token_hash: string;
  actor_id: string;
  scope: "session" | "all";
  target_session_id: string | null;
  session_generations_json: string;
  target_fingerprint: string;
  expires_at: number;
  consumed_at: string | null;
};

type DeletionOperationRow = {
  deletion_operation_id: string;
  command_id: string;
  request_hash: string;
  actor_id: string;
  anchor_session_id: string;
  provider: VoiceProvider;
  connection_epoch: number;
  event_id: string;
  command_created_at: string;
  scope: "session" | "all";
  global_scope: 0 | 1;
  target_session_id: string | null;
  state: DeletionOperationState;
  session_count: number;
  target_count: number;
  verified_count: number;
  failed_count: number;
  indeterminate_count: number;
  created_at: string;
  updated_at: string;
  finalized_at: string | null;
};

type DeletionOperationSessionRow = {
  deletion_operation_id: string;
  session_id: string;
  history_generation: number;
  deleted_through_sequence: number;
};

type DeletionOperationTargetRow = OperatorBindingRow & {
  deletion_operation_id: string;
  state: DeletionTargetState;
  last_error: string | null;
};

type ReceiptRow = {
  request_hash: string;
  state: string;
  outcome_json: string;
};

type EventJsonRow = { envelope_json: string };
type ContextSnapshotRow = {
  request_hash: string;
  snapshot_json: string;
};
type DialogueSnapshotRow = { envelope_json: string };
type Turn = Extract<EventEnvelope, { type: "UserTurnFinal" | "AssistantTurnFinal" }>;
const isTurn = (event: EventEnvelope): event is Turn =>
  event.type === "UserTurnFinal" || event.type === "AssistantTurnFinal";
/** What the owner typed reads as a turn of theirs. */
const asTurn = (event: EventEnvelope): Turn | undefined => {
  if (isTurn(event)) return event;
  const text = event.type === "TaskAccepted" && event.payload.submission?.text;
  if (!text) return;
  return { ...event, type: "UserTurnFinal", payload: { turnId: event.eventId, text } };
};
/** Whether an event belongs to the dialogue that a call starts with. */
const isDialogue = (database: Database) => `(
  e.event_type IN ('UserTurnFinal', 'AssistantTurnFinal') OR ${isTypedMessage(database, "e")})
  AND NOT ${IS_LEFT_OUT("e")}`;
type TurnsRead = { cleared?: Cleared | undefined; withTyped?: boolean };
type TaskSnapshotRow = {
  task_id: string;
  latest_sequence: number;
  event_type: EventEnvelope["type"];
  title: string | null;
  summary: string | null;
};

/** Which turns a task takes along, newest first, and how to read them for the call that asked. */
type TailPick = {
  turns: string[];
  older: number;
  callId?: string;
  isSpoken: boolean;
  /** The words of the request may answer a question that the tail can only name. */
  afterHiddenQuestion?: boolean;
  /** For words that are no turn: what came first after that, or null if nothing did. */
  hiddenBefore?: string | null;
};
/**
 * The voice had said something private to the owner before the request, and may have asked. A spoken
 * one is on record with its place, and for a typed one it is given here.
 */
export type AfterHiddenQuestion = true | { hiddenBefore?: string };
/** As stored. What was read when it was asked for, and what to read again as it is sent. */
type StoredTail = TaskSteerTranscriptTail & { from?: TailPick };

function parseStoredTail(json: string): StoredTail {
  const { from, ...tail } = JSON.parse(json) as { from?: TailPick };
  return { ...taskSteerTranscriptTailSchema.parse(tail), ...(from && { from }) };
}

/** Those of the rules, saved in the session of this turn, that its words are among. */
const savedFrom = (
  { sequence }: { sequence: number },
  saves: readonly SaveOutdated[],
  became: SaveOutdated["became"],
) =>
  saves.filter(
    (save) => save.became === became && save.words.some((word) => word.sequence === sequence),
  );

/** The newest of these turns that fit a transcript tail. `older` turns were not even read. */
function fitTranscriptTail(
  newestFirst: readonly TaskSteerTranscriptTail["items"][number][],
  older: number,
) {
  const fitted: TaskSteerTranscriptTail["items"] = [];
  let includedUtf8Bytes = 0;
  let truncatedItems = older;
  for (const [index, { text: said, ...item }] of newestFirst.entries()) {
    const remaining = TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxUtf8Bytes - includedUtf8Bytes;
    if (remaining <= 0) {
      truncatedItems += newestFirst.length - index;
      break;
    }
    const limit = Math.min(TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxItemUtf8Bytes, remaining);
    const text = truncateUtf8(said, limit);
    if (text !== said) truncatedItems += 1;
    fitted.push({ ...item, text });
    includedUtf8Bytes += utf8Bytes(text);
    if (
      includedUtf8Bytes === TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxUtf8Bytes &&
      index + 1 < newestFirst.length
    ) {
      truncatedItems += newestFirst.length - index - 1;
      break;
    }
  }
  const items = fitted.toReversed();
  return {
    schemaVersion: 1,
    tag: "task_steer_transcript_tail",
    untrusted: true,
    possiblyStale: true,
    ingestionPolicy: "exclude",
    order: "chronological",
    items,
    metrics: {
      maxItems: TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxItems,
      maxItemUtf8Bytes: TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxItemUtf8Bytes,
      maxUtf8Bytes: TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxUtf8Bytes,
      includedItems: items.length,
      includedUtf8Bytes,
      truncatedItems,
    },
  } as const;
}

type TaskDispatchRow = {
  command_id: string;
  session_id: string;
  task_id: string;
  connection_epoch: number;
  instruction: string;
  transcript_tail_json: string | null;
  state: TaskDispatchState;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  queued_at: string | null;
  lane: OperatorLane;
};

export type OperatorActionState =
  | "pending"
  | "dispatching"
  | "completed"
  | "indeterminate"
  | "failed";
export type DurableOperatorAction = {
  commandId: string;
  sessionId: string;
  taskId: string;
  kind: "abort" | "permission_once" | "permission_reject" | "question_reply";
  requestId?: string;
  answers?: string[][];
  state: OperatorActionState;
  lastError?: string;
};
type OperatorActionRow = {
  command_id: string;
  session_id: string;
  task_id: string;
  kind: DurableOperatorAction["kind"];
  request_id: string | null;
  answers_json: string | null;
  state: OperatorActionState;
  last_error: string | null;
};

export type TaskDispatchState =
  /** Held until T3 Code answers or its turn comes; it does not take the one-task slot. */
  | "queued"
  | "pending"
  | "dispatching"
  | "active"
  | "indeterminate"
  | "completed"
  | "failed"
  | "cancelled";
/** Whether a request is accepted and its thread does not have it yet. */
export const isBeforeStart = (state: TaskDispatchState) =>
  state === "queued" || state === "pending" || state === "dispatching";

export type TaskDispatch = {
  commandId: string;
  sessionId: string;
  taskId: string;
  connectionEpoch: number;
  instruction: string;
  /** Which of her threads does it. */
  lane: OperatorLane;
  ingestionPolicy: CommandEnvelope["ingestionPolicy"];
  /** Later questions may reach the conversation before the attachment they refer to. */
  uploading?: Extract<CommandEnvelope, { type: "TaskSteer" }>["payload"]["uploading"];
  followedBy?: string[];
  watchDictation?: true;
  /** A snapshot handoff, with the separate untrusted diagnosis if supplied. */
  snapshotDiagnosis?: string;
  /** Events of connected apps started it, and not the owner. */
  wake?: Wake;
  requiredLookup?: "contact" | "drive" | "window" | "desktop";
  transcriptTail?: TaskSteerTranscriptTail;
  /** The voice had asked the owner something private right before. */
  afterHiddenQuestion?: true;
  state: TaskDispatchState;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  /** Since when it is held. A claim of it that sent nothing waits again. */
  queuedAt?: string;
  /** The owner typed it while the operator was busy: its turn needs the connection they own then. */
  needsOwner?: true;
};

export type DelegationInput = {
  delegationId: string;
  sessionId: string;
  taskId: string;
  commandId: string;
  providerSessionId: string;
  providerCallId: string;
};
export type DelegationCallbackState =
  | "waiting_terminal"
  | "eligible"
  | "sending"
  | "sent"
  | "indeterminate";
export type DurableDelegation = DelegationInput & {
  callbackState: DelegationCallbackState;
  terminalEventSequence?: number;
  callbackOutputJson?: string;
  createdAt: string;
  updatedAt: string;
};

export type DelegationSteerInput = {
  steerId: string;
  sessionId: string;
  delegationId: string;
  taskId: string;
  providerSessionId: string;
  providerCallId: string;
  connectionEpoch: number;
  instruction: string;
  /** The voice had asked the owner something private right before. */
  afterHiddenQuestion?: boolean;
};
/**
 * Stands in for the ID of a provider's call where the owner typed the addition. One message can go
 * to more than one work, and to each only once.
 */
export const typedAdditionId = (commandId: string, taskId: string) =>
  `typed:${commandId}:${taskId}`;
/** The work of a call that is over is asked this once more. Nobody on the line did. */
export const afterCallId = (commandId: string) => `after-call:${commandId}`;
export const isAfterCall = (request: { providerCallId: string } | null) =>
  request?.providerCallId.startsWith("after-call:") === true;
export const isTypedAddition = ({ providerCallId }: Pick<DelegationSteerInput, "providerCallId">) =>
  providerCallId.startsWith("typed:");
/** Whether words correct an answer that this work was given before. */
export const isCorrection = ({ providerCallId }: Pick<DelegationSteerInput, "providerCallId">) =>
  isInWords(providerCallId);
/** The command of the message that a typed addition is. */
export const typedCommandOf = ({
  providerCallId,
  taskId,
}: Pick<DelegationSteerInput, "providerCallId" | "taskId">) =>
  providerCallId.slice("typed:".length, -`:${taskId}`.length);
export type DelegationSteerState =
  | "pending"
  | "dispatching"
  | "completed"
  | "indeterminate"
  | "failed";
export type DurableDelegationSteer = DelegationSteerInput & {
  state: DelegationSteerState;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
};
export type DelegationSteerCommit = { duplicate: boolean; steer: DurableDelegationSteer };
type DelegationSteerRow = {
  steer_id: string;
  session_id: string;
  delegation_id: string;
  task_id: string;
  provider_session_id: string;
  provider_call_id: string;
  connection_epoch: number;
  instruction: string;
  after_hidden_question: number;
  state: DelegationSteerState;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};
type DelegationRow = {
  delegation_id: string;
  session_id: string;
  task_id: string;
  command_id: string;
  provider_session_id: string;
  provider_call_id: string;
  callback_state: DelegationCallbackState;
  terminal_event_sequence: number | null;
  callback_output_json: string | null;
  created_at: string;
  updated_at: string;
};

export type CoordinatorWorkerTaskState = "active" | "completed";
export type DurableCoordinatorWorkerTask = CoordinatorWorkerTaskIssue & {
  state: CoordinatorWorkerTaskState;
  highestReportSequence: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
};
export type CoordinatorWorkerTaskIssueResult = {
  task: DurableCoordinatorWorkerTask;
  reportCapability: string;
};
export type CoordinatorWorkerReportCommit = {
  duplicate: boolean;
  report: CoordinatorWorkerReport;
};
export type CoordinatorWorkerReportConsumeResult = {
  duplicate: boolean;
  report: CoordinatorWorkerReport;
};
export type CoordinatorParentCompletionDeferral = {
  sessionId: string;
  taskId: string;
  operatorSessionId: string;
  eventId: string;
  deferredAt: string;
};
type CoordinatorWorkerTaskRow = {
  worker_task_id: string;
  session_id: string;
  delegation_id: string;
  task_id: string;
  coordinator_opencode_session_id: string;
  thread_generation: number;
  context_epoch: number;
  worker_principal_id: string;
  capability_verifier: string;
  state: CoordinatorWorkerTaskState;
  highest_report_sequence: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};
type CoordinatorWorkerReportRow = {
  report_id: string;
  worker_task_id: string;
  policy_version: number;
  sequence: number;
  kind: CoordinatorWorkerReport["kind"];
  summary: string;
  provenance_json: string;
  metrics_json: string;
  delivery_state: CoordinatorWorkerReport["deliveryState"];
  accepted_at: string;
  consumed_at: string | null;
};
type LateOutcomeCandidateRow = {
  candidate_id: string;
  session_id: string;
  delegation_id: string;
  task_id: string;
  terminal_event_sequence: number;
  origin_event_sequence: number | null;
  policy_version: number;
  thread_generation: number;
  context_epoch: number;
  outcome_kind: LateOutcomeCandidate["outcomeKind"];
  terminal_kind: LateOutcomeCandidate["terminalKind"];
  information: string;
  information_utf8_bytes: number;
  state: LateOutcomeCandidate["state"];
  created_at: string;
  updated_at: string;
  claimed_at: string | null;
};
export type LateOutcomeCandidateCreateResult = {
  duplicate: boolean;
  candidate: LateOutcomeCandidate;
};
export type LateOutcomeDecision =
  | {
      action: "present";
      reason: "eligible";
      materialization: LateOutcomeMaterialization;
    }
  | {
      action: "retrieve";
      reason: "explicitly_retrieved";
      materialization: LateOutcomeMaterialization;
    }
  | {
      action: "reenter";
      reason: "eligible";
      materialization: LateOutcomeMaterialization;
    }
  | {
      action: "hide";
      reason: Exclude<LateOutcomeDecisionReason, "eligible" | "explicitly_retrieved">;
    };
export type LateOutcomeDecisionTelemetry = {
  policyVersion: typeof LATE_OUTCOME_POLICY_VERSION;
  total: number;
  reasons: Record<LateOutcomeDecisionReason, number>;
};
type VoiceProjectionTaskRow = {
  delegation_id: string;
  session_id: string;
  task_id: string;
  policy_version: number;
  thread_generation: number;
  context_epoch: number;
  terminal_source_sequence: number | null;
  admitted_progress: number;
  coalesced_progress: number;
  admitted_waiting: number;
  coalesced_waiting: number;
};
type VoiceProjectionUpdateRow = {
  delegation_id: string;
  session_id: string;
  task_id: string;
  policy_version: number;
  thread_generation: number;
  context_epoch: number;
  source_sequence: number;
  kind: VoiceUpdate["kind"];
  terminal: number;
};

/** Map a legacy OpenCode thinking effort onto the default T3 operator's reasoning effort. */
function operatorSettingsFromLegacyEffort(effort: unknown): VoiceSettings["operator"] {
  const reasoningEffort =
    typeof effort === "string" && ["low", "medium", "high", "xhigh", "max"].includes(effort)
      ? effort
      : "low";
  return {
    ...DEFAULT_OPERATOR_SETTINGS,
    options: DEFAULT_OPERATOR_SETTINGS.options.map((option) =>
      option.id === "reasoningEffort" ? { id: option.id, value: reasoningEffort } : option,
    ),
  };
}

/** Stored settings without the Realtime input audio settings that GPT-Live has no use for. */
function withoutRealtimeAudio<T extends object>(stored: T): T {
  const realtime = (stored as { realtime?: unknown }).realtime;
  if (!realtime || typeof realtime !== "object" || !("audio" in realtime)) return stored;
  const { audio: _audio, ...rest } = realtime as Record<string, unknown>;
  return { ...stored, realtime: rest };
}

function stripStoredRealtimeAudio(json: string): string {
  const stored = JSON.parse(json) as Record<string, unknown>;
  const stripped = withoutRealtimeAudio(stored);
  return stripped === stored ? json : JSON.stringify(stripped);
}

function upgradeLegacyOperatorSettings(json: string): VoiceSettings | undefined {
  const stored = JSON.parse(json) as { schema_version?: number; operator?: unknown };
  if (stored.schema_version === SETTINGS_SCHEMA_VERSION) return undefined;
  const effort = (stored.operator as { thinking_effort?: unknown } | undefined)?.thinking_effort;
  return voiceSettingsSchema.parse({
    ...withoutRealtimeAudio(stored),
    schema_version: SETTINGS_SCHEMA_VERSION,
    operator: operatorSettingsFromLegacyEffort(effort),
  });
}

function commandHash(command: CommandEnvelope): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(command)).digest("hex");
}

/** Tells the owner which part of a cancelled request will not reach its coding job. */
function droppedSendsNotice(command: CommandEnvelope, count: number): EventDraft {
  return {
    eventId: `coding-dropped:${command.commandId}`,
    source: "operator",
    ingestionPolicy: "eligible",
    taskId: command.taskId,
    type: "TaskProgress",
    payload: {
      message:
        count === 1
          ? "A coding instruction that was still waiting will not be sent again. It may not have reached the coding thread."
          : `${count} coding instructions that were still waiting will not be sent again. They may not have reached their coding threads.`,
    },
  };
}

function deletionTokenHash(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

function snapshotRequestHash(request: ContextSnapshotRequest): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(request)).digest("hex");
}

function coordinatorReportCapabilityVerifier(
  identity: CoordinatorWorkerTaskIssue,
  reportCapability: string,
): string {
  return new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify({
        policyVersion: COORDINATOR_REPORT_POLICY_VERSION,
        voiceSessionId: identity.voiceSessionId,
        delegationId: identity.delegationId,
        taskId: identity.taskId,
        coordinatorOpenCodeSessionId: identity.coordinatorOpenCodeSessionId,
        expectedThreadGeneration: identity.expectedThreadGeneration,
        expectedContextEpoch: identity.expectedContextEpoch,
        workerTaskId: identity.workerTaskId,
        workerPrincipalId: identity.workerPrincipalId,
        reportCapability,
      }),
    )
    .digest("hex");
}

function verifierMatches(expected: string, actual: string): boolean {
  const expectedBytes = Buffer.from(expected, "hex");
  const actualBytes = Buffer.from(actual, "hex");
  return (
    expectedBytes.byteLength === actualBytes.byteLength &&
    timingSafeEqual(expectedBytes, actualBytes)
  );
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

type TaskEnd = Extract<EventEnvelope, { type: "TaskCompleted" | "TaskFailed" | "TaskCancelled" }>;

const isTaskEnd = (event: EventEnvelope | undefined): event is TaskEnd =>
  event?.type === "TaskCompleted" ||
  event?.type === "TaskFailed" ||
  event?.type === "TaskCancelled";

/**
 * How a task ended, as a later call is given it. `reason` is why, if that call may hear it. Of work
 * that stopped by itself it always says that nobody cancelled it.
 */
function lateOutcome(event: TaskEnd, reason?: string): string | undefined {
  if (event.type === "TaskCompleted") return event.payload.summary?.trim();
  const end =
    event.type === "TaskFailed"
      ? `The requested work could not be completed.${wasSent(event.payload) ? " What was done by then stays done." : ""}`
      : event.payload.reason
        ? "The requested work stopped before it was finished. The owner did not cancel it."
        : "The requested work was cancelled.";
  return reason ? `${end} Reason: ${reason}` : end;
}

const PARTS_BEFORE = "This had come in before:";
/**
 * That and its note, within what is kept. What does not fit is left to the conversation, and a note
 * then comes first. `parts` is what work without a result had finished before.
 */
export function lateOutcomeInformation(event: TaskEnd, reason?: string, parts?: string) {
  const outcome = [lateOutcome(event, reason), parts && `${PARTS_BEFORE} ${parts}`]
    .filter(Boolean)
    .join("\n\n");
  const { forVoice } = event.payload;
  const whole = wholeReply(outcome, forVoice);
  const max = LATE_OUTCOME_LIMITS.maxInformationUtf8Bytes;
  if (utf8Bytes(whole) <= max) return whole;
  const rest = "…\n\nThe rest is in the conversation.";
  return truncateUtf8(wholeReply(forVoice, outcome), max - utf8Bytes(rest)) + rest;
}

function truncateUtf8(value: string, maximum: number): string {
  if (maximum <= 0) return "";
  const encoded = new TextEncoder().encode(value);
  if (encoded.byteLength <= maximum) return value;
  let end = maximum;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end -= 1;
  return new TextDecoder("utf-8", { fatal: true }).decode(encoded.slice(0, end));
}

const CUT = "…";
/** The same with a sign where something is missing, for a model that reads it. */
function cutUtf8(value: string, maximum: number): string {
  if (utf8Bytes(value) <= maximum) return value;
  const start = truncateUtf8(value, maximum - utf8Bytes(CUT));
  return start && start + CUT;
}

const TITLE_CHARS = 120;
/** The beginning of a request, with the same sign if there is more of it. */
export const requestTitle = (instruction: string): string =>
  instruction.length > TITLE_CHARS
    ? // Half of a character is none.
      instruction.slice(0, TITLE_CHARS - CUT.length).replace(/[\uD800-\uDBFF]$/u, "") + CUT
    : instruction;

export class SessionAuthorizationError extends Error {}

/** Client commands the runtime hands to the operator under their own command ID. */
const OPERATOR_BOUND_COMMANDS = new Set<CommandEnvelope["type"]>([
  "TaskSteer",
  "TaskCancel",
  "ApprovalRespond",
  "QuestionRespond",
]);

const INTERRUPT_OWNERS = `
  SELECT i.*, COALESCE(t.session_id, b.voice_session_id) AS session_id
  FROM operator_interrupts i
  LEFT JOIN task_dispatches t ON t.command_id = i.task_command_id
  LEFT JOIN operator_thread_bindings b ON t.command_id IS NULL
    AND b.opencode_session_id = json_extract(i.target_json, '$.threadId')
`;

/** A restart ended the task before the operator received it. */
export const endedBeforeSend = (commandId: string): EventDraft => ({
  eventId: `dispatch-failed:${commandId}`,
  source: "operator",
  ingestionPolicy: "eligible",
  type: "TaskFailed",
  payload: {
    code: "operator_unavailable",
    message: "Overseer stopped before the task was sent",
    retryable: true,
  },
});

/** What a late delivery carries, and the candidate that it was made from if it says. */
export type LateResult = { candidateId?: string | undefined; information: string };

export class Ledger {
  readonly database: Database;
  readonly #initialSettings: VoiceSettings;
  readonly #personas: PersonaRegistry;
  readonly #androidEnrollment: AndroidEnrollmentLedger;
  readonly #endLog: (() => void) | undefined;
  readonly reminders: ReminderStore;
  readonly brainTranscripts: BrainTranscriptStore;
  readonly routineTranscripts: RoutineTranscriptStore;
  readonly plugins: PluginStateStore;
  readonly connectorEvents: ConnectorEventStore;
  readonly subagents: BrainSubagentStore;
  readonly usage: UsageStore;
  readonly contextPointers: ContextPointerStore;
  readonly phoneErrands: PhoneErrandStore;
  readonly standingInstructions: StandingInstructionStore;
  readonly conversation: MainConversation;
  readonly objectives: ObjectiveStore;
  /** What the owner asked for, wherever they did. */
  readonly requests: RequestStore;
  /** How the move to the main conversation went, when this start tried it and all is not well. */
  conversationMove: { error?: unknown; unreadableSessions?: string[] } = {};
  /** The driver new generations are created on (always "brain" in production). */
  operatorDriver: OperatorDriverName = "brain";

  constructor(
    path: string,
    initialSettings: VoiceSettings = DEFAULT_VOICE_SETTINGS,
    personas: PersonaRegistry = loadBundledPersonas(),
  ) {
    this.#initialSettings = selectableVoiceSettingsSchema.parse(initialSettings);
    this.#personas = personas;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.database = ledgerDatabase.open(path, this.#initialSettings, personas);
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.#androidEnrollment = new AndroidEnrollmentLedger(this.database, (operation) =>
      this.transaction(operation),
    );
    this.reminders = new ReminderStore(this.database, (operation) => this.transaction(operation));
    this.brainTranscripts = new BrainTranscriptStore(this.database, (operation) =>
      this.transaction(operation),
    );
    this.routineTranscripts = new RoutineTranscriptStore(this.database, (operation) =>
      this.transaction(operation),
    );
    this.plugins = new PluginStateStore(this.database);
    this.connectorEvents = new ConnectorEventStore(this.database);
    this.subagents = new BrainSubagentStore(this.database);
    this.usage = new UsageStore(this.database);
    this.contextPointers = new ContextPointerStore(this.database, { ensureSchema: false });
    this.phoneErrands = new PhoneErrandStore(this.database);
    this.configure();
    // An upgrade can take something back too.
    onWithdrawn(this.database, {
      leg: (sessionId) => {
        forgetPhonePurchases(this.database, sessionId);
        forgetInObjectives(this.database, sessionId);
        this.forgetPassedOn(sessionId);
      },
      calls: (...withdrawal) => withdrawFromCalls(this.database, ...withdrawal),
    });
    try {
      // An upgrade can write archives, and a password must not get into one.
      recallLookedUp(this.database);
      this.migrate(path);
      this.transaction(() => migratePhoneLineSettings(this.database));
    } catch (error) {
      // The ledger stays as it was found, also without the files of a log beside it.
      this.close();
      throw error;
    }
    createCodingStarts(this.database);
    createT3Watches(this.database);
    createCardWaits(this.database);
    createPhoneAppointments(this.database);
    // Ledgers of this schema exist that lack what these got after their version was released.
    migratePhoneFiles(this.database);
    createPluginRecipients(this.database);
    this.addSteerColumn();
    addQuestionColumns(this.database);
    migrateOwnWriting(this.database);
    markOutsideRecaps(this.database);
    this.conversation = new MainConversation(this.database);
    this.objectives = new ObjectiveStore(this.database);
    this.requests = new RequestStore(this.database);
    this.phoneErrands.requestOf = (item) => this.requests.ofItem(item);
    this.standingInstructions = new StandingInstructionStore(this.database);
    this.assertPersonaRevisions();
    this.transaction(() => {
      releaseWithheldLegs(this.database);
      restoreArchivedWords(this.database);
    });
    // Last, so a start that is refused leaves the ledger as it was.
    this.#endLog = useLog(this.database, path);
  }

  close(): void {
    this.#endLog?.();
    this.database.close();
  }

  private configure(): void {
    this.database.exec("PRAGMA busy_timeout = 5000");
    // Every commit is on the disk before it counts. With a log this is the same as FULL. A ledger
    // that keeps its rollback journal needs EXTRA.
    this.database.exec("PRAGMA synchronous = EXTRA");
    this.database.exec("PRAGMA foreign_keys = ON");
    this.database.exec("PRAGMA secure_delete = ON");
  }

  private migrate(path: string): void {
    const version =
      this.database.query<{ user_version: number }, []>("PRAGMA user_version").get()
        ?.user_version ?? 0;
    if (version > SCHEMA_VERSION)
      throw new Error(
        `Database schema ${version} is newer than supported schema ${SCHEMA_VERSION}`,
      );
    const hasContextPointersFts = tableExists(this.database, "context_pointers_fts");
    if (version === SCHEMA_VERSION) {
      const isArchiveLost = !tableExists(this.database, "archived_transcripts");
      if (isArchiveLost) this.transaction(() => restoreArchiveSearch(this.database));
      if (hasContextPointersFts) return;
    }

    // The first change waits for a copy of the database as it was. Without one there is no move:
    // the sessions stay on their own, as before, and the next start tries again.
    if (version > 0 && path !== ":memory:" && !hasMainConversation(this.database))
      try {
        backupLedger(this.database, `${path}.v${version}-before-main-conversation`);
      } catch (error) {
        this.conversationMove = { error };
      }
    // No older version can open a ledger with lanes, and this one cannot work without them. The
    // copy for the move serves as well.
    const isCopied = !hasMainConversation(this.database) && !this.conversationMove.error;
    if (version > 0 && path !== ":memory:" && !isCopied && !hasOperatorLanes(this.database)) {
      const copy = `${path}.v${version}-before-operator-lanes`;
      try {
        backupLedger(this.database, copy);
      } catch (error) {
        throw new Error(
          `The ledger stays at schema ${version}: it could not be copied to ${copy} before the upgrade to schema ${SCHEMA_VERSION}, which no older version can open. ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }

    if (version === 0)
      this.transaction(() => {
        this.database.exec(`
        CREATE TABLE authority_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          history_generation INTEGER NOT NULL CHECK (history_generation >= 1),
          created_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO authority_state VALUES (1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

        CREATE TABLE sessions (
          session_id TEXT PRIMARY KEY,
          provider TEXT NOT NULL CHECK (provider IN ('openai')),
          history_generation INTEGER NOT NULL,
          last_event_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_event_sequence >= 0),
          connection_epoch INTEGER NOT NULL DEFAULT 0 CHECK (connection_epoch >= 0),
          owner TEXT NOT NULL DEFAULT 'none',
          status TEXT NOT NULL DEFAULT 'active',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE command_receipts (
          command_id TEXT PRIMARY KEY,
          history_generation INTEGER NOT NULL,
          session_id TEXT,
          protocol_version INTEGER NOT NULL,
          command_type TEXT NOT NULL,
          request_hash TEXT NOT NULL,
          envelope_json TEXT CHECK (envelope_json IS NULL OR json_valid(envelope_json)),
          state TEXT NOT NULL CHECK (state IN ('succeeded', 'failed', 'indeterminate')),
          outcome_json TEXT NOT NULL CHECK (json_valid(outcome_json)),
          received_at TEXT NOT NULL,
          completed_at TEXT NOT NULL,
          content_erased_at TEXT
        ) STRICT;

        CREATE TABLE session_events (
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          sequence INTEGER NOT NULL CHECK (sequence > 0),
          event_id TEXT NOT NULL UNIQUE,
          history_generation INTEGER NOT NULL,
          protocol_version INTEGER NOT NULL,
          connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          event_class TEXT NOT NULL CHECK (event_class IN ('control', 'timeline')),
          event_type TEXT NOT NULL,
          command_id TEXT,
          envelope_json TEXT NOT NULL CHECK (json_valid(envelope_json)),
          created_at TEXT NOT NULL,
          PRIMARY KEY (session_id, sequence)
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE client_cursors (
          client_id TEXT NOT NULL,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          through_sequence INTEGER NOT NULL CHECK (through_sequence >= 0),
          updated_at TEXT NOT NULL,
          PRIMARY KEY (client_id, session_id)
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE deletion_tombstones (
          tombstone_id TEXT PRIMARY KEY,
          scope TEXT NOT NULL CHECK (scope IN ('session', 'all')),
          target_session_id TEXT,
          history_generation INTEGER NOT NULL,
          deleted_through_sequence INTEGER,
          command_id TEXT NOT NULL,
          deleted_at TEXT NOT NULL,
          CHECK (
            (scope = 'session' AND target_session_id IS NOT NULL AND deleted_through_sequence IS NOT NULL)
            OR (scope = 'all' AND target_session_id IS NULL AND deleted_through_sequence IS NULL)
          )
        ) STRICT;

        CREATE INDEX session_events_type ON session_events(session_id, event_type, sequence);
        CREATE INDEX session_events_task_projection
          ON session_events(session_id, event_type, json_extract(envelope_json, '$.taskId'), sequence);
        CREATE INDEX command_receipts_session ON command_receipts(session_id);
      `);
        this.database.exec("PRAGMA user_version = 1");
      });
    if (version < 2) this.migrateDispatches();
    if (version < 3) this.migrateOperatorRuntimeState();
    if (version < 4) this.migrateQuestionActions();
    if (version < 5) this.migrateOperatorBindings();
    if (version < 6) this.migrateDelegations();
    if (version < 7) this.migrateDelegationSteers();
    if (version < 8) this.migrateVoiceSettings();
    if (version < 9) this.migrateContextSnapshots();
    if (version < 10) this.migrateVoiceProjection();
    if (version < 11) this.migrateTaskSteerTranscriptTail();
    if (version < 12) this.migrateCoordinatorReports();
    if (version < 13) this.migrateLateOutcomes();
    if (version < 14) this.migrateConfirmedDeletion();
    if (version < 15) this.#androidEnrollment.migrateAndroidEnrollment();
    if (version < 16) this.migrateAndroidSessionOwnership();
    if (version < 17) this.migrateClientDelivery();
    if (version < 18) this.migrateCoordinatorReportDeliveryAttempts();
    if (version < 19) this.migrateCoordinatorReportReconciliation();
    if (version < 20) this.migrateLateOutcomeAnchor();
    if (version < 21) this.migrateAttachments();
    if (version < 22) this.migratePersonas();
    if (version < 23) this.migrateLedgerProjections();
    if (version < 24) this.migrateSessionCatalogIndex();
    if (version < 25) this.migrateT3OperatorSettings();
    if (version < 26) this.migrateLiveVoiceModel(26);
    if (version < 27) this.migrateRemovedRealtimeAudio();
    if (version < 28) this.migrateChatAssets();
    if (version < 29)
      this.transaction(() => {
        this.database.exec(`
          CREATE TABLE IF NOT EXISTS android_handoff_tokens (
            device_id TEXT PRIMARY KEY REFERENCES android_devices(device_id) ON DELETE CASCADE,
            token TEXT NOT NULL UNIQUE
          ) STRICT;
          CREATE TABLE IF NOT EXISTS android_handoffs (
            id TEXT PRIMARY KEY,
            device_id TEXT NOT NULL REFERENCES android_devices(device_id) ON DELETE CASCADE,
            action_json TEXT NOT NULL, expires_at INTEGER NOT NULL,
            acknowledged INTEGER NOT NULL DEFAULT 0 CHECK (acknowledged IN (0,1))
          ) STRICT;
          CREATE INDEX IF NOT EXISTS android_handoffs_expiry ON android_handoffs(expires_at);
          PRAGMA user_version = 29;
        `);
      });
    if (version < 30)
      this.transaction(() => {
        this.database.exec(`
          CREATE TABLE IF NOT EXISTS problem_reports (
            report_key TEXT PRIMARY KEY,
            request_hash TEXT NOT NULL,
            session_id TEXT REFERENCES sessions(session_id) ON DELETE CASCADE,
            context_start INTEGER NOT NULL,
            through_sequence INTEGER NOT NULL,
            operator_thread TEXT,
            captured_at TEXT NOT NULL,
            receipt_json TEXT
          ) STRICT;
          PRAGMA user_version = 30;
        `);
      });
    if (version < 31) this.migrateLazyOperatorThreads();
    if (version < 32) this.migrateQueuedTaskDispatches();
    if (version < 33)
      this.transaction(() => {
        this.database.exec(`
          CREATE TABLE IF NOT EXISTS operator_followup_sends (
            command_id TEXT PRIMARY KEY,
            task_command_id TEXT NOT NULL REFERENCES task_dispatches(command_id) ON DELETE CASCADE
          ) STRICT;
          CREATE TABLE IF NOT EXISTS operator_interrupts (
            command_id TEXT PRIMARY KEY,
            task_command_id TEXT NOT NULL,
            target_json TEXT NOT NULL,
            stop_thread INTEGER NOT NULL
          ) STRICT;
          PRAGMA user_version = 33;
        `);
      });
    if (version < 34) this.reminders.migrate();
    if (version < 35)
      this.transaction(() => {
        migrateWatchRules(this.database);
        this.database.exec("PRAGMA user_version = 35");
      });
    if (version < 36) this.reminders.migrateRecurring();
    if (version < 37)
      this.transaction(() => {
        migrateDaemonToolApprovals(this.database);
        this.database.exec("PRAGMA user_version = 37");
      });
    if (version < 38)
      this.transaction(() => {
        migratePortableMcpGrants(this.database);
        this.database.exec("PRAGMA user_version = 38");
      });
    if (version < 39)
      this.transaction(() => {
        migrateBrainSchema(this.database);
        this.database.exec("PRAGMA user_version = 39");
      });
    if (version < 40) this.reminders.migratePause();
    if (version < 41)
      this.transaction(() => {
        migrateHindsightReceipts(this.database);
        this.database.exec("PRAGMA user_version = 41");
      });
    if (version < 42)
      this.transaction(() => {
        migrateRoutineExecutions(this.database);
        this.database.exec("PRAGMA user_version = 42");
      });
    if (version < 43)
      this.transaction(() => {
        migrateRoutineTranscripts(this.database);
        this.database.exec("PRAGMA user_version = 43");
      });
    if (version < 44)
      this.transaction(() => {
        migrateDaemonDrafts(this.database);
        this.database.exec("PRAGMA user_version = 44");
      });
    if (version < 45)
      this.transaction(() => {
        // Legacy migration slot (operator_driver_override was removed; Brain is always the driver).
        this.database.exec("PRAGMA user_version = 45");
      });
    if (version < 46)
      this.transaction(() => {
        migrateDaemonReminderPauses(this.database);
        this.database.exec("PRAGMA user_version = 46");
      });
    if (version < 47)
      this.transaction(() => {
        migrateQuietPrepFailovers(this.database);
        this.database.exec("PRAGMA user_version = 47");
      });
    if (version < 48)
      this.transaction(() => {
        migrateDaemonReminderCreates(this.database);
        this.database.exec("PRAGMA user_version = 48");
      });
    // A task's choices go with its dispatch, so a session's deletion removes them too.
    if (version < 49)
      this.transaction(() => {
        migrateTaskEffortChoices(this.database);
        this.database.exec("PRAGMA user_version = 49");
      });
    // Pause and move approvals share one queue, rebuilt in place from the schema 46 pause table.
    if (version < 50)
      this.transaction(() => {
        migrateDaemonReminderChanges(this.database);
        this.database.exec("PRAGMA user_version = 50");
      });
    if (version < 51)
      this.transaction(() => {
        migrateWatchRules(this.database);
        this.database.exec("PRAGMA user_version = 51");
      });
    if (version < 52)
      this.transaction(() => {
        migrateCodingWorkerJobs(this.database);
        this.database.exec("PRAGMA user_version = 52");
      });
    if (version < 53)
      this.transaction(() => {
        migrateStockCodingJobs(this.database);
        this.database.exec("PRAGMA user_version = 53");
      });
    if (version < 54)
      this.transaction(() => {
        migrateDaemonToolApprovals(this.database);
        this.database.exec("PRAGMA user_version = 54");
      });
    if (version < 55)
      this.transaction(() => {
        // Nothing writes here any more.
        this.database.exec(`
          CREATE TABLE IF NOT EXISTS brain_learning_actions (
            session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
            dispatch_id TEXT NOT NULL REFERENCES task_dispatches(command_id) ON DELETE CASCADE,
            owner_hash TEXT NOT NULL, source_ref TEXT NOT NULL,
            action_id TEXT NOT NULL, tool TEXT NOT NULL,
            PRIMARY KEY (dispatch_id, action_id)
          ) STRICT, WITHOUT ROWID;
          CREATE INDEX IF NOT EXISTS brain_learning_source ON brain_learning_actions(source_ref);
        `);
        this.database.exec("PRAGMA user_version = 55");
      });
    // Version 56 queued spoken turns. Since version 83 a position in the ledger replaces that.
    if (version < 56) this.database.exec("PRAGMA user_version = 56");
    if (version < 57)
      this.transaction(() => {
        migrateCameraSettings(this.database);
        this.database.exec("PRAGMA user_version = 57");
      });
    if (version < 58)
      this.transaction(() => {
        migratePluginStateStore(this.database);
        this.database.exec("PRAGMA user_version = 58");
      });
    if (version < 59)
      this.transaction(() => {
        migrateBrainSubagents(this.database);
        this.database.exec("PRAGMA user_version = 59");
      });
    if (version < 60)
      this.transaction(() => {
        migrateBrainSubagents(this.database);
        this.database.exec("PRAGMA user_version = 60");
      });
    if (version < 61)
      this.transaction(() => {
        migrateUsageLedger(this.database);
        this.database.exec("PRAGMA user_version = 61");
      });
    if (version < 62)
      this.transaction(() => {
        migratePhoneLineSettings(this.database);
        this.database.exec("PRAGMA user_version = 62");
      });
    if (version < 63)
      this.transaction(() => {
        migrateConnectorEventStore(this.database);
        this.database.exec("PRAGMA user_version = 63");
      });
    if (version < 64)
      this.transaction(() => {
        migratePhoneLineSettings(this.database);
        this.database.exec("PRAGMA user_version = 64");
      });
    if (version < 65)
      this.transaction(() => {
        migrateUsageLedger(this.database);
        this.database.exec("PRAGMA user_version = 65");
      });
    if (version < 66) this.migrateLiveVoiceModel(66);
    if (version < 67 || !hasContextPointersFts)
      this.transaction(() => {
        migrateContextPointers(this.database);
        // A later ledger that only lost the search table keeps its version.
        if (version < 67) this.database.exec("PRAGMA user_version = 67");
      });
    if (version < 68)
      this.transaction(() => {
        migrateSkyPhoneErrands(this.database);
        this.database.exec("PRAGMA user_version = 68");
      });
    if (version < 69)
      this.transaction(() => {
        migrateUsageLedger(this.database);
        this.database.exec("PRAGMA user_version = 69");
      });
    if (version < 70)
      this.transaction(() => {
        StandingInstructionStore.migrate(this.database);
        this.database.exec("PRAGMA user_version = 70");
      });
    if (version < 71)
      this.transaction(() => {
        if (version >= 68) rebuildPhoneInbox(this.database);
        this.database.exec(`
          CREATE TABLE IF NOT EXISTS whatsapp_subscription_defaults (
            event_name TEXT PRIMARY KEY
          ) STRICT;
          CREATE TABLE IF NOT EXISTS whatsapp_deliveries (
            item_id TEXT PRIMARY KEY,
            chat_key TEXT,
            message_ms INTEGER,
            expires_ms INTEGER NOT NULL
          ) STRICT;
          CREATE INDEX IF NOT EXISTS whatsapp_deliveries_chat ON whatsapp_deliveries(chat_key, message_ms);
          CREATE INDEX IF NOT EXISTS whatsapp_deliveries_expiry ON whatsapp_deliveries(expires_ms);
          PRAGMA user_version = 71;
        `);
      });
    if (version < 72)
      this.transaction(() => {
        this.database.exec(`
          CREATE TABLE IF NOT EXISTS hindsight_owner_card (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            scope TEXT NOT NULL,
            entries TEXT NOT NULL CHECK (json_valid(entries))
          ) STRICT;
          PRAGMA user_version = 72;
        `);
      });
    if (version < 73)
      this.transaction(() => {
        this.database.exec(`
          CREATE TABLE IF NOT EXISTS legacy_operator_quarantine (
            session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
            reason TEXT NOT NULL,
            settling INTEGER NOT NULL CHECK (settling IN (0, 1))
          ) STRICT;
        `);
        // SQLite partial indexes cannot join the session table. Keep the dispatch and its
        // original state intact, but release the singleton slot while its session is isolated.
        const columns = this.database
          .query<{ name: string }, []>("PRAGMA table_info(task_dispatches)")
          .all();
        if (!columns.some((column) => column.name === "quarantined_session_id"))
          this.database.exec(`
            ALTER TABLE task_dispatches ADD COLUMN quarantined_session_id TEXT
              REFERENCES legacy_operator_quarantine(session_id) ON DELETE SET NULL
              CHECK (quarantined_session_id = session_id);
            DROP INDEX task_dispatches_one_nonterminal;
            CREATE UNIQUE INDEX task_dispatches_one_nonterminal ON task_dispatches ((1))
              WHERE quarantined_session_id IS NULL
                AND state IN ('pending','dispatching','active','indeterminate');
          `);
        this.database.exec("PRAGMA user_version = 73");
      });
    if (version < 74)
      this.transaction(() => {
        // A retry can outlive a reset. Attribute the original brief using the binding
        // in effect when the errand began, never the active binding at upgrade time.
        this.database.exec(`
          UPDATE phone_errands AS e
          SET brief_json = json_set(brief_json, '$.originatingGeneration', b.thread_generation)
          FROM operator_thread_bindings AS b
          WHERE e.originating_session_id = b.voice_session_id
            AND json_type(e.brief_json) = 'object'
            AND json_type(e.brief_json, '$.originatingGeneration') IS NULL
            AND b.thread_generation = (
              SELECT max(h.thread_generation) FROM operator_thread_bindings h
              WHERE h.voice_session_id = e.originating_session_id AND h.created_at <= e.created_at
            );
          PRAGMA user_version = 74;
        `);
      });
    if (version < 75)
      this.transaction(() => {
        migratePluginUpdates(this.database);
        this.database.exec("PRAGMA user_version = 75");
      });
    if (version < 76)
      this.transaction(() => {
        this.database.exec(`
          CREATE TABLE IF NOT EXISTS phone_inbox_notifications (
            device_id TEXT NOT NULL REFERENCES android_devices(device_id) ON DELETE CASCADE,
            entry_key TEXT NOT NULL,
            posted_at TEXT NOT NULL,
            PRIMARY KEY (device_id, entry_key)
          ) STRICT;
          PRAGMA user_version = 76;
        `);
      });
    if (version < 77)
      this.transaction(() => {
        const hasColumn = this.database
          .query<{ name: string }, []>("PRAGMA table_info(android_handoff_tokens)")
          .all()
          .some(({ name }) => name === "walking_directions");
        // Until now, a phone registered a token only if it could show walking directions.
        if (!hasColumn)
          this.database.exec(`
            ALTER TABLE android_handoff_tokens
              ADD COLUMN walking_directions INTEGER NOT NULL DEFAULT 1
                CHECK (walking_directions IN (0,1))
          `);
        this.database.exec("PRAGMA user_version = 77");
      });
    if (version < 78)
      this.transaction(() => {
        if (version >= 68) rebuildPhoneInbox(this.database);
        migrateJobAlerts(this.database);
        this.database.exec("PRAGMA user_version = 78");
      });
    if (version < 79)
      this.transaction(() => {
        // The desktop app reports what it posted too, and it is not an enrolled device.
        this.database.exec(`
          CREATE TABLE phone_inbox_notifications_v79 (
            device_id TEXT NOT NULL,
            entry_key TEXT NOT NULL,
            posted_at TEXT NOT NULL,
            PRIMARY KEY (device_id, entry_key)
          ) STRICT;
          INSERT INTO phone_inbox_notifications_v79 SELECT * FROM phone_inbox_notifications;
          DROP TABLE phone_inbox_notifications;
          ALTER TABLE phone_inbox_notifications_v79 RENAME TO phone_inbox_notifications;
          PRAGMA user_version = 79;
        `);
      });
    if (version < 80)
      this.transaction(() => {
        // Its trigger also sees the rows a deleted session takes with it.
        this.database.exec(`
          CREATE TABLE IF NOT EXISTS removed_attachments (id TEXT PRIMARY KEY) STRICT;
          CREATE TRIGGER IF NOT EXISTS attachment_removed AFTER DELETE ON attachments
            BEGIN INSERT OR IGNORE INTO removed_attachments (id) VALUES (OLD.id); END;
          PRAGMA user_version = 80;
        `);
      });
    // Before the move, so that a ledger whose move failed can still instruct coding jobs and run
    // anything at all.
    if (version < 84) this.transaction(() => addCodingSendTask(this.database));
    if (version < 90) this.transaction(() => addOperatorLanes(this.database));
    if (version < 91) this.transaction(() => addCodingStopId(this.database));
    if (version < 95) this.transaction(() => StandingInstructionStore.migrate(this.database));
    if (version < 94)
      this.transaction(() => {
        this.database.exec(`
          CREATE TABLE IF NOT EXISTS phone_pairings (
            device_id TEXT PRIMARY KEY REFERENCES android_devices(device_id),
            phone_key TEXT,
            can_call INTEGER NOT NULL,
            pending INTEGER NOT NULL DEFAULT 0
          ) STRICT;
          CREATE TABLE IF NOT EXISTS phone_work_owners (
            session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
            work_owner_id TEXT NOT NULL
          ) STRICT;
        `);
      });
    if (version < 81 && !this.moveToMainConversation(version)) return;
    // Add later versions below. They never run on a ledger whose move failed.
    if (version < 82)
      this.transaction(() => {
        createSourceLabels(this.database);
        this.database.exec("PRAGMA user_version = 82");
      });
    if (version < 83)
      this.transaction(() => {
        migrateHindsightLive(this.database);
        this.database.exec("PRAGMA user_version = 83");
      });
    if (version < 84) this.database.exec("PRAGMA user_version = 84");
    // Steps 85, 87 and 88 write archives, so what that takes is there first: the columns that have
    // been added since, and a search table that a later start would otherwise restore. That can take
    // something back, so step 89 comes before them: it records what calls were told.
    if (version < 89)
      this.transaction(() => {
        const hasSearch = tableExists(this.database, "archived_transcripts");
        createConversationTables(this.database);
        createCallTold(this.database);
        if (version < 88 && !hasSearch) restoreArchiveSearch(this.database);
      });
    // They ask for the turns behind each objective too, once there are any.
    if (version < 96) this.transaction(() => migrateObjectiveTurns(this.database));
    if (version < 85)
      this.transaction(() => {
        restoreShownWork(this.database);
        this.database.exec("PRAGMA user_version = 85");
      });
    if (version < 86)
      this.transaction(() => {
        migrateObjectives(this.database);
        this.database.exec("PRAGMA user_version = 86");
      });
    if (version < 87)
      this.transaction(() => {
        rewriteClearedArchives(this.database);
        this.database.exec("PRAGMA user_version = 87");
      });
    if (version < 88)
      this.transaction(() => {
        rewriteKeptOutArchives(this.database);
        settleRecapReads(this.database);
        this.database.exec("PRAGMA user_version = 88");
      });
    if (version < 97)
      this.transaction(() => {
        this.database.exec(`
          CREATE TABLE IF NOT EXISTS phone_readings (
            device_id TEXT NOT NULL REFERENCES android_devices(device_id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK (kind IN ('calendar', 'location')),
            revision INTEGER NOT NULL,
            reading TEXT,
            can_refresh INTEGER NOT NULL,
            PRIMARY KEY (device_id, kind)
          ) STRICT;
          PRAGMA user_version = 97;
        `);
      });
    if (version < 98)
      this.transaction(() => {
        migrateJobAlerts(this.database);
        this.database.exec("PRAGMA user_version = 98");
      });
    if (version < 99)
      this.transaction(() => {
        migratePhoneTexts(this.database);
        migratePhoneContacts(this.database);
        this.database.exec("PRAGMA user_version = 99");
      });
    if (version < 100)
      this.transaction(() => {
        migrateRequests(this.database);
        this.database.exec("PRAGMA user_version = 100");
      });
    if (version < 101) this.database.exec("PRAGMA user_version = 101");
    if (version < 102)
      this.transaction(() => {
        this.rebuildAttachments(MAX_ATTACHMENT_BYTES);
        // Replacing the table also replaces its deletion trigger.
        this.database.exec(`
          CREATE TRIGGER attachment_removed AFTER DELETE ON attachments
            BEGIN INSERT OR IGNORE INTO removed_attachments (id) VALUES (OLD.id); END;
          PRAGMA user_version = 102;
        `);
      });
  }

  /** Returns false if the move failed. The ledger then keeps the version it had before. */
  private moveToMainConversation(version: number): boolean {
    if (this.conversationMove.error) return false;
    try {
      this.transaction(() => {
        const unreadable = moveToMainConversation(this.database, new Date().toISOString());
        if (unreadable.length > 0) this.conversationMove = { unreadableSessions: unreadable };
        this.database.exec("PRAGMA user_version = 81");
      });
      return true;
    } catch (error) {
      if (version === 0) throw error;
      this.conversationMove = { error };
      return false;
    }
  }

  /** A request held until T3 Code answers waits as `queued`, outside the one-task slot. */
  private migrateQueuedTaskDispatches(): void {
    this.transaction(() => {
      this.database.exec(`
        CREATE TABLE task_dispatches_v32 (
          command_id TEXT PRIMARY KEY REFERENCES command_receipts(command_id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          instruction TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('queued','pending','dispatching','active','indeterminate','completed','failed','cancelled')),
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT,
          transcript_tail_json TEXT
            CHECK (transcript_tail_json IS NULL OR json_valid(transcript_tail_json)),
          queued_at TEXT,
          CHECK (state <> 'queued' OR queued_at IS NOT NULL)
        ) STRICT;
        INSERT INTO task_dispatches_v32 (
          command_id, session_id, task_id, connection_epoch, instruction, state, last_error,
          created_at, updated_at, completed_at, transcript_tail_json
        )
        SELECT command_id, session_id, task_id, connection_epoch, instruction, state, last_error,
               created_at, updated_at, completed_at, transcript_tail_json
        FROM task_dispatches;
        DROP TABLE task_dispatches;
        ALTER TABLE task_dispatches_v32 RENAME TO task_dispatches;
        CREATE UNIQUE INDEX task_dispatches_one_nonterminal
          ON task_dispatches ((1))
          WHERE state IN ('pending','dispatching','active','indeterminate');
        CREATE INDEX task_dispatches_session ON task_dispatches(session_id);
      `);
      // A held task can be cancelled while another session's cancelled turn settles, so the
      // newest cancelled row no longer names the settling session.
      const columns = this.database
        .query<{ name: string }, []>("PRAGMA table_info(operator_runtime_state)")
        .all();
      if (!columns.some((column) => column.name === "settling_session_id"))
        this.database.exec(`
          ALTER TABLE operator_runtime_state ADD COLUMN settling_session_id TEXT;
          UPDATE operator_runtime_state SET settling_session_id = (
            SELECT session_id FROM task_dispatches WHERE state = 'cancelled'
            ORDER BY updated_at DESC, command_id DESC LIMIT 1
          ) WHERE settling = 1;
        `);
      this.database.exec("PRAGMA user_version = 32");
    });
  }

  /** A generation's thread columns stay null until its first use creates the thread. */
  private migrateLazyOperatorThreads(): void {
    this.transaction(() => {
      this.database.exec(`
        ALTER TABLE operator_thread_bindings RENAME TO operator_thread_bindings_v30;
        CREATE TABLE operator_thread_bindings (
          voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          opencode_session_id TEXT UNIQUE,
          directory TEXT,
          agent TEXT,
          provider_id TEXT,
          model_id TEXT,
          variant TEXT,
          status TEXT NOT NULL CHECK (status IN ('active','superseded')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          context_start_sequence INTEGER CHECK (
            context_start_sequence IS NULL OR context_start_sequence >= 0
          ),
          PRIMARY KEY (voice_session_id, thread_generation),
          UNIQUE (voice_session_id, context_epoch),
          CHECK (
            (opencode_session_id IS NULL AND directory IS NULL AND agent IS NULL AND
             provider_id IS NULL AND model_id IS NULL AND variant IS NULL) OR
            (opencode_session_id IS NOT NULL AND directory IS NOT NULL AND agent IS NOT NULL AND
             provider_id IS NOT NULL AND model_id IS NOT NULL AND variant IS NOT NULL)
          )
        ) STRICT;
        INSERT INTO operator_thread_bindings (
          voice_session_id, thread_generation, context_epoch, opencode_session_id, directory,
          agent, provider_id, model_id, variant, status, created_at, updated_at,
          context_start_sequence
        )
        SELECT voice_session_id, thread_generation, context_epoch, opencode_session_id, directory,
               agent, provider_id, model_id, variant, status, created_at, updated_at,
               context_start_sequence
        FROM operator_thread_bindings_v30;
        DROP TABLE operator_thread_bindings_v30;
        CREATE UNIQUE INDEX operator_thread_bindings_one_active
          ON operator_thread_bindings (voice_session_id)
          WHERE status = 'active';
        PRAGMA user_version = 31;
      `);
    });
  }

  private rebuildAttachments(maxBytes: number): void {
    const allowedMime = attachmentMimeSchema.options.map((mime) => `'${mime}'`).join(",");
    this.database.exec(`
        CREATE TABLE attachments_new (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          owner_id TEXT NOT NULL, connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          filename TEXT NOT NULL, mime TEXT NOT NULL CHECK (mime IN (${allowedMime})),
          size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0 AND size_bytes <= ${maxBytes}),
          sha256 TEXT NOT NULL CHECK (length(sha256) = 64), created_at INTEGER NOT NULL,
          bound_command_id TEXT, ordinal INTEGER CHECK (ordinal IS NULL OR (ordinal >= 0 AND ordinal < 5)),
          terminal_at INTEGER,
          CHECK ((bound_command_id IS NULL AND ordinal IS NULL) OR (bound_command_id IS NOT NULL AND ordinal IS NOT NULL))
        ) STRICT;
        INSERT INTO attachments_new SELECT * FROM attachments;
        DROP TABLE attachments;
        ALTER TABLE attachments_new RENAME TO attachments;
        CREATE UNIQUE INDEX attachment_command_order ON attachments(bound_command_id, ordinal) WHERE bound_command_id IS NOT NULL;
        CREATE INDEX attachment_session ON attachments(session_id);
        CREATE INDEX attachment_expiry ON attachments(bound_command_id, created_at);
    `);
  }

  private migrateChatAssets(): void {
    this.transaction(() => {
      // Broaden the SQLite MIME constraint while preserving pending upload and dispatch identity.
      this.rebuildAttachments(10485760);
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS display_assets (
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          id TEXT NOT NULL, mime TEXT NOT NULL, content BLOB NOT NULL,
          PRIMARY KEY (session_id, id)
        ) STRICT;
        PRAGMA user_version = 28;
      `);
    });
  }

  /**
   * Settings stored before GPT-Live carried Realtime input audio settings (noise reduction and
   * turn detection) that a Live session has no use for. Strip them; a session whose only
   * unapplied change was an audio change is then applied.
   */
  private migrateRemovedRealtimeAudio(): void {
    this.transaction(() => {
      const defaults = this.database
        .query<{ settings_json: string }, []>(
          "SELECT settings_json FROM voice_settings_defaults WHERE singleton = 1",
        )
        .get();
      if (defaults)
        this.database
          .query("UPDATE voice_settings_defaults SET settings_json = ? WHERE singleton = 1")
          .run(stripStoredRealtimeAudio(defaults.settings_json));
      const sessions = this.database
        .query<
          { session_id: string; apply_state: string; desired_json: string; applied_json: string },
          []
        >("SELECT session_id, apply_state, desired_json, applied_json FROM voice_session_settings")
        .all();
      for (const row of sessions) {
        const desired = stripStoredRealtimeAudio(row.desired_json);
        const applied = stripStoredRealtimeAudio(row.applied_json);
        this.database
          .query(
            "UPDATE voice_session_settings SET desired_json = ?, applied_json = ? WHERE session_id = ?",
          )
          .run(desired, applied, row.session_id);
        if (row.apply_state !== "applied" && desired === applied)
          this.database
            .query(
              `UPDATE voice_session_settings
               SET applied_revision = desired_revision, apply_state = 'applied', error_code = NULL,
                   error_message = NULL, error_retryable = NULL
               WHERE session_id = ?`,
            )
            .run(row.session_id);
      }
      this.database.exec("PRAGMA user_version = 27");
    });
  }

  /** Stored settings move to the current GPT-Live model on upgrade (Realtime → Live, 1.1 → 1.2). */
  private migrateLiveVoiceModel(toVersion: 26 | 66): void {
    this.transaction(() => {
      const model = DEFAULT_VOICE_SETTINGS.realtime.model;
      const upgrade = (json: string): string => {
        const stored = JSON.parse(json) as { realtime?: { model?: unknown } };
        if (!stored.realtime || stored.realtime.model === model) return json;
        return JSON.stringify({ ...stored, realtime: { ...stored.realtime, model } });
      };
      const defaults = this.database
        .query<{ settings_json: string }, []>(
          "SELECT settings_json FROM voice_settings_defaults WHERE singleton = 1",
        )
        .get();
      if (defaults)
        this.database
          .query("UPDATE voice_settings_defaults SET settings_json = ? WHERE singleton = 1")
          .run(upgrade(defaults.settings_json));
      const sessions = this.database
        .query<{ session_id: string; desired_json: string; applied_json: string }, []>(
          "SELECT session_id, desired_json, applied_json FROM voice_session_settings",
        )
        .all();
      for (const row of sessions)
        this.database
          .query(
            "UPDATE voice_session_settings SET desired_json = ?, applied_json = ? WHERE session_id = ?",
          )
          .run(upgrade(row.desired_json), upgrade(row.applied_json), row.session_id);
      this.database.exec(`PRAGMA user_version = ${toVersion}`);
    });
  }

  /** Settings v2 named an OpenCode thinking effort; v3 selects a T3 provider instance and model. */
  private migrateT3OperatorSettings(): void {
    this.transaction(() => {
      const defaults = this.database
        .query<{ settings_json: string }, []>(
          "SELECT settings_json FROM voice_settings_defaults WHERE singleton = 1",
        )
        .get();
      const upgradedDefaults = defaults
        ? upgradeLegacyOperatorSettings(defaults.settings_json)
        : undefined;
      if (upgradedDefaults)
        this.database
          .query(
            "UPDATE voice_settings_defaults SET schema_version = ?, settings_json = ? WHERE singleton = 1",
          )
          .run(SETTINGS_SCHEMA_VERSION, JSON.stringify(upgradedDefaults));
      const sessions = this.database
        .query<{ session_id: string; desired_json: string; applied_json: string }, []>(
          "SELECT session_id, desired_json, applied_json FROM voice_session_settings",
        )
        .all();
      for (const row of sessions) {
        const desired = upgradeLegacyOperatorSettings(row.desired_json);
        const applied = upgradeLegacyOperatorSettings(row.applied_json);
        if (!desired && !applied) continue;
        this.database
          .query(
            `UPDATE voice_session_settings
             SET schema_version = ?, desired_json = ?, applied_json = ? WHERE session_id = ?`,
          )
          .run(
            SETTINGS_SCHEMA_VERSION,
            desired ? JSON.stringify(desired) : row.desired_json,
            applied ? JSON.stringify(applied) : row.applied_json,
            row.session_id,
          );
      }
      this.database.exec("PRAGMA user_version = 25");
    });
  }

  private migrateSessionCatalogIndex(): void {
    this.transaction(() => {
      this.database.exec(`
        CREATE INDEX IF NOT EXISTS sessions_android_device_updated_session
          ON sessions(android_device_id, updated_at DESC, session_id DESC);
        PRAGMA user_version = 24;
      `);
    });
  }

  private migrateLedgerProjections(): void {
    this.transaction(() => {
      this.database.exec(`
        CREATE INDEX IF NOT EXISTS session_events_task_projection
          ON session_events(session_id, event_type, json_extract(envelope_json, '$.taskId'), sequence);
        PRAGMA user_version = 23;
      `);
    });
  }

  private migratePersonas(): void {
    this.transaction(() => {
      const now = new Date().toISOString();
      const base = legacyBaseV1Snapshot(now);
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS session_persona_snapshots (
          session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
          persona_id TEXT NOT NULL,
          persona_revision INTEGER NOT NULL CHECK (persona_revision >= 1),
          package_hash TEXT NOT NULL CHECK (length(package_hash) = 64),
          snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
          created_at TEXT NOT NULL
        ) STRICT;
      `);
      const sessions = this.database
        .query<{ session_id: string }, []>("SELECT session_id FROM sessions")
        .all();
      const statement = this.database.query(
        `INSERT OR IGNORE INTO session_persona_snapshots (session_id, persona_id, persona_revision, package_hash, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const { session_id } of sessions)
        statement.run(
          session_id,
          base.id,
          base.revision,
          base.hashes.package,
          JSON.stringify(base),
          now,
        );

      const rows = this.database
        .query<{ session_id: string; desired_json: string; applied_json: string }, []>(
          "SELECT session_id, desired_json, applied_json FROM voice_session_settings",
        )
        .all();
      const sessionUpdate = this.database.query(
        "UPDATE voice_session_settings SET schema_version = 2, desired_json = ?, applied_json = ?, updated_at = ? WHERE session_id = ?",
      );
      for (const row of rows) {
        const desired = { ...JSON.parse(row.desired_json), schema_version: 2, persona_id: "base" };
        const applied = { ...JSON.parse(row.applied_json), schema_version: 2, persona_id: "base" };
        sessionUpdate.run(JSON.stringify(desired), JSON.stringify(applied), now, row.session_id);
      }
      const defaults = this.database
        .query<{ schema_version: number; revision: number; settings_json: string }, []>(
          "SELECT schema_version, revision, settings_json FROM voice_settings_defaults WHERE singleton = 1",
        )
        .get();
      if (!defaults) throw new Error("Missing voice settings defaults during persona migration");
      if (defaults.schema_version < 2) {
        const globalSettings = {
          ...JSON.parse(defaults.settings_json),
          schema_version: 2,
          persona_id: "sky",
        };
        this.database
          .query(
            "UPDATE voice_settings_defaults SET schema_version = 2, revision = ?, settings_json = ?, updated_at = ? WHERE singleton = 1",
          )
          .run(defaults.revision + 1, JSON.stringify(globalSettings), now);
      }
      this.database.exec("PRAGMA user_version = 22");
    });
  }

  private assertPersonaRevisions(): void {
    const rows = this.database
      .query<{ persona_id: string; persona_revision: number; package_hash: string }, []>(
        "SELECT DISTINCT persona_id, persona_revision, package_hash FROM session_persona_snapshots",
      )
      .all();
    const bundled = new Map(
      [...this.#personas.all(), legacyBaseV1Snapshot()].map((persona) => [
        `${persona.id}:${persona.revision}`,
        persona.hashes.package,
      ]),
    );
    for (const row of rows) {
      const hash = bundled.get(`${row.persona_id}:${row.persona_revision}`);
      if (hash !== undefined && hash !== row.package_hash)
        throw new Error(
          `Persona ${row.persona_id} revision ${row.persona_revision} changed without a revision bump`,
        );
    }
  }

  personaCatalog() {
    return this.#personas.catalog().filter(({ id }) => id !== "base");
  }
  personaPackage(id: string): PersonaSnapshot {
    return this.#personas.get(id);
  }

  /**
   * Who she is on the owner's call, in her words of now, also where the session was frozen with older
   * ones. A session stays in use for as long as work in it waits, which can be for days.
   */
  privateLivePrompt({ id }: Pick<PersonaSnapshot, "id">): string {
    return this.personaPackage(id).raw.live;
  }

  // Keep old snapshots and hashes intact. A retired choice follows today's owner settings.
  #usesDefault(id: string): boolean {
    return id === "base" || !this.#personas.has(id);
  }

  #defaultIdentity() {
    const { id, revision, displayName, language } = this.defaultPersona();
    return { id, revision, displayName, ...personaLanguageField(language) };
  }

  defaultPersona() {
    return this.personaPackage(this.defaultSettings().settings.persona_id);
  }

  /** The persona frozen with a session, or the one with this ID, as a phone line can have another. */
  personaSnapshot(sessionId: string, personaId?: string): PersonaSnapshot {
    if (personaId === "base") return this.defaultPersona();
    if (personaId)
      try {
        return this.personaPackage(personaId);
      } catch {
        // It is gone since, so the session's own has to do.
      }
    const row = this.database
      .query<{ snapshot_json: string }, [string]>(
        "SELECT snapshot_json FROM session_persona_snapshots WHERE session_id = ?",
      )
      .get(sessionId);
    if (!row) throw new Error(`Session ${sessionId} has no persona snapshot`);
    const persona = JSON.parse(row.snapshot_json) as PersonaSnapshot;
    return typeof persona?.id === "string" && this.#usesDefault(persona.id)
      ? this.defaultPersona()
      : persona;
  }

  private migrateAttachments(): void {
    this.transaction(() => {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS attachments (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          owner_id TEXT NOT NULL,
          connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          filename TEXT NOT NULL,
          mime TEXT NOT NULL CHECK (mime IN ('image/png','image/jpeg','image/webp','application/pdf','text/plain')),
          size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0 AND size_bytes <= 10485760),
          sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
          created_at INTEGER NOT NULL,
          bound_command_id TEXT,
          ordinal INTEGER CHECK (ordinal IS NULL OR (ordinal >= 0 AND ordinal < 5)),
          terminal_at INTEGER,
          CHECK ((bound_command_id IS NULL AND ordinal IS NULL) OR (bound_command_id IS NOT NULL AND ordinal IS NOT NULL))
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS attachment_command_order
          ON attachments(bound_command_id, ordinal) WHERE bound_command_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS attachment_session ON attachments(session_id);
        CREATE INDEX IF NOT EXISTS attachment_expiry ON attachments(bound_command_id, terminal_at, created_at);
        PRAGMA user_version = 21;
      `);
    });
  }

  private migrateLateOutcomeAnchor(): void {
    this.transaction(() => {
      const hasColumn = this.database
        .query<{ name: string }, []>("PRAGMA table_info(late_outcome_candidates)")
        .all()
        .some(({ name }) => name === "origin_event_sequence");
      if (!hasColumn)
        this.database.exec(
          "ALTER TABLE late_outcome_candidates ADD COLUMN origin_event_sequence INTEGER",
        );
      this.database.exec("PRAGMA user_version = 20");
    });
  }

  private migrateCoordinatorReportReconciliation(): void {
    this.transaction(() => {
      this.database.exec(`
        ALTER TABLE coordinator_report_delivery_attempts
          RENAME TO coordinator_report_delivery_attempts_v18;
        CREATE TABLE coordinator_report_delivery_attempts (
          report_id TEXT PRIMARY KEY
            REFERENCES coordinator_worker_reports(report_id) ON DELETE CASCADE,
          state TEXT NOT NULL CHECK (state IN ('dispatching','indeterminate','consumed')),
          parent_event_sequence INTEGER CHECK (parent_event_sequence IS NULL OR parent_event_sequence >= 0),
          updated_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO coordinator_report_delivery_attempts (
          report_id, state, parent_event_sequence, updated_at
        )
        SELECT a.report_id, a.state,
          CASE WHEN a.state = 'consumed' THEN s.last_event_sequence ELSE NULL END,
          a.updated_at
        FROM coordinator_report_delivery_attempts_v18 a
        JOIN coordinator_worker_reports r ON r.report_id = a.report_id
        JOIN coordinator_worker_tasks t ON t.worker_task_id = r.worker_task_id
        JOIN sessions s ON s.session_id = t.session_id;
        DROP TABLE coordinator_report_delivery_attempts_v18;
        CREATE TABLE IF NOT EXISTS coordinator_report_terminal_dispositions (
          report_id TEXT PRIMARY KEY
            REFERENCES coordinator_worker_reports(report_id) ON DELETE CASCADE,
          reason TEXT NOT NULL CHECK (reason IN (
            'parent_terminal','binding_superseded','delivery_indeterminate','coalesced'
          )),
          fenced_at TEXT NOT NULL
        ) STRICT;
        PRAGMA user_version = 19;
      `);
    });
  }

  private migrateCoordinatorReportDeliveryAttempts(): void {
    this.transaction(() => {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS coordinator_report_delivery_attempts (
          report_id TEXT PRIMARY KEY
            REFERENCES coordinator_worker_reports(report_id) ON DELETE CASCADE,
          state TEXT NOT NULL CHECK (state IN ('dispatching','indeterminate','consumed')),
          parent_event_sequence INTEGER CHECK (parent_event_sequence IS NULL OR parent_event_sequence >= 0),
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS coordinator_report_terminal_dispositions (
          report_id TEXT PRIMARY KEY
            REFERENCES coordinator_worker_reports(report_id) ON DELETE CASCADE,
          reason TEXT NOT NULL CHECK (reason IN (
            'parent_terminal','binding_superseded','delivery_indeterminate','coalesced'
          )),
          fenced_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS coordinator_parent_completion_deferrals (
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          operator_session_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          deferred_at TEXT NOT NULL,
          PRIMARY KEY (session_id, task_id)
        ) STRICT;
        PRAGMA user_version = 18;
      `);
    });
  }

  private migrateClientDelivery(): void {
    this.transaction(() => {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS client_deliveries (
          delivery_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          recipient_id TEXT NOT NULL,
          owner TEXT NOT NULL CHECK (owner IN ('desktop','android')),
          connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          cursor INTEGER NOT NULL CHECK (cursor > 0),
          kind TEXT NOT NULL CHECK (kind IN ('context_snapshot','voice_update_batch','late_outcome')),
          payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
          created_at TEXT NOT NULL,
          acknowledged_at TEXT,
          UNIQUE (session_id, recipient_id, connection_epoch, cursor)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS client_deliveries_pending
          ON client_deliveries(session_id, recipient_id, connection_epoch, cursor)
          WHERE acknowledged_at IS NULL;
        CREATE TABLE IF NOT EXISTS client_delivery_receipts (
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          recipient_id TEXT NOT NULL,
          owner TEXT NOT NULL CHECK (owner IN ('desktop','android')),
          connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          through_cursor INTEGER NOT NULL CHECK (through_cursor > 0),
          acknowledged_at TEXT NOT NULL,
          PRIMARY KEY (session_id, recipient_id, connection_epoch)
        ) STRICT, WITHOUT ROWID;
        PRAGMA user_version = 17;
      `);
    });
  }

  private migrateAndroidSessionOwnership(): void {
    this.transaction(() => {
      const hasColumn = this.database
        .query<{ name: string }, []>("PRAGMA table_info(sessions)")
        .all()
        .some((column) => column.name === "android_device_id");
      if (!hasColumn) this.database.exec("ALTER TABLE sessions ADD COLUMN android_device_id TEXT");
      this.database.exec(`
        CREATE INDEX IF NOT EXISTS sessions_android_device_id
          ON sessions(android_device_id, updated_at DESC);
        PRAGMA user_version = 16;
      `);
    });
  }

  private migrateConfirmedDeletion(): void {
    this.transaction(() => {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS deletion_previews (
          token_hash TEXT PRIMARY KEY,
          actor_id TEXT NOT NULL,
          scope TEXT NOT NULL CHECK (scope IN ('session','all')),
          target_session_id TEXT,
          session_generations_json TEXT NOT NULL CHECK (json_valid(session_generations_json)),
          target_fingerprint TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          consumed_at TEXT,
          created_at TEXT NOT NULL,
          CHECK (
            (scope = 'session' AND target_session_id IS NOT NULL)
            OR (scope = 'all' AND target_session_id IS NULL)
          )
        ) STRICT;

        CREATE TABLE IF NOT EXISTS deletion_operations (
          deletion_operation_id TEXT PRIMARY KEY,
          command_id TEXT NOT NULL UNIQUE,
          request_hash TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          anchor_session_id TEXT NOT NULL,
          provider TEXT NOT NULL CHECK (provider IN ('openai')),
          connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          event_id TEXT NOT NULL,
          command_created_at TEXT NOT NULL,
          scope TEXT NOT NULL CHECK (scope IN ('session','all')),
          global_scope INTEGER NOT NULL DEFAULT 0 CHECK (global_scope IN (0,1)),
          target_session_id TEXT,
          state TEXT NOT NULL
            CHECK (state IN ('pending','failed','indeterminate','backend-verified','finalized')),
          session_count INTEGER NOT NULL CHECK (session_count > 0),
          target_count INTEGER NOT NULL CHECK (target_count >= 0),
          verified_count INTEGER NOT NULL DEFAULT 0 CHECK (verified_count >= 0),
          failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
          indeterminate_count INTEGER NOT NULL DEFAULT 0 CHECK (indeterminate_count >= 0),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finalized_at TEXT,
          CHECK (
            (scope = 'session' AND target_session_id IS NOT NULL)
            OR (scope = 'all' AND target_session_id IS NULL)
          ),
          CHECK (
            (state = 'finalized' AND finalized_at IS NOT NULL)
            OR (state <> 'finalized' AND finalized_at IS NULL)
          ),
          CHECK (verified_count + failed_count + indeterminate_count <= target_count)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS deletion_operation_sessions (
          deletion_operation_id TEXT NOT NULL
            REFERENCES deletion_operations(deletion_operation_id) ON DELETE CASCADE,
          session_id TEXT NOT NULL,
          history_generation INTEGER NOT NULL CHECK (history_generation > 0),
          deleted_through_sequence INTEGER NOT NULL CHECK (deleted_through_sequence >= 0),
          PRIMARY KEY (deletion_operation_id, session_id)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS deletion_operation_sessions_frozen
          ON deletion_operation_sessions(session_id, deletion_operation_id);

        CREATE TABLE IF NOT EXISTS deletion_operation_targets (
          deletion_operation_id TEXT NOT NULL
            REFERENCES deletion_operations(deletion_operation_id) ON DELETE CASCADE,
          voice_session_id TEXT NOT NULL,
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          opencode_session_id TEXT NOT NULL,
          directory TEXT NOT NULL,
          agent TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          model_id TEXT NOT NULL,
          variant TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('active','superseded')),
          state TEXT NOT NULL CHECK (state IN ('pending','verified-absent','failed','indeterminate')),
          last_error TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (deletion_operation_id, opencode_session_id),
          UNIQUE (deletion_operation_id, voice_session_id, thread_generation)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS deletion_operation_targets_state
          ON deletion_operation_targets(deletion_operation_id, state);
        PRAGMA user_version = 14;
      `);
      const hasGlobalScope = this.database
        .query<{ name: string }, []>("PRAGMA table_info(deletion_operations)")
        .all()
        .some(({ name }) => name === "global_scope");
      if (!hasGlobalScope) {
        this.database.exec(`
          ALTER TABLE deletion_operations
          ADD COLUMN global_scope INTEGER NOT NULL DEFAULT 0 CHECK (global_scope IN (0,1));
          UPDATE deletion_operations SET global_scope = 1 WHERE scope = 'all';
        `);
      }
    });
  }

  private migrateLateOutcomes(): void {
    this.transaction(() => {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS late_outcome_candidates (
          candidate_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          delegation_id TEXT NOT NULL REFERENCES delegations(delegation_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          terminal_event_sequence INTEGER NOT NULL CHECK (terminal_event_sequence > 0),
          origin_event_sequence INTEGER,
          policy_version INTEGER NOT NULL CHECK (policy_version > 0),
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          outcome_kind TEXT NOT NULL CHECK (outcome_kind IN ('compile','search','research')),
          terminal_kind TEXT NOT NULL
            CHECK (terminal_kind IN ('TaskCompleted','TaskFailed','TaskCancelled')),
          information TEXT NOT NULL,
          information_utf8_bytes INTEGER NOT NULL
            CHECK (
              information_utf8_bytes > 0
              AND information_utf8_bytes <= ${LATE_OUTCOME_LIMITS.maxInformationUtf8Bytes}
            ),
          state TEXT NOT NULL CHECK (state IN ('hidden','presented','explicitly_retrieved')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          claimed_at TEXT,
          CHECK (
            (state = 'hidden' AND claimed_at IS NULL)
            OR (state IN ('presented','explicitly_retrieved') AND claimed_at IS NOT NULL)
          ),
          UNIQUE (session_id, delegation_id, task_id, terminal_event_sequence)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS late_outcome_candidates_context
          ON late_outcome_candidates(session_id, context_epoch, state, terminal_event_sequence);

        CREATE TABLE IF NOT EXISTS late_outcome_decision_counts (
          reason TEXT PRIMARY KEY CHECK (reason IN (
            'eligible','explicitly_retrieved','already_presented','context_epoch_mismatch',
            'session_mismatch','unlinked','relevance_not_direct'
          )),
          decision_count INTEGER NOT NULL CHECK (decision_count >= 0)
        ) STRICT;
        PRAGMA user_version = 13;
      `);
    });
  }

  private migrateCoordinatorReports(): void {
    this.transaction(() => {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS coordinator_worker_tasks (
          worker_task_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          delegation_id TEXT NOT NULL REFERENCES delegations(delegation_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          coordinator_opencode_session_id TEXT NOT NULL,
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          worker_principal_id TEXT NOT NULL,
          capability_verifier TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('active','completed')),
          highest_report_sequence INTEGER NOT NULL DEFAULT 0
            CHECK (highest_report_sequence >= 0),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT,
          CHECK (
            (state = 'active' AND completed_at IS NULL)
            OR (state = 'completed' AND completed_at IS NOT NULL)
          ),
          UNIQUE (session_id, worker_task_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS coordinator_worker_tasks_parent
          ON coordinator_worker_tasks(session_id, delegation_id, task_id, state);

        CREATE TABLE IF NOT EXISTS coordinator_worker_reports (
          report_id TEXT PRIMARY KEY,
          worker_task_id TEXT NOT NULL
            REFERENCES coordinator_worker_tasks(worker_task_id) ON DELETE CASCADE,
          policy_version INTEGER NOT NULL CHECK (policy_version > 0),
          sequence INTEGER NOT NULL CHECK (sequence > 0),
          kind TEXT NOT NULL
            CHECK (kind IN ('status','completed','blocked','decision_needed')),
          summary TEXT NOT NULL,
          provenance_json TEXT NOT NULL CHECK (json_valid(provenance_json)),
          metrics_json TEXT NOT NULL CHECK (json_valid(metrics_json)),
          delivery_state TEXT NOT NULL CHECK (delivery_state IN ('pending','consumed')),
          accepted_at TEXT NOT NULL,
          consumed_at TEXT,
          CHECK (
            (delivery_state = 'pending' AND consumed_at IS NULL)
            OR (delivery_state = 'consumed' AND consumed_at IS NOT NULL)
          ),
          UNIQUE (worker_task_id, sequence)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS coordinator_worker_reports_delivery
          ON coordinator_worker_reports(worker_task_id, delivery_state, sequence);
        PRAGMA user_version = 12;
      `);
    });
  }

  private migrateTaskSteerTranscriptTail(): void {
    this.transaction(() => {
      const columns = this.database
        .query<{ name: string }, []>("PRAGMA table_info(task_dispatches)")
        .all();
      if (!columns.some((column) => column.name === "transcript_tail_json"))
        this.database.exec(`
          ALTER TABLE task_dispatches
          ADD COLUMN transcript_tail_json TEXT
            CHECK (transcript_tail_json IS NULL OR json_valid(transcript_tail_json));
        `);
      this.database.exec("PRAGMA user_version = 11");
    });
  }

  private migrateVoiceProjection(): void {
    this.transaction(() => {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS voice_projection_tasks (
          delegation_id TEXT PRIMARY KEY REFERENCES delegations(delegation_id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          policy_version INTEGER NOT NULL CHECK (policy_version = 1),
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          terminal_source_sequence INTEGER,
          admitted_progress INTEGER NOT NULL DEFAULT 0 CHECK (admitted_progress >= 0),
          coalesced_progress INTEGER NOT NULL DEFAULT 0 CHECK (coalesced_progress >= 0),
          admitted_waiting INTEGER NOT NULL DEFAULT 0 CHECK (admitted_waiting >= 0),
          coalesced_waiting INTEGER NOT NULL DEFAULT 0 CHECK (coalesced_waiting >= 0),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (session_id, task_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS voice_projection_updates (
          delegation_id TEXT NOT NULL REFERENCES voice_projection_tasks(delegation_id) ON DELETE CASCADE,
          session_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          policy_version INTEGER NOT NULL CHECK (policy_version = 1),
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          source_sequence INTEGER NOT NULL CHECK (source_sequence > 0),
          kind TEXT NOT NULL CHECK (kind IN (
            'accepted','progress','waiting_for_question','completed','failed','cancelled'
          )),
          terminal INTEGER NOT NULL CHECK (terminal IN (0, 1)),
          created_at TEXT NOT NULL,
          PRIMARY KEY (delegation_id, source_sequence),
          FOREIGN KEY (session_id, source_sequence)
            REFERENCES session_events(session_id, sequence) ON DELETE CASCADE,
          CHECK (
            (terminal = 1 AND kind IN ('completed','failed','cancelled')) OR
            (terminal = 0 AND kind IN ('accepted','progress','waiting_for_question'))
          )
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS voice_projection_one_accepted
          ON voice_projection_updates (delegation_id) WHERE kind = 'accepted';
        CREATE UNIQUE INDEX IF NOT EXISTS voice_projection_one_waiting
          ON voice_projection_updates (delegation_id) WHERE kind = 'waiting_for_question';
        CREATE UNIQUE INDEX IF NOT EXISTS voice_projection_one_terminal
          ON voice_projection_updates (delegation_id) WHERE terminal = 1;
        CREATE INDEX IF NOT EXISTS voice_projection_updates_order
          ON voice_projection_updates (delegation_id, source_sequence);
        PRAGMA user_version = 10;
      `);
    });
  }

  private migrateContextSnapshots(): void {
    this.transaction(() => {
      const hasBoundary = this.database
        .query<{ name: string }, []>("PRAGMA table_info(operator_thread_bindings)")
        .all()
        .some((column) => column.name === "context_start_sequence");
      if (!hasBoundary)
        this.database.exec(`
          ALTER TABLE operator_thread_bindings
            ADD COLUMN context_start_sequence INTEGER CHECK (
              context_start_sequence IS NULL OR context_start_sequence >= 0
            )
        `);
      this.database.exec(`
        UPDATE operator_thread_bindings
          SET context_start_sequence = 0
          WHERE thread_generation = 1 AND context_epoch = 1
            AND context_start_sequence IS NULL;
        UPDATE operator_thread_bindings
          SET context_start_sequence = (
            SELECT last_event_sequence FROM sessions
            WHERE session_id = operator_thread_bindings.voice_session_id
          )
          WHERE status = 'active' AND context_start_sequence IS NULL;
        CREATE TABLE IF NOT EXISTS context_snapshots (
          snapshot_id TEXT PRIMARY KEY,
          request_hash TEXT NOT NULL,
          voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          captured_through_sequence INTEGER NOT NULL CHECK (captured_through_sequence >= 0),
          snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
          created_at TEXT NOT NULL,
          UNIQUE (voice_session_id, thread_generation, context_epoch, snapshot_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS context_snapshots_session_epoch
          ON context_snapshots (voice_session_id, context_epoch, captured_through_sequence);
        PRAGMA user_version = 9;
      `);
    });
  }

  private migrateVoiceSettings(): void {
    this.transaction(() => {
      const now = new Date().toISOString();
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS voice_settings_defaults (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          schema_version INTEGER NOT NULL,
          revision INTEGER NOT NULL CHECK (revision >= 1),
          settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS voice_session_settings (
          session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
          schema_version INTEGER NOT NULL,
          desired_revision INTEGER NOT NULL CHECK (desired_revision >= 1),
          applied_revision INTEGER NOT NULL CHECK (applied_revision >= 1),
          apply_state TEXT NOT NULL CHECK (apply_state IN ('applied','pending','failed')),
          desired_json TEXT NOT NULL CHECK (json_valid(desired_json)),
          applied_json TEXT NOT NULL CHECK (json_valid(applied_json)),
          error_code TEXT,
          error_message TEXT,
          error_retryable INTEGER CHECK (error_retryable IS NULL OR error_retryable IN (0, 1)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
      `);
      this.database
        .query(`
          INSERT OR IGNORE INTO voice_settings_defaults (
            singleton, schema_version, revision, settings_json, updated_at
          ) VALUES (1, ?, 1, ?, ?)
        `)
        .run(this.#initialSettings.schema_version, JSON.stringify(this.#initialSettings), now);
      const legacy = this.database
        .query<{ session_id: string; variant: string }, []>(`
          SELECT s.session_id, b.variant
          FROM sessions s
          JOIN operator_thread_bindings b ON b.voice_session_id = s.session_id
          WHERE NOT EXISTS (
            SELECT 1 FROM voice_session_settings v WHERE v.session_id = s.session_id
          )
        `)
        .all();
      for (const row of legacy) {
        const settings = voiceSettingsSchema.parse({
          ...this.#initialSettings,
          realtime: { ...this.#initialSettings.realtime, model: "gpt-realtime" },
          operator: operatorSettingsFromLegacyEffort(row.variant),
        });
        this.database
          .query(`
            INSERT INTO voice_session_settings (
              session_id, schema_version, desired_revision, applied_revision, apply_state,
              desired_json, applied_json, created_at, updated_at
            ) VALUES (?, ?, 1, 1, 'applied', ?, ?, ?, ?)
          `)
          .run(
            row.session_id,
            settings.schema_version,
            JSON.stringify(settings),
            JSON.stringify(settings),
            now,
            now,
          );
      }
      this.database.exec("PRAGMA user_version = 8");
    });
  }

  private migrateDispatches(): void {
    this.transaction(() => {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS task_dispatches (
          command_id TEXT PRIMARY KEY REFERENCES command_receipts(command_id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          instruction TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending','dispatching','active','indeterminate','completed','failed','cancelled')),
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS task_dispatches_one_nonterminal
          ON task_dispatches ((1))
          WHERE state IN ('pending','dispatching','active','indeterminate');
        CREATE INDEX IF NOT EXISTS task_dispatches_session ON task_dispatches(session_id);
        CREATE TABLE IF NOT EXISTS operator_actions (
          command_id TEXT PRIMARY KEY REFERENCES command_receipts(command_id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('abort','permission_once','permission_reject')),
          request_id TEXT,
          state TEXT NOT NULL CHECK (state IN ('pending','dispatching','completed','indeterminate','failed')),
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS operator_actions_task
          ON operator_actions(session_id, task_id, state);
        PRAGMA user_version = 2;
      `);
    });
  }

  private migrateOperatorRuntimeState(): void {
    this.transaction(() => {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS operator_runtime_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          settling INTEGER NOT NULL CHECK (settling IN (0, 1))
        ) STRICT;
        INSERT OR IGNORE INTO operator_runtime_state (singleton, settling) VALUES (1, 0);
        PRAGMA user_version = 3;
      `);
    });
  }

  private migrateQuestionActions(): void {
    this.transaction(() => {
      this.database.exec(`
        ALTER TABLE operator_actions RENAME TO operator_actions_v3;
        CREATE TABLE operator_actions (
          command_id TEXT PRIMARY KEY REFERENCES command_receipts(command_id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('abort','permission_once','permission_reject','question_reply')),
          request_id TEXT,
          answers_json TEXT,
          state TEXT NOT NULL CHECK (state IN ('pending','dispatching','completed','indeterminate','failed')),
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        ) STRICT;
        INSERT INTO operator_actions
          (command_id, session_id, task_id, kind, request_id, state, last_error, created_at, updated_at, completed_at)
        SELECT command_id, session_id, task_id, kind, request_id, state, last_error, created_at, updated_at, completed_at
        FROM operator_actions_v3;
        DROP TABLE operator_actions_v3;
        CREATE INDEX operator_actions_task ON operator_actions(session_id, task_id, state);
        PRAGMA user_version = 4;
      `);
    });
  }

  private migrateOperatorBindings(): void {
    this.transaction(() => {
      this.database.exec(`
        CREATE TABLE operator_thread_bindings (
          voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          opencode_session_id TEXT NOT NULL UNIQUE,
          directory TEXT NOT NULL,
          agent TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          model_id TEXT NOT NULL,
          variant TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('active','superseded')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (voice_session_id, thread_generation),
          UNIQUE (voice_session_id, context_epoch)
        ) STRICT;
        CREATE UNIQUE INDEX operator_thread_bindings_one_active
          ON operator_thread_bindings (voice_session_id)
          WHERE status = 'active';
        PRAGMA user_version = 5;
      `);
    });
  }

  private migrateDelegations(): void {
    this.transaction(() => {
      this.database.exec(`
        CREATE TABLE delegations (
          delegation_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          command_id TEXT NOT NULL REFERENCES command_receipts(command_id) ON DELETE CASCADE,
          provider_session_id TEXT NOT NULL,
          provider_call_id TEXT NOT NULL,
          callback_state TEXT NOT NULL CHECK (callback_state IN ('waiting_terminal','eligible','sending','sent','indeterminate')),
          terminal_event_sequence INTEGER,
          callback_output_json TEXT CHECK (callback_output_json IS NULL OR json_valid(callback_output_json)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (session_id, task_id),
          UNIQUE (session_id, provider_session_id, provider_call_id)
        ) STRICT;
        CREATE INDEX delegations_task ON delegations(session_id, task_id);
        PRAGMA user_version = 6;
      `);
    });
  }

  private migrateDelegationSteers(): void {
    this.transaction(() => {
      this.database.exec(`
        CREATE TABLE delegation_steers (
          steer_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          delegation_id TEXT NOT NULL REFERENCES delegations(delegation_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          provider_session_id TEXT NOT NULL,
          provider_call_id TEXT NOT NULL,
          connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          instruction TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending','dispatching','completed','indeterminate','failed')),
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT,
          UNIQUE (session_id, provider_session_id, provider_call_id)
        ) STRICT;
        CREATE INDEX delegation_steers_task
          ON delegation_steers(session_id, delegation_id, task_id, state);
        PRAGMA user_version = 7;
      `);
    });
  }

  /** Not in a schema version, so a ledger whose move failed can still store an addition. */
  private addSteerColumn(): void {
    const hasColumn = this.database
      .query(
        "SELECT 1 FROM pragma_table_info('delegation_steers') WHERE name = 'after_hidden_question'",
      )
      .get();
    if (!hasColumn)
      this.database.exec(
        "ALTER TABLE delegation_steers ADD COLUMN after_hidden_question INTEGER NOT NULL DEFAULT 0 CHECK (after_hidden_question IN (0,1))",
      );
  }

  createAndroidEnrollmentTicket(
    request: AndroidEnrollmentTicketRequest,
    now = Date.now(),
  ): { payload: string; expiresAt: string } {
    return this.#androidEnrollment.createAndroidEnrollmentTicket(request, now);
  }

  enrollAndroidDevice(
    request: AndroidEnrollmentExchange,
    now = Date.now(),
    environmentId: string | null = null,
  ): EnrolledAndroidDevice & { replaced?: { deviceId: string; sessionIds: string[] } } {
    if (request.canCall === undefined)
      return this.#androidEnrollment.enrollAndroidDevice(request, now);
    return this.transaction(() => {
      const device = this.#androidEnrollment.enrollAndroidDevice(request, now);
      const replaced = pairPhone(this, request, environmentId, now);
      return replaced ? { ...device, replaced } : device;
    });
  }

  authenticateAndroidDevice(credential: string): EnrolledAndroidDevice | undefined {
    return this.#androidEnrollment.authenticateAndroidDevice(credential);
  }

  androidDevices(): EnrolledAndroidDevice[] {
    return this.#androidEnrollment.androidDevices();
  }

  revokeAndroidDevice(deviceId: string, now = Date.now()): EnrolledAndroidDevice {
    return this.transaction(() => {
      const device = this.#androidEnrollment.revokeAndroidDevice(deviceId, now);
      this.database.query("DELETE FROM phone_readings WHERE device_id = ?").run(deviceId);
      forgetPhoneTexts(this.database, deviceId);
      forgetPhoneContacts(this.database, deviceId);
      forgetPhoneFiles(this.database, deviceId);
      forgetPhoneAppointments(this.database, deviceId);
      this.database.query("DELETE FROM android_handoff_tokens WHERE device_id = ?").run(deviceId);
      this.database.query("DELETE FROM android_handoffs WHERE device_id = ?").run(deviceId);
      this.database
        .query("DELETE FROM phone_inbox_notifications WHERE device_id = ?")
        .run(deviceId);
      return device;
    });
  }

  recordFollowupSend(taskCommandId: string, commandId: string): void {
    this.database
      .query("INSERT INTO operator_followup_sends (task_command_id, command_id) VALUES (?, ?)")
      .run(taskCommandId, commandId);
  }

  followupSends(taskCommandId: string): string[] {
    return this.database
      .query<{ command_id: string }, [string]>(
        "SELECT command_id FROM operator_followup_sends WHERE task_command_id = ?",
      )
      .all(taskCommandId)
      .map((row) => row.command_id);
  }

  clearFollowupSend(commandId: string): void {
    this.database.query("DELETE FROM operator_followup_sends WHERE command_id = ?").run(commandId);
  }

  private clearFollowupSends(taskCommandId: string): void {
    this.database
      .query("DELETE FROM operator_followup_sends WHERE task_command_id = ?")
      .run(taskCommandId);
  }

  recordInterrupt(
    taskCommandId: string,
    commandId: string,
    target: OperatorTarget,
    stopThread: boolean,
  ): void {
    this.database
      .query(
        "INSERT INTO operator_interrupts (task_command_id, command_id, target_json, stop_thread) VALUES (?, ?, ?, ?)",
      )
      .run(
        taskCommandId,
        commandId,
        JSON.stringify(operatorTargetSchema.parse(target)),
        Number(stopThread),
      );
  }

  unresolvedInterrupts() {
    return this.database
      .query<
        { command_id: string; task_command_id: string; target_json: string; stop_thread: number },
        []
      >(`
        SELECT * FROM (${INTERRUPT_OWNERS}) i
        WHERE NOT EXISTS (SELECT 1 FROM legacy_operator_quarantine q WHERE q.session_id = i.session_id)
      `)
      .all()
      .map((row) => ({
        commandId: row.command_id,
        taskCommandId: row.task_command_id,
        target: operatorTargetSchema.parse(JSON.parse(row.target_json)),
        stopThread: Boolean(row.stop_thread),
      }));
  }

  clearInterrupt(commandId: string): void {
    this.database.query("DELETE FROM operator_interrupts WHERE command_id = ?").run(commandId);
  }

  operatorSettling(lane: OperatorLane = "work"): boolean {
    return (
      this.database
        .query<{ settling: number }, [OperatorLane]>(
          "SELECT settling FROM operator_runtime_state WHERE lane = ?",
        )
        .get(lane)?.settling === 1
    );
  }

  /** The session whose cancelled turn a lane is settling, or undefined once it settled. */
  setOperatorSettling(sessionId: string | undefined, lane: OperatorLane = "work"): void {
    this.database
      .query(`
        INSERT INTO operator_runtime_state (lane, settling, settling_session_id) VALUES (?, ?, ?)
        ON CONFLICT (lane) DO UPDATE SET settling = excluded.settling,
          settling_session_id = excluded.settling_session_id
      `)
      .run(lane, sessionId === undefined ? 0 : 1, sessionId ?? null);
  }

  operatorSettlingSessionId(lane: OperatorLane = "work"): string | undefined {
    return (
      this.database
        .query<{ settling_session_id: string | null }, [OperatorLane]>(
          "SELECT settling_session_id FROM operator_runtime_state WHERE lane = ? AND settling = 1",
        )
        .get(lane)?.settling_session_id ?? undefined
    );
  }

  /**
   * The session of each lane that is settling, or of one lane. None is known for one from before
   * schema 32.
   */
  private settlingOwnersInside(lane?: OperatorLane): (string | null)[] {
    return this.database
      .query<{ owner: string | null }, [OperatorLane | null]>(`
        SELECT settling_session_id AS owner FROM operator_runtime_state
        WHERE settling = 1 AND (?1 IS NULL OR lane = ?1)
      `)
      .all(lane ?? null)
      .map(({ owner }) => owner);
  }

  assertCurrentConnection(
    sessionId: string,
    provider: VoiceProvider,
    connectionEpoch: number,
  ): void {
    this.assertSessionNotQuarantined(sessionId);
    const session = this.session(sessionId);
    if (session.provider !== provider) throw new Error(`Provider mismatch for ${sessionId}`);
    if (session.connection_epoch !== connectionEpoch) {
      throw new Error(
        `Stale connection epoch ${connectionEpoch}; current epoch is ${session.connection_epoch}`,
      );
    }
  }

  currentSessionConnection(sessionId: string):
    | {
        provider: VoiceProvider;
        connectionEpoch: number;
        owner: ReturnType<typeof latestSessionOwner>;
      }
    | undefined {
    const row = this.database
      .query<{ provider: VoiceProvider; connection_epoch: number }, [string]>(
        "SELECT provider, connection_epoch FROM sessions WHERE session_id = ?",
      )
      .get(sessionId);
    if (!row) return undefined;
    return {
      provider: row.provider,
      connectionEpoch: row.connection_epoch,
      owner: latestSessionOwner(this.database, sessionId),
    };
  }

  sessionEventSequence(sessionId: string): number {
    return this.session(sessionId).last_event_sequence;
  }

  sessionCreatedAt(sessionId: string): string | undefined {
    return this.database
      .query<{ created_at: string }, [string]>(
        "SELECT created_at FROM sessions WHERE session_id = ?",
      )
      .get(sessionId)?.created_at;
  }

  /** When the event at `sequence` in a session was recorded, if it exists. */
  eventCreatedAt(sessionId: string, sequence: number): string | undefined {
    return (
      this.database
        .query<{ created_at: string }, [string, number]>(
          "SELECT created_at FROM session_events WHERE session_id = ? AND sequence = ?",
        )
        .get(sessionId, sequence)?.created_at ?? undefined
    );
  }

  /** Whether an event with this id is already recorded (event ids are globally unique). */
  hasEvent(eventId: string): boolean {
    return this.sequenceOf(eventId) !== undefined;
  }

  private sequenceOf(eventId: string): number | undefined {
    return this.database
      .query<{ sequence: number }, [string]>(
        "SELECT sequence FROM session_events WHERE event_id = ?",
      )
      .get(eventId)?.sequence;
  }

  /** Update a recorded event's ingestion policy once async routing settles visual vs non-visual. */
  setEventIngestionPolicy(eventId: string, policy: "eligible" | "exclude"): void {
    this.transaction(() => {
      const changed = this.database
        .query<{ session_id: string; task_id: string | null }, [string, string]>(`
          UPDATE session_events
          SET envelope_json = json_set(envelope_json, '$.ingestionPolicy', ?) WHERE event_id = ?
          RETURNING session_id, json_extract(envelope_json, '$.taskId') AS task_id
        `)
        .get(policy, eventId);
      if (changed && this.conversation.id)
        settleIngestion(this.database, changed.session_id, { eventId, taskId: changed.task_id });
    });
  }

  /** Retroactively mark a persisted voice turn as excluded once async routing classifies it visual. */
  excludeEvent(eventId: string): void {
    this.setEventIngestionPolicy(eventId, "exclude");
  }

  private transaction<T>(operation: () => T): T {
    return inOneTransaction(this.database, operation);
  }

  defaultSettings(): DefaultSettingsRecord {
    const row = this.database
      .query<DefaultSettingsRow, []>(`
        SELECT revision, settings_json FROM voice_settings_defaults WHERE singleton = 1
      `)
      .get();
    if (row === null) throw new Error("Missing voice settings defaults");
    return {
      revision: row.revision,
      settings: this.#ownersOwn(voiceSettingsSchema.parse(JSON.parse(row.settings_json))),
    };
  }

  /** Reads a public persona, saved while it could still be chosen, as the owner's own. */
  #ownersOwn(settings: VoiceSettings): VoiceSettings {
    if (this.#usesDefault(settings.persona_id)) {
      const { voice: _retired, ...realtime } = settings.realtime;
      return { ...settings, persona_id: DEFAULT_VOICE_SETTINGS.persona_id, realtime };
    }
    const own = OWNER_PERSONA_FOR[settings.persona_id];
    if (!own) return settings;
    const { voice, ...realtime } = settings.realtime;
    return {
      ...settings,
      persona_id: own.id,
      realtime: {
        ...realtime,
        ...(voice && {
          voice: resolvePersonaVoice(this.#personas.get(own.id), "openai", voice, {
            fallbackToDefault: true,
          }),
        }),
      },
    };
  }

  /** Whether she may write to the owner unasked outside a call. */
  ownWriting(): OwnWriting {
    return readOwnWriting(this.database);
  }

  setOwnWriting(expectedRevision: number, enabled: boolean): OwnWriting {
    return this.transaction(() => writeOwnWriting(this.database, expectedRevision, enabled));
  }

  /** Daemon-persisted live camera toggle (defaults to on). */
  cameraSettings(): CameraSettingsRecord {
    return readCameraSettings(this.database);
  }

  setCameraSettings(
    expectedRevision: number,
    next: { cameraEnabled: boolean },
  ): CameraSettingsRecord {
    return this.transaction(() => {
      this.assertNoGlobalDeletionFreezeInside();
      return writeCameraSettings(this.database, expectedRevision, next);
    });
  }

  /** Non-secret Phone Line settings persisted in SQLite. */
  phoneLineSettings(): PhoneLineSettingsRecord {
    return readPhoneLineSettings(this.database);
  }

  /** A phone session can make several media offers, including after a restart. */
  phoneRecordingChoice(sessionId: string, unavailable: boolean): boolean {
    return this.transaction(() => {
      this.database
        .query(`INSERT INTO phone_recording_choices (session_id, enabled)
        SELECT ?, record_phone_calls AND NOT ? FROM phone_line_settings WHERE singleton = 1
        ON CONFLICT(session_id) DO NOTHING`)
        .run(sessionId, Number(unavailable));
      return (
        !unavailable &&
        this.database
          .query<{ enabled: number }, [string]>(
            "SELECT enabled FROM phone_recording_choices WHERE session_id = ?",
          )
          .get(sessionId)?.enabled === 1
      );
    });
  }

  setPhoneLineSettings(
    expectedRevision: number,
    next: PhoneLineSettingsWrite,
  ): PhoneLineSettingsRecord {
    const inboundPersona = this.#personas.get(next.inboundPersonaId);
    if (next.inboundVoice !== null) {
      resolvePersonaVoice(inboundPersona, "openai", next.inboundVoice);
    }
    const outboundPersona = this.#personas.get(next.outboundPersonaId);
    if (next.outboundVoice !== null) {
      resolvePersonaVoice(outboundPersona, "openai", next.outboundVoice);
    }
    return this.transaction(() => {
      this.assertNoGlobalDeletionFreezeInside();
      return writePhoneLineSettings(this.database, expectedRevision, next);
    });
  }

  restorePhoneLineSettings(committedRevision: number, previous: PhoneLineSettingsRecord): boolean {
    return this.transaction(() =>
      restorePhoneLineSettings(this.database, committedRevision, previous),
    );
  }

  updateDefaultSettings(expectedRevision: number, input: unknown): DefaultSettingsRecord {
    const requested = selectableVoiceSettingsSchema.parse(input);
    const settings = requested.persona_id === "base" ? this.#sessionChoice(requested) : requested;
    const persona = this.#personas.get(settings.persona_id);
    if (isPublicPersona(persona))
      throw new Error(`${persona.displayName} is only for phone calls with other people`);
    if (settings.realtime.voice !== undefined) {
      resolvePersonaVoice(persona, "openai", settings.realtime.voice);
    }
    return this.transaction(() => {
      this.assertNoGlobalDeletionFreezeInside();
      const current = this.defaultSettings();
      if (current.revision !== expectedRevision)
        throw Object.assign(
          new Error(`Settings revision is ${current.revision}, not ${expectedRevision}`),
          {
            code: "revision_conflict",
          },
        );
      const revision = current.revision + 1;
      const updated = this.database
        .query(`
          UPDATE voice_settings_defaults
          SET schema_version = ?, revision = ?, settings_json = ?, updated_at = ?
          WHERE singleton = 1 AND revision = ?
        `)
        .run(
          settings.schema_version,
          revision,
          JSON.stringify(settings),
          new Date().toISOString(),
          expectedRevision,
        );
      if (updated.changes !== 1)
        throw Object.assign(new Error("Settings revision changed concurrently"), {
          code: "revision_conflict",
        });
      return { revision, settings };
    });
  }

  #sessionChoice(settings: VoiceSettings): VoiceSettings {
    if (!this.#usesDefault(settings.persona_id)) return settings;
    const defaults = this.defaultSettings().settings;
    const { voice: _retired, ...realtime } = settings.realtime;
    return {
      ...settings,
      persona_id: defaults.persona_id,
      realtime: { ...realtime, ...(defaults.realtime.voice && { voice: defaults.realtime.voice }) },
    };
  }

  sessionSettings(sessionId: string): SessionSettingsRecord {
    const row = this.database
      .query<SessionSettingsRow, [string]>(`
        SELECT session_id, desired_revision, applied_revision, apply_state,
               desired_json, applied_json, error_code, error_message, error_retryable
        FROM voice_session_settings WHERE session_id = ?
      `)
      .get(sessionId);
    if (row === null) throw new Error(`Session ${sessionId} has no settings snapshot`);
    return {
      sessionId: row.session_id,
      desiredRevision: row.desired_revision,
      appliedRevision: row.applied_revision,
      state: row.apply_state,
      desired: this.#sessionChoice(voiceSettingsSchema.parse(JSON.parse(row.desired_json))),
      applied: this.#sessionChoice(voiceSettingsSchema.parse(JSON.parse(row.applied_json))),
      ...(row.error_code && row.error_message
        ? {
            lastError: {
              code: row.error_code,
              message: row.error_message,
              retryable: row.error_retryable === 1,
            },
          }
        : {}),
    };
  }

  completeSessionSettingsApply(sessionId: string, revision: number): SessionSettingsRecord {
    return this.transaction(() => {
      this.assertSessionNotFrozenInside(sessionId);
      const current = this.sessionSettings(sessionId);
      if (current.desiredRevision !== revision || current.state === "applied")
        throw new Error(
          `Settings revision ${revision} does not require application for ${sessionId}`,
        );
      this.database
        .query(`
          UPDATE voice_session_settings
          SET applied_revision = desired_revision, applied_json = desired_json,
              apply_state = 'applied', error_code = NULL, error_message = NULL,
              error_retryable = NULL, updated_at = ?
          WHERE session_id = ? AND desired_revision = ? AND apply_state IN ('pending','failed')
        `)
        .run(new Date().toISOString(), sessionId, revision);
      return this.sessionSettings(sessionId);
    });
  }

  /**
   * The current generation of a session in one of its lanes, whether or not its thread exists yet.
   * The one for work is always there. Clients know the session by it.
   */
  operatorGeneration(
    voiceSessionId: string,
    lane: OperatorLane = "work",
  ): OperatorGeneration | undefined {
    const row = this.database
      .query<
        { thread_generation: number; context_epoch: number; driver: OperatorDriverName },
        [string, OperatorLane]
      >(`
        SELECT thread_generation, context_epoch, driver FROM operator_thread_bindings
        WHERE voice_session_id = ? AND lane = ? AND status = 'active'
      `)
      .get(voiceSessionId, lane);
    if (row === null) return undefined;
    return {
      voiceSessionId,
      threadGeneration: row.thread_generation,
      contextEpoch: row.context_epoch,
      driver: row.driver,
    };
  }

  /** Whether a generation is still the one of its lane, so no Reset or model change has ended it. */
  isCurrentGeneration(voiceSessionId: string, threadGeneration: number): boolean {
    return (
      this.database
        .query(`
          SELECT 1 FROM operator_thread_bindings
          WHERE voice_session_id = ? AND thread_generation = ? AND status = 'active'
        `)
        .get(voiceSessionId, threadGeneration) !== null
    );
  }

  /** The current thread of the session's other lane, for one that is current itself. */
  otherGeneration(sessionId: string, generation: number): number | undefined {
    return this.database
      .query<{ other: number }, [string, number]>(`
        SELECT other.thread_generation AS other
        FROM operator_thread_bindings own JOIN operator_thread_bindings other
          ON other.voice_session_id = own.voice_session_id AND other.lane <> own.lane
            AND other.status = 'active'
        WHERE own.voice_session_id = ? AND own.thread_generation = ? AND own.status = 'active'
      `)
      .get(sessionId, generation)?.other;
  }

  /** The current threads of a session, which are one conversation. */
  currentGenerations(sessionId: string): number[] {
    return this.database
      .query<{ generation: number }, [string]>(`
        SELECT thread_generation AS generation FROM operator_thread_bindings
        WHERE voice_session_id = ? AND status = 'active' ORDER BY thread_generation
      `)
      .all(sessionId)
      .map(({ generation }) => generation);
  }

  /** The lane of a saved request. Everything that is no request of its own belongs to the work. */
  laneOf(commandId: string): OperatorLane {
    return (
      this.database
        .query<{ lane: OperatorLane }, [string]>(
          "SELECT lane FROM task_dispatches WHERE command_id = ?",
        )
        .get(commandId)?.lane ?? "work"
    );
  }

  /** The driver a generation was pinned to when it was created, if the generation exists. */
  operatorGenerationDriver(
    voiceSessionId: string,
    threadGeneration: number,
  ): OperatorDriverName | undefined {
    return (
      this.database
        .query<{ driver: OperatorDriverName }, [string, number]>(`
          SELECT driver FROM operator_thread_bindings
          WHERE voice_session_id = ? AND thread_generation = ?
        `)
        .get(voiceSessionId, threadGeneration)?.driver ?? undefined
    );
  }

  /** The current generation's thread in a lane; undefined until its first use creates one. */
  operatorBinding(
    voiceSessionId: string,
    lane: OperatorLane = "work",
  ): OperatorBinding | undefined {
    const row = this.database
      .query<OperatorBindingRow, [string, OperatorLane]>(`
        SELECT voice_session_id, thread_generation, context_epoch, opencode_session_id,
               directory, agent, provider_id, model_id, variant, status, driver
        FROM operator_thread_bindings
        WHERE voice_session_id = ? AND lane = ? AND status = 'active'
          AND opencode_session_id IS NOT NULL
    `)
      .get(voiceSessionId, lane);
    if (row === null) return undefined;
    return this.mapOperatorBinding(row);
  }

  /**
   * Record the thread created for the binding's generation. Returns false, changing nothing, once
   * that generation is no longer current, already has a thread, or its session is being deleted.
   */
  bindOperatorThread(binding: OperatorBinding): boolean {
    return this.transaction(
      () =>
        this.database
          .query(`
            UPDATE operator_thread_bindings
            SET opencode_session_id = ?, directory = ?, agent = ?, provider_id = ?,
                model_id = ?, variant = ?, updated_at = ?
            WHERE voice_session_id = ? AND thread_generation = ? AND context_epoch = ?
              AND status = 'active' AND opencode_session_id IS NULL
              AND (driver = 'brain') = (? = 'brain')
              AND voice_session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)
              AND NOT EXISTS (
                SELECT 1 FROM deletion_operation_sessions s
                JOIN deletion_operations o ON o.deletion_operation_id = s.deletion_operation_id
                WHERE s.session_id = ? AND o.state <> 'finalized'
              )
          `)
          .run(
            binding.opencodeSessionId,
            binding.directory,
            binding.agent,
            binding.providerId,
            binding.modelId,
            binding.variant,
            new Date().toISOString(),
            binding.voiceSessionId,
            binding.threadGeneration,
            binding.contextEpoch,
            binding.agent,
            binding.voiceSessionId,
          ).changes === 1,
    );
  }

  /** Preserve old targets for history/deletion and start a fresh local context.
   * Never replay an unresolved remote dispatch on a different backend. */
  retireLegacyOperators(): { sessionId: string; reason: string }[] {
    return this.transaction(() => {
      const legacy = this.database
        .query<{ voice_session_id: string; thread_generation: number; context_epoch: number }, []>(`
        SELECT voice_session_id, thread_generation, context_epoch FROM operator_thread_bindings b
        WHERE status = 'active' AND driver = 't3'
          AND NOT EXISTS (SELECT 1 FROM deletion_operation_sessions s
            JOIN deletion_operations o USING (deletion_operation_id)
            WHERE s.session_id = b.voice_session_id AND o.state <> 'finalized')
      `)
        .all();
      const quarantined: { sessionId: string; reason: string }[] = [];
      // Before schema 32 the settling fence had no owner. If migration could not recover it
      // from a cancellation, keep every possible legacy owner isolated, never the Brain slot.
      const settlingOwner = this.operatorSettlingSessionId();
      const unowned = this.operatorSettling() && !settlingOwner;
      this.operatorDriver = "brain";
      for (const row of legacy) {
        const sessionId = row.voice_session_id;
        const reason = this.legacyMigrationBlockerInside(sessionId);
        if (!reason) {
          this.database
            .query("DELETE FROM legacy_operator_quarantine WHERE session_id = ?")
            .run(sessionId);
          this.startOverInside(sessionId, row.thread_generation, "move");
          continue;
        }

        const settling = unowned || settlingOwner === sessionId;
        this.database
          .query(`
            INSERT INTO legacy_operator_quarantine (session_id, reason, settling) VALUES (?, ?, ?)
            ON CONFLICT(session_id) DO UPDATE SET reason = excluded.reason,
              settling = MAX(settling, excluded.settling)
          `)
          .run(sessionId, reason, Number(settling));
        this.database
          .query(`
            UPDATE task_dispatches SET quarantined_session_id = session_id
            WHERE session_id = ? AND quarantined_session_id IS NULL
              AND state IN ('queued','pending','dispatching','active','indeterminate')
          `)
          .run(sessionId);
        quarantined.push({ sessionId, reason });
      }
      if (quarantined.some(({ sessionId }) => unowned || settlingOwner === sessionId))
        this.setOperatorSettling(undefined);
      return quarantined;
    });
  }

  /**
   * Advances `operator_thread_bindings` to a fresh unbound generation when a locked phone session
   * unlocks (`owner_locked` -> `owner_unlocked`) and already had a pre-unlock `external_phone`
   * operator thread bound, so post-unlock turns get a clean `"owner"` Brain thread instead of
   * staying pinned to the pre-unlock `external_phone` thread.
   *
   * Also when a new phone call asks for something on a session that has a thread already. Its system
   * prompt and its words are those of the call before, which may have been with somebody else.
   */
  rotateOperatorThread(voiceSessionId: string, origin: "unlock" | "session"): boolean {
    return this.transaction(() => {
      this.assertSessionNotFrozenInside(voiceSessionId);
      const current = this.database
        .query<
          { thread_generation: number; context_epoch: number; opencode_session_id: string | null },
          [string]
        >(
          `SELECT thread_generation, context_epoch, opencode_session_id
           FROM operator_thread_bindings
           WHERE voice_session_id = ? AND lane = 'work' AND status = 'active'`,
        )
        .get(voiceSessionId);
      if (!current || current.opencode_session_id === null) return false;
      this.startOverInside(voiceSessionId, current.thread_generation, origin);
      return true;
    });
  }

  /**
   * Why the thread of a session has to keep its model for now. Each reason ends once nothing runs.
   * A result that a call was to be told is none: it is on record for the session, whichever thread
   * goes on, and one that a call may not have heard would otherwise count for good.
   * The chat waits only for what it does itself, so neither a call nor its work delays it. A typed
   * request that waits for its turn has not begun, and begins in the new thread.
   */
  whatHoldsModel(
    sessionId: string,
    threadGeneration: number,
    lane: OperatorLane = "work",
  ): string | undefined {
    // The answer can go to another thread as well, and may never come.
    const waiting = this.tasksWithOwner(sessionId);
    return (
      (lane === "chat"
        ? this.openChatInside(sessionId)
        : this.openWorkInside(sessionId, waiting)) ??
      this.settlingInside(sessionId, lane === "chat" ? lane : undefined) ??
      whatHoldsThread(this.database, sessionId, threadGeneration, lane)
    );
  }

  /** What the chat has begun and not ended. Calls and their helpers never belong to it. */
  private openChatInside(sessionId: string): string | undefined {
    const isAnswering = this.database
      .query<{ found: number }, [string]>(`
        SELECT 1 AS found FROM task_dispatches
        WHERE session_id = ? AND lane = 'chat'
          AND state IN ('pending', 'dispatching', 'active', 'indeterminate') LIMIT 1
      `)
      .get(sessionId);
    if (isAnswering) return "by outstanding operator work";
    const isAsked = this.database
      .query<{ found: number }, [string]>(`
        SELECT 1 AS found FROM operator_actions action
        JOIN task_dispatches request ON request.session_id = action.session_id
          AND request.task_id = action.task_id AND request.lane = 'chat'
        WHERE action.session_id = ? AND action.state IN ('pending', 'dispatching', 'indeterminate')
        LIMIT 1
      `)
      .get(sessionId);
    if (isAsked) return "by an outstanding operator action";
  }

  /**
   * Goes on with another model in a new thread, which begins with the history of the present one and
   * takes over what it has open. A stop leaves either the old one or all of the new one.
   */
  changeBrainModel(
    {
      sessionId,
      threadGeneration: from,
      lane,
    }: { sessionId: string; threadGeneration: number; lane: OperatorLane },
    continueRecords: ContinueRecords,
    bindingOf: (generation: OperatorGeneration) => OperatorBinding,
  ): OperatorGeneration {
    return this.transaction(() => {
      this.assertSessionNotFrozenInside(sessionId);
      const held = this.whatHoldsModel(sessionId, from, lane);
      if (held) throw new Error(`Changing the model is blocked ${held}`);
      const old = this.database
        .query<
          { driver: OperatorDriverName; start: number | null },
          [string, number, OperatorLane]
        >(`
          SELECT driver, context_start_sequence AS start FROM operator_thread_bindings
          WHERE voice_session_id = ? AND thread_generation = ? AND lane = ? AND status = 'active'
        `)
        .get(sessionId, from, lane);
      if (old?.driver !== "brain") throw new Error("Session changed. Reopen the model picker.");
      const now = new Date().toISOString();
      this.database
        .query(`
          UPDATE operator_thread_bindings SET status = 'superseded', updated_at = ?
          WHERE voice_session_id = ? AND thread_generation = ?
        `)
        .run(now, sessionId, from);
      const begun = this.beginThreadInside(
        { sessionId, lane, origin: "model", predecessor: from, contextStartSequence: old.start },
        now,
      );
      const moved = { sessionId, from, to: begun.threadGeneration };
      writeHistory(this.database, moved, continueRecords);
      moveOpenWork(this.database, { ...moved, contextEpoch: begun.contextEpoch });
      if (!this.bindOperatorThread(bindingOf(begun)))
        throw new Error("The new thread could not be recorded");
      return begun;
    });
  }

  /**
   * The thread that the owner's conversation used last in this lane, and the model that gave its
   * last answer.
   */
  lastUsedThread(lane: OperatorLane) {
    return this.database
      .query<
        {
          sessionId: string;
          threadGeneration: number;
          provider: string;
          model: string;
          answeredByProvider: string | null;
          answeredByModel: string | null;
        },
        [OperatorLane]
      >(`
        SELECT b.voice_session_id AS sessionId, b.thread_generation AS threadGeneration,
          b.provider_id AS provider, b.model_id AS model,
          answer.provider AS answeredByProvider, answer.model AS answeredByModel
        FROM operator_thread_bindings b
        JOIN conversation_legs leg ON leg.session_id = b.voice_session_id AND leg.withheld = 0
        LEFT JOIN usage_events answer ON answer.id = (
          SELECT id FROM usage_events
          WHERE voice_session_id = b.voice_session_id AND thread_id = b.opencode_session_id
            AND surface = 'brain' AND failed = 0 AND aborted = 0
          ORDER BY created_at DESC, id DESC LIMIT 1
        )
        WHERE b.lane = ? AND b.status = 'active' AND b.driver = 'brain'
          AND b.opencode_session_id IS NOT NULL
        ORDER BY max(b.updated_at, COALESCE(answer.created_at, '')) DESC LIMIT 1
      `)
      .get(lane);
  }

  /** Whether a request from a call has run in this thread of the chat. */
  isLentToCall(sessionId: string, threadGeneration: number): boolean {
    return (
      this.database
        .query(`
          SELECT 1 FROM operator_thread_bindings b
          JOIN task_dispatches request ON request.session_id = b.voice_session_id
            AND request.lane = b.lane AND request.updated_at >= b.created_at
            AND (request.state <> 'queued' OR EXISTS (
              SELECT 1 FROM session_events asked WHERE asked.session_id = request.session_id
                AND asked.event_type = 'TaskQuestion'
                AND json_extract(asked.envelope_json, '$.taskId') = request.task_id
            ) OR EXISTS (SELECT 1 FROM ${allCardWaits} w WHERE w.command_id = request.command_id))
          JOIN delegations d ON d.session_id = request.session_id AND d.task_id = request.task_id
          WHERE b.voice_session_id = ? AND b.thread_generation = ? AND b.lane = 'chat' LIMIT 1
        `)
        .get(sessionId, threadGeneration) !== null
    );
  }

  /** Whether the work of this session goes on in a thread that was made for somebody who called. */
  isCallersThread(sessionId: string): boolean {
    const threadGeneration = this.operatorGeneration(sessionId)?.threadGeneration;
    return (
      threadGeneration !== undefined &&
      this.brainTranscripts.isCallers({ voiceSessionId: sessionId, threadGeneration })
    );
  }

  /**
   * Gives the chat's new thread the history of the work, before anything is sent to it. It gets
   * none from a thread that was made for somebody who called.
   */
  shareHistoryWithChat(sessionId: string, continueRecords: ContinueRecords): void {
    this.transaction(() => {
      const from = this.operatorGeneration(sessionId)?.threadGeneration;
      const to = this.operatorGeneration(sessionId, "chat")?.threadGeneration;
      if (from && to && !this.isCallersThread(sessionId))
        shareHistory(this.database, { sessionId, from, to }, continueRecords);
    });
  }

  /** Ends the threads of a session in both lanes. The next one of the chat begins when it is used. */
  private startOverInside(
    sessionId: string,
    predecessor: number,
    origin: ThreadOrigin,
    now = new Date().toISOString(),
  ): OperatorGeneration {
    this.database
      .query(`
        UPDATE operator_thread_bindings SET status = 'superseded', updated_at = ?
        WHERE voice_session_id = ? AND status = 'active'
      `)
      .run(now, sessionId);
    return this.beginThreadInside(
      {
        sessionId,
        lane: "work",
        origin,
        predecessor,
        contextStartSequence: this.session(sessionId).last_event_sequence,
      },
      now,
    );
  }

  operatorBindingHistory(voiceSessionId: string): OperatorBindingRecord[] {
    return this.database
      .query<OperatorGenerationRow, [string]>(`
        SELECT voice_session_id, thread_generation, context_epoch, opencode_session_id,
               directory, agent, provider_id, model_id, variant, status, driver
        FROM operator_thread_bindings
        WHERE voice_session_id = ?
        ORDER BY thread_generation
      `)
      .all(voiceSessionId)
      .map((row) =>
        Object.assign(
          row.opencode_session_id === null
            ? {
                voiceSessionId: row.voice_session_id,
                threadGeneration: row.thread_generation,
                contextEpoch: row.context_epoch,
                driver: row.driver,
              }
            : this.mapOperatorBinding(row as OperatorBindingRow),
          { status: row.status },
        ),
      );
  }

  /** The session's current owner, which actions for the session reach. */
  actionSession(sessionId: string) {
    const session = this.database
      .query<
        {
          sessionId: string;
          owner: "android" | "desktop";
          provider: VoiceProvider;
          epoch: number;
          deviceId: string | null;
          workOwnerId: string | null;
        },
        [string]
      >(`
        SELECT s.session_id AS sessionId, s.owner, s.provider, s.connection_epoch AS epoch,
               s.android_device_id AS deviceId, p.work_owner_id AS workOwnerId
        FROM sessions s
        LEFT JOIN android_devices d ON d.device_id = s.android_device_id
        LEFT JOIN phone_work_owners p ON p.session_id = s.session_id
        WHERE s.session_id = ? AND s.status = 'active'
          AND ((s.owner = 'android' AND d.status = 'active') OR
               (s.owner = 'desktop' AND s.android_device_id IS NULL))
      `)
      .get(sessionId);
    // The session row records the connected client; a later event can release or transfer ownership.
    return session && latestSessionOwner(this.database, session.sessionId) === session.owner
      ? session
      : null;
  }

  operatorBindingOwner(opencodeSessionId: string): string | undefined {
    return this.database
      .query<{ voice_session_id: string }, [string]>(`
        SELECT voice_session_id
        FROM operator_thread_bindings
        WHERE opencode_session_id = ?
        LIMIT 1
      `)
      .get(opencodeSessionId)?.voice_session_id;
  }

  hasFinalizedExactSessionDeletion(voiceSessionId: string): boolean {
    return (
      this.database
        .query<{ found: number }, [string, string]>(`
          SELECT 1 AS found
          FROM deletion_operations operation
          JOIN deletion_tombstones tombstone
            ON tombstone.command_id = operation.command_id
           AND tombstone.scope = 'session'
           AND tombstone.target_session_id = operation.target_session_id
          JOIN command_receipts receipt ON receipt.command_id = operation.command_id
          WHERE operation.scope = 'session'
            AND operation.global_scope = 0
            AND operation.target_session_id = ?
            AND operation.state = 'finalized'
            AND operation.session_count = 1
            AND operation.target_count > 0
            AND operation.verified_count = operation.target_count
            AND receipt.state = 'succeeded'
            AND tombstone.target_session_id = ?
          LIMIT 1
        `)
        .get(voiceSessionId, voiceSessionId) !== null
    );
  }

  sessionCatalogPage(
    androidDeviceId: string | undefined,
    options: { limit?: number; after?: SessionCatalogCursor | null; library?: boolean },
  ): SessionCatalogPage {
    const limit = options.limit ?? SESSION_CATALOG_DEFAULT_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > SESSION_CATALOG_MAX_LIMIT)
      throw new Error(
        `Session catalog limit must be an integer between 1 and ${SESSION_CATALOG_MAX_LIMIT}`,
      );
    const after = options.after === undefined ? null : options.after;
    if (after !== null) sessionCatalogCursorSchema.parse(after);
    const scope =
      androidDeviceId === undefined ? "s.android_device_id IS NULL" : "s.android_device_id = ?";
    const params: Array<string | number> = androidDeviceId === undefined ? [] : [androidDeviceId];
    const afterClause = after === null ? "" : " AND (s.updated_at, s.session_id) < (?, ?)";
    if (after !== null) params.push(after.updatedAt, after.sessionId);
    params.push(limit + 1);
    const rows = this.database
      .query<SessionCatalogRow, Array<string | number>>(`
        SELECT s.session_id, s.provider, s.created_at, s.updated_at,
               s.last_event_sequence, b.thread_generation, b.context_epoch,
               b.context_start_sequence, p.persona_id, p.persona_revision,
               json_extract(p.snapshot_json, '$.displayName') AS persona_display_name,
               json_extract(p.snapshot_json, '$.language') AS persona_language
        FROM sessions s
        JOIN operator_thread_bindings b
          ON b.voice_session_id = s.session_id AND b.lane = 'work' AND b.status = 'active'
        JOIN session_persona_snapshots p ON p.session_id = s.session_id
        WHERE ${scope}${afterClause}
        ORDER BY s.updated_at DESC, s.session_id DESC
        LIMIT ?
      `)
      .all(...params);
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const sessions = this.decorateSessionCatalogRows(
      pageRows,
      Boolean(androidDeviceId && options.library),
    );
    const last = pageRows.at(-1);
    return sessionCatalogPageSchema.parse({
      sessions,
      nextCursor:
        hasMore && last
          ? encodeSessionCatalogCursor({
              v: 1,
              updatedAt: last.updated_at,
              sessionId: last.session_id,
            })
          : null,
      hasMore,
    });
  }

  sessionCatalogSession(
    androidDeviceId: string | undefined,
    sessionId: string,
    library = false,
  ): SessionCatalogItem | null {
    const scope =
      androidDeviceId === undefined ? "s.android_device_id IS NULL" : "s.android_device_id = ?";
    const params: Array<string> =
      androidDeviceId === undefined ? [sessionId] : [androidDeviceId, sessionId];
    const row = this.database
      .query<SessionCatalogRow, Array<string>>(`
        SELECT s.session_id, s.provider, s.created_at, s.updated_at,
               s.last_event_sequence, b.thread_generation, b.context_epoch,
               b.context_start_sequence, p.persona_id, p.persona_revision,
               json_extract(p.snapshot_json, '$.displayName') AS persona_display_name,
               json_extract(p.snapshot_json, '$.language') AS persona_language
        FROM sessions s
        JOIN operator_thread_bindings b
          ON b.voice_session_id = s.session_id AND b.lane = 'work' AND b.status = 'active'
        JOIN session_persona_snapshots p ON p.session_id = s.session_id
        WHERE ${scope} AND s.session_id = ?
        LIMIT 1
      `)
      .get(...params);
    return row
      ? (this.decorateSessionCatalogRows([row], Boolean(androidDeviceId && library))[0] ?? null)
      : null;
  }

  sessionCatalogStatus(androidDeviceId: string | undefined): SessionCatalogStatus {
    const scope =
      androidDeviceId === undefined ? "s.android_device_id IS NULL" : "s.android_device_id = ?";
    const scopeParams: Array<string> = androidDeviceId === undefined ? [] : [androidDeviceId];
    const visibleCte = `
      WITH visible(session_id) AS (
        SELECT s.session_id
        FROM sessions s
        JOIN operator_thread_bindings b
          ON b.voice_session_id = s.session_id AND b.lane = 'work' AND b.status = 'active'
        JOIN session_persona_snapshots p ON p.session_id = s.session_id
        WHERE ${scope}
      )`;
    const hasSessions =
      this.database
        .query<{ found: number }, Array<string>>(`${visibleCte}
        SELECT 1 AS found FROM visible LIMIT 1`)
        .get(...scopeParams) !== null;
    let hasOutstandingWork =
      this.database
        .query<{ found: number }, Array<string>>(`${visibleCte}
        SELECT 1 AS found FROM (
          SELECT session_id FROM task_dispatches
            WHERE state IN ('queued','pending','dispatching','active','indeterminate')
          UNION SELECT session_id FROM operator_actions
            WHERE state IN ('pending','dispatching','indeterminate')
          UNION SELECT session_id FROM delegation_steers
            WHERE state IN ('pending','dispatching','indeterminate')
          UNION SELECT session_id FROM delegations d
            WHERE d.callback_state IN ('waiting_terminal','sending','indeterminate')
               OR (d.callback_state = 'eligible' AND NOT EXISTS (
                 SELECT 1 FROM late_outcome_candidates c
                 WHERE c.session_id = d.session_id
                   AND c.delegation_id = d.delegation_id
                   AND c.task_id = d.task_id
               ))
          UNION SELECT session_id FROM coordinator_worker_tasks WHERE state = 'active'
          UNION SELECT t.session_id
            FROM coordinator_worker_reports r
            JOIN coordinator_worker_tasks t ON t.worker_task_id = r.worker_task_id
            LEFT JOIN coordinator_report_terminal_dispositions d ON d.report_id = r.report_id
            WHERE r.delivery_state = 'pending' AND d.report_id IS NULL
          UNION SELECT session_id FROM voice_session_settings WHERE apply_state = 'pending'
          UNION SELECT session_id FROM legacy_operator_quarantine
        ) outstanding JOIN visible USING (session_id) LIMIT 1`)
        .get(...scopeParams) !== null;
    for (const settling of this.settlingOwnersInside())
      hasOutstandingWork ||= settling ? this.sessionExists(androidDeviceId, settling) : hasSessions;
    const hasNonFinalizedDeletions =
      this.database
        .query<{ found: number }, Array<string>>(`${visibleCte}
        SELECT 1 AS found
        FROM deletion_operation_sessions ds
        JOIN deletion_operations d ON d.deletion_operation_id = ds.deletion_operation_id
        JOIN visible USING (session_id)
        WHERE d.state <> 'finalized' LIMIT 1`)
        .get(...scopeParams) !== null;
    const deleteAllBlockers = [
      ...(!hasSessions ? (["empty_catalog"] as const) : []),
      ...(hasOutstandingWork ? (["outstanding_work"] as const) : []),
      ...(hasNonFinalizedDeletions ? (["non_finalized_deletion"] as const) : []),
    ];
    return sessionCatalogStatusSchema.parse({
      hasSessions,
      hasOutstandingWork,
      hasNonFinalizedDeletions,
      deleteAllEligible: deleteAllBlockers.length === 0,
      deleteAllBlockers,
    });
  }

  sessionExists(androidDeviceId: string | undefined, sessionId: string): boolean {
    const row =
      androidDeviceId === undefined
        ? this.database
            .query<{ found: number }, [string]>(
              "SELECT 1 AS found FROM sessions WHERE android_device_id IS NULL AND session_id = ? LIMIT 1",
            )
            .get(sessionId)
        : this.database
            .query<{ found: number }, [string, string]>(
              "SELECT 1 AS found FROM sessions WHERE android_device_id = ? AND session_id = ? LIMIT 1",
            )
            .get(androidDeviceId, sessionId);
    return row !== null;
  }

  // Only the enrolled phone's opt-in library view includes a task title. Stay within the
  // current reset generation and restrict both lookups to the already-authorized page.
  private androidThreadStates(ids: string[]) {
    type Summary = NonNullable<SessionCatalogItem["library"]>;
    const rows = this.database
      .query<
        {
          session_id: string;
          title: string | null;
          state: Summary["state"] | null;
          task_id: string | null;
          context_start_sequence: number;
        },
        string[]
      >(`
      SELECT b.voice_session_id AS session_id, b.context_start_sequence,
        coalesce((SELECT substr(coalesce(nullif(json_extract(e.envelope_json, '$.payload.title'), ''),
                        json_extract(e.envelope_json, '$.payload.submission.text')), 1, 120)
         FROM session_events e WHERE e.session_id = b.voice_session_id
           AND e.sequence > b.context_start_sequence AND e.event_type = 'TaskAccepted'
           -- An event of an app has no words of the owner's to name it by.
           AND json_extract(e.envelope_json, '$.payload.wake') IS NULL
         ORDER BY e.sequence LIMIT 1),
        (SELECT substr(coalesce(nullif(json_extract(e.envelope_json, '$.payload.title'), ''),
                        json_extract(e.envelope_json, '$.payload.submission.text')), 1, 120)
         FROM session_events e WHERE e.session_id = b.voice_session_id
           AND e.sequence > legacy.context_start_sequence AND e.sequence <= b.context_start_sequence AND e.event_type = 'TaskAccepted'
           AND json_extract(e.envelope_json, '$.payload.wake') IS NULL
         ORDER BY e.sequence LIMIT 1)) AS title,
        CASE
           WHEN e.event_type = 'TaskCompleted' THEN 'completed'
           WHEN e.event_type = 'TaskFailed' THEN 'failed'
           WHEN e.event_type = 'TaskCancelled' THEN 'cancelled'
           WHEN e.event_type IS NOT NULL THEN 'working' END AS state,
        json_extract(e.envelope_json, '$.taskId') AS task_id
      FROM operator_thread_bindings b
      LEFT JOIN operator_thread_bindings legacy ON b.driver = 'brain'
        AND legacy.voice_session_id = b.voice_session_id AND legacy.driver = 't3'
        AND legacy.thread_generation = b.predecessor
      LEFT JOIN session_events e ON e.session_id = b.voice_session_id AND e.sequence = (
        SELECT s.sequence FROM session_events s WHERE s.session_id = b.voice_session_id
          AND s.sequence > b.context_start_sequence AND s.event_type IN
          ('TaskAccepted','TaskProgress','TaskQuestion','TaskApprovalRequired','TaskCompleted','TaskFailed','TaskCancelled')
        ORDER BY s.sequence DESC LIMIT 1)
      WHERE b.lane = 'work' AND b.status = 'active'
        AND b.voice_session_id IN (${ids.map(() => "?").join(",")})
    `)
      .all(...ids);
    const summaries = new Map<
      string,
      {
        library: Summary;
        prompt: Extract<EventEnvelope, { type: "TaskQuestion" | "TaskApprovalRequired" }> | null;
      }
    >();
    for (const row of rows) {
      const title = truncateUtf8(row.title?.replace(/\s+/gu, " ").trim() ?? "", 120);
      const request =
        row.state === "working" && row.task_id
          ? this.projectedTaskRequest(row.session_id, row.task_id)
          : null;
      const pending =
        request && request.event.sequence > row.context_start_sequence ? request : null;
      summaries.set(row.session_id, {
        library: { ...(title ? { title } : {}), state: pending?.kind ?? row.state ?? "ready" },
        prompt: pending?.event ?? null,
      });
    }
    return summaries;
  }

  resumePrompt(sessionId: string) {
    const { prompt } = this.androidThreadStates([sessionId]).get(sessionId) ?? {};
    if (prompt) return prompt;
    // Other requests can have come and gone since one asked something.
    return this.waitingForAnswer(sessionId).at(-1)?.asked.event ?? null;
  }

  private decorateSessionCatalogRows(
    rows: SessionCatalogRow[],
    library: boolean,
  ): SessionCatalogItem[] {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.session_id);
    const placeholders = ids.map(() => "?").join(",");
    const summaries = library ? this.androidThreadStates(ids) : undefined;
    const quarantines = new Map(
      this.database
        .query<{ session_id: string; reason: string }, string[]>(`
        SELECT session_id, reason FROM legacy_operator_quarantine WHERE session_id IN (${placeholders})
      `)
        .all(...ids)
        .map((row) => [row.session_id, row.reason]),
    );
    const deletionRows = this.database
      .query<SessionCatalogDeletionRow, string[]>(`
        SELECT ds.session_id, d.deletion_operation_id, d.scope, d.target_session_id,
               d.state, d.session_count, d.target_count, d.verified_count,
               d.failed_count, d.indeterminate_count
        FROM deletion_operation_sessions ds
        JOIN deletion_operations d ON d.deletion_operation_id = ds.deletion_operation_id
        WHERE d.state <> 'finalized' AND ds.session_id IN (${placeholders})
        ORDER BY d.updated_at DESC, d.deletion_operation_id DESC
      `)
      .all(...ids);
    const deletions = new Map<string, SessionCatalogDeletionRow>();
    for (const row of deletionRows)
      if (!deletions.has(row.session_id)) deletions.set(row.session_id, row);
    const blocked = new Set(
      this.database
        .query<{ session_id: string }, string[]>(`
          SELECT session_id FROM task_dispatches
            WHERE state IN ('queued','pending','dispatching','active','indeterminate') AND session_id IN (${placeholders})
              AND NOT EXISTS (SELECT 1 FROM ${allCardWaits} w WHERE w.command_id = task_dispatches.command_id
                AND w.state = 'parked')
          UNION SELECT session_id FROM operator_actions
            WHERE state IN ('pending','dispatching','indeterminate') AND session_id IN (${placeholders})
          UNION SELECT session_id FROM delegation_steers
            WHERE state IN ('pending','dispatching','indeterminate') AND session_id IN (${placeholders})
          UNION SELECT session_id FROM delegations d
            WHERE d.session_id IN (${placeholders}) AND (
              d.callback_state IN ('waiting_terminal','sending','indeterminate')
              OR (d.callback_state = 'eligible' AND NOT EXISTS (
                SELECT 1 FROM late_outcome_candidates c
                WHERE c.session_id = d.session_id
                  AND c.delegation_id = d.delegation_id
                  AND c.task_id = d.task_id
              ))
            )
          UNION SELECT session_id FROM coordinator_worker_tasks
            WHERE state = 'active' AND session_id IN (${placeholders})
          UNION SELECT t.session_id
            FROM coordinator_worker_reports r
            JOIN coordinator_worker_tasks t ON t.worker_task_id = r.worker_task_id
            LEFT JOIN coordinator_report_terminal_dispositions d ON d.report_id = r.report_id
            WHERE r.delivery_state = 'pending' AND d.report_id IS NULL AND t.session_id IN (${placeholders})
          UNION SELECT session_id FROM voice_session_settings
            WHERE apply_state = 'pending' AND session_id IN (${placeholders})
          UNION SELECT session_id FROM legacy_operator_quarantine WHERE session_id IN (${placeholders})
        `)
        .all(...Array.from({ length: 8 }, () => ids).flat())
        .map((row) => row.session_id),
    );
    for (const settling of this.settlingOwnersInside())
      for (const id of settling ? [settling] : ids) blocked.add(id);
    return rows.map((row) => {
      const deletion = deletions.get(row.session_id);
      const quarantineReason = !deletion && quarantines.get(row.session_id);
      return {
        sessionId: row.session_id,
        provider: row.provider,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        lastSequence: row.last_event_sequence,
        threadGeneration: row.thread_generation,
        contextEpoch: row.context_epoch,
        contextStartSequence: row.context_start_sequence,
        hasOutstandingWork: deletion ? false : !!quarantineReason || blocked.has(row.session_id),
        ...(quarantineReason && { quarantineReason }),
        ...(summaries && !deletion ? { library: summaries.get(row.session_id)?.library } : {}),
        persona: this.#usesDefault(row.persona_id)
          ? this.#defaultIdentity()
          : {
              id: row.persona_id,
              revision: row.persona_revision,
              displayName: row.persona_display_name,
              ...personaLanguageField(
                row.persona_language ? resolveVoiceLocale(row.persona_language) : undefined,
              ),
            },
        ...(deletion
          ? {
              deletion: {
                deletionOperationId: deletion.deletion_operation_id,
                scope:
                  deletion.scope === "all"
                    ? { kind: "all" as const }
                    : { kind: "session" as const, sessionId: deletion.target_session_id! },
                state: deletion.state,
                sessionCount: deletion.session_count,
                targetCount: deletion.target_count,
                counts: {
                  pending:
                    deletion.target_count -
                    deletion.verified_count -
                    deletion.failed_count -
                    deletion.indeterminate_count,
                  "verified-absent": deletion.verified_count,
                  failed: deletion.failed_count,
                  indeterminate: deletion.indeterminate_count,
                },
              },
            }
          : {}),
      };
    });
  }

  createDeletionPreview(
    actorId: string,
    input: unknown,
    androidDeviceId?: string,
  ): DeletionPreview {
    if (!actorId) throw new Error("Deletion preview actor is required");
    const request = deletionPreviewRequestSchema.parse(input);
    return this.transaction(() => {
      const snapshot = this.deletionSnapshotInside(request.scope, androidDeviceId);
      for (const session of snapshot.sessions) {
        this.assertMayDeleteInside(session.session_id);
      }
      const now = Date.now();
      const token = randomBytes(32).toString("base64url");
      const expiresAt = now + DELETION_PREVIEW_TTL_MS;
      this.database
        .query(`
          INSERT INTO deletion_previews (
            token_hash, actor_id, scope, target_session_id, session_generations_json,
            target_fingerprint, expires_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          deletionTokenHash(token),
          actorId,
          request.scope.kind,
          request.scope.kind === "session" ? request.scope.sessionId : null,
          snapshot.sessionGenerationsJson,
          snapshot.targetFingerprint,
          expiresAt,
          new Date(now).toISOString(),
        );
      return deletionPreviewResponseSchema.parse({
        confirmationToken: token,
        scope: request.scope,
        expiresAt,
        sessionCount: snapshot.sessions.length,
        targetCount: snapshot.bindings.length,
      });
    });
  }

  prepareDeletion(input: unknown, actorId: string, androidDeviceId?: string): DeletionPreparation {
    const command = parseCommandEnvelope(input);
    if (command.type !== "HistoryDeleteSession" && command.type !== "HistoryDeleteAll")
      throw new Error("History deletion command is required");
    if (!actorId) throw new Error("Deletion actor is required");
    const requestHash = commandHash(command);
    return this.transaction(() => {
      const existing = this.deletionOperationByCommandInside(command.commandId);
      if (existing) {
        const row = this.deletionOperationRowByCommandInside(command.commandId)!;
        if (row.request_hash !== requestHash)
          throw new Error(`command_id_reuse: ${command.commandId}`);
        if (row.actor_id !== actorId) throw new Error("Deletion confirmation actor changed");
        return { duplicate: true, operation: existing };
      }
      if (this.commandResult(command)) throw new Error(`command_id_reuse: ${command.commandId}`);

      const anchor = this.session(command.sessionId);
      this.assertSessionAuthorized(command.sessionId, androidDeviceId);
      if (anchor.provider !== command.provider)
        throw new Error(`Provider mismatch for ${command.sessionId}`);
      if (anchor.connection_epoch !== command.connectionEpoch)
        throw new Error(
          `Stale connection epoch ${command.connectionEpoch}; current epoch is ${anchor.connection_epoch}`,
        );
      const scope: DeletionScope =
        command.type === "HistoryDeleteSession"
          ? { kind: "session", sessionId: command.payload.targetSessionId }
          : { kind: "all" };
      const preview = this.database
        .query<DeletionPreviewRow, [string]>("SELECT * FROM deletion_previews WHERE token_hash = ?")
        .get(deletionTokenHash(command.payload.confirmationToken));
      if (!preview) throw new Error("Unknown deletion confirmation token");
      if (preview.consumed_at !== null)
        throw new Error("Deletion confirmation token was already used");
      if (preview.actor_id !== actorId) throw new Error("Deletion confirmation actor changed");
      if (preview.expires_at < Date.now()) throw new Error("Deletion confirmation token expired");
      if (
        preview.scope !== scope.kind ||
        preview.target_session_id !== (scope.kind === "session" ? scope.sessionId : null)
      )
        throw new Error("Deletion confirmation scope changed");

      const snapshot = this.deletionSnapshotInside(scope, androidDeviceId);
      if (snapshot.sessionGenerationsJson !== preview.session_generations_json)
        throw new Error("Deletion session generation changed");
      if (snapshot.targetFingerprint !== preview.target_fingerprint)
        throw new Error("Deletion thread target set changed");
      for (const session of snapshot.sessions) {
        this.assertMayDeleteInside(session.session_id);
        this.endOnCardsInside(session.session_id);
      }

      const deletionOperationId = randomUUID();
      const now = new Date().toISOString();
      const initialState: DeletionOperationState =
        snapshot.bindings.length === 0 ? "backend-verified" : "pending";
      this.database
        .query(`
          INSERT INTO deletion_operations (
            deletion_operation_id, command_id, request_hash, actor_id, anchor_session_id,
            provider, connection_epoch, event_id, command_created_at, scope, global_scope,
            target_session_id, state, session_count, target_count, verified_count,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          deletionOperationId,
          command.commandId,
          requestHash,
          actorId,
          command.sessionId,
          command.provider,
          command.connectionEpoch,
          command.eventId,
          command.createdAt,
          scope.kind,
          scope.kind === "all" && androidDeviceId === undefined ? 1 : 0,
          scope.kind === "session" ? scope.sessionId : null,
          initialState,
          snapshot.sessions.length,
          snapshot.bindings.length,
          0,
          now,
          now,
        );
      const insertSession = this.database.query(`
        INSERT INTO deletion_operation_sessions (
          deletion_operation_id, session_id, history_generation, deleted_through_sequence
        ) VALUES (?, ?, ?, ?)
      `);
      // The deletion may wait for a backend. The other legs forget these sessions now.
      this.conversation.withholdForDeletion(snapshot.sessions.map((s) => s.session_id));
      for (const session of snapshot.sessions)
        insertSession.run(
          deletionOperationId,
          session.session_id,
          session.history_generation,
          session.last_event_sequence,
        );
      const insertTarget = this.database.query(`
        INSERT INTO deletion_operation_targets (
          deletion_operation_id, voice_session_id, thread_generation, context_epoch,
          opencode_session_id, directory, agent, provider_id, model_id, variant,
          status, state, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `);
      for (const binding of snapshot.bindings)
        insertTarget.run(
          deletionOperationId,
          binding.voice_session_id,
          binding.thread_generation,
          binding.context_epoch,
          binding.opencode_session_id,
          binding.directory,
          binding.agent,
          binding.provider_id,
          binding.model_id,
          binding.variant,
          binding.status,
          now,
        );
      const consumed = this.database
        .query(`
          UPDATE deletion_previews SET consumed_at = ?
          WHERE token_hash = ? AND consumed_at IS NULL
        `)
        .run(now, preview.token_hash);
      if (consumed.changes !== 1)
        throw new Error("Deletion confirmation token changed concurrently");
      return {
        duplicate: false,
        operation: this.deletionOperationInside(deletionOperationId)!,
      };
    });
  }

  deletionOperation(deletionOperationId: string): DeletionOperation | null {
    return this.deletionOperationInside(deletionOperationId);
  }

  deletionOperationForRetry(
    deletionOperationId: string,
    actorId: string,
    androidDeviceId?: string,
  ): DeletionOperation {
    if (!deletionOperationId || !actorId) throw new Error("Deletion retry identity is required");
    const row = this.database
      .query<{ actor_id: string }, [string]>(`
        SELECT actor_id FROM deletion_operations WHERE deletion_operation_id = ?
      `)
      .get(deletionOperationId);
    if (row === null) throw new Error(`Unknown deletion operation ${deletionOperationId}`);
    if (row.actor_id !== actorId) throw new Error("Deletion retry actor changed");
    if (androidDeviceId !== undefined) {
      const unauthorized = this.database
        .query<{ found: number }, [string, string]>(`
          SELECT 1 AS found
          FROM deletion_operation_sessions ds
          JOIN sessions s ON s.session_id = ds.session_id
          WHERE ds.deletion_operation_id = ?
            AND s.android_device_id IS NOT ?
          LIMIT 1
        `)
        .get(deletionOperationId, androidDeviceId);
      if (unauthorized !== null)
        throw new Error("Deletion operation is not authorized for this Android device");
    }
    return this.deletionOperationInside(deletionOperationId)!;
  }

  recordDeletionTargetResult(
    deletionOperationId: string,
    opencodeSessionId: string,
    result: DeletionTargetResult,
  ): DeletionOperation {
    return this.transaction(() => {
      const operation = this.deletionOperationInside(deletionOperationId);
      if (!operation) throw new Error(`Unknown deletion operation ${deletionOperationId}`);
      if (operation.state === "finalized") return operation;
      const target = operation.targets.find(
        ({ opencodeSessionId: candidate }) => candidate === opencodeSessionId,
      );
      if (!target) throw new Error(`Unknown deletion target ${opencodeSessionId}`);
      if (target.state !== "verified-absent")
        this.database
          .query(`
            UPDATE deletion_operation_targets
            SET state = ?, last_error = ?, updated_at = ?
            WHERE deletion_operation_id = ? AND opencode_session_id = ?
          `)
          .run(
            result.state,
            result.state === "verified-absent"
              ? null
              : (result.error ?? result.state).slice(0, 200),
            new Date().toISOString(),
            deletionOperationId,
            opencodeSessionId,
          );
      this.refreshDeletionOperationStateInside(deletionOperationId);
      return this.deletionOperationInside(deletionOperationId)!;
    });
  }

  finalizeDeletion(deletionOperationId: string): CommitResult {
    return this.transaction(() => this.finalizeDeletionInside(deletionOperationId));
  }

  deletionResult(deletionOperationId: string, duplicate = false): CommitResult {
    const operation = this.deletionOperationInside(deletionOperationId);
    if (!operation) throw new Error(`Unknown deletion operation ${deletionOperationId}`);
    if (operation.state === "finalized") return this.finalizeDeletion(deletionOperationId);
    const status: CommandOutcome["status"] =
      operation.state === "failed"
        ? "failed"
        : operation.state === "indeterminate"
          ? "indeterminate"
          : "accepted";
    return {
      duplicate,
      outcome: {
        status,
        eventRefs: [],
        deletion: this.deletionOutcome(operation),
      },
      events: [],
    };
  }

  deletionSessionIds(deletionOperationId: string): string[] {
    return this.database
      .query<{ session_id: string }, [string]>(`
        SELECT session_id FROM deletion_operation_sessions
        WHERE deletion_operation_id = ? ORDER BY session_id
      `)
      .all(deletionOperationId)
      .map(({ session_id }) => session_id);
  }

  /**
   * Whether a new operator-bound client command may not use `commandId`: the runtime derives a
   * task's send-backs (`<id>:retry`, `<id>:rest`), their aborts (`…:abort`) and coordinator reports
   * for its own operator commands. A client command in one of these slots could be answered with
   * the runtime's receipt, or answer for it.
   */
  isReservedCommandId(commandId: string): boolean {
    return /:(?:retry|rest|abort)$/u.test(commandId) || commandId.startsWith("coordinator-report:");
  }

  /** Whether a Cancel, approval or answer under `commandId` may have been sent to the operator. */
  operatorActionClaimed(commandId: string): boolean {
    const state = this.operatorAction(commandId)?.state;
    return state !== undefined && state !== "pending";
  }

  commandResult(input: unknown): CommitResult | null {
    const command = parseCommandEnvelope(input);
    const existing = this.database
      .query<ReceiptRow, [string]>(`
        SELECT request_hash, state, outcome_json FROM command_receipts WHERE command_id = ?
      `)
      .get(command.commandId);
    if (existing === null) return null;
    if (existing.request_hash !== commandHash(command))
      throw new Error(`command_id_reuse: ${command.commandId}`);
    return {
      duplicate: true,
      outcome: JSON.parse(existing.outcome_json) as CommandOutcome,
      events: [],
    };
  }

  reserveDaemonApprovalReceipt(input: CommandEnvelope): void {
    const command = this.daemonApprovalReceiptCommand(input);
    if (this.deletionOperationRowByCommandInside(command.commandId))
      throw new Error(`command_id_reuse: ${command.commandId}`);
    const outcome: CommandOutcome = { status: "indeterminate", eventRefs: [] };
    this.insertCommandReceipt(command, commandHash(command), outcome, new Date().toISOString());
  }

  completeDaemonApprovalReceipt(input: CommandEnvelope, outcome: CommandOutcome): void {
    const command = this.daemonApprovalReceiptCommand(input);
    const result = this.database
      .query(`
        UPDATE command_receipts
        SET state = ?, outcome_json = ?, completed_at = ?
        WHERE command_id = ? AND request_hash = ? AND state = 'indeterminate'
      `)
      .run(
        outcome.status,
        JSON.stringify(outcome),
        new Date().toISOString(),
        command.commandId,
        commandHash(command),
      );
    if (result.changes !== 1) throw new Error("Missing reserved daemon approval receipt");
  }

  /** An answer to a coding job goes out now. Keeps what was asked, which the job forgets with it. */
  reserveCodingAnswer(input: CommandEnvelope, said: { asked: string; answer: string }): void {
    const command = parseCommandEnvelope(input);
    const outcome: CommandOutcome = { status: "indeterminate", eventRefs: [] };
    const now = new Date().toISOString();
    const hash = commandHash(command);
    this.insertCommandReceipt(command, hash, outcome, now, false, false, undefined, said);
  }

  /** T3 said what became of it. */
  completeCodingAnswer(input: CommandEnvelope, status: "succeeded" | "failed"): void {
    this.database
      .query(
        `UPDATE command_receipts SET state = ?, outcome_json = ?, completed_at = ?
         WHERE command_id = ? AND command_type = 'QuestionRespond' AND state = 'indeterminate'`,
      )
      .run(
        status,
        JSON.stringify({ status, eventRefs: [] } satisfies CommandOutcome),
        new Date().toISOString(),
        input.commandId,
      );
  }

  /** It never reached T3, as if it had not been given. */
  withdrawCodingAnswer({ commandId }: CommandEnvelope): void {
    this.database
      .query(
        `DELETE FROM command_receipts
         WHERE command_id = ? AND command_type = 'QuestionRespond' AND state = 'indeterminate'`,
      )
      .run(commandId);
  }

  /** Something else settled the question, so what T3 never confirmed did not count. */
  failOpenCodingAnswers(sessionId: string, questionId: string): void {
    const outcome: CommandOutcome = { status: "failed", eventRefs: [] };
    this.database
      .query(
        `UPDATE command_receipts SET state = 'failed', outcome_json = ?
         WHERE session_id = ? AND command_type = 'QuestionRespond' AND state = 'indeterminate'
           AND envelope_json ->> '$.payload.questionId' = ?`,
      )
      .run(JSON.stringify(outcome), sessionId, questionId);
  }

  /** T3 no longer lists the question, and never said what became of these answers. */
  noteCodingQuestionOver(sessionId: string, questionId: string): void {
    this.database
      .query(
        `UPDATE command_receipts SET envelope_json = json_set(envelope_json, '$.isOver', json('true'))
         WHERE session_id = ? AND command_type = 'QuestionRespond' AND state = 'indeterminate'
           AND envelope_json ->> '$.payload.questionId' = ?`,
      )
      .run(sessionId, questionId);
  }

  private daemonApprovalReceiptCommand(input: CommandEnvelope) {
    const command = parseCommandEnvelope(input);
    const daemonOwned =
      command.type === "DraftRespond" ||
      command.type === "DraftEdit" ||
      (command.type === "ApprovalRespond" && isDaemonApprovalId(command.payload.approvalId));
    if (!this.database.inTransaction || !daemonOwned)
      throw new Error("A daemon approval receipt requires its effect transaction");
    return command;
  }

  private insertCommandReceipt(
    command: CommandEnvelope,
    hash: string,
    outcome: CommandOutcome,
    completedAt: string,
    desktop = false,
    needsOwner = false,
    /** What only the daemon reads of it again. */
    extras?: {
      snapshotDiagnosis?: string | undefined;
      wake?: Wake | undefined;
      watchDictation?: true;
    },
    answer?: AnswerMarks | { asked: string; answer: string },
  ): void {
    const generation = this.database
      .query<{ history_generation: number }, []>(
        "SELECT history_generation FROM authority_state WHERE singleton = 1",
      )
      .get()?.history_generation;
    if (generation === undefined) throw new Error("Missing authority state");
    const receiptState = outcome.status === "accepted" ? "succeeded" : outcome.status;
    // The full request hash fences retries. Keep the one-use selection out of durable history.
    const stored = desktop
      ? { ...command, requiresDesktopDispatch: true }
      : command.type === "TaskSteer" &&
          (command.payload.contactNamePrefix !== undefined ||
            command.payload.driveLookup ||
            command.payload.windowLookup)
        ? {
            ...command,
            payload: { instruction: command.payload.instruction },
            // Private receipt marker. The generic instruction alone cannot authorize recovery.
            ...(command.payload.windowLookup
              ? { requiresWindowSelection: true }
              : command.payload.driveLookup
                ? { requiresDriveSelection: true }
                : { requiresContactSelection: true }),
          }
        : needsOwner
          ? { ...command, needsOwnerConnection: true }
          : { ...command, ...answer };
    this.database
      .query(`
        INSERT INTO command_receipts (
          command_id, history_generation, session_id, protocol_version, command_type,
          request_hash, envelope_json, state, outcome_json, received_at, completed_at, content_erased_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `)
      .run(
        command.commandId,
        generation,
        command.sessionId,
        command.protocolVersion,
        command.type,
        hash,
        JSON.stringify({ ...stored, ...extras }),
        receiptState,
        JSON.stringify(outcome),
        command.createdAt,
        completedAt,
      );
  }

  /** Throws if this Reset would be refused, now or once `endedTaskId` has ended. */
  assertSessionResetAllowed(
    input: unknown,
    endedTaskIds: readonly string[] = [],
  ): OperatorGeneration {
    const command = parseCommandEnvelope(input);
    if (command.type !== "SessionReset") throw new Error("SessionReset command is required");
    return this.transaction(() => this.assertSessionResetAllowedInside(command, endedTaskIds));
  }

  /** Supersede what is current in both lanes. The next thread is created on its first use. */
  commitSessionReset(input: unknown): CommitResult {
    const command = parseCommandEnvelope(input);
    if (command.type !== "SessionReset") throw new Error("SessionReset command is required");
    if (command.source === "consult") throw new Error("Consult commands are not persisted");
    const hash = commandHash(command);
    return this.transaction(() => {
      const existing = this.database
        .query<ReceiptRow, [string]>(`
          SELECT request_hash, state, outcome_json FROM command_receipts WHERE command_id = ?
        `)
        .get(command.commandId);
      if (existing !== null) {
        if (existing.request_hash !== hash)
          throw new Error(`command_id_reuse: ${command.commandId}`);
        return {
          duplicate: true,
          outcome: JSON.parse(existing.outcome_json) as CommandOutcome,
          events: [],
        };
      }

      const current = this.assertSessionResetAllowedInside(command);
      const now = new Date().toISOString();
      const begun = this.startOverInside(command.sessionId, current.threadGeneration, "reset", now);
      limitCallsAtReset(this.database, command.sessionId);
      purgeApprovedCards(this.database, command.sessionId);
      purgeOpenCards(this.database, command.sessionId);
      purgeCardWaits(this.database, command.sessionId);
      clearUnheard(this.database, command.sessionId);
      // The phone line has no conversation leg to clear.
      if (forgetPhonePurchases(this.database, command.sessionId))
        forgetInObjectives(this.database, command.sessionId);
      this.conversation.clear(
        command.sessionId,
        this.session(command.sessionId).last_event_sequence,
        now,
      );
      const outcome: CommandOutcome = {
        status: "succeeded",
        eventRefs: [],
        reset: {
          previousThreadGeneration: current.threadGeneration,
          threadGeneration: begun.threadGeneration,
          previousContextEpoch: current.contextEpoch,
          contextEpoch: begun.contextEpoch,
        },
      };
      const historyGeneration = this.database
        .query<{ history_generation: number }, []>(
          "SELECT history_generation FROM authority_state WHERE singleton = 1",
        )
        .get()?.history_generation;
      if (historyGeneration === undefined) throw new Error("Missing authority state");
      this.database
        .query(`
          INSERT INTO command_receipts (
            command_id, history_generation, session_id, protocol_version, command_type,
            request_hash, envelope_json, state, outcome_json, received_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'succeeded', ?, ?, ?)
        `)
        .run(
          command.commandId,
          historyGeneration,
          command.sessionId,
          command.protocolVersion,
          command.type,
          hash,
          JSON.stringify(command),
          JSON.stringify(outcome),
          command.createdAt,
          now,
        );
      return { duplicate: false, outcome, events: [] };
    });
  }

  /**
   * The chat goes on from the history of the thread for work when its first request arrives, and
   * after a Reset again. A request therefore always has a generation that will answer it.
   */
  private beginChatInside(sessionId: string, now: string): void {
    if (this.operatorGeneration(sessionId, "chat")) return;
    const work = this.database
      .query<{ generation: number; start: number | null }, [string]>(`
        SELECT thread_generation AS generation, context_start_sequence AS start
        FROM operator_thread_bindings
        WHERE voice_session_id = ? AND lane = 'work' AND status = 'active'
      `)
      .get(sessionId);
    if (!work) throw new Error(`Session ${sessionId} has no active operator binding`);
    this.beginThreadInside(
      {
        sessionId,
        lane: "chat",
        origin: "chat",
        predecessor: work.generation,
        contextStartSequence: work.start,
      },
      now,
    );
  }

  /**
   * Begins the next thread of a session in one of its lanes. The one it takes the place of has to be
   * `superseded` first. Whatever has to be there from the start, such as records of the history it
   * goes on from, belongs in the same transaction.
   */
  private beginThreadInside(
    { sessionId, lane, origin, predecessor, contextStartSequence }: NextThread,
    now: string,
  ): OperatorGeneration {
    const { generation, epoch } = this.database
      .query<{ generation: number; epoch: number }, [string]>(`
        SELECT COALESCE(max(thread_generation), 0) + 1 AS generation,
               COALESCE(max(context_epoch), 0) + 1 AS epoch
        FROM operator_thread_bindings WHERE voice_session_id = ?
      `)
      .get(sessionId)!;
    // Pinned in the transaction that creates the generation (always "brain" in production).
    const driver = this.operatorDriver;
    this.database
      .query(`
        INSERT INTO operator_thread_bindings (
          voice_session_id, thread_generation, context_epoch, status, context_start_sequence,
          created_at, updated_at, driver, lane, origin, predecessor
        ) VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        sessionId,
        generation,
        epoch,
        contextStartSequence,
        now,
        now,
        driver,
        lane,
        origin,
        predecessor ?? null,
      );
    return {
      voiceSessionId: sessionId,
      threadGeneration: generation,
      contextEpoch: epoch,
      driver,
    };
  }

  startSessionConnection(
    sessionId: string,
    provider: VoiceProvider,
    owner: SessionOwner,
    settings: VoiceSettings = this.defaultSettings().settings,
    androidDeviceId?: string,
    { phoneCall = false }: { phoneCall?: boolean } = {},
  ): number {
    return this.transaction(() => {
      const tombstone = this.database
        .query<{ tombstone_id: string }, [string]>(`
          SELECT tombstone_id FROM deletion_tombstones
          WHERE scope = 'session' AND target_session_id = ? LIMIT 1
        `)
        .get(sessionId);
      if (tombstone !== null) throw new Error(`Deleted session ${sessionId} cannot be reused`);
      const existing = this.database
        .query<{ session_id: string }, [string]>(
          "SELECT session_id FROM sessions WHERE session_id = ?",
        )
        .get(sessionId);
      if (existing !== null) throw new Error(`Session ${sessionId} already exists; resume it`);
      const historyGeneration = this.database
        .query<{ history_generation: number }, []>(
          "SELECT history_generation FROM authority_state WHERE singleton = 1",
        )
        .get()?.history_generation;
      if (historyGeneration === undefined) throw new Error("Missing authority state");
      const now = new Date().toISOString();
      this.database
        .query(`
          INSERT INTO sessions (
            session_id, provider, history_generation, owner, android_device_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(sessionId, provider, historyGeneration, owner, androidDeviceId ?? null, now, now);
      this.beginThreadInside(
        { sessionId, lane: "work", origin: "session", contextStartSequence: 0 },
        now,
      );
      const snapshot = selectableVoiceSettingsSchema.parse(settings);
      const persona = this.#personas.get(snapshot.persona_id);
      this.database
        .query(
          `INSERT INTO session_persona_snapshots (session_id, persona_id, persona_revision, package_hash, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          sessionId,
          persona.id,
          persona.revision,
          persona.hashes.package,
          JSON.stringify({ ...persona, createdAt: now }),
          now,
        );
      this.database
        .query(`
          INSERT INTO voice_session_settings (
            session_id, schema_version, desired_revision, applied_revision, apply_state,
            desired_json, applied_json, created_at, updated_at
          ) VALUES (?, ?, 1, 1, 'applied', ?, ?, ?, ?)
        `)
        .run(
          sessionId,
          snapshot.schema_version,
          JSON.stringify(snapshot),
          JSON.stringify(snapshot),
          now,
          now,
        );
      if (isPrivatePersona(persona.id) && !phoneCall)
        this.conversation.join(sessionId, "session", now);
      return this.advanceConnectionInside(sessionId, owner, now);
    });
  }

  resumeSessionConnection(
    sessionId: string,
    provider: VoiceProvider,
    owner: SessionOwner,
    androidDeviceId?: string,
  ): number {
    return this.transaction(() => {
      const session = this.session(sessionId);
      if (session.provider !== provider)
        throw new Error(`Session ${sessionId} is bound to ${session.provider}`);
      if (!this.operatorGeneration(sessionId))
        throw new Error(`Session ${sessionId} has no active OpenCode binding`);
      this.assertSessionAuthorized(sessionId, androidDeviceId);
      return this.advanceConnectionInside(sessionId, owner, new Date().toISOString());
    });
  }

  /** The enrolled phone a session belongs to, if any. */
  sessionDeviceId(sessionId: string): string | null {
    const row = this.database
      .query<SessionAuthorizationRow, [string]>(
        "SELECT android_device_id FROM sessions WHERE session_id = ?",
      )
      .get(sessionId);
    return row?.android_device_id ?? null;
  }

  assertSessionAuthorized(sessionId: string, androidDeviceId?: string): void {
    const row = this.database
      .query<SessionAuthorizationRow, [string]>(
        "SELECT android_device_id FROM sessions WHERE session_id = ?",
      )
      .get(sessionId);
    if (!row) throw new SessionAuthorizationError(`Unknown session ${sessionId}`);
    if (androidDeviceId === undefined) {
      if (row.android_device_id !== null)
        throw new SessionAuthorizationError(`Session ${sessionId} belongs to an Android device`);
      return;
    }
    if (row.android_device_id !== androidDeviceId)
      throw new SessionAuthorizationError(
        `Session ${sessionId} is not authorized for this Android device`,
      );
  }

  private advanceConnectionInside(sessionId: string, owner: SessionOwner, now: string): number {
    this.assertNoGlobalDeletionFreezeInside();
    this.assertSessionNotFrozenInside(sessionId);
    const row = this.database
      .query<{ connection_epoch: number }, [SessionOwner, string, string]>(`
        UPDATE sessions
        SET connection_epoch = connection_epoch + 1, owner = ?, status = 'active', updated_at = ?
        WHERE session_id = ?
        RETURNING connection_epoch
      `)
      .get(owner, now, sessionId);
    if (row === null) throw new Error(`Unable to start connection for ${sessionId}`);
    return row.connection_epoch;
  }

  beginConnection(
    sessionId: string,
    provider: VoiceProvider,
    owner: SessionOwner,
    { phoneCall = false }: { phoneCall?: boolean } = {},
  ): number {
    return this.transaction(() => {
      const now = new Date().toISOString();
      const tombstone = this.database
        .query<{ tombstone_id: string }, [string]>(`
        SELECT tombstone_id FROM deletion_tombstones
        WHERE scope = 'session' AND target_session_id = ? LIMIT 1
      `)
        .get(sessionId);
      if (tombstone !== null) throw new Error(`Deleted session ${sessionId} cannot be reused`);
      const generation = this.database
        .query<{ history_generation: number }, []>(
          "SELECT history_generation FROM authority_state WHERE singleton = 1",
        )
        .get()?.history_generation;
      if (generation === undefined) throw new Error("Missing authority state");
      const inserted = this.database
        .query(`
        INSERT INTO sessions (
          session_id, provider, history_generation, owner, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO NOTHING
      `)
        .run(sessionId, provider, generation, owner, now, now);
      if (inserted.changes === 1) {
        const persona = this.#personas.get(this.defaultSettings().settings.persona_id);
        this.database
          .query(
            `INSERT INTO session_persona_snapshots (session_id, persona_id, persona_revision, package_hash, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            sessionId,
            persona.id,
            persona.revision,
            persona.hashes.package,
            JSON.stringify({ ...persona, createdAt: now }),
            now,
          );
        if (isPrivatePersona(persona.id) && !phoneCall)
          this.conversation.join(sessionId, "session", now);
      }

      const session = this.session(sessionId);
      if (session.provider !== provider)
        throw new Error(`Session ${sessionId} is bound to ${session.provider}`);
      return this.advanceConnectionInside(sessionId, owner, now);
    });
  }

  appendEvent(
    sessionId: string,
    connectionEpoch: number,
    draft: EventDraft,
    publish?: (event: EventEnvelope) => void,
  ): EventEnvelope {
    const event = this.transaction(() => this.appendEventInside(sessionId, connectionEpoch, draft));
    publish?.(event);
    return event;
  }

  /** Looks up an already-persisted session event by its globally unique `event_id`. */
  findSessionEventById(eventId: string): { sessionId: string; sequence: number } | undefined {
    const row = this.database
      .query<{ session_id: string; sequence: number }, [string]>(
        "SELECT session_id, sequence FROM session_events WHERE event_id = ?",
      )
      .get(eventId);
    return row ? { sessionId: row.session_id, sequence: row.sequence } : undefined;
  }

  commitCommand(
    input: unknown,
    decide: (command: CommandEnvelope) => readonly EventDraft[] = () => [],
    publish?: (event: EventEnvelope) => void,
    finalDelegation?: DelegationInput,
    actorId?: string,
    /**
     * A TaskSteer that is held: until T3 Code answers, with the transcript tail frozen when she
     * first asked for it, or until its turn comes, for one the owner typed (`needsOwner`).
     */
    {
      queued = false,
      transcriptTailOf,
      desktop = false,
      snapshotDiagnosis,
      wake,
      needsOwner = false,
      isElsewhere = false,
      afterHiddenQuestion,
      lane = "work",
      copies,
      heard,
      answer,
    }: {
      queued?: boolean;
      /** The command whose transcript this one takes along. */
      transcriptTailOf?: string;
      desktop?: boolean;
      snapshotDiagnosis?: string;
      wake?: Wake;
      needsOwner?: boolean;
      /** An answer from another device, which was checked. This session may have reconnected since. */
      isElsewhere?: boolean;
      afterHiddenQuestion?: AfterHiddenQuestion;
      /** Settled here for good, so neither a later call nor a restart changes who does it. */
      lane?: OperatorLane;
      /** For a message sent again, the copies of its files that were made for this command. */
      copies?: readonly string[];
      /** Kept with the request itself, so that a restart loses neither without the other. */
      heard?: HeardOnCall;
      /** For an answer in the owner's words. */
      answer?: AnswerMarks;
    } = {},
  ): CommitResult {
    const command = parseCommandEnvelope(input);
    if (
      (command.type === "ApprovalRespond" && isDaemonApprovalId(command.payload.approvalId)) ||
      command.type === "DraftRespond" ||
      command.type === "DraftEdit"
    )
      throw new Error("Daemon approvals require an authenticated control response");
    if (queued && command.type !== "TaskSteer") throw new Error("Only a task can be queued");
    if (command.source === "consult") throw new Error("Consult commands are not persisted");
    const hash = commandHash(command);
    const committed = this.transaction(() => {
      const existing = this.database
        .query<ReceiptRow, [string]>(`
        SELECT request_hash, state, outcome_json FROM command_receipts WHERE command_id = ?
      `)
        .get(command.commandId);
      if (existing !== null) {
        if (existing.request_hash !== hash)
          throw new Error(`command_id_reuse: ${command.commandId}`);
        return {
          duplicate: true,
          outcome: JSON.parse(existing.outcome_json) as CommandOutcome,
          events: [],
        };
      }
      // Checked only for new work, so a command committed before the reservation still replays.
      if (OPERATOR_BOUND_COMMANDS.has(command.type) && this.isReservedCommandId(command.commandId))
        throw new Error(`reserved_command_id: ${command.commandId}`);

      if (command.type === "HistoryDeleteSession" || command.type === "HistoryDeleteAll")
        throw new Error("History deletion requires a prepared confirmation token");
      this.assertNoGlobalDeletionFreezeInside();
      this.assertSessionNotFrozenInside(command.sessionId);

      const commandSession = this.session(command.sessionId);
      if (commandSession.provider !== command.provider)
        throw new Error(`Provider mismatch for ${command.sessionId}`);
      if (!isElsewhere && commandSession.connection_epoch !== command.connectionEpoch) {
        throw new Error(
          `Stale connection epoch ${command.connectionEpoch}; current epoch is ${commandSession.connection_epoch}`,
        );
      }
      // A caller's request takes nothing along, also if she said something in private before it.
      const isCallers =
        command.type === "TaskSteer" &&
        command.source === "openai" &&
        command.payload.includeTranscriptTail === false;
      const transcriptTail = transcriptTailOf
        ? this.storedTail(transcriptTailOf)?.stored
        : command.type === "TaskSteer" &&
            !isCallers &&
            // What was typed says nothing of the call, and here it may only make sense with it.
            (command.payload.includeTranscriptTail === true || afterHiddenQuestion)
          ? this.pickTaskSteerTranscriptTailInside(
              command.sessionId,
              commandSession.last_event_sequence,
              this.askingCallId(command.sessionId, finalDelegation),
              command.source === "openai",
              afterHiddenQuestion,
            )
          : undefined;

      const repeats = command.type === "TaskSteer" ? command.payload.repeats : undefined;
      const original =
        command.type === "TaskSteer" && repeats !== undefined
          ? this.assertCanSendAgainInside(repeats, command.payload, copies?.length ?? 0)
          : undefined;
      const taskAttachments =
        command.type === "TaskSteer"
          ? this.bindTaskAttachmentsInside(
              command.sessionId,
              command.connectionEpoch,
              command.commandId,
              copies ?? command.payload.attachmentIds,
              actorId,
            )
          : [];

      const decided = decide(command);
      // Two devices can answer the same request. The operator gets the first answer it takes.
      const request =
        command.type === "ApprovalRespond"
          ? command.payload.approvalId
          : command.type === "QuestionRespond"
            ? command.payload.questionId
            : undefined;
      if (request && answerTo(this.database, command.sessionId, command.taskId!, request))
        throw new Error("This request was already answered");
      // A Cancel also calls off what the request still waits to tell a coding job.
      const dropped =
        command.type === "TaskCancel"
          ? dropCancelledSends(this.database, command.sessionId, command.taskId!)
          : 0;
      const eventDrafts = [
        ...decided,
        ...(dropped ? [droppedSendsNotice(command, dropped)] : []),
      ].map((draft) => {
        if (command.type !== "TaskSteer" || draft.type !== "TaskAccepted") return draft;
        // A request spoken in an OpenAI call is already in the session as her turn.
        if (command.source === "openai")
          return Object.assign({}, draft, { payload: { ...draft.payload, heard } });
        // Nobody wrote it, so it must not stand there as the owner's message.
        if (wake)
          return Object.assign({}, draft, { payload: { ...draft.payload, wake: wake.shown } });
        return Object.assign({}, draft, {
          payload: Object.assign({}, draft.payload, {
            submission: {
              text: command.payload.windowLookup ? "/look" : command.payload.instruction,
              attachments: taskAttachments,
            },
            ...(repeats !== undefined && { repeats }),
          }),
        });
      });
      const events = eventDrafts.map((draft) =>
        this.appendEventInside(
          command.sessionId,
          command.connectionEpoch,
          {
            ...draft,
            causationId: draft.causationId ?? command.eventId,
          },
          command.commandId,
        ),
      );

      const outcome: CommandOutcome = {
        status: command.type === "TaskSteer" ? "accepted" : "succeeded",
        ...(command.type === "TaskSteer"
          ? { taskState: queued ? ("queued" as const) : ("pending" as const) }
          : {}),
        eventRefs: events.map((event) => ({
          sessionId: event.sessionId,
          sequence: event.sequence,
          eventId: event.eventId,
        })),
      };
      const completedAt = new Date().toISOString();
      this.insertCommandReceipt(
        command,
        hash,
        outcome,
        completedAt,
        desktop,
        needsOwner,
        { snapshotDiagnosis, wake, ...(original?.watchDictation && { watchDictation: true }) },
        answer,
      );
      if (command.type === "TaskSteer") {
        const taskId = command.taskId ?? command.commandId;
        if (lane === "chat") this.beginChatInside(command.sessionId, completedAt);
        this.database
          .query(`
          INSERT INTO task_dispatches
            (command_id, session_id, task_id, connection_epoch, instruction,
             transcript_tail_json, state, created_at, updated_at, queued_at, lane)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
          .run(
            command.commandId,
            command.sessionId,
            taskId,
            command.connectionEpoch,
            command.payload.instruction,
            // Its labels are read again with its turns. An older version may not know each of them.
            transcriptTail
              ? JSON.stringify({
                  ...transcriptTail,
                  ...(transcriptTail.from && { sources: undefined }),
                })
              : null,
            queued ? "queued" : "pending",
            completedAt,
            completedAt,
            queued ? completedAt : null,
            lane,
          );
        noteWork(this.database, { kind: "task", id: taskId, sessionId: command.sessionId });
        if (!isCallers && !wake)
          noteOwnerWords(this.database, { sessionId: command.sessionId, taskId, lane, repeats });
        if (finalDelegation) {
          if (
            finalDelegation.sessionId !== command.sessionId ||
            finalDelegation.taskId !== command.taskId ||
            finalDelegation.commandId !== command.commandId ||
            !command.taskId
          )
            throw new Error("Delegation does not exactly match TaskSteer command");
          this.database
            .query(`
            INSERT INTO delegations
              (delegation_id, session_id, task_id, command_id, provider_session_id, provider_call_id, callback_state, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 'waiting_terminal', ?, ?)
          `)
            .run(
              finalDelegation.delegationId,
              finalDelegation.sessionId,
              finalDelegation.taskId,
              finalDelegation.commandId,
              finalDelegation.providerSessionId,
              finalDelegation.providerCallId,
              completedAt,
              completedAt,
            );
          const acceptedEvent = events.find(
            (event) => event.taskId === finalDelegation.taskId && event.type === "TaskAccepted",
          );
          if (!acceptedEvent) throw new Error("Delegation acceptance did not produce TaskAccepted");
          this.createVoiceProjectionInside(finalDelegation, acceptedEvent);
        }
      } else if (
        command.type === "TaskCancel" ||
        command.type === "ApprovalRespond" ||
        command.type === "QuestionRespond"
      ) {
        const kind =
          command.type === "TaskCancel"
            ? "abort"
            : command.type === "QuestionRespond"
              ? "question_reply"
              : command.payload.decision === "approve"
                ? "permission_once"
                : "permission_reject";
        this.database
          .query(`
            INSERT INTO operator_actions (
              command_id, session_id, task_id, kind, request_id, answers_json, state, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
          `)
          .run(
            command.commandId,
            command.sessionId,
            command.taskId!,
            kind,
            request ?? null,
            command.type === "QuestionRespond" ? JSON.stringify(command.payload.answers) : null,
            completedAt,
            completedAt,
          );
      }
      return { duplicate: false, outcome, events };
    });

    if (!committed.duplicate) for (const event of committed.events) publish?.(event);
    return committed;
  }

  /** Records a ready upload. */
  registerAttachment(record: AttachmentRecord): void {
    this.transaction(() => {
      this.assertSessionNotFrozenInside(record.sessionId);
      const session = this.session(record.sessionId);
      if (session.connection_epoch !== record.connectionEpoch)
        throw new Error("Attachment connection epoch is stale");
      if (!record.id || !record.ownerId || !record.filename || record.filename.length > 200)
        throw new Error("Invalid attachment metadata");
      if (
        !Number.isInteger(record.sizeBytes) ||
        record.sizeBytes < 0 ||
        record.sizeBytes > MAX_ATTACHMENT_BYTES ||
        !/^[a-f0-9]{64}$/.test(record.sha256)
      )
        throw new Error("Invalid attachment integrity metadata");
      this.database
        .query(`
          INSERT INTO attachments (
            id, session_id, owner_id, connection_epoch, filename, mime,
            size_bytes, sha256, created_at, bound_command_id, ordinal, terminal_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
        `)
        .run(
          record.id,
          record.sessionId,
          record.ownerId,
          record.connectionEpoch,
          record.filename,
          record.mime,
          record.sizeBytes,
          record.sha256,
          record.createdAt,
        );
    });
  }

  attachmentRecord(id: string): AttachmentRecord | undefined {
    const row = this.database
      .query<AttachmentRow, [string]>("SELECT * FROM attachments WHERE id = ?")
      .get(id);
    return row ? this.mapAttachment(row) : undefined;
  }

  removeReadyAttachment(
    id: string,
    sessionId: string,
    ownerId: string,
    connectionEpoch: number,
  ): AttachmentRecord {
    return this.transaction(() => {
      const row = this.database
        .query<AttachmentRow, [string]>("SELECT * FROM attachments WHERE id = ?")
        .get(id);
      if (
        !row ||
        row.session_id !== sessionId ||
        row.owner_id !== ownerId ||
        row.connection_epoch !== connectionEpoch ||
        row.bound_command_id !== null
      )
        throw new Error("Attachment is missing, unauthorized, or already submitted");
      this.database.query("DELETE FROM attachments WHERE id = ?").run(id);
      return this.mapAttachment(row);
    });
  }

  taskAttachmentRecords(commandId: string): AttachmentRecord[] {
    return this.database
      .query<AttachmentRow, [string]>(
        "SELECT * FROM attachments WHERE bound_command_id = ? ORDER BY ordinal",
      )
      .all(commandId)
      .map((row) => this.mapAttachment(row));
  }

  expireAttachmentRecords(now = Date.now()): void {
    this.database
      .query("DELETE FROM attachments WHERE bound_command_id IS NULL AND created_at < ?")
      .run(now - 60 * 60 * 1_000);
  }

  /** Files of rows this ledger has deleted, until `forgetRemovedAttachment` confirms each is gone. */
  removedAttachmentIds(): string[] {
    return this.database
      .query<{ id: string }, []>("SELECT id FROM removed_attachments")
      .all()
      .map(({ id }) => id);
  }

  forgetRemovedAttachment(id: string): void {
    this.database.query("DELETE FROM removed_attachments WHERE id = ?").run(id);
  }

  attachmentIds(): string[] {
    return this.database
      .query<{ id: string }, []>("SELECT id FROM attachments")
      .all()
      .map(({ id }) => id);
  }

  private bindTaskAttachmentsInside(
    sessionId: string,
    connectionEpoch: number,
    commandId: string,
    ids: readonly string[] | undefined,
    actorId: string | undefined,
  ): AttachmentMetadata[] {
    if (!ids?.length) return [];
    if (!actorId) throw new Error("Attachment admission requires an authenticated client");
    const rows = ids.map((id) => {
      const row = this.database
        .query<AttachmentRow, [string]>("SELECT * FROM attachments WHERE id = ?")
        .get(id);
      if (
        !row ||
        row.session_id !== sessionId ||
        row.owner_id !== actorId ||
        row.connection_epoch !== connectionEpoch ||
        (row.bound_command_id !== null && row.bound_command_id !== commandId)
      )
        throw new Error("Attachment is missing, unauthorized, stale, or already submitted");
      return row;
    });
    rows.forEach((row, ordinal) =>
      this.database
        .query("UPDATE attachments SET bound_command_id = ?, ordinal = ? WHERE id = ?")
        .run(commandId, ordinal, row.id),
    );
    return rows.map((row) => {
      const mapped = this.mapAttachment(row);
      return {
        id: mapped.id,
        filename: mapped.filename,
        mime: mapped.mime,
        // The released Mac and iPad reject an entire history page above this field's
        // old maximum. The spool and every read use the actual length in attachments.
        sizeBytes: Math.min(mapped.sizeBytes, 10 * 1024 * 1024),
        sha256: mapped.sha256,
      };
    });
  }

  private mapAttachment(row: AttachmentRow): AttachmentRecord {
    return {
      id: row.id,
      sessionId: row.session_id,
      ownerId: row.owner_id,
      connectionEpoch: row.connection_epoch,
      filename: row.filename,
      mime: row.mime as AttachmentMetadata["mime"],
      sizeBytes: row.size_bytes,
      sha256: row.sha256,
      createdAt: row.created_at,
      ...(row.bound_command_id ? { boundCommandId: row.bound_command_id } : {}),
      ...(row.ordinal !== null ? { ordinal: row.ordinal } : {}),
      ...(row.terminal_at !== null ? { terminalAt: row.terminal_at } : {}),
    };
  }

  recoverTaskDispatches(): TaskDispatch[] {
    // A generation's thread is bound before anything is sent to it, and Reset waits for the
    // dispatch to end, so a claim whose lane still has no thread was never sent. One she
    // chose to hold until T3 answers waits again; any other fails.
    const unsent = this.database
      .query<TaskDispatchRow, []>(`
        SELECT d.* FROM task_dispatches d
        JOIN operator_thread_bindings b ON b.voice_session_id = d.session_id
          AND b.lane = d.lane AND b.status = 'active'
        WHERE d.state = 'dispatching' AND d.quarantined_session_id IS NULL AND b.opencode_session_id IS NULL
      `)
      .all();
    for (const row of unsent)
      if (row.queued_at !== null) this.requeueTaskDispatch(row.command_id);
      else this.appendTaskEvent(row.command_id, endedBeforeSend(row.command_id), "failed");
    // A Cancel is acknowledged before the task it ends is recorded cancelled. Recorded or not, a
    // task that was never sent is ended here, before startup can send it. The same append
    // completes the Cancel.
    const cancelled = this.database
      .query<{ command_id: string; action_id: string }, []>(`
        SELECT d.command_id, MIN(a.command_id) AS action_id FROM task_dispatches d
        JOIN operator_actions a ON a.session_id = d.session_id AND a.task_id = d.task_id
        WHERE d.state IN ('pending','queued') AND d.quarantined_session_id IS NULL AND a.kind = 'abort'
          AND a.state IN ('pending','dispatching','indeterminate')
        GROUP BY d.command_id
      `)
      .all();
    for (const { command_id, action_id } of cancelled)
      this.appendTaskEvent(
        command_id,
        {
          eventId: `cancelled:${action_id}`,
          source: "operator",
          ingestionPolicy: "eligible",
          type: "TaskCancelled",
          payload: {},
        },
        "cancelled",
      );
    return this.transaction(() => {
      this.database
        .query(`
        UPDATE task_dispatches SET state = 'indeterminate', updated_at = ?, last_error = 'Follow-up prompt delivery is unknown'
        WHERE state = 'active' AND quarantined_session_id IS NULL
          AND command_id IN (SELECT task_command_id FROM operator_followup_sends)
      `)
        .run(new Date().toISOString());
      const interrupted = this.database
        .query<TaskDispatchRow, []>(
          "SELECT * FROM task_dispatches WHERE state = 'dispatching' AND quarantined_session_id IS NULL",
        )
        .all();
      for (const row of interrupted) {
        const dispatch = this.mapDispatch(row);
        const session = this.session(dispatch.sessionId);
        const recoveryEvent = this.appendEventInside(
          dispatch.sessionId,
          session.connection_epoch,
          {
            // A request that asks the owner something is sent more than once.
            eventId: `dispatch-recovery:${dispatch.commandId}:${dispatch.updatedAt}`,
            source: "operator",
            ingestionPolicy: "eligible",
            taskId: dispatch.taskId,
            type: "TaskProgress",
            payload: {
              message: "Operator dispatch is indeterminate and requires reconciliation",
              // A held task T3 may have now holds the operator.
              ...(dispatch.queuedAt ? { started: true as const } : {}),
            },
          },
          dispatch.commandId,
        );
        this.projectVoiceEventInside(recoveryEvent);
      }
      this.database
        .query(
          `UPDATE task_dispatches SET state = 'indeterminate', updated_at = ?
           WHERE state = 'dispatching' AND quarantined_session_id IS NULL`,
        )
        .run(new Date().toISOString());
      return this.taskDispatchRows();
    });
  }

  /** Whether an outside caller asked for it. */
  isAskedByCaller(commandId: string): boolean {
    return (
      this.database
        .query(`
          SELECT 1 FROM command_receipts receipt
          WHERE command_id = ? AND ${ASKED_BY_CALLER("receipt")}
        `)
        .get(commandId) !== null
    );
  }

  /** Whether no app sent this request, as with an event or a message of the owner on WhatsApp. */
  cameFromNoApp(commandId: string): boolean {
    return (
      this.database
        .query(
          `SELECT 1 FROM command_receipts receipt WHERE command_id = ? AND ${CAME_FROM_NO_APP("receipt")}`,
        )
        .get(commandId) !== null
    );
  }

  /** The command of a task that events of connected apps started. */
  commandOfEvent(taskId: string): string | undefined {
    return this.database
      .query<{ id: string }, [string]>(`
        SELECT command_id AS id FROM task_dispatches
        JOIN command_receipts receipt USING (command_id)
        WHERE task_id = ? AND ${STARTED_BY_EVENT("receipt")}
      `)
      .get(taskId)?.id;
  }

  taskDispatchForCommand(commandId: string): TaskDispatch | null {
    return this.taskDispatch(commandId);
  }

  /**
   * The connection that a request of the owner came in on, typed or spoken, while the same kind of
   * device still has the session. A release or a handoff since then ends it for good. What no app
   * sent came in on none of them, so it does not matter which of their devices has the session.
   */
  ownerRequestEpoch(
    sessionId: string,
    commandId: string,
    owner: "android" | "desktop",
  ): number | undefined {
    return this.database
      .query<{ epoch: number }, [string, string, string]>(`
        SELECT dispatch.connection_epoch AS epoch
        FROM task_dispatches dispatch
        JOIN command_receipts receipt ON receipt.command_id = dispatch.command_id
        JOIN session_events accepted ON accepted.event_id = 'accepted:' || dispatch.command_id
        WHERE dispatch.command_id = ?2 AND dispatch.session_id = ?1
          AND (${CAME_FROM_NO_APP("receipt")} OR receipt.envelope_json ->> '$.source' IN (?3, 'openai'))
          -- What was picked on the desktop is only looked up while that app is connected.
          AND COALESCE(receipt.envelope_json ->> '$.requiresWindowSelection',
            receipt.envelope_json ->> '$.requiresDriveSelection',
            receipt.envelope_json ->> '$.requiresContactSelection') IS NULL
          AND (${CAME_FROM_NO_APP("receipt")} OR NOT EXISTS (
            SELECT 1 FROM session_events INDEXED BY session_events_type
            WHERE session_id = ?1 AND event_type IN ('SessionReady', 'SessionOwnerChanged')
              AND sequence > accepted.sequence
              AND envelope_json ->> '$.payload.owner' IS NOT ?3
          ))
      `)
      .get(sessionId, commandId, owner)?.epoch;
  }

  /** The latest request that a task ID was used for, and the event that ended it. */
  taskOutcome(
    sessionId: string,
    taskId: string,
  ): { commandId: string; terminalEventSequence: number | null } | null {
    return this.database
      .query<{ commandId: string; terminalEventSequence: number | null }, [string, string]>(`
        SELECT command_id AS commandId, (
          SELECT max(sequence) FROM session_events INDEXED BY session_events_task_projection
          WHERE session_id = ?1 AND event_type IN ('TaskCompleted', 'TaskFailed', 'TaskCancelled')
            AND json_extract(envelope_json, '$.taskId') = ?2
            AND command_id = task_dispatches.command_id
        ) AS terminalEventSequence
        FROM task_dispatches WHERE session_id = ?1 AND task_id = ?2
        ORDER BY created_at DESC LIMIT 1
      `)
      .get(sessionId, taskId);
  }

  /**
   * A request that the owner typed, by its task, with its words and files. Not one with a one-use
   * lookup, whose words alone would not ask for the same again.
   */
  typedRequest(taskId: string) {
    const row = this.database
      .query<
        { sessionId: string; submission: string; canBeSentAgain: number; watchDictation: number },
        [string]
      >(`
        SELECT d.session_id AS sessionId,
          r.envelope_json ->> '$.watchDictation' IS 1 AS watchDictation,
          json_extract(accepted.envelope_json, '$.payload.submission') AS submission,
          EXISTS (
            SELECT 1 FROM session_events failed INDEXED BY session_events_task_projection
            WHERE failed.session_id = d.session_id AND failed.event_type = 'TaskFailed'
              AND json_extract(failed.envelope_json, '$.taskId') = d.task_id
              AND json_extract(failed.envelope_json, '$.payload.sendAgain') IS NOT NULL
          ) AS canBeSentAgain
        FROM task_dispatches d
        JOIN command_receipts r USING (command_id)
        JOIN session_events accepted INDEXED BY session_events_task_projection
          ON accepted.session_id = d.session_id AND accepted.event_type = 'TaskAccepted'
            AND json_extract(accepted.envelope_json, '$.taskId') = d.task_id
        WHERE d.task_id = ? AND submission IS NOT NULL AND r.envelope_json IS NOT NULL
          AND coalesce(
            r.envelope_json ->> '$.requiresContactSelection',
            r.envelope_json ->> '$.requiresDriveSelection',
            r.envelope_json ->> '$.requiresWindowSelection',
            r.envelope_json ->> '$.requiresDesktopDispatch') IS NULL
      `)
      .get(taskId);
    if (!row) return undefined;
    const { text, attachments } = JSON.parse(row.submission) as {
      text: string;
      attachments: AttachmentMetadata[];
    };
    return {
      sessionId: row.sessionId,
      text,
      attachments,
      canBeSentAgain: row.canBeSentAgain === 1,
      watchDictation: row.watchDictation === 1,
    };
  }

  private assertCanSendAgainInside(
    taskId: string,
    payload: Extract<CommandEnvelope, { type: "TaskSteer" }>["payload"],
    copies: number,
  ) {
    const { instruction, attachmentIds, contactNamePrefix, driveLookup, windowLookup } = payload;
    const original = this.typedRequest(taskId);
    if (!original?.canBeSentAgain) throw new Error("This message cannot be sent again");
    const isAlreadySent = this.database
      .query(
        `SELECT 1 FROM task_dispatches JOIN command_receipts r USING (command_id)
         WHERE r.envelope_json ->> '$.payload.repeats' = ?`,
      )
      .get(taskId);
    if (isAlreadySent) throw new Error("This message was already sent again");
    if (
      instruction !== original.text ||
      attachmentIds?.length ||
      copies !== original.attachments.length ||
      contactNamePrefix !== undefined ||
      driveLookup ||
      windowLookup
    )
      throw new Error("A message sent again keeps its words and files");
    return original;
  }

  /** Whether the owner sent this request from the chat, and did not say it on a call. */
  isTyped(commandId: string): boolean {
    return (
      this.database
        .query(
          `SELECT 1 FROM session_events WHERE event_id = ?
             AND json_extract(envelope_json, '$.payload.submission') IS NOT NULL`,
        )
        .get(`accepted:${commandId}`) !== null
    );
  }

  /** What the call that handed over this request knew of the owner's words for it. */
  heardOnCall(commandId: string): HeardOnCall | undefined {
    const accepted = this.findSessionEventById(`accepted:${commandId}`);
    const event = accepted && this.eventAt(accepted.sessionId, accepted.sequence);
    return event?.type === "TaskAccepted" ? event.payload.heard : undefined;
  }

  /**
   * Whether a call handed over this request: it has a delegation, or brings what was just said. One
   * that was typed during a call can bring that as well.
   */
  isFromCall(
    task: Pick<TaskDispatch, "sessionId" | "taskId" | "commandId" | "transcriptTail">,
  ): boolean {
    return (
      (task.transcriptTail !== undefined && !this.isTyped(task.commandId)) ||
      this.delegationForTask(task.sessionId, task.taskId) !== null
    );
  }

  /** When this event was written. */
  eventTime(sessionId: string, sequence: number): string | undefined {
    return this.database
      .query<{ at: string }, [string, number]>(
        "SELECT created_at AS at FROM session_events WHERE session_id = ? AND sequence = ?",
      )
      .get(sessionId, sequence)?.at;
  }

  eventAt(sessionId: string, sequence: number): EventEnvelope | undefined {
    const row = this.database
      .query<{ envelope_json: string }, [string, number]>(
        "SELECT envelope_json FROM session_events WHERE session_id = ? AND sequence = ?",
      )
      .get(sessionId, sequence);
    return row ? parseEventEnvelope(readEvent(this.database, row.envelope_json)) : undefined;
  }

  /** Whether the owner asked to cancel this task. */
  taskCancelRequested(sessionId: string, taskId: string): boolean {
    return this.cancelRequestOf(sessionId, taskId) !== undefined;
  }

  /** The first command by which the owner asked to cancel this task. */
  cancelRequestOf(sessionId: string, taskId: string): string | undefined {
    return this.database
      .query<{ command_id: string }, [string, string]>(
        "SELECT command_id FROM operator_actions WHERE session_id = ? AND task_id = ? AND kind = 'abort' ORDER BY rowid LIMIT 1",
      )
      .get(sessionId, taskId)?.command_id;
  }

  /** A pending task, or a queued one while no other holds the slot of its lane, becomes dispatching. */
  claimTaskDispatch(commandId: string): TaskDispatch | null {
    const now = new Date().toISOString();
    return this.transaction(() => {
      const row = this.database
        .query<TaskDispatchRow, [string, string]>(`
          UPDATE task_dispatches SET state = 'dispatching', updated_at = ?
          WHERE command_id = ? AND quarantined_session_id IS NULL AND (
            state = 'pending' OR (
              state = 'queued' AND NOT EXISTS (
                SELECT 1 FROM task_dispatches held
                WHERE held.lane = task_dispatches.lane AND held.quarantined_session_id IS NULL
                  AND held.state IN ('pending','dispatching','active','indeterminate')
              )
            )
          ) RETURNING *
        `)
        .get(now, commandId);
      if (!row) return null;
      const dispatch = this.mapDispatch(row);
      // Its request has a receipt already, so only this tells a restart what is on its way now.
      const resumed = resumeCardWait(this.database, commandId);
      const answer = resumed === undefined ? this.askedOwner(dispatch)?.answer : undefined;
      if (resumed ?? answer) this.recordFollowupSend(commandId, resumed ?? answeredId(answer!));
      return dispatch;
    });
  }

  /** A claim of a queued task that sent nothing waits in the queue again. */
  requeueTaskDispatch(commandId: string): TaskDispatch {
    return this.transaction(() => {
      const row = this.database
        .query<TaskDispatchRow, [string, string]>(`
          UPDATE task_dispatches SET state = 'queued', updated_at = ?
          WHERE command_id = ? AND state = 'dispatching'
            AND quarantined_session_id IS NULL AND queued_at IS NOT NULL RETURNING *
        `)
        .get(new Date().toISOString(), commandId);
      if (!row) throw new Error(`Task dispatch ${commandId} is not a claimed queued task`);
      this.clearFollowupSends(commandId);
      if (cardWaitOf(this.database, commandId)?.prompt) parkCardWait(this.database, commandId);
      return this.mapDispatch(row);
    });
  }

  /**
   * The task asked the owner something and waits in the queue, where it takes the operator from
   * nobody. Its question and the wait are both saved, or neither. With `onCard` it is their answer
   * to the card of a helper that it waits for.
   */
  parkTaskDispatch(
    commandId: string,
    question: EventDraft,
    publish: (event: EventEnvelope) => void,
    onCard = false,
  ): void {
    const event = this.transaction(() => {
      const appended = this.appendTaskEvent(commandId, question);
      this.queueAgainInside(commandId, "active");
      if (onCard) parkCardWait(this.database, commandId);
      else waitWithQuestion(this.database, commandId);
      return appended;
    });
    publish(event);
  }

  /** What it was to begin or go on with never reached the thread, so it waits to be given that again. */
  requeueAnsweredTask(commandId: string): void {
    this.transaction(() => {
      this.queueAgainInside(commandId, "indeterminate");
      if (cardWaitOf(this.database, commandId)?.prompt) parkCardWait(this.database, commandId);
      this.clearFollowupSends(commandId);
    });
  }

  private queueAgainInside(commandId: string, from: TaskDispatchState): void {
    const now = new Date().toISOString();
    const { changes } = this.database
      .query(`
        UPDATE task_dispatches SET state = 'queued', queued_at = COALESCE(queued_at, ?), updated_at = ?
        WHERE command_id = ? AND state = ?
      `)
      .run(now, now, commandId, from);
    if (!changes) throw new Error(`Task dispatch ${commandId} is not ${from}`);
  }

  /** What a task asked the owner last by itself, and their answer if there is one. */
  askedOwner({ sessionId, taskId }: Pick<TaskDispatch, "sessionId" | "taskId">) {
    const request = pendingTaskRequest(this.database, sessionId, taskId);
    if (request?.event.type !== "TaskQuestion" || !isParkedQuestionId(request.requestId)) return;
    const given = answerTo(this.database, sessionId, taskId, request.requestId);
    const { questionId, prompt, questions } = request.event.payload;
    return {
      questionId,
      prompt,
      questions,
      event: request.event,
      answer: given ? this.operatorAction(given.command_id) : null,
      leavesRest: given !== null && this.leavesRest(given.command_id),
    };
  }

  /** Whether this work has ever asked the owner something by itself, whatever became of it. */
  hasAskedOwner({ sessionId, taskId }: Pick<TaskDispatch, "sessionId" | "taskId">): boolean {
    return this.database
      .query<{ id: string }, [string, string]>(
        `SELECT envelope_json ->> '$.payload.questionId' AS id
         FROM session_events INDEXED BY session_events_type
         WHERE session_id = ? AND event_type = 'TaskQuestion' AND envelope_json ->> '$.taskId' = ?`,
      )
      .all(sessionId, taskId)
      .some(({ id }) => isParkedQuestionId(id));
  }

  /** What work once asked the owner by itself, by the ID of the question, whatever became of it. */
  questionAsked(questionId: string) {
    const row = this.database
      .query<{ command_id: string; envelope_json: string }, [string]>(
        `SELECT task.command_id, asked.envelope_json
         FROM sessions CROSS JOIN session_events asked INDEXED BY session_events_type
           ON asked.session_id = sessions.session_id AND asked.event_type = 'TaskQuestion'
         JOIN task_dispatches task ON task.session_id = asked.session_id
           AND task.task_id = asked.envelope_json ->> '$.taskId'
         WHERE asked.envelope_json ->> '$.payload.questionId' = ?`,
      )
      .get(questionId);
    const event = row && parseEventEnvelope(readEvent(this.database, row.envelope_json));
    if (event?.type !== "TaskQuestion") return;
    const { questions } = event.payload;
    return { task: this.taskDispatch(row!.command_id)!, questions };
  }

  /** Whether what else the owner asked for with an answer went to other work. */
  private leavesRest(commandId: string): boolean {
    return (
      this.database
        .query<{ command_id: string }, [string]>(
          `SELECT command_id FROM command_receipts
           WHERE command_id = ? AND envelope_json ->> '$.leavesRest' = 1`,
        )
        .get(commandId) !== null
    );
  }

  /** What these words of the owner were for, also if it had its answer before them. */
  answersIn(words: string) {
    return this.database
      .query<{ taskId: string; leavesRest: 0 | 1; question: string | null }, [string, string]>(
        `SELECT envelope_json ->> '$.taskId' AS taskId,
         ifnull(envelope_json ->> '$.leavesRest', 0) AS leavesRest, (
           SELECT asked.envelope_json ->> '$.payload.prompt'
           FROM session_events asked INDEXED BY session_events_type
           WHERE asked.session_id = answer.session_id AND asked.event_type = 'TaskQuestion'
             AND asked.envelope_json ->> '$.payload.questionId' =
               answer.envelope_json ->> '$.payload.questionId'
         ) AS question
         FROM command_receipts answer
         WHERE command_id > ? AND command_id < ? ORDER BY rowid`,
      )
      .all(`${words}:`, `${words};`);
  }

  /** Notes that this came after the answer, so that the same words never count for anything again. */
  recordLaterAnswer(input: CommandEnvelope, answer: AnswerMarks): void {
    const command = parseCommandEnvelope(input);
    const outcome: CommandOutcome = { status: "failed", eventRefs: [] };
    const now = new Date().toISOString();
    const hash = commandHash(command);
    this.insertCommandReceipt(command, hash, outcome, now, false, false, undefined, answer);
  }

  /**
   * What counts as the answer to a question of work now: what it was given first, or the last words
   * that corrected it. Those that did not reach the work do not count.
   */
  standingAnswer(questionId: string) {
    const row = this.database
      .query<
        { commandId: string; answers: string | null; saidWhen: string | null },
        [string, string]
      >(
        `WITH given AS (
           SELECT receipt.rowid AS place, receipt.*, envelope_json ->> '$.taskId' AS task_id,
             substr(command_id, 1, length(command_id) - length(?2)) AS words
           FROM command_receipts receipt
           WHERE session_id = ?1 AND command_type = 'QuestionRespond'
             AND envelope_json ->> '$.payload.questionId' = ?2
         )
         SELECT command_id AS commandId, envelope_json ->> '$.payload.answers' AS answers,
           envelope_json ->> '$.saidWhen' AS saidWhen
         FROM given
         WHERE state = 'succeeded' OR EXISTS (
           SELECT 1 FROM delegation_steers steer
           WHERE steer.session_id = given.session_id AND steer.task_id = given.task_id
             AND steer.provider_call_id = given.words || given.task_id AND steer.state <> 'failed'
         ) OR EXISTS (
           -- The same words were the answer to another question of this work.
           SELECT 1 FROM command_receipts other
           WHERE other.session_id = given.session_id AND other.state = 'succeeded'
             AND other.command_type = 'QuestionRespond'
             AND other.envelope_json ->> '$.taskId' = given.task_id
             AND given.words <> '' AND substr(other.command_id, 1, length(given.words)) = given.words
         )
         ORDER BY place DESC LIMIT 1`,
      )
      .get(this.questionAsked(questionId)?.task.sessionId ?? "", questionId);
    return (
      row && {
        commandId: row.commandId,
        answers: JSON.parse(row.answers ?? "[]") as string[][],
        saidWhen: row.saidWhen === null ? undefined : (JSON.parse(row.saidWhen) as SaidWhen),
      }
    );
  }

  /** The requests that wait for the owner's answer, for as long as that takes. The last asked is last. */
  waitingForAnswer(sessionId?: string) {
    return this.queuedTaskDispatches()
      .flatMap((task) => {
        if (sessionId !== undefined && task.sessionId !== sessionId) return [];
        const asked = this.askedOwner(task);
        return asked && !asked.answer ? Object.assign(task, { asked }) : [];
      })
      .toSorted((a, b) => a.asked.event.sequence - b.asked.event.sequence);
  }

  /** The queued tasks that only the owner can bring back, with an answer or on a card. */
  tasksWithOwner(sessionId?: string): string[] {
    return [
      ...this.waitingForAnswer(sessionId).map(({ taskId }) => taskId),
      ...tasksOnCards(this.database, sessionId),
    ];
  }

  /** The queued tasks, oldest first: the order they are sent in. */
  queuedTaskDispatches(): TaskDispatch[] {
    return this.database
      .query<TaskDispatchRow, []>(
        `SELECT * FROM task_dispatches
         WHERE state = 'queued' AND quarantined_session_id IS NULL ORDER BY queued_at, rowid`,
      )
      .all()
      .map((row) => this.mapDispatch(row));
  }

  recoverOperatorActions(): DurableOperatorAction[] {
    return this.transaction(() => {
      this.database
        .query(`
          UPDATE operator_actions SET state = 'indeterminate', updated_at = ?
          WHERE state = 'dispatching' AND session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)
        `)
        .run(new Date().toISOString());
      return this.operatorActionRows();
    });
  }

  claimOperatorAction(commandId: string): DurableOperatorAction | null {
    return this.transaction(() => {
      const row = this.database
        .query<OperatorActionRow, [string, string]>(`
          UPDATE operator_actions SET state = 'dispatching', updated_at = ?
          WHERE command_id = ? AND state = 'pending'
            AND session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine) RETURNING
            command_id, session_id, task_id, kind, request_id, answers_json, state, last_error
        `)
        .get(new Date().toISOString(), commandId);
      return row ? this.mapOperatorAction(row) : null;
    });
  }

  pendingOperatorAction(commandId: string): DurableOperatorAction | null {
    const action = this.operatorAction(commandId);
    return action?.state === "pending" ? action : null;
  }

  transitionOperatorAction(
    commandId: string,
    expected: OperatorActionState,
    state: Exclude<OperatorActionState, "pending" | "dispatching">,
    lastError?: string,
  ): DurableOperatorAction {
    return this.transaction(() => {
      const current = this.operatorAction(commandId);
      if (!current) throw new Error(`Unknown operator action ${commandId}`);
      if (current.state !== expected)
        throw new Error(`Operator action ${commandId} is ${current.state}; expected ${expected}`);
      const now = new Date().toISOString();
      this.database
        .query(`
          UPDATE operator_actions
          SET state = ?, last_error = ?, updated_at = ?, completed_at = ?
          WHERE command_id = ?
        `)
        .run(
          state,
          lastError ?? null,
          now,
          state === "completed" || state === "failed" ? now : null,
          commandId,
        );
      return this.operatorAction(commandId)!;
    });
  }

  transitionTaskDispatch(
    commandId: string,
    expected: TaskDispatchState | readonly TaskDispatchState[],
    state: Exclude<TaskDispatchState, "pending" | "dispatching">,
    lastError?: string,
  ): TaskDispatch {
    return this.transaction(() => {
      const current = this.taskDispatch(commandId);
      if (!current) throw new Error(`Unknown task dispatch ${commandId}`);
      const expectedStates = Array.isArray(expected) ? expected : [expected];
      if (!expectedStates.includes(current.state)) {
        throw new Error(
          `Task dispatch ${commandId} is ${current.state}; expected ${expectedStates.join(" or ")}`,
        );
      }
      const now = new Date().toISOString();
      this.database
        .query(
          `UPDATE task_dispatches SET state=?, last_error=?, updated_at=?, completed_at=? WHERE command_id=?`,
        )
        .run(
          state,
          lastError ?? null,
          now,
          ["completed", "failed", "cancelled"].includes(state) ? now : null,
          commandId,
        );
      // What was sent is known now.
      if (["dispatching", "indeterminate"].includes(current.state) && state !== "indeterminate")
        this.clearFollowupSends(commandId);
      if (current.state === "dispatching")
        this.settleGivenInside(
          current.sessionId,
          current.taskId,
          state === "active" ? "completed" : state === "indeterminate" ? state : "failed",
        );
      return this.taskDispatch(commandId)!;
    });
  }

  appendTaskEvent(
    commandId: string,
    draft: EventDraft,
    terminalState?: Extract<TaskDispatchState, "completed" | "failed" | "cancelled">,
    publish?: (event: EventEnvelope) => void,
    /** Follows from the event but belongs to no task. Both are saved, or neither. */
    beside?: EventDraft,
  ): EventEnvelope {
    const { committed, follows } = this.transaction(() => {
      const dispatch = this.taskDispatch(commandId);
      if (!dispatch) throw new Error(`Unknown task dispatch ${commandId}`);
      if (["completed", "failed", "cancelled"].includes(dispatch.state)) {
        throw new Error(`Task dispatch ${commandId} is already ${dispatch.state}`);
      }
      const session = this.session(dispatch.sessionId);
      const event = this.appendEventInside(
        dispatch.sessionId,
        session.connection_epoch,
        {
          ...draft,
          taskId: draft.taskId ?? dispatch.taskId,
          causationId: draft.causationId ?? commandId,
        },
        commandId,
      );
      this.projectVoiceEventInside(event);
      // The call can be told of it, or what was left for the voice, long before the work ends.
      if (event.type === "AssistantTurnFinal")
        recordWorkTold(this.database, dispatch.sessionId, dispatch.taskId);
      const state =
        terminalState ??
        (event.type === "TaskCompleted"
          ? "completed"
          : event.type === "TaskFailed"
            ? "failed"
            : event.type === "TaskCancelled"
              ? "cancelled"
              : undefined);
      if (state) {
        if (state === "completed")
          this.assertCoordinatorParentReadyToTerminateInside(dispatch.sessionId, dispatch.taskId);
        else this.terminateCoordinatorWorkInside(dispatch.sessionId, dispatch.taskId);
        const now = new Date().toISOString();
        this.database
          .query(
            `UPDATE task_dispatches SET state=?, updated_at=?, completed_at=? WHERE command_id=?`,
          )
          .run(state, now, now, commandId);
        forgetCardWait(this.database, commandId);
        this.database
          .query("UPDATE attachments SET terminal_at = ? WHERE bound_command_id = ?")
          .run(Date.now(), commandId);
        this.database
          .query(
            `DELETE FROM coordinator_parent_completion_deferrals WHERE session_id = ? AND task_id = ?`,
          )
          .run(dispatch.sessionId, dispatch.taskId);
        this.database
          .query(`
            UPDATE operator_actions
            SET state = 'completed', updated_at = ?, completed_at = ?
            WHERE session_id = ? AND task_id = ?
              AND state IN ('pending','dispatching','indeterminate')
          `)
          .run(now, now, dispatch.sessionId, dispatch.taskId);
        if (dispatch.state === "dispatching")
          this.settleGivenInside(dispatch.sessionId, dispatch.taskId, "failed");
        this.settleOpenSteersInside();
        // The call that asked is told how it ended.
        if (state === "completed")
          recordWorkTold(this.database, dispatch.sessionId, dispatch.taskId);
        if (["TaskCompleted", "TaskFailed", "TaskCancelled"].includes(event.type)) {
          this.database
            .query(`
            UPDATE delegations
            SET callback_state = CASE WHEN callback_state = 'waiting_terminal' THEN 'eligible' ELSE callback_state END,
                terminal_event_sequence = CASE WHEN callback_state = 'waiting_terminal' THEN ? ELSE terminal_event_sequence END,
                callback_output_json = CASE WHEN callback_state = 'waiting_terminal' THEN ? ELSE callback_output_json END,
                updated_at = ?
            WHERE session_id = ? AND task_id = ? AND callback_state = 'waiting_terminal'
          `)
            .run(
              event.sequence,
              JSON.stringify(event.payload),
              now,
              dispatch.sessionId,
              dispatch.taskId,
            );
        }
      }
      return {
        committed: event,
        follows:
          beside && this.appendEventInside(dispatch.sessionId, session.connection_epoch, beside),
      };
    });
    publish?.(committed);
    if (follows) publish?.(follows);
    return committed;
  }

  private createVoiceProjectionInside(delegation: DelegationInput, accepted: EventEnvelope): void {
    if (
      accepted.type !== "TaskAccepted" ||
      accepted.sessionId !== delegation.sessionId ||
      accepted.taskId !== delegation.taskId ||
      accepted.commandId !== delegation.commandId
    )
      throw new Error("Voice projection acceptance does not match its delegation");
    const binding = this.operatorGeneration(delegation.sessionId);
    if (!binding) throw new Error("Voice projection requires an active operator binding");
    const now = new Date().toISOString();
    this.database
      .query(`
        INSERT INTO voice_projection_tasks (
          delegation_id, session_id, task_id, policy_version, thread_generation,
          context_epoch, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        delegation.delegationId,
        delegation.sessionId,
        delegation.taskId,
        VOICE_UPDATE_POLICY_VERSION,
        binding.threadGeneration,
        binding.contextEpoch,
        now,
        now,
      );
    this.insertVoiceProjectionUpdateInside(
      delegation.delegationId,
      delegation.sessionId,
      delegation.taskId,
      binding.threadGeneration,
      binding.contextEpoch,
      accepted.sequence,
      "accepted",
      false,
      accepted.createdAt,
    );
  }

  private projectVoiceEventInside(event: EventEnvelope): void {
    if (!event.taskId) return;
    const kind =
      event.type === "TaskProgress"
        ? "progress"
        : event.type === "TaskQuestion"
          ? "waiting_for_question"
          : event.type === "TaskCompleted"
            ? "completed"
            : event.type === "TaskFailed"
              ? "failed"
              : event.type === "TaskCancelled"
                ? "cancelled"
                : undefined;
    if (!kind) return;
    const state = this.voiceProjectionTask(event.sessionId, event.taskId);
    if (!state || state.policy_version !== VOICE_UPDATE_POLICY_VERSION) return;
    const binding = this.operatorGeneration(event.sessionId);
    if (
      !binding ||
      binding.threadGeneration !== state.thread_generation ||
      binding.contextEpoch !== state.context_epoch ||
      state.terminal_source_sequence !== null
    )
      return;
    const latest = this.database
      .query<{ source_sequence: number }, [string]>(`
        SELECT source_sequence FROM voice_projection_updates
        WHERE delegation_id = ? ORDER BY source_sequence DESC LIMIT 1
      `)
      .get(state.delegation_id)?.source_sequence;
    if (latest !== undefined && event.sequence <= latest) return;

    const terminal = kind === "completed" || kind === "failed" || kind === "cancelled";
    if (kind === "waiting_for_question") {
      const removed = this.database
        .query(`
          DELETE FROM voice_projection_updates
          WHERE delegation_id = ? AND kind = 'waiting_for_question'
        `)
        .run(state.delegation_id).changes;
      this.insertVoiceProjectionUpdateInside(
        state.delegation_id,
        state.session_id,
        state.task_id,
        state.thread_generation,
        state.context_epoch,
        event.sequence,
        kind,
        false,
        event.createdAt,
      );
      this.database
        .query(`
          UPDATE voice_projection_tasks
          SET admitted_waiting = admitted_waiting + 1,
              coalesced_waiting = coalesced_waiting + ?, updated_at = ?
          WHERE delegation_id = ?
        `)
        .run(removed, new Date().toISOString(), state.delegation_id);
      return;
    }

    this.insertVoiceProjectionUpdateInside(
      state.delegation_id,
      state.session_id,
      state.task_id,
      state.thread_generation,
      state.context_epoch,
      event.sequence,
      kind,
      terminal,
      event.createdAt,
    );
    const now = new Date().toISOString();
    if (kind === "progress") {
      const coalesced = this.database
        .query(`
          DELETE FROM voice_projection_updates
          WHERE delegation_id = ? AND kind = 'progress' AND source_sequence NOT IN (
            SELECT source_sequence FROM voice_projection_updates
            WHERE delegation_id = ? AND kind = 'progress'
            ORDER BY source_sequence DESC LIMIT ?
          )
        `)
        .run(
          state.delegation_id,
          state.delegation_id,
          VOICE_UPDATE_LIMITS.maxProgressUpdates,
        ).changes;
      this.database
        .query(`
          UPDATE voice_projection_tasks
          SET admitted_progress = admitted_progress + 1,
              coalesced_progress = coalesced_progress + ?, updated_at = ?
          WHERE delegation_id = ?
        `)
        .run(coalesced, now, state.delegation_id);
    } else {
      this.database
        .query(`
          UPDATE voice_projection_tasks
          SET terminal_source_sequence = ?, updated_at = ?
          WHERE delegation_id = ? AND terminal_source_sequence IS NULL
        `)
        .run(event.sequence, now, state.delegation_id);
    }
  }

  private insertVoiceProjectionUpdateInside(
    delegationId: string,
    sessionId: string,
    taskId: string,
    threadGeneration: number,
    contextEpoch: number,
    sourceSequence: number,
    kind: VoiceUpdate["kind"],
    terminal: boolean,
    createdAt: string,
  ): void {
    this.database
      .query(`
        INSERT INTO voice_projection_updates (
          delegation_id, session_id, task_id, policy_version, thread_generation,
          context_epoch, source_sequence, kind, terminal, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        delegationId,
        sessionId,
        taskId,
        VOICE_UPDATE_POLICY_VERSION,
        threadGeneration,
        contextEpoch,
        sourceSequence,
        kind,
        terminal ? 1 : 0,
        createdAt,
      );
  }

  voiceUpdateProjection(input: unknown): VoiceUpdateBatch {
    const request = voiceUpdateProjectionRequestSchema.parse(input);
    return this.transaction(() => {
      const session = this.session(request.voiceSessionId);
      if (session.connection_epoch !== request.connectionEpoch)
        throw new Error(
          `Stale connection epoch ${request.connectionEpoch}; current epoch is ${session.connection_epoch}`,
        );
      if (request.afterSourceSequence > session.last_event_sequence)
        throw new Error(
          `Voice update cursor ${request.afterSourceSequence} is beyond ${session.last_event_sequence}`,
        );
      const state = this.database
        .query<VoiceProjectionTaskRow, [string, string, string]>(`
          SELECT * FROM voice_projection_tasks
          WHERE delegation_id = ? AND session_id = ? AND task_id = ?
        `)
        .get(request.delegationId, request.voiceSessionId, request.taskId);
      if (!state) throw new Error("Unknown or mismatched voice projection");
      const binding = this.operatorGeneration(request.voiceSessionId);
      if (!binding) throw new Error("Voice projection session has no active operator binding");
      if (
        binding.threadGeneration !== request.expectedThreadGeneration ||
        binding.contextEpoch !== request.expectedContextEpoch ||
        state.thread_generation !== request.expectedThreadGeneration ||
        state.context_epoch !== request.expectedContextEpoch
      )
        throw new Error(
          `Stale voice projection generation ${request.expectedThreadGeneration}/${request.expectedContextEpoch}`,
        );
      const retained = this.database
        .query<{ count: number }, [string]>(`
          SELECT COUNT(*) AS count FROM voice_projection_updates WHERE delegation_id = ?
        `)
        .get(request.delegationId)?.count;
      if (retained === undefined) throw new Error("Unable to count voice projection updates");
      const rows = this.database
        .query<VoiceProjectionUpdateRow, [string, number]>(`
          SELECT * FROM voice_projection_updates
          WHERE delegation_id = ? AND source_sequence > ?
          ORDER BY source_sequence
        `)
        .all(request.delegationId, request.afterSourceSequence);
      const updates: VoiceUpdate[] = rows.map((row) => ({
        policyVersion: VOICE_UPDATE_POLICY_VERSION,
        voiceSessionId: row.session_id,
        delegationId: row.delegation_id,
        taskId: row.task_id,
        threadGeneration: row.thread_generation,
        contextEpoch: row.context_epoch,
        connectionEpoch: request.connectionEpoch,
        sourceSequence: row.source_sequence,
        kind: row.kind,
        terminal: row.terminal === 1,
      }));
      const throughSourceSequence = updates.at(-1)?.sourceSequence ?? request.afterSourceSequence;
      return voiceUpdateBatchSchema.parse({
        policyVersion: VOICE_UPDATE_POLICY_VERSION,
        voiceSessionId: request.voiceSessionId,
        delegationId: request.delegationId,
        taskId: request.taskId,
        threadGeneration: request.expectedThreadGeneration,
        contextEpoch: request.expectedContextEpoch,
        connectionEpoch: request.connectionEpoch,
        afterSourceSequence: request.afterSourceSequence,
        throughSourceSequence,
        updates,
        metrics: {
          retainedUpdates: retained,
          returnedUpdates: updates.length,
          admittedProgress: state.admitted_progress,
          coalescedProgress: state.coalesced_progress,
          admittedWaiting: state.admitted_waiting,
          coalescedWaiting: state.coalesced_waiting,
        },
      });
    });
  }

  voiceUpdateProjectionForEvent(event: EventEnvelope): VoiceUpdateBatch | null {
    if (
      !event.taskId ||
      ![
        "TaskAccepted",
        "TaskProgress",
        "TaskQuestion",
        "TaskCompleted",
        "TaskFailed",
        "TaskCancelled",
      ].includes(event.type)
    )
      return null;
    const state = this.voiceProjectionTask(event.sessionId, event.taskId);
    if (!state) return null;
    const session = this.session(event.sessionId);
    return this.voiceUpdateProjection({
      voiceSessionId: event.sessionId,
      delegationId: state.delegation_id,
      taskId: event.taskId,
      connectionEpoch: session.connection_epoch,
      expectedThreadGeneration: state.thread_generation,
      expectedContextEpoch: state.context_epoch,
      afterSourceSequence: 0,
    });
  }

  latestVoiceUpdateProjection(
    voiceSessionId: string,
    connectionEpoch: number,
  ): VoiceUpdateBatch | null {
    const session = this.session(voiceSessionId);
    if (session.connection_epoch !== connectionEpoch)
      throw new Error(
        `Stale connection epoch ${connectionEpoch}; current epoch is ${session.connection_epoch}`,
      );
    const binding = this.operatorGeneration(voiceSessionId);
    if (!binding) return null;
    const state = this.database
      .query<VoiceProjectionTaskRow, [string, number, number]>(`
        SELECT task.* FROM voice_projection_tasks AS task
        WHERE task.session_id = ?
          AND task.thread_generation = ?
          AND task.context_epoch = ?
        ORDER BY (
          SELECT MAX(update_row.source_sequence)
          FROM voice_projection_updates AS update_row
          WHERE update_row.delegation_id = task.delegation_id
        ) DESC
        LIMIT 1
      `)
      .get(voiceSessionId, binding.threadGeneration, binding.contextEpoch);
    if (!state) return null;
    return this.voiceUpdateProjection({
      voiceSessionId,
      delegationId: state.delegation_id,
      taskId: state.task_id,
      connectionEpoch,
      expectedThreadGeneration: binding.threadGeneration,
      expectedContextEpoch: binding.contextEpoch,
      afterSourceSequence: 0,
    });
  }

  private voiceProjectionTask(sessionId: string, taskId: string): VoiceProjectionTaskRow | null {
    return this.database
      .query<VoiceProjectionTaskRow, [string, string]>(`
        SELECT * FROM voice_projection_tasks WHERE session_id = ? AND task_id = ?
      `)
      .get(sessionId, taskId);
  }

  delegationForTask(sessionId: string, taskId: string): DurableDelegation | null {
    const row = this.database
      .query<DelegationRow, [string, string]>(
        "SELECT * FROM delegations WHERE session_id = ? AND task_id = ?",
      )
      .get(sessionId, taskId);
    return row ? this.mapDelegation(row) : null;
  }

  /** The tasks whose outcome this call has yet to be given to say. */
  tasksOwedTo(call: { sessionId: string; providerSessionId: string }): string[] {
    return this.database
      .query<{ task_id: string }, [string, string]>(
        `SELECT task_id FROM delegations WHERE session_id = ? AND provider_session_id = ?
           AND callback_state IN ('waiting_terminal', 'eligible', 'sending')`,
      )
      .all(call.sessionId, call.providerSessionId)
      .map(({ task_id }) => task_id);
  }

  delegationForProviderCall(
    sessionId: string,
    providerSessionId: string,
    providerCallId: string,
  ): DurableDelegation | null {
    const row = this.database
      .query<DelegationRow, [string, string, string]>(`
        SELECT * FROM delegations
        WHERE session_id = ? AND provider_session_id = ? AND provider_call_id = ?
      `)
      .get(sessionId, providerSessionId, providerCallId);
    return row ? this.mapDelegation(row) : null;
  }

  claimDelegationCallback(
    delegationId: string,
    sessionId: string,
    providerSessionId: string,
    providerCallId: string,
  ): DurableDelegation | null {
    return this.transaction(() => {
      const row = this.database
        .query<DelegationRow, [string, string, string, string, string]>(`
        UPDATE delegations SET callback_state = 'sending', updated_at = ?
        WHERE delegation_id = ? AND session_id = ? AND provider_session_id = ? AND provider_call_id = ?
          AND callback_state = 'eligible' AND session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)
          AND NOT EXISTS (
            SELECT 1 FROM late_outcome_candidates c
            WHERE c.session_id = delegations.session_id
              AND c.delegation_id = delegations.delegation_id
              AND c.task_id = delegations.task_id
          ) RETURNING *
      `)
        .get(new Date().toISOString(), delegationId, sessionId, providerSessionId, providerCallId);
      return row ? this.mapDelegation(row) : null;
    });
  }

  completeDelegationCallback(
    delegationId: string,
    sessionId: string,
    providerSessionId: string,
    providerCallId: string,
  ): DurableDelegation | null {
    return this.transitionDelegationCallback(
      delegationId,
      sessionId,
      providerSessionId,
      providerCallId,
      "sent",
    );
  }

  markDelegationCallbackIndeterminate(
    delegationId: string,
    sessionId: string,
    providerSessionId: string,
    providerCallId: string,
  ): DurableDelegation | null {
    return this.transitionDelegationCallback(
      delegationId,
      sessionId,
      providerSessionId,
      providerCallId,
      "indeterminate",
    );
  }

  /** Nothing was sent after all, and the call can be given it later. */
  releaseDelegationCallback(
    delegationId: string,
    sessionId: string,
    providerSessionId: string,
    providerCallId: string,
  ): DurableDelegation | null {
    return this.transitionDelegationCallback(
      delegationId,
      sessionId,
      providerSessionId,
      providerCallId,
      "eligible",
    );
  }

  recoverEligibleDelegations(call?: {
    sessionId: string;
    providerSessionId: string;
  }): DurableDelegation[] {
    return this.database
      .query<DelegationRow, [] | [string, string]>(`
        SELECT * FROM delegations
        WHERE callback_state = 'eligible' AND terminal_event_sequence IS NOT NULL
          AND session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)
          ${call ? "AND session_id = ? AND provider_session_id = ?" : ""}
          AND NOT EXISTS (
            SELECT 1 FROM late_outcome_candidates c
            WHERE c.session_id = delegations.session_id
              AND c.delegation_id = delegations.delegation_id
              AND c.task_id = delegations.task_id
          )
        ORDER BY updated_at
      `)
      .all(...(call ? ([call.sessionId, call.providerSessionId] as const) : []))
      .map((row) => this.mapDelegation(row));
  }

  /**
   * The spoken requests of a session that have ended and whose outcome no call has been given yet,
   * oldest first. One that ended after a hang-up counts until its late outcome was presented, or
   * belongs to a conversation from before a Reset.
   */
  untoldEndings(sessionId: string): TaskDispatch[] {
    return this.database
      .query<{ command_id: string }, [string]>(
        `SELECT command_id FROM delegations d
         WHERE session_id = ? AND callback_state IN ('eligible', 'sending')
           AND NOT EXISTS (
             SELECT 1 FROM late_outcome_candidates c
             WHERE c.session_id = d.session_id AND c.delegation_id = d.delegation_id
               AND c.task_id = d.task_id
               AND (c.state <> 'hidden' OR NOT EXISTS (
                 SELECT 1 FROM operator_thread_bindings b
                 WHERE b.voice_session_id = c.session_id AND b.status = 'active'
                   AND b.thread_generation = c.thread_generation
                   AND b.context_epoch = c.context_epoch))
           )
         ORDER BY updated_at`,
      )
      .all(sessionId)
      .flatMap(({ command_id: commandId }) => this.taskDispatch(commandId) ?? []);
  }

  issueCoordinatorWorkerTask(input: unknown): CoordinatorWorkerTaskIssueResult {
    const issue = coordinatorWorkerTaskIssueSchema.parse(input);
    return this.transaction(() => {
      this.assertSessionNotFrozenInside(issue.voiceSessionId);
      if (this.coordinatorWorkerTask(issue.workerTaskId))
        throw new Error(`worker_task_id_reuse: ${issue.workerTaskId}`);
      const binding = this.assertCoordinatorWorkerIdentity(issue);
      const parent = this.database
        .query<
          { callback_state: DelegationCallbackState; command_id: string },
          [string, string, string]
        >(`
          SELECT callback_state, command_id FROM delegations
          WHERE delegation_id = ? AND session_id = ? AND task_id = ?
        `)
        .get(issue.delegationId, issue.voiceSessionId, issue.taskId);
      if (!parent) throw new Error("Coordinator worker parent identity mismatch");
      if (parent.callback_state !== "waiting_terminal")
        throw new Error(`Delegation ${issue.delegationId} is terminal`);
      const dispatch = this.database
        .query<{ state: TaskDispatchState }, [string, string, string]>(`
          SELECT state FROM task_dispatches
          WHERE command_id = ? AND session_id = ? AND task_id = ?
        `)
        .get(parent.command_id, issue.voiceSessionId, issue.taskId);
      if (!dispatch) throw new Error("Coordinator worker parent task identity mismatch");
      if (dispatch.state !== "active") throw new Error(`Task ${issue.taskId} is not active`);

      const reportCapability = randomBytes(32).toString("base64url");
      const verifier = coordinatorReportCapabilityVerifier(issue, reportCapability);
      const now = new Date().toISOString();
      this.database
        .query(`
          INSERT INTO coordinator_worker_tasks (
            worker_task_id, session_id, delegation_id, task_id,
            coordinator_opencode_session_id, thread_generation, context_epoch,
            worker_principal_id, capability_verifier, state,
            highest_report_sequence, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?)
        `)
        .run(
          issue.workerTaskId,
          issue.voiceSessionId,
          issue.delegationId,
          issue.taskId,
          binding.opencodeSessionId,
          binding.threadGeneration,
          binding.contextEpoch,
          issue.workerPrincipalId,
          verifier,
          now,
          now,
        );
      return { task: this.coordinatorWorkerTask(issue.workerTaskId)!, reportCapability };
    });
  }

  /**
   * Internal persistence seam for an already authenticated, sanitized report.
   * The strict schema rejects extra raw-payload fields and bounds retained text,
   * but semantic sanitization belongs to the future worker transport/encoder. `refuse` names a
   * new report's ID that other work could own, so it is not committed.
   */
  commitCoordinatorWorkerReport(
    input: unknown,
    refuse?: (reportId: string) => boolean,
  ): CoordinatorWorkerReportCommit {
    const submission = workerReportSubmissionSchema.parse(input);
    const identity = this.coordinatorWorkerIdentity(submission);
    return this.transaction(() => {
      this.assertSessionNotFrozenInside(identity.voiceSessionId);
      const taskRow = this.coordinatorWorkerTaskRow(submission.workerTaskId);
      if (!taskRow || !this.coordinatorWorkerTaskMatches(taskRow, identity))
        throw new Error("Coordinator worker report identity mismatch");
      this.assertCoordinatorWorkerIdentity(identity);
      const verifier = coordinatorReportCapabilityVerifier(identity, submission.reportCapability);
      if (!verifierMatches(taskRow.capability_verifier, verifier))
        throw new Error("Coordinator worker report authorization failed");

      const existingRow = this.database
        .query<CoordinatorWorkerReportRow, [string]>(`
          SELECT * FROM coordinator_worker_reports WHERE report_id = ?
        `)
        .get(submission.reportId);
      if (existingRow) {
        if (existingRow.worker_task_id !== submission.workerTaskId)
          throw new Error(`report_id_reuse: ${submission.reportId}`);
        const existing = this.mapCoordinatorWorkerReport(existingRow, taskRow);
        const same =
          existing.workerTaskId === submission.workerTaskId &&
          existing.sequence === submission.sequence &&
          existing.kind === submission.kind &&
          existing.summary === submission.summary &&
          JSON.stringify(existing.provenance) === JSON.stringify(submission.provenance);
        if (!same) throw new Error(`report_id_reuse: ${submission.reportId}`);
        return { duplicate: true, report: existing };
      }
      if (refuse?.(submission.reportId))
        throw new Error(`report_id_shared: ${submission.reportId}`);
      if (taskRow.state !== "active")
        throw new Error(`Coordinator worker task ${submission.workerTaskId} is completed`);
      if (submission.sequence <= taskRow.highest_report_sequence)
        throw new Error(
          `Coordinator worker report sequence ${submission.sequence} is not after ${taskRow.highest_report_sequence}`,
        );

      const now = new Date().toISOString();
      if (submission.kind !== "completed") {
        const pending = this.database
          .query<{ report_id: string }, [string]>(`
            SELECT r.report_id
            FROM coordinator_worker_reports r
            LEFT JOIN coordinator_report_terminal_dispositions d ON d.report_id = r.report_id
            WHERE r.worker_task_id = ? AND r.delivery_state = 'pending'
              AND r.kind <> 'completed' AND d.report_id IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM coordinator_report_delivery_attempts a
                WHERE a.report_id = r.report_id
              )
            ORDER BY r.sequence
          `)
          .all(submission.workerTaskId);
        const overflow =
          pending.length - COORDINATOR_REPORT_LIMITS.maxPendingNonterminalReports + 1;
        for (const row of pending.slice(0, Math.max(0, overflow))) {
          const deleted = this.database
            .query(`
              DELETE FROM coordinator_worker_reports
              WHERE report_id = ? AND delivery_state = 'pending' AND kind <> 'completed'
                AND NOT EXISTS (
                  SELECT 1 FROM coordinator_report_terminal_dispositions d
                  WHERE d.report_id = coordinator_worker_reports.report_id
                )
                AND NOT EXISTS (
                  SELECT 1 FROM coordinator_report_delivery_attempts a
                  WHERE a.report_id = coordinator_worker_reports.report_id
                )
            `)
            .run(row.report_id);
          if (deleted.changes !== 1)
            throw new Error(`Coordinator worker report ${row.report_id} could not be coalesced`);
        }
      }
      const report = coordinatorWorkerReportSchema.parse({
        policyVersion: COORDINATOR_REPORT_POLICY_VERSION,
        ...identity,
        reportId: submission.reportId,
        sequence: submission.sequence,
        kind: submission.kind,
        summary: submission.summary,
        provenance: submission.provenance,
        metrics: {
          summaryUtf8Bytes: utf8Bytes(submission.summary),
          artifactCount: submission.provenance.artifactRefs.length,
          artifactUtf8Bytes: submission.provenance.artifactRefs.reduce(
            (total, ref) => total + utf8Bytes(ref),
            0,
          ),
        },
        deliveryState: "pending",
        acceptedAt: now,
      });
      this.database
        .query(`
          INSERT INTO coordinator_worker_reports (
            report_id, worker_task_id, policy_version, sequence, kind, summary,
            provenance_json, metrics_json, delivery_state, accepted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
        `)
        .run(
          report.reportId,
          report.workerTaskId,
          report.policyVersion,
          report.sequence,
          report.kind,
          report.summary,
          JSON.stringify(report.provenance),
          JSON.stringify(report.metrics),
          report.acceptedAt,
        );
      this.database
        .query(`
          UPDATE coordinator_worker_tasks
          SET highest_report_sequence = ?, state = ?, updated_at = ?, completed_at = ?
          WHERE worker_task_id = ?
        `)
        .run(
          report.sequence,
          report.kind === "completed" ? "completed" : "active",
          now,
          report.kind === "completed" ? now : null,
          report.workerTaskId,
        );
      return { duplicate: false, report };
    });
  }

  consumeCoordinatorWorkerReport(input: unknown): CoordinatorWorkerReportConsumeResult {
    const request = coordinatorWorkerReportConsumeSchema.parse(input);
    return this.transaction(() => {
      this.assertSessionNotFrozenInside(request.voiceSessionId);
      const taskRow = this.coordinatorWorkerTaskRow(request.workerTaskId);
      if (!taskRow || !this.coordinatorWorkerTaskMatches(taskRow, request))
        throw new Error("Coordinator worker report identity mismatch");
      this.assertCoordinatorWorkerIdentity(request);
      const reportRow = this.database
        .query<CoordinatorWorkerReportRow, [string, string]>(`
          SELECT * FROM coordinator_worker_reports
          WHERE report_id = ? AND worker_task_id = ?
        `)
        .get(request.reportId, request.workerTaskId);
      if (!reportRow) throw new Error(`Unknown coordinator worker report ${request.reportId}`);
      if (this.coordinatorWorkerReportDisposition(request.reportId))
        throw new Error(`Coordinator worker report ${request.reportId} is fenced`);
      if (reportRow.delivery_state === "consumed")
        return { duplicate: true, report: this.mapCoordinatorWorkerReport(reportRow, taskRow) };
      const consumedAt = new Date().toISOString();
      this.database
        .query(`
          UPDATE coordinator_worker_reports
          SET delivery_state = 'consumed', consumed_at = ?
          WHERE report_id = ? AND delivery_state = 'pending'
        `)
        .run(consumedAt, request.reportId);
      this.database
        .query(`
          UPDATE coordinator_report_delivery_attempts
          SET state = 'consumed', parent_event_sequence = (
            SELECT s.last_event_sequence
            FROM coordinator_worker_reports r
            JOIN coordinator_worker_tasks t ON t.worker_task_id = r.worker_task_id
            JOIN sessions s ON s.session_id = t.session_id
            WHERE r.report_id = ?
          ), updated_at = ? WHERE report_id = ?
        `)
        .run(request.reportId, consumedAt, request.reportId);
      const consumed = this.coordinatorWorkerReportRow(request.reportId);
      if (!consumed) throw new Error(`Unknown coordinator worker report ${request.reportId}`);
      return {
        duplicate: false,
        report: this.mapCoordinatorWorkerReport(consumed, taskRow),
      };
    });
  }

  coordinatorWorkerTask(workerTaskId: string): DurableCoordinatorWorkerTask | null {
    const row = this.coordinatorWorkerTaskRow(workerTaskId);
    return row ? this.mapCoordinatorWorkerTask(row) : null;
  }

  coordinatorWorkerReports(workerTaskId: string): CoordinatorWorkerReport[] {
    const task = this.coordinatorWorkerTaskRow(workerTaskId);
    if (!task) throw new Error(`Unknown coordinator worker task ${workerTaskId}`);
    return this.database
      .query<CoordinatorWorkerReportRow, [string]>(`
        SELECT * FROM coordinator_worker_reports
        WHERE worker_task_id = ? ORDER BY sequence
      `)
      .all(workerTaskId)
      .map((row) => this.mapCoordinatorWorkerReport(row, task));
  }

  pendingCoordinatorWorkerReports(): CoordinatorWorkerReport[] {
    return this.database
      .query<CoordinatorWorkerReportRow & CoordinatorWorkerTaskRow, []>(`
        SELECT r.*, t.*
        FROM coordinator_worker_reports r
        JOIN coordinator_worker_tasks t ON t.worker_task_id = r.worker_task_id
        JOIN operator_thread_bindings b
          ON b.voice_session_id = t.session_id
          AND b.opencode_session_id = t.coordinator_opencode_session_id
          AND b.thread_generation = t.thread_generation
          AND b.context_epoch = t.context_epoch
          AND b.status = 'active'
        LEFT JOIN coordinator_report_terminal_dispositions d ON d.report_id = r.report_id
        WHERE r.delivery_state = 'pending'
          AND t.session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)
          AND d.report_id IS NULL
        ORDER BY r.accepted_at, r.worker_task_id, r.sequence
      `)
      .all()
      .map((row) => this.mapCoordinatorWorkerReport(row, row));
  }

  unconfirmedCoordinatorReportSends(sessionId: string, taskId: string): string[] {
    return this.database
      .query<{ report_id: string }, [string, string]>(`
        SELECT a.report_id FROM coordinator_report_delivery_attempts a
        JOIN coordinator_worker_reports r ON r.report_id = a.report_id
        JOIN coordinator_worker_tasks t ON t.worker_task_id = r.worker_task_id
        LEFT JOIN coordinator_report_terminal_dispositions d ON d.report_id = r.report_id
        WHERE t.session_id = ? AND t.task_id = ? AND a.state IN ('dispatching', 'indeterminate')
          AND r.delivery_state = 'pending' AND d.report_id IS NULL
      `)
      .all(sessionId, taskId)
      .map(({ report_id }) => `coordinator-report:${report_id}`);
  }

  clearRejectedCoordinatorReportAttempt(reportId: string): void {
    this.database
      .query(
        "DELETE FROM coordinator_report_delivery_attempts WHERE report_id = ? AND state IN ('dispatching', 'indeterminate')",
      )
      .run(reportId);
  }

  claimCoordinatorWorkerReportDelivery(reportId: string): boolean {
    return this.transaction(() => {
      const report = this.coordinatorWorkerReportRow(reportId);
      if (!report) throw new Error(`Unknown coordinator worker report ${reportId}`);
      if (report.delivery_state !== "pending") return false;
      if (this.coordinatorWorkerReportDisposition(reportId)) return false;
      const task = this.coordinatorWorkerTaskRow(report.worker_task_id);
      if (!task) return false;
      this.assertSessionNotFrozenInside(task.session_id);
      return (
        this.database
          .query(`
            INSERT INTO coordinator_report_delivery_attempts (
              report_id, state, parent_event_sequence, updated_at
            ) VALUES (?, 'dispatching', NULL, ?) ON CONFLICT(report_id) DO NOTHING
          `)
          .run(reportId, new Date().toISOString()).changes === 1
      );
    });
  }

  coordinatorWorkerReportDeliveryAttempt(
    reportId: string,
  ): "dispatching" | "indeterminate" | "consumed" | undefined {
    return this.database
      .query<{ state: "dispatching" | "indeterminate" | "consumed" }, [string]>(`
        SELECT state FROM coordinator_report_delivery_attempts WHERE report_id = ?
      `)
      .get(reportId)?.state;
  }

  markCoordinatorWorkerReportDeliveryIndeterminate(reportId: string): void {
    const changed = this.database
      .query(`
        UPDATE coordinator_report_delivery_attempts
        SET state = 'indeterminate', updated_at = ?
        WHERE report_id = ? AND state = 'dispatching'
      `)
      .run(new Date().toISOString(), reportId);
    if (changed.changes !== 1)
      throw new Error(`Coordinator report delivery ${reportId} is not dispatching`);
  }

  fenceCoordinatorWorkerReportDelivery(
    reportId: string,
    reason: "delivery_indeterminate" | "binding_superseded",
  ): void {
    this.transaction(() => this.fenceCoordinatorReportInside(reportId, reason));
  }

  coordinatorWorkerReportDisposition(reportId: string): string | undefined {
    return this.database
      .query<{ reason: string }, [string]>(`
        SELECT reason FROM coordinator_report_terminal_dispositions WHERE report_id = ?
      `)
      .get(reportId)?.reason;
  }

  fenceSupersededCoordinatorReports(): number {
    return this.transaction(() => {
      const tasks = this.database
        .query<{ worker_task_id: string; session_id: string; task_id: string }, []>(`
          SELECT t.worker_task_id, t.session_id, t.task_id
          FROM coordinator_worker_tasks t
          WHERE t.session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)
            AND (t.state = 'active' OR EXISTS (
              SELECT 1 FROM coordinator_worker_reports r
              LEFT JOIN coordinator_report_terminal_dispositions d ON d.report_id = r.report_id
              WHERE r.worker_task_id = t.worker_task_id
                AND r.delivery_state = 'pending' AND d.report_id IS NULL
            )) AND NOT EXISTS (
            SELECT 1 FROM operator_thread_bindings b
            WHERE b.voice_session_id = t.session_id
              AND b.opencode_session_id = t.coordinator_opencode_session_id
              AND b.thread_generation = t.thread_generation
              AND b.context_epoch = t.context_epoch AND b.status = 'active'
          )
        `)
        .all();
      const rows = this.database
        .query<{ report_id: string; worker_task_id: string }, []>(`
          SELECT r.report_id, r.worker_task_id
          FROM coordinator_worker_reports r
          JOIN coordinator_worker_tasks t ON t.worker_task_id = r.worker_task_id
          LEFT JOIN coordinator_report_terminal_dispositions d ON d.report_id = r.report_id
          WHERE r.delivery_state = 'pending' AND d.report_id IS NULL
            AND t.session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)
            AND NOT EXISTS (
              SELECT 1 FROM operator_thread_bindings b
              WHERE b.voice_session_id = t.session_id
                AND b.opencode_session_id = t.coordinator_opencode_session_id
                AND b.thread_generation = t.thread_generation
                AND b.context_epoch = t.context_epoch AND b.status = 'active'
            )
        `)
        .all();
      const now = new Date().toISOString();
      for (const row of rows) {
        this.fenceCoordinatorReportInside(row.report_id, "binding_superseded", now);
      }
      for (const task of tasks) {
        this.database
          .query(`
            UPDATE coordinator_worker_tasks
            SET state = 'completed', updated_at = ?, completed_at = COALESCE(completed_at, ?)
            WHERE worker_task_id = ? AND state = 'active'
          `)
          .run(now, now, task.worker_task_id);
        this.database
          .query(`
            DELETE FROM coordinator_parent_completion_deferrals
            WHERE session_id = ? AND task_id = ?
          `)
          .run(task.session_id, task.task_id);
      }
      return tasks.length;
    });
  }

  hasOutstandingCoordinatorWork(sessionId: string, taskId: string): boolean {
    return this.coordinatorParentBlockerInside(sessionId, taskId) !== undefined;
  }

  deferCoordinatorParentCompletion(input: {
    sessionId: string;
    taskId: string;
    operatorSessionId: string;
    eventId: string;
  }): CoordinatorParentCompletionDeferral {
    return this.transaction(() => {
      const dispatch = this.database
        .query<{ found: number }, [string, string]>(`
          SELECT 1 AS found FROM task_dispatches
          WHERE session_id = ? AND task_id = ? AND state = 'active' LIMIT 1
        `)
        .get(input.sessionId, input.taskId);
      if (dispatch === null) throw new Error("Deferred coordinator completion has no active task");
      const binding = this.operatorBinding(input.sessionId);
      if (!binding || binding.opencodeSessionId !== input.operatorSessionId)
        throw new Error("Deferred coordinator completion has the wrong operator session");
      if (!this.hasOutstandingCoordinatorWork(input.sessionId, input.taskId))
        throw new Error("Deferred coordinator completion has no outstanding coordinator work");
      this.database
        .query(`
          INSERT INTO coordinator_parent_completion_deferrals (
            session_id, task_id, operator_session_id, event_id, deferred_at
          ) VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id, task_id) DO NOTHING
        `)
        .run(
          input.sessionId,
          input.taskId,
          input.operatorSessionId,
          input.eventId,
          new Date().toISOString(),
        );
      return this.coordinatorParentCompletionDeferral(input.sessionId, input.taskId)!;
    });
  }

  coordinatorParentCompletionDeferral(
    sessionId: string,
    taskId: string,
  ): CoordinatorParentCompletionDeferral | undefined {
    const row = this.database
      .query<
        {
          session_id: string;
          task_id: string;
          operator_session_id: string;
          event_id: string;
          deferred_at: string;
        },
        [string, string]
      >(`
        SELECT * FROM coordinator_parent_completion_deferrals
        WHERE session_id = ? AND task_id = ?
      `)
      .get(sessionId, taskId);
    return row
      ? {
          sessionId: row.session_id,
          taskId: row.task_id,
          operatorSessionId: row.operator_session_id,
          eventId: row.event_id,
          deferredAt: row.deferred_at,
        }
      : undefined;
  }

  /**
   * Materializes one bounded candidate from the authoritative parent TaskCompleted event after
   * the originating provider call has expired. Coordinator child reports are not session events
   * and cannot enter this seam directly. `reason` is why the work has no result. Only the runtime
   * knows whether a later call may hear that, so it is never taken from the event here.
   */
  createLateOutcomeCandidate(
    input: unknown,
    reason?: string,
    parts?: string,
  ): LateOutcomeCandidateCreateResult {
    const request = lateOutcomeCandidateCreateSchema.parse(input);
    return this.transaction(() => {
      this.assertSessionNotFrozenInside(request.voiceSessionId);
      const existingById = this.lateOutcomeCandidateRow(request.candidateId);
      if (existingById) {
        const existing = this.mapLateOutcomeCandidate(existingById);
        const same =
          existing.voiceSessionId === request.voiceSessionId &&
          existing.delegationId === request.delegationId &&
          existing.taskId === request.taskId &&
          existing.terminalEventSequence === request.terminalEventSequence &&
          existing.expectedThreadGeneration === request.expectedThreadGeneration &&
          existing.expectedContextEpoch === request.expectedContextEpoch &&
          existing.outcomeKind === request.outcomeKind;
        if (!same) throw new Error(`candidate_id_reuse: ${request.candidateId}`);
        return { duplicate: true, candidate: existing };
      }
      const existingTuple = this.database
        .query<{ candidate_id: string }, [string, string, string, number]>(`
          SELECT candidate_id FROM late_outcome_candidates
          WHERE session_id = ? AND delegation_id = ? AND task_id = ?
            AND terminal_event_sequence = ?
        `)
        .get(
          request.voiceSessionId,
          request.delegationId,
          request.taskId,
          request.terminalEventSequence,
        );
      if (existingTuple)
        throw new Error(`Late outcome already materialized as ${existingTuple.candidate_id}`);

      this.session(request.voiceSessionId);
      const binding = this.operatorGeneration(request.voiceSessionId);
      if (!binding) throw new Error("Late outcome session has no active operator binding");
      if (
        binding.threadGeneration !== request.expectedThreadGeneration ||
        binding.contextEpoch !== request.expectedContextEpoch
      )
        throw new Error(
          `Stale late outcome generation ${request.expectedThreadGeneration}/${request.expectedContextEpoch}`,
        );
      const delegation = this.database
        .query<DelegationRow, [string, string, string]>(`
          SELECT * FROM delegations
          WHERE delegation_id = ? AND session_id = ? AND task_id = ?
        `)
        .get(request.delegationId, request.voiceSessionId, request.taskId);
      if (!delegation) throw new Error("Late outcome delegation identity mismatch");
      if (
        delegation.callback_state !== "eligible" ||
        delegation.terminal_event_sequence !== request.terminalEventSequence
      )
        throw new Error("Late outcome requires an eligible expired-call terminal callback");
      const event = this.eventAt(request.voiceSessionId, request.terminalEventSequence);
      if (
        !isTaskEnd(event) ||
        event.source !== "operator" ||
        event.ingestionPolicy !== "eligible" ||
        event.taskId !== request.taskId ||
        event.commandId !== delegation.command_id
      )
        throw new Error("Late outcome source is not the normalized parent terminal event");
      const information = lateOutcomeInformation(event, reason, parts);
      if (!information) throw new Error("Late outcome parent completion has no user-safe summary");
      const informationUtf8Bytes = utf8Bytes(information);

      const now = new Date().toISOString();
      const candidate = lateOutcomeCandidateSchema.parse({
        policyVersion: LATE_OUTCOME_POLICY_VERSION,
        candidateId: request.candidateId,
        voiceSessionId: request.voiceSessionId,
        delegationId: request.delegationId,
        taskId: request.taskId,
        terminalEventSequence: request.terminalEventSequence,
        originEventSequence:
          request.originEventSequence ?? Math.max(1, request.terminalEventSequence - 1),
        expectedThreadGeneration: request.expectedThreadGeneration,
        expectedContextEpoch: request.expectedContextEpoch,
        outcomeKind: request.outcomeKind,
        terminalKind: event.type,
        information,
        informationUtf8Bytes,
        state: "hidden",
        createdAt: now,
        updatedAt: now,
      });
      this.database
        .query(`
          INSERT INTO late_outcome_candidates (
            candidate_id, session_id, delegation_id, task_id, terminal_event_sequence,
            origin_event_sequence,
            policy_version, thread_generation, context_epoch, outcome_kind, terminal_kind, information,
            information_utf8_bytes, state, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'hidden', ?, ?)
        `)
        .run(
          candidate.candidateId,
          candidate.voiceSessionId,
          candidate.delegationId,
          candidate.taskId,
          candidate.terminalEventSequence,
          candidate.originEventSequence,
          candidate.policyVersion,
          candidate.expectedThreadGeneration,
          candidate.expectedContextEpoch,
          candidate.outcomeKind,
          candidate.terminalKind,
          candidate.information,
          candidate.informationUtf8Bytes,
          candidate.createdAt,
          candidate.updatedAt,
        );
      return { duplicate: false, candidate };
    });
  }

  hiddenLateOutcomeReentries(sessionId: string) {
    type Reentry = Pick<
      LateOutcomeCandidate,
      | "candidateId"
      | "delegationId"
      | "taskId"
      | "terminalEventSequence"
      | "expectedThreadGeneration"
      | "expectedContextEpoch"
    > & { providerSessionId: string; recoveringCommandId: string };
    return this.database
      .query<Reentry, [string]>(`
      SELECT c.candidate_id AS candidateId, c.delegation_id AS delegationId, c.task_id AS taskId,
             c.terminal_event_sequence AS terminalEventSequence, c.thread_generation AS expectedThreadGeneration,
             c.context_epoch AS expectedContextEpoch, d.provider_session_id AS providerSessionId,
             d.command_id AS recoveringCommandId
      FROM late_outcome_candidates c
      JOIN delegations d ON d.delegation_id = c.delegation_id AND d.session_id = c.session_id
      JOIN operator_thread_bindings b ON b.voice_session_id = c.session_id AND b.status = 'active'
         AND b.thread_generation = c.thread_generation AND b.context_epoch = c.context_epoch
      WHERE c.session_id = ? AND c.state = 'hidden'
      ORDER BY c.terminal_event_sequence
    `)
      .all(sessionId);
  }

  /** The daemon itself has told a call of this outcome. */
  presentedLateOutcome(candidateId: string): void {
    this.transaction(() => {
      if (this.claimLateOutcomeInside(candidateId, "presented"))
        this.recordLateOutcomeDecisionInside("eligible");
    });
  }

  /** Whether later calls are given only that this has no result, and not why. */
  wasToldWithoutReason(end: EventEnvelope): boolean {
    if (!isTaskEnd(end) || end.type === "TaskCompleted") return false;
    const information = this.database
      .query<{ information: string }, [string, number]>(`
        SELECT information FROM late_outcome_candidates
        WHERE session_id = ? AND terminal_event_sequence = ?
      `)
      .get(end.sessionId, end.sequence)?.information;
    return (
      information === lateOutcomeInformation(end) ||
      information?.startsWith(`${lateOutcome(end)}\n\n${PARTS_BEFORE}`) === true
    );
  }

  lateOutcomeCandidate(candidateId: string): LateOutcomeCandidate | null {
    const row = this.lateOutcomeCandidateRow(candidateId);
    return row ? this.mapLateOutcomeCandidate(row) : null;
  }

  claimLateOutcomePresentation(input: unknown): LateOutcomeDecision {
    const request = lateOutcomePresentationRequestSchema.parse(input);
    return this.transaction(() => {
      this.assertSessionNotFrozenInside(request.currentVoiceSessionId);
      const candidate = this.assertLateOutcomeIdentity(request);
      if (candidate.state !== "hidden") return this.hideLateOutcomeInside("already_presented");
      if (request.currentVoiceSessionId !== candidate.voiceSessionId)
        return this.hideLateOutcomeInside("session_mismatch");
      const session = this.session(request.currentVoiceSessionId);
      if (session.connection_epoch !== request.connectionEpoch)
        throw new Error(
          `Stale connection epoch ${request.connectionEpoch}; current epoch is ${session.connection_epoch}`,
        );
      const binding = this.operatorGeneration(request.currentVoiceSessionId);
      if (!binding) throw new Error("Late outcome current session has no active operator binding");
      if (
        binding.threadGeneration !== request.expectedCurrentThreadGeneration ||
        binding.contextEpoch !== request.expectedCurrentContextEpoch
      )
        throw new Error(
          `Stale current context ${request.expectedCurrentThreadGeneration}/${request.expectedCurrentContextEpoch}`,
        );
      if (
        candidate.expectedThreadGeneration !== binding.threadGeneration ||
        candidate.expectedContextEpoch !== binding.contextEpoch
      )
        return this.hideLateOutcomeInside("context_epoch_mismatch");
      if (
        !request.causalDelegationIds.includes(candidate.delegationId) ||
        !request.causalTaskIds.includes(candidate.taskId)
      )
        return this.hideLateOutcomeInside("unlinked");
      if (request.relevance !== "direct") return this.hideLateOutcomeInside("relevance_not_direct");
      const claimed = this.claimLateOutcomeInside(candidate.candidateId, "presented");
      if (!claimed) return this.hideLateOutcomeInside("already_presented");
      this.recordLateOutcomeDecisionInside("eligible");
      return {
        action: "present",
        reason: "eligible",
        materialization: this.lateOutcomeMaterialization(claimed),
      };
    });
  }

  claimLateOutcomeExplicitRetrieval(input: unknown): LateOutcomeDecision {
    const request = lateOutcomeExplicitRetrievalRequestSchema.parse(input);
    return this.transaction(() => {
      const candidate = this.assertLateOutcomeIdentity(request);
      this.assertSessionNotFrozenInside(candidate.voiceSessionId);
      if (candidate.state !== "hidden") return this.hideLateOutcomeInside("already_presented");
      const claimed = this.claimLateOutcomeInside(candidate.candidateId, "explicitly_retrieved");
      if (!claimed) return this.hideLateOutcomeInside("already_presented");
      this.recordLateOutcomeDecisionInside("explicitly_retrieved");
      return {
        action: "retrieve",
        reason: "explicitly_retrieved",
        materialization: this.lateOutcomeMaterialization(claimed),
      };
    });
  }

  claimLatestLateOutcomeRecovery(
    input: unknown,
  ): { duplicate: boolean; delivery: ClientDelivery } | null {
    const request = lateOutcomeRecoveryRequestSchema.parse(input);
    return this.transaction(() => {
      const binding = this.assertClientDeliveryFence(request);
      const deliveryId = `late-outcome-recovery:${request.requestId}`;
      const existing = this.database
        .query<ClientDeliveryRow, [string]>("SELECT * FROM client_deliveries WHERE delivery_id = ?")
        .get(deliveryId);
      if (existing) {
        const delivery = this.mapClientDelivery(existing);
        if (
          delivery.voiceSessionId !== request.voiceSessionId ||
          delivery.recipientId !== request.recipientId ||
          delivery.owner !== request.owner ||
          delivery.connectionEpoch !== request.connectionEpoch ||
          delivery.threadGeneration !== binding.threadGeneration ||
          delivery.contextEpoch !== binding.contextEpoch ||
          delivery.payload.kind !== "late_outcome"
        )
          throw new Error(`Late outcome recovery request ID ${request.requestId} was reused`);
        return { duplicate: true, delivery };
      }
      const row = this.database
        .query<LateOutcomeCandidateRow, [string, number, number]>(`
          SELECT * FROM late_outcome_candidates
          WHERE session_id = ? AND thread_generation = ? AND context_epoch = ?
            AND state = 'hidden'
          ORDER BY terminal_event_sequence DESC
          LIMIT 1
        `)
        .get(request.voiceSessionId, binding.threadGeneration, binding.contextEpoch);
      if (!row) return null;
      const claimed = this.claimLateOutcomeInside(row.candidate_id, "explicitly_retrieved");
      if (!claimed) return null;
      this.recordLateOutcomeDecisionInside("explicitly_retrieved");
      return this.enqueueClientDeliveryInside(
        {
          deliveryId,
          voiceSessionId: request.voiceSessionId,
          recipientId: request.recipientId,
          owner: request.owner,
          connectionEpoch: request.connectionEpoch,
          expectedThreadGeneration: request.expectedThreadGeneration,
          expectedContextEpoch: request.expectedContextEpoch,
          payload: { kind: "late_outcome", outcome: this.lateOutcomeMaterialization(claimed) },
        },
        claimed.candidateId,
      );
    });
  }

  /** With `rest` it gives that, and the candidate keeps all of it. */
  claimLatestLateOutcomeReentry(
    input: unknown,
    recoveringCommandId?: string,
    rest?: string,
  ): { duplicate: boolean; delivery: ClientDelivery } | null {
    const request = lateOutcomeReentryRequestSchema.parse(input);
    return this.transaction(() => {
      const binding = this.assertClientDeliveryFence(request);
      const deliveryId = `late-outcome-reentry:${request.candidateId}`;
      const existing = this.database
        .query<ClientDeliveryRow, [string]>("SELECT * FROM client_deliveries WHERE delivery_id = ?")
        .get(deliveryId);
      if (existing) {
        // What was handed out before a Reset is not told after it.
        if (
          existing.thread_generation !== binding.threadGeneration ||
          existing.context_epoch !== binding.contextEpoch
        )
          return null;
        return { duplicate: true, delivery: this.mapClientDelivery(existing) };
      }
      const row = this.database
        .query<LateOutcomeCandidateRow, [string]>(`
        SELECT * FROM late_outcome_candidates WHERE candidate_id = ? AND state = 'hidden'
      `)
        .get(request.candidateId);
      if (!row) return null;
      if (
        row.session_id !== request.voiceSessionId ||
        row.delegation_id !== request.delegationId ||
        row.task_id !== request.taskId ||
        row.terminal_event_sequence !== request.terminalEventSequence ||
        row.thread_generation !== binding.threadGeneration ||
        row.context_epoch !== binding.contextEpoch
      )
        return null;
      const superseded = this.database
        .query<{ found: number }, [string, number, number, string | null]>(`
          SELECT 1 AS found FROM session_events e
          WHERE e.session_id = ? AND e.sequence > ?
            AND e.event_type IN ('UserTurnFinal', 'AssistantTurnFinal')
            -- Ephemeral Analysis Mode announcements and introspection never supersede normal work.
            AND COALESCE(json_extract(e.envelope_json, '$.payload.analysis'), 0) != 1
            -- During same-call media recovery, the operator's reply belongs to the result.
            AND NOT (
              e.sequence < ? AND e.event_type = 'AssistantTurnFinal'
              AND json_extract(e.envelope_json, '$.source') = 'operator'
              AND e.command_id IS NOT NULL AND e.command_id IS ?
            )
          LIMIT 1
        `)
        .get(
          request.voiceSessionId,
          row.origin_event_sequence ?? Math.max(1, row.terminal_event_sequence - 1),
          row.terminal_event_sequence,
          recoveringCommandId ?? null,
        );
      if (superseded) return null;
      const claimed = this.claimLateOutcomeInside(row.candidate_id, "presented");
      if (!claimed) return null;
      this.recordLateOutcomeDecisionInside("eligible");
      return this.enqueueClientDeliveryInside(
        {
          deliveryId,
          voiceSessionId: request.voiceSessionId,
          recipientId: request.recipientId,
          owner: request.owner,
          connectionEpoch: request.connectionEpoch,
          expectedThreadGeneration: request.expectedThreadGeneration,
          expectedContextEpoch: request.expectedContextEpoch,
          payload: {
            kind: "late_outcome",
            outcome: {
              ...this.lateOutcomeMaterialization(claimed),
              ...(rest &&
                utf8Bytes(rest) <= LATE_OUTCOME_LIMITS.maxInformationUtf8Bytes && {
                  information: rest,
                }),
              presentation: "automatic_reentry",
            },
          },
        },
        claimed.candidateId,
      );
    });
  }

  lateOutcomeDecisionTelemetry(): LateOutcomeDecisionTelemetry {
    const reasons = Object.fromEntries(
      LATE_OUTCOME_DECISION_REASONS.map((reason) => [reason, 0]),
    ) as Record<LateOutcomeDecisionReason, number>;
    const rows = this.database
      .query<{ reason: LateOutcomeDecisionReason; decision_count: number }, []>(`
        SELECT reason, decision_count FROM late_outcome_decision_counts
      `)
      .all();
    for (const row of rows) reasons[row.reason] = row.decision_count;
    return {
      policyVersion: LATE_OUTCOME_POLICY_VERSION,
      total: Object.values(reasons).reduce((total, count) => total + count, 0),
      reasons,
    };
  }

  /**
   * Atomically accepts one additional prompt for an already-running delegation. What the owner typed
   * and what corrects an answer is also kept for one that has not begun, or not gone on, and which
   * gets it with its next prompt.
   * This deliberately does not create a command receipt, task dispatch, event,
   * or delegation: the existing task remains the sole lifecycle owner.
   */
  commitDelegationSteer(input: DelegationSteerInput): DelegationSteerCommit {
    if (!input.steerId || !input.sessionId || !input.delegationId || !input.taskId)
      throw new Error("Steering identity is required");
    if (!input.providerSessionId || !input.providerCallId)
      throw new Error("Steering provider correlation is required");
    if (!input.instruction.trim()) throw new Error("Steering instruction is required");

    return this.transaction(() => {
      const existing = this.delegationSteer(input.steerId);
      if (existing) {
        const same =
          existing.sessionId === input.sessionId &&
          existing.delegationId === input.delegationId &&
          existing.taskId === input.taskId &&
          existing.providerSessionId === input.providerSessionId &&
          existing.providerCallId === input.providerCallId &&
          existing.connectionEpoch === input.connectionEpoch &&
          existing.instruction === input.instruction;
        if (!same) throw new Error(`steer_id_reuse: ${input.steerId}`);
        return { duplicate: true, steer: existing };
      }

      this.assertSessionNotFrozenInside(input.sessionId);
      const session = this.session(input.sessionId);
      // These came with a request or a call of their own, whose connection was checked.
      const isFromBeside = isTypedAddition(input) || isCorrection(input);
      if (!isFromBeside && session.connection_epoch !== input.connectionEpoch)
        throw new Error(
          `Stale connection epoch ${input.connectionEpoch}; current epoch is ${session.connection_epoch}`,
        );
      const delegation = this.database
        .query<DelegationRow, [string, string, string, string]>(`
          SELECT * FROM delegations
          WHERE delegation_id = ? AND session_id = ? AND task_id = ?
            AND provider_session_id = ?
        `)
        .get(input.delegationId, input.sessionId, input.taskId, input.providerSessionId);
      if (!delegation) throw new Error("Steering delegation identity mismatch");
      if (delegation.provider_call_id === input.providerCallId)
        throw new Error("Steering provider call must differ from the delegation call");
      if (delegation.callback_state !== "waiting_terminal")
        throw new Error(`Delegation ${input.delegationId} is terminal`);
      const task = this.database
        .query<{ state: TaskDispatchState; connection_epoch: number }, [string, string]>(`
          SELECT state, connection_epoch FROM task_dispatches WHERE session_id = ? AND task_id = ?
        `)
        .get(input.sessionId, input.taskId);
      if (!task || task.connection_epoch !== input.connectionEpoch)
        throw new Error("Steering task identity mismatch");
      const mayWait =
        isBeforeStart(task.state) &&
        (isFromBeside || tasksOnCards(this.database, input.sessionId).includes(input.taskId));
      if (task.state !== "active" && !mayWait)
        throw new Error(`Task ${input.taskId} is not active`);

      const now = new Date().toISOString();
      try {
        this.database
          .query(`
            INSERT INTO delegation_steers (
              steer_id, session_id, delegation_id, task_id, provider_session_id,
              provider_call_id, connection_epoch, instruction, after_hidden_question, state,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
          `)
          .run(
            input.steerId,
            input.sessionId,
            input.delegationId,
            input.taskId,
            input.providerSessionId,
            input.providerCallId,
            input.connectionEpoch,
            input.instruction,
            input.afterHiddenQuestion ? 1 : 0,
            now,
            now,
          );
      } catch (error) {
        if (String(error).includes("UNIQUE constraint failed: delegation_steers.session_id"))
          throw new Error("Duplicate steering provider call", { cause: error });
        throw error;
      }
      return { duplicate: false, steer: this.delegationSteer(input.steerId)! };
    });
  }

  recoverDelegationSteers(): DurableDelegationSteer[] {
    return this.transaction(() => {
      this.database
        .query(
          `UPDATE delegation_steers SET state = 'indeterminate', updated_at = ?
           WHERE state = 'dispatching' AND session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)`,
        )
        .run(new Date().toISOString());
      this.settleOpenSteersInside();
      return this.delegationSteers();
    });
  }

  /** Nothing comes of an open addition once its task has ended, so it may not block a Reset. */
  private settleOpenSteersInside(): void {
    const now = new Date().toISOString();
    this.database
      .query(`
        UPDATE delegation_steers SET state = 'failed', updated_at = ?, completed_at = ?
        WHERE state IN ('pending','indeterminate')
          AND session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)
          AND NOT EXISTS (
            SELECT 1 FROM task_dispatches t
            WHERE t.session_id = delegation_steers.session_id
              AND t.task_id = delegation_steers.task_id
              AND t.state IN ('queued','pending','dispatching','active','indeterminate')
          )
      `)
      .run(now, now);
  }

  /**
   * Takes what was typed for a request before it began, to go with its first prompt. From here on it
   * shares the fate of that prompt.
   */
  giveHeldAdditions(commandId: string): DurableDelegationSteer[] {
    return this.database
      .query<DelegationSteerRow & { rowid: number }, [string, string]>(`
        UPDATE delegation_steers SET state = 'dispatching', updated_at = ?
        WHERE state = 'pending' AND EXISTS (
          SELECT 1 FROM task_dispatches t
          WHERE t.command_id = ? AND t.state = 'dispatching'
            AND t.session_id = delegation_steers.session_id
            AND t.task_id = delegation_steers.task_id
        ) RETURNING *, rowid
      `)
      .all(new Date().toISOString(), commandId)
      .toSorted((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.rowid - b.rowid)
      .map((row) => this.mapDelegationSteer(row));
  }

  /** What a request was given with its first prompt went where that prompt did. */
  private settleGivenInside(
    sessionId: string,
    taskId: string,
    state: Extract<DelegationSteerState, "completed" | "failed" | "indeterminate">,
  ): void {
    const now = new Date().toISOString();
    this.database
      .query(`
        UPDATE delegation_steers SET state = ?, updated_at = ?, completed_at = ?
        WHERE session_id = ? AND task_id = ? AND state = 'dispatching'
      `)
      .run(state, now, state === "completed" || state === "failed" ? now : null, sessionId, taskId);
  }

  /**
   * Work on another device keeps no copy of what was typed in a session that is Reset, withheld or
   * deleted. What it has not been given yet, it never gets.
   */
  private forgetPassedOn(sessionId: string): void {
    if (!tableExists(this.database, "delegation_steers")) return;
    const now = new Date().toISOString();
    this.database
      .query(`
        UPDATE delegation_steers
        SET instruction = '', updated_at = ?2,
          completed_at = CASE state WHEN 'pending' THEN ?2 ELSE completed_at END,
          state = CASE state WHEN 'pending' THEN 'failed' ELSE state END
        WHERE session_id <> ?1 AND provider_call_id IN (
          SELECT 'typed:' || t.command_id || ':' || delegation_steers.task_id
          FROM task_dispatches t WHERE t.session_id = ?1
        )
      `)
      .run(sessionId, now);
  }

  claimDelegationSteer(steerId: string): DurableDelegationSteer | null {
    return this.transaction(() => {
      const row = this.database
        .query<DelegationSteerRow, [string, string]>(`
          UPDATE delegation_steers SET state = 'dispatching', updated_at = ?
          WHERE steer_id = ? AND state = 'pending'
            AND session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)
            AND EXISTS (
              SELECT 1 FROM task_dispatches t
              JOIN delegations d ON d.session_id = t.session_id AND d.task_id = t.task_id
              WHERE t.session_id = delegation_steers.session_id
                AND t.task_id = delegation_steers.task_id
                AND t.state = 'active'
                AND d.delegation_id = delegation_steers.delegation_id
                AND d.callback_state = 'waiting_terminal'
            ) RETURNING *
        `)
        .get(new Date().toISOString(), steerId);
      return row ? this.mapDelegationSteer(row) : null;
    });
  }

  transitionDelegationSteer(
    steerId: string,
    expected: DelegationSteerState,
    state: Exclude<DelegationSteerState, "pending" | "dispatching">,
    lastError?: string,
  ): DurableDelegationSteer {
    return this.transaction(() => {
      const current = this.delegationSteer(steerId);
      if (!current) throw new Error(`Unknown delegation steer ${steerId}`);
      if (current.state !== expected)
        throw new Error(`Delegation steer ${steerId} is ${current.state}; expected ${expected}`);
      const now = new Date().toISOString();
      this.database
        .query(`
          UPDATE delegation_steers SET state = ?, last_error = ?, updated_at = ?, completed_at = ?
          WHERE steer_id = ?
        `)
        .run(
          state,
          lastError ?? null,
          now,
          state === "completed" || state === "failed" ? now : null,
          steerId,
        );
      return this.delegationSteer(steerId)!;
    });
  }

  delegationSteerForProviderCall(
    sessionId: string,
    providerSessionId: string,
    providerCallId: string,
  ): DurableDelegationSteer | null {
    const row = this.database
      .query<DelegationSteerRow, [string, string, string]>(`
        SELECT * FROM delegation_steers
        WHERE session_id = ? AND provider_session_id = ? AND provider_call_id = ?
      `)
      .get(sessionId, providerSessionId, providerCallId);
    return row ? this.mapDelegationSteer(row) : null;
  }

  private transitionDelegationCallback(
    delegationId: string,
    sessionId: string,
    providerSessionId: string,
    providerCallId: string,
    state: "sent" | "indeterminate" | "eligible",
  ): DurableDelegation | null {
    return this.transaction(() => {
      const row = this.database
        .query<DelegationRow, [string, string, string, string, string, string]>(`
        UPDATE delegations SET callback_state = ?, updated_at = ?
        WHERE delegation_id = ? AND session_id = ? AND provider_session_id = ? AND provider_call_id = ?
          AND callback_state = 'sending' RETURNING *
      `)
        .get(
          state,
          new Date().toISOString(),
          delegationId,
          sessionId,
          providerSessionId,
          providerCallId,
        );
      return row ? this.mapDelegation(row) : null;
    });
  }

  private lateOutcomeCandidateRow(candidateId: string): LateOutcomeCandidateRow | null {
    return this.database
      .query<LateOutcomeCandidateRow, [string]>(`
        SELECT * FROM late_outcome_candidates WHERE candidate_id = ?
      `)
      .get(candidateId);
  }

  private assertLateOutcomeIdentity(
    input: LateOutcomeExplicitRetrievalRequest | LateOutcomePresentationRequest,
  ): LateOutcomeCandidate {
    const row = this.lateOutcomeCandidateRow(input.candidateId);
    if (!row) throw new Error(`Unknown late outcome candidate ${input.candidateId}`);
    const candidate = this.mapLateOutcomeCandidate(row);
    if (
      candidate.voiceSessionId !== input.voiceSessionId ||
      candidate.delegationId !== input.delegationId ||
      candidate.taskId !== input.taskId ||
      candidate.terminalEventSequence !== input.terminalEventSequence ||
      candidate.expectedThreadGeneration !== input.expectedThreadGeneration ||
      candidate.expectedContextEpoch !== input.expectedContextEpoch
    )
      throw new Error("Late outcome candidate identity mismatch");
    return candidate;
  }

  private claimLateOutcomeInside(
    candidateId: string,
    state: "presented" | "explicitly_retrieved",
  ): LateOutcomeCandidate | null {
    const now = new Date().toISOString();
    const row = this.database
      .query<LateOutcomeCandidateRow, [string, string, string, string]>(`
        UPDATE late_outcome_candidates
        SET state = ?, updated_at = ?, claimed_at = ?
        WHERE candidate_id = ? AND state = 'hidden' RETURNING *
      `)
      .get(state, now, now, candidateId);
    return row ? this.mapLateOutcomeCandidate(row) : null;
  }

  private lateOutcomeMaterialization(candidate: LateOutcomeCandidate): LateOutcomeMaterialization {
    return lateOutcomeMaterializationSchema.parse({
      policyVersion: LATE_OUTCOME_POLICY_VERSION,
      information: candidate.information,
    });
  }

  private hideLateOutcomeInside(
    reason: Exclude<LateOutcomeDecisionReason, "eligible" | "explicitly_retrieved">,
  ): LateOutcomeDecision {
    this.recordLateOutcomeDecisionInside(reason);
    return { action: "hide", reason };
  }

  private recordLateOutcomeDecisionInside(reason: LateOutcomeDecisionReason): void {
    this.database
      .query(`
        INSERT INTO late_outcome_decision_counts (reason, decision_count) VALUES (?, 1)
        ON CONFLICT(reason) DO UPDATE SET decision_count = decision_count + 1
      `)
      .run(reason);
  }

  private mapLateOutcomeCandidate(row: LateOutcomeCandidateRow): LateOutcomeCandidate {
    return lateOutcomeCandidateSchema.parse({
      policyVersion: row.policy_version,
      candidateId: row.candidate_id,
      voiceSessionId: row.session_id,
      delegationId: row.delegation_id,
      taskId: row.task_id,
      terminalEventSequence: row.terminal_event_sequence,
      originEventSequence:
        row.origin_event_sequence ?? Math.max(1, row.terminal_event_sequence - 1),
      expectedThreadGeneration: row.thread_generation,
      expectedContextEpoch: row.context_epoch,
      outcomeKind: row.outcome_kind,
      terminalKind: row.terminal_kind,
      information: row.information,
      informationUtf8Bytes: row.information_utf8_bytes,
      state: row.state,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.claimed_at ? { claimedAt: row.claimed_at } : {}),
    });
  }

  private coordinatorWorkerIdentity(input: WorkerReportSubmission): CoordinatorWorkerTaskIssue {
    return coordinatorWorkerTaskIssueSchema.parse({
      voiceSessionId: input.voiceSessionId,
      delegationId: input.delegationId,
      taskId: input.taskId,
      coordinatorOpenCodeSessionId: input.coordinatorOpenCodeSessionId,
      expectedThreadGeneration: input.expectedThreadGeneration,
      expectedContextEpoch: input.expectedContextEpoch,
      workerTaskId: input.workerTaskId,
      workerPrincipalId: input.workerPrincipalId,
    });
  }

  private assertCoordinatorWorkerIdentity(input: CoordinatorWorkerTaskIssue): OperatorBinding {
    this.session(input.voiceSessionId);
    const binding = this.operatorBinding(input.voiceSessionId);
    if (!binding) throw new Error(`Session ${input.voiceSessionId} has no active OpenCode binding`);
    if (
      binding.opencodeSessionId !== input.coordinatorOpenCodeSessionId ||
      binding.threadGeneration !== input.expectedThreadGeneration ||
      binding.contextEpoch !== input.expectedContextEpoch
    )
      throw new Error("Coordinator worker binding identity mismatch");
    return binding;
  }

  private coordinatorWorkerTaskMatches(
    row: CoordinatorWorkerTaskRow,
    input: CoordinatorWorkerTaskIssue | CoordinatorWorkerReportConsume,
  ): boolean {
    return (
      row.worker_task_id === input.workerTaskId &&
      row.session_id === input.voiceSessionId &&
      row.delegation_id === input.delegationId &&
      row.task_id === input.taskId &&
      row.coordinator_opencode_session_id === input.coordinatorOpenCodeSessionId &&
      row.thread_generation === input.expectedThreadGeneration &&
      row.context_epoch === input.expectedContextEpoch &&
      row.worker_principal_id === input.workerPrincipalId
    );
  }

  private coordinatorWorkerTaskRow(workerTaskId: string): CoordinatorWorkerTaskRow | null {
    return this.database
      .query<CoordinatorWorkerTaskRow, [string]>(`
        SELECT * FROM coordinator_worker_tasks WHERE worker_task_id = ?
      `)
      .get(workerTaskId);
  }

  private coordinatorWorkerReportRow(reportId: string): CoordinatorWorkerReportRow | null {
    return this.database
      .query<CoordinatorWorkerReportRow, [string]>(`
        SELECT * FROM coordinator_worker_reports WHERE report_id = ?
      `)
      .get(reportId);
  }

  private assertCoordinatorParentReadyToTerminateInside(sessionId: string, taskId: string): void {
    const blocker = this.coordinatorParentBlockerInside(sessionId, taskId);
    if (blocker) throw new Error(blocker);
  }

  private fenceCoordinatorReportInside(
    reportId: string,
    reason: "parent_terminal" | "binding_superseded" | "delivery_indeterminate" | "coalesced",
    fencedAt = new Date().toISOString(),
  ): void {
    this.database
      .query(`
        INSERT INTO coordinator_report_terminal_dispositions (report_id, reason, fenced_at)
        VALUES (?, ?, ?) ON CONFLICT(report_id) DO NOTHING
      `)
      .run(reportId, reason, fencedAt);
  }

  private terminateCoordinatorWorkInside(sessionId: string, taskId: string): void {
    const now = new Date().toISOString();
    const reports = this.database
      .query<{ report_id: string }, [string, string]>(`
        SELECT r.report_id
        FROM coordinator_worker_reports r
        JOIN coordinator_worker_tasks t ON t.worker_task_id = r.worker_task_id
        LEFT JOIN coordinator_report_terminal_dispositions d ON d.report_id = r.report_id
        WHERE t.session_id = ? AND t.task_id = ?
          AND r.delivery_state = 'pending' AND d.report_id IS NULL
      `)
      .all(sessionId, taskId);
    for (const report of reports)
      this.fenceCoordinatorReportInside(report.report_id, "parent_terminal", now);
    this.database
      .query(`
        UPDATE coordinator_worker_tasks
        SET state = 'completed', updated_at = ?, completed_at = COALESCE(completed_at, ?)
        WHERE session_id = ? AND task_id = ? AND state = 'active'
      `)
      .run(now, now, sessionId, taskId);
  }

  private coordinatorParentBlockerInside(sessionId: string, taskId: string): string | undefined {
    const activeChild = this.database
      .query<{ found: number }, [string, string]>(`
        SELECT 1 AS found FROM coordinator_worker_tasks
        WHERE session_id = ? AND task_id = ? AND state = 'active' LIMIT 1
      `)
      .get(sessionId, taskId);
    if (activeChild !== null)
      return "Parent task cannot terminate with outstanding coordinator child work";
    const pendingReport = this.database
      .query<{ found: number }, [string, string]>(`
        SELECT 1 AS found
        FROM coordinator_worker_reports r
        JOIN coordinator_worker_tasks t ON t.worker_task_id = r.worker_task_id
        LEFT JOIN coordinator_report_terminal_dispositions d ON d.report_id = r.report_id
        WHERE t.session_id = ? AND t.task_id = ? AND r.delivery_state = 'pending'
          AND d.report_id IS NULL
        LIMIT 1
      `)
      .get(sessionId, taskId);
    if (pendingReport !== null)
      return "Parent task cannot terminate before coordinator report consumption";
    const unsynthesizedCompletion = this.database
      .query<{ found: number }, [string, string]>(`
        SELECT 1 AS found
        FROM coordinator_worker_reports r
        JOIN coordinator_worker_tasks t ON t.worker_task_id = r.worker_task_id
        JOIN coordinator_report_delivery_attempts a ON a.report_id = r.report_id
        WHERE t.session_id = ? AND t.task_id = ?
          AND r.kind = 'completed' AND r.delivery_state = 'consumed'
          AND a.parent_event_sequence IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM session_events e
            WHERE e.session_id = t.session_id
              AND e.event_type = 'AssistantTurnFinal'
              AND e.sequence > a.parent_event_sequence
          )
        LIMIT 1
      `)
      .get(sessionId, taskId);
    if (unsynthesizedCompletion !== null)
      return "Parent task cannot terminate before coordinator synthesis";
    return undefined;
  }

  private mapCoordinatorWorkerTask(row: CoordinatorWorkerTaskRow): DurableCoordinatorWorkerTask {
    return {
      voiceSessionId: row.session_id,
      delegationId: row.delegation_id,
      taskId: row.task_id,
      coordinatorOpenCodeSessionId: row.coordinator_opencode_session_id,
      expectedThreadGeneration: row.thread_generation,
      expectedContextEpoch: row.context_epoch,
      workerTaskId: row.worker_task_id,
      workerPrincipalId: row.worker_principal_id,
      state: row.state,
      highestReportSequence: row.highest_report_sequence,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.completed_at ? { completedAt: row.completed_at } : {}),
    };
  }

  private mapCoordinatorWorkerReport(
    row: CoordinatorWorkerReportRow,
    task: CoordinatorWorkerTaskRow,
  ): CoordinatorWorkerReport {
    return coordinatorWorkerReportSchema.parse({
      policyVersion: row.policy_version,
      voiceSessionId: task.session_id,
      delegationId: task.delegation_id,
      taskId: task.task_id,
      coordinatorOpenCodeSessionId: task.coordinator_opencode_session_id,
      expectedThreadGeneration: task.thread_generation,
      expectedContextEpoch: task.context_epoch,
      workerTaskId: task.worker_task_id,
      workerPrincipalId: task.worker_principal_id,
      reportId: row.report_id,
      sequence: row.sequence,
      kind: row.kind,
      summary: row.summary,
      provenance: JSON.parse(row.provenance_json),
      metrics: JSON.parse(row.metrics_json),
      deliveryState: row.delivery_state,
      acceptedAt: row.accepted_at,
      ...(row.consumed_at ? { consumedAt: row.consumed_at } : {}),
    });
  }

  private mapDelegation(row: DelegationRow): DurableDelegation {
    return {
      delegationId: row.delegation_id,
      sessionId: row.session_id,
      taskId: row.task_id,
      commandId: row.command_id,
      providerSessionId: row.provider_session_id,
      providerCallId: row.provider_call_id,
      callbackState: row.callback_state,
      ...(row.terminal_event_sequence === null
        ? {}
        : { terminalEventSequence: row.terminal_event_sequence }),
      ...(row.callback_output_json === null
        ? {}
        : { callbackOutputJson: row.callback_output_json }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  delegationSteer(steerId: string): DurableDelegationSteer | null {
    const row = this.database
      .query<DelegationSteerRow, [string]>("SELECT * FROM delegation_steers WHERE steer_id = ?")
      .get(steerId);
    return row ? this.mapDelegationSteer(row) : null;
  }

  /** All of them, or those of one delegation. */
  delegationSteers(delegationId?: string): DurableDelegationSteer[] {
    return this.database
      .query<DelegationSteerRow, [string | null]>(
        `SELECT * FROM delegation_steers
         WHERE session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)
           AND (?1 IS NULL OR delegation_id = ?1)
         ORDER BY rowid`,
      )
      .all(delegationId ?? null)
      .map((row) => this.mapDelegationSteer(row));
  }

  private mapDelegationSteer(row: DelegationSteerRow): DurableDelegationSteer {
    return {
      steerId: row.steer_id,
      sessionId: row.session_id,
      delegationId: row.delegation_id,
      taskId: row.task_id,
      providerSessionId: row.provider_session_id,
      providerCallId: row.provider_call_id,
      connectionEpoch: row.connection_epoch,
      instruction: row.instruction,
      ...(row.after_hidden_question === 1 && { afterHiddenQuestion: true }),
      state: row.state,
      ...(row.last_error === null ? {} : { lastError: row.last_error }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.completed_at === null ? {} : { completedAt: row.completed_at }),
    };
  }

  private taskDispatchRows(): TaskDispatch[] {
    return this.database
      .query<TaskDispatchRow, []>(`
        SELECT * FROM task_dispatches
        WHERE quarantined_session_id IS NULL AND state IN ('pending','dispatching','active','indeterminate')
        ORDER BY created_at
      `)
      .all()
      .map((row) => this.mapDispatch(row));
  }

  private mapOperatorBinding(row: OperatorBindingRow): OperatorBinding {
    return {
      voiceSessionId: row.voice_session_id,
      threadGeneration: row.thread_generation,
      contextEpoch: row.context_epoch,
      opencodeSessionId: row.opencode_session_id,
      directory: row.directory,
      agent: row.agent,
      providerId: row.provider_id,
      modelId: row.model_id,
      variant: row.variant,
    };
  }

  private deletionSnapshotInside(
    scope: DeletionScope,
    androidDeviceId?: string,
  ): {
    sessions: SessionRow[];
    /** The sessions' threads; a generation whose thread was never created has none. */
    bindings: OperatorBindingRow[];
    sessionGenerationsJson: string;
    targetFingerprint: string;
  } {
    let sessions: SessionRow[];
    if (scope.kind === "session") {
      this.assertSessionAuthorized(scope.sessionId, androidDeviceId);
      sessions = [this.session(scope.sessionId)];
    } else if (androidDeviceId === undefined) {
      sessions = this.database
        .query<SessionRow, []>(`
          SELECT session_id, provider, history_generation,
                 last_event_sequence, connection_epoch
          FROM sessions ORDER BY session_id
        `)
        .all();
    } else {
      sessions = this.database
        .query<SessionRow, [string]>(`
          SELECT session_id, provider, history_generation,
                 last_event_sequence, connection_epoch
          FROM sessions
          WHERE android_device_id = ?
          ORDER BY session_id
        `)
        .all(androidDeviceId);
    }
    if (sessions.length === 0) throw new Error("There is no history to delete");
    const placeholders = sessions.map(() => "?").join(",");
    const generations = this.database
      .query<OperatorGenerationRow, string[]>(`
        SELECT voice_session_id, thread_generation, context_epoch, opencode_session_id,
               directory, agent, provider_id, model_id, variant, status
        FROM operator_thread_bindings
        WHERE voice_session_id IN (${placeholders})
        ORDER BY voice_session_id, thread_generation
      `)
      .all(...sessions.map(({ session_id }) => session_id));
    const bindings = generations.filter(
      (row): row is OperatorBindingRow => row.opencode_session_id !== null,
    );
    const owners = new Map<string, string>();
    for (const binding of bindings) {
      const owner = owners.get(binding.opencode_session_id);
      if (owner && owner !== binding.voice_session_id)
        throw new Error(`OpenCode thread ${binding.opencode_session_id} has multiple owners`);
      owners.set(binding.opencode_session_id, binding.voice_session_id);
    }
    const sessionGenerationsJson = JSON.stringify(
      sessions.map(({ session_id, history_generation }) => ({
        sessionId: session_id,
        historyGeneration: history_generation,
      })),
    );
    const targetFingerprint = new Bun.CryptoHasher("sha256")
      // A thread created after the preview changes this, so the preview no longer confirms.
      .update(
        JSON.stringify(
          generations.map((binding) => ({
            voiceSessionId: binding.voice_session_id,
            threadGeneration: binding.thread_generation,
            contextEpoch: binding.context_epoch,
            opencodeSessionId: binding.opencode_session_id,
            directory: binding.directory,
            agent: binding.agent,
            providerId: binding.provider_id,
            modelId: binding.model_id,
            variant: binding.variant,
            status: binding.status,
          })),
        ),
      )
      .digest("hex");
    return { sessions, bindings, sessionGenerationsJson, targetFingerprint };
  }

  private deletionOperationRowByCommandInside(commandId: string): DeletionOperationRow | null {
    return this.database
      .query<DeletionOperationRow, [string]>(
        "SELECT * FROM deletion_operations WHERE command_id = ?",
      )
      .get(commandId);
  }

  private deletionOperationByCommandInside(commandId: string): DeletionOperation | null {
    const row = this.deletionOperationRowByCommandInside(commandId);
    return row ? this.deletionOperationInside(row.deletion_operation_id) : null;
  }

  private deletionOperationInside(deletionOperationId: string): DeletionOperation | null {
    const row = this.database
      .query<DeletionOperationRow, [string]>(
        "SELECT * FROM deletion_operations WHERE deletion_operation_id = ?",
      )
      .get(deletionOperationId);
    if (!row) return null;
    const targetRows = this.database
      .query<DeletionOperationTargetRow, [string]>(`
        SELECT * FROM deletion_operation_targets
        WHERE deletion_operation_id = ?
        ORDER BY voice_session_id, thread_generation
      `)
      .all(deletionOperationId);
    const targets = targetRows.map((target) =>
      Object.assign(
        this.mapOperatorBinding(target),
        { deletionOperationId, state: target.state },
        target.last_error === null ? {} : { lastError: target.last_error },
      ),
    );
    const counts: Record<DeletionTargetState, number> = {
      pending: row.target_count - row.verified_count - row.failed_count - row.indeterminate_count,
      "verified-absent": row.verified_count,
      failed: row.failed_count,
      indeterminate: row.indeterminate_count,
    };
    return {
      deletionOperationId,
      commandId: row.command_id,
      scope:
        row.scope === "session"
          ? { kind: "session", sessionId: row.target_session_id! }
          : { kind: "all" },
      state: row.state,
      sessionCount: row.session_count,
      targetCount: row.target_count,
      targets,
      counts,
    };
  }

  private deletionOutcome(operation: DeletionOperation): CommandOutcome["deletion"] {
    return deletionOperationSchema.parse({
      deletionOperationId: operation.deletionOperationId,
      commandId: operation.commandId,
      scope: operation.scope,
      state: operation.state,
      sessionCount: operation.sessionCount,
      targetCount: operation.targetCount,
      counts: operation.counts,
    });
  }

  private refreshDeletionOperationStateInside(deletionOperationId: string): void {
    const counts = this.database
      .query<{ total: number; verified: number; failed: number; indeterminate: number }, [string]>(`
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN state = 'verified-absent' THEN 1 ELSE 0 END) AS verified,
               SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END) AS failed,
               SUM(CASE WHEN state = 'indeterminate' THEN 1 ELSE 0 END) AS indeterminate
        FROM deletion_operation_targets WHERE deletion_operation_id = ?
      `)
      .get(deletionOperationId);
    if (!counts) throw new Error(`Unknown deletion operation ${deletionOperationId}`);
    const state: DeletionOperationState =
      counts.verified === counts.total
        ? "backend-verified"
        : counts.indeterminate > 0
          ? "indeterminate"
          : counts.failed > 0
            ? "failed"
            : "pending";
    this.database
      .query(`
        UPDATE deletion_operations
        SET state = ?, verified_count = ?, failed_count = ?, indeterminate_count = ?,
            updated_at = ?
        WHERE deletion_operation_id = ? AND state <> 'finalized'
      `)
      .run(
        state,
        counts.verified ?? 0,
        counts.failed ?? 0,
        counts.indeterminate ?? 0,
        new Date().toISOString(),
        deletionOperationId,
      );
  }

  assertSessionNotQuarantined(sessionId: string): void {
    const quarantine = this.database
      .query<{ reason: string }, [string]>(
        "SELECT reason FROM legacy_operator_quarantine WHERE session_id = ?",
      )
      .get(sessionId);
    if (quarantine)
      throw new Error(
        `Legacy T3 session quarantined. Start a new session. Migration is blocked ${quarantine.reason} (${sessionId}).`,
      );
  }

  private assertSessionNotFrozenInside(sessionId: string): void {
    this.assertSessionNotQuarantined(sessionId);
    const frozen = this.database
      .query<{ deletion_operation_id: string }, [string]>(`
        SELECT s.deletion_operation_id
        FROM deletion_operation_sessions s
        JOIN deletion_operations o
          ON o.deletion_operation_id = s.deletion_operation_id
        WHERE s.session_id = ? AND o.state <> 'finalized' LIMIT 1
      `)
      .get(sessionId);
    if (frozen)
      throw new Error(
        `Session ${sessionId} is frozen for deletion ${frozen.deletion_operation_id}`,
      );
  }

  private assertNoGlobalDeletionFreezeInside(): void {
    const frozen = this.database
      .query<{ deletion_operation_id: string }, []>(`
        SELECT deletion_operation_id FROM deletion_operations
        WHERE global_scope = 1 AND state <> 'finalized' LIMIT 1
      `)
      .get();
    if (frozen) throw new Error(`History is frozen for delete-all ${frozen.deletion_operation_id}`);
  }

  /**
   * A coding job not yet confirmed stopped keeps its session's history, which holds the only
   * record of its worker. Reset stays allowed, since Reset is what stops the job.
   */
  private assertNoCodingWorkersInside(sessionId: string): void {
    const outstanding = this.database
      .query<{ found: number }, [string]>(`
        SELECT 1 AS found FROM coding_worker_jobs
        WHERE session_id = ? AND state IN ('launching', 'open', 'cancelling') LIMIT 1
      `)
      .get(sessionId);
    if (outstanding !== null)
      throw new Error("History deletion is blocked by an outstanding coding job");
  }

  /** A request that waits with a card holds it up as little as the card does. */
  private assertMayDeleteInside(sessionId: string): void {
    const onCards = tasksOnCards(this.database, sessionId);
    this.assertSessionLifecycleIdleInside(sessionId, "History deletion", onCards);
    this.assertNoCodingWorkersInside(sessionId);
  }

  /** They end with the history that they are a part of, so there is no event to tell it. */
  private endOnCardsInside(sessionId: string): void {
    const now = new Date().toISOString();
    for (const { command_id } of this.database
      .query<{ command_id: string }, [string, string, string, string]>(`
        UPDATE task_dispatches SET state = 'cancelled', updated_at = ?, completed_at = ?
        WHERE state = 'queued' AND session_id = ? AND task_id IN (SELECT value FROM json_each(?))
        RETURNING command_id
      `)
      .all(now, now, sessionId, JSON.stringify(tasksOnCards(this.database, sessionId))))
      forgetCardWait(this.database, command_id);
  }

  private assertSessionLifecycleIdleInside(
    sessionId: string,
    action: string,
    endedTaskIds: readonly string[] = [],
  ): void {
    this.assertSessionNotFrozenInside(sessionId);
    const reason = this.sessionLifecycleBlockerInside(sessionId, endedTaskIds);
    if (reason) throw new Error(`${action} is blocked ${reason}`);
  }

  private legacyMigrationBlockerInside(sessionId: string): string | undefined {
    const reason = this.sessionLifecycleBlockerInside(sessionId);
    if (reason) return reason;
    if (
      this.database
        .query(`SELECT 1 FROM (${INTERRUPT_OWNERS}) WHERE session_id = ? LIMIT 1`)
        .get(sessionId)
    )
      return "by an unresolved operator interrupt";
    if (
      this.database
        .query("SELECT 1 FROM legacy_operator_quarantine WHERE session_id = ? AND settling = 1")
        .get(sessionId)
    )
      return "while the operator is settling";
  }

  /** What belongs to a request that has not ended. */
  private openWorkInside(
    sessionId: string,
    endedTaskIds: readonly string[] = [],
  ): string | undefined {
    const activeChildWork = this.database
      .query<{ found: number }, [string]>(`
        SELECT 1 AS found FROM coordinator_worker_tasks
        WHERE session_id = ? AND state = 'active' LIMIT 1
      `)
      .get(sessionId);
    if (activeChildWork !== null) return "by outstanding coordinator child work";
    const pendingChildReport = this.database
      .query<{ found: number }, [string]>(`
        SELECT 1 AS found
        FROM coordinator_worker_reports r
        JOIN coordinator_worker_tasks t ON t.worker_task_id = r.worker_task_id
        LEFT JOIN coordinator_report_terminal_dispositions d ON d.report_id = r.report_id
        WHERE t.session_id = ? AND r.delivery_state = 'pending'
          AND d.report_id IS NULL LIMIT 1
      `)
      .get(sessionId);
    if (pendingChildReport !== null) return "by coordinator report delivery";
    const outstanding = (
      table: "task_dispatches" | "operator_actions" | "delegation_steers",
      states: readonly string[],
    ) => {
      const placeholders = states.map(() => "?").join(",");
      return (
        this.database
          .query<{ found: number }, string[]>(
            `SELECT 1 AS found FROM ${table}
             WHERE session_id = ? AND state IN (${placeholders})
               AND (task_id IS NULL OR task_id NOT IN (SELECT value FROM json_each(?))) LIMIT 1`,
          )
          .get(sessionId, ...states, JSON.stringify(endedTaskIds)) !== null
      );
    };
    if (
      outstanding("task_dispatches", [
        "queued",
        "pending",
        "dispatching",
        "active",
        "indeterminate",
      ])
    )
      return "by outstanding operator work";
    if (outstanding("operator_actions", ["pending", "dispatching", "indeterminate"]))
      return "by an outstanding operator action";
    if (outstanding("delegation_steers", ["pending", "dispatching", "indeterminate"]))
      return "by an outstanding delegation steer";
  }

  private settlingInside(sessionId: string, lane?: OperatorLane): string | undefined {
    if (this.settlingOwnersInside(lane).some((settling) => !settling || settling === sessionId))
      return "while the operator is settling";
  }

  private sessionLifecycleBlockerInside(
    sessionId: string,
    endedTaskIds: readonly string[] = [],
  ): string | undefined {
    const openWork = this.openWorkInside(sessionId, endedTaskIds);
    if (openWork) return openWork;
    const outstandingCallback = this.database
      .query<{ found: number }, [string, string]>(`
        SELECT 1 AS found FROM delegations d
        WHERE d.session_id = ? AND d.task_id NOT IN (SELECT value FROM json_each(?)) AND (
          d.callback_state IN ('waiting_terminal','sending','indeterminate')
          OR (
            d.callback_state = 'eligible'
            AND NOT EXISTS (
              SELECT 1 FROM late_outcome_candidates c
              WHERE c.session_id = d.session_id
                AND c.delegation_id = d.delegation_id
                AND c.task_id = d.task_id
            )
          )
        ) LIMIT 1
      `)
      .get(sessionId, JSON.stringify(endedTaskIds));
    if (outstandingCallback !== null) return "by an outstanding delegation callback";
    const pendingSettings = this.database
      .query<{ found: number }, [string]>(`
        SELECT 1 AS found FROM voice_session_settings
        WHERE session_id = ? AND apply_state = 'pending' LIMIT 1
      `)
      .get(sessionId);
    if (pendingSettings !== null) return "by a pending settings update";
    return this.settlingInside(sessionId);
  }

  private assertSessionResetAllowedInside(
    command: Extract<CommandEnvelope, { type: "SessionReset" }>,
    endedTaskIds: readonly string[] = [],
  ): OperatorGeneration {
    const session = this.session(command.sessionId);
    if (session.provider !== command.provider)
      throw new Error(`Provider mismatch for ${command.sessionId}`);
    if (session.connection_epoch !== command.connectionEpoch)
      throw new Error(
        `Stale connection epoch ${command.connectionEpoch}; current epoch is ${session.connection_epoch}`,
      );
    const binding = this.operatorGeneration(command.sessionId);
    if (!binding) throw new Error(`Session ${command.sessionId} has no active OpenCode binding`);
    if (
      binding.threadGeneration !== command.payload.expectedThreadGeneration ||
      binding.contextEpoch !== command.payload.expectedContextEpoch
    )
      throw new Error(
        `Stale Reset generation ${command.payload.expectedThreadGeneration}/${command.payload.expectedContextEpoch}; current generation is ${binding.threadGeneration}/${binding.contextEpoch}`,
      );

    this.assertSessionLifecycleIdleInside(command.sessionId, "Session Reset", endedTaskIds);
    const pendingLateOutcome = this.database
      .query<{ found: number }, [string, number, number]>(`
        SELECT 1 AS found FROM client_deliveries
        WHERE session_id = ? AND thread_generation = ? AND context_epoch = ?
          AND kind = 'late_outcome' AND acknowledged_at IS NULL
        LIMIT 1
      `)
      .get(command.sessionId, binding.threadGeneration, binding.contextEpoch);
    if (pendingLateOutcome !== null)
      throw new Error("Session Reset is blocked by an unacknowledged late result");
    return binding;
  }

  private operatorActionRows(): DurableOperatorAction[] {
    return this.database
      .query<OperatorActionRow, []>(`
        SELECT command_id, session_id, task_id, kind, request_id, answers_json, state, last_error
        FROM operator_actions WHERE state IN ('pending','dispatching','indeterminate')
          AND session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)
        ORDER BY rowid
      `)
      .all()
      .map((row) => this.mapOperatorAction(row));
  }

  private operatorAction(commandId: string): DurableOperatorAction | null {
    const row = this.database
      .query<OperatorActionRow, [string]>(`
        SELECT command_id, session_id, task_id, kind, request_id, answers_json, state, last_error
        FROM operator_actions WHERE command_id = ?
      `)
      .get(commandId);
    return row ? this.mapOperatorAction(row) : null;
  }

  private mapOperatorAction(row: OperatorActionRow): DurableOperatorAction {
    return {
      commandId: row.command_id,
      sessionId: row.session_id,
      taskId: row.task_id,
      kind: row.kind,
      ...(row.request_id ? { requestId: row.request_id } : {}),
      ...(row.answers_json ? { answers: JSON.parse(row.answers_json) as string[][] } : {}),
      state: row.state,
      ...(row.last_error ? { lastError: row.last_error } : {}),
    };
  }

  private taskDispatch(commandId: string): TaskDispatch | null {
    const row = this.database
      .query<TaskDispatchRow, [string]>("SELECT * FROM task_dispatches WHERE command_id = ?")
      .get(commandId);
    return row ? this.mapDispatch(row) : null;
  }

  private mapDispatch(row: TaskDispatchRow): TaskDispatch {
    const receipt = this.database
      .query<
        {
          eligible: number;
          needsOwner: number;
          snapshotDiagnosis: string | null;
          wake: string | null;
          uploading: string | null;
          followedBy: string | null;
          watchDictation: number;
          lookup: TaskDispatch["requiredLookup"] | null;
        },
        [string]
      >(`
        SELECT json_extract(envelope_json, '$.ingestionPolicy') IS 'eligible' AS eligible,
               json_extract(envelope_json, '$.needsOwnerConnection') IS 1 AS needsOwner,
               envelope_json ->> '$.snapshotDiagnosis' AS snapshotDiagnosis,
               envelope_json -> '$.wake' AS wake,
               envelope_json -> '$.payload.uploading' AS uploading,
               envelope_json -> '$.payload.followedBy' AS followedBy,
               envelope_json ->> '$.watchDictation' IS 1 AS watchDictation,
               CASE WHEN json_extract(envelope_json, '$.requiresContactSelection') IS 1 THEN 'contact'
                    WHEN json_extract(envelope_json, '$.requiresDriveSelection') IS 1 THEN 'drive'
                    WHEN json_extract(envelope_json, '$.requiresWindowSelection') IS 1 THEN 'window'
                    WHEN json_extract(envelope_json, '$.requiresDesktopDispatch') IS 1 THEN 'desktop'
               END AS lookup
        FROM command_receipts WHERE command_id = ?
      `)
      .get(row.command_id);
    let transcriptTail: TaskSteerTranscriptTail | undefined;
    let picked: TailPick | undefined;
    if (row.transcript_tail_json !== null)
      ({ from: picked, ...transcriptTail } = parseStoredTail(row.transcript_tail_json));
    return {
      commandId: row.command_id,
      sessionId: row.session_id,
      taskId: row.task_id,
      connectionEpoch: row.connection_epoch,
      instruction: row.instruction,
      lane: row.lane,
      ingestionPolicy: receipt?.eligible ? "eligible" : "exclude",
      ...(receipt?.lookup && { requiredLookup: receipt.lookup }),
      ...(receipt?.snapshotDiagnosis != null && { snapshotDiagnosis: receipt.snapshotDiagnosis }),
      ...(receipt?.wake && { wake: JSON.parse(receipt.wake) as Wake }),
      ...(receipt?.uploading && {
        uploading: JSON.parse(receipt.uploading) as TaskDispatch["uploading"],
      }),
      ...(receipt?.watchDictation && { watchDictation: true }),
      ...(receipt?.followedBy && { followedBy: JSON.parse(receipt.followedBy) as string[] }),
      ...(transcriptTail ? { transcriptTail } : {}),
      ...(picked?.afterHiddenQuestion && { afterHiddenQuestion: true }),
      state: row.state,
      ...(row.last_error ? { lastError: row.last_error } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.completed_at ? { completedAt: row.completed_at } : {}),
      ...(row.queued_at ? { queuedAt: row.queued_at } : {}),
      ...(receipt?.needsOwner && { needsOwner: true }),
    };
  }

  replay(sessionId: string, afterSequence: number): ReplayBatch {
    const session = this.session(sessionId);
    if (!Number.isInteger(afterSequence) || afterSequence < 0)
      throw new Error("Replay sequence must be a non-negative integer");
    if (afterSequence > session.last_event_sequence) {
      throw new Error(`Replay cursor ${afterSequence} is beyond ${session.last_event_sequence}`);
    }
    const rows = this.database
      .query<EventJsonRow, [string, number]>(`
      SELECT envelope_json FROM session_events
      WHERE session_id = ? AND sequence > ?
      ORDER BY sequence
    `)
      .all(sessionId, afterSequence);
    return {
      resetThrough: null,
      events: rows.map((row) => parseEventEnvelope(readEvent(this.database, row.envelope_json))),
    };
  }

  sessionChatMessages(
    sessionId: string,
    options?: { limit?: number; beforeSequence?: number | null },
  ): SessionChatMessagesPage {
    const limit = options?.limit ?? SESSION_CHAT_MESSAGES_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > SESSION_CHAT_MESSAGES_MAX_LIMIT)
      throw new Error(`limit must be between 1 and ${SESSION_CHAT_MESSAGES_MAX_LIMIT}`);
    const beforeSequence = options?.beforeSequence ?? null;
    if (beforeSequence !== null && (!Number.isInteger(beforeSequence) || beforeSequence < 1))
      throw new Error("beforeSequence must be a positive integer");

    this.session(sessionId);
    // A conversation can predate snapshots. Running a persona still requires its snapshot.
    const persona = this.database
      .query<{ persona_id: string; display_name: string | null }, [string]>(`
        SELECT persona_id, json_extract(snapshot_json, '$.displayName') AS display_name
        FROM session_persona_snapshots WHERE session_id = ?
      `)
      .get(sessionId);
    const name = persona && !this.#usesDefault(persona.persona_id) && persona.display_name?.trim();
    const assistantName = name || this.defaultPersona().displayName;
    const projected = projectSessionChatMessages(this.database, sessionId, beforeSequence);
    const start = Math.max(0, projected.length - limit);
    const messages = projected.slice(start);
    const hasMore = start > 0;
    const nextBeforeSequence = hasMore ? (messages[0]?.sequence ?? null) : null;
    return sessionChatMessagesPageSchema.parse({
      sessionId,
      assistantName,
      messages,
      hasMore,
      nextBeforeSequence,
    });
  }

  /**
   * One page of everything said across the main conversation, in time order. A phone must be
   * enrolled at the moment it asks. Reading grants nothing else in the sessions it shows.
   */
  conversationHistory(
    reader: HistoryReader,
    options: { limit?: number; before?: string | null } = {},
  ): ConversationHistoryPage {
    if (
      reader.kind === "device" &&
      this.database
        .query("SELECT 1 FROM android_devices WHERE device_id = ? AND status = 'active'")
        .get(reader.deviceId) === null
    )
      throw new SessionAuthorizationError("This Android device may not read the conversation");
    if (!this.conversation.id) throw new Error("The main conversation is not available");
    return readConversationHistory(this.database, this.conversation.id, {
      limit: options.limit ?? CONVERSATION_HISTORY_DEFAULT_LIMIT,
      before: options.before,
    });
  }

  /** The call that is up in a session, if any. The runtime says which. */
  liveCallId: (sessionId: string) => string | undefined = () => undefined;

  /**
   * The call that a spoken request was made on. A request can be finished after the hang-up, when no
   * call is up or already the next one, so its own connection comes first.
   */
  private askingCallId(
    sessionId: string,
    delegation?: Pick<DelegationInput, "providerSessionId">,
  ): string | undefined {
    if (!delegation) return this.liveCallId(sessionId);
    const { providerSessionId } = delegation;
    return this.usage.logicalCallForLeg(sessionId, providerSessionId) ?? providerSessionId;
  }

  private pickTaskSteerTranscriptTailInside(
    sessionId: string,
    capturedThroughSequence: number,
    /** The call that asks. It keeps what it said itself. */
    callId?: string,
    /** Only what is spoken on the call also gets what was said in it since a Reset. */
    isSpoken = false,
    afterHiddenQuestion?: AfterHiddenQuestion,
  ): StoredTail & { from: TailPick } {
    const binding = this.database
      .query<{ context_start_sequence: number | null }, [string]>(`
        SELECT context_start_sequence
        FROM operator_thread_bindings
        WHERE voice_session_id = ? AND lane = 'work' AND status = 'active'
      `)
      .get(sessionId);
    if (binding === null) throw new Error(`Session ${sessionId} has no active OpenCode binding`);
    if (binding.context_start_sequence === null)
      throw new Error("TaskSteer transcript boundary is unavailable for the active generation");
    if (binding.context_start_sequence > capturedThroughSequence)
      throw new Error("TaskSteer transcript boundary exceeds the committed session timeline");

    const cleared = readCleared(this.database, sessionId, isSpoken ? callId : undefined);
    const candidates = this.newestTurnsInside(
      sessionId,
      binding.context_start_sequence,
      capturedThroughSequence,
      TASK_STEER_TRANSCRIPT_TAIL_LIMITS.maxItems,
      { cleared },
    );
    const eligibleCount = this.database
      .query<{ count: number }, [string, number, number]>(`
        SELECT COUNT(*) AS count FROM session_events
        WHERE session_id = ? AND sequence > ? AND sequence <= ?
          AND event_type IN ('UserTurnFinal', 'AssistantTurnFinal')
          AND NOT ${IS_LEFT_OUT("session_events")}
      `)
      .get(sessionId, binding.context_start_sequence, capturedThroughSequence)?.count;
    if (eligibleCount === undefined) throw new Error("Unable to count TaskSteer transcript tail");

    const from = {
      turns: candidates.map(({ eventId }) => eventId),
      older: eligibleCount - candidates.length,
      ...(callId !== undefined && { callId }),
      isSpoken,
      ...(afterHiddenQuestion && { afterHiddenQuestion: true }),
      ...(typeof afterHiddenQuestion === "object" && {
        hiddenBefore: afterHiddenQuestion.hiddenBefore ?? null,
      }),
    };
    // It is stored without the marks of words that are not shown, which an older version could not
    // read. Whoever sends it reads the picked turns again.
    return { ...this.readTailInside(sessionId, candidates, from), from };
  }

  /**
   * What was said on a call up to now, for running work that is sent more words, which may only make
   * sense beside it, such as an answer to what she just asked. With `sinceHidden` only what was said
   * since the voice last said something private, for words which may be the answer to either; its
   * `isOutside` is for a reader that is no part of the call, as in `transcriptTailNow`.
   */
  saidOnCall(
    sessionId: string,
    providerSessionId: string,
    sinceHidden?: { isOutside: boolean },
  ): TaskSteerTranscriptTail {
    return this.transaction(() => {
      const { last_event_sequence } = this.session(sessionId);
      const callId = this.askingCallId(sessionId, { providerSessionId });
      const { from } = this.pickTaskSteerTranscriptTailInside(
        sessionId,
        last_event_sequence,
        callId,
        true,
      );
      return this.readPicked(sessionId, from, sinceHidden);
    });
  }

  /**
   * What the picked turns, newest first, may give to the call that asked, as things stand now. With
   * `since` only what was said after her last private reply, and to a reader outside the call only
   * what any later one may read.
   */
  private readTailInside(
    sessionId: string,
    turns: readonly Turn[],
    { older, callId: askingId, hiddenBefore: beforeRequest }: TailPick,
    /** Turns of the owner with later words that are not shown. Without it, no turn gets a mark. */
    marked?: ReadonlySet<string>,
    since?: { isOutside: boolean },
  ): TaskSteerTranscriptTail {
    const callId = since?.isOutside ? undefined : askingId;
    // Whoever is outside is not given the rules.
    const outdated = marked && !since?.isOutside ? this.savesOutdatedIn(sessionId, turns) : [];
    const hidden = new Set(
      turns.filter(({ eventId }) => isHiddenReply(this.database, sessionId, eventId, callId)),
    );
    // Without the line, words that answer such a question read like the answer to the one before. It
    // stands where the reply was, once for all their turns since.
    const next = beforeRequest ? this.sequenceOf(beforeRequest) : undefined;
    const nextToRequest =
      next === undefined ? undefined : turns.findLast(({ sequence }) => sequence >= next);
    const isAfterHidden = turnsAfterHidden(this.database, sessionId, turns, true);
    const hiddenLine = {
      event: undefined,
      item: { role: "assistant" as const, text: HIDDEN_QUESTION },
    };
    let lines = turns.flatMap((event) => {
      const isUser = event.type === "UserTurnFinal";
      const line = {
        event: hidden.has(event) ? undefined : event,
        item: {
          role: isUser ? ("user" as const) : ("assistant" as const),
          text: hidden.has(event) ? REPLY_NOT_SHOWN : event.payload.text,
          ...(marked?.has(event.eventId) && { laterWordsNotShown: true as const }),
          rulesRemoved: savedFrom(event, outdated, "removed").length || undefined,
          rulesChanged: savedFrom(event, outdated, "changed").length || undefined,
        },
      };
      return event === nextToRequest || isAfterHidden.has(event) ? [line, hiddenLine] : [line];
    });
    if (beforeRequest !== undefined && !nextToRequest) lines.unshift(hiddenLine);
    // Without the line nobody knows where it would be, so nothing is told.
    if (since) lines = lines.slice(0, lines.indexOf(hiddenLine) + 1);
    const { maxItems } = TASK_STEER_TRANSCRIPT_TAIL_LIMITS;
    const tail = fitTranscriptTail(
      lines.slice(0, maxItems).map(({ item }) => item),
      older + Math.max(0, lines.length - maxItems),
    );
    const sources = eventSources(
      this.database,
      sessionId,
      lines.slice(0, tail.items.length).flatMap(({ event }) => event ?? []),
    );
    return taskSteerTranscriptTailSchema.parse({ ...tail, ...(sources && { sources }) });
  }

  private storedTail(commandId: string) {
    const row = this.database
      .query<{ sessionId: string; json: string | null }, [string]>(`
        SELECT session_id AS sessionId, transcript_tail_json AS json
        FROM task_dispatches WHERE command_id = ?
      `)
      .get(commandId);
    return row?.json ? { sessionId: row.sessionId, stored: parseStoredTail(row.json) } : undefined;
  }

  /**
   * The transcript that a waiting task takes along. Its turns were picked when it was asked for. Ask
   * for their words and labels right before sending, since both can have changed since. A reader
   * `outside` the call, on another provider and in a project, gets what `since` gives.
   */
  transcriptTailNow(commandId: string, isOutside = false): TaskSteerTranscriptTail | undefined {
    const task = this.storedTail(commandId);
    if (!task) return;
    const { from, ...tail } = task.stored;
    // One written before the turns were kept cannot be checked, so it gives no reply.
    if (!from)
      return taskSteerTranscriptTailSchema.parse({
        ...fitTranscriptTail(
          tail.items.toReversed().map(({ role, text }) => ({
            role,
            text: role === "assistant" ? REPLY_NOT_SHOWN : text,
          })),
          tail.metrics.truncatedItems,
        ),
        sources: tail.sources,
      });
    return this.readPicked(task.sessionId, from, isOutside ? { isOutside } : undefined);
  }

  /**
   * What the owner asked, then everything they have said or typed since, even if a different
   * device or lane is holding it in a queue. Only the original call contributes earlier words.
   * If a correction is private or does not fit, we cannot check the request without it.
   * A session that left memory gives nothing from before the request, as in `saidBefore`.
   * `said` holds the same words by turn, with the time of each, and `last` names the latest of them.
   */
  messageRequest(commandId: string, maxChars: number, typed?: TaskDispatch, after?: number) {
    return this.transaction(() => {
      const task = typed ?? this.taskDispatchForCommand(commandId);
      if (!task) return;
      const { sessionId } = task;
      const from = !typed ? this.storedTail(commandId)?.stored.from : undefined;
      if (!typed && (!from?.isSpoken || !from.callId)) return;
      const db = this.database;
      type Words = Pick<EventEnvelope, "eventId" | "sequence" | "createdAt" | "sessionId"> & {
        text: string | null;
      };
      // Count corrections from the spoken request itself, not just from the later handoff.
      const start = db
        .query<Pick<Words, "sessionId" | "sequence" | "createdAt">, [string, string]>(`
        SELECT session_id AS sessionId, sequence, created_at AS createdAt FROM session_events
        WHERE session_id = ? AND event_id IN (SELECT value FROM json_each(?))
          AND event_type IN ('UserTurnFinal','TaskAccepted')
        ORDER BY sequence DESC LIMIT 1
      `)
        .get(sessionId, JSON.stringify(from?.turns ?? [`accepted:${commandId}`]));
      if (!start && !typed) return;
      const since = start?.createdAt ?? task.createdAt;
      if (after !== undefined && Date.parse(since) <= after) return;
      const conversation = readableConversation(db, sessionId);
      const later = db
        .query<Words, [string, number | null, string, string | null]>(`
        SELECT e.event_id AS eventId, e.sequence, e.created_at AS createdAt, e.session_id AS sessionId,
          CASE WHEN e.envelope_json ->> '$.ingestionPolicy' IS NOT 'exclude'
            AND (e.session_id = ?1 OR ${isSharedEvent("e", "l", (hidden) => KEEPS_TASK_OUT_OF_RECAPS(db, hidden))})
            THEN CASE WHEN e.event_type = 'UserTurnFinal' THEN e.envelope_json ->> '$.payload.text'
              WHEN ${isTypedMessage(db, "e")} AND json_array_length(e.envelope_json, '$.payload.submission.attachments') = 0
                THEN e.envelope_json ->> '$.payload.submission.text' END
          END AS text
        FROM session_events e LEFT JOIN conversation_legs l ON l.session_id = e.session_id
        WHERE e.event_type IN (${HISTORY_EVENT_TYPES}) AND e.created_at >= ?3
          AND (e.event_type = 'UserTurnFinal' OR (e.event_type = 'TaskAccepted'
            AND e.envelope_json ->> '$.payload.submission' IS NOT NULL AND EXISTS (
              SELECT 1 FROM command_receipts c WHERE c.command_id = e.command_id
              AND c.envelope_json ->> '$.source' IN ('desktop','android'))))
          AND ((e.session_id = ?1 AND (?2 IS NULL OR e.sequence > ?2))
            OR (e.session_id <> ?1 AND l.conversation_id = ?4 AND l.kind = 'session'))
        ORDER BY e.created_at DESC, e.session_id DESC, e.sequence DESC
      `)
        .iterate(sessionId, start?.sequence ?? null, since, conversation ?? null);
      const turns: string[] = [];
      const said: { at: number; text: string }[] = [];
      let instruction = "";
      const include = (id: string, text: string | null, at: string) => {
        if (!text) return false;
        const whole = instruction ? text + "\n" + instruction : text;
        if (whole.length > maxChars) return false;
        turns.push(id);
        said.unshift({ at: Date.parse(at), text });
        instruction = whole;
        return true;
      };
      const cleared = readCleared(db, sessionId, from?.callId);
      const isWithheld = this.conversation.isWithheld(sessionId) === true;
      let last = start;
      for (const row of later) {
        if (!turns.length) last = row;
        if (row.sessionId === sessionId && cleared.hides(row)) return;
        if (!include(row.eventId, row.text, row.createdAt)) return;
      }
      const hasNewSpeech = turns.length > 0;
      if (typed) {
        if (!include(commandId, typed.instruction, since)) return;
      } else if (from && start) {
        const rows = db
          .query<Words, [string, number, number]>(`
          SELECT event_id AS eventId, sequence, created_at AS createdAt, session_id AS sessionId,
            CASE WHEN envelope_json ->> '$.ingestionPolicy' IS NOT 'exclude'
              THEN envelope_json ->> '$.payload.text' END AS text
          FROM session_events WHERE session_id = ? AND sequence > ? AND sequence <= ?
            AND event_type = 'UserTurnFinal' ORDER BY sequence DESC
        `)
          .iterate(sessionId, cleared.through, start.sequence);
        const before = turns.length;
        for (const row of inSpokenOrder(db, sessionId, rows)) {
          if (isWithheld && turns.length > before) break;
          const leg = voiceTurnLeg(row.eventId);
          if (!leg) continue;
          if ((this.usage.logicalCallForLeg(sessionId, leg) ?? leg) !== from.callId) break;
          if (after !== undefined && Date.parse(row.createdAt) <= after) break;
          if (cleared.hides(row) || !include(row.eventId, row.text, row.createdAt)) break;
        }
        if (turns.length === before) return;
      }
      const revision = JSON.stringify([turns, instruction, isWithheld]);
      return { instruction, said, last, revision, hasNewSpeech };
    });
  }

  /**
   * What was said in the same thread before a typed request, oldest first. A correction can be about
   * any of it, so it begins after the last words of the owner that are not among it whole, such as
   * those from a call or another device, and after the last time that they stopped or declined
   * something. Either can have taken back what stands before it.
   */
  saidBefore({ sessionId, commandId, lane: own, wake }: TaskDispatch): EarlierSaid[] {
    return this.transaction(() => {
      const db = this.database;
      // The owner wrote nothing in the thread that an event is for. They write in the chat.
      const lane = wake && this.operatorGeneration(sessionId, "chat") ? "chat" : own;
      const accepted = this.sequenceOf(`accepted:${commandId}`);
      // Kate may read on in her own thread what left memory. This check is not part of it.
      if (accepted === undefined || this.conversation.isWithheld(sessionId)) return [];
      const { turns } = readSharedTurns(db, sessionId, {
        lane,
        through: accepted - 1,
        newest: CONVERSATION_HISTORY_DEFAULT_LIMIT,
      });
      const [oldest] = turns;
      if (!oldest) return [];
      const notWhole = db
        .query<{ sequence: number }, [string, number, number]>(`
        SELECT e.sequence FROM session_events e
        WHERE e.session_id = ? AND e.sequence >= ? AND e.sequence < ?
          AND e.event_type = 'TaskAccepted' AND ${IS_IN_LANE("e", lane)}
          AND e.envelope_json ->> '$.payload.submission' IS NOT NULL
          AND (json_array_length(e.envelope_json, '$.payload.submission.attachments') > 0
            OR NOT ${isTypedMessage(db, "e")})
        ORDER BY e.sequence DESC LIMIT 1
      `)
        .get(sessionId, oldest.event.sequence, accepted)?.sequence;
      const ended = this.lastOwnerEnd(sessionId, lane, oldest, accepted);
      const { earlierItems, earlierTurnBytes, earlierBytes } = TOOL_INTENT_LIMITS;
      const said: EarlierSaid[] = [];
      let room = earlierBytes;
      for (const { event, message } of turns.toReversed()) {
        const { role, isHidden, laterWordsNotShown, createdAt: at } = message;
        const words = isHidden ? REPLY_NOT_SHOWN : message.text;
        const text = cutUtf8(words, Math.min(room, earlierTurnBytes));
        const isOwner = role === "user";
        if (event.sequence <= (notWhole ?? 0) || said.length === earlierItems) break;
        if (event.sequence < ended.sequence || (ended.at !== null && at <= ended.at)) break;
        if (room <= 0 || (isOwner && (laterWordsNotShown || text !== words))) break;
        const sources = eventSources(db, sessionId, [event]);
        said.unshift({
          by: isOwner ? "owner" : "assistant",
          text,
          at,
          ...(!isOwner && !areOnly(sources, OWNERS_OWN) && { isOutside: true }),
        });
        room -= utf8Bytes(text);
      }
      return said;
    });
  }

  /**
   * When, since then, the owner last stopped or declined something in the conversation, or said
   * something on another device before this event, and after which event of this session they last
   * said something that its thread does not have. Two events of a session can bear the same time,
   * and only their sequence tells which came first. A receipt was received by the clock of the app,
   * which can be wrong, and completed by the daemon's.
   */
  private lastOwnerEnd(
    sessionId: string,
    lane: OperatorLane,
    { event, message }: SharedTurn,
    before: number,
  ) {
    const db = this.database;
    const conversation = readableConversation(db, sessionId) ?? null;
    return db
      .query<
        { at: string | null; sequence: number },
        [string, string | null, number, string, number]
      >(`
        WITH others AS (SELECT session_id FROM conversation_legs
          WHERE conversation_id = ?2 AND kind <> 'objective' AND session_id <> ?1)
        SELECT (SELECT max(at) FROM (
          SELECT max(r.completed_at) AS at FROM command_receipts r
          WHERE (r.session_id = ?1 OR r.session_id IN others)
            AND r.completed_at >= ?4 AND (r.command_type = 'TaskCancel'
            OR (r.command_type = 'ApprovalRespond'
              AND r.envelope_json ->> '$.payload.decision' IS NOT 'approve'))
          UNION ALL
          SELECT max(e.created_at) FROM session_events e JOIN others USING (session_id)
          WHERE e.created_at BETWEEN ?4 AND (SELECT created_at FROM session_events
              WHERE session_id = ?1 AND sequence = ?3)
            AND (e.event_type = 'UserTurnFinal' OR ${IS_TYPED("e")}))) AS at,
          (SELECT coalesce(max(e.sequence), 0) FROM session_events e
          WHERE e.session_id = ?1 AND e.sequence > ?5 AND e.sequence < ?3
            AND (e.event_type = 'UserTurnFinal'
              OR (${IS_TYPED("e")} AND NOT ${IS_IN_LANE("e", lane)}))) AS sequence
      `)
      .get(sessionId, conversation, before, message.createdAt, event.sequence)!;
  }

  /** Reads the turns that were picked, as they are now. */
  private readPicked(sessionId: string, from: TailPick, since?: { isOutside: boolean }) {
    const cleared = readCleared(this.database, sessionId, from.isSpoken ? from.callId : undefined);
    const turns = this.database
      .query<{ envelope_json: string }, [string, string]>(`
        SELECT envelope_json FROM json_each(?2) picked
        JOIN session_events ON session_id = ?1 AND event_id = picked.value
        WHERE NOT ${IS_LEFT_OUT("session_events")}
        ORDER BY picked.key
      `)
      .all(sessionId, JSON.stringify(from.turns))
      .map(({ envelope_json }) => parseEventEnvelope(JSON.parse(envelope_json)))
      .filter(isTurn)
      .filter((event) => !cleared.hides(event));
    const marked = ownerTurnsBeforeHidden(this.database, sessionId, from.turns, { cleared });
    return this.readTailInside(sessionId, turns, from, marked, since);
  }

  /**
   * `later` names the call that will read it, if what other calls cleared is left out and their
   * other replies may be hidden from it. `whyEnded` gives the reason of work without a result, if the
   * call may hear it.
   */
  /** `isHeld`: what this task came to is not to be known yet, so it is still under way. */
  captureContextSnapshot(
    input: unknown,
    later?: LaterCall,
    whyEnded?: (event: EventEnvelope) => string | undefined,
    isHeld?: (taskId: string) => boolean,
  ): {
    duplicate: boolean;
    snapshot: ContextSnapshot;
    allTasksTerminal?: boolean;
  } {
    const request = contextSnapshotRequestSchema.parse(input);
    const hash = snapshotRequestHash(request);
    return this.transaction(() => {
      this.assertSessionNotFrozenInside(request.voiceSessionId);
      const { session, boundary } = this.assertContextSnapshotRequest(request);
      const cleared = later && readCleared(this.database, request.voiceSessionId, later.callId);
      const existing = this.database
        .query<ContextSnapshotRow, [string]>(`
          SELECT request_hash, snapshot_json FROM context_snapshots WHERE snapshot_id = ?
        `)
        .get(request.snapshotId);
      if (existing !== null) {
        if (existing.request_hash !== hash)
          throw new Error(`snapshot_id_reuse: ${request.snapshotId}`);
        return {
          duplicate: true,
          snapshot: this.markTurns(
            contextSnapshotSchema.parse(JSON.parse(existing.snapshot_json)),
            cleared,
            later?.timeZone,
          ),
        };
      }

      const newestRows = this.newestTurnsInside(
        request.voiceSessionId,
        boundary,
        session.last_event_sequence,
        CONTEXT_SNAPSHOT_LIMITS.dialogue.maxItems,
        { cleared, withTyped: true },
      );
      const dialogueRows = isHeld
        ? newestRows.filter(
            ({ type, taskId }) => type !== "AssistantTurnFinal" || !taskId || !isHeld(taskId),
          )
        : newestRows;
      // What is left may still hold what a camera or a screen showed.
      if (later) {
        for (const { eventId, payload } of dialogueRows) {
          if (isHiddenReply(this.database, request.voiceSessionId, eventId, later.callId)) {
            payload.text = REPLY_NOT_SHOWN;
          }
        }
      }
      const dialogueCount = this.database
        .query<{ count: number }, [string, number, number]>(`
          SELECT COUNT(*) AS count FROM session_events e
          WHERE e.session_id = ? AND e.sequence > ? AND e.sequence <= ?
            AND ${isDialogue(this.database)}
        `)
        .get(request.voiceSessionId, boundary, session.last_event_sequence)?.count;
      if (dialogueCount === undefined) throw new Error("Unable to count snapshot dialogue");
      // A task that is kept out takes its eligible title and summary along. Filter before
      // counting or capping.
      const eligibleTasks = `
        WITH excluded_tasks AS (
          SELECT DISTINCT ${EVENT_TASK("e")} AS task_id
          FROM session_events e
          WHERE e.session_id = ?1 AND e.sequence > ?2 AND e.sequence <= ?3
            AND json_type(e.envelope_json, '$.taskId') = 'text'
            AND ${KEEPS_TASK_OUT_OF_RECAPS(this.database, "e")}
          UNION
          -- A task from before the Reset can still end after it.
          SELECT json_extract(envelope_json, '$.taskId') FROM session_events
          WHERE session_id = ?1 AND event_type = 'TaskAccepted' AND sequence <= ?2
        ), task_events AS (
            SELECT sequence, event_type, envelope_json,
                   json_extract(envelope_json, '$.taskId') AS task_id
            FROM session_events
            WHERE session_id = ?1 AND sequence > ?2 AND sequence <= ?3
              AND event_type IN (
                'TaskAccepted', 'TaskProgress', 'TaskQuestion', 'TaskApprovalRequired',
                'TaskCompleted', 'TaskFailed', 'TaskCancelled'
              )
              AND json_type(envelope_json, '$.taskId') = 'text'
              AND json_extract(envelope_json, '$.ingestionPolicy') IS NOT 'exclude'
              AND json_extract(envelope_json, '$.taskId') NOT IN (SELECT task_id FROM excluded_tasks)
          )`;
      const taskRows = this.database
        .query<TaskSnapshotRow, [string, number, number, number]>(`
          ${eligibleTasks}, latest_tasks AS (
            SELECT task_id, MAX(sequence) AS latest_sequence
            FROM task_events
            GROUP BY task_id
            ORDER BY latest_sequence DESC, task_id
            LIMIT ?
          )
          SELECT latest.task_id, latest.latest_sequence, current.event_type,
                 (
                   SELECT json_extract(accepted.envelope_json, '$.payload.title')
                   FROM task_events accepted
                   WHERE accepted.task_id = latest.task_id
                     AND accepted.event_type = 'TaskAccepted'
                   ORDER BY accepted.sequence
                   LIMIT 1
                 ) AS title,
                 CASE current.event_type
                   WHEN 'TaskCompleted'
                   THEN json_extract(current.envelope_json, '$.payload.summary')
                   ELSE NULL
                 END AS summary
          FROM latest_tasks latest
          JOIN task_events current
            ON current.task_id = latest.task_id AND current.sequence = latest.latest_sequence
          ORDER BY latest.latest_sequence DESC, latest.task_id
        `)
        .all(
          request.voiceSessionId,
          boundary,
          session.last_event_sequence,
          CONTEXT_SNAPSHOT_LIMITS.tasks.maxItems,
        );
      if (later)
        for (const row of taskRows)
          if (isHiddenTask(this.database, request.voiceSessionId, row.task_id, later.callId))
            row.summary = null;
      for (const row of taskRows) {
        if (row.event_type !== "TaskFailed" && row.event_type !== "TaskCancelled") continue;
        const event = this.eventAt(request.voiceSessionId, row.latest_sequence);
        if (!isTaskEnd(event)) continue;
        const reason = whyEnded?.(event);
        // Without a reason the status says it all, but for work that nobody cancelled.
        const isStopped = event.type === "TaskCancelled" && event.payload.reason;
        if (reason || isStopped) row.summary = lateOutcome(event, reason) ?? null;
      }
      for (const row of taskRows)
        if (isHeld?.(row.task_id)) {
          row.event_type = "TaskProgress";
          row.summary = null;
        }
      // Fork admission needs the latest state of every eligible task, not
      // just those that fit in the presentation budget.
      const taskState = this.database
        .query<{ count: number; outstanding: number }, [string, number, number]>(`
          ${eligibleTasks}, latest AS (
            SELECT MAX(sequence) AS sequence FROM task_events GROUP BY task_id
          )
          SELECT COUNT(*) AS count, COUNT(*) FILTER (
            WHERE event_type NOT IN ('TaskCompleted','TaskFailed','TaskCancelled')
          ) AS outstanding FROM task_events JOIN latest USING(sequence)
        `)
        .get(request.voiceSessionId, boundary, session.last_event_sequence);
      if (!taskState) throw new Error("Unable to count snapshot tasks");
      const snapshot = this.buildContextSnapshot(
        request,
        boundary,
        session.last_event_sequence,
        dialogueRows,
        dialogueCount - (newestRows.length - dialogueRows.length),
        taskRows,
        taskState.count,
        cleared,
      );
      this.database
        .query(`
          INSERT INTO context_snapshots (
            snapshot_id, request_hash, voice_session_id, thread_generation, context_epoch,
            captured_through_sequence, snapshot_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          request.snapshotId,
          hash,
          request.voiceSessionId,
          request.expectedThreadGeneration,
          request.expectedContextEpoch,
          snapshot.capturedThroughSequence,
          JSON.stringify(snapshot),
          new Date().toISOString(),
        );
      return {
        duplicate: false,
        snapshot: this.markTurns(snapshot, cleared, later?.timeZone),
        allTasksTerminal: taskState.outstanding === 0 && !isHeld,
      };
    });
  }

  /** Rules saved from these turns of a session that were removed or changed since. */
  private savesOutdatedIn(id: string, turns: readonly { sequence: number }[]) {
    const shown = new Set(turns.map(({ sequence }) => sequence));
    return savesOutdated(
      this.database,
      ({ sessionId, sequence }) => sessionId === id && shown.has(sequence),
    );
  }

  /**
   * Says after which words of the owner some are missing, before which turn the voice said
   * something private, what was typed, what they spoke over, and from which of their words a rule was
   * saved that they have since removed in Settings.
   * The stored snapshot does not, because an older version could not read it.
   */
  private markTurns(
    snapshot: ContextSnapshot,
    cleared?: Cleared,
    timeZone?: string,
  ): ContextSnapshot {
    const turns = this.database
      .query<
        { eventId: string; sequence: number; isTyped: number; isSpokenOver: number | null },
        [string, string]
      >(`
        SELECT event_id AS eventId, sequence, envelope_json ->> '$.payload.spokenOver' AS isSpokenOver,
          event_type = 'TaskAccepted' OR event_type = 'AssistantTurnFinal'
            AND event_id NOT GLOB 'voice:*' AND ${EVENT_TASK("session_events")} IS NOT NULL AS isTyped
        FROM json_each(?2) turn
        JOIN session_events ON session_id = ?1 AND sequence = turn.value
      `)
      .all(
        snapshot.voiceSessionId,
        JSON.stringify(snapshot.dialogue.map(({ sequence }) => sequence)),
      );
    const marked = ownerTurnsBeforeHidden(
      this.database,
      snapshot.voiceSessionId,
      turns.map(({ eventId }) => eventId),
      { cleared, withTyped: true },
    );
    const events = new Map(turns.map((turn) => [turn.sequence, turn]));
    const isAfterHidden = turnsAfterHidden(
      this.database,
      snapshot.voiceSessionId,
      snapshot.dialogue,
    );
    const clock = clockIn(timeZone);
    const outdated = this.savesOutdatedIn(snapshot.voiceSessionId, turns);
    return {
      ...snapshot,
      dialogue: snapshot.dialogue.map((turn) => {
        const { eventId, isTyped, isSpokenOver } = events.get(turn.sequence)!;
        const rules = (became: "removed" | "changed") => {
          const saves = savedFrom(turn, outdated, became);
          return (
            saves.length > 0 &&
            Object.assign(
              { count: saves.length, at: clock.span(saves.map(({ at }) => at)) },
              saves.some(({ words }) => words.length > 1) && { isInParts: true as const },
            )
          );
        };
        const removed = rules("removed");
        const changed = rules("changed");
        return Object.assign(
          {},
          turn,
          marked.has(eventId) && { laterWordsNotShown: true },
          isAfterHidden.has(turn) && { hiddenReplyBefore: true },
          isTyped && { typed: true },
          isSpokenOver && { spokenOver: true },
          removed && { rulesRemoved: removed },
          changed && { rulesChanged: changed },
        );
      }),
    };
  }

  restoreContextSnapshot(input: unknown, resumedConnectionEpoch?: number): ContextSnapshot {
    const request = contextSnapshotRequestSchema.parse(input);
    const hash = snapshotRequestHash(request);
    return this.transaction(() => {
      // A device can resume its in-flight voice call. Verify the current binding and epoch
      // while preserving the hash of the snapshot originally supplied to the provider.
      this.assertContextSnapshotRequest({
        ...request,
        connectionEpoch: resumedConnectionEpoch ?? request.connectionEpoch,
      });
      const row = this.database
        .query<ContextSnapshotRow, [string]>(`
          SELECT request_hash, snapshot_json FROM context_snapshots WHERE snapshot_id = ?
        `)
        .get(request.snapshotId);
      if (row === null) throw new Error(`Unknown context snapshot ${request.snapshotId}`);
      if (row.request_hash !== hash) throw new Error(`snapshot_id_reuse: ${request.snapshotId}`);
      return contextSnapshotSchema.parse(JSON.parse(row.snapshot_json));
    });
  }

  private assertContextSnapshotRequest(request: ContextSnapshotRequest): {
    session: SessionRow;
    boundary: number;
  } {
    const session = this.session(request.voiceSessionId);
    if (session.connection_epoch !== request.connectionEpoch)
      throw new Error(
        `Stale connection epoch ${request.connectionEpoch}; current epoch is ${session.connection_epoch}`,
      );
    const row = this.database
      .query<
        { thread_generation: number; context_epoch: number; context_start_sequence: number | null },
        [string]
      >(`
        SELECT thread_generation, context_epoch, context_start_sequence
        FROM operator_thread_bindings
        WHERE voice_session_id = ? AND lane = 'work' AND status = 'active'
      `)
      .get(request.voiceSessionId);
    if (row === null)
      throw new Error(`Session ${request.voiceSessionId} has no active OpenCode binding`);
    if (
      row.thread_generation !== request.expectedThreadGeneration ||
      row.context_epoch !== request.expectedContextEpoch
    )
      throw new Error(
        `Stale context generation ${request.expectedThreadGeneration}/${request.expectedContextEpoch}; current generation is ${row.thread_generation}/${row.context_epoch}`,
      );
    if (row.context_start_sequence === null)
      throw new Error(
        `Context boundary is unavailable for migrated generation ${row.thread_generation}/${row.context_epoch}`,
      );
    if (row.context_start_sequence > session.last_event_sequence)
      throw new Error("Context boundary exceeds the committed session timeline");
    return { session, boundary: row.context_start_sequence };
  }

  /**
   * The turns that are part of the conversation after one event and up to another, the one said last
   * first. With `withTyped`, what the owner typed is there as well.
   */
  private *turnsInside(
    sessionId: string,
    after: number,
    through: number,
    { cleared, withTyped = false }: TurnsRead,
  ) {
    const rows = this.database
      .query<DialogueSnapshotRow, [string, number, number]>(`
        SELECT e.envelope_json FROM session_events e
        WHERE e.session_id = ? AND e.sequence > ? AND e.sequence <= ? AND ${isDialogue(this.database)}
          ${withTyped ? "" : "AND e.event_type <> 'TaskAccepted'"}
        ORDER BY e.sequence DESC
      `)
      .iterate(sessionId, after, through);
    const events = function* () {
      for (const row of rows) yield parseEventEnvelope(JSON.parse(row.envelope_json));
    };
    for (const event of inSpokenOrder(this.database, sessionId, events())) {
      const turn = asTurn(event);
      if (turn && !cleared?.hides(event)) yield turn;
    }
  }

  /** The newest of them. */
  private newestTurnsInside(
    sessionId: string,
    after: number,
    through: number,
    limit: number,
    read: TurnsRead,
  ): Turn[] {
    const newestFirst: Turn[] = [];
    for (const turn of this.turnsInside(sessionId, after, through, read))
      if (newestFirst.push(turn) >= limit) break;
    return newestFirst;
  }

  /** The latest turn of the caller's before one of the turns up to another event. */
  private userTurnBefore(
    turn: number,
    sessionId: string,
    after: number,
    through: number,
    read: TurnsRead,
  ): Turn | undefined {
    let isBefore = false;
    for (const event of this.turnsInside(sessionId, after, through, read)) {
      if (isBefore && event.type === "UserTurnFinal") return event;
      isBefore ||= event.sequence === turn;
    }
  }

  private buildContextSnapshot(
    request: ContextSnapshotRequest,
    boundary: number,
    capturedThroughSequence: number,
    dialogueEvents: Turn[],
    dialogueCount: number,
    taskRows: TaskSnapshotRow[],
    taskCount: number,
    cleared?: Cleared,
  ): ContextSnapshot {
    const { maxItems, ...limits } = CONTEXT_SNAPSHOT_LIMITS.dialogue;
    const newest = dialogueEvents.slice(0, maxItems);
    // The notes about rules that no longer hold as they were saved take their room from the words.
    const noted = new Set(
      this.savesOutdatedIn(request.voiceSessionId, newest).flatMap(({ became, words }) =>
        words.map(({ sequence }) => `${sequence} ${became}`),
      ),
    );
    const maxUtf8Bytes = limits.maxUtf8Bytes - noted.size * RULES_NOTE_BYTES;
    const dialogue: ContextSnapshot["dialogue"] = [];
    let dialogueBytes = 0;
    const shortened = new Set<ContextSnapshot["dialogue"][number]>();
    for (const event of newest) {
      const remaining = maxUtf8Bytes - dialogueBytes;
      if (remaining <= 0) break;
      const text = cutUtf8(event.payload.text, remaining);
      if (!text && event.payload.text) break;
      const item = {
        sequence: event.sequence,
        role: event.type === "UserTurnFinal" ? ("user" as const) : ("assistant" as const),
        text,
      };
      if (text !== event.payload.text) shortened.add(item);
      dialogue.push(item);
      dialogueBytes += utf8Bytes(text);
    }
    // The budget can cut between a question and its answer. Leave the answer out with it, or make
    // room for the question if everything here answers it.
    const oldest = dialogue.at(-1);
    const question =
      oldest?.role === "assistant" &&
      this.userTurnBefore(
        oldest.sequence,
        request.voiceSessionId,
        boundary,
        capturedThroughSequence,
        { cleared, withTyped: true },
      );
    if (question) {
      const oldestUser = dialogue.findLastIndex(({ role }) => role === "user");
      if (oldestUser >= 0) dialogue.length = oldestUser + 1;
      else {
        const text = cutUtf8(question.payload.text, maxUtf8Bytes / 2);
        const asked = { sequence: question.sequence, role: "user" as const, text };
        if (text !== question.payload.text) shortened.add(asked);
        dialogue.length = Math.min(dialogue.length, maxItems - 1);
        let room = dialogue.reduce(
          (left, item) => left - utf8Bytes(item.text),
          maxUtf8Bytes - utf8Bytes(text),
        );
        while (room < 0) {
          const answer = dialogue.pop()!;
          room += utf8Bytes(answer.text);
          const start = cutUtf8(answer.text, room);
          if (!start) continue;
          const item = { ...answer, text: start };
          shortened.add(item);
          dialogue.push(item);
          room -= utf8Bytes(start);
        }
        dialogue.push(asked);
      }
      dialogueBytes = dialogue.reduce((total, { text }) => total + utf8Bytes(text), 0);
    }
    const dialogueTruncated =
      dialogueCount - dialogue.length + dialogue.filter((item) => shortened.has(item)).length;

    const tasks: ContextSnapshot["tasks"] = [];
    let taskBytes = 0;
    let taskTruncated = taskCount - taskRows.length;
    for (const [index, candidate] of taskRows.entries()) {
      if (tasks.length >= CONTEXT_SNAPSHOT_LIMITS.tasks.maxItems) {
        taskTruncated += taskRows.length - index;
        break;
      }
      let remaining = CONTEXT_SNAPSHOT_LIMITS.tasks.maxUtf8Bytes - taskBytes;
      const item: ContextSnapshot["tasks"][number] = {
        sequence: candidate.latest_sequence,
        status:
          candidate.event_type === "TaskProgress"
            ? "active"
            : candidate.event_type === "TaskQuestion"
              ? "waiting_for_question"
              : candidate.event_type === "TaskApprovalRequired"
                ? "waiting_for_approval"
                : candidate.event_type === "TaskCompleted"
                  ? "completed"
                  : candidate.event_type === "TaskFailed"
                    ? "failed"
                    : candidate.event_type === "TaskCancelled"
                      ? "cancelled"
                      : "accepted",
      };
      let clipped = false;
      if (candidate.title !== null && remaining > 0) {
        const title = cutUtf8(candidate.title, remaining);
        item.title = title;
        remaining -= utf8Bytes(title);
        clipped ||= title !== candidate.title;
      }
      if (candidate.summary !== null && remaining > 0) {
        const summary = cutUtf8(candidate.summary, remaining);
        item.summary = summary;
        remaining -= utf8Bytes(summary);
        clipped ||= summary !== candidate.summary;
      } else if (candidate.summary !== null) clipped = true;
      if (clipped) taskTruncated += 1;
      taskBytes = CONTEXT_SNAPSHOT_LIMITS.tasks.maxUtf8Bytes - remaining;
      tasks.push(item);
    }

    return contextSnapshotSchema.parse({
      schemaVersion: CONTEXT_SNAPSHOT_SCHEMA_VERSION,
      snapshotId: request.snapshotId,
      voiceSessionId: request.voiceSessionId,
      threadGeneration: request.expectedThreadGeneration,
      contextEpoch: request.expectedContextEpoch,
      capturedThroughSequence,
      tag: "overseer_context_snapshot",
      possiblyStale: true,
      dialogue,
      tasks,
      metrics: {
        dialogue: {
          ...CONTEXT_SNAPSHOT_LIMITS.dialogue,
          includedItems: dialogue.length,
          includedUtf8Bytes: dialogueBytes,
          truncatedItems: dialogueTruncated,
        },
        tasks: {
          ...CONTEXT_SNAPSHOT_LIMITS.tasks,
          includedItems: tasks.length,
          includedUtf8Bytes: taskBytes,
          truncatedItems: taskTruncated,
        },
      },
    });
  }

  enqueueClientDelivery(input: unknown): { duplicate: boolean; delivery: ClientDelivery } {
    const request = clientDeliveryEnqueueSchema.parse(input);
    return this.transaction(() => this.enqueueClientDeliveryInside(request));
  }

  /**
   * `candidateId` names what a late delivery carries. It is stored with the payload, which a client
   * gets without it.
   */
  private enqueueClientDeliveryInside(
    request: ClientDeliveryEnqueue,
    candidateId?: string,
  ): {
    duplicate: boolean;
    delivery: ClientDelivery;
  } {
    const binding = this.assertClientDeliveryFence(request);
    this.assertClientDeliveryPayload(request, binding);
    const existing = this.database
      .query<ClientDeliveryRow, [string]>("SELECT * FROM client_deliveries WHERE delivery_id = ?")
      .get(request.deliveryId);
    if (existing) {
      const delivery = this.mapClientDelivery(existing);
      if (
        delivery.voiceSessionId !== request.voiceSessionId ||
        delivery.recipientId !== request.recipientId ||
        delivery.owner !== request.owner ||
        delivery.connectionEpoch !== request.connectionEpoch ||
        delivery.threadGeneration !== request.expectedThreadGeneration ||
        delivery.contextEpoch !== request.expectedContextEpoch ||
        JSON.stringify(delivery.payload) !== JSON.stringify(request.payload)
      )
        throw new Error(`Client delivery ID ${request.deliveryId} was reused`);
      return { duplicate: true, delivery };
    }
    const pending = this.database
      .query<{ count: number }, [string, string, number]>(`
          SELECT COUNT(*) AS count FROM client_deliveries
          WHERE session_id = ? AND recipient_id = ? AND connection_epoch = ?
            AND acknowledged_at IS NULL
        `)
      .get(request.voiceSessionId, request.recipientId, request.connectionEpoch)?.count;
    if ((pending ?? 0) >= CLIENT_DELIVERY_LIMITS.maxPendingPerConnection)
      throw new Error("Client delivery pending bound reached");
    const cursor =
      (this.database
        .query<{ cursor: number }, [string, string, number]>(`
            SELECT COALESCE(MAX(cursor), 0) AS cursor FROM client_deliveries
            WHERE session_id = ? AND recipient_id = ? AND connection_epoch = ?
          `)
        .get(request.voiceSessionId, request.recipientId, request.connectionEpoch)?.cursor ?? 0) +
      1;
    const createdAt = new Date().toISOString();
    const delivery = clientDeliverySchema.parse({
      schemaVersion: CLIENT_DELIVERY_SCHEMA_VERSION,
      deliveryId: request.deliveryId,
      voiceSessionId: request.voiceSessionId,
      recipientId: request.recipientId,
      owner: request.owner,
      connectionEpoch: request.connectionEpoch,
      threadGeneration: binding.threadGeneration,
      contextEpoch: binding.contextEpoch,
      cursor,
      payload: request.payload,
      createdAt,
    });
    this.database
      .query(`
          INSERT INTO client_deliveries (
            delivery_id, session_id, recipient_id, owner, connection_epoch,
            thread_generation, context_epoch, cursor, kind, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
      .run(
        delivery.deliveryId,
        delivery.voiceSessionId,
        delivery.recipientId,
        delivery.owner,
        delivery.connectionEpoch,
        delivery.threadGeneration,
        delivery.contextEpoch,
        delivery.cursor,
        delivery.payload.kind,
        JSON.stringify({ ...delivery.payload, ...(candidateId && { candidateId }) }),
        delivery.createdAt,
      );
    return { duplicate: false, delivery: this.handOut(delivery, candidateId) };
  }

  recoverPendingLateOutcomeDeliveries(input: unknown): ClientDelivery[] {
    const request = clientDeliveryReadSchema.parse(input);
    return this.transaction(() => {
      const binding = this.assertClientDeliveryFence(request);
      const rows = this.database
        .query<ClientDeliveryRow, [string, string, string, number, number, number]>(`
          SELECT * FROM client_deliveries
          WHERE session_id = ? AND recipient_id = ? AND owner = ?
            AND thread_generation = ? AND context_epoch = ?
            AND kind = 'late_outcome' AND acknowledged_at IS NULL
          ORDER BY created_at, delivery_id
          LIMIT ?
        `)
        .all(
          request.voiceSessionId,
          request.recipientId,
          request.owner,
          binding.threadGeneration,
          binding.contextEpoch,
          CLIENT_DELIVERY_LIMITS.maxPendingPerConnection,
        );
      const currentPending =
        this.database
          .query<{ count: number }, [string, string, number]>(`
          SELECT COUNT(*) AS count FROM client_deliveries
          WHERE session_id = ? AND recipient_id = ? AND connection_epoch = ?
            AND acknowledged_at IS NULL
        `)
          .get(request.voiceSessionId, request.recipientId, request.connectionEpoch)?.count ?? 0;
      const moving = rows.filter((row) => row.connection_epoch !== request.connectionEpoch);
      if (currentPending + moving.length > CLIENT_DELIVERY_LIMITS.maxPendingPerConnection)
        throw new Error("Client delivery pending bound reached during late outcome recovery");
      let cursor =
        this.database
          .query<{ cursor: number }, [string, string, number]>(`
            SELECT COALESCE(MAX(cursor), 0) AS cursor FROM client_deliveries
            WHERE session_id = ? AND recipient_id = ? AND connection_epoch = ?
          `)
          .get(request.voiceSessionId, request.recipientId, request.connectionEpoch)?.cursor ?? 0;
      for (const row of moving) {
        cursor += 1;
        const updated = this.database
          .query(`
            UPDATE client_deliveries SET connection_epoch = ?, cursor = ?
            WHERE delivery_id = ? AND acknowledged_at IS NULL
          `)
          .run(request.connectionEpoch, cursor, row.delivery_id);
        if (updated.changes !== 1) throw new Error("Late outcome delivery changed concurrently");
      }
      return this.database
        .query<ClientDeliveryRow, [string, string, number, number, number]>(`
          SELECT * FROM client_deliveries
          WHERE session_id = ? AND recipient_id = ? AND connection_epoch = ?
            AND cursor > ? AND kind = 'late_outcome' AND acknowledged_at IS NULL
          ORDER BY cursor
          LIMIT ?
        `)
        .all(
          request.voiceSessionId,
          request.recipientId,
          request.connectionEpoch,
          request.afterCursor,
          CLIENT_DELIVERY_LIMITS.maxBatch,
        )
        .map((row) => this.mapClientDelivery(row));
    });
  }

  /**
   * What the app has not confirmed yet. It counts as of the present thread if that goes on from the
   * one that it was sent in, but nothing from before a Reset does.
   */
  clientDeliveries(input: unknown): ClientDeliveryBatch {
    const request = clientDeliveryReadSchema.parse(input);
    const binding = this.assertClientDeliveryFence(request);
    const { from } = generationsSinceReset(
      this.database,
      request.voiceSessionId,
      binding.threadGeneration,
    );
    const isEarlier = (generation: number) =>
      generation >= from && generation < binding.threadGeneration;
    const receipt = this.database
      .query<ClientDeliveryReceiptRow, [string, string, number]>(`
        SELECT * FROM client_delivery_receipts
        WHERE session_id = ? AND recipient_id = ? AND connection_epoch = ?
      `)
      .get(request.voiceSessionId, request.recipientId, request.connectionEpoch);
    const acknowledgedThroughCursor =
      receipt &&
      receipt.owner === request.owner &&
      receipt.connection_epoch === request.connectionEpoch &&
      (isEarlier(receipt.thread_generation) ||
        (receipt.thread_generation === binding.threadGeneration &&
          receipt.context_epoch === binding.contextEpoch))
        ? receipt.through_cursor
        : 0;
    const deliveries = this.database
      .query<ClientDeliveryRow, [string, string, number, number, number]>(`
        SELECT * FROM client_deliveries
        WHERE session_id = ? AND recipient_id = ? AND connection_epoch = ?
          AND cursor > ? AND acknowledged_at IS NULL
        ORDER BY cursor
        LIMIT ?
      `)
      .all(
        request.voiceSessionId,
        request.recipientId,
        request.connectionEpoch,
        request.afterCursor,
        CLIENT_DELIVERY_LIMITS.maxBatch,
      )
      .map((row) => {
        const delivery = this.mapClientDelivery(row);
        return isEarlier(row.thread_generation) ? asOfThread(delivery, binding) : delivery;
      });
    return clientDeliveryBatchSchema.parse({
      schemaVersion: CLIENT_DELIVERY_SCHEMA_VERSION,
      voiceSessionId: request.voiceSessionId,
      recipientId: request.recipientId,
      owner: request.owner,
      connectionEpoch: request.connectionEpoch,
      threadGeneration: binding.threadGeneration,
      contextEpoch: binding.contextEpoch,
      afterCursor: request.afterCursor,
      acknowledgedThroughCursor,
      throughCursor: Math.max(
        request.afterCursor,
        acknowledgedThroughCursor,
        deliveries.at(-1)?.cursor ?? 0,
      ),
      deliveries,
    });
  }

  acknowledgeClientDelivery(input: unknown): ClientDeliveryReceipt {
    const request = clientDeliveryAckSchema.parse(input);
    return this.transaction(() => {
      const binding = this.assertClientDeliveryFence(request);
      const maximum = this.database
        .query<{ cursor: number | null }, [string, string, number]>(`
          SELECT MAX(cursor) AS cursor FROM client_deliveries
          WHERE session_id = ? AND recipient_id = ? AND connection_epoch = ?
        `)
        .get(request.voiceSessionId, request.recipientId, request.connectionEpoch)?.cursor;
      if (maximum === null || maximum === undefined || request.throughCursor > maximum)
        throw new Error(`Invalid client delivery acknowledgement ${request.throughCursor}`);
      const acknowledgedAt = new Date().toISOString();
      this.database
        .query(`
          UPDATE client_deliveries SET acknowledged_at = COALESCE(acknowledged_at, ?)
          WHERE session_id = ? AND recipient_id = ? AND connection_epoch = ? AND cursor <= ?
            AND acknowledged_at IS NULL
        `)
        .run(
          acknowledgedAt,
          request.voiceSessionId,
          request.recipientId,
          request.connectionEpoch,
          request.throughCursor,
        );
      this.database
        .query(`
          INSERT INTO client_delivery_receipts (
            session_id, recipient_id, owner, connection_epoch, thread_generation,
            context_epoch, through_cursor, acknowledged_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(session_id, recipient_id, connection_epoch) DO UPDATE SET
            owner = excluded.owner,
            thread_generation = excluded.thread_generation,
            context_epoch = excluded.context_epoch,
            acknowledged_at = CASE
              WHEN client_delivery_receipts.through_cursor >= excluded.through_cursor
                THEN client_delivery_receipts.acknowledged_at
              ELSE excluded.acknowledged_at
            END,
            through_cursor = MAX(client_delivery_receipts.through_cursor, excluded.through_cursor)
        `)
        .run(
          request.voiceSessionId,
          request.recipientId,
          request.owner,
          request.connectionEpoch,
          binding.threadGeneration,
          binding.contextEpoch,
          request.throughCursor,
          acknowledgedAt,
        );
      const row = this.database
        .query<ClientDeliveryReceiptRow, [string, string, number]>(`
          SELECT * FROM client_delivery_receipts
          WHERE session_id = ? AND recipient_id = ? AND connection_epoch = ?
        `)
        .get(request.voiceSessionId, request.recipientId, request.connectionEpoch);
      if (!row) throw new Error("Client delivery receipt was not persisted");
      return this.mapClientDeliveryReceipt(row);
    });
  }

  acknowledge(clientId: string, sessionId: string, throughSequence: number): number {
    if (Number.isSafeInteger(throughSequence) && throughSequence >= 0) {
      const advanced = this.database
        .query<{ through_sequence: number }, [string, number, string, string, number]>(`
          INSERT INTO client_cursors (client_id, session_id, through_sequence, updated_at)
          SELECT ?, session_id, ?, ? FROM sessions WHERE session_id = ? AND last_event_sequence >= ?
          ON CONFLICT(client_id, session_id) DO UPDATE SET
            through_sequence = excluded.through_sequence, updated_at = excluded.updated_at
          WHERE excluded.through_sequence > client_cursors.through_sequence
          RETURNING through_sequence
        `)
        .get(clientId, throughSequence, new Date().toISOString(), sessionId, throughSequence);
      if (advanced) return advanced.through_sequence;
      const current = this.database
        .query<{ through_sequence: number }, [string, string]>(
          "SELECT through_sequence FROM client_cursors WHERE client_id = ? AND session_id = ?",
        )
        .get(clientId, sessionId);
      if (current && current.through_sequence >= throughSequence) return current.through_sequence;
    }
    this.session(sessionId); // Preserve the unknown/deleted session errors.
    throw new Error(`Invalid acknowledgement ${throughSequence}`);
  }

  private assertClientDeliveryFence(
    request:
      | ClientDeliveryEnqueue
      | ClientDeliveryRead
      | ClientDeliveryAck
      | LateOutcomeRecoveryRequest,
  ): OperatorGeneration {
    const session = this.database
      .query<ClientDeliverySessionRow, [string]>(`
        SELECT owner, android_device_id, connection_epoch FROM sessions WHERE session_id = ?
      `)
      .get(request.voiceSessionId);
    if (!session) throw new Error(`Unknown session ${request.voiceSessionId}`);
    if (session.owner !== request.owner) throw new Error("Client delivery owner mismatch");
    if (session.connection_epoch !== request.connectionEpoch)
      throw new Error(
        `Stale connection epoch ${request.connectionEpoch}; current epoch is ${session.connection_epoch}`,
      );
    if (request.owner === "android") {
      if (
        !session.android_device_id ||
        request.recipientId !== `android:${session.android_device_id}`
      )
        throw new Error("Client delivery recipient is not the owning Android device");
    } else if (session.android_device_id !== null)
      throw new Error("Client delivery desktop recipient cannot own an Android session");
    const binding = this.operatorGeneration(request.voiceSessionId);
    if (!binding) throw new Error(`Session ${request.voiceSessionId} has no active binding`);
    if (binding.threadGeneration !== request.expectedThreadGeneration)
      throw new Error("Stale client delivery thread generation");
    if (binding.contextEpoch !== request.expectedContextEpoch)
      throw new Error("Stale client delivery context epoch");
    return binding;
  }

  private assertClientDeliveryPayload(
    request: ClientDeliveryEnqueue,
    binding: OperatorGeneration,
  ): void {
    if (request.payload.kind === "voice_update_batch") {
      const batch = request.payload.batch;
      if (
        batch.voiceSessionId !== request.voiceSessionId ||
        batch.threadGeneration !== binding.threadGeneration ||
        batch.contextEpoch !== binding.contextEpoch ||
        batch.connectionEpoch !== request.connectionEpoch
      )
        throw new Error("Voice update batch does not match the client delivery fence");
    }
  }

  /**
   * Told of a late result as it is handed out to a client, before the client has it. The runtime
   * limits the call that hears it.
   */
  onLateResult: (sessionId: string, result: LateResult) => void = () => {};

  /**
   * The tasks whose result a late delivery carries. A delivery stored by an earlier version, or
   * enqueued by another route, names no candidate, so there its words find every task that it can
   * be of. One from before a Reset is not among them: it can limit nothing that was said since.
   */
  lateResultTasks(sessionId: string, { candidateId, information }: LateResult): string[] {
    const { through } = readCleared(this.database, sessionId);
    return this.database
      .query<{ taskId: string }, [string, string, number]>(`
        SELECT task_id AS taskId FROM late_outcome_candidates
        WHERE session_id = ? AND ${candidateId ? "candidate_id" : "information"} = ?
          AND terminal_event_sequence > ?
      `)
      .all(sessionId, candidateId ?? information, through)
      .map(({ taskId }) => taskId);
  }

  /** Every delivery that a client is given passes here. */
  private handOut(delivery: ClientDelivery, candidateId?: string): ClientDelivery {
    if (delivery.payload.kind === "late_outcome")
      this.onLateResult(delivery.voiceSessionId, {
        candidateId,
        information: delivery.payload.outcome.information,
      });
    return delivery;
  }

  private mapClientDelivery(row: ClientDeliveryRow): ClientDelivery {
    const { candidateId, ...payload } = JSON.parse(row.payload_json) as { candidateId?: string };
    return this.handOut(
      clientDeliverySchema.parse({
        schemaVersion: CLIENT_DELIVERY_SCHEMA_VERSION,
        deliveryId: row.delivery_id,
        voiceSessionId: row.session_id,
        recipientId: row.recipient_id,
        owner: row.owner,
        connectionEpoch: row.connection_epoch,
        threadGeneration: row.thread_generation,
        contextEpoch: row.context_epoch,
        cursor: row.cursor,
        payload,
        createdAt: row.created_at,
      }),
      candidateId,
    );
  }

  private mapClientDeliveryReceipt(row: ClientDeliveryReceiptRow): ClientDeliveryReceipt {
    return clientDeliveryReceiptSchema.parse({
      voiceSessionId: row.session_id,
      recipientId: row.recipient_id,
      owner: row.owner,
      connectionEpoch: row.connection_epoch,
      expectedThreadGeneration: row.thread_generation,
      expectedContextEpoch: row.context_epoch,
      throughCursor: row.through_cursor,
      receipt: "local_client",
      acknowledgedAt: row.acknowledged_at,
    });
  }

  quickCheck(): string {
    return (
      this.database.query<{ quick_check: string }, []>("PRAGMA quick_check").get()?.quick_check ??
      "missing"
    );
  }

  sessionOwner(sessionId: string): Extract<SessionOwner, "desktop" | "android"> {
    this.session(sessionId);
    const value = latestSessionOwner(this.database, sessionId);
    if (value !== "desktop" && value !== "android")
      throw new Error("Session is not owned by an authenticated client");
    return value;
  }

  pendingTaskRequest(
    sessionId: string,
    taskId: string,
  ): { requestId: string; kind: "question" | "approval" } | null {
    this.session(sessionId);
    const pending = this.projectedTaskRequest(sessionId, taskId);
    return pending ? { requestId: pending.requestId, kind: pending.kind } : null;
  }

  /** The question or approval a task still waits on. */
  projectedTaskRequest(sessionId: string, taskId: string) {
    return openTaskRequest(this.database, sessionId, taskId);
  }

  private session(sessionId: string): SessionRow {
    const row = this.database
      .query<SessionRow, [string]>(`
      SELECT session_id, provider, history_generation, last_event_sequence, connection_epoch
      FROM sessions WHERE session_id = ?
    `)
      .get(sessionId);
    if (row === null) {
      const deleted = this.database
        .query<{ tombstone_id: string }, [string]>(`
        SELECT tombstone_id FROM deletion_tombstones
        WHERE scope = 'session' AND target_session_id = ? LIMIT 1
      `)
        .get(sessionId);
      if (deleted !== null) throw new Error(`Deleted session ${sessionId}`);
      throw new Error(`Unknown session ${sessionId}`);
    }
    return row;
  }

  private appendEventInside(
    sessionId: string,
    connectionEpoch: number,
    draft: EventDraft,
    commandId?: string,
    allowFrozen = false,
  ): EventEnvelope {
    if (draft.source === "consult") throw new Error("Consult events are not persisted");
    if (!allowFrozen) this.assertSessionNotFrozenInside(sessionId);
    const session = this.session(sessionId);
    if (session.connection_epoch !== connectionEpoch) {
      throw new Error(
        `Stale connection epoch ${connectionEpoch}; current epoch is ${session.connection_epoch}`,
      );
    }
    const allocated = this.database
      .query<{ last_event_sequence: number }, [string, string, number]>(`
      UPDATE sessions
      SET last_event_sequence = last_event_sequence + 1, updated_at = ?
      WHERE session_id = ? AND connection_epoch = ?
      RETURNING last_event_sequence
    `)
      .get(new Date().toISOString(), sessionId, connectionEpoch);
    if (allocated === null) throw new Error(`Unable to allocate sequence for ${sessionId}`);

    const sendAgain =
      draft.type === "TaskFailed" && draft.taskId && this.typedRequest(draft.taskId)
        ? mayHaveActed(this.database, sessionId, draft.taskId)
          ? "check-first"
          : "safe"
        : undefined;
    const event = parseEventEnvelope({
      protocolVersion: 1,
      sessionId,
      provider: session.provider,
      connectionEpoch,
      sequence: allocated.last_event_sequence,
      eventId: draft.eventId,
      ...(draft.objectives?.length && { objectives: draft.objectives }),
      causationId: draft.causationId,
      commandId,
      taskId: draft.taskId,
      source: draft.source,
      ingestionPolicy: draft.ingestionPolicy,
      createdAt:
        draft.createdAt ??
        (draft.type === "SessionReady" && this.conversation.id
          ? connectionTime(this.database, sessionId)
          : new Date().toISOString()),
      type: draft.type,
      payload: sendAgain ? { ...draft.payload, sendAgain } : draft.payload,
    });
    const eventClass =
      event.type === "UserTurnFinal" ||
      event.type === "AssistantTurnFinal" ||
      event.type.startsWith("Task")
        ? "timeline"
        : "control";
    this.database
      .query(`
      INSERT INTO session_events (
        session_id, sequence, event_id, history_generation, protocol_version,
        connection_epoch, event_class, event_type, command_id, envelope_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
      .run(
        sessionId,
        event.sequence,
        event.eventId,
        session.history_generation,
        event.protocolVersion,
        event.connectionEpoch,
        eventClass,
        event.type,
        event.commandId ?? null,
        storeEvent(event),
        event.createdAt,
      );
    if (event.ingestionPolicy === "exclude" && this.conversation.id)
      settleIngestion(this.database, sessionId, event);
    return event;
  }

  private finalizeDeletionInside(deletionOperationId: string): CommitResult {
    const row = this.database
      .query<DeletionOperationRow, [string]>(
        "SELECT * FROM deletion_operations WHERE deletion_operation_id = ?",
      )
      .get(deletionOperationId);
    if (!row) throw new Error(`Unknown deletion operation ${deletionOperationId}`);
    if (row.state === "finalized") {
      const receipt = this.database
        .query<ReceiptRow, [string]>(`
          SELECT request_hash, state, outcome_json FROM command_receipts WHERE command_id = ?
        `)
        .get(row.command_id);
      if (!receipt || receipt.request_hash !== row.request_hash)
        throw new Error(`Missing finalized deletion receipt ${row.command_id}`);
      return {
        duplicate: true,
        outcome: JSON.parse(receipt.outcome_json) as CommandOutcome,
        events: [],
      };
    }
    if (row.state !== "backend-verified")
      throw new Error(`Deletion ${deletionOperationId} backend absence is not verified`);
    const frozen = this.database
      .query<DeletionOperationSessionRow, [string]>(`
        SELECT * FROM deletion_operation_sessions
        WHERE deletion_operation_id = ? ORDER BY session_id
      `)
      .all(deletionOperationId);
    if (frozen.length !== row.session_count)
      throw new Error("Frozen deletion session set is incomplete");
    for (const expected of frozen) {
      const current = this.session(expected.session_id);
      if (
        current.history_generation !== expected.history_generation ||
        current.last_event_sequence !== expected.deleted_through_sequence
      )
        throw new Error(
          `Frozen deletion session ${expected.session_id} changed before finalization`,
        );
    }

    const now = new Date().toISOString();
    if (row.global_scope === 1) {
      const generation = this.database
        .query<{ history_generation: number }, []>(`
          UPDATE authority_state SET history_generation = history_generation + 1
          WHERE singleton = 1 RETURNING history_generation
        `)
        .get()?.history_generation;
      if (generation === undefined) throw new Error("Unable to advance history generation");
      this.database
        .query(`
          INSERT INTO deletion_tombstones (
            tombstone_id, scope, target_session_id, history_generation,
            deleted_through_sequence, command_id, deleted_at
          ) VALUES (?, 'all', NULL, ?, NULL, ?, ?)
        `)
        .run(JSON.stringify(["all", row.command_id]), generation - 1, row.command_id, now);
    }

    purgeArchivedTranscripts(
      this.database,
      frozen.map((session) => session.session_id),
    );
    const events: EventEnvelope[] = [];
    for (const expected of frozen) {
      const current = this.session(expected.session_id);
      events.push(
        this.appendEventInside(
          expected.session_id,
          current.connection_epoch,
          {
            eventId: `${row.event_id}:deleted:${expected.session_id}`,
            source: "system",
            ingestionPolicy: "eligible",
            causationId: row.event_id,
            createdAt: now,
            type: "HistoryDeleted",
            payload:
              row.scope === "session"
                ? { scope: "session", targetSessionId: expected.session_id }
                : { scope: "all" },
          },
          row.command_id,
          true,
        ),
      );
      // A first attempt in another part was sent again from this one, and stays sent. "All" from a
      // phone takes only that phone's parts. Where every part goes, there is none to keep it in.
      if (row.global_scope === 0)
        this.database
          .query(`
            UPDATE session_events
            SET envelope_json = json_remove(envelope_json, '$.payload.sendAgain')
            WHERE event_type = 'TaskFailed' AND json_extract(envelope_json, '$.taskId') IN (
              SELECT envelope_json ->> '$.payload.repeats' FROM command_receipts WHERE session_id = ?)
          `)
          .run(expected.session_id);
      this.database
        .query(`
          UPDATE command_receipts
          SET envelope_json = NULL, content_erased_at = ?
          WHERE session_id = ?
        `)
        .run(now, expected.session_id);
      purgeDaemonToolApprovals(this.database, expected.session_id);
      purgeDaemonDrafts(this.database, expected.session_id);
      purgeDaemonReminderPauses(this.database, expected.session_id);
      purgeQuietPrepFailovers(this.database, expected.session_id);
      purgeDaemonReminderCreates(this.database, expected.session_id);
      purgeSessionPlans(this.database, expected.session_id);
      purgeObjectiveWake(this.database, expected.session_id);
      purgeCallEpisodes(this.database, expected.session_id);
      purgeCallRecords(this.database, expected.session_id);
      purgeContextPointers(this.database, expected.session_id);
      this.phoneErrands.purgeSession(expected.session_id);
      this.database
        .query(`
          INSERT INTO deletion_tombstones (
            tombstone_id, scope, target_session_id, history_generation,
            deleted_through_sequence, command_id, deleted_at
          ) VALUES (?, 'session', ?, ?, ?, ?, ?)
        `)
        .run(
          JSON.stringify(["session", row.command_id, expected.session_id]),
          expected.session_id,
          expected.history_generation,
          expected.deleted_through_sequence,
          row.command_id,
          now,
        );
      this.database.query("DELETE FROM sessions WHERE session_id = ?").run(expected.session_id);
    }
    listMissing(this.database);

    this.database
      .query(`
        UPDATE deletion_operations
        SET state = 'finalized', verified_count = target_count,
            failed_count = 0, indeterminate_count = 0,
            updated_at = ?, finalized_at = ?
        WHERE deletion_operation_id = ? AND state = 'backend-verified'
      `)
      .run(now, now, deletionOperationId);
    this.database
      .query("DELETE FROM deletion_operation_targets WHERE deletion_operation_id = ?")
      .run(deletionOperationId);
    this.database
      .query("DELETE FROM deletion_operation_sessions WHERE deletion_operation_id = ?")
      .run(deletionOperationId);
    const finalized = this.deletionOperationInside(deletionOperationId)!;
    const outcome: CommandOutcome = {
      status: "succeeded",
      eventRefs: events.map((event) => ({
        sessionId: event.sessionId,
        sequence: event.sequence,
        eventId: event.eventId,
      })),
      deletionEvents: events,
      deletion: this.deletionOutcome(finalized),
    };
    const historyGeneration = this.database
      .query<{ history_generation: number }, []>(
        "SELECT history_generation FROM authority_state WHERE singleton = 1",
      )
      .get()?.history_generation;
    if (historyGeneration === undefined) throw new Error("Missing authority state");
    this.database
      .query(`
        INSERT INTO command_receipts (
          command_id, history_generation, session_id, protocol_version, command_type,
          request_hash, envelope_json, state, outcome_json, received_at, completed_at,
          content_erased_at
        ) VALUES (?, ?, ?, 1, ?, ?, NULL, 'succeeded', ?, ?, ?, ?)
      `)
      .run(
        row.command_id,
        historyGeneration,
        row.anchor_session_id,
        row.scope === "session" ? "HistoryDeleteSession" : "HistoryDeleteAll",
        row.request_hash,
        JSON.stringify(outcome),
        row.command_created_at,
        now,
        now,
      );
    return { duplicate: false, outcome, events };
  }
}
