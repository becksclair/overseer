// The desktop app's Electron main process: the window, the authenticated control-socket bridge to
// overseerd, the Gemini host, and the IPC the renderer calls.
import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  nativeTheme,
  powerMonitor,
  protocol,
  screen,
  session,
  shell,
  systemPreferences,
  type IpcMainInvokeEvent,
} from "electron";
import { registerChatAssets } from "./chat-assets.ts";
import { connectorEventSubscriptionPath } from "./plugin-events-ipc.ts";
import { handleMediapipeAssetRequest, resolveMediapipeWasmDirs } from "./mediapipe-assets.ts";
import { handleOnnxAssetRequest, resolveOnnxWasmDirs } from "./onnx-assets.ts";
import { version as appVersion } from "../../../package.json";
import { createGithubPreviewLookup } from "./github-preview.ts";
import { readLearningStatus } from "./learning-status.ts";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { handleDesktopMapAction } from "./desktop-map-actions.ts";
import { desktopCallDevice } from "./call-device.ts";
import { getMacLocation } from "./mac-location.ts";
import {
  captureDesktopRegionSnapshot,
  captureDesktopWindowSnapshot,
  listEligibleDesktopWindows,
  readDesktopSelectedText,
} from "./desktop-snapshot.ts";
import { parsePolicyFromEnv } from "./mac-snapshot.ts";
import os from "node:os";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import WebSocketClient from "ws";
import { createBoundedGeminiSocket } from "./gemini-main-host.ts";
import {
  DesktopGeminiCoordinator,
  GeminiContextSnapshotStage,
  type DesktopControlIdentity,
} from "./gemini-main-coordinator.ts";
import {
  installDesktopDisplayMediaHandler,
  isCurrentControlRecord,
  permitsDesktopMedia,
  requireDaemonGemini,
} from "./desktop-host-policy.ts";
import { createMainDisplayMediaCoordinator } from "./display-media-picker.ts";
import {
  clearScreenSharePreference,
  readScreenSharePreference,
  writeScreenSharePreference,
} from "./screen-share-preference.ts";
import {
  installVoiceBubble,
  type BubbleSnapshotState,
  type VoiceBubbleController,
} from "./voice-bubble-main.ts";
import { desktopDeliveryRoute, forwardStagedDesktopDelivery } from "./desktop-delivery-router.ts";
import {
  developmentRendererPage,
  permitsDevelopmentNavigation,
} from "./development-renderer-url.ts";
import { installCloseToTray, showDesktopWindow } from "./desktop-window-lifecycle.ts";
import { ownedControlTokenPath, startOwnedDaemon, type OwnedDaemon } from "./owned-daemon.ts";
import { installMacReleaseUpdater } from "./mac-release-updater.ts";
import { installLinuxReleaseUpdater } from "./linux-release-updater.ts";
import {
  createAutoUpdateCoordinator,
  isDaemonActivityIdle,
  isValidDesktopIdleSnapshot,
  type ReleaseUpdaterController,
} from "./auto-update-coordinator.ts";
import { resolveMicrophoneAccess } from "./microphone-access.ts";
import { resolveCameraAccess } from "./camera-access.ts";
import {
  deleteOwnerEmbedding,
  loadOwnerEmbedding,
  saveOwnerEmbedding,
  validateOwnerEmbedding,
} from "./camera-affect-owner-gate.ts";
import { requestCamera } from "./cam-kontrol.ts";
import { createCameraFollow } from "./camera-follow.ts";
import { createCameraHost, type CameraHost } from "./camera-host.ts";
import { withWebRtcWarpTrials } from "./webrtc-field-trials.ts";
import {
  attachmentSelectionError,
  attachmentUploadHeaders,
  uploadedAttachment,
} from "./attachment-policy.ts";
import {
  controlHttpBaseUrl as routedControlHttpBaseUrl,
  type DesktopControlRoute,
  BoundedResponseTooLargeError,
  readBoundedResponseText,
  resolveDesktopControlRoute,
} from "./control-routing.ts";
import { recordedTopicIpc } from "./recorded-topic-ipc.ts";
import {
  connectionPreferenceView,
  nextConnectionPreference,
  readConnectionPreference,
  writeConnectionPreference,
} from "./connection-preference.ts";
import {
  CLIENT_ANALYSIS_SWAP_CANCELLED_TYPE,
  CLIENT_COMPUTER_USE_TYPE,
  CLIENT_DESKTOP_SPEECH_TYPE,
  CLIENT_LIVE_VIDEO_STATS_TYPE,
  resolveBubbleCompactFromControlMessage,
  validateClientAnalysisSwapCancelledMessage,
  validateClientComputerUseMessage,
  validateClientDesktopSpeechMessage,
  validateClientLiveVideoStatsMessage,
} from "./main-runtime-computer-use.ts";
import { validateDesktopAnalysisSelectMessage } from "./analysis-mode-ui.ts";
import {
  btwAskCommandSchema,
  btwCancelCommandSchema,
  isSafePluginAuthorizationUrl,
  marketplaceIdSchema,
  OPENAI_WEBRTC_DATA_CHANNEL_ID,
  operatorModelChoiceSchema,
  PhoneDecisionReplyRequestSchema,
  PhoneInboxSnapshotSchema,
  problemReportRequestSchema,
  problemReportResultSchema,
  parseClientDeliveryControlServerMessage,
  reminderAckPath,
  reminderResumeRequest,
  type ClientDelivery,
  type ClientDeliveryReceipt,
  type GeminiControlClientMessage,
} from "@overseer/protocol";

type ControlSendResult = {
  sent: boolean;
  duplicate?: boolean;
  outcome?: unknown;
  uncertain?: boolean;
  reason?: string;
};

type PendingControlCommand = {
  resolve(result: ControlSendResult): void;
  timer: ReturnType<typeof setTimeout>;
};

type ControlSocketRecord = {
  socket: WebSocketClient;
  clientId: string;
  ownedDesktop: boolean;
  pending: Map<string, PendingControlCommand>;
  identity?: DesktopControlIdentity;
  openaiDataChannelId?: number;
  pendingGeminiSessionRaw: string | undefined;
};

type ControlHttpResult =
  | { available: true; body: unknown }
  | { available: false; reason: string; status?: number; code?: unknown; body?: unknown };

type ControlHttpInit = Omit<RequestInit, "body"> & {
  body?: RequestInit["body"] | ReturnType<typeof createReadStream>;
  duplex?: "half";
};

/** A camera request that has not been answered by now is a lost frame, well inside the 5 s limit. */
const CAMERA_REQUEST_TIMEOUT_MS = 3_000;

async function readFirstModelFile(
  candidates: ReadonlyArray<string | undefined>,
): Promise<{ bytes: Uint8Array; name: string } | undefined> {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const bytes = await readFile(candidate);
      return {
        bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        name: path.basename(candidate),
      };
    } catch {
      // Try next local model path.
    }
  }
  return undefined;
}

if (process.platform === "linux") {
  // Set reverse-DNS XDG app identity before app ready so Wayland app_id, audio managers,
  // LauncherEntry D-Bus, and xdg-desktop-portal (GlobalShortcuts) resolve Overseer cleanly.
  app.setDesktopName("com.heliasar.overseer");
}

function resolveOwnedDaemonExecutable(): string | undefined {
  if (!app.isPackaged) return undefined;
  if (process.platform === "darwin") {
    return path.join(process.resourcesPath, "..", "Helpers", "overseerd");
  }
  if (process.platform === "linux") {
    const candidates = [
      path.join(process.resourcesPath, "overseerd"),
      path.join(process.resourcesPath, "..", "Helpers", "overseerd"),
    ];
    return candidates.find((candidate) => existsSync(candidate));
  }
  return undefined;
}

const isSupportedDesktop = process.platform === "darwin" || process.platform === "linux";
const packagedDesktop = isSupportedDesktop && app.isPackaged;
const ownedDaemonExecutable = resolveOwnedDaemonExecutable();
const primaryInstance = !packagedDesktop || app.requestSingleInstanceLock();
const daemonDirectory = path.join(os.homedir(), ".overseer");
let enrollmentWrite = Promise.resolve();
function changeEnrollment(change: () => Promise<void>) {
  const pending = enrollmentWrite.then(change);
  enrollmentWrite = pending.catch(() => {});
  return pending.then(
    async () => {
      if (!ownsDaemon) return { ok: true };
      const result = await controlHttpRequest("/v1/camera/owner-profile/changed", {
        method: "POST",
        headers: daemon ? { "X-Overseer-Desktop-Instance": daemon.desktopInstance } : {},
      });
      return { ok: true, notificationFailed: !result.available };
    },
    () => ({ ok: false }),
  );
}
// Chosen in settings and applied by relaunching. A source launch's OVERSEER_CONTROL_URL wins;
// the packaged app ignores that variable, as it always has.
const connectionPreference = readConnectionPreference(daemonDirectory);
const preferenceApplies = packagedDesktop || !process.env.OVERSEER_CONTROL_URL;
const remoteRoute =
  preferenceApplies && connectionPreference.mode === "remote"
    ? { url: connectionPreference.url, token: connectionPreference.token }
    : undefined;
// A damaged saved choice routes nowhere until it is fixed in settings, rather than silently
// switching to the bundled service.
const unusablePreference = preferenceApplies && connectionPreference.mode === "unusable";
// A remote overseerd runs and is stopped by its own host; this app never starts or stops it.
const ownsDaemon =
  packagedDesktop && Boolean(ownedDaemonExecutable) && connectionPreference.mode === "local";
let daemonEnvironment = ownsDaemon && primaryInstance ? { ...process.env } : undefined;
let daemon: OwnedDaemon | undefined;
let ownedRoute: DesktopControlRoute | undefined;
let quitting = false;

// Pass shell credentials only to the daemon. Chromium and renderer subprocesses inherit the scrubbed environment.
const launchOpenAiKey = process.env.OPENAI_API_KEY;
delete process.env.OPENAI_API_KEY;

protocol.registerSchemesAsPrivileged([
  { scheme: "overseer-asset", privileges: { standard: true, secure: true, stream: true } },
  {
    scheme: "overseer-mediapipe",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
  {
    scheme: "overseer-onnx",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
const fieldTrials = app.commandLine.getSwitchValue("force-fieldtrials");
const warpTrials = withWebRtcWarpTrials(fieldTrials);
if (warpTrials !== fieldTrials) app.commandLine.appendSwitch("force-fieldtrials", warpTrials);

const controlSockets = new Map<number, ControlSocketRecord>();
const bubbleByWindow = new Map<number, VoiceBubbleController>();
const snapshotUiByWindow = new Map<
  number,
  {
    fromDesktopPage(event: IpcMainInvokeEvent): boolean;
    reset(): void;
    generation(): number;
    nextCapture(): number;
    displayCapture(sequence: number, appName: string): void;
  }
>();
// Each window's open camera session, so a closing connection or window can end it.
const cameraByWindow = new Map<number, CameraHost>();
const openFile = promisify(execFile);
const desktopMapHost = {
  systemVersion: process.getSystemVersion(),
  getLocation: (kind: "location" | "local_context") =>
    process.platform === "darwin"
      ? getMacLocation(kind)
      : Promise.resolve({
          status: "unavailable" as const,
          message: "Location services are currently unavailable on this Linux desktop.",
        }),
  openExternal: (url: string) => shell.openExternal(url),
  openAppleMaps: async (url: string) => {
    if (process.platform === "darwin") {
      await openFile("/usr/bin/open", ["-b", "com.apple.Maps", url]);
      return;
    }
    await shell.openExternal(url);
  },
};
// Browsing history disconnects the control socket after replay. Its media stays readable.
let displayedSessionId: string | undefined;
let activeRegionCaptureHandler:
  | (() => Promise<{ available: boolean; reason?: string }>)
  | undefined;
const geminiContextStage = new GeminiContextSnapshotStage();

function settlePending(record: ControlSocketRecord, result: ControlSendResult) {
  for (const pending of record.pending.values()) {
    clearTimeout(pending.timer);
    pending.resolve(result);
  }
  record.pending.clear();
}

async function captureConversationDesignQa(window: BrowserWindow) {
  const output = process.env.OVERSEER_DESIGN_QA_OUTPUT;
  if (!output) throw new Error("OVERSEER_DESIGN_QA_OUTPUT is required");
  const width = Number(process.env.OVERSEER_DESIGN_QA_WIDTH ?? 520);
  const height = Number(process.env.OVERSEER_DESIGN_QA_HEIGHT ?? 720);
  window.setContentSize(width, height);
  await window.webContents.executeJavaScript(`
    window.__overseerDesignQaErrors = [];
    window.addEventListener('error', (event) => window.__overseerDesignQaErrors.push(String(event.error ?? event.message)));
    window.addEventListener('unhandledrejection', (event) => window.__overseerDesignQaErrors.push(String(event.reason)));
  `);
  const base = {
    protocolVersion: 1,
    sessionId: "design-qa-session",
    provider: "openai",
    connectionEpoch: 1,
    source: "operator",
    ingestionPolicy: "eligible",
    createdAt: "2026-08-01T12:00:00.000Z",
    taskId: "design-qa-task",
  };
  const events = [
    {
      ...base,
      eventId: "accepted",
      sequence: 1,
      type: "TaskAccepted",
      payload: {
        title: "Streaming scroll",
        submission: {
          text: "The streaming reply keeps making the whole thread jump around.",
          attachments: [],
        },
      },
    },
    {
      ...base,
      eventId: "progress",
      sequence: 2,
      type: "TaskProgress",
      payload: { message: "Inspecting the transcript scroll boundary" },
    },
    {
      ...base,
      eventId: "answer",
      sequence: 3,
      type: "AssistantTurnFinal",
      payload: {
        turnId: "answer-turn",
        text: "That is the classic streaming scroll problem. Auto-scroll only while the reader is already at the bottom; the moment they scroll up, preserve their position and reveal a jump-to-latest control.",
      },
    },
    {
      ...base,
      eventId: "completed",
      sequence: 4,
      type: "TaskCompleted",
      payload: { summary: "Task completed" },
    },
  ];
  for (const event of events) {
    window.webContents.send("control-message", JSON.stringify({ type: "event", event }));
    await new Promise((resolve) => setTimeout(resolve, 35));
  }
  await window.webContents.executeJavaScript(`(() => {
    const input = document.querySelector('#task-input');
    input.disabled = false;
    input.value = 'Okay, but what happens when a new message arrives?';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#add-attachment').disabled = false;
    document.querySelector('#send-task').disabled = false;
    document.querySelector('#timeline').scrollTop = document.querySelector('#timeline').scrollHeight;
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, (await window.webContents.capturePage()).toPNG());
  const extension = path.extname(output);
  const chatOutput = `${output.slice(0, -extension.length)}-chat${extension}`;
  await window.webContents.executeJavaScript(
    'document.querySelector("#chat-drawer-toggle").click()',
  );
  await new Promise((resolve) => setTimeout(resolve, 260));
  await window.webContents.executeJavaScript('document.querySelector("#timeline").scrollTop = 0');
  await writeFile(chatOutput, (await window.webContents.capturePage()).toPNG());
  await window.webContents.executeJavaScript(`(() => {
    const drawerRect = document.querySelector('#chat-drawer').getBoundingClientRect();
    const gripRect = document.querySelector('.chat-drawer__grip').getBoundingClientRect();
    const firstEntryRect = document.querySelector('.chat-row').getBoundingClientRect();
    window.__overseerHandleGeometry = {
      top: gripRect.top - drawerRect.top,
      bottom: firstEntryRect.top - gripRect.bottom,
    };
  })()`);
  for (let index = 0; index < 6; index += 1)
    window.webContents.send(
      "control-message",
      JSON.stringify({
        type: "event",
        event: {
          ...base,
          eventId: `overflow-${index}`,
          sequence: 5 + index,
          type: "AssistantTurnFinal",
          payload: {
            turnId: `overflow-turn-${index}`,
            text: `Earlier reply ${index + 1}. A reader can scroll back to this answer while later work arrives.`,
          },
        },
      }),
    );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const beforeAppend = await window.webContents.executeJavaScript(`(() => {
    const timeline = document.querySelector('#timeline');
    document.querySelector('#jump-latest').click();
    // Exercise the ordering where the next reply reaches React before the scroll listener.
    timeline.addEventListener('scroll', event => event.stopImmediatePropagation(), { capture: true, once: true });
    timeline.scrollTop = 0;
    return { top: timeline.scrollTop, scrollHeight: timeline.scrollHeight, clientHeight: timeline.clientHeight };
  })()`);
  window.webContents.send(
    "control-message",
    JSON.stringify({
      type: "event",
      event: {
        ...base,
        eventId: "later-progress",
        sequence: 11,
        type: "TaskProgress",
        payload: { message: "A later streamed update" },
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const interactions = await window.webContents.executeJavaScript(`(async () => {
    const timeline = document.querySelector('#timeline');
    const jump = document.querySelector('#jump-latest');
    const preserved = timeline.scrollTop === ${beforeAppend.top} && !jump.hidden;
    jump.click();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const jumped = jump.hidden && timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <= 32;
    const input = document.querySelector('#task-input');
    const compactComposerHeight = document.querySelector('#task-form').getBoundingClientRect().height;
    input.value = 'one line';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const oneLineHeight = input.getBoundingClientRect().height;
    input.value = '1\\n2\\n3\\n4\\n5\\n6\\n7\\n8';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const cappedHeight = input.getBoundingClientRect().height;
    const addRect = document.querySelector('#add-attachment').getBoundingClientRect();
    const sendRect = document.querySelector('#send-task').getBoundingClientRect();
    const composerRect = document.querySelector('#task-form').getBoundingClientRect();
    const headerRect = document.querySelector('.topbar').getBoundingClientRect();
    const brandRect = document.querySelector('.brand strong').getBoundingClientRect();
    const statusRect = document.querySelector('#connection-status').getBoundingClientRect();
    const navigationRect = document.querySelector('.app-chrome').getBoundingClientRect();
    const expandedHit = document.elementFromPoint(addRect.left - 6, addRect.top + addRect.height / 2);
    return {
      drawerOpen: document.querySelector('#chat-drawer').dataset.open === 'true',
      preserved,
      jumped,
      controlsBottomAligned: Math.abs(addRect.bottom - sendRect.bottom) < 1,
      controlsNearComposerBottom: composerRect.bottom - addRect.bottom <= 16,
      compactComposer: compactComposerHeight <= 118,
      compactHeader: headerRect.height <= 60,
      headerVerticallyAligned:
        Math.max(
          Math.abs((brandRect.top + brandRect.bottom - navigationRect.top - navigationRect.bottom) / 2),
          Math.abs((statusRect.top + statusRect.bottom - navigationRect.top - navigationRect.bottom) / 2)
        ) <= 1,
      minimalDrawerChrome:
        !document.querySelector('.chat-drawer__title') &&
        getComputedStyle(timeline).borderTopWidth === '0px',
      handleTopPadding: window.__overseerHandleGeometry.top,
      handleBottomPadding: window.__overseerHandleGeometry.bottom,
      balancedHandlePadding:
        Math.abs(
          window.__overseerHandleGeometry.top - window.__overseerHandleGeometry.bottom
        ) <= 2,
      expandedTouchTarget: expandedHit?.closest('#add-attachment') !== null,
      textareaGrew: cappedHeight > oneLineHeight,
      textareaCapped: cappedHeight <= (parseFloat(getComputedStyle(input).lineHeight) * 6 + 22),
      errors: window.__overseerDesignQaErrors,
    };
  })()`);
  console.log(JSON.stringify({ output, chatOutput, width, height, interactions }));
  if (!interactions.preserved || !interactions.jumped)
    throw new Error(
      "Chat drawer lost its reading position or failed to return to the latest reply",
    );
  app.quit();
}

function closeControl(webContentsId: number) {
  geminiContextStage.clear(webContentsId);
  // The camera belongs to the connection it began on.
  void cameraByWindow.get(webContentsId)?.stop("connection-changed");
  const record = controlSockets.get(webContentsId);
  controlSockets.delete(webContentsId);
  if (!record) return;
  settlePending(record, {
    sent: false,
    uncertain: true,
    reason: "control connection closed before acknowledgement",
  });
  if (record.socket.readyState < WebSocketClient.CLOSING)
    record.socket.close(1000, "client closed");
  snapshotUiByWindow.get(webContentsId)?.reset();
  bubbleByWindow.get(webContentsId)?.setCompact(false);
}

function closeGemini(webContentsId: number) {
  geminiCoordinator.close(webContentsId);
}

function sendGeminiControl(webContentsId: number, message: GeminiControlClientMessage) {
  const record = controlSockets.get(webContentsId);
  if (!record || record.socket.readyState !== WebSocketClient.OPEN || !record.identity)
    return false;
  const payload = JSON.stringify(message);
  if (payload.length > 256 * 1024) return false;
  try {
    record.socket.send(payload);
    return true;
  } catch {
    return false;
  }
}

const geminiCoordinator = new DesktopGeminiCoordinator({
  environment: process.env,
  socketFactory: (url) =>
    createBoundedGeminiSocket(
      new WebSocketClient(url, {
        handshakeTimeout: 8_000,
        maxPayload: 1024 * 1024,
      }),
    ),
  currentControlIdentity: (webContentsId) => controlSockets.get(webContentsId)?.identity,
  sendControl: sendGeminiControl,
  createLogicalCallId: () => crypto.randomUUID(),
  consumeStagedContextSnapshot: (webContentsId, identity) =>
    geminiContextStage.consume(webContentsId, identity),
  clearStagedContextSnapshot: (webContentsId) => geminiContextStage.clear(webContentsId),
});

function controlRoute() {
  if (remoteRoute) return remoteRoute;
  if (unusablePreference)
    throw new Error(
      "The saved service connection can't be used. Choose one in Service connection.",
    );
  if (ownsDaemon) {
    if (!ownedRoute) throw new Error("The bundled overseerd is unavailable.");
    return ownedRoute;
  }
  return resolveDesktopControlRoute(
    process.env,
    (port) =>
      readControlTokenFile(ownedControlTokenPath(daemonDirectory, port)) || readControlTokenFile(),
  );
}

/** The daemon's owner-only control token, shared with this app for a Finder launch. */
function readControlTokenFile(
  tokenPath = path.join(daemonDirectory, "control-token"),
): string | undefined {
  try {
    return readFileSync(tokenPath, "utf8").trim();
  } catch {
    return undefined;
  }
}

function selftestPhoneCallMetadata(): Record<string, string> {
  if (!process.argv.includes("--synthetic-mic")) return {};
  if (process.env.OVERSEER_SELFTEST_SESSION_CHANNEL !== "phone_call") return {};
  const meta: Record<string, string> = { sessionChannel: "phone_call" };
  if (process.env.OVERSEER_SELFTEST_CALLER_NUMBER) {
    meta.callerNumber = process.env.OVERSEER_SELFTEST_CALLER_NUMBER;
  }
  if (
    process.env.OVERSEER_SELFTEST_CALL_DIRECTION === "inbound" ||
    process.env.OVERSEER_SELFTEST_CALL_DIRECTION === "outbound"
  ) {
    meta.callDirection = process.env.OVERSEER_SELFTEST_CALL_DIRECTION;
  }
  if (process.env.OVERSEER_SELFTEST_OUTBOUND_BRIEF) {
    meta.outboundBrief = process.env.OVERSEER_SELFTEST_OUTBOUND_BRIEF;
  }
  return meta;
}

function controlUrl() {
  return controlRoute().url;
}

function controlToken() {
  return controlRoute().token;
}

function controlHttpUrl() {
  const url = new URL(controlUrl());
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = "/v1/openai/calls";
  url.search = "";
  return url.toString();
}

function controlHttpBaseUrl() {
  return routedControlHttpBaseUrl(controlRoute());
}

async function controlHealth() {
  try {
    const response = await fetch(new URL("/health", controlHttpBaseUrl()), {
      redirect: "error",
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) return { online: false };
    const body = await response.json();
    if (body?.ok !== true) return { online: false };
    // /health is public; online also means this app's token is still accepted.
    const authorized = await controlHttpRequest("/v1/settings/defaults", {
      signal: AbortSignal.timeout(2_000),
    });
    return { online: authorized.available };
  } catch {
    return { online: false };
  }
}

async function controlHttpRequest(
  endpointPath: string,
  options: ControlHttpInit = {},
  onUnconfirmed?: () => ControlHttpResult,
): Promise<ControlHttpResult> {
  let token;
  try {
    token = controlToken();
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (!token)
    return {
      available: false,
      reason: "No control token: start overseerd once, or set OVERSEER_CONTROL_TOKEN",
    };
  let response: Response | undefined;
  let text: string;
  try {
    const url = new URL(endpointPath, controlHttpBaseUrl());
    const headers = new Headers(options.headers);
    headers.set("Authorization", `Bearer ${token}`);
    response = await fetch(url, {
      ...(options as RequestInit),
      headers,
      // The token is bound to this destination; never let a redirect carry it elsewhere.
      redirect: "error",
      signal: options.signal ?? AbortSignal.timeout(10_000),
    });
    text = await response.text();
  } catch (error) {
    if (onUnconfirmed && (!response || response.ok)) return onUnconfirmed();
    return {
      available: false,
      reason: error instanceof Error ? error.message : "control request failed",
    };
  }
  let body: { error?: { code?: unknown; message?: string } } | undefined;
  try {
    body = text ? (JSON.parse(text) as typeof body) : undefined;
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    return {
      available: false,
      status: response.status,
      code: body?.error?.code,
      reason: body?.error?.message ?? `control HTTP ${response.status}`,
      ...(body !== undefined ? { body } : {}),
    };
  }
  return { available: true, body };
}

function parsePhoneInboxItemRequest(body: unknown) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "itemId") return undefined;
  const parsed = PhoneInboxSnapshotSchema.shape.items.element.shape.itemId.safeParse(
    (body as { itemId?: unknown }).itemId,
  );
  return parsed.success ? { itemId: parsed.data } : undefined;
}

// Match the renderer canvas while its stylesheet loads.
function canvasColor() {
  return nativeTheme.shouldUseDarkColors ? "#12111a" : "#fbf6f0";
}

function windowControls() {
  return {
    color: "#00000000",
    symbolColor: nativeTheme.shouldUseDarkColors ? "#fffaff" : "#281b32",
    height: 52,
  };
}

function createWindow() {
  const appPath = app.getAppPath();
  const sourceRoot = path.basename(appPath) === "dist" ? path.dirname(appPath) : appPath;
  const bundleRoot = path.join(sourceRoot, "dist");
  if (!app.isPackaged) app.dock?.setIcon(path.join(bundleRoot, "dock-icon.png"));
  const developmentUrl = developmentRendererPage("renderer.html");
  const offscreen =
    !app.isPackaged &&
    process.argv.includes("--synthetic-mic") &&
    process.argv.includes("--offscreen-lab");
  const window = new BrowserWindow({
    show: !offscreen,
    width: 520,
    height: 720,
    minWidth: 420,
    minHeight: 600,
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hiddenInset",
          titleBarOverlay: true,
          trafficLightPosition: { x: 16, y: 19 },
        }
      : {
          titleBarStyle: "hidden",
          titleBarOverlay: windowControls(),
        }),
    backgroundColor: canvasColor(),
    icon: path.join(bundleRoot, "app-icon.png"),
    webPreferences: {
      ...(offscreen ? { offscreen: true, backgroundThrottling: false } : {}),
      preload: path.join(bundleRoot, "preload.cjs"),
      additionalArguments: ownsDaemon ? ["--overseer-local-commands"] : [],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const ownerWebContentsId = window.webContents.id;
  const updateCanvasColor = () => {
    window.setBackgroundColor(canvasColor());
    if (process.platform !== "darwin") window.setTitleBarOverlay(windowControls());
  };
  const rendererPage = developmentUrl ?? pathToFileURL(path.join(sourceRoot, "renderer.html")).href;
  const fromDesktopPage = (event: IpcMainInvokeEvent) =>
    event.senderFrame === window.webContents.mainFrame &&
    event.senderFrame.url.split(/[?#]/, 1)[0] === rendererPage;
  if (ownsDaemon) {
    window.webContents.ipc.handle("desktop-commands", async (event, id?: unknown) => {
      if (!fromDesktopPage(event) || !ownedDaemonExecutable) return null;
      const args = ["plugins", "desktop-commands"];
      if (id !== undefined) {
        if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) return null;
        args.push(id);
      }
      try {
        const { stdout } = await openFile(ownedDaemonExecutable, args, {
          env: { HOME: os.homedir() },
          cwd: "/",
          timeout: 5000,
          maxBuffer: 65536,
        });
        return JSON.parse(stdout);
      } catch {
        return null;
      }
    });
    window.webContents.ipc.handle("desktop-eligible-windows", async (event) => {
      if (!fromDesktopPage(event))
        return {
          status: "unavailable" as const,
          reason: "forbidden",
          message: "Window list must come from the desktop window.",
        };
      return listEligibleDesktopWindows({
        bundleRoot,
        excludePid: process.pid,
        policy: parsePolicyFromEnv(process.env),
      });
    });
  }
  const githubPreview = createGithubPreviewLookup();
  window.webContents.ipc.handle("github-preview", (event, href) => {
    if (!fromDesktopPage(event)) return null;
    return githubPreview(href);
  });
  window.webContents.ipc.handle("learning-status", (event) =>
    fromDesktopPage(event)
      ? readLearningStatus((endpoint) => controlHttpRequest(endpoint))
      : { available: false },
  );
  // Return failures as values: errors thrown from a handler reach the renderer prefixed with
  // Electron's "Error invoking remote method" text.
  const notFromDesktop = { available: false, reason: "Report must come from the desktop window" };
  const unexpectedReply = { available: false, reason: "Overseer returned an unexpected reply" };
  window.webContents.ipc.handle("problem-report-default-model", async (event) => {
    if (!fromDesktopPage(event)) return notFromDesktop;
    const result = await controlHttpRequest("/v1/problem-reports/default-model");
    if (!result.available) return result;
    const parsed = operatorModelChoiceSchema.safeParse(result.body);
    return parsed.success ? { available: true, body: parsed.data } : unexpectedReply;
  });
  window.webContents.ipc.handle("problem-report-send", async (event, input) => {
    if (!fromDesktopPage(event)) return notFromDesktop;
    const report = problemReportRequestSchema.safeParse({
      ...input,
      platform: "desktop",
      appVersion,
    });
    if (!report.success) return { available: false, reason: "Invalid problem report." };
    const result = await controlHttpRequest("/v1/problem-reports", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(report.data),
      signal: AbortSignal.timeout(120_000),
    });
    if (!result.available) return result;
    const parsed = problemReportResultSchema.safeParse(result.body);
    return parsed.success ? { available: true, body: parsed.data } : unexpectedReply;
  });
  nativeTheme.on("updated", updateCanvasColor);
  window.once("closed", () => nativeTheme.off("updated", updateCanvasColor));
  if (packagedDesktop) app.on("second-instance", () => showDesktopWindow(window));
  const allowClose = installCloseToTray(app, window);
  window.webContents.ipc.handle("app-version", (event) =>
    fromDesktopPage(event) ? (app.isPackaged ? app.getVersion() : appVersion) : "",
  );
  let releaseUpdater: ReleaseUpdaterController | undefined;
  const autoUpdateCoordinator = createAutoUpdateCoordinator({
    checkForUpdates: () => releaseUpdater?.check(),
    installUpdate: () => releaseUpdater?.install(),
    ...(ownsDaemon
      ? {
          isDaemonIdle: async () => {
            const [activeCall, deviceActivity] = await Promise.all([
              controlHttpRequest("/v1/phone-line/active-call", {
                signal: AbortSignal.timeout(3_000),
              }),
              controlHttpRequest("/v1/android/devices/activity", {
                signal: AbortSignal.timeout(3_000),
              }),
            ]);
            if (!activeCall.available || !deviceActivity.available) return false;
            return isDaemonActivityIdle(activeCall.body, deviceActivity.body);
          },
        }
      : {}),
  });
  releaseUpdater =
    installMacReleaseUpdater(window, allowClose, stopDaemon, {
      onState: (state) => autoUpdateCoordinator.setUpdateState(state),
    }) ??
    installLinuxReleaseUpdater(
      window,
      allowClose,
      stopDaemon,
      { app, ipcMain },
      { onState: (state) => autoUpdateCoordinator.setUpdateState(state) },
    );
  const syncAutoUpdateWindowState = () => {
    const hidden =
      window.isDestroyed() || !window.isVisible() || window.isMinimized() || !window.isFocused();
    autoUpdateCoordinator.setWindowHidden(hidden);
  };
  const onIdleReport = (event: Electron.IpcMainEvent, raw: unknown) => {
    if (
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      !isValidDesktopIdleSnapshot(raw)
    ) {
      return;
    }
    autoUpdateCoordinator.setRendererIdle(raw);
  };
  const onUserActivity = (event: Electron.IpcMainEvent) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
      return;
    }
    autoUpdateCoordinator.noteUserActivity();
  };
  const onPowerResume = () => autoUpdateCoordinator.requestOpportunisticCheck();
  const onWindowHidden = () => {
    syncAutoUpdateWindowState();
    autoUpdateCoordinator.requestOpportunisticCheck();
  };
  window.webContents.ipc.on("release-update-idle-state", onIdleReport);
  window.webContents.ipc.on("release-update-user-activity", onUserActivity);
  window.on("hide", onWindowHidden);
  window.on("minimize", onWindowHidden);
  window.on("blur", syncAutoUpdateWindowState);
  window.on("show", syncAutoUpdateWindowState);
  window.on("restore", syncAutoUpdateWindowState);
  window.on("focus", syncAutoUpdateWindowState);
  powerMonitor.on("resume", onPowerResume);
  syncAutoUpdateWindowState();
  const disposeAutoUpdater = () => {
    autoUpdateCoordinator.dispose();
    powerMonitor.off("resume", onPowerResume);
  };
  app.once("will-quit", disposeAutoUpdater);
  window.once("closed", disposeAutoUpdater);
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) =>
    permitsDesktopMedia(ownerWebContentsId, webContents?.id, permission, requestingOrigin),
  );
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) =>
    callback(
      permitsDesktopMedia(
        ownerWebContentsId,
        webContents.id,
        permission,
        details.requestingUrl,
        "mediaTypes" in details ? details.mediaTypes : undefined,
      ),
    ),
  );
  const displayMediaCoordinator = createMainDisplayMediaCoordinator({
    isWindowDestroyed: () => window.isDestroyed() || window.webContents.isDestroyed(),
    platform: process.platform,
    getScreenAccessStatus: () => systemPreferences.getMediaAccessStatus("screen"),
    getSources: (opts) => desktopCapturer.getSources(opts),
    readPreference: () => readScreenSharePreference(daemonDirectory),
    writePreference: (preference) => writeScreenSharePreference(daemonDirectory, preference),
    clearPreference: () => clearScreenSharePreference(daemonDirectory),
    notifySourceGranted: (source) => window.webContents.send("screen-share-source-granted", source),
    notifyPermissionDenied: (reason) =>
      window.webContents.send("screen-share-permission-denied", { reason }),
    notifyNeedsSourceChoice: (sources) =>
      window.webContents.send("screen-share-needs-choice", { sources }),
  });
  const stopScreenShareForWindow = (reason: "window-closed" | "system") => {
    displayMediaCoordinator.clearActiveSource();
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      try {
        window.webContents.send("screen-share-stop", { reason });
      } catch {
        // Renderer may already be tearing down.
      }
    }
  };
  window.webContents.ipc.handle("screen-share-list-sources", (event) =>
    fromDesktopPage(event)
      ? displayMediaCoordinator.listSources()
      : {
          available: false,
          sources: [],
          activeSourceId: null,
          preferredSource: null,
          reason: "Screen share source list must come from the desktop window.",
        },
  );
  window.webContents.ipc.handle("screen-share-select-source", (event, payload) =>
    fromDesktopPage(event)
      ? displayMediaCoordinator.selectSource(payload)
      : { ok: false, reason: "Screen share selection must come from the desktop window." },
  );
  window.webContents.ipc.handle("screen-share-prepare-ambient", (event) => {
    if (!fromDesktopPage(event)) return false;
    displayMediaCoordinator.prepareAmbientShare();
    return true;
  });
  window.webContents.ipc.handle("screen-share-cancel-switch", (event) => {
    if (!fromDesktopPage(event)) return false;
    displayMediaCoordinator.cancelPendingSwitch();
    return true;
  });
  window.webContents.ipc.handle("screen-share-commit-source", (event) => {
    if (!fromDesktopPage(event)) return false;
    return displayMediaCoordinator.commitGrantedSource();
  });
  window.webContents.ipc.handle("screen-share-discard-pending-grant", (event) => {
    if (!fromDesktopPage(event)) return false;
    displayMediaCoordinator.discardPendingGrant();
    return true;
  });
  window.webContents.ipc.handle("screen-share-stopped", (event) => {
    if (!fromDesktopPage(event)) return false;
    displayMediaCoordinator.clearActiveSource();
    return true;
  });
  window.on("close", (event) => {
    if (event.defaultPrevented) {
      displayMediaCoordinator.invalidatePendingSwitch();
      return;
    }
    stopScreenShareForWindow("window-closed");
  });
  window.on("hide", () => {
    displayMediaCoordinator.invalidatePendingSwitch();
  });
  const stopScreenShareOnQuit = () => stopScreenShareForWindow("window-closed");
  app.on("before-quit", stopScreenShareOnQuit);
  window.once("closed", () => {
    app.off("before-quit", stopScreenShareOnQuit);
    displayMediaCoordinator.clearActiveSource();
  });
  installDesktopDisplayMediaHandler(session.defaultSession, {
    getMainFrame: () => (window.isDestroyed() ? null : window.webContents.mainFrame),
    expectedRendererUrl: rendererPage,
    isWindowDestroyed: () => window.isDestroyed() || window.webContents.isDestroyed(),
    platform: process.platform,
    getScreenAccessStatus: () => systemPreferences.getMediaAccessStatus("screen"),
    getSources: (opts) => desktopCapturer.getSources(opts),
    consumeDisplayMediaRequest: () => displayMediaCoordinator.consumeDisplayMediaRequest(),
    getPreferredSource: () => displayMediaCoordinator.getPreferredSource(),
    getFocusedDisplayId: () => {
      try {
        return String(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id);
      } catch {
        return undefined;
      }
    },
    getPrimaryDisplayId: () => {
      try {
        return String(screen.getPrimaryDisplay().id);
      } catch {
        return undefined;
      }
    },
    onSourceGranted: (source, details) =>
      displayMediaCoordinator.recordSourceGranted(source, details),
    onPermissionDenied: (reason) => displayMediaCoordinator.reportPermissionDenied(reason),
    onNeedsSourceChoice: (sources) => displayMediaCoordinator.reportNeedsSourceChoice(sources),
  });
  let bubbleController: VoiceBubbleController | undefined;
  let snapshotClearTimer: ReturnType<typeof setTimeout> | undefined;
  let retainedSnapshotAppName: string | undefined;
  let snapshotGeneration = 0;
  let snapshotCaptureSequence = 0;
  let latestGestureSequence = 0;
  let displayedCaptureSequence = 0;
  let snapshotUiVersion = 0;
  const setBubbleSnapshot = (state: BubbleSnapshotState, autoHideMs?: number) => {
    if (snapshotClearTimer) clearTimeout(snapshotClearTimer);
    snapshotClearTimer = undefined;
    if (state.active && state.appName) {
      retainedSnapshotAppName = state.appName;
      snapshotUiVersion += 1;
    } else if (!state.active && !autoHideMs) {
      retainedSnapshotAppName = undefined;
    }
    bubbleController?.setSnapshotState(state);
    if (autoHideMs) {
      snapshotClearTimer = setTimeout(() => {
        snapshotClearTimer = undefined;
        bubbleController?.setSnapshotState(
          retainedSnapshotAppName
            ? { active: true, appName: retainedSnapshotAppName }
            : { active: false },
        );
      }, autoHideMs);
    }
  };
  const resetWindowSnapshotUi = () => {
    snapshotGeneration += 1;
    retainedSnapshotAppName = undefined;
    setBubbleSnapshot({ active: false });
  };
  const displayCapture = (sequence: number, appName: string) => {
    if (sequence < displayedCaptureSequence) return;
    displayedCaptureSequence = sequence;
    setBubbleSnapshot({ active: true, appName });
  };
  const nextCapture = () => ++snapshotCaptureSequence;
  snapshotUiByWindow.set(ownerWebContentsId, {
    fromDesktopPage,
    reset: resetWindowSnapshotUi,
    generation: () => snapshotGeneration,
    nextCapture,
    displayCapture,
  });
  window.once("closed", () => snapshotUiByWindow.delete(ownerWebContentsId));
  const showSnapshotFailure = (message: string, autoHideMs = 4_500) => {
    setBubbleSnapshot(
      retainedSnapshotAppName
        ? { active: true, appName: retainedSnapshotAppName, message }
        : { active: false, message },
      autoHideMs,
    );
  };
  let regionCaptureInFlight = false;
  const triggerGestureCapture = async (mode: "window" | "region") => {
    if (mode === "region" && regionCaptureInFlight)
      return { available: false, reason: "region capture is already in progress" };
    const record = controlSockets.get(ownerWebContentsId);
    if (!record?.identity) {
      showSnapshotFailure("Start a voice session first", 3_500);
      return { available: false, reason: "control session is not ready" };
    }
    const identity = { ...record.identity };
    const startGen = snapshotGeneration;
    const captureSequence = nextCapture();
    latestGestureSequence = captureSequence;
    if (mode === "region") regionCaptureInFlight = true;
    let captured;
    try {
      captured =
        mode === "region"
          ? await captureDesktopRegionSnapshot({
              bundleRoot,
              excludePid: process.pid,
              allowMessaging: true,
              policy: parsePolicyFromEnv(process.env),
            })
          : await captureDesktopWindowSnapshot({
              bundleRoot,
              excludePid: process.pid,
              allowMessaging: true,
              policy: parsePolicyFromEnv(process.env),
            });
    } finally {
      if (mode === "region") regionCaptureInFlight = false;
    }
    if (snapshotGeneration !== startGen) {
      return { available: false, reason: "snapshot cleared during capture" };
    }
    if (captureSequence !== latestGestureSequence)
      return { available: false, reason: "superseded by a newer capture" };
    if (captured.status !== "captured") {
      if (captured.reason !== "cancelled" && captureSequence >= displayedCaptureSequence)
        showSnapshotFailure(captured.message, 4_500);
      return { available: false, reason: captured.message };
    }
    const current = controlSockets.get(ownerWebContentsId);
    if (
      current !== record ||
      current.identity?.sessionId !== identity.sessionId ||
      current.identity?.connectionEpoch !== identity.connectionEpoch
    ) {
      return { available: false, reason: "control session changed during capture" };
    }
    const uploaded = await controlHttpRequest(
      `/v1/sessions/${encodeURIComponent(identity.sessionId)}/snapshots`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Client-Id": record.clientId,
          "X-Connection-Epoch": String(identity.connectionEpoch),
          "X-Snapshot-Generation": String(startGen),
          "X-Snapshot-Capture-Sequence": String(captureSequence),
        },
        body: JSON.stringify({
          pngBase64: captured.png.toString("base64"),
          imageWidth: captured.imageWidth,
          imageHeight: captured.imageHeight,
          window: captured.window,
          axText: captured.axText,
          axTruncated: captured.axTruncated,
          pointer: captured.pointer,
          capturedAt: captured.capturedAt,
        }),
      },
    );
    if (snapshotGeneration !== startGen) {
      // Clear already fenced out startGen on the server via X-Snapshot-Generation; do not issue a
      // session-wide DELETE that could wipe a newer capture started after Clear.
      return { available: false, reason: "snapshot cleared during upload" };
    }
    if (!uploaded.available) {
      if (captureSequence !== latestGestureSequence || captureSequence < displayedCaptureSequence)
        return { available: false, reason: "superseded by a newer capture" };
      showSnapshotFailure(uploaded.reason, 4_500);
      return { available: false, reason: uploaded.reason };
    }
    displayCapture(captureSequence, captured.window.ownerName);
    return { available: true };
  };
  const triggerGestureSnapshot = () => triggerGestureCapture("window");
  const triggerGestureRegionSnapshot = () => triggerGestureCapture("region");
  activeRegionCaptureHandler = triggerGestureRegionSnapshot;
  window.once("closed", () => {
    if (activeRegionCaptureHandler === triggerGestureRegionSnapshot)
      activeRegionCaptureHandler = undefined;
  });
  const clearActiveSnapshot = async () => {
    const clearGen = ++snapshotGeneration;
    const uiBeforeClear = snapshotUiVersion;
    const record = controlSockets.get(ownerWebContentsId);
    if (!record?.identity) {
      setBubbleSnapshot({ active: false });
      return { available: true };
    }
    const deleted = await controlHttpRequest(
      `/v1/sessions/${encodeURIComponent(record.identity.sessionId)}/snapshots`,
      {
        method: "DELETE",
        headers: {
          "X-Client-Id": record.clientId,
          "X-Connection-Epoch": String(record.identity.connectionEpoch),
          "X-Snapshot-Generation": String(clearGen),
        },
      },
    );
    if (snapshotGeneration !== clearGen || snapshotUiVersion !== uiBeforeClear) {
      // A newer capture or Clear superseded this request while DELETE was in flight.
      return deleted;
    }
    if (!deleted.available) {
      showSnapshotFailure(deleted.reason || "Could not clear snapshot", 4_500);
      return deleted;
    }
    setBubbleSnapshot({ active: false });
    return deleted;
  };
  const cameraFollow = createCameraFollow({
    request: async (body, timeoutMs) =>
      (await requestCamera(body, timeoutMs)) as Record<string, unknown>,
    allowed: async () => {
      const control = await controlHttpRequest("/v1/camera/control", {
        signal: AbortSignal.timeout(CAMERA_REQUEST_TIMEOUT_MS),
      });
      return (
        control.available && (control.body as { allowed?: unknown } | undefined)?.allowed === true
      );
    },
    onState: (cameraId, state, takenOver) => {
      if (!window.webContents.isDestroyed())
        window.webContents.send("camera-follow", { cameraId, state, takenOver });
    },
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  const cameraHost = createCameraHost(
    {
      connection: () => {
        const record = controlSockets.get(ownerWebContentsId);
        return record?.identity && record.socket.readyState === WebSocketClient.OPEN
          ? {
              sessionId: record.identity.sessionId,
              connectionEpoch: record.identity.connectionEpoch,
              clientId: record.clientId,
            }
          : undefined;
      },
      post: async ({ endpoint, headers, body, signal, timeoutMs }) => {
        const sent = await controlHttpRequest(endpoint, {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(timeoutMs ?? CAMERA_REQUEST_TIMEOUT_MS),
          ]),
        });
        if (!sent.available) return { ok: false, status: sent.status };
        if (endpoint.endsWith("/identity-hint"))
          return { ok: (sent.body as { delivered?: boolean } | undefined)?.delivered === true };
        return { ok: true };
      },
      remove: async ({ endpoint, headers }) => {
        await controlHttpRequest(endpoint, {
          method: "DELETE",
          headers,
          signal: AbortSignal.timeout(CAMERA_REQUEST_TIMEOUT_MS),
        });
      },
      canShowCamera: () => bubbleController?.canShowCamera() ?? false,
      onActive: (active) => {
        bubbleController?.setCameraActive(active);
        if (!offscreen && !window.webContents.isDestroyed())
          window.webContents.setBackgroundThrottling(!active);
      },
      onStopped: (cameraId, reason) => {
        if (!window.webContents.isDestroyed())
          window.webContents.send("camera-stopped", { cameraId, reason });
      },
    },
    undefined,
    undefined,
    cameraFollow,
  );
  cameraByWindow.set(ownerWebContentsId, cameraHost);
  const notFromDesktopCamera = "Camera requests must come from the desktop window";
  const ownerEmbeddingPath = path.join(app.getPath("userData"), "camera-owner-embedding.json");
  window.webContents.ipc.handle("camera-available", async (event) => {
    if (!fromDesktopPage(event)) return false;
    const offered = await controlHttpRequest("/v1/camera", {
      signal: AbortSignal.timeout(CAMERA_REQUEST_TIMEOUT_MS),
    });
    return (
      offered.available && (offered.body as { available?: unknown } | undefined)?.available === true
    );
  });
  window.webContents.ipc.handle("camera-access", (event, source, cameraId) =>
    fromDesktopPage(event)
      ? resolveCameraAccess({
          source,
          prepareShared:
            remoteRoute || unusablePreference
              ? undefined
              : () => cameraHost.prepareShared(cameraId),
          platform: process.platform,
          preferences: systemPreferences,
          // The same scripted-run switch as the synthetic microphone, and nothing else.
          synthetic: process.argv.includes("--synthetic-mic"),
        })
      : { granted: false, reason: notFromDesktopCamera },
  );
  window.webContents.ipc.handle("camera-begin", (event, input) =>
    fromDesktopPage(event) ? cameraHost.begin(input) : { ok: false, reason: notFromDesktopCamera },
  );
  window.webContents.ipc.handle("camera-shared-view", (event, id) =>
    fromDesktopPage(event) && !process.argv.includes("--synthetic-mic")
      ? cameraHost.sharedView(id)
      : "ended",
  );
  window.webContents.ipc.handle("camera-frame", (event, frame) =>
    fromDesktopPage(event) ? cameraHost.frame(frame) : "ended",
  );
  window.webContents.ipc.handle("camera-identity-hint", (event, input) =>
    fromDesktopPage(event) ? cameraHost.identityHint(input) : { accepted: false },
  );
  window.webContents.ipc.handle("camera-identity-models", async (event) => {
    if (!fromDesktopPage(event)) return {};
    const userDataModels = path.join(app.getPath("userData"), "models");
    const homeModels = path.join(os.homedir(), ".overseer", "models");
    const [landmarker, embedder] = await Promise.all([
      readFirstModelFile([
        process.env.OVERSEER_IDENTITY_FACE_LANDMARKER_PATH ??
          process.env.OVERSEER_AFFECT_FACE_LANDMARKER_PATH,
        path.join(userDataModels, "face_landmarker.task"),
        path.join(homeModels, "face_landmarker.task"),
      ]),
      readFirstModelFile([
        process.env.OVERSEER_IDENTITY_FACE_EMBEDDER_PATH ??
          process.env.OVERSEER_AFFECT_FACE_EMBEDDER_PATH,
        path.join(userDataModels, "face_recognition_sface_2021dec.onnx"),
        path.join(homeModels, "face_recognition_sface_2021dec.onnx"),
      ]),
    ]);
    return {
      ...(landmarker ? { landmarkerBytes: landmarker.bytes } : {}),
      ...(embedder ? { embedderBytes: embedder.bytes, embedderModelName: embedder.name } : {}),
    };
  });
  window.webContents.ipc.handle("camera-owner-profile-get", async (event) => {
    if (!fromDesktopPage(event)) return null;
    try {
      return await loadOwnerEmbedding(ownerEmbeddingPath);
    } catch {
      return null;
    }
  });
  window.webContents.ipc.handle("camera-owner-profile-save", async (event, input) => {
    if (!fromDesktopPage(event)) return { ok: false };
    const validated = validateOwnerEmbedding(input);
    if (!validated) return { ok: false };
    return changeEnrollment(() => saveOwnerEmbedding(ownerEmbeddingPath, validated));
  });
  window.webContents.ipc.handle("camera-owner-profile-share", (event, enrolledAt, enabled) => {
    if (!fromDesktopPage(event) || !ownsDaemon || typeof enabled !== "boolean")
      return { ok: false };
    return changeEnrollment(async () => {
      const profile = await loadOwnerEmbedding(ownerEmbeddingPath);
      if (!profile || profile.enrolledAt !== enrolledAt) throw new Error("Enrollment changed");
      await saveOwnerEmbedding(ownerEmbeddingPath, profile, {
        pairedRevision: enabled ? crypto.randomUUID() : undefined,
      });
    });
  });
  window.webContents.ipc.handle("camera-owner-profile-clear", async (event) => {
    if (!fromDesktopPage(event)) return { ok: false };
    return changeEnrollment(async () => {
      await deleteOwnerEmbedding(ownerEmbeddingPath);
    });
  });
  window.webContents.ipc.handle("camera-follow-sighting", (event, input) => {
    if (fromDesktopPage(event)) cameraHost.followSighting(input);
  });
  window.webContents.ipc.handle("camera-follow-set", async (event, cameraId, on) => {
    if (fromDesktopPage(event)) await cameraHost.followSet(cameraId, on);
  });
  window.webContents.ipc.handle("camera-follow-enabled", async (event, on) => {
    if (fromDesktopPage(event) && typeof on === "boolean") await cameraFollow.enable(on);
  });
  window.webContents.ipc.handle("camera-end", async (event, cameraId, reason) => {
    if (fromDesktopPage(event)) await cameraHost.end(cameraId, reason);
  });
  window.webContents.ipc.handle("settings-camera-get", (event) =>
    fromDesktopPage(event)
      ? controlHttpRequest("/v1/settings/camera")
      : { available: false, reason: notFromDesktopCamera },
  );
  window.webContents.ipc.handle("settings-camera-put", (event, body) =>
    fromDesktopPage(event)
      ? controlHttpRequest("/v1/settings/camera", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      : { available: false, reason: notFromDesktopCamera },
  );
  window.webContents.ipc.handle("settings-standing-get", (event) =>
    fromDesktopPage(event)
      ? controlHttpRequest("/v1/settings/standing-instructions")
      : { available: false, reason: "Open standing instructions from the desktop window." },
  );
  window.webContents.ipc.handle("settings-standing-put", (event, body) =>
    fromDesktopPage(event)
      ? controlHttpRequest("/v1/settings/standing-instructions", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      : { available: false, reason: "Open standing instructions from the desktop window." },
  );
  window.webContents.ipc.handle("settings-phone-line-get", (event) =>
    fromDesktopPage(event)
      ? controlHttpRequest("/v1/settings/phone-line")
      : {
          available: false,
          reason: "Phone line settings are only available from the desktop window.",
        },
  );
  window.webContents.ipc.handle("settings-phone-line-put", (event, body) =>
    fromDesktopPage(event)
      ? controlHttpRequest("/v1/settings/phone-line", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      : {
          available: false,
          reason: "Phone line settings are only available from the desktop window.",
        },
  );
  window.webContents.ipc.handle("phone-line-active-call-get", (event) =>
    fromDesktopPage(event)
      ? controlHttpRequest("/v1/phone-line/active-call")
      : {
          available: false,
          reason: "Live phone-call monitor is only available from the desktop window.",
        },
  );
  window.webContents.ipc.handle("phone-line-active-call-whisper", (event, body) =>
    fromDesktopPage(event)
      ? controlHttpRequest("/v1/phone-line/active-call/whisper", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      : {
          available: false,
          reason: "Live phone-call whisper is only available from the desktop window.",
        },
  );
  window.webContents.ipc.handle("phone-line-active-call-hangup", (event, body) =>
    fromDesktopPage(event)
      ? controlHttpRequest("/v1/phone-line/active-call/hangup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body ?? {}),
        })
      : {
          available: false,
          reason: "Live phone-call hangup is only available from the desktop window.",
        },
  );
  window.webContents.ipc.handle("phone-line-active-call-take-over", (event, body) =>
    fromDesktopPage(event)
      ? controlHttpRequest("/v1/phone-line/active-call/take-over", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body ?? {}),
        })
      : {
          available: false,
          reason: "Live phone-call take over is only available from the desktop window.",
        },
  );
  window.webContents.ipc.handle("phone-inbox-get", (event) =>
    fromDesktopPage(event)
      ? controlHttpRequest("/v1/phone-inbox")
      : {
          available: false,
          reason: "Phone inbox is only available from the desktop window.",
        },
  );
  window.webContents.ipc.handle("phone-inbox-reply", (event, body) => {
    if (!fromDesktopPage(event)) {
      return {
        available: false,
        reason: "Phone inbox reply is only available from the desktop window.",
      };
    }
    const parsed = PhoneDecisionReplyRequestSchema.safeParse(body);
    if (!parsed.success || !parsed.data.singleUseNonce) {
      return { available: false, reason: "Invalid phone inbox reply request." };
    }
    return controlHttpRequest("/v1/phone-inbox/reply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(parsed.data),
    });
  });
  window.webContents.ipc.handle("phone-inbox-review", (event, body) => {
    if (!fromDesktopPage(event)) {
      return {
        available: false,
        reason: "Phone inbox review is only available from the desktop window.",
      };
    }
    const request = parsePhoneInboxItemRequest(body);
    if (!request) return { available: false, reason: "Invalid phone inbox item request." };
    return controlHttpRequest("/v1/phone-inbox/review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
  });
  window.webContents.ipc.handle("phone-inbox-audio", (event, body) => {
    if (!fromDesktopPage(event)) {
      return {
        available: false,
        reason: "WhatsApp audio is only available from the desktop window.",
      };
    }
    const request = parsePhoneInboxItemRequest(body);
    if (!request) return { available: false, reason: "Invalid phone inbox item request." };
    return controlHttpRequest("/v1/phone-inbox/audio", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(60_000),
    });
  });
  window.webContents.ipc.handle("phone-inbox-remove", (event, body) => {
    if (!fromDesktopPage(event)) {
      return {
        available: false,
        reason: "Phone inbox remove is only available from the desktop window.",
      };
    }
    const request = parsePhoneInboxItemRequest(body);
    if (!request) return { available: false, reason: "Invalid phone inbox item request." };
    return controlHttpRequest("/v1/phone-inbox/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
  });
  // A reload or navigation leaves the old page's camera or screen share behind unless ended here.
  window.webContents.on("did-start-navigation", (navigation) => {
    if (navigation.isMainFrame && !navigation.isSameDocument) {
      void cameraHost.stop("window-closed");
      displayMediaCoordinator.clearActiveSource();
    }
  });
  const stopMediaForSleep = () => {
    void cameraHost.stop("system");
    stopScreenShareForWindow("system");
  };
  powerMonitor.on("suspend", stopMediaForSleep);
  powerMonitor.on("lock-screen", stopMediaForSleep);
  window.once("closed", () => {
    powerMonitor.off("suspend", stopMediaForSleep);
    powerMonitor.off("lock-screen", stopMediaForSleep);
    cameraByWindow.delete(ownerWebContentsId);
  });
  bubbleController = installVoiceBubble({
    desktopWindow: window,
    bundleRoot,
    sourceRoot,
    developmentUrl: developmentRendererPage("bubble.html"),
    onSnapshotCapture: triggerGestureSnapshot,
    onRegionSnapshotCapture: triggerGestureRegionSnapshot,
    onSnapshotClear: clearActiveSnapshot,
    onCameraStop: (reason) => cameraHost.stop(reason),
    onBubbleExit: resetWindowSnapshotUi,
    onOwnerDestroyed: () => {
      if (snapshotClearTimer) clearTimeout(snapshotClearTimer);
      displayMediaCoordinator.clearActiveSource();
      void cameraHost.stop("window-closed");
      closeGemini(ownerWebContentsId);
      closeControl(ownerWebContentsId);
    },
    onOwnerRendererGone: () => {
      if (snapshotClearTimer) clearTimeout(snapshotClearTimer);
      displayMediaCoordinator.clearActiveSource();
      void cameraHost.stop("window-closed");
      closeGemini(ownerWebContentsId);
      closeControl(ownerWebContentsId);
    },
  });
  bubbleByWindow.set(ownerWebContentsId, bubbleController);
  window.once("closed", () => bubbleByWindow.delete(ownerWebContentsId));
  const snapshotShortcut = process.env.OVERSEER_SNAPSHOT_SHORTCUT || "CommandOrControl+Alt+Shift+S";
  if (isSupportedDesktop && snapshotShortcut !== "off") {
    try {
      globalShortcut.register(snapshotShortcut, () => {
        void triggerGestureSnapshot();
      });
    } catch {
      // Shortcut collision is non-fatal; bubble Snap button and tray menu remain available.
    }
  }
  const regionShortcut = process.env.OVERSEER_REGION_SHORTCUT || "CommandOrControl+Alt+Shift+R";
  if (isSupportedDesktop && regionShortcut !== "off") {
    try {
      globalShortcut.register(regionShortcut, () => {
        void triggerGestureRegionSnapshot();
      });
    } catch {
      // Shortcut collision is non-fatal; tray menu remains available.
    }
  }
  app.once("will-quit", () => {
    globalShortcut.unregisterAll();
  });
  window.webContents.once("did-finish-load", () => {
    window.webContents.on("will-navigate", (event, target) => {
      if (!permitsDevelopmentNavigation(target, developmentUrl)) event.preventDefault();
    });
    if (process.argv.includes("--design-qa-capture")) {
      void captureConversationDesignQa(window).catch((error) => {
        console.error(String(error));
        app.exit(1);
      });
    }
  });
  if (developmentUrl) void window.loadURL(developmentUrl);
  else void window.loadFile(path.join(sourceRoot, "renderer.html"));
}

ipcMain.handle("control-connect", async (event, bootstrap) => {
  const token = controlToken();
  if (!token)
    return {
      available: false,
      reason: "No control token: start overseerd once, or set OVERSEER_CONTROL_TOKEN",
    };
  if (
    !bootstrap ||
    typeof bootstrap !== "object" ||
    (bootstrap.mode !== "start" && bootstrap.mode !== "resume") ||
    typeof bootstrap.sessionId !== "string" ||
    !bootstrap.sessionId ||
    (bootstrap.provider !== "openai" && bootstrap.provider !== "gemini") ||
    typeof bootstrap.clientId !== "string" ||
    !bootstrap.clientId ||
    !Number.isInteger(bootstrap.afterSequence) ||
    bootstrap.afterSequence < 0
  )
    return { available: false, reason: "invalid control bootstrap" };

  if (geminiCoordinator.hasDifferentSession(event.sender.id, bootstrap.sessionId))
    closeGemini(event.sender.id);
  closeControl(event.sender.id);
  const ownedDesktop = Boolean(
    ownsDaemon &&
    daemon &&
    ownedRoute &&
    event.senderFrame === event.sender.mainFrame &&
    snapshotUiByWindow.has(event.sender.id),
  );
  let socket;
  try {
    socket = new WebSocketClient(controlUrl(), {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Client-Id": bootstrap.clientId,
        ...(ownedDesktop && daemon
          ? { "X-Overseer-Desktop-Instance": daemon.desktopInstance }
          : {}),
        ...(bootstrap.provider === "openai"
          ? { "X-Overseer-OpenAI-Dcid": String(OPENAI_WEBRTC_DATA_CHANNEL_ID) }
          : {}),
      },
      handshakeTimeout: 8_000,
      maxPayload: 512 * 1024,
    });
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : "connect failed",
    };
  }
  const record: ControlSocketRecord = {
    socket,
    clientId: bootstrap.clientId,
    ownedDesktop,
    pending: new Map(),
    pendingGeminiSessionRaw: undefined,
  };
  const callDevice = desktopCallDevice();
  controlSockets.set(event.sender.id, record);
  socket.on("message", (data) => {
    const raw = String(data);
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      message = undefined;
    }
    if (message?.type === "phone.action") {
      if (isSupportedDesktop) {
        const actionKind = message?.action?.kind;
        if (actionKind === "capture_window_snapshot" || actionKind === "read_selection") {
          void (async () => {
            const currentIdentity =
              controlSockets.get(event.sender.id) === record &&
              socket.readyState === WebSocketClient.OPEN
                ? record.identity
                : undefined;
            if (
              !currentIdentity ||
              message.sessionId !== currentIdentity.sessionId ||
              message.connectionEpoch !== currentIdentity.connectionEpoch
            )
              return;
            const appPath = app.getAppPath();
            const sourceRoot = path.basename(appPath) === "dist" ? path.dirname(appPath) : appPath;
            const snapBundleRoot = path.join(sourceRoot, "dist");
            let result;
            try {
              if (actionKind === "read_selection") {
                const selected = await readDesktopSelectedText({
                  bundleRoot: snapBundleRoot,
                  excludePid: process.pid,
                  policy: parsePolicyFromEnv(process.env),
                });
                result =
                  selected.status === "selected_text"
                    ? { status: "selected_text", text: selected.text, appName: selected.appName }
                    : { status: "unavailable", message: selected.message };
              } else {
                const snapshotUi = snapshotUiByWindow.get(event.sender.id);
                const startGen = snapshotUi?.generation();
                const captureSequence = snapshotUi?.nextCapture();
                const captured = await captureDesktopWindowSnapshot({
                  bundleRoot: snapBundleRoot,
                  excludePid: process.pid,
                  allowMessaging: false,
                  policy: parsePolicyFromEnv(process.env),
                });
                const midGen = snapshotUiByWindow.get(event.sender.id)?.generation();
                if (startGen !== undefined && midGen !== startGen) {
                  result = { status: "unavailable", message: "Snapshot cleared during capture." };
                } else if (captured.status !== "captured") {
                  result = { status: "unavailable", message: captured.message };
                } else if (
                  controlSockets.get(event.sender.id) !== record ||
                  record.identity?.sessionId !== currentIdentity.sessionId ||
                  record.identity?.connectionEpoch !== currentIdentity.connectionEpoch
                ) {
                  result = {
                    status: "unavailable",
                    message: "Control session changed during capture.",
                  };
                } else {
                  const uploaded = await controlHttpRequest(
                    `/v1/sessions/${encodeURIComponent(currentIdentity.sessionId)}/snapshots`,
                    {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                        "X-Client-Id": record.clientId,
                        "X-Connection-Epoch": String(currentIdentity.connectionEpoch),
                        ...(startGen !== undefined
                          ? { "X-Snapshot-Generation": String(startGen) }
                          : {}),
                      },
                      body: JSON.stringify({
                        arm: false,
                        ...(typeof message.action?.turnId === "string" && message.action.turnId
                          ? { visualTurnId: message.action.turnId }
                          : {}),
                        pngBase64: captured.png.toString("base64"),
                        imageWidth: captured.imageWidth,
                        imageHeight: captured.imageHeight,
                        window: captured.window,
                        axText: captured.axText,
                        axTruncated: captured.axTruncated,
                        pointer: captured.pointer,
                        capturedAt: captured.capturedAt,
                      }),
                    },
                  );
                  const postGen = snapshotUiByWindow.get(event.sender.id)?.generation();
                  const uploadedSnapshotId = uploaded.available
                    ? (uploaded.body as { snapshot?: { snapshotId?: unknown } } | undefined)
                        ?.snapshot?.snapshotId
                    : undefined;
                  if (startGen !== undefined && postGen !== startGen) {
                    // Clear already fenced out startGen on the server via X-Snapshot-Generation; do
                    // not send a session-wide DELETE that could wipe a newer capture started after Clear.
                    result = {
                      status: "unavailable",
                      message: "Snapshot cleared during upload.",
                    };
                  } else if (typeof uploadedSnapshotId === "string" && uploadedSnapshotId) {
                    if (captureSequence !== undefined)
                      snapshotUi?.displayCapture(captureSequence, captured.window.ownerName);
                    result = { status: "captured", snapshotId: uploadedSnapshotId };
                  } else {
                    result = {
                      status: "unavailable",
                      message: uploaded.available ? "Snapshot upload failed." : uploaded.reason,
                    };
                  }
                }
              }
            } catch (error) {
              result = {
                status: "unavailable",
                message: error instanceof Error ? error.message : "Desktop snapshot action failed.",
              };
            }
            if (
              controlSockets.get(event.sender.id) === record &&
              socket.readyState === WebSocketClient.OPEN
            ) {
              socket.send(
                JSON.stringify({
                  type: "phone.result",
                  requestId: message.requestId,
                  sessionId: message.sessionId,
                  connectionEpoch: message.connectionEpoch,
                  result,
                }),
              );
            }
          })();
          return;
        }
        void handleDesktopMapAction(
          message,
          () =>
            controlSockets.get(event.sender.id) === record &&
            socket.readyState === WebSocketClient.OPEN
              ? record.identity
              : undefined,
          desktopMapHost,
          (reply) => socket.send(JSON.stringify(reply)),
        );
      }
      return;
    }
    // Main consumes private Gemini snapshots; sanitized work projections continue to the renderer.
    try {
      const deliveryMessage = parseClientDeliveryControlServerMessage(message);
      const deliveries: ClientDelivery[] =
        deliveryMessage.type === "client.delivery"
          ? [deliveryMessage.delivery]
          : deliveryMessage.type === "client.delivery.batch"
            ? deliveryMessage.batch.deliveries
            : [];
      if (deliveries.length) {
        const identity = record.identity;
        if (!identity)
          throw new Error("Gemini context delivery arrived before control authentication");
        let contextStaged = false;
        for (const delivery of deliveries) {
          if (desktopDeliveryRoute(delivery) === "context") {
            geminiContextStage.stage(event.sender.id, delivery, identity, record.clientId);
            contextStaged = true;
          }
        }
        if (!event.sender.isDestroyed())
          forwardStagedDesktopDelivery({
            deliveryRaw: raw,
            contextStaged,
            pendingGeminiSessionRaw: record.pendingGeminiSessionRaw,
            send: (outgoingRaw) => event.sender.send("control-message", outgoingRaw),
            clearPendingGeminiSession: () => {
              record.pendingGeminiSessionRaw = undefined;
            },
          });
        return;
      }
      if (deliveryMessage.type === "client.delivery.receipt") {
        const receipt: ClientDeliveryReceipt = deliveryMessage.receipt;
        if (
          receipt.owner !== "desktop" ||
          receipt.recipientId !== record.clientId ||
          !record.identity ||
          receipt.voiceSessionId !== record.identity.sessionId ||
          receipt.connectionEpoch !== record.identity.connectionEpoch
        )
          throw new Error("Gemini context delivery receipt is stale or mismatched");
        try {
          geminiContextStage.validateReceipt(event.sender.id, receipt);
        } catch {
          // A receipt may acknowledge renderer-owned work-status delivery without a context snapshot.
        }
        if (!event.sender.isDestroyed()) event.sender.send("control-message", raw);
        return;
      }
    } catch (error) {
      if (
        message?.type === "client.delivery" ||
        message?.type === "client.delivery.batch" ||
        message?.type === "client.delivery.receipt"
      ) {
        console.warn(
          `Ignoring invalid Gemini client delivery: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
    }
    if (
      message?.type === "session" &&
      typeof message.sessionId === "string" &&
      Number.isInteger(message.connectionEpoch)
    ) {
      displayedSessionId = message.sessionId;
      record.identity = {
        sessionId: message.sessionId,
        connectionEpoch: message.connectionEpoch,
        livePersona: message.livePersona,
      };
      record.openaiDataChannelId = message.openaiDataChannelId;
      void cameraByWindow.get(event.sender.id)?.reconcile();
      bubbleByWindow.get(event.sender.id)?.setCompact(false);
      geminiCoordinator.controlConnected(
        event.sender.id,
        message.sessionId,
        message.connectionEpoch,
      );
      if (message.provider === "gemini") {
        record.pendingGeminiSessionRaw = raw;
        return;
      }
    }
    if (message?.type === "computer-use.state") {
      const compact = resolveBubbleCompactFromControlMessage(message, {
        platform: process.platform,
        ownedDesktop: record.ownedDesktop,
        identity: record.identity,
      });
      if (compact !== undefined) bubbleByWindow.get(event.sender.id)?.setCompact(compact);
    }
    if (
      message?.type === "event" &&
      (message.event?.type === "SessionOwnerChanged" || message.event?.type === "SessionReset") &&
      message.event?.sessionId === record.identity?.sessionId
    ) {
      bubbleByWindow.get(event.sender.id)?.setCompact(false);
    }
    if (
      message?.type === "gemini.tool.result" ||
      message?.type === "gemini.standing-instructions"
    ) {
      geminiCoordinator.acceptControlMessage(event.sender, message);
      return;
    }
    if (message?.type === "command" && typeof message.commandId === "string") {
      const pending = record.pending.get(message.commandId);
      if (pending) {
        clearTimeout(pending.timer);
        record.pending.delete(message.commandId);
        pending.resolve({
          sent: true,
          duplicate: message.duplicate === true,
          outcome: message.outcome,
        });
      }
    } else if (message?.type === "error") {
      const commandId =
        typeof message.commandId === "string"
          ? message.commandId
          : record.pending.size === 1
            ? record.pending.keys().next().value
            : undefined;
      const pending = commandId ? record.pending.get(commandId) : undefined;
      if (commandId && pending) {
        clearTimeout(pending.timer);
        record.pending.delete(commandId);
        pending.resolve({
          sent: false,
          reason: message.error?.message ?? "control command failed",
        });
        return;
      }
    }
    if (!event.sender.isDestroyed()) event.sender.send("control-message", raw);
  });
  socket.on("close", (code, reason) => {
    settlePending(record, {
      sent: false,
      uncertain: true,
      reason: "control disconnected before command acknowledgement",
    });
    if (isCurrentControlRecord(controlSockets.get(event.sender.id), record)) {
      controlSockets.delete(event.sender.id);
      void cameraByWindow.get(event.sender.id)?.stop("connection-changed");
      snapshotUiByWindow.get(event.sender.id)?.reset();
      bubbleByWindow.get(event.sender.id)?.setCompact(false);
      if (record.identity)
        geminiCoordinator.controlDisconnected(event.sender.id, record.identity.connectionEpoch);
      if (!event.sender.isDestroyed())
        event.sender.send(
          "control-status",
          JSON.stringify({ connected: false, code, reason: String(reason) }),
        );
    }
  });
  socket.on("error", () => {
    /* the connect result or close status carries the bounded failure */
  });

  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.terminate();
      resolve({ available: false, reason: "control connection timed out" });
    }, 8_000);
    socket.once("open", async () => {
      const device = await callDevice;
      if (socket.readyState !== WebSocketClient.OPEN) return;
      clearTimeout(timer);
      socket.send(
        JSON.stringify({
          type: bootstrap.mode,
          sessionId: bootstrap.sessionId,
          provider: bootstrap.provider,
          owner: "desktop",
          callDevice: device,
          ...selftestPhoneCallMetadata(),
          actionApprovalCards: 1,
          codingApprovalCards: 1,
          pluginApprovalCards: 1,
          draftCards: 1,
          reminderPauseCards: 1,
          reminderCreateCards: 1,
          reminderMoveCards: 1,
          ...(isSupportedDesktop
            ? {
                desktopMapActions: 1,
                desktopSnapshotActions: 1,
                ...(process.platform === "darwin" ? { callLocality: 1 } : {}),
              }
            : {}),
          afterSequence: bootstrap.afterSequence,
        }),
      );
      resolve({ available: true });
    });
    socket.once("unexpected-response", (_request, response) => {
      clearTimeout(timer);
      resolve({
        available: false,
        reason: `control HTTP ${response.statusCode}`,
      });
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      resolve({ available: false, reason: error.message });
    });
  });
});

function sendControlFrame(socket: WebSocketClient, payload: unknown): Promise<ControlSendResult> {
  return new Promise((resolve) => {
    socket.send(JSON.stringify(payload), (error) => {
      resolve(error ? { sent: false, reason: error.message } : { sent: true });
    });
  });
}

ipcMain.handle("control-send", (event, message) => {
  const record = controlSockets.get(event.sender.id);
  if (!record || record.socket.readyState !== WebSocketClient.OPEN)
    return { sent: false, reason: "control is disconnected" };
  const payload = JSON.stringify(message);
  if (payload.length > 256 * 1024) return { sent: false, reason: "control message is too large" };
  if (message?.type === "btw.ask" || message?.type === "btw.cancel") {
    const parsed =
      message.type === "btw.ask"
        ? btwAskCommandSchema.safeParse(message)
        : btwCancelCommandSchema.safeParse(message);
    if (!parsed.success) return { sent: false, reason: "invalid side question request" };
    if (!record.identity || parsed.data.sessionId !== record.identity.sessionId)
      return { sent: false, reason: "side question session is stale" };
    return sendControlFrame(record.socket, parsed.data);
  }
  if (message?.type === "analysis-mode.select" || message?.type === "analysis-mode.action") {
    const validated = validateDesktopAnalysisSelectMessage(message, record.identity);
    if (!validated.ok) return { sent: false, reason: validated.reason };
    return sendControlFrame(record.socket, validated.payload);
  }
  if (message?.type === CLIENT_DESKTOP_SPEECH_TYPE) {
    const validated = validateClientDesktopSpeechMessage(message, record.identity);
    if (!validated.ok) return { sent: false, reason: validated.reason };
    return sendControlFrame(record.socket, validated.payload);
  }
  if (message?.type === CLIENT_COMPUTER_USE_TYPE) {
    const validated = validateClientComputerUseMessage(message, {
      ownedDesktop: record.ownedDesktop,
      isMainDesktopWindow:
        event.senderFrame === event.sender.mainFrame && snapshotUiByWindow.has(event.sender.id),
      identity: record.identity,
    });
    if (!validated.ok) return { sent: false, reason: validated.reason };
    return sendControlFrame(record.socket, validated.payload);
  }
  if (message?.type === CLIENT_LIVE_VIDEO_STATS_TYPE) {
    const validated = validateClientLiveVideoStatsMessage(message, record.identity);
    if (!validated.ok) return { sent: false, reason: validated.reason };
    return sendControlFrame(record.socket, validated.payload);
  }
  if (message?.type === CLIENT_ANALYSIS_SWAP_CANCELLED_TYPE) {
    const validated = validateClientAnalysisSwapCancelledMessage(message, record.identity);
    if (!validated.ok) return { sent: false, reason: validated.reason };
    return sendControlFrame(record.socket, validated.payload);
  }
  if (
    message?.type === "ClientAck" ||
    message?.type === "client.delivery.read" ||
    message?.type === "client.delivery.ack" ||
    message?.type === "client.late_outcome.retrieve"
  ) {
    record.socket.send(payload);
    return { sent: true };
  }
  const commandId =
    message?.type === "client.command.lookup" ? message.command?.commandId : message?.commandId;
  if (typeof commandId !== "string" || !commandId)
    return { sent: false, reason: "control command is missing commandId" };
  if (record.pending.has(commandId))
    return { sent: false, reason: "control command is already pending" };
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      record.pending.delete(commandId);
      resolve({
        sent: false,
        uncertain: true,
        reason: "control acknowledgement timed out",
      });
    }, 8_000);
    record.pending.set(commandId, { resolve, timer });
    record.socket.send(payload, (error) => {
      if (!error) return;
      clearTimeout(timer);
      record.pending.delete(commandId);
      resolve({ sent: false, reason: error.message });
    });
  });
});

ipcMain.handle("control-disconnect", (event) => {
  closeGemini(event.sender.id);
  closeControl(event.sender.id);
  return { disconnected: true };
});

ipcMain.handle("microphone-access", () =>
  // Scripted runs feed audio clips (--synthetic-mic) and must not wait on the OS prompt.
  process.argv.includes("--synthetic-mic")
    ? { granted: true, synthetic: true }
    : resolveMicrophoneAccess(process.platform, systemPreferences),
);
ipcMain.handle("voice-provider", async () => {
  const configuration = geminiCoordinator.publicConfiguration();
  if (configuration.provider !== "gemini" || !configuration.available) return configuration;
  return requireDaemonGemini(configuration, await controlHttpRequest("/v1/settings/capabilities"));
});
ipcMain.handle("service-health", () => controlHealth());

ipcMain.handle("open-chat-link", (event, value) => {
  if (event.senderFrame !== event.sender.mainFrame || typeof value !== "string") return;
  const url = new URL(value);
  if (["https:", "http:", "mailto:"].includes(url.protocol)) return shell.openExternal(url.href);
});

ipcMain.handle("attachments-pick", async (event, request) => {
  const record = controlSockets.get(event.sender.id);
  if (
    !record?.identity ||
    !request ||
    typeof request.requestId !== "string" ||
    !request.requestId ||
    !Number.isInteger(request.existingCount) ||
    request.existingCount < 0 ||
    !Number.isInteger(request.existingSizeBytes) ||
    request.existingSizeBytes < 0
  )
    return { available: false, reason: "Control session is not ready" };
  const requestId = request.requestId;
  const parentWindow = BrowserWindow.fromWebContents(event.sender);
  const dialogOptions = {
    title: "Attach files",
    properties: ["openFile", "multiSelections"] as ("openFile" | "multiSelections")[],
  };
  const selected = await (parentWindow
    ? dialog.showOpenDialog(parentWindow, dialogOptions)
    : dialog.showOpenDialog(dialogOptions));
  if (selected.canceled) return { available: true };
  const files = await Promise.all(
    selected.filePaths.map(async (filePath) => ({
      filePath,
      details: await stat(filePath),
    })),
  );
  const selectionError = attachmentSelectionError(
    files.map(({ details }) => ({
      size: details.size,
      isFile: details.isFile(),
    })),
    { count: request.existingCount, sizeBytes: request.existingSizeBytes },
  );
  if (selectionError) return { available: false, reason: selectionError };

  const identity = { ...record.identity };
  for (const { filePath } of files) {
    const uploadId = crypto.randomUUID();
    const filename = path.basename(filePath);
    const publish = (update: Record<string, unknown>) => {
      if (!event.sender.isDestroyed())
        event.sender.send("attachment-upload-update", {
          requestId,
          uploadId,
          filename,
          sessionId: identity.sessionId,
          connectionEpoch: identity.connectionEpoch,
          ...update,
        });
    };
    publish({ state: "uploading" });
    try {
      const current = controlSockets.get(event.sender.id);
      if (
        current !== record ||
        current.identity?.sessionId !== identity.sessionId ||
        current.identity?.connectionEpoch !== identity.connectionEpoch
      )
        throw new Error("Control session changed before upload");
      const response = await controlHttpRequest(
        `/v1/sessions/${encodeURIComponent(identity.sessionId)}/attachments`,
        {
          method: "POST",
          headers: attachmentUploadHeaders({
            clientId: record.clientId,
            connectionEpoch: identity.connectionEpoch,
            filename,
          }),
          body: createReadStream(filePath),
          duplex: "half",
        },
      );
      if (!response.available) throw new Error(response.reason);
      publish({ state: "ready", attachment: uploadedAttachment(response.body) });
    } catch (error) {
      publish({
        state: "failed",
        error: error instanceof Error ? error.message : "Attachment upload failed",
      });
    }
  }
  return { available: true };
});

ipcMain.handle("attachments-remove", async (event, attachmentId) => {
  const record = controlSockets.get(event.sender.id);
  if (!record?.identity || typeof attachmentId !== "string" || !attachmentId)
    return { available: false, reason: "Control session is not ready" };
  return controlHttpRequest(
    `/v1/sessions/${encodeURIComponent(record.identity.sessionId)}/attachments/${encodeURIComponent(attachmentId)}`,
    {
      method: "DELETE",
      headers: {
        "X-Client-Id": record.clientId,
        "X-Connection-Epoch": String(record.identity.connectionEpoch),
      },
    },
  );
});

ipcMain.handle("snapshot-handoff-to-t3", async (event, input) => {
  const record = controlSockets.get(event.sender.id);
  if (
    !record?.identity ||
    !input ||
    typeof input !== "object" ||
    typeof input.instruction !== "string" ||
    !input.instruction.trim()
  )
    return { available: false, reason: "Control session and instruction are required" };
  const commandId = crypto.randomUUID();
  return controlHttpRequest(
    `/v1/sessions/${encodeURIComponent(record.identity.sessionId)}/snapshots/handoff`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Client-Id": record.clientId,
        "X-Connection-Epoch": String(record.identity.connectionEpoch),
        "X-Snapshot-Handoff-Id": commandId,
      },
      body: JSON.stringify({
        instruction: input.instruction.trim(),
        ...(typeof input.snapshotId === "string" ? { snapshotId: input.snapshotId } : {}),
        ...(typeof input.diagnosis === "string" ? { diagnosis: input.diagnosis } : {}),
      }),
    },
    () => ({ available: true, body: { status: "indeterminate", commandId } }),
  );
});

ipcMain.handle("snapshot-capture-region", () =>
  activeRegionCaptureHandler
    ? activeRegionCaptureHandler()
    : { available: false, reason: "Desktop window is unavailable" },
);

ipcMain.handle("t3-threads-list", () => controlHttpRequest("/v1/t3/threads"));
ipcMain.handle("t3-watches-list", () => controlHttpRequest("/v1/t3/watches"));
ipcMain.handle("t3-watches-add", (_event, input) => {
  if (!input || typeof input !== "object" || typeof input.threadId !== "string")
    return { available: false, reason: "threadId is required" };
  return controlHttpRequest("/v1/t3/watches", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      threadId: input.threadId,
      ...(typeof input.label === "string" ? { label: input.label } : {}),
    }),
  });
});
ipcMain.handle("t3-watches-remove", (_event, threadId) => {
  if (typeof threadId !== "string" || !threadId.trim())
    return { available: false, reason: "threadId is required" };
  return controlHttpRequest(`/v1/t3/watches/${encodeURIComponent(threadId.trim())}`, {
    method: "DELETE",
  });
});

ipcMain.handle("watch-rules-list", () => controlHttpRequest("/v1/watch-rules"));
ipcMain.handle("watch-rules-add", (_event, input) => {
  if (!input || typeof input !== "object")
    return { available: false, reason: "Watch rule payload is required" };
  return controlHttpRequest("/v1/watch-rules", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
});
ipcMain.handle("watch-rules-remove", (_event, ruleId) => {
  if (typeof ruleId !== "string" || !ruleId.trim())
    return { available: false, reason: "ruleId is required" };
  return controlHttpRequest(`/v1/watch-rules/${encodeURIComponent(ruleId.trim())}`, {
    method: "DELETE",
  });
});
ipcMain.handle("watch-rules-clear-unread", () =>
  controlHttpRequest("/v1/watch-rules/unread", { method: "DELETE" }),
);
ipcMain.handle("reminders-list", () => controlHttpRequest("/v1/reminders"));
ipcMain.handle("reminders-ack", (_event, itemId) => {
  let ackPath: string;
  try {
    ackPath = reminderAckPath(itemId);
  } catch {
    return { available: false, reason: "A reminder item ID is required" };
  }
  return controlHttpRequest(ackPath, { method: "POST" });
});
ipcMain.handle("reminders-resume", (_event, reminderId, revision) => {
  let request: ReturnType<typeof reminderResumeRequest>;
  try {
    request = reminderResumeRequest(reminderId, revision);
  } catch {
    return { available: false, reason: "A paused reminder ID and revision are required" };
  }
  return controlHttpRequest(request.path, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request.body),
  });
});

ipcMain.handle("bookmarks-list", (event) => {
  const record = controlSockets.get(event.sender.id);
  if (!record?.identity) return { available: false, reason: "Control session is not ready" };
  return controlHttpRequest(
    `/v1/sessions/${encodeURIComponent(record.identity.sessionId)}/bookmarks`,
  );
});
ipcMain.handle("bookmarks-save", (event, input) => {
  const record = controlSockets.get(event.sender.id);
  if (!record?.identity || !input || typeof input !== "object")
    return { available: false, reason: "Control session and bookmark payload are required" };
  return controlHttpRequest(
    `/v1/sessions/${encodeURIComponent(record.identity.sessionId)}/bookmarks`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Client-Id": record.clientId,
        "X-Connection-Epoch": String(record.identity.connectionEpoch),
      },
      body: JSON.stringify(input),
    },
  );
});
ipcMain.handle("bookmarks-remove", (event, bookmarkId) => {
  const record = controlSockets.get(event.sender.id);
  if (!record?.identity || typeof bookmarkId !== "string" || !bookmarkId.trim())
    return { available: false, reason: "Control session and bookmarkId are required" };
  return controlHttpRequest(
    `/v1/sessions/${encodeURIComponent(record.identity.sessionId)}/bookmarks/${encodeURIComponent(bookmarkId.trim())}`,
    {
      method: "DELETE",
      headers: {
        "X-Client-Id": record.clientId,
        "X-Connection-Epoch": String(record.identity.connectionEpoch),
      },
    },
  );
});
ipcMain.handle("bookmarks-clear", (event) => {
  const record = controlSockets.get(event.sender.id);
  if (!record?.identity) return { available: false, reason: "Control session is not ready" };
  return controlHttpRequest(
    `/v1/sessions/${encodeURIComponent(record.identity.sessionId)}/bookmarks`,
    {
      method: "DELETE",
      headers: {
        "X-Client-Id": record.clientId,
        "X-Connection-Epoch": String(record.identity.connectionEpoch),
      },
    },
  );
});

ipcMain.handle("gemini-start", async (event, identity) => {
  return geminiCoordinator.start(event.sender, identity);
});

ipcMain.handle("gemini-send-audio", (event, audio) => {
  return geminiCoordinator.sendAudio(event.sender.id, audio);
});

ipcMain.handle("gemini-close", (event) => {
  closeGemini(event.sender.id);
  return { closed: true };
});

ipcMain.handle("session-operator-model", (_event, sessionId: string, choice?: unknown) =>
  controlHttpRequest(
    `/v1/sessions/${encodeURIComponent(sessionId)}/operator-model`,
    choice === undefined
      ? undefined
      : {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(choice),
        },
  ),
);
ipcMain.handle(
  "settings-capabilities",
  (_event, search?: string, includeFavorites?: boolean, includeBrain?: boolean) => {
    const params = new URLSearchParams();
    if (search) params.set("search", search);
    if (includeFavorites) params.set("includeFavorites", "1");
    if (includeBrain) {
      params.set("includeBrain", "1");
      params.set("brainChoices", "1");
    }
    const query = params.toString();
    return controlHttpRequest(`/v1/settings/capabilities${query ? `?${query}` : ""}`);
  },
);
ipcMain.handle("connection-preference-get", () => ({
  saved: connectionPreferenceView(readConnectionPreference(daemonDirectory)),
  active: remoteRoute
    ? { mode: "remote", url: remoteRoute.url }
    : { mode: unusablePreference ? "unusable" : "local" },
}));
ipcMain.handle("connection-preference-set", async (_event, input) => {
  let preference;
  try {
    preference = nextConnectionPreference(readConnectionPreference(daemonDirectory), input);
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (preference.mode === "remote") {
    // Check the server accepts this token before switching, so a typo cannot strand the app.
    try {
      const response = await fetch(
        new URL("/v1/settings/defaults", routedControlHttpBaseUrl(preference)),
        {
          headers: { Authorization: `Bearer ${preference.token}` },
          redirect: "error",
          signal: AbortSignal.timeout(5_000),
        },
      );
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403)
        return { available: false, reason: "The server rejected this control token." };
      if (!response.ok)
        return { available: false, reason: `The server answered HTTP ${response.status}.` };
    } catch {
      return { available: false, reason: "Couldn't reach overseerd at that address." };
    }
  }
  writeConnectionPreference(daemonDirectory, preference);
  // The relaunched app inherits this environment; a later switch to Local needs the shell key back.
  if (launchOpenAiKey) process.env.OPENAI_API_KEY = launchOpenAiKey;
  app.relaunch();
  app.quit();
  return { available: true };
});
ipcMain.handle("settings-defaults-get", () => controlHttpRequest("/v1/settings/defaults"));
ipcMain.handle("settings-defaults-patch", (_event, body) =>
  controlHttpRequest("/v1/settings/defaults", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }),
);

ipcMain.handle("devices-enrollment-qr", () =>
  controlHttpRequest("/v1/android/enrollment-qr", { method: "POST" }),
);
ipcMain.handle("devices-list", () => controlHttpRequest("/v1/android/devices"));
ipcMain.handle("devices-revoke", (_event, deviceId) => {
  if (typeof deviceId !== "string" || !deviceId)
    return { available: false, reason: "invalid device id" };
  return controlHttpRequest(`/v1/android/devices/${encodeURIComponent(deviceId)}`, {
    method: "DELETE",
  });
});

const PLUGIN_NETWORK_TIMEOUT_MS = 60_000;
const postPluginJson = (endpoint: string, body: unknown, timeoutMs = 15_000) =>
  controlHttpRequest(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

const sceneRequests = new Map<string, AbortController>();
ipcMain.on("plugins-apparition-cancel", (event, key: string) => {
  if (event.senderFrame === event.sender.mainFrame)
    sceneRequests.get(event.sender.id + ":" + key)?.abort();
});
ipcMain.handle("plugins-apparition", async (event, input, key: string) => {
  const record = controlSockets.get(event.sender.id);
  if (event.senderFrame !== event.sender.mainFrame || !record?.identity)
    return { available: false, reason: "Control session is not ready" };
  const id = event.sender.id + ":" + key;
  const controller = new AbortController();
  sceneRequests.set(id, controller);
  try {
    return await controlHttpRequest("/v1/plugins/apparition/scene", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Session-Id": record.identity.sessionId,
        "X-Client-Id": record.clientId,
        "X-Connection-Epoch": String(record.identity.connectionEpoch),
      },
      body: JSON.stringify(input),
      // A user may take up to two minutes to answer a plugin approval.
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]),
    });
  } finally {
    sceneRequests.delete(id);
  }
});
ipcMain.handle("plugins-list", () => controlHttpRequest("/v1/plugins"));
ipcMain.handle("plugins-events-list", () => controlHttpRequest("/v1/plugins/events"));
ipcMain.handle("plugins-events-refresh", (_event, body) =>
  postPluginJson("/v1/plugins/events/refresh", body ?? {}, PLUGIN_NETWORK_TIMEOUT_MS),
);
ipcMain.handle("plugins-events-subscription-update", (_event, id, body) => {
  const endpoint = connectorEventSubscriptionPath(id);
  if (!endpoint) return { available: false, reason: "Invalid subscription ID." };
  return controlHttpRequest(endpoint, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
});
ipcMain.handle("plugins-events-subscription-delete", (_event, id) => {
  const endpoint = connectorEventSubscriptionPath(id);
  if (!endpoint) return { available: false, reason: "Invalid subscription ID." };
  return controlHttpRequest(endpoint, {
    method: "DELETE",
    signal: AbortSignal.timeout(PLUGIN_NETWORK_TIMEOUT_MS),
  });
});
ipcMain.handle("plugins-install", (_event, body) =>
  postPluginJson("/v1/plugins/install", body, PLUGIN_NETWORK_TIMEOUT_MS),
);
ipcMain.handle("plugins-uninstall", (_event, body) =>
  postPluginJson("/v1/plugins/uninstall", body),
);
ipcMain.handle("plugins-enable", (_event, body) => postPluginJson("/v1/plugins/enable", body));
ipcMain.handle("plugins-permission", (_event, body) =>
  postPluginJson("/v1/plugins/permission", body),
);
ipcMain.handle("plugins-secret-access", (_event, body) =>
  postPluginJson("/v1/plugins/secret-access", body),
);
ipcMain.handle("plugins-oauth-start", (_event, body) =>
  postPluginJson("/v1/plugins/oauth/start", body, PLUGIN_NETWORK_TIMEOUT_MS),
);
ipcMain.handle("plugins-oauth-disconnect", (_event, body) =>
  postPluginJson("/v1/plugins/oauth/disconnect", body),
);
ipcMain.handle("plugins-marketplace-upsert", (_event, body) =>
  postPluginJson("/v1/plugins/marketplaces", body, PLUGIN_NETWORK_TIMEOUT_MS),
);
ipcMain.handle("plugins-marketplace-remove", (_event, id) => {
  if (typeof id !== "string" || !marketplaceIdSchema.safeParse(id).success)
    return { available: false, reason: "Invalid marketplace ID." };
  return controlHttpRequest(`/v1/plugins/marketplaces/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
});
ipcMain.handle("plugins-marketplace-refresh", (_event, id) => {
  if (typeof id !== "string" || !marketplaceIdSchema.safeParse(id).success)
    return { available: false, reason: "Invalid marketplace ID." };
  return controlHttpRequest(`/v1/plugins/marketplaces/${encodeURIComponent(id)}/refresh`, {
    method: "POST",
    signal: AbortSignal.timeout(PLUGIN_NETWORK_TIMEOUT_MS),
  });
});
ipcMain.handle("plugins-open-auth-url", (event, value) => {
  if (event.senderFrame !== event.sender.mainFrame || typeof value !== "string") return;
  if (!isSafePluginAuthorizationUrl(value)) {
    throw new Error("Refused unsafe OAuth authorization URL.");
  }
  return shell.openExternal(value);
});
ipcMain.handle("usage-call", (_event, sessionId, callId) => {
  if (typeof sessionId !== "string" || !sessionId || typeof callId !== "string" || !callId)
    return { available: false, reason: "Invalid call identity." };
  return controlHttpRequest(
    `/v1/sessions/${encodeURIComponent(sessionId)}/usage?callId=${encodeURIComponent(callId)}`,
  );
});
ipcMain.handle("usage-monthly", (_event, month) => {
  if (month !== undefined) {
    if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/u.test(month))
      return { available: false, reason: "Invalid usage month." };
    return controlHttpRequest(`/v1/usage?month=${encodeURIComponent(month)}`);
  }
  return controlHttpRequest("/v1/usage");
});

const ONEPASSWORD_TEST_TIMEOUT_MS = 90_000;
ipcMain.handle("onepassword-get", () => controlHttpRequest("/v1/settings/onepassword"));
ipcMain.handle("onepassword-put", (_event, body) =>
  controlHttpRequest("/v1/settings/onepassword", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }),
);
ipcMain.handle("onepassword-test", () =>
  controlHttpRequest("/v1/settings/onepassword/test", {
    method: "POST",
    signal: AbortSignal.timeout(ONEPASSWORD_TEST_TIMEOUT_MS),
  }),
);

function sessionCatalogQuery(options: unknown): string {
  if (options === undefined) return "?limit=50";
  if (!options || typeof options !== "object") throw new Error("invalid session catalog options");
  const value = options as { limit?: unknown; cursor?: unknown };
  const limit = value.limit === undefined ? 50 : value.limit;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error("invalid session catalog limit");
  if (value.cursor !== undefined && (typeof value.cursor !== "string" || !value.cursor))
    throw new Error("invalid session catalog cursor");
  const query = new URLSearchParams({ limit: String(limit) });
  if (value.cursor !== undefined) query.set("cursor", value.cursor);
  return `?${query.toString()}`;
}

ipcMain.handle("history-catalog-page", (_event, options) => {
  try {
    return controlHttpRequest(`/v1/sessions${sessionCatalogQuery(options)}`);
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : "invalid options" };
  }
});
const topicIpc = recordedTopicIpc(
  (event: IpcMainInvokeEvent) => ({
    trustedPage: snapshotUiByWindow.get(event.sender.id)?.fromDesktopPage(event) === true,
    instance: ownsDaemon ? daemon?.desktopInstance : undefined,
    ownedRoute,
    route: ownsDaemon && ownedRoute ? controlRoute() : undefined,
  }),
  controlHttpRequest,
);
ipcMain.handle("history-catalog-status", topicIpc.status);
ipcMain.handle("history-recorded-topics", topicIpc.list);
ipcMain.handle("history-catalog-item", (_event, sessionId) => {
  if (typeof sessionId !== "string" || !sessionId)
    return { available: false, reason: "invalid session id" };
  return controlHttpRequest(`/v1/sessions/${encodeURIComponent(sessionId)}`);
});
ipcMain.handle("history-messages", (_event, sessionId, before) => {
  if (
    typeof sessionId !== "string" ||
    !sessionId ||
    (before !== undefined && (!Number.isSafeInteger(before) || before < 1))
  )
    return { available: false, reason: "Invalid chat history request" };
  return controlHttpRequest(
    `/v1/sessions/${encodeURIComponent(sessionId)}/messages${before ? "?beforeSequence=" + before : ""}`,
  );
});
ipcMain.handle("history-deletion-preview", (_event, clientId, scope) => {
  if (typeof clientId !== "string" || !clientId)
    return { available: false, reason: "invalid client id" };
  return controlHttpRequest("/v1/history/deletion-previews", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Client-Id": clientId },
    body: JSON.stringify({ scope }),
  });
});
ipcMain.handle("history-deletion-retry", (_event, clientId, deletionOperationId) => {
  if (
    typeof clientId !== "string" ||
    !clientId ||
    typeof deletionOperationId !== "string" ||
    !deletionOperationId
  )
    return { available: false, reason: "invalid deletion retry identity" };
  return controlHttpRequest(
    `/v1/history/deletion-operations/${encodeURIComponent(deletionOperationId)}/retry`,
    { method: "POST", headers: { "X-Client-Id": clientId } },
  );
});

const putOrPatchPlanJson = (endpoint: string, method: "PUT" | "PATCH", body: unknown) =>
  controlHttpRequest(endpoint, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
ipcMain.handle("session-plan-get", (_event, sessionId) => {
  if (typeof sessionId !== "string" || !sessionId)
    return { available: false, reason: "invalid session id" };
  return controlHttpRequest(`/v1/sessions/${encodeURIComponent(sessionId)}/plan`);
});
ipcMain.handle("session-plan-replace", (_event, sessionId, body) => {
  if (typeof sessionId !== "string" || !sessionId || !body || typeof body !== "object")
    return { available: false, reason: "invalid session plan request" };
  return putOrPatchPlanJson(`/v1/sessions/${encodeURIComponent(sessionId)}/plan`, "PUT", body);
});
ipcMain.handle("session-plan-patch-item", (_event, sessionId, itemId, body) => {
  if (
    typeof sessionId !== "string" ||
    !sessionId ||
    typeof itemId !== "string" ||
    !itemId ||
    !body ||
    typeof body !== "object"
  )
    return { available: false, reason: "invalid session plan item request" };
  return putOrPatchPlanJson(
    `/v1/sessions/${encodeURIComponent(sessionId)}/plan/items/${encodeURIComponent(itemId)}`,
    "PATCH",
    body,
  );
});

ipcMain.handle("openai-end-call", (_event, identity) => {
  if (
    !identity ||
    typeof identity !== "object" ||
    typeof identity.sessionId !== "string" ||
    !identity.sessionId ||
    !Number.isInteger(identity.connectionEpoch) ||
    identity.connectionEpoch < 1
  )
    return { available: false, reason: "invalid call identity" };
  return controlHttpRequest("/v1/openai/calls", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: identity.sessionId,
      connectionEpoch: identity.connectionEpoch,
      desktopAttemptId: identity.desktopAttemptId,
      ...(identity.providerSessionId !== undefined
        ? { providerSessionId: identity.providerSessionId }
        : {}),
      ...(identity.reason === "media-recovery" ? { reason: identity.reason } : {}),
    }),
  });
});

ipcMain.handle("openai-set-analysis-mode", (_event, request) => {
  if (
    !request ||
    typeof request !== "object" ||
    typeof request.sessionId !== "string" ||
    !request.sessionId ||
    !Number.isInteger(request.connectionEpoch) ||
    request.connectionEpoch < 1 ||
    typeof request.active !== "boolean" ||
    (request.forget !== undefined && typeof request.forget !== "boolean")
  )
    return { available: false, reason: "invalid analysis mode request" };
  return controlHttpRequest(`/v1/sessions/${encodeURIComponent(request.sessionId)}/analysis-mode`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      connectionEpoch: request.connectionEpoch,
      active: request.active,
      ...(request.forget !== undefined ? { forget: request.forget } : {}),
    }),
  });
});

ipcMain.handle("openai-create-call", async (event, sdp, dcid, options) => {
  const token = controlToken();
  const record = controlSockets.get(event.sender.id);
  if (!token || !record?.identity || record.socket.readyState !== WebSocketClient.OPEN)
    return { available: false, reason: "control session is not ready" };
  if (typeof sdp !== "string" || !sdp.startsWith("v=0") || sdp.length > 1_000_000)
    return { available: false, reason: "invalid SDP offer" };
  if (
    dcid !== record.openaiDataChannelId ||
    (dcid !== undefined && dcid !== OPENAI_WEBRTC_DATA_CHANNEL_ID)
  )
    return { available: false, reason: "unexpected OpenAI data channel ID" };
  const swapBody: Record<string, unknown> = {};
  if (options !== undefined) {
    if (!options || typeof options !== "object")
      return { available: false, reason: "invalid OpenAI call options" };
    const candidate = options as Record<string, unknown>;
    if (
      candidate.supportsAnalysisSwap !== undefined &&
      typeof candidate.supportsAnalysisSwap !== "boolean"
    )
      return { available: false, reason: "invalid supportsAnalysisSwap option" };
    if (
      candidate.analysisSwap !== undefined &&
      candidate.analysisSwap !== "enter" &&
      candidate.analysisSwap !== "exit"
    )
      return { available: false, reason: "invalid analysisSwap option" };
    if (
      candidate.swapGeneration !== undefined &&
      (candidate.analysisSwap === undefined ||
        typeof candidate.swapGeneration !== "number" ||
        !Number.isInteger(candidate.swapGeneration) ||
        candidate.swapGeneration < 1)
    )
      return { available: false, reason: "invalid swapGeneration option" };
    if (candidate.desktopAttemptId !== undefined)
      swapBody.desktopAttemptId = candidate.desktopAttemptId;
    if (candidate.forkPointerId !== undefined) {
      if (
        typeof candidate.forkPointerId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(candidate.forkPointerId) ||
        candidate.analysisSwap !== undefined
      )
        return { available: false, reason: "invalid recorded topic" };
      swapBody.forkPointerId = candidate.forkPointerId;
    }
    if (candidate.supportsAnalysisSwap !== undefined)
      swapBody.supportsAnalysisSwap = candidate.supportsAnalysisSwap;
    if (candidate.analysisSwap !== undefined) swapBody.analysisSwap = candidate.analysisSwap;
    if (candidate.swapGeneration !== undefined) swapBody.swapGeneration = candidate.swapGeneration;
  }
  let response;
  try {
    response = await fetch(controlHttpUrl(), {
      method: "POST",
      headers: {
        ...topicIpc.offerHeaders(event, swapBody.forkPointerId),
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...record.identity,
        ...selftestPhoneCallMetadata(),
        sdp,
        dcid,
        ...swapBody,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : "call creation failed",
    };
  }
  let text;
  try {
    text = await readBoundedResponseText(response, 1_000_000);
  } catch (error) {
    return {
      available: false,
      reason:
        error instanceof BoundedResponseTooLargeError
          ? "call response is too large"
          : "call response could not be read",
    };
  }
  if (response.status === 429) {
    const seconds = response.headers.get("retry-after");
    return {
      available: false,
      rateLimited: true,
      reason:
        seconds && /^\d+$/u.test(seconds) && Number.isSafeInteger(Number(seconds))
          ? `Voice rate limit reached. Try again in ${Number(seconds)} seconds.`
          : "Voice rate limit reached. Try again later.",
    };
  }
  if (!response.ok || text.length > 1_000_000)
    return {
      available: false,
      reason: `call creation HTTP ${response.status}`,
    };
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return { available: false, reason: "invalid call response" };
  }
  const answerSdp = payload?.answerSdp;
  if (typeof answerSdp !== "string" || !answerSdp.startsWith("v=0"))
    return { available: false, reason: "invalid call response" };
  return { available: true, answerSdp };
});

ipcMain.handle("openai-warm-connection", async (_event, request) => {
  if (
    !request ||
    typeof request !== "object" ||
    typeof request.sessionId !== "string" ||
    !request.sessionId.trim() ||
    typeof request.sdp !== "string" ||
    !request.sdp.startsWith("v=0") ||
    request.sdp.length > 1_000_000 ||
    (request.dcid !== undefined && request.dcid !== OPENAI_WEBRTC_DATA_CHANNEL_ID) ||
    (request.videoEnabled !== undefined && typeof request.videoEnabled !== "boolean")
  ) {
    return { available: false, reason: "invalid warm connection request" };
  }
  const result = await controlHttpRequest("/v1/openai/connections", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: request.sessionId.trim(),
      sdp: request.sdp,
      surface: "desktop",
      ...(request.dcid !== undefined ? { dcid: request.dcid } : {}),
      ...(request.videoEnabled !== undefined ? { videoEnabled: request.videoEnabled } : {}),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!result.available) return { available: false, reason: result.reason };
  const payload = result.body as Record<string, unknown> | undefined;
  if (
    !payload ||
    typeof payload.ticketId !== "string" ||
    typeof payload.answerSdp !== "string" ||
    !payload.answerSdp.startsWith("v=0") ||
    typeof payload.expiresAtMs !== "number"
  ) {
    return { available: false, reason: "invalid warm connection response" };
  }
  return {
    available: true,
    ticketId: payload.ticketId,
    answerSdp: payload.answerSdp,
    expiresAtMs: payload.expiresAtMs,
    surface: typeof payload.surface === "string" ? payload.surface : "desktop",
    ...(typeof payload.dcid === "number" ? { dcid: payload.dcid } : {}),
  };
});

ipcMain.handle("openai-revoke-connection", async (_event, ticketId) => {
  if (typeof ticketId !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(ticketId.trim())) {
    return { available: false, reason: "invalid ticket ID" };
  }
  return controlHttpRequest(`/v1/openai/connections/${encodeURIComponent(ticketId.trim())}`, {
    method: "DELETE",
    signal: AbortSignal.timeout(10_000),
  });
});

ipcMain.handle("openai-activate-connection", async (event, request) => {
  const record = controlSockets.get(event.sender.id);
  if (!record?.identity || record.socket.readyState !== WebSocketClient.OPEN) {
    return { available: false, reason: "control session is not ready" };
  }
  if (
    !request ||
    typeof request !== "object" ||
    typeof request.ticketId !== "string" ||
    !/^[A-Za-z0-9_-]{1,256}$/.test(request.ticketId.trim()) ||
    typeof request.providerSessionId !== "string" ||
    !/^[A-Za-z0-9_-]{1,256}$/.test(request.providerSessionId.trim()) ||
    (request.supportsAnalysisSwap !== undefined &&
      typeof request.supportsAnalysisSwap !== "boolean")
  ) {
    return { available: false, reason: "invalid activate connection request" };
  }
  const result = await controlHttpRequest("/v1/openai/connections/activate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...record.identity,
      ticketId: request.ticketId.trim(),
      desktopAttemptId: request.desktopAttemptId,
      providerSessionId: request.providerSessionId.trim(),
      surface: "desktop",
      ...(request.supportsAnalysisSwap !== undefined
        ? { supportsAnalysisSwap: request.supportsAnalysisSwap }
        : {}),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!result.available) return { available: false, reason: result.reason, status: result.status };
  const payload = result.body as Record<string, unknown> | undefined;
  if (!payload || typeof payload.ok !== "boolean") {
    return { available: false, reason: "invalid activate connection response" };
  }
  return { available: true, ...payload };
});

ipcMain.handle("telemetry-call-latency", async (_event, sample) => {
  if (!sample || typeof sample !== "object") {
    return { available: false, reason: "invalid latency sample" };
  }
  return controlHttpRequest("/v1/telemetry/call-latency", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(sample),
    signal: AbortSignal.timeout(8_000),
  });
});

async function stopDaemon() {
  quitting = true;
  ownedRoute = undefined;
  await daemon?.stop();
  daemon = undefined;
}

function daemonFailed(message: string) {
  ownedRoute = undefined;
  if (!quitting) dialog.showErrorBox("Overseer service unavailable", message);
  app.quit();
}

if (!primaryInstance) {
  app.quit();
} else {
  if (ownsDaemon) {
    app.on("before-quit", (event) => {
      if (!daemon) {
        quitting = true;
        return;
      }
      event.preventDefault();
      if (!quitting) void stopDaemon().then(() => app.quit());
    });
  }
  app.whenReady().then(async () => {
    if (quitting) return;
    if (ownsDaemon) {
      try {
        const environment = daemonEnvironment;
        if (!environment) throw new Error("Daemon environment is unavailable.");
        if (!ownedDaemonExecutable) throw new Error("Bundled overseerd executable is unavailable.");
        daemon = startOwnedDaemon({
          executable: ownedDaemonExecutable,
          directory: daemonDirectory,
          environment: {
            ...environment,
            OVERSEER_OWNER_PROFILE_DIRECTORY: app.getPath("userData"),
          },
          onUnexpectedExit: daemonFailed,
        });
        daemonEnvironment = undefined;
        const port = await daemon.ready;
        if (quitting) return;
        const token = readControlTokenFile(ownedControlTokenPath(daemonDirectory, port));
        if (!token) throw new Error("Could not read the bundled service's control token.");
        ownedRoute = { url: `ws://127.0.0.1:${port}/v1/control`, token };
      } catch (error) {
        if (!quitting) daemonFailed(error instanceof Error ? error.message : String(error));
        return;
      }
    }
    const appPath = app.getAppPath();
    const sourceRoot = path.basename(appPath) === "dist" ? path.dirname(appPath) : appPath;
    const isDevRenderer = Boolean(developmentRendererPage("renderer.html"));
    const mediapipeWasmDirs = resolveMediapipeWasmDirs({
      sourceRoot,
      isPackaged: app.isPackaged,
      isDevRenderer,
    });
    const onnxWasmDirs = resolveOnnxWasmDirs({
      sourceRoot,
      isPackaged: app.isPackaged,
      isDevRenderer,
    });
    registerChatAssets(controlHttpBaseUrl, controlToken, (id) => displayedSessionId === id);
    protocol.handle("overseer-mediapipe", (request) =>
      handleMediapipeAssetRequest(request, mediapipeWasmDirs),
    );
    protocol.handle("overseer-onnx", (request) => handleOnnxAssetRequest(request, onnxWasmDirs));
    createWindow();
  });
}
app.on("window-all-closed", () => app.quit());
