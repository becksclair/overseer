import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import {
  actionApprovalControlMessageSchema,
  analysisCompanionControlMessageSchema,
  analysisReadoutControlMessageSchema,
  analysisSelectResultControlMessageSchema,
  callCostUpdatedControlMessageSchema,
  draftCardControlMessageSchema,
  isDaemonApprovalId,
  SpokenFarewell,
  createOwningClientDeliveryController,
  defaultSettingsRecordSchema,
  dbToLinearGain,
  deletionPreviewResponseSchema,
  owningClientSessionSchema,
  parseEventEnvelope,
  pluginsChangedControlMessageSchema,
  resolveVoiceOptionOutputGainDb,
  sessionCatalogItemSchema,
  sessionCatalogPageSchema,
  sessionCatalogStatusSchema,
  sessionDeletionStatusSchema,
  sessionPlanControlMessageSchema,
  sessionPlanMutationResultSchema,
  sessionPlanSuccessResultSchema,
  operatorModelChoiceSchema,
  sessionModelSchema,
  operatorReasoningChoice,
  problemReportResultSchema,
  settingsCapabilitiesSchema,
  withOperatorOption,
  voiceCallEndedControlMessageSchema,
  clearVoiceNativeState,
  consumeVoiceNativeConfirmation,
  emptyVoiceNativeState,
  markVoiceNativePlaybackEnded,
  markVoiceNativeSpeechEpoch,
  receiveVoiceNativePending,
  voiceNativeCommand,
  voiceNativeDraftSchema,
  type CallConnectLatencySample,
  type CallConnectSurface,
  type DefaultSettingsRecord,
  type DeletionPreviewResponse,
  type EventEnvelope,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_FILES,
  MAX_ATTACHMENT_TOTAL_BYTES,
  type OwningClientSession,
  type SessionModelUpdate,
  type PhoneInboxSnapshot,
  type ProblemReportRequest,
  type SessionCatalogItem,
  type SessionCatalogPage,
  type SessionCatalogStatus,
  type SessionDeletionStatus,
  type SettingsCapabilities,
  type VoiceSettings,
} from "@overseer/protocol";
import {
  createAndroidCommand,
  AndroidCommandReceipts,
  clearSessionCursor,
  geminiDeliveryReadRequest,
  PendingCleanup,
  writeSessionCursor,
  type AndroidControlIdentity,
} from "./control.ts";
import {
  appendSessionCatalogPage,
  beginSessionCatalogLoadMore,
  beginSessionCatalogLookup,
  beginSessionCatalogRefresh,
  clearSessionCatalogLoadMore,
  createSessionCatalogRequestFence,
  globalDeleteAllDecision,
  libraryRowText,
  resumeCandidate,
  loadMoreVisible,
  resetSessionCatalog,
  SESSION_CATALOG_PAGE_LIMIT,
  sessionCatalogLoadMoreIsCurrent,
  sessionCatalogLookupIsCurrent,
  sessionCatalogRefreshIsCurrent,
  selectedSessionNeedsLookup,
  setSelectedSessionRecord,
  type AndroidSessionCatalogState,
} from "./session-catalog.ts";
import {
  AcceptanceTaskEventProjection,
  type AcceptanceTaskEvent,
} from "./acceptance-task-events.ts";
import { showQuarantinedHistory, mountChatPreferences, mountChatTimeline } from "@overseer/ui/chat";
import { brainDefaultsNote, mountBrainModel } from "@overseer/ui/operator-picker";
import { mountChatDrawer } from "./chat-drawer.ts";
import { mountComposerAttachments } from "./composer-attachments.ts";
import {
  createCaptionPresenter,
  createChatProjection,
  createHeldTasks,
  mountWorkStatus,
} from "@overseer/ui/chat-events";
import "@fontsource-variable/dm-sans";
import "./style.css";
import "./ambient-app.css";
import "./analysis-mode-ui.css";
import "@overseer/ui/glass.css";
import {
  type ClientDelivery,
  type ClientDeliveryControlClientMessage,
  type PhoneLineSettings,
  type PhoneLineSettingsUpdate,
  type Provider,
} from "@overseer/protocol";
import {
  androidPrivatePersonasForPicker,
  renderAndroidPhoneLineSettings,
} from "./phone-line-settings.ts";
import { PhoneLineController } from "./phone-line-controller.ts";
import { contextSnapshotToGeminiTurns } from "@overseer/provider-gemini";
import { AndroidVoiceLifecycle } from "./voice-lifecycle.ts";
import {
  coordinateStartupAssistantLaunch,
  coordinateWarmAssistantResume,
  waitForDocumentVisible,
  type AssistantLaunchConsumption,
} from "./assistant-launch.ts";
import { resumeThroughBridge } from "./reminder-resume.ts";
import { watchServiceHealth } from "./service-health.ts";
import { AndroidThreadConnection, type AndroidThread } from "./thread-connection.ts";
import { createCallAudioControls } from "./call-audio.ts";
import { createLiveCameraControls } from "./live-camera.ts";
import { createMobileLiveVideoStatsPublisher } from "./live-video-stats.ts";
import { mountCallOutputPicker } from "./call-output-picker.tsx";
import { AndroidGeminiHost } from "./gemini-host.ts";
import {
  liveInterruptInstruction,
  LiveSpeakingState,
  liveAppendEvent,
} from "@overseer/provider-openai";
import {
  AssistantScreenShare,
  type AssistantScreenStatus,
  type ScreenControl,
} from "./assistant-screen.ts";
import { createMobilePrewarmController, finalMobileHangup } from "./instant-connect-lifecycle.ts";
import {
  AndroidOpenAiMedia,
  createSafeNativeInstantConnectHooks,
  type NativeMediaStats,
} from "./native-openai-media.ts";
import { decodePcm16, pcm16Base64 } from "./gemini-media.ts";
import {
  callCostReceipt,
  createBtwControlClient,
  isPointInsideOrb,
  mountActionApprovalCard,
  mountAnalysisCompanion,
  mountBtwDrawer,
  mountDraftCard,
  mountPhoneCallPanel,
  mountPhoneInbox,
  mountPlanChecklistPanel,
  mountProblemReporter,
  mountPausedReminders,
  mountReminderStrip,
  parseBtwCommand,
  readVoiceOrbBands,
  type PlanChecklistPanelApi,
  type VoiceOrbActivity,
} from "@overseer/ui";
import { createAndroidVoiceOrb } from "./voice-orb.ts";
import { createAndroidPhoneCallLiveClient } from "./phone-call-live-client.ts";
import { createAndroidPhoneInboxClient } from "./phone-inbox-client.ts";
import {
  capturePhoneInboxBackgroundSession,
  createAndroidPhoneInboxHost,
  isVerifiedPhoneInboxBackgroundResume,
  type AndroidPhoneInboxBackgroundSession,
  type AndroidPhoneInboxDeactivateOptions,
  type AndroidPhoneInboxHost,
  type AndroidPhoneInboxNotificationTarget,
} from "./phone-inbox-host.ts";
import { createAnalysisModeController } from "@overseer/ui/analysis-mode-ui";
import { createAnalysisModeAudioGate } from "@overseer/ui/analysis-mode-audio-gate";
import { playAnalysisTransitionTone } from "@overseer/ui/analysis-mode-sound";
import { createAnalysisModeSwapQueue } from "@overseer/ui/analysis-mode-swap";
import { createAnalysisModeControl } from "./analysis-mode-control.ts";
import { enhanceNativeSelects } from "@overseer/ui/select-enhancer";
import "@overseer/ui/voice-orb.css";

type EnrollmentStatus = {
  enrolled: boolean;
  deviceId?: string;
  displayName?: string;
  origin?: string;
  appVersion?: string;
};
type CallLocationPreferences = { enabled: boolean; permission: "precise" | "approximate" | "off" };
type CallMotionPreferences = { enabled: boolean; permission: "allowed" | "off" };
type NativeBridge = {
  musicPlaybackAccess(options: { settings?: boolean }): Promise<{ enabled: boolean }>;
  defaultAssistantAccess(options: {
    settings?: boolean;
  }): Promise<{ available: boolean; enabled: boolean }>;
  consumeAssistantLaunch(options?: { expectedId?: number }): Promise<AssistantLaunchConsumption>;
  syncPhoneInboxNotifications(options: {
    snapshot: PhoneInboxSnapshot;
  }): Promise<{ synced: boolean }>;
  clearPhoneInboxNotifications(): Promise<void>;
  consumePhoneInboxAction(): Promise<{ target: AndroidPhoneInboxNotificationTarget | null }>;
  callLocation(options: {
    enabled?: boolean;
    offer?: boolean;
    settings?: boolean;
  }): Promise<CallLocationPreferences>;
  callCalendar(options: {
    enabled?: boolean;
    settings?: boolean;
  }): Promise<{ enabled: boolean; permission: "allowed" | "off" }>;
  callMotion(options: {
    enabled?: boolean;
    offer?: boolean;
    settings?: boolean;
  }): Promise<CallMotionPreferences>;
  checkPermissions(): Promise<{ microphone: string }>;
  requestPermissions(options: { permissions: ["microphone"] }): Promise<{ microphone: string }>;
  scanEnrollment(): Promise<EnrollmentStatus>;
  status(): Promise<EnrollmentStatus>;
  firstScreenReady(): Promise<void>;
  revoke(): Promise<{ revoked: boolean }>;
  getSessionCatalogPage(options: { limit: number; cursor?: string }): Promise<SessionCatalogPage>;
  getSessionCatalogStatus(): Promise<SessionCatalogStatus>;
  getSessionMessages(options: { sessionId: string; beforeSequence?: number }): Promise<unknown>;
  getSessionCatalogItem(options: { sessionId: string }): Promise<SessionCatalogItem>;
  previewHistoryDeletion(options: {
    scope: { kind: "session"; sessionId: string } | { kind: "all" };
  }): Promise<DeletionPreviewResponse>;
  retryHistoryDeletion(options: { deletionOperationId: string }): Promise<SessionDeletionStatus>;
  getSettingsCapabilities(options?: {
    search?: string;
    includeFavorites?: boolean;
    includeBrain?: boolean;
  }): Promise<SettingsCapabilities>;
  getProblemReportDefaultModel(): Promise<unknown>;
  getReminders(): Promise<unknown>;
  ackReminderItem(options: { itemId: string }): Promise<unknown>;
  resumeReminder(options: { reminderId: string; revision: number }): Promise<unknown>;
  sendProblemReport(report: ProblemReportRequest): Promise<unknown>;
  getOperatorModel(options: { sessionId: string }): Promise<unknown>;
  setOperatorModel(options: { sessionId: string } & SessionModelUpdate): Promise<unknown>;
  getSessionPlan(options: { sessionId: string }): Promise<unknown>;
  replaceSessionPlan(options: { sessionId: string } & Record<string, unknown>): Promise<unknown>;
  patchSessionPlanItem(
    options: { sessionId: string; itemId: string } & Record<string, unknown>,
  ): Promise<unknown>;
  getDefaultSettings(): Promise<DefaultSettingsRecord>;
  patchDefaultSettings(options: {
    expectedRevision: number;
    settings: VoiceSettings;
  }): Promise<DefaultSettingsRecord>;
  getPhoneLineSettings(): Promise<PhoneLineSettings>;
  putPhoneLineSettings(options: PhoneLineSettingsUpdate): Promise<PhoneLineSettings>;
  connectControl(options: {
    mode: "start" | "resume";
    sessionId: string;
    afterSequence: number;
    provider: Provider;
    voiceCallId?: string;
    captureId?: string;
  }): Promise<{ state: string }>;
  uploadChatAttachment(options: {
    sessionId: string;
    connectionEpoch: number;
    filename: string;
    base64: string;
  }): Promise<{ attachment: { id: string } }>;
  saveChatAsset(options: {
    sessionId: string;
    assetId: string;
    filename: string;
    mime?: string;
  }): Promise<void>;
  sendScreenControl(options: ScreenControl): Promise<{ sent: boolean }>;
  sendControl(options: { message: string }): Promise<{ sent: boolean }>;
  disconnectControl(options?: { afterVoice: boolean }): Promise<{ closed: boolean }>;
  createOpenAiCall(options: {
    sessionId: string;
    connectionEpoch: number;
    sdp: string;
    dcid?: OwningClientSession["openaiDataChannelId"];
    voiceCallId?: string;
    supportsAnalysisSwap?: boolean;
    analysisSwap?: "enter" | "exit";
    swapGeneration?: number;
  }): Promise<{ answerSdp: string }>;
  warmOpenAiConnection?(options: {
    sessionId: string;
    sdp: string;
    dcid?: OwningClientSession["openaiDataChannelId"];
    surface: CallConnectSurface;
    voiceCallId?: string;
    audioOnly?: boolean;
    videoEnabled?: boolean;
  }): Promise<{
    ticketId: string;
    answerSdp: string;
    expiresAtMs: number;
    surface?: CallConnectSurface;
    dcid?: number;
  }>;
  activateOpenAiConnection?(options: {
    sessionId: string;
    connectionEpoch: number;
    ticketId: string;
    providerSessionId: string;
    surface: CallConnectSurface;
    voiceCallId?: string;
    audioOnly?: boolean;
    videoEnabled?: boolean;
    supportsAnalysisSwap?: boolean;
  }): Promise<
    | {
        ok: true;
        providerSessionId: string;
        connectMode: "instant_connect";
        ticketAgeMs: number;
        refreshedCount: number;
      }
    | {
        ok: false;
        connectMode: "instant_connect_fallback";
        fallbackReason: string;
        ticketId?: string;
      }
  >;
  revokeOpenAiConnection?(options: { ticketId: string }): Promise<unknown>;
  reportCallLatency?(sample: CallConnectLatencySample): Promise<unknown>;
  getAudioDiagnostics(): Promise<{
    mode: number;
    microphoneMuted: boolean;
    activeRecordings: Array<{
      sessionId: number;
      clientAudioSource: number;
      audioSource: number;
      clientSilenced: boolean;
      device?: { id: number; type: number; name: string };
      format: { sampleRate: number; channelMask: number; encoding: number };
      effects: string[];
    }>;
  }>;
  getUsage(options: { sessionId: string; callId: string }): Promise<unknown>;
  endOpenAiCall(options: {
    sessionId: string;
    connectionEpoch: number;
    voiceCallId?: string;
    reason?: "media-recovery";
  }): Promise<{ closed: boolean }>;
  createGeminiEphemeralToken(options: {
    sessionId: string;
    connectionEpoch: number;
  }): Promise<{ token: string; model: string; expiresAt: string }>;
  speakGeminiAcceptanceFixture(options: {
    fixture: "turn-one" | "turn-two";
  }): Promise<{ spoken: boolean }>;
  addListener(
    eventName: "controlMessage",
    listener: (event: { message: string }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "controlStatus",
    listener: (event: {
      state: string;
      code?: number;
      terminal?: boolean;
      sessionId?: string;
      provider?: Provider;
      afterSequence?: number;
    }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "foregroundLost" | "foregroundReady",
    listener: (event: {
      resuming?: boolean;
      assistantLaunch?: boolean;
      assistantLaunchId?: number;
    }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(eventName: "phoneInboxAction", listener: () => void): Promise<PluginListenerHandle>;
};

const isIPad = Capacitor.getPlatform() === "ios";
const Native = registerPlugin<NativeBridge>("SecureCredential");
const Screen = registerPlugin<{
  status(): Promise<AssistantScreenStatus>;
  setEnabled(options: { enabled: boolean }): Promise<void>;
  requestAccess(): Promise<void>;
  clear(options: { captureId: string }): Promise<void>;
  addListener(event: "changed", listener: () => void): Promise<PluginListenerHandle>;
}>("AssistantScreen");
const initialEnrollment = Capacitor.isNativePlatform() ? Native.status() : undefined;
const phoneLineController =
  Capacitor.getPlatform() === "android"
    ? new PhoneLineController({ onError: () => undefined })
    : undefined;
let latestPhoneLineSettings: PhoneLineSettings | undefined;
async function refreshPhoneLineRoleAndSync(): Promise<void> {
  if (!enrolled || !phoneLineController) return;
  try {
    const settings =
      latestPhoneLineSettings ?? (await Native.getPhoneLineSettings().catch(() => undefined));
    if (settings) latestPhoneLineSettings = settings;
    await phoneLineController.refreshRoleAndSync(settings);
  } catch {
    // Phone-line sync is best-effort and never blocks regular Android app startup.
  }
}
const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const enrollment = $("#enrollment");
const voice = $("#voice");
const sessionsPanel = $("#sessions-panel");
const conversationPanel = $("#conversation-panel");
const settingsPanel = $("#settings-panel");
const sessionsRoot = $("#sessions");
const sessionLifecycleStatus = $("#session-lifecycle-status");
const deleteAllSessionsButton = $("#delete-all-sessions") as HTMLButtonElement;
const loadMoreSessionsButton = $("#load-more-sessions") as HTMLButtonElement;
const revokeButton = $("#revoke") as HTMLButtonElement;
const conversation = $("#conversation");
const connection = $("#connection");
const analysisModeBanner = $("#analysis-mode-banner");
const analysisModeToggle = $("#analysis-mode-toggle") as HTMLButtonElement;
const analysisModeInspect = $("#analysis-mode-inspect") as HTMLButtonElement;
const analysisModeExit = $("#analysis-mode-exit") as HTMLButtonElement;
const analysisModeForget = $("#analysis-mode-forget") as HTMLButtonElement;
const analysisModeLive = $("#analysis-mode-live");
const analysisCompanionRoot = $("#analysis-companion-root");
const activity = $("#activity");
const workStatus = mountWorkStatus($("#work-status"));
const voiceToggle = $("#voice-toggle") as HTMLButtonElement;
const voiceToggleLabel = voiceToggle.querySelector<HTMLElement>(".voice-toggle__label")!;
const threadVoiceToggle = $("#thread-voice-toggle") as HTMLButtonElement;
const chatDrawer = $("#conversation-panel");
const chatDrawerToggle = $("#chat-drawer-toggle") as HTMLButtonElement;
const chatThreadFeed = $(".thread-feed");
const voiceOrb = createAndroidVoiceOrb($("#android-orb-host"), syncGeminiMeter);
const interruptButton = $("#interrupt") as HTMLButtonElement;
const cancelButton = $("#cancel") as HTMLButtonElement;
const taskForm = $("#task-form") as HTMLFormElement;
const taskInput = $("#task") as HTMLTextAreaElement;
const sendTaskButton = taskForm.querySelector<HTMLButtonElement>('button[type="submit"]')!;

const pickAttachments = $<HTMLButtonElement>("#pick-attachments");
const composerAttachments = mountComposerAttachments(taskForm, $("#app"), addSelectedFiles);
const selectedFiles = new Set<File>();
const pickedFiles = $("#picked-files");
const approval = $("#approval");
const approvalPrompt = $("#approval-prompt");
const voiceNativeDraft = $("#voice-native-draft");
const voiceNativeDraftQuestion = $("#voice-native-draft-question");
const question = $("#question");
const questionPrompt = $("#question-prompt");
const questionForm = $("#question-form") as HTMLFormElement;
const result = $("#result");
const providerChoice = $("#provider-choice");
const newProvider = $("#new-provider") as HTMLSelectElement;
enhanceNativeSelects(document);

let catalog: SessionCatalogItem[] = [];
let catalogStatus: SessionCatalogStatus | undefined;
let catalogNextCursor: string | null = null;
let catalogHasMore = false;
let catalogLoadingMore = false;
let selectedCatalogRecord: SessionCatalogItem | undefined;
let catalogRequestFence = createSessionCatalogRequestFence();
const thread = new AndroidThreadConnection();
const btwClient = createBtwControlClient({
  send: async (message) => {
    const { sent } = await Native.sendControl({ message: JSON.stringify(message) });
    return { sent };
  },
  sessionId: () => thread.identity?.sessionId,
});
const btwDrawer = mountBtwDrawer($("#btw-drawer-root"), {
  ask: (text) => btwClient.ask(text),
  cancel: () => btwClient.cancel(),
});
const phoneCallLiveClient = createAndroidPhoneCallLiveClient({
  send: async (message) => {
    const { sent } = await Native.sendControl({ message: JSON.stringify(message) });
    return { sent };
  },
  ...(phoneLineController
    ? {
        localTakeOver: async (input) => {
          const outcome = await phoneLineController.takeOverCall(
            input?.reason ? { reason: input.reason } : {},
          );
          return {
            ok: outcome.ok,
            takenOver: outcome.ok,
            ...(input?.sessionId ? { sessionId: input.sessionId } : {}),
            ...(outcome.error ? { reason: outcome.error } : {}),
          };
        },
      }
    : {}),
});
const phoneCallPanel = mountPhoneCallPanel($("#phone-call-panel-root"), phoneCallLiveClient);
let phoneCallLivePollBusy = false;
window.setInterval(() => {
  if (phoneCallLivePollBusy || !enrolled || suspended || document.hidden || !thread.identity)
    return;
  phoneCallLivePollBusy = true;
  void phoneCallPanel.refresh().finally(() => {
    phoneCallLivePollBusy = false;
  });
}, 2_000);
let androidDeviceId: string | undefined;
let stagedGeminiSnapshot:
  | {
      delivery: ClientDelivery;
      history: ReturnType<typeof contextSnapshotToGeminiTurns>;
    }
  | undefined;
let lastGeminiContextDelivery: ClientDelivery | undefined;
let pendingGeminiSessionIdentity: OwningClientSession | undefined;
let selectedSessionId: string | undefined =
  localStorage.getItem("overseer:android:selected-session") ?? undefined;
let lifecycleBusy = false;
let suspended = false;
let enrolled = false;
let appReady = false;
let foregroundEpoch = new AbortController();
let serviceOrigin: string | undefined;
let serviceOnline: boolean | undefined;
let stopHealthPolling: (() => void) | undefined;
let sessionConnectionLabel: string | undefined;

const unlockPhoneButton = $<HTMLButtonElement>("#unlock-phone-call");
let approvePhoneCall: (() => Promise<void>) | undefined;
unlockPhoneButton.addEventListener("click", () => {
  const approve = approvePhoneCall;
  if (
    approve &&
    document.visibilityState === "visible" &&
    confirm(
      "Are you speaking to Overseer on the current incoming call? Only approve your own call. This gives the caller access to private information and owner tools.",
    )
  )
    void approve().catch(showError);
});
let phoneInboxHost: AndroidPhoneInboxHost | undefined;
let phoneInboxBackgroundSession: AndroidPhoneInboxBackgroundSession | undefined;
function deactivatePhoneInbox(reason?: string, options?: AndroidPhoneInboxDeactivateOptions): void {
  phoneInboxHost?.deactivate(reason, options);
  if (options?.clearNotifications !== false) phoneInboxBackgroundSession = undefined;
}
const phoneInboxClient = createAndroidPhoneInboxClient({
  onUnlockOffer: (approve) => {
    approvePhoneCall = approve;
    unlockPhoneButton.hidden = !approve;
  },
  send: async (message) => {
    const { sent } = await Native.sendControl({ message: JSON.stringify(message) });
    return { sent };
  },
  onRejected: () => {
    deactivatePhoneInbox("Phone inbox authorization lost.");
  },
});
function phoneInboxEligible(): boolean {
  if (isIPad || !enrolled || suspended || !thread.ready || !thread.identity) return false;
  if (thread.identity.owner !== "android" || !androidDeviceId) return false;
  return thread.identity.recipientId === `android:${androidDeviceId}`;
}
const phoneInboxNotifications =
  Capacitor.getPlatform() === "android"
    ? {
        sync: async (snapshot: PhoneInboxSnapshot) => {
          await Native.syncPhoneInboxNotifications({ snapshot });
        },
        clear: async () => {
          await Native.clearPhoneInboxNotifications();
        },
      }
    : undefined;
phoneInboxHost = createAndroidPhoneInboxHost({
  root: $("#phone-inbox-root"),
  client: phoneInboxClient,
  mount: (root, api) =>
    mountPhoneInbox(root, api, {
      isOpen: () => chatDrawer.dataset.open === "true",
      open: () => chatDrawerController.open(),
      input: taskInput,
      hasAttachments: () => selectedFiles.size > 0,
    }),
  checkEligibility: phoneInboxEligible,
  ...(phoneInboxNotifications ? { notifications: phoneInboxNotifications } : {}),
});

let phoneInboxActionBusy = false;
async function consumePendingPhoneInboxAction(): Promise<void> {
  if (
    phoneInboxActionBusy ||
    isIPad ||
    Capacitor.getPlatform() !== "android" ||
    !enrolled ||
    suspended ||
    !thread.ready ||
    !thread.identity ||
    !phoneInboxHost?.isMounted()
  )
    return;
  phoneInboxActionBusy = true;
  try {
    const { target } = await Native.consumePhoneInboxAction();
    if (target && (await phoneInboxHost.openNotificationTarget(target)))
      chatDrawerController.open();
  } catch {
  } finally {
    phoneInboxActionBusy = false;
  }
}

function renderConnectionBadge() {
  connection.hidden = !enrolled;
  connection.textContent =
    sessionConnectionLabel ??
    (serviceOnline === undefined ? "Checking…" : serviceOnline ? "Online" : "Offline");
  connection.dataset.online = String(!sessionConnectionLabel && serviceOnline === true);
}

function syncHealthPolling() {
  if (!serviceOrigin || suspended || document.hidden) {
    stopHealthPolling?.();
    stopHealthPolling = undefined;
    serviceOnline = undefined;
    renderConnectionBadge();
  } else if (!stopHealthPolling) {
    stopHealthPolling = watchServiceHealth(serviceOrigin, (online) => {
      // Reconcile reminders acknowledged elsewhere while this phone could not reach the daemon.
      if (online && serviceOnline !== true) reminderStrip.refresh();
      serviceOnline = online;
      renderConnectionBadge();
    });
  }
}
document.addEventListener("visibilitychange", syncHealthPolling);

function setSessionConnection(label?: string) {
  sessionConnectionLabel = label;
  renderConnectionBadge();
}

let openAiMedia: AndroidOpenAiMedia | undefined;
let openAiPeerGeneration = 0;
const nativeInstantConnectHooks = createSafeNativeInstantConnectHooks(Native);
const prewarm = createMobilePrewarmController({
  surface: isIPad ? "ios" : "android",
  isEligible: (session) =>
    enrolled &&
    !suspended &&
    !lifecycleBusy &&
    voiceCall.phase === "idle" &&
    thread.ready &&
    thread.identity?.sessionId === session.sessionId,
  controlSession: () => thread.identity,
  isInstantConnectUnsupported: () => nativeInstantConnectHooks.instantConnectUnsupported,
  isLatencyTelemetryUnsupported: () => nativeInstantConnectHooks.latencyTelemetryUnsupported,
  warmConnection: nativeInstantConnectHooks.warmConnection,
  activateConnection: nativeInstantConnectHooks.activateConnection,
  revokeConnection: nativeInstantConnectHooks.revokeConnection,
  reportLatency: nativeInstantConnectHooks.reportLatency,
  prewarmOptions: () => ({
    sendOnly: import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_OPENAI_SENDONLY === "1",
    outputGain: activeAndroidOutputGain(),
    videoEnabled: true,
  }),
});
const clearPrewarmedOpenAiMedia = prewarm.clear;
const schedulePrewarmOpenAiMedia = prewarm.schedule;
let cachedSettingsPersonas: SettingsCapabilities["personas"] = [];
let cachedDefaultPersonaId: string | undefined;
let cachedDefaultVoiceId: string | undefined;

function activeAndroidOutputGain(session?: OwningClientSession): number {
  const personaId = session?.persona.id ?? thread.identity?.persona.id ?? cachedDefaultPersonaId;
  if (!personaId) return 1;
  const persona = cachedSettingsPersonas.find((item) => item.id === personaId);
  const voiceId =
    session?.livePersona.voice ?? thread.identity?.livePersona.voice ?? cachedDefaultVoiceId;
  const gainDb = resolveVoiceOptionOutputGainDb(persona?.voices, voiceId);
  return dbToLinearGain(gainDb);
}
let activeOpenAiGeneration = 0;
let finishCostReceipt: ReturnType<typeof callCostReceipt> | undefined;
let activeOpenAiCallId: string | undefined;
let openAiSignalingIdentity: { sessionId: string; connectionEpoch: number } | undefined;
let pendingReplayAnalysisSwap: { mode: "enter" | "exit"; generation: number } | undefined;
type MediaRecovery = {
  sessionId: string;
  generation: number;
  callId: string;
  busy: boolean;
  attempts: number;
  retry?: ReturnType<typeof setTimeout>;
};
let mediaRecovery: MediaRecovery | undefined;
let openAiMeterTimer: number | undefined;
let microphone: MediaStream | undefined;
let microphoneInput: MediaStreamAudioSourceNode | undefined;
let focusChange = 0;
let audioContext: AudioContext | undefined;
let analyser: AnalyserNode | undefined;
let playbackAnalyser: AnalyserNode | undefined;
let analyserFrame: number | undefined;
let geminiHost: AndroidGeminiHost | undefined;
let geminiProcessor: ScriptProcessorNode | undefined;
let geminiPlaybackAt = 0;
const geminiSources = new Set<AudioBufferSourceNode>();
let activeProvider: Provider = "openai";
let acceptanceInjecting = false;
let acceptanceCaptureTimer: number | undefined;
let acceptanceFixtureSpeaking = false;
const acceptanceCaptureCounts = {
  nativeCallbacks: 0,
  continuousAttempts: 0,
  continuousForwarded: 0,
  continuousBlocked: 0,
  fixtureForwarded: 0,
  fixtureBlocked: 0,
  microphoneForwarded: 0,
  microphoneBlocked: 0,
  forwardFailures: 0,
  maxAmplitude: 0,
};
const geminiControlQueue: string[] = [];
let flushingGeminiControl = false;
const acceptanceProviderEvents: string[] = [];
const acceptanceDurableEvents: string[] = [];
const acceptanceTaskEvents = new AcceptanceTaskEventProjection();
const acceptanceStartupEvents: string[] = [];
let voiceStartupMs: { controlReady?: number; callAudioReady?: number } = {};
const acceptanceOpenAiOracle = {
  acknowledgementAudioNonEmpty: false,
  acknowledgementPlaybackCompleted: false,
  executionRequestedAfterPlayback: false,
  acknowledgementCount: 0,
  internalArchitectureLeaked: false,
  terminalResultSpoken: false,
};
let liveSpeaking: LiveSpeakingState | undefined;
let spokenFarewell: SpokenFarewell | undefined;
let pendingVoiceEndTimer: number | undefined;
let activeTaskId: string | undefined;
let acceptedTaskId: string | undefined;
/** Requests held until T3 Code answers: they leave the composer free, and Stop can end each. */
const heldTasks = createHeldTasks();
let stoppingTaskId: string | undefined;
let pendingApproval: { approvalId: string; taskId: string } | undefined;
let pendingQuestion: Extract<EventEnvelope, { type: "TaskQuestion" }> | undefined;
let voiceNativeState = emptyVoiceNativeState();
let voiceNativeSpeechEpoch = 0;
let voiceNativePlaybackActive = false;
let voiceNativePlaybackTurn: string | undefined;
let controlSerial: Promise<unknown> = Promise.resolve();
const commandReceipts = new AndroidCommandReceipts();
const awaitingReceipts = new Map<string, ReturnType<typeof createAndroidCommand>>();
let currentActivity: VoiceOrbActivity | "connecting" = "idle";
let voiceCallMinEpoch: number | undefined;
let voiceCallMinSequence = 0;
const analysisModeControl = createAnalysisModeControl(async (message) => {
  const { sent } = await Native.sendControl({ message });
  if (!sent) throw new Error("Control connection is not ready");
});
let lastAnalysisToneActive = false;
let outgoingSwapMedia: AndroidOpenAiMedia | undefined;
const analysisAudioGate = createAnalysisModeAudioGate({
  onMutedChange(muted) {
    if (openAiMedia && openAiMedia !== outgoingSwapMedia) {
      void openAiMedia.setOutputEnabled(!muted).catch(() => undefined);
    }
  },
});
let voiceCall!: AndroidVoiceLifecycle;

function syncVoiceOrb(analysisModeOverride?: boolean) {
  const orbActivity: VoiceOrbActivity =
    currentActivity === "connecting" ? "thinking" : currentActivity;
  voiceOrb.setState({
    phase:
      voiceCall?.phase === "active" && currentActivity === "connecting" ? "starting" : "active",
    activity: orbActivity,
    analysisMode: analysisModeOverride ?? analysisMode.getState().active,
  });
}

const analysisCompanion = mountAnalysisCompanion(analysisCompanionRoot, {
  surface: "mobile",
  onAction: async (request) => {
    if (
      voiceCall.phase !== "active" ||
      activeProvider !== "openai" ||
      mediaRecovery ||
      !thread.ready ||
      thread.identity?.sessionId !== request.sessionId ||
      thread.identity.connectionEpoch !== request.connectionEpoch
    )
      throw new Error("Stale session");
    const { sent } = await Native.sendControl({ message: JSON.stringify(request) });
    if (!sent) throw new Error("Analysis action unavailable");
  },
  onSelect: async ({ requestId, analysisEpoch, turnId, view }) => {
    if (
      voiceCall.phase !== "active" ||
      activeProvider !== "openai" ||
      mediaRecovery !== undefined ||
      !thread.ready ||
      !thread.identity
    ) {
      throw new Error("No active voice session.");
    }
    await analysisModeControl.select({
      requestId,
      analysisEpoch,
      turnId,
      ...(view !== undefined ? { view } : {}),
    });
  },
  onExpandedChange: (expanded) => {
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
      if (
        voiceCall.phase !== "active" ||
        activeProvider !== "openai" ||
        mediaRecovery !== undefined ||
        !thread.ready ||
        !thread.identity
      ) {
        const error = new Error("No active OpenAI voice call.");
        showError(error);
        throw error;
      }
      const generation = voiceCall.generation;
      const { sessionId } = thread.identity;
      try {
        const response = await analysisModeControl.set(true);
        if (
          !voiceCall.isCurrent(generation) ||
          voiceCall.phase !== "active" ||
          activeProvider !== "openai" ||
          mediaRecovery !== undefined ||
          thread.identity?.sessionId !== sessionId
        ) {
          throw new Error("Voice session changed.");
        }
        if (!response.active) throw new Error("Analysis mode did not activate.");
        syncVoiceOrb(true);
      } catch (error) {
        if (voiceCall.isCurrent(generation) && voiceCall.phase === "active" && !mediaRecovery)
          showError(error);
        throw error;
      }
    },
    async onExit({ forget }) {
      analysisCompanion.clear();
      if (
        voiceCall.phase !== "active" ||
        activeProvider !== "openai" ||
        mediaRecovery !== undefined ||
        !thread.ready ||
        !thread.identity
      ) {
        const error = new Error("No active OpenAI voice call.");
        showError(error);
        throw error;
      }
      const generation = voiceCall.generation;
      const { sessionId } = thread.identity;
      try {
        const response = await analysisModeControl.set(false, forget);
        if (
          !voiceCall.isCurrent(generation) ||
          voiceCall.phase !== "active" ||
          activeProvider !== "openai" ||
          mediaRecovery !== undefined ||
          thread.identity?.sessionId !== sessionId
        ) {
          throw new Error("Voice session changed.");
        }
        if (response.active) throw new Error("Analysis mode did not exit.");
        syncVoiceOrb(false);
      } catch (error) {
        if (voiceCall.isCurrent(generation) && voiceCall.phase === "active" && !mediaRecovery)
          showError(error);
        throw error;
      }
    },
  },
);
window.addEventListener("keydown", (event) => {
  analysisMode.handleKeydown(event);
});

function onVoicePhaseChanged() {
  if (voiceCall.phase === "idle") schedulePrewarmOpenAiMedia(thread.identity);
  const running = voiceCall.phase === "active" && activeProvider === "openai" && !mediaRecovery;
  analysisMode.setCallRunning(running);
  if (!running) {
    analysisCompanion.clear({ resetConnection: true });
    voiceCallMinEpoch = undefined;
    voiceCallMinSequence = 0;
    syncVoiceOrb(false);
  }
  renderCatalog();
}

voiceCall = new AndroidVoiceLifecycle(onVoicePhaseChanged);
function currentScreenCall() {
  if (
    !thread.ready ||
    !thread.identity ||
    thread.identity.provider !== "openai" ||
    selectedSessionId !== thread.identity.sessionId ||
    voiceCall.phase !== "active" ||
    !openAiMedia?.sessionStarted ||
    !openAiMedia.callId ||
    mediaRecovery
  )
    return;
  return {
    sessionId: thread.identity.sessionId,
    connectionEpoch: thread.identity.connectionEpoch,
    voiceCallId: openAiMedia.callId,
  };
}
const discardScreen = (captureId: string) => {
  void Screen.clear({ captureId }).catch(showError);
};
const screenShare = new AssistantScreenShare({
  current: currentScreenCall,
  discard: discardScreen,
  render(app) {
    $("#screen-chip").hidden = app === undefined;
    $("#screen-source").textContent = app ? `Screen text · ${app}` : "";
  },
  send: (frame) => Native.sendScreenControl(frame).then(({ sent }) => sent),
});
const pendingMedia = new PendingCleanup();
const callAudio = createCallAudioControls({
  controls: $("#call-audio"),
  mute: $("#mute-microphone"),
  renderOutput: mountCallOutputPicker($("#call-output-picker"), (route) =>
    callAudio.selectRoute(route),
  ),
  microphone: () => microphone,
  async setNativeInputEnabled(enabled) {
    if (analysisSwapQueue.isSwapping()) return;
    const media = openAiMedia;
    if (!media || voiceCall.phase === "ending") return;
    try {
      await media.setInputEnabled(enabled);
    } catch (error) {
      if (
        media !== openAiMedia ||
        voiceCall.ending ||
        mediaRecovery ||
        analysisSwapQueue.isSwapping()
      )
        return;
      await stopVoice();
      throw error;
    }
  },
  playbackInterrupted: (held) => {
    if (held) spokenFarewell?.reset();
    if (activeProvider !== "gemini") return;
    const change = ++focusChange;
    if (audioContext) void (held ? audioContext.suspend() : audioContext.resume()).catch(showError);
    if (!held) void restoreMicrophone(change).catch(showError);
  },
  ended: () => void stopVoice(false, true).catch(showError),
  error: showError,
});
const cameraTraceEnabled = $<HTMLInputElement>("#camera-trace-enabled");
const liveCameraBar = $("#live-camera-bar");
cameraTraceEnabled.checked = false;
const liveVideoStatsPublisher = createMobileLiveVideoStatsPublisher({
  getIdentity: () =>
    thread.ready && thread.identity && thread.identity.provider === "openai"
      ? { sessionId: thread.identity.sessionId, connectionEpoch: thread.identity.connectionEpoch }
      : undefined,
  getActiveSource: () => (liveCamera.currentState().active ? "camera" : "none"),
  getPeerGeneration: () => openAiPeerGeneration,
  readStats: async () => (openAiMedia?.sessionStarted ? await openAiMedia.stats() : null),
  send: (payload) => Native.sendControl({ message: JSON.stringify(payload) }),
});
const liveCamera = createLiveCameraControls({
  toggleButton: $<HTMLButtonElement>("#live-camera-toggle"),
  indicator: $("#live-camera-indicator"),
  facingLabel: $("#live-camera-facing"),
  flipButton: $<HTMLButtonElement>("#live-camera-flip"),
  stopButton: $<HTMLButtonElement>("#live-camera-stop"),
  defaultFacing: isIPad ? "user" : "environment",
  recordTraceEnabled: () => cameraTraceEnabled.checked,
  activeSession: () =>
    thread.ready && thread.identity
      ? { sessionId: thread.identity.sessionId, connectionEpoch: thread.identity.connectionEpoch }
      : undefined,
  canCapture: () =>
    voiceCall.phase === "active" &&
    !suspended &&
    !mediaRecovery &&
    liveSpeaking?.activity !== "standby" &&
    thread.ready &&
    thread.identity !== undefined,
  onStateChange: (next) => {
    liveCameraBar.hidden = !next.active;
    liveVideoStatsPublisher.onSourceChange(next.active ? "camera" : "none");
  },
  onError: showError,
});
const renderedLateOutcomeDeliveries = new Set<string>();
const spokenLateOutcomeDeliveries = new Set<string>();
const pendingOutcomeSpeech = new Map<string, string>();
let outcomeSpeechDrain = Promise.resolve();
function rejectPendingLateOutcomeRequests(message: string): void {
  deliveryController.rejectPending(new Error(message));
}

function clearWorkStatus() {
  deliveryController.reset();
  workStatus.clear();
}

function clearVoiceNative() {
  voiceNativeState = clearVoiceNativeState();
  voiceNativeSpeechEpoch = 0;
  voiceNativePlaybackActive = false;
  voiceNativePlaybackTurn = undefined;
  voiceNativeDraft.hidden = true;
  voiceNativeDraftQuestion.hidden = true;
  voiceNativeDraft.textContent = "";
  voiceNativeDraftQuestion.textContent = "";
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
    !!thread.identity &&
    fence.sessionId === thread.identity.sessionId &&
    fence.connectionEpoch === thread.identity.connectionEpoch &&
    fence.threadGeneration === thread.identity.threadGeneration &&
    fence.contextEpoch === thread.identity.contextEpoch &&
    fence.owner === "android" &&
    fence.providerGeneration >= 1
  );
}

function renderVoiceNativeDraft() {
  const pending = voiceNativeState.pending;
  const targets = [voiceNativeDraft, voiceNativeDraftQuestion];
  if (!pending) {
    for (const target of targets) {
      target.hidden = true;
      target.textContent = "";
    }
    return;
  }
  const text =
    pending.draft.kind === "question"
      ? pending.draft.answers
          .map((answer, index) => `Answer ${index + 1}: ${answer.join(", ")}`)
          .join(" · ")
      : `${pending.draft.decision === "approve" ? "Approve" : "Deny"}${pending.draft.response ? `: ${pending.draft.response}` : ""}`;
  const rendered = `Voice draft: ${text}. Say “confirm ${pending.kind === "question" ? "answer" : "approval"}”, “change answer”, or “cancel” after playback.`;
  const target = pending.kind === "question" ? voiceNativeDraftQuestion : voiceNativeDraft;
  target.textContent = rendered;
  target.hidden = false;
}

function receiveVoiceNativeDraft(input: unknown) {
  if (!thread.identity) return;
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
    parsed.kind === "question" ? pendingQuestion?.payload.questionId : pendingApproval?.approvalId;
  if (localTaskId !== parsed.fence.taskId || localRequestId !== parsed.fence.requestId) return;
  voiceNativeState = receiveVoiceNativePending(voiceNativeState, parsed);
  renderVoiceNativeDraft();
  voiceNativePlaybackActive = true;
  voiceNativePlaybackTurn = undefined;
  const draft = voiceNativeState.pending?.draft;
  const spoken =
    draft?.kind === "question"
      ? draft.answers.map((answer) => answer.join(", ")).join(". ")
      : `${draft?.kind === "approval" && draft.decision === "approve" ? "Approve" : "Deny"}. ${draft?.kind === "approval" ? (draft.response ?? "") : ""}`;
  if (activeProvider === "gemini")
    voiceNativePlaybackTurn = geminiHost?.sendText(
      `Draft: ${spoken}. Say confirm ${parsed.kind === "question" ? "answer" : "approval"}, change answer, or cancel.`,
    );
  else void sendOpenAiAppend("commentary", `Read this draft aloud: ${spoken}`).catch(showError);
}

async function sendOpenAiAppend(kind: "commentary" | "instructions", content: string) {
  return openAiMedia?.send(liveAppendEvent(kind, content)) ?? false;
}

function speakPendingOpenAiResults() {
  const drain = outcomeSpeechDrain.then(async () => {
    for (const [id, information] of pendingOutcomeSpeech) {
      if (!thread.ready || !openAiMedia?.sessionStarted || analysisMode.getState().active) return;
      if (!spokenLateOutcomeDeliveries.has(id)) {
        if (!(await openAiMedia.send(liveAppendEvent("commentary", information)))) return;
        spokenLateOutcomeDeliveries.add(id);
      }
      pendingOutcomeSpeech.delete(id);
    }
  });
  // The caller reports a failed send. A later ready peer can drain the same delivery.
  outcomeSpeechDrain = drain.catch(() => {});
  return drain;
}

function handleVoiceNativeInput(text: string) {
  if (!thread.identity || !voiceNativeState.pending) return;
  const fence = voiceNativeState.pending.fence;
  voiceNativeSpeechEpoch += 1;
  voiceNativeState = markVoiceNativeSpeechEpoch(voiceNativeState, voiceNativeSpeechEpoch);
  const confirmationResult = consumeVoiceNativeConfirmation(voiceNativeState, fence, text);
  const command = confirmationResult.confirmation
    ? voiceNativeCommand(voiceNativeState, confirmationResult.confirmation)
    : undefined;
  voiceNativeState = confirmationResult.state;
  if (!command) return;
  void sendCommand(command.type, command.payload, fence.taskId)
    .then(() => {
      if (
        pendingQuestion?.payload.questionId === fence.requestId ||
        pendingApproval?.approvalId === fence.requestId
      )
        showPendingPrompt(null);
      renderVoiceNativeDraft();
    })
    .catch(showError);
}

async function sendDeliveryControl(message: ClientDeliveryControlClientMessage) {
  const normalized =
    message.type === "client.late_outcome.retrieve"
      ? { type: "client.late_outcome.retrieve" as const, request: message.request }
      : message;
  const sent = await Native.sendControl({ message: JSON.stringify(normalized) });
  if (!sent.sent) throw new Error("Work status receipt was not sent");
}

async function readWorkStatus() {
  await deliveryController.read();
}

async function readGeminiStartupContext(session: OwningClientSession) {
  if (!androidDeviceId) throw new Error("Device identity is unavailable");
  const deadline = Date.now() + 7_500;
  while (
    Date.now() < deadline &&
    thread.identity?.sessionId === session.sessionId &&
    thread.identity.connectionEpoch === session.connectionEpoch &&
    pendingGeminiSessionIdentity?.sessionId === session.sessionId &&
    pendingGeminiSessionIdentity.connectionEpoch === session.connectionEpoch
  ) {
    if (acceptanceStartupEvents.length < 64) acceptanceStartupEvents.push("context-read");
    await Native.sendControl({
      message: JSON.stringify({
        type: "client.delivery.read",
        request: geminiDeliveryReadRequest(session, androidDeviceId, deliveryController.cursor()),
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function requestLateOutcome(): Promise<boolean> {
  return deliveryController.requestLateOutcome();
}

const deliveryController = createOwningClientDeliveryController({
  identity: () => thread.identity,
  send: sendDeliveryControl,
  onStatus: workStatus.onStatus,
  // The daemon keeps the voice model aware of long-running work; nothing to say from here.
  onProgress: () => {},
  onContextSnapshot: (delivery) => {
    if (acceptanceStartupEvents.length < 64) acceptanceStartupEvents.push("context-delivery");
    if (
      !thread.identity ||
      thread.identity.provider !== "gemini" ||
      !androidDeviceId ||
      delivery.owner !== "android" ||
      delivery.recipientId !== `android:${androidDeviceId}` ||
      delivery.voiceSessionId !== thread.identity.sessionId ||
      delivery.connectionEpoch !== thread.identity.connectionEpoch ||
      delivery.cursor <= deliveryController.cursor()
    )
      return "defer";
    const snapshot = delivery.payload.snapshot;
    if (
      snapshot.voiceSessionId !== delivery.voiceSessionId ||
      snapshot.threadGeneration !== delivery.threadGeneration ||
      snapshot.contextEpoch !== delivery.contextEpoch
    )
      return "defer";
    try {
      stagedGeminiSnapshot = {
        delivery,
        history: contextSnapshotToGeminiTurns(snapshot),
      };
      lastGeminiContextDelivery = delivery;
      const pendingIdentity = pendingGeminiSessionIdentity;
      return {
        decision: "acknowledge" as const,
        afterAcknowledgement: () => {
          if (
            pendingIdentity?.sessionId !== delivery.voiceSessionId ||
            pendingIdentity.connectionEpoch !== delivery.connectionEpoch
          )
            return;
          if (acceptanceStartupEvents.length < 64) acceptanceStartupEvents.push("context-ready");
          thread.acceptGeminiContext(pendingIdentity);
          pendingGeminiSessionIdentity = undefined;
        },
      };
    } catch {
      return "defer";
    }
  },
  onReceipt: (receipt) => {
    const delivery = lastGeminiContextDelivery;
    if (
      delivery &&
      (receipt.voiceSessionId !== delivery.voiceSessionId ||
        receipt.recipientId !== delivery.recipientId ||
        receipt.owner !== delivery.owner ||
        receipt.connectionEpoch !== delivery.connectionEpoch ||
        receipt.expectedThreadGeneration !== delivery.threadGeneration ||
        receipt.expectedContextEpoch !== delivery.contextEpoch ||
        receipt.throughCursor < delivery.cursor)
    )
      throw new Error("Gemini context delivery receipt is stale or mismatched");
  },
  onPresentationError: showError,
  onLateOutcome: (delivery) => {
    const information = delivery.payload.outcome.information;
    const storageKey = `overseer.lateOutcomeDelivery:${delivery.deliveryId}`;
    const previouslySurfaced = localStorage.getItem(storageKey) !== null;
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        sessionId: delivery.voiceSessionId,
        threadGeneration: delivery.threadGeneration,
        contextEpoch: delivery.contextEpoch,
        information,
      }),
    );
    if (!previouslySurfaced && !renderedLateOutcomeDeliveries.has(delivery.deliveryId)) {
      renderedLateOutcomeDeliveries.add(delivery.deliveryId);
      chatTimeline.append({ role: "assistant", text: information });
    }
    const requestId = delivery.deliveryId.replace(/^late-outcome-recovery:/, "");
    return {
      requestId,
      afterAcknowledgement: async () => {
        if (
          !openAiMedia ||
          voiceCall.ending ||
          thread.target?.sessionId !== delivery.voiceSessionId
        )
          return;
        pendingOutcomeSpeech.set(delivery.deliveryId, information);
        await speakPendingOpenAiResults();
      },
    };
  },
});

declare global {
  interface Window {
    overseerAndroidAcceptance?: {
      persona: {
        id: string;
        revision: number;
        displayName: string;
        provider: "gemini";
        voice: string;
        promptHash: string;
      };
      injectCapturePcm16(
        chunks: string[],
        inputRate: number,
        intervalMs?: number,
      ): Promise<{ chunks: number }>;
      states: string[];
      providerEvents: string[];
      durableEvents: string[];
      captureReady(): {
        trackLive: boolean;
        contextRunning: boolean;
        processorAttached: boolean;
      };
      captureCounts(): typeof acceptanceCaptureCounts;
      startContinuousCapture(inputRate: number): void;
      simulateTransportDrop(): void;
      hasSafeCheckpoint(): boolean;
      finishFixture(): void;
    };
    overseerAndroidAcceptanceTeardown?: {
      hookRemoved: boolean;
      timerStopped: boolean;
      trackEnded: boolean;
      contextClosed: boolean;
      providerClosed: boolean;
      openAiProviderClosed: boolean;
      controlQueueDrained: boolean;
      controlDisconnected: boolean;
    };
    overseerAndroidOpenAiAcceptance?: {
      providerEvents: string[];
      durableEvents: string[];
      taskEvents(): AcceptanceTaskEvent[];
      spokenOracle(): typeof acceptanceOpenAiOracle;
      mediaStats(): Promise<
        NativeMediaStats & {
          androidAudio: Awaited<ReturnType<NativeBridge["getAudioDiagnostics"]>>;
        }
      >;
      mediaStages(): OpenAiMediaStage[];
      requestLateOutcome(): Promise<boolean>;
    };
    overseerAndroidStartupAcceptance?: string[];
  }
}

if (import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1")
  window.overseerAndroidStartupAcceptance = acceptanceStartupEvents;

function setResult(message: string) {
  result.textContent = message;
  $("#feedback").hidden = !message;
}
$("#dismiss-result").addEventListener("click", () => setResult(""));
function updateComposer() {
  const instruction = taskInput.value.trim();
  const btwQuestion = parseBtwCommand(instruction);
  taskInput.disabled =
    !enrolled ||
    voiceCall.phase === "connecting" ||
    lifecycleBusy ||
    (!!thread.target && !thread.ready);
  const running = !!acceptedTaskId && acceptedTaskId === activeTaskId;
  const stop = stopTarget();
  sendTaskButton.hidden = running && btwQuestion === null;
  sendTaskButton.disabled =
    taskInput.disabled || !instruction || (!!activeTaskId && btwQuestion === null);
  cancelButton.hidden = !stop;
  cancelButton.disabled = !stop || !thread.ready || stoppingTaskId === stop;
  const thinking =
    running && thread.ready && !pendingQuestion && !pendingApproval
      ? (chatProjection.caption(activeTaskId) ?? "Thinking")
      : undefined;
  presentCaption(activeTaskId, thinking, voiceCall.phase === "active");
  brainModel.setSession(
    thread.ready ? thread.identity?.sessionId : undefined,
    thread.identity?.threadGeneration,
  );
  pickAttachments.disabled = taskInput.disabled || selectedFiles.size >= MAX_ATTACHMENT_FILES;
  if (!enrolled || activeTaskId || lifecycleBusy) composerAttachments.close();
}
/** The task Stop cancels: the running one, otherwise the newest held request. */
function stopTarget() {
  return heldTasks.stopTarget(
    acceptedTaskId && acceptedTaskId === activeTaskId ? activeTaskId : undefined,
  );
}
function setActivity(value: VoiceOrbActivity | "connecting") {
  currentActivity = value;
  document.documentElement.dataset.activity = value;
  activity.hidden = value === "idle";
  activity.textContent = value === "idle" ? "Ready" : value[0]!.toUpperCase() + value.slice(1);
  voiceToggleLabel.textContent =
    voiceCall.phase === "active"
      ? "End voice"
      : voiceCall.phase === "connecting"
        ? "Connecting…"
        : "Start voice";
  threadVoiceToggle.setAttribute(
    "aria-label",
    voiceCall.phase === "active" ? "End voice call" : "Start voice call",
  );
  threadVoiceToggle.setAttribute("aria-pressed", String(voiceCall.phase === "active"));
  syncVoiceOrb();
  const states = window.overseerAndroidAcceptance?.states;
  if (states && states.at(-1) !== value && states.length < 64) states.push(value);
}
const chatProjection = createChatProjection();
const presentCaption = createCaptionPresenter((label) => {
  chatTimeline.setThinking(label);
  workStatus.setTask(activeTaskId, voiceCall.phase === "active" ? label : undefined);
});
const assetUrl = (id: string) => {
  const sessionId = thread.target?.sessionId;
  if (!sessionId) throw new Error("Open a session to view its media");
  const origin = isIPad ? "overseer-asset://chat" : "https://overseer-assets.invalid";
  return `${origin}/${encodeURIComponent(sessionId)}/${encodeURIComponent(id)}`;
};
const chatTimeline = mountChatTimeline(conversation, {
  assistantName: "Kate",
  composer: taskForm,
  resolveAssetUrl: assetUrl,
  downloadAsset: (asset) => {
    const sessionId = thread.target?.sessionId;
    if (!sessionId) return showError(new Error("Open a session to save its files"));
    void Native.saveChatAsset({
      sessionId,
      assetId: asset.id,
      filename: asset.title,
      mime: asset.mime,
    }).catch(showError);
  },
  onPinnedChange: (pinned) => {
    $("#jump-latest").hidden = pinned;
  },
  onSubmitEditableTable: submitEditedTable,
});
$("#jump-latest").addEventListener("click", () => chatTimeline.jumpToLatest());
function assistantNameForPersona(personaId?: string, displayName?: string): string {
  if (personaId === "base") return "Overseer";
  return displayName?.trim() || "Kate";
}
function setActiveAssistantName(displayName?: string, personaId?: string) {
  const name = assistantNameForPersona(personaId, displayName);
  chatTimeline.setAssistantName(name);
  taskInput.placeholder = `Message ${name}…`;
  taskInput.setAttribute("aria-label", `Message ${name}`);
}

const androidPlanApi: PlanChecklistPanelApi = {
  async getPlan(sessionId) {
    return sessionPlanSuccessResultSchema.parse(await Native.getSessionPlan({ sessionId })).plan;
  },
  async replacePlan(sessionId, request) {
    return sessionPlanMutationResultSchema.parse(
      await Native.replaceSessionPlan({ sessionId, ...request }),
    );
  },
  async patchItem(sessionId, itemId, request) {
    return sessionPlanMutationResultSchema.parse(
      await Native.patchSessionPlanItem({ sessionId, itemId, ...request }),
    );
  },
};
const planChecklistHost = document.createElement("div");
planChecklistHost.className = "plan-checklist-host";
$("#conversation-panel").append(planChecklistHost);
const planChecklist = mountPlanChecklistPanel(planChecklistHost, {
  api: androidPlanApi,
  defaultCollapsed: true,
});

function clearChat(keepComposer = false) {
  deactivatePhoneInbox("Conversation changed.");
  if (!keepComposer) composerAttachments.reset();
  if (!keepComposer && selectedFiles.size) {
    selectedFiles.clear();
    renderSelectedFiles();
  }
  presentCaption(undefined, undefined);
  chatProjection.clear();
  chatTimeline.clear();
  planChecklist.setSession(undefined);
  actionApprovalCard.show(null);
  draftCard.show(null);
  btwClient.rejectPending("Conversation changed before side question answered");
  btwDrawer.dismiss();
}

const chatDrawerController = mountChatDrawer(
  chatDrawer,
  chatDrawerToggle,
  chatThreadFeed,
  $(".page-header"),
  (open) => {
    voiceOrb.setDrawerOpen(open);
    if (!open) composerAttachments.close();
    void phoneInboxHost?.onDrawerOpenChange(open);
  },
);
mountChatPreferences($("#chat-preferences"));
const pausedReminders = mountPausedReminders($("#paused-reminders-root"), {
  resume: (reminderId, revision) =>
    resumeThroughBridge(
      (options) => Native.resumeReminder(options),
      enrolled && !suspended,
      reminderId,
      revision,
    ),
  refresh: () => reminderStrip.refresh(),
});
const reminderStrip = mountReminderStrip($("#reminders-root"), {
  load: async () => {
    if (!enrolled || suspended) throw new Error("Not connected");
    const read = pausedReminders.beginRead();
    const body = await Native.getReminders();
    // The same read shows paused reminders, so the panel adds no polling of its own.
    pausedReminders.update(body, read);
    return body;
  },
  acknowledge: async (itemId) => {
    try {
      await Native.ackReminderItem({ itemId });
    } catch (error) {
      // HTTP_404: another client already cleared it.
      if ((error as { code?: unknown }).code !== "HTTP_404") throw error;
    }
  },
});
mountProblemReporter({
  button: $<HTMLButtonElement>("#report-problem"),
  host: $("#problem-reporter"),
  platform: "android",
  getSessionId: () => thread.confirmedSessionId,
  getDefaultModel: async () =>
    operatorModelChoiceSchema.parse(await Native.getProblemReportDefaultModel()),
  getProviders: async (search) =>
    settingsCapabilitiesSchema.parse(
      await Native.getSettingsCapabilities({ search, includeFavorites: true }),
    ).operator.providers,
  send: async (report) => problemReportResultSchema.parse(await Native.sendProblemReport(report)),
  openThread: (link) => {
    const url = new URL(link);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.hostname === location.hostname ||
      !/^\/threads\/[^/]+\/[^/]+$/.test(url.pathname)
    )
      throw new Error("Invalid T3 thread link");
    // Capacitor opens external web URLs with Android's ACTION_VIEW.
    location.assign(url.href);
  },
});
const brainModel = mountBrainModel($("#operator-picker-root"), async (sessionId, change) =>
  sessionModelSchema.parse(
    change
      ? await Native.setOperatorModel({ sessionId, ...change })
      : await Native.getOperatorModel({ sessionId }),
  ),
);

function retryableDeletion(item: SessionCatalogItem | undefined) {
  const deletion = item?.deletion;
  return deletion?.state === "failed" || deletion?.state === "indeterminate" ? deletion : undefined;
}

function lastResumableThread() {
  const selected =
    catalog.find((item) => item.sessionId === selectedSessionId) ?? selectedCatalogRecord;
  return resumeCandidate(catalog, selected);
}

function renderCatalog() {
  sessionsRoot.replaceChildren();
  for (const item of catalog) {
    const row = document.createElement("article");
    row.className = "session-item";
    row.dataset.sessionId = item.sessionId;
    row.dataset.selected = String(item.sessionId === selectedSessionId);
    const resume = document.createElement("button");
    resume.type = "button";
    resume.className = "session-row";
    const label = libraryRowText(item);
    const title = document.createElement("strong");
    title.textContent = label.title;
    const state = document.createElement("span");
    state.textContent = item.quarantineReason ? "Read-only history" : label.detail;
    resume.append(title, state);
    resume.disabled = voiceCall.phase !== "idle" || lifecycleBusy || item.deletion !== undefined;
    resume.addEventListener("click", () => {
      if (item.quarantineReason) {
        showQuarantinedHistory(item, (beforeSequence) =>
          Native.getSessionMessages({ sessionId: item.sessionId, beforeSequence }),
        );
        return;
      }
      void openThread(item).catch(showError);
    });
    const actions = document.createElement("div");
    actions.className = "session-actions";
    const checkResults = document.createElement("button");
    checkResults.type = "button";
    checkResults.textContent = "Check results";
    checkResults.disabled =
      !!item.quarantineReason ||
      voiceCall.phase !== "idle" ||
      lifecycleBusy ||
      item.deletion !== undefined;
    checkResults.addEventListener("click", () => {
      checkResults.disabled = true;
      sessionLifecycleStatus.textContent = "Checking this session for completed results…";
      void withLifecycleControl(item, () => requestLateOutcome(), true)
        .then((found) => {
          sessionLifecycleStatus.textContent = found
            ? "Recovered the newest completed result."
            : "No new completed results for this session.";
        })
        .catch(showLifecycleError);
    });
    const reset = document.createElement("button");
    reset.type = "button";
    reset.textContent = "Reset";
    reset.disabled =
      voiceCall.phase !== "idle" ||
      lifecycleBusy ||
      item.hasOutstandingWork ||
      item.deletion !== undefined;
    reset.addEventListener("click", () => void resetSession(item).catch(showLifecycleError));
    const deletion = retryableDeletion(item);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "danger";
    remove.textContent = deletion?.scope.kind === "session" ? "Retry deletion" : "Delete";
    remove.disabled =
      voiceCall.phase !== "idle" ||
      lifecycleBusy ||
      item.hasOutstandingWork ||
      (item.deletion !== undefined && deletion?.scope.kind !== "session");
    remove.addEventListener(
      "click",
      () =>
        void deleteHistory({
          kind: "session",
          sessionId: item.sessionId,
        }).catch(showLifecycleError),
    );
    actions.append(checkResults, reset, remove);
    row.append(resume, actions);
    sessionsRoot.append(row);
  }
  if (!catalog.length)
    sessionsRoot.textContent = selectedCatalogRecord
      ? "The selected session is outside the loaded page."
      : "No previous voice sessions.";
  const loadedAllRetry = catalog
    .map((item) => retryableDeletion(item))
    .find((deletion) => deletion?.scope.kind === "all");
  const allDecision = globalDeleteAllDecision(catalogStatus, loadedAllRetry);
  deleteAllSessionsButton.textContent = allDecision.retry ? "Retry delete all" : "Delete all";
  deleteAllSessionsButton.disabled =
    voiceCall.phase !== "idle" || lifecycleBusy || !allDecision.enabled;
  deleteAllSessionsButton.title = allDecision.blocker ?? "Delete all saved voice sessions";
  const state: AndroidSessionCatalogState = {
    sessions: catalog,
    nextCursor: catalogNextCursor,
    hasMore: catalogHasMore,
    loadingMore: catalogLoadingMore,
    selectedRecord: selectedCatalogRecord,
  };
  loadMoreSessionsButton.hidden = !loadMoreVisible(state);
  loadMoreSessionsButton.disabled = catalogLoadingMore || !loadMoreVisible(state);
  const currentThread =
    catalog.find((item) => item.sessionId === thread.target?.sessionId) ??
    (selectedCatalogRecord?.sessionId === thread.target?.sessionId
      ? selectedCatalogRecord
      : undefined);
  $("#thread-title").textContent = currentThread
    ? libraryRowText(currentThread).title
    : "New thread";
  const resumeLast = $("#resume-last-thread") as HTMLButtonElement;
  const resumable = lastResumableThread();
  resumeLast.hidden = !!thread.target || !resumable;
  resumeLast.disabled = voiceCall.phase !== "idle" || lifecycleBusy;
  const resumeTitle = resumeLast.querySelector<HTMLElement>(".resume-chip__title");
  if (resumeTitle) resumeTitle.textContent = resumable ? libraryRowText(resumable).title : "";
  voiceToggle.disabled =
    lifecycleBusy || (voiceCall.phase !== "idle" && voiceCall.phase !== "active");
  threadVoiceToggle.disabled = voiceToggle.disabled;
  revokeButton.disabled = lifecycleBusy;
  updateComposer();
  $("#new-session").toggleAttribute("disabled", voiceCall.phase !== "idle" || lifecycleBusy);
}

async function refreshCatalog() {
  const begun = beginSessionCatalogRefresh(catalogRequestFence);
  catalogRequestFence = begun.fence;
  const request = begun.request;
  const loadingState = clearSessionCatalogLoadMore({
    sessions: catalog,
    nextCursor: catalogNextCursor,
    hasMore: catalogHasMore,
    loadingMore: catalogLoadingMore,
    selectedRecord: selectedCatalogRecord,
  });
  catalogLoadingMore = loadingState.loadingMore;
  renderCatalog();
  try {
    const [pageResult, statusResult] = await Promise.all([
      Native.getSessionCatalogPage({ limit: SESSION_CATALOG_PAGE_LIMIT }),
      Native.getSessionCatalogStatus(),
    ]);
    if (!sessionCatalogRefreshIsCurrent(catalogRequestFence, request)) return;
    const page = sessionCatalogPageSchema.parse(pageResult);
    catalogStatus = sessionCatalogStatusSchema.parse(statusResult);
    const state = resetSessionCatalog(page);
    catalog = state.sessions;
    catalogNextCursor = state.nextCursor;
    catalogHasMore = state.hasMore;
    catalogLoadingMore = false;
    selectedCatalogRecord = undefined;
    if (selectedSessionNeedsLookup(catalog, selectedSessionId)) {
      const selectedId = selectedSessionId;
      const lookup = beginSessionCatalogLookup(catalogRequestFence);
      catalogRequestFence = lookup.fence;
      try {
        const selectedResult = await Native.getSessionCatalogItem({ sessionId: selectedId });
        if (
          !sessionCatalogRefreshIsCurrent(catalogRequestFence, request) ||
          !sessionCatalogLookupIsCurrent(catalogRequestFence, lookup.request) ||
          selectedSessionId !== selectedId
        )
          return;
        const selected = sessionCatalogItemSchema.parse(selectedResult);
        const reconciled = setSelectedSessionRecord(
          {
            sessions: catalog,
            nextCursor: catalogNextCursor,
            hasMore: catalogHasMore,
            loadingMore: catalogLoadingMore,
            selectedRecord: undefined,
          },
          selected,
        );
        selectedCatalogRecord = reconciled.selectedRecord;
      } catch (error) {
        if (
          !sessionCatalogRefreshIsCurrent(catalogRequestFence, request) ||
          !sessionCatalogLookupIsCurrent(catalogRequestFence, lookup.request) ||
          selectedSessionId !== selectedId
        )
          return;
        if (isNotFoundError(error)) {
          selectedSessionId = undefined;
          selectedCatalogRecord = undefined;
          localStorage.removeItem("overseer:android:selected-session");
        } else throw error;
      }
    }
    if (!sessionCatalogRefreshIsCurrent(catalogRequestFence, request)) return;
    renderCatalog();
    const deleteAll = globalDeleteAllDecision(catalogStatus, loadedDeleteAllRetry());
    if (!deleteAll.enabled && deleteAll.blocker)
      sessionLifecycleStatus.textContent = deleteAll.blocker;
  } catch (error) {
    if (sessionCatalogRefreshIsCurrent(catalogRequestFence, request)) throw error;
  }
}

function loadedDeleteAllRetry(): SessionDeletionStatus | undefined {
  return catalog
    .map((item) => retryableDeletion(item))
    .find((deletion) => deletion?.scope.kind === "all");
}

async function loadMoreCatalog() {
  if (catalogLoadingMore || !catalogHasMore || catalogNextCursor === null) return;
  const generation = catalogRequestFence.generation;
  const cursor = catalogNextCursor;
  const begun = beginSessionCatalogLoadMore(catalogRequestFence);
  catalogRequestFence = begun.fence;
  const request = begun.request;
  catalogLoadingMore = true;
  renderCatalog();
  try {
    const pageResult = await Native.getSessionCatalogPage({
      limit: SESSION_CATALOG_PAGE_LIMIT,
      cursor,
    });
    if (
      !sessionCatalogLoadMoreIsCurrent(catalogRequestFence, request) ||
      catalogRequestFence.generation !== generation ||
      catalogNextCursor !== cursor
    )
      return;
    const page = sessionCatalogPageSchema.parse(pageResult);
    const state = appendSessionCatalogPage(
      {
        sessions: catalog,
        nextCursor: cursor,
        hasMore: catalogHasMore,
        loadingMore: true,
        selectedRecord: selectedCatalogRecord,
      },
      page,
    );
    catalog = state.sessions;
    catalogNextCursor = state.nextCursor;
    catalogHasMore = state.hasMore;
    selectedCatalogRecord = state.selectedRecord;
  } catch (error) {
    if (
      sessionCatalogLoadMoreIsCurrent(catalogRequestFence, request) &&
      catalogRequestFence.generation === generation
    )
      throw error;
  } finally {
    if (
      sessionCatalogLoadMoreIsCurrent(catalogRequestFence, request) &&
      catalogRequestFence.generation === generation
    ) {
      catalogLoadingMore = false;
      renderCatalog();
    }
  }
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    String((error as { code?: unknown }).code) === "HTTP_404"
  );
}

async function sendCommandNow(
  type: Parameters<typeof createAndroidCommand>[1],
  payload: unknown,
  taskId?: string,
) {
  if (!thread.identity) throw new Error("Control session is not ready");
  const command = createAndroidCommand(thread.identity, type, payload, taskId);
  if (type === "ClientAck") {
    const sent = await Native.sendControl({ message: JSON.stringify(command) });
    if (!sent.sent) throw new Error("Control command was not sent");
    return { sent: true as const, duplicate: false, outcome: undefined };
  }
  const receipt = commandReceipts.wait(command.commandId, 30_000);
  awaitingReceipts.set(command.commandId, command);
  try {
    const sent = await Native.sendControl({ message: JSON.stringify(command) });
    if (!sent.sent) {
      commandReceipts.reject(command.commandId, "Control command was not sent");
      throw new Error("Control command was not sent");
    }
  } catch (error) {
    commandReceipts.reject(
      command.commandId,
      error instanceof Error ? error.message : "Control command was not sent",
    );
  }
  try {
    return await receipt;
  } finally {
    awaitingReceipts.delete(command.commandId);
  }
}

async function reconcileCommandReceipts(session: OwningClientSession) {
  for (const command of awaitingReceipts.values()) {
    if (thread.identity !== session) return;
    if (
      command.sessionId === session.sessionId &&
      command.connectionEpoch < session.connectionEpoch
    )
      await Native.sendControl({
        message: JSON.stringify({ type: "client.command.lookup", command }),
      });
  }
}

function sendGeminiControl(message: unknown) {
  if (geminiControlQueue.length >= 256) {
    void stopVoice().catch(() => undefined);
    throw new Error("Gemini control queue exceeded its bound");
  }
  geminiControlQueue.push(JSON.stringify(message));
  void flushGeminiControl();
}

async function flushGeminiControl() {
  if (flushingGeminiControl || !thread.identity || thread.identity.provider !== "gemini") return;
  flushingGeminiControl = true;
  try {
    while (geminiControlQueue.length) {
      if (thread.identity?.provider !== "gemini") break;
      const message = geminiControlQueue[0]!;
      try {
        const sent = await Native.sendControl({ message });
        if (!sent.sent) break;
        geminiControlQueue.shift();
      } catch {
        break;
      }
    }
  } finally {
    flushingGeminiControl = false;
  }
}

async function waitForGeminiControlDrain(timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!flushingGeminiControl && geminiControlQueue.length === 0) return;
    if (Date.now() >= deadline) throw new Error("Gemini control teardown timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
function sendCommand(
  type: Parameters<typeof createAndroidCommand>[1],
  payload: unknown,
  taskId?: string,
) {
  const owner = thread.identity;
  const operation = controlSerial.then(() => {
    if (!owner || owner !== thread.identity) throw new Error("Control connection changed");
    return sendCommandNow(type, payload, taskId);
  });
  controlSerial = operation.catch(() => undefined);
  return operation;
}

function clearTask(taskId?: string) {
  actionApprovalCard.clearPending(taskId);
  draftCard.clearPending(taskId);
  if (!taskId) heldTasks.clear();
  if (taskId && activeTaskId !== taskId) return;
  if (!taskId || voiceNativeState.pending?.fence.taskId === taskId) clearVoiceNative();
  activeTaskId = undefined;
  acceptedTaskId = undefined;
  stoppingTaskId = undefined;
  updateComposer();
  pendingApproval = undefined;
  pendingQuestion = undefined;
  approval.hidden = true;
  question.hidden = true;
}

function renderQuestion(event: Extract<EventEnvelope, { type: "TaskQuestion" }>) {
  chatDrawerController.open();
  pendingQuestion = event;
  question.hidden = false;
  questionPrompt.textContent = event.payload.prompt;
  questionForm.replaceChildren();
  event.payload.questions.forEach((item, index) => {
    const fieldset = document.createElement("fieldset");
    const legend = document.createElement("legend");
    legend.textContent = item.question;
    fieldset.append(legend);
    for (const option of item.options) {
      const label = document.createElement("label");
      label.className = "question-option";
      const input = document.createElement("input");
      input.type = item.multiple ? "checkbox" : "radio";
      input.name = `question-${index}`;
      input.value = option.label;
      const copy = document.createElement("span");
      const title = document.createElement("strong");
      title.textContent = option.label;
      const description = document.createElement("small");
      description.textContent = option.description;
      copy.append(title, description);
      label.append(input, copy);
      fieldset.append(label);
    }
    if (item.custom !== false) {
      const custom = document.createElement("input");
      custom.name = `question-${index}-custom`;
      custom.placeholder = "Other answer";
      fieldset.append(custom);
    }
    questionForm.append(fieldset);
  });
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "button--primary";
  submit.textContent = "Send answer";
  questionForm.append(submit);
}

function showPendingPrompt(
  event: Extract<EventEnvelope, { type: "TaskQuestion" | "TaskApprovalRequired" }> | null,
) {
  if (event?.type === "TaskApprovalRequired" && isDaemonApprovalId(event.payload.approvalId))
    return;
  if (
    event?.type === "TaskQuestion" &&
    pendingQuestion?.eventId === event.eventId &&
    !question.hidden
  )
    return;
  if (
    event?.type === "TaskApprovalRequired" &&
    pendingApproval?.taskId === event.taskId &&
    pendingApproval?.approvalId === event.payload.approvalId &&
    !approval.hidden
  )
    return;
  pendingQuestion = undefined;
  pendingApproval = undefined;
  approval.hidden = true;
  question.hidden = true;
  if (event?.type === "TaskQuestion") renderQuestion(event);
  else if (event?.type === "TaskApprovalRequired" && event.taskId) {
    pendingApproval = { approvalId: event.payload.approvalId, taskId: event.taskId };
    approvalPrompt.textContent = event.payload.prompt;
    approval.hidden = false;
    chatDrawerController.open();
  }
  updateComposer();
}

function handleEvent(event: EventEnvelope, replay: boolean) {
  if (import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1") {
    acceptanceTaskEvents.record(event);
    if (acceptanceDurableEvents.length < 128) acceptanceDurableEvents.push(event.type);
  }
  writeSessionCursor(localStorage, event.sessionId, event.sequence);
  void sendCommand("ClientAck", { throughSequence: event.sequence }).catch(() => undefined);
  for (const row of chatProjection.rows(event)) chatTimeline.append(row);
  const started = heldTasks.apply(event);
  if (started) {
    acceptedTaskId = activeTaskId = started;
    updateComposer();
  }
  switch (event.type) {
    case "VoiceAnalysisModeChanged": {
      if (
        voiceCall.phase !== "active" ||
        activeProvider !== "openai" ||
        mediaRecovery !== undefined ||
        !thread.identity ||
        event.sessionId !== thread.identity.sessionId ||
        voiceCallMinEpoch === undefined ||
        event.connectionEpoch < voiceCallMinEpoch ||
        event.sequence <= voiceCallMinSequence
      )
        return;
      const nextActive = event.payload.active;
      if (!replay && event.payload.swap) {
        outgoingSwapMedia = openAiMedia;
        void openAiMedia?.setOutputEnabled(false).catch(() => undefined);
      }
      analysisMode.setActive(nextActive);
      if (!nextActive) analysisCompanion.clear();
      syncVoiceOrb(nextActive);
      if (replay) {
        lastAnalysisToneActive = nextActive;
      } else if (nextActive !== lastAnalysisToneActive) {
        lastAnalysisToneActive = nextActive;
        playAnalysisTransitionTone(nextActive ? "enter" : "exit", { audioContext });
      }
      if (event.payload.swap && event.payload.swapGeneration !== undefined) {
        if (replay) {
          if (
            !pendingReplayAnalysisSwap ||
            event.payload.swapGeneration > pendingReplayAnalysisSwap.generation
          ) {
            pendingReplayAnalysisSwap = {
              mode: event.payload.swap,
              generation: event.payload.swapGeneration,
            };
          }
        } else {
          pendingReplayAnalysisSwap = undefined;
          analysisSwapQueue.schedule(event.payload.swap, event.payload.swapGeneration);
        }
      } else if (!nextActive && !event.payload.swap) {
        void speakPendingOpenAiResults().catch(showError);
      }
      analysisAudioGate.setActive(nextActive);
      return;
    }
    case "UserTurnFinal":
      if (
        !replay &&
        voiceCall.phase === "active" &&
        event.source === "openai" &&
        !analysisMode.getState().active
      )
        handleVoiceNativeInput(event.payload.text);
      return;
    case "TaskProgress":
      updateComposer();
      return;
    case "TaskAccepted":
      if (!event.payload.queued) acceptedTaskId = activeTaskId = event.taskId;
      updateComposer();
      break;
    case "TaskQuestion":
    case "TaskApprovalRequired":
      if (!replay) showPendingPrompt(event);
      break;
    case "TaskCompleted":
    case "TaskFailed":
    case "TaskCancelled":
      clearTask(event.taskId);
      // A held request that ended leaves Stop to the next one.
      updateComposer();
      break;
    default:
      return;
  }
  if (!replay) void refreshCatalog().catch(() => undefined);
}

const actionApprovalCard = mountActionApprovalCard(
  $("#action-approval-root"),
  async (pending, decision) => {
    if (!thread.ready) throw new Error("Control session is not ready");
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
  },
);

function receiveActionApproval(raw: unknown) {
  const {
    sessionId,
    connectionEpoch,
    approval: card,
  } = actionApprovalControlMessageSchema.parse(raw);
  if (
    thread.identity?.sessionId !== sessionId ||
    thread.identity.connectionEpoch !== connectionEpoch
  )
    return;
  actionApprovalCard.show(card);
  if (card) chatDrawerController.open();
}

const draftCard = mountDraftCard($("#draft-card-root"), {
  async respond(pending, action) {
    if (!thread.ready) throw new Error("Control session is not ready");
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
    if (!thread.ready) throw new Error("Control session is not ready");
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

function receiveDraftCard(raw: unknown) {
  const { sessionId, connectionEpoch, draft } = draftCardControlMessageSchema.parse(raw);
  if (
    thread.identity?.sessionId !== sessionId ||
    thread.identity.connectionEpoch !== connectionEpoch
  )
    return;
  draftCard.show(draft);
  if (draft) chatDrawerController.open();
}

async function onControlMessage(raw: string) {
  const message = JSON.parse(raw) as Record<string, unknown>;
  if (
    message.type === "client.delivery" ||
    message.type === "client.delivery.batch" ||
    message.type === "client.delivery.receipt" ||
    message.type === "client.late_outcome.empty"
  ) {
    await deliveryController.handle(message);
    return;
  }
  if (message.type === "android.screen.read" || message.type === "android.screen.consumed") {
    screenShare.receive(message);
    return;
  }
  if (phoneCallLiveClient.handleMessage(message)) return;
  if (message.type === "phone_inbox.changed") {
    if (!suspended) void phoneInboxHost?.sync();
    return;
  }
  if (phoneInboxClient.handleMessage(message)) return;
  if (btwClient.handleMessage(message)) return;
  if (
    message.type === "analysis-mode.select.result" ||
    message.type === "analysis-mode.action.result"
  ) {
    const parsed = analysisSelectResultControlMessageSchema.safeParse(message);
    if (parsed.success) analysisCompanion.handleSelectResult(parsed.data);
    return;
  }
  if (analysisModeControl.handleResult(message)) return;
  if (message.type === "gemini.tool.result" || message.type === "gemini.standing-instructions") {
    geminiHost?.acceptControl(message);
    return;
  }
  if (message.type === "camera.owner_profile.changed") {
    liveCamera.invalidateOwnerProfile();
    return;
  }
  if (message.type === "session") {
    if (acceptanceStartupEvents.length < 64) acceptanceStartupEvents.push("session");
    const next = owningClientSessionSchema.parse(message);
    if (!thread.acceptSession(next)) return;
    const preserveBackgroundResume = isVerifiedPhoneInboxBackgroundResume({
      background: phoneInboxBackgroundSession,
      next,
      enrolled,
      isIPad,
      androidDeviceId,
    });
    phoneInboxBackgroundSession = undefined;
    setActiveAssistantName(next.persona.displayName, next.persona.id);
    planChecklist.setSession(next.sessionId, null, String(next.connectionEpoch));
    openAiMedia?.resumeControl(next);
    prewarm.resumeControl(next);
    if (
      openAiSignalingIdentity &&
      next.provider === "openai" &&
      next.sessionId === openAiSignalingIdentity.sessionId &&
      next.connectionEpoch > openAiSignalingIdentity.connectionEpoch
    ) {
      openAiSignalingIdentity = {
        sessionId: next.sessionId,
        connectionEpoch: next.connectionEpoch,
      };
    }
    stagedGeminiSnapshot = undefined;
    lastGeminiContextDelivery = undefined;
    pendingGeminiSessionIdentity = undefined;
    clearVoiceNative();
    clearWorkStatus();
    void readWorkStatus().catch(showError);
    deactivatePhoneInbox("Control session changed.", {
      clearNotifications: !preserveBackgroundResume,
    });
    if (thread.ready) void phoneInboxHost?.sync().then(consumePendingPhoneInboxAction);
    void phoneCallPanel.refresh();
    void flushGeminiControl();
    if (next.provider === "gemini" && voiceCall.phase === "connecting") {
      pendingGeminiSessionIdentity = next;
      void readGeminiStartupContext(next).catch((error) => {
        if (
          pendingGeminiSessionIdentity?.sessionId === next.sessionId &&
          pendingGeminiSessionIdentity.connectionEpoch === next.connectionEpoch
        ) {
          thread.disconnect(error instanceof Error ? error.message : "Context read failed");
          deactivatePhoneInbox("Control disconnected.");
        }
      });
    }
    return;
  }
  if (message.type === "action.approval") {
    receiveActionApproval(message);
    return;
  }
  if (message.type === "draft.card") {
    receiveDraftCard(message);
    return;
  }
  if (message.type === "voice.draft") {
    receiveVoiceNativeDraft(message.draft);
    return;
  }
  if (message.type === "standing_instructions.changed") {
    document.dispatchEvent(new Event("overseer-standing-instructions-changed"));
    return;
  }
  if (message.type === "PluginsChanged") {
    const parsed = pluginsChangedControlMessageSchema.parse(message);
    document.dispatchEvent(new CustomEvent("overseer-plugins-changed", { detail: parsed }));
    return;
  }
  if (message.type === "session.plan") {
    const parsed = sessionPlanControlMessageSchema.parse(message);
    planChecklist.updatePlan(parsed.sessionId, parsed.plan);
    return;
  }
  if (message.type === "CallCostUpdated") {
    const parsed = callCostUpdatedControlMessageSchema.parse(message);
    document.dispatchEvent(new CustomEvent("overseer-usage-updated", { detail: parsed }));
    return;
  }
  if (message.type === "analysis-mode.readout") {
    const parsed = analysisReadoutControlMessageSchema.parse(message);
    const activeSessionId = thread.identity?.sessionId ?? thread.target?.sessionId;
    if (
      activeSessionId &&
      parsed.sessionId === activeSessionId &&
      (parsed.connectionEpoch === undefined ||
        !thread.identity ||
        parsed.connectionEpoch === thread.identity.connectionEpoch)
    ) {
      analysisAudioGate.allowReadout({
        ...(parsed.analysisEpoch !== undefined ? { analysisEpoch: parsed.analysisEpoch } : {}),
        querySeq: parsed.querySeq,
        ...(parsed.action !== undefined ? { action: parsed.action } : {}),
      });
    }
    return;
  }
  if (message.type === "analysis-mode.companion") {
    const parsed = analysisCompanionControlMessageSchema.parse(message);
    if (
      voiceCall.phase === "active" &&
      activeProvider === "openai" &&
      mediaRecovery === undefined &&
      thread.identity &&
      parsed.sessionId === thread.identity.sessionId &&
      (parsed.connectionEpoch === undefined ||
        parsed.connectionEpoch === thread.identity.connectionEpoch)
    ) {
      analysisCompanion.applyMessage(parsed);
    }
    return;
  }
  if (message.type === "voice_call_ended") {
    const parsed = voiceCallEndedControlMessageSchema.parse(message);
    const activeSessionId = thread.identity?.sessionId ?? thread.target?.sessionId;
    if (!activeSessionId || parsed.sessionId !== activeSessionId) return;
    if (
      parsed.connectionEpoch !== undefined &&
      thread.identity &&
      parsed.connectionEpoch !== thread.identity.connectionEpoch
    )
      return;
    if (voiceCall.phase !== "active" && voiceCall.phase !== "connecting") return;
    if (parsed.waitForPlayback && activeProvider === "gemini") {
      scheduleGeminiVoiceEnd(voiceCall.generation);
    } else {
      void finishConversation().catch(showError);
    }
    return;
  }
  if (message.type === "event") {
    const event = parseEventEnvelope(message.event);
    const replay = message.replay === true;
    if (thread.acceptEvent(event, replay)) {
      handleEvent(event, replay);
      if (!replay && event.type === "SessionReady" && "pendingPrompt" in message) {
        const prompt = message.pendingPrompt ? parseEventEnvelope(message.pendingPrompt) : null;
        if (
          prompt === null ||
          (prompt.sessionId === event.sessionId &&
            (prompt.type === "TaskApprovalRequired" || prompt.type === "TaskQuestion"))
        ) {
          showPendingPrompt(prompt);
        }
      }
      if (!replay && event.type === "SessionReady" && thread.identity) {
        if (voiceCall.phase === "idle" && thread.identity.provider === "openai") {
          schedulePrewarmOpenAiMedia(thread.identity);
        } else if (voiceCall.phase === "active" && openAiMedia?.sessionStarted) {
          liveVideoStatsPublisher.sync();
        }
      }
    }
  } else if (message.type === "command" && typeof message.commandId === "string") {
    commandReceipts.accept(message.commandId, message.duplicate === true, message.outcome);
  } else if (message.type === "error") {
    const recoveryError = message.error as { message?: unknown } | undefined;
    const failure = new Error(
      typeof recoveryError?.message === "string" ? recoveryError.message : "Control request failed",
    );
    rejectPendingLateOutcomeRequests(failure.message);
    // An error before the session frame is the daemon refusing the start or resume itself.
    if (thread.opening) {
      thread.disconnect(failure.message);
      deactivatePhoneInbox("Control disconnected.");
    }
    const error = message.error as { message?: string } | undefined;
    const errorMessage = error?.message ?? "Request failed";
    if (
      import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1" &&
      acceptanceStartupEvents.length < 64
    )
      acceptanceStartupEvents.push(`control-error:${errorMessage}`);
    if (
      typeof message.commandId !== "string" ||
      !commandReceipts.reject(message.commandId, errorMessage)
    )
      chatTimeline.append({ role: "error", text: errorMessage });
  }
}

function updateMeter() {
  const speaking = document.documentElement.dataset.activity === "speaking";
  voiceOrb.setAudioBands(readVoiceOrbBands(speaking ? playbackAnalyser : analyser));
  analyserFrame = requestAnimationFrame(updateMeter);
}

function syncGeminiMeter() {
  if (voiceOrb.visible && geminiHost) {
    analyserFrame ??= requestAnimationFrame(updateMeter);
  } else if (analyserFrame !== undefined) {
    cancelAnimationFrame(analyserFrame);
    analyserFrame = undefined;
  }
}

function startOpenAiMeter(media: AndroidOpenAiMedia, farewell?: SpokenFarewell) {
  let reading = false;
  openAiMeterTimer = window.setInterval(async () => {
    if (reading || !media.sessionStarted || (!voiceOrb.visible && !farewell?.pending)) return;
    reading = true;
    try {
      const stats = await media.stats({ includeVideoStats: false });
      if (!media.sessionStarted) return;
      const assistantSpeaking = document.documentElement.dataset.activity === "speaking";
      if (!voiceOrb.visible) return;
      const level = assistantSpeaking ? stats.outputLevel : stats.inputLevel;
      voiceOrb.setAudioBands({ low: level, mid: level, high: level, overall: level });
    } catch (error) {
      if (media.sessionStarted) showError(error);
    } finally {
      reading = false;
    }
  }, 250);
}

function captureMicrophone() {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
}

async function restoreMicrophone(change: number) {
  const previous = microphone;
  const context = audioContext;
  const meter = analyser;
  if (voiceCall.phase === "ending" || voiceCall.phase === "idle" || !previous || !context || !meter)
    return;
  const current = () => focusChange === change && microphone === previous;

  // Android can restore focus while the original WebView capture stays silent.
  previous.getTracks().forEach((track) => track.stop());
  let fresh: MediaStream | undefined;
  try {
    fresh = await captureMicrophone();
    if (!current()) return;
    const [track] = fresh.getAudioTracks();
    if (!track) throw new Error("Android did not return a microphone track");
    track.enabled = false;
    microphoneInput?.disconnect();
    microphoneInput = context.createMediaStreamSource(fresh);
    microphoneInput.connect(meter);
    if (geminiProcessor) microphoneInput.connect(geminiProcessor);
    microphone = fresh;
    fresh = undefined;
    callAudio.applyMute();
  } catch (error) {
    if (focusChange !== change) return;
    await stopVoice();
    throw error;
  } finally {
    fresh?.getTracks().forEach((track) => track.stop());
  }
}

type OpenAiMediaStage = {
  stage: string;
  trackReadyState: MediaStreamTrackState;
  transceiverDirection: RTCRtpTransceiverDirection;
  transceiverCurrentDirection: string | null;
  localAudioDirection: string | null;
  remoteAudioDirection: string | null;
};

function clearPendingVoiceEnd() {
  if (pendingVoiceEndTimer !== undefined) {
    clearTimeout(pendingVoiceEndTimer);
    pendingVoiceEndTimer = undefined;
  }
}

function scheduleGeminiVoiceEnd(generation: number) {
  clearPendingVoiceEnd();
  const startedAt = Date.now();
  let sawBusy = false;
  let quietSince: number | undefined;
  const check = () => {
    pendingVoiceEndTimer = undefined;
    if (!voiceCall.isCurrent(generation) || activeProvider !== "gemini") return;
    const now = Date.now();
    const busy = Boolean(geminiHost?.awaitingOutputCompletion) || geminiSources.size > 0;
    if (now - startedAt >= 8_000) {
      void finishConversation().catch(showError);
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
        void finishConversation().catch(showError);
        return;
      }
      pendingVoiceEndTimer = window.setTimeout(check, 100);
      return;
    }
    quietSince ??= now;
    if (now - quietSince >= 600) {
      void finishConversation().catch(showError);
      return;
    }
    pendingVoiceEndTimer = window.setTimeout(check, 100);
  };
  pendingVoiceEndTimer = window.setTimeout(check, 100);
}

function startSpokenFarewell(generation: number, isPlaybackActive: () => boolean) {
  spokenFarewell?.close();
  const farewell = new SpokenFarewell(
    () => {
      if (voiceCall.isCurrent(generation) && spokenFarewell === farewell)
        void finishConversation().catch(showError);
    },
    isPlaybackActive,
    {
      locale: thread.identity?.persona.language,
      assistantName: assistantNameForPersona(
        thread.identity?.persona.id,
        thread.identity?.persona.displayName,
      ),
    },
  );
  spokenFarewell = farewell;
  return farewell;
}

async function startOpenAiMedia(
  current: OwningClientSession,
  generation: number,
  callId: string,
  replacing = false,
  swap?: { mode: "enter" | "exit"; generation: number; signal?: AbortSignal },
) {
  if (!replacing) {
    analysisSwapQueue.reset();
    pendingReplayAnalysisSwap = undefined;
  }
  activeOpenAiGeneration = generation;
  activeOpenAiCallId = callId;
  const acceptance = import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1";
  const stages: OpenAiMediaStage[] = [];
  const isCurrent = () =>
    voiceCall.isCurrent(generation) &&
    thread.target?.sessionId === current.sessionId &&
    thread.target.provider === "openai" &&
    !swap?.signal?.aborted;
  let wasStandby = false;
  const speaking = new LiveSpeakingState((next) => {
    if (!isCurrent() || liveSpeaking !== speaking) return;
    analysisAudioGate.handleSpeakingChanged(next);
    interruptButton.disabled = next === "standby";
    if (next === "standby") {
      wasStandby = true;
      void liveCamera.onStandby();
    } else if (wasStandby) {
      wasStandby = false;
      void liveCamera.syncAvailability();
    }
    setActivity(next);
  });
  liveSpeaking = speaking;
  if (acceptance && !replacing) {
    acceptanceProviderEvents.length = 0;
    acceptanceDurableEvents.length = 0;
    acceptanceOpenAiOracle.acknowledgementAudioNonEmpty = false;
    acceptanceOpenAiOracle.acknowledgementPlaybackCompleted = false;
    acceptanceOpenAiOracle.executionRequestedAfterPlayback = false;
    acceptanceOpenAiOracle.acknowledgementCount = 0;
    acceptanceOpenAiOracle.internalArchitectureLeaked = false;
    acceptanceOpenAiOracle.terminalResultSpoken = false;
  }
  const surface: CallConnectSurface = isIPad ? "ios" : "android";
  const tapAtMs = performance.now();
  const buildLiveCallbacks = (targetRef: {
    media?: AndroidOpenAiMedia;
    farewell?: SpokenFarewell;
  }) => ({
    current: isCurrent,
    event(value: Record<string, unknown>) {
      const target = targetRef.media;
      if (!target) return;
      if (acceptance && typeof value.type === "string" && acceptanceProviderEvents.length < 256)
        acceptanceProviderEvents.push(value.type);
      if (value.type === "session.started") {
        interruptButton.disabled = false;
        setSessionConnection("Connected");
        if (!analysisMode.getState().active) void speakPendingOpenAiResults().catch(showError);
        setActivity("listening");
      } else if (value.type === "error") {
        const failure = value.error as { message?: unknown } | undefined;
        chatTimeline.append({
          role: "error",
          text:
            typeof failure?.message === "string"
              ? failure.message
              : "The voice call reported an error",
        });
      } else if (value.type === "session.closed") {
        if (openAiMedia === target && !analysisSwapQueue.isSwapping()) {
          screenShare.clear();
          void liveCamera.onDisconnected();
        }
        targetRef.farewell?.close();
      }
      if (target.sessionStarted) {
        speaking.handle(value);
        analysisAudioGate.handleRealtimeEvent(value);
        if (!analysisMode.getState().active) {
          if (value.type === "session.input_audio.speech_started")
            targetRef.farewell?.speechStarted();
          if (typeof value.delta === "string") {
            if (value.type === "session.input_transcript.delta")
              targetRef.farewell?.hear("user", value.delta, value.start_ms);
            if (value.type === "session.output_transcript.delta")
              targetRef.farewell?.hear("assistant", value.delta, value.end_ms);
          }
        }
      }
    },
    disconnected() {
      const target = targetRef.media;
      if (!target) return;
      if (openAiMedia === target && !analysisSwapQueue.isSwapping()) {
        screenShare.clear();
        void liveCamera.onDisconnected();
      }
      targetRef.farewell?.close();
      interruptButton.disabled = true;
      if (
        target.negotiated &&
        openAiMedia === target &&
        voiceCall.phase === "active" &&
        !analysisSwapQueue.isSwapping()
      ) {
        setSessionConnection("Reconnecting voice");
        analysisAudioGate.reset();
        outgoingSwapMedia = undefined;
        lastAnalysisToneActive = false;
        analysisModeControl.rejectPending("Voice call is reconnecting");
        analysisMode.setCallRunning(false);
        syncVoiceOrb(false);
        mediaRecovery ??= {
          sessionId: current.sessionId,
          generation,
          callId,
          busy: false,
          attempts: 0,
        };
        void recoverOpenAiMedia().catch(showError);
      } else if (!mediaRecovery && !analysisSwapQueue.isSwapping()) {
        void stopVoice()
          .then(() => showError(new Error("OpenAI voice disconnected")))
          .catch(showError);
      }
    },
    stage: acceptance
      ? (stage: string, stats: NativeMediaStats) =>
          stages.push({
            stage,
            trackReadyState: stats.track.readyState,
            transceiverDirection: stats.transceiver.direction,
            transceiverCurrentDirection: stats.transceiver.currentDirection,
            localAudioDirection: stats.localAudioDirection,
            remoteAudioDirection: stats.remoteAudioDirection,
          })
      : undefined,
  });
  let instantFallbackReason: string | undefined;
  if (!replacing && !swap) {
    const warmRef: { media?: AndroidOpenAiMedia; farewell?: SpokenFarewell } = {};
    const adoption = await prewarm.tryActivateWarmed({
      session: current,
      callId,
      tapAtMs,
      supportsAnalysisSwap: true,
      isCurrent,
      assertCurrent: () => {
        if (!isCurrent()) throw new Error("OpenAI voice startup was cancelled");
      },
      getInputEnabled: () => callAudio.inputEnabled,
      getOutputEnabled: () => !analysisAudioGate.isMuted(),
      installPendingCleanup: (cleanup) => pendingMedia.install(cleanup),
      clearPendingCleanup: (cleanup) => pendingMedia.clear(cleanup),
      endRemoteCall: (options) => Native.endOpenAiCall(options),
      onBeforeCommit: (candidate, identity) => {
        openAiSignalingIdentity = identity;
        openAiPeerGeneration += 1;
        openAiMedia = warmRef.media = candidate;
        outgoingSwapMedia = undefined;
        candidate.rebindActiveHooks(buildLiveCallbacks(warmRef));
      },
      onRollbackCommitFailure: (candidate) => {
        if (openAiMedia !== candidate) return;
        openAiMedia = undefined;
        openAiSignalingIdentity = undefined;
      },
      onRecoveryClaim: (identity) => {
        openAiSignalingIdentity = identity;
      },
    });
    voiceCall.assertCurrent(generation);
    if (!isCurrent()) throw new Error("OpenAI voice startup was cancelled");
    if (adoption.status === "activated") {
      const { media } = adoption;
      warmRef.farewell = startSpokenFarewell(generation, () => media.playbackActive);
      startOpenAiMeter(media, warmRef.farewell);
      liveVideoStatsPublisher.onPeerChanged();
      return media;
    }
    instantFallbackReason = adoption.fallbackReason;
  }
  const directRef: { media?: AndroidOpenAiMedia; farewell?: SpokenFarewell } = {};
  const liveCallbacks = buildLiveCallbacks(directRef);
  const media = new AndroidOpenAiMedia(
    replacing ? crypto.randomUUID() : callId,
    current,
    {
      ...liveCallbacks,
      controlSession: () => thread.identity,
      surface,
      ...(!nativeInstantConnectHooks.instantConnectUnsupported
        ? {
            warmConnection: nativeInstantConnectHooks.warmConnection,
            activateConnection: nativeInstantConnectHooks.activateConnection,
            revokeConnection: nativeInstantConnectHooks.revokeConnection,
          }
        : {}),
      ...(!nativeInstantConnectHooks.latencyTelemetryUnsupported
        ? { reportLatency: nativeInstantConnectHooks.reportLatency }
        : {}),
      signal: (options) => {
        openAiSignalingIdentity = {
          sessionId: options.sessionId,
          connectionEpoch: options.connectionEpoch,
        };
        const post = () =>
          Native.createOpenAiCall({
            ...options,
            voiceCallId: callId,
            supportsAnalysisSwap: true,
            ...(swap ? { analysisSwap: swap.mode, swapGeneration: swap.generation } : {}),
          });
        return replacing
          ? voiceCall.signalReplacement(
              generation,
              post,
              (reason) => {
                void stopVoice()
                  .then(() => showError(reason))
                  .catch(showError);
              },
              isCurrent,
            )
          : post();
      },
    },
    undefined,
    callId,
  );
  directRef.media = media;
  const farewell =
    swap?.mode === "enter"
      ? undefined
      : startSpokenFarewell(generation, () => media.playbackActive);
  directRef.farewell = farewell;
  openAiPeerGeneration += 1;
  openAiMedia = media;
  outgoingSwapMedia = undefined;
  const cleanup = () => {
    farewell?.close();
    return media.close();
  };
  const onSwapAbort = () => {
    void cleanup().catch(() => {});
  };
  swap?.signal?.addEventListener("abort", onSwapAbort, { once: true });
  pendingMedia.install(cleanup);
  try {
    const enabled = callAudio.inputEnabled;
    await media.connect(
      import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_OPENAI_SENDONLY === "1",
      enabled,
      acceptance,
      activeAndroidOutputGain(current),
      true,
      {
        tapAtMs,
        connectMode: instantFallbackReason ? "instant_connect_fallback" : "direct",
        ...(instantFallbackReason ? { fallbackReason: instantFallbackReason } : {}),
      },
    );
    if (enabled !== callAudio.inputEnabled) await media.setInputEnabled(callAudio.inputEnabled);
    if (analysisAudioGate.isMuted()) await media.setOutputEnabled(false);
    voiceCall.assertCurrent(generation);
    if (acceptance) {
      delete window.overseerAndroidAcceptanceTeardown;
      window.overseerAndroidOpenAiAcceptance = {
        providerEvents: acceptanceProviderEvents,
        durableEvents: acceptanceDurableEvents,
        taskEvents: () => acceptanceTaskEvents.snapshot(),
        spokenOracle: () => ({ ...acceptanceOpenAiOracle }),
        mediaStages: () => stages.map((stage) => Object.assign({}, stage)),
        async mediaStats() {
          const [stats, androidAudio] = await Promise.all([
            media.stats(),
            Native.getAudioDiagnostics(),
          ]);
          return { ...stats, controlStartupMs: voiceStartupMs, androidAudio };
        },
        requestLateOutcome,
      };
    }
    startOpenAiMeter(media, farewell);
    liveVideoStatsPublisher.onPeerChanged(swap?.generation);
    return media;
  } catch (error) {
    await cleanup();
    throw error;
  } finally {
    swap?.signal?.removeEventListener("abort", onSwapAbort);
    pendingMedia.clear(cleanup);
  }
}

function armMediaRecoveryAfterSwap(generation: number, callId: string): boolean {
  const sessionId =
    thread.identity?.sessionId ?? thread.target?.sessionId ?? openAiSignalingIdentity?.sessionId;
  if (
    !sessionId ||
    voiceCall.phase !== "active" ||
    activeProvider !== "openai" ||
    mediaRecovery !== undefined ||
    !voiceCall.isCurrent(generation)
  )
    return false;
  mediaRecovery = {
    sessionId,
    generation,
    callId,
    busy: false,
    attempts: 0,
  };
  void recoverOpenAiMedia().catch(showError);
  return true;
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

const analysisSwapQueue = createAnalysisModeSwapQueue({
  async perform(ctx) {
    const session = thread.identity;
    const callId = activeOpenAiCallId;
    const generation = activeOpenAiGeneration;
    if (
      voiceCall.phase !== "active" ||
      activeProvider !== "openai" ||
      mediaRecovery !== undefined ||
      !thread.ready ||
      !session ||
      !callId ||
      !voiceCall.isCurrent(generation)
    )
      return;
    liveVideoStatsPublisher.beginSwap();
    // Close farewell and outgoing native WebRTC peer cleanly without touching CallAudio, camera, or UI status.
    spokenFarewell?.close();
    spokenFarewell = undefined;
    liveSpeaking?.close();
    clearInterval(openAiMeterTimer);
    openAiMeterTimer = undefined;
    openAiPeerGeneration += 1;
    await openAiMedia?.close();
    if (!ctx.isCurrent() || voiceCall.phase !== "active" || !voiceCall.isCurrent(generation))
      return;
    if (mediaRecovery !== undefined) return;
    if (!thread.identity) {
      // Control WS dropped after closing the outgoing peer; arm recovery using persistent thread.target.
      armMediaRecoveryAfterSwap(generation, callId);
      return;
    }
    const maxAttempts = ctx.mode === "exit" ? 3 : 2;
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) {
        await waitAbortable(attempt === 1 ? 400 : 1_000, ctx.signal);
        if (!ctx.isCurrent() || voiceCall.phase !== "active" || !voiceCall.isCurrent(generation))
          return;
        if (mediaRecovery !== undefined) return;
        if (!thread.identity) {
          armMediaRecoveryAfterSwap(generation, callId);
          return;
        }
      }
      try {
        const replacement = await startOpenAiMedia(thread.identity, generation, callId, true, {
          mode: ctx.mode,
          generation: ctx.generation,
          signal: ctx.signal,
        });
        if (!ctx.isCurrent() || voiceCall.phase !== "active" || !voiceCall.isCurrent(generation)) {
          await replacement.close().catch(() => {});
          return;
        }
        if (!replacement.sessionStarted) {
          await replacement.close().catch(() => {});
          throw new Error("Swapped voice peer disconnected");
        }
        return;
      } catch (error) {
        lastError = error;
        if (!ctx.isCurrent() || voiceCall.phase !== "active" || !voiceCall.isCurrent(generation))
          return;
      }
    }
    throw lastError ?? new Error("Analysis mode swap failed");
  },
  onError(error) {
    const callId = activeOpenAiCallId;
    const generation = activeOpenAiGeneration;
    if (callId && armMediaRecoveryAfterSwap(generation, callId)) return;
    showError(error);
  },
});

// Keep the microphone service, mute state and T3 thread through a provider transport failure.
// Control replay wakes a waiting repair. Only a confirmed close may precede the replacement POST.
async function recoverOpenAiMedia() {
  const repair = mediaRecovery;
  const session = thread.identity;
  if (
    !repair ||
    repair.busy ||
    !thread.ready ||
    !session ||
    session.sessionId !== repair.sessionId ||
    !voiceCall.isCurrent(repair.generation)
  )
    return;
  repair.busy = true;
  analysisSwapQueue.reset();
  analysisAudioGate.reset();
  outgoingSwapMedia = undefined;
  lastAnalysisToneActive = false;
  pendingReplayAnalysisSwap = undefined;
  clearTimeout(repair.retry);
  analysisModeControl.rejectPending("Voice call is reconnecting");
  analysisMode.setCallRunning(false);
  analysisCompanion.clear();
  syncVoiceOrb(false);
  try {
    liveSpeaking?.close();
    clearInterval(openAiMeterTimer);
    openAiMeterTimer = undefined;
    openAiPeerGeneration += 1;
    await openAiMedia?.close();
    if (repair !== mediaRecovery || thread.identity !== session) return;
    await Native.endOpenAiCall({
      sessionId: session.sessionId,
      connectionEpoch: session.connectionEpoch,
      voiceCallId: repair.callId,
      reason: "media-recovery",
    });
    if (repair !== mediaRecovery || thread.identity !== session) return;
    voiceCallMinEpoch = session.connectionEpoch;
    voiceCallMinSequence = thread.sequence;
    const replacement = await startOpenAiMedia(session, repair.generation, repair.callId, true);
    if (repair !== mediaRecovery) return;
    if (!replacement.sessionStarted) throw new Error("Replacement voice peer disconnected");
    mediaRecovery = undefined;
    if (voiceCall.phase === "active" && activeProvider === "openai") {
      analysisMode.setCallRunning(true);
    }
    void liveCamera.syncAvailability();
  } catch (error) {
    if (
      repair !== mediaRecovery ||
      thread.identity !== session ||
      !voiceCall.isCurrent(repair.generation)
    )
      return;
    if (repair.attempts < 3) {
      repair.retry = setTimeout(
        () => void recoverOpenAiMedia().catch(showError),
        1000 * 2 ** repair.attempts++,
      );
      return;
    }
    await stopVoice();
    throw error;
  } finally {
    repair.busy = false;
    if (repair === mediaRecovery && thread.identity !== session && thread.ready)
      void recoverOpenAiMedia().catch(showError);
  }
}

async function startGeminiMedia(
  current: AndroidControlIdentity & Pick<OwningClientSession, "livePersona">,
  startupGeneration: number,
  logicalCallId: string,
) {
  const reconstruction = stagedGeminiSnapshot;
  if (
    !reconstruction ||
    reconstruction.delivery.voiceSessionId !== current.sessionId ||
    reconstruction.delivery.connectionEpoch !== current.connectionEpoch
  )
    throw new Error("Gemini context snapshot is required for a fresh call");
  stagedGeminiSnapshot = undefined;
  let nextStream: MediaStream | undefined;
  let nextContext: AudioContext | undefined;
  let nextMeter: AnalyserNode | undefined;
  let nextProcessor: ScriptProcessorNode | undefined;
  let nextHost: AndroidGeminiHost | undefined;
  let farewell: SpokenFarewell | undefined;
  const cleanup = async () => {
    farewell?.close();
    nextHost?.close();
    nextHost = undefined;
    nextProcessor?.disconnect();
    nextProcessor = undefined;
    nextStream?.getTracks().forEach((track) => track.stop());
    nextStream = undefined;
    const context = nextContext;
    nextContext = undefined;
    nextMeter = undefined;
    await context?.close().catch(() => undefined);
  };
  pendingMedia.install(cleanup);
  try {
    nextStream = await captureMicrophone();
    voiceCall.assertCurrent(startupGeneration);
    nextContext = new AudioContext();
    await nextContext.resume();
    voiceCall.assertCurrent(startupGeneration);
    const input = nextContext.createMediaStreamSource(nextStream);
    nextMeter = nextContext.createAnalyser();
    nextMeter.fftSize = 512;
    input.connect(nextMeter);
    const outputMeter = nextContext.createAnalyser();
    outputMeter.fftSize = 512;
    outputMeter.connect(nextContext.destination);
    nextProcessor = nextContext.createScriptProcessor(4096, 1, 1);
    const silent = nextContext.createGain();
    silent.gain.value = 0;
    input.connect(nextProcessor);
    nextProcessor.connect(silent).connect(nextContext.destination);
    const authorization = await Native.createGeminiEphemeralToken(current);
    voiceCall.assertCurrent(startupGeneration);
    acceptanceProviderEvents.length = 0;
    acceptanceDurableEvents.length = 0;
    nextHost = new AndroidGeminiHost({
      token: authorization.token,
      model: authorization.model,
      logicalCallId,
      initialHistory: reconstruction.history,
      systemInstruction:
        current.livePersona.provider === "gemini"
          ? current.livePersona.systemInstruction
          : (() => {
              throw new Error("Gemini persona configuration is unavailable");
            })(),
      voice: current.livePersona.provider === "gemini" ? current.livePersona.voice : "",
      sendControl: sendGeminiControl,
      onProviderEvent: (event) => {
        if (event.kind === "turn-released")
          farewell?.completeTurn(event.hangupRequested ? event.turn.input : undefined);
        if (event.kind === "output-resumed") farewell?.resumeOutput();
        if (event.kind === "server-content" && event.turnComplete && !event.interrupted)
          farewell?.completeOutput();
        if (event.kind === "input-transcript") handleVoiceNativeInput(event.text);
        if (
          event.kind === "server-content" &&
          event.turnComplete &&
          !event.interrupted &&
          voiceNativePlaybackActive &&
          event.turn.turn === voiceNativePlaybackTurn
        ) {
          voiceNativePlaybackActive = false;
          voiceNativeState = markVoiceNativePlaybackEnded(
            voiceNativeState,
            ++voiceNativeSpeechEpoch,
          );
          renderVoiceNativeDraft();
        }
        if (event.kind === "error" || event.kind === "closed") {
          voiceNativePlaybackActive = false;
          voiceNativePlaybackTurn = undefined;
          voiceNativeState = clearVoiceNativeState();
          renderVoiceNativeDraft();
        }
        if (import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1") {
          const label =
            event.kind === "closed"
              ? `closed:${event.code ?? "none"}`
              : event.kind === "error"
                ? `error:${event.code}`
                : event.kind === "server-content" && event.turnComplete
                  ? "server-content:turn-complete"
                  : event.kind === "server-content" && event.generationComplete
                    ? "server-content:generation-complete"
                    : event.kind === "server-content" && event.audio.length > 0
                      ? "server-content:audio"
                      : event.kind;
          if (acceptanceProviderEvents.length < 256) acceptanceProviderEvents.push(label);
        }
      },
      onEvent(event) {
        if (!voiceCall.isCurrent(startupGeneration)) return;
        if (event.type === "ready") {
          farewell = startSpokenFarewell(
            startupGeneration,
            () => !!nextHost?.awaitingOutputCompletion || geminiSources.size > 0,
          );
          setSessionConnection("Connected");
          setActivity("listening");
        } else if (event.type === "reconnecting") {
          farewell?.close();
          setSessionConnection("Reconnecting");
          setActivity("connecting");
        } else if (event.type === "interrupted") {
          farewell?.reset();
          voiceNativePlaybackActive = false;
          voiceNativePlaybackTurn = undefined;
          voiceNativeState = clearVoiceNativeState();
          renderVoiceNativeDraft();
          stopGeminiPlayback();
          setActivity("listening");
        } else if (event.type === "transcript") {
          farewell?.hear(event.role, event.text);
        } else if (event.type === "closed") {
          farewell?.close();
          void stopVoice(false)
            .then(() => showError(new Error(event.reason)))
            .catch(showError);
        } else if (event.type === "audio") playGeminiAudio(event.data, outputMeter);
      },
    });
    nextProcessor.onaudioprocess = (event) => {
      if (import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1") {
        acceptanceCaptureCounts.nativeCallbacks += 1;
        const samples = event.inputBuffer.getChannelData(0);
        for (const sample of samples)
          acceptanceCaptureCounts.maxAmplitude = Math.max(
            acceptanceCaptureCounts.maxAmplitude,
            Math.abs(sample),
          );
      }
      if (geminiHost !== nextHost || acceptanceInjecting) return;
      try {
        const forwarded = forwardGeminiCapture(
          nextHost,
          event.inputBuffer.getChannelData(0),
          nextContext!.sampleRate,
        );
        if (import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1") {
          if (forwarded) acceptanceCaptureCounts.microphoneForwarded += 1;
          else acceptanceCaptureCounts.microphoneBlocked += 1;
        }
      } catch (error) {
        showError(error);
      }
    };
    await nextHost.start();
    voiceCall.assertCurrent(startupGeneration);
    pendingMedia.clear(cleanup);
    microphone = nextStream;
    microphoneInput = input;
    audioContext = nextContext;
    analyser = nextMeter;
    playbackAnalyser = outputMeter;
    geminiProcessor = nextProcessor;
    geminiHost = nextHost;
    geminiPlaybackAt = nextContext.currentTime;
    if (import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1") {
      const host = nextHost;
      delete window.overseerAndroidAcceptanceTeardown;
      for (const key of Object.keys(acceptanceCaptureCounts) as Array<
        keyof typeof acceptanceCaptureCounts
      >)
        acceptanceCaptureCounts[key] = 0;
      window.overseerAndroidAcceptance = {
        persona:
          current.livePersona.provider === "gemini"
            ? {
                id: thread.identity!.persona.id,
                revision: thread.identity!.persona.revision,
                displayName: thread.identity!.persona.displayName,
                provider: "gemini",
                voice: current.livePersona.voice,
                promptHash: current.livePersona.promptHash,
              }
            : (() => {
                throw new Error("Gemini persona acceptance configuration is unavailable");
              })(),
        states: ["listening"],
        providerEvents: acceptanceProviderEvents,
        durableEvents: acceptanceDurableEvents,
        captureReady: () => ({
          trackLive:
            microphone?.getAudioTracks().some((track) => track.readyState === "live") ?? false,
          contextRunning: nextContext?.state === "running",
          processorAttached: typeof nextProcessor?.onaudioprocess === "function",
        }),
        captureCounts: () => ({ ...acceptanceCaptureCounts }),
        startContinuousCapture: (inputRate) => {
          if (!Number.isInteger(inputRate) || inputRate < 16_000 || inputRate > 96_000)
            throw new Error("Invalid fixture sample rate");
          if (acceptanceCaptureTimer !== undefined)
            throw new Error("Continuous fixture capture is already running");
          acceptanceInjecting = true;
          const silence = new Float32Array(inputRate / 10);
          acceptanceCaptureTimer = window.setInterval(() => {
            if (acceptanceFixtureSpeaking || geminiHost !== host) return;
            acceptanceCaptureCounts.continuousAttempts += 1;
            try {
              if (forwardGeminiCapture(host, silence, inputRate))
                acceptanceCaptureCounts.continuousForwarded += 1;
              else acceptanceCaptureCounts.continuousBlocked += 1;
            } catch {
              acceptanceCaptureCounts.forwardFailures += 1;
              // The real capture callback also survives transient transport unavailability.
            }
          }, 100);
        },
        simulateTransportDrop: () => host.simulateTransportDropForAcceptance(),
        hasSafeCheckpoint: () => host.hasSafeCheckpointForAcceptance(),
        finishFixture: () => {
          if (acceptanceCaptureTimer !== undefined) clearInterval(acceptanceCaptureTimer);
          acceptanceCaptureTimer = undefined;
          acceptanceFixtureSpeaking = false;
          acceptanceInjecting = false;
        },
        async injectCapturePcm16(chunks, inputRate, intervalMs = 100) {
          if (chunks.length === 0 || chunks.length > 600) throw new Error("Invalid fixture chunks");
          if (!Number.isInteger(inputRate) || inputRate < 16_000 || inputRate > 96_000)
            throw new Error("Invalid fixture sample rate");
          if (acceptanceCaptureTimer === undefined)
            throw new Error("Continuous fixture capture is not running");
          acceptanceFixtureSpeaking = true;
          const silence = btoa("\0".repeat((inputRate / 10) * 2));
          try {
            for (const chunk of [...chunks, ...Array<string>(20).fill(silence)]) {
              if (geminiHost !== host) throw new Error("Acceptance host is no longer current");
              if (forwardGeminiCapture(host, decodePcm16(chunk), inputRate))
                acceptanceCaptureCounts.fixtureForwarded += 1;
              else acceptanceCaptureCounts.fixtureBlocked += 1;
              await new Promise((resolve) => setTimeout(resolve, intervalMs));
            }
          } finally {
            acceptanceFixtureSpeaking = false;
          }
          return { chunks: chunks.length };
        },
      };
    }
    syncGeminiMeter();
  } catch (error) {
    pendingMedia.clear(cleanup);
    await cleanup();
    throw error;
  }
}

function forwardGeminiCapture(
  host: AndroidGeminiHost | undefined,
  samples: Float32Array,
  inputRate: number,
) {
  return host?.sendAudio(pcm16Base64(samples, inputRate)) ?? false;
}

function playGeminiAudio(data: string, outputMeter: AnalyserNode) {
  const context = outputMeter.context;
  const samples = decodePcm16(data);
  const buffer = context.createBuffer(1, samples.length, 24_000);
  buffer.copyToChannel(new Float32Array(samples), 0);
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(outputMeter);
  geminiPlaybackAt = Math.max(geminiPlaybackAt, context.currentTime);
  source.start(geminiPlaybackAt);
  geminiPlaybackAt += buffer.duration;
  geminiSources.add(source);
  setActivity("speaking");
  source.addEventListener("ended", () => {
    geminiSources.delete(source);
    if (!geminiSources.size && geminiHost) setActivity("listening");
  });
}
function stopGeminiPlayback() {
  for (const source of geminiSources) {
    try {
      source.stop();
    } catch {}
  }
  geminiSources.clear();
  geminiPlaybackAt = audioContext?.currentTime ?? 0;
}

function newThread(): AndroidThread {
  const provider = newProvider.value;
  if (provider !== "openai" && provider !== "gemini") throw new Error("Invalid provider");
  return { sessionId: crypto.randomUUID(), provider };
}

function connectedVoiceLabel() {
  if (voiceCall.phase === "active" && (activeProvider === "gemini" || openAiMedia?.sessionStarted))
    return "Connected";
}

async function connectThread(
  mode: "start" | "resume",
  target: AndroidThread,
  voiceCallId?: string,
  captureId?: string,
) {
  const forVoice = voiceCallId !== undefined;
  const sameThread = thread.target?.sessionId === target.sessionId;
  if (!sameThread) {
    clearPrewarmedOpenAiMedia();
    liveCamera.invalidateOwnerProfile();
    clearChat(!thread.target);
    clearTask();
    clearWorkStatus();
    if (import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1")
      acceptanceTaskEvents.clearForNewVoiceSession();
  } else if (target.provider !== "openai") {
    clearPrewarmedOpenAiMedia();
  }
  activeProvider = target.provider;
  setSessionConnection(
    openAiMedia?.sessionStarted ? "Voice connected · Reconnecting control" : "Connecting",
  );
  commandReceipts.rejectAll("Control connection changed before acknowledgement");
  const session = await thread.connect(
    {
      sessionId: target.sessionId,
      provider: target.provider,
      mode,
      afterSequence: sameThread ? thread.sequence : 0,
    },
    (request) => Native.connectControl({ ...request, voiceCallId, captureId }),
    forVoice,
  );
  selectedSessionId = target.sessionId;
  localStorage.setItem("overseer:android:selected-session", target.sessionId);
  setSessionConnection(forVoice ? "Connecting voice" : connectedVoiceLabel());
  if (!forVoice && session.provider === "openai" && voiceCall.phase === "idle") {
    schedulePrewarmOpenAiMedia(session);
  }
  void phoneInboxHost?.sync().then(consumePendingPhoneInboxAction);
  return session;
}

async function openThread(item?: AndroidThread) {
  if (voiceCall.phase !== "idle" || lifecycleBusy) return;
  lifecycleBusy = true;
  setResult("");
  renderCatalog();
  try {
    if (!item || item.sessionId !== thread.identity?.sessionId || !thread.ready)
      await connectThread(item ? "resume" : "start", item ?? newThread());
    delete document.documentElement.dataset.panel;
    chatDrawerController.open();
    void refreshCatalog().catch(showError);
  } catch (error) {
    if (!thread.ready) {
      thread.forget();
      deactivatePhoneInbox("Control disconnected.");
      await Native.disconnectControl();
      setSessionConnection("Disconnected");
    }
    throw error;
  } finally {
    lifecycleBusy = false;
    schedulePrewarmOpenAiMedia(thread.identity);
    renderCatalog();
  }
}

async function reconnectThread() {
  const target = thread.target;
  if (
    !target ||
    suspended ||
    thread.ready ||
    thread.opening ||
    voiceCall.phase === "permission" ||
    voiceCall.phase === "connecting" ||
    lifecycleBusy ||
    voiceCall.ending
  )
    return;
  try {
    await connectThread("resume", target);
  } finally {
    renderCatalog();
  }
}

async function requestMicrophone(assistant = false) {
  // The permission sheet can pause the Activity before the call owns a foreground service.
  let permission = await Native.checkPermissions();
  if (permission.microphone !== "granted") {
    if (assistant) throw new Error("Allow microphone access in app settings to start voice.");
    permission = await Native.requestPermissions({ permissions: ["microphone"] });
  }
  if (permission.microphone !== "granted")
    throw new Error("Allow microphone access in app settings to start voice.");
  if (document.hidden && assistant)
    await waitForDocumentVisible(document, () => suspended, 1_500, foregroundEpoch.signal);
  if (document.hidden) throw new Error("Return to Overseer to start voice.");
}

async function startVoice(options?: { assistant?: boolean; captureId?: string }) {
  if (lifecycleBusy) return;
  const target = thread.target;
  try {
    await voiceCall.start(
      () => requestMicrophone(options?.assistant === true),
      async (generation) => {
        setResult("");
        setActivity("connecting");
        // A fresh epoch includes any intervening typed work in Gemini's startup snapshot.
        const destination = target ?? newThread();
        if (options?.captureId && destination.provider !== "openai") screenShare.clear();
        if (destination.provider !== "openai") clearPrewarmedOpenAiMedia();
        const id = crypto.randomUUID();
        const start = performance.now();
        const timings: typeof voiceStartupMs = {};
        voiceStartupMs = timings;
        const [current] = await Promise.all([
          connectThread(target ? "resume" : "start", destination, id, options?.captureId).then(
            (session) => {
              timings.controlReady = Math.round(performance.now() - start);
              return session;
            },
          ),
          destination.provider === "openai" &&
            callAudio.start(id).then(() => {
              timings.callAudioReady = Math.round(performance.now() - start);
            }),
        ]);
        voiceCall.assertCurrent(generation);
        if (current.provider === "openai") {
          if (thread.identity !== current) throw new Error("Voice control connection was replaced");
          voiceCallMinEpoch = current.connectionEpoch;
          voiceCallMinSequence = thread.sequence;
          if (options?.captureId)
            screenShare.bind(options.captureId, {
              sessionId: current.sessionId,
              connectionEpoch: current.connectionEpoch,
              voiceCallId: id,
            });
          await startOpenAiMedia(current, generation, id);
        } else {
          await startGeminiMedia(current, generation, id);
          voiceCall.assertCurrent(generation);
          await callAudio.start(id);
        }
        voiceCall.assertCurrent(generation);
        finishCostReceipt = callCostReceipt(
          current.sessionId,
          id,
          current.provider === "openai" && !isIPad
            ? () => Native.getUsage({ sessionId: current.sessionId, callId: id })
            : undefined,
        );
        callAudio.showControls(options?.assistant === true);
        void liveCamera.syncAvailability();
        interruptButton.disabled =
          current.provider === "openai" &&
          (!openAiMedia?.sessionStarted || liveSpeaking?.activity === "standby");
      },
      () => releaseVoice(true, false),
    );
    screenShare.offer();
    void refreshCatalog().catch(showError);
  } catch (error) {
    if (options?.captureId) screenShare.clearId(options.captureId);
    if (!target && !thread.ready && voiceCall.phase === "idle") {
      thread.forget();
      deactivatePhoneInbox("Control disconnected.");
    } else await reconnectThread().catch(showError);
    throw error;
  }
}

function stopVoice(signal = true, nativeBackgroundFence = false): Promise<void> {
  return voiceCall.end(() => releaseVoice(signal, nativeBackgroundFence));
}

function finishConversation() {
  return voiceCall.end(() => releaseVoice(true, false, true));
}

async function releaseVoice(
  signal: boolean,
  nativeBackgroundFence: boolean,
  playAfterCall = false,
) {
  const fallbackSignalingIdentity = openAiSignalingIdentity;
  const fallbackCallId = activeOpenAiCallId;
  const statsEndingIdentity =
    thread.identity && thread.identity.provider === "openai"
      ? { sessionId: thread.identity.sessionId, connectionEpoch: thread.identity.connectionEpoch }
      : openAiSignalingIdentity;
  clearPrewarmedOpenAiMedia();
  openAiPeerGeneration += 1;
  liveVideoStatsPublisher.onCallEnded(statsEndingIdentity);
  voiceCallMinEpoch = undefined;
  voiceCallMinSequence = 0;
  activeOpenAiGeneration = 0;
  activeOpenAiCallId = undefined;
  openAiSignalingIdentity = undefined;
  pendingReplayAnalysisSwap = undefined;
  analysisSwapQueue.reset();
  analysisAudioGate.reset();
  outgoingSwapMedia = undefined;
  lastAnalysisToneActive = false;
  analysisModeControl.rejectPending("Voice call ended");
  analysisMode.setCallRunning(false);
  syncVoiceOrb(false);
  screenShare.clear();
  clearPendingVoiceEnd();
  spokenFarewell?.close();
  spokenFarewell = undefined;
  callAudio.hideControls();
  void liveCamera.onCallEnded();
  pendingOutcomeSpeech.clear();
  const repair = mediaRecovery;
  clearTimeout(repair?.retry);
  mediaRecovery = undefined;
  ++focusChange;
  microphoneInput?.disconnect();
  microphoneInput = undefined;
  stagedGeminiSnapshot = undefined;
  lastGeminiContextDelivery = undefined;
  pendingGeminiSessionIdentity = undefined;
  clearVoiceNative();
  const endingMedia = openAiMedia;
  let endError: unknown;
  await pendingMedia.cancel().catch((error) => {
    endError = error;
  });
  const endingMicrophone = microphone;
  const endingAudioContext = audioContext;
  const acceptanceEnabled = import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1";
  let controlQueueDrained = activeProvider !== "gemini";
  let controlDrainError: unknown;
  liveSpeaking?.close();
  liveSpeaking = undefined;
  if (analyserFrame !== undefined) cancelAnimationFrame(analyserFrame);
  analyserFrame = undefined;
  if (openAiMeterTimer !== undefined) clearInterval(openAiMeterTimer);
  openAiMeterTimer = undefined;
  let nativeReleased = false;
  if (endingMedia) {
    try {
      await endingMedia.close();
      nativeReleased = true;
    } catch (error) {
      endError ??= error;
    }
  }
  const endingGeminiHost = geminiHost;
  geminiHost = undefined;
  if (geminiProcessor) geminiProcessor.onaudioprocess = null;
  geminiProcessor?.disconnect();
  endingGeminiHost?.close();
  if (acceptanceCaptureTimer !== undefined) clearInterval(acceptanceCaptureTimer);
  acceptanceCaptureTimer = undefined;
  if (activeProvider === "gemini") {
    try {
      await waitForGeminiControlDrain();
      controlQueueDrained = true;
    } catch (error) {
      if (nativeBackgroundFence) {
        // Native closes the authenticated socket before publishing foregroundLost.
        // That close is the background fence; its final local transport marker can
        // no longer be delivered and must not survive into a later connection.
        geminiControlQueue.length = 0;
        controlQueueDrained = true;
      } else controlDrainError = error;
    }
  }
  stopGeminiPlayback();
  microphone?.getTracks().forEach((track) => track.stop());
  const play = await callAudio.stop(playAfterCall && !endError).catch((error: unknown) => {
    endError ??= error;
  });
  await audioContext?.close().catch((error: unknown) => {
    endError ??= error;
  });
  const playbackAfterRelease = endError ? undefined : play;
  endError ??= controlDrainError;
  microphone = undefined;
  audioContext = undefined;
  analyser = undefined;
  playbackAnalyser = undefined;
  voiceOrb.setAudioBands(null);
  geminiProcessor = undefined;
  acceptanceFixtureSpeaking = false;
  acceptanceInjecting = false;
  delete window.overseerAndroidAcceptance;
  delete window.overseerAndroidOpenAiAcceptance;
  // Keep observing confirmed control epochs until the authenticated hangup is dispatched.
  openAiMedia = undefined;
  const hangup = finalMobileHangup(
    endingMedia,
    fallbackSignalingIdentity,
    fallbackCallId,
    repair,
    thread.identity,
  );
  const receipt = finishCostReceipt;
  finishCostReceipt = undefined;
  const response =
    signal && hangup
      ? await Native.endOpenAiCall(hangup).catch((error) => {
          endError ??= error;
        })
      : undefined;
  receipt?.(response);
  try {
    const { closed } = await Native.disconnectControl({ afterVoice: true });
    if (closed) {
      thread.disconnect();
      deactivatePhoneInbox("Control disconnected.", {
        clearNotifications: !nativeBackgroundFence,
      });
    }
  } catch (error) {
    endError ??= error;
  }
  if (acceptanceEnabled)
    window.overseerAndroidAcceptanceTeardown = {
      hookRemoved: !window.overseerAndroidAcceptance && !window.overseerAndroidOpenAiAcceptance,
      timerStopped: acceptanceCaptureTimer === undefined && openAiMeterTimer === undefined,
      trackEnded: endingMedia
        ? nativeReleased
        : !endingMicrophone ||
          endingMicrophone.getTracks().every((track) => track.readyState === "ended"),
      contextClosed: !endingAudioContext || endingAudioContext.state === "closed",
      providerClosed: acceptanceProviderEvents.some((event) => event === "closed:1000"),
      openAiProviderClosed: endingMedia ? nativeReleased : activeProvider !== "openai",
      controlQueueDrained,
      controlDisconnected: !thread.ready,
    };
  geminiControlQueue.length = 0;
  interruptButton.disabled = true;
  if (thread.ready || sessionConnectionLabel !== "Disconnected") setSessionConnection();
  if (!nativeBackgroundFence && thread.ready) chatDrawerController.open();
  setActivity("idle");
  renderCatalog();
  // Once local audio is released, a signaling failure must not strand the queued selection.
  if (playbackAfterRelease)
    await playbackAfterRelease().catch((error: unknown) => {
      endError ??= error;
    });
  await refreshCatalog().catch(() => undefined);
  if (endError) throw endError;
}

type HistoryScope = { kind: "session"; sessionId: string } | { kind: "all" };

function feedbackMessage(error: unknown): string {
  if (error instanceof Error && error.name === "ZodError")
    return "Overseer returned an unexpected response.";
  const message =
    typeof error === "object" && error !== null && "message" in error ? error.message : error;
  return (typeof message === "string" && message.trim()) || "Something went wrong. Try again.";
}

function showLifecycleError(error: unknown) {
  const message = feedbackMessage(error);
  sessionLifecycleStatus.textContent = message;
  setResult(message);
  void refreshCatalog().catch(() => undefined);
}

async function withLifecycleControl<T>(
  item: SessionCatalogItem,
  operation: () => Promise<T>,
  keepOpen = false,
) {
  if (voiceCall.phase !== "idle" || lifecycleBusy)
    throw new Error("End voice before changing session history");
  if (!keepOpen && item.hasOutstandingWork)
    throw new Error("Finish or cancel outstanding work before Reset or deletion");
  lifecycleBusy = true;
  renderCatalog();
  try {
    if (thread.identity?.sessionId !== item.sessionId || !thread.ready)
      await connectThread("resume", item);
    return await operation();
  } finally {
    if (!keepOpen || !thread.ready) {
      clearPrewarmedOpenAiMedia();
      liveCamera.invalidateOwnerProfile();
      await Native.disconnectControl().catch(() => ({ closed: false }));
      thread.forget();
      clearTask();
      clearChat();
      stagedGeminiSnapshot = undefined;
      lastGeminiContextDelivery = undefined;
      pendingGeminiSessionIdentity = undefined;
      deliveryController.reset();
      activeProvider = "openai";
      setSessionConnection();
    }
    lifecycleBusy = false;
    renderCatalog();
  }
}

function resetOutcome(receipt: { outcome: unknown }, selected: SessionCatalogItem) {
  const outcome = receipt.outcome as
    | {
        status?: unknown;
        reset?: {
          previousThreadGeneration?: unknown;
          threadGeneration?: unknown;
          previousContextEpoch?: unknown;
          contextEpoch?: unknown;
        };
      }
    | undefined;
  const reset = outcome?.reset;
  if (
    outcome?.status !== "succeeded" ||
    reset?.previousThreadGeneration !== selected.threadGeneration ||
    reset.threadGeneration !== selected.threadGeneration + 1 ||
    reset.previousContextEpoch !== selected.contextEpoch ||
    reset.contextEpoch !== selected.contextEpoch + 1
  )
    throw new Error("Reset did not verify a new empty operator generation");
  return reset;
}

async function resetSession(item: SessionCatalogItem) {
  if (
    !confirm(
      "Reset this session? Earlier history stays available for audit, but all new work uses a brand-new empty operator thread.",
    )
  )
    return;
  sessionLifecycleStatus.textContent = "Resetting session…";
  const reset = await withLifecycleControl(item, async () =>
    resetOutcome(
      await sendCommand("SessionReset", {
        expectedThreadGeneration: item.threadGeneration,
        expectedContextEpoch: item.contextEpoch,
      }),
      item,
    ),
  );
  await refreshCatalog();
  const current = catalog.find(({ sessionId }) => sessionId === item.sessionId);
  if (
    !current ||
    current.threadGeneration !== reset.threadGeneration ||
    current.contextEpoch !== reset.contextEpoch ||
    current.contextStartSequence <= item.contextStartSequence
  )
    throw new Error("Reset generation was not published to the session catalog");
  clearSessionCursor(localStorage, item.sessionId);
  if (selectedSessionId === item.sessionId) {
    stagedGeminiSnapshot = undefined;
    lastGeminiContextDelivery = undefined;
    pendingGeminiSessionIdentity = undefined;
    deliveryController.reset();
  }
  clearWorkStatus();
  clearChat();
  sessionLifecycleStatus.textContent = `Generation ${current.threadGeneration} is ready. Its operator thread starts empty with the next task.`;
}

function finishLocalDeletion(scope: HistoryScope) {
  if (scope.kind === "all") {
    for (const item of catalog) clearSessionCursor(localStorage, item.sessionId);
    selectedSessionId = undefined;
    selectedCatalogRecord = undefined;
    localStorage.removeItem("overseer:android:selected-session");
  } else {
    clearSessionCursor(localStorage, scope.sessionId);
    if (selectedSessionId === scope.sessionId) {
      selectedSessionId = undefined;
      selectedCatalogRecord = undefined;
      localStorage.removeItem("overseer:android:selected-session");
    }
  }
  clearWorkStatus();
  clearChat();
  clearTask();
}

async function verifyLocalDeletion(scope: HistoryScope) {
  await refreshCatalog();
  let remaining: boolean;
  if (scope.kind === "all") {
    remaining = catalogStatus?.hasSessions !== false;
  } else {
    try {
      await Native.getSessionCatalogItem({ sessionId: scope.sessionId });
      remaining = true;
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
      remaining = false;
    }
  }
  if (remaining) throw new Error("Deletion finalized but local session removal did not complete");
  sessionLifecycleStatus.textContent =
    scope.kind === "all"
      ? "All history owned by this device was deleted and finalized."
      : "Session history was deleted and finalized.";
}

async function applyDeletionResult(deletion: SessionDeletionStatus) {
  if (deletion.state === "finalized") {
    finishLocalDeletion(deletion.scope);
    await verifyLocalDeletion(deletion.scope);
    return;
  }
  await refreshCatalog();
  sessionLifecycleStatus.textContent =
    deletion.state === "failed"
      ? "Deletion failed. The session is preserved; retry deletion."
      : deletion.state === "indeterminate"
        ? "Deletion is uncertain. The session is preserved; retry verification."
        : "Deletion is still in progress.";
}

async function retryDeletion(deletion: SessionDeletionStatus) {
  if (voiceCall.phase !== "idle" || lifecycleBusy)
    throw new Error("End voice before changing session history");
  lifecycleBusy = true;
  renderCatalog();
  try {
    sessionLifecycleStatus.textContent = "Retrying coupled deletion verification…";
    const retryResult = sessionDeletionStatusSchema.parse(
      await Native.retryHistoryDeletion({
        deletionOperationId: deletion.deletionOperationId,
      }),
    );
    await applyDeletionResult(retryResult);
  } finally {
    lifecycleBusy = false;
    renderCatalog();
  }
}

function parseDeletionStatus(input: unknown): SessionDeletionStatus {
  const value = input as Partial<SessionDeletionStatus> | undefined;
  return sessionDeletionStatusSchema.parse({
    deletionOperationId: value?.deletionOperationId,
    scope: value?.scope,
    state: value?.state,
    sessionCount: value?.sessionCount,
    targetCount: value?.targetCount,
    counts: value?.counts,
  });
}

async function deleteHistory(scope: HistoryScope) {
  const allRetryCandidate =
    scope.kind === "all"
      ? catalog
          .map((item) => retryableDeletion(item))
          .find((deletion) => deletion?.scope.kind === "all")
      : undefined;
  const allDecision = globalDeleteAllDecision(catalogStatus, allRetryCandidate);
  if (scope.kind === "all" && !allDecision.enabled)
    throw new Error(allDecision.blocker ?? "Delete all is currently blocked");
  const retry =
    scope.kind === "all"
      ? allDecision.retry
      : catalog
          .map((item) => retryableDeletion(item))
          .find(
            (deletion) =>
              deletion?.scope.kind === scope.kind &&
              deletion.scope.kind === "session" &&
              deletion.scope.sessionId === scope.sessionId,
          );
  if (retry) {
    await retryDeletion(retry);
    return;
  }
  const affected =
    scope.kind === "all"
      ? catalog
      : catalog
          .filter(({ sessionId }) => sessionId === scope.sessionId)
          .concat(
            selectedCatalogRecord?.sessionId === scope.sessionId ? [selectedCatalogRecord] : [],
          );
  if (!affected.length) throw new Error("Select a saved session first");
  if (affected.some((item) => item.hasOutstandingWork))
    throw new Error("Finish or cancel outstanding work before Reset or deletion");
  let preview: DeletionPreviewResponse;
  try {
    preview = deletionPreviewResponseSchema.parse(await Native.previewHistoryDeletion({ scope }));
  } catch (error) {
    await refreshCatalog().catch(() => undefined);
    throw error;
  }
  if (
    !confirm(
      `${scope.kind === "all" ? "Delete all history owned by this device" : "Delete this session"}? This permanently deletes ${preview.sessionCount} Overseer session${preview.sessionCount === 1 ? "" : "s"} and ${preview.targetCount} bound operator generation${preview.targetCount === 1 ? "" : "s"}. It cannot be undone.`,
    )
  ) {
    await refreshCatalog();
    return;
  }
  const anchor = affected[0]!;
  sessionLifecycleStatus.textContent = "Deleting Overseer and operator history…";
  const deletion = await withLifecycleControl(anchor, async () => {
    const receipt = await sendCommand(
      scope.kind === "all" ? "HistoryDeleteAll" : "HistoryDeleteSession",
      scope.kind === "all"
        ? { confirmationToken: preview.confirmationToken }
        : {
            targetSessionId: scope.sessionId,
            confirmationToken: preview.confirmationToken,
          },
    );
    const outcome = receipt.outcome as { deletion?: unknown } | undefined;
    if (!outcome?.deletion) throw new Error("Deletion returned no operation status");
    return parseDeletionStatus(outcome.deletion);
  });
  await applyDeletionResult(deletion);
}

function showError(error: unknown) {
  setResult(feedbackMessage(error));
}

/** Offers Gemini Live for new sessions only when overseerd lists it as a realtime provider. */
function offerProviders(providers: SettingsCapabilities["realtime"]["providers"]) {
  const gemini = newProvider.querySelector('option[value="gemini"]');
  if (providers.some((name) => name === "gemini")) {
    if (!gemini) newProvider.add(new Option("Gemini Live", "gemini"));
  } else {
    gemini?.remove();
    newProvider.value = "openai";
  }
  providerChoice.hidden = newProvider.options.length < 2;
}

async function loadSettings() {
  const capabilities = settingsCapabilitiesSchema.parse(
    await Native.getSettingsCapabilities({ includeBrain: true }),
  );
  cachedSettingsPersonas = capabilities.personas;
  offerProviders(capabilities.realtime.providers);
  let defaults = defaultSettingsRecordSchema.parse(await Native.getDefaultSettings());
  cachedDefaultPersonaId = defaults.settings.persona_id;
  cachedDefaultVoiceId = defaults.settings.realtime.voice;
  const root = $("#settings");
  const settingsResult = $("#settings-result");
  const personaName = (personaId: string) =>
    assistantNameForPersona(
      personaId,
      capabilities.personas.find((item) => item.id === personaId)?.displayName,
    );
  const render = () => {
    root.replaceChildren();
    const form = document.createElement("form");
    form.className = "settings-form";
    const model = document.createElement("select");
    const persona = document.createElement("select");
    androidPrivatePersonasForPicker(capabilities.personas, defaults.settings.persona_id).forEach(
      (item) =>
        persona.add(
          new Option(
            `${item.displayName} · r${item.revision}`,
            item.id,
            item.id === defaults.settings.persona_id,
            item.id === defaults.settings.persona_id,
          ),
        ),
    );
    const voiceSelect = document.createElement("select");
    const voiceField = labelled("Voice", voiceSelect);
    const syncVoices = (preferredVoice?: string) => {
      const selectedPersona = capabilities.personas.find((item) => item.id === persona.value);
      const voices = selectedPersona?.voices;
      voiceSelect.replaceChildren();
      if (voices && voices.length > 1) {
        for (const item of voices) voiceSelect.add(new Option(item.label, item.id));
        voiceSelect.value =
          preferredVoice && voices.some((item) => item.id === preferredVoice)
            ? preferredVoice
            : voices[0]!.id;
        voiceField.hidden = false;
      } else {
        voiceField.hidden = true;
      }
    };
    persona.addEventListener("change", () => {
      syncVoices();
      settingsResult.textContent = "";
    });
    syncVoices(defaults.settings.realtime.voice);
    capabilities.realtime.models
      .filter((item) => item.selectable)
      .forEach((item) =>
        model.add(
          new Option(
            item.label,
            item.id,
            item.id === defaults.settings.realtime.model,
            item.id === defaults.settings.realtime.model,
          ),
        ),
      );
    const speechEagerness = document.createElement("select");
    const speechEagernessCapabilities = capabilities.realtime.speech_eagerness;
    speechEagernessCapabilities.options.forEach((item) =>
      speechEagerness.add(
        new Option(
          `${item.label}${item.id === speechEagernessCapabilities.default ? " (default)" : ""}`,
          item.id,
          item.id ===
            (defaults.settings.realtime.speech_eagerness ?? speechEagernessCapabilities.default),
          item.id ===
            (defaults.settings.realtime.speech_eagerness ?? speechEagernessCapabilities.default),
        ),
      ),
    );
    const effort = document.createElement("select");
    const reasoning = operatorReasoningChoice(
      defaults.settings.operator,
      capabilities.operator,
      capabilities.brain,
    );
    reasoning?.values.forEach((item) =>
      effort.add(
        new Option(
          operatorEffortLabel(item),
          item,
          item === reasoning.value,
          item === reasoning.value,
        ),
      ),
    );
    effort.disabled = !reasoning;
    const effortNote = document.createElement("small");
    effortNote.textContent = brainDefaultsNote(capabilities.brain);
    form.append(
      labelled("Persona", persona),
      voiceField,
      labelled("Voice model", model),
      labelled("Reply pacing", speechEagerness),
      labelled("Operator effort", effort),
      effortNote,
    );
    const save = document.createElement("button");
    save.type = "submit";
    save.textContent = "Save defaults";
    form.append(save);
    form.addEventListener("change", () => {
      settingsResult.textContent = "";
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const previousPersonaId = defaults.settings.persona_id;
      const previousVoice = defaults.settings.realtime.voice;
      const previousSpeechEagerness = defaults.settings.realtime.speech_eagerness;
      const selectedPersona = capabilities.personas.find((item) => item.id === persona.value);
      const selectedVoices = selectedPersona?.voices;
      const selectedVoice =
        selectedVoices && selectedVoices.length > 1 && voiceSelect.value
          ? voiceSelect.value
          : undefined;
      const selectedSpeechEagerness =
        speechEagerness.value &&
        speechEagerness.value !== capabilities.realtime.speech_eagerness.default
          ? (speechEagerness.value as VoiceSettings["realtime"]["speech_eagerness"])
          : undefined;
      const {
        voice: _drop,
        speech_eagerness: _dropSpeechEagerness,
        ...restRealtime
      } = defaults.settings.realtime;
      defaults = defaultSettingsRecordSchema.parse(
        await Native.patchDefaultSettings({
          expectedRevision: defaults.revision,
          settings: {
            ...defaults.settings,
            persona_id: persona.value,
            realtime: {
              ...restRealtime,
              model: model.value as VoiceSettings["realtime"]["model"],
              ...(selectedSpeechEagerness ? { speech_eagerness: selectedSpeechEagerness } : {}),
              ...(selectedVoice ? { voice: selectedVoice } : {}),
            },
            operator: reasoning
              ? withOperatorOption(defaults.settings.operator, reasoning.id, effort.value)
              : defaults.settings.operator,
          },
        }),
      );
      const personaChanged = defaults.settings.persona_id !== previousPersonaId;
      const voiceChanged = defaults.settings.realtime.voice !== previousVoice;
      const speechEagernessChanged =
        defaults.settings.realtime.speech_eagerness !== previousSpeechEagerness;
      cachedDefaultPersonaId = defaults.settings.persona_id;
      cachedDefaultVoiceId = defaults.settings.realtime.voice;
      const activePersonaId = thread.identity?.persona.id ?? selectedCatalogRecord?.persona.id;
      const usesDifferentPersona =
        activePersonaId !== undefined && activePersonaId !== defaults.settings.persona_id;
      const nextName = personaName(defaults.settings.persona_id) ?? "Kate";
      if (
        (personaChanged || voiceChanged || speechEagernessChanged || usesDifferentPersona) &&
        voiceCall.phase === "idle" &&
        activeTaskId === undefined &&
        !lifecycleBusy
      ) {
        thread.forget();
        clearPrewarmedOpenAiMedia();
        liveCamera.invalidateOwnerProfile();
        await Native.disconnectControl().catch(() => ({ closed: false }));
        selectedSessionId = undefined;
        selectedCatalogRecord = undefined;
        localStorage.removeItem("overseer:android:selected-session");
        stagedGeminiSnapshot = undefined;
        lastGeminiContextDelivery = undefined;
        pendingGeminiSessionIdentity = undefined;
        deliveryController.reset();
        clearTask();
        clearChat();
        clearWorkStatus();
        setSessionConnection();
        setActiveAssistantName(nextName);
        renderCatalog();
        settingsResult.textContent = `Defaults saved — next call uses ${nextName}`;
      } else {
        settingsResult.textContent = "Defaults saved";
      }
      render();
    });
    enhanceNativeSelects(form);
    root.append(form);
  };
  render();
  const phoneLineRoot = $("#phone-line-settings");
  const phoneLineResult = $("#phone-line-settings-result");
  await renderAndroidPhoneLineSettings({
    root: phoneLineRoot,
    resultOutput: phoneLineResult,
    personas: capabilities.personas,
    get: async () => {
      const settings = await Native.getPhoneLineSettings();
      latestPhoneLineSettings = settings;
      void phoneLineController?.syncSettings(settings).catch(() => undefined);
      return settings;
    },
    put: async (body) => {
      const settings = await Native.putPhoneLineSettings(body);
      latestPhoneLineSettings = settings;
      deactivatePhoneInbox("Phone line settings changed.");
      void phoneInboxHost?.sync().then(consumePendingPhoneInboxAction);
      void phoneLineController?.syncSettings(settings).catch(() => undefined);
      return settings;
    },
    getNativeAudioStatus: () =>
      phoneLineController ? phoneLineController.getNativeAudioStatus() : Promise.resolve(null),
    requestShizukuPermission: () =>
      phoneLineController ? phoneLineController.requestShizukuPermission() : Promise.resolve(null),
    currentDeviceId: androidDeviceId,
    getCompanionStatus: () =>
      phoneLineController ? phoneLineController.getCompanionStatus() : Promise.resolve(null),
    configureCompanionMode: async (enabled) => {
      const status = phoneLineController
        ? await phoneLineController.configureCompanionMode(enabled)
        : null;
      deactivatePhoneInbox("Phone line role changed.");
      void phoneInboxHost?.sync().then(consumePendingPhoneInboxAction);
      return status;
    },
    configureAllowBluetoothListenIn: (allow) =>
      phoneLineController
        ? phoneLineController.configureAllowBluetoothListenIn(allow)
        : Promise.resolve(null),
  });
  if (!thread.identity && voiceCall.phase === "idle")
    setActiveAssistantName(personaName(defaults.settings.persona_id));
}
function operatorEffortLabel(value: string) {
  return value === "xhigh"
    ? "Extra High"
    : value.replaceAll("_", " ").replace(/\b\w/g, (character) => character.toUpperCase());
}
function labelled(text: string, control: HTMLElement) {
  const label = document.createElement("label");
  const span = document.createElement("span");
  span.textContent = text;
  label.append(span, control);
  return label;
}

const callLocationEnabled = $<HTMLInputElement>("#call-location-enabled");
const locationPermission = $<HTMLButtonElement>("#location-permission");
function renderCallLocation(value: CallLocationPreferences) {
  callLocationEnabled.checked = value.enabled;
  locationPermission.textContent = `${isIPad ? "iPadOS" : "Android"} location permission · ${value.permission}`;
}
callLocationEnabled.addEventListener("change", () => {
  const enabled = callLocationEnabled.checked;
  void Native.callLocation({ enabled, offer: enabled }).then(renderCallLocation).catch(showError);
});
locationPermission.addEventListener("click", () => {
  void Native.callLocation({ settings: true }).catch(showError);
});

const callCalendarEnabled = $<HTMLInputElement>("#call-calendar-enabled");
const calendarPermission = $<HTMLButtonElement>("#calendar-permission");
const calendarSelection = $<HTMLButtonElement>("#calendar-selection");
if (isIPad) {
  $("#calendar-help").textContent =
    "At call start, share event titles and times from calendars you choose for the past two days, today and the next three days. iPadOS requires Full Access to read events. Overseer never edits them.";
}
async function configureCalendar(options: { enabled?: boolean; settings?: boolean } = {}) {
  const value = await Native.callCalendar(options);
  callCalendarEnabled.checked = value.enabled;
  calendarSelection.hidden = !isIPad || !value.enabled;
  calendarPermission.textContent = `${isIPad ? "iPadOS" : "Android"} calendar permission · ${value.permission}`;
}
callCalendarEnabled.addEventListener("change", () => {
  const enabled = callCalendarEnabled.checked;
  callCalendarEnabled.disabled = true;
  void configureCalendar({ enabled })
    .catch((error) => {
      callCalendarEnabled.checked = !enabled;
      showError(error);
    })
    .finally(() => {
      callCalendarEnabled.disabled = false;
    });
});
calendarSelection.addEventListener("click", () => {
  void configureCalendar({ enabled: true }).catch(showError);
});
calendarPermission.addEventListener("click", () => {
  void configureCalendar({ settings: true }).catch(showError);
});

const callMotionEnabled = $<HTMLInputElement>("#call-motion-enabled");
const motionPermission = $<HTMLButtonElement>("#motion-permission");
function renderCallMotion(value: CallMotionPreferences) {
  callMotionEnabled.checked = value.enabled;
  motionPermission.textContent = `Android activity permission · ${value.permission}`;
}
callMotionEnabled.addEventListener("change", () => {
  const enabled = callMotionEnabled.checked;
  void Native.callMotion?.({ enabled, offer: enabled }).then(renderCallMotion).catch(showError);
});
motionPermission.addEventListener("click", () => {
  void Native.callMotion?.({ settings: true }).catch(showError);
});

const musicPlaybackAccess = $<HTMLButtonElement>("#music-playback-access");
async function refreshMusicPlaybackAccess() {
  const { enabled } = await Native.musicPlaybackAccess({});
  musicPlaybackAccess.textContent = `Hands-free music playback · ${enabled ? "on" : "off"}`;
}
musicPlaybackAccess.addEventListener("click", () => {
  void Native.musicPlaybackAccess({ settings: true }).catch(showError);
});

const screenEnabled = $<HTMLInputElement>("#screen-enabled");
const screenAccess = $<HTMLButtonElement>("#screen-access");
let screenRefresh = 0;
async function refreshScreen() {
  const version = ++screenRefresh;
  const status = await Screen.status();
  if (version !== screenRefresh) return;
  screenEnabled.checked = status.enabled;
  $("#screen-reselect-help").hidden = !status.needsReselection;
  screenAccess.disabled = !status.available && !status.needsReselection;
  screenAccess.textContent = !status.available
    ? status.needsReselection
      ? "Reselect default assistant"
      : "Android screen access · unavailable"
    : status.systemAllowed === undefined
      ? "Android screen context settings"
      : `Android screen access · ${status.systemAllowed ? "allowed" : "off"}`;
  screenShare.status(status);
}
screenEnabled.addEventListener("change", () => {
  const enabled = screenEnabled.checked;
  if (!enabled) screenShare.clear();
  void Screen.setEnabled({ enabled }).then(refreshScreen).catch(showError);
});
screenAccess.addEventListener("click", () => {
  void Screen.requestAccess().then(refreshScreen).catch(showError);
});
$("#clear-screen").addEventListener("click", () => screenShare.clear());
if (Capacitor.getPlatform() === "android")
  void Screen.addListener("changed", () => {
    void refreshScreen().catch(showError);
  });

const defaultAssistantSetting = $("#default-assistant-setting");
const defaultAssistantAccess = $<HTMLButtonElement>("#default-assistant-access");
async function refreshDefaultAssistantAccess() {
  const { available, enabled } = await Native.defaultAssistantAccess({});
  defaultAssistantSetting.hidden = !available;
  defaultAssistantAccess.textContent = available
    ? `Default digital assistant · ${enabled ? "on" : "off"}`
    : "Default digital assistant";
}
defaultAssistantAccess.addEventListener("click", () => {
  void Native.defaultAssistantAccess({ settings: true }).catch(showError);
});

function showApp() {
  return Native.status().then(displayApp);
}

function finishInitialScreen() {
  if (!document.documentElement.hasAttribute("data-launch-pending")) return;
  // Let the WebView compositor receive the controls before native uncovers this frame.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      document.documentElement.removeAttribute("data-launch-pending");
      if (!isIPad) void Native.firstScreenReady().catch(showError);
    }),
  );
}

function syncVoiceUiAfterAction() {
  renderCatalog();
  if (voiceCall.phase === "active" && activeProvider === "openai") {
    setActivity(
      openAiMedia?.sessionStarted ? (liveSpeaking?.activity ?? "listening") : "connecting",
    );
  } else setActivity(voiceCall.phase === "active" ? "listening" : "idle");
}

function assistantStarter(refreshCatalogOnError = false) {
  // A slow permission/visibility or bridge response must not attach the invocation to a later call.
  const target = thread.target;
  const session = thread.identity;
  const media = openAiMedia;
  const voiceGeneration = voiceCall.generation;
  return (captureId?: string) => {
    if (!enrolled || lifecycleBusy) return false;
    if (
      captureId &&
      (target !== thread.target ||
        session !== thread.identity ||
        media !== openAiMedia ||
        !voiceCall.isCurrent(voiceGeneration))
    )
      return false;
    const active = currentScreenCall();
    if (voiceCall.phase !== "idle" && !(captureId && active)) return false;
    if (captureId) {
      screenShare.arm(captureId);
      if (active) screenShare.bind(captureId, active);
      void refreshScreen().catch(showError);
    }
    delete document.documentElement.dataset.panel;
    if (!active) {
      void startVoice({ assistant: true, captureId })
        .catch((error) => {
          showError(error);
          if (refreshCatalogOnError) void refreshCatalog().catch(showError);
        })
        .finally(syncVoiceUiAfterAction);
    }
    return true;
  };
}

function consumeAndStartAssistantVoice(
  resuming: boolean,
  signal: AbortSignal,
  expectedId?: number,
) {
  return coordinateWarmAssistantResume({
    document,
    isSuspended: () => suspended,
    signal,
    resuming,
    voicePhase: () => voiceCall.phase,
    consume: () =>
      Native.consumeAssistantLaunch(expectedId !== undefined ? { expectedId } : undefined),
    startAssistantVoice: assistantStarter(),
    discardCapture: discardScreen,
    awaitEnding: () => (voiceCall.ending ?? Promise.resolve()).catch(showError),
    reconnectThread,
  });
}

function startupBackgroundReads(includeCatalog: boolean) {
  return [
    ...(includeCatalog ? [refreshCatalog().catch(showError)] : []),
    loadSettings().catch(showError),
    refreshMusicPlaybackAccess().catch(showError),
    refreshDefaultAssistantAccess().catch(showError),
    refreshScreen().catch(showError),
  ];
}

const appVersionBadge = $("#app-version");
function renderAndroidAppVersion(raw?: string) {
  const trimmed = raw?.trim();
  if (!trimmed) {
    appVersionBadge.hidden = true;
    return;
  }
  const label =
    trimmed.startsWith("v") || trimmed.startsWith("V") || trimmed === "dev"
      ? trimmed
      : `v${trimmed}`;
  appVersionBadge.textContent = label;
  appVersionBadge.hidden = false;
}

async function displayApp(status: EnrollmentStatus) {
  renderAndroidAppVersion(status.appVersion);
  androidDeviceId = status.deviceId;
  enrolled = status.enrolled;
  if (!status.enrolled) {
    clearPrewarmedOpenAiMedia();
    liveCamera.invalidateOwnerProfile();
  }
  enrollment.hidden = status.enrolled;
  $("#app-chrome-root").hidden = !status.enrolled;
  if (!status.enrolled) delete document.documentElement.dataset.panel;
  if (!status.enrolled || isIPad) deactivatePhoneInbox("Phone inbox unavailable.");
  voice.hidden = !status.enrolled;
  sessionsPanel.hidden = !status.enrolled;
  conversationPanel.hidden = !status.enrolled;
  settingsPanel.hidden = !status.enrolled;
  serviceOrigin = enrolled ? status.origin : undefined;
  if (enrolled && phoneLineController) {
    // Only connect the phone-line bridge on dedicated devices holding ROLE_DIALER,
    // and re-sync answerRingDelay immediately when the role is held.
    void refreshPhoneLineRoleAndSync();
  } else {
    latestPhoneLineSettings = undefined;
    void phoneLineController?.stop().catch(() => undefined);
  }
  syncHealthPolling();
  finishInitialScreen();
  if (enrolled) void configureCalendar().catch(showError);
  if (isIPad) {
    appReady = true;
    if (!enrolled) return setSessionConnection();
    renderConnectionBadge();
    void Native.callLocation({ offer: true }).then(renderCallLocation).catch(showError);
    await Promise.all([refreshCatalog().catch(showError), loadSettings().catch(showError)]);
    return;
  }
  await coordinateStartupAssistantLaunch({
    enrolled,
    voicePhase: () => voiceCall.phase,
    consume: () => Native.consumeAssistantLaunch(),
    markAppReady: () => {
      appReady = true;
    },
    onUnenrolled: () => {
      setSessionConnection();
    },
    onEnrolledReady: () => {
      renderConnectionBadge();
    },
    offerLocation: async () => {
      await Native.callLocation({ offer: true }).then(renderCallLocation).catch(showError);
      await Native.callMotion?.({ offer: true }).then(renderCallMotion).catch(showError);
    },
    readLocation: () => {
      void Native.callLocation({}).then(renderCallLocation).catch(showError);
      void Native.callMotion?.({}).then(renderCallMotion).catch(showError);
    },
    loadBackgroundReads: async (includeCatalog) => {
      await Promise.all(startupBackgroundReads(includeCatalog));
    },
    startBackgroundReads: (includeCatalog) => {
      void Promise.all(startupBackgroundReads(includeCatalog));
    },
    offerNotifications: () => callAudio.offerNotifications(),
    startAssistantVoice: assistantStarter(true),
    discardCapture: discardScreen,
  });
}

if (isIPad) {
  document.documentElement.dataset.platform = "ipad";
  $("#enrollment h2").textContent = "Connect this iPad";
  $("#revoke").textContent = "Revoke this iPad";
  for (const element of document.querySelectorAll<HTMLElement>(
    ".call-location-setting:not(#call-location-setting, #call-calendar-setting), #report-problem",
  ))
    element.hidden = true;
  document.addEventListener("keydown", (event) => {
    if (
      !enrolled ||
      !event.metaKey ||
      event.isComposing ||
      event.repeat ||
      document.querySelector("dialog[open], :popover-open")
    )
      return;
    if (event.key === "," || event.key.toLowerCase() === "l") {
      event.preventDefault();
      document.documentElement.dataset.panel = event.key === "," ? "settings" : "sessions";
    } else if (event.key.toLowerCase() === "j") {
      event.preventDefault();
      delete document.documentElement.dataset.panel;
      chatDrawerController.open();
      taskInput.focus();
    }
  });
}

const scanButton = $("#scan");
scanButton.addEventListener("click", () => {
  setResult("");
  void Native.scanEnrollment()
    .then(showApp, (error) => {
      if (error?.code === "NO_SCAN_RESULT") $("#scan-label").textContent = "Scan again";
      else if (error?.code !== "CANCELLED") showError(error);
    })
    .catch(showError);
});
$("#new-session").addEventListener("click", () => void openThread().catch(showError));
$("#resume-last-thread").addEventListener("click", () => {
  const target = lastResumableThread();
  if (target) void openThread(target).catch(showError);
});
deleteAllSessionsButton.addEventListener(
  "click",
  () => void deleteHistory({ kind: "all" }).catch(showLifecycleError),
);
loadMoreSessionsButton.addEventListener(
  "click",
  () => void loadMoreCatalog().catch(showLifecycleError),
);
function toggleVoice() {
  if (
    voiceCall.phase === "connecting" ||
    voiceCall.ending ||
    voiceCall.phase === "permission" ||
    lifecycleBusy
  )
    return;
  void (voiceCall.phase === "active" ? finishConversation() : startVoice())
    .catch(showError)
    .finally(syncVoiceUiAfterAction);
}
voiceToggle.addEventListener("click", toggleVoice);
threadVoiceToggle.addEventListener("click", toggleVoice);
const orbElement = $("#orb");
orbElement.addEventListener("click", (event) => {
  if (isPointInsideOrb(orbElement, event)) toggleVoice();
});
taskInput.addEventListener("focus", () => chatDrawerController.open());
interruptButton.addEventListener("click", () => {
  if (activeProvider === "gemini") geminiHost?.interrupt();
  else {
    spokenFarewell?.reset();
    void sendOpenAiAppend(
      "instructions",
      liveInterruptInstruction(thread.identity?.persona.language),
    ).catch(showError);
  }
});
cancelButton.addEventListener("click", () => {
  const taskId = stopTarget();
  if (cancelButton.disabled || !taskId) return;
  stoppingTaskId = taskId;
  updateComposer();
  void sendCommand("TaskCancel", { reason: "Stopped from chat" }, taskId).catch((error) => {
    if (stoppingTaskId === taskId) stoppingTaskId = undefined;
    updateComposer();
    showError(error);
  });
});
function renderSelectedFiles() {
  pickedFiles.replaceChildren();
  for (const file of selectedFiles) {
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = file.name + " ×";
    remove.setAttribute("aria-label", "Remove " + file.name);
    remove.addEventListener("click", () => {
      selectedFiles.delete(file);
      renderSelectedFiles();
    });
    remove.disabled = !!activeTaskId;
    pickedFiles.append(remove);
  }
  pickedFiles.hidden = !selectedFiles.size;
  updateComposer();
}

function addSelectedFiles(added: File[]) {
  const files = [...selectedFiles, ...added];
  if (
    files.length > MAX_ATTACHMENT_FILES ||
    files.some((file) => file.size > MAX_ATTACHMENT_BYTES) ||
    files.reduce((total, file) => total + file.size, 0) > MAX_ATTACHMENT_TOTAL_BYTES
  ) {
    setResult("Choose up to five files, 10 MiB each and 20 MiB in total.");
    return;
  }
  for (const file of added) selectedFiles.add(file);
  renderSelectedFiles();
}

async function uploadFile(file: File, session: OwningClientSession) {
  const reader = new FileReader();
  const base64 = await new Promise<string>((resolve, reject) => {
    reader.addEventListener("load", () => resolve(String(reader.result).split(",")[1] ?? ""));
    reader.addEventListener("error", () => reject(new Error("Could not read " + file.name)));
    reader.readAsDataURL(file);
  });
  const { attachment } = await Native.uploadChatAttachment({
    sessionId: session.sessionId,
    connectionEpoch: session.connectionEpoch,
    filename: file.name,
    base64,
  });
  return attachment.id;
}

taskForm.addEventListener("submit", (event) => {
  event.preventDefault();
  chatDrawerController.open();
  void submitTypedTask().catch(showError);
});
async function submitInstruction(instruction: string, files: File[], clearComposerFor?: string) {
  if (!thread.target) await openThread();
  if (!thread.ready || activeTaskId) return;
  const taskId = crypto.randomUUID();
  const session = thread.identity;
  if (!session) return;
  activeTaskId = taskId;
  updateComposer();
  try {
    const attachmentIds = [];
    for (const file of files) attachmentIds.push(await uploadFile(file, session));
    if (thread.identity !== session) throw new Error("Thread changed while preparing the message");
    await sendCommand(
      "TaskSteer",
      { instruction, ...(attachmentIds.length ? { attachmentIds } : {}) },
      taskId,
    );
    if (thread.identity?.sessionId === session.sessionId) {
      if (clearComposerFor !== undefined && taskInput.value.trim() === clearComposerFor)
        taskInput.value = "";
      for (const file of files) selectedFiles.delete(file);
      renderSelectedFiles();
    }
    updateComposer();
  } catch (error) {
    clearTask(taskId);
    throw error;
  }
}
async function submitTypedTask() {
  const instruction = taskInput.value.trim();
  if (taskInput.disabled || !instruction) return;
  const btwQuestion = parseBtwCommand(instruction);
  if (btwQuestion !== null) {
    chatDrawerController.open();
    if (!thread.target) await openThread();
    if (!thread.ready) throw new Error("Control session is not ready");
    btwDrawer.ask(btwQuestion);
    if (taskInput.value.trim() === instruction) {
      taskInput.value = "";
      updateComposer();
    }
    return;
  }
  await submitInstruction(instruction, [...selectedFiles], instruction);
}
async function submitEditedTable(markdown: string) {
  chatDrawerController.open();
  if (!thread.target) await openThread();
  if (!thread.ready) throw new Error("Control session is not ready.");
  if (activeTaskId) throw new Error("The operator is already handling a task.");
  await submitInstruction(markdown, []);
}
taskInput.addEventListener("input", updateComposer);
taskInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
    event.preventDefault();
    if (!event.repeat) taskForm.requestSubmit();
  }
});
function respondToApproval(decision: "approve" | "deny") {
  const pending = pendingApproval;
  if (!pending) return;
  void sendCommand("ApprovalRespond", { approvalId: pending.approvalId, decision }, pending.taskId)
    .then(() => {
      if (pendingApproval === pending) showPendingPrompt(null);
      void refreshCatalog().catch(() => undefined);
    })
    .catch(showError);
}
$("#approve").addEventListener("click", () => respondToApproval("approve"));
$("#deny").addEventListener("click", () => respondToApproval("deny"));
questionForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const pending = pendingQuestion;
  if (!pending?.taskId) return;
  const data = new FormData(questionForm);
  const answers = pending.payload.questions.map((_, index) => {
    const values = data.getAll(`question-${index}`).map(String);
    const custom = String(data.get(`question-${index}-custom`) ?? "").trim();
    return custom ? [...values, custom] : values;
  });
  if (answers.some((answer) => !answer.length)) {
    showError(new Error("Answer every question"));
    return;
  }
  void sendCommand(
    "QuestionRespond",
    { questionId: pending.payload.questionId, answers },
    pending.taskId,
  )
    .then(() => {
      if (pendingQuestion === pending) showPendingPrompt(null);
      void refreshCatalog().catch(() => undefined);
    })
    .catch(showError);
});
revokeButton.addEventListener("click", () => {
  if (lifecycleBusy) {
    showLifecycleError(new Error("Wait for the current lifecycle operation before revoking"));
    return;
  }
  if (!confirm("Revoke this device? A new one-time QR will be required.")) return;
  deactivatePhoneInbox("This phone was revoked.");
  void (
    voiceCall.phase === "active" || voiceCall.phase === "connecting"
      ? stopVoice()
      : Promise.resolve()
  )
    .then(() => {
      clearPrewarmedOpenAiMedia();
      liveCamera.invalidateOwnerProfile();
      thread.forget();
      clearTask();
      clearChat();
      return Native.disconnectControl();
    })
    .then(() => Native.revoke())
    .then(showApp)
    .catch(showError);
});

void Native.addListener(
  "controlMessage",
  (event) => void onControlMessage(event.message).catch(showError),
);
void Native.addListener("controlStatus", (event) => {
  if (
    import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1" &&
    acceptanceStartupEvents.length < 64
  )
    acceptanceStartupEvents.push(`control-status:${event.state}`);
  if (event.state === "reconnecting") {
    const target = thread.target;
    if (!target || target.sessionId !== event.sessionId || target.provider !== event.provider)
      return;
    actionApprovalCard.show(null);
    draftCard.show(null);
    screenShare.clear();
    void liveCamera.onDisconnected();
    void thread
      .connect(
        {
          ...target,
          mode: "resume",
          afterSequence: Math.max(thread.sequence, event.afterSequence ?? 0),
        },
        async () => {},
      )
      .then((session) => {
        setSessionConnection(mediaRecovery ? "Reconnecting voice" : connectedVoiceLabel());
        void phoneInboxHost?.sync().then(consumePendingPhoneInboxAction);
        renderCatalog();
        void reconcileCommandReceipts(session).catch(showError);
        void speakPendingOpenAiResults().catch(showError);
        void recoverOpenAiMedia().catch(showError);
        if (
          !mediaRecovery &&
          pendingReplayAnalysisSwap &&
          voiceCall.phase === "active" &&
          activeProvider === "openai"
        ) {
          const replaySwap = pendingReplayAnalysisSwap;
          pendingReplayAnalysisSwap = undefined;
          outgoingSwapMedia = openAiMedia;
          void openAiMedia?.setOutputEnabled(false).catch(() => undefined);
          analysisSwapQueue.schedule(replaySwap.mode, replaySwap.generation);
        }
        if (voiceCall.phase === "active" && !mediaRecovery) void liveCamera.syncAvailability();
      })
      .catch(() => {
        /* Native owns the handshake timeout and next attempt. */
      });
    return;
  }
  if (event.state === "connected") {
    if (thread.ready) void phoneInboxHost?.sync().then(consumePendingPhoneInboxAction);
    if (voiceCall.phase === "connecting" || voiceCall.phase === "active")
      setSessionConnection(
        openAiMedia?.sessionStarted
          ? "Voice connected · Reconnecting control"
          : "Control connected",
      );
    return;
  }
  screenShare.clear();
  void liveCamera.onDisconnected();
  clearPrewarmedOpenAiMedia();
  actionApprovalCard.show(null);
  draftCard.show(null);
  const message = "Control disconnected before acknowledgement";
  rejectPendingLateOutcomeRequests("Control disconnected before result recovery completed");
  analysisModeControl.rejectPending("Control disconnected before analysis mode updated");
  btwClient.rejectPending("Control disconnected before side question answered");
  phoneCallLiveClient.rejectPending("Control disconnected before phone-line request completed");
  deactivatePhoneInbox("Control disconnected.");
  phoneCallPanel.setSnapshot(null);
  btwDrawer.dismiss();
  analysisCompanion.clear({ resetConnection: true });
  thread.disconnect(message);
  if (event.terminal) {
    liveCamera.invalidateOwnerProfile();
    thread.forget();
    commandReceipts.rejectAll("Control session refused");
    setSessionConnection("Disconnected");
    if (voiceCall.phase === "active" || voiceCall.phase === "connecting")
      void stopVoice().catch(showError);
    updateComposer();
    return;
  }
  if (
    openAiMedia &&
    !mediaRecovery &&
    !analysisSwapQueue.isSwapping() &&
    voiceCall.phase !== "ending" &&
    !openAiMedia.survivesControlDisconnect
  ) {
    void stopVoice().then(reconnectThread).catch(showError);
  }
  updateComposer();
  setSessionConnection(
    openAiMedia?.sessionStarted ? "Voice connected · Reconnecting control" : "Disconnected",
  );
});
void Native.addListener("phoneInboxAction", () => {
  void consumePendingPhoneInboxAction();
});
void Native.addListener("foregroundLost", () => {
  actionApprovalCard.show(null);
  draftCard.show(null);
  phoneInboxBackgroundSession = capturePhoneInboxBackgroundSession({
    identity: thread.identity,
    enrolled,
    isIPad,
    androidDeviceId,
  });
  deactivatePhoneInbox("Control suspended.", { clearNotifications: false });
  screenShare.clear();
  void liveCamera.onForegroundLost();
  clearPrewarmedOpenAiMedia();
  foregroundEpoch.abort();
  foregroundEpoch = new AbortController();
  suspended = true;
  syncHealthPolling();
  if (voiceCall.phase === "active" || voiceCall.phase === "connecting")
    void stopVoice(true, true).catch(showError);
  else {
    thread.disconnect("Control suspended");
    commandReceipts.rejectAll("Control suspended");
    rejectPendingLateOutcomeRequests("Control suspended");
    if (thread.target) setSessionConnection();
    updateComposer();
  }
});
void Native.addListener("foregroundReady", (event) => {
  foregroundEpoch.abort();
  foregroundEpoch = new AbortController();
  const signal = foregroundEpoch.signal;
  suspended = false;
  reminderStrip.refresh();
  deactivatePhoneInbox("Device resumed.", { clearNotifications: false });
  if (enrolled && !isIPad && thread.ready)
    void phoneInboxHost?.sync().then(consumePendingPhoneInboxAction);
  if (enrolled) document.dispatchEvent(new CustomEvent("overseer-plugins-changed"));
  if (enrolled) void configureCalendar().catch(showError);
  if (enrolled || !isIPad) void Native.callLocation({}).then(renderCallLocation).catch(showError);
  if (!isIPad) void Native.callMotion?.({}).then(renderCallMotion).catch(showError);
  if (enrolled && !isIPad) {
    void refreshMusicPlaybackAccess().catch(showError);
    void refreshDefaultAssistantAccess().catch(showError);
    void refreshScreen().catch(showError);
    void refreshPhoneLineRoleAndSync();
  }
  syncHealthPolling();
  if (event.assistantLaunch) {
    if (appReady && enrolled)
      void consumeAndStartAssistantVoice(
        event.resuming === true,
        signal,
        event.assistantLaunchId,
      ).catch(showError);
    return;
  }
  // The active service owns this socket even across an Activity resume.
  if (voiceCall.phase === "active" || event.resuming) {
    if (voiceCall.phase === "active") void liveCamera.syncAvailability();
    return;
  }
  void (voiceCall.ending ?? Promise.resolve())
    .catch(showError)
    .then(reconnectThread)
    .catch(showError);
});

if (initialEnrollment) {
  document.documentElement.setAttribute("data-launch-pending", "");
  void initialEnrollment.then(displayApp).catch((error) => {
    showError(error);
    finishInitialScreen();
  });
} else {
  enrollment.textContent = "Install the Android app to enroll.";
}
