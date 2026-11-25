import "@fontsource-variable/inter";
import "./desktop-app.css";
import "./ambient-app.css";
import "@overseer/ui/voice-orb.css";
import type {
  EventEnvelope,
  SessionCatalogStatus,
  SessionCatalogItem,
  VoiceAudioSettings,
  VoiceSettings,
} from "@overseer/protocol";
import {
  createOwningClientDeliveryController,
  defaultSettingsRecordSchema,
  deletionPreviewResponseSchema,
  MAX_ATTACHMENT_FILES,
  owningClientSessionSchema,
  sessionCatalogItemSchema,
  sessionCatalogPageSchema,
  sessionCatalogStatusSchema,
  sessionDeletionStatusSchema,
  sessionSettingsRecordSchema,
  operatorReasoningChoice,
  settingsCapabilitiesSchema,
  withOperatorOption,
  voiceWorkStatusLabel,
  clearVoiceNativeState,
  consumeVoiceNativeConfirmation,
  emptyVoiceNativeState,
  markVoiceNativePlaybackEnded,
  markVoiceNativeSpeechEpoch,
  receiveVoiceNativePending,
  voiceNativeCommand,
  voiceNativeDraftSchema,
} from "@overseer/protocol";
import type { ClientDeliveryControlClientMessage, OwningClientSession } from "@overseer/protocol";
import { ArrowDown, ArrowUp, FileText, LoaderCircle, Plus, X } from "@overseer/ui";
import { enhanceNativeSelects, refreshEnhancedSelect } from "@overseer/ui/select-enhancer";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  activityForRealtimeEvent,
  createDesktopCommand,
  type ControlIdentity,
} from "./desktop-state.ts";
import { VoiceOrb, type VoiceOrbActivity, type VoiceOrbAudioBands } from "@overseer/ui";
import { createLateOutcomeClient } from "./late-outcome-client.ts";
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
import { OpenAiTurnOrchestrator, openAiTerminalPresentationEvent } from "@overseer/provider-openai";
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
const interruptButton = element<HTMLButtonElement>("#interrupt-speech");
const cancelButton = element<HTMLButtonElement>("#cancel-task");
const statusLabel = element<HTMLElement>("#connection-status");
const activityLabel = element<HTMLElement>("#activity-label");
const workStatusLabel = element<HTMLElement>("#work-status");
const timeline = element<HTMLElement>("#timeline");
const taskForm = element<HTMLFormElement>("#task-form");
const taskInput = element<HTMLTextAreaElement>("#task-input");
const sendTaskButton = element<HTMLButtonElement>("#send-task");
const addAttachmentButton = element<HTMLButtonElement>("#add-attachment");
const attachmentList = element<HTMLElement>("#attachment-list");
const jumpLatestButton = element<HTMLButtonElement>("#jump-latest");
const chatDrawer = element<HTMLElement>("#chat-drawer");
const chatDrawerToggle = element<HTMLButtonElement>("#chat-drawer-toggle");
const chatDrawerContent = element<HTMLElement>("#chat-drawer-content");
const settingsPanel = element<HTMLElement>(".settings-panel");
document.body.append(settingsPanel);
const questionForm = element<HTMLFormElement>("#question");
const questionFields = element<HTMLElement>("#question-fields");
const questionSubmit = element<HTMLButtonElement>("#question-submit");
const approval = element<HTMLElement>("#approval");
const approvalPrompt = element<HTMLElement>("#approval-prompt");
const voiceNativeDraft = element<HTMLElement>("#voice-native-draft");
const approveButton = element<HTMLButtonElement>("#approval-approve");
const denyButton = element<HTMLButtonElement>("#approval-deny");
const orb = new VoiceOrb({ size: 248, label: "Overseer voice activity" }).mount(
  element("#orb-host"),
);
orb.setState({ phase: "active", activity: "idle" });
const defaultsForm = element<HTMLFormElement>("#defaults-settings-form");
const sessionSettingsForm = element<HTMLFormElement>("#session-settings-form");
const settingsStatus = element<HTMLElement>("#settings-status");
const personaSelect = element<HTMLSelectElement>("#settings-persona");
const modelSelect = element<HTMLSelectElement>("#settings-model");
const effortSelect = element<HTMLSelectElement>("#settings-effort");
const defaultsNoiseSelect = element<HTMLSelectElement>("#defaults-settings-noise");
const defaultsTurnTypeSelect = element<HTMLSelectElement>("#defaults-settings-turn-type");
const defaultsThresholdField = element<HTMLElement>("#defaults-settings-threshold-field");
const defaultsThresholdInput = element<HTMLInputElement>("#defaults-settings-threshold");
const defaultsEagernessField = element<HTMLElement>("#defaults-settings-eagerness-field");
const defaultsEagernessSelect = element<HTMLSelectElement>("#defaults-settings-eagerness");
const noiseSelect = element<HTMLSelectElement>("#settings-noise");
const turnTypeSelect = element<HTMLSelectElement>("#settings-turn-type");
const thresholdField = element<HTMLElement>("#settings-threshold-field");
const thresholdInput = element<HTMLInputElement>("#settings-threshold");
const eagernessField = element<HTMLElement>("#settings-eagerness-field");
const eagernessSelect = element<HTMLSelectElement>("#settings-eagerness");
enhanceNativeSelects(document);
const settingsApplyState = element<HTMLElement>("#settings-apply-state");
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
let activeTaskId: string | undefined;
let pendingSubmissionTaskId: string | undefined;
type ComposerAttachment = {
  uploadId: string;
  filename: string;
  state: "uploading" | "ready" | "failed";
  attachment?: AttachmentMetadata;
  error?: string;
};
const composerAttachments = new Map<string, ComposerAttachment>();
let attachmentRoots: Root[] = [];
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
let bubbleRestoreFailure: Error | undefined;
let activity: VoiceOrbActivity = "idle";
let peer: RTCPeerConnection | undefined;
let channel: RTCDataChannel | undefined;
let microphone: MediaStream | undefined;
let remoteAudio: HTMLAudioElement | undefined;
let audioContext: AudioContext | undefined;
let micAnalyser: AnalyserNode | undefined;
let outputAnalyser: AnalyserNode | undefined;
let geminiCapture: AudioWorkletNode | undefined;
let voiceProvider: "openai" | "gemini" = "openai";
let controlReconnectTask: Promise<void> | undefined;
const MAX_GEMINI_AUDIO_IPC_IN_FLIGHT = 4;
const geminiAudioGate = new GenerationInFlightGate(MAX_GEMINI_AUDIO_IPC_IN_FLIGHT);
const geminiPlayback = new PcmPlaybackTimeline();
const geminiSources = new Set<AudioBufferSourceNode>();
let analyserFrame: number | undefined;
let resolveControlReady: (() => void) | undefined;
let rejectControlReady: ((error: Error) => void) | undefined;
let lifecycleTask = Promise.resolve();
let controlCommandTask: Promise<unknown> = Promise.resolve();
let operatorResultSpeechPending = false;
let openAiTurnOrchestrator: OpenAiTurnOrchestrator | undefined;
let voiceNativeState = emptyVoiceNativeState();
let voiceNativeSpeechEpoch = 0;
let voiceNativePlaybackActive = false;
let voiceNativePlaybackResponseId: string | undefined;
let voiceNativeAwaitingCancel = false;
let voiceNativeCancelTimer: ReturnType<typeof setTimeout> | undefined;
let voiceNativePendingPlaybackText: string | undefined;
let defaultsRevision = 0;
let defaultsSettings: VoiceSettings | undefined;
/** The selected operator model's reasoning option id, when T3 describes one. */
let reasoningOptionId: string | undefined;
let sessionRevision = 0;
let sessionAudio: VoiceAudioSettings | undefined;
const desktopClientId = localStorage.getItem("overseer.desktop.clientId") ?? crypto.randomUUID();
localStorage.setItem("overseer.desktop.clientId", desktopClientId);
const persistedSessionId = localStorage.getItem("overseer.desktop.selectedSessionId");
let sessionSelection: SessionSelection = persistedSessionId
  ? resumeSessionSelection(persistedSessionId)
  : createNewSessionSelection();
let sessionCatalog: SessionCatalogItem[] = [];
let sessionCatalogStatus: SessionCatalogStatus | undefined;
let sessionCatalogNextCursor: string | null = null;
let sessionCatalogHasMore = false;
let sessionCatalogLoadingMore = false;
let selectedCatalogRecord: SessionCatalogItem | undefined;
let sessionCatalogRequestFence = createSessionCatalogRequestFence();
let renderedContextBoundaryFor: string | undefined;
const lateOutcomeClient = createLateOutcomeClient({
  storage: localStorage,
  render: (information) => entry("Recovered result", information, "operator"),
  reenter: (information) => {
    if (voiceProvider !== "openai" || !identity || !channel || channel.readyState !== "open")
      return;
    channel.send(
      JSON.stringify(
        openAiTerminalPresentationEvent({
          information,
          voiceSessionId: identity.sessionId,
          connectionEpoch: identity.connectionEpoch,
        }),
      ),
    );
  },
});
const deliveryController = createOwningClientDeliveryController({
  identity: () => identity,
  send: sendDeliveryControl,
  onStatus: (status) => {
    workStatusLabel.textContent = voiceWorkStatusLabel(status);
    workStatusLabel.hidden = status === undefined;
    void bubbleClient.setText(workStatusLabel.textContent).catch(reportBubblePresentationError);
  },
  onProgress: (update) => {
    if (!identity) return;
    openAiTurnOrchestrator?.presentProgress({
      voiceSessionId: update.voiceSessionId,
      connectionEpoch: update.connectionEpoch,
      taskId: update.taskId,
      sourceSequence: update.sourceSequence,
      phase: "execution",
      activity: "working",
      evidence: "verified_activity",
    });
  },
  onContextSnapshot: () => "acknowledge",
  onPresentationError: (error) => {
    lateOutcomeClient.rejectAll(error);
    showError(error);
  },
  onLateOutcome: (delivery) => ({ requestId: lateOutcomeClient.apply(delivery) }),
});
let deliveryMessageTask: Promise<void> = Promise.resolve();
const latestTaskText = new Map<string, string>();
const analyserBuffers = new WeakMap<AnalyserNode, Uint8Array<ArrayBuffer>>();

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
  try {
    await bubbleClient.enter();
  } catch (error) {
    try {
      await exitVoiceBubble();
    } catch (restoreError) {
      bubbleRestoreFailure =
        restoreError instanceof Error ? restoreError : new Error("Voice bubble restore failed");
    }
    throw error;
  }
}

async function exitVoiceBubble(): Promise<void> {
  await bubbleClient.exit();
}

function clearWorkStatus() {
  deliveryController.reset();
  workStatusLabel.textContent = voiceWorkStatusLabel(undefined);
  workStatusLabel.hidden = true;
  void bubbleClient.resetText().catch(reportBubblePresentationError);
}

function clearVoiceNative() {
  voiceNativeState = clearVoiceNativeState();
  voiceNativeSpeechEpoch = 0;
  voiceNativePlaybackActive = false;
  voiceNativePlaybackResponseId = undefined;
  voiceNativeAwaitingCancel = false;
  voiceNativePendingPlaybackText = undefined;
  if (voiceNativeCancelTimer) clearTimeout(voiceNativeCancelTimer);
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
  voiceNativePlaybackActive = true;
  voiceNativePlaybackResponseId = undefined;
  if (voiceProvider === "openai" && channel?.readyState === "open") {
    // Serialize draft playback into an owned provider slot: cancel and clear any
    // prior response before creating the draft response, so the next response.created
    // is attributable to this exact request.
    channel.send(JSON.stringify({ type: "response.cancel" }));
    channel.send(JSON.stringify({ type: "output_audio_buffer.clear" }));
    voiceNativeAwaitingCancel = true;
    voiceNativePendingPlaybackText = voiceNativeDraft.textContent ?? "";
    voiceNativeCancelTimer = setTimeout(() => clearVoiceNative(), 8_000);
    return;
  }
  if (voiceProvider === "openai") return;
}

function startVoiceNativeOpenAiPlayback(text: string) {
  if (!channel || channel.readyState !== "open") return;
  channel.send(
    JSON.stringify({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    }),
  );
  channel.send(
    JSON.stringify({
      type: "response.create",
      response: { output_modalities: ["audio"] },
    }),
  );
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
function renderTurnFields() {
  const server = turnTypeSelect.value === "server_vad";
  thresholdField.hidden = !server;
  eagernessField.hidden = server;
}
function renderDefaultTurnFields() {
  const server = defaultsTurnTypeSelect.value === "server_vad";
  defaultsThresholdField.hidden = !server;
  defaultsEagernessField.hidden = server;
}
async function loadSettings() {
  const [capabilitiesResult, defaultsResult] = await Promise.all([
    window.overseer.settings.capabilities(),
    window.overseer.settings.defaults(),
  ]);
  if (!capabilitiesResult.available) throw new Error(capabilitiesResult.reason);
  if (!defaultsResult.available) throw new Error(defaultsResult.reason);
  const capabilities = settingsCapabilitiesSchema.parse(capabilitiesResult.body);
  const defaults = defaultSettingsRecordSchema.parse(defaultsResult.body);
  defaultsRevision = defaults.revision;
  defaultsSettings = defaults.settings;
  personaSelect.replaceChildren();
  for (const persona of capabilities.personas)
    option(personaSelect, persona.id, `${persona.displayName} · r${persona.revision}`);
  modelSelect.replaceChildren();
  for (const model of capabilities.realtime.models.filter((modelEntry) => modelEntry.selectable))
    option(modelSelect, model.id, `${model.label} (${model.id})`);
  const reasoning = operatorReasoningChoice(defaults.settings.operator, capabilities.operator);
  reasoningOptionId = reasoning?.id;
  effortSelect.replaceChildren();
  for (const effort of reasoning?.values ?? []) option(effortSelect, effort);
  effortSelect.disabled = !reasoning;
  defaultsNoiseSelect.replaceChildren();
  option(defaultsNoiseSelect, "off", "Off (null)");
  for (const value of capabilities.realtime.input_noise_reduction.filter(Boolean) as string[])
    option(defaultsNoiseSelect, value);
  defaultsTurnTypeSelect.replaceChildren();
  option(defaultsTurnTypeSelect, "server_vad", "Server VAD (server_vad)");
  option(defaultsTurnTypeSelect, "semantic_vad", "Semantic VAD (semantic_vad)");
  defaultsEagernessSelect.replaceChildren();
  for (const value of capabilities.realtime.turn_detection.semantic_vad.eagerness)
    option(defaultsEagernessSelect, value);
  noiseSelect.replaceChildren();
  option(noiseSelect, "off", "Off (null)");
  for (const value of capabilities.realtime.input_noise_reduction.filter(Boolean) as string[])
    option(noiseSelect, value);
  turnTypeSelect.replaceChildren();
  option(turnTypeSelect, "server_vad", "Server VAD (server_vad)");
  option(turnTypeSelect, "semantic_vad", "Semantic VAD (semantic_vad)");
  eagernessSelect.replaceChildren();
  for (const value of capabilities.realtime.turn_detection.semantic_vad.eagerness)
    option(eagernessSelect, value);
  modelSelect.value = defaults.settings.realtime.model;
  personaSelect.value = defaults.settings.persona_id;
  if (reasoning) effortSelect.value = reasoning.value;
  const defaultInput = defaults.settings.realtime.audio.input;
  defaultsNoiseSelect.value = defaultInput.noise_reduction?.type ?? "off";
  defaultsTurnTypeSelect.value = defaultInput.turn_detection.type;
  defaultsThresholdInput.value =
    defaultInput.turn_detection.type === "server_vad"
      ? String(defaultInput.turn_detection.threshold)
      : "0.5";
  defaultsEagernessSelect.value =
    defaultInput.turn_detection.type === "semantic_vad"
      ? defaultInput.turn_detection.eagerness
      : "auto";
  for (const select of [
    personaSelect,
    modelSelect,
    effortSelect,
    defaultsNoiseSelect,
    defaultsTurnTypeSelect,
    defaultsEagernessSelect,
    noiseSelect,
    turnTypeSelect,
    eagernessSelect,
  ])
    refreshEnhancedSelect(select);
  renderDefaultTurnFields();
  defaultsForm.hidden = false;
  settingsStatus.textContent = `Revision ${defaultsRevision}`;
}
function setSessionAudio(audio: VoiceAudioSettings, revision: number) {
  sessionAudio = audio;
  sessionRevision = revision;
  const input = audio.input;
  noiseSelect.value = input.noise_reduction?.type ?? "off";
  turnTypeSelect.value = input.turn_detection.type;
  thresholdInput.value =
    input.turn_detection.type === "server_vad" ? String(input.turn_detection.threshold) : "0.5";
  eagernessSelect.value =
    input.turn_detection.type === "semantic_vad" ? input.turn_detection.eagerness : "auto";
  for (const select of [noiseSelect, turnTypeSelect, eagernessSelect])
    refreshEnhancedSelect(select);
  renderTurnFields();
}
async function loadSessionSettings() {
  if (!identity) return;
  const result = await window.overseer.settings.session(identity.sessionId);
  if (!result.available) {
    sessionSettingsForm.hidden = true;
    return;
  }
  const record = sessionSettingsRecordSchema.parse(result.body);
  setSessionAudio(record.desired.realtime.audio, record.desiredRevision);
  settingsApplyState.textContent = `Current session: ${record.state} · revision ${record.appliedRevision}`;
  settingsApplyState.dataset.state = record.state === "failed" ? "error" : record.state;
  sessionSettingsForm.hidden = false;
}

function setServiceStatus(online: boolean) {
  statusLabel.textContent = online ? "Online" : "Offline";
  statusLabel.dataset.online = String(online);
}

function setVoiceStatus(text: string) {
  if (running) activityLabel.textContent = text;
}

let serviceHealthCheckPending = false;
async function refreshServiceStatus() {
  if (serviceHealthCheckPending) return;
  serviceHealthCheckPending = true;
  try {
    setServiceStatus((await window.overseer.service.health()).online);
  } catch {
    setServiceStatus(false);
  } finally {
    serviceHealthCheckPending = false;
  }
}

function setActivity(next: VoiceOrbActivity) {
  activity = next;
  activityLabel.textContent = running ? next : "Ready";
  orb.setState({ phase: "active", activity: running ? next : "idle" });
  void bubbleClient.setActivity(next).catch(reportBubblePresentationError);
}

function timelinePinned() {
  return timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <= 32;
}

function scrollToLatest() {
  timeline.scrollTo({ top: timeline.scrollHeight, behavior: "smooth" });
  jumpLatestButton.hidden = true;
}

function entry(
  label: string,
  text: string,
  kind: "voice" | "operator" | "error" = "voice",
  forceScroll = false,
) {
  const wasPinned = timelinePinned();
  timeline.querySelector(".empty")?.remove();
  const item = document.createElement("article");
  item.className = "entry";
  item.dataset.kind = kind;
  item.dataset.role =
    label === "You" ? "user" : label === "Voice" || label === "Operator" ? "prose" : "system";
  const heading = document.createElement("div");
  heading.className = "entry__label";
  heading.textContent = label;
  const content = document.createElement("div");
  content.className = "entry__text";
  content.textContent = text;
  item.append(heading, content);
  timeline.append(item);
  if (wasPinned || forceScroll) {
    timeline.scrollTop = timeline.scrollHeight;
    jumpLatestButton.hidden = true;
  } else {
    jumpLatestButton.hidden = false;
  }
  void bubbleClient.setText(text).catch(reportBubblePresentationError);
}

function mountIcon(selector: string, icon: typeof Plus, size = 19) {
  createRoot(element(selector)).render(createElement(icon, { size, strokeWidth: 2 }));
}

mountIcon("#add-attachment-icon", Plus, 16);
mountIcon("#send-task-icon", ArrowUp, 16);
mountIcon("#jump-latest-icon", ArrowDown);

function setChatDrawer(open: boolean, focus = false) {
  chatDrawer.dataset.open = String(open);
  chatDrawerToggle.setAttribute("aria-expanded", String(open));
  chatDrawerContent.setAttribute("aria-hidden", String(!open));
  if (open && focus) requestAnimationFrame(() => taskInput.focus());
}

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

function resizeTaskInput() {
  taskInput.style.height = "auto";
  const lineHeight = Number.parseFloat(getComputedStyle(taskInput).lineHeight) || 22;
  taskInput.style.height = `${Math.min(taskInput.scrollHeight, lineHeight * 6 + 20)}px`;
}

function updateComposerAvailability() {
  const uploading = [...composerAttachments.values()].some((item) => item.state === "uploading");
  const readyCount = [...composerAttachments.values()].filter(
    (item) => item.state === "ready",
  ).length;
  const canCompose = !!identity && !activeTaskId;
  const hasText = taskInput.value.trim().length > 0;
  taskInput.disabled = !canCompose;
  addAttachmentButton.disabled = !canCompose || uploading || readyCount >= MAX_ATTACHMENT_FILES;
  sendTaskButton.disabled = !canCompose || !hasText || uploading;
}

function renderAttachments() {
  for (const root of attachmentRoots) root.unmount();
  attachmentRoots = [];
  attachmentList.replaceChildren();
  for (const item of composerAttachments.values()) {
    const chip = document.createElement("div");
    chip.className = "attachment-chip";
    chip.dataset.state = item.state;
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
  attachmentList.hidden = composerAttachments.size === 0;
  updateComposerAvailability();
}

async function removeAttachment(item: ComposerAttachment) {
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

function invalidateComposerAttachments(message: string) {
  for (const item of composerAttachments.values()) {
    if (item.state !== "ready") continue;
    item.state = "failed";
    item.attachment = undefined;
    item.error = message;
  }
  renderAttachments();
}

function clearTimeline(message = "Start or resume a voice session.") {
  timeline.replaceChildren();
  const empty = document.createElement("div");
  empty.className = "empty";
  empty.textContent = message;
  timeline.append(empty);
  void bubbleClient.setText(message).catch(reportBubblePresentationError);
  latestTaskText.clear();
  activeTaskId = undefined;
  pendingApproval = undefined;
  pendingQuestion = undefined;
  approval.dataset.visible = "false";
  renderQuestion();
  cancelButton.disabled = true;
  taskInput.disabled = true;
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

function setSessionSelection(selection: SessionSelection) {
  sessionSelection = selection;
  persistSessionSelection(localStorage, selection);
  sessionCatalogRequestFence = invalidateSessionCatalogLookup(sessionCatalogRequestFence);
}

function retryableDeletion(session: SessionCatalogItem | undefined) {
  const deletion = session?.deletion;
  return deletion && (deletion.state === "failed" || deletion.state === "indeterminate")
    ? deletion
    : undefined;
}

function renderSessionCatalog() {
  sessionList.replaceChildren();
  const selected = selectedCatalogItem();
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
    state.textContent = sessionLifecycleLabel(item);
    button.append(title, meta, state);
    button.addEventListener("click", () => {
      setSessionSelection(resumeSessionSelection(item.sessionId));
      clearTimeline("Press Start voice to resume this session and replay its history.");
      renderSessionCatalog();
      for (const candidate of sessionList.querySelectorAll<HTMLButtonElement>(".session-card"))
        if (candidate.dataset.sessionId === item.sessionId) {
          candidate.focus();
          break;
        }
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
    sessionList.append(button);
  }
  if (sessionCatalog.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = selectedCatalogRecord
      ? "The selected session is outside the loaded page."
      : "No saved voice sessions yet.";
    sessionList.append(empty);
  }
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
    const status = sessionCatalogStatusSchema.parse(statusResult.body);
    if (!canCommitSessionCatalogRefresh(sessionCatalogRequestFence, started.request)) return;
    sessionCatalogRequestFence = invalidateSessionCatalogPage(sessionCatalogRequestFence);
    sessionCatalogStatus = status;
    applyCatalogState(resetSessionCatalog(page));
    await resolveSelectedCatalogRecord();
    if (canCommitSessionCatalogRefresh(sessionCatalogRequestFence, started.request))
      renderSessionCatalog();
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

function frequencyBands(analyser: AnalyserNode | undefined): VoiceOrbAudioBands {
  if (!analyser) return { low: 0, mid: 0, high: 0, overall: 0 };
  let values = analyserBuffers.get(analyser);
  if (!values || values.length !== analyser.frequencyBinCount) {
    values = new Uint8Array(analyser.frequencyBinCount);
    analyserBuffers.set(analyser, values);
  }
  analyser.getByteFrequencyData(values);
  const average = (from: number, to: number) => {
    let total = 0;
    const end = Math.min(values.length, Math.max(from + 1, to));
    for (let index = from; index < end; index += 1) total += values[index] ?? 0;
    return total / Math.max(1, end - from) / 255;
  };
  const bin = (hz: number) =>
    Math.max(
      0,
      Math.min(values.length, Math.round((hz * analyser.fftSize) / analyser.context.sampleRate)),
    );
  const low = average(bin(40), bin(250));
  const mid = average(bin(250), bin(2_000));
  const high = average(bin(2_000), bin(8_000));
  return { low, mid, high, overall: Math.max(low, mid, high) };
}

function updateOrbAudio() {
  const audio = frequencyBands(activity === "speaking" ? outputAnalyser : micAnalyser);
  orb.setAudioBands(audio);
  void bubbleClient.setAudio(audio).catch(reportBubblePresentationError);
  analyserFrame = requestAnimationFrame(updateOrbAudio);
}

async function sendCommandNow(
  type: Parameters<typeof createDesktopCommand>[1],
  payload: Parameters<typeof createDesktopCommand>[2],
  taskId?: string,
) {
  if (!identity) throw new Error("Control session is not ready");
  let command = createDesktopCommand(identity, type, payload, taskId, voiceProvider);
  let result = await window.overseer.control.send(command);
  if (result.sent || type === "ClientAck") return result;
  if (!result.uncertain) throw new Error(result.reason ?? "Control command was not sent");

  await window.overseer.control.disconnect();
  identity = undefined;
  taskInput.disabled = true;
  const reconnectedIdentity = await startControl({ reconnect: true });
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
    const message = "The connection changed. Remove these files, reattach them, and send again.";
    invalidateComposerAttachments(message);
    throw new Error(message);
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
  const operation = controlCommandTask.then(() => sendCommandNow(type, payload, taskId));
  controlCommandTask = operation.catch(() => {});
  return operation;
}

async function delegate(instruction: string, attachmentIds: string[]) {
  if (activeTaskId) throw new Error("The operator is already handling a task");
  const taskId = crypto.randomUUID();
  activeTaskId = taskId;
  pendingSubmissionTaskId = taskId;
  cancelButton.disabled = false;
  updateComposerAvailability();
  scrollToLatest();
  try {
    await sendCommand("TaskSteer", { instruction, attachmentIds }, taskId);
  } catch (error) {
    if (activeTaskId === taskId) activeTaskId = undefined;
    if (pendingSubmissionTaskId === taskId) pendingSubmissionTaskId = undefined;
    cancelButton.disabled = true;
    updateComposerAvailability();
    throw error;
  }
}

function clearTaskState(taskId: string | undefined) {
  if (!taskId) return;
  if (voiceNativeState.pending?.fence.taskId === taskId) clearVoiceNative();
  latestTaskText.delete(taskId);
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
  cancelButton.disabled = true;
  updateComposerAvailability();
}

function handleControlEvent(event: EventEnvelope) {
  writeSessionCursor(localStorage, event.sessionId, event.sequence);
  void sendCommand("ClientAck", { throughSequence: event.sequence }).catch(() => {});
  const selected = selectedCatalogItem();
  if (
    selected?.sessionId === event.sessionId &&
    selected.contextStartSequence > 0 &&
    event.sequence > selected.contextStartSequence &&
    renderedContextBoundaryFor !== event.sessionId
  ) {
    entry("Session reset", "A new empty operator thread begins here.", "operator");
    renderedContextBoundaryFor = event.sessionId;
  }
  switch (event.type) {
    case "UserTurnFinal":
      entry("You", event.payload.text);
      break;
    case "AssistantTurnFinal":
      if (event.taskId) latestTaskText.set(event.taskId, event.payload.text);
      entry("Operator", event.payload.text, "operator");
      break;
    case "TaskAccepted":
      if (event.taskId) openAiTurnOrchestrator?.noteTaskStarted(event.taskId);
      activeTaskId = event.taskId;
      cancelButton.disabled = false;
      if (event.taskId && event.taskId === pendingSubmissionTaskId) {
        if (event.payload.submission?.text)
          entry("You", event.payload.submission.text, "voice", true);
        pendingSubmissionTaskId = undefined;
        taskInput.value = "";
        composerAttachments.clear();
        renderAttachments();
        resizeTaskInput();
      } else if (event.payload.submission?.text) {
        entry("You", event.payload.submission.text, "voice");
      }
      updateComposerAvailability();
      entry("Task accepted", "The operator accepted the task", "operator");
      break;
    case "TaskProgress":
      entry("Progress", event.payload.message, "operator");
      break;
    case "TaskQuestion":
      setChatDrawer(true);
      entry("Question", event.payload.prompt, "operator");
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
      setChatDrawer(true);
      if (event.taskId) {
        pendingApproval = {
          approvalId: event.payload.approvalId,
          taskId: event.taskId,
        };
        approvalPrompt.textContent = event.payload.prompt;
        approval.dataset.visible = "true";
      }
      break;
    case "TaskCompleted":
      if (event.taskId) openAiTurnOrchestrator?.noteTaskEnded(event.taskId);
      if (!event.taskId || event.payload.summary !== latestTaskText.get(event.taskId))
        entry("Completed", event.payload.summary ?? "Task completed", "operator");
      else entry("Completed", "Task completed", "operator");
      operatorResultSpeechPending = true;
      clearTaskState(event.taskId);
      void refreshSessionCatalog().catch(() => {});
      break;
    case "TaskFailed":
      if (event.taskId) openAiTurnOrchestrator?.noteTaskEnded(event.taskId);
      entry("Task failed", event.payload.message, "error");
      operatorResultSpeechPending = true;
      clearTaskState(event.taskId);
      void refreshSessionCatalog().catch(() => {});
      break;
    case "TaskCancelled":
      if (event.taskId) openAiTurnOrchestrator?.noteTaskEnded(event.taskId);
      entry("Cancelled", event.payload.reason ?? "Task cancelled", "operator");
      operatorResultSpeechPending = true;
      clearTaskState(event.taskId);
      void refreshSessionCatalog().catch(() => {});
      break;
    case "SessionError":
      entry("Session error", event.payload.message, "error");
      break;
  }
}

window.overseer.control.onMessage((raw) => {
  try {
    const message = JSON.parse(raw) as Record<string, unknown>;
    if (message.type === "session") {
      identity = owningClientSessionSchema.parse(message);
      clearVoiceNative();
      clearWorkStatus();
      updateComposerAvailability();
      void loadSessionSettings().catch(showError);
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
    } else if (message.type === "voice.draft") receiveVoiceNativeDraft(message.draft);
    else if (message.type === "event") handleControlEvent(message.event as EventEnvelope);
    else if (message.type === "error") {
      const error = message.error as { message?: string } | undefined;
      const messageText = error?.message ?? "Control request failed";
      lateOutcomeClient.rejectAll(new Error(messageText));
      deliveryController.rejectPending(new Error(messageText));
      if (!identity) {
        rejectControlReady?.(new Error(messageText));
        return;
      }
      entry("Control error", messageText, "error");
    }
  } catch {
    entry("Control error", "Received an invalid control message", "error");
  }
});

window.overseer.control.onStatus(() => {
  deliveryController.rejectPending(
    new Error("Control disconnected before result recovery completed"),
  );
  void refreshServiceStatus();
  if (!running) return;
  setVoiceStatus("Control disconnected");
  if (voiceProvider === "gemini" && !controlReconnectTask) {
    identity = undefined;
    controlReconnectTask = startControl({ reconnect: true })
      .then(() => setVoiceStatus("Voice connected"))
      .catch(async (error) => {
        showError(error);
        await stopSession();
      })
      .finally(() => {
        controlReconnectTask = undefined;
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
    };
    if (event.type === "ready") {
      setVoiceStatus("Voice connected");
      setActivity("listening");
    } else if (event.type === "reconnecting") {
      setVoiceStatus("Voice reconnecting…");
    } else if (event.type === "audio" && event.data && event.mimeType) {
      playGeminiAudio(event.mimeType, event.data);
    } else if (event.type === "input-transcript" && event.text) {
      entry("You", event.text);
    } else if (event.type === "output-transcript" && event.text) {
      entry("Voice", event.text);
    } else if (event.type === "turn-complete") {
      if (geminiSources.size === 0) setActivity("listening");
    } else if (event.type === "interrupted") {
      stopGeminiPlayback();
      setActivity("listening");
    } else if (event.type === "closed") {
      showError(new Error(event.reason ?? "Gemini voice disconnected"));
      void stopSession().catch(showError);
    }
  } catch (error) {
    showError(error instanceof Error ? error : new Error("Received an invalid Gemini host event"));
    void stopSession().catch(showError);
  }
});

function handleRealtime(raw: string) {
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return;
  }
  const type = typeof event.type === "string" ? event.type : "";
  syntheticMicrophone?.record(event);
  openAiTurnOrchestrator?.handle(event);
  if (type === "input_audio_buffer.speech_started") openAiTurnOrchestrator?.noteSpeechStarted();
  if (type === "input_audio_buffer.speech_stopped") openAiTurnOrchestrator?.noteSpeechStopped();
  if (type === "error") {
    const realtimeError = event.error as { message?: unknown } | undefined;
    entry(
      "Realtime error",
      typeof realtimeError?.message === "string"
        ? realtimeError.message
        : "Realtime request failed",
      "error",
    );
    voiceNativePlaybackActive = false;
    voiceNativePlaybackResponseId = undefined;
    voiceNativeState = clearVoiceNativeState();
    renderVoiceNativeDraft();
  }
  if (type === "input_audio_buffer.speech_started") {
    voiceNativeSpeechEpoch += 1;
    voiceNativeState = markVoiceNativeSpeechEpoch(voiceNativeState, voiceNativeSpeechEpoch);
    document.documentElement.dataset.harnessSpeechStarted = String(performance.now());
    document.documentElement.dataset.harnessSpeechStartedEpoch = String(Date.now());
  }
  if (type === "output_audio_buffer.cleared")
    document.documentElement.dataset.harnessAudioCleared = String(performance.now());
  if (type === "response.created") {
    const response = event.response as { id?: unknown } | undefined;
    if (voiceNativePlaybackActive)
      voiceNativePlaybackResponseId = typeof response?.id === "string" ? response.id : undefined;
  }
  if (type === "response.done") {
    const response = event.response as { status?: unknown } | undefined;
    if (
      voiceNativeAwaitingCancel &&
      (response?.status === "cancelled" || response?.status === "failed")
    ) {
      voiceNativeAwaitingCancel = false;
      if (voiceNativeCancelTimer) clearTimeout(voiceNativeCancelTimer);
      const text = voiceNativePendingPlaybackText;
      voiceNativePendingPlaybackText = undefined;
      if (text) startVoiceNativeOpenAiPlayback(text);
      return;
    }
    if (typeof response?.status === "string")
      document.documentElement.dataset.harnessResponseStatus = response.status;
    const responseId =
      event.response && typeof event.response === "object"
        ? (event.response as { id?: unknown }).id
        : undefined;
    if (
      voiceNativePlaybackActive &&
      typeof responseId === "string" &&
      responseId === voiceNativePlaybackResponseId &&
      response?.status === "completed"
    ) {
      voiceNativePlaybackActive = false;
      voiceNativePlaybackResponseId = undefined;
      voiceNativeState = markVoiceNativePlaybackEnded(voiceNativeState, ++voiceNativeSpeechEpoch);
      renderVoiceNativeDraft();
    }
  }
  const next = activityForRealtimeEvent(type, activity);
  if (next !== activity) {
    if (activity === "speaking" && type === "input_audio_buffer.speech_started") interruptSpeech();
    setActivity(next);
  }
  if (
    type === "conversation.item.input_audio_transcription.completed" &&
    typeof event.transcript === "string"
  ) {
    entry("You", event.transcript);
    handleVoiceNativeInput(event.transcript);
  }
  if (type === "response.output_audio_transcript.done" && typeof event.transcript === "string")
    entry("Voice", event.transcript);
  if (type === "response.output_audio_transcript.done" && operatorResultSpeechPending) {
    document.documentElement.dataset.operatorResultSpoken = "true";
    document.documentElement.dataset.operatorResultSpokenAt = String(Date.now());
    operatorResultSpeechPending = false;
  }
}

function interruptSpeech() {
  if (voiceProvider === "gemini") {
    stopGeminiPlayback();
    setActivity("listening");
    return;
  }
  if (!channel || channel.readyState !== "open") return;
  channel.send(JSON.stringify({ type: "response.cancel" }));
  channel.send(JSON.stringify({ type: "output_audio_buffer.clear" }));
  setActivity("listening");
}

async function waitForControl() {
  if (identity) return;
  await Promise.race([
    new Promise<void>((resolve, reject) => {
      resolveControlReady = resolve;
      rejectControlReady = reject;
    }),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Control session timed out")), 8_000),
    ),
  ]);
}

async function startControl(options: { reconnect?: boolean; replayAll?: boolean } = {}) {
  const mode = options.reconnect ? "resume" : sessionSelection.mode === "new" ? "start" : "resume";
  const sessionId = sessionSelection.sessionId;
  if (!sessionId) throw new Error("No session is selected for control connection");
  const afterSequence =
    mode === "resume" && !options.replayAll ? readSessionCursor(localStorage, sessionId) : 0;
  const result = await window.overseer.control.connect({
    mode,
    sessionId,
    provider: voiceProvider,
    clientId: desktopClientId,
    afterSequence,
  });
  if (!result.available) throw new Error(result.reason);
  await waitForControl();
  if (!identity) throw new Error("Control session did not provide an identity");
  setSessionSelection(resumeSessionSelection(sessionId));
  return identity;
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
    sessionSettingsForm.hidden = true;
    taskInput.disabled = true;
    voiceProvider = "openai";
  }
}

async function replaySelectedSession(item: SessionCatalogItem): Promise<void> {
  if (running || selectedCatalogItem()?.sessionId !== item.sessionId) return;
  sessionLibraryStatus.textContent = "Replaying saved session…";
  await withLifecycleControl(async () => {}, { replayAll: true });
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
    message:
      "This keeps the session and its earlier history for audit, but all new work uses a brand-new empty operator thread in T3 Code.",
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
    message: `This permanently deletes ${preview.sessionCount} Overseer session${preview.sessionCount === 1 ? "" : "s"} and archives ${preview.targetCount} operator thread${preview.targetCount === 1 ? "" : "s"} in T3 Code. It cannot be undone.`,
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
async function openMicrophone(): Promise<MediaStream> {
  const access = await window.overseer.voice.microphoneAccess();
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

async function startGeminiMedia(
  currentIdentity: ControlIdentity & Pick<OwningClientSession, "livePersona">,
) {
  const captureGeneration = geminiAudioGate.rotate();
  microphone = await openMicrophone();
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

async function startMedia() {
  if (!identity) throw new Error("Control session is not ready");
  microphone = await openMicrophone();
  audioContext = new AudioContext();
  await audioContext.resume();
  micAnalyser = audioContext.createAnalyser();
  micAnalyser.fftSize = 512;
  const mutedMonitor = audioContext.createGain();
  mutedMonitor.gain.value = 0;
  audioContext.createMediaStreamSource(microphone).connect(micAnalyser);
  micAnalyser.connect(mutedMonitor);
  mutedMonitor.connect(audioContext.destination);

  const currentPeer = new RTCPeerConnection();
  const currentChannel = currentPeer.createDataChannel("oai-events");
  peer = currentPeer;
  channel = currentChannel;
  openAiTurnOrchestrator = new OpenAiTurnOrchestrator({
    voiceSessionId: identity.sessionId,
    connectionEpoch: identity.connectionEpoch,
    send: (event) => {
      if (currentChannel.readyState !== "open") return false;
      currentChannel.send(JSON.stringify(event));
      return true;
    },
    activeTask: () => activeTaskId !== undefined,
    onTransition: (transition) => {
      if (transition === "acknowledgement_requested") {
        const count = Number(document.documentElement.dataset.acknowledgementRequested ?? "0") + 1;
        document.documentElement.dataset.acknowledgementRequested = String(count);
      } else if (transition === "acknowledgement_audio_nonempty") {
        const count = Number(document.documentElement.dataset.acknowledgementCount ?? "0") + 1;
        document.documentElement.dataset.acknowledgementCount = String(count);
        document.documentElement.dataset.acknowledgementAudioNonEmpty = "true";
      } else if (transition === "acknowledgement_playback_completed") {
        document.documentElement.dataset.acknowledgementPlaybackCompletedAt = String(Date.now());
      } else if (transition === "execution_response_requested") {
        document.documentElement.dataset.executionResponseRequestedAt = String(Date.now());
      } else if (transition === "acknowledgement_failed") {
        document.documentElement.dataset.acknowledgementFailed = "true";
      }
    },
  });
  currentChannel.addEventListener("message", (event) => handleRealtime(String(event.data)));
  currentChannel.addEventListener("open", () => {
    setVoiceStatus("Voice connected");
    setActivity("listening");
    openAiTurnOrchestrator?.greet();
  });
  currentChannel.addEventListener("close", () => {
    if (running) setVoiceStatus("Voice disconnected");
  });
  for (const track of microphone.getAudioTracks()) currentPeer.addTrack(track, microphone);
  currentPeer.addEventListener("track", (event) => {
    if (!audioContext || outputAnalyser) return;
    const stream = event.streams[0] ?? new MediaStream([event.track]);
    remoteAudio = document.createElement("audio");
    remoteAudio.autoplay = true;
    remoteAudio.srcObject = stream;
    outputAnalyser = audioContext.createAnalyser();
    outputAnalyser.fftSize = 512;
    const source = audioContext.createMediaElementSource(remoteAudio);
    source.connect(outputAnalyser);
    outputAnalyser.connect(audioContext.destination);
    void remoteAudio.play().catch(showError);
  });
  await currentPeer.setLocalDescription(await currentPeer.createOffer());
  const call = await window.overseer.createCall(currentPeer.localDescription?.sdp ?? "");
  if (!call.available) throw new Error(call.reason);
  await currentPeer.setRemoteDescription({
    type: "answer",
    sdp: call.answerSdp,
  });
  analyserFrame = requestAnimationFrame(updateOrbAudio);
}

async function stopSession() {
  let endCallError: Error | undefined;
  let bubbleExitError = bubbleRestoreFailure;
  bubbleRestoreFailure = undefined;
  running = false;
  openAiTurnOrchestrator?.close();
  openAiTurnOrchestrator = undefined;
  try {
    await exitVoiceBubble();
  } catch (error) {
    bubbleExitError = error instanceof Error ? error : new Error("Voice bubble restore failed");
  }
  if (analyserFrame !== undefined) cancelAnimationFrame(analyserFrame);
  analyserFrame = undefined;
  channel?.close();
  peer?.close();
  stopGeminiPlayback();
  geminiCapture?.disconnect();
  geminiCapture = undefined;
  geminiAudioGate.rotate();
  microphone?.getTracks().forEach((track) => track.stop());
  remoteAudio?.pause();
  remoteAudio?.removeAttribute("src");
  remoteAudio?.load();
  await audioContext?.close();
  peer = undefined;
  channel = undefined;
  microphone = undefined;
  remoteAudio = undefined;
  audioContext = undefined;
  micAnalyser = undefined;
  outputAnalyser = undefined;
  await discardComposerAttachments();
  if (voiceProvider === "gemini") {
    await window.overseer.gemini.close();
  } else if (identity) {
    const result = await window.overseer.endCall(identity);
    if (!result.available) endCallError = new Error(result.reason);
  }
  await window.overseer.control.disconnect();
  delete document.documentElement.dataset.operatorResultSpoken;
  delete document.documentElement.dataset.operatorResultSpokenAt;
  operatorResultSpeechPending = false;
  identity = undefined;
  voiceProvider = "openai";
  sessionSettingsForm.hidden = true;
  taskInput.disabled = true;
  startButton.textContent = "Start voice";
  interruptButton.disabled = true;
  setActivity("idle");
  await refreshSessionCatalog().catch((error) => {
    sessionLibraryStatus.textContent =
      error instanceof Error ? error.message : "Unable to refresh sessions";
  });
  if (bubbleExitError) throw bubbleExitError;
  if (endCallError) throw endCallError;
}

function showError(error: unknown) {
  const message = error instanceof Error ? error.message : "Unexpected desktop error";
  entry("Error", message, "error");
  setVoiceStatus("Needs attention");
}

async function toggleSession() {
  if (running) {
    await stopSession();
    return;
  }
  running = true;
  delete document.documentElement.dataset.acknowledgementCount;
  delete document.documentElement.dataset.acknowledgementRequested;
  delete document.documentElement.dataset.acknowledgementAudioNonEmpty;
  delete document.documentElement.dataset.acknowledgementPlaybackCompletedAt;
  delete document.documentElement.dataset.executionResponseRequestedAt;
  delete document.documentElement.dataset.acknowledgementFailed;
  renderSessionCatalog();
  startButton.textContent = "End voice";
  interruptButton.disabled = false;
  setVoiceStatus("Connecting…");
  orb.setState({ phase: "starting", activity: "thinking" });
  try {
    const resumeExisting = sessionSelection.mode === "resume";
    const selected = selectedCatalogItem();
    if (resumeExisting && !selected) throw new Error("Selected session is no longer available");
    if (selected) voiceProvider = selected.provider;
    else {
      const provider = await window.overseer.voice.provider();
      if (!provider.available) throw new Error(provider.reason);
      voiceProvider = provider.provider;
    }
    if (resumeExisting) clearTimeline("Replaying session history…");
    const currentIdentity = await startControl({ replayAll: resumeExisting });
    if (voiceProvider === "gemini") await startGeminiMedia(currentIdentity);
    else await startMedia();
    await refreshSessionCatalog();
    await enterVoiceBubble();
  } catch (error) {
    showError(error);
    await stopSession();
  }
}

startButton.addEventListener("click", () => {
  lifecycleTask = lifecycleTask.then(toggleSession).catch(showError);
});

window.overseer.bubble.onEndRequest(() => {
  if (running) lifecycleTask = lifecycleTask.then(stopSession).catch(showError);
});

newSessionButton.addEventListener("click", () => {
  if (running) return;
  setSessionSelection(createNewSessionSelection());
  clearWorkStatus();
  clearTimeline("Press Start voice to create a new session and operator thread.");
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
  if (activeTaskId)
    void sendCommand("TaskCancel", { reason: "Cancelled from desktop" }, activeTaskId).catch(
      showError,
    );
});

taskForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const instruction = taskInput.value.trim();
  if (!instruction) return;
  const attachmentIds = [...composerAttachments.values()].flatMap((item) =>
    item.state === "ready" && item.attachment ? [item.attachment.id] : [],
  );
  void delegate(instruction, attachmentIds).catch(showError);
});

taskInput.addEventListener("input", () => {
  resizeTaskInput();
  updateComposerAvailability();
});
taskInput.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  if (!sendTaskButton.disabled) taskForm.requestSubmit();
});

timeline.addEventListener("scroll", () => {
  if (timelinePinned()) jumpLatestButton.hidden = true;
});
jumpLatestButton.addEventListener("click", scrollToLatest);

addAttachmentButton.addEventListener("click", () => {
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
    !identity ||
    update.sessionId !== identity.sessionId ||
    update.connectionEpoch !== identity.connectionEpoch
  )
    return;
  const item: ComposerAttachment = {
    uploadId: update.uploadId,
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
  }
}

questionForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void answerQuestion().catch(showError);
});

turnTypeSelect.addEventListener("change", renderTurnFields);
defaultsTurnTypeSelect.addEventListener("change", renderDefaultTurnFields);
defaultsForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!defaultsSettings) return;
  const settings: VoiceSettings = {
    ...defaultsSettings,
    persona_id: personaSelect.value,
    realtime: {
      ...defaultsSettings.realtime,
      model: modelSelect.value as VoiceSettings["realtime"]["model"],
      audio: {
        input: {
          noise_reduction:
            defaultsNoiseSelect.value === "off"
              ? null
              : {
                  type: defaultsNoiseSelect.value as "near_field" | "far_field",
                },
          turn_detection:
            defaultsTurnTypeSelect.value === "server_vad"
              ? {
                  type: "server_vad",
                  threshold: Number(defaultsThresholdInput.value),
                }
              : {
                  type: "semantic_vad",
                  eagerness: defaultsEagernessSelect.value as "low" | "medium" | "high" | "auto",
                },
        },
      },
    },
    operator: reasoningOptionId
      ? withOperatorOption(defaultsSettings.operator, reasoningOptionId, effortSelect.value)
      : defaultsSettings.operator,
  };
  settingsStatus.textContent = "Saving…";
  void window.overseer.settings
    .updateDefaults({ expectedRevision: defaultsRevision, settings })
    .then((result) => {
      if (!result.available) {
        settingsStatus.textContent =
          result.code === "revision_conflict" ? "Conflict: reload defaults" : result.reason;
        return;
      }
      const body = defaultSettingsRecordSchema.parse(result.body);
      defaultsRevision = body.revision;
      defaultsSettings = body.settings;
      settingsStatus.textContent = `Saved · revision ${defaultsRevision}`;
    })
    .catch((error) => {
      settingsStatus.textContent = `Error: ${error instanceof Error ? error.message : "settings update failed"}`;
      showError(error);
    });
});
sessionSettingsForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!identity || !sessionAudio) return;
  const audio: VoiceAudioSettings = {
    input: {
      noise_reduction:
        noiseSelect.value === "off"
          ? null
          : { type: noiseSelect.value as "near_field" | "far_field" },
      turn_detection:
        turnTypeSelect.value === "server_vad"
          ? { type: "server_vad", threshold: Number(thresholdInput.value) }
          : {
              type: "semantic_vad",
              eagerness: eagernessSelect.value as "low" | "medium" | "high" | "auto",
            },
    },
  };
  settingsApplyState.textContent = "Applying…";
  settingsApplyState.dataset.state = "pending";
  void window.overseer.settings
    .updateSession(identity.sessionId, {
      connectionEpoch: identity.connectionEpoch,
      expectedRevision: sessionRevision,
      audio,
    })
    .then((result) => {
      if (!result.available) {
        settingsApplyState.textContent =
          result.code === "revision_conflict"
            ? "Conflict: settings changed elsewhere"
            : `Error: ${result.reason}`;
        settingsApplyState.dataset.state = "error";
        return;
      }
      const body = sessionSettingsRecordSchema.parse(result.body);
      setSessionAudio(body.desired.realtime.audio, body.desiredRevision);
      settingsApplyState.textContent = `Applied · revision ${body.appliedRevision}`;
      settingsApplyState.dataset.state = body.state;
    })
    .catch((error) => {
      settingsApplyState.textContent = `Error: ${error instanceof Error ? error.message : "settings update failed"}`;
      settingsApplyState.dataset.state = "error";
      showError(error);
    });
});
void loadSettings().catch((error) => {
  settingsStatus.textContent = `Unavailable: ${error instanceof Error ? error.message : "settings request failed"}`;
});
void refreshSessionCatalog().catch((error) => {
  sessionLibraryStatus.textContent = `Unavailable: ${error instanceof Error ? error.message : "session catalog request failed"}`;
});

type VoiceHarnessWindow = Window & {
  overseerInjectHarnessAudio?: (encodedWav: string) => Promise<void>;
};

(window as VoiceHarnessWindow).overseerInjectHarnessAudio = async (encodedWav) => {
  if (!audioContext || !peer || !microphone) throw new Error("Voice media is not active");
  const bytes = Uint8Array.from(atob(encodedWav), (character) => character.charCodeAt(0));
  const buffer = await audioContext.decodeAudioData(bytes.buffer);
  const sender = peer.getSenders().find((candidate) => candidate.track?.kind === "audio");
  const originalTrack = microphone.getAudioTracks()[0];
  if (!sender || !originalTrack) throw new Error("Outgoing voice track is unavailable");
  const destination = audioContext.createMediaStreamDestination();
  const source = audioContext.createBufferSource();
  source.buffer = buffer;
  source.connect(destination);
  const injectedTrack = destination.stream.getAudioTracks()[0];
  if (!injectedTrack) throw new Error("Synthetic voice track is unavailable");
  await sender.replaceTrack(injectedTrack);
  try {
    await new Promise<void>((resolve) => {
      source.addEventListener("ended", () => resolve(), { once: true });
      source.start();
    });
  } finally {
    await sender.replaceTrack(originalTrack);
    injectedTrack.stop();
    source.disconnect();
  }
};

setActivity("idle");
attachmentList.hidden = true;
resizeTaskInput();
updateComposerAvailability();
void refreshServiceStatus();
window.setInterval(() => void refreshServiceStatus(), 2_000);
