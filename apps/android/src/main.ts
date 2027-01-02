import { saveRecording, type RecordingChunk } from "./recording-save.ts";
import {
  Capacitor,
  registerPlugin,
  SystemBars,
  SystemBarsStyle,
  SystemBarType,
  type PluginListenerHandle,
} from "@capacitor/core";
import {
  actionApprovalControlMessageSchema,
  analysisCompanionControlMessageSchema,
  analysisReadoutControlMessageSchema,
  analysisSelectResultControlMessageSchema,
  callCostUpdatedControlMessageSchema,
  draftCardControlMessageSchema,
  isDaemonApprovalId,
  createOwningClientDeliveryController,
  defaultSettingsRecordSchema,
  dbToLinearGain,
  owningClientSessionSchema,
  parseEventEnvelope,
  pluginsChangedControlMessageSchema,
  resolveVoiceOptionOutputGainDb,
  sessionCallControlMessageSchema,
  conversationControlMessageSchema,
  conversationPageSchema,
  conversationUpdatesSchema,
  waitingTasksControlMessageSchema,
  sessionPlanControlMessageSchema,
  sessionPlanMutationResultSchema,
  sessionPlanSuccessResultSchema,
  operatorModelChoiceSchema,
  problemReportResultSchema,
  settingsCapabilitiesSchema,
  voiceCallEndedControlMessageSchema,
  OPENAI_OUT_OF_CREDITS,
  voiceTroubleText,
  personaSummaryLanguage,
  alertedCard,
  assistantMessageSequence,
  type CallConnectLatencySample,
  type CallConnectSurface,
  type ConversationLeg,
  type DeviceSceneRequest,
  type DefaultSettingsRecord,
  readAloudChunkSchema,
  type ReadAloudRequest,
  type VoicePreviewRequest,
  type EventEnvelope,
  MAX_INLINE_IMAGE_BYTES,
  MAX_ATTACHMENT_FILES,
  MAX_ATTACHMENT_BYTES,
  type OwningClientSession,
  type ConversationSeen,
  type PhoneAccess,
  type PhoneInboxItem,
  type PhoneInboxSnapshot,
  type PhonePhotosAccess,
  type ProblemReportRequest,
  type SettingsCapabilities,
  type VoiceProvider,
  type VoiceSettings,
} from "@overseer/protocol";
import {
  createAndroidCommand,
  CommandRefused,
  createCommandSender,
  PendingCleanup,
} from "./control.ts";
import { setPanel } from "./panel.ts";
import { deviceSceneActivity, deviceScenes } from "./device-scenes.ts";
import { currentAppearance } from "./appearance.ts";
import {
  AcceptanceTaskEventProjection,
  type AcceptanceTaskEvent,
} from "./acceptance-task-events.ts";
import {
  mountChatPreferences,
  mountChatTimeline,
  ReadAloudProblem,
  readAloudProblem,
  translatorsFor,
} from "@overseer/ui/chat";
import type { MediaAction, OpenMedia } from "@overseer/ui/chat-model";
import { createConversation, type Reach } from "@overseer/ui/conversation";
import { mediaFileName } from "@overseer/ui/media-file-name";
import { createSeenReporter } from "@overseer/ui/seen-reporter";
import { createAttentionReporter } from "@overseer/ui/attention";
import { createVoiceDefaults, settingsScope, settingsScopeFeed } from "@overseer/ui/voice-defaults";
import { bindVoiceDefaults } from "@overseer/ui/voice-defaults-form";
import { mountCallShell } from "./call-shell.ts";
import { mountChatDrawer } from "./chat-drawer.ts";
import { connectionLabel } from "./connection-label.ts";
import {
  createChatPhotos,
  isPhoto,
  readBase64,
  showPhoto,
  type PhotoDecoder,
} from "./chat-photo.ts";
import {
  ANDROID_URI,
  type AndroidPick,
  mountComposerAttachments,
  pickedAttachment,
  uploadProblem,
  uploadSource,
} from "./composer-attachments.ts";
import { createCaptionPresenter, mountWorkStatus } from "@overseer/ui/chat-events";
import { createWaitingMessages } from "@overseer/ui/waiting-messages";
import "@fontsource-variable/dm-sans";
import "./style.css";
import "./ambient-app.css";
import "@overseer/ui/halo-shell.css";
import "./call-shell.css";
import "./analysis-mode-ui.css";
import "@overseer/ui/settings-workspace.css";
import { mountSettingsWorkspace } from "@overseer/ui/settings-workspace";
import {
  type ClientDeliveryControlClientMessage,
  type MainPhoneChoice,
  type PhoneLineSettings,
  type PhoneLineSettingsUpdate,
  phonesForCallsSchema,
  type PhonesForCallsUpdate,
} from "@overseer/protocol";
import { renderPhoneChoice } from "@overseer/ui/phone-choice";
import { renderAndroidPhoneLineSettings } from "./phone-line-settings.ts";
import { askThisPhone, followPhoneChoice, type NextTap } from "./phones-for-calls.ts";
import { mountWatchSettings, type WatchUpdatePlugin } from "./watch-settings.ts";
import { describePhoneCommands, type PhoneCommandsStatus } from "./phone-commands.ts";
import { PhoneLineController } from "./phone-line-controller.ts";
import { AndroidVoiceLifecycle, voiceRefusal } from "./voice-lifecycle.ts";
import {
  coordinateStartupAssistantLaunch,
  coordinateWarmAssistantResume,
  waitForDocumentVisible,
  type AssistantLaunchConsumption,
} from "./assistant-launch.ts";
import { resumeThroughBridge } from "./reminder-resume.ts";
import { healthThrough, watchServiceHealth } from "./service-health.ts";
import { AndroidThreadConnection, ThreadRefused, type AndroidThread } from "./thread-connection.ts";
import { mountDictation } from "@overseer/ui/dictation";
import { createDraft } from "@overseer/ui/draft";
import { createLegConnection, type Route } from "@overseer/ui/leg-connection";
import {
  createOutbox,
  deviceUnsentStore,
  Interrupted,
  NeverArrived,
  type MessageCommand,
  type UnsentMessage,
} from "@overseer/ui/outbox";
import { createOwnWork } from "@overseer/ui/own-work";
import { createCallAudioControls, type RunningCallAudio } from "./call-audio.ts";
import { createLiveCameraControls } from "./live-camera.ts";
import { createMobileLiveVideoStatsPublisher } from "./live-video-stats.ts";
import type { ControlMessage } from "./control-messages.ts";
import { createSurfacedOutcomes } from "./surfaced-outcomes.ts";
import { createSignOut, requestRevocation } from "./sign-out.ts";
import { mountCallOutputPicker } from "./call-output-picker.tsx";
import {
  liveInterruptInstruction,
  LiveSpeakingState,
  liveAppendEvent,
  liveErrorText,
  isOutOfCredits,
} from "@overseer/provider-openai";
import {
  AssistantScreenShare,
  type AssistantScreenStatus,
  type ScreenControl,
} from "./assistant-screen.ts";
import {
  AndroidOpenAiMedia,
  finalMobileHangup,
  type NativeMediaStats,
} from "./native-openai-media.ts";
import {
  cardTexts,
  callCostReceipt,
  dismissCallReceipt,
  publishUsageCall,
  createBtwControlClient,
  isPointInsideOrb,
  createApprovalFiles,
  mountActionApprovalCard,
  analysisRequestElements,
  mountAnalysisCompanion,
  mountBtwDrawer,
  mountDraftCard,
  mountHistoryPanel,
  mountObjectives,
  createOwnCards,
  mountOwnerCards,
  mountPhoneCallPanel,
  mountPhoneInbox,
  showOutsideCalls,
  mountPlanChecklistPanel,
  mountProblemReporter,
  mountPausedReminders,
  configureVoicePreview,
  lastPersona,
  mountReminderStrip,
  rememberPersona,
  parseBtwCommand,
  type HistoryChange,
  type HistoryScope,
  type PhoneInboxController,
  type PlanChecklistPanelApi,
  type VoiceOrbActivity,
} from "@overseer/ui";
import { createAndroidVoiceOrb } from "./voice-orb.ts";
import { createAndroidPhoneCallLiveClient, watchPhoneCalls } from "./phone-call-live-client.ts";
import { createAndroidPhoneInboxClient } from "./phone-inbox-client.ts";
import {
  createAndroidPhoneInboxHost,
  createPhoneInboxTargetOpener,
  type AndroidPhoneInboxDeactivateOptions,
  type AndroidPhoneInboxHost,
  type AndroidPhoneInboxNotificationTarget,
} from "./phone-inbox-host.ts";
import { createAnalysisModeController } from "@overseer/ui/analysis-mode-ui";
import { createAnalysisModeAudioGate } from "@overseer/ui/analysis-mode-audio-gate";
import { playAnalysisTransitionTone } from "@overseer/ui/analysis-mode-sound";
import { createAnalysisModeSwapQueue } from "@overseer/ui/analysis-mode-swap";
import { createAnalysisModeControl } from "./analysis-mode-control.ts";
import { enhanceNativeSelects, refreshEnhancedSelect } from "@overseer/ui/select-enhancer";
import "@overseer/ui/voice-orb.css";

type EnrollmentStatus = {
  enrolled: boolean;
  pairingChanged?: boolean;
  pairingError?: string;
  pairingErrorCode?: string;
  deviceId?: string;
  displayName?: string;
  origin?: string;
  appVersion?: string;
};
type CallLocationPreferences = { enabled: boolean; permission: "precise" | "approximate" | "off" };
type PhoneMessagesPreferences = {
  /** Absent on a device that cannot receive texts. */
  texts?: PhoneAccess;
  contacts: PhoneAccess;
  /** Whether Android can keep a text with a code from this app for some hours. */
  codesHeldBack: boolean;
};
type CallMotionPreferences = { enabled: boolean; permission: "allowed" | "off" };
/** A call that the phone's assistant button started. It can run without the app. */
type AssistantCall = { id: string; sessionId: string };
type NativeBridge = {
  assistantCall(): Promise<{ call?: AssistantCall }>;
  musicPlaybackAccess(options: { settings?: boolean }): Promise<{ enabled: boolean }>;
  defaultAssistantAccess(options: {
    settings?: boolean;
    unlockToCall?: boolean;
  }): Promise<{ available: boolean; enabled: boolean; unlockToCall: boolean }>;
  consumeAssistantLaunch(options?: { expectedId?: number }): Promise<AssistantLaunchConsumption>;
  beginPhoneInboxRead(): Promise<{ read: number }>;
  syncPhoneInboxNotifications(options: {
    snapshot: PhoneInboxSnapshot;
    read: number;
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
  phoneMessages(options: {
    texts?: boolean;
    contacts?: boolean;
    offer?: boolean;
    settings?: boolean;
  }): Promise<PhoneMessagesPreferences>;
  phoneFiles(options: {
    photos?: boolean;
    files?: boolean;
    offer?: boolean;
    settings?: boolean;
  }): Promise<{ photos: PhonePhotosAccess; files: PhoneAccess }>;
  phoneCommands(options: { settings?: boolean }): Promise<PhoneCommandsStatus>;
  callMotion(options: {
    enabled?: boolean;
    offer?: boolean;
    settings?: boolean;
  }): Promise<CallMotionPreferences>;
  checkPermissions(): Promise<{ microphone: string }>;
  requestPermissions(options: { permissions: ["microphone"] }): Promise<{ microphone: string }>;
  enterPairingCode(options: { appearance: string }): Promise<EnrollmentStatus>;
  scanEnrollment(): Promise<EnrollmentStatus>;
  status(): Promise<EnrollmentStatus | { pending: true }>;
  status(options: { wait: true }): Promise<EnrollmentStatus>;
  firstScreenReady(): Promise<void>;
  installUpdate(): Promise<void>;
  /** With `local` only on this device, because the daemon does not know it any more. */
  revoke(options?: { local: boolean }): Promise<{ revoked: boolean }>;
  getSessionCatalogPage(options: { limit: number; cursor?: string }): Promise<unknown>;
  getSessionCatalogStatus(): Promise<unknown>;
  requestScene(options: DeviceSceneRequest): Promise<unknown>;
  /** Only on Android. */
  getHealth(): Promise<unknown>;
  getConversationPage(options: { limit: number; before?: string }): Promise<unknown>;
  getConversationUpdates(options: { after: string }): Promise<unknown>;
  previewHistoryDeletion(options: { scope: HistoryScope }): Promise<unknown>;
  retryHistoryDeletion(options: { deletionOperationId: string }): Promise<unknown>;
  getSettingsCapabilities(options?: {
    search?: string;
    includeFavorites?: boolean;
    includeBrain?: boolean;
  }): Promise<SettingsCapabilities>;
  getProblemReportDefaultModel(): Promise<unknown>;
  getReminders(options?: { watch: string }): Promise<unknown>;
  ackReminderItem(options: { itemId: string }): Promise<unknown>;
  resumeReminder(options: { reminderId: string; revision: number }): Promise<unknown>;
  sendProblemReport(report: ProblemReportRequest): Promise<unknown>;
  objectives(request: import("@overseer/ui").ObjectiveRequest): Promise<unknown>;
  /** Android only. Whether Back closes what is open in the page, which hears `overseer-back`. */
  takeBack(options: { open: boolean }): Promise<void>;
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
  previewVoice(options: VoicePreviewRequest): Promise<unknown>;
  dictationActive(options: { active: boolean; holdsUpdate: boolean }): Promise<void>;
  transcribeDictation(options: { base64: string; type: string; seconds: number }): Promise<unknown>;
  /** Android only. */
  readAloud(options: ReadAloudRequest): Promise<unknown>;
  memoryCheck(request?: { requestId: string; focus: string }): Promise<unknown>;
  openExternalUrl(options: { url: string }): Promise<void>;
  getOwnWriting(): Promise<unknown>;
  putOwnWriting(options: import("@overseer/protocol").OwnWritingUpdate): Promise<unknown>;
  getPhoneLineSettings(): Promise<PhoneLineSettings>;
  chooseMainPhone(choice: MainPhoneChoice): Promise<PhoneLineSettings>;
  getPhonesForCalls(): Promise<unknown>;
  choosePhoneForCalls(options: PhonesForCallsUpdate): Promise<unknown>;
  putPhoneLineSettings(options: PhoneLineSettingsUpdate): Promise<PhoneLineSettings>;
  connectControl(options: {
    mode: "start" | "resume";
    sessionId: string;
    afterSequence: number;
    provider: VoiceProvider;
    voiceCallId?: string;
    captureId?: string;
    /** Only looks after something in this leg. The device goes on with the one from before. */
    visit?: boolean;
  }): Promise<{ state: string }>;
  prepareChatPhoto: PhotoDecoder;
  pickChatFiles(options: {
    media: boolean;
    count: number;
  }): Promise<{ files: AndroidPick[] } | undefined>;
  addListener(
    eventName: "uploadProgress",
    listener: (progress: { id: string; sent: number; total: number }) => void,
  ): Promise<PluginListenerHandle>;
  chatTransfer(options: {
    id: string;
    start?: boolean;
    uri?: string;
    filename?: string;
    release?: boolean;
  }): Promise<{ sent?: number; total?: number; hash?: string }>;
  uploadChatAttachment(options: {
    hash?: string;
    id: string;
    uri?: string;
    sessionId: string;
    connectionEpoch: number;
    filename: string;
    base64?: string;
  }): Promise<{ attachment: { id: string } }>;
  saveChatAsset(options: {
    sessionId: string;
    assetId: string;
    filename: string;
    mime?: string;
  }): Promise<void>;
  sendScreenControl(options: ScreenControl): Promise<{ sent: boolean }>;
  controlBusy(options: {
    sessionId: string;
    connectionEpoch: number;
    busy: boolean;
  }): Promise<void>;
  sendControl(options: { message: string }): Promise<{ sent: boolean }>;
  disconnectControl(options?: { afterVoice: boolean }): Promise<{ closed: boolean }>;
  /** iPad only. */
  setAppearance(options: { appearance: string }): Promise<void>;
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
  reportCallLatency(sample: CallConnectLatencySample): Promise<unknown>;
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
      provider?: VoiceProvider;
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
  addListener(
    eventName: "assistantCall",
    listener: (call: AssistantCall) => void,
  ): Promise<PluginListenerHandle>;
};

const isAndroid = Capacitor.getPlatform() === "android";
const isIPad = Capacitor.getPlatform() === "ios";
const Native = registerPlugin<NativeBridge>("SecureCredential");
const ChatMedia = registerPlugin<{
  recordingChunk(part: RecordingChunk): Promise<void>;
  save(media: { url: string; title: string }): Promise<{ gallery: boolean }>;
  share(media: { url: string; title: string }): Promise<void>;
}>("ChatMedia");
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
let updatePhoneForm: Awaited<ReturnType<typeof renderAndroidPhoneLineSettings>>;
async function refreshPhoneLineRoleAndSync(): Promise<void> {
  const here = androidDeviceId;
  if (!enrolled || !phoneLineController || !here) return;
  try {
    const settings = await Native.getPhoneLineSettings().catch(() => latestPhoneLineSettings);
    if (here !== androidDeviceId || !enrolled) return;
    if (settings) await applyPhoneRouting(settings, here);
    await phoneLineController.refreshRoleAndSync(latestPhoneLineSettings);
  } catch {
    // Phone-line sync is best-effort and never blocks regular Android app startup.
  }
}

async function applyPhoneRouting(settings: PhoneLineSettings, here: string) {
  if (latestPhoneLineSettings && settings.revision < latestPhoneLineSettings.revision) return;
  latestPhoneLineSettings = settings;
  const banner = $("#phone-choice");
  const choose = async (choice: MainPhoneChoice) => {
    if (here !== androidDeviceId || !enrolled) return;
    let saved;
    try {
      saved = await Native.chooseMainPhone(choice);
    } catch (error) {
      if (["HTTP_403", "HTTP_409"].includes((error as { code: string }).code))
        void refreshPhoneLineRoleAndSync();
      throw error;
    }
    if (here !== androidDeviceId || !enrolled) return;
    setResult("Main phone saved.");
    await applyPhoneRouting(saved, here);
    await phoneLineController?.refreshRoleAndSync(saved).catch(() => undefined);
    deactivatePhoneInbox("Phone line role changed.");
    void phoneInboxHost?.sync().then(phoneInboxOpener.run);
  };
  renderPhoneChoice($("#phone-choice-settings"), settings, choose, { here });
  banner.hidden = true;
  if (settings.routing?.choices.length && localStorage.getItem("phone-choice-later") !== here) {
    renderPhoneChoice(banner, settings, choose, {
      here,
      later() {
        localStorage.setItem("phone-choice-later", here);
        banner.hidden = true;
        setResult("Choose a phone later in Phone line settings.");
      },
    });
  }
  if (phoneLineController) {
    const note = await followPhoneChoice(settings, here, localStorage, phoneLineController);
    if (note && here === androidDeviceId && enrolled) setResult(note);
  }
  updatePhoneForm?.(settings);
}

const phoneLineTaps = (phone: PhoneLineController): Record<NextTap, () => Promise<unknown>> => ({
  switch_on: () => refreshPhoneLineRoleAndSync(),
  become_phone_app: () => phone.requestDialerRole(),
  choose_phone_app: () => phone.openDefaultAppsSettings(),
  open_shizuku: () => phone.openShizuku(),
  allow_shizuku: () => phone.requestShizukuPermission(),
  allow_calls: () => phone.requestPhonePermissions(),
  choose_sound: async () => $("#android-phone-audio-backend-trigger").focus(),
  leave_airplane_mode: () => phone.openAirplaneModeSettings(),
});
const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const enrollment = $("#enrollment");
const voice = $("#voice");
const conversationPanel = $("#conversation-panel");
const settingsPanel = $("#settings-panel");
let revoking = false;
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
let workPending = false;
const workStatus = mountWorkStatus($("#work-status"), (_text, busy) => {
  if (workPending === busy) return;
  workPending = busy;
  syncControlWork();
  syncVoiceOrb();
});
const voiceToggle = $("#voice-toggle") as HTMLButtonElement;
const voiceToggleLabel = voiceToggle.querySelector<HTMLElement>(".voice-toggle__label")!;
const chatDrawer = $("#conversation-panel");
const chatDrawerToggle = $("#chat-drawer-toggle") as HTMLButtonElement;
const chatThreadFeed = $(".thread-feed");
const voiceOrb = createAndroidVoiceOrb($("#android-orb-host"));
const interruptButton = $("#interrupt") as HTMLButtonElement;
const cancelButton = $("#cancel") as HTMLButtonElement;
const taskForm = $("#task-form") as HTMLFormElement;
const taskInput = $("#task") as HTMLTextAreaElement;
const sendTaskButton = taskForm.querySelector<HTMLButtonElement>('button[type="submit"]')!;

const pickAttachments = $<HTMLButtonElement>("#pick-attachments");
const composerAttachments = mountComposerAttachments(
  taskForm,
  $("#app"),
  addSelectedFiles,
  isAndroid ? pickChatFiles : undefined,
);
const selectedFiles = new Set<File>();
const chatPhotos = createChatPhotos(
  Capacitor.getPlatform() === "android" ? (part) => Native.prepareChatPhoto(part) : undefined,
);
let preparingPhotos = false;
const uploadStatus = $("#upload-status");
/**
 * The names of those that were added before the app was closed, one for each file. Two can be the
 * same. They have to be added again.
 */
let lostFiles: string[] = [];
function dropLostFile(name: string) {
  const at = lostFiles.indexOf(name);
  if (at >= 0) lostFiles.splice(at, 1);
}
const pickedFiles = $("#picked-files");
const approval = $("#approval");
const approvalHeading = $("#approval-heading");
const approvalPrompt = $("#approval-prompt");
const question = $("#question");
const questionHeading = $("#question-heading");
const questionPrompt = $("#question-prompt");
const questionForm = $("#question-form") as HTMLFormElement;
const result = $("#result");
enhanceNativeSelects(document);

const thread = new AndroidThreadConnection({
  onReady: onConnected,
  onLost() {
    healthPolling?.controlChanged();
    syncPhoneCalls(undefined);
    sceneActivity.update();
    isCaughtUp = false;
    chat.lost();
    reminderStrip.watch(undefined);
    objectives.disconnected();
    ownerCards.disconnected();
    attention.disconnected();
  },
});
function sendControl<T extends ControlMessage>(message: T) {
  return Native.sendControl({ message: JSON.stringify(message) });
}
const btwClient = createBtwControlClient({
  send: async (message) => {
    const { sent } = await sendControl(message);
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
    const { sent } = await sendControl(message);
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
const phoneCallPanel = mountPhoneCallPanel($("#phone-call-panel-root"), phoneCallLiveClient, () =>
  ownCards.language(),
);
const syncPhoneCalls = watchPhoneCalls(phoneCallLiveClient, phoneCallPanel.setSnapshot);
function refreshPhoneCalls() {
  syncPhoneCalls(
    enrolled && !suspended && !document.hidden && !visiting ? thread.identity : undefined,
  );
}
document.addEventListener("visibilitychange", refreshPhoneCalls);
let androidDeviceId: string | undefined;
/** Since this connection the chat has everything, so it shows whether a message arrived. */
let isCaughtUp = false;
/** Another leg that is connected only to be Reset. Nothing of it shows as this device's own. */
let visiting: string | undefined;
let lifecycleBusy = false;
let suspended = false;
let enrolled = false;
let appReady = false;
let foregroundEpoch = new AbortController();
let serviceOrigin: string | undefined;
let serviceOnline: boolean | undefined;
let healthPolling: ReturnType<typeof watchServiceHealth> | undefined;
let sessionConnectionLabel: string | undefined;
let chatReach: Reach = "fine";
const CONTROL_RECOVERY = "Voice connected · Reconnecting control";

const unlockPhoneButton = $<HTMLButtonElement>("#unlock-phone-call");
let approvePhoneCall: (() => Promise<void>) | undefined;
unlockPhoneButton.addEventListener("click", () => {
  const approve = approvePhoneCall;
  if (
    approve &&
    document.visibilityState === "visible" &&
    confirm(cardTexts(ownCards.language()).composer.confirm)
  )
    void approve().catch(showError);
});
let phoneInboxHost: AndroidPhoneInboxHost | undefined;
function deactivatePhoneInbox(reason?: string, options?: AndroidPhoneInboxDeactivateOptions): void {
  phoneInboxHost?.deactivate(reason, options);
  if (options?.clearNotifications) phoneInboxOpener.forget();
}
const phoneInboxClient = createAndroidPhoneInboxClient({
  saveRecording: isIPad
    ? undefined
    : (blob) => saveRecording(blob, (part) => ChatMedia.recordingChunk(part)),
  onUnlockOffer: (approve) => {
    approvePhoneCall = approve;
    unlockPhoneButton.hidden = !approve;
  },
  send: async (message) => {
    const { sent } = await sendControl(message);
    return { sent };
  },
  onRejected: () => {
    deactivatePhoneInbox("Phone inbox authorization lost.", { clearNotifications: true });
  },
});
function phoneInboxEligible(): boolean {
  if (!enrolled || suspended || !thread.ready || !thread.identity) return false;
  if (thread.identity.owner !== "android" || !androidDeviceId) return false;
  return thread.identity.recipientId === `android:${androidDeviceId}`;
}
const phoneInboxNotifications =
  Capacitor.getPlatform() === "android"
    ? {
        beginRead: async () => (await Native.beginPhoneInboxRead()).read,
        sync: async (snapshot: PhoneInboxSnapshot, read: number) =>
          (await Native.syncPhoneInboxNotifications({ snapshot, read })).synced,
        clear: async () => {
          await Native.clearPhoneInboxNotifications();
        },
      }
    : undefined;
let phoneInbox: PhoneInboxController | undefined;
phoneInboxHost = createAndroidPhoneInboxHost({
  root: $("#phone-inbox-root"),
  client: phoneInboxClient,
  mount: (root, api) =>
    (phoneInbox = mountPhoneInbox(root, api, {
      language: () => ownCards.language(),
      isOpen: () => chatDrawer.dataset.open === "true",
      open: () => chatDrawerController.open(),
      input: taskInput,
      hasAttachments: () => selectedFiles.size > 0,
      openConversation: (sessionId, item) => void showInChat(sessionId, item).catch(showError),
      waitingQuestion(cardId) {
        const own = pendingQuestion;
        if (own?.payload.questionId !== cardId) return ownerCards.question(cardId);
        return {
          key: `own ${cardId} ${ownPrompt.opening()}`,
          question: own.payload,
          language: ownCards.language(),
          notice: ownerCards.notice(),
          answer: (answers) => respondToQuestion(own, answers),
        };
      },
      decisionOf: (cardId) => ownerCards.decisionOf(cardId),
      waitingCards,
      showCard: showWaitingCard,
      onUntold: showError,
      onSnapshot: showOutsideCalls(
        // Every device's part of the conversation is in this chat.
        () => true,
        (calls) => chatTimeline.setOutsideCalls(calls),
      ),
    })),
  checkEligibility: phoneInboxEligible,
  showCard: showWaitingCard,
  showMessage: showInChat,
  ...(phoneInboxNotifications ? { notifications: phoneInboxNotifications } : {}),
  onRefreshed: () => void phoneInboxOpener.refreshed(),
});

const phoneInboxOpener = createPhoneInboxTargetOpener({
  ready: () =>
    Capacitor.isNativePlatform() &&
    Boolean(enrolled && !suspended && thread.ready && thread.identity) &&
    Boolean(phoneInboxHost?.isMounted()),
  consume: async () => (await Native.consumePhoneInboxAction()).target,
  showReminder: (reminderId) => {
    closePanel();
    chatDrawerController.close();
    reminderStrip.show(reminderId);
  },
  open: async (target) => (await phoneInboxHost?.openNotificationTarget(target)) ?? false,
  onOpened: () => chatDrawerController.open(),
});

/** A reminder shows at once. Anything else waits for the connection, which the app always looks for. */
async function openPhoneInboxAction(): Promise<void> {
  if (!enrolled || !Capacitor.isNativePlatform()) return;
  if (!thread.ready) await phoneInboxOpener.take();
  await phoneInboxOpener.run();
}

function renderConnectionBadge() {
  connection.hidden = !enrolled;
  const label = connectionLabel({
    session: sessionConnectionLabel,
    reach: chatReach,
    isReady: thread.ready,
    isServiceUp: serviceOnline,
  });
  connection.textContent = label;
  connection.dataset.online = String(!sessionConnectionLabel && label === "Online");
  connection.dataset.healthy = String(
    sessionConnectionLabel
      ? sessionConnectionLabel === "Connected" || voiceCall?.phase === "connecting"
      : label === "Online" || label === "Checking…",
  );
  connection.dataset.short =
    sessionConnectionLabel === CONTROL_RECOVERY ? "Reconnecting" : (connection.textContent ?? "");
}

function syncHealthPolling() {
  if (!serviceOrigin || suspended || document.hidden) {
    healthPolling?.stop();
    healthPolling = undefined;
    serviceOnline = undefined;
    renderConnectionBadge();
  } else if (!healthPolling) {
    healthPolling = watchServiceHealth(
      serviceOrigin,
      (online) => {
        // Reconcile reminders acknowledged elsewhere while this phone could not reach the daemon.
        if (online && serviceOnline !== true) {
          reminderStrip.refresh();
          chat.retry();
          legConnection.wake();
          void legConnection.keep();
          // A notification tapped while offline is still waiting to open.
          void openPhoneInboxAction().catch(showError);
        }
        serviceOnline = online;
        renderConnectionBadge();
      },
      () => thread.ready && chatReach === "fine" && serviceOnline === true,
      Capacitor.getPlatform() === "android" ? healthThrough(Native) : undefined,
    );
  }
}
document.addEventListener("visibilitychange", syncHealthPolling);
document.addEventListener("visibilitychange", () => {
  seenReporter.check();
  attention.check();
});

function setSessionConnection(label?: string) {
  sessionConnectionLabel = label;
  renderConnectionBadge();
}

let openAiMedia: AndroidOpenAiMedia | undefined;
let openAiPeerGeneration = 0;
let settingsCapabilities: SettingsCapabilities | undefined;

function activeAndroidOutputGain(session?: OwningClientSession): number {
  const defaults = voiceDefaults.view()?.saved.settings;
  const personaId = session?.persona.id ?? thread.identity?.persona.id ?? defaults?.persona_id;
  if (!personaId) return 1;
  const persona = settingsCapabilities?.personas.find((item) => item.id === personaId);
  const voiceId =
    session?.livePersona.voice ?? thread.identity?.livePersona.voice ?? defaults?.realtime.voice;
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
const ownWork = createOwnWork();
/** The leg that `ownWork` is about. */
let workOf: string | undefined;
const renderWaitingMessages = createWaitingMessages($("#waiting-messages"), async (taskId) => {
  try {
    if (!outbox.has(taskId))
      await sendCommand("TaskCancel", { reason: "Stopped from chat" }, taskId);
    else if (!(await outbox.cancel(taskId))) throw new Error("This message is on its way already.");
    settleTable(taskId, new Error("This was not sent."));
  } catch (error) {
    showError(error);
    throw error;
  }
});
let stoppingTaskId: string | undefined;
let pendingApproval: { approvalId: string; taskId: string } | undefined;
type PendingQuestion = Extract<EventEnvelope, { type: "TaskQuestion" }>;
let pendingQuestion: PendingQuestion | undefined;
const commands = createCommandSender({
  connection: () => thread.identity,
  send: sendControl,
});
const sendCommand = commands.send;
let currentActivity: VoiceOrbActivity | "connecting" = "idle";
let voiceCallMinEpoch: number | undefined;
let voiceCallMinSequence = 0;
const analysisModeControl = createAnalysisModeControl(async (message) => {
  const { sent } = await sendControl(message);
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
let callShell!: ReturnType<typeof mountCallShell>;

function syncVoiceOrb(analysisModeOverride?: boolean) {
  const orbActivity: VoiceOrbActivity =
    currentActivity === "connecting" ? "thinking" : currentActivity;
  voiceOrb.setState({
    phase:
      voiceCall?.phase === "active" && currentActivity === "connecting" ? "starting" : "active",
    activity: orbActivity,
    workPending,
    analysisMode: analysisModeOverride ?? analysisMode.getState().active,
  });
}

const analysisCompanion = mountAnalysisCompanion(analysisCompanionRoot, {
  surface: "mobile",
  autoExpand: true,
  onExit: (options) => analysisMode.exit(options),
  callControls: {
    microphone: $<HTMLButtonElement>("#mute-microphone"),
    camera: $<HTMLButtonElement>("#live-camera-toggle"),
    end: voiceToggle,
    elapsed: $("#call-time"),
    cost: $("#call-cost"),
    requests: analysisRequestElements(document),
    running: () => voiceCall.phase === "active" && !mediaRecovery,
    onAttention: () => chatDrawerController.open(),
  },
  onAction: async (request) => {
    if (
      voiceCall.phase !== "active" ||
      mediaRecovery ||
      !thread.ready ||
      thread.identity?.sessionId !== request.sessionId ||
      thread.identity.connectionEpoch !== request.connectionEpoch
    )
      throw new Error("The connection changed");
    const { sent } = await sendControl(request);
    if (!sent) throw new Error("Analysis action unavailable");
  },
  onSelect: async ({ requestId, analysisEpoch, turnId, view }) => {
    if (
      voiceCall.phase !== "active" ||
      mediaRecovery !== undefined ||
      !thread.ready ||
      !thread.identity
    ) {
      throw new Error("No call is running.");
    }
    await analysisModeControl.select({
      requestId,
      analysisEpoch,
      turnId,
      ...(view !== undefined ? { view } : {}),
    });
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
      const blocker = lifecycleBusy
        ? "Overseer is still finishing something. Try Analysis again in a moment."
        : voiceCall.phase === "ending"
          ? "The last call is still ending. Try Analysis again in a moment."
          : undefined;
      if (blocker) {
        showError(new Error(blocker));
        return false;
      }
      if (voiceCall.phase === "idle") toggleVoice();
      return true;
    },
    async onEnter() {
      if (
        voiceCall.phase !== "active" ||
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
          mediaRecovery !== undefined ||
          thread.identity?.sessionId !== sessionId
        ) {
          throw new Error("The call changed meanwhile.");
        }
        if (!response.active) throw new Error("Analysis mode did not activate.");
        if (document.documentElement.dataset.panel) closePanel();
        syncVoiceOrb(true);
      } catch (error) {
        if (voiceCall.isCurrent(generation) && voiceCall.phase === "active" && !mediaRecovery)
          showError(error);
        throw error;
      }
    },
    async onExit({ forget }) {
      if (
        voiceCall.phase !== "active" ||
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
          mediaRecovery !== undefined ||
          thread.identity?.sessionId !== sessionId
        ) {
          throw new Error("The call changed meanwhile.");
        }
        if (response.active) throw new Error("Analysis mode did not exit.");
        analysisCompanion.clear();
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
  if (voiceCall.phase !== "idle") chatTimeline.stopReading();
  sceneActivity.update();
  callShell.setPhase(voiceCall.phase);
  renderActivity();
  renderConnectionBadge();
  const running = voiceCall.phase === "active" && !mediaRecovery;
  if (voiceCall.phase === "idle" || voiceCall.phase === "ending") analysisMode.dropPendingEntry();
  analysisMode.setCallRunning(running);
  if (!running) {
    analysisCompanion.clear({ resetConnection: true });
    voiceCallMinEpoch = undefined;
    voiceCallMinSequence = 0;
    syncVoiceOrb(false);
  }
  renderControls();
  if (voiceCall.phase === "idle") void goOnAfterCall();
}

/** The daemon can choose another leg after a call, and never during one. */
async function goOnAfterCall() {
  if (!(await joinRunningCall())) await legConnection.check();
}

voiceCall = new AndroidVoiceLifecycle(onVoicePhaseChanged);
function currentScreenCall() {
  if (
    !thread.ready ||
    !thread.identity ||
    thread.identity.provider !== "openai" ||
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
  send: sendControl,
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
const surfacedOutcomes = createSurfacedOutcomes(localStorage);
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

async function sendDeliveryControl(message: ClientDeliveryControlClientMessage) {
  const normalized =
    message.type === "client.late_outcome.retrieve"
      ? { type: "client.late_outcome.retrieve" as const, request: message.request }
      : message;
  const sent = await sendControl(normalized);
  if (!sent.sent) throw new Error("Work status receipt was not sent");
}

async function readWorkStatus() {
  await deliveryController.read();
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
  onPresentationError: showError,
  onLateOutcome: (delivery) => {
    const { information, presentation } = delivery.payload.outcome;
    // The chat already shows how the work ended. Only the voice needs what comes by itself.
    if (presentation !== "automatic_reentry" && surfacedOutcomes.add(delivery.deliveryId))
      chatTimeline.append({ role: "assistant", text: information });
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
    overseerAndroidAcceptanceTeardown?: {
      hookRemoved: boolean;
      timerStopped: boolean;
      trackEnded: boolean;
      openAiProviderClosed: boolean;
      controlDisconnected: boolean;
    };
    overseerAndroidOpenAiAcceptance?: {
      sessionId: string;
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
const dictation = mountDictation({
  input: taskInput,
  send: sendTaskButton,
  language: () => lastIdentity?.cardLanguage,
  update: updateComposer,
  mobile: true,
  activity: (active, holdsUpdate) =>
    void Native.dictationActive({ active, holdsUpdate }).catch(showError),
  open: () => chatDrawerController.open(),
  microphone: async () => {
    await requestMicrophone();
    return navigator.mediaDevices.getUserMedia({ audio: true });
  },
  upload: async (audio, seconds) =>
    Native.transcribeDictation({
      base64: await readBase64(audio, "dictation"),
      type: audio.type.split(";")[0]!,
      seconds,
    }),
});
function updateComposer() {
  syncControlWork();
  const instruction = taskInput.value.trim();
  taskInput.disabled = !enrolled;
  const { running } = ownWork;
  const stop = ownWork.stopTarget();
  // A message sent while she works waits its turn.
  const { recording, busy } = dictation.update(!enrolled || voiceCall.phase !== "idle");
  sendTaskButton.hidden = !!running && !instruction && !recording;
  sendTaskButton.disabled = !enrolled || busy || (!instruction && !recording) || preparingPhotos;
  const held = ownWork.waiting();
  renderWaitingMessages([
    ...held,
    ...outbox.waiting().filter(({ taskId }) => !held.some((task) => task.taskId === taskId)),
  ]);
  cancelButton.hidden = !stop;
  cancelButton.disabled = !stop || !thread.ready || stoppingTaskId === stop;
  const thinking =
    running && thread.ready && !pendingQuestion && !pendingApproval
      ? (chat.caption(running) ?? "Thinking")
      : undefined;
  presentCaption(running, thinking, voiceCall.phase === "active");
  $("#photo-status").hidden = !preparingPhotos;
  pickAttachments.disabled =
    !enrolled || preparingPhotos || selectedFiles.size >= MAX_ATTACHMENT_FILES;
  if (!enrolled || lifecycleBusy) composerAttachments.close();
}
function renderActivity() {
  const value = voiceCall.phase === "ending" ? "ending" : currentActivity;
  // The orb already shows listening and speaking.
  activity.hidden = value !== "connecting" && value !== "standby" && value !== "ending";
  activity.parentElement!.toggleAttribute("data-live", value !== "idle");
  activity.textContent = value === "idle" ? "Ready" : value[0]!.toUpperCase() + value.slice(1);
  voiceToggleLabel.textContent =
    voiceCall.phase === "active"
      ? "End voice"
      : voiceCall.phase === "connecting"
        ? "Connecting…"
        : voiceCall.phase === "ending"
          ? "Ending…"
          : "Start voice";
}
function setActivity(value: VoiceOrbActivity | "connecting") {
  currentActivity = value;
  document.documentElement.dataset.activity = value;
  renderActivity();
  syncVoiceOrb();
}
const presentCaption = createCaptionPresenter((label) => {
  chatTimeline.setThinking(label, { onStage: voiceCall.phase === "active" });
  workStatus.setTask(ownWork.running, voiceCall.phase === "active" ? label : undefined);
});
const assetOrigin = isIPad ? "overseer-asset://chat" : "https://overseer-assets.invalid";
const assetUrl = (id: string, sessionId?: string) =>
  `${assetOrigin}/${encodeURIComponent(sessionId ?? "")}/${encodeURIComponent(id)}`;
const androidMediaActions: MediaAction[] = [
  {
    label: "Save",
    icon: "save",
    async run({ url, title }) {
      const { gallery } = await ChatMedia.save({ url, title });
      return gallery ? "Saved to the gallery" : "Saved to Downloads";
    },
  },
  {
    label: "Share",
    icon: "share",
    async run({ url, title }) {
      await ChatMedia.share({ url, title });
      return undefined;
    },
  },
];
/** The share sheet of the iPad also saves. The app can give it only files of the chat. */
function iPadMediaActions({ url, title, mime }: OpenMedia): MediaAction[] {
  if (!url.startsWith(`${assetOrigin}/`)) return [];
  const [sessionId, assetId] = url
    .slice(assetOrigin.length + 1)
    .split("/")
    .map(decodeURIComponent);
  const filename = mediaFileName(title, mime);
  const share = () => Native.saveChatAsset({ sessionId: sessionId!, assetId: assetId!, filename });
  return [{ label: "Share", icon: "share", run: () => share().then(() => undefined) }];
}
/** The owner cannot see new messages behind settings or a dialog. */
const isChatInView = () =>
  chatDrawer.dataset.open === "true" &&
  !document.documentElement.dataset.panel &&
  !document.querySelector("dialog[open]");
const seenReporter = createSeenReporter({
  showing: () => document.visibilityState === "visible" && isChatInView() && chatTimeline.isRead(),
  async report(sessionId, throughSequence) {
    if (!thread.ready) return false;
    if (sessionId === thread.identity?.sessionId)
      return (await sendCommand("ClientAck", { throughSequence, seen: true })).sent;
    const seen: ConversationSeen = { type: "conversation.seen", sessionId, throughSequence };
    return (await sendControl(seen)).sent;
  },
});
const attention = createAttentionReporter({
  isHere: () => document.visibilityState === "visible",
  cards: () => (isChatInView() ? waitingCards() : []),
  send: sendControl,
});
const sceneActivity = deviceSceneActivity(
  () => ({
    connection: thread.ready ? thread.identity : undefined,
    covered: !!document.documentElement.dataset.panel,
    onCall: voiceCall.phase === "active",
  }),
  async (watch) => (await sendControl({ type: "scene.here", watch })).sent,
);
function checkView() {
  sceneActivity.update();
  seenReporter.check();
  attention.check();
}
document.addEventListener("overseer-panel-change", checkView);
document.addEventListener("toggle", checkView, true);
const duringCall = () => cardTexts(ownCards.language()).chat.blocked;
function takeBack(open: boolean) {
  if (isAndroid) void Native.takeBack({ open });
}
const objectives = mountObjectives($("#objectives-root"), {
  request: (request) => Native.objectives(request),
  showMessage: (id, eventId) => chat.findObjective(id, eventId),
  onOpenChange: takeBack,
});
const chatTimeline = mountChatTimeline(conversation, {
  language: () => ownCards.language(),
  objectives,
  assistantName: "Kate",
  composer: taskForm,
  searchButton: $("#search-chat"),
  resolveAssetUrl: assetUrl,
  apparition: deviceScenes(
    thread,
    (body) => Native.requestScene(body),
    () => voiceCall.phase === "active",
  ),
  sceneActivity,
  mediaActions: isIPad ? iPadMediaActions : () => androidMediaActions,
  onMenuOpen: takeBack,
  ...(isAndroid && {
    readAloud: {
      request: readAloud,
      blocked: () => (voiceCall.phase === "idle" ? undefined : duringCall()),
      translators: (sessionId) =>
        translatorsFor(
          settingsCapabilities,
          chat.personaOf(sessionId) ?? thread.identity?.persona.id,
        ),
    },
  }),
  downloadAsset: (asset, sessionId) => {
    if (!sessionId) return;
    void Native.saveChatAsset({
      sessionId,
      assetId: asset.id,
      filename: asset.title,
      mime: asset.mime,
    }).catch(showError);
  },
  onOlder: (all) => void chat.older(all),
  elsewhere: (sessionId) => chat.elsewhere(sessionId),
  onSendAgain({ taskId, text }) {
    outbox.sendAgain(taskId, text);
    chatTimeline.jumpToLatest();
  },
  onPinnedChange: (pinned) => {
    $("#jump-latest").hidden = pinned;
    if (pinned) seenReporter.check();
  },
  onMoved: () => seenReporter.check(),
  onSubmitEditableTable: submitEditedTable,
  onLostTable(markdown, because) {
    putBackIntoComposer({ text: markdown, files: [] });
    setResult(because);
  },
  recording: phoneInboxClient.recording,
  onRetryBrief: async (callId, sessionId) => {
    const { sent } = await sendControl({ type: "session.call.brief", sessionId, callId });
    if (!sent) throw new Error("Control is disconnected");
  },
});
async function readAloud(request: ReadAloudRequest) {
  try {
    return readAloudChunkSchema.parse(await Native.readAloud(request));
  } catch (error) {
    const code = String((error as { code?: unknown } | null)?.code);
    if (code === "IN_CALL") throw new ReadAloudProblem(duringCall(), true);
    const status = /^HTTP_(\d{3})$/.exec(code)?.[1];
    throw status ? readAloudProblem(Number(status), ownCards.language()) : error;
  }
}
/** Reads the shared conversation. A device that was removed keeps nothing of it. */
async function readConversation<T>(read: Promise<unknown>, schema: { parse(input: unknown): T }) {
  // The answer can come when this device is paired anew already.
  const enrolment = androidDeviceId;
  try {
    return schema.parse(await read);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "HTTP_401" || code === "HTTP_403") removed(enrolment);
    else if (enrolment === androidDeviceId) healthPolling?.conversationReadFailed();
    throw error;
  }
}
const chat = createConversation({
  timeline: chatTimeline,
  page: (request) => readConversation(Native.getConversationPage(request), conversationPageSchema),
  updates: (after) =>
    readConversation(Native.getConversationUpdates({ after }), conversationUpdatesSchema),
  onNewest(leg, events) {
    workOf = thread.ready ? thread.identity?.sessionId : leg.sessionId;
    ownWork.restore(events);
    // Of a part that was deleted nothing more may be reported.
    seenReporter.clear();
    updateComposer();
  },
  onReceived(sessionId, sequence, type) {
    seenReporter.received(sessionId, sequence);
    if (type) sceneActivity.received(type);
  },
  onMissed: applyToOwnWork,
  onReach(reach) {
    chatReach = reach;
    healthPolling?.controlChanged();
    renderConnectionBadge();
  },
});
const legConnection = createLegConnection({
  next: chat.next,
  connect: (leg) => connectThread(leg),
  current: () => (thread.ready || thread.opening ? thread.target?.sessionId : undefined),
  connection: () => (thread.ready ? thread.identity : undefined),
  named: chat.named,
  held: () => (voiceCallMinEpoch === undefined ? undefined : thread.identity?.sessionId),
  isAllowed: () => enrolled && !suspended && !lifecycleBusy && voiceCall.phase === "idle",
});
$("#jump-latest").addEventListener("click", () => chatTimeline.jumpToLatest());
function closePanel() {
  setPanel();
}
function setActiveAssistantName(displayName?: string, personaId?: string) {
  const name =
    displayName?.trim() ||
    settingsCapabilities?.personas.find(
      (item) => item.id === voiceDefaults.view()?.saved.settings.persona_id,
    )?.displayName ||
    "Kate";
  chatTimeline.setAssistantName(name);
  const composer = cardTexts(lastIdentity?.cardLanguage).composer;
  taskInput.placeholder = `${composer.message} ${name}…`;
  taskInput.setAttribute("aria-label", `${composer.message} ${name}`);
  unlockPhoneButton.textContent = composer.verify;
  sendTaskButton.setAttribute("aria-label", composer.send);
  pickAttachments.setAttribute("aria-label", composer.attach);
  $("#attachment-menu").setAttribute("aria-label", composer.attach);
  $("#cancel").setAttribute("aria-label", composer.stop);
  $("#jump-latest").setAttribute("aria-label", composer.latest);
  $("#open-camera span").textContent = composer.camera;
  $("#open-photos span").textContent = composer.photos;
  $("#open-files span").textContent = composer.files;
  $("#camera-sheet [popovertargetaction=hide]").textContent = composer.cancel;
  $("#capture-photo").textContent = composer.capture;
  $("#live-camera-flip").textContent = composer.flip;
  $("#live-camera-stop").textContent = composer.off;
  callShell.setPersona({ id: personaId, name });
  publishSettingsScope();
}
/** Who this device talks to, also while it is not connected. */
let lastIdentity: OwningClientSession | undefined;
function publishSettingsScope() {
  const open = lastIdentity && { ...lastIdentity, voice: lastIdentity.livePersona.voice };
  settingsScopeFeed.set(settingsScope(voiceDefaults.view(), settingsCapabilities, open));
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
const planChecklist = mountPlanChecklistPanel($("#plan-checklist-root"), {
  api: androidPlanApi,
  defaultCollapsed: true,
});

/** Drops what only the leg that this device writes to has. The chat itself stays. */
function leaveLeg() {
  deactivatePhoneInbox("Conversation changed.");
  liveCamera.invalidateOwnerProfile();
  clearTask();
  clearWorkStatus();
  presentCaption(undefined, undefined);
  planChecklist.setSession(undefined);
  actionApprovalCard.show(null);
  draftCard.show(null);
  btwClient.rejectPending("Conversation changed before side question answered");
  btwDrawer.dismiss();
}
/** Nothing of the conversation stays on a device that may not see it any more. */
function forgetChat() {
  thread.forget();
  visiting = undefined;
  ownWork.clear();
  seenReporter.clear();
  objectives.reset();
  ownerCards.reset();
  draftCard.forget();
  leaveLeg();
  lastIdentity = undefined;
  publishSettingsScope();
  return chat.clear();
}
/** Nor does what the owner wrote and it did not send. */
function forgetUnsent() {
  dictation.forget();
  taskInput.value = "";
  selectedFiles.clear();
  uploadStatus.textContent = "";
  lostFiles = [];
  sentTables.clear();
  unsentOf = undefined;
  draft.forget();
  outbox.clear();
  composerAttachments.reset();
  renderSelectedFiles();
}
const androidRemoval = Capacitor.getPlatform() === "android";
const signOut = createSignOut({
  storage: localStorage,
  waitForRemoval: androidRemoval,
  forget: [
    // From here on nothing connects and nothing more can be typed.
    () => {
      enrolled = false;
      syncPhoneCalls(undefined);
      serviceOrigin = undefined;
      const pending = healthPolling?.stop();
      healthPolling = undefined;
      return pending;
    },
    forgetUnsent,
    forgetChat,
    () => phoneLineController?.stop(),
    surfacedOutcomes.clear,
    () =>
      setResult(
        `This ${isIPad ? "iPad" : "phone"} was removed from Overseer. Pair it again to go on.`,
      ),
    closePanel,
    () => deactivatePhoneInbox("This device was removed.", { clearNotifications: true }),
  ],
  endCall,
  unenroll: () => Native.revoke({ local: true }),
  async show() {
    // Drop the Android controller, pending callbacks and cached settings before another pairing.
    if (androidRemoval) window.location.reload();
    else await Native.status().then(displayApp);
  },
});
function pairingProgress(message: string) {
  const dialog = $<HTMLDialogElement>("#removing-phone");
  $("#removal-status").textContent = message;
  $("#retry-removal").hidden = true;
  if (!dialog.open) dialog.showModal();
  finishInitialScreen();
  return dialog;
}

async function leaveComputer(deviceId: string | undefined) {
  if (!androidRemoval) return signOut.leave(deviceId);
  pairingProgress("Disconnecting this phone…");
  try {
    await signOut.leave(deviceId);
  } catch {
    $("#removal-status").textContent = "Couldn’t disconnect this phone.";
    const retry = $("#retry-removal");
    retry.hidden = false;
    retry.addEventListener("click", () => void leaveComputer(deviceId), { once: true });
  }
}

/** The daemon does not know this enrolment any more. */
function removed(enrolment: string | undefined) {
  if (enrolled && enrolment === androidDeviceId)
    void leaveComputer(androidDeviceId).catch(showError);
}

const chatDrawerController = mountChatDrawer(
  chatDrawer,
  chatDrawerToggle,
  chatThreadFeed,
  $(".page-header"),
  (open) => {
    callShell?.drawerOpened(open);
    if (!open) {
      composerAttachments.close();
      chatTimeline.hideTranslation();
    }
    void phoneInboxHost?.onDrawerOpenChange(open);
    if (open) seenReporter.check();
    attention.check();
  },
  {
    label: $("#chat-drawer-label"),
    callHeadHeight: () => callShell?.headHeight() ?? 0,
    animateCall: (apply) => (callShell ? callShell.animateDrawer(apply) : apply()),
    inCall: () => callShell?.inCall ?? false,
  },
);
callShell = mountCallShell({
  stage: voice,
  conversation: chatDrawer,
  orb: $("#orb"),
  name: $("#halo-name"),
  meter: $("#call-meter"),
  onMeterClose: publishUsageCall,
  time: $("#call-time"),
  cost: $("#call-cost"),
  costNote: $("#call-cost-note"),
  announcer: $("#call-attention"),
  attention: [
    { element: question, kind: "question" },
    { element: approval, kind: "review" },
    { element: $("#action-approval-root"), kind: "review" },
    { element: $("#draft-card-root"), kind: "review" },
    { element: $("#owner-cards-root"), kind: "review" },
  ],
  drawer: chatDrawerController,
  onFieldChange: syncSystemBars,
});
document.addEventListener("overseer-appearance-change", () => {
  syncSystemBars(callField);
  syncNativeAppearance();
});
document.addEventListener("overseer-panel-change", () => syncSystemBars(callField));
syncNativeAppearance();
const updateButtons = document.querySelectorAll<HTMLButtonElement>(".release-update");
for (const button of updateButtons) {
  button.addEventListener("click", () => void Native.installUpdate().catch(showError));
}
window.addEventListener("overseer-update", (event) => {
  const { status, ready } = event as Event & { status: string; ready: boolean };
  for (const button of updateButtons) {
    button.textContent = ready ? status + " · Install" : status;
    button.disabled = !ready;
    button.hidden = !status;
  }
});
window.addEventListener("overseer-system-bars-reset", () => {
  lastBarStyles = undefined;
  syncSystemBars(callField);
});
document.addEventListener("keydown", (event) => {
  if (
    event.key !== "Escape" ||
    event.defaultPrevented ||
    event.isComposing ||
    !callShell.compact ||
    document.documentElement.dataset.panel ||
    analysisMode.getState().active ||
    !$("#btw-drawer-root").hidden ||
    document.querySelector(
      'dialog[open], :popover-open, [role="listbox"], [role="menu"], [role="alertdialog"]',
    )
  )
    return;
  event.preventDefault();
  chatDrawerController.close();
});
mountChatPreferences($("#chat-preferences"), {
  get: () => Native.getOwnWriting(),
  put: (update) => Native.putOwnWriting(update),
});
const watchSetting = $("#watch-setting");
if (isAndroid) {
  const lookAtWatch = mountWatchSettings(
    $("#watch-settings"),
    registerPlugin<WatchUpdatePlugin>("WatchUpdate"),
    showError,
  );
  watchSetting.addEventListener("click", lookAtWatch);
} else watchSetting.remove();
mountSettingsWorkspace(settingsPanel, () => voiceCall.phase === "active", {
  language: () => ownCards.language(),
  memoryCheck: (body) => Native.memoryCheck(body),
  openThread: (url) => Native.openExternalUrl({ url }),
});
const pausedReminders = mountPausedReminders($("#paused-reminders-root"), {
  language: () => ownCards.language(),
  resume: (reminderId, revision) =>
    resumeThroughBridge(
      (options) => Native.resumeReminder(options),
      enrolled && !suspended,
      reminderId,
      revision,
      ownCards.language(),
    ),
  refresh: () => reminderStrip.refresh(),
});
const reminderStrip = mountReminderStrip($("#reminders-root"), {
  language: () => ownCards.language(),
  load: async (watch) => {
    if (!enrolled || suspended) throw new Error("Not connected");
    const read = pausedReminders.beginRead();
    const body = await Native.getReminders(watch ? { watch } : undefined);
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

/** Goes to a card that waits for the owner, of any part of the conversation. */
function showWaitingCard(cardId: string): boolean {
  if (!ownCards.has(cardId) && !ownerCards.focus(cardId)) return false;
  closePanel();
  chatDrawerController.open();
  return true;
}
/** Goes to where a job or a message belongs in the conversation. */
async function showInChat(sessionId: string, item: PhoneInboxItem) {
  const cardId = alertedCard(item);
  if (cardId !== undefined && showWaitingCard(cardId)) return;
  closePanel();
  chatDrawerController.open();
  const found = await chat.find({
    sessionId,
    at: Date.parse(item.createdAt),
    sequence: item.job?.eventSequence ?? assistantMessageSequence(item),
  });
  if (found === "gone") setResult("This is no longer in your conversation.");
  if (found === "unreachable")
    setResult("Could not load that far back. Try again once you are connected.");
}

/** A call that already runs can be ended from the first moment, also while the app connects to it. */
function canToggleVoice() {
  if (lifecycleBusy || voiceCall.ending) return false;
  const { phase } = voiceCall;
  return (
    phase === "idle" ||
    phase === "active" ||
    (phase === "connecting" && joined === voiceCall.generation)
  );
}

function renderControls() {
  publishSettingsScope();
  voiceToggle.disabled = !canToggleVoice();
  revokeButton.disabled = lifecycleBusy || revoking;
  updateComposer();
}

/** Takes back what waits for the owner's answer, of one task or of all. */
function clearTask(taskId?: string) {
  actionApprovalCard.clearPending(taskId);
  draftCard.clearPending(taskId);
  const isOver = (id: string | undefined) => taskId === undefined || id === taskId;
  if (isOver(stoppingTaskId)) stoppingTaskId = undefined;
  if (isOver(pendingApproval?.taskId)) {
    pendingApproval = undefined;
    approval.hidden = true;
  }
  if (isOver(pendingQuestion?.taskId)) {
    pendingQuestion = undefined;
    question.hidden = true;
  }
  notePrompt();
  updateComposer();
}

/** Every change of the question or approval that waits here ends with this. */
function notePrompt() {
  ownPrompt.show(
    pendingQuestion?.payload.questionId ?? pendingApproval?.approvalId,
    true,
    pendingQuestion?.eventId,
  );
}

function renderQuestion(event: PendingQuestion) {
  chatDrawerController.reveal();
  ownerCards.own({
    cardId: event.payload.questionId,
    kind: "question",
    card: event.payload,
  });
  question.hidden = false;
  const texts = cardTexts(ownCards.language());
  questionHeading.textContent = texts.question;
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
      custom.placeholder = item.options.length ? texts.otherAnswer : texts.yourAnswer;
      fieldset.append(custom);
    }
    questionForm.append(fieldset);
  });
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "button--primary";
  submit.textContent = texts.sendAnswer;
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
  if (event?.type === "TaskQuestion") {
    pendingQuestion = event;
    renderQuestion(event);
  } else if (event?.type === "TaskApprovalRequired" && event.taskId) {
    pendingApproval = { approvalId: event.payload.approvalId, taskId: event.taskId };
    ownerCards.own({ cardId: event.payload.approvalId, kind: "approval", card: event.payload });
    const { approvalNeeded, buttons } = cardTexts(ownCards.language());
    approvalHeading.textContent = approvalNeeded;
    $("#approve").textContent = buttons.approve;
    $("#deny").textContent = buttons.deny;
    approvalPrompt.textContent = event.payload.prompt;
    approval.hidden = false;
    chatDrawerController.reveal();
  }
  notePrompt();
  updateComposer();
}

/** Also for what came while there was no connection, which the connection does not send again. */
function applyToOwnWork(event: EventEnvelope) {
  ownWork.apply(event);
  switch (event.type) {
    case "TaskCompleted":
    case "TaskFailed":
    case "TaskCancelled":
      return clearTask(event.taskId);
    case "TaskProgress":
    case "TaskAccepted":
      updateComposer();
  }
}

function handleEvent(event: EventEnvelope, replay: boolean) {
  if (visiting) return;
  if (import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1") {
    acceptanceTaskEvents.record(event);
    if (acceptanceDurableEvents.length < 128) acceptanceDurableEvents.push(event.type);
  }
  void sendCommand("ClientAck", { throughSequence: event.sequence }).catch(() => undefined);
  if (chat.event(event)) applyToOwnWork(event);
  switch (event.type) {
    case "VoiceAnalysisModeChanged": {
      if (
        voiceCall.phase !== "active" ||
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
        playAnalysisTransitionTone(nextActive ? "enter" : "exit");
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
    case "TaskDisplay":
      // Something she was asked to show, so a call does not leave it behind the closed drawer.
      if (!replay && event.payload.assets.length) chatDrawerController.open();
      break;
    case "TaskQuestion":
    case "TaskApprovalRequired":
      if (!replay) showPendingPrompt(event);
      break;
  }
}

const approvalFiles = createApprovalFiles({
  send: sendControl,
  sessionId: () => thread.identity?.sessionId,
});
/** What this device's own leg shows, and so what of it waits for the owner. */
const ownCards = createOwnCards(() => {
  syncControlWork();
  phoneInbox?.questionsChanged();
  attention.check();
});
/** The question or approval of a job, which has one place in the app. */
const ownPrompt = ownCards.place(() => showPendingPrompt(null));
const actionApprovalCard = mountActionApprovalCard(
  $("#action-approval-root"),
  ownCards,
  async (pending, decision, stillUp) => {
    if (!thread.ready) throw new Error(cardTexts(ownCards.language()).notConnected);
    try {
      await sendCommand(
        "ApprovalRespond",
        { approvalId: pending.approvalId, decision },
        pending.taskId,
      );
    } catch (error) {
      // The card shows it, unless it has gone meanwhile.
      if (!stillUp()) showError(error);
      throw error;
    }
  },
  approvalFiles,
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
  if (card?.state === "pending") ownerCards.own({ cardId: card.approvalId, kind: "action", card });
  // It is told with the device it was decided on.
  const isTold = card?.state === "resolved" && ownerCards.tells(card.approvalId);
  actionApprovalCard.show(isTold ? null : card);
  if (card && !isTold) chatDrawerController.reveal();
}

const draftCard = mountDraftCard($("#draft-card-root"), ownCards, {
  async respond(pending, action, stillUp) {
    if (!thread.ready) throw new Error(cardTexts(ownCards.language()).notConnected);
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
    if (!thread.ready) throw new Error(cardTexts(ownCards.language()).notConnected);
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

function receiveDraftCard(raw: unknown) {
  const { sessionId, connectionEpoch, draft } = draftCardControlMessageSchema.parse(raw);
  if (
    thread.identity?.sessionId !== sessionId ||
    thread.identity.connectionEpoch !== connectionEpoch
  )
    return;
  if (draft?.state === "pending")
    ownerCards.own({ cardId: draft.draftId, kind: "draft", card: draft });
  const isTold = draft?.state === "resolved" && ownerCards.tells(draft.draftId);
  draftCard.show(isTold ? null : draft);
  if (draft && !isTold) chatDrawerController.reveal();
}

/** All that waits for the owner on this screen. */
const waitingCards = () => [...ownCards.waiting(), ...ownerCards.shown().cards];
/** The cards of the owner's other devices, and what they decided there about one of this one. */
// A quiet task can still be about to ask a question. Tell native only when that changes.
let reportedWork: { session: OwningClientSession; busy: boolean } | undefined;
function syncControlWork() {
  const session = thread.identity;
  if (!thread.ready || !session || !isAndroid) return;
  const busy = !!(
    workPending ||
    ownWork.running ||
    ownWork.waiting().length ||
    pendingApproval ||
    pendingQuestion ||
    waitingCards().length ||
    outbox.waiting().length
  );
  if (reportedWork?.session === session && reportedWork.busy === busy) return;
  const update = (reportedWork = { session, busy });
  const { sessionId, connectionEpoch } = session;
  void Native.controlBusy({ sessionId, connectionEpoch, busy }).catch(() => {
    if (reportedWork === update) reportedWork = undefined;
  });
}
const ownerCards = mountOwnerCards($("#owner-cards-root"), {
  objectives,
  source: "android",
  files: approvalFiles,
  send: sendControl,
  onNew: () => chatDrawerController.reveal(),
  onDecidedElsewhere: ownCards.remove,
  onLateAnswer: (commandId) => void commands.accept(commandId, false, undefined),
  onUntold: showError,
  onChange() {
    chat.cards(ownerCards.shown());
    syncControlWork();
    phoneInbox?.questionsChanged();
    attention.check();
  },
});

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
  if (message.type === "phone_line.active_call.started") {
    refreshPhoneCalls();
    return;
  }
  if (message.type === "objectives.changed" && typeof message.watch === "string") {
    if (!suspended) objectives.changed(message.watch);
    return;
  }
  if (message.type === "reminders.changed" && typeof message.watch === "string") {
    if (!suspended) reminderStrip.changed(message.watch);
    return;
  }
  if (message.type === "scene.seen" && typeof message.watch === "string") {
    sceneActivity.seen(message.watch);
    return;
  }
  if (message.type === "scene.changed" && typeof message.watch === "string") {
    sceneActivity.changed(message.watch);
    return;
  }
  if (message.type === "phone_inbox.changed") {
    if (!suspended) void phoneInboxHost?.sync();
    return;
  }
  if (phoneInboxClient.handleMessage(message)) return;
  if (btwClient.handleMessage(message) || approvalFiles.handleMessage(message)) return;
  if (ownerCards.handleMessage(message)) return;
  if (
    message.type === "analysis-mode.select.result" ||
    message.type === "analysis-mode.action.result"
  ) {
    const parsed = analysisSelectResultControlMessageSchema.safeParse(message);
    if (parsed.success) analysisCompanion.handleSelectResult(parsed.data);
    return;
  }
  if (analysisModeControl.handleResult(message)) return;
  if (message.type === "camera.owner_profile.changed") {
    liveCamera.invalidateOwnerProfile();
    return;
  }
  if (message.type === "session") {
    if (acceptanceStartupEvents.length < 64) acceptanceStartupEvents.push("session");
    const next = owningClientSessionSchema.parse(message);
    if (!thread.acceptSession(next) || visiting) return;
    lastIdentity = next;
    setActiveAssistantName(next.persona.displayName, next.persona.id);
    planChecklist.setSession(next.sessionId, null, String(next.connectionEpoch));
    openAiMedia?.resumeControl(next);
    if (
      openAiSignalingIdentity &&
      next.sessionId === openAiSignalingIdentity.sessionId &&
      next.connectionEpoch > openAiSignalingIdentity.connectionEpoch
    ) {
      openAiSignalingIdentity = {
        sessionId: next.sessionId,
        connectionEpoch: next.connectionEpoch,
      };
    }
    clearWorkStatus();
    void readWorkStatus().catch(showError);
    deactivatePhoneInbox("Control connection changed.");
    if (thread.ready) void phoneInboxHost?.sync().then(phoneInboxOpener.run);
    refreshPhoneCalls();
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
  if (message.type === "standing_instructions.changed") {
    document.dispatchEvent(new Event("overseer-standing-instructions-changed"));
    return;
  }
  if (message.type === "PluginsChanged") {
    const parsed = pluginsChangedControlMessageSchema.parse(message);
    document.dispatchEvent(new CustomEvent("overseer-plugins-changed", { detail: parsed }));
    return;
  }
  if (message.type === "session.call") {
    const parsed = sessionCallControlMessageSchema.parse(message);
    if (parsed.sessionId === thread.identity?.sessionId)
      chat.call({ sessionId: parsed.sessionId, call: parsed.call });
    return;
  }
  if (typeof message.type === "string" && message.type.startsWith("conversation.")) {
    chat.message(conversationControlMessageSchema.parse(message));
    return;
  }
  if (message.type === "waiting_tasks") {
    ownWork.hold(waitingTasksControlMessageSchema.parse(message).tasks);
    updateComposer();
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
    if (parsed.reason === OPENAI_OUT_OF_CREDITS) return endForCredits();
    void finishConversation().catch(showError);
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
      // Another question had the only place for one until now.
      if (message.openQuestion && !pendingQuestion && !pendingApproval) {
        const next = parseEventEnvelope(message.openQuestion);
        if (next.type === "TaskQuestion") showPendingPrompt(next);
      }
      if (!replay && event.type === "SessionReady" && thread.identity) {
        if (voiceCall.phase === "active" && openAiMedia?.sessionStarted) {
          liveVideoStatsPublisher.sync();
        }
      }
    }
  } else if (message.type === "command" && typeof message.commandId === "string") {
    commands.accept(message.commandId, message.duplicate === true, message.outcome);
  } else if (message.type === "error") {
    const error = message.error as { code?: string; message?: string } | undefined;
    const errorMessage = error?.message ?? "Request failed";
    // The daemon is busy or in a call, and has not decided anything.
    const isUndecided = error?.code === "unavailable" || error?.code === "call_elsewhere";
    rejectPendingLateOutcomeRequests(errorMessage);
    // An error before the session frame is the daemon refusing the start or resume itself.
    const wasOpening = thread.opening;
    if (wasOpening) {
      thread.disconnect(isUndecided ? errorMessage : new ThreadRefused(errorMessage));
      deactivatePhoneInbox("Control disconnected.");
    }
    if (
      import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1" &&
      acceptanceStartupEvents.length < 64
    )
      acceptanceStartupEvents.push(`control-error:${errorMessage}`);
    const isHandled =
      typeof message.commandId === "string" &&
      commands.reject(
        message.commandId,
        isUndecided ? new Error(errorMessage) : new CommandRefused(errorMessage),
      );
    // The next try can work. A call that could not begin says so itself.
    if (!isHandled && !wasOpening) chatTimeline.append({ role: "error", text: errorMessage });
  }
}

function startOpenAiMeter(media: AndroidOpenAiMedia) {
  let reading = false;
  openAiMeterTimer = window.setInterval(async () => {
    if (reading || !media.sessionStarted || !voiceOrb.visible) return;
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

type OpenAiMediaStage = {
  stage: string;
  trackReadyState: MediaStreamTrackState;
  transceiverDirection: RTCRtpTransceiverDirection;
  transceiverCurrentDirection: string | null;
  localAudioDirection: string | null;
  remoteAudioDirection: string | null;
};

async function startOpenAiMedia(
  current: OwningClientSession,
  generation: number,
  callId: string,
  replacing = false,
  swap?: { mode: "enter" | "exit"; generation: number; signal?: AbortSignal },
  running?: RunningCallAudio,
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
  const media: AndroidOpenAiMedia = new AndroidOpenAiMedia(
    replacing ? crypto.randomUUID() : (running?.mediaId ?? callId),
    current,
    {
      current: isCurrent,
      event(value: Record<string, unknown>) {
        if (acceptance && typeof value.type === "string" && acceptanceProviderEvents.length < 256)
          acceptanceProviderEvents.push(value.type);
        if (
          (value.type === "error" || value.type === "session.closed") &&
          isOutOfCredits(value.error)
        ) {
          if (openAiMedia === media) endForCredits();
          return;
        }
        if (value.type === "session.started") {
          interruptButton.disabled = false;
          setSessionConnection("Connected");
          if (!analysisMode.getState().active) void speakPendingOpenAiResults().catch(showError);
          setActivity("listening");
        } else if (value.type === "error") {
          const text = liveErrorText(value);
          if (text) chatTimeline.append({ role: "error", text });
        } else if (value.type === "session.closed") {
          if (openAiMedia === media && !analysisSwapQueue.isSwapping()) {
            screenShare.clear();
            void liveCamera.onDisconnected();
          }
        }
        if (media.sessionStarted) {
          speaking.handle(value);
          analysisAudioGate.handleRealtimeEvent(value);
        }
      },
      disconnected() {
        if (openAiMedia === media && !analysisSwapQueue.isSwapping()) {
          screenShare.clear();
          void liveCamera.onDisconnected();
        }
        interruptButton.disabled = true;
        if (
          media.negotiated &&
          openAiMedia === media &&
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
      controlSession: () => thread.identity,
      surface,
      reportLatency: (sample) => Native.reportCallLatency(sample),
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
              personaSummaryLanguage(thread.identity?.persona),
            )
          : post().catch((error: unknown) => {
              throw voiceRefusal(error, personaSummaryLanguage(thread.identity?.persona)) ?? error;
            });
      },
    },
    undefined,
    callId,
  );
  openAiPeerGeneration += 1;
  openAiMedia = media;
  outgoingSwapMedia = undefined;
  const cleanup = () => media.close();
  const onSwapAbort = () => {
    void cleanup().catch(() => {});
  };
  swap?.signal?.addEventListener("abort", onSwapAbort, { once: true });
  pendingMedia.install(cleanup);
  try {
    const enabled = callAudio.inputEnabled;
    if (running) {
      openAiSignalingIdentity = {
        sessionId: current.sessionId,
        connectionEpoch: current.connectionEpoch,
      };
      await media.adopt(enabled);
    } else
      await media.connect(
        import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_OPENAI_SENDONLY === "1",
        enabled,
        acceptance,
        activeAndroidOutputGain(current),
        true,
        tapAtMs,
      );
    if (enabled !== callAudio.inputEnabled) await media.setInputEnabled(callAudio.inputEnabled);
    if (analysisAudioGate.isMuted()) await media.setOutputEnabled(false);
    voiceCall.assertCurrent(generation);
    if (acceptance) {
      delete window.overseerAndroidAcceptanceTeardown;
      window.overseerAndroidOpenAiAcceptance = {
        sessionId: current.sessionId,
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
    startOpenAiMeter(media);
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
      mediaRecovery !== undefined ||
      !thread.ready ||
      !session ||
      !callId ||
      !voiceCall.isCurrent(generation)
    )
      return;
    liveVideoStatsPublisher.beginSwap();
    // Close the outgoing native WebRTC peer cleanly without touching CallAudio, camera, or UI status.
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
  onError(error, { mode }) {
    const callId = activeOpenAiCallId;
    const generation = activeOpenAiGeneration;
    const recovering = callId !== undefined && armMediaRecoveryAfterSwap(generation, callId);
    // Recovery keeps the call but not Analysis, so say why it closed.
    if (!recovering || mode === "enter") showError(error);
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
    if (voiceCall.phase === "active") {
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

function connectedVoiceLabel() {
  if (voiceCall.phase === "active" && openAiMedia?.sessionStarted) return "Connected";
}

/** The connection is ready, whoever made it. */
function onConnected(session: OwningClientSession) {
  syncControlWork();
  healthPolling?.controlChanged();
  sceneActivity.update();
  reminderStrip.watch(session.reminderWatch);
  // An answer names its own part, so any connection will do.
  objectives.connected(session.objectiveWatch);
  ownCards.connected(session);
  renderAssistantUnlockLabel();
  ownerCards.connected(session.sessionId, session.cardLanguage);
  attention.connected();
  if (visiting) return;
  void outbox.flush();
  seenReporter.check();
  void chat.connected(session.sessionId).then(() => {
    if (!thread.ready || thread.identity !== session) return;
    isCaughtUp = true;
    void outbox.flush();
  });
}

/** The enrolment that made the connection. */
let connectedAs: string | undefined;
function connectControl(options: Parameters<typeof Native.connectControl>[0]) {
  connectedAs = androidDeviceId;
  return Native.connectControl(options);
}
async function connectThread(leg: ConversationLeg, voiceCallId?: string, captureId?: string) {
  const { sessionId, provider, mode } = leg;
  const isSameLeg = thread.target?.sessionId === sessionId;
  const afterSequence = Math.max(leg.afterSequence, isSameLeg ? thread.sequence : 0);
  if (!isSameLeg) {
    leaveLeg();
    if (workOf !== sessionId) ownWork.clear();
    workOf = sessionId;
    if (import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1")
      acceptanceTaskEvents.clearForNewVoiceSession();
  }
  setSessionConnection(openAiMedia?.sessionStarted ? CONTROL_RECOVERY : "Connecting");
  commands.rejectAll("Control connection changed before acknowledgement");
  try {
    const session = await thread.connect({ sessionId, provider, mode, afterSequence }, (request) =>
      connectControl({ ...request, provider, voiceCallId, captureId }),
    );
    setSessionConnection(voiceCallId === undefined ? connectedVoiceLabel() : "Connecting voice");
    void phoneInboxHost?.sync().then(phoneInboxOpener.run);
    return session;
  } catch (error) {
    if (!thread.ready && !thread.opening) setSessionConnection();
    throw error;
  } finally {
    renderControls();
  }
}

/** Gives up on what takes longer than somebody waits who just pressed a button. */
async function soon<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Overseer is out of reach right now. Try again in a moment.")),
      5_000,
    );
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** So long a call connects while the daemon does not say where it belongs. */
const CALL_LEG_MS = 15_000;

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

/** The app runs this call from now on. Its media starts here, unless the call already ran. */
async function runCall(
  current: OwningClientSession,
  generation: number,
  id: string,
  options?: { assistant?: boolean; captureId?: string },
  running?: RunningCallAudio,
) {
  if (thread.identity !== current) throw new Error("Voice control connection was replaced");
  voiceCallMinEpoch = current.connectionEpoch;
  voiceCallMinSequence = thread.sequence;
  if (options?.captureId)
    screenShare.bind(options.captureId, {
      sessionId: current.sessionId,
      connectionEpoch: current.connectionEpoch,
      voiceCallId: id,
    });
  await startOpenAiMedia(current, generation, id, false, undefined, running);
  voiceCall.assertCurrent(generation);
  publishUsageCall({ voiceSessionId: current.sessionId, logicalCallId: id });
  finishCostReceipt = callCostReceipt(current.sessionId, id, () =>
    Native.getUsage({ sessionId: current.sessionId, callId: id }),
  );
  callAudio.showControls(options?.assistant === true);
  void liveCamera.syncAvailability();
  interruptButton.disabled = !openAiMedia?.sessionStarted || liveSpeaking?.activity === "standby";
}

/** While it is set, the call is not up yet or the app is not in front, so the phone still runs it. */
let joining: AssistantCall | undefined;
/** The start of voice that goes into a call that runs already. */
let joined: number | undefined;

/** The call that the phone's assistant button started goes on in the app, as the same call. */
async function joinAssistantCall(call: AssistantCall) {
  if (!enrolled || lifecycleBusy || voiceCall.phase !== "idle") return;
  closePanel();
  joining = call;
  let wasStopped = false;
  try {
    await voiceCall.start(
      async () => {},
      async (generation) => {
        joined = generation;
        renderControls();
        dismissCallReceipt();
        setResult("");
        setActivity("connecting");
        callShell.trackCost({ voiceSessionId: call.sessionId, logicalCallId: call.id });
        const running = await callAudio.takeOver(call.id).finally(() => (joining = undefined));
        voiceCall.assertCurrent(generation);
        callShell.startedAgo(running.connectedForMs);
        // Hanging up tells the daemon from here on, before there is a connection to it.
        activeOpenAiCallId = call.id;
        openAiSignalingIdentity = {
          sessionId: call.sessionId,
          connectionEpoch: running.connectionEpoch,
        };
        try {
          const current = await connectToCall(call, generation);
          voiceCall.assertCurrent(generation);
          await runCall(current, generation, call.id, { assistant: true }, running);
        } catch (error) {
          wasStopped = !voiceCall.isCurrent(generation);
          throw error;
        }
      },
      () => releaseVoice(true, false),
    );
  } catch (error) {
    // The owner hung up, or the voice did.
    if (!wasStopped && (error as { code?: unknown } | null)?.code !== "CALL_ENDED") throw error;
  } finally {
    syncVoiceUiAfterAction();
  }
}

/** The call goes on without this connection, so a try that fails is not the end of it. */
async function connectToCall({ id, sessionId }: AssistantCall, generation: number) {
  const named = await chat.next().catch(() => undefined);
  // After a hang-up meanwhile, the connection would be one to a call that is over.
  voiceCall.assertCurrent(generation);
  const leg: ConversationLeg =
    named?.sessionId === sessionId
      ? { ...named, mode: "resume" }
      : { sessionId, provider: "openai", mode: "resume", afterSequence: 0 };
  return connectThread(leg, id).catch(() => {
    voiceCall.assertCurrent(generation);
    return thread.whenReady();
  });
}

/** Whether there is a call outside the app, which the app then shows. */
async function joinRunningCall(): Promise<boolean> {
  if (isIPad || !enrolled || suspended) return false;
  const { call } = await Native.assistantCall().catch((): { call?: AssistantCall } => ({}));
  if (!call) return false;
  void joinAssistantCall(call).catch(showError);
  return true;
}

async function startVoice(options?: { assistant?: boolean; captureId?: string }) {
  if (lifecycleBusy) return;
  try {
    await voiceCall.start(
      () => requestMicrophone(options?.assistant === true),
      async (generation) => {
        dismissCallReceipt();
        setResult("");
        setActivity("connecting");
        const id = crypto.randomUUID();
        const start = performance.now();
        const timings: typeof voiceStartupMs = {};
        voiceStartupMs = timings;
        const [current] = await Promise.all([
          voiceDefaults
            .settled()
            .then(() =>
              legConnection.call(CALL_LEG_MS, (leg) => {
                voiceCall.assertCurrent(generation);
                callShell.trackCost({ voiceSessionId: leg.sessionId, logicalCallId: id });
                return connectThread(leg, id, options?.captureId);
              }),
            )
            .then((session) => {
              timings.controlReady = Math.round(performance.now() - start);
              return session;
            }),
          callAudio.start(id).then(() => {
            timings.callAudioReady = Math.round(performance.now() - start);
          }),
        ]);
        voiceCall.assertCurrent(generation);
        await runCall(current, generation, id, options);
      },
      () => releaseVoice(true, false),
    );
    screenShare.offer();
  } catch (error) {
    if (options?.captureId) screenShare.clearId(options.captureId);
    throw error;
  }
}

function stopVoice(signal = true, nativeBackgroundFence = false): Promise<void> {
  return voiceCall.end(() => releaseVoice(signal, nativeBackgroundFence));
}

async function endCall() {
  if (voiceCall.phase === "active" || voiceCall.phase === "connecting") await stopVoice();
}

function endForCredits() {
  if (voiceCall.phase !== "active" && voiceCall.phase !== "connecting") return;
  const reason = voiceTroubleText("credit", personaSummaryLanguage(thread.identity?.persona));
  void stopVoice()
    .finally(() => setResult(reason))
    .catch(showError);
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
  callAudio.hideControls();
  void liveCamera.onCallEnded();
  pendingOutcomeSpeech.clear();
  const repair = mediaRecovery;
  clearTimeout(repair?.retry);
  mediaRecovery = undefined;
  const endingMedia = openAiMedia;
  let endError: unknown;
  await pendingMedia.cancel().catch((error) => {
    endError = error;
  });
  const acceptanceEnabled = import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1";
  liveSpeaking?.close();
  liveSpeaking = undefined;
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
  const play = await callAudio.stop(playAfterCall && !endError).catch((error: unknown) => {
    endError ??= error;
  });
  const playbackAfterRelease = endError ? undefined : play;
  voiceOrb.setAudioBands(null);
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
      deactivatePhoneInbox("Control disconnected.");
    }
  } catch (error) {
    endError ??= error;
  }
  if (acceptanceEnabled)
    window.overseerAndroidAcceptanceTeardown = {
      hookRemoved: !window.overseerAndroidOpenAiAcceptance,
      timerStopped: openAiMeterTimer === undefined,
      trackEnded: !endingMedia || nativeReleased,
      openAiProviderClosed: !endingMedia || nativeReleased,
      controlDisconnected: !thread.ready,
    };
  interruptButton.disabled = true;
  chatTimeline.endLiveCalls();
  if (thread.ready || sessionConnectionLabel !== "Disconnected") setSessionConnection();
  if (!nativeBackgroundFence && thread.ready) chatDrawerController.open();
  setActivity("idle");
  renderControls();
  // Once local audio is released, a signaling failure must not strand the queued selection.
  if (playbackAfterRelease)
    await playbackAfterRelease().catch((error: unknown) => {
      endError ??= error;
    });
  void outbox.flush();
  if (endError) throw endError;
}

function feedbackMessage(error: unknown): string {
  if (error instanceof Error && error.name === "ZodError")
    return "Overseer returned an unexpected response.";
  const message =
    typeof error === "object" && error !== null && "message" in error ? error.message : error;
  return (typeof message === "string" && message.trim()) || "Something went wrong. Try again.";
}

const historyBlocker = () => (voiceCall.phase === "idle" ? undefined : "End the call first.");
async function whileHistoryChanges<T>(work: () => Promise<T>): Promise<T> {
  const blocker = historyBlocker();
  if (blocker) throw new Error(blocker);
  return whileAway(work);
}
/** Uses the connection for something else. The chat goes on by itself afterwards, in its next leg. */
async function whileAway<T>(work: () => Promise<T>): Promise<T> {
  lifecycleBusy = true;
  renderControls();
  try {
    return await legConnection.visit(work);
  } finally {
    lifecycleBusy = false;
    renderControls();
    void legConnection.check();
  }
}
/** Sends Reset or a deletion. */
async function changeHistory(change: HistoryChange): Promise<unknown> {
  // The last change can have ended the connection a moment ago.
  if (!thread.ready) await soon(legConnection.check());
  return whileHistoryChanges(() => sendHistoryChange(change));
}
/**
 * Does the work over a connection to this leg, of which nothing shows. It ends afterwards, and the
 * daemon goes on with the leg from before.
 */
async function visit<T>(
  { sessionId, provider }: AndroidThread,
  work: () => Promise<T>,
  afterSequence = 0,
): Promise<T> {
  // The next enrolment can have a connection of its own before this one is over.
  const enrolment = androidDeviceId;
  const isOver = () => !enrolled || enrolment !== androidDeviceId;
  try {
    if (sessionId !== thread.identity?.sessionId) {
      visiting = sessionId;
      await thread.connect({ sessionId, provider, mode: "resume", afterSequence }, (request) =>
        connectControl({ ...request, provider, visit: true }),
      );
    }
    return await work();
  } finally {
    if (!isOver()) await Native.disconnectControl().catch(() => undefined);
    if (!isOver()) {
      thread.forget();
      visiting = undefined;
      setSessionConnection();
    }
  }
}
async function sendHistoryChange(change: HistoryChange): Promise<unknown> {
  const work = async () => {
    const { outcome } = await (change.action === "reset"
      ? sendCommand("SessionReset", {
          expectedThreadGeneration: change.item.threadGeneration,
          expectedContextEpoch: change.item.contextEpoch,
        })
      : change.scope.kind === "all"
        ? sendCommand("HistoryDeleteAll", { confirmationToken: change.confirmationToken })
        : sendCommand("HistoryDeleteSession", {
            targetSessionId: change.scope.sessionId,
            confirmationToken: change.confirmationToken,
          }));
    if (change.action === "reset" && (outcome as { status?: unknown })?.status !== "succeeded")
      throw new Error("That did not work. Nothing was changed.");
    return outcome;
  };
  if (change.action === "reset") return visit(change.item, work, change.item.lastSequence);
  if (!thread.identity) throw new Error("Not connected right now. Try again in a moment.");
  return visit(thread.identity, work);
}
mountHistoryPanel(
  {
    page: (request) => Native.getSessionCatalogPage(request),
    status: () => Native.getSessionCatalogStatus(),
    preview: (scope) => Native.previewHistoryDeletion({ scope }),
    retry: (deletionOperationId) =>
      whileHistoryChanges(() => Native.retryHistoryDeletion({ deletionOperationId })),
    change: changeHistory,
    blocked: historyBlocker,
  },
  "panel",
);

function showError(error: unknown) {
  setResult(feedbackMessage(error));
}

const voiceDefaults = createVoiceDefaults({
  read: async () => defaultSettingsRecordSchema.parse(await Native.getDefaultSettings()),
  async write(request) {
    try {
      const record = await Native.patchDefaultSettings(request);
      return { kind: "saved", record: defaultSettingsRecordSchema.parse(record) };
    } catch (error) {
      const code = String((error as { code?: unknown } | undefined)?.code);
      if (code === "HTTP_409") return { kind: "conflict" };
      // The native bridge passes on the status but not the service's own message.
      if (/^HTTP_4\d\d$/.test(code))
        return { kind: "refused", reason: "Overseer did not accept this choice." };
      return { kind: "unknown", reason: "Could not reach Overseer." };
    }
  },
  capabilities: () => settingsCapabilities!,
  onSaved() {
    showDefaultAssistantName();
    // The daemon can go on in another leg for another persona or Brain.
    void legConnection.check();
    refreshOffers();
  },
});
voiceDefaults.subscribe(publishSettingsScope);
configureVoicePreview((input) =>
  Native.previewVoice(input).catch((error: unknown) => {
    throw voiceRefusal(error) ?? error;
  }),
);

function showDefaultAssistantName() {
  const personaId = voiceDefaults.view()?.saved.settings.persona_id;
  if (!personaId || lastIdentity || voiceCall.phase !== "idle") return;
  const persona = settingsCapabilities?.personas.find((item) => item.id === personaId);
  setActiveAssistantName(persona?.displayName, personaId);
  if (persona) rememberPersona({ id: persona.id, name: persona.displayName });
}
const launchPersona = lastPersona();
setActiveAssistantName(launchPersona.name, launchPersona.id);

const settingsSelect = (id: string) => Object.assign(document.createElement("select"), { id });
let voiceDefaultsForm: ReturnType<typeof bindVoiceDefaults> | undefined;
function createVoiceDefaultsForm() {
  const persona = settingsSelect("settings-persona");
  const voiceSelect = settingsSelect("settings-voice");
  const model = settingsSelect("settings-model");
  const speechEagerness = settingsSelect("settings-speech-eagerness");
  const brainModelSelect = settingsSelect("settings-brain-model");
  const effort = settingsSelect("settings-effort");
  const chatModel = settingsSelect("settings-chat-model");
  const chatEffort = settingsSelect("settings-chat-effort");
  const note = document.createElement("small");
  const chatNote = document.createElement("small");
  const [brainNow, chatNow] = ["brain", "chat"].map((of) =>
    Object.assign(document.createElement("output"), {
      id: `settings-${of}-now`,
      className: "settings-now",
    }),
  ) as [HTMLOutputElement, HTMLOutputElement];
  const voiceField = labelled("Voice", voiceSelect);
  const brainModelField = labelled("Brain model", brainModelSelect);
  const chatModelField = labelled("Chat model", chatModel);
  const chatEffortField = labelled("Chat effort", chatEffort);

  const form = document.createElement("form");
  form.className = "settings-form";
  form.append(
    labelled("Persona", persona),
    voiceField,
    labelled("Voice model", model),
    labelled("Reply pacing", speechEagerness),
    brainModelField,
    labelled("Operator effort", effort),
    brainNow,
    note,
    chatModelField,
    chatEffortField,
    chatNow,
    chatNote,
  );
  $("#settings").replaceChildren(form);
  enhanceNativeSelects(form);
  return bindVoiceDefaults({
    defaults: voiceDefaults,
    elements: {
      persona,
      voiceField,
      voice: voiceSelect,
      model,
      pacing: speechEagerness,
      brainModelField,
      brainModel: brainModelSelect,
      effort,
      note,
      brainNow,
      chatModelField,
      chatModel,
      chatEffortField,
      chatEffort,
      chatNote,
      chatNow,
    },
    status: (text) => {
      $("#settings-result").textContent = text;
    },
    refreshSelect: refreshEnhancedSelect,
  });
}
new MutationObserver(() => {
  if (enrolled && voiceDefaultsForm && document.documentElement.dataset.panel === "settings")
    void voiceDefaults.refresh().then(refreshOffers).catch(showStaleSettings);
}).observe(document.documentElement, { attributeFilter: ["data-panel"] });
function showStaleSettings() {
  $("#settings-result").textContent = "Could not check for newer settings.";
}
const readCapabilities = async () =>
  settingsCapabilitiesSchema.parse(await Native.getSettingsCapabilities({ includeBrain: true }));
/** Which models answer now changes with every pick, and with what happened since Settings was open. */
function refreshOffers() {
  void voiceDefaultsForm
    ?.refresh(readCapabilities, (next) => (settingsCapabilities = next))
    .catch(showStaleSettings);
}

async function loadSettings() {
  const capabilities = await readCapabilities();
  settingsCapabilities = capabilities;
  await voiceDefaults.refresh();
  voiceDefaultsForm ??= createVoiceDefaultsForm();
  voiceDefaultsForm.show(capabilities);
  showDefaultAssistantName();
  const phoneLineRoot = $("#phone-line-settings");
  const phoneLineResult = $("#phone-line-settings-result");
  updatePhoneForm = await renderAndroidPhoneLineSettings({
    root: phoneLineRoot,
    enhance: enhanceNativeSelects,
    resultOutput: phoneLineResult,
    personas: capabilities.personas,
    get: async () => {
      const settings = await Native.getPhoneLineSettings();
      void phoneLineController?.syncSettings(settings).catch(() => undefined);
      return settings;
    },
    put: async (body) => {
      const settings = await Native.putPhoneLineSettings(body);
      if (androidDeviceId && phoneLineController)
        await applyPhoneRouting(settings, androidDeviceId);
      deactivatePhoneInbox("Phone line settings changed.");
      void phoneInboxHost?.sync().then(phoneInboxOpener.run);
      void phoneLineController?.syncSettings(settings).catch(() => undefined);
      return settings;
    },
    ...(phoneLineController && {
      phonesForCalls: {
        get: async () => phonesForCallsSchema.parse(await Native.getPhonesForCalls()),
        choose: async (update) => {
          const saved = phonesForCallsSchema.parse(await Native.choosePhoneForCalls(update));
          await refreshPhoneLineRoleAndSync();
          deactivatePhoneInbox("Phone line role changed.");
          void phoneInboxHost?.sync().then(phoneInboxOpener.run);
          return saved;
        },
        askThisPhone: () => askThisPhone(phoneLineController),
        tap: (next) => phoneLineTaps(phoneLineController)[next](),
        refreshSelect: refreshEnhancedSelect,
      },
    }),
    configureAllowBluetoothListenIn: (allow) =>
      phoneLineController
        ? phoneLineController.configureAllowBluetoothListenIn(allow)
        : Promise.resolve(null),
  });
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
  $("#location-label").textContent = "Use my location during calls";
  $("#location-help").hidden = true;
  $("#calendar-label").textContent = "Share calendar in private OpenAI calls";
  $("#calendar-help").textContent =
    "During private calls, share event titles and times from calendars you choose for the past two days, today and the next three days, including changes. iPadOS requires Full Access to read events. Overseer never edits them.";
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

const messageSwitches = {
  texts: $<HTMLInputElement>("#phone-texts-enabled"),
  contacts: $<HTMLInputElement>("#phone-contacts-enabled"),
};
const messagesPermission = $<HTMLButtonElement>("#phone-messages-permission");
async function configureMessages(options: Parameters<typeof Native.phoneMessages>[0] = {}) {
  if (isIPad) return;
  const { texts, contacts, codesHeldBack } = await Native.phoneMessages(options);
  $("#phone-texts-label").hidden = $("#phone-texts-help").hidden = !texts;
  $("#phone-codes-offer").hidden = texts !== "on" || !codesHeldBack;
  // The owner's choice, which stands until Android allows it too.
  messageSwitches.texts.checked = texts !== "off";
  messageSwitches.contacts.checked = contacts !== "off";
  const waiting = [
    texts === "notAllowed" ? "text messages" : [],
    contacts === "notAllowed" ? "contacts" : [],
  ].flat();
  messagesPermission.textContent = waiting.length
    ? `Android still has to allow ${waiting.join(" and ")}`
    : `Android permissions for ${texts ? "texts and contacts" : "contacts"}`;
}
for (const [kind, input] of Object.entries(messageSwitches))
  input.addEventListener("change", () => {
    const enabled = input.checked;
    input.disabled = true;
    void configureMessages({ [kind]: enabled })
      .catch((error) => {
        input.checked = !enabled;
        showError(error);
      })
      .finally(() => {
        input.disabled = false;
      });
  });
$("#phone-codes-assistant").addEventListener("click", () => {
  void Native.defaultAssistantAccess({ settings: true }).catch(showError);
});
messagesPermission.addEventListener("click", () => {
  void configureMessages({ settings: true }).catch(showError);
});

const fileSwitches = {
  photos: $<HTMLInputElement>("#phone-photos-enabled"),
  files: $<HTMLInputElement>("#phone-files-enabled"),
};
const filesPermission = $<HTMLButtonElement>("#phone-files-permission");
async function configureFiles(options: Parameters<typeof Native.phoneFiles>[0] = {}) {
  if (isIPad) return;
  const { photos, files } = await Native.phoneFiles(options);
  // The owner's choice, which stands until Android allows it too.
  fileSwitches.photos.checked = photos !== "off";
  fileSwitches.files.checked = files !== "off";
  const waiting = [
    photos === "notAllowed" ? "photos and videos" : [],
    // They picked a few, and the rest is as good as not there.
    photos === "selected" && files === "notAllowed" ? "all photos" : [],
    files === "notAllowed" ? "all files" : [],
  ].flat();
  filesPermission.textContent = waiting.length
    ? `Android still has to allow ${waiting.join(" and ")}`
    : photos === "selected"
      ? "Android shows only the photos you picked · Allow all"
      : "Android permissions for photos and files";
}
for (const [kind, input] of Object.entries(fileSwitches))
  input.addEventListener("change", () => {
    const enabled = input.checked;
    input.disabled = true;
    void configureFiles({ [kind]: enabled })
      .catch((error) => {
        input.checked = !enabled;
        showError(error);
      })
      .finally(() => {
        input.disabled = false;
      });
  });
filesPermission.addEventListener("click", () => {
  void configureFiles({ settings: true }).catch(showError);
});

const phoneCommands = $<HTMLButtonElement>("#phone-commands");
async function configureCommands(options: Parameters<typeof Native.phoneCommands>[0] = {}) {
  if (isIPad) return;
  const { title, help } = describePhoneCommands(await Native.phoneCommands(options));
  phoneCommands.textContent = title;
  $("#phone-commands-help").textContent = help;
}
phoneCommands.addEventListener("click", () => {
  void configureCommands({ settings: true }).catch(showError);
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
const assistantUnlock = $<HTMLInputElement>("#assistant-unlock");
function renderAssistantUnlockLabel() {
  $("#assistant-unlock-label").textContent = {
    en: "Hold the assistant button, then unlock to start a voice call.",
    "es-ES":
      "Mantén pulsado el botón del asistente y desbloquea el móvil para iniciar una llamada de voz.",
    "it-IT":
      "Tieni premuto il tasto dell’assistente e sblocca il telefono per avviare una chiamata vocale.",
  }[ownCards.language() ?? "en"];
}
async function refreshDefaultAssistantAccess(unlockToCall?: boolean) {
  const status = await Native.defaultAssistantAccess({ unlockToCall });
  const { available, enabled } = status;
  assistantUnlock.checked = status.unlockToCall;
  renderAssistantUnlockLabel();
  $("#assistant-unlock-setting").hidden = !available || Capacitor.getPlatform() !== "android";
  defaultAssistantSetting.hidden = !available;
  defaultAssistantAccess.textContent = available
    ? `Default digital assistant · ${enabled ? "on" : "off"}`
    : "Default digital assistant";
}
assistantUnlock.addEventListener("change", () => {
  const enabled = assistantUnlock.checked;
  void refreshDefaultAssistantAccess(enabled).catch((error) => {
    assistantUnlock.checked = !enabled;
    showError(error);
  });
});
defaultAssistantAccess.addEventListener("click", () => {
  void Native.defaultAssistantAccess({ settings: true }).catch(showError);
});

/** iPadOS draws the menu of a dropdown itself, and would follow its own light or dark mode. */
function syncNativeAppearance() {
  if (isIPad) void Native.setAppearance({ appearance: currentAppearance() }).catch(() => {});
}

let callField: "dark" | "compact" | undefined;
let lastBarStyles: string | undefined;
function syncSystemBars(field: typeof callField) {
  callField = field;
  if (!Capacitor.isNativePlatform()) return;
  const base = currentAppearance() === "dark" ? SystemBarsStyle.Dark : SystemBarsStyle.Light;
  // Settings and Sessions cover the field with the chosen appearance.
  const visible = document.documentElement.dataset.panel ? undefined : field;
  const navigation = visible === "dark" ? SystemBarsStyle.Dark : base;
  const status = visible ? SystemBarsStyle.Dark : base;
  const styles = navigation + ":" + status;
  // Android can report a zero top inset, for example when the status bar is hidden.
  if (
    styles === lastBarStyles ||
    (!isIPad && !parseFloat(getComputedStyle($(".page-header")).paddingTop))
  )
    return;
  lastBarStyles = styles;
  // iOS has one style for both bars. Only Android's open call sheet has
  // different backgrounds behind the two bars.
  const updated =
    isIPad || navigation === status
      ? SystemBars.setStyle({ style: status })
      : Promise.all([
          SystemBars.setStyle({ bar: SystemBarType.NavigationBar, style: navigation }),
          SystemBars.setStyle({ bar: SystemBarType.StatusBar, style: status }),
        ]);
  void updated.catch(() => {
    if (lastBarStyles === styles) lastBarStyles = undefined;
  });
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
  renderControls();
  if (voiceCall.phase === "active") {
    setActivity(
      openAiMedia?.sessionStarted ? (liveSpeaking?.activity ?? "listening") : "connecting",
    );
  } else setActivity("idle");
}

function assistantStarter() {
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
    closePanel();
    if (!active) {
      void startVoice({ assistant: true, captureId })
        .catch(showError)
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
    reconnectThread: legConnection.check,
  });
}

function startupBackgroundReads() {
  return [
    loadSettings().catch(showStaleSettings),
    refreshMusicPlaybackAccess().catch(showError),
    refreshDefaultAssistantAccess().catch(showError),
    refreshScreen().catch(showError),
  ];
}

function renderAndroidAppVersion(raw?: string) {
  const version = raw?.trim();
  $("#settings-version").textContent = !version
    ? ""
    : /^v|^dev$/i.test(version)
      ? version
      : `v${version}`;
}

/** The app opens on the conversation. The assistant gesture opens a call instead. */
function openChat() {
  chatDrawerController.open();
  void legConnection.check();
}

async function displayApp(status: EnrollmentStatus | { pending: true }, paired = false) {
  if ("pending" in status) {
    const progress = pairingProgress("Checking the connection…");
    try {
      status = await Native.status({ wait: true });
    } finally {
      progress.close();
    }
  }
  if (status.enrolled && signOut.hasLeft(status.deviceId)) {
    if (androidRemoval) return leaveComputer(status.deviceId);
    void Native.revoke({ local: true }).catch(() => undefined);
    status = { ...status, enrolled: false };
  }
  if (androidRemoval) {
    const notices = [];
    if (status.pairingChanged && !status.enrolled) notices.push("This phone was disconnected.");
    if (
      status.pairingError &&
      !(status.enrolled && status.pairingErrorCode === "COMPUTER_UNREACHABLE")
    )
      notices.push(status.pairingError);
    if (draft.hasUnsentForAnotherOwner(status.deviceId)) {
      notices.push("Your draft wasn't sent and was removed.");
      if (status.enrolled) draft.forget();
    }
    if (notices.length) setResult(notices.join(" "));
  }
  renderAndroidAppVersion(status.appVersion);
  androidDeviceId = status.deviceId;
  enrolled = status.enrolled;
  refreshPhoneCalls();
  if (!status.enrolled) {
    liveCamera.invalidateOwnerProfile();
    // The app can have been closed before all of it was deleted.
    forgetUnsent();
    void chat.clear();
  }
  enrollment.hidden = status.enrolled;
  $("#app-chrome-root").hidden = !status.enrolled;
  if (!status.enrolled) closePanel();
  if (!status.enrolled)
    deactivatePhoneInbox("Phone inbox unavailable.", { clearNotifications: true });
  voice.hidden = !status.enrolled;
  conversationPanel.hidden = !status.enrolled;
  settingsPanel.hidden = !status.enrolled;
  callShell.setEnrolled(enrolled);
  if (!enrolled) syncSystemBars(callField);
  serviceOrigin = enrolled ? status.origin : undefined;
  if (enrolled && phoneLineController) {
    if ((paired || status.pairingChanged) && androidDeviceId)
      localStorage.setItem("phone-setup", androidDeviceId);
    void refreshPhoneLineRoleAndSync();
  } else {
    $("#phone-choice").hidden = true;
    $("#phone-choice-settings").hidden = true;
    updatePhoneForm = undefined;
    latestPhoneLineSettings = undefined;
    void phoneLineController?.stop().catch(() => undefined);
  }
  syncHealthPolling();
  if (status.enrolled && status.deviceId) void restoreUnsent(status.deviceId).catch(showError);
  if (isIPad) {
    if (enrolled) openChat();
    finishInitialScreen();
  }
  if (enrolled) {
    void configureCalendar().catch(showError);
    void configureMessages().catch(showError);
    void configureFiles().catch(showError);
    void configureCommands().catch(showError);
  }
  if (isIPad) {
    appReady = true;
    if (!enrolled) return setSessionConnection();
    renderConnectionBadge();
    // iPadOS shows one permission request at a time.
    void Native.callLocation({ offer: true })
      .then(renderCallLocation)
      .catch(showError)
      .then(() => callAudio.offerNotifications())
      .catch(showError);
    await loadSettings().catch(showStaleSettings);
    await openPhoneInboxAction();
    return;
  }
  await joinRunningCall();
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
    openChat: () => {
      if (voiceCall.phase === "idle") openChat();
    },
    showFirstScreen: finishInitialScreen,
    offerLocation: async () => {
      await Native.callLocation({ offer: true }).then(renderCallLocation).catch(showError);
      await Native.callMotion?.({ offer: true }).then(renderCallMotion).catch(showError);
    },
    readLocation: () => {
      void Native.callLocation({}).then(renderCallLocation).catch(showError);
      void Native.callMotion?.({}).then(renderCallMotion).catch(showError);
    },
    loadBackgroundReads: async () => {
      await Promise.all(startupBackgroundReads());
    },
    startBackgroundReads: () => {
      void Promise.all(startupBackgroundReads());
    },
    offerNotifications: async () => {
      await callAudio.offerNotifications();
      await configureMessages({ offer: true }).catch(showError);
      await configureFiles({ offer: true }).catch(showError);
    },
    startAssistantVoice: assistantStarter(),
    discardCapture: discardScreen,
  });
  await openPhoneInboxAction();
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
      analysisCompanion.isExpanded() ||
      event.isComposing ||
      event.repeat ||
      document.querySelector("dialog[open], :popover-open")
    )
      return;
    if (event.key === ",") {
      event.preventDefault();
      setPanel("settings");
    } else if (event.key.toLowerCase() === "j") {
      event.preventDefault();
      closePanel();
      chatDrawerController.open();
      taskInput.focus();
    }
  });
}

const scanButton = $<HTMLButtonElement>("#scan");
const enterButton = $<HTMLButtonElement>("#enter-code");
enterButton.hidden = Capacitor.getPlatform() !== "android";
scanButton.addEventListener("click", () => connectPhone(() => Native.scanEnrollment()));
enterButton.addEventListener("click", () =>
  connectPhone(() => Native.enterPairingCode({ appearance: currentAppearance() })),
);

function connectPhone(pair: () => Promise<EnrollmentStatus>) {
  setResult("");
  const hint = $("#enrollment p");
  const original = hint.textContent;
  if (androidRemoval) hint.textContent = "Connecting…";
  scanButton.disabled = enterButton.disabled = true;
  void pair()
    .then(
      () => {
        // Nothing of an earlier enrolment goes on in the new one.
        forgetUnsent();
        surfacedOutcomes.clear();
        return Native.status().then((status) => displayApp(status, true));
      },
      (error) => {
        if (error?.code === "NO_SCAN_RESULT") $("#scan-label").textContent = "Scan again";
        else if (error?.code !== "CANCELLED") showError(error);
      },
    )
    .catch(showError)
    .finally(() => {
      hint.textContent = original;
      scanButton.disabled = enterButton.disabled = false;
    });
}
function toggleVoice() {
  if (!canToggleVoice()) return;
  void (voiceCall.phase === "idle" ? startVoice() : finishConversation())
    .catch(showError)
    .finally(syncVoiceUiAfterAction);
}
voiceToggle.addEventListener("click", toggleVoice);
const orbElement = $("#orb");
orbElement.addEventListener("click", (event) => {
  if (!callShell.compact && isPointInsideOrb(orbElement, event)) toggleVoice();
});
taskInput.addEventListener("focus", () => chatDrawerController.open());
interruptButton.addEventListener("click", () => {
  void sendOpenAiAppend(
    "instructions",
    liveInterruptInstruction(personaSummaryLanguage(thread.identity?.persona)),
  ).catch(showError);
});
cancelButton.addEventListener("click", () => {
  const taskId = ownWork.stopTarget();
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
    pickedFiles.append(remove);
    if (isPhoto(file)) void showPhoto(remove, chatPhotos.preview(file));
  }
  for (const name of lostFiles) {
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "is-lost";
    remove.textContent = `${name} is missing ×`;
    remove.setAttribute("aria-label", `Go on without ${name}`);
    remove.addEventListener("click", () => {
      dropLostFile(name);
      renderSelectedFiles();
    });
    pickedFiles.append(remove);
  }
  pickedFiles.hidden = !selectedFiles.size && !lostFiles.length;
  saveDraft();
  updateComposer();
}

async function readPickedPhoto(uri: string) {
  const response = await fetch(Capacitor.convertFileSrc(uri));
  if (!response.ok) throw new Error("Could not read the selected photo");
  return response.blob();
}

async function pickChatFiles(media: boolean) {
  try {
    const picked = await Native.pickChatFiles({ media, count: MAX_ATTACHMENT_FILES });
    const files: File[] = [];
    for (const item of picked?.files ?? [])
      files.push(await pickedAttachment(item, readPickedPhoto));
    return files;
  } catch (error) {
    showError(error);
    return [];
  }
}

async function addSelectedFiles(added: File[]) {
  if (added.some((file) => file.size > MAX_INLINE_IMAGE_BYTES && isPhoto(file))) {
    const owner = unsentOf;
    preparingPhotos = true;
    updateComposer();
    try {
      for (const [index, file] of added.entries()) {
        added[index] = await chatPhotos.fit(file);
        if (unsentOf !== owner) return;
      }
    } catch {
      setResult("Could not resize the photo. Choose another picture or a smaller copy.");
      return;
    } finally {
      preparingPhotos = false;
      updateComposer();
    }
  }
  const files = [...selectedFiles, ...added];
  if (
    files.length > MAX_ATTACHMENT_FILES ||
    files.some((file) => file.size > (isIPad ? MAX_INLINE_IMAGE_BYTES : MAX_ATTACHMENT_BYTES))
  ) {
    setResult(`Choose up to ${MAX_ATTACHMENT_FILES} files${isIPad ? ", 10 MiB each" : ""}.`);
    return;
  }
  for (const file of added) {
    selectedFiles.add(file);
    dropLostFile(file.name);
  }
  renderSelectedFiles();
}

const staged = new Map<string, string>();
async function stageFiles(
  { commandId, files }: UnsentMessage,
  signal: AbortSignal,
  progress: (value: string, filename: string, multipleParts?: boolean) => void,
) {
  for (const [index, file] of files.entries()) {
    if (file.type !== ANDROID_URI) continue;
    const id = commandId + "-" + index;
    const uri = await file.text();
    if (signal.aborted) return;
    signal.addEventListener(
      "abort",
      () => {
        staged.delete(id);
        // A missed cleanup expires on the daemon as well.
        void Native.chatTransfer({ id, release: true }).catch(() => {});
      },
      { once: true },
    );
    progress("", file.name);
    let start = true;
    while (!signal.aborted) {
      try {
        const { sent, total, hash } = await Native.chatTransfer({
          id,
          uri,
          filename: file.name,
          start,
        });
        if (signal.aborted) return;
        start = false;
        if (hash) {
          if (hash !== "legacy") staged.set(id, hash);
          break;
        }
        if (sent !== undefined)
          progress(
            total && total > 0
              ? Math.floor((sent * 100) / total) + "%"
              : (sent / 1048576).toFixed(1) + " MiB",
            file.name,
            // Unknown picker lengths prove a second part only after the first.
            total && total > 0 ? total > 8 * 1024 * 1024 : sent >= 8 * 1024 * 1024,
          );
      } catch (error) {
        if ((error as { code?: string }).code !== "TRANSPORT_ERROR")
          throw new Error(uploadProblem(file.name, error), { cause: error });
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

async function uploadFile(
  file: File,
  session: OwningClientSession,
  route: Route,
  status: Text,
  id: string,
) {
  const source = await uploadSource(file);
  const hash = staged.get(id);
  const updates =
    !hash && "uri" in source
      ? await Native.addListener("uploadProgress", (event) => {
          if (event.id !== id) return;
          const amount =
            event.total > 0
              ? Math.floor((event.sent * 100) / event.total) + "%"
              : (event.sent / 1048576).toFixed(1) + " MiB";
          status.data = `Uploading ${file.name} · ${amount}`;
        })
      : undefined;
  try {
    route.check();
    const { attachment } = await Native.uploadChatAttachment({
      id,
      sessionId: session.sessionId,
      connectionEpoch: session.connectionEpoch,
      filename: file.name,
      ...(hash ? { hash } : source),
    });
    return attachment.id;
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === "UPLOAD_TIMEOUT" || code === "TRANSPORT_ERROR" || code === "COMPUTER_UNREACHABLE")
      throw new Interrupted(uploadProblem(file.name, error), { cause: error });
    throw new Error(uploadProblem(file.name, error), { cause: error });
  } finally {
    await updates?.remove();
  }
}

taskForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (dictation.submit()) return;
  chatDrawerController.open();
  ownerCards.settle();
  void submitTypedTask().catch(showError);
});
const draft = createDraft({
  storage: localStorage,
  key: "overseer:android:draft",
  text: () => taskInput.value,
  files: () => [...lostFiles, ...Array.from(selectedFiles, ({ name }) => name)],
});
/** What is typed but not sent stays, also when the app is closed. */
const saveDraft = () => draft.save(outbox.unstored());
/** The enrolment that `outbox` and `draft` belong to. */
let unsentOf: string | undefined;
/** Brings back what this enrolment typed and did not send. */
async function restoreUnsent(enrolment: string) {
  if (unsentOf === enrolment) return;
  if (unsentOf !== undefined) forgetUnsent();
  unsentOf = enrolment;
  void chat.restore(enrolment);
  const kept = draft.open(enrolment);
  void dictation.restore(enrolment);
  if (kept.text) taskInput.value = kept.text;
  lostFiles.push(...kept.lostFiles);
  renderSelectedFiles();
  const stored = await outbox.restore(enrolment, kept);
  if (unsentOf !== enrolment || !draft.dropSent(stored)) return;
  taskInput.value = "";
  lostFiles = [];
  renderSelectedFiles();
}
/** The owner can have begun another message meanwhile. Both stay. */
function putBackIntoComposer(message: Pick<UnsentMessage, "text" | "files" | "lostFiles">) {
  taskInput.value = [message.text, taskInput.value.trim()].filter(Boolean).join("\n\n");
  for (const file of message.files) selectedFiles.add(file);
  lostFiles.push(...(message.lostFiles ?? []));
  renderSelectedFiles();
}

/** What the edited tables that are on their way wait for. */
const sentTables = new Map<string, { resolve(): void; reject(error: unknown): void }>();
/** Returns whether it was a table of the chat, which then says itself what became of it. */
function settleTable(taskId: string, error?: unknown) {
  const table = sentTables.get(taskId);
  sentTables.delete(taskId);
  if (error === undefined) table?.resolve();
  else table?.reject(error);
  return table !== undefined;
}

const ASK_AGAIN_MS = 60_000;
let askElsewhereFrom = 0;
/** A call keeps the connection, and what failed is not tried again and again. */
const canAskElsewhere = () => voiceCall.phase === "idle" && Date.now() >= askElsewhereFrom;
/**
 * Whether a message arrived, only the leg knows that it was sent to. This has to be settled before
 * the message, or a later one, goes to another leg.
 */
async function askElsewhere(command: MessageCommand) {
  try {
    return await whileAway(() => visit(command, () => commands.deliver(command)));
  } catch (error) {
    if (error instanceof ThreadRefused)
      throw new Error(
        "This may have arrived in a part of your conversation that is gone. Have a look before you send it again.",
        { cause: error },
      );
    if (error instanceof NeverArrived || error instanceof CommandRefused) throw error;
    askElsewhereFrom = Date.now() + ASK_AGAIN_MS;
    setTimeout(() => void outbox.flush(), ASK_AGAIN_MS);
    throw new Interrupted("Overseer is out of reach right now.", { cause: error });
  }
}
const outbox = createOutbox({
  store: deviceUnsentStore(),
  stage: isAndroid ? stageFiles : undefined,
  keep: draft.save,
  warn: setResult,
  // One that was on its way before can be in the chat already, once that has everything.
  canSend: ({ command }) =>
    thread.ready &&
    !lifecycleBusy &&
    (!command ||
      (isCaughtUp && (command.sessionId === thread.identity?.sessionId || canAskElsewhere()))),
  leg: legConnection,
  hasArrived: ({ taskId }) => chat.hasRequest(taskId),
  prepare: prepareMessage,
  deliver: commands.deliver,
  askElsewhere,
  onChange() {
    updateComposer();
    chatTimeline.sendingAgain(outbox.repeating());
  },
  onSettled(message, error) {
    if (settleTable(message.taskId, error) || error === undefined) return;
    // The failure that it repeats still offers it, with the files that only the daemon has.
    if (!message.repeats) putBackIntoComposer(message);
    showError(error);
  },
});

const OTHER_LEG =
  "This table is from an earlier part of your conversation, so it cannot be changed any more. Say what should be different instead.";

/** Claim staged originals on the same connection as the message. */
async function prepareMessage(
  { taskId, commandId, text, files, sessionId, repeats }: UnsentMessage,
  route: Route,
) {
  if (sessionId !== undefined && sessionId !== route.sessionId) throw new Error(OTHER_LEG);
  const session = thread.identity!;
  const attachmentIds = [];
  for (const [index, file] of files.entries()) {
    const status = document.createTextNode(`Uploading ${file.name}…`);
    uploadStatus.replaceChildren(status);
    try {
      attachmentIds.push(await uploadFile(file, session, route, status, commandId + "-" + index));
    } finally {
      status.remove();
    }
  }
  return createAndroidCommand(
    session,
    "TaskSteer",
    {
      instruction: text,
      ...(attachmentIds.length ? { attachmentIds } : {}),
      ...(repeats && { repeats }),
    },
    taskId,
    commandId,
  );
}
async function submitTypedTask() {
  const instruction = taskInput.value.trim();
  if (!enrolled || !instruction || preparingPhotos) return;
  const btwQuestion = parseBtwCommand(instruction);
  if (btwQuestion !== null) {
    if (!thread.ready)
      return setResult("A side question needs the connection. Yours stays here until it is back.");
    btwDrawer.ask(btwQuestion);
    taskInput.value = "";
    saveDraft();
    updateComposer();
    return;
  }
  if (lostFiles.length) {
    const names = lostFiles.join(", ");
    const them = lostFiles.length > 1 ? "them" : "it";
    return setResult(
      `${names} did not survive closing the app. Add ${them} again or remove ${them}, then send.`,
    );
  }
  const files = [...selectedFiles];
  const ids = draft.take(instruction);
  taskInput.value = "";
  selectedFiles.clear();
  outbox.add(instruction, files, { ids });
  renderSelectedFiles();
}
async function submitEditedTable(markdown: string, sessionId?: string) {
  if (!thread.ready)
    throw new Error("Not connected right now. Your changes stay here, so try again in a moment.");
  if (sessionId !== thread.identity?.sessionId) throw new Error(OTHER_LEG);
  if (ownWork.running) throw new Error("The operator is already handling a task.");
  const { taskId } = outbox.add(markdown, [], { sessionId });
  await new Promise<void>((resolve, reject) => sentTables.set(taskId, { resolve, reject }));
}
taskInput.addEventListener("input", () => {
  saveDraft();
  updateComposer();
});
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
    showError(new Error(cardTexts(ownCards.language()).composer.answer));
    return;
  }
  void respondToQuestion(pending, answers).catch(showError);
});
let isAnswering = false;
async function respondToQuestion(pending: PendingQuestion, answers: string[][]) {
  if (isAnswering) throw new Error(cardTexts(ownCards.language()).onItsWay);
  isAnswering = true;
  const { questionId } = pending.payload;
  try {
    await sendCommand("QuestionRespond", { questionId, answers }, pending.taskId);
  } finally {
    isAnswering = false;
  }
  if (pendingQuestion === pending) showPendingPrompt(null);
}
function confirmForget() {
  return confirm(
    "Couldn’t connect to Overseer. Forget this computer on this phone? Unsent work will be lost. The computer will still list this phone until you remove it there.",
  );
}

revokeButton.addEventListener("click", () => {
  if (lifecycleBusy) {
    showError(new Error("Wait until your history is changed, then try again."));
    return;
  }
  if (revoking || !enrolled) return;
  if (
    !confirm("Revoke this device? Unsent work will be lost. You’ll need a new code to reconnect.")
  )
    return;
  const deviceId = androidDeviceId;
  revoking = revokeButton.disabled = true;
  void endCall()
    .then(() =>
      requestRevocation(
        () => Native.revoke(),
        isIPad ? undefined : () => enrolled && deviceId === androidDeviceId && confirmForget(),
      ),
    )
    .then((leave) => {
      if (leave && enrolled && deviceId === androidDeviceId) return leaveComputer(deviceId);
    })
    .catch(showError)
    .finally(() => {
      revoking = false;
      revokeButton.disabled = lifecycleBusy;
    });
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
      .then(() => {
        setSessionConnection(mediaRecovery ? "Reconnecting voice" : connectedVoiceLabel());
        void phoneInboxHost?.sync().then(phoneInboxOpener.run);
        renderControls();
        void commands.reconcile().catch(showError);
        void speakPendingOpenAiResults().catch(showError);
        void recoverOpenAiMedia().catch(showError);
        if (!mediaRecovery && pendingReplayAnalysisSwap && voiceCall.phase === "active") {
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
    if (thread.ready) void phoneInboxHost?.sync().then(phoneInboxOpener.run);
    if (voiceCall.phase === "connecting" || voiceCall.phase === "active")
      setSessionConnection(openAiMedia?.sessionStarted ? CONTROL_RECOVERY : "Control connected");
    return;
  }
  screenShare.clear();
  void liveCamera.onDisconnected();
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
    if (event.code === 4003 || event.code === 401) return removed(connectedAs);
    liveCamera.invalidateOwnerProfile();
    thread.forget();
    commands.rejectAll("The connection was refused");
    setSessionConnection("Disconnected");
    if (voiceCall.phase === "active" || voiceCall.phase === "connecting")
      void stopVoice().catch(showError);
    updateComposer();
    // The leg can be gone. The daemon names another.
    void legConnection.check();
    return;
  }
  if (
    openAiMedia &&
    !mediaRecovery &&
    !analysisSwapQueue.isSwapping() &&
    voiceCall.phase !== "ending" &&
    !openAiMedia.survivesControlDisconnect
  ) {
    void stopVoice().catch(showError);
  }
  updateComposer();
  setSessionConnection(openAiMedia?.sessionStarted ? CONTROL_RECOVERY : "Disconnected");
});
void Native.addListener("phoneInboxAction", () => {
  void openPhoneInboxAction().catch(showError);
});
if (!isIPad)
  void Native.addListener("assistantCall", (call) => {
    if (appReady) void joinAssistantCall(call).catch(showError);
  });
void Native.addListener("foregroundLost", () => {
  actionApprovalCard.show(null);
  draftCard.show(null);
  deactivatePhoneInbox("Control suspended.");
  screenShare.clear();
  void liveCamera.onForegroundLost();
  foregroundEpoch.abort();
  foregroundEpoch = new AbortController();
  suspended = true;
  refreshPhoneCalls();
  chat.away();
  legConnection.wake();
  syncHealthPolling();
  if (!joining && (voiceCall.phase === "active" || voiceCall.phase === "connecting"))
    void stopVoice(true, true).catch(showError);
  else {
    thread.disconnect("Control suspended");
    commands.rejectAll("Control suspended");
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
  refreshPhoneCalls();
  chat.back();
  reminderStrip.refresh();
  objectives.returned();
  deactivatePhoneInbox("Device resumed.");
  if (enrolled && thread.ready) void phoneInboxHost?.sync().then(phoneInboxOpener.run);
  if (enrolled) document.dispatchEvent(new CustomEvent("overseer-plugins-changed"));
  if (enrolled) {
    void configureCalendar().catch(showError);
    void configureMessages().catch(showError);
    void configureFiles().catch(showError);
    void configureCommands().catch(showError);
  }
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
  if (voiceCall.phase === "active") void liveCamera.syncAvailability();
  // Native restores the connection to the last leg itself, if that is still the one.
  else void legConnection.check();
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
