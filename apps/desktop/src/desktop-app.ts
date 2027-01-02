import { renderPhoneChoice } from "@overseer/ui/phone-choice";
import { createVoiceDefaults, settingsScope, settingsScopeFeed } from "@overseer/ui/voice-defaults";
import { bindVoiceDefaults } from "@overseer/ui/voice-defaults-form";
import {
  mountChatPreferences,
  mountChatTimeline,
  readAloudProblem,
  translatorsFor,
  type ChatTimelineRow,
} from "@overseer/ui/chat";
import { createConversation, type Reach } from "@overseer/ui/conversation";
import { mountDictation } from "@overseer/ui/dictation";
import { createDraft } from "@overseer/ui/draft";
import { createLegConnection, type Route } from "@overseer/ui/leg-connection";
import {
  createOutbox,
  deviceUnsentStore,
  Interrupted,
  type MessageCommand,
  type UnsentMessage,
  type Unstored,
} from "@overseer/ui/outbox";
import { createOwnWork } from "@overseer/ui/own-work";
import { createAttentionReporter } from "@overseer/ui/attention";
import { createSeenReporter } from "@overseer/ui/seen-reporter";
import {
  createCaptionPresenter,
  createChatProjection,
  mountWorkStatus,
} from "@overseer/ui/chat-events";
import { createWaitingMessages } from "@overseer/ui/waiting-messages";
import "@fontsource-variable/inter";
import "./desktop-app.css";
import "./ambient-app.css";
import "./analysis-mode-ui.css";
import "@overseer/ui/halo-shell.css";
import "@overseer/ui/settings-workspace.css";
import { mountSettingsWorkspace } from "@overseer/ui/settings-workspace";
import "@overseer/ui/voice-orb.css";
import "./call-shell.css";
import type {
  ConversationLeg,
  ConversationPage,
  ConversationSeen,
  EventEnvelope,
  PhoneInboxItem,
} from "@overseer/protocol";
import {
  actionApprovalControlMessageSchema,
  alertedCard,
  inboxRowOf,
  assistantMessageSequence,
  analysisCompanionControlMessageSchema,
  analysisReadoutControlMessageSchema,
  analysisSelectResultControlMessageSchema,
  callCostUpdatedControlMessageSchema,
  conversationControlMessageSchema,
  conversationPageSchema,
  conversationUpdatesSchema,
  CONTROL_CALL_ELSEWHERE,
  CONTROL_TAKEN_OVER,
  computeCallConnectLatencyDeltas,
  draftCardControlMessageSchema,
  reminderPauseControlMessageSchema,
  reminderCreateControlMessageSchema,
  reminderMoveControlMessageSchema,
  isDaemonApprovalId,
  isParkedQuestionId,
  createOwningClientDeliveryController,
  defaultSettingsRecordSchema,
  dbToLinearGain,
  MAX_ATTACHMENT_FILES,
  owningClientSessionSchema,
  pluginsChangedControlMessageSchema,
  readAloudChunkSchema,
  resolveVoiceOptionOutputGainDb,
  sessionPlanControlMessageSchema,
  sessionPlanMutationResultSchema,
  sessionPlanSuccessResultSchema,
  settingsCapabilitiesSchema,
  voiceCallEndedControlMessageSchema,
  OPENAI_OUT_OF_CREDITS,
  voiceTroubleText,
  personaSummaryLanguage,
  sessionCallControlMessageSchema,
  waitingTasksControlMessageSchema,
} from "@overseer/protocol";
import type {
  ActionApprovalControlMessage,
  CallConnectLatencySample,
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
  cardTexts,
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
  createApprovalFiles,
  mountActionApprovalCard,
  analysisRequestElements,
  mountAnalysisCompanion,
  mountBtwDrawer,
  mountDraftCard,
  type StillUp,
  mountObjectives,
  createOwnCards,
  mountOwnerCards,
  type OwnCard,
  mountHistoryPanel,
  type HistoryChange,
  mountReminderPauseCard,
  parseBtwCommand,
  mountReminderCreateCard,
  mountReminderMoveCard,
  mountPausedReminders,
  configureVoicePreview,
  mountPhoneCallPanel,
  mountPhoneInbox,
  mountPlanChecklistPanel,
  mountProblemReporter,
  lastPersona,
  mountReminderStrip,
  rememberPersona,
  showOutsideCalls,
  type PlanChecklistPanelApi,
} from "@overseer/ui";
import { enhanceNativeSelects, refreshEnhancedSelect } from "@overseer/ui/select-enhancer";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { composerSendBlock } from "./attachment-policy.ts";
import {
  createDesktopPhoneCallLiveApi,
  holdsUpdate,
  startPhoneCallLivePolling,
} from "./desktop-phone-call-live.ts";
import { createDesktopPhoneInboxApi } from "./desktop-phone-inbox.ts";
import { createDesktopCommand } from "./desktop-state.ts";
import { createCallMeter, createCallMute, createLayoutCarrier } from "./call-shell.ts";
import { desktopLookup, desktopWindowLookup, lookupCommand } from "./personal-lookup.ts";
import {
  VoiceOrb,
  type VoiceOrbActivity,
  type VoiceOrbPhase,
  isPointInsideOrb,
  readVoiceOrbBands,
} from "@overseer/ui";
import { createKnownOverseers } from "./known-overseers.ts";
import { createLateOutcomeClient } from "./late-outcome-client.ts";
import type { PickedFile } from "./picked-files.ts";
import { createSpeechPlaybackProbe } from "./speech-playback.ts";
import { monitorDesktopSpeech, type DesktopSpeechMonitor } from "./desktop-speech.ts";
import { createSyntheticMicrophone, type SyntheticMicrophone } from "./synthetic-microphone.ts";
import { unsentForEach } from "./unsent-messages.ts";
import { bubbleCaption, createVoiceBubbleClient } from "./voice-bubble-client.ts";
import {
  createOpenAiEventChannel,
  liveInterruptInstruction,
  LiveContextMeter,
  LiveSpeakingState,
  liveAppendEvent,
  liveErrorText,
  isOutOfCredits,
} from "@overseer/provider-openai";
import { hasInboundAudioStarted, untilCallEnds, waitForMicrophoneAccess } from "./call-media.ts";
import { createCommandDelivery, type SendResult } from "./command-delivery.ts";
import { copyImage } from "./copy-image.ts";
import { readAnswer } from "./conversation-answer.ts";
import { createOtherComputer, HAS_CONVERSATION, IS_IN_CALL } from "./other-computer.ts";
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
import { windowKey, windowPicker } from "./window-picker.ts";
import type { MacEligibleWindow } from "./mac-snapshot.ts";
import { cameraSettingsForm } from "./camera-settings-form.ts";
import {
  phoneLinePersonasForPicker,
  phoneLineSettingsForm,
  resolvePhoneLinePickerSelection,
  validateNewOwnerPhoneNumber,
  type PhoneLineDraft,
  type PhoneLinePersonaOption,
} from "./phone-line-settings-form.ts";
import { bindOwnerFaceEnrollment } from "./owner-enrollment.ts";
import { learningStatusRefresher } from "./learning-status.ts";
import { formatAppVersionLabel, type DesktopIdleSnapshot } from "./auto-update-coordinator.ts";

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
let workPending = false;
const workStatus = mountWorkStatus(element<HTMLElement>("#work-status"), (text, busy) => {
  void bubbleClient.setWork(text, busy).catch(reportBubblePresentationError);
  if (workPending === busy) return;
  workPending = busy;
  syncDesktopOrb();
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
const approvalHeading = element<HTMLElement>("#approval-heading");
const approvalPrompt = element<HTMLElement>("#approval-prompt");
const approveButton = element<HTMLButtonElement>("#approval-approve");
const denyButton = element<HTMLButtonElement>("#approval-deny");
async function respondToApproval(
  pending: { approvalId: string; taskId: string },
  decision: "approve" | "deny",
  stillUp: StillUp,
) {
  try {
    await sendCommand(
      "ApprovalRespond",
      { approvalId: pending.approvalId, decision },
      pending.taskId,
    );
  } catch (error) {
    // The card shows it. The chat does if that has gone meanwhile, as after a reconnect.
    if (!stillUp()) showError(error);
    throw error;
  }
}
const actionApprovalRoot = element<HTMLElement>("#action-approval-root");
const approvalFiles = createApprovalFiles({
  send: (message) => window.overseer.control.send(message),
  sessionId: () => identity?.sessionId,
});
/** What this computer's own leg shows, and so what of it waits for the owner. */
const ownCards = createOwnCards(() => {
  phoneInbox.questionsChanged();
  attention.check();
});
const actionApprovalCard = mountActionApprovalCard(
  actionApprovalRoot,
  ownCards,
  respondToApproval,
  approvalFiles,
);
const reminderPauseRoot = element<HTMLElement>("#reminder-pause-root");
const reminderPauseCard = mountReminderPauseCard(reminderPauseRoot, ownCards, respondToApproval);
const reminderCreateRoot = element<HTMLElement>("#reminder-create-root");
const reminderCreateCard = mountReminderCreateCard(reminderCreateRoot, ownCards, respondToApproval);
/** A daemon approval's receipt subject, by ID prefix, and what it was about. */
const DAEMON_LOOKUPS = [
  ["daemon:reminder:", "Reminder pause", "pause"],
  ["daemon:reminder-create:", "Reminder create", "create"],
  ["daemon:reminder-move:", "Reminder move", "move"],
] as const;
const reminderMoveRoot = element<HTMLElement>("#reminder-move-root");
const reminderMoveCard = mountReminderMoveCard(reminderMoveRoot, ownCards, respondToApproval);
/** The cards of the owner's other devices, and what they decided there about one of this one. */
const ownerCardsRoot = element<HTMLElement>("#owner-cards-root");
/**
 * Shows a card of this computer's own leg, unless it is on the screen already what another device
 * decided about it. `own` is what the other cards have to know of it.
 */
function showOwnCard<Card extends { state: string }>(
  place: { show(card: Card | null): void },
  card: Card | null,
  own: OwnCard | null,
) {
  if (own && card?.state === "pending") ownerCards.own(own);
  const isTold = !!own && card?.state === "resolved" && ownerCards.tells(own.cardId);
  place.show(isTold ? null : card);
  if (card && !isTold) setChatDrawer(true);
  reportDesktopIdleState();
}
/** The question or approval of a job, which has one place in the app. */
const ownPrompt = ownCards.place(() => showPrompt(undefined));
/** All that waits for the owner on this screen. */
const waitingCards = () => [...ownCards.waiting(), ...ownerCards.shown().cards];
/** Goes to a card that waits for the owner, of any part of the conversation. */
function showWaitingCard(cardId: string): boolean {
  if (!ownerCards.focus(cardId) && !ownCards.has(cardId)) return false;
  setChatDrawer(true);
  return true;
}
const objectives = mountObjectives(element("#objectives-root"), {
  async request(request) {
    const result = await window.overseer.objectives(request);
    if (result.available || result.status === 409) return result.body;
    throw new Error(result.reason);
  },
  showMessage: (id, eventId) => conversation.findObjective(id, eventId),
});
const ownerCards = mountOwnerCards(ownerCardsRoot, {
  objectives,
  source: "desktop",
  files: approvalFiles,
  send: (message) => window.overseer.control.send(message),
  onNew: () => setChatDrawer(true),
  onDecidedElsewhere: ownCards.remove,
  onUntold: showError,
  onChange() {
    conversation.cards(ownerCards.shown());
    phoneInbox.questionsChanged();
    attention.check();
    reportDesktopIdleState();
  },
});
const draftCardRoot = element<HTMLElement>("#draft-card-root");
const draftCard = mountDraftCard(draftCardRoot, ownCards, {
  async respond(pending, action, stillUp) {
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
      if (!stillUp()) showError(error);
      throw error;
    }
  },
  async edit(pending, change, stillUp) {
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
      if (!stillUp()) showError(error);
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
    for (const layer of document.querySelectorAll<HTMLElement>(
      "main, #settings-rail, #settings-switcher",
    ))
      layer.inert = expanded;
    analysisMode.setCompanionExpanded(expanded);
  },
});
const analysisMode = createAnalysisModeController(
  {
    root: document.documentElement,
    pill: analysisModeBanner,
    toggleButton: analysisModeToggle,
    showWhenIdle: true,
    inspectButton: analysisModeInspect,
    exitButton: analysisModeExit,
    forgetButton: analysisModeForget,
    liveRegion: analysisModeLive,
  },
  {
    onInspectToggle() {
      analysisCompanion.toggleExpanded();
    },
    onStartCall() {
      closePanel();
      const blocker = startButton.disabled
        ? "Your history is being changed. Try Analysis again in a moment."
        : running && callLifetime.signal.aborted
          ? "The last call is still ending. Try Analysis again in a moment."
          : undefined;
      if (blocker) {
        showError(new Error(blocker));
        return false;
      }
      if (!running) startButton.click();
      return true;
    },
    async onEnter() {
      if (!identity) throw new Error("No active voice session.");
      const { sessionId, connectionEpoch } = identity;
      try {
        const result = await window.overseer.setAnalysisMode({
          sessionId,
          connectionEpoch,
          active: true,
        });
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
const phoneAskPassphraseInput = element<HTMLInputElement>("#settings-phone-ask-passphrase");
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
const phoneRecordInput = element<HTMLInputElement>("#settings-phone-record");
let recordingUnavailable = false;
const phoneAllowBluetoothListenInInput = element<HTMLInputElement>(
  "#settings-phone-allow-bluetooth-listen-in",
);
const phoneLineNote = element<HTMLElement>("#settings-phone-line-note");
const phoneLineSaveButton = element<HTMLButtonElement>("#save-phone-line-settings");
const phoneLineDiscard = element<HTMLButtonElement>("#discard-phone-line-settings");
const learningStatus = element<HTMLUListElement>("#learning-status");
enhanceNativeSelects(document);

/** The connection of now. A call goes on without one, and gets the next one to its leg. */
let identity: OwningClientSession | undefined;
/** Who this computer talks to, also while it is not connected. */
let lastIdentity: OwningClientSession | undefined;
let stagedActionApproval: ActionApprovalControlMessage | undefined;
let stagedDraftCard: DraftCardControlMessage | undefined;
let stagedReminderPause: ReminderPauseControlMessage | undefined;
let stagedReminderCreate: ReminderCreateControlMessage | undefined;
let stagedReminderMove: ReminderMoveControlMessage | undefined;
const ownWork = createOwnWork();
const renderWaitingMessages = createWaitingMessages(element("#waiting-messages"), cancelTask);
/** A lookup that the daemon has not accepted yet. */
let pendingLookupTaskId: string | undefined;
/** What runs now, or a lookup that is on its way to. */
const activeTaskId = () => ownWork.running ?? pendingLookupTaskId;
/** The task that Stop cancels. */
const stopTarget = () => activeTaskId() ?? ownWork.stopTarget();
const composerAttachments = new Map<string, PickedFile>();
/** Messages on their way with files, which do not survive a restart. */
const sendingFiles = new Set<string>();
const hasFiles = () =>
  sendingFiles.size > 0 ||
  Array.from(composerAttachments.values()).some(({ state }) => state !== "missing");
/** Stopping a call, or a change of the history, has the connection now. */
let isConnectionBusy = false;
const btwDrawerRoot = element<HTMLElement>("#btw-drawer-root");
const btwClient = createBtwControlClient({
  send: (message) => window.overseer.control.send(message),
  sessionId: () => identity?.sessionId,
});
/** The side question that waits for its connection. */
let waitingBtw: { question: string; cancel(): void } | undefined;
const btwDrawer = mountBtwDrawer(btwDrawerRoot, {
  ask: async (question) => {
    const { promise: cancelled, resolve } = Promise.withResolvers<true>();
    const waiting = (waitingBtw = { question, cancel: () => resolve(true) });
    try {
      if (await Promise.race([askForControl().then(() => false), cancelled]))
        return { ok: false, cancelled: true, reason: "Side question cancelled." };
    } finally {
      if (waitingBtw === waiting) waitingBtw = undefined;
    }

    const pending = btwClient.ask(question);
    if (parseBtwCommand(taskInput.value) === question) setDraft("");
    reportDesktopIdleState();
    try {
      return await pending;
    } finally {
      reportDesktopIdleState();
    }
  },
  cancel: async () => {
    if (waitingBtw) return waitingBtw.cancel();
    try {
      await btwClient.cancel();
    } finally {
      reportDesktopIdleState();
    }
  },
  onOpenChange: () => reportDesktopIdleState(),
});
let phoneCallHoldsUpdate = false;
const desktopPhoneCallLiveApi = createDesktopPhoneCallLiveApi(window.overseer.phoneLineLive);
const phoneCallPanel = mountPhoneCallPanel(
  element("#phone-call-panel-root"),
  {
    ...desktopPhoneCallLiveApi,
    async getActiveCall() {
      const snapshot = await desktopPhoneCallLiveApi.getActiveCall();
      const holds = holdsUpdate(snapshot);
      if (phoneCallHoldsUpdate !== holds) {
        phoneCallHoldsUpdate = holds;
        reportDesktopIdleState();
      }
      return snapshot;
    },
  },
  () => ownCards.language(),
);
startPhoneCallLivePolling({
  refresh: () => phoneCallPanel.refresh(),
  // A hidden window has to hear that the call is over, or it would hold the update up until shown.
  isEnabled: () => !document.hidden || phoneCallHoldsUpdate,
});
const desktopPhoneInboxApi = createDesktopPhoneInboxApi(window.overseer.phoneInbox);
const phoneInbox = mountPhoneInbox(element("#phone-inbox-root"), desktopPhoneInboxApi, {
  language: () => ownCards.language(),
  isOpen: () => chatDrawer.dataset.open === "true",
  open: () => setChatDrawer(true),
  input: taskInput,
  hasAttachments: () => composerAttachments.size > 0,
  openLink: (url) => void window.overseer.openLink(url),
  openConversation: (sessionId, item) => void showInChat(sessionId, item).catch(showError),
  waitingQuestion(cardId) {
    const own = pendingQuestion;
    if (own?.questionId !== cardId) return ownerCards.question(cardId);
    return {
      key: `own ${cardId} ${ownPrompt.opening()}`,
      question: own,
      language: ownCards.language(),
      notice: ownerCards.notice(),
      answer: (answers) => respondToQuestion(own, answers),
    };
  },
  decisionOf: ownerCards.decisionOf,
  waitingCards,
  showCard: showWaitingCard,
  onUntold: showError,
  onSnapshot: showOutsideCalls(
    // Every device's part of the conversation is in this chat.
    () => true,
    (calls) => chatTimeline.setOutsideCalls(calls),
  ),
});
let attachmentRoots: Root[] = [];
// renderAttachments rebuilds every chip; only chips not shown before animate in.
let renderedAttachmentIds = new Set<string>();
let pendingApproval: { approvalId: string; taskId: string } | undefined;
type PendingQuestion = Extract<EventEnvelope, { type: "TaskQuestion" }>["payload"] & {
  taskId: string;
};
let pendingQuestion: PendingQuestion | undefined;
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
/** The question on the screen is there again after a restart, and an answer to it is not begun. */
const isQuestionKept = () =>
  !!pendingQuestion &&
  isParkedQuestionId(pendingQuestion.questionId) &&
  !phoneInbox.hasBegun(pendingQuestion.questionId) &&
  [...new FormData(questionForm).values()].every((value) => value === "");
function currentDesktopIdleSnapshot(): DesktopIdleSnapshot {
  const panelOpen = Boolean(document.documentElement.dataset.panel);
  let busyReason: string | undefined;
  if (running || activity !== "idle") {
    busyReason = "voice-call";
  } else if (phoneCallHoldsUpdate) {
    busyReason = "phone-call";
  } else if (dictation.holdsUpdate()) {
    busyReason = "dictation";
  } else if (
    // An answer that may never come does not keep an update waiting.
    (stopTarget() !== undefined &&
      !(isQuestionKept() && stopTarget() === pendingQuestion?.taskId)) ||
    // Another computer that took over can answer them.
    ((pendingApproval ?? pendingQuestion) !== undefined &&
      !isQuestionKept() &&
      !otherComputer.isResting) ||
    stagedActionApproval !== undefined ||
    stagedDraftCard !== undefined ||
    stagedReminderPause !== undefined ||
    stagedReminderCreate !== undefined ||
    stagedReminderMove !== undefined ||
    !actionApprovalRoot.hidden ||
    !draftCardRoot.hidden ||
    ownerCards.holdsApp() ||
    phoneInbox.hasBegun() ||
    !reminderPauseRoot.hidden ||
    !reminderCreateRoot.hidden ||
    !reminderMoveRoot.hidden ||
    questionSubmitting
  ) {
    busyReason = "operator-task";
  } else if (btwClient.pendingCount() > 0 || !btwDrawerRoot.hidden) {
    busyReason = "side-question";
  } else if (hasFiles()) {
    busyReason = "composer-attachments";
  } else if (!isDraftKept && (taskInput.value.trim() || outbox.unstored().messages.length)) {
    // What is written comes back after a restart, unless this computer could not store it.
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
let analyserFrame: number | undefined;
let lifecycleTask = Promise.resolve();
let controlCommandTask: Promise<unknown> = Promise.resolve();
let liveSpeaking: LiveSpeakingState | undefined;
let liveContext: LiveContextMeter | undefined;
let settingsCapabilities: SettingsCapabilities | undefined;
let settingsPersonas: PhoneLinePersonaOption[] = [];
let phoneLineOwnerNumbers: string[] = [];
let phoneLinePaCalendarId: string | null = null;
let phoneLineEnrolledDevices: Array<{ deviceId: string; displayName: string; status: string }> = [];
const desktopClientId = localStorage.getItem("overseer.desktop.clientId") ?? crypto.randomUUID();
localStorage.setItem("overseer.desktop.clientId", desktopClientId);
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
    if (!identity) return;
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

async function sendDeliveryControl(message: ClientDeliveryControlClientMessage) {
  const sent = await window.overseer.control.send(message);
  if (!sent.sent) throw new Error(sent.reason ?? "Work status receipt was not sent");
}

async function readWorkStatus() {
  await deliveryController.read();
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
function defaultPersonaName() {
  const personaId = voiceDefaults.view()?.saved.settings.persona_id;
  const persona = settingsPersonas.find((item) => item.id === personaId);
  return persona?.displayName?.trim() || "Kate";
}
function showDefaultPersona() {
  const name = defaultPersonaName();
  const id = voiceDefaults.view()?.saved.settings.persona_id;
  setActiveAssistantName(name, id);
  if (id) rememberPersona({ id, name });
}
function setActiveAssistantName(displayName?: string, personaId?: string) {
  const name = displayName?.trim() || defaultPersonaName();
  chatTimeline.setAssistantName(name);
  const composer = cardTexts(ownCards.language()).composer;
  taskInput.placeholder = `${composer.message} ${name}…`;
  taskInput.setAttribute("aria-label", `${composer.message} ${name}`);
  questionEyebrow.textContent = cardTexts(ownCards.language()).asksYou(name);
  activeName.textContent = name;
  for (const target of [document.documentElement, voiceStage]) {
    if (personaId) target.dataset.persona = personaId;
    else delete target.dataset.persona;
  }
  publishSettingsScope();
}
function publishSettingsScope() {
  const open = lastIdentity && { ...lastIdentity, voice: lastIdentity.livePersona.voice };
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
  voiceSelectElement.dataset.personaId = personaId;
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
    option(selectElement, selectedId, `${phoneLineDeviceLabel(selectedId)} (unavailable)`);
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
    askOwnerPassphrase: phoneAskPassphraseInput.checked,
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
    ...(!recordingUnavailable && { recordPhoneCalls: phoneRecordInput.checked }),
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
    phoneAskPassphraseInput,
    phoneTestBypassInput,
    phonePaCalendarNameInput,
    phoneRingDelayInput,
    phoneAudioBackendSelect,
    phoneFullLineDeviceSelect,
    phoneOutboundCompanionDeviceSelect,
    phoneDefaultOutboundRoleSelect,
    ...(!recordingUnavailable ? [phoneRecordInput] : []),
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
    phoneAskPassphraseInput.checked = !!setting.askOwnerPassphrase;
    phoneTestBypassInput.checked = setting.ownerNumberTestBypass;
    phonePaCalendarNameInput.value = setting.paCalendarName;
    phoneRingDelayInput.value = String(setting.answerRingDelay);
    phoneAudioBackendSelect.value = setting.audioBackend;
    refreshEnhancedSelect(phoneAudioBackendSelect);
    populatePhoneLineDeviceSelect(
      phoneFullLineDeviceSelect,
      setting.fullLineDeviceId,
      setting.routing?.environmentFullLineDeviceId
        ? `Environment · ${phoneLineDeviceLabel(setting.routing.environmentFullLineDeviceId)}`
        : "None (environment default)",
    );
    populatePhoneLineDeviceSelect(
      phoneOutboundCompanionDeviceSelect,
      setting.outboundCompanionDeviceId,
      "None",
    );
    renderPhoneChoice(element("#phone-choice"), setting, async (choice) => {
      const result = await window.overseer.settings.chooseMainPhone(choice);
      if (!result.available) throw new Error(result.reason);
      await refreshPhoneLineSettings();
    });
    phoneDefaultOutboundRoleSelect.value = setting.defaultOutboundDeviceRole;
    refreshEnhancedSelect(phoneDefaultOutboundRoleSelect);
    recordingUnavailable = !!setting.recordingUnavailable;
    phoneRecordInput.checked = !recordingUnavailable && !!setting.recordPhoneCalls;
    phoneRecordInput.disabled = recordingUnavailable;
    element("#settings-phone-record-note").textContent = recordingUnavailable
      ? "Recording is unavailable with Zero Data Retention."
      : "Starting with your next call, save both voices until you delete the recording.";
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
  capabilities: () => settingsCapabilities!,
  onSaved() {
    if (!lastIdentity) showDefaultPersona();
    void legConnection.check();
    refreshOffers();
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
    brainNow: element("#settings-brain-now"),
    chatModelField: element("#settings-chat-model-field"),
    chatModel: element("#settings-chat-model"),
    chatEffortField: element("#settings-chat-effort-field"),
    chatEffort: element("#settings-chat-effort"),
    chatNote: element("#settings-chat-note"),
    chatNow: element("#settings-chat-now"),
  },
  status: setSettingsStatus,
  refreshSelect: refreshEnhancedSelect,
});
voiceDefaults.subscribe(publishSettingsScope);
configureVoicePreview(async (input) => {
  const result = await window.overseer.settings.previewVoice(input);
  if (!result.available) throw new Error(result.reason);
  return result.body;
});
async function readCapabilities() {
  const result = await window.overseer.settings.capabilities(undefined, false, true);
  if (!result.available) throw new Error(result.reason);
  return settingsCapabilitiesSchema.parse(result.body);
}
const showStaleSettings = () => setSettingsStatus("Could not check for newer settings.");
/** Which models answer now changes with every pick, and with what happened since Settings was open. */
function refreshOffers() {
  if (!settingsCapabilities) return;
  voiceDefaultsForm
    .refresh(readCapabilities, (next) => (settingsCapabilities = next))
    .catch(showStaleSettings);
}
new MutationObserver(() => {
  if (document.documentElement.dataset.panel !== "settings" || !settingsCapabilities) return;
  void voiceDefaults.refresh().then(refreshOffers).catch(showStaleSettings);
}).observe(document.documentElement, { attributeFilter: ["data-panel"] });
async function loadSettings() {
  const capabilities = await readCapabilities();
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
  if (!lastIdentity) showDefaultPersona();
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
  element<HTMLElement>("#phone-choice").hidden = true;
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
let isServiceUp = false;
/** What the chat says about its connection. It knows better whether anything arrives. */
let chatReach: Reach = "fine";
function setServiceStatus(isUp: boolean) {
  const isBack = isUp && !isServiceUp;
  isServiceUp = isUp;
  renderStatus();
  if (!isBack) return;
  // Reconcile reminders acknowledged elsewhere while this client could not reach the daemon.
  reminderStrip.refresh();
  conversation.retry();
  void legConnection.keep();
}
function renderStatus() {
  const isOutdated = chatReach === "outdated";
  const online = isServiceUp && chatReach === "fine";
  statusLabel.textContent = isOutdated ? "Needs update" : online ? "Online" : "Offline";
  statusLabel.dataset.online = String(online);
  statusLabel.dataset.healthy = String(online);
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
    (voiceStage.dataset.haloLayout === "compact" && !running) ||
    (desktopOrbStandbyPaused && !running && activity === "idle");
  document.documentElement.dataset.ambientPaused = paused ? "true" : "false";
  orb.setState({
    phase: desktopOrbPhase,
    activity: running || desktopOrbPhase === "starting" ? activity : "idle",
    workPending,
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

window
  .matchMedia("(prefers-reduced-motion: reduce)")
  .addEventListener("change", () => syncDesktopOrb());
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) desktopOrbStandbyPaused = false;
  syncDesktopOrb();
  checkView();
  otherComputer.read();
});
window.addEventListener("blur", () => {
  desktopWindowFocused = false;
  syncDesktopOrb();
  attention.check();
});
window.addEventListener("focus", () => {
  desktopWindowFocused = true;
  desktopOrbStandbyPaused = false;
  syncDesktopOrb();
  void readPresence();
  if (otherComputer.isResting) otherComputer.used();
  else void legConnection.check();
});
for (const eventName of ["pointerdown", "keydown"] as const) {
  window.addEventListener(
    eventName,
    () => {
      wakeDesktopOrbStandby();
      otherComputer.used();
    },
    { passive: true },
  );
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

/** What the floating bubble says. The chat has its own. */
const bubbleProjection = createChatProjection();
const presentCaption = createCaptionPresenter((label) => {
  chatTimeline.setThinking(label, { onStage: running });
  workStatus.setTask(activeTaskId(), running ? label : undefined);
});
const assetUrl = (id: string, sessionId?: string) =>
  `overseer-asset://session/${encodeURIComponent(sessionId ?? "")}/${encodeURIComponent(id)}`;
/** Without any input for this long, the owner may have left the computer. */
const AT_COMPUTER_MS = 60_000;
/** The same without a word from them on a call, which needs no hands. */
const ON_CALL_MS = 5 * 60_000;
/** Unknown until the computer answers: the app also starts by itself, as after an update. */
let lastInputAt = Number.NEGATIVE_INFINITY;
/** The window keeps the focus behind the lock screen, and a call goes on there. */
let isScreenLocked = false;
const isAtComputer = () =>
  desktopWindowFocused &&
  !document.hidden &&
  !isScreenLocked &&
  Date.now() - lastInputAt < (running ? ON_CALL_MS : AT_COMPUTER_MS);
/** Settings and dialogs cover the chat. */
const isChatInView = () =>
  chatDrawer.dataset.open === "true" &&
  !document.documentElement.dataset.panel &&
  !document.querySelector("dialog[open]");
const seenReporter = createSeenReporter({
  showing: () => isAtComputer() && isChatInView() && chatTimeline.isRead(),
  async report(sessionId, throughSequence) {
    if (!identity) return false;
    if (sessionId === identity.sessionId)
      return (await sendCommand("ClientAck", { throughSequence, seen: true })).sent;
    const seen: ConversationSeen = { type: "conversation.seen", sessionId, throughSequence };
    return (await window.overseer.control.send(seen)).sent;
  },
});
const attention = createAttentionReporter({
  isHere: isAtComputer,
  cards: () => (isChatInView() ? waitingCards() : []),
  send: (message) => window.overseer.control.send(message),
});
function checkView() {
  seenReporter.check();
  attention.check();
}
document.addEventListener("overseer-panel-change", checkView);
// `toggle` does not bubble.
document.addEventListener("toggle", checkView, true);
function noteInput() {
  const wasAway = isScreenLocked || Date.now() - lastInputAt >= AT_COMPUTER_MS;
  // A computer that wakes up without a lock screen reports no unlock.
  isScreenLocked = false;
  lastInputAt = Date.now();
  if (wasAway) checkView();
}
/** Asks the computer. That the window has the focus does not say that somebody is there. */
async function readPresence() {
  const { idleSeconds, isLocked, uptimeSeconds } = await window.overseer.screen.presence();
  isScreenLocked = isLocked;
  // The screen may have been locked between older input and the start of the app.
  if (idleSeconds < uptimeSeconds)
    lastInputAt = Math.max(lastInputAt, Date.now() - idleSeconds * 1_000);
  checkView();
}
void readPresence();
window.overseer.screen.onLockChange((isLocked) => {
  if (!isLocked) return noteInput();
  isScreenLocked = true;
  attention.check();
});
for (const eventName of ["pointerdown", "pointermove", "wheel", "keydown"] as const)
  window.addEventListener(eventName, noteInput, { passive: true });
const chatTimeline = mountChatTimeline(timeline, {
  language: () => ownCards.language(),
  objectives,
  // With its cards. One level above the chat's view, so that the chat hears of both in one frame.
  composer: element(".composer"),
  searchButton: element("#search-chat"),
  resolveAssetUrl: assetUrl,
  mediaActions(media) {
    const { hasShareMenu, save, share, read } = window.overseer.media;
    const copy = async (picture: typeof media) => copyImage(await read(picture));
    return [
      { label: "Save", icon: "save", run: save },
      ...(hasShareMenu
        ? [{ label: "Share", icon: "share", run: share } as const]
        : // No system clipboard takes a video.
          media.kind === "video"
          ? []
          : [{ label: "Copy image", icon: "copy", run: copy } as const]),
    ];
  },
  githubPreview: (href) => window.overseer.githubPreview(href),
  readAloud: {
    async request(request) {
      const result = await window.overseer.conversation.readAloud(request);
      if (result.available) return readAloudChunkSchema.parse(result.body);
      throw result.status
        ? readAloudProblem(result.status, ownCards.language())
        : new Error(result.reason);
    },
    // A call that ends still holds the microphone for a moment, and would hear the reading.
    blocked: () =>
      running || microphone ? cardTexts(ownCards.language()).chat.blocked : undefined,
    translators: (sessionId) =>
      translatorsFor(
        settingsCapabilities,
        conversation.personaOf(sessionId) ?? lastIdentity?.persona.id,
      ),
  },
  assistantName: "Kate",
  onPinnedChange: (pinned) => {
    jumpLatestButton.hidden = pinned;
    if (pinned) seenReporter.check();
  },
  onMoved: () => seenReporter.check(),
  onOlder: (all) => void conversation.older(all),
  elsewhere: (sessionId) => conversation.elsewhere(sessionId),
  onSendAgain({ taskId, text }) {
    outbox.sendAgain(taskId, text);
    chatTimeline.jumpToLatest();
    if (!identity) void ensureComposerControl().catch(() => {});
  },
  recording: desktopPhoneInboxApi.recording,
  onRetryBrief: async (callId, sessionId) => {
    await ensureComposerControl();
    const { sent, reason } = await window.overseer.control.send({
      type: "session.call.brief",
      sessionId,
      callId,
    });
    if (!sent) throw new Error(reason);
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
  onSubmitEditableTable: submitEditedTable,
  onLostTable(markdown, because) {
    putBackIntoComposer({ text: markdown, files: [] });
    showError(new Error(because));
  },
  openLink: (url) => {
    void window.overseer.openLink(url);
  },
});

/** Answered once the conversation can be read. */
const firstPage = Promise.withResolvers<ConversationPage>();
const conversation = createConversation({
  timeline: chatTimeline,
  async page(request) {
    const page = await readAnswer(
      window.overseer.conversation.page(request),
      conversationPageSchema,
    );
    firstPage.resolve(page);
    return page;
  },
  async updates(after) {
    const updates = await readAnswer(
      window.overseer.conversation.updates(after),
      conversationUpdatesSchema,
    );
    // It can be the one that kept this computer out.
    if (updates.state === "current" && updates.calls.some(({ call }) => call.endedAt))
      legConnection.wake();
    return updates;
  },
  onNewest(leg, events) {
    const sessionId = identity?.sessionId ?? leg.sessionId;
    workOf = sessionId;
    const before = activeTaskId();
    ownWork.restore(events);
    // Their own events come too late to do this.
    for (const { type, taskId } of events) {
      if (type === "TaskAccepted" && taskId === pendingLookupTaskId)
        pendingLookupTaskId = undefined;
      else if (type === "TaskCompleted" || type === "TaskFailed" || type === "TaskCancelled")
        dropTask(taskId);
    }
    // Of a part that was deleted nothing more may be reported.
    seenReporter.clear();
    updateComposerAvailability();
    if (before !== undefined && before !== activeTaskId()) void legConnection.check();
  },
  onReceived: (sessionId, sequence) => seenReporter.received(sessionId, sequence),
  onMissed: applyToOwnWork,
  onReach(reach) {
    chatReach = reach;
    renderStatus();
  },
});
/** The leg that `ownWork` and the open question are about. */
let workOf: string | undefined;
/** The last event of each leg that came over a connection to it. */
const received = new Map<string, number>();
/**
 * The call that is up, with the analysis swaps within it. Its hang-up has to name it like this,
 * whatever becomes of the connection.
 */
let callTarget: (OwningClientSession & { desktopAttemptId: string }) | undefined;
/** The leg of the call, from when it is connected until it ends. */
let callLeg: Pick<ConversationLeg, "sessionId" | "provider"> | undefined;
const legConnection = createLegConnection({
  async next(signal) {
    if (callLeg) {
      const { sessionId, provider } = callLeg;
      return { sessionId, provider, mode: "resume", afterSequence: received.get(sessionId) ?? 0 };
    }
    // The daemon chooses the leg by these.
    await voiceDefaults.settled();
    const leg = await conversation.next(signal);
    return receiptLeg && receiptLeg.sessionId !== leg.sessionId ? receiptLeg : leg;
  },
  connect: connectControl,
  current: () => identity?.sessionId,
  connection: () => identity,
  named: conversation.named,
  held: () => callLeg?.sessionId,
  isAllowed: () =>
    !otherComputer.isResting && !isConnectionBusy && (!running || (!!callLeg && !identity)),
});
const otherComputer = createOtherComputer({
  storage: localStorage,
  isInUse: document.hasFocus(),
  isHidden: () => document.hidden,
  say: (notice) => conversation.rest(notice),
  read: () => conversation.next(),
  connect: () => legConnection.check(),
});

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
const planChecklist = mountPlanChecklistPanel(element("#plan-checklist-root"), {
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
const settingBody = async (response: ReturnType<typeof window.overseer.settings.ownWriting>) => {
  const result = await response;
  if (!result.available) throw new Error(result.reason);
  return result.body;
};
mountChatPreferences(element("#chat-preferences"), {
  get: () => settingBody(window.overseer.settings.ownWriting()),
  put: (update) => settingBody(window.overseer.settings.updateOwnWriting(update)),
});
mountSettingsWorkspace(settingsPanel, () => running, {
  language: () => ownCards.language(),
  memoryCheck: (body) => settingBody(window.overseer.settings.memoryCheck(body)),
  learnedSkills: () => settingBody(window.overseer.settings.learnedSkills()),
  changeLearnedSkill: (body) => settingBody(window.overseer.settings.changeLearnedSkill(body)),
  openThread: (link) => window.overseer.openLink(link),
});
async function readOperatorCapabilities(search?: string) {
  const result = await window.overseer.settings.capabilities(search, true);
  if (!result.available) throw new Error(result.reason);
  return settingsCapabilitiesSchema.parse(result.body);
}
mountProblemReporter({
  button: element<HTMLButtonElement>("#report-problem"),
  host: element("#problem-report-root"),
  getSessionId: () => lastIdentity?.sessionId,
  getDefaultModel: () => window.overseer.problemReports.defaultModel(),
  getProviders: async (search) => (await readOperatorCapabilities(search)).operator.providers,
  send: (report) => window.overseer.problemReports.send(report),
  openThread: (link) => window.overseer.openLink(link),
  platform: "desktop",
});
const pausedReminders = mountPausedReminders(element("#paused-reminders-root"), {
  language: () => ownCards.language(),
  async resume(reminderId, revision) {
    const result = await window.overseer.reminders.resume(reminderId, revision);
    return result.available
      ? { ok: true }
      : { ok: false, status: result.status, message: result.reason };
  },
  refresh: () => reminderStrip.refresh(),
});
const reminderStrip = mountReminderStrip(element("#reminders-root"), {
  language: () => ownCards.language(),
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
window.overseer.alerts.onOpen((target) => {
  closePanel();
  if ("reminderId" in target) {
    reminderStrip.show(target.reminderId);
    return;
  }
  setChatDrawer(true);
  void openAlert(target).catch(showError);
});
/** A notification leads to what it is about. Nothing is decided by that. */
async function openAlert(target: { itemId: string } | { cardId: string }) {
  if ("itemId" in target) {
    const snapshot = await desktopPhoneInboxApi.getSnapshot().catch(() => undefined);
    const item = snapshot && inboxRowOf(snapshot.items, target.itemId);
    if (item?.kind === "assistant_message" && item.sessionId)
      return showInChat(item.sessionId, item);
    const cardId = item && alertedCard(item);
    if (cardId !== undefined && showWaitingCard(cardId)) return;
    if (item) return phoneInbox.open({ itemId: item.itemId });
  }
  phoneInbox.open(target);
}
/** Goes to where a job belongs in the conversation. */
async function showInChat(sessionId: string, item: PhoneInboxItem) {
  closePanel();
  const cardId = alertedCard(item);
  if (cardId !== undefined && showWaitingCard(cardId)) return;
  setChatDrawer(true);
  const found = await conversation.find({
    sessionId,
    at: Date.parse(item.createdAt),
    sequence: item.job?.eventSequence ?? assistantMessageSequence(item),
  });
  if (found === "gone") throw new Error("This is no longer in your conversation.");
  if (found === "unreachable")
    throw new Error("Could not load that far back. Try again once you are connected.");
}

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

const splitLayout = window.matchMedia("(min-width: 880px)");
const topbar = element<HTMLElement>(".topbar");
const cameraDock = element<HTMLElement>(".camera-dock");
const carryCallLayout = createLayoutCarrier(
  [orbHost, activeName, element<HTMLElement>(".voice-caption"), element(".halo-controls")],
  { reduceMotion: () => window.matchMedia("(prefers-reduced-motion: reduce)").matches },
);
let drawerRequested = false;
let callHeadHeight = 108;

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
  document.documentElement.dataset.shell = splitLayout.matches ? "wide" : "phone";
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
    seenReporter.check();
  } else {
    phoneInbox.close();
  }
  attention.check();
  syncDesktopOrb();
  if (open && focus) requestAnimationFrame(() => taskInput.focus());
}

splitLayout.addEventListener("change", () => {
  setChatDrawer(drawerRequested || chatDrawer.contains(document.activeElement));
});
const callHeadObserver = new ResizeObserver(measureCallHead);
callHeadObserver.observe(voiceStage);
callHeadObserver.observe(cameraDock);
setChatDrawer(true);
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
  const visible = running;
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
  getIdentity: () => (running ? identity : undefined),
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

type ActiveDesktopCallLatency = {
  voiceSessionId: string;
  marks: CallConnectStageTimestamps;
  reported: boolean;
  fallbackTimer?: number;
  audioProbeTimer?: number;
};

let activeCallLatency: ActiveDesktopCallLatency | undefined;
let callLifetime = new AbortController();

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
  if (!tracker || tracker.reported) return;
  tracker.reported = true;
  clearDesktopCallLatencyTimers(tracker);
  const deltas = computeCallConnectLatencyDeltas(tracker.marks);
  const sample: CallConnectLatencySample = {
    sampleId: crypto.randomUUID(),
    voiceSessionId: tracker.voiceSessionId,
    surface: "desktop",
    recordedAt: new Date().toISOString(),
    stageTimestampsMs: { ...tracker.marks },
    ...deltas,
  };
  void window.overseer.reportCallLatency(sample).catch(() => {});
}

function armDesktopCallLatencyMonitor(
  tracker: ActiveDesktopCallLatency | undefined,
  currentPeer: RTCPeerConnection | undefined,
) {
  if (!tracker || tracker.reported || tracker.marks.sessionStartedAtMs === undefined) {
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

const stopLiveVideoForUnload = () => {
  callLifetime.abort();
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
  if (
    commandButton.hidden ||
    taskInput.disabled ||
    taskInput.value ||
    composerAttachments.size ||
    activeTaskId()
  )
    return;
  return JSON.stringify([identity?.sessionId, identity?.connectionEpoch, identity?.contextEpoch]);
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

const dictation = mountDictation({
  input: taskInput,
  send: sendTaskButton,
  language: () => ownCards.language(),
  update: updateComposerAvailability,
  open: () => setChatDrawer(true),
  mobile: false,
  activity: (active) => window.overseer.conversation.dictationActive(active),
  microphone: () => openMicrophone(),
  async upload(audio, seconds) {
    const result = await window.overseer.conversation.transcribeDictation(
      await audio.arrayBuffer(),
      audio.type.split(";")[0]!,
      seconds,
    );
    if (!result.available) throw new Error(result.reason);
    return result.body;
  },
});
window.overseer.conversation.onCloseToTray(dictation.interrupt);

function updateComposerAvailability() {
  const uploading = [...composerAttachments.values()].some((item) => item.state === "uploading");
  const readyCount = [...composerAttachments.values()].filter(
    (item) => item.state === "ready",
  ).length;
  // A message sent while she works waits its turn. A lookup does not.
  const canCompose = !pendingLookupTaskId;
  const btwQuestion = parseBtwCommand(taskInput.value);
  const canBtw = btwQuestion !== null && !isConnectionBusy;
  const { recording, busy } = dictation.update(running || !!microphone);
  const hasText = recording || taskInput.value.trim().length > 0;
  const active = activeTaskId();
  const held = ownWork.waiting();
  renderWaitingMessages([
    ...held,
    ...outbox.waiting().filter(({ taskId }) => !held.some((task) => task.taskId === taskId)),
  ]);
  const thinking =
    !!active && !!identity && !pendingApproval && !pendingQuestion
      ? (conversation.caption(active) ?? "Thinking")
      : undefined;
  presentCaption(active, thinking, running);
  sendTaskButton.hidden = !!active && !canBtw && !(canCompose && hasText);
  // Without a connection it is not known whether the work still goes on.
  cancelButton.disabled = !identity || stopTarget() === undefined;
  commandButton.disabled = !commandScope();
  chooser.current();
  lookPicker.current();
  addAttachmentButton.disabled =
    !canCompose || isConnectionBusy || uploading || readyCount >= MAX_ATTACHMENT_FILES;
  const sendBlock = composerSendBlock(composerAttachments.values());
  sendTaskButton.disabled =
    busy || (!canCompose && !canBtw) || !hasText || (!canBtw && !!sendBlock);
  if (sendBlock) sendTaskButton.title = sendBlock;
  else sendTaskButton.removeAttribute("title");
  reportDesktopIdleState();
}

const FILE_NEEDS_OWNER: ReadonlySet<PickedFile["state"]> = new Set(["failed", "missing"]);
const FILE_STATES = {
  uploading: "Uploading",
  ready: "Ready",
  failed: "Failed",
  missing: "Missing",
} as const;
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
    state.textContent = item.percent === undefined ? FILE_STATES[item.state] : item.percent + "%";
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
  if ([...composerAttachments.values()].some(({ state }) => FILE_NEEDS_OWNER.has(state))) {
    const hint = document.createElement("p");
    hint.className = "attachment-hint";
    const reasons = [...composerAttachments.values()].flatMap(({ state, filename, error }) =>
      state === "failed" && error ? [`${filename}: ${error}.`] : [],
    );
    hint.textContent = [...reasons, sendBlock].join(" ");
    attachmentList.append(hint);
  }
  renderedAttachmentIds = new Set(composerAttachments.keys());
  attachmentList.hidden = composerAttachments.size === 0;
  saveDraft();
  updateComposerAvailability();
}

async function removeAttachment(item: PickedFile) {
  const attachment = attachmentHere(item);
  if (attachment) {
    const result = await window.overseer.attachments.remove(attachment.id);
    if (!result.available) throw new Error(result.reason);
  }
  composerAttachments.delete(item.uploadId);
  renderAttachments();
}

/** Another leg goes on, so nothing of the one before may stay on the screen as if it still ran. */
function leaveLeg(next: string) {
  workOf = next;
  ownWork.clear();
  showPrompt(undefined);
  bubbleProjection.clear();
  clearWorkStatus();
}

/** Takes away the cards that wait for an answer. The daemon sends them again. */
function dropCards() {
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
  objectives.disconnected();
  ownerCards.disconnected();
  attention.disconnected();
}

function closePanel() {
  delete document.documentElement.dataset.panel;
  document.dispatchEvent(new CustomEvent("overseer-panel-change"));
}

type OpenPrompt = Extract<EventEnvelope, { type: "TaskQuestion" | "TaskApprovalRequired" }>;
/** Shows what waits for the owner's answer, or takes it away. */
function showPrompt(event: OpenPrompt | undefined) {
  const taskId = event?.taskId;
  const own =
    event?.type === "TaskQuestion"
      ? { cardId: event.payload.questionId, kind: "question" as const, card: event.payload }
      : event && {
          cardId: event.payload.approvalId,
          kind: "approval" as const,
          card: event.payload,
        };
  // The daemon sends its own approvals as cards.
  if (own?.kind === "approval" && isDaemonApprovalId(own.cardId)) return;
  const shownId = pendingQuestion?.questionId ?? pendingApproval?.approvalId;
  // An answer that was begun stays.
  if (own?.cardId === shownId && (pendingQuestion ?? pendingApproval)?.taskId === taskId) return;
  pendingQuestion =
    taskId && event?.type === "TaskQuestion" ? { ...event.payload, taskId } : undefined;
  pendingApproval =
    taskId && event?.type === "TaskApprovalRequired"
      ? { approvalId: event.payload.approvalId, taskId }
      : undefined;
  if (own) {
    ownerCards.own(own);
    setChatDrawer(true);
  }
  if (pendingApproval && event) {
    const { approvalNeeded, buttons } = cardTexts(ownCards.language());
    approvalHeading.textContent = approvalNeeded;
    approveButton.textContent = buttons.approve;
    denyButton.textContent = buttons.deny;
    approvalPrompt.textContent = event.payload.prompt;
  }
  approval.dataset.visible = String(!!pendingApproval);
  renderQuestion();
}

function renderQuestion() {
  questionFields.replaceChildren();
  questionSubmit.disabled = questionSubmitting;
  ownPrompt.show(pendingQuestion?.questionId ?? pendingApproval?.approvalId, true);
  if (!pendingQuestion) {
    questionForm.dataset.visible = "false";
    return;
  }
  const texts = cardTexts(ownCards.language());
  questionSubmit.textContent = texts.sendAnswer;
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
      input.placeholder = question.options.length ? texts.otherAnswer : texts.yourAnswer;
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

/** Ends the connection on purpose. */
async function dropConnection() {
  connecting?.reject(new Error("The connection was ended."));
  await window.overseer.control.disconnect();
  identity = undefined;
  isCaughtUp = false;
  dropCards();
  conversation.lost();
  syncCamera();
  updateComposerAvailability();
}

/** Where a command went that got no answer. Only that leg can say what became of it. */
let receiptLeg: ConversationLeg | undefined;
const { deliver, deliverOnce, deliverMessage } = createCommandDelivery({
  send: (message) => window.overseer.control.send(message),
  unanswered(epoch) {
    // A later connection is not to blame, and a call keeps its own.
    if (identity?.connectionEpoch !== epoch || running) return;
    void dropConnection();
    void legConnection.check();
  },
  async reconnect({ sessionId, provider }) {
    const afterSequence = received.get(sessionId) ?? 0;
    receiptLeg = { sessionId, provider, mode: "resume", afterSequence };
    try {
      await dropConnection();
      return await ensureControl();
    } finally {
      receiptLeg = undefined;
    }
  },
});

/** Why it is not known what became of an answer that is never sent again. */
function unclearApproval(approvalId: string, reason?: string) {
  const [, subject, action] = DAEMON_LOOKUPS.find(([prefix]) => approvalId.startsWith(prefix)) ?? [
    "",
    "Tool approval",
    "tool",
  ];
  const texts = cardTexts(ownCards.language());
  return new Error(
    reason === `${subject} has no committed receipt` ||
      reason === `${subject} is stale or unavailable`
      ? texts.notRecorded
      : texts.unverified[action],
  );
}
function unclearDraft(reason?: string) {
  const { notRecorded, unverified } = cardTexts(ownCards.language()).draft;
  return new Error(reason === "Draft has no committed receipt" ? notRecorded : unverified);
}

function sendCommand(
  type: Parameters<typeof createDesktopCommand>[1],
  payload: Parameters<typeof createDesktopCommand>[2],
  taskId?: string,
) {
  const from = identity?.sessionId;
  return queueCommand(async (): Promise<SendResult> => {
    if (!identity) throw new Error(cardTexts(ownCards.language()).notConnected);
    // An answer is for the leg that asked.
    if (identity.sessionId !== from) throw new Error("The connection changed");
    const command = createDesktopCommand(identity, type, payload, taskId);
    if (command.type === "ClientAck") return window.overseer.control.send(command);
    if (command.type === "ApprovalRespond" && isDaemonApprovalId(command.payload.approvalId)) {
      const { approvalId } = command.payload;
      return deliverOnce(command, (reason) => unclearApproval(approvalId, reason));
    }
    if (command.type === "DraftRespond" || command.type === "DraftEdit")
      return deliverOnce(command, unclearDraft);
    return deliver(command);
  });
}

function queueCommand<T>(send: () => Promise<T>) {
  const operation = controlCommandTask.then(send);
  controlCommandTask = operation.catch(() => {});
  return operation;
}

/** A lookup cannot wait for a request that runs or for a message that is not there yet. */
const canLookUp = () => !activeTaskId() && outbox.isEmpty();
async function delegateLookup(lookup: string, submit: (taskId: string) => Promise<unknown>) {
  await ensureComposerControl();
  if (!canLookUp()) throw new Error("Wait until the current work is done, then try again.");
  const taskId = crypto.randomUUID();
  pendingLookupTaskId = taskId;
  updateComposerAvailability();
  chatTimeline.jumpToLatest();
  try {
    await submit(taskId);
    if (taskInput.value.trim() === lookup) setDraft("");
  } catch (error) {
    if (pendingLookupTaskId === taskId) pendingLookupTaskId = undefined;
    throw error;
  } finally {
    updateComposerAvailability();
  }
}

/** This task ended, so nothing of it waits for the owner any more. */
function dropTask(taskId: string | undefined) {
  if (!taskId) return;
  if (pendingLookupTaskId === taskId) pendingLookupTaskId = undefined;
  actionApprovalCard.clearPending(taskId);
  draftCard.clearPending(taskId);
  reminderPauseCard.clearPending(taskId);
  reminderCreateCard.clearPending(taskId);
  reminderMoveCard.clearPending(taskId);
}
function clearTaskState(taskId: string | undefined) {
  if (!taskId) return;
  dropTask(taskId);
  takeBackPrompt(taskId);
  updateComposerAvailability();
  void legConnection.check();
}
/** The question or approval of this task needs no answer any more. */
function takeBackPrompt(taskId: string | undefined) {
  if (taskId && (pendingApproval ?? pendingQuestion)?.taskId === taskId) showPrompt(undefined);
}

/** What an event changes about the work of this computer, however it came. */
function applyToOwnWork(event: EventEnvelope) {
  ownWork.apply(event);
  switch (event.type) {
    case "TaskAccepted":
      if (event.taskId === pendingLookupTaskId) pendingLookupTaskId = undefined;
      // Of a request that begins anew, nothing from before waits any more.
      takeBackPrompt(event.taskId);
      break;
    case "TaskCompleted":
    case "TaskFailed":
    case "TaskCancelled":
      clearTaskState(event.taskId);
      break;
  }
  updateComposerAvailability();
}

function handleControlEvent(event: EventEnvelope, replay = false) {
  if (visiting || event.sessionId !== (identity ?? connecting)?.sessionId) return;
  if (event.type === "SessionOwnerChanged" && commandDialog.open) chooser.cancel();
  if (event.type === "SessionOwnerChanged" && lookDialog.open) lookPicker.cancel();
  const isNew = event.sequence > (received.get(event.sessionId) ?? 0);
  if (isNew) received.set(event.sessionId, event.sequence);
  void sendCommand("ClientAck", { throughSequence: event.sequence }).catch(() => {});
  if (conversation.event(event)) {
    for (const row of bubbleProjection.rows(event)) {
      const caption = bubbleCaption(row);
      if (caption) void bubbleClient.setText(caption).catch(reportBubblePresentationError);
    }
    applyToOwnWork(event);
  }
  switch (event.type) {
    case "UserTurnFinal":
      if (replay) break;
      lastInputAt = Date.now();
      checkView();
      break;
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
      if (!replay && event.payload.swap && event.payload.swapGeneration !== undefined) {
        analysisSwapQueue.schedule(event.payload.swap, event.payload.swapGeneration);
      } else if (!nextActive && !event.payload.swap) {
        drainPendingDesktopOutcomeCommentary();
      }
      break;
    }
    case "TaskQuestion":
    case "TaskApprovalRequired":
      // The connection says itself what still waits from before it.
      if (!replay && isNew) showPrompt(event);
      break;
    case "TaskDisplay":
      if (!replay && event.payload.assets.length) setChatDrawer(true);
      break;
  }
}

function receiveActionApproval(message: ActionApprovalControlMessage) {
  if (!identity) {
    // A card can arrive before the renderer has its session identity.
    stagedActionApproval = message;
    reportDesktopIdleState();
    return;
  }
  const { sessionId, connectionEpoch, approval: card } = message;
  if (identity?.sessionId !== sessionId || identity.connectionEpoch !== connectionEpoch) return;
  const own = card && { cardId: card.approvalId, kind: "action" as const, card };
  showOwnCard(actionApprovalCard, card, own);
}

function receiveDraftCard(message: DraftCardControlMessage) {
  if (!identity) {
    stagedDraftCard = message;
    reportDesktopIdleState();
    return;
  }
  const { sessionId, connectionEpoch, draft } = message;
  if (identity.sessionId !== sessionId || identity.connectionEpoch !== connectionEpoch) return;
  const own = draft && { cardId: draft.draftId, kind: "draft" as const, card: draft };
  showOwnCard(draftCard, draft, own);
}

function receiveReminderCreate(message: ReminderCreateControlMessage) {
  if (!identity) {
    stagedReminderCreate = message;
    reportDesktopIdleState();
    return;
  }
  const { sessionId, connectionEpoch, create } = message;
  if (identity.sessionId !== sessionId || identity.connectionEpoch !== connectionEpoch) return;
  const own = create && {
    cardId: create.approvalId,
    kind: "reminder.create" as const,
    card: create,
  };
  showOwnCard(reminderCreateCard, create, own);
}

function receiveReminderMove(message: ReminderMoveControlMessage) {
  if (!identity) {
    stagedReminderMove = message;
    reportDesktopIdleState();
    return;
  }
  const { sessionId, connectionEpoch, move } = message;
  if (identity.sessionId !== sessionId || identity.connectionEpoch !== connectionEpoch) return;
  showOwnCard(reminderMoveCard, move, null);
}

function receiveReminderPause(message: ReminderPauseControlMessage) {
  if (!identity) {
    stagedReminderPause = message;
    reportDesktopIdleState();
    return;
  }
  const { sessionId, connectionEpoch, pause } = message;
  if (identity.sessionId !== sessionId || identity.connectionEpoch !== connectionEpoch) return;
  showOwnCard(reminderPauseCard, pause, null);
}

window.overseer.control.onMessage((raw) => {
  try {
    const message = JSON.parse(raw) as Record<string, unknown>;
    if (message.type === "phone_inbox.changed") {
      void phoneInbox.refresh();
      return;
    }
    if (btwClient.handleMessage(message) || approvalFiles.handleMessage(message)) return;
    if (!visiting && ownerCards.handleMessage(message)) return;
    if (message.type === "session") {
      const connected = owningClientSessionSchema.parse(message);
      if (connecting?.sessionId !== connected.sessionId) return;
      identity = connected;
      if (visiting) return connecting.resolve(connected);
      lastIdentity = connected;
      objectives.connected();
      ownCards.connected(connected);
      ownerCards.connected(connected.sessionId, connected.cardLanguage);
      attention.connected();
      void conversation
        .connected(connected.sessionId)
        .then(() => {
          if (identity !== connected) return;
          isCaughtUp = true;
          void outbox.flush();
        })
        .catch(() => {});
      void outbox.flush();
      void phoneInbox.refresh();
      setActiveAssistantName(identity.persona.displayName, identity.persona.id);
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
      clearWorkStatus();
      updateComposerAvailability();
      void readWorkStatus().catch(showError);
      connecting.resolve(connected);
      // The label said that the call has no connection. Without its voice it says that instead.
      if (callTarget && activity !== "idle") setActivity(activity);
    } else if (visiting && message.type !== "error" && message.type !== "command") {
      // Only Reset is done there. Nothing of it belongs on the screen.
      return;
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
    else if (message.type === "standing_instructions.changed") {
      document.dispatchEvent(new Event("overseer-standing-instructions-changed"));
    } else if (message.type === "PluginsChanged") {
      const parsed = pluginsChangedControlMessageSchema.parse(message);
      document.dispatchEvent(new CustomEvent("overseer-plugins-changed", { detail: parsed }));
    } else if (message.type === "waiting_tasks") {
      ownWork.hold(waitingTasksControlMessageSchema.parse(message).tasks);
      updateComposerAvailability();
    } else if (message.type === "session.call") {
      const parsed = sessionCallControlMessageSchema.parse(message);
      if (parsed.sessionId === identity?.sessionId) conversation.call(parsed);
    } else if (typeof message.type === "string" && message.type.startsWith("conversation.")) {
      conversation.message(conversationControlMessageSchema.parse(message));
    } else if (message.type === "session.plan") {
      const parsed = sessionPlanControlMessageSchema.parse(message);
      planChecklist.updatePlan(parsed.sessionId, parsed.plan);
    } else if (message.type === "CallCostUpdated") {
      const parsed = callCostUpdatedControlMessageSchema.parse(message);
      document.dispatchEvent(new CustomEvent("overseer-usage-updated", { detail: parsed }));
      if (
        parsed.voiceSessionId === identity?.sessionId &&
        callTarget &&
        parsed.rollup.logicalCallId === callTarget.desktopAttemptId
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
      if (parsed.reason === OPENAI_OUT_OF_CREDITS) return endForCredits();
      const endedEvent = {
        type: "overseer.voice_call.ended",
        ...(parsed.reason ? { reason: parsed.reason } : {}),
      };
      void queueSessionStop(callGeneration, endedEvent);
    } else if (message.type === "event") {
      const pending = message.pendingPrompt as OpenPrompt | null | undefined;
      handleControlEvent(message.event as EventEnvelope, message.replay === true);
      if (pending !== undefined && !visiting) showPrompt(pending ?? undefined);
      // Another question had the only place for one until now.
      const next = message.openQuestion as OpenPrompt | undefined;
      if (next && !visiting && !(pendingApproval ?? pendingQuestion)) showPrompt(next);
    } else if (message.type === "error") {
      const error = message.error as { code?: string; message?: string } | undefined;
      if (error?.code === CONTROL_CALL_ELSEWHERE.code) return refuseForCall();
      const messageText = error?.message ?? "Control request failed";
      lateOutcomeClient.rejectAll(new Error(messageText));
      deliveryController.rejectPending(new Error(messageText));
      if (!identity)
        // The ledger was busy, so the next try can work.
        return connecting?.reject(
          error?.code === "unavailable" ? new Error(messageText) : new Refused(messageText),
        );
      entry("error", messageText);
    }
  } catch {
    entry("error", "Received an invalid control message");
  }
});

window.overseer.control.onStatus((raw) => {
  const { code } = JSON.parse(raw) as { code?: number };
  connecting?.reject(new Error("The connection was lost."));
  if (commandDialog.open) chooser.cancel();
  if (lookDialog.open) lookPicker.cancel();
  void camera.stop("connection-changed");
  activeSwapGeneration = 0;
  liveVideoStats.stop();
  void liveVideo.stopScreenShare("call-ended");
  dropCards();
  deliveryController.rejectPending(
    new Error("Control disconnected before result recovery completed"),
  );
  btwClient.rejectPending("Control disconnected before side question answered");
  // One that waits goes out over the next connection.
  if (!waitingBtw) btwDrawer.dismiss();
  analysisCompanion.clear({ resetConnection: true });
  void refreshServiceStatus();
  identity = undefined;
  isCaughtUp = false;
  if (!visiting) conversation.lost();
  if (code === CONTROL_TAKEN_OVER.code) {
    otherComputer.tookOver();
    if (running) {
      // The daemon takes no hang-up from here any more, and nobody may stay on an open microphone.
      callTarget = undefined;
      void queueSessionStop();
    }
  }
  if (!running) {
    pendingLookupTaskId = undefined;
    analysisMode.setCallRunning(false);
    syncDesktopOrb(false);
    void bubbleClient.setAnalysisMode(false).catch(() => {});
    chatTimeline.stopAwaitingBriefs();
  } else if (activity !== "idle") setVoiceStatus("Reconnecting…");
  updateComposerAvailability();
  void legConnection.check();
});

const percent = (ratio: number) => `${Math.round(ratio * 100)}%`;

function handleRealtime(raw: string) {
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return;
  }
  if ((event.type === "error" || event.type === "session.closed") && isOutOfCredits(event.error))
    return endForCredits();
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
    const text = liveErrorText(event);
    if (text) entry("error", text);
  }
}

function interruptSpeech() {
  if (!eventChannel || eventChannel.channel.readyState !== "open" || activity === "standby") return;
  eventChannel.send(
    liveAppendEvent(
      "instructions",
      liveInterruptInstruction(personaSummaryLanguage(identity?.persona)),
    ),
  );
  setActivity("listening");
}

/** The daemon answered, and does not want this connection. */
class Refused extends Error {}
class KeptOut extends Refused {}
/** Another computer is in a call. The app tries again by itself, now and then and once it ends. */
function refuseForCall() {
  otherComputer.keptOut();
  const refusal = new KeptOut(IS_IN_CALL);
  connectProblem = refusal;
  connecting?.reject(refusal);
  stopWaitingForControl?.();
}
const CONNECT_MS = 8_000;
const REACH_MS = 10_000;
/** So long a call tries to connect to the part that the daemon names. */
const CALL_LEG_MS = 15_000;
const OUT_OF_REACH = "Overseer is out of reach right now. Try again in a moment.";
/** The connection that is being made, until the daemon says that it is ready. */
let connecting:
  | {
      sessionId: string;
      resolve(session: OwningClientSession): void;
      reject(error: Error): void;
    }
  | undefined;
let connectProblem: unknown;

let connectTask: Promise<void> = Promise.resolve();
/** Connects to this leg, once an earlier try is over. */
function connectControl(leg: ConversationLeg): Promise<void> {
  connectTask = connectTask.catch(() => {}).then(() => connectOnce(leg));
  return connectTask;
}
async function connectOnce({ sessionId, provider, mode, afterSequence }: ConversationLeg) {
  identity = undefined;
  if (!visiting && workOf !== sessionId) leaveLeg(sessionId);
  syncCamera();
  dropCards();
  const { promise: ready, resolve, reject } = Promise.withResolvers<OwningClientSession>();
  const timer = setTimeout(() => reject(new Error("Overseer did not answer.")), CONNECT_MS);
  connecting = { sessionId, resolve, reject };
  try {
    const request = window.overseer.control.connect({
      mode,
      sessionId,
      provider,
      clientId: desktopClientId,
      afterSequence,
      ...(visiting ? { visit: true } : {}),
    });
    await Promise.all([
      ready,
      request.then((result) => {
        if (!result.available) throw new Error(result.reason);
      }),
    ]);
    connectProblem = undefined;
    otherComputer.connected();
  } catch (error) {
    connectProblem = error;
    await dropConnection();
    throw error;
  } finally {
    clearTimeout(timer);
    connecting = undefined;
  }
  updateComposerAvailability();
  seenReporter.check();
}

let stopWaitingForControl: (() => void) | undefined;
/** The owner uses this computer now and waits for this, but not for long. */
async function inReach<T>(work: () => Promise<T>): Promise<T | undefined> {
  otherComputer.used();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    stopWaitingForControl = () => resolve(undefined);
    timer = setTimeout(stopWaitingForControl, REACH_MS);
  });
  try {
    return await Promise.race([work(), late]);
  } finally {
    clearTimeout(timer);
    stopWaitingForControl = undefined;
  }
}
const outOfReach = () =>
  connectProblem instanceof Refused ? connectProblem : new Error(OUT_OF_REACH);
/** Connects if there is no connection, and says why when that takes too long. */
async function ensureControl(): Promise<OwningClientSession> {
  if (!identity) await inReach(() => legConnection.check());
  if (!identity) throw outOfReach();
  return identity;
}
/**
 * The connection for something new that does not go through the outbox. Like a message, that belongs
 * to the part that the daemon names now, but it does not wait for the messages before it.
 */
async function askForControl(): Promise<OwningClientSession> {
  await lifecycleTask;
  const isCertain = await inReach(() => legConnection.check());
  if (isCertain && identity) return identity;
  // A call that begins ends the wait, and nobody knows its part yet.
  if (running && !callLeg) throw new Error("A call is starting. Try again in a moment.");
  throw outOfReach();
}

const isOver = (call: number) => !running || call !== callGeneration;
/** The connection for this call, in the leg that the daemon names now. */
async function connectForCall(call: number) {
  otherComputer.used();
  const connected = await legConnection.call(CALL_LEG_MS, async (leg) => {
    // One that began before the call.
    await connectTask.catch(() => {});
    if (isOver(call)) throw new Error("The call was ended.");
    if (identity?.sessionId !== leg.sessionId)
      await connectControl(leg).catch((error: unknown) => {
        throw error instanceof Refused ? error : new Error(OUT_OF_REACH, { cause: error });
      });
    if (isOver(call) || !identity) throw new Error(OUT_OF_REACH);
    return { leg, session: identity };
  });
  if (isOver(call)) throw new Error("The call was ended.");
  // Until now the daemon could name another leg.
  callLeg = connected.leg;
  return connected.session;
}

/** For what the owner does besides a call, which goes first when it begins or ends. */
async function ensureComposerControl() {
  if (identity && !visiting) return identity;
  await lifecycleTask;
  return ensureControl();
}

/** Another leg, connected only to reset it or to ask about a message. */
let visiting: string | undefined;
/**
 * Does the work with the connection, which ends afterwards. The chat goes on by itself, in whatever
 * leg is next.
 */
function whileAway<T>(work: () => Promise<T>): Promise<T> {
  const operation = lifecycleTask.then(async () => {
    // The last change ended the connection a moment ago, and nothing connects during a visit.
    await ensureControl();
    isConnectionBusy = true;
    startButton.disabled = true;
    updateComposerAvailability();
    try {
      return await legConnection.visit(async () => {
        try {
          return await work();
        } finally {
          await dropConnection();
          visiting = undefined;
        }
      });
    } finally {
      isConnectionBusy = false;
      startButton.disabled = false;
      updateComposerAvailability();
      void legConnection.check();
    }
  });
  lifecycleTask = operation.then(
    () => {},
    () => {},
  );
  return operation;
}
/** Connects to this leg, of which nothing shows. */
function visit(
  { sessionId, provider }: Pick<ConversationLeg, "sessionId" | "provider">,
  afterSequence = 0,
) {
  visiting = sessionId;
  conversation.lost();
  return connectControl({ sessionId, provider, mode: "resume", afterSequence });
}

/** Sends Reset or a deletion. */
const changeHistory = (change: HistoryChange) =>
  whileAway(async () => {
    if (change.action === "reset" && change.item.sessionId !== identity?.sessionId)
      await visit(change.item, change.item.lastSequence).catch((error: unknown) => {
        if (!(error instanceof Refused) || error instanceof KeptOut) throw error;
        throw new Error("This part belongs to another device. Reset it there.", { cause: error });
      });
    return sendHistoryChange(change);
  });

async function sendHistoryChange(change: HistoryChange) {
  if (!identity) throw new Error("The connection was lost. Nothing was changed.");
  const command =
    change.action === "reset"
      ? createDesktopCommand(identity, "SessionReset", {
          expectedThreadGeneration: change.item.threadGeneration,
          expectedContextEpoch: change.item.contextEpoch,
        })
      : change.scope.kind === "all"
        ? createDesktopCommand(identity, "HistoryDeleteAll", {
            confirmationToken: change.confirmationToken,
          })
        : createDesktopCommand(identity, "HistoryDeleteSession", {
            targetSessionId: change.scope.sessionId,
            confirmationToken: change.confirmationToken,
          });
  const { sent, uncertain, reason, outcome } = await window.overseer.control.send(command);
  if (uncertain)
    throw new Error("The connection was lost, so it is not certain whether that worked.");
  if (!sent) throw new Error(reason ?? "That did not work. Nothing was changed.");
  return outcome;
}

mountHistoryPanel(
  {
    page: (request) => readHistory(window.overseer.history.page(request)),
    status: () => readHistory(window.overseer.history.status()),
    preview: (scope) => readHistory(window.overseer.history.preview(desktopClientId, scope)),
    retry: (deletionOperationId) =>
      readHistory(window.overseer.history.retry(desktopClientId, deletionOperationId)),
    change: changeHistory,
    deletesAllDevices: true,
    blocked: () => (running ? "End the call first." : undefined),
  },
  "devices-panel",
);
async function readHistory(read: ReturnType<typeof window.overseer.history.status>) {
  const result = await read;
  if (!result.available) throw new Error(result.reason);
  return result.body;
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
    syntheticMicrophone = createSyntheticMicrophone();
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

function watchDesktopSpeech(source: AudioNode, sink: AudioNode, sessionId: string) {
  const call = callGeneration;
  const workletUrl =
    location.protocol === "http:"
      ? "/src/desktop-speech-worklet.ts"
      : "./dist/desktop-speech-worklet.js";
  desktopSpeech = monitorDesktopSpeech(source, sink, workletUrl, {
    identity: () =>
      running && call === callGeneration && identity?.sessionId === sessionId
        ? identity
        : undefined,
    report: (message) => window.overseer.control.send(message),
    async send(edge) {
      if (!window.overseer.isDaemonHere()) return { sent: false };
      // Scripted runs compare these times with the recording and the Mac's own actions.
      const trace = (step: string) =>
        syntheticMicrophone?.record({ type: `overseer.desktop-speech.${edge.phase}.${step}` });
      trace("heard");
      const result = await window.overseer.control.send(edge);
      trace(result.sent ? "sent" : "refused");
      return result;
    },
  });
  desktopSpeech.ready.catch(() => {
    if (window.overseer.isDaemonHere())
      entry("error", "Overseer can't pause its work here when you start talking");
  });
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
  analysisMode.dropPendingEntry();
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
) {
  const currentChannel = currentEvents.channel;
  let trackBound = false;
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
    if (!running || !identity || !microphone || !audioContext) return;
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
      watchDesktopSpeech(microphoneSource, mutedMonitor, sessionId);
    },
  };
}

async function startMedia(
  dcid: OwningClientSession["openaiDataChannelId"],
  { nativeAccess, capture }: ReturnType<typeof prepareOpenAiMicrophone>,
  tapAtMs: number,
) {
  if (!identity) throw new Error("Not connected right now. Try again in a moment.");
  const current = identity;
  const currentSessionId = current.sessionId;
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
  const outgoing = await untilCallEnds(capture, signal);
  signal.throwIfAborted();
  const latency: ActiveDesktopCallLatency = {
    voiceSessionId: currentSessionId,
    marks: { tapAtMs },
    reported: false,
  };
  activeCallLatency = latency;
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
  latency.marks.offerReadyAtMs = performance.now();
  // The daemon can commit before IPC returns (or loses) the answer. Own the
  // attempt before starting the POST.
  // Even HTTP 400 can leave a retryable provider hangup in the daemon.
  // Attempt-scoped DELETE cannot close a conflicting call.
  callTarget = { ...current, desktopAttemptId };
  const call = await window.overseer.createCall(currentPeer.localDescription?.sdp ?? "", dcid, {
    desktopAttemptId,
    supportsAnalysisSwap: true,
  });
  if (!call.available) throw new Error(call.reason);
  signal.throwIfAborted();
  await currentPeer.setRemoteDescription({
    type: "answer",
    sdp: call.answerSdp,
  });
  latency.marks.answerAppliedAtMs = performance.now();
  await liveVideo.bindPeer(currentPeer, preparedVideo);
  analyserFrame = requestAnimationFrame(updateOrbAudio);
}

async function stopSession() {
  isConnectionBusy = true;
  try {
    await endCall();
  } finally {
    isConnectionBusy = false;
    void legConnection.check();
    void outbox.flush();
  }
}

async function endCall() {
  let endCallError: Error | undefined;
  let bubbleExitError = bubbleRestoreFailure;
  bubbleRestoreFailure = undefined;
  running = false;
  callLeg = undefined;
  callLifetime.abort();
  clearDesktopCallLatencyTimers(activeCallLatency);
  activeCallLatency = undefined;
  analysisSwapQueue.reset();
  activeSwapGeneration = 0;
  swappingOutgoingEvents = undefined;
  pendingDesktopOutcomeCommentary.length = 0;
  analysisMode.dropPendingEntry();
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
  microphone?.getTracks().forEach((track) => track.stop());
  disposeRemoteAudio(remoteAudio, remoteAudioSource, outputAnalyser, remoteAudioNodes);
  await audioContext?.close();
  peer = undefined;
  eventChannel = undefined;
  microphone = undefined;
  updateComposerAvailability();
  remoteAudio = undefined;
  remoteAudioSource = undefined;
  remoteAudioGateGain = undefined;
  remoteAudioNodes = [];
  playbackIsAudible = undefined;
  audioContext = undefined;
  micAnalyser = undefined;
  outputAnalyser = undefined;
  const receipt = finishCostReceipt;
  finishCostReceipt = undefined;
  let response: unknown;
  let hungUp = false;
  if (callTarget) {
    const target = callTarget;
    callTarget = undefined;
    const result = await window.overseer.endCall(target);
    hungUp = result.available;
    response = result.available ? result.body : undefined;
    if (!result.available) endCallError = new Error(result.reason);
  }
  receipt?.(response);
  await dropConnection();
  isConnectionBusy = false;
  interruptButton.disabled = true;
  setActivity("idle");
  // The brief is written after the call, and arrives on the next connection.
  const briefDue = hungUp && chatTimeline.awaitingCall();
  chatTimeline.endLiveCalls({ briefDue });
  if (briefDue && !otherComputer.isResting)
    void ensureControl().catch(() => {
      if (!identity) chatTimeline.stopAwaitingBriefs();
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

function endForCredits() {
  if (!running || callLifetime.signal.aborted) return;
  entry("error", voiceTroubleText("credit", personaSummaryLanguage(identity?.persona)));
  void queueSessionStop();
}

function queueSessionStop(call = callGeneration, endedEvent?: Record<string, unknown>) {
  // Interrupt capture now; serialized teardown can otherwise sit behind activation.
  if (running && call === callGeneration) {
    callLifetime.abort();
    analysisMode.dropPendingEntry();
  }
  lifecycleTask = lifecycleTask
    .then(async () => {
      if (!running || call !== callGeneration) return;
      await stopSession();
      if (endedEvent) syntheticMicrophone?.record(endedEvent);
    })
    .catch(showError);
  return lifecycleTask;
}

/** Entering Analysis replaces the first peer, whose open channel releases the opening audio. */
function allowAnalysisOnceConnected(signal: AbortSignal) {
  const channel = eventChannel?.channel;
  const allow = () => {
    if (!signal.aborted) analysisMode.setCallRunning(true);
  };
  if (channel?.readyState === "open") allow();
  else channel?.addEventListener("open", allow, { once: true });
}

async function startSession() {
  if (running) return;
  dismissCallReceipt();
  const tapAtMs = performance.now();
  running = true;
  chatTimeline.stopReading();
  callLifetime = new AbortController();
  callGeneration += 1;
  renderUpdateButton();
  updateComposerAvailability();
  showCallControls(true);
  setVoiceStatus("Connecting…");
  desktopOrbPhase = "starting";
  activity = "thinking";
  desktopOrbStandbyPaused = false;
  syncDesktopOrb();
  try {
    const capture = prepareOpenAiMicrophone(callLifetime.signal);
    void capture.capture.catch(() => {});
    syncCamera();
    const currentIdentity = await untilCallEnds(
      connectForCall(callGeneration),
      callLifetime.signal,
    );
    callLifetime.signal.throwIfAborted();
    await startMedia(currentIdentity.openaiDataChannelId, capture, tapAtMs);
    callLifetime.signal.throwIfAborted();
    allowAnalysisOnceConnected(callLifetime.signal);
    callMeter.start();
    const attemptId = callTarget?.desktopAttemptId;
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

const launchPersona = lastPersona();
setActiveAssistantName(launchPersona.name, launchPersona.id);

interruptButton.addEventListener("click", interruptSpeech);
async function cancelTask(taskId: string) {
  try {
    if (outbox.has(taskId)) {
      if (!(await outbox.cancel(taskId))) throw new Error("This message is on its way already.");
      sendingFiles.delete(taskId);
      return;
    }
    await ensureComposerControl();
    if (activeTaskId() === taskId || ownWork.waiting().some((task) => task.taskId === taskId))
      await sendCommand("TaskCancel", { reason: "Cancelled from desktop" }, taskId);
  } catch (error) {
    showError(error);
    throw error;
  }
}
cancelButton.addEventListener("click", () => {
  const taskId = stopTarget();
  if (taskId) cancelTask(taskId).catch(() => {});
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

let lookOwner: OwningClientSession | undefined;
let renderedLookWindows: readonly MacEligibleWindow[] | undefined;

function lookScope() {
  if (
    !lookOwner ||
    identity !== lookOwner ||
    taskInput.value.trim() !== "/look" ||
    composerAttachments.size > 0 ||
    activeTaskId() !== undefined
  )
    return undefined;
  return JSON.stringify([lookOwner.sessionId, lookOwner.connectionEpoch, lookOwner.contextEpoch]);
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
      ? "One window selected. Confirm to share one image with the Brain model."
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

/** The connection has brought everything that the chat was missing. */
let isCaughtUp = false;
const OTHER_LEG =
  "This table is from an earlier part of your conversation, so it cannot be changed any more. Say what should be different instead.";
const lost = () => new Interrupted("The connection was lost. Try again in a moment.");
/** All files that were picked in this window, by their ID, with their last upload. */
const pickedFiles = new Map<string, PickedFile>();
/** A message has only the names of its files and, as their type, the IDs of the picked ones. */
const messageFile = ({ uploadId, filename }: PickedFile) =>
  new File([], filename, { type: uploadId });
const pickedFile = ({ name, type }: File): PickedFile =>
  pickedFiles.get(type) ?? { uploadId: type, filename: name, state: "ready" };
const missingFile = (filename: string): PickedFile => ({
  uploadId: crypto.randomUUID(),
  filename,
  state: "missing",
});
/** An upload is good only for the connection that it was made over. */
const attachmentHere = ({ attachment, sessionId, connectionEpoch }: PickedFile) =>
  sessionId === identity?.sessionId && connectionEpoch === identity?.connectionEpoch
    ? attachment
    : undefined;
/** A file that was missing is not missed any more once one with its name is there. */
function addToComposer(file: PickedFile) {
  if (file.state !== "missing" && !composerAttachments.has(file.uploadId)) {
    const missed = Array.from(composerAttachments.values()).find(
      ({ state, filename }) => state === "missing" && filename === file.filename,
    );
    if (missed) composerAttachments.delete(missed.uploadId);
  }
  composerAttachments.set(file.uploadId, file);
}

/** What the cards of tables that are on their way wait for. */
const sentTables = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
/** Returns whether a card shows what became of it. */
function settleTable(taskId: string, error?: unknown) {
  const card = sentTables.get(taskId);
  sentTables.delete(taskId);
  if (error === undefined) card?.resolve();
  else card?.reject(error);
  return card !== undefined;
}

const ASK_AGAIN_MS = 60_000;
let askElsewhereFrom = 0;
/** A call keeps the connection, and what failed is not tried again and again. */
const canAskElsewhere = () => !running && Date.now() >= askElsewhereFrom;
const deliverHere = (command: MessageCommand, begin: () => void) =>
  queueCommand(async () => {
    if (identity?.sessionId !== command.sessionId) throw lost();
    // In its turn, after the commands before it.
    await deliverMessage(command, identity.connectionEpoch, begin);
  });
/**
 * Whether a message arrived, only the leg knows that it was sent to. This has to be settled before
 * the message, or a later one, goes to another leg.
 */
async function askElsewhere(command: MessageCommand) {
  let isThere = false;
  try {
    await whileAway(async () => {
      await visit(command);
      isThere = true;
      await deliverHere(command, () => {});
    });
  } catch (error) {
    if (isThere && !(error instanceof Interrupted)) throw error;
    if (error instanceof Refused && !(error instanceof KeptOut))
      throw new Error(
        "This may have arrived in a part of your conversation that is gone. Have a look before you send it again.",
        { cause: error },
      );
    askElsewhereFrom = Date.now() + ASK_AGAIN_MS;
    setTimeout(() => void outbox.flush(), ASK_AGAIN_MS);
    throw new Interrupted("Overseer is out of reach right now.", { cause: error });
  }
}
const outbox = createOutbox({
  store: unsentForEach(deviceUnsentStore()),
  // One that was on its way before can be in the chat already, once that has everything.
  canSend: ({ command }) =>
    !!identity &&
    !isConnectionBusy &&
    (!command || (isCaughtUp && (command.sessionId === identity.sessionId || canAskElsewhere()))),
  hasArrived: ({ taskId }) => conversation.hasRequest(taskId),
  leg: legConnection,
  prepare: prepareMessage,
  deliver: deliverHere,
  askElsewhere,
  keep: keepDraft,
  warn: (text) => showError(new Error(text)),
  onChange() {
    updateComposerAvailability();
    chatTimeline.sendingAgain(outbox.repeating());
  },
  onSettled(message, error) {
    sendingFiles.delete(message.taskId);
    if (settleTable(message.taskId, error) || error === undefined) return;
    // The failure that it repeats still offers it, with the files that only the daemon has.
    if (!message.repeats) putBackIntoComposer(message);
    showError(error);
  },
});

let overseer: string | undefined;
const draftKey = (key: string) => `${key}.${overseer}`;
/** What is typed but not sent stays, also when the app is closed. Each Overseer has its own. */
const draft = createDraft({
  storage: {
    getItem: (key) => localStorage.getItem(draftKey(key)),
    setItem: (key, text) => localStorage.setItem(draftKey(key), text),
    removeItem: (key) => localStorage.removeItem(draftKey(key)),
  },
  key: "overseer.desktop.unsent",
  text: () => taskInput.value,
  files: () => Array.from(composerAttachments.values(), ({ filename }) => filename),
  // The main process has them until the app is closed, also when this window opens again.
  filesAreReferences: true,
});
let isDraftKept = true;
function keepDraft(unstored: Unstored) {
  isDraftKept = draft.save(unstored);
  return isDraftKept;
}
const saveDraft = () => void keepDraft(outbox.unstored());
/** Where an earlier version kept only the text, without the Overseer that it was for. */
const EARLIER_DRAFT_KEY = "overseer.desktop.draft";
/** Brings back what was typed or sent before the app was closed, and did not arrive. */
async function restoreUnsent() {
  const address = await window.overseer.service.address();
  // The address in the settings cannot be used. The app starts anew with another one.
  if (!address) return;
  const overseers = createKnownOverseers(localStorage);
  const recognised = firstPage.promise.then((page) => overseers.recognise(address, page));
  overseer = overseers.at(address) ?? (await recognised);
  void conversation.restore(overseer);
  const left = draft.open(overseer);
  void dictation.restore(overseer);
  const earlier = localStorage.getItem(EARLIER_DRAFT_KEY);
  setComposerText([earlier, left.text, taskInput.value].filter(Boolean).join("\n\n"));
  const missing = left.lostFiles.map(missingFile);
  missing.forEach(addToComposer);
  const restored = outbox.restore(overseer, left);
  holdFiles(left.messages);
  if (isDraftKept) localStorage.removeItem(EARLIER_DRAFT_KEY);
  renderAttachments();
  const stored = await restored;
  holdFiles(stored);
  if (!draft.dropSent(stored)) return;
  setComposerText("");
  for (const { uploadId } of missing) composerAttachments.delete(uploadId);
  renderAttachments();
}
/** An update of the app would lose them, so it waits for these messages. */
function holdFiles(messages: readonly UnsentMessage[]) {
  for (const { taskId, files } of messages)
    if (files.length && outbox.has(taskId)) sendingFiles.add(taskId);
}
function setComposerText(text: string) {
  taskInput.value = text;
  resizeTaskInput();
}
function setDraft(text: string) {
  setComposerText(text);
  saveDraft();
}
/** The owner can have begun another message meanwhile. Both stay. */
function putBackIntoComposer({
  text,
  files,
  lostFiles = [],
}: Omit<UnsentMessage, "taskId" | "commandId">) {
  setComposerText([text, taskInput.value.trim()].filter(Boolean).join("\n\n"));
  for (const file of files) addToComposer(pickedFile(file));
  lostFiles.map(missingFile).forEach(addToComposer);
  renderAttachments();
}

/** The files were uploaded when they were picked, and are again if the connection is another one. */
async function uploadFiles(files: readonly File[], route: Route) {
  const attachmentIds: string[] = [];
  const problems: string[] = [];
  for (const file of files) {
    let picked = pickedFile(file);
    if (!attachmentHere(picked)) {
      route.check();
      picked = { ...(await window.overseer.attachments.upload(file.type)), filename: file.name };
      pickedFiles.set(file.type, picked);
    }
    const { state, error } = picked;
    const attachment = attachmentHere(picked);
    if (attachment) attachmentIds.push(attachment.id);
    else if (state === "missing") problems.push(`${file.name} is not there any more.`);
    else if (state === "failed") problems.push(`${file.name}: ${error}.`);
    else throw lost();
  }
  if (problems.length) throw new Error(["This was not sent.", ...problems].join(" "));
  return attachmentIds;
}
async function prepareMessage(
  { taskId, commandId, text, files, sessionId, repeats }: UnsentMessage,
  route: Route,
) {
  if (sessionId !== undefined && sessionId !== route.sessionId) throw new Error(OTHER_LEG);
  const owner = identity!;
  const attachmentIds = await uploadFiles(files, route);
  const payload = { instruction: text, attachmentIds, ...(repeats && { repeats }) };
  return createDesktopCommand(owner, "TaskSteer", payload, taskId, commandId) as MessageCommand;
}

function submitMessage(text: string) {
  const files = Array.from(composerAttachments.values(), messageFile);
  const ids = draft.take(text);
  if (files.length) sendingFiles.add(ids.taskId);
  setComposerText("");
  composerAttachments.clear();
  outbox.add(text, files, { ids });
  renderAttachments();
  chatTimeline.jumpToLatest();
  if (!identity) void ensureComposerControl().catch(() => {});
}
async function submitEditedTable(markdown: string, sessionId?: string) {
  setChatDrawer(true);
  const owner = await ensureComposerControl();
  if (sessionId !== owner.sessionId) throw new Error(OTHER_LEG);
  const { taskId } = outbox.add(markdown, [], { sessionId });
  const card = Promise.withResolvers<void>();
  sentTables.set(taskId, card);
  await card.promise;
}

async function submitLookup(
  lookup: NonNullable<ReturnType<typeof lookupCommand>>,
  instruction: string,
) {
  if (!canLookUp()) throw new Error(`Send ${lookup} again once she is done. It cannot wait.`);

  const owner = await askForControl();
  if (
    taskInput.value.trim() !== instruction ||
    composerAttachments.size ||
    activeTaskId() ||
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

    return delegateLookup(lookup, (taskId) =>
      queueCommand(async () => {
        const current =
          identity === owner && !composerAttachments.size && taskInput.value.trim() === "/look"
            ? identity
            : undefined;
        const command = select(target, current, taskId);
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

  return delegateLookup(lookup, (taskId) =>
    queueCommand(async () => {
      const current =
        !composerAttachments.size && taskInput.value.trim() === lookup ? identity : undefined;
      const command = select(prefix, current, taskId);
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

taskForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (dictation.submit()) return;
  setChatDrawer(true);
  ownerCards.settle();
  const instruction = taskInput.value.trim();
  const btwQuestion = parseBtwCommand(instruction);
  if (btwQuestion !== null) {
    // Pressing Enter twice asks it once.
    if (waitingBtw?.question !== btwQuestion) btwDrawer.ask(btwQuestion);
    return;
  }
  if (!instruction || composerSendBlock(composerAttachments.values())) return;
  try {
    const lookup = lookupCommand(
      instruction,
      instruction === "/look" ? window.overseer.windows.canLook() : window.overseer.isDaemonHere(),
      composerAttachments.size > 0,
    );
    if (lookup) void submitLookup(lookup, instruction).catch(showError);
    else submitMessage(instruction);
  } catch (error) {
    showError(error);
  }
});

taskInput.addEventListener("input", () => {
  saveDraft();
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
document.addEventListener("keydown", (event) => {
  // On a Mac, Ctrl+F moves the cursor.
  const [command, other] = navigator.platform.startsWith("Mac")
    ? [event.metaKey, event.ctrlKey]
    : [event.ctrlKey, event.metaKey];
  if (event.key !== "f" || !command || other || event.altKey || event.shiftKey) return;
  if (!element("#search-chat").checkVisibility({ visibilityProperty: true })) return;
  if (document.querySelector("dialog:modal")) return;
  event.preventDefault();
  chatTimeline.search();
});

addAttachmentButton.addEventListener("click", async () => {
  setChatDrawer(true);
  try {
    await ensureComposerControl();
  } catch (error) {
    showError(error);
    return;
  }
  const ready = [...composerAttachments.values()].filter(({ state }) => state === "ready");
  void window.overseer.attachments
    .pick({
      existingCount: ready.length,
    })
    .then((result) => {
      if (!result.available) throw new Error(result.reason);
    })
    .catch(showError);
});

window.overseer.attachments.onUpdate((file) => {
  pickedFiles.set(file.uploadId, file);
  addToComposer(file);
  renderAttachments();
});

async function answerApproval(decision: "approve" | "deny") {
  if (!pendingApproval) return;
  const { approvalId, taskId } = pendingApproval;
  await sendCommand("ApprovalRespond", { approvalId, decision }, taskId);
  if (pendingApproval?.approvalId === approvalId) showPrompt(undefined);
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
    throw new Error(cardTexts(ownCards.language()).composer.all);
  }
  await respondToQuestion(pending, answers);
}

async function respondToQuestion(pending: PendingQuestion, answers: string[][]) {
  if (questionSubmitting) throw new Error(cardTexts(ownCards.language()).onItsWay);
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
      renderQuestion();
    }
  } finally {
    questionSubmitting = false;
    // What they entered stays if it was not taken.
    questionSubmit.disabled = false;
    reportDesktopIdleState();
  }
}

questionForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void answerQuestion().catch(showError);
});

cameraEnabledInput.addEventListener("change", () => {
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

setActivity("idle");
attachmentList.hidden = true;
updateComposerAvailability();
void refreshServiceStatus();
reportDesktopIdleState(true);
window.setInterval(() => {
  void refreshServiceStatus();
  reportDesktopIdleState();
}, 2_000);

void restoreUnsent().catch(showError);
if (otherComputer.isResting) {
  void conversation.open();
  conversation.rest(HAS_CONVERSATION);
} else void legConnection.check();
