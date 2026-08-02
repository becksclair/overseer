import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import {
  assertOwningClientDeliveryFence,
  consumedVoiceProgressUpdates,
  consumeVoiceWorkStatusDeliveries,
  defaultSettingsRecordSchema,
  deletionPreviewResponseSchema,
  owningClientSessionSchema,
  parseClientDeliveryControlServerMessage,
  parseEventEnvelope,
  sessionCatalogSchema,
  sessionDeletionStatusSchema,
  settingsCapabilitiesSchema,
  voiceWorkStatusLabel,
  clearVoiceNativeState,
  consumeVoiceNativeConfirmation,
  emptyVoiceNativeState,
  markVoiceNativePlaybackEnded,
  markVoiceNativeSpeechEpoch,
  receiveVoiceNativePending,
  voiceNativeCommand,
  voiceNativeDraftSchema,
  type DefaultSettingsRecord,
  type DeletionPreviewResponse,
  type EventEnvelope,
  type OwningClientSession,
  type SessionCatalog,
  type SessionCatalogItem,
  type SessionDeletionStatus,
  type SettingsCapabilities,
  type VoiceSettings,
  type VoiceWorkStatus,
} from "@overseer/protocol";
import {
  createAndroidCommand,
  AndroidCommandReceipts,
  clearSessionCursor,
  geminiDeliveryReadRequest,
  PendingCleanup,
  readSessionCursor,
  VoiceStartupFence,
  writeSessionCursor,
  type AndroidControlIdentity,
} from "./control.ts";
import {
  acknowledgeThenPresentRecoveredOpenAiResult,
  openAiRecoveredResultEvents,
  openAiTerminalResultWasSpoken,
} from "./openai-recovery.ts";
import "@fontsource-variable/inter";
import "./style.css";
import "./ambient-app.css";
import {
  type ClientDelivery,
  type GeminiControlServerMessage,
  type Provider,
} from "@overseer/protocol";
import { contextSnapshotToGeminiTurns } from "@overseer/provider-gemini";
import { AndroidGeminiHost } from "./gemini-host.ts";
import { OpenAiTurnOrchestrator } from "@overseer/provider-openai";
import { decodePcm16, pcm16Base64 } from "./gemini-media.ts";
import { VoiceOrb, type VoiceOrbActivity } from "@overseer/ui";
import { enhanceNativeSelects } from "@overseer/ui/select-enhancer";
import "@overseer/ui/voice-orb.css";

type EnrollmentStatus = {
  enrolled: boolean;
  deviceId?: string;
  displayName?: string;
  origin?: string;
};
type NativeBridge = {
  scanEnrollment(): Promise<EnrollmentStatus>;
  status(): Promise<EnrollmentStatus>;
  revoke(): Promise<{ revoked: boolean }>;
  getSessions(): Promise<SessionCatalog>;
  previewHistoryDeletion(options: {
    scope: { kind: "session"; sessionId: string } | { kind: "all" };
  }): Promise<DeletionPreviewResponse>;
  retryHistoryDeletion(options: { deletionOperationId: string }): Promise<SessionDeletionStatus>;
  getSettingsCapabilities(): Promise<SettingsCapabilities>;
  getDefaultSettings(): Promise<DefaultSettingsRecord>;
  patchDefaultSettings(options: {
    expectedRevision: number;
    settings: VoiceSettings;
  }): Promise<DefaultSettingsRecord>;
  connectControl(options: {
    mode: "start" | "resume";
    sessionId: string;
    afterSequence: number;
    provider: Provider;
  }): Promise<{ state: string }>;
  sendControl(options: { message: string }): Promise<{ sent: boolean }>;
  disconnectControl(): Promise<{ closed: boolean }>;
  createOpenAiCall(options: {
    sessionId: string;
    connectionEpoch: number;
    sdp: string;
  }): Promise<{ answerSdp: string }>;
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
  endOpenAiCall(options: {
    sessionId: string;
    connectionEpoch: number;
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
    listener: (event: { state: string; code?: number }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "foregroundLost" | "foregroundReady",
    listener: () => void,
  ): Promise<PluginListenerHandle>;
};

const Native = registerPlugin<NativeBridge>("SecureCredential");
const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const enrollment = $("#enrollment");
const voice = $("#voice");
const sessionsPanel = $("#sessions-panel");
const conversationPanel = $("#conversation-panel");
const settingsPanel = $("#settings-panel");
const sessionsRoot = $("#sessions");
const sessionLifecycleStatus = $("#session-lifecycle-status");
const deleteAllSessionsButton = $("#delete-all-sessions") as HTMLButtonElement;
const revokeButton = $("#revoke") as HTMLButtonElement;
const conversation = $("#conversation");
const connection = $("#connection");
const activity = $("#activity");
const workStatusLabel = $("#work-status");
const voiceToggle = $("#voice-toggle") as HTMLButtonElement;
const chatDrawer = $("#conversation-panel");
const chatDrawerToggle = $("#chat-drawer-toggle") as HTMLButtonElement;
const chatDrawerContent = $("#chat-drawer-content");
const voiceOrb = new VoiceOrb({
  size: 260,
  label: "Overseer voice activity",
}).mount($("#android-orb-host"));
voiceOrb.setState({ phase: "active", activity: "idle" });
const interruptButton = $("#interrupt") as HTMLButtonElement;
const cancelButton = $("#cancel") as HTMLButtonElement;
const taskForm = $("#task-form") as HTMLFormElement;
const taskInput = $("#task") as HTMLInputElement;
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

let catalog: SessionCatalog = { sessions: [] };
let identity: OwningClientSession | undefined;
let androidDeviceId: string | undefined;
let stagedGeminiSnapshot:
  | {
      delivery: ClientDelivery;
      history: ReturnType<typeof contextSnapshotToGeminiTurns>;
    }
  | undefined;
let lastGeminiContextDelivery: ClientDelivery | undefined;
let pendingGeminiSessionIdentity: OwningClientSession | undefined;
let acknowledgedDeliveryCursor = 0;
let workStatus: VoiceWorkStatus | undefined;
let workStatusReceiptCursor = 0;
let selectedSessionId: string | undefined;
let running = false;
let connecting = false;
let lifecycleBusy = false;
let peer: RTCPeerConnection | undefined;
let realtime: RTCDataChannel | undefined;
let microphone: MediaStream | undefined;
let remoteAudio: HTMLAudioElement | undefined;
let audioContext: AudioContext | undefined;
let analyser: AnalyserNode | undefined;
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
const acceptanceStartupEvents: string[] = [];
const acceptanceOpenAiOracle = {
  acknowledgementAudioNonEmpty: false,
  acknowledgementPlaybackCompleted: false,
  executionRequestedAfterPlayback: false,
  acknowledgementCount: 0,
  internalArchitectureLeaked: false,
  terminalResultSpoken: false,
};
let openAiTurnOrchestrator: OpenAiTurnOrchestrator | undefined;
let acceptanceOpenAiMaxAmplitude = 0;
let activeTaskId: string | undefined;
let pendingApproval: { approvalId: string; taskId: string } | undefined;
let pendingQuestion: Extract<EventEnvelope, { type: "TaskQuestion" }> | undefined;
let voiceNativeState = emptyVoiceNativeState();
let voiceNativeSpeechEpoch = 0;
let voiceNativePlaybackActive = false;
let voiceNativePlaybackResponseId: string | undefined;
let voiceNativeAwaitingCancel = false;
let voiceNativeCancelTimer: ReturnType<typeof setTimeout> | undefined;
let voiceNativePendingPlaybackText: string | undefined;
let voiceNativePlaybackTurn: string | undefined;
let sessionReadyResolve: ((identity: OwningClientSession) => void) | undefined;
let sessionReadyReject: ((error: Error) => void) | undefined;
let controlSerial: Promise<unknown> = Promise.resolve();
const commandReceipts = new AndroidCommandReceipts();
let heardUtterances = 0;
const voiceStartup = new VoiceStartupFence();
const pendingMedia = new PendingCleanup();
const renderedLateOutcomeDeliveries = new Set<string>();
const spokenLateOutcomeDeliveries = new Set<string>();
const pendingLateOutcomeRequests = new Map<
  string,
  { resolve(value: boolean): void; reject(error: Error): void }
>();

function rejectPendingLateOutcomeRequests(message: string): void {
  const error = new Error(message);
  for (const pending of pendingLateOutcomeRequests.values()) pending.reject(error);
  pendingLateOutcomeRequests.clear();
}

function clearWorkStatus() {
  workStatus = undefined;
  workStatusReceiptCursor = 0;
  workStatusLabel.textContent = voiceWorkStatusLabel(undefined);
  workStatusLabel.hidden = true;
}

function clearVoiceNative() {
  voiceNativeState = clearVoiceNativeState();
  voiceNativeSpeechEpoch = 0;
  voiceNativePlaybackActive = false;
  voiceNativePlaybackResponseId = undefined;
  voiceNativeAwaitingCancel = false;
  voiceNativePendingPlaybackText = undefined;
  if (voiceNativeCancelTimer) clearTimeout(voiceNativeCancelTimer);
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
    !!identity &&
    fence.sessionId === identity.sessionId &&
    fence.connectionEpoch === identity.connectionEpoch &&
    fence.threadGeneration === identity.threadGeneration &&
    fence.contextEpoch === identity.contextEpoch &&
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
    parsed.kind === "question" ? pendingQuestion?.payload.questionId : pendingApproval?.approvalId;
  if (localTaskId !== parsed.fence.taskId || localRequestId !== parsed.fence.requestId) return;
  voiceNativeState = receiveVoiceNativePending(voiceNativeState, parsed);
  renderVoiceNativeDraft();
  voiceNativePlaybackActive = true;
  voiceNativePlaybackResponseId = undefined;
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
  else if (realtime?.readyState === "open") {
    // Serialize draft playback into an owned provider slot before requesting its
    // response; any subsequent response.created is for this draft request.
    realtime.send(JSON.stringify({ type: "response.cancel" }));
    realtime.send(JSON.stringify({ type: "output_audio_buffer.clear" }));
    voiceNativeAwaitingCancel = true;
    voiceNativePendingPlaybackText = `Read this draft aloud: ${spoken}`;
    voiceNativeCancelTimer = setTimeout(() => clearVoiceNative(), 8_000);
    return;
  }
}

function startVoiceNativeOpenAiPlayback(text: string) {
  if (!realtime || realtime.readyState !== "open") return;
  realtime.send(
    JSON.stringify({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    }),
  );
  realtime.send(
    JSON.stringify({
      type: "response.create",
      response: { output_modalities: ["audio"] },
    }),
  );
}

function speakRecoveredOpenAiResult(information: string) {
  if (activeProvider !== "openai" || !identity || !realtime || realtime.readyState !== "open")
    return false;
  for (const event of openAiRecoveredResultEvents(information, {
    voiceSessionId: identity.sessionId,
    connectionEpoch: identity.connectionEpoch,
  }))
    realtime.send(JSON.stringify(event));
  return true;
}

function handleVoiceNativeInput(text: string) {
  if (!identity || !voiceNativeState.pending) return;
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
    .then(() => renderVoiceNativeDraft())
    .catch(showError);
}

function deliveryFence(current: OwningClientSession) {
  return {
    voiceSessionId: current.sessionId,
    recipientId: current.recipientId,
    owner: current.owner,
    connectionEpoch: current.connectionEpoch,
    expectedThreadGeneration: current.threadGeneration,
    expectedContextEpoch: current.contextEpoch,
  };
}

async function sendDeliveryControl(message: unknown) {
  const sent = await Native.sendControl({ message: JSON.stringify(message) });
  if (!sent.sent) throw new Error("Work status receipt was not sent");
}

async function acknowledgeWorkStatus(throughCursor: number) {
  if (!identity) throw new Error("Control session is not ready");
  await sendDeliveryControl({
    type: "client.delivery.ack",
    ack: {
      ...deliveryFence(identity),
      throughCursor,
      receipt: "local_client",
    },
  });
}

async function handleWorkStatusMessage(input: unknown) {
  if (!identity) throw new Error("Work status arrived before the control session identity");
  const message = parseClientDeliveryControlServerMessage(input);
  if (message.type === "client.delivery.receipt") {
    assertOwningClientDeliveryFence(identity, message.receipt);
    workStatusReceiptCursor = Math.max(workStatusReceiptCursor, message.receipt.throughCursor);
    return;
  }
  if (message.type === "client.late_outcome.empty") {
    pendingLateOutcomeRequests.get(message.result.requestId)?.resolve(false);
    pendingLateOutcomeRequests.delete(message.result.requestId);
    return;
  }
  if (message.type === "client.delivery.batch")
    assertOwningClientDeliveryFence(identity, message.batch);
  const deliveries =
    message.type === "client.delivery" ? [message.delivery] : message.batch.deliveries;
  const progressAfterCursor = workStatusReceiptCursor;
  const consumed = consumeVoiceWorkStatusDeliveries(
    workStatus,
    identity,
    workStatusReceiptCursor,
    deliveries,
  );
  workStatus = consumed.status;
  workStatusReceiptCursor = consumed.throughCursor;
  workStatusLabel.textContent = voiceWorkStatusLabel(workStatus);
  workStatusLabel.hidden = workStatus === undefined;
  if (workStatusReceiptCursor > 0) await acknowledgeWorkStatus(workStatusReceiptCursor);
  for (const update of consumedVoiceProgressUpdates(
    identity,
    progressAfterCursor,
    workStatusReceiptCursor,
    deliveries,
  ))
    openAiTurnOrchestrator?.presentProgress({
      voiceSessionId: update.voiceSessionId,
      connectionEpoch: update.connectionEpoch,
      taskId: update.taskId,
      sourceSequence: update.sourceSequence,
      phase: "execution",
      activity: "working",
      evidence: "verified_activity",
    });
  if (consumed.blocked && message.type === "client.delivery") await readWorkStatus();
}

async function readWorkStatus() {
  if (!identity) throw new Error("Control session is not ready");
  await sendDeliveryControl({
    type: "client.delivery.read",
    request: {
      ...deliveryFence(identity),
      afterCursor: workStatusReceiptCursor,
    },
  });
}

async function readGeminiStartupContext(session: OwningClientSession) {
  if (!androidDeviceId) throw new Error("Android device identity is unavailable");
  const deadline = Date.now() + 7_500;
  while (
    Date.now() < deadline &&
    identity?.sessionId === session.sessionId &&
    identity.connectionEpoch === session.connectionEpoch &&
    pendingGeminiSessionIdentity?.sessionId === session.sessionId &&
    pendingGeminiSessionIdentity.connectionEpoch === session.connectionEpoch
  ) {
    if (acceptanceStartupEvents.length < 64) acceptanceStartupEvents.push("context-read");
    await Native.sendControl({
      message: JSON.stringify({
        type: "client.delivery.read",
        request: geminiDeliveryReadRequest(session, androidDeviceId, acknowledgedDeliveryCursor),
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function requestLateOutcome(): Promise<boolean> {
  if (!identity) throw new Error("Control session is not ready");
  const requestId = crypto.randomUUID();
  const response = new Promise<boolean>((resolve, reject) => {
    pendingLateOutcomeRequests.set(requestId, { resolve, reject });
  });
  await sendDeliveryControl({
    type: "client.late_outcome.retrieve",
    request: { ...deliveryFence(identity), requestId },
  }).catch((error) => {
    pendingLateOutcomeRequests.delete(requestId);
    throw error;
  });
  return response;
}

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
      spokenOracle(): typeof acceptanceOpenAiOracle;
      mediaStats(): Promise<{
        connectionState: RTCPeerConnectionState;
        track: { enabled: boolean; muted: boolean; readyState: MediaStreamTrackState };
        transceiver: { direction: RTCRtpTransceiverDirection; currentDirection: string | null };
        packetsSent: number;
        bytesSent: number;
        totalAudioEnergy: number;
        totalSamplesDuration: number;
        maxAmplitude: number;
        androidAudio: Awaited<ReturnType<NativeBridge["getAudioDiagnostics"]>>;
      }>;
      mediaStages(): Array<{
        stage: string;
        trackReadyState: MediaStreamTrackState;
        transceiverDirection?: RTCRtpTransceiverDirection;
        transceiverCurrentDirection?: string | null;
        localAudioDirection?: string;
        remoteAudioDirection?: string;
      }>;
      requestLateOutcome(): Promise<boolean>;
    };
    overseerAndroidStartupAcceptance?: string[];
  }
}

if (import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1")
  window.overseerAndroidStartupAcceptance = acceptanceStartupEvents;

function setResult(message: string) {
  result.textContent = message;
}
function setActivity(value: "idle" | "connecting" | "listening" | "thinking" | "speaking") {
  document.documentElement.dataset.activity = value;
  activity.textContent = value === "idle" ? "Ready" : value[0]!.toUpperCase() + value.slice(1);
  voiceToggle.textContent = running ? "End voice" : connecting ? "Connecting…" : "Start voice";
  const orbActivity: VoiceOrbActivity = value === "connecting" ? "thinking" : value;
  voiceOrb.setState({
    phase: running && value === "connecting" ? "starting" : "active",
    activity: orbActivity,
  });
  const states = window.overseerAndroidAcceptance?.states;
  if (states && states.at(-1) !== value && states.length < 64) states.push(value);
}
function entry(label: string, text: string, tone = "") {
  const item = document.createElement("article");
  item.className = `message ${tone}`;
  const title = document.createElement("strong");
  title.textContent = label;
  const body = document.createElement("p");
  body.textContent = text;
  item.append(title, body);
  conversation.append(item);
  item.scrollIntoView({ block: "nearest" });
}

function setChatDrawer(open: boolean, focus = false) {
  chatDrawer.dataset.open = String(open);
  chatDrawerToggle.setAttribute("aria-expanded", String(open));
  chatDrawerContent.setAttribute("aria-hidden", String(!open));
  if (open && focus) requestAnimationFrame(() => taskInput.focus());
}

function retryableDeletion(item: SessionCatalogItem | undefined) {
  const deletion = item?.deletion;
  return deletion?.state === "failed" || deletion?.state === "indeterminate" ? deletion : undefined;
}

function sessionLifecycleLabel(item: SessionCatalogItem): string {
  if (item.deletion?.state === "failed") return "Deletion failed — retry available";
  if (item.deletion?.state === "indeterminate") return "Deletion uncertain — retry required";
  if (item.deletion) return "Deletion in progress";
  if (item.hasOutstandingWork) return "Work in progress — lifecycle changes blocked";
  return item.contextStartSequence > 0
    ? `Generation ${item.threadGeneration} · earlier history retained`
    : `Generation ${item.threadGeneration}`;
}

function renderCatalog() {
  sessionsRoot.replaceChildren();
  for (const item of catalog.sessions) {
    const row = document.createElement("article");
    row.className = "session-item";
    row.dataset.sessionId = item.sessionId;
    row.dataset.selected = String(item.sessionId === selectedSessionId);
    const resume = document.createElement("button");
    resume.type = "button";
    resume.className = "session-row";
    const date = new Date(item.updatedAt);
    const title = document.createElement("strong");
    title.textContent = `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })} · ${date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`;
    const state = document.createElement("span");
    state.textContent = `${item.persona.displayName} r${item.persona.revision} · ${sessionLifecycleLabel(item)}`;
    resume.append(title, state);
    resume.disabled = running || connecting || lifecycleBusy || item.deletion !== undefined;
    resume.addEventListener(
      "click",
      () => void startVoice("resume", item.sessionId, item.provider).catch(showError),
    );
    const actions = document.createElement("div");
    actions.className = "session-actions";
    const checkResults = document.createElement("button");
    checkResults.type = "button";
    checkResults.textContent = "Check results";
    checkResults.disabled = running || connecting || lifecycleBusy || item.deletion !== undefined;
    checkResults.addEventListener("click", () => {
      checkResults.disabled = true;
      sessionLifecycleStatus.textContent = "Checking this session for completed results…";
      void withLifecycleControl(item, () => requestLateOutcome())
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
      running ||
      connecting ||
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
      running ||
      connecting ||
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
  if (!catalog.sessions.length) sessionsRoot.textContent = "No previous voice sessions.";
  if (
    selectedSessionId &&
    !running &&
    !connecting &&
    !lifecycleBusy &&
    !catalog.sessions.some(({ sessionId }) => sessionId === selectedSessionId)
  )
    selectedSessionId = undefined;
  const allRetry = catalog.sessions
    .map((item) => retryableDeletion(item))
    .find((deletion) => deletion?.scope.kind === "all");
  deleteAllSessionsButton.textContent = allRetry ? "Retry delete all" : "Delete all";
  deleteAllSessionsButton.disabled =
    running ||
    connecting ||
    lifecycleBusy ||
    catalog.sessions.length === 0 ||
    catalog.sessions.some((item) => item.hasOutstandingWork) ||
    (catalog.sessions.some((item) => item.deletion !== undefined) && !allRetry);
  revokeButton.disabled = lifecycleBusy;
  $("#new-session").toggleAttribute("disabled", running || connecting || lifecycleBusy);
}

async function refreshCatalog() {
  catalog = sessionCatalogSchema.parse(await Native.getSessions());
  renderCatalog();
}

async function sendCommandNow(
  type: Parameters<typeof createAndroidCommand>[1],
  payload: unknown,
  taskId?: string,
) {
  if (!identity) throw new Error("Control session is not ready");
  const command = createAndroidCommand(identity, type, payload, taskId);
  if (type === "ClientAck") {
    const sent = await Native.sendControl({ message: JSON.stringify(command) });
    if (!sent.sent) throw new Error("Control command was not sent");
    return { sent: true as const, duplicate: false, outcome: undefined };
  }
  const receipt = commandReceipts.wait(command.commandId);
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
  return await receipt;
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
  if (flushingGeminiControl || !identity || identity.provider !== "gemini") return;
  flushingGeminiControl = true;
  try {
    while (geminiControlQueue.length) {
      if (identity?.provider !== "gemini") break;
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
  const operation = controlSerial.then(() => sendCommandNow(type, payload, taskId));
  controlSerial = operation.catch(() => undefined);
  return operation;
}

function clearTask(taskId?: string) {
  if (taskId && activeTaskId !== taskId) return;
  if (voiceNativeState.pending?.fence.taskId === taskId) clearVoiceNative();
  activeTaskId = undefined;
  pendingApproval = undefined;
  pendingQuestion = undefined;
  cancelButton.disabled = true;
  approval.hidden = true;
  question.hidden = true;
}

function renderQuestion(event: Extract<EventEnvelope, { type: "TaskQuestion" }>) {
  setChatDrawer(true);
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

function handleEvent(event: EventEnvelope) {
  if (
    import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1" &&
    acceptanceDurableEvents.length < 128
  )
    acceptanceDurableEvents.push(event.type);
  writeSessionCursor(localStorage, event.sessionId, event.sequence);
  void sendCommand("ClientAck", { throughSequence: event.sequence }).catch(() => undefined);
  switch (event.type) {
    case "UserTurnFinal":
      entry("You", event.payload.text);
      break;
    case "AssistantTurnFinal":
      entry("Overseer", event.payload.text, "assistant");
      break;
    case "TaskAccepted":
      if (event.taskId) openAiTurnOrchestrator?.noteTaskStarted(event.taskId);
      activeTaskId = event.taskId;
      cancelButton.disabled = false;
      entry("Operator", event.payload.title ?? "Working on it", "operator");
      break;
    case "TaskProgress":
      entry("Progress", event.payload.message, "operator");
      break;
    case "TaskQuestion":
      renderQuestion(event);
      break;
    case "TaskApprovalRequired":
      setChatDrawer(true);
      if (event.taskId)
        pendingApproval = {
          approvalId: event.payload.approvalId,
          taskId: event.taskId,
        };
      approvalPrompt.textContent = event.payload.prompt;
      approval.hidden = false;
      break;
    case "TaskCompleted":
      if (event.taskId) openAiTurnOrchestrator?.noteTaskEnded(event.taskId);
      entry("Completed", event.payload.summary ?? "Done", "operator");
      clearTask(event.taskId);
      break;
    case "TaskFailed":
      if (event.taskId) openAiTurnOrchestrator?.noteTaskEnded(event.taskId);
      entry("Failed", event.payload.message, "error");
      clearTask(event.taskId);
      break;
    case "TaskCancelled":
      if (event.taskId) openAiTurnOrchestrator?.noteTaskEnded(event.taskId);
      entry("Cancelled", event.payload.reason ?? "Cancelled", "operator");
      clearTask(event.taskId);
      break;
    case "SessionError":
      entry("Session", event.payload.message, "error");
      break;
  }
}

async function onControlMessage(raw: string) {
  const message = JSON.parse(raw) as Record<string, unknown>;
  if (message.type === "client.late_outcome.empty") {
    const parsed = parseClientDeliveryControlServerMessage(message);
    if (parsed.type !== "client.late_outcome.empty" || !identity) return;
    assertOwningClientDeliveryFence(identity, parsed.result);
    pendingLateOutcomeRequests.get(parsed.result.requestId)?.resolve(false);
    pendingLateOutcomeRequests.delete(parsed.result.requestId);
    return;
  }
  if (
    message.type === "client.delivery" ||
    message.type === "client.delivery.batch" ||
    message.type === "client.delivery.receipt"
  ) {
    const parsed = parseClientDeliveryControlServerMessage(message);
    if (parsed.type === "client.delivery.receipt") {
      const receipt = parsed.receipt;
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
      await handleWorkStatusMessage(parsed);
      return;
    }
    if (parsed.type === "client.late_outcome.empty") return;
    const deliveries =
      parsed.type === "client.delivery" ? [parsed.delivery] : parsed.batch.deliveries;
    for (const delivery of deliveries) {
      if (delivery.payload.kind === "late_outcome") {
        if (!identity) continue;
        const information = delivery.payload.outcome.information;
        assertOwningClientDeliveryFence(identity, delivery);
        if (delivery.cursor <= workStatusReceiptCursor) continue;
        if (delivery.cursor !== workStatusReceiptCursor + 1) {
          await readWorkStatus();
          break;
        }
        const storageKey = `overseer.lateOutcomeDelivery:${delivery.deliveryId}`;
        const previouslySurfaced = localStorage.getItem(storageKey) !== null;
        localStorage.setItem(
          storageKey,
          JSON.stringify({
            sessionId: delivery.voiceSessionId,
            threadGeneration: delivery.threadGeneration,
            contextEpoch: delivery.contextEpoch,
            information: delivery.payload.outcome.information,
          }),
        );
        const newlySurfaced =
          !previouslySurfaced && !renderedLateOutcomeDeliveries.has(delivery.deliveryId);
        if (newlySurfaced) {
          renderedLateOutcomeDeliveries.add(delivery.deliveryId);
          const automatic = delivery.payload.outcome.presentation === "automatic_reentry";
          entry(
            automatic ? "Continuing with completed result" : "Recovered result",
            delivery.payload.outcome.information,
            "operator",
          );
        }
        const requestId = delivery.deliveryId.replace(/^late-outcome-recovery:/, "");
        const shouldSpeak = !spokenLateOutcomeDeliveries.has(delivery.deliveryId);
        try {
          const recovered = await acknowledgeThenPresentRecoveredOpenAiResult(
            delivery.cursor,
            () => acknowledgeWorkStatus(delivery.cursor),
            () => !shouldSpeak || speakRecoveredOpenAiResult(information),
          );
          if (shouldSpeak && recovered.presented)
            spokenLateOutcomeDeliveries.add(delivery.deliveryId);
          workStatusReceiptCursor = recovered.throughCursor;
          acknowledgedDeliveryCursor = Math.max(
            acknowledgedDeliveryCursor,
            recovered.throughCursor,
          );
        } catch (error) {
          const failure =
            error instanceof Error ? error : new Error("Late result acknowledgement failed");
          pendingLateOutcomeRequests.get(requestId)?.reject(failure);
          pendingLateOutcomeRequests.delete(requestId);
          throw error;
        }
        pendingLateOutcomeRequests.get(requestId)?.resolve(true);
        pendingLateOutcomeRequests.delete(requestId);
        continue;
      }
      if (delivery.payload.kind === "voice_update_batch") {
        await handleWorkStatusMessage({ type: "client.delivery", delivery });
        continue;
      }
      if (delivery.payload.kind !== "context_snapshot") break;
      if (acceptanceStartupEvents.length < 64) acceptanceStartupEvents.push("context-delivery");
      if (
        !identity ||
        identity.provider !== "gemini" ||
        !androidDeviceId ||
        delivery.owner !== "android" ||
        delivery.recipientId !== `android:${androidDeviceId}` ||
        delivery.voiceSessionId !== identity.sessionId ||
        delivery.connectionEpoch !== identity.connectionEpoch ||
        delivery.cursor <= acknowledgedDeliveryCursor
      )
        continue;
      try {
        const snapshot = delivery.payload.snapshot;
        if (
          snapshot.voiceSessionId !== delivery.voiceSessionId ||
          snapshot.threadGeneration !== delivery.threadGeneration ||
          snapshot.contextEpoch !== delivery.contextEpoch
        )
          throw new Error("Gemini context snapshot fence is mismatched");
        stagedGeminiSnapshot = {
          delivery,
          history: contextSnapshotToGeminiTurns(snapshot),
        };
        lastGeminiContextDelivery = delivery;
        await Native.sendControl({
          message: JSON.stringify({
            type: "client.delivery.ack",
            ack: {
              voiceSessionId: delivery.voiceSessionId,
              recipientId: delivery.recipientId,
              owner: delivery.owner,
              connectionEpoch: delivery.connectionEpoch,
              expectedThreadGeneration: delivery.threadGeneration,
              expectedContextEpoch: delivery.contextEpoch,
              throughCursor: delivery.cursor,
              receipt: "local_client",
            },
          }),
        });
        acknowledgedDeliveryCursor = delivery.cursor;
        workStatusReceiptCursor = Math.max(workStatusReceiptCursor, delivery.cursor);
        const pendingIdentity = pendingGeminiSessionIdentity;
        if (
          pendingIdentity?.sessionId === delivery.voiceSessionId &&
          pendingIdentity.connectionEpoch === delivery.connectionEpoch
        ) {
          if (acceptanceStartupEvents.length < 64) acceptanceStartupEvents.push("context-ready");
          sessionReadyResolve?.(pendingIdentity);
          sessionReadyResolve = undefined;
          sessionReadyReject = undefined;
          pendingGeminiSessionIdentity = undefined;
        }
      } catch {
        // Invalid or oversized snapshots fail closed and are never exposed to the UI.
      }
    }
    return;
  }
  if (typeof message.type === "string" && message.type === "gemini.tool.result") {
    geminiHost?.acceptControl(message as unknown as GeminiControlServerMessage);
    return;
  }
  if (message.type === "session") {
    if (acceptanceStartupEvents.length < 64) acceptanceStartupEvents.push("session");
    const next = owningClientSessionSchema.parse(message);
    if (next.owner !== "android") throw new Error("Control session owner is invalid");
    acknowledgedDeliveryCursor = 0;
    stagedGeminiSnapshot = undefined;
    lastGeminiContextDelivery = undefined;
    pendingGeminiSessionIdentity = undefined;
    identity = next;
    clearVoiceNative();
    clearWorkStatus();
    void readWorkStatus().catch(showError);
    void flushGeminiControl();
    if (next.provider === "gemini") {
      pendingGeminiSessionIdentity = next;
      void readGeminiStartupContext(next).catch((error) => {
        if (
          pendingGeminiSessionIdentity?.sessionId === next.sessionId &&
          pendingGeminiSessionIdentity.connectionEpoch === next.connectionEpoch
        )
          sessionReadyReject?.(error instanceof Error ? error : new Error("Context read failed"));
      });
      return;
    }
    sessionReadyResolve?.(next);
    sessionReadyResolve = undefined;
    sessionReadyReject = undefined;
    return;
  }
  if (message.type === "voice.draft") {
    receiveVoiceNativeDraft(message.draft);
    return;
  }
  if (message.type === "event") handleEvent(parseEventEnvelope(message.event));
  else if (message.type === "command" && typeof message.commandId === "string") {
    commandReceipts.accept(message.commandId, message.duplicate === true, message.outcome);
  } else if (message.type === "error") {
    const recoveryError = message.error as { message?: unknown } | undefined;
    const failure = new Error(
      typeof recoveryError?.message === "string" ? recoveryError.message : "Control request failed",
    );
    rejectPendingLateOutcomeRequests(failure.message);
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
      entry("Control", errorMessage, "error");
  }
}

function waitForSession(): Promise<OwningClientSession> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error) => {
      clearTimeout(timeout);
      if (sessionReadyReject === fail) {
        sessionReadyResolve = undefined;
        sessionReadyReject = undefined;
      }
      reject(error);
    };
    const timeout = window.setTimeout(() => fail(new Error("Control session timed out")), 8_000);
    sessionReadyResolve = (value) => {
      clearTimeout(timeout);
      resolve(value);
    };
    sessionReadyReject = fail;
  });
}

function updateMeter() {
  if (analyser) {
    const values = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteFrequencyData(values);
    const peak = Math.max(...values) / 255;
    document.documentElement.style.setProperty("--audio-level", String(peak));
    if (
      import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1" &&
      activeProvider === "openai"
    )
      acceptanceOpenAiMaxAmplitude = Math.max(acceptanceOpenAiMaxAmplitude, peak);
  }
  analyserFrame = requestAnimationFrame(updateMeter);
}

const audioDirection = (description?: RTCSessionDescription | null) =>
  description?.sdp.match(/m=audio[^]*?\r?\na=(sendrecv|sendonly|recvonly|inactive)\r?\n/)?.[1];

async function startMedia(
  current: AndroidControlIdentity & Pick<OwningClientSession, "livePersona">,
  startupGeneration: number,
) {
  if (current.provider === "gemini") return startGeminiMedia(current, startupGeneration);
  let nextMicrophone: MediaStream | undefined;
  let nextAudioContext: AudioContext | undefined;
  let nextAnalyser: AnalyserNode | undefined;
  let nextPeer: RTCPeerConnection | undefined;
  let nextRealtime: RTCDataChannel | undefined;
  let nextRemoteAudio: HTMLAudioElement | undefined;
  let nextTurnOrchestrator: OpenAiTurnOrchestrator | undefined;
  const acceptanceSendOnly =
    import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_OPENAI_SENDONLY === "1";
  const acceptanceMediaStages: Array<{
    stage: string;
    trackReadyState: MediaStreamTrackState;
    transceiverDirection?: RTCRtpTransceiverDirection;
    transceiverCurrentDirection?: string | null;
    localAudioDirection?: string;
    remoteAudioDirection?: string;
  }> = [];
  const recordAcceptanceMediaStage = (stage: string) => {
    if (import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO !== "1" || !nextMicrophone) return;
    const transceiver = nextPeer
      ?.getTransceivers()
      .find((candidate) => candidate.sender.track?.kind === "audio");
    acceptanceMediaStages.push({
      stage,
      trackReadyState: nextMicrophone.getAudioTracks()[0]?.readyState ?? "ended",
      transceiverDirection: transceiver?.direction,
      transceiverCurrentDirection: transceiver?.currentDirection,
      localAudioDirection: audioDirection(nextPeer?.localDescription),
      remoteAudioDirection: audioDirection(nextPeer?.remoteDescription),
    });
  };
  const cleanup = async () => {
    if (openAiTurnOrchestrator === nextTurnOrchestrator) openAiTurnOrchestrator = undefined;
    nextTurnOrchestrator?.close();
    nextTurnOrchestrator = undefined;
    nextRealtime?.close();
    nextRealtime = undefined;
    nextPeer?.close();
    nextPeer = undefined;
    nextMicrophone?.getTracks().forEach((track) => track.stop());
    nextMicrophone = undefined;
    nextRemoteAudio?.pause();
    if (nextRemoteAudio) nextRemoteAudio.srcObject = null;
    nextRemoteAudio = undefined;
    const context = nextAudioContext;
    nextAudioContext = undefined;
    nextAnalyser = undefined;
    await context?.close().catch(() => undefined);
  };
  pendingMedia.install(cleanup);
  try {
    if (import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1") {
      acceptanceProviderEvents.length = 0;
      acceptanceDurableEvents.length = 0;
      acceptanceOpenAiOracle.acknowledgementAudioNonEmpty = false;
      acceptanceOpenAiOracle.acknowledgementPlaybackCompleted = false;
      acceptanceOpenAiOracle.executionRequestedAfterPlayback = false;
      acceptanceOpenAiOracle.acknowledgementCount = 0;
      acceptanceOpenAiOracle.internalArchitectureLeaked = false;
      acceptanceOpenAiOracle.terminalResultSpoken = false;
      acceptanceOpenAiMaxAmplitude = 0;
    }
    nextMicrophone = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    voiceStartup.assertCurrent(startupGeneration);
    recordAcceptanceMediaStage("get-user-media");
    nextAudioContext = new AudioContext();
    await nextAudioContext.resume();
    voiceStartup.assertCurrent(startupGeneration);
    nextAnalyser = nextAudioContext.createAnalyser();
    nextAnalyser.fftSize = 512;
    nextAudioContext.createMediaStreamSource(nextMicrophone).connect(nextAnalyser);
    nextPeer = new RTCPeerConnection();
    nextRealtime = nextPeer.createDataChannel("oai-events");
    nextTurnOrchestrator = new OpenAiTurnOrchestrator({
      voiceSessionId: current.sessionId,
      connectionEpoch: current.connectionEpoch,
      send: (event) => {
        if (nextRealtime?.readyState !== "open") return false;
        nextRealtime.send(JSON.stringify(event));
        return true;
      },
      activeTask: () => activeTaskId !== undefined,
      onTransition: (transition) => {
        if (import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO !== "1") return;
        if (transition === "acknowledgement_audio_nonempty") {
          acceptanceOpenAiOracle.acknowledgementAudioNonEmpty = true;
          acceptanceOpenAiOracle.acknowledgementCount += 1;
        } else if (transition === "acknowledgement_playback_completed") {
          acceptanceOpenAiOracle.acknowledgementPlaybackCompleted = true;
        } else if (transition === "execution_response_requested") {
          acceptanceOpenAiOracle.executionRequestedAfterPlayback =
            acceptanceOpenAiOracle.acknowledgementPlaybackCompleted;
        }
      },
    });
    openAiTurnOrchestrator = nextTurnOrchestrator;
    recordAcceptanceMediaStage("peer-created");
    nextRealtime.addEventListener("open", () => {
      connection.textContent = "Connected";
      setActivity("listening");
    });
    nextRealtime.addEventListener("message", (event) => {
      try {
        const value = JSON.parse(String(event.data)) as {
          type?: string;
          transcript?: unknown;
          response?: unknown;
        };
        if (
          import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1" &&
          typeof value.type === "string" &&
          acceptanceProviderEvents.length < 256
        )
          acceptanceProviderEvents.push(value.type);
        if (
          import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1" &&
          value.type === "response.output_audio_transcript.done" &&
          typeof value.transcript === "string"
        ) {
          const normalized = value.transcript.toLowerCase();
          if (/\b(?:backend|operator|handoff)\b/.test(normalized))
            acceptanceOpenAiOracle.internalArchitectureLeaked = true;
          if (openAiTerminalResultWasSpoken(value.transcript))
            acceptanceOpenAiOracle.terminalResultSpoken = true;
        }
        if (value.type === "input_audio_buffer.speech_started") setActivity("listening");
        else if (value.type === "input_audio_buffer.speech_stopped") {
          heardUtterances += 1;
          connection.textContent = `Connected · ${heardUtterances} heard`;
        } else if (value.type === "response.created") {
          setActivity("thinking");
          const response = value.response as { id?: unknown } | undefined;
          voiceNativePlaybackResponseId =
            typeof response?.id === "string" ? response.id : undefined;
        } else if (value.type?.includes("audio.delta")) setActivity("speaking");
        else if (value.type === "response.done") setActivity("listening");
        if (value.type === "input_audio_buffer.speech_started") {
          voiceNativeSpeechEpoch += 1;
          voiceNativeState = markVoiceNativeSpeechEpoch(voiceNativeState, voiceNativeSpeechEpoch);
        }
        nextTurnOrchestrator?.handle(value);
        if (value.type === "input_audio_buffer.speech_started")
          nextTurnOrchestrator?.noteSpeechStarted();
        if (value.type === "input_audio_buffer.speech_stopped")
          nextTurnOrchestrator?.noteSpeechStopped();
        if (
          value.type === "conversation.item.input_audio_transcription.completed" &&
          typeof value.transcript === "string"
        )
          handleVoiceNativeInput(value.transcript);
        const doneResponse = value.response as { id?: unknown; status?: unknown } | undefined;
        if (
          value.type === "response.done" &&
          voiceNativeAwaitingCancel &&
          (doneResponse?.status === "cancelled" || doneResponse?.status === "failed")
        ) {
          voiceNativeAwaitingCancel = false;
          if (voiceNativeCancelTimer) clearTimeout(voiceNativeCancelTimer);
          const text = voiceNativePendingPlaybackText;
          voiceNativePendingPlaybackText = undefined;
          if (text) startVoiceNativeOpenAiPlayback(text);
          return;
        }
        if (
          value.type === "response.done" &&
          voiceNativePlaybackActive &&
          typeof doneResponse?.id === "string" &&
          doneResponse.id === voiceNativePlaybackResponseId &&
          doneResponse.status === "completed"
        ) {
          voiceNativePlaybackActive = false;
          voiceNativeState = markVoiceNativePlaybackEnded(
            voiceNativeState,
            ++voiceNativeSpeechEpoch,
          );
          renderVoiceNativeDraft();
        }
        if (value.type === "error") {
          voiceNativePlaybackActive = false;
          voiceNativePlaybackResponseId = undefined;
          voiceNativeState = clearVoiceNativeState();
          renderVoiceNativeDraft();
        }
      } catch {
        /* provider diagnostics stay outside the UI */
      }
    });
    for (const track of nextMicrophone.getTracks()) {
      if (acceptanceSendOnly)
        nextPeer.addTransceiver(track, { direction: "sendonly", streams: [nextMicrophone] });
      else nextPeer.addTrack(track, nextMicrophone);
    }
    recordAcceptanceMediaStage("track-attached");
    nextPeer.addEventListener("track", (event) => {
      if (acceptanceSendOnly) return;
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      nextRemoteAudio?.pause();
      nextRemoteAudio = document.createElement("audio");
      nextRemoteAudio.autoplay = true;
      nextRemoteAudio.srcObject = stream;
      void nextRemoteAudio.play().catch(showError);
    });
    await nextPeer.setLocalDescription(await nextPeer.createOffer());
    recordAcceptanceMediaStage("local-description");
    voiceStartup.assertCurrent(startupGeneration);
    const answer = await Native.createOpenAiCall({
      sessionId: current.sessionId,
      connectionEpoch: current.connectionEpoch,
      sdp: nextPeer.localDescription?.sdp ?? "",
    });
    voiceStartup.assertCurrent(startupGeneration);
    await nextPeer.setRemoteDescription({
      type: "answer",
      sdp: answer.answerSdp,
    });
    recordAcceptanceMediaStage("remote-description");
    voiceStartup.assertCurrent(startupGeneration);
    pendingMedia.clear(cleanup);
    microphone = nextMicrophone;
    audioContext = nextAudioContext;
    analyser = nextAnalyser;
    peer = nextPeer;
    realtime = nextRealtime;
    remoteAudio = nextRemoteAudio;
    if (import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1") {
      delete window.overseerAndroidAcceptanceTeardown;
      window.overseerAndroidOpenAiAcceptance = {
        providerEvents: acceptanceProviderEvents,
        durableEvents: acceptanceDurableEvents,
        spokenOracle: () => ({ ...acceptanceOpenAiOracle }),
        mediaStages: () => acceptanceMediaStages.map((stage) => Object.assign({}, stage)),
        async mediaStats() {
          const audioTrack = nextMicrophone?.getAudioTracks()[0];
          const transceiver = nextPeer
            ?.getTransceivers()
            .find((candidate) => candidate.sender.track?.kind === "audio");
          if (!nextPeer || !audioTrack || !transceiver)
            throw new Error("OpenAI acceptance media is unavailable");
          let packetsSent = 0;
          let bytesSent = 0;
          let totalAudioEnergy = 0;
          let totalSamplesDuration = 0;
          (await nextPeer.getStats()).forEach((raw) => {
            const value = raw as Record<string, unknown>;
            if (
              value.type === "outbound-rtp" &&
              (value.kind === "audio" || value.mediaType === "audio")
            ) {
              packetsSent += typeof value.packetsSent === "number" ? value.packetsSent : 0;
              bytesSent += typeof value.bytesSent === "number" ? value.bytesSent : 0;
            }
            if (value.type === "media-source" && value.kind === "audio") {
              totalAudioEnergy +=
                typeof value.totalAudioEnergy === "number" ? value.totalAudioEnergy : 0;
              totalSamplesDuration +=
                typeof value.totalSamplesDuration === "number" ? value.totalSamplesDuration : 0;
            }
          });
          return {
            connectionState: nextPeer.connectionState,
            track: {
              enabled: audioTrack.enabled,
              muted: audioTrack.muted,
              readyState: audioTrack.readyState,
            },
            transceiver: {
              direction: transceiver.direction,
              currentDirection: transceiver.currentDirection,
            },
            packetsSent,
            bytesSent,
            totalAudioEnergy,
            totalSamplesDuration,
            maxAmplitude: acceptanceOpenAiMaxAmplitude,
            androidAudio: await Native.getAudioDiagnostics(),
          };
        },
        requestLateOutcome,
      };
    }
    analyserFrame = requestAnimationFrame(updateMeter);
  } catch (error) {
    pendingMedia.clear(cleanup);
    await cleanup();
    throw error;
  }
}

async function startGeminiMedia(
  current: AndroidControlIdentity & Pick<OwningClientSession, "livePersona">,
  startupGeneration: number,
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
  const cleanup = async () => {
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
    nextStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    voiceStartup.assertCurrent(startupGeneration);
    nextContext = new AudioContext();
    await nextContext.resume();
    voiceStartup.assertCurrent(startupGeneration);
    const input = nextContext.createMediaStreamSource(nextStream);
    nextMeter = nextContext.createAnalyser();
    nextMeter.fftSize = 512;
    input.connect(nextMeter);
    nextProcessor = nextContext.createScriptProcessor(4096, 1, 1);
    const silent = nextContext.createGain();
    silent.gain.value = 0;
    input.connect(nextProcessor);
    nextProcessor.connect(silent).connect(nextContext.destination);
    const authorization = await Native.createGeminiEphemeralToken(current);
    voiceStartup.assertCurrent(startupGeneration);
    acceptanceProviderEvents.length = 0;
    acceptanceDurableEvents.length = 0;
    nextHost = new AndroidGeminiHost({
      token: authorization.token,
      model: authorization.model,
      logicalCallId: crypto.randomUUID(),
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
        if (event.type === "ready") {
          connection.textContent = "Connected";
          setActivity("listening");
        } else if (event.type === "reconnecting") {
          connection.textContent = "Reconnecting";
          setActivity("connecting");
        } else if (event.type === "interrupted") {
          voiceNativePlaybackActive = false;
          voiceNativePlaybackTurn = undefined;
          voiceNativeState = clearVoiceNativeState();
          renderVoiceNativeDraft();
          stopGeminiPlayback();
          setActivity("listening");
        } else if (event.type === "closed") {
          void stopVoice(false)
            .then(() => showError(new Error(event.reason)))
            .catch(showError);
        } else if (event.type === "audio") playGeminiAudio(event.data, nextContext!);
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
    voiceStartup.assertCurrent(startupGeneration);
    pendingMedia.clear(cleanup);
    microphone = nextStream;
    audioContext = nextContext;
    analyser = nextMeter;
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
                id: identity!.persona.id,
                revision: identity!.persona.revision,
                displayName: identity!.persona.displayName,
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
            nextStream?.getAudioTracks().some((track) => track.readyState === "live") ?? false,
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
    analyserFrame = requestAnimationFrame(updateMeter);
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

function playGeminiAudio(data: string, context: AudioContext) {
  const samples = decodePcm16(data);
  const buffer = context.createBuffer(1, samples.length, 24_000);
  buffer.copyToChannel(new Float32Array(samples), 0);
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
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

async function startVoice(
  mode: "start" | "resume",
  requestedSessionId?: string,
  resumeProvider?: Provider,
) {
  if (running || connecting) return;
  connecting = true;
  renderCatalog();
  const startupGeneration = voiceStartup.begin();
  setResult("");
  setActivity("connecting");
  connection.textContent = "Connecting";
  conversation.replaceChildren();
  const sessionId = mode === "start" ? crypto.randomUUID() : requestedSessionId;
  if (!sessionId) throw new Error("Select a session to resume");
  selectedSessionId = sessionId;
  if (mode === "start") {
    acknowledgedDeliveryCursor = 0;
    stagedGeminiSnapshot = undefined;
  }
  activeProvider =
    mode === "start" ? (newProvider.value as Provider) : (resumeProvider ?? "openai");
  if (activeProvider !== "openai" && activeProvider !== "gemini")
    throw new Error("Invalid provider");
  providerChoice.hidden = true;
  heardUtterances = 0;
  try {
    const ready = waitForSession();
    await Native.connectControl({
      mode,
      sessionId,
      // An explicit library resume rebuilds the visible timeline from durable history.
      // Only an in-call transport reconnect uses the incremental cursor below.
      afterSequence: 0,
      provider: activeProvider,
    });
    voiceStartup.assertCurrent(startupGeneration);
    const current = await ready;
    voiceStartup.assertCurrent(startupGeneration);
    await startMedia(current, startupGeneration);
    voiceStartup.assertCurrent(startupGeneration);
    running = true;
    voiceToggle.disabled = false;
    interruptButton.disabled = false;
    taskInput.disabled = false;
    await refreshCatalog();
  } catch (error) {
    // A failed or ambiguous call POST may still have established daemon/provider state.
    // Fence it through the current session identity before presenting the failure.
    await stopVoice(true).catch(() => undefined);
    throw error;
  } finally {
    connecting = false;
    renderCatalog();
  }
}

async function stopVoice(signal = true, nativeBackgroundFence = false) {
  voiceStartup.invalidate();
  stagedGeminiSnapshot = undefined;
  lastGeminiContextDelivery = undefined;
  pendingGeminiSessionIdentity = undefined;
  acknowledgedDeliveryCursor = 0;
  await pendingMedia.cancel();
  const ending = identity;
  let endError: unknown;
  const endingMicrophone = microphone;
  const endingAudioContext = audioContext;
  const endingPeer = peer;
  const endingRealtime = realtime;
  const acceptanceEnabled = import.meta.env.VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO === "1";
  let controlQueueDrained = activeProvider !== "gemini";
  running = false;
  if (analyserFrame !== undefined) cancelAnimationFrame(analyserFrame);
  analyserFrame = undefined;
  realtime?.close();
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
      } else endError = error;
    }
  }
  stopGeminiPlayback();
  peer?.close();
  microphone?.getTracks().forEach((track) => track.stop());
  remoteAudio?.pause();
  if (remoteAudio) remoteAudio.srcObject = null;
  await audioContext?.close().catch(() => undefined);
  realtime = undefined;
  peer = undefined;
  microphone = undefined;
  remoteAudio = undefined;
  audioContext = undefined;
  analyser = undefined;
  geminiProcessor = undefined;
  acceptanceFixtureSpeaking = false;
  acceptanceInjecting = false;
  delete window.overseerAndroidAcceptance;
  delete window.overseerAndroidOpenAiAcceptance;
  if (signal && ending?.provider === "openai")
    await Native.endOpenAiCall(ending).catch((error) => {
      endError = error;
    });
  let controlDisconnected = false;
  try {
    const disconnected = await Native.disconnectControl();
    controlDisconnected = disconnected.closed;
  } catch (error) {
    endError ??= error;
  }
  if (acceptanceEnabled)
    window.overseerAndroidAcceptanceTeardown = {
      hookRemoved: window.overseerAndroidAcceptance === undefined,
      timerStopped: acceptanceCaptureTimer === undefined,
      trackEnded:
        !endingMicrophone ||
        endingMicrophone.getTracks().every((track) => track.readyState === "ended"),
      contextClosed: !endingAudioContext || endingAudioContext.state === "closed",
      providerClosed: acceptanceProviderEvents.some((event) => event === "closed:1000"),
      openAiProviderClosed:
        ending?.provider !== "openai" ||
        (endingPeer?.connectionState === "closed" && endingRealtime?.readyState === "closed"),
      controlQueueDrained,
      controlDisconnected,
    };
  identity = undefined;
  geminiControlQueue.length = 0;
  clearTask();
  voiceToggle.disabled = false;
  interruptButton.disabled = true;
  providerChoice.hidden = false;
  taskInput.disabled = true;
  connection.textContent = "Offline";
  setActivity("idle");
  renderCatalog();
  await refreshCatalog().catch(() => undefined);
  if (endError) throw endError;
}

type HistoryScope = { kind: "session"; sessionId: string } | { kind: "all" };

function lifecycleErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function showLifecycleError(error: unknown) {
  const message = lifecycleErrorMessage(error);
  sessionLifecycleStatus.textContent = message;
  showError(error);
  void refreshCatalog().catch(() => undefined);
}

async function withLifecycleControl<T>(item: SessionCatalogItem, operation: () => Promise<T>) {
  if (running || connecting || lifecycleBusy)
    throw new Error("End voice before changing session history");
  if (item.hasOutstandingWork)
    throw new Error("Finish or cancel outstanding work before Reset or deletion");
  lifecycleBusy = true;
  selectedSessionId = item.sessionId;
  activeProvider = item.provider;
  connection.textContent = "Connecting";
  renderCatalog();
  try {
    const ready = waitForSession();
    await Native.connectControl({
      mode: "resume",
      sessionId: item.sessionId,
      afterSequence: 0,
      provider: item.provider,
    });
    await ready;
    return await operation();
  } finally {
    await Native.disconnectControl().catch(() => ({ closed: false }));
    identity = undefined;
    stagedGeminiSnapshot = undefined;
    lastGeminiContextDelivery = undefined;
    pendingGeminiSessionIdentity = undefined;
    acknowledgedDeliveryCursor = 0;
    activeProvider = "openai";
    lifecycleBusy = false;
    connection.textContent = "Offline";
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
          previousOpenCodeSessionId?: unknown;
          openCodeSessionId?: unknown;
        };
      }
    | undefined;
  const reset = outcome?.reset;
  if (
    outcome?.status !== "succeeded" ||
    reset?.previousThreadGeneration !== selected.threadGeneration ||
    reset.threadGeneration !== selected.threadGeneration + 1 ||
    reset.previousContextEpoch !== selected.contextEpoch ||
    reset.contextEpoch !== selected.contextEpoch + 1 ||
    typeof reset.previousOpenCodeSessionId !== "string" ||
    typeof reset.openCodeSessionId !== "string" ||
    reset.previousOpenCodeSessionId === reset.openCodeSessionId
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
  const current = catalog.sessions.find(({ sessionId }) => sessionId === item.sessionId);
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
    acknowledgedDeliveryCursor = 0;
  }
  clearWorkStatus();
  conversation.replaceChildren();
  sessionLifecycleStatus.textContent = `Generation ${current.threadGeneration} is ready with a verified empty operator thread.`;
}

function finishLocalDeletion(scope: HistoryScope) {
  if (scope.kind === "all") {
    for (const item of catalog.sessions) clearSessionCursor(localStorage, item.sessionId);
    selectedSessionId = undefined;
  } else {
    clearSessionCursor(localStorage, scope.sessionId);
    if (selectedSessionId === scope.sessionId) selectedSessionId = undefined;
  }
  clearWorkStatus();
  conversation.replaceChildren();
  clearTask();
}

async function verifyLocalDeletion(scope: HistoryScope) {
  await refreshCatalog();
  const remaining =
    scope.kind === "all"
      ? catalog.sessions.length > 0
      : catalog.sessions.some(({ sessionId }) => sessionId === scope.sessionId);
  if (remaining) throw new Error("Deletion finalized but local session removal did not complete");
  sessionLifecycleStatus.textContent =
    scope.kind === "all"
      ? "All history owned by this phone was deleted and finalized."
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
  if (running || connecting || lifecycleBusy)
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
  const retry = catalog.sessions
    .map((item) => retryableDeletion(item))
    .find(
      (deletion) =>
        deletion?.scope.kind === scope.kind &&
        (scope.kind === "all" ||
          (deletion?.scope.kind === "session" && deletion.scope.sessionId === scope.sessionId)),
    );
  if (retry) {
    await retryDeletion(retry);
    return;
  }
  const affected =
    scope.kind === "all"
      ? catalog.sessions
      : catalog.sessions.filter(({ sessionId }) => sessionId === scope.sessionId);
  if (!affected.length) throw new Error("Select a saved session first");
  if (affected.some((item) => item.hasOutstandingWork))
    throw new Error("Finish or cancel outstanding work before Reset or deletion");
  const preview = deletionPreviewResponseSchema.parse(
    await Native.previewHistoryDeletion({ scope }),
  );
  if (
    !confirm(
      `${scope.kind === "all" ? "Delete all history owned by this phone" : "Delete this session"}? This permanently deletes ${preview.sessionCount} Overseer session${preview.sessionCount === 1 ? "" : "s"} and ${preview.targetCount} bound operator generation${preview.targetCount === 1 ? "" : "s"}. It cannot be undone.`,
    )
  )
    return;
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
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code: unknown }).code)
      : undefined;
  const message = error instanceof Error ? error.message : String(error);
  setResult(code ? `${message} (${code})` : message);
}

async function loadSettings() {
  const capabilities = settingsCapabilitiesSchema.parse(await Native.getSettingsCapabilities());
  let defaults = defaultSettingsRecordSchema.parse(await Native.getDefaultSettings());
  const root = $("#settings");
  const render = () => {
    root.replaceChildren();
    const form = document.createElement("form");
    form.className = "settings-form";
    const model = document.createElement("select");
    const persona = document.createElement("select");
    capabilities.personas.forEach((item) =>
      persona.add(
        new Option(
          `${item.displayName} · r${item.revision}`,
          item.id,
          item.id === defaults.settings.persona_id,
          item.id === defaults.settings.persona_id,
        ),
      ),
    );
    capabilities.realtime.models
      .filter((item) => item.selectable)
      .forEach((item) =>
        model.add(
          new Option(
            item.id,
            item.id,
            item.id === defaults.settings.realtime.model,
            item.id === defaults.settings.realtime.model,
          ),
        ),
      );
    const effort = document.createElement("select");
    capabilities.operator.thinking_effort.forEach((item) =>
      effort.add(
        new Option(
          item,
          item,
          item === defaults.settings.operator.thinking_effort,
          item === defaults.settings.operator.thinking_effort,
        ),
      ),
    );
    form.append(
      labelled("Persona", persona),
      labelled("Realtime model", model),
      labelled("Operator effort", effort),
    );
    const save = document.createElement("button");
    save.type = "submit";
    save.textContent = "Save defaults";
    form.append(save);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      defaults = defaultSettingsRecordSchema.parse(
        await Native.patchDefaultSettings({
          expectedRevision: defaults.revision,
          settings: {
            ...defaults.settings,
            persona_id: persona.value,
            realtime: {
              ...defaults.settings.realtime,
              model: model.value as VoiceSettings["realtime"]["model"],
            },
            operator: {
              thinking_effort: effort.value as VoiceSettings["operator"]["thinking_effort"],
            },
          },
        }),
      );
      setResult("Defaults saved");
      render();
    });
    root.append(form);
  };
  render();
}
function labelled(text: string, control: HTMLElement) {
  const label = document.createElement("label");
  const span = document.createElement("span");
  span.textContent = text;
  label.append(span, control);
  return label;
}

async function showApp() {
  const status = await Native.status();
  androidDeviceId = status.deviceId;
  enrollment.hidden = status.enrolled;
  voice.hidden = !status.enrolled;
  sessionsPanel.hidden = !status.enrolled;
  conversationPanel.hidden = !status.enrolled;
  settingsPanel.hidden = !status.enrolled;
  if (!status.enrolled) return;
  await Promise.all([refreshCatalog(), loadSettings()]);
}

$("#scan").addEventListener(
  "click",
  () => void Native.scanEnrollment().then(showApp).catch(showError),
);
$("#new-session").addEventListener("click", () => void startVoice("start").catch(showError));
deleteAllSessionsButton.addEventListener(
  "click",
  () => void deleteHistory({ kind: "all" }).catch(showLifecycleError),
);
voiceToggle.addEventListener("click", () => {
  if (connecting) return;
  voiceToggle.disabled = true;
  void (running ? stopVoice() : startVoice("start")).catch(showError).finally(() => {
    voiceToggle.disabled = false;
    setActivity(running ? "listening" : "idle");
  });
});
let drawerDrag:
  | { pointerId: number; startY: number; startOffset: number; closedOffset: number; moved: boolean }
  | undefined;
chatDrawerToggle.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  const closedOffset = chatDrawer.getBoundingClientRect().height - chatDrawerToggle.offsetHeight;
  drawerDrag = {
    pointerId: event.pointerId,
    startY: event.clientY,
    startOffset: chatDrawer.dataset.open === "true" ? 0 : closedOffset,
    closedOffset,
    moved: false,
  };
  chatDrawerToggle.setPointerCapture(event.pointerId);
  chatDrawer.style.transition = "none";
});
chatDrawerToggle.addEventListener("pointermove", (event) => {
  if (!drawerDrag || drawerDrag.pointerId !== event.pointerId) return;
  const delta = event.clientY - drawerDrag.startY;
  if (Math.abs(delta) > 5) drawerDrag.moved = true;
  const offset = Math.max(0, Math.min(drawerDrag.closedOffset, drawerDrag.startOffset + delta));
  chatDrawer.style.transform = `translateY(${offset}px)`;
});
function finishDrawerDrag(event: PointerEvent) {
  if (!drawerDrag || drawerDrag.pointerId !== event.pointerId) return;
  const drag = drawerDrag;
  drawerDrag = undefined;
  chatDrawer.style.removeProperty("transition");
  chatDrawer.style.removeProperty("transform");
  if (!drag.moved) {
    const opening = chatDrawer.dataset.open !== "true";
    setChatDrawer(opening, opening);
    return;
  }
  const offset = Math.max(
    0,
    Math.min(drag.closedOffset, drag.startOffset + event.clientY - drag.startY),
  );
  setChatDrawer(offset < drag.closedOffset / 2);
}
chatDrawerToggle.addEventListener("pointerup", finishDrawerDrag);
chatDrawerToggle.addEventListener("pointercancel", finishDrawerDrag);
chatDrawerToggle.addEventListener("click", (event) => {
  if (event.detail !== 0) return;
  const opening = chatDrawer.dataset.open !== "true";
  setChatDrawer(opening, opening);
});
interruptButton.addEventListener("click", () => {
  if (activeProvider === "gemini") geminiHost?.interrupt();
  else if (realtime?.readyState === "open")
    realtime.send(JSON.stringify({ type: "response.cancel" }));
});
cancelButton.addEventListener("click", () => {
  if (activeTaskId)
    void sendCommand("TaskCancel", { reason: "Cancelled from Android" }, activeTaskId).catch(
      showError,
    );
});
taskForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const instruction = taskInput.value.trim();
  if (!instruction || activeTaskId) return;
  const taskId = crypto.randomUUID();
  activeTaskId = taskId;
  cancelButton.disabled = false;
  taskInput.value = "";
  void sendCommand("TaskSteer", { instruction }, taskId).catch((error) => {
    clearTask(taskId);
    showError(error);
  });
});
$("#approve").addEventListener("click", () => {
  if (pendingApproval)
    void sendCommand(
      "ApprovalRespond",
      { approvalId: pendingApproval.approvalId, decision: "approve" },
      pendingApproval.taskId,
    )
      .then(() => {
        approval.hidden = true;
      })
      .catch(showError);
});
$("#deny").addEventListener("click", () => {
  if (pendingApproval)
    void sendCommand(
      "ApprovalRespond",
      { approvalId: pendingApproval.approvalId, decision: "deny" },
      pendingApproval.taskId,
    )
      .then(() => {
        approval.hidden = true;
      })
      .catch(showError);
});
questionForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!pendingQuestion?.taskId) return;
  const data = new FormData(questionForm);
  const answers = pendingQuestion.payload.questions.map((_, index) => {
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
    { questionId: pendingQuestion.payload.questionId, answers },
    pendingQuestion.taskId,
  )
    .then(() => {
      question.hidden = true;
    })
    .catch(showError);
});
revokeButton.addEventListener("click", () => {
  if (lifecycleBusy) {
    showLifecycleError(new Error("Wait for the current lifecycle operation before revoking"));
    return;
  }
  if (!confirm("Revoke this phone? A new one-time QR will be required.")) return;
  void stopVoice()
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
  if (event.state === "connected") connection.textContent = "Control connected";
  else {
    rejectPendingLateOutcomeRequests("Control disconnected before result recovery completed");
    if (connecting) {
      commandReceipts.rejectAll("Control disconnected before command acknowledgement");
      sessionReadyReject?.(new Error("Control disconnected before the session was ready"));
    } else if (running && document.visibilityState === "visible") {
      commandReceipts.rejectAll("Control disconnected before command acknowledgement");
      connection.textContent = "Reconnecting";
      identity = undefined;
      window.setTimeout(() => {
        if (!running || !selectedSessionId) return;
        const ready = waitForSession();
        void Native.connectControl({
          mode: "resume",
          sessionId: selectedSessionId,
          afterSequence: readSessionCursor(localStorage, selectedSessionId),
          provider: activeProvider,
        })
          .then(() => ready)
          .catch(showError);
      }, 500);
    } else commandReceipts.rejectAll("Control disconnected before command acknowledgement");
  }
});
void Native.addListener("foregroundLost", () => void stopVoice(true, true).catch(() => undefined));
document.addEventListener("visibilitychange", () => {
  if (document.hidden && (running || connecting)) void stopVoice(true, true).catch(() => undefined);
});

if (!Capacitor.isNativePlatform()) enrollment.textContent = "Install the Android app to enroll.";
else void showApp().catch(showError);
