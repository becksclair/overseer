import "./desktop-app.css";
import "./voice-orb.css";
import type { EventEnvelope } from "@overseer/protocol";
import {
  activityForRealtimeEvent,
  advanceRealtimeResponse,
  createDesktopCommand,
  delegatedInstruction,
  operatorCancellation,
  type ControlIdentity,
  type RealtimeResponseState,
} from "./desktop-state.ts";
import { VoiceOrb, type VoiceOrbActivity, type VoiceOrbAudioBands } from "./voice-orb.ts";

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
const timeline = element<HTMLElement>("#timeline");
const taskForm = element<HTMLFormElement>("#task-form");
const taskInput = element<HTMLInputElement>("#task-input");
const questionForm = element<HTMLFormElement>("#question");
const questionFields = element<HTMLElement>("#question-fields");
const questionSubmit = element<HTMLButtonElement>("#question-submit");
const approval = element<HTMLElement>("#approval");
const approvalPrompt = element<HTMLElement>("#approval-prompt");
const approveButton = element<HTMLButtonElement>("#approval-approve");
const denyButton = element<HTMLButtonElement>("#approval-deny");
const orb = new VoiceOrb({ size: 248, label: "Overseer voice activity" }).mount(
  element("#orb-host"),
);

let identity: ControlIdentity | undefined;
let activeTaskId: string | undefined;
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
let activity: VoiceOrbActivity = "idle";
let peer: RTCPeerConnection | undefined;
let channel: RTCDataChannel | undefined;
let microphone: MediaStream | undefined;
let remoteAudio: HTMLAudioElement | undefined;
let audioContext: AudioContext | undefined;
let micAnalyser: AnalyserNode | undefined;
let outputAnalyser: AnalyserNode | undefined;
let analyserFrame: number | undefined;
let resolveControlReady: (() => void) | undefined;
let rejectControlReady: ((error: Error) => void) | undefined;
let lifecycleTask = Promise.resolve();
let controlCommandTask = Promise.resolve();
let realtimeResponse: RealtimeResponseState = { active: false, pending: false };
let toolResultResponsePending = false;
let toolResultResponseActive = false;
const toolCalls = new Map<string, Set<string>>();
const latestTaskText = new Map<string, string>();
const analyserBuffers = new WeakMap<AnalyserNode, Uint8Array<ArrayBuffer>>();

function setStatus(text: string) {
  statusLabel.textContent = text;
}

function setActivity(next: VoiceOrbActivity) {
  activity = next;
  activityLabel.textContent = running ? next : "Ready";
  orb.setState({ phase: running ? "active" : "inactive", activity: next });
}

function entry(label: string, text: string, kind: "voice" | "operator" | "error" = "voice") {
  timeline.querySelector(".empty")?.remove();
  const item = document.createElement("article");
  item.className = "entry";
  item.dataset.kind = kind;
  const heading = document.createElement("div");
  heading.className = "entry__label";
  heading.textContent = label;
  const content = document.createElement("div");
  content.className = "entry__text";
  content.textContent = text;
  item.append(heading, content);
  timeline.append(item);
  timeline.scrollTop = timeline.scrollHeight;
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
    for (const option of question.options) {
      const label = document.createElement("label");
      label.className = "question-option";
      const input = document.createElement("input");
      input.type = inputType;
      input.name = `question-${index}`;
      input.value = option.label;
      const text = document.createElement("span");
      text.textContent = option.description
        ? `${option.label} — ${option.description}`
        : option.label;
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
  orb.setAudioBands(frequencyBands(activity === "speaking" ? outputAnalyser : micAnalyser));
  analyserFrame = requestAnimationFrame(updateOrbAudio);
}

async function sendCommandNow(
  type: Parameters<typeof createDesktopCommand>[1],
  payload: Parameters<typeof createDesktopCommand>[2],
  taskId?: string,
) {
  if (!identity) throw new Error("Control session is not ready");
  let command = createDesktopCommand(identity, type, payload, taskId);
  let result = await window.overseer.control.send(command);
  if (result.sent || type === "ClientAck") return;
  if (!result.uncertain) throw new Error(result.reason ?? "Control command was not sent");

  await window.overseer.control.disconnect();
  identity = undefined;
  taskInput.disabled = true;
  const reconnectedIdentity = await startControl();
  result = await window.overseer.control.send(command);
  if (result.sent) return;
  if (!result.reason?.includes("Stale connection epoch"))
    throw new Error(result.reason ?? "Unable to reconcile control command");
  command = { ...command, connectionEpoch: reconnectedIdentity.connectionEpoch };
  result = await window.overseer.control.send(command);
  if (!result.sent) throw new Error(result.reason ?? "Control command retry failed");
}

function sendCommand(
  type: Parameters<typeof createDesktopCommand>[1],
  payload: Parameters<typeof createDesktopCommand>[2],
  taskId?: string,
): Promise<void> {
  const operation = controlCommandTask.then(() => sendCommandNow(type, payload, taskId));
  controlCommandTask = operation.catch(() => {});
  return operation;
}

async function delegate(instruction: string, callId?: string) {
  if (activeTaskId) throw new Error("The operator is already handling a task");
  const taskId = crypto.randomUUID();
  if (callId) toolCalls.set(taskId, new Set([callId]));
  activeTaskId = taskId;
  cancelButton.disabled = false;
  taskInput.disabled = true;
  entry("Operator", instruction, "operator");
  try {
    await sendCommand("TaskSteer", { instruction }, taskId);
  } catch (error) {
    toolCalls.delete(taskId);
    if (activeTaskId === taskId) activeTaskId = undefined;
    cancelButton.disabled = true;
    taskInput.disabled = !identity;
    throw error;
  }
}

async function cancelOperator(callId: string) {
  if (!activeTaskId) throw new Error("There is no active operator task to cancel");
  const taskId = activeTaskId;
  const calls = toolCalls.get(taskId) ?? new Set<string>();
  calls.add(callId);
  toolCalls.set(taskId, calls);
  try {
    await sendCommand("TaskCancel", { reason: "Cancelled by voice request" }, taskId);
  } catch (error) {
    calls.delete(callId);
    if (calls.size === 0) toolCalls.delete(taskId);
    throw error;
  }
}

function sendRealtimeToolOutputs(callIds: Iterable<string>, output: Record<string, unknown>) {
  if (!channel || channel.readyState !== "open") return;
  let sent = false;
  for (const callId of callIds) {
    sent = true;
    channel.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: callId, output: JSON.stringify(output) },
      }),
    );
  }
  if (!sent) return;
  const next = advanceRealtimeResponse(realtimeResponse, "tool-output");
  realtimeResponse = next.state;
  toolResultResponsePending = true;
  if (next.requestResponse) {
    toolResultResponsePending = false;
    toolResultResponseActive = true;
    channel.send(JSON.stringify({ type: "response.create" }));
  }
}

function sendToolResult(event: EventEnvelope) {
  if (!event.taskId) return;
  const callIds = toolCalls.get(event.taskId);
  if (!callIds) return;
  toolCalls.delete(event.taskId);
  const output: Record<string, unknown> | undefined =
    event.type === "TaskCompleted"
      ? { status: "completed", summary: event.payload.summary }
      : event.type === "TaskCancelled"
        ? { status: "cancelled", reason: event.payload.reason }
        : event.type === "TaskFailed"
          ? { status: "failed", message: event.payload.message }
          : undefined;
  if (!output) return;
  sendRealtimeToolOutputs(callIds, output);
}

function clearTaskState(taskId: string | undefined) {
  if (!taskId) return;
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
  taskInput.disabled = !identity;
}

function handleControlEvent(event: EventEnvelope) {
  localStorage.setItem("overseer.desktop.afterSequence", String(event.sequence));
  void sendCommand("ClientAck", { throughSequence: event.sequence }).catch(() => {});
  switch (event.type) {
    case "AssistantTurnFinal":
      if (event.taskId) latestTaskText.set(event.taskId, event.payload.text);
      entry("Operator", event.payload.text, "operator");
      break;
    case "TaskAccepted":
      activeTaskId = event.taskId;
      cancelButton.disabled = false;
      taskInput.disabled = true;
      entry("Task accepted", "OpenCode accepted the task", "operator");
      break;
    case "TaskProgress":
      entry("Progress", event.payload.message, "operator");
      break;
    case "TaskQuestion":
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
      if (event.taskId) {
        pendingApproval = { approvalId: event.payload.approvalId, taskId: event.taskId };
        approvalPrompt.textContent = event.payload.prompt;
        approval.dataset.visible = "true";
      }
      break;
    case "TaskCompleted":
      if (!event.taskId || event.payload.summary !== latestTaskText.get(event.taskId))
        entry("Completed", event.payload.summary ?? "Task completed", "operator");
      else entry("Completed", "Task completed", "operator");
      sendToolResult(event);
      clearTaskState(event.taskId);
      break;
    case "TaskFailed":
      entry("Task failed", event.payload.message, "error");
      sendToolResult(event);
      clearTaskState(event.taskId);
      break;
    case "TaskCancelled":
      entry("Cancelled", event.payload.reason ?? "Task cancelled", "operator");
      sendToolResult(event);
      clearTaskState(event.taskId);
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
      identity = {
        sessionId: String(message.sessionId),
        connectionEpoch: Number(message.connectionEpoch),
      };
      taskInput.disabled = false;
      resolveControlReady?.();
      resolveControlReady = undefined;
      rejectControlReady = undefined;
    } else if (message.type === "event") handleControlEvent(message.event as EventEnvelope);
    else if (message.type === "error") {
      const error = message.error as { message?: string } | undefined;
      const messageText = error?.message ?? "Control request failed";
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
  if (running) setStatus("Control disconnected");
});

function handleRealtime(raw: string) {
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return;
  }
  const type = typeof event.type === "string" ? event.type : "";
  if (type === "error") {
    const realtimeError = event.error as { message?: unknown } | undefined;
    entry(
      "Realtime error",
      typeof realtimeError?.message === "string"
        ? realtimeError.message
        : "Realtime request failed",
      "error",
    );
  }
  if (type === "input_audio_buffer.speech_started") {
    document.documentElement.dataset.harnessSpeechStarted = String(performance.now());
    document.documentElement.dataset.harnessSpeechStartedEpoch = String(Date.now());
  }
  if (type === "output_audio_buffer.cleared")
    document.documentElement.dataset.harnessAudioCleared = String(performance.now());
  if (type === "response.done") {
    const response = event.response as { status?: unknown } | undefined;
    if (typeof response?.status === "string")
      document.documentElement.dataset.harnessResponseStatus = response.status;
  }
  if (type === "response.created")
    realtimeResponse = advanceRealtimeResponse(realtimeResponse, "created").state;
  if (type === "response.done") {
    const next = advanceRealtimeResponse(realtimeResponse, "done");
    realtimeResponse = next.state;
    if (next.requestResponse && channel?.readyState === "open") {
      if (toolResultResponsePending) {
        toolResultResponsePending = false;
        toolResultResponseActive = true;
      }
      channel.send(JSON.stringify({ type: "response.create" }));
    }
  }
  const next = activityForRealtimeEvent(type, activity);
  if (next !== activity) {
    if (activity === "speaking" && type === "input_audio_buffer.speech_started") interruptSpeech();
    setActivity(next);
  }
  const tool = delegatedInstruction(event);
  if (tool)
    void delegate(tool.instruction, tool.callId).catch((error) => {
      showError(error);
      sendRealtimeToolOutputs([tool.callId], {
        status: "rejected",
        message: error instanceof Error ? error.message : "Operator delegation failed",
      });
    });
  const cancellation = operatorCancellation(event);
  if (cancellation)
    void cancelOperator(cancellation.callId).catch((error) => {
      showError(error);
      sendRealtimeToolOutputs([cancellation.callId], {
        status: "rejected",
        message: error instanceof Error ? error.message : "Operator cancellation failed",
      });
    });
  if (
    type === "conversation.item.input_audio_transcription.completed" &&
    typeof event.transcript === "string"
  )
    entry("You", event.transcript);
  if (type === "response.output_audio_transcript.done" && typeof event.transcript === "string")
    entry("Voice", event.transcript);
  if (type === "response.output_audio_transcript.done" && toolResultResponseActive) {
    document.documentElement.dataset.operatorResultSpoken = "true";
    document.documentElement.dataset.operatorResultSpokenAt = String(Date.now());
    toolResultResponseActive = false;
  }
}

function interruptSpeech() {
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

async function startControl(): Promise<ControlIdentity> {
  let sessionId =
    localStorage.getItem("overseer.desktop.sessionId") ?? `desktop-${crypto.randomUUID()}`;
  const clientId = localStorage.getItem("overseer.desktop.clientId") ?? crypto.randomUUID();
  const afterSequence = Number(localStorage.getItem("overseer.desktop.afterSequence") ?? "0");
  localStorage.setItem("overseer.desktop.sessionId", sessionId);
  localStorage.setItem("overseer.desktop.clientId", clientId);
  const connect = async (mode: "start" | "resume", cursor: number) => {
    const result = await window.overseer.control.connect({
      mode,
      sessionId,
      clientId,
      afterSequence: cursor,
    });
    if (!result.available) throw new Error(result.reason);
    await waitForControl();
    if (!identity) throw new Error("Control session did not provide an identity");
    return identity;
  };
  if (afterSequence === 0) {
    return await connect("start", 0);
  }
  try {
    return await connect("resume", afterSequence);
  } catch {
    await window.overseer.control.disconnect();
    identity = undefined;
    sessionId = `desktop-${crypto.randomUUID()}`;
    localStorage.setItem("overseer.desktop.sessionId", sessionId);
    localStorage.setItem("overseer.desktop.afterSequence", "0");
    return await connect("start", 0);
  }
}

async function startMedia() {
  microphone = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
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
  currentChannel.addEventListener("message", (event) => handleRealtime(String(event.data)));
  currentChannel.addEventListener("open", () => {
    setStatus("Voice connected");
    setActivity("listening");
  });
  currentChannel.addEventListener("close", () => {
    if (running) setStatus("Voice disconnected");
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
  await currentPeer.setRemoteDescription({ type: "answer", sdp: call.answerSdp });
  analyserFrame = requestAnimationFrame(updateOrbAudio);
}

async function stopSession() {
  running = false;
  if (analyserFrame !== undefined) cancelAnimationFrame(analyserFrame);
  analyserFrame = undefined;
  channel?.close();
  peer?.close();
  microphone?.getTracks().forEach((track) => track.stop());
  remoteAudio?.pause();
  remoteAudio?.removeAttribute("src");
  remoteAudio?.load();
  await audioContext?.close();
  await window.overseer.control.disconnect();
  peer = undefined;
  channel = undefined;
  microphone = undefined;
  remoteAudio = undefined;
  audioContext = undefined;
  micAnalyser = undefined;
  outputAnalyser = undefined;
  realtimeResponse = { active: false, pending: false };
  toolResultResponsePending = false;
  toolResultResponseActive = false;
  delete document.documentElement.dataset.operatorResultSpoken;
  delete document.documentElement.dataset.operatorResultSpokenAt;
  identity = undefined;
  taskInput.disabled = true;
  startButton.textContent = "Start voice";
  interruptButton.disabled = true;
  setStatus("Offline");
  setActivity("idle");
}

function showError(error: unknown) {
  const message = error instanceof Error ? error.message : "Unexpected desktop error";
  entry("Error", message, "error");
  setStatus("Needs attention");
}

async function toggleSession() {
  if (running) {
    await stopSession();
    return;
  }
  running = true;
  startButton.textContent = "End voice";
  interruptButton.disabled = false;
  setStatus("Connecting…");
  orb.setState({ phase: "starting", activity: "thinking" });
  try {
    await startControl();
    await startMedia();
  } catch (error) {
    showError(error);
    await stopSession();
  }
}

startButton.addEventListener("click", () => {
  lifecycleTask = lifecycleTask.then(toggleSession).catch(showError);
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
  taskInput.value = "";
  void delegate(instruction).catch(showError);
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
taskInput.disabled = true;
