import { mountBrainModel } from "@overseer/ui/operator-picker";
import { createVoiceDefaults, settingsScope, settingsScopeFeed } from "@overseer/ui/voice-defaults";
import { bindVoiceDefaults } from "@overseer/ui/voice-defaults-form";
import { sessionModelSchema, withoutApparition, apparitionFallback } from "@overseer/protocol";
import {
  showQuarantinedHistory,
  mountChatPreferences,
  mountChatTimeline,
  type ChatTimelineRow,
} from "@overseer/ui/chat";
import {
  createCaptionPresenter,
  createChatProjection,
  createHeldTasks,
  mountWorkStatus,
} from "@overseer/ui/chat-events";
import "@fontsource-variable/inter";
import "./desktop-app.css";
import "./ambient-app.css";
import "./analysis-mode-ui.css";
import "@overseer/ui/glass.css";
import "@overseer/ui/settings-workspace.css";
import { mountSettingsWorkspace } from "@overseer/ui/settings-workspace";
import "@overseer/ui/voice-orb.css";
import "./call-shell.css";
import type { EventEnvelope, SessionCatalogStatus, SessionCatalogItem } from "@overseer/protocol";
import {
  actionApprovalControlMessageSchema,
  analysisCompanionControlMessageSchema,
  analysisReadoutControlMessageSchema,
  analysisSelectResultControlMessageSchema,
  callCostUpdatedControlMessageSchema,
  computeCallConnectLatencyDeltas,
  draftCardControlMessageSchema,
  reminderPauseControlMessageSchema,
  reminderCreateControlMessageSchema,
  reminderMoveControlMessageSchema,
  isDaemonApprovalId,
  createOwningClientDeliveryController,
  defaultSettingsRecordSchema,
  dbToLinearGain,
  deletionPreviewResponseSchema,
  MAX_ATTACHMENT_FILES,
  owningClientSessionSchema,
  pluginsChangedControlMessageSchema,
  resolveVoiceOptionOutputGainDb,
  sessionCatalogItemSchema,
  sessionCatalogPageSchema,
  sessionCatalogStatusSchema,
  sessionDeletionStatusSchema,
  sessionPlanControlMessageSchema,
  sessionPlanMutationResultSchema,
  sessionPlanSuccessResultSchema,
  settingsCapabilitiesSchema,
  voiceCallEndedControlMessageSchema,
  clearVoiceNativeState,
  consumeVoiceNativeConfirmation,
  emptyVoiceNativeState,
  markVoiceNativeSpeechEpoch,
  receiveVoiceNativePending,
  voiceNativeCommand,
  voiceNativeDraftSchema,
} from "@overseer/protocol";
import type {
  ActionApprovalControlMessage,
  CallConnectLatencySample,
  CallConnectMode,
  CallConnectStageTimestamps,
  DraftCardControlMessage,
  ReminderPauseControlMessage,
  ReminderCreateControlMessage,
  ReminderMoveControlMessage,
  SettingsCapabilities,
  ClientDeliveryControlClientMessage,
  OwningClientSession,
} from "@overseer/protocol";
import {
  ArrowDown,
  ArrowUp,
  Square,
  FileText,
  LoaderCircle,
  Plus,
  X,
  callCostReceipt,
  dismissCallReceipt,
  publishUsageCall,
  createBtwControlClient,
  mountActionApprovalCard,
  analysisRequestElements,
  mountAnalysisCompanion,
  mountBtwDrawer,
  mountDraftCard,
  mountReminderPauseCard,
  parseBtwCommand,
  mountReminderCreateCard,
  mountReminderMoveCard,
  mountPausedReminders,
  mountPhoneCallPanel,
  mountPhoneInbox,
  mountPlanChecklistPanel,
  mountProblemReporter,
  mountReminderStrip,
  type PlanChecklistPanelApi,
} from "@overseer/ui";
import { enhanceNativeSelects, refreshEnhancedSelect } from "@overseer/ui/select-enhancer";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  composerAttachmentIds,
  type ComposerFenceFile,
  composerSendBlock,
  CONNECTION_CHANGED,
  expireComposerFiles,
} from "./attachment-policy.ts";
import {
  createDesktopPhoneCallLiveApi,
  startPhoneCallLivePolling,
} from "./desktop-phone-call-live.ts";
import { createDesktopPhoneInboxApi } from "./desktop-phone-inbox.ts";
import { createDesktopCommand, type ControlIdentity } from "./desktop-state.ts";
import { createCallMeter, createCallMute, createLayoutCarrier } from "./call-shell.ts";
import { desktopLookup, desktopWindowLookup, lookupCommand } from "./personal-lookup.ts";
import {
  VoiceOrb,
  type VoiceOrbActivity,
  type VoiceOrbPhase,
  isPointInsideOrb,
  readVoiceOrbBands,
} from "@overseer/ui";
import { createLateOutcomeClient } from "./late-outcome-client.ts";
import { createSpeechPlaybackProbe } from "./speech-playback.ts";
import { monitorDesktopSpeech, type DesktopSpeechMonitor } from "./desktop-speech.ts";
import { createSyntheticMicrophone, type SyntheticMicrophone } from "./synthetic-microphone.ts";
import { createVoiceBubbleClient } from "./voice-bubble-client.ts";
import {
  decodedBase64ByteLength,
  GEMINI_MAX_PLAYBACK_SOURCES,
  GEMINI_OUTPUT_SAMPLE_RATE,
  GenerationInFlightGate,
  PcmPlaybackTimeline,
  pcm16ToFloat,
} from "./gemini-media.ts";
import {
  createOpenAiEventChannel,
  liveInterruptInstruction,
  LiveContextMeter,
  LiveSpeakingState,
  liveAppendEvent,
} from "@overseer/provider-openai";
import {
  activateDesktopWarmPeer,
  waitForMicrophoneAccess,
  untilCallEnds,
  DesktopInstantConnectPrewarmer,
  hasInboundAudioStarted,
} from "./instant-connect-prewarm.ts";
import {
  clearSessionCursor,
  createNewSessionSelection,
  persistSessionSelection,
  readSessionCursor,
  resumeSessionSelection,
  sessionLifecycleLabel,
  writeSessionCursor,
  type SessionSelection,
} from "./session-library.ts";
import { commandChooser } from "./command-chooser.ts";
import { createAnalysisModeController, requireAnalysisState } from "./analysis-mode-ui.ts";
import { createAnalysisModeAudioGate } from "@overseer/ui/analysis-mode-audio-gate";
import { playAnalysisTransitionTone } from "@overseer/ui/analysis-mode-sound";
import { createAnalysisModeSwapQueue } from "@overseer/ui/analysis-mode-swap";
import { bindCamera } from "./camera-ui.ts";
import {
  createLiveVideoStatsPublisher,
  createLiveVideoTransport,
  type LiveVideoViewState,
} from "./live-video-transport.ts";
import {
  confirmDisplayMediaSelection,
  createRendererDisplayMediaSwitcher,
  displayMediaSourceKindLabel,
  formatScreenShareBadge,
} from "./display-media-picker.ts";
import {
  bindComputerUseButton,
  createComputerUseController,
  parseComputerUseStateMessage,
} from "./desktop-app-computer-use.ts";
import { windowKey, windowPicker } from "./window-picker.ts";
import type { MacEligibleWindow } from "./mac-snapshot.ts";
import { cameraSettingsForm } from "./camera-settings-form.ts";
import {
  phoneLinePersonasForPicker,
  phoneLineSettingsForm,
  privatePersonasForPicker,
  resolvePhoneLinePickerSelection,
  validateNewOwnerPhoneNumber,
  type PhoneLineDraft,
  type PhoneLinePersonaOption,
} from "./phone-line-settings-form.ts";
import { bindOwnerFaceEnrollment } from "./owner-enrollment.ts";
import { learningStatusRefresher } from "./learning-status.ts";
import { formatAppVersionLabel, type DesktopIdleSnapshot } from "./auto-update-coordinator.ts";
import {
  appendSessionCatalogPage,
  beginSessionCatalogLookup,
  beginSessionCatalogPage,
  beginSessionCatalogRefresh,
  canCommitSessionCatalogLookup,
  canCommitSessionCatalogPage,
  canCommitSessionCatalogRefresh,
  clearSessionCatalogLoadingMore,
  createSessionCatalogRequestFence,
  globalDeleteAllDecision,
  invalidateSessionCatalogPage,
  invalidateSessionCatalogLookup,
  isCurrentSessionCatalogPage,
  loadMoreVisible,
  resetSessionCatalog,
  SESSION_CATALOG_PAGE_LIMIT,
  setSelectedSessionRecord,
  type DesktopSessionCatalogState,
} from "./session-catalog.ts";

function element<T extends Element>(selector: string): T {
  const value = document.querySelector<T>(selector);
  if (!value) throw new Error(`Desktop element is missing: ${selector}`);
  return value;
}

const startButton = element<HTMLButtonElement>("#start-session");
const startButtonLabel = element<HTMLElement>("#start-session .voice-toggle__label");
const orbHost = element<HTMLElement>("#orb-host");
const voiceStage = element<HTMLElement>(".voice-stage");
const activeName = element<HTMLElement>("#halo-name");
const callState = element<HTMLElement>("#halo-state");
const interruptButton = element<HTMLButtonElement>("#interrupt-speech");
const cancelButton = element<HTMLButtonElement>("#cancel-task");
const statusLabel = element<HTMLElement>("#connection-status");
const analysisModeBanner = element<HTMLElement>("#analysis-mode-banner");
const analysisModeToggle = element<HTMLButtonElement>("#analysis-mode-toggle");
const analysisModeInspect = element<HTMLButtonElement>("#analysis-mode-inspect");
const analysisModeExit = element<HTMLButtonElement>("#analysis-mode-exit");
const analysisModeForget = element<HTMLButtonElement>("#analysis-mode-forget");
const analysisModeLive = element<HTMLElement>("#analysis-mode-live");
const analysisCompanionRoot = element<HTMLElement>("#analysis-companion-root");
const activityLabel = element<HTMLElement>("#activity-label");
const workStatus = mountWorkStatus(element<HTMLElement>("#work-status"), (text, busy) => {
  void bubbleClient.setWork(text, busy).catch(reportBubblePresentationError);
});
const timeline = element<HTMLElement>("#timeline");
const taskForm = element<HTMLFormElement>("#task-form");
const taskInput = element<HTMLTextAreaElement>("#task-input");
const sendTaskButton = element<HTMLButtonElement>("#send-task");
const addAttachmentButton = element<HTMLButtonElement>("#add-attachment");
const attachmentList = element<HTMLElement>("#attachment-list");
const jumpLatestButton = element<HTMLButtonElement>("#jump-latest");
const chatDrawer = element<HTMLElement>("#chat-drawer");
const chatDrawerToggle = element<HTMLButtonElement>("#chat-drawer-toggle");
const conversationContainer = element<HTMLElement>(".conversation");
const settingsPanel = element<HTMLElement>(".settings-panel");
document.body.append(settingsPanel);
const questionForm = element<HTMLFormElement>("#question");
const questionEyebrow = element<HTMLElement>("#question .eyebrow");
const questionFields = element<HTMLElement>("#question-fields");
const questionSubmit = element<HTMLButtonElement>("#question-submit");
const approval = element<HTMLElement>("#approval");
const approvalPrompt = element<HTMLElement>("#approval-prompt");
const voiceNativeDraft = element<HTMLElement>("#voice-native-draft");
const approveButton = element<HTMLButtonElement>("#approval-approve");
const denyButton = element<HTMLButtonElement>("#approval-deny");
async function respondToApproval(
  pending: { approvalId: string; taskId: string },
  decision: "approve" | "deny",
) {
  try {
    await sendCommand(
      "ApprovalRespond",
      { approvalId: pending.approvalId, decision },
      pending.taskId,
    );
  } catch (error) {
    showError(error);
    throw error;
  }
}
const actionApprovalRoot = element<HTMLElement>("#action-approval-root");
const actionApprovalCard = mountActionApprovalCard(actionApprovalRoot, respondToApproval);
const reminderPauseRoot = element<HTMLElement>("#reminder-pause-root");
const reminderPauseCard = mountReminderPauseCard(reminderPauseRoot, respondToApproval);
const reminderCreateRoot = element<HTMLElement>("#reminder-create-root");
const reminderCreateCard = mountReminderCreateCard(reminderCreateRoot, respondToApproval);
/** A daemon approval's receipt subject, by ID prefix, and what to say when it can't be verified. */
const DAEMON_LOOKUP_COPY = [
  [
    "daemon:reminder:",
    "Reminder pause",
    "Could not verify the pause. Check the reminder before trying again.",
  ],
  [
    "daemon:reminder-create:",
    "Reminder create",
    "Could not verify whether the reminder was created. Check your reminders before asking again.",
  ],
  [
    "daemon:reminder-move:",
    "Reminder move",
    "Could not verify whether the reminder was moved. Check your reminders before asking again.",
  ],
  [
    "daemon:coding:",
    "Coding approval",
    "Could not verify the coding approval decision. Check your coding jobs before trying again.",
  ],
] as const;
const reminderMoveRoot = element<HTMLElement>("#reminder-move-root");
const reminderMoveCard = mountReminderMoveCard(reminderMoveRoot, respondToApproval);
const draftCardRoot = element<HTMLElement>("#draft-card-root");
const draftCard = mountDraftCard(draftCardRoot, {
  async respond(pending, action) {
    try {
      await sendCommand(
        "DraftRespond",
        {
          draftId: pending.draftId,
          revision: pending.revision,
          revisionHash: pending.revisionHash,
          action,
        },
        pending.taskId,
      );
    } catch (error) {
      showError(error);
      throw error;
    }
  },
  async edit(pending, change) {
    try {
      await sendCommand(
        "DraftEdit",
        {
          draftId: pending.draftId,
          baseRevision: pending.revision,
          revisionHash: pending.revisionHash,
          ...change,
        },
        pending.taskId,
      );
    } catch (error) {
      showError(error);
      throw error;
    }
  },
});
const orb = new VoiceOrb({ size: 248, label: "Overseer voice activity" }).mount(orbHost);
const analysisCompanion = mountAnalysisCompanion(analysisCompanionRoot, {
  surface: "desktop",
  autoExpand: true,
  onExit: (options) => analysisMode.exit(options),
  callControls: {
    microphone: element<HTMLButtonElement>("#mute-microphone"),
    camera: element<HTMLButtonElement>("#camera-toggle"),
    screen: element<HTMLButtonElement>("#screen-share-toggle"),
    end: startButton,
    elapsed: element("#call-time"),
    cost: element("#call-cost"),
    requests: analysisRequestElements(document),
    running: () => running && !!identity,
    onAttention: () => setChatDrawer(true),
  },
  onAction: async (request) => {
    if (
      !running ||
      identity?.sessionId !== request.sessionId ||
      identity.connectionEpoch !== request.connectionEpoch
    )
      throw new Error("Stale session");
    const result = await window.overseer.control.send(request);
    if (!result.sent) throw new Error("Analysis action unavailable");
  },
  onSelect: async ({ requestId, analysisEpoch, turnId, view }) => {
    if (!running || !identity) throw new Error("No active voice session.");
    const sent = await window.overseer.control.send({
      type: "analysis-mode.select",
      requestId,
      analysisEpoch,
      turnId,
      ...(view !== undefined ? { view } : {}),
    });
    if (!sent.sent) {
      throw new Error(sent.reason ?? "Could not send selection to daemon.");
    }
  },
  onExpandedChange: (expanded) => {
    document.querySelector<HTMLElement>("main")!.inert = expanded;
    analysisMode.setCompanionExpanded(expanded);
  },
});
const analysisMode = createAnalysisModeController(
  {
    root: document.documentElement,
    pill: analysisModeBanner,
    toggleButton: analysisModeToggle,
    inspectButton: analysisModeInspect,
    exitButton: analysisModeExit,
    forgetButton: analysisModeForget,
    liveRegion: analysisModeLive,
  },
  {
    onInspectToggle() {
      analysisCompanion.toggleExpanded();
    },
    async onEnter() {
      if (!identity) throw new Error("No active voice session.");
      const { sessionId, connectionEpoch } = identity;
      const result = await window.overseer.setAnalysisMode({
        sessionId,
        connectionEpoch,
        active: true,
      });
      try {
        if (!result.available) throw new Error(result.reason);
        requireAnalysisState(result.body, true);
      } catch (error) {
        showError(error);
        throw error;
      }
      if (
        !running ||
        !identity ||
        identity.sessionId !== sessionId ||
        identity.connectionEpoch !== connectionEpoch
      )
        throw new Error("Voice session changed before Analysis Mode entered.");
      syncDesktopOrb(true);
      void bubbleClient.setAnalysisMode(true).catch(reportBubblePresentationError);
    },
    async onExit({ forget }) {
      if (!identity) throw new Error("No active voice session.");
      const { sessionId, connectionEpoch } = identity;
      const result = await window.overseer.setAnalysisMode({
        sessionId,
        connectionEpoch,
        active: false,
        forget,
      });
      try {
        if (!result.available) throw new Error(result.reason);
        requireAnalysisState(result.body, false);
      } catch (error) {
        showError(error);
        throw error;
      }
      if (
        !running ||
        identity?.sessionId !== sessionId ||
        identity.connectionEpoch !== connectionEpoch
      )
        throw new Error("Voice session changed before Analysis Mode exited.");
      analysisCompanion.clear();
      syncDesktopOrb(false);
      void bubbleClient.setAnalysisMode(false).catch(reportBubblePresentationError);
    },
  },
);
window.addEventListener("keydown", (event) => {
  analysisMode.handleKeydown(event);
});
orbHost.addEventListener("pointermove", (event) => {
  orbHost.style.cursor = isPointInsideOrb(orbHost, event) ? "pointer" : "";
});
orbHost.addEventListener("click", (event) => {
  if (isPointInsideOrb(orbHost, event)) startButton.click();
});
const defaultsForm = element<HTMLFormElement>("#defaults-settings-form");
const settingsStatus = element<HTMLElement>("#settings-status");
const cameraSettingsFieldset = element<HTMLFieldSetElement>("#camera-settings-form");
const cameraEnabledInput = element<HTMLInputElement>("#settings-camera-enabled");
const cameraFollowInput = element<HTMLInputElement>("#settings-camera-follow");
const cameraSettingsNote = element<HTMLElement>("#settings-camera-note");
const phoneLineSection = element<HTMLElement>("#phone-line-settings-section");
const phoneLineSummary = element<HTMLElement>("#settings-phone-line-summary");
const phoneLineErrorBanner = element<HTMLElement>("#settings-phone-line-error-banner");
const phoneLineErrorText = element<HTMLElement>("#settings-phone-line-error-text");
const phoneLineRetryButton = element<HTMLButtonElement>("#retry-phone-line-settings");
const phoneDeviceConflictNote = element<HTMLElement>("#settings-phone-device-conflict-note");
const phoneLineForm = element<HTMLFormElement>("#phone-line-settings-form");
const phoneInboundPersonaSelect = element<HTMLSelectElement>("#settings-phone-inbound-persona");
const phoneInboundVoiceField = element<HTMLElement>("#settings-phone-inbound-voice-field");
const phoneInboundVoiceSelect = element<HTMLSelectElement>("#settings-phone-inbound-voice");
const phoneOutboundPersonaSelect = element<HTMLSelectElement>("#settings-phone-outbound-persona");
const phoneOutboundVoiceField = element<HTMLElement>("#settings-phone-outbound-voice-field");
const phoneOutboundVoiceSelect = element<HTMLSelectElement>("#settings-phone-outbound-voice");
const phoneMartaSurnameInput = element<HTMLInputElement>("#settings-phone-marta-surname");
const phoneKateSurnameInput = element<HTMLInputElement>("#settings-phone-kate-surname");
const phoneOwnerNumbersList = element<HTMLUListElement>("#settings-phone-owner-numbers");
const phoneOwnerNumberInput = element<HTMLInputElement>("#settings-phone-owner-number-input");
const phoneNumberProblem = element<HTMLElement>("#settings-phone-number-problem");
const phoneOwnerNumberAddButton = element<HTMLButtonElement>("#settings-phone-owner-number-add");
const phonePassphraseInput = element<HTMLInputElement>("#settings-phone-passphrase");
const phonePassphraseClearButton = element<HTMLButtonElement>("#settings-phone-passphrase-clear");
const phoneTestBypassInput = element<HTMLInputElement>("#settings-phone-test-bypass");
const phonePaCalendarNameInput = element<HTMLInputElement>("#settings-phone-pa-calendar-name");
const phoneRingDelayInput = element<HTMLInputElement>("#settings-phone-ring-delay");
const phoneAudioBackendSelect = element<HTMLSelectElement>("#settings-phone-audio-backend");
const phoneFullLineDeviceSelect = element<HTMLSelectElement>("#settings-phone-full-line-device");
const phoneOutboundCompanionDeviceSelect = element<HTMLSelectElement>(
  "#settings-phone-outbound-companion-device",
);
const phoneDefaultOutboundRoleSelect = element<HTMLSelectElement>(
  "#settings-phone-default-outbound-role",
);
const phoneAllowBluetoothListenInInput = element<HTMLInputElement>(
  "#settings-phone-allow-bluetooth-listen-in",
);
const phoneLineNote = element<HTMLElement>("#settings-phone-line-note");
const phoneLineSaveButton = element<HTMLButtonElement>("#save-phone-line-settings");
const phoneLineDiscard = element<HTMLButtonElement>("#discard-phone-line-settings");
const learningStatus = element<HTMLUListElement>("#learning-status");
enhanceNativeSelects(document);
const sessionList = element<HTMLElement>("#session-list");
const sessionLibraryStatus = element<HTMLElement>("#session-library-status");
const newSessionButton = element<HTMLButtonElement>("#new-session");
const checkResultsButton = element<HTMLButtonElement>("#check-results");
const resetSessionButton = element<HTMLButtonElement>("#reset-session");
const deleteSessionButton = element<HTMLButtonElement>("#delete-session");
const deleteAllSessionsButton = element<HTMLButtonElement>("#delete-all-sessions");
const loadMoreSessionsButton = element<HTMLButtonElement>("#load-more-sessions");
const lifecycleDialog = element<HTMLDialogElement>("#lifecycle-dialog");
const lifecycleDialogEyebrow = element<HTMLElement>("#lifecycle-dialog-eyebrow");
const lifecycleDialogTitle = element<HTMLElement>("#lifecycle-dialog-title");
const lifecycleDialogMessage = element<HTMLElement>("#lifecycle-dialog-message");
const lifecycleDialogError = element<HTMLElement>("#lifecycle-dialog-error");
const lifecycleDialogConfirm = element<HTMLButtonElement>("#lifecycle-dialog-confirm");

let identity: OwningClientSession | undefined;
let stagedActionApproval: ActionApprovalControlMessage | undefined;
let stagedDraftCard: DraftCardControlMessage | undefined;
let stagedReminderPause: ReminderPauseControlMessage | undefined;
let stagedReminderCreate: ReminderCreateControlMessage | undefined;
let stagedReminderMove: ReminderMoveControlMessage | undefined;
let activeTaskId: string | undefined;
/** Requests held until T3 Code answers: they leave the composer free, and Stop can end each. */
const heldTasks = createHeldTasks();
let pendingSubmissionTaskId: string | undefined;
type ComposerAttachment = ComposerFenceFile & {
  uploadId: string;
  filename: string;
  attachment?: AttachmentMetadata;
};
const composerAttachments = new Map<string, ComposerAttachment>();
/** Set when the control socket drops, even while a call keeps the old identity for recovery. */
let controlLost = false;
const btwDrawerRoot = element<HTMLElement>("#btw-drawer-root");
const btwClient = createBtwControlClient({
  send: (message) => window.overseer.control.send(message),
  sessionId: () => identity?.sessionId,
});
const btwDrawer = mountBtwDrawer(btwDrawerRoot, {
  ask: async (question) => {
    const pending = btwClient.ask(question);
    reportDesktopIdleState();
    try {
      return await pending;
    } finally {
      reportDesktopIdleState();
    }
  },
  cancel: async () => {
    try {
      await btwClient.cancel();
    } finally {
      reportDesktopIdleState();
    }
  },
  onOpenChange: () => reportDesktopIdleState(),
});
let phoneCallLiveActive = false;
const desktopPhoneCallLiveApi = createDesktopPhoneCallLiveApi(window.overseer.phoneLineLive);
const phoneCallPanel = mountPhoneCallPanel(element("#phone-call-panel-root"), {
  ...desktopPhoneCallLiveApi,
  async getActiveCall() {
    const snapshot = await desktopPhoneCallLiveApi.getActiveCall();
    if (phoneCallLiveActive !== snapshot.active) {
      phoneCallLiveActive = snapshot.active;
      reportDesktopIdleState();
    }
    return snapshot;
  },
});
startPhoneCallLivePolling({
  refresh: () => phoneCallPanel.refresh(),
  isEnabled: () => !document.hidden,
});
const desktopPhoneInboxApi = createDesktopPhoneInboxApi(window.overseer.phoneInbox);
const phoneInbox = mountPhoneInbox(element("#phone-inbox-root"), desktopPhoneInboxApi, {
  isOpen: () => chatDrawer.dataset.open === "true",
  open: () => setChatDrawer(true),
  input: taskInput,
  hasAttachments: () => composerAttachments.size > 0,
});
let attachmentRoots: Root[] = [];
// renderAttachments rebuilds every chip; only chips not shown before animate in.
let renderedAttachmentIds = new Set<string>();
let pendingApproval: { approvalId: string; taskId: string } | undefined;
let pendingQuestion:
  | {
      questionId: string;
      taskId: string;
      questions: Extract<EventEnvelope, { type: "TaskQuestion" }>["payload"]["questions"];
    }
  | undefined;
let questionSubmitting = false;
let running = false;
let finishCostReceipt: ReturnType<typeof callCostReceipt> | undefined;
let callGeneration = 0;
const appVersionLabel = element<HTMLElement>("#app-version");
let formattedAppVersion: string | null = null;
const updateButton = element<HTMLButtonElement>("#release-update");
let updateState: import("./mac-release-updater.ts").MacUpdateState | undefined;
function renderAppVersionBadge() {
  if (!formattedAppVersion) {
    appVersionLabel.hidden = true;
    return;
  }
  appVersionLabel.textContent = formattedAppVersion;
  appVersionLabel.hidden = false;
  appVersionLabel.title =
    updateState === "ready"
      ? `Overseer ${formattedAppVersion} · update ready (restarts automatically when idle)`
      : updateState === "downloading"
        ? `Overseer ${formattedAppVersion} · downloading update…`
        : `Overseer ${formattedAppVersion}`;
}
function renderUpdateButton() {
  renderAppVersionBadge();
  reportDesktopIdleState();
  if (!updateState) return;
  const labels = {
    checking: "Checking for updates…",
    current: "Up to date · Check again",
    downloading: "Downloading update…",
    ready: running ? "Update ready after call" : "Update ready · Restart now",
    failed: "Update check failed · Retry",
  };
  updateButton.hidden = false;
  updateButton.textContent = labels[updateState];
  updateButton.disabled =
    updateState === "checking" ||
    updateState === "downloading" ||
    (updateState === "ready" && running);
}
let lastReportedIdleKey: string | undefined;
let lastUserActivityPokeAt = 0;
function currentDesktopIdleSnapshot(): DesktopIdleSnapshot {
  const panelOpen = Boolean(document.documentElement.dataset.panel);
  let busyReason: string | undefined;
  if (running || reconnectingCall !== undefined || activity !== "idle") {
    busyReason = "voice-call";
  } else if (phoneCallLiveActive) {
    busyReason = "phone-call";
  } else if (
    heldTasks.stopTarget(activeTaskId) !== undefined ||
    pendingSubmissionTaskId !== undefined ||
    pendingApproval !== undefined ||
    pendingQuestion !== undefined ||
    stagedActionApproval !== undefined ||
    stagedDraftCard !== undefined ||
    stagedReminderPause !== undefined ||
    stagedReminderCreate !== undefined ||
    stagedReminderMove !== undefined ||
    !actionApprovalRoot.hidden ||
    !draftCardRoot.hidden ||
    !reminderPauseRoot.hidden ||
    !reminderCreateRoot.hidden ||
    !reminderMoveRoot.hidden ||
    questionSubmitting
  ) {
    busyReason = "operator-task";
  } else if (btwClient.pendingCount() > 0 || !btwDrawerRoot.hidden) {
    busyReason = "side-question";
  } else if (composerAttachments.size > 0) {
    busyReason = "composer-attachments";
  } else if (taskInput.value.trim().length > 0) {
    busyReason = "composer-draft";
  } else if (document.querySelector("dialog[open]")) {
    busyReason = "modal-dialog";
  }
  return {
    idle: busyReason === undefined,
    panelOpen,
    ...(busyReason ? { busyReason } : {}),
  };
}
function reportDesktopIdleState(force = false) {
  const snapshot = currentDesktopIdleSnapshot();
  const key = `${snapshot.idle}:${snapshot.panelOpen}:${snapshot.busyReason ?? ""}`;
  if (!force && key === lastReportedIdleKey) return;
  lastReportedIdleKey = key;
  window.overseer.updates.reportIdleState(snapshot);
}
let bubbleRestoreFailure: Error | undefined;
let activity: VoiceOrbActivity = "idle";
let peer: RTCPeerConnection | undefined;
let eventChannel: ReturnType<typeof createOpenAiEventChannel> | undefined;
let swappingOutgoingEvents: ReturnType<typeof createOpenAiEventChannel> | undefined;
let microphone: MediaStream | undefined;
let remoteAudio: HTMLAudioElement | undefined;
let remoteAudioSource: MediaElementAudioSourceNode | undefined;
let remoteAudioGateGain: GainNode | undefined;
let remoteAudioNodes: AudioNode[] = [];
let lastAnalysisToneActive = false;
let playbackIsAudible: (() => boolean) | undefined;
let audioContext: AudioContext | undefined;
let micAnalyser: AnalyserNode | undefined;
let desktopSpeech: DesktopSpeechMonitor | undefined;
let outputAnalyser: AnalyserNode | undefined;
let geminiCapture: AudioWorkletNode | undefined;
let voiceProvider: "openai" | "gemini" = "openai";
let reconnectingCall: number | undefined;
const MAX_GEMINI_AUDIO_IPC_IN_FLIGHT = 4;
const geminiAudioGate = new GenerationInFlightGate(MAX_GEMINI_AUDIO_IPC_IN_FLIGHT);
const geminiPlayback = new PcmPlaybackTimeline();
let geminiReplyInProgress = false;
const geminiSources = new Set<AudioBufferSourceNode>();
let analyserFrame: number | undefined;
let resolveControlReady: (() => void) | undefined;
let rejectControlReady: ((error: Error) => void) | undefined;
let lifecycleTask = Promise.resolve();
let controlCommandTask: Promise<unknown> = Promise.resolve();
let liveSpeaking: LiveSpeakingState | undefined;
let liveContext: LiveContextMeter | undefined;
let pendingVoiceEndTimer: number | undefined;
let voiceNativeState = emptyVoiceNativeState();
let voiceNativeSpeechEpoch = 0;
let settingsCapabilities: SettingsCapabilities | undefined;
let settingsPersonas: PhoneLinePersonaOption[] = [];
let phoneLineOwnerNumbers: string[] = [];
let phoneLinePaCalendarId: string | null = null;
let phoneLineEnrolledDevices: Array<{ deviceId: string; displayName: string; status: string }> = [];
const desktopClientId = localStorage.getItem("overseer.desktop.clientId") ?? crypto.randomUUID();
localStorage.setItem("overseer.desktop.clientId", desktopClientId);
// Each launch starts on a new session; an earlier one is resumed by picking it from history.
let sessionSelection: SessionSelection = createNewSessionSelection();
let sessionCatalog: SessionCatalogItem[] = [];
let sessionCatalogStatus: SessionCatalogStatus | undefined;
let sessionCatalogNextCursor: string | null = null;
let sessionCatalogHasMore = false;
let sessionCatalogLoadingMore = false;
let selectedCatalogRecord: SessionCatalogItem | undefined;
let sessionCatalogRequestFence = createSessionCatalogRequestFence();
let renderedContextBoundaryFor: string | undefined;
const pendingDesktopOutcomeCommentary: string[] = [];
function drainPendingDesktopOutcomeCommentary() {
  if (
    analysisMode.getState().active ||
    analysisSwapQueue.isSwapping() ||
    !eventChannel ||
    eventChannel === swappingOutgoingEvents ||
    !eventChannel.sessionStarted
  )
    return;
  while (pendingDesktopOutcomeCommentary.length > 0) {
    const next = pendingDesktopOutcomeCommentary[0]!;
    if (!eventChannel.send(liveAppendEvent("commentary", next))) return;
    pendingDesktopOutcomeCommentary.shift();
  }
}

const lateOutcomeClient = createLateOutcomeClient({
  storage: localStorage,
  render: (information) => entry("assistant", information),
  reenter: (information) => {
    if (voiceProvider !== "openai" || !identity) return;
    if (
      analysisMode.getState().active ||
      analysisSwapQueue.isSwapping() ||
      !eventChannel ||
      eventChannel === swappingOutgoingEvents ||
      !eventChannel.sessionStarted ||
      !eventChannel.send(liveAppendEvent("commentary", information))
    ) {
      pendingDesktopOutcomeCommentary.push(information);
      if (pendingDesktopOutcomeCommentary.length > 16) pendingDesktopOutcomeCommentary.shift();
    }
  },
});
const deliveryController = createOwningClientDeliveryController({
  identity: () => identity,
  send: sendDeliveryControl,
  onStatus: workStatus.onStatus,
  // The daemon keeps the voice model aware of long-running work; nothing to say from here.
  onProgress: () => {},
  onContextSnapshot: () => "acknowledge",
  onPresentationError: (error) => {
    lateOutcomeClient.rejectAll(error);
    showError(error);
  },
  onLateOutcome: (delivery) => ({ requestId: lateOutcomeClient.apply(delivery) }),
});
let deliveryMessageTask: Promise<void> = Promise.resolve();

const bubbleClient = createVoiceBubbleClient({
  api: window.overseer.bubble,
  now: () => performance.now(),
  setTimer: (callback, delay) => window.setTimeout(callback, delay),
  clearTimer: (timer) => window.clearTimeout(timer),
  onError: (error) => {
    if (!bubbleClient.active()) return;
    setVoiceStatus(error instanceof Error ? error.message : "Voice bubble presentation failed");
    lifecycleTask = lifecycleTask.then(exitVoiceBubble).catch(showError);
  },
});

function reportBubblePresentationError(error: unknown) {
  if (!bubbleClient.active()) return;
  showError(error);
}

async function enterVoiceBubble(): Promise<void> {
  const outcome = await bubbleClient.enterOrDegrade();
  if (!outcome.entered) {
    if (outcome.restoreError) bubbleRestoreFailure = outcome.restoreError;
    console.warn(
      `Floating voice bubble unavailable; keeping call in main window: ${outcome.reason}`,
    );
  }
  syncCamera();
}

async function exitVoiceBubble(): Promise<void> {
  await bubbleClient.exit();
  syncCamera();
}

function clearWorkStatus() {
  deliveryController.reset();
  workStatus.clear();
  void bubbleClient.resetText().catch(reportBubblePresentationError);
}

function clearVoiceNative() {
  voiceNativeState = clearVoiceNativeState();
  voiceNativeSpeechEpoch = 0;
  voiceNativeDraft.hidden = true;
  voiceNativeDraft.textContent = "";
}

function voiceNativeFenceMatches(fence: {
  sessionId: string;
  connectionEpoch: number;
  threadGeneration: number;
  contextEpoch: number;
  owner: string;
  providerGeneration: number;
}) {
  return (
    !!identity &&
    fence.sessionId === identity.sessionId &&
    fence.connectionEpoch === identity.connectionEpoch &&
    fence.threadGeneration === identity.threadGeneration &&
    fence.contextEpoch === identity.contextEpoch &&
    fence.owner === "desktop" &&
    fence.providerGeneration === 1
  );
}

function renderVoiceNativeDraft() {
  const pending = voiceNativeState.pending;
  if (!pending) {
    voiceNativeDraft.hidden = true;
    voiceNativeDraft.textContent = "";
    return;
  }
  const text =
    pending.draft.kind === "question"
      ? pending.draft.answers
          .map((answer, index) => `Answer ${index + 1}: ${answer.join(", ")}`)
          .join(" · ")
      : `${pending.draft.decision === "approve" ? "Approve" : "Deny"}${pending.draft.response ? `: ${pending.draft.response}` : ""}`;
  voiceNativeDraft.textContent = `Voice draft: ${text}. Say “confirm ${pending.kind === "question" ? "answer" : "approval"}”, “change answer”, or “cancel” after playback.`;
  voiceNativeDraft.hidden = false;
}

function receiveVoiceNativeDraft(input: unknown) {
  if (!identity) return;
  let parsed;
  try {
    parsed = voiceNativeDraftSchema.parse(input);
  } catch {
    return;
  }
  if (!voiceNativeFenceMatches(parsed.fence)) return;
  const localTaskId =
    parsed.kind === "question" ? pendingQuestion?.taskId : pendingApproval?.taskId;
  const localRequestId =
    parsed.kind === "question" ? pendingQuestion?.questionId : pendingApproval?.approvalId;
  if (localTaskId !== parsed.fence.taskId || localRequestId !== parsed.fence.requestId) return;
  voiceNativeState = receiveVoiceNativePending(voiceNativeState, parsed);
  renderVoiceNativeDraft();
}

function handleVoiceNativeInput(text: string) {
  if (!identity || !voiceNativeState.pending) return;
  const fence = voiceNativeState.pending.fence;
  voiceNativeSpeechEpoch += 1;
  voiceNativeState = markVoiceNativeSpeechEpoch(voiceNativeState, voiceNativeSpeechEpoch);
  const result = consumeVoiceNativeConfirmation(voiceNativeState, fence, text);
  const command = result.confirmation
    ? voiceNativeCommand(voiceNativeState, result.confirmation)
    : undefined;
  voiceNativeState = result.state;
  if (!result.confirmation) return;
  if (command && command.type !== "TaskCancel") {
    void sendCommand(command.type, command.payload, fence.taskId).catch(showError);
  } else if (command?.type === "TaskCancel") {
    void sendCommand("TaskCancel", command.payload, fence.taskId).catch(showError);
  }
  renderVoiceNativeDraft();
}

async function sendDeliveryControl(message: ClientDeliveryControlClientMessage) {
  const normalized =
    message.type === "client.late_outcome.retrieve"
      ? { type: "client.late_outcome.retrieve" as const, request: message.request }
      : message;
  const sent = await window.overseer.control.send(normalized);
  if (!sent.sent) throw new Error(sent.reason ?? "Work status receipt was not sent");
}

async function requestLateOutcome(): Promise<boolean> {
  return deliveryController.requestLateOutcome();
}

async function readWorkStatus() {
  await deliveryController.read();
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

const pretty = (value: string) =>
  value.replaceAll("_", " ").replace(/\b\w/g, (c) => c.toUpperCase());
function option(select: HTMLSelectElement, value: string, label = pretty(value)) {
  const item = document.createElement("option");
  item.value = value;
  item.textContent = label;
  select.append(item);
}
function setSettingsStatus(text: string) {
  settingsStatus.textContent = text;
  settingsStatus.hidden = text.length === 0;
}
function assistantNameForPersona(personaId?: string, displayName?: string): string {
  if (personaId === "base") return "Overseer";
  return displayName?.trim() || "Kate";
}
function defaultPersonaName() {
  const personaId = voiceDefaults.view()?.saved.settings.persona_id;
  const persona = settingsPersonas.find((item) => item.id === personaId);
  return assistantNameForPersona(persona?.id, persona?.displayName);
}
function setActiveAssistantName(displayName?: string, personaId?: string) {
  const name = assistantNameForPersona(personaId, displayName);
  chatTimeline.setAssistantName(name);
  taskInput.placeholder = `Message ${name}…`;
  taskInput.setAttribute("aria-label", `Message ${name}`);
  questionEyebrow.textContent = `${name} has a question`;
  activeName.textContent = name;
  // The portrait follows the persona's ID. A display name or a voice never stands in for it.
  for (const target of [document.documentElement, voiceStage]) {
    if (personaId) target.dataset.persona = personaId;
    else delete target.dataset.persona;
  }
  publishSettingsScope();
}
/** The open or selected conversation, beside the defaults a new one starts with. */
function publishSettingsScope() {
  const selected = selectedCatalogItem();
  const open = identity
    ? { ...identity, voice: identity.livePersona.voice }
    : selected && { ...selected, voice: undefined };
  settingsScopeFeed.set(settingsScope(voiceDefaults.view(), settingsCapabilities, open));
}
function syncPhoneLineVoiceSelect(
  personaId: string,
  voiceFieldElement: HTMLElement,
  voiceSelectElement: HTMLSelectElement,
  preferredVoice?: string | null,
) {
  const persona = settingsPersonas.find((item) => item.id === personaId);
  const voices = persona?.voices;
  voiceSelectElement.replaceChildren();
  if (voices && voices.length > 1) {
    for (const voice of voices) option(voiceSelectElement, voice.id, voice.label);
    voiceSelectElement.value =
      preferredVoice && voices.some((voice) => voice.id === preferredVoice)
        ? preferredVoice
        : voices[0]!.id;
    voiceFieldElement.hidden = false;
    voiceFieldElement.style.display = "";
    refreshEnhancedSelect(voiceSelectElement);
  } else {
    voiceFieldElement.hidden = true;
    voiceFieldElement.style.display = "none";
  }
}

function populatePhoneLinePersonaSelect(selectElement: HTMLSelectElement, selectedId: string) {
  const choices = phoneLinePersonasForPicker(settingsPersonas, selectedId);
  selectElement.replaceChildren();
  for (const persona of choices) {
    option(selectElement, persona.id, `${persona.displayName} · r${persona.revision}`);
  }
  if (choices.length === 0) {
    option(selectElement, selectedId, selectedId);
  }
  selectElement.value = selectedId;
  refreshEnhancedSelect(selectElement);
}

function renderPhoneLineOwnerNumbers(disabled = false) {
  phoneOwnerNumbersList.replaceChildren();
  if (phoneLineOwnerNumbers.length === 0) {
    const empty = document.createElement("li");
    empty.className = "phone-number-item phone-number-item--empty";
    empty.textContent = "No owner numbers configured.";
    phoneOwnerNumbersList.append(empty);
    return;
  }
  for (const number of phoneLineOwnerNumbers) {
    const item = document.createElement("li");
    item.className = "phone-number-item";
    const code = document.createElement("code");
    code.textContent = number;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "button phone-number-remove";
    remove.textContent = "Remove";
    remove.disabled = disabled;
    remove.setAttribute("aria-label", `Remove ${number}`);
    remove.addEventListener("click", () => {
      phoneLineOwnerNumbers = phoneLineOwnerNumbers.filter((phoneNumber) => phoneNumber !== number);
      markPhoneLineDraft();
      renderPhoneLineOwnerNumbers(false);
      phoneOwnerNumberInput.focus();
    });
    item.append(code, remove);
    phoneOwnerNumbersList.append(item);
  }
}

function populatePhoneLineDeviceSelect(
  selectElement: HTMLSelectElement,
  selectedId: string | null,
  emptyLabel: string,
) {
  selectElement.replaceChildren();
  option(selectElement, "", emptyLabel);
  const activeDevices = phoneLineEnrolledDevices.filter((device) => device.status === "active");
  for (const device of activeDevices) {
    option(
      selectElement,
      device.deviceId,
      `${device.displayName} (${device.deviceId.slice(0, 8)})`,
    );
  }
  if (selectedId && !activeDevices.some((device) => device.deviceId === selectedId)) {
    option(selectElement, selectedId, `${selectedId} (saved)`);
  }
  selectElement.value = selectedId ?? "";
  refreshEnhancedSelect(selectElement);
}

function readPhoneLineDraft(): PhoneLineDraft {
  const parsedDelay = Number.parseInt(phoneRingDelayInput.value, 10);
  const defaultOutboundDeviceRole =
    phoneDefaultOutboundRoleSelect.value === "full_line" ||
    phoneDefaultOutboundRoleSelect.value === "outbound_companion"
      ? phoneDefaultOutboundRoleSelect.value
      : "auto";
  return {
    inboundPersonaId: phoneInboundPersonaSelect.value,
    inboundVoice:
      !phoneInboundVoiceField.hidden && phoneInboundVoiceSelect.value
        ? phoneInboundVoiceSelect.value
        : null,
    outboundPersonaId: phoneOutboundPersonaSelect.value,
    outboundVoice:
      !phoneOutboundVoiceField.hidden && phoneOutboundVoiceSelect.value
        ? phoneOutboundVoiceSelect.value
        : null,
    martaSurname: phoneMartaSurnameInput.value,
    kateSurname: phoneKateSurnameInput.value,
    ownerPhoneNumbers: [...phoneLineOwnerNumbers],
    ownerNumberTestBypass: phoneTestBypassInput.checked,
    paCalendarName: phonePaCalendarNameInput.value,
    paCalendarId: phoneLinePaCalendarId,
    answerRingDelay: Number.isNaN(parsedDelay) ? -1 : parsedDelay,
    audioBackend:
      phoneAudioBackendSelect.value === "native" || phoneAudioBackendSelect.value === "vocalis"
        ? phoneAudioBackendSelect.value
        : "auto",
    fullLineDeviceId: phoneFullLineDeviceSelect.value.trim() || null,
    outboundCompanionDeviceId: phoneOutboundCompanionDeviceSelect.value.trim() || null,
    defaultOutboundDeviceRole,
    allowBluetoothListenIn: phoneAllowBluetoothListenInInput.checked,
    passphraseInput: phonePassphraseInput.value,
  };
}

function setPhoneLineNote(text: string, isError = false) {
  phoneLineNote.textContent = text;
  phoneLineNote.dataset.error = isError ? "true" : "false";
}

function phoneLineDeviceLabel(deviceId: string | null): string | null {
  if (!deviceId) return null;
  const matched = phoneLineEnrolledDevices.find((device) => device.deviceId === deviceId);
  return matched ? matched.displayName : deviceId.slice(0, 8);
}

function updatePhoneLineSummary(
  setting?: { fullLineDeviceId: string | null; outboundCompanionDeviceId: string | null },
  error?: string,
) {
  if (error) {
    phoneLineSummary.textContent = "Phone line unavailable";
    return;
  }
  if (!setting) {
    phoneLineSummary.textContent = "Paired phones, call personas, and audio routing";
    return;
  }
  const fullLine = phoneLineDeviceLabel(setting.fullLineDeviceId);
  const companion = phoneLineDeviceLabel(setting.outboundCompanionDeviceId);
  const parts: string[] = [];
  if (fullLine) parts.push(`Full line: ${fullLine}`);
  if (companion) parts.push(`Companion: ${companion}`);
  phoneLineSummary.textContent =
    parts.length > 0 ? parts.join(" · ") : "Paired phones, call personas, and audio routing";
}

function syncPhoneLineDeviceConflictWarning() {
  const fullLineId = phoneFullLineDeviceSelect.value.trim();
  const companionId = phoneOutboundCompanionDeviceSelect.value.trim();
  if (fullLineId && companionId && fullLineId === companionId) {
    phoneDeviceConflictNote.textContent =
      "Same phone selected for both roles — Full-line already handles outbound calls on this device. Choose another phone for Outbound companion or leave it None.";
    phoneDeviceConflictNote.hidden = false;
  } else {
    phoneDeviceConflictNote.textContent = "";
    phoneDeviceConflictNote.hidden = true;
  }
}

function setPhoneLineErrorBanner(message?: string) {
  if (message) {
    phoneLineErrorText.textContent = message;
    phoneLineErrorBanner.hidden = false;
  } else {
    phoneLineErrorText.textContent = "";
    phoneLineErrorBanner.hidden = true;
  }
}

function setPhoneLineBusy(busy: boolean) {
  renderPhoneLineOwnerNumbers(busy);
  for (const control of [
    phoneInboundPersonaSelect,
    phoneInboundVoiceSelect,
    phoneOutboundPersonaSelect,
    phoneOutboundVoiceSelect,
    phoneMartaSurnameInput,
    phoneKateSurnameInput,
    phoneOwnerNumberInput,
    phoneOwnerNumberAddButton,
    phonePassphraseInput,
    phonePassphraseClearButton,
    phoneTestBypassInput,
    phonePaCalendarNameInput,
    phoneRingDelayInput,
    phoneAudioBackendSelect,
    phoneFullLineDeviceSelect,
    phoneOutboundCompanionDeviceSelect,
    phoneDefaultOutboundRoleSelect,
    phoneAllowBluetoothListenInInput,
    phoneLineSaveButton,
    phoneLineDiscard,
  ]) {
    control.disabled = busy;
  }
  for (const select of [
    phoneInboundPersonaSelect,
    phoneInboundVoiceSelect,
    phoneOutboundPersonaSelect,
    phoneOutboundVoiceSelect,
    phoneAudioBackendSelect,
    phoneFullLineDeviceSelect,
    phoneOutboundCompanionDeviceSelect,
    phoneDefaultOutboundRoleSelect,
  ]) {
    refreshEnhancedSelect(select);
  }
}

const phoneLineSettings = phoneLineSettingsForm({
  get: () => window.overseer.settings.phoneLine(),
  put: (body) => window.overseer.settings.updatePhoneLine(body),
  render: (view) => {
    const { setting, busy } = view;
    phoneLineDiscard.hidden = true;
    showPhoneNumberProblem();
    phoneLineOwnerNumbers = [...setting.ownerPhoneNumbers];
    phoneLinePaCalendarId = setting.paCalendarId;
    populatePhoneLinePersonaSelect(phoneInboundPersonaSelect, setting.inboundPersonaId);
    syncPhoneLineVoiceSelect(
      setting.inboundPersonaId,
      phoneInboundVoiceField,
      phoneInboundVoiceSelect,
      setting.inboundVoice,
    );
    populatePhoneLinePersonaSelect(phoneOutboundPersonaSelect, setting.outboundPersonaId);
    syncPhoneLineVoiceSelect(
      setting.outboundPersonaId,
      phoneOutboundVoiceField,
      phoneOutboundVoiceSelect,
      setting.outboundVoice,
    );
    phoneMartaSurnameInput.value = setting.martaSurname;
    phoneKateSurnameInput.value = setting.kateSurname;
    phoneTestBypassInput.checked = setting.ownerNumberTestBypass;
    phonePaCalendarNameInput.value = setting.paCalendarName;
    phoneRingDelayInput.value = String(setting.answerRingDelay);
    phoneAudioBackendSelect.value = setting.audioBackend;
    refreshEnhancedSelect(phoneAudioBackendSelect);
    populatePhoneLineDeviceSelect(
      phoneFullLineDeviceSelect,
      setting.fullLineDeviceId,
      "None (environment default)",
    );
    populatePhoneLineDeviceSelect(
      phoneOutboundCompanionDeviceSelect,
      setting.outboundCompanionDeviceId,
      "None",
    );
    phoneDefaultOutboundRoleSelect.value = setting.defaultOutboundDeviceRole;
    refreshEnhancedSelect(phoneDefaultOutboundRoleSelect);
    phoneAllowBluetoothListenInInput.checked = setting.allowBluetoothListenIn;
    phonePassphraseInput.placeholder = view.passphrasePlaceholder;
    phonePassphraseClearButton.hidden = !view.showClearPassphrase;
    setPhoneLineErrorBanner();
    syncPhoneLineDeviceConflictWarning();
    updatePhoneLineSummary(setting);
    setPhoneLineBusy(busy);
    phoneLineSection.hidden = false;
  },
  setBusy: setPhoneLineBusy,
  note: setPhoneLineNote,
  clearPassphraseInput: () => {
    phonePassphraseInput.value = "";
  },
});

const cameraSettings = cameraSettingsForm({
  get: () => window.overseer.settings.camera(),
  put: (body) => window.overseer.settings.updateCamera(body),
  render: (view) => {
    cameraEnabledInput.checked = view.cameraChecked;
    cameraEnabledInput.disabled = view.cameraDisabled;
    cameraSettingsFieldset.hidden = false;
  },
  note: (text) => {
    cameraSettingsNote.textContent = text;
  },
  onSync: (setting) => {
    camera.setAvailable(setting.camera_capable && setting.camera_enabled);
  },
});
const voiceDefaults = createVoiceDefaults({
  async read() {
    const result = await window.overseer.settings.defaults();
    if (!result.available) throw new Error(result.reason);
    return defaultSettingsRecordSchema.parse(result.body);
  },
  async write(request) {
    const result = await window.overseer.settings.updateDefaults(request);
    if (result.available)
      return { kind: "saved", record: defaultSettingsRecordSchema.parse(result.body) };
    if (result.code === "revision_conflict") {
      const { current } = (result.body ?? {}) as { current?: unknown };
      return { kind: "conflict", current: defaultSettingsRecordSchema.safeParse(current).data };
    }
    const refused = result.status !== undefined && result.status < 500;
    return { kind: refused ? "refused" : "unknown", reason: result.reason };
  },
  // Picks wait for the first load, which reads the capabilities before the defaults.
  capabilities: () => settingsCapabilities!,
  onSaved() {
    // The daemon drops its warm connections on every settings change.
    desktopPrewarmer.invalidate();
    if (!identity && sessionSelection.mode === "new")
      setActiveAssistantName(defaultPersonaName(), voiceDefaults.view()?.saved.settings.persona_id);
  },
});
const voiceDefaultsForm = bindVoiceDefaults({
  defaults: voiceDefaults,
  elements: {
    persona: element("#settings-persona"),
    voiceField: element("#settings-voice-field"),
    voice: element("#settings-voice"),
    model: element("#settings-model"),
    pacing: element("#settings-speech-eagerness"),
    brainModelField: element("#settings-brain-model-field"),
    brainModel: element("#settings-brain-model"),
    effort: element("#settings-effort"),
    note: element("#defaults-settings-form .settings-note"),
  },
  personas: privatePersonasForPicker,
  status: setSettingsStatus,
  refreshSelect: refreshEnhancedSelect,
});
voiceDefaults.subscribe(publishSettingsScope);
async function loadSettings() {
  const result = await window.overseer.settings.capabilities(undefined, false, true);
  if (!result.available) throw new Error(result.reason);
  const capabilities = settingsCapabilitiesSchema.parse(result.body);
  settingsCapabilities = capabilities;
  settingsPersonas = capabilities.personas;
  await voiceDefaults.refresh();
  const loadedPhoneLine = phoneLineSettings.current();
  if (loadedPhoneLine) {
    const inboundSelection = resolvePhoneLinePickerSelection(
      phoneInboundPersonaSelect.value,
      phoneInboundVoiceSelect.value,
      Boolean(phoneInboundVoiceField.hidden),
      loadedPhoneLine.inboundPersonaId,
      loadedPhoneLine.inboundVoice,
    );
    populatePhoneLinePersonaSelect(phoneInboundPersonaSelect, inboundSelection.personaId);
    syncPhoneLineVoiceSelect(
      inboundSelection.personaId,
      phoneInboundVoiceField,
      phoneInboundVoiceSelect,
      inboundSelection.voice,
    );
    const outboundSelection = resolvePhoneLinePickerSelection(
      phoneOutboundPersonaSelect.value,
      phoneOutboundVoiceSelect.value,
      Boolean(phoneOutboundVoiceField.hidden),
      loadedPhoneLine.outboundPersonaId,
      loadedPhoneLine.outboundVoice,
    );
    populatePhoneLinePersonaSelect(phoneOutboundPersonaSelect, outboundSelection.personaId);
    syncPhoneLineVoiceSelect(
      outboundSelection.personaId,
      phoneOutboundVoiceField,
      phoneOutboundVoiceSelect,
      outboundSelection.voice,
    );
  }
  voiceDefaultsForm.show(capabilities);
  if (!identity && sessionSelection.mode === "new")
    setActiveAssistantName(defaultPersonaName(), voiceDefaults.view()?.saved.settings.persona_id);
  defaultsForm.hidden = false;
}
phoneInboundPersonaSelect.addEventListener("change", () =>
  syncPhoneLineVoiceSelect(
    phoneInboundPersonaSelect.value,
    phoneInboundVoiceField,
    phoneInboundVoiceSelect,
  ),
);
phoneOutboundPersonaSelect.addEventListener("change", () =>
  syncPhoneLineVoiceSelect(
    phoneOutboundPersonaSelect.value,
    phoneOutboundVoiceField,
    phoneOutboundVoiceSelect,
  ),
);
phoneFullLineDeviceSelect.addEventListener("change", syncPhoneLineDeviceConflictWarning);
phoneOutboundCompanionDeviceSelect.addEventListener("change", syncPhoneLineDeviceConflictWarning);
phoneLineRetryButton.addEventListener("click", () => {
  void refreshPhoneLineSettings();
});
function markPhoneLineDraft() {
  if (!phoneLineSettings.edit()) return;
  phoneLineDiscard.hidden = false;
  setPhoneLineNote("Unapplied changes");
}
function showPhoneNumberProblem(message = "") {
  phoneNumberProblem.textContent = message;
  phoneNumberProblem.hidden = !message;
  if (message) phoneOwnerNumberInput.setAttribute("aria-invalid", "true");
  else phoneOwnerNumberInput.removeAttribute("aria-invalid");
}
phoneOwnerNumberInput.addEventListener("input", () => showPhoneNumberProblem());
for (const event of ["input", "change"]) {
  phoneLineForm.addEventListener(event, ({ target }) => {
    if (target !== phoneOwnerNumberInput) markPhoneLineDraft();
  });
}
phoneLineDiscard.addEventListener("click", () => {
  phoneOwnerNumberInput.value = "";
  phoneLineSettings.discard();
  phoneLineSaveButton.focus();
  void refreshPhoneLineSettings();
});
phoneOwnerNumberAddButton.addEventListener("click", () => {
  const checked = validateNewOwnerPhoneNumber(phoneOwnerNumberInput.value, phoneLineOwnerNumbers);
  if (!checked.ok) {
    showPhoneNumberProblem(checked.reason);
    phoneOwnerNumberInput.focus();
    return;
  }
  phoneLineOwnerNumbers = checked.next;
  phoneOwnerNumberInput.value = "";
  showPhoneNumberProblem();
  renderPhoneLineOwnerNumbers(false);
  markPhoneLineDraft();
  phoneOwnerNumberInput.focus();
});
phoneOwnerNumberInput.addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  phoneOwnerNumberAddButton.click();
});
phonePassphraseClearButton.addEventListener("click", () => {
  void phoneLineSettings.clearPassphrase(readPhoneLineDraft()).catch((error) => {
    setPhoneLineNote(
      `Error: ${error instanceof Error ? error.message : "failed to clear passphrase"}`,
      true,
    );
    showError(error);
  });
});
phoneLineForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void phoneLineSettings.save(readPhoneLineDraft()).catch((error) => {
    setPhoneLineNote(
      `Error: ${error instanceof Error ? error.message : "phone line settings update failed"}`,
      true,
    );
    showError(error);
  });
});
function setServiceStatus(online: boolean) {
  // Reconcile reminders acknowledged elsewhere while this client could not reach the daemon.
  if (online && statusLabel.dataset.online !== "true") reminderStrip.refresh();
  statusLabel.textContent = online ? "Online" : "Offline";
  statusLabel.dataset.online = String(online);
}

function setVoiceStatus(text: string) {
  if (!running) return;
  activityLabel.textContent = text;
  activityLabel.dataset.notice = "";
  activityLabel.hidden = false;
  activityLabel.parentElement!.toggleAttribute("data-live", true);
}

let serviceHealthCheckPending = false;
async function refreshServiceStatus() {
  if (serviceHealthCheckPending) return;
  serviceHealthCheckPending = true;
  try {
    const { online } = await window.overseer.service.health();
    setServiceStatus(online);
    if (online && !identity && activeTaskId && !running) {
      // An unacknowledged command may already be reconciling over a new socket.
      const taskId = activeTaskId;
      await controlCommandTask;
      if (activeTaskId === taskId && !running && !identity)
        await ensureComposerControl().catch(() => {
          // Retry on the next daemon health check while this task still needs its result.
        });
    }
  } catch {
    setServiceStatus(false);
  } finally {
    serviceHealthCheckPending = false;
  }
}

const DESKTOP_ORB_STANDBY_PAUSE_MS = 45_000;
let desktopWindowFocused = document.hasFocus();
let desktopOrbPhase: VoiceOrbPhase = "active";
let desktopOrbStandbyPaused = false;
let desktopOrbIdleTimer: ReturnType<typeof setTimeout> | undefined;

function clearDesktopOrbIdleTimer() {
  if (desktopOrbIdleTimer !== undefined) {
    clearTimeout(desktopOrbIdleTimer);
    desktopOrbIdleTimer = undefined;
  }
}

function scheduleDesktopOrbStandbyPause() {
  clearDesktopOrbIdleTimer();
  if (
    running ||
    activity !== "idle" ||
    document.hidden ||
    !desktopWindowFocused ||
    voiceStage.dataset.haloLayout === "compact"
  ) {
    return;
  }
  desktopOrbIdleTimer = setTimeout(() => {
    desktopOrbIdleTimer = undefined;
    if (!running && activity === "idle") {
      desktopOrbStandbyPaused = true;
      syncDesktopOrb();
    }
  }, DESKTOP_ORB_STANDBY_PAUSE_MS);
}

function syncDesktopOrb(analysisOverride?: boolean) {
  const paused =
    document.hidden ||
    !desktopWindowFocused ||
    // The compact header shows a live call's orb, but an idle one can rest there.
    (voiceStage.dataset.haloLayout === "compact" && !running) ||
    (desktopOrbStandbyPaused && !running && activity === "idle");
  document.documentElement.dataset.ambientPaused = paused ? "true" : "false";
  orb.setState({
    phase: desktopOrbPhase,
    activity: running || desktopOrbPhase === "starting" ? activity : "idle",
    analysisMode: analysisOverride ?? analysisMode.getState().active,
    ...(paused ? { reduceMotion: true } : {}),
  });
  if (paused) clearDesktopOrbIdleTimer();
  else scheduleDesktopOrbStandbyPause();
}

function wakeDesktopOrbStandby() {
  const wasPaused = desktopOrbStandbyPaused;
  desktopOrbStandbyPaused = false;
  if (wasPaused) syncDesktopOrb();
  else scheduleDesktopOrbStandbyPause();
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) desktopOrbStandbyPaused = false;
  syncDesktopOrb();
});
window.addEventListener("blur", () => {
  desktopWindowFocused = false;
  syncDesktopOrb();
});
window.addEventListener("focus", () => {
  desktopWindowFocused = true;
  desktopOrbStandbyPaused = false;
  syncDesktopOrb();
});
for (const eventName of ["pointerdown", "keydown"] as const) {
  window.addEventListener(eventName, wakeDesktopOrbStandby, { passive: true });
}

function setActivity(next: VoiceOrbActivity) {
  desktopOrbPhase = "active";
  activity = next;
  if (running || next !== "idle") desktopOrbStandbyPaused = false;
  // The orb already shows listening and speaking.
  activityLabel.hidden = !running || next !== "standby";
  delete activityLabel.dataset.notice;
  activityLabel.parentElement!.toggleAttribute("data-live", running && next !== "idle");
  activityLabel.textContent = running ? next : "Ready";
  syncDesktopOrb();
  void bubbleClient.setActivity(next).catch(reportBubblePresentationError);
  syncCamera();
}

const chatProjection = createChatProjection();
const presentCaption = createCaptionPresenter((label) => {
  chatTimeline.setThinking(label, { onStage: running });
  workStatus.setTask(activeTaskId, running ? label : undefined);
});
const assetUrl = (id: string) =>
  `overseer-asset://session/${encodeURIComponent(sessionSelection.sessionId)}/${encodeURIComponent(id)}`;
const chatTimeline = mountChatTimeline(timeline, {
  composer: taskForm,
  resolveAssetUrl: assetUrl,
  githubPreview: (href) => window.overseer.githubPreview(href),
  assistantName: "Kate",
  onPinnedChange: (pinned) => {
    jumpLatestButton.hidden = pinned;
  },
  apparition: async (input, signal) => {
    const key = crypto.randomUUID();
    const cancel = () => window.overseer.plugins.cancelApparition(key);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const result = await window.overseer.plugins.apparition(input, key);
      if (!result.available) throw new Error("Apparition unavailable");
      return result.body;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  },
  onSubmitEditableTable: async (markdown) => {
    setChatDrawer(true);
    await submitComposer(markdown, []);
  },
  openLink: (url) => {
    void window.overseer.openLink(url);
  },
});
chatTimeline.clear("Start or resume a session.");

function parseDesktopPlanResult(
  result:
    | { available: true; body: unknown }
    | { available: false; reason: string; status?: number; body?: unknown },
) {
  if (result.available) return sessionPlanMutationResultSchema.parse(result.body);
  if (result.status === 409 && result.body !== undefined)
    return sessionPlanMutationResultSchema.parse(result.body);
  throw new Error(result.reason);
}

const desktopPlanApi: PlanChecklistPanelApi = {
  async getPlan(sessionId) {
    const result = await window.overseer.sessionPlan.get(sessionId);
    if (!result.available) throw new Error(result.reason);
    return sessionPlanSuccessResultSchema.parse(result.body).plan;
  },
  async replacePlan(sessionId, request) {
    return parseDesktopPlanResult(await window.overseer.sessionPlan.replace(sessionId, request));
  },
  async patchItem(sessionId, itemId, request) {
    return parseDesktopPlanResult(
      await window.overseer.sessionPlan.patchItem(sessionId, itemId, request),
    );
  },
};
const planChecklistHost = document.createElement("div");
planChecklistHost.className = "plan-checklist-host";
chatDrawer.append(planChecklistHost);
const planChecklist = mountPlanChecklistPanel(planChecklistHost, {
  api: desktopPlanApi,
  defaultCollapsed: true,
});

function entry(role: ChatTimelineRow["role"], text: string) {
  chatTimeline.append({ role, text });
  void bubbleClient.setText(text).catch(reportBubblePresentationError);
}

function mountIcon(selector: string, icon: typeof Plus, size = 19) {
  createRoot(element(selector)).render(createElement(icon, { size, strokeWidth: 2 }));
}

mountIcon("#add-attachment-icon", Plus, 16);
mountIcon("#command-icon", FileText, 16);
mountIcon("#send-task-icon", ArrowUp, 16);
mountIcon("#jump-latest-icon", ArrowDown);
mountIcon("#cancel-task-icon", Square, 14);
const chatMic = element<HTMLButtonElement>("#chat-mic");
const callMute = createCallMute({
  button: element<HTMLButtonElement>("#mute-microphone"),
  microphone: () => microphone,
  onChange: renderCallState,
});
const callMeter = createCallMeter({
  root: element<HTMLElement>("#call-meter"),
  time: element<HTMLElement>("#call-time"),
  cost: element<HTMLElement>("#call-cost"),
  costLabel: element<HTMLElement>("#call-cost-label"),
});

/** The start button ends the call while there is one, and the microphone control appears with it. */
function showCallControls(live: boolean) {
  startButtonLabel.textContent = live ? "End voice" : "Start voice";
  startButton.title = live ? "End voice call" : "";
  voiceStage.toggleAttribute("data-call", live);
  callMute.setLive(live);
  if (!live) {
    callMeter.stop();
    publishUsageCall();
  }
}

function renderCallState() {
  const states = [
    callMute.muted && "Microphone muted",
    cameraPanel.dataset.state === "on" && "Camera on",
    screenSharePanel.dataset.state === "on" && "Sharing screen",
  ].filter(Boolean);
  callState.textContent = states.join(" · ");
  callState.hidden = states.length === 0;
}
mountChatPreferences(element("#chat-preferences"));
mountSettingsWorkspace(settingsPanel, () => running);
async function readOperatorCapabilities(search?: string) {
  const result = await window.overseer.settings.capabilities(search, true);
  if (!result.available) throw new Error(result.reason);
  return settingsCapabilitiesSchema.parse(result.body);
}
mountProblemReporter({
  button: element<HTMLButtonElement>("#report-problem"),
  host: element("#problem-report-root"),
  getSessionId: () => (sessionSelection.mode === "resume" ? sessionSelection.sessionId : undefined),
  getDefaultModel: () => window.overseer.problemReports.defaultModel(),
  getProviders: async (search) => (await readOperatorCapabilities(search)).operator.providers,
  send: (report) => window.overseer.problemReports.send(report),
  openThread: (link) => window.overseer.openLink(link),
  platform: "desktop",
});
const pausedReminders = mountPausedReminders(element("#paused-reminders-root"), {
  async resume(reminderId, revision) {
    const result = await window.overseer.reminders.resume(reminderId, revision);
    return result.available
      ? { ok: true }
      : { ok: false, status: result.status, message: result.reason };
  },
  refresh: () => reminderStrip.refresh(),
});
const reminderStrip = mountReminderStrip(element("#reminders-root"), {
  load: async () => {
    const read = pausedReminders.beginRead();
    const result = await window.overseer.reminders.list();
    if (!result.available) throw new Error(result.reason);
    // The same read shows paused reminders, so the panel adds no polling of its own.
    pausedReminders.update(result.body, read);
    return result.body;
  },
  acknowledge: async (itemId) => {
    const result = await window.overseer.reminders.ack(itemId);
    // 404: another client already cleared it.
    if (!result.available && result.status !== 404) throw new Error(result.reason);
  },
});
const brainModel = mountBrainModel(element("#operator-picker-root"), async (sessionId, change) => {
  const result = await window.overseer.settings.operatorModel(sessionId, change);
  if (!result.available) throw new Error(result.reason);
  return sessionModelSchema.parse(result.body);
});
chatMic.addEventListener("click", () => startButton.click());

let closedDrawerHeight = 0;

function isDrawerHeightTransitioning() {
  return (
    chatDrawer.getAnimations?.().some((animation) => animation.playState === "running") ?? false
  );
}

function syncClosedDrawerHeight() {
  if (
    chatDrawer.dataset.open !== "true" &&
    !chatDrawer.style.height &&
    chatDrawer.offsetHeight > 0 &&
    !isDrawerHeightTransitioning()
  ) {
    closedDrawerHeight = chatDrawer.offsetHeight;
  }
}

function measureDrawerBounds() {
  syncClosedDrawerHeight();
  const closedHeight =
    closedDrawerHeight > 0
      ? closedDrawerHeight
      : Math.max(
          chatDrawerToggle.offsetHeight,
          chatDrawerToggle.offsetHeight + taskForm.offsetHeight + 12,
        );
  const openHeight = window.innerHeight - topbar.offsetHeight - callHeadHeight;
  return { closedHeight, openHeight: Math.max(closedHeight, openHeight) };
}

/** Wide windows keep the call and the conversation side by side, so the drawer never closes there. */
const splitLayout = window.matchMedia("(min-width: 880px)");
const topbar = element<HTMLElement>(".topbar");
const cameraDock = element<HTMLElement>(".camera-dock");
const carryCallLayout = createLayoutCarrier(
  [orbHost, activeName, element<HTMLElement>(".voice-caption"), element(".halo-controls")],
  { reduceMotion: () => window.matchMedia("(prefers-reduced-motion: reduce)").matches },
);
let drawerRequested = false;
let callHeadHeight = 108;

/** The open drawer starts where the compact call header ends, whatever that header has to hold. */
function measureCallHead() {
  document.documentElement.style.setProperty(
    "--camera-dock-height",
    `${cameraDock.offsetHeight}px`,
  );
  if (voiceStage.dataset.haloLayout !== "compact") return;
  callHeadHeight = voiceStage.offsetHeight;
  document.documentElement.style.setProperty("--call-head-height", `${callHeadHeight}px`);
}

function setChatDrawer(open: boolean, focus = false) {
  drawerRequested = open;
  const shown = open || splitLayout.matches;
  const layout = splitLayout.matches ? "split" : shown ? "compact" : "full";
  const applyLayout = () => {
    voiceStage.dataset.haloLayout = layout;
    chatDrawer.dataset.open = String(shown);
    measureCallHead();
  };
  if (voiceStage.dataset.haloLayout === layout) applyLayout();
  else carryCallLayout(applyLayout);

  chatDrawerToggle.setAttribute("aria-expanded", String(shown));
  conversationContainer.inert = !shown;
  conversationContainer.setAttribute("aria-hidden", String(!shown));
  if (shown) {
    void phoneInbox.refresh();
  } else {
    phoneInbox.close();
  }
  syncDesktopOrb();
  if (open && focus) requestAnimationFrame(() => taskInput.focus());
}

splitLayout.addEventListener("change", () => {
  // Narrowing the window must not hide what the owner is typing or answering.
  setChatDrawer(drawerRequested || chatDrawer.contains(document.activeElement));
});
const callHeadObserver = new ResizeObserver(measureCallHead);
callHeadObserver.observe(voiceStage);
callHeadObserver.observe(cameraDock);
setChatDrawer(false);
new ResizeObserver(syncClosedDrawerHeight).observe(chatDrawer, { box: "border-box" });
chatDrawer.addEventListener("transitionend", syncClosedDrawerHeight);
taskInput.addEventListener("focus", () => {
  if (chatDrawer.dataset.open !== "true") setChatDrawer(true);
});

let drawerDrag:
  | {
      pointerId: number;
      startY: number;
      startHeight: number;
      closedHeight: number;
      openHeight: number;
      moved: boolean;
    }
  | undefined;

chatDrawerToggle.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  const { closedHeight, openHeight } = measureDrawerBounds();
  drawerDrag = {
    pointerId: event.pointerId,
    startY: event.clientY,
    startHeight: chatDrawer.getBoundingClientRect().height,
    closedHeight,
    openHeight,
    moved: false,
  };
  chatDrawerToggle.setPointerCapture(event.pointerId);
});

chatDrawerToggle.addEventListener("pointermove", (event) => {
  if (!drawerDrag || drawerDrag.pointerId !== event.pointerId) return;
  const delta = drawerDrag.startY - event.clientY;
  if (!drawerDrag.moved) {
    if (Math.abs(delta) < 5) return;
    drawerDrag.moved = true;
    chatDrawer.dataset.dragging = "true";
    chatDrawer.style.transition = "none";
  }
  const height = Math.max(
    drawerDrag.closedHeight,
    Math.min(drawerDrag.openHeight, drawerDrag.startHeight + delta),
  );
  chatDrawer.style.height = `${height}px`;
});

function finishDrawerDrag(event: PointerEvent) {
  if (!drawerDrag || drawerDrag.pointerId !== event.pointerId) return;
  const drag = drawerDrag;
  drawerDrag = undefined;
  delete chatDrawer.dataset.dragging;
  chatDrawer.style.removeProperty("transition");
  chatDrawer.style.removeProperty("height");
  if (event.type === "pointercancel") return;
  if (!drag.moved) {
    const opening = chatDrawer.dataset.open !== "true";
    setChatDrawer(opening, opening);
    return;
  }
  const height = Math.max(
    drag.closedHeight,
    Math.min(drag.openHeight, drag.startHeight + drag.startY - event.clientY),
  );
  setChatDrawer(height > (drag.closedHeight + drag.openHeight) / 2);
}

chatDrawerToggle.addEventListener("pointerup", finishDrawerDrag);
chatDrawerToggle.addEventListener("pointercancel", finishDrawerDrag);
chatDrawerToggle.addEventListener("click", (event) => {
  if (event.detail !== 0) return;
  const opening = chatDrawer.dataset.open !== "true";
  setChatDrawer(opening, opening);
});

const commandButton = element<HTMLButtonElement>("#choose-command");
const commandDialog = element<HTMLDialogElement>("#command-dialog");
const commandContent = element<HTMLElement>("#command-content");
const commandInsert = element<HTMLButtonElement>("#command-insert");
commandButton.hidden = !window.overseer.localCommands;

const computerUseButton = bindComputerUseButton(
  {
    button: element<HTMLButtonElement>("#computer-use-toggle"),
    description: element<HTMLElement>("#computer-use-description"),
    live: element<HTMLElement>("#computer-use-live"),
  },
  () => computerUse.toggle(),
);
const computerUse = createComputerUseController({
  supported: Boolean(window.overseer.localComputerUse),
  ensureControl: () => ensureComposerControl(),
  send: (message) => window.overseer.control.send(message),
  onRender: (view) => computerUseButton.render(view),
  onError: (message) => entry("error", message),
});

const cameraPanel = element<HTMLElement>("#camera-panel");
const cameraPreview = element<HTMLVideoElement>("#camera-preview");
const camera = bindCamera({
  button: element<HTMLButtonElement>("#camera-toggle"),
  panel: cameraPanel,
  preview: cameraPreview,
  title: element<HTMLElement>("#camera-title"),
  follow: element<HTMLButtonElement>("#camera-follow"),
  stop: element<HTMLButtonElement>("#camera-stop"),
  notice: element<HTMLElement>("#camera-notice"),
  live: element<HTMLElement>("#camera-live"),
  getAudioStream: () => microphone,
});

const screenShareToggle = element<HTMLButtonElement>("#screen-share-toggle");
const screenSharePanel = element<HTMLElement>("#screen-share-panel");
const screenSharePreview = element<HTMLVideoElement>("#screen-share-preview");
const screenShareTitle = element<HTMLElement>("#screen-share-title");
const screenShareSource = element<HTMLElement>("#screen-share-source");
const screenShareSwitch = element<HTMLButtonElement>("#screen-share-switch");
const screenShareStop = element<HTMLButtonElement>("#screen-share-stop");
const screenShareNotice = element<HTMLElement>("#screen-share-notice");
const screenShareLive = element<HTMLElement>("#screen-share-live");
const screenSharePickerDialog = element<HTMLDialogElement>("#screen-share-picker-dialog");
const screenSharePickerTitle = element<HTMLElement>("#screen-share-picker-title");
const screenSharePickerStatus = element<HTMLElement>("#screen-share-picker-status");
const screenSharePickerList = element<HTMLElement>("#screen-share-picker-list");
const screenSharePickerCancel = element<HTMLButtonElement>("#screen-share-picker-cancel");
const screenSharePickerConfirm = element<HTMLButtonElement>("#screen-share-picker-confirm");
const SCREEN_SHARE_NOTICE_MS = 8_000;
let screenShareNoticeTimer: ReturnType<typeof setTimeout> | undefined;
let shownScreenShareNotice: string | undefined;
let lastScreenShareAnnouncement = "";
let attachedCameraTrack: MediaStreamTrack | undefined;
let pendingChosenScreenSourceName: string | null = null;
let screenShareSwitching = false;
let screenShareWasActive = false;
let screenSharePickerTrigger: HTMLElement | null = null;

function canStartLiveScreenShare(state: LiveVideoViewState = liveVideo.state()): boolean {
  return (
    running &&
    voiceProvider === "openai" &&
    identity !== undefined &&
    activity !== "standby" &&
    (state.canSendVideo || analysisSwapQueue.isSwapping())
  );
}

function renderScreenSharePickerOptions(
  sources: ReadonlyArray<{ id: string; name: string; kind: "screen" | "window" }>,
  activeSourceId: string | null,
) {
  screenSharePickerList.replaceChildren();
  const screens = sources.filter((source) => source.kind === "screen");
  const windows = sources.filter((source) => source.kind === "window");
  const groups = [
    { label: "Screens", items: screens },
    { label: "Windows", items: windows },
  ].filter((group) => group.items.length > 0);

  for (const group of groups) {
    const groupElement = document.createElement("div");
    groupElement.className = "screen-share-picker__group";
    groupElement.setAttribute("role", "group");
    groupElement.setAttribute("aria-label", group.label);

    const heading = document.createElement("span");
    heading.className = "screen-share-picker__group-label";
    heading.setAttribute("aria-hidden", "true");
    heading.textContent = group.label;
    groupElement.append(heading);

    for (const source of group.items) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "screen-share-picker__option";
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", "false");
      item.dataset.sourceId = source.id;
      item.dataset.sourceKind = source.kind;

      const name = document.createElement("span");
      name.className = "screen-share-picker__name";
      name.textContent = source.name;

      const badge = document.createElement("span");
      badge.className = "screen-share-picker__badge";
      badge.textContent =
        source.id === activeSourceId
          ? `${displayMediaSourceKindLabel(source.kind)} · Current`
          : displayMediaSourceKindLabel(source.kind);

      item.append(name, badge);
      item.addEventListener("click", () => {
        screenSharePicker.select(source.id);
      });
      item.addEventListener("dblclick", () => {
        screenSharePicker.select(source.id);
        screenSharePicker.confirm();
      });
      groupElement.append(item);
    }
    screenSharePickerList.append(groupElement);
  }
  screenSharePickerList.hidden = sources.length === 0;
}

const screenSharePicker = createRendererDisplayMediaSwitcher({
  view: {
    show(sources, activeSourceId, mode) {
      renderScreenSharePickerOptions(sources, activeSourceId);
      screenSharePickerTitle.textContent =
        mode === "start" ? "Choose screen to share" : "Switch shared source";
      screenSharePickerConfirm.disabled = true;
      screenSharePickerStatus.textContent =
        mode === "start"
          ? "Multiple displays detected. Choose a display or window to share."
          : "Choose a display or window to share.";
      screenSharePickerDialog.returnValue = "";
      if (screenSharePickerDialog.open) screenSharePickerDialog.close();
      screenSharePickerDialog.showModal();
      screenSharePickerCancel.focus();
    },
    renderSelection(selectedId, selected, mode) {
      for (const item of screenSharePickerList.querySelectorAll<HTMLButtonElement>(
        ".screen-share-picker__option",
      )) {
        item.setAttribute("aria-selected", String(item.dataset.sourceId === selectedId));
      }
      screenSharePickerConfirm.disabled = !selected;
      screenSharePickerStatus.textContent = selected
        ? `Selected ${displayMediaSourceKindLabel(selected.kind).toLowerCase()}: ${selected.name}.`
        : mode === "start"
          ? "Multiple displays detected. Choose a display or window to share."
          : "Choose a display or window to share.";
    },
    close({ reason, mode }) {
      screenSharePickerList.replaceChildren();
      screenSharePickerList.hidden = true;
      screenSharePickerStatus.textContent = "";
      screenSharePickerConfirm.disabled = true;
      if (screenSharePickerDialog.open) screenSharePickerDialog.close();
      const trigger =
        screenSharePickerTrigger ?? (mode === "start" ? screenShareToggle : screenShareSwitch);
      screenSharePickerTrigger = null;
      if (reason === "cancel") {
        const triggerVisible =
          trigger.isConnected &&
          !trigger.hidden &&
          !(trigger === screenShareSwitch && screenSharePanel.hidden) &&
          !(trigger instanceof HTMLButtonElement && trigger.disabled);
        if (triggerVisible) {
          trigger.focus();
        } else if (
          screenShareToggle.isConnected &&
          !screenShareToggle.hidden &&
          !screenShareToggle.disabled
        ) {
          screenShareToggle.focus();
        }
      }
    },
  },
  onConfirmSource: async (source, mode) => {
    if (screenShareSwitching) return;
    screenShareSwitching = true;
    screenShareSwitch.disabled = true;
    try {
      await confirmDisplayMediaSelection({
        source,
        mode,
        selectSource: (payload) => window.overseer.screenShare.selectSource(payload),
        cancelSwitch: () => window.overseer.screenShare?.cancelSwitch() ?? Promise.resolve(false),
        getScreenSharePhase: () => liveVideo.state().screenSharePhase,
        canStartScreenShare: () => canStartLiveScreenShare(),
        setPendingSourceName: (name) => {
          pendingChosenScreenSourceName = name;
        },
        switchScreenShare: () => liveVideo.switchScreenShare(),
        startScreenShare: () => liveVideo.startScreenShare({ explicitSelection: true }),
        showNotice: (message) => setCoordinatorScreenShareNotice(message),
      });
    } finally {
      screenShareSwitching = false;
      renderLiveVideo();
    }
  },
  onCancel: () => {
    void window.overseer.screenShare?.cancelSwitch().catch(() => {});
  },
});

async function openScreenShareSwitcher() {
  if (screenShareSwitching || screenSharePicker.isOpen()) return;
  if (!window.overseer.screenShare) {
    setCoordinatorScreenShareNotice("Source switching is not available in this desktop host.");
    return;
  }
  screenShareSwitch.disabled = true;
  try {
    const listed = await window.overseer.screenShare.listSources();
    if (!listed.available || listed.sources.length === 0) {
      setCoordinatorScreenShareNotice(
        listed.reason ?? "No shareable screens or windows were found.",
      );
      return;
    }
    if (liveVideo.state().screenSharePhase !== "on") return;
    screenSharePickerTrigger = screenShareSwitch;
    screenSharePicker.open(listed.sources, listed.activeSourceId, "switch");
  } catch {
    setCoordinatorScreenShareNotice("Could not list available screens and windows.");
  } finally {
    renderLiveVideo();
  }
}

screenSharePickerList.addEventListener("keydown", (event) => {
  const options = [
    ...screenSharePickerList.querySelectorAll<HTMLButtonElement>(".screen-share-picker__option"),
  ];
  if (!options.length) return;
  const active = document.activeElement;
  const index = active instanceof HTMLButtonElement ? options.indexOf(active) : -1;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    options[(index + 1) % options.length]!.focus();
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    options[(index - 1 + options.length) % options.length]!.focus();
  } else if (event.key === "Home") {
    event.preventDefault();
    options[0]!.focus();
  } else if (event.key === "End") {
    event.preventDefault();
    options.at(-1)!.focus();
  }
});

screenSharePickerDialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  screenSharePicker.cancel();
});
screenSharePickerDialog.addEventListener("close", () => {
  if (!screenSharePickerDialog.open) screenSharePicker.cancel();
});
screenSharePickerCancel.addEventListener("click", () => {
  screenSharePicker.cancel();
});
screenSharePickerConfirm.addEventListener("click", () => {
  screenSharePicker.confirm();
});

let coordinatorScreenShareNotice: string | undefined;
let lastLiveVideoNotice: string | undefined;

function setCoordinatorScreenShareNotice(text: string | undefined) {
  coordinatorScreenShareNotice = text;
  if (text && shownScreenShareNotice === text) {
    // Allow repeated failures with identical messages to re-trigger the 8s display timer.
    shownScreenShareNotice = undefined;
  }
  showScreenShareNotice(text);
}

function showScreenShareNotice(text: string | undefined) {
  if (text === shownScreenShareNotice) return;
  shownScreenShareNotice = text;
  if (screenShareNoticeTimer) clearTimeout(screenShareNoticeTimer);
  screenShareNoticeTimer = undefined;
  screenShareNotice.textContent = text ?? "";
  screenShareNotice.hidden = !text;
  if (text) {
    screenShareNoticeTimer = setTimeout(() => {
      screenShareNotice.hidden = true;
      screenShareNotice.textContent = "";
      if (shownScreenShareNotice === text) shownScreenShareNotice = undefined;
      if (coordinatorScreenShareNotice === text) coordinatorScreenShareNotice = undefined;
    }, SCREEN_SHARE_NOTICE_MS);
  }
}

function renderLiveVideo(state: LiveVideoViewState = liveVideo.state()) {
  const visible = running && voiceProvider === "openai";
  const phase = state.screenSharePhase;
  const pressed = phase === "on";
  const canStart = canStartLiveScreenShare(state);
  const badge = formatScreenShareBadge(phase, state.screenShareSourceName, { visible, canStart });

  screenShareToggle.hidden = !visible;
  screenShareToggle.disabled = !visible || (phase === "off" && !canStart);
  screenShareToggle.setAttribute("aria-pressed", String(pressed));
  screenShareToggle.setAttribute("aria-label", badge.toggleAriaLabel);
  screenShareToggle.title = badge.toggleTitle;
  screenShareToggle.dataset.state = phase;
  screenSharePanel.hidden = phase === "off";
  screenSharePanel.dataset.state = phase;
  renderCallState();
  screenSharePanel.setAttribute("aria-label", badge.panelAriaLabel);
  screenShareTitle.textContent = badge.panelTitle;
  screenShareSource.textContent = badge.sourceLabel ?? "";
  screenShareSource.title = badge.sourceLabel ?? "";
  screenShareSource.hidden = !badge.sourceLabel;
  screenShareSwitch.disabled = phase !== "on" || screenShareSwitching;

  // Cancel the picker AFTER updating panel/button visibility so focus fallback sees the real
  // disabled/hidden state of `#screen-share-switch` and falls back to `#screen-share-toggle`.
  const pickerMode = screenSharePicker.mode();
  if (
    (pickerMode === "switch" && phase === "off") ||
    (pickerMode === "start" && (!canStart || phase === "on"))
  ) {
    screenSharePicker.cancel();
  }

  const previewStream =
    phase !== "off" && state.screenShareStream instanceof MediaStream
      ? state.screenShareStream
      : null;
  if (!previewStream) {
    if (screenSharePreview.srcObject) screenSharePreview.srcObject = null;
  } else if (screenSharePreview.srcObject !== previewStream) {
    screenSharePreview.srcObject = previewStream;
    void screenSharePreview.play().catch(() => {});
  }

  if (state.notice !== lastLiveVideoNotice) {
    lastLiveVideoNotice = state.notice;
    if (state.notice !== undefined) {
      coordinatorScreenShareNotice = undefined;
    }
  }
  if (!visible) {
    coordinatorScreenShareNotice = undefined;
  }
  showScreenShareNotice(visible ? (coordinatorScreenShareNotice ?? state.notice) : undefined);
  if (state.announcement !== lastScreenShareAnnouncement) {
    lastScreenShareAnnouncement = state.announcement;
    screenShareLive.textContent = state.announcement;
  }
}

const liveVideo = createLiveVideoTransport({
  consumeChosenScreenSourceName: () => {
    const chosen = pendingChosenScreenSourceName;
    pendingChosenScreenSourceName = null;
    return chosen;
  },
  onPrepareAmbientScreenShare: () =>
    window.overseer.screenShare?.prepareAmbientShare().then(() => undefined),
  onScreenShareCommitted: () =>
    window.overseer.screenShare?.commitActiveSource().then(() => undefined),
  onScreenShareAborted: () =>
    window.overseer.screenShare?.discardPendingSource().then(() => undefined),
  onStopCamera: () => camera.stop("user"),
  onStateChange: (state) => {
    const isSharing = state.screenSharePhase === "on";
    if (isSharing !== screenShareWasActive) {
      coordinatorScreenShareNotice = undefined;
    }
    if (screenShareWasActive && state.screenSharePhase === "off") {
      void window.overseer.screenShare?.notifyStopped().catch(() => {});
    }
    screenShareWasActive = isSharing;
    renderLiveVideo(state);
    liveVideoStats.onStateChange(state);
  },
});

window.overseer.screenShare?.onSourceGranted((source) => {
  liveVideo.setScreenShareSourceName(source.name);
});
window.overseer.screenShare?.onPermissionDenied(({ reason }) => {
  liveVideo.reportScreenShareBlocked({ kind: "permission-denied", reason });
});
window.overseer.screenShare?.onNeedsSourceChoice(({ sources }) => {
  if (!canStartLiveScreenShare() || sources.length === 0) return;
  if (!liveVideo.reportScreenShareBlocked({ kind: "needs-choice" })) return;
  if (screenShareSwitching || screenSharePicker.isOpen()) return;
  screenSharePickerTrigger = screenShareToggle;
  screenSharePicker.open(sources, null, "start");
});
window.overseer.screenShare?.onStopRequested(({ reason }) => {
  screenSharePicker.cancel();
  void liveVideo.stopScreenShare(reason === "window-closed" ? "window-closed" : "ended");
});

let activeSwapGeneration = 0;

const liveVideoStats = createLiveVideoStatsPublisher({
  getIdentity: () => (running && voiceProvider === "openai" ? identity : undefined),
  getSource: () => liveVideo.state().source,
  getPeerGeneration: () => liveVideo.getPeerGeneration(),
  getSwapGeneration: () => activeSwapGeneration,
  isSwapping: () => liveVideo.isSwapping(),
  readStats: () => liveVideo.readStats(),
  send: (payload) => window.overseer.control.send(payload),
});

function syncCameraTrackToLiveVideo() {
  const state = cameraPanel.dataset.state;
  if (state === "on") {
    const stream = cameraPreview.srcObject;
    const track =
      stream instanceof MediaStream
        ? stream.getVideoTracks().find((candidate) => candidate.readyState !== "ended")
        : undefined;
    if (track && track !== attachedCameraTrack) {
      attachedCameraTrack = track;
      void liveVideo.attachCameraTrack(track).catch(showError);
    }
    return;
  }
  if (state === "off") {
    attachedCameraTrack = undefined;
    void liveVideo.detachCamera().catch(showError);
  }
}

cameraPreview.addEventListener("loadedmetadata", () => {
  if (cameraPanel.dataset.state === "on") syncCameraTrackToLiveVideo();
});

new MutationObserver(() => {
  syncCameraTrackToLiveVideo();
  renderCallState();
}).observe(cameraPanel, { attributes: true, attributeFilter: ["data-state"] });

screenShareToggle.addEventListener("click", () => {
  void liveVideo.toggleScreenShare().catch(showError);
});
screenShareSwitch.addEventListener("click", () => {
  void openScreenShareSwitcher().catch(showError);
});
screenShareStop.addEventListener("click", () => {
  void liveVideo.stopScreenShare("user").catch(showError);
});
const desktopPrewarmer = new DesktopInstantConnectPrewarmer({
  prepareVideo: (targetPeer) => liveVideo.preparePeer(targetPeer),
  warmConnection: (input) => window.overseer.warmConnection(input),
  revokeConnection: (ticketId) => window.overseer.revokeConnection(ticketId),
});

type ActiveDesktopCallLatency = {
  voiceSessionId: string;
  connectMode: CallConnectMode;
  fallbackReason?: string;
  ticketAgeMs?: number;
  marks: CallConnectStageTimestamps;
  activated: boolean;
  reported: boolean;
  fallbackTimer?: number;
  audioProbeTimer?: number;
};

let activeCallLatency: ActiveDesktopCallLatency | undefined;
let callLifetime = new AbortController();
// Only a committed call owns session-wide hangup (including analysis swaps).
// Between recovery and replacement we own just the retired warm provider ID.
let openAiHangup: { desktopAttemptId: string; providerSessionId?: string } | undefined;

function clearDesktopCallLatencyTimers(tracker: ActiveDesktopCallLatency | undefined) {
  if (!tracker) return;
  if (tracker.fallbackTimer !== undefined) {
    window.clearTimeout(tracker.fallbackTimer);
    tracker.fallbackTimer = undefined;
  }
  if (tracker.audioProbeTimer !== undefined) {
    window.clearInterval(tracker.audioProbeTimer);
    tracker.audioProbeTimer = undefined;
  }
}

function flushDesktopCallLatency(tracker: ActiveDesktopCallLatency | undefined) {
  if (!tracker || tracker.reported || !tracker.activated) return;
  tracker.reported = true;
  clearDesktopCallLatencyTimers(tracker);
  const deltas = computeCallConnectLatencyDeltas(tracker.marks);
  const sample: CallConnectLatencySample = {
    sampleId: crypto.randomUUID(),
    voiceSessionId: tracker.voiceSessionId,
    surface: "desktop",
    connectMode: tracker.connectMode,
    recordedAt: new Date().toISOString(),
    ...(tracker.fallbackReason ? { fallbackReason: tracker.fallbackReason } : {}),
    ...(tracker.ticketAgeMs !== undefined ? { ticketAgeMs: tracker.ticketAgeMs } : {}),
    stageTimestampsMs: { ...tracker.marks },
    ...deltas,
  };
  void window.overseer.reportCallLatency(sample).catch(() => {});
}

function armDesktopCallLatencyMonitor(
  tracker: ActiveDesktopCallLatency | undefined,
  currentPeer: RTCPeerConnection | undefined,
) {
  if (
    !tracker ||
    tracker.reported ||
    !tracker.activated ||
    tracker.marks.sessionStartedAtMs === undefined
  ) {
    return;
  }
  if (tracker.fallbackTimer === undefined) {
    tracker.fallbackTimer = window.setTimeout(() => flushDesktopCallLatency(tracker), 5_000);
  }
  if (tracker.audioProbeTimer === undefined && tracker.marks.firstAudioAtMs === undefined) {
    let probing = false;
    tracker.audioProbeTimer = window.setInterval(() => {
      if (probing || tracker.reported || activeCallLatency !== tracker) {
        if (tracker.reported || activeCallLatency !== tracker) {
          clearDesktopCallLatencyTimers(tracker);
        }
        return;
      }
      probing = true;
      void hasInboundAudioStarted({
        peer: currentPeer,
        isAudible: () => playbackIsAudible?.() === true,
      })
        .then((started) => {
          if (started && !tracker.reported && activeCallLatency === tracker) {
            tracker.marks.firstAudioAtMs = performance.now();
            flushDesktopCallLatency(tracker);
          }
        })
        .finally(() => {
          probing = false;
        });
    }, 40);
  }
}

function maybePrewarmSelectedSession() {
  if (running) return;
  if (sessionSelection.mode !== "resume" || !sessionSelection.sessionId) return;
  const selected = selectedCatalogItem();
  if (!selected || selected.provider !== "openai" || selected.deletion) return;
  void desktopPrewarmer.prewarm(selected.sessionId);
}

const stopLiveVideoForUnload = () => {
  callLifetime.abort();
  desktopPrewarmer.invalidate();
  screenSharePicker.cancel();
  attachedCameraTrack = undefined;
  liveVideoStats.stop();
  void liveVideo.reset();
};
window.addEventListener("beforeunload", stopLiveVideoForUnload);
window.addEventListener("pagehide", stopLiveVideoForUnload);

const ownerFace = bindOwnerFaceEnrollment({
  badge: element<HTMLElement>("#owner-face-badge"),
  summary: element<HTMLElement>("#owner-face-summary"),
  note: element<HTMLElement>("#owner-face-note"),
  sharing: element<HTMLLabelElement>("#owner-face-sharing"),
  shareCheckbox: element<HTMLInputElement>("#owner-face-share"),
  enrollButton: element<HTMLButtonElement>("#owner-face-enroll"),
  removeButton: element<HTMLButtonElement>("#owner-face-remove"),
  dialog: element<HTMLDialogElement>("#owner-face-dialog"),
  video: element<HTMLVideoElement>("#owner-face-video"),
  frameOverlay: element<HTMLElement>("#owner-face-frame-overlay"),
  progressBar: element<HTMLElement>("#owner-face-progress"),
  statusText: element<HTMLElement>("#owner-face-status-text"),
  guidanceText: element<HTMLElement>("#owner-face-guidance"),
  retryButton: element<HTMLButtonElement>("#owner-face-retry"),
  cancelButton: element<HTMLButtonElement>("#owner-face-cancel"),
  onProfileChanged: () => camera.refreshOwnerProfile(),
});

/** Tells the camera what the call is now, so it can turn itself off when the call no longer allows it. */
function syncCamera() {
  camera.update({
    running,
    provider: voiceProvider,
    identity: identity
      ? { sessionId: identity.sessionId, connectionEpoch: identity.connectionEpoch }
      : undefined,
    standby: activity === "standby",
    indicator: bubbleClient.active(),
  });
  if (activity === "standby") void liveVideo.stopScreenShare("standby");
  renderLiveVideo();
}

function commandScope() {
  const selected = selectedCatalogItem();
  if (
    commandButton.hidden ||
    taskInput.disabled ||
    taskInput.value ||
    composerAttachments.size ||
    activeTaskId ||
    selected?.deletion
  )
    return;
  return JSON.stringify([
    sessionSelection,
    selected?.contextEpoch,
    identity?.sessionId,
    identity?.connectionEpoch,
  ]);
}

const chooser = commandChooser({
  api: window.overseer.commands,
  scope: commandScope,
  close() {
    commandDialog.close();
    commandContent.replaceChildren();
  },
  insert(text) {
    taskInput.value = text;
    taskInput.dispatchEvent(new Event("input"));
    taskInput.focus();
  },
  render(view) {
    const review = "text" in view;
    commandInsert.disabled = !review;
    element<HTMLElement>("#command-disclosure").hidden = !review;
    element<HTMLElement>("#command-title").textContent = review
      ? view.label
      : "Imported commands and skills";
    commandContent.replaceChildren();
    if ("status" in view) {
      commandContent.textContent = view.status;
    } else if (review) {
      const preview = document.createElement("pre");
      preview.textContent = view.text;
      preview.tabIndex = 0;
      commandContent.append(preview);
      preview.focus();
    } else {
      for (const choice of view.choices) {
        const button = document.createElement("button");
        button.className = "button";
        button.type = "button";
        button.textContent = choice.label;
        button.addEventListener("click", () => void chooser.load(choice));
        commandContent.append(button);
      }
      commandContent.querySelector("button")?.focus();
    }
  },
});
commandButton.addEventListener("click", () => {
  if (!commandScope()) return;
  setChatDrawer(true);
  commandDialog.showModal();
  void chooser.load();
});
commandDialog.addEventListener("cancel", chooser.cancel);
element("#command-cancel").addEventListener("click", chooser.cancel);
commandInsert.addEventListener("click", chooser.insert);

function resizeTaskInput() {
  taskInput.style.height = "auto";
  const lineHeight = Number.parseFloat(getComputedStyle(taskInput).lineHeight) || 22;
  taskInput.style.height = `${Math.min(taskInput.scrollHeight, lineHeight * 6 + 20)}px`;
}

/** Fails files whose connection is gone, so they are never sent or deleted through another. */
function syncComposerFence() {
  if (!expireComposerFiles(composerAttachments.values(), controlLost ? undefined : identity))
    return false;
  renderAttachments();
  return true;
}

function updateComposerAvailability() {
  if (syncComposerFence()) return;
  const uploading = [...composerAttachments.values()].some((item) => item.state === "uploading");
  const readyCount = [...composerAttachments.values()].filter(
    (item) => item.state === "ready",
  ).length;
  const deleting = Boolean(selectedCatalogItem()?.deletion);
  const canCompose = !activeTaskId && !deleting;
  const btwQuestion = parseBtwCommand(taskInput.value);
  const canBtw = btwQuestion !== null && !deleting;
  const thinking =
    !!activeTaskId && !!identity && !pendingApproval && !pendingQuestion
      ? (chatProjection.caption(activeTaskId) ?? "Thinking")
      : undefined;
  presentCaption(activeTaskId, thinking, running);
  chatMic.setAttribute("aria-pressed", String(running));
  chatMic.setAttribute("aria-label", running ? "End voice call" : "Start voice call");
  chatMic.title = chatMic.getAttribute("aria-label")!;
  sendTaskButton.hidden = !!activeTaskId && !canBtw;
  cancelButton.disabled = heldTasks.stopTarget(activeTaskId) === undefined;
  const hasText = taskInput.value.trim().length > 0;
  // `/btw` side questions stay available while a foreground turn is running.
  taskInput.disabled = deleting;
  commandButton.disabled = !commandScope();
  computerUse.setSessionBlocked(deleting);
  chooser.current();
  lookPicker.current();
  addAttachmentButton.disabled = !canCompose || uploading || readyCount >= MAX_ATTACHMENT_FILES;
  const sendBlock = composerSendBlock(composerAttachments.values());
  sendTaskButton.disabled = (!canCompose && !canBtw) || !hasText || (!canBtw && !!sendBlock);
  if (sendBlock) sendTaskButton.title = sendBlock;
  else sendTaskButton.removeAttribute("title");
  reportDesktopIdleState();
}

function renderAttachments() {
  for (const root of attachmentRoots) root.unmount();
  attachmentRoots = [];
  attachmentList.replaceChildren();
  for (const item of composerAttachments.values()) {
    const chip = document.createElement("div");
    chip.className = "attachment-chip";
    chip.dataset.state = item.state;
    if (!renderedAttachmentIds.has(item.uploadId)) chip.dataset.entering = "true";
    chip.title = item.error ?? item.filename;
    const icon = document.createElement("span");
    icon.className = "attachment-chip__icon";
    const iconRoot = createRoot(icon);
    attachmentRoots.push(iconRoot);
    iconRoot.render(
      createElement(item.state === "uploading" ? LoaderCircle : FileText, {
        size: 15,
        strokeWidth: 2,
      }),
    );
    const name = document.createElement("span");
    name.className = "attachment-chip__name";
    name.textContent = item.filename;
    const state = document.createElement("span");
    state.className = "attachment-chip__state";
    state.textContent =
      item.state === "failed" ? "Failed" : item.state === "uploading" ? "Uploading" : "Ready";
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "attachment-chip__remove";
    remove.setAttribute("aria-label", `Remove ${item.filename}`);
    remove.disabled = item.state === "uploading";
    const removeRoot = createRoot(remove);
    attachmentRoots.push(removeRoot);
    removeRoot.render(createElement(X, { size: 14, strokeWidth: 2 }));
    remove.addEventListener("click", () => {
      void removeAttachment(item).catch(showError);
    });
    chip.append(icon, name, state, remove);
    attachmentList.append(chip);
  }
  const sendBlock = composerSendBlock(composerAttachments.values());
  if (sendBlock && [...composerAttachments.values()].some((item) => item.state === "failed")) {
    const hint = document.createElement("p");
    hint.className = "attachment-hint";
    hint.textContent = sendBlock;
    attachmentList.append(hint);
  }
  renderedAttachmentIds = new Set(composerAttachments.keys());
  attachmentList.hidden = composerAttachments.size === 0;
  updateComposerAvailability();
}

async function removeAttachment(item: ComposerAttachment) {
  syncComposerFence();
  if (item.attachment) {
    const result = await window.overseer.attachments.remove(item.attachment.id);
    if (!result.available) throw new Error(result.reason);
  }
  composerAttachments.delete(item.uploadId);
  renderAttachments();
}

async function discardComposerAttachments() {
  const items = [...composerAttachments.values()];
  composerAttachments.clear();
  renderAttachments();
  await Promise.allSettled(
    items.map(async (item) => {
      if (!item.attachment) return;
      const result = await window.overseer.attachments.remove(item.attachment.id);
      if (!result.available && !result.reason.includes("bound")) throw new Error(result.reason);
    }),
  );
}

function clearTimeline(message = "Start or resume a voice session.") {
  chatTimeline.clear(message);
  planChecklist.setSession(undefined);
  presentCaption(undefined, undefined);
  chatProjection.clear();
  void bubbleClient.setText(message).catch(reportBubblePresentationError);
  activeTaskId = undefined;
  heldTasks.clear();
  pendingApproval = undefined;
  pendingQuestion = undefined;
  actionApprovalCard.show(null);
  draftCard.show(null);
  btwClient.rejectPending("Conversation changed before side question answered");
  btwDrawer.dismiss();
  reminderPauseCard.show(null);
  reminderCreateCard.show(null);
  reminderMoveCard.show(null);
  approval.dataset.visible = "false";
  renderQuestion();
  updateComposerAvailability();
  renderedContextBoundaryFor = undefined;
}

function selectedCatalogItem(): SessionCatalogItem | undefined {
  if (sessionSelection.mode !== "resume") return undefined;
  return (
    sessionCatalog.find(({ sessionId }) => sessionId === sessionSelection.sessionId) ??
    (selectedCatalogRecord?.sessionId === sessionSelection.sessionId
      ? selectedCatalogRecord
      : undefined)
  );
}

const topicPanel = element<HTMLElement>("#recorded-topics");
const topicPicker = element<HTMLElement>("#recorded-topic-picker");
const topicSelect = element<HTMLSelectElement>("#recorded-topic");
const topicStatus = element<HTMLElement>("#recorded-topic-status");
const loadTopics = element<HTMLButtonElement>("#load-recorded-topics");
let hasRecordedTopics = false;
let topicRequest = 0;
function clearTopics() {
  topicRequest++;
  loadTopics.disabled = false;
  topicSelect.replaceChildren();
  topicPicker.hidden = true;
  topicStatus.textContent = "";
}
loadTopics.addEventListener("click", async () => {
  const selected = selectedCatalogItem();
  if (!selected || running || topicPanel.hidden) return;
  clearTopics();
  const request = topicRequest;
  loadTopics.disabled = true;
  try {
    const response = await window.overseer.history.recordedTopics(selected.sessionId);
    if (request !== topicRequest || running || topicPanel.hidden) return;
    if (!response.available || !Array.isArray(response.body))
      throw new Error("Recorded topics unavailable");
    const entries = response.body;
    topicSelect.add(new Option("Normal call", ""));
    for (const topic of entries) {
      if (
        !topic ||
        typeof topic.title !== "string" ||
        typeof topic.pointerId !== "string" ||
        !Number.isFinite(topic.closedMs)
      )
        throw new Error("Invalid recorded topic");
      topicSelect.add(
        new Option(
          new Date(topic.closedMs).toLocaleString() + " · " + topic.title,
          topic.pointerId,
        ),
      );
    }
    topicPicker.hidden = entries.length === 0;
    topicStatus.textContent = entries.length
      ? "Choose a recording to continue on your next voice call."
      : "No saved topics for this session.";
  } catch {
    if (request === topicRequest) topicStatus.textContent = "Recorded topics unavailable.";
  } finally {
    if (request === topicRequest) loadTopics.disabled = false;
  }
});
function updateBrainModel() {
  brainModel.setSession(
    sessionSelection.mode === "resume" ? sessionSelection.sessionId : undefined,
    selectedCatalogItem()?.threadGeneration,
  );
}

function setSessionSelection(selection: SessionSelection) {
  if (commandDialog.open) chooser.cancel();
  if (lookDialog.open) lookPicker.cancel();
  if (selection.sessionId !== sessionSelection.sessionId) {
    clearTopics();
    computerUse.reset(true);
    desktopPrewarmer.invalidate();
  }
  sessionSelection = selection;
  updateBrainModel();
  persistSessionSelection(localStorage, selection);
  sessionCatalogRequestFence = invalidateSessionCatalogLookup(sessionCatalogRequestFence);
  if (selection.mode === "resume") maybePrewarmSelectedSession();
}

function retryableDeletion(session: SessionCatalogItem | undefined) {
  const deletion = session?.deletion;
  return deletion && (deletion.state === "failed" || deletion.state === "indeterminate")
    ? deletion
    : undefined;
}

function renderSessionCatalog(
  focusId = sessionList.querySelector<HTMLElement>(".session-card:focus")?.dataset.sessionId,
) {
  const rows = document.createDocumentFragment();
  let focusedRow: HTMLButtonElement | undefined;
  const selected = selectedCatalogItem();
  updateBrainModel();
  publishSettingsScope();
  topicPanel.hidden =
    !hasRecordedTopics || running || selected?.provider !== "openai" || !!selected.deletion;
  if (topicPanel.hidden) clearTopics();
  for (const item of sessionCatalog) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "session-card";
    button.dataset.sessionId = item.sessionId;
    button.setAttribute("role", "option");
    button.setAttribute(
      "aria-selected",
      String(sessionSelection.mode === "resume" && sessionSelection.sessionId === item.sessionId),
    );
    button.disabled = running;
    const title = document.createElement("span");
    title.className = "session-card__title";
    title.textContent = new Date(item.createdAt).toLocaleString([], {
      dateStyle: "medium",
      timeStyle: "short",
    });
    const meta = document.createElement("span");
    meta.className = "session-card__meta";
    meta.textContent = `${item.provider === "openai" ? "OpenAI" : "Gemini"} · ${item.persona.displayName} r${item.persona.revision} · ${item.lastSequence} events`;
    const state = document.createElement("span");
    state.className = "session-card__state";
    state.dataset.state = item.deletion?.state ?? "available";
    state.textContent = item.quarantineReason ? "Read-only history" : sessionLifecycleLabel(item);
    button.append(title, meta, state);
    button.addEventListener("click", () => {
      if (item.quarantineReason) {
        showQuarantinedHistory(item, async (before) => {
          const result = await window.overseer.history.messages(item.sessionId, before);
          if (!result.available) throw new Error(result.reason);
          return result.body;
        });
        return;
      }
      setSessionSelection(resumeSessionSelection(item.sessionId));
      setActiveAssistantName(item.persona.displayName, item.persona.id);
      clearTimeline("Press Start voice to resume this session and replay its history.");
      renderSessionCatalog(item.sessionId);
      if (!item.deletion)
        lifecycleTask = lifecycleTask
          .then(() => replaySelectedSession(item))
          .catch(async (error) => {
            showError(error);
            sessionLibraryStatus.textContent =
              error instanceof Error ? error.message : "Session replay failed";
            await refreshSessionCatalog().catch(() => {});
          });
    });
    rows.append(button);
    if (item.sessionId === focusId) focusedRow = button;
  }
  if (sessionCatalog.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = selectedCatalogRecord
      ? "The selected session is outside the loaded page."
      : "No saved voice sessions yet.";
    rows.append(empty);
  }
  // Keep the full scroll range through focus restoration, even on a background refresh.
  sessionList.replaceChildren(rows);
  focusedRow?.focus({ preventScroll: true });
  const selectedRetry = retryableDeletion(selected);
  const loadedAllRetry = sessionCatalog
    .map((item) => retryableDeletion(item))
    .find((deletion) => deletion?.scope.kind === "all");
  const allDecision = globalDeleteAllDecision(sessionCatalogStatus, loadedAllRetry);
  newSessionButton.disabled = running || activeTaskId !== undefined;
  startButton.disabled = !running && selected?.deletion !== undefined;
  resetSessionButton.disabled =
    running || !selected || selected.deletion !== undefined || selected.hasOutstandingWork;
  checkResultsButton.disabled =
    !selected || selected.deletion !== undefined || selected.hasOutstandingWork;
  deleteSessionButton.disabled = running || !selected || selected.hasOutstandingWork;
  deleteSessionButton.textContent = selectedRetry ? "Retry deletion" : "Delete";
  deleteAllSessionsButton.disabled = running || !allDecision.enabled;
  deleteAllSessionsButton.textContent = allDecision.retry ? "Retry delete all" : "Delete all";
  deleteAllSessionsButton.title = allDecision.blocker ?? "Delete all saved voice sessions";
  loadMoreSessionsButton.disabled =
    sessionCatalogLoadingMore ||
    !loadMoreVisible({
      sessions: sessionCatalog,
      nextCursor: sessionCatalogNextCursor,
      hasMore: sessionCatalogHasMore,
      loadingMore: sessionCatalogLoadingMore,
      selectedRecord: selectedCatalogRecord,
    });
  loadMoreSessionsButton.hidden = !loadMoreVisible({
    sessions: sessionCatalog,
    nextCursor: sessionCatalogNextCursor,
    hasMore: sessionCatalogHasMore,
    loadingMore: sessionCatalogLoadingMore,
    selectedRecord: selectedCatalogRecord,
  });
  sessionLibraryStatus.textContent =
    sessionSelection.mode === "new" && allDecision.blocker
      ? allDecision.blocker
      : sessionSelection.mode === "new"
        ? "A new session will receive a new operator thread."
        : selected?.hasOutstandingWork
          ? "Finish or cancel outstanding work before Reset or deletion."
          : selected
            ? sessionLifecycleLabel(selected)
            : "Selected session is no longer available.";
}

function catalogState(): DesktopSessionCatalogState {
  return {
    sessions: sessionCatalog,
    nextCursor: sessionCatalogNextCursor,
    hasMore: sessionCatalogHasMore,
    loadingMore: sessionCatalogLoadingMore,
    selectedRecord: selectedCatalogRecord,
  };
}

function applyCatalogState(state: DesktopSessionCatalogState) {
  sessionCatalog = state.sessions;
  sessionCatalogNextCursor = state.nextCursor;
  sessionCatalogHasMore = state.hasMore;
  sessionCatalogLoadingMore = state.loadingMore;
  selectedCatalogRecord = state.selectedRecord;
}

async function resolveSelectedCatalogRecord() {
  if (sessionSelection.mode !== "resume") {
    selectedCatalogRecord = undefined;
    return;
  }
  const selectedSessionId = sessionSelection.sessionId;
  if (!selectedSessionId) return;
  if (sessionCatalog.some(({ sessionId }) => sessionId === selectedSessionId)) {
    selectedCatalogRecord = undefined;
    return;
  }
  const started = beginSessionCatalogLookup(sessionCatalogRequestFence, selectedSessionId);
  sessionCatalogRequestFence = started.state;
  try {
    const result = await window.overseer.history.item(selectedSessionId);
    if (
      !canCommitSessionCatalogLookup(
        sessionCatalogRequestFence,
        started.request,
        sessionSelection.mode === "resume" ? sessionSelection.sessionId : undefined,
      )
    )
      return;
    if (!result.available) {
      if (result.status === 404) {
        selectedCatalogRecord = undefined;
        setSessionSelection(createNewSessionSelection());
        return;
      }
      throw new Error(result.reason);
    }
    applyCatalogState(
      setSelectedSessionRecord(catalogState(), sessionCatalogItemSchema.parse(result.body)),
    );
  } catch (error) {
    if (
      canCommitSessionCatalogLookup(
        sessionCatalogRequestFence,
        started.request,
        sessionSelection.mode === "resume" ? sessionSelection.sessionId : undefined,
      )
    )
      throw error;
  }
}

async function refreshSessionCatalog() {
  const started = beginSessionCatalogRefresh(sessionCatalogRequestFence);
  sessionCatalogRequestFence = started.state;
  const previousCatalogState = catalogState();
  applyCatalogState(clearSessionCatalogLoadingMore(previousCatalogState));
  if (previousCatalogState.loadingMore) renderSessionCatalog();
  try {
    const [pageResult, statusResult] = await Promise.all([
      window.overseer.history.page({ limit: SESSION_CATALOG_PAGE_LIMIT }),
      window.overseer.history.status(),
    ]);
    if (!pageResult.available) throw new Error(pageResult.reason);
    if (!statusResult.available) throw new Error(statusResult.reason);
    const page = sessionCatalogPageSchema.parse(pageResult.body);
    const { recordedTopics, ...catalogStatus } = statusResult.body as Record<string, unknown>;
    const status = sessionCatalogStatusSchema.parse(catalogStatus);
    if (!canCommitSessionCatalogRefresh(sessionCatalogRequestFence, started.request)) return;
    sessionCatalogRequestFence = invalidateSessionCatalogPage(sessionCatalogRequestFence);
    sessionCatalogStatus = status;
    hasRecordedTopics = recordedTopics === true;
    applyCatalogState(resetSessionCatalog(page));
    await resolveSelectedCatalogRecord();
    if (canCommitSessionCatalogRefresh(sessionCatalogRequestFence, started.request)) {
      renderSessionCatalog();
      maybePrewarmSelectedSession();
    }
  } catch (error) {
    if (canCommitSessionCatalogRefresh(sessionCatalogRequestFence, started.request)) throw error;
  }
}

async function loadMoreSessionCatalog() {
  if (sessionCatalogLoadingMore || !sessionCatalogHasMore || sessionCatalogNextCursor === null)
    return;
  const started = beginSessionCatalogPage(sessionCatalogRequestFence, sessionCatalogNextCursor);
  sessionCatalogRequestFence = started.state;
  let pageCommitted = false;
  sessionCatalogLoadingMore = true;
  renderSessionCatalog();
  try {
    const result = await window.overseer.history.page({
      limit: SESSION_CATALOG_PAGE_LIMIT,
      cursor: started.request.cursor,
    });
    if (!result.available) throw new Error(result.reason);
    if (
      !canCommitSessionCatalogPage(
        sessionCatalogRequestFence,
        started.request,
        sessionCatalogNextCursor,
      )
    )
      return;
    applyCatalogState(
      appendSessionCatalogPage(catalogState(), sessionCatalogPageSchema.parse(result.body)),
    );
    pageCommitted = true;
    await resolveSelectedCatalogRecord();
  } catch (error) {
    const current = pageCommitted
      ? isCurrentSessionCatalogPage(sessionCatalogRequestFence, started.request)
      : canCommitSessionCatalogPage(
          sessionCatalogRequestFence,
          started.request,
          sessionCatalogNextCursor,
        );
    if (current) throw error;
  } finally {
    const current = pageCommitted
      ? isCurrentSessionCatalogPage(sessionCatalogRequestFence, started.request)
      : canCommitSessionCatalogPage(
          sessionCatalogRequestFence,
          started.request,
          sessionCatalogNextCursor,
        );
    if (current) {
      sessionCatalogLoadingMore = false;
      renderSessionCatalog();
    }
  }
}

function confirmLifecycle(options: {
  eyebrow: string;
  title: string;
  message: string;
  confirmLabel: string;
}): Promise<boolean> {
  lifecycleDialogEyebrow.textContent = options.eyebrow;
  lifecycleDialogTitle.textContent = options.title;
  lifecycleDialogMessage.textContent = options.message;
  lifecycleDialogConfirm.textContent = options.confirmLabel;
  lifecycleDialogError.textContent = "";
  lifecycleDialog.showModal();
  return new Promise((resolve) => {
    lifecycleDialog.addEventListener(
      "close",
      () => resolve(lifecycleDialog.returnValue === "confirm"),
      { once: true },
    );
  });
}

function renderQuestion() {
  questionFields.replaceChildren();
  questionSubmit.disabled = questionSubmitting;
  if (!pendingQuestion) {
    questionForm.dataset.visible = "false";
    return;
  }
  pendingQuestion.questions.forEach((question, index) => {
    const fieldset = document.createElement("fieldset");
    const legend = document.createElement("legend");
    legend.textContent = question.header || question.question;
    fieldset.append(legend);
    if (question.header) {
      const prompt = document.createElement("p");
      prompt.textContent = question.question;
      fieldset.append(prompt);
    }
    const inputType = question.multiple ? "checkbox" : "radio";
    for (const questionOption of question.options) {
      const label = document.createElement("label");
      label.className = "question-option";
      const input = document.createElement("input");
      input.type = inputType;
      input.name = `question-${index}`;
      input.value = questionOption.label;
      const text = document.createElement("span");
      text.textContent = questionOption.description
        ? `${questionOption.label} — ${questionOption.description}`
        : questionOption.label;
      label.append(input, text);
      fieldset.append(label);
    }
    if (question.custom || question.options.length === 0) {
      const input = document.createElement("input");
      input.className = "question-custom";
      input.name = `question-${index}-custom`;
      input.placeholder = "Your answer…";
      input.autocomplete = "off";
      fieldset.append(input);
    }
    questionFields.append(fieldset);
  });
  questionForm.dataset.visible = "true";
}

function updateOrbAudio() {
  const audio = readVoiceOrbBands(activity === "speaking" ? outputAnalyser : micAnalyser);
  orb.setAudioBands(audio);
  void bubbleClient.setAudio(audio).catch(reportBubblePresentationError);
  analyserFrame = requestAnimationFrame(updateOrbAudio);
}

async function reconnectControlForCommand() {
  await window.overseer.control.disconnect();
  identity = undefined;
  syncComposerFence();
  taskInput.disabled = true;
  return startControl({ reconnect: true });
}

async function sendCommandNow(
  type: Parameters<typeof createDesktopCommand>[1],
  payload: Parameters<typeof createDesktopCommand>[2],
  taskId?: string,
) {
  if (!identity) throw new Error("Control session is not ready");
  if (type === "TaskSteer" && "attachmentIds" in payload && payload.attachmentIds?.length) {
    // A reconnect since submit leaves these files on an older connection; never send them here.
    syncComposerFence();
    if (
      composerAttachmentIds(composerAttachments.values())?.join() !== payload.attachmentIds.join()
    )
      throw new Error(CONNECTION_CHANGED);
  }
  let command = createDesktopCommand(identity, type, payload, taskId, voiceProvider);
  let result = await window.overseer.control.send(command);
  if (result.sent || type === "ClientAck") return result;
  if (!result.uncertain) throw new Error(result.reason ?? "Control command was not sent");

  if (command.type === "ApprovalRespond" && isDaemonApprovalId(command.payload.approvalId)) {
    const owner = await reconnectControlForCommand();
    if (owner.sessionId !== command.sessionId) throw new Error("Selected conversation changed");
    const receipt = await window.overseer.control.send({
      type: "client.command.lookup",
      command,
    });
    if (receipt.sent) return receipt;
    const { approvalId } = command.payload;
    const [, subject, unverified] = DAEMON_LOOKUP_COPY.find(([prefix]) =>
      approvalId.startsWith(prefix),
    ) ?? [
      "",
      "Tool approval",
      "Could not verify the approval decision. Check the watch rule before trying again.",
    ];
    throw new Error(
      receipt.reason === `${subject} has no committed receipt` ||
        receipt.reason === `${subject} is stale or unavailable`
        ? "No approval decision was recorded. Ask for a fresh approval."
        : unverified,
    );
  }
  if (command.type === "DraftRespond" || command.type === "DraftEdit") {
    // A draft is never resent blindly: recover the committed answer or report it unknown.
    const owner = await reconnectControlForCommand();
    if (owner.sessionId !== command.sessionId) throw new Error("Selected conversation changed");
    const receipt = await window.overseer.control.send({
      type: "client.command.lookup",
      command,
    });
    if (receipt.sent) return receipt;
    throw new Error(
      receipt.reason === "Draft has no committed receipt"
        ? "Nothing was recorded for this draft. Review it again before sending."
        : "Could not verify the draft. Check the conversation before sending again.",
    );
  }
  const reconnectedIdentity = await reconnectControlForCommand();
  result = await window.overseer.control.send(command);
  if (result.sent) return result;
  if (!result.reason?.includes("Stale connection epoch"))
    throw new Error(result.reason ?? "Unable to reconcile control command");
  if (
    type === "TaskSteer" &&
    "attachmentIds" in payload &&
    Array.isArray(payload.attachmentIds) &&
    payload.attachmentIds.length > 0
  ) {
    syncComposerFence();
    throw new Error(CONNECTION_CHANGED);
  }
  command = {
    ...command,
    connectionEpoch: reconnectedIdentity.connectionEpoch,
  };
  result = await window.overseer.control.send(command);
  if (!result.sent) throw new Error(result.reason ?? "Control command retry failed");
  return result;
}

function sendCommand(
  type: Parameters<typeof createDesktopCommand>[1],
  payload: Parameters<typeof createDesktopCommand>[2],
  taskId?: string,
): ReturnType<typeof sendCommandNow> {
  return queueCommand(() => sendCommandNow(type, payload, taskId));
}

function queueCommand<T>(send: () => Promise<T>) {
  const operation = controlCommandTask.then(send);
  controlCommandTask = operation.catch(() => {});
  return operation;
}

async function delegate(submit: (taskId: string) => Promise<unknown>) {
  await ensureComposerControl();
  if (activeTaskId) throw new Error("The operator is already handling a task");
  const taskId = crypto.randomUUID();
  activeTaskId = taskId;
  pendingSubmissionTaskId = taskId;
  updateComposerAvailability();
  chatTimeline.jumpToLatest();
  try {
    await submit(taskId);
  } catch (error) {
    if (activeTaskId === taskId) activeTaskId = undefined;
    if (pendingSubmissionTaskId === taskId) pendingSubmissionTaskId = undefined;
    updateComposerAvailability();
    throw error;
  }
}

function clearTaskState(taskId: string | undefined) {
  if (!taskId) return;
  actionApprovalCard.clearPending(taskId);
  draftCard.clearPending(taskId);
  reminderPauseCard.clearPending(taskId);
  reminderCreateCard.clearPending(taskId);
  reminderMoveCard.clearPending(taskId);
  if (voiceNativeState.pending?.fence.taskId === taskId) clearVoiceNative();
  if (pendingApproval?.taskId === taskId) {
    pendingApproval = undefined;
    approval.dataset.visible = "false";
  }
  if (pendingQuestion?.taskId === taskId) {
    pendingQuestion = undefined;
    renderQuestion();
  }
  if (activeTaskId !== taskId) return;
  activeTaskId = undefined;
  updateComposerAvailability();
}

function handleControlEvent(event: EventEnvelope, replay = false) {
  if (identity && event.sessionId !== identity.sessionId) return;
  if (event.type === "SessionOwnerChanged" && commandDialog.open) chooser.cancel();
  if (event.type === "SessionOwnerChanged" && lookDialog.open) lookPicker.cancel();
  if (event.type === "SessionOwnerChanged") computerUse.reset(true);
  writeSessionCursor(localStorage, event.sessionId, event.sequence);
  void sendCommand("ClientAck", { throughSequence: event.sequence }).catch(() => {});
  const selected = selectedCatalogItem();
  if (
    selected?.sessionId === event.sessionId &&
    selected.contextStartSequence > 0 &&
    event.sequence > selected.contextStartSequence &&
    renderedContextBoundaryFor !== event.sessionId
  ) {
    entry("activity", "A new empty operator thread begins here.");
    renderedContextBoundaryFor = event.sessionId;
  }
  for (const row of chatProjection.rows(event)) {
    chatTimeline.append({
      ...row,
      forceScroll:
        row.role === "user" &&
        event.taskId !== undefined &&
        event.taskId === pendingSubmissionTaskId,
    });
    if (row.text && row.role !== "activity")
      void bubbleClient
        .setText(
          row.role === "assistant" ? withoutApparition(row.text) || apparitionFallback : row.text,
        )
        .catch(reportBubblePresentationError);
  }
  const started = heldTasks.apply(event);
  if (started) activeTaskId = started;
  switch (event.type) {
    case "VoiceAnalysisModeChanged": {
      if (!running || !identity || event.connectionEpoch !== identity.connectionEpoch) break;
      const nextActive = event.payload.active;
      if (!replay && event.payload.swap && remoteAudio) {
        remoteAudio.muted = true;
      }
      analysisMode.setActive(nextActive);
      if (!nextActive) analysisCompanion.clear();
      analysisAudioGate.setActive(nextActive);
      syncDesktopOrb(nextActive);
      void bubbleClient.setAnalysisMode(nextActive).catch(reportBubblePresentationError);
      if (replay) {
        lastAnalysisToneActive = nextActive;
      } else if (nextActive !== lastAnalysisToneActive) {
        lastAnalysisToneActive = nextActive;
        playAnalysisTransitionTone(nextActive ? "enter" : "exit", { audioContext });
      }
      if (
        !replay &&
        voiceProvider === "openai" &&
        event.payload.swap &&
        event.payload.swapGeneration !== undefined
      ) {
        analysisSwapQueue.schedule(event.payload.swap, event.payload.swapGeneration);
      } else if (!nextActive && !event.payload.swap) {
        drainPendingDesktopOutcomeCommentary();
      }
      break;
    }
    case "UserTurnFinal":
      if (event.source === "openai" && !analysisMode.getState().active)
        handleVoiceNativeInput(event.payload.text);
      break;
    case "TaskAccepted":
      if (!event.payload.queued) activeTaskId = event.taskId;
      if (event.taskId && event.taskId === pendingSubmissionTaskId) {
        pendingSubmissionTaskId = undefined;
        taskInput.value = "";
        composerAttachments.clear();
        renderAttachments();
        resizeTaskInput();
      }
      updateComposerAvailability();
      break;
    case "TaskQuestion":
      setChatDrawer(true);
      if (event.taskId) {
        pendingQuestion = {
          questionId: event.payload.questionId,
          taskId: event.taskId,
          questions: event.payload.questions,
        };
        renderQuestion();
      }
      break;
    case "TaskApprovalRequired":
      if (isDaemonApprovalId(event.payload.approvalId)) break;
      setChatDrawer(true);
      if (event.taskId) {
        pendingApproval = { approvalId: event.payload.approvalId, taskId: event.taskId };
        approvalPrompt.textContent = event.payload.prompt;
        approval.dataset.visible = "true";
      }
      break;
    case "TaskCompleted":
    case "TaskFailed":
    case "TaskCancelled":
      clearTaskState(event.taskId);
      void refreshSessionCatalog().catch(() => {});
      break;
  }
  updateComposerAvailability();
}

function receiveActionApproval(message: ActionApprovalControlMessage) {
  if (!identity) {
    // Gemini can finish delivering context before the renderer receives its session identity.
    stagedActionApproval = message;
    reportDesktopIdleState();
    return;
  }
  const { sessionId, connectionEpoch, approval: card } = message;
  if (identity?.sessionId !== sessionId || identity.connectionEpoch !== connectionEpoch) return;
  actionApprovalCard.show(card);
  if (card) setChatDrawer(true);
  reportDesktopIdleState();
}

function receiveDraftCard(message: DraftCardControlMessage) {
  if (!identity) {
    stagedDraftCard = message;
    reportDesktopIdleState();
    return;
  }
  const { sessionId, connectionEpoch, draft } = message;
  if (identity.sessionId !== sessionId || identity.connectionEpoch !== connectionEpoch) return;
  draftCard.show(draft);
  if (draft) setChatDrawer(true);
  reportDesktopIdleState();
}

function receiveReminderCreate(message: ReminderCreateControlMessage) {
  if (!identity) {
    stagedReminderCreate = message;
    reportDesktopIdleState();
    return;
  }
  const { sessionId, connectionEpoch, create } = message;
  if (identity.sessionId !== sessionId || identity.connectionEpoch !== connectionEpoch) return;
  reminderCreateCard.show(create);
  if (create) setChatDrawer(true);
  reportDesktopIdleState();
}

function receiveReminderMove(message: ReminderMoveControlMessage) {
  if (!identity) {
    stagedReminderMove = message;
    reportDesktopIdleState();
    return;
  }
  const { sessionId, connectionEpoch, move } = message;
  if (identity.sessionId !== sessionId || identity.connectionEpoch !== connectionEpoch) return;
  reminderMoveCard.show(move);
  if (move) setChatDrawer(true);
  reportDesktopIdleState();
}

function receiveReminderPause(message: ReminderPauseControlMessage) {
  if (!identity) {
    stagedReminderPause = message;
    reportDesktopIdleState();
    return;
  }
  const { sessionId, connectionEpoch, pause } = message;
  if (identity.sessionId !== sessionId || identity.connectionEpoch !== connectionEpoch) return;
  reminderPauseCard.show(pause);
  if (pause) setChatDrawer(true);
  reportDesktopIdleState();
}

window.overseer.control.onMessage((raw) => {
  try {
    const message = JSON.parse(raw) as Record<string, unknown>;
    if (message.type === "phone_inbox.changed") {
      void phoneInbox.refresh();
      return;
    }
    if (btwClient.handleMessage(message)) return;
    if (message.type === "session") {
      identity = owningClientSessionSchema.parse(message);
      void phoneInbox.refresh();
      setActiveAssistantName(identity.persona.displayName, identity.persona.id);
      controlLost = false;
      computerUse.bindConnection(identity);
      syncCamera();
      planChecklist.setSession(identity.sessionId, null, String(identity.connectionEpoch));
      if (stagedActionApproval) {
        receiveActionApproval(stagedActionApproval);
        stagedActionApproval = undefined;
      }
      if (stagedDraftCard) {
        receiveDraftCard(stagedDraftCard);
        stagedDraftCard = undefined;
      }
      if (stagedReminderPause) {
        receiveReminderPause(stagedReminderPause);
        stagedReminderPause = undefined;
      }
      if (stagedReminderCreate) {
        receiveReminderCreate(stagedReminderCreate);
        stagedReminderCreate = undefined;
      }
      if (stagedReminderMove) {
        receiveReminderMove(stagedReminderMove);
        stagedReminderMove = undefined;
      }
      clearVoiceNative();
      clearWorkStatus();
      updateComposerAvailability();
      void readWorkStatus().catch(showError);
      resolveControlReady?.();
      resolveControlReady = undefined;
      rejectControlReady = undefined;
    } else if (
      message.type === "client.delivery" ||
      message.type === "client.delivery.batch" ||
      message.type === "client.delivery.receipt" ||
      message.type === "client.late_outcome.empty"
    ) {
      const operation = deliveryMessageTask.then(() => deliveryController.handle(message));
      deliveryMessageTask = operation.catch(showError);
    } else if (message.type === "action.approval")
      receiveActionApproval(actionApprovalControlMessageSchema.parse(message));
    else if (message.type === "draft.card")
      receiveDraftCard(draftCardControlMessageSchema.parse(message));
    else if (message.type === "reminder.pause")
      receiveReminderPause(reminderPauseControlMessageSchema.parse(message));
    else if (message.type === "reminder.create")
      receiveReminderCreate(reminderCreateControlMessageSchema.parse(message));
    else if (message.type === "reminder.move")
      receiveReminderMove(reminderMoveControlMessageSchema.parse(message));
    else if (message.type === "computer-use.state") {
      const state = parseComputerUseStateMessage(message);
      if (!state) throw new Error("Invalid computer-use.state message");
      computerUse.receiveState(state);
    } else if (message.type === "voice.draft") receiveVoiceNativeDraft(message.draft);
    else if (message.type === "standing_instructions.changed") {
      document.dispatchEvent(new Event("overseer-standing-instructions-changed"));
    } else if (message.type === "PluginsChanged") {
      const parsed = pluginsChangedControlMessageSchema.parse(message);
      document.dispatchEvent(new CustomEvent("overseer-plugins-changed", { detail: parsed }));
    } else if (message.type === "session.plan") {
      const parsed = sessionPlanControlMessageSchema.parse(message);
      planChecklist.updatePlan(parsed.sessionId, parsed.plan);
    } else if (message.type === "CallCostUpdated") {
      const parsed = callCostUpdatedControlMessageSchema.parse(message);
      document.dispatchEvent(new CustomEvent("overseer-usage-updated", { detail: parsed }));
      if (
        parsed.voiceSessionId === identity?.sessionId &&
        openAiHangup &&
        parsed.rollup.logicalCallId === openAiHangup.desktopAttemptId
      )
        callMeter.setCost(parsed.rollup);
    } else if (message.type === "phone_auth_unlocked" || message.type === "phone_auth_locked_out") {
      syntheticMicrophone?.record({
        type: `overseer.${message.type}`,
        authState: message.authState,
        trustTier: message.trustTier,
        ...(typeof message.personaId === "string" ? { personaId: message.personaId } : {}),
        ...(typeof message.reason === "string" ? { reason: message.reason } : {}),
      });
    } else if (message.type === "phone_call_ended") {
      syntheticMicrophone?.record({
        type: "overseer.phone_call.ended",
        ...(typeof message.reason === "string" ? { reason: message.reason } : {}),
      });
      void queueSessionStop();
    } else if (message.type === "analysis-mode.readout") {
      const parsed = analysisReadoutControlMessageSchema.parse(message);
      if (
        identity &&
        parsed.sessionId === identity.sessionId &&
        (parsed.connectionEpoch === undefined ||
          parsed.connectionEpoch === identity.connectionEpoch)
      ) {
        analysisAudioGate.allowReadout({
          ...(parsed.analysisEpoch !== undefined ? { analysisEpoch: parsed.analysisEpoch } : {}),
          querySeq: parsed.querySeq,
          ...(parsed.action !== undefined ? { action: parsed.action } : {}),
        });
      }
    } else if (message.type === "analysis-mode.companion") {
      const parsed = analysisCompanionControlMessageSchema.parse(message);
      if (
        running &&
        identity &&
        parsed.sessionId === identity.sessionId &&
        (parsed.connectionEpoch === undefined ||
          parsed.connectionEpoch === identity.connectionEpoch)
      ) {
        analysisCompanion.applyMessage(parsed);
      }
    } else if (
      message.type === "analysis-mode.select.result" ||
      message.type === "analysis-mode.action.result"
    ) {
      const parsed = analysisSelectResultControlMessageSchema.safeParse(message);
      if (parsed.success) analysisCompanion.handleSelectResult(parsed.data);
    } else if (message.type === "voice_call_ended") {
      const parsed = voiceCallEndedControlMessageSchema.parse(message);
      if (
        !identity ||
        parsed.sessionId !== identity.sessionId ||
        (parsed.connectionEpoch !== undefined &&
          parsed.connectionEpoch !== identity.connectionEpoch)
      )
        return;
      const endedEvent = {
        type: "overseer.voice_call.ended",
        ...(parsed.reason ? { reason: parsed.reason } : {}),
      };
      if (parsed.waitForPlayback && voiceProvider === "gemini") {
        scheduleGeminiVoiceEnd(callGeneration, endedEvent);
      } else {
        void queueSessionStop(callGeneration, endedEvent);
      }
    } else if (message.type === "event")
      handleControlEvent(message.event as EventEnvelope, message.replay === true);
    else if (message.type === "error") {
      const error = message.error as { message?: string } | undefined;
      const messageText = error?.message ?? "Control request failed";
      lateOutcomeClient.rejectAll(new Error(messageText));
      deliveryController.rejectPending(new Error(messageText));
      if (!identity) {
        rejectControlReady?.(new Error(messageText));
        return;
      }
      entry("error", messageText);
    }
  } catch {
    entry("error", "Received an invalid control message");
  }
});

window.overseer.control.onStatus(() => {
  if (commandDialog.open) chooser.cancel();
  if (lookDialog.open) lookPicker.cancel();
  computerUse.reset(true);
  void camera.stop("connection-changed");
  activeSwapGeneration = 0;
  liveVideoStats.stop();
  void liveVideo.stopScreenShare("call-ended");
  stagedActionApproval = undefined;
  stagedDraftCard = undefined;
  stagedReminderPause = undefined;
  stagedReminderCreate = undefined;
  stagedReminderMove = undefined;
  actionApprovalCard.show(null);
  draftCard.show(null);
  reminderPauseCard.show(null);
  reminderCreateCard.show(null);
  reminderMoveCard.show(null);
  deliveryController.rejectPending(
    new Error("Control disconnected before result recovery completed"),
  );
  btwClient.rejectPending("Control disconnected before side question answered");
  btwDrawer.dismiss();
  analysisCompanion.clear({ resetConnection: true });
  void refreshServiceStatus();
  controlLost = true;
  if (!running) {
    identity = undefined;
    analysisMode.setCallRunning(false);
    syncDesktopOrb(false);
    void bubbleClient.setAnalysisMode(false).catch(() => {});
    updateComposerAvailability();
    return;
  }
  syncComposerFence();
  setVoiceStatus("Control disconnected");
  if (voiceProvider === "gemini" && reconnectingCall !== callGeneration) {
    const call = callGeneration;
    reconnectingCall = call;
    identity = undefined;
    void startControl({ reconnect: true })
      .then(() => {
        if (running && call === callGeneration) setActivity(activity);
      })
      .catch((error) => {
        if (!running || call !== callGeneration) return;
        showError(error);
        return queueSessionStop(call);
      })
      .finally(() => {
        if (reconnectingCall === call) reconnectingCall = undefined;
      });
  }
});

window.overseer.gemini.onEvent((raw) => {
  if (!running || voiceProvider !== "gemini") return;
  try {
    const event = JSON.parse(raw) as {
      type?: string;
      mimeType?: string;
      data?: string;
      text?: string;
      reason?: string;
      serverComplete?: boolean;
    };
    if (event.type === "ready") {
      geminiReplyInProgress = false;
      setActivity("listening");
    } else if (event.type === "reconnecting") {
      setVoiceStatus("Voice reconnecting…");
    } else if (event.type === "audio" && event.data && event.mimeType) {
      playGeminiAudio(event.mimeType, event.data);
    } else if (event.type === "input-transcript" && event.text) {
      // The turn that ended the call has settled, so these words are a change of mind.
      clearPendingVoiceEnd();
      entry("user", event.text);
    } else if (event.type === "output-transcript" && event.text) {
      if (/[\p{L}\p{N}]/u.test(event.text)) geminiReplyInProgress = !event.serverComplete;
      entry("assistant", event.text);
    } else if (event.type === "output-complete" || event.type === "turn-complete") {
      geminiReplyInProgress = false;
      if (geminiSources.size === 0) setActivity("listening");
    } else if (event.type === "interrupted") {
      geminiReplyInProgress = false;
      clearPendingVoiceEnd();
      stopGeminiPlayback();
      setActivity("listening");
    } else if (event.type === "closed") {
      showError(new Error(event.reason ?? "Gemini voice disconnected"));
      queueSessionStop();
    }
  } catch (error) {
    showError(error instanceof Error ? error : new Error("Received an invalid Gemini host event"));
    queueSessionStop();
  }
});

const percent = (ratio: number) => `${Math.round(ratio * 100)}%`;

function handleRealtime(raw: string) {
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return;
  }
  syntheticMicrophone?.record(event);
  if (event.type === "session.started") {
    if (activeCallLatency && activeCallLatency.marks.sessionStartedAtMs === undefined) {
      activeCallLatency.marks.sessionStartedAtMs = performance.now();
    }
    armDesktopCallLatencyMonitor(activeCallLatency, peer);
    eventChannel?.markSessionStarted();
    interruptButton.disabled = false;
    setActivity("listening");
    drainPendingDesktopOutcomeCommentary();
  }
  liveSpeaking?.handle(event);
  analysisAudioGate.handleRealtimeEvent(event);
  const compaction = liveContext?.observe(event);
  if (compaction) {
    chatTimeline.append({
      role: "compaction",
      text: `Context compacted ${percent(compaction.before)} → ${percent(compaction.after)}`,
    });
  }
  if (event.type === "error") {
    const liveError = event.error as { message?: unknown } | undefined;
    entry(
      "error",
      typeof liveError?.message === "string"
        ? liveError.message
        : "The voice call reported an error",
    );
  }
}

function interruptSpeech() {
  if (voiceProvider === "gemini") {
    clearPendingVoiceEnd();
    stopGeminiPlayback();
    setActivity("listening");
    return;
  }
  if (!eventChannel || eventChannel.channel.readyState !== "open" || activity === "standby") return;
  eventChannel.send(
    liveAppendEvent("instructions", liveInterruptInstruction(identity?.persona.language)),
  );
  setActivity("listening");
}

async function waitForControl() {
  if (identity) return identity;
  await Promise.race([
    new Promise<void>((resolve, reject) => {
      resolveControlReady = resolve;
      rejectControlReady = reject;
    }),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Control session timed out")), 8_000),
    ),
  ]);
  const connected = identity as OwningClientSession | undefined;
  if (!connected) throw new Error("Control session did not provide an identity");
  return connected;
}

async function startControl(options: { reconnect?: boolean; replayAll?: boolean } = {}) {
  identity = undefined;
  syncCamera();
  computerUse.prepareConnect();
  stagedActionApproval = undefined;
  stagedDraftCard = undefined;
  stagedReminderPause = undefined;
  stagedReminderCreate = undefined;
  stagedReminderMove = undefined;
  actionApprovalCard.show(null);
  draftCard.show(null);
  reminderPauseCard.show(null);
  reminderCreateCard.show(null);
  reminderMoveCard.show(null);
  const mode = options.reconnect ? "resume" : sessionSelection.mode === "new" ? "start" : "resume";
  const sessionId = sessionSelection.sessionId;
  if (!sessionId) throw new Error("No session is selected for control connection");
  const afterSequence =
    mode === "resume" && !options.replayAll ? readSessionCursor(localStorage, sessionId) : 0;
  if (mode === "start") {
    await voiceDefaults.settled();
    if (sessionSelection.sessionId !== sessionId) throw new Error("Selected conversation changed");
  }
  const result = await window.overseer.control.connect({
    mode,
    sessionId,
    provider: voiceProvider,
    clientId: desktopClientId,
    afterSequence,
  });
  if (!result.available) throw new Error(result.reason);
  const connected = await waitForControl();
  if (connected.sessionId !== sessionId || sessionSelection.sessionId !== sessionId)
    throw new Error("Selected conversation changed");
  setSessionSelection(resumeSessionSelection(sessionId));
  updateComposerAvailability();
  return connected;
}

let openingComposer: Promise<OwningClientSession> | undefined;
async function ensureComposerControl() {
  if (identity?.sessionId === sessionSelection.sessionId) return identity;
  if (openingComposer) return openingComposer;
  const selectedId = sessionSelection.sessionId;
  const connecting = lifecycleTask.then(async () => {
    if (selectedId !== sessionSelection.sessionId) throw new Error("Selected conversation changed");
    if (identity?.sessionId === selectedId) return identity;
    const selected = selectedCatalogItem();
    if (selected?.deletion) throw new Error("This session is being deleted");
    if (selected) voiceProvider = selected.provider;
    else {
      const configured = await window.overseer.voice.provider();
      if (!configured.available) throw new Error(configured.reason);
      voiceProvider = configured.provider;
    }
    return startControl();
  });
  lifecycleTask = connecting.then(
    () => {},
    () => {},
  );
  openingComposer = connecting;
  try {
    return await connecting;
  } finally {
    openingComposer = undefined;
  }
}

async function withLifecycleControl<T>(
  operation: () => Promise<T>,
  options: { replayAll?: boolean } = {},
): Promise<T> {
  if (running) throw new Error("End voice before changing session history");
  const selected = selectedCatalogItem();
  if (!selected) throw new Error("Select a saved session first");
  voiceProvider = selected.provider;
  await startControl({ replayAll: options.replayAll });
  try {
    return await operation();
  } finally {
    await deliveryMessageTask;
    await window.overseer.control.disconnect();
    identity = undefined;
    computerUse.reset(true);
    updateComposerAvailability();
    voiceProvider = "openai";
  }
}

async function replaySelectedSession(item: SessionCatalogItem): Promise<void> {
  if (running || selectedCatalogItem()?.sessionId !== item.sessionId) return;
  sessionLibraryStatus.textContent = "Replaying saved session…";
  voiceProvider = item.provider;
  await startControl({ replayAll: true });
  await refreshSessionCatalog();
  const selected = selectedCatalogItem();
  if (selected?.sessionId === item.sessionId)
    sessionLibraryStatus.textContent = selected.hasOutstandingWork
      ? "Finish or cancel outstanding work before Reset or deletion."
      : `History loaded · ${sessionLifecycleLabel(selected)}`;
}

async function resetSelectedSession() {
  const selected = selectedCatalogItem();
  if (!selected) throw new Error("Select a session to reset");
  const confirmed = await confirmLifecycle({
    eyebrow: "Reset session",
    title: "Start with an empty operator thread?",
    message: "This keeps your session history and starts a fresh Brain conversation.",
    confirmLabel: "Reset session",
  });
  if (!confirmed) return;
  sessionLibraryStatus.textContent = "Resetting session…";
  await withLifecycleControl(async () => {
    await sendCommand("SessionReset", {
      expectedThreadGeneration: selected.threadGeneration,
      expectedContextEpoch: selected.contextEpoch,
    });
  });
  clearSessionCursor(localStorage, selected.sessionId);
  computerUse.reset(true);
  clearWorkStatus();
  clearTimeline("Session reset. Press Start voice to continue with its new empty operator thread.");
  await refreshSessionCatalog();
}

function finishLocalDeletion(scope: { kind: "session"; sessionId: string } | { kind: "all" }) {
  if (scope.kind === "all") {
    for (const item of sessionCatalog) clearSessionCursor(localStorage, item.sessionId);
    setSessionSelection(createNewSessionSelection());
  } else {
    clearSessionCursor(localStorage, scope.sessionId);
    if (sessionSelection.sessionId === scope.sessionId) {
      setSessionSelection(createNewSessionSelection());
    }
  }
  clearWorkStatus();
  clearTimeline("History deletion completed. Start a new voice session when ready.");
}

async function retryDeletion(deletionOperationId: string) {
  sessionLibraryStatus.textContent = "Retrying coupled deletion…";
  const result = await window.overseer.history.retry(desktopClientId, deletionOperationId);
  if (!result.available) throw new Error(result.reason);
  const deletion = sessionDeletionStatusSchema.parse(result.body);
  if (deletion.state === "finalized") finishLocalDeletion(deletion.scope);
  await refreshSessionCatalog();
  if (deletion.state === "failed" || deletion.state === "indeterminate")
    sessionLibraryStatus.textContent =
      deletion.state === "failed"
        ? "Deletion failed. Review the session and retry."
        : "Deletion is uncertain. The session is preserved; retry verification.";
}

async function deleteHistory(scope: { kind: "session"; sessionId: string } | { kind: "all" }) {
  const allRetryCandidate =
    scope.kind === "all"
      ? sessionCatalog
          .map((item) => retryableDeletion(item))
          .find((deletion) => deletion?.scope.kind === "all")
      : undefined;
  const allDecision = globalDeleteAllDecision(sessionCatalogStatus, allRetryCandidate);
  if (scope.kind === "all" && !allDecision.enabled)
    throw new Error(allDecision.blocker ?? "Delete all is currently blocked");
  const retry =
    scope.kind === "all"
      ? allDecision.retry
      : sessionCatalog
          .map((item) => retryableDeletion(item))
          .find(
            (deletion) =>
              deletion?.scope.kind === scope.kind &&
              deletion.scope.kind === "session" &&
              deletion.scope.sessionId === scope.sessionId,
          );
  if (retry) {
    await retryDeletion(retry.deletionOperationId);
    return;
  }
  const previewResult = await window.overseer.history.preview(desktopClientId, scope);
  if (!previewResult.available) {
    await refreshSessionCatalog().catch(() => {});
    throw new Error(previewResult.reason);
  }
  const preview = deletionPreviewResponseSchema.parse(previewResult.body);
  const confirmed = await confirmLifecycle({
    eyebrow: scope.kind === "all" ? "Delete all history" : "Delete session",
    title: scope.kind === "all" ? "Delete every voice session?" : "Delete this voice session?",
    message: `This permanently deletes ${preview.sessionCount} Overseer session${preview.sessionCount === 1 ? "" : "s"} and removes ${preview.targetCount} operator thread${preview.targetCount === 1 ? "" : "s"}. Any historical T3 threads will be archived. It cannot be undone.`,
    confirmLabel: scope.kind === "all" ? "Delete all" : "Delete session",
  });
  if (!confirmed) {
    await refreshSessionCatalog();
    return;
  }
  if (scope.kind === "all" && sessionSelection.mode !== "resume") {
    const anchor = sessionCatalog[0] ?? selectedCatalogRecord;
    if (!anchor) return;
    setSessionSelection(resumeSessionSelection(anchor.sessionId));
  }
  sessionLibraryStatus.textContent = "Deleting Overseer history…";
  let deletionState: string | undefined;
  await withLifecycleControl(async () => {
    const result = await sendCommand(
      scope.kind === "all" ? "HistoryDeleteAll" : "HistoryDeleteSession",
      scope.kind === "all"
        ? { confirmationToken: preview.confirmationToken }
        : {
            targetSessionId: scope.sessionId,
            confirmationToken: preview.confirmationToken,
          },
    );
    deletionState = (result.outcome as { deletion?: { state?: unknown } } | undefined)?.deletion
      ?.state as string | undefined;
  });
  if (deletionState === "failed" || deletionState === "indeterminate") {
    await refreshSessionCatalog();
    sessionLibraryStatus.textContent =
      deletionState === "failed"
        ? "Deletion failed. Review the session and retry."
        : "Deletion is uncertain. The session is preserved; retry verification.";
    return;
  }
  finishLocalDeletion(scope);
  await refreshSessionCatalog();
}

function stopGeminiPlayback() {
  for (const source of geminiSources) source.stop();
  geminiSources.clear();
  geminiPlayback.reset(audioContext?.currentTime ?? 0);
}

function playGeminiAudio(mimeType: string, data: string) {
  if (!audioContext || !outputAnalyser) return;
  const match = /^audio\/pcm;rate=(\d+)$/.exec(mimeType);
  if (!match || Number(match[1]) !== GEMINI_OUTPUT_SAMPLE_RATE)
    throw new Error("Gemini output sample rate is invalid");
  if (geminiSources.size >= GEMINI_MAX_PLAYBACK_SOURCES)
    throw new Error("Gemini playback source count exceeded its bound");
  const byteLength = decodedBase64ByteLength(data);
  if (byteLength % 2 !== 0) throw new Error("Gemini PCM output byte length is invalid");
  const reservation = geminiPlayback.reserve(
    audioContext.currentTime,
    byteLength / 2,
    GEMINI_OUTPUT_SAMPLE_RATE,
  );
  const samples = pcm16ToFloat(base64ToBytes(data));
  const buffer = audioContext.createBuffer(1, samples.length, GEMINI_OUTPUT_SAMPLE_RATE);
  buffer.getChannelData(0).set(samples);
  const source = audioContext.createBufferSource();
  source.buffer = buffer;
  source.connect(outputAnalyser);
  source.addEventListener("ended", () => {
    geminiSources.delete(source);
    if (geminiSources.size === 0 && running) setActivity("listening");
  });
  geminiSources.add(source);
  setActivity("speaking");
  source.start(reservation.startAt);
}

let syntheticMicrophone: SyntheticMicrophone | undefined;

/** Capture the microphone, asking the OS for access first where it gates it (macOS). */
async function openMicrophone(
  signal?: AbortSignal,
  nativeAccess = window.overseer.voice.microphoneAccess(),
): Promise<MediaStream> {
  const access = await nativeAccess;
  signal?.throwIfAborted();
  if (!access.granted) throw new Error(access.reason);
  if (access.synthetic) {
    // Scripted runs speak through this instead of a device (see scripts/voice-selftest.ts).
    syntheticMicrophone = createSyntheticMicrophone(() => pendingVoiceEndTimer !== undefined);
    (window as Window & { overseerSyntheticMic?: SyntheticMicrophone }).overseerSyntheticMic =
      syntheticMicrophone;
    return syntheticMicrophone.stream;
  }
  return navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
}

async function startGeminiMedia(
  currentIdentity: ControlIdentity & Pick<OwningClientSession, "livePersona">,
) {
  const captureGeneration = geminiAudioGate.rotate();
  microphone = await openMicrophone();
  callMute.apply();
  audioContext = new AudioContext();
  await audioContext.resume();
  const workletUrl =
    location.protocol === "http:"
      ? "/src/gemini-audio-worklet.ts"
      : "./dist/gemini-audio-worklet.js";
  await audioContext.audioWorklet.addModule(workletUrl);
  micAnalyser = audioContext.createAnalyser();
  micAnalyser.fftSize = 512;
  outputAnalyser = audioContext.createAnalyser();
  outputAnalyser.fftSize = 512;
  outputAnalyser.connect(audioContext.destination);
  if (currentIdentity.livePersona.provider !== "gemini")
    throw new Error("Gemini persona configuration is unavailable");
  const started = await window.overseer.gemini.start({
    sessionId: currentIdentity.sessionId,
    connectionEpoch: currentIdentity.connectionEpoch,
    livePersona: currentIdentity.livePersona,
  });
  if (!started.available) throw new Error(started.reason);
  const source = audioContext.createMediaStreamSource(microphone);
  source.connect(micAnalyser);
  geminiCapture = new AudioWorkletNode(audioContext, "overseer-gemini-capture");
  const mutedMonitor = audioContext.createGain();
  mutedMonitor.gain.value = 0;
  source.connect(geminiCapture);
  geminiCapture.connect(mutedMonitor);
  mutedMonitor.connect(audioContext.destination);
  geminiCapture.port.addEventListener("message", (event: MessageEvent<ArrayBuffer>) => {
    if (!running || !geminiAudioGate.isCurrent(captureGeneration)) return;
    if (!geminiAudioGate.tryAcquire(captureGeneration)) {
      setVoiceStatus("Voice audio backpressure");
      return;
    }
    const data = bytesToBase64(new Uint8Array(event.data));
    void window.overseer.gemini
      .sendAudio({ mimeType: "audio/pcm;rate=16000", data })
      .then((result) => {
        if (!result.accepted && running) setVoiceStatus("Voice reconnecting…");
      })
      .finally(() => {
        geminiAudioGate.release(captureGeneration);
      });
  });
  geminiCapture.port.start();
  analyserFrame = requestAnimationFrame(updateOrbAudio);
}

function watchDesktopSpeech(source: AudioNode, sink: AudioNode, sessionId: string) {
  const call = callGeneration;
  const workletUrl =
    location.protocol === "http:"
      ? "/src/desktop-speech-worklet.ts"
      : "./dist/desktop-speech-worklet.js";
  desktopSpeech = monitorDesktopSpeech(source, sink, workletUrl, {
    identity: () =>
      running && call === callGeneration && !controlLost && identity?.sessionId === sessionId
        ? identity
        : undefined,
    async send(edge) {
      // Scripted runs compare these times with the recording and the Mac's own actions.
      const trace = (step: string) =>
        syntheticMicrophone?.record({ type: `overseer.desktop-speech.${edge.phase}.${step}` });
      trace("heard");
      const result = await window.overseer.control.send(edge);
      trace(result.sent ? "sent" : "refused");
      return result;
    },
  });
  desktopSpeech.ready.catch(() => entry("error", "Computer Use can't hear when you start talking"));
}

function activeOutputGainDb(): number {
  const defaults = voiceDefaults.view()?.saved.settings;
  const personaId = identity?.persona.id ?? defaults?.persona_id;
  if (!personaId) return 0;
  const persona = settingsPersonas.find((item) => item.id === personaId);
  return resolveVoiceOptionOutputGainDb(
    persona?.voices,
    identity?.livePersona.voice ?? defaults?.realtime.voice,
  );
}

function disposeRemoteAudio(
  audio: HTMLAudioElement | undefined,
  source: MediaElementAudioSourceNode | undefined,
  analyser: AnalyserNode | undefined,
  extraNodes: readonly AudioNode[] = [],
) {
  try {
    source?.disconnect();
  } catch {
    // Already disconnected.
  }
  for (const node of extraNodes) {
    try {
      node.disconnect();
    } catch {
      // Already disconnected.
    }
  }
  try {
    analyser?.disconnect();
  } catch {
    // Already disconnected.
  }
  if (audio) {
    audio.pause();
    audio.srcObject = null;
    audio.removeAttribute("src");
    audio.load();
  }
}

function handleDesktopPeerDisconnected() {
  void camera.stop("call-failed");
  attachedCameraTrack = undefined;
  activeSwapGeneration = 0;
  liveVideoStats.stop();
  void liveVideo.reset();
  analysisAudioGate.reset();
  lastAnalysisToneActive = false;
  interruptButton.disabled = true;
  setActivity("idle");
  setVoiceStatus("Voice disconnected");
  if (bubbleClient.active()) void exitVoiceBubble().catch(showError);
}

function attachDesktopRemoteAudioTrack(currentPeer: RTCPeerConnection, event: RTCTrackEvent) {
  if (!running || peer !== currentPeer || !audioContext) return false;
  const prevAudio = remoteAudio;
  const prevSource = remoteAudioSource;
  const prevAnalyser = outputAnalyser;
  const prevNodes = remoteAudioNodes;
  const stream = event.streams[0] ?? new MediaStream([event.track]);
  const nextAudio = document.createElement("audio");
  nextAudio.autoplay = true;
  nextAudio.srcObject = stream;
  syntheticMicrophone?.hear(stream);
  const nextAnalyser = audioContext.createAnalyser();
  nextAnalyser.fftSize = 512;
  const nextSource = audioContext.createMediaElementSource(nextAudio);
  const nextGate = audioContext.createGain();
  nextGate.gain.value = analysisAudioGate.isMuted() ? 0 : 1;
  const gainDb = activeOutputGainDb();
  const nextNodes: AudioNode[] = [nextGate];
  nextSource.connect(nextGate);
  if (gainDb !== 0) {
    const nextGain = audioContext.createGain();
    nextGain.gain.value = dbToLinearGain(gainDb);
    nextNodes.push(nextGain);
    nextGate.connect(nextGain);
    if (gainDb > 0) {
      const nextLimiter = audioContext.createDynamicsCompressor();
      nextLimiter.threshold.value = -2;
      nextLimiter.knee.value = 6;
      nextLimiter.ratio.value = 12;
      nextLimiter.attack.value = 0.002;
      nextLimiter.release.value = 0.05;
      nextNodes.push(nextLimiter);
      nextGain.connect(nextLimiter);
      nextLimiter.connect(nextAnalyser);
    } else {
      nextGain.connect(nextAnalyser);
    }
  } else {
    nextGate.connect(nextAnalyser);
  }
  nextAnalyser.connect(audioContext.destination);
  remoteAudio = nextAudio;
  remoteAudioSource = nextSource;
  remoteAudioGateGain = nextGate;
  remoteAudioNodes = nextNodes;
  outputAnalyser = nextAnalyser;
  playbackIsAudible = createSpeechPlaybackProbe(nextAnalyser);
  disposeRemoteAudio(prevAudio, prevSource, prevAnalyser, prevNodes);
  void nextAudio.play().catch(showError);
  return true;
}

function bindOpenAiPeerHandlers(
  currentPeer: RTCPeerConnection,
  currentEvents: ReturnType<typeof createOpenAiEventChannel>,
  initialTrackBound = false,
) {
  const currentChannel = currentEvents.channel;
  let trackBound = initialTrackBound;
  currentChannel.addEventListener("open", () => {
    if (
      running &&
      eventChannel === currentEvents &&
      currentEvents !== swappingOutgoingEvents &&
      activeCallLatency &&
      activeCallLatency.marks.channelOpenAtMs === undefined
    ) {
      activeCallLatency.marks.channelOpenAtMs = performance.now();
    }
  });
  currentChannel.addEventListener("message", (event) => {
    if (running && eventChannel === currentEvents && currentEvents !== swappingOutgoingEvents)
      handleRealtime(String(event.data));
  });
  currentChannel.addEventListener("close", () => {
    if (running && eventChannel === currentEvents && currentEvents !== swappingOutgoingEvents) {
      handleDesktopPeerDisconnected();
    }
  });
  currentPeer.addEventListener("track", (event) => {
    if (trackBound) return;
    if (attachDesktopRemoteAudioTrack(currentPeer, event)) {
      trackBound = true;
    }
  });
}

function applyDesktopAnalysisAudioGate(muted: boolean) {
  if (!remoteAudioGateGain || !audioContext) return;
  const target = muted ? 0 : 1;
  try {
    const now = audioContext.currentTime;
    remoteAudioGateGain.gain.cancelScheduledValues(now);
    remoteAudioGateGain.gain.setValueAtTime(remoteAudioGateGain.gain.value, now);
    remoteAudioGateGain.gain.linearRampToValueAtTime(target, now + 0.008);
  } catch {
    remoteAudioGateGain.gain.value = target;
  }
}

const analysisAudioGate = createAnalysisModeAudioGate({
  onMutedChange(muted, phase) {
    applyDesktopAnalysisAudioGate(muted);
    syntheticMicrophone?.record({
      type: "overseer.analysis.audio_gate",
      muted,
      phase,
    });
  },
});

function installLiveSpeaking(currentChannel: RTCDataChannel) {
  liveSpeaking?.close();
  liveSpeaking = new LiveSpeakingState((next) => {
    if (currentChannel.readyState !== "open") return;
    analysisAudioGate.handleSpeakingChanged(next);
    interruptButton.disabled = next === "standby";
    setActivity(next);
  });
}

const waitAbortable = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

const analysisSwapQueue = createAnalysisModeSwapQueue({
  async perform(ctx) {
    if (!running || voiceProvider !== "openai" || !identity || !microphone || !audioContext) return;
    const dcid = identity.openaiDataChannelId;
    const oldPeer = peer;
    const oldEvents = eventChannel;
    const oldAudio = remoteAudio;
    const oldSource = remoteAudioSource;
    const oldAnalyser = outputAnalyser;
    const oldNodes = remoteAudioNodes;
    const micTracks = microphone.getAudioTracks();
    // Both an active Analysis peer and a private readout can be superseded by
    // "enter". Direction is not proof that it is safe to restore microphone or
    // playback. Retire the transport before offering, as on single-peer mobile.
    if (oldAudio) oldAudio.muted = true;
    peer = undefined;
    eventChannel = undefined;
    swappingOutgoingEvents = undefined;
    oldPeer?.close();
    oldEvents?.channel.close();
    remoteAudio = undefined;
    remoteAudioSource = undefined;
    remoteAudioGateGain = undefined;
    remoteAudioNodes = [];
    outputAnalyser = undefined;
    playbackIsAudible = undefined;
    disposeRemoteAudio(oldAudio, oldSource, oldAnalyser, oldNodes);

    const videoSwap = await liveVideo.beginSwap();
    if (!running || !ctx.isCurrent()) {
      videoSwap.abandon();
      return;
    }
    const maxAttempts = ctx.mode === "exit" ? 3 : 2;
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) {
        await waitAbortable(attempt === 1 ? 400 : 1_000, ctx.signal);
        if (!running || !ctx.isCurrent()) return;
      }
      const nextPeer = new RTCPeerConnection();
      const nextEvents = createOpenAiEventChannel(nextPeer, dcid);
      bindOpenAiPeerHandlers(nextPeer, nextEvents);
      for (const track of micTracks) nextPeer.addTrack(track, microphone);
      const nextVideo = liveVideo.preparePeer(nextPeer);
      let serverSwapped = false;

      try {
        await nextPeer.setLocalDescription(await nextPeer.createOffer());
        if (!running || !ctx.isCurrent()) {
          nextEvents.channel.close();
          nextPeer.close();
          return;
        }
        const call = await window.overseer.createCall(nextPeer.localDescription?.sdp ?? "", dcid, {
          supportsAnalysisSwap: true,
          analysisSwap: ctx.mode,
          swapGeneration: ctx.generation,
        });
        if (!call.available) {
          nextEvents.channel.close();
          nextPeer.close();
          lastError = new Error(call.reason);
          if (!running || !ctx.isCurrent()) return;
          if (call.rateLimited) {
            videoSwap.abandon();
            entry("error", call.reason);
            void camera.stop("call-failed");
            void queueSessionStop(callGeneration);
            return;
          }
          continue;
        }
        serverSwapped = true;
        if (!running || !ctx.isCurrent()) {
          videoSwap.abandon();
          swappingOutgoingEvents = nextEvents;
          nextEvents.channel.close();
          nextPeer.close();
          if (swappingOutgoingEvents === nextEvents) swappingOutgoingEvents = undefined;
          return;
        }
        peer = nextPeer;
        eventChannel = nextEvents;
        liveContext = new LiveContextMeter();
        installLiveSpeaking(nextEvents.channel);
        await nextPeer.setRemoteDescription({
          type: "answer",
          sdp: call.answerSdp,
        });
        if (!running || !ctx.isCurrent()) {
          videoSwap.abandon();
          if (peer === nextPeer) peer = undefined;
          if (eventChannel === nextEvents) eventChannel = undefined;
          swappingOutgoingEvents = nextEvents;
          nextEvents.channel.close();
          nextPeer.close();
          if (swappingOutgoingEvents === nextEvents) swappingOutgoingEvents = undefined;
          return;
        }
        activeSwapGeneration = ctx.generation;
        await videoSwap.commit(nextPeer, nextVideo);
        return;
      } catch (error) {
        swappingOutgoingEvents = nextEvents;
        nextEvents.channel.close();
        nextPeer.close();
        if (swappingOutgoingEvents === nextEvents) swappingOutgoingEvents = undefined;
        if (peer === nextPeer) peer = undefined;
        if (eventChannel === nextEvents) eventChannel = undefined;
        if (serverSwapped) {
          videoSwap.abandon();
          if (running && ctx.isCurrent()) handleDesktopPeerDisconnected();
          throw error;
        }
        lastError = error instanceof Error ? error : new Error("Analysis mode swap failed");
        if (!running || !ctx.isCurrent()) return;
      }
    }
    videoSwap.abandon();
    if (running && ctx.isCurrent()) handleDesktopPeerDisconnected();
    throw lastError ?? new Error("Analysis mode swap failed");
  },
  onError(error) {
    if (running)
      entry("error", error instanceof Error ? error.message : "Analysis mode swap failed");
  },
});

function prepareOpenAiMicrophone(signal: AbortSignal) {
  const nativeAccess = window.overseer.voice.microphoneAccess();
  const capture = captureOpenAiMicrophone(signal, nativeAccess);
  return { nativeAccess, capture };
}

async function captureOpenAiMicrophone(
  signal: AbortSignal,
  nativeAccess: ReturnType<typeof window.overseer.voice.microphoneAccess>,
) {
  const context = new AudioContext();
  audioContext = context;
  const workletUrl =
    location.protocol === "http:"
      ? "/src/opening-audio-worklet.ts"
      : "./dist/opening-audio-worklet.js";
  const [stream] = await Promise.all([
    openMicrophone(signal, nativeAccess).then((mic) => {
      const stop = () => mic.getTracks().forEach((track) => track.stop());
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
      return mic;
    }),
    context.resume(),
    context.audioWorklet.addModule(workletUrl),
  ]);
  signal.throwIfAborted();
  microphone = stream;
  callMute.apply();
  micAnalyser = context.createAnalyser();
  micAnalyser.fftSize = 512;
  const mutedMonitor = context.createGain();
  mutedMonitor.gain.value = 0;
  const microphoneSource = context.createMediaStreamSource(microphone);
  microphoneSource.connect(micAnalyser);
  micAnalyser.connect(mutedMonitor);
  mutedMonitor.connect(context.destination);

  const capture = new AudioWorkletNode(context, "overseer-opening-audio", {
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: "explicit",
  });
  const outgoing = context.createMediaStreamDestination();
  const failed = () => {
    if (signal.aborted) return;
    showError(new Error("Voice capture failed before audio could be delivered"));
    void camera.stop("call-failed");
    void queueSessionStop();
  };
  capture.addEventListener("processorerror", failed);
  capture.port.addEventListener("message", failed);
  capture.port.start();
  const command = (message: "open" | "close") => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- MessagePort
    capture.port.postMessage(message);
  };
  microphoneSource.connect(capture);
  capture.connect(outgoing);
  signal.addEventListener(
    "abort",
    () => {
      command("close");
      capture.disconnect();
      outgoing.stream.getTracks().forEach((track) => track.stop());
    },
    { once: true },
  );
  return {
    stream: outgoing.stream,
    open(sessionId: string) {
      if (signal.aborted) return;
      command("open");
      // Only the owned daemon receives speech edges, and only after activation.
      if (window.overseer.localCommands)
        watchDesktopSpeech(microphoneSource, mutedMonitor, sessionId);
    },
  };
}

async function startMedia(
  dcid: OwningClientSession["openaiDataChannelId"],
  { nativeAccess, capture }: ReturnType<typeof prepareOpenAiMicrophone>,
  tapAtMs: number,
  forkPointerId?: string,
) {
  if (!identity) throw new Error("Control session is not ready");
  const currentSessionId = identity.sessionId;
  const desktopAttemptId = crypto.randomUUID();
  analysisSwapQueue.reset();
  activeSwapGeneration = 0;
  swappingOutgoingEvents = undefined;
  activeCallLatency = undefined;
  const signal = callLifetime.signal;
  signal.throwIfAborted();
  await waitForMicrophoneAccess(
    nativeAccess,
    navigator.permissions.query({ name: "microphone" as PermissionName }).catch(() => undefined),
    capture,
    signal,
  );
  signal.throwIfAborted();
  // An already-created idle offer cannot be converted into a stored-session fork.
  if (forkPointerId || identity.preferRecordedCallback) desktopPrewarmer.invalidate();
  const warmCheck = desktopPrewarmer.takeReady(currentSessionId, dcid);
  let fallbackReason: string | undefined = warmCheck.ready
    ? undefined
    : warmCheck.fallbackReason === "not_warmed"
      ? undefined
      : warmCheck.fallbackReason;

  if (warmCheck.ready) {
    const warm = warmCheck.warm;
    const activationIdentity = {
      desktopAttemptId,
      sessionId: identity.sessionId,
      connectionEpoch: identity.connectionEpoch,
    };
    const cancelPeer = () => {
      warm.events.channel.close();
      warm.peer.close();
    };
    signal.addEventListener("abort", cancelPeer, { once: true });
    const activation = await activateDesktopWarmPeer({
      warm,
      signal,
      micTracks: capture.then(({ stream }) => stream.getAudioTracks()),
      isStillActive: () =>
        running &&
        !signal.aborted &&
        identity?.sessionId === currentSessionId &&
        identity.connectionEpoch === activationIdentity.connectionEpoch,
      activateConnection: (request) =>
        window.overseer.activateConnection({ ...request, desktopAttemptId }),
      endCall: async (providerSessionId) => {
        const result = await window.overseer.endCall({ ...activationIdentity, providerSessionId });
        return (
          result.available && (result.body as { closed?: boolean } | undefined)?.closed === true
        );
      },
      recoverCall: async (providerSessionId) => {
        const result = await window.overseer.endCall({
          ...activationIdentity,
          providerSessionId,
          reason: "media-recovery",
        });
        if (!result.available) throw new Error(result.reason);
        if ((result.body as { closed?: boolean } | undefined)?.closed !== true)
          throw new Error("Warm call recovery was not confirmed");
      },
    }).finally(() => signal.removeEventListener("abort", cancelPeer));
    if (activation.outcome === "cancelled")
      throw new Error("Voice session changed during activation");
    if (activation.outcome === "activated") {
      openAiHangup = { desktopAttemptId };
      (await capture).open(currentSessionId);
      const warmTracker: ActiveDesktopCallLatency = {
        voiceSessionId: currentSessionId,
        connectMode: "instant_connect",
        ticketAgeMs: activation.ticketAgeMs,
        marks: {
          tapAtMs,
          offerReadyAtMs: warm.offerReadyAtMs,
          answerAppliedAtMs: activation.answerAppliedAtMs,
          ...(activation.channelOpenAtMs !== undefined
            ? { channelOpenAtMs: activation.channelOpenAtMs }
            : {}),
          ...(activation.sessionStartedAtMs !== undefined
            ? { sessionStartedAtMs: activation.sessionStartedAtMs }
            : {}),
        },
        activated: true,
        reported: false,
      };
      activeCallLatency = warmTracker;
      peer = warm.peer;
      eventChannel = warm.events;
      playbackIsAudible = undefined;
      liveContext = new LiveContextMeter();
      installLiveSpeaking(warm.events.channel);
      const attachedBufferedTrack = activation.bufferedTrackEvent
        ? attachDesktopRemoteAudioTrack(warm.peer, activation.bufferedTrackEvent)
        : false;
      bindOpenAiPeerHandlers(warm.peer, warm.events, attachedBufferedTrack);
      for (const rawMessage of activation.bufferedMessages) {
        if (!running || peer !== warm.peer) return;
        handleRealtime(rawMessage);
      }
      armDesktopCallLatencyMonitor(warmTracker, warm.peer);
      await liveVideo.bindPeer(warm.peer, warm.preparedVideo);
      if (!running || peer !== warm.peer) return;
      analyserFrame = requestAnimationFrame(updateOrbAudio);
      return;
    }
    if (activation.replacingProviderSessionId)
      openAiHangup = { desktopAttemptId, providerSessionId: activation.replacingProviderSessionId };
    // Fallback path: ensure no stale peer/audio references exist before transparent direct call.
    clearDesktopCallLatencyTimers(activeCallLatency);
    activeCallLatency = undefined;
    if (peer === warm.peer) peer = undefined;
    if (eventChannel === warm.events) eventChannel = undefined;
    if (remoteAudio) {
      disposeRemoteAudio(remoteAudio, remoteAudioSource, outputAnalyser, remoteAudioNodes);
      remoteAudio = undefined;
      remoteAudioSource = undefined;
      remoteAudioGateGain = undefined;
      remoteAudioNodes = [];
      outputAnalyser = undefined;
      playbackIsAudible = undefined;
    }
    fallbackReason = activation.fallbackReason;
    if (!running) return;
  }

  const outgoing = await untilCallEnds(capture, signal);
  signal.throwIfAborted();
  const directTracker: ActiveDesktopCallLatency = {
    voiceSessionId: currentSessionId,
    connectMode: fallbackReason ? "instant_connect_fallback" : "direct",
    ...(fallbackReason ? { fallbackReason } : {}),
    marks: { tapAtMs },
    activated: true,
    reported: false,
  };
  activeCallLatency = directTracker;
  const currentPeer = new RTCPeerConnection();
  const currentEvents = createOpenAiEventChannel(currentPeer, dcid);
  peer = currentPeer;
  eventChannel = currentEvents;
  playbackIsAudible = undefined;
  liveContext = new LiveContextMeter();
  installLiveSpeaking(currentEvents.channel);
  bindOpenAiPeerHandlers(currentPeer, currentEvents);
  currentEvents.channel.addEventListener(
    "open",
    () => {
      if (peer === currentPeer) outgoing.open(currentSessionId);
    },
    { once: true },
  );
  for (const track of outgoing.stream.getAudioTracks())
    currentPeer.addTrack(track, outgoing.stream);
  const preparedVideo = liveVideo.preparePeer(currentPeer);
  await currentPeer.setLocalDescription(await currentPeer.createOffer());
  signal.throwIfAborted();
  directTracker.marks.offerReadyAtMs = performance.now();
  // The daemon can commit before IPC returns (or loses) the answer. Own the
  // attempt, not the retired warm leg, before starting the direct POST.
  // Even HTTP 400 can leave a retryable provider hangup in the daemon.
  // Attempt-scoped DELETE cannot close a conflicting call.
  openAiHangup = { desktopAttemptId };
  const call = await window.overseer.createCall(currentPeer.localDescription?.sdp ?? "", dcid, {
    desktopAttemptId,
    ...(forkPointerId && { forkPointerId }),
    supportsAnalysisSwap: true,
  });
  if (!call.available) throw new Error(call.reason);
  signal.throwIfAborted();
  await currentPeer.setRemoteDescription({
    type: "answer",
    sdp: call.answerSdp,
  });
  directTracker.marks.answerAppliedAtMs = performance.now();
  await liveVideo.bindPeer(currentPeer, preparedVideo);
  analyserFrame = requestAnimationFrame(updateOrbAudio);
}

async function stopSession() {
  let endCallError: Error | undefined;
  let bubbleExitError = bubbleRestoreFailure;
  bubbleRestoreFailure = undefined;
  running = false;
  callLifetime.abort();
  desktopPrewarmer.invalidate();
  clearDesktopCallLatencyTimers(activeCallLatency);
  activeCallLatency = undefined;
  analysisSwapQueue.reset();
  activeSwapGeneration = 0;
  swappingOutgoingEvents = undefined;
  pendingDesktopOutcomeCommentary.length = 0;
  analysisMode.setCallRunning(false);
  analysisCompanion.clear({ resetConnection: true });
  syncDesktopOrb(false);
  void bubbleClient.setAnalysisMode(false).catch(() => {});
  // First, so the camera and live screen share are released before anything else is torn down.
  syncCamera();
  attachedCameraTrack = undefined;
  liveVideoStats.stop();
  await liveVideo.reset();
  desktopSpeech?.close();
  desktopSpeech = undefined;
  showCallControls(false);
  clearPendingVoiceEnd();
  liveSpeaking?.close();
  liveSpeaking = undefined;
  analysisAudioGate.reset();
  lastAnalysisToneActive = false;
  try {
    await exitVoiceBubble();
  } catch (error) {
    bubbleExitError = error instanceof Error ? error : new Error("Voice bubble restore failed");
  }
  if (analyserFrame !== undefined) cancelAnimationFrame(analyserFrame);
  analyserFrame = undefined;
  eventChannel?.channel.close();
  peer?.close();
  stopGeminiPlayback();
  geminiCapture?.disconnect();
  geminiCapture = undefined;
  geminiAudioGate.rotate();
  microphone?.getTracks().forEach((track) => track.stop());
  disposeRemoteAudio(remoteAudio, remoteAudioSource, outputAnalyser, remoteAudioNodes);
  await audioContext?.close();
  peer = undefined;
  eventChannel = undefined;
  microphone = undefined;
  remoteAudio = undefined;
  remoteAudioSource = undefined;
  remoteAudioGateGain = undefined;
  remoteAudioNodes = [];
  playbackIsAudible = undefined;
  audioContext = undefined;
  micAnalyser = undefined;
  outputAnalyser = undefined;
  await discardComposerAttachments();
  const receipt = finishCostReceipt;
  finishCostReceipt = undefined;
  let response: unknown;
  if (voiceProvider === "gemini") {
    await window.overseer.gemini.close();
  } else if (identity && openAiHangup) {
    const target = { ...identity, ...openAiHangup };
    openAiHangup = undefined;
    const result = await window.overseer.endCall(target);
    response = result.available ? result.body : undefined;
    if (!result.available) endCallError = new Error(result.reason);
  }
  receipt?.(response);
  await window.overseer.control.disconnect();
  identity = undefined;
  computerUse.reset(true);
  voiceProvider = "openai";
  syncCamera();
  updateComposerAvailability();
  interruptButton.disabled = true;
  setActivity("idle");
  await refreshSessionCatalog().catch((error) => {
    sessionLibraryStatus.textContent =
      error instanceof Error ? error.message : "Unable to refresh sessions";
  });
  renderUpdateButton();
  if (bubbleExitError) throw bubbleExitError;
  if (endCallError) throw endCallError;
}

function showError(error: unknown) {
  const message = error instanceof Error ? error.message : "Unexpected desktop error";
  entry("error", message);
  setVoiceStatus("Needs attention");
}

function clearPendingVoiceEnd() {
  if (pendingVoiceEndTimer !== undefined) {
    clearTimeout(pendingVoiceEndTimer);
    pendingVoiceEndTimer = undefined;
  }
}

function scheduleGeminiVoiceEnd(call: number, endedEvent: Record<string, unknown>) {
  clearPendingVoiceEnd();
  const startedAt = Date.now();
  let sawBusy = false;
  let quietSince: number | undefined;
  const check = () => {
    pendingVoiceEndTimer = undefined;
    if (!running || call !== callGeneration || voiceProvider !== "gemini") return;
    const now = Date.now();
    const busy = geminiReplyInProgress || geminiSources.size > 0;
    if (now - startedAt >= 8_000) {
      void queueSessionStop(call, endedEvent);
      return;
    }
    if (busy) {
      sawBusy = true;
      quietSince = undefined;
      pendingVoiceEndTimer = window.setTimeout(check, 100);
      return;
    }
    if (!sawBusy) {
      if (now - startedAt >= 2_500) {
        void queueSessionStop(call, endedEvent);
        return;
      }
      pendingVoiceEndTimer = window.setTimeout(check, 100);
      return;
    }
    quietSince ??= now;
    if (now - quietSince >= 600) {
      void queueSessionStop(call, endedEvent);
      return;
    }
    pendingVoiceEndTimer = window.setTimeout(check, 100);
  };
  pendingVoiceEndTimer = window.setTimeout(check, 100);
}

function queueSessionStop(call = callGeneration, endedEvent?: Record<string, unknown>) {
  // Interrupt capture now; serialized teardown can otherwise sit behind activation.
  if (running && call === callGeneration) callLifetime.abort();
  lifecycleTask = lifecycleTask
    .then(async () => {
      if (!running || call !== callGeneration) return;
      await stopSession();
      if (endedEvent) syntheticMicrophone?.record(endedEvent);
    })
    .catch(showError);
  return lifecycleTask;
}

async function startSession() {
  if (running) return;
  dismissCallReceipt();
  const tapAtMs = performance.now();
  const forkPointerId =
    topicPanel.hidden || topicPicker.hidden ? undefined : topicSelect.value || undefined;
  running = true;
  callLifetime = new AbortController();
  callGeneration += 1;
  renderUpdateButton();
  updateComposerAvailability();
  renderSessionCatalog();
  showCallControls(true);
  setVoiceStatus("Connecting…");
  desktopOrbPhase = "starting";
  activity = "thinking";
  desktopOrbStandbyPaused = false;
  syncDesktopOrb();
  try {
    const resumeExisting = sessionSelection.mode === "resume";
    const selected = selectedCatalogItem();
    if (resumeExisting && !selected && identity?.sessionId !== sessionSelection.sessionId)
      throw new Error("Selected session is no longer available");
    if (selected) voiceProvider = selected.provider;
    else {
      const provider = await window.overseer.voice.provider();
      if (!provider.available) throw new Error(provider.reason);
      voiceProvider = provider.provider;
    }
    callLifetime.signal.throwIfAborted();
    const capture =
      voiceProvider === "openai" ? prepareOpenAiMicrophone(callLifetime.signal) : undefined;
    void capture?.capture.catch(() => {});
    syncCamera();
    const connected = identity?.sessionId === sessionSelection.sessionId ? identity : undefined;
    if (resumeExisting && !connected) clearTimeline("Replaying session history…");
    const currentIdentity = connected ?? (await startControl({ replayAll: resumeExisting }));
    callLifetime.signal.throwIfAborted();
    const callStartedAt = new Date().toISOString();
    if (!capture) {
      interruptButton.disabled = false;
      await startGeminiMedia(currentIdentity);
    } else {
      await startMedia(currentIdentity.openaiDataChannelId, capture, tapAtMs, forkPointerId);
      callLifetime.signal.throwIfAborted();
      analysisMode.setCallRunning(true);
    }
    callLifetime.signal.throwIfAborted();
    callMeter.start();
    const attemptId = openAiHangup?.desktopAttemptId;
    chatTimeline.recordCallStart({
      id: attemptId ?? crypto.randomUUID(),
      startedAt: callStartedAt,
    });
    if (attemptId)
      publishUsageCall({ voiceSessionId: currentIdentity.sessionId, logicalCallId: attemptId });
    finishCostReceipt = callCostReceipt(
      currentIdentity.sessionId,
      attemptId,
      attemptId
        ? async () => {
            const result = await window.overseer.usage.call(currentIdentity.sessionId, attemptId);
            return result.available ? result.body : undefined;
          }
        : undefined,
    );
    await refreshSessionCatalog();
    callLifetime.signal.throwIfAborted();
    await enterVoiceBubble();
  } catch (error) {
    if (!callLifetime.signal.aborted) showError(error);
    void camera.stop("call-failed");
    await stopSession();
  }
}

startButton.addEventListener("click", () => {
  if (running) void queueSessionStop();
  else lifecycleTask = lifecycleTask.then(startSession).catch(showError);
});

window.overseer.updates.onState((state) => {
  updateState = state;
  renderUpdateButton();
  reportDesktopIdleState(true);
});
void window.overseer.app
  .version()
  .then((version) => {
    formattedAppVersion = formatAppVersionLabel(version);
    renderAppVersionBadge();
  })
  .catch(() => undefined);
const pokeUpdateUserActivity = () => {
  if (updateState !== "ready") return;
  const nowMs = Date.now();
  if (nowMs - lastUserActivityPokeAt < 2_000) return;
  lastUserActivityPokeAt = nowMs;
  window.overseer.updates.noteUserActivity();
};
document.addEventListener("pointerdown", pokeUpdateUserActivity, { passive: true });
document.addEventListener("keydown", pokeUpdateUserActivity, { passive: true });
taskInput.addEventListener("input", () => reportDesktopIdleState());
document.addEventListener("overseer-panel-change", () => reportDesktopIdleState());
updateButton.addEventListener("click", () => {
  if (updateState !== "ready") {
    window.overseer.updates.check();
    return;
  }
  lifecycleTask = lifecycleTask
    .then(() => {
      if (!running) window.overseer.updates.restart();
    })
    .catch(showError);
});

window.overseer.bubble.onEndRequest(() => {
  if (running) queueSessionStop();
});

newSessionButton.addEventListener("click", () => {
  if (running) return;
  const name = defaultPersonaName();
  setSessionSelection(createNewSessionSelection());
  clearWorkStatus();
  if (identity) {
    identity = undefined;
    void window.overseer.control.disconnect();
  }
  setActiveAssistantName(name, voiceDefaults.view()?.saved.settings.persona_id);
  clearTimeline(`Message ${name} or start a voice call.`);
  renderSessionCatalog();
  startButton.focus();
});

checkResultsButton.addEventListener("click", () => {
  checkResultsButton.disabled = true;
  sessionLibraryStatus.textContent = "Checking this session for completed results…";
  lifecycleTask = lifecycleTask
    .then(async () => {
      const found = running
        ? await requestLateOutcome()
        : await withLifecycleControl(() => requestLateOutcome());
      renderSessionCatalog();
      sessionLibraryStatus.textContent = found
        ? "Recovered the newest completed result."
        : "No new completed results for this session.";
    })
    .catch((error) => {
      renderSessionCatalog();
      showError(error);
    });
});

resetSessionButton.addEventListener("click", () => {
  lifecycleTask = lifecycleTask.then(resetSelectedSession).catch(async (error) => {
    showError(error);
    sessionLibraryStatus.textContent =
      error instanceof Error ? error.message : "Session reset failed";
    await refreshSessionCatalog().catch(() => {});
  });
});

deleteSessionButton.addEventListener("click", () => {
  const selected = selectedCatalogItem();
  if (!selected) return;
  lifecycleTask = lifecycleTask
    .then(() => deleteHistory({ kind: "session", sessionId: selected.sessionId }))
    .catch(async (error) => {
      showError(error);
      sessionLibraryStatus.textContent =
        error instanceof Error ? error.message : "Session deletion failed";
      await refreshSessionCatalog().catch(() => {});
    });
});

deleteAllSessionsButton.addEventListener("click", () => {
  lifecycleTask = lifecycleTask
    .then(() => deleteHistory({ kind: "all" }))
    .catch(async (error) => {
      showError(error);
      sessionLibraryStatus.textContent =
        error instanceof Error ? error.message : "History deletion failed";
      await refreshSessionCatalog().catch(() => {});
    });
});

loadMoreSessionsButton.addEventListener("click", () => {
  void loadMoreSessionCatalog().catch((error) => {
    showError(error);
    sessionLibraryStatus.textContent =
      error instanceof Error ? error.message : "Unable to load more sessions";
  });
});

interruptButton.addEventListener("click", interruptSpeech);
cancelButton.addEventListener("click", () => {
  const taskId = heldTasks.stopTarget(activeTaskId);
  if (!taskId) return;
  void ensureComposerControl()
    .then(async () => {
      if (heldTasks.stopTarget(activeTaskId) === taskId)
        await sendCommand("TaskCancel", { reason: "Cancelled from desktop" }, taskId);
    })
    .catch(showError);
});

const contactDialog = element<HTMLDialogElement>("#contact-dialog");
const driveDialog = element<HTMLDialogElement>("#drive-dialog");
const contactPrefix = element<HTMLInputElement>("#contact-prefix");
const lookDialog = element<HTMLDialogElement>("#look-dialog");
const lookList = element<HTMLElement>("#look-list");
const lookStatus = element<HTMLElement>("#look-status");
const lookRefresh = element<HTMLButtonElement>("#look-refresh");
const lookCancel = element<HTMLButtonElement>("#look-cancel");
const lookConfirm = element<HTMLButtonElement>("#look-confirm");

for (const [dialog, cancel, confirm] of [
  [contactDialog, "#contact-cancel", "#contact-find"],
  [driveDialog, "#drive-cancel", "#drive-check"],
] as const) {
  element(cancel).addEventListener("click", () => dialog.close());
  element(confirm).addEventListener("click", () => dialog.close("confirmed"));
}

let lookOwner: ControlIdentity | undefined;
let renderedLookWindows: readonly MacEligibleWindow[] | undefined;

function lookScope() {
  if (
    !lookOwner ||
    controlLost ||
    identity !== lookOwner ||
    identity.sessionId !== sessionSelection.sessionId ||
    taskInput.value.trim() !== "/look" ||
    composerAttachments.size > 0 ||
    activeTaskId !== undefined ||
    selectedCatalogItem()?.deletion
  )
    return undefined;
  return JSON.stringify([
    sessionSelection,
    selectedCatalogItem()?.contextEpoch,
    lookOwner.sessionId,
    lookOwner.connectionEpoch,
  ]);
}

const lookPicker = windowPicker({
  listWindows: () => window.overseer.windows.list(),
  scope: lookScope,
  show() {
    renderedLookWindows = undefined;
    lookList.replaceChildren();
    lookList.hidden = true;
    lookStatus.textContent = "";
    lookConfirm.disabled = true;
    lookRefresh.disabled = true;
    lookDialog.returnValue = "";
    lookDialog.showModal();
    lookCancel.focus();
  },
  close() {
    renderedLookWindows = undefined;
    lookList.replaceChildren();
    lookList.hidden = true;
    lookStatus.textContent = "";
    lookConfirm.disabled = true;
    lookRefresh.disabled = false;
    if (lookDialog.open) lookDialog.close();
  },
  render(view) {
    if ("status" in view) {
      renderedLookWindows = undefined;
      lookList.replaceChildren();
      lookList.hidden = true;
      lookStatus.textContent = view.status;
      lookConfirm.disabled = true;
      lookRefresh.disabled = Boolean(view.busy);
      return;
    }
    lookRefresh.disabled = false;
    lookConfirm.disabled = !view.canConfirm;
    lookStatus.textContent = view.selectedKey
      ? "One window selected. Confirm to share one image with Fireworks."
      : "Choose one eligible window below.";
    if (renderedLookWindows !== view.windows) {
      renderedLookWindows = view.windows;
      lookList.replaceChildren();
      for (const win of view.windows) {
        const key = windowKey(win);
        const item = document.createElement("button");
        item.type = "button";
        item.className = "look-window-option";
        item.setAttribute("role", "option");
        item.setAttribute("aria-selected", String(view.selectedKey === key));
        item.dataset.windowKey = key;

        const app = document.createElement("span");
        app.className = "look-window-option__app";
        app.textContent = win.ownerName;

        const title = document.createElement("span");
        title.className = "look-window-option__title";
        if (win.title) {
          title.textContent = win.title;
        } else {
          title.textContent = "Untitled window";
          title.dataset.untitled = "true";
        }

        const bundle = document.createElement("span");
        bundle.className = "look-window-option__bundle";
        bundle.textContent = win.bundleId;

        item.append(app, title, bundle);
        item.addEventListener("click", () => lookPicker.select(key));
        lookList.append(item);
      }
      lookList.hidden = false;
    } else {
      for (const item of lookList.querySelectorAll<HTMLButtonElement>(".look-window-option")) {
        item.setAttribute("aria-selected", String(item.dataset.windowKey === view.selectedKey));
      }
    }
  },
});

lookList.addEventListener("keydown", (event) => {
  const options = [...lookList.querySelectorAll<HTMLButtonElement>(".look-window-option")];
  if (!options.length) return;
  const active = document.activeElement;
  const index = active instanceof HTMLButtonElement ? options.indexOf(active) : -1;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    options[(index + 1) % options.length]!.focus();
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    options[(index - 1 + options.length) % options.length]!.focus();
  } else if (event.key === "Home") {
    event.preventDefault();
    options[0]!.focus();
  } else if (event.key === "End") {
    event.preventDefault();
    options.at(-1)!.focus();
  }
});

lookDialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  lookPicker.cancel();
});
lookDialog.addEventListener("close", () => {
  // A queued close event can outlive Escape and arrive after the next /look has opened.
  if (!lookDialog.open) lookPicker.cancel();
});
lookCancel.addEventListener("click", lookPicker.cancel);
lookRefresh.addEventListener("click", () => void lookPicker.refresh());
lookConfirm.addEventListener("click", () => {
  void lookPicker.confirm();
});

async function submitComposer(instruction: string, attachmentIds: string[]) {
  const lookup = lookupCommand(instruction, window.overseer.localCommands, !!attachmentIds.length);
  if (!lookup)
    return delegate((taskId) => sendCommand("TaskSteer", { instruction, attachmentIds }, taskId));

  const owner = await ensureComposerControl();
  if (
    taskInput.value.trim() !== instruction ||
    composerAttachments.size ||
    activeTaskId ||
    contactDialog.open ||
    driveDialog.open ||
    lookDialog.open ||
    screenSharePickerDialog.open
  )
    return;

  if (lookup === "/look") {
    const select = desktopWindowLookup(owner);
    lookOwner = owner;
    let target;
    try {
      target = await lookPicker.open();
    } finally {
      if (lookOwner === owner) lookOwner = undefined;
    }
    if (!target) return;

    return delegate((taskId) =>
      queueCommand(async () => {
        const current =
          !controlLost &&
          identity === owner &&
          identity.sessionId === sessionSelection.sessionId &&
          !composerAttachments.size &&
          taskInput.value.trim() === "/look"
            ? identity
            : undefined;
        const command = select(target, current, taskId, voiceProvider);
        // The confirmation belongs to this connection only. Never retry across a reconnect.
        const result = await window.overseer.control.send(command);
        if (result.uncertain)
          throw new Error(
            "Lookup delivery is uncertain. Check the conversation before trying again.",
          );
        if (!result.sent) throw new Error(result.reason ?? "Lookup was not sent.");
      }),
    );
  }

  const select = desktopLookup(owner, lookup);
  const dialog = lookup === "/drive" ? driveDialog : contactDialog;
  contactPrefix.value = "";
  // Escape preserves the previous return value, so clear it on every open.
  dialog.returnValue = "";
  dialog.showModal();
  await new Promise<void>((resolve) =>
    dialog.addEventListener("close", () => resolve(), { once: true }),
  );
  const prefix = contactPrefix.value;
  contactPrefix.value = "";
  if (dialog.returnValue !== "confirmed") return;

  return delegate((taskId) =>
    queueCommand(async () => {
      const current =
        !controlLost &&
        identity?.sessionId === sessionSelection.sessionId &&
        !composerAttachments.size &&
        taskInput.value.trim() === lookup
          ? identity
          : undefined;
      const command = select(prefix, current, taskId, voiceProvider);
      // The confirmation belongs to this connection only. Never retry across a reconnect.
      const result = await window.overseer.control.send(command);
      if (result.uncertain)
        throw new Error(
          "Lookup delivery is uncertain. Check the conversation before trying again.",
        );
      if (!result.sent) throw new Error(result.reason ?? "Lookup was not sent.");
    }),
  );
}

async function submitBtwQuestion(rawInstruction: string, question: string) {
  setChatDrawer(true);
  await ensureComposerControl();
  btwDrawer.ask(question);
  if (taskInput.value.trim() === rawInstruction) {
    taskInput.value = "";
    taskInput.dispatchEvent(new Event("input"));
  }
  resizeTaskInput();
}

taskForm.addEventListener("submit", (event) => {
  event.preventDefault();
  setChatDrawer(true);
  const instruction = taskInput.value.trim();
  // The button may be stale; never send while a shown file would be left out.
  syncComposerFence();
  const btwQuestion = parseBtwCommand(instruction);
  if (btwQuestion !== null) {
    void submitBtwQuestion(instruction, btwQuestion).catch(showError);
    return;
  }
  const attachmentIds = composerAttachmentIds(composerAttachments.values());
  if (!instruction || !attachmentIds) return;
  void submitComposer(instruction, attachmentIds).catch(showError);
});

taskInput.addEventListener("input", () => {
  resizeTaskInput();
  updateComposerAvailability();
});
taskInput.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  // Holding Enter on Insert must not submit the newly focused draft.
  if (!event.repeat && !sendTaskButton.disabled) taskForm.requestSubmit();
});

jumpLatestButton.addEventListener("click", () => chatTimeline.jumpToLatest());

addAttachmentButton.addEventListener("click", async () => {
  setChatDrawer(true);
  try {
    await ensureComposerControl();
  } catch (error) {
    showError(error);
    return;
  }
  const requestId = crypto.randomUUID();
  const ready = [...composerAttachments.values()].flatMap((item) =>
    item.state === "ready" && item.attachment ? [item.attachment] : [],
  );
  void window.overseer.attachments
    .pick({
      requestId,
      existingCount: ready.length,
      existingSizeBytes: ready.reduce((total, item) => total + item.sizeBytes, 0),
    })
    .then((result) => {
      if (!result.available) throw new Error(result.reason);
    })
    .catch(showError);
});

window.overseer.attachments.onUpdate((update) => {
  if (
    controlLost ||
    !identity ||
    update.sessionId !== identity.sessionId ||
    update.connectionEpoch !== identity.connectionEpoch
  )
    return;
  const item: ComposerAttachment = {
    uploadId: update.uploadId,
    sessionId: update.sessionId,
    connectionEpoch: update.connectionEpoch,
    filename: update.filename,
    state: update.state,
    attachment: update.attachment,
    error: update.error,
  };
  composerAttachments.set(update.uploadId, item);
  renderAttachments();
});

async function answerApproval(decision: "approve" | "deny") {
  if (!pendingApproval) return;
  await sendCommand(
    "ApprovalRespond",
    { approvalId: pendingApproval.approvalId, decision },
    pendingApproval.taskId,
  );
  pendingApproval = undefined;
  approval.dataset.visible = "false";
  reportDesktopIdleState();
}

approveButton.addEventListener("click", () => void answerApproval("approve").catch(showError));
denyButton.addEventListener("click", () => void answerApproval("deny").catch(showError));

async function answerQuestion() {
  if (!pendingQuestion || questionSubmitting) return;
  const pending = pendingQuestion;
  const data = new FormData(questionForm);
  const answers = pending.questions.map((_, index) => {
    const selected = data.getAll(`question-${index}`).map(String);
    const custom = String(data.get(`question-${index}-custom`) ?? "").trim();
    return custom ? [...selected, custom] : selected;
  });
  if (answers.some((answer) => answer.length === 0)) {
    throw new Error("Answer every operator question before sending");
  }
  questionSubmitting = true;
  questionSubmit.disabled = true;
  reportDesktopIdleState();
  try {
    await sendCommand(
      "QuestionRespond",
      { questionId: pending.questionId, answers },
      pending.taskId,
    );
    if (
      pendingQuestion?.questionId === pending.questionId &&
      pendingQuestion.taskId === pending.taskId
    ) {
      pendingQuestion = undefined;
    }
  } finally {
    questionSubmitting = false;
    renderQuestion();
    reportDesktopIdleState();
  }
}

questionForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void answerQuestion().catch(showError);
});

cameraEnabledInput.addEventListener("change", () => {
  desktopPrewarmer.invalidate();
  void cameraSettings.update({ cameraEnabled: cameraEnabledInput.checked }).catch((error) => {
    cameraSettingsNote.textContent = `Error: ${error instanceof Error ? error.message : "camera setting update failed"}`;
    showError(error);
  });
});
// Kept on this computer, like the camera it moves.
const CAMERA_FOLLOW_KEY = "overseer.desktop.cameraFollow";
cameraFollowInput.checked = localStorage.getItem(CAMERA_FOLLOW_KEY) !== "off";
const saveCameraFollow = () => {
  localStorage.setItem(CAMERA_FOLLOW_KEY, cameraFollowInput.checked ? "on" : "off");
  void window.overseer.camera.followEnabled(cameraFollowInput.checked);
};
cameraFollowInput.addEventListener("change", saveCameraFollow);
saveCameraFollow();
const refreshCameraSettings = () =>
  cameraSettings.load().catch((error) => {
    cameraSettingsNote.textContent = `Unavailable: ${error instanceof Error ? error.message : "camera settings request failed"}`;
  });
const refreshPhoneLineEnrolledDevices = async () => {
  try {
    const result = await window.overseer.devices.list();
    if (
      result.available &&
      typeof result.body === "object" &&
      result.body !== null &&
      Array.isArray((result.body as { devices?: unknown }).devices)
    ) {
      phoneLineEnrolledDevices = (
        result.body as {
          devices: Array<{ deviceId: string; displayName: string; status: string }>;
        }
      ).devices;
    }
  } catch {
    // Device list is best-effort; saved device IDs remain preserved in the selects.
  }
};
const refreshPhoneLineSettings = () =>
  refreshPhoneLineEnrolledDevices()
    .then(() => phoneLineSettings.load())
    .catch((error) => {
      const message = error instanceof Error ? error.message : "phone line settings request failed";
      setPhoneLineErrorBanner(`Unable to load Phone Line settings: ${message}`);
      setPhoneLineNote(`Unavailable: ${message}`, true);
      updatePhoneLineSummary(undefined, message);
      if (!phoneLineSettings.current()) setPhoneLineBusy(true);
      phoneLineSection.hidden = false;
    });
const refreshDefaultsSettings = () =>
  loadSettings().catch((error) => {
    setSettingsStatus(
      `Unavailable: ${error instanceof Error ? error.message : "settings request failed"}`,
    );
  });
void refreshCameraSettings();
void refreshPhoneLineSettings();
void ownerFace.load();
const refreshLearningStatus = learningStatusRefresher({
  load: () => window.overseer.settings.learningStatus(),
  show: (lines) =>
    learningStatus.replaceChildren(
      ...lines.map((line) => Object.assign(document.createElement("li"), { textContent: line })),
    ),
  format: (iso) => new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }),
  checkedAt: () => new Date().toLocaleTimeString([], { timeStyle: "short" }),
});
// Reread on each opening, so a choice saved elsewhere or a failed first load is not kept.
document.addEventListener("overseer-panel-change", (event) => {
  const detail = (event as CustomEvent<string>).detail;
  if (detail !== "phone-line" && phonePassphraseInput.value) {
    phonePassphraseInput.value = "";
    setPhoneLineNote("Re-enter the passphrase to change it.");
  }
  if (detail === "phone-line") {
    if (settingsPersonas.length === 0) void refreshDefaultsSettings();
    void refreshPhoneLineSettings();
    return;
  }
  if (detail !== "settings") return;
  void refreshDefaultsSettings();
  void refreshCameraSettings();
  void refreshPhoneLineSettings();
  void ownerFace.load();
  void refreshLearningStatus();
});
void refreshDefaultsSettings();
void refreshSessionCatalog().catch((error) => {
  sessionLibraryStatus.textContent = `Unavailable: ${error instanceof Error ? error.message : "session catalog request failed"}`;
});

setActivity("idle");
attachmentList.hidden = true;
resizeTaskInput();
updateComposerAvailability();
void refreshServiceStatus();
reportDesktopIdleState(true);
window.setInterval(() => {
  void refreshServiceStatus();
  reportDesktopIdleState();
}, 2_000);
