import { contextBridge, ipcRenderer } from "electron";
import type { OwningClientSession, ProblemReportRequest } from "@overseer/protocol";
import type { ChatMedia } from "./chat-media.ts";
import type { ControlBootstrap } from "./control-bootstrap.ts";

type Listener = (message: string) => void;
type Identity = { sessionId: string; connectionEpoch: number };

async function problemReportReply(
  pending: Promise<{ available: boolean; reason?: string; body?: unknown }>,
) {
  const result = await pending;
  if (!result.available) throw new Error(result.reason);
  return result.body;
}

async function mediaReply(pending: Promise<{ value?: any; failed?: string }>) {
  const { value, failed } = await pending;
  if (failed) throw new Error(failed);
  return value;
}

const regionOverlay = process.argv.includes("--overseer-region-overlay");

if (regionOverlay) {
  contextBridge.exposeInMainWorld("overseerRegionSelect", {
    complete: (selection: { startX: number; startY: number; endX: number; endY: number }) =>
      ipcRenderer.send("overseer-region-select-complete", selection),
    cancel: () => ipcRenderer.send("overseer-region-select-cancel"),
  });
} else {
  const localCommands = process.argv.includes("--overseer-local-commands");
  // The service can start after the window, so each new connection says it again.
  let isDaemonHere = process.argv.includes("--overseer-local-desktop");
  // On a Mac the daemon looks at a window with the helper in the app, which a service does not have.
  const canLook = () => isDaemonHere && (localCommands || process.platform !== "darwin");

  contextBridge.exposeInMainWorld("overseer", {
    app: {
      version: () => ipcRenderer.invoke("app-version"),
    },
    appearance: {
      set: (next: import("./appearance-preference.ts").Appearance) =>
        ipcRenderer.send("appearance-set", next),
    },
    updates: {
      check: () => ipcRenderer.send("release-update-check"),
      restart: () => ipcRenderer.send("release-update-install"),
      reportIdleState: (state: import("./auto-update-coordinator.ts").DesktopIdleSnapshot) =>
        ipcRenderer.send("release-update-idle-state", state),
      noteUserActivity: () => ipcRenderer.send("release-update-user-activity"),
      onState: (listener: (state: import("./mac-release-updater.ts").MacUpdateState) => void) => {
        ipcRenderer.on("release-update-state", (_event, state) => listener(state));
      },
    },
    openLink: (url: string) => ipcRenderer.invoke("open-chat-link", url),
    problemReports: {
      defaultModel: () => problemReportReply(ipcRenderer.invoke("problem-report-default-model")),
      send: (report: ProblemReportRequest) =>
        problemReportReply(ipcRenderer.invoke("problem-report-send", report)),
    },
    media: {
      hasShareMenu: process.platform === "darwin",
      save: (media: ChatMedia) => mediaReply(ipcRenderer.invoke("chat-media-save", media)),
      share: (media: ChatMedia) => mediaReply(ipcRenderer.invoke("chat-media-share", media)),
      read: (media: ChatMedia) => mediaReply(ipcRenderer.invoke("chat-media-read", media)),
    },
    githubPreview: (href: string) => ipcRenderer.invoke("github-preview", href),
    createCall: (
      sdp: string,
      dcid?: OwningClientSession["openaiDataChannelId"],
      options?: {
        supportsAnalysisSwap?: boolean;
        desktopAttemptId?: string;
        analysisSwap?: "enter" | "exit";
        swapGeneration?: number;
      },
    ) => ipcRenderer.invoke("openai-create-call", sdp, dcid, options),
    reportCallLatency: (sample: import("@overseer/protocol").CallConnectLatencySample) =>
      ipcRenderer.invoke("telemetry-call-latency", sample),
    endCall: (identity: Identity) => ipcRenderer.invoke("openai-end-call", identity),
    setAnalysisMode: (request: {
      sessionId: string;
      connectionEpoch: number;
      active: boolean;
      forget?: boolean;
    }) => ipcRenderer.invoke("openai-set-analysis-mode", request),
    voice: {
      microphoneAccess: () => ipcRenderer.invoke("microphone-access"),
    },
    camera: {
      available: () => ipcRenderer.invoke("camera-available"),
      access: (
        source: import("./camera-access.ts").CameraPreference = "device",
        cameraId?: string,
      ) => ipcRenderer.invoke("camera-access", source, cameraId),
      begin: (input: {
        shared: boolean;
        cameraId: string;
        sessionId: string;
        connectionEpoch: number;
        callId: string;
      }) => ipcRenderer.invoke("camera-begin", input),
      sharedView: (id: string) => ipcRenderer.invoke("camera-shared-view", id),
      frame: (frame: unknown) => ipcRenderer.invoke("camera-frame", frame),
      identityHint: (input: unknown) => ipcRenderer.invoke("camera-identity-hint", input),
      identityModels: () => ipcRenderer.invoke("camera-identity-models"),
      ownerProfile: () => ipcRenderer.invoke("camera-owner-profile-get"),
      saveOwnerProfile: (embedding: unknown) =>
        ipcRenderer.invoke("camera-owner-profile-save", embedding),
      clearOwnerProfile: () => ipcRenderer.invoke("camera-owner-profile-clear"),
      ownerProfileShared: () => ipcRenderer.invoke("camera-owner-profile-shared"),
      shareOwnerProfile: (enrolledAt: string) =>
        ipcRenderer.invoke("camera-owner-profile-share", enrolledAt),
      unshareOwnerProfile: () => ipcRenderer.invoke("camera-owner-profile-unshare"),
      followSighting: (input: unknown) => ipcRenderer.invoke("camera-follow-sighting", input),
      followLook: (input: unknown) => ipcRenderer.invoke("camera-follow-look", input),
      followSet: (cameraId: string, on: boolean) =>
        ipcRenderer.invoke("camera-follow-set", cameraId, on),
      followEnabled: (on: boolean) => ipcRenderer.invoke("camera-follow-enabled", on),
      onFollow: (
        listener: (follow: {
          cameraId: string;
          state: import("./camera-follow.ts").CameraFollowState;
          takenOver: boolean;
        }) => void,
      ) => {
        const handler = (
          _event: Electron.IpcRendererEvent,
          follow: Parameters<typeof listener>[0],
        ) => listener(follow);
        ipcRenderer.on("camera-follow", handler);
        return () => ipcRenderer.removeListener("camera-follow", handler);
      },
      end: (cameraId: string, reason: string) => ipcRenderer.invoke("camera-end", cameraId, reason),
      onStopped: (listener: (stopped: { cameraId: string; reason: string }) => void) => {
        const handler = (
          _event: Electron.IpcRendererEvent,
          stopped: { cameraId: string; reason: string },
        ) => listener(stopped);
        ipcRenderer.on("camera-stopped", handler);
        return () => ipcRenderer.removeListener("camera-stopped", handler);
      },
    },
    screenShare: {
      listSources: () => ipcRenderer.invoke("screen-share-list-sources"),
      selectSource: (payload: import("./display-media-picker.ts").ScreenShareSelectSourcePayload) =>
        ipcRenderer.invoke("screen-share-select-source", payload),
      prepareAmbientShare: () => ipcRenderer.invoke("screen-share-prepare-ambient"),
      cancelSwitch: () => ipcRenderer.invoke("screen-share-cancel-switch"),
      commitActiveSource: () => ipcRenderer.invoke("screen-share-commit-source"),
      discardPendingSource: () => ipcRenderer.invoke("screen-share-discard-pending-grant"),
      notifyStopped: () => ipcRenderer.invoke("screen-share-stopped"),
      onSourceGranted: (
        listener: (source: import("./desktop-host-policy.ts").DisplayMediaPickerSource) => void,
      ) => {
        const handler = (
          _event: Electron.IpcRendererEvent,
          source: import("./desktop-host-policy.ts").DisplayMediaPickerSource,
        ) => listener(source);
        ipcRenderer.on("screen-share-source-granted", handler);
        return () => ipcRenderer.removeListener("screen-share-source-granted", handler);
      },
      onPermissionDenied: (listener: (payload: { reason: string }) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, payload: { reason: string }) =>
          listener(payload);
        ipcRenderer.on("screen-share-permission-denied", handler);
        return () => ipcRenderer.removeListener("screen-share-permission-denied", handler);
      },
      onNeedsSourceChoice: (
        listener: (payload: {
          sources: readonly import("./desktop-host-policy.ts").DisplayMediaPickerSource[];
        }) => void,
      ) => {
        const handler = (
          _event: Electron.IpcRendererEvent,
          payload: {
            sources: readonly import("./desktop-host-policy.ts").DisplayMediaPickerSource[];
          },
        ) => listener(payload);
        ipcRenderer.on("screen-share-needs-choice", handler);
        return () => ipcRenderer.removeListener("screen-share-needs-choice", handler);
      },
      onStopRequested: (listener: (payload: { reason: string }) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, payload: { reason: string }) =>
          listener(payload);
        ipcRenderer.on("screen-share-stop", handler);
        return () => ipcRenderer.removeListener("screen-share-stop", handler);
      },
    },
    service: {
      health: () => ipcRenderer.invoke("service-health"),
      address: () => ipcRenderer.invoke("service-address"),
    },
    bubble: {
      enter: (epoch: number) => ipcRenderer.invoke("voice-bubble-enter", epoch),
      exit: () => ipcRenderer.invoke("voice-bubble-exit"),
      hide: () => ipcRenderer.invoke("voice-bubble-hide"),
      present: (presentation: unknown) => ipcRenderer.invoke("voice-bubble-present", presentation),
      onEndRequest: (listener: () => void) => {
        const handler = () => listener();
        ipcRenderer.on("voice-bubble-end-request", handler);
        return () => ipcRenderer.removeListener("voice-bubble-end-request", handler);
      },
    },
    settings: {
      capabilities: (search?: string, includeFavorites?: boolean, includeBrain?: boolean) =>
        ipcRenderer.invoke("settings-capabilities", search, includeFavorites, includeBrain),
      defaults: () => ipcRenderer.invoke("settings-defaults-get"),
      updateDefaults: (body: unknown) => ipcRenderer.invoke("settings-defaults-patch", body),
      previewVoice: (options: unknown) => ipcRenderer.invoke("settings-voice-preview", options),
      learningStatus: () => ipcRenderer.invoke("learning-status"),
      camera: () => ipcRenderer.invoke("settings-camera-get"),
      updateCamera: (body: unknown) => ipcRenderer.invoke("settings-camera-put", body),
      memoryCheck: (body?: unknown) => ipcRenderer.invoke("settings-memory-check", body),
      learnedSkills: () => ipcRenderer.invoke("settings-learned-skills-get"),
      changeLearnedSkill: (body: unknown) =>
        ipcRenderer.invoke("settings-learned-skills-put", body),
      ownWriting: () => ipcRenderer.invoke("settings-own-writing-get"),
      updateOwnWriting: (body: unknown) => ipcRenderer.invoke("settings-own-writing-put", body),
      standingInstructions: () => ipcRenderer.invoke("settings-standing-get"),
      changeStandingInstruction: (body: unknown) =>
        ipcRenderer.invoke("settings-standing-put", body),
      pictures: () => ipcRenderer.invoke("settings-pictures-get"),
      savePictures: (body: unknown) => ipcRenderer.invoke("settings-pictures-put", body),
      workerProfiles: () => ipcRenderer.invoke("settings-workers-get"),
      saveWorkerProfiles: (body: unknown) => ipcRenderer.invoke("settings-workers-put", body),
      phoneLine: () => ipcRenderer.invoke("settings-phone-line-get"),
      chooseMainPhone: (body: unknown) => ipcRenderer.invoke("settings-phone-choice", body),
      updatePhoneLine: (body: unknown) => ipcRenderer.invoke("settings-phone-line-put", body),
    },
    phoneLineLive: {
      getActiveCall: () => ipcRenderer.invoke("phone-line-active-call-get"),
      whisper: (body: unknown) => ipcRenderer.invoke("phone-line-active-call-whisper", body),
      hangup: (body?: unknown) => ipcRenderer.invoke("phone-line-active-call-hangup", body),
      takeOver: (body?: unknown) => ipcRenderer.invoke("phone-line-active-call-take-over", body),
    },
    phoneInbox: {
      getSnapshot: () => ipcRenderer.invoke("phone-inbox-get"),
      reply: (body: unknown) => ipcRenderer.invoke("phone-inbox-reply", body),
      review: (itemId: string) => ipcRenderer.invoke("phone-inbox-review", { itemId }),
      remove: (itemId: string) => ipcRenderer.invoke("phone-inbox-remove", { itemId }),
      recording: (request: unknown) => ipcRenderer.invoke("phone-recording", request),
      audio: (itemId: string) => ipcRenderer.invoke("phone-inbox-audio", { itemId }),
    },
    devices: {
      issueEnrollment: () => ipcRenderer.invoke("devices-enrollment-qr"),
      list: () => ipcRenderer.invoke("devices-list"),
      revoke: (deviceId: string) => ipcRenderer.invoke("devices-revoke", deviceId),
    },
    objectives: (request: unknown) => ipcRenderer.invoke("objectives", request),
    sessionPlan: {
      get: (sessionId: string) => ipcRenderer.invoke("session-plan-get", sessionId),
      replace: (sessionId: string, body: unknown) =>
        ipcRenderer.invoke("session-plan-replace", sessionId, body),
      patchItem: (sessionId: string, itemId: string, body: unknown) =>
        ipcRenderer.invoke("session-plan-patch-item", sessionId, itemId, body),
    },
    plugins: {
      apparition: (input: unknown, key: string) =>
        ipcRenderer.invoke("plugins-apparition", input, key),
      cancelApparition: (key: string) => ipcRenderer.send("plugins-apparition-cancel", key),
      list: () => ipcRenderer.invoke("plugins-list"),
      install: (body: unknown) => ipcRenderer.invoke("plugins-install", body),
      uninstall: (body: unknown) => ipcRenderer.invoke("plugins-uninstall", body),
      setEnabled: (body: unknown) => ipcRenderer.invoke("plugins-enable", body),
      setPermission: (body: unknown) => ipcRenderer.invoke("plugins-permission", body),
      setSecretAccess: (body: unknown) => ipcRenderer.invoke("plugins-secret-access", body),
      startOAuth: (body: unknown) => ipcRenderer.invoke("plugins-oauth-start", body),
      disconnectOAuth: (body: unknown) => ipcRenderer.invoke("plugins-oauth-disconnect", body),
      upsertMarketplace: (body: unknown) => ipcRenderer.invoke("plugins-marketplace-upsert", body),
      removeMarketplace: (id: string) => ipcRenderer.invoke("plugins-marketplace-remove", id),
      refreshMarketplace: (id: string) => ipcRenderer.invoke("plugins-marketplace-refresh", id),
      openAuthorizationUrl: (url: string) => ipcRenderer.invoke("plugins-open-auth-url", url),
      listEvents: () => ipcRenderer.invoke("plugins-events-list"),
      refreshEvents: (body?: unknown) => ipcRenderer.invoke("plugins-events-refresh", body),
      updateEventSubscription: (id: string, body: unknown) =>
        ipcRenderer.invoke("plugins-events-subscription-update", id, body),
      unsubscribeEvent: (id: string) =>
        ipcRenderer.invoke("plugins-events-subscription-delete", id),
    },
    onePassword: {
      get: () => ipcRenderer.invoke("onepassword-get"),
      update: (body: unknown) => ipcRenderer.invoke("onepassword-put", body),
      testConnection: () => ipcRenderer.invoke("onepassword-test"),
    },
    usage: {
      call: (sessionId: string, callId: string) =>
        ipcRenderer.invoke("usage-call", sessionId, callId),
      monthly: (month?: string) => ipcRenderer.invoke("usage-monthly", month),
    },
    conversation: {
      page: (options: { limit: number; before?: string }) =>
        ipcRenderer.invoke("conversation-page", options),
      updates: (after: string) => ipcRenderer.invoke("conversation-updates", after),
      onCloseToTray: (listener: () => void) => {
        ipcRenderer.on("close-to-tray", () => listener());
      },
      dictationActive: (active: boolean) => ipcRenderer.send("dictation-active", active),
      transcribeDictation: (audio: ArrayBuffer, type: string, seconds: number) =>
        ipcRenderer.invoke("transcribe-dictation", audio, type, seconds),
      readAloud: (options: unknown) => ipcRenderer.invoke("read-aloud", options),
    },
    history: {
      page: (options?: { limit?: number; cursor?: string }) =>
        ipcRenderer.invoke("history-catalog-page", options),
      status: () => ipcRenderer.invoke("history-catalog-status"),
      preview: (clientId: string, scope: unknown) =>
        ipcRenderer.invoke("history-deletion-preview", clientId, scope),
      retry: (clientId: string, deletionOperationId: string) =>
        ipcRenderer.invoke("history-deletion-retry", clientId, deletionOperationId),
    },
    localCommands,
    isDaemonHere: () => isDaemonHere,
    commands: {
      list: () => ipcRenderer.invoke("desktop-commands"),
      preview: (id: string) => ipcRenderer.invoke("desktop-commands", id),
    },
    windows: {
      canLook,
      list: () =>
        canLook()
          ? ipcRenderer.invoke("desktop-eligible-windows")
          : Promise.resolve({
              status: "unavailable",
              reason: "local_only",
              message: "Window observation requires the local desktop app.",
            }),
    },
    attachments: {
      pick: (request: unknown) => ipcRenderer.invoke("attachments-pick", request),
      upload: (uploadId: string) => ipcRenderer.invoke("attachments-upload", uploadId),
      remove: (attachmentId: string) => ipcRenderer.invoke("attachments-remove", attachmentId),
      onUpdate: (listener: (update: unknown) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, update: unknown) => listener(update);
        ipcRenderer.on("attachment-upload-update", handler);
        return () => ipcRenderer.removeListener("attachment-upload-update", handler);
      },
    },
    snapshots: {
      captureRegion: () => ipcRenderer.invoke("snapshot-capture-region"),
      handoffToT3: (input: { instruction: string; snapshotId?: string; diagnosis?: string }) =>
        ipcRenderer.invoke("snapshot-handoff-to-t3", input),
    },
    t3Watches: {
      threads: () => ipcRenderer.invoke("t3-threads-list"),
      list: () => ipcRenderer.invoke("t3-watches-list"),
      add: (input: { threadId: string; label?: string }) =>
        ipcRenderer.invoke("t3-watches-add", input),
      remove: (threadId: string) => ipcRenderer.invoke("t3-watches-remove", threadId),
    },
    watchRules: {
      list: () => ipcRenderer.invoke("watch-rules-list"),
      add: (input: {
        name: string;
        source?: "t3" | "build" | "connector" | "any";
        kinds?: readonly string[];
        containsText?: string;
        action: "nudge" | "silent" | "badge";
      }) => ipcRenderer.invoke("watch-rules-add", input),
      remove: (ruleId: string) => ipcRenderer.invoke("watch-rules-remove", ruleId),
      clearUnread: () => ipcRenderer.invoke("watch-rules-clear-unread"),
    },
    connection: {
      get: () => ipcRenderer.invoke("connection-preference-get"),
      set: (input: { mode: "local" | "remote"; url?: string; token?: string }) =>
        ipcRenderer.invoke("connection-preference-set", input),
    },
    screen: {
      presence: () => ipcRenderer.invoke("screen-presence"),
      onLockChange: (listener: (isLocked: boolean) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, isLocked: boolean) =>
          listener(isLocked);
        ipcRenderer.on("screen-lock-changed", handler);
        return () => ipcRenderer.removeListener("screen-lock-changed", handler);
      },
    },
    alerts: {
      onOpen: (listener: (target: import("./desktop-alerts.ts").AlertTarget) => void) => {
        const handler = (
          _event: Electron.IpcRendererEvent,
          target: Parameters<typeof listener>[0],
        ) => listener(target);
        ipcRenderer.on("alert-opened", handler);
        return () => ipcRenderer.removeListener("alert-opened", handler);
      },
    },
    reminders: {
      list: () => ipcRenderer.invoke("reminders-list"),
      ack: (itemId: string) => ipcRenderer.invoke("reminders-ack", itemId),
      resume: (reminderId: string, revision: number) =>
        ipcRenderer.invoke("reminders-resume", reminderId, revision),
    },
    bookmarks: {
      list: () => ipcRenderer.invoke("bookmarks-list"),
      save: (input: {
        decisionSummary: string;
        appName?: string;
        windowTitle?: string;
        t3ThreadId?: string;
        t3ThreadTitle?: string;
      }) => ipcRenderer.invoke("bookmarks-save", input),
      remove: (bookmarkId: string) => ipcRenderer.invoke("bookmarks-remove", bookmarkId),
      clear: () => ipcRenderer.invoke("bookmarks-clear"),
    },
    control: {
      connect: async (bootstrap: ControlBootstrap) => {
        const connected = await ipcRenderer.invoke("control-connect", bootstrap);
        if (connected.available) ({ isDaemonHere } = connected);
        return connected;
      },
      send: (message: unknown) => ipcRenderer.invoke("control-send", message),
      disconnect: () => ipcRenderer.invoke("control-disconnect"),
      onMessage: (listener: Listener) => {
        const handler = (_event: Electron.IpcRendererEvent, message: string) => listener(message);
        ipcRenderer.on("control-message", handler);
        return () => ipcRenderer.removeListener("control-message", handler);
      },
      onStatus: (listener: Listener) => {
        const handler = (_event: Electron.IpcRendererEvent, message: string) => listener(message);
        ipcRenderer.on("control-status", handler);
        return () => ipcRenderer.removeListener("control-status", handler);
      },
    },
  });
}
