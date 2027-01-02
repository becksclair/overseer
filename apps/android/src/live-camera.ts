import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import type { OwnerEmbedding, OwnerFaceBox } from "@overseer/camera-vision";
import {
  createMobileOwnerIdentityMatcher,
  type MobileOwnerIdentityMatcher,
} from "./owner-identity-matcher.ts";

export type CameraFacing = "user" | "environment";
export type LiveCameraAvailability = {
  available: boolean;
  reason?: string;
};
export type LiveCameraState = {
  active: boolean;
  cameraId?: string;
  facing: CameraFacing;
  recordingTrace?: boolean;
  /** Set if it was no tap here: the assistant turned it on for something the owner asked. */
  startedBy?: "assistant";
  reason?: string;
  error?: string;
};
export type NativeIdentityHintEvent = {
  generation?: number;
  sequence?: number;
  capturedAtMs?: number;
  cameraId: string;
  faceCount: number;
  boxes?: readonly OwnerFaceBox[];
  cropsRgb112?: readonly string[];
  atMs: number;
};
export type NativeIdentityHintPost = {
  kind?: "match" | "lost";
  faceCount: number;
  ownerFaceIndex?: number;
  ownerBox?: OwnerFaceBox;
  atMs: number;
};
export type NativeLiveCamera = {
  availability(): Promise<LiveCameraAvailability>;
  start(options: {
    sessionId: string;
    connectionEpoch: number;
    facing: CameraFacing;
    recordTrace?: boolean;
  }): Promise<LiveCameraState>;
  switchFacing(options: { facing: CameraFacing }): Promise<LiveCameraState>;
  stop(options?: { reason?: string }): Promise<{ stopped: boolean; traceDir?: string }>;
  loadOwnerProfile(options: {
    cameraId: string;
  }): Promise<{ profile: OwnerEmbedding | null; revision?: string | null }>;
  showOwnerTrack?(options: {
    cameraId: string;
    generation: number;
    sequence: number;
    capturedAtMs: number;
    trackId: number;
    box?: OwnerFaceBox;
  }): Promise<void>;
  postIdentityHint(options: {
    cameraId: string;
    hint: NativeIdentityHintPost;
    revision?: string;
  }): Promise<{ accepted: boolean; denied?: boolean }>;
  addListener(
    event: "state",
    listener: (state: LiveCameraState) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: "identityHint",
    listener: (hint: NativeIdentityHintEvent) => void,
  ): Promise<PluginListenerHandle>;
};

const bridge = registerPlugin<NativeLiveCamera>("LiveCamera");

function pluginErrorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

export function createLiveCameraControls(
  options: {
    toggleButton: HTMLButtonElement;
    indicator: HTMLElement;
    facingLabel: HTMLElement;
    flipButton: HTMLButtonElement;
    stopButton: HTMLButtonElement;
    defaultFacing?: CameraFacing;
    recordTraceEnabled?: () => boolean;
    activeSession: () =>
      | { sessionId: string; connectionEpoch: number; callGeneration?: number }
      | undefined;
    canCapture: () => boolean;
    onStateChange?: (state: LiveCameraState) => void;
    onAvailabilityChange?: (availability: { available: boolean }) => void;
    onError: (error: unknown) => void;
  },
  native: NativeLiveCamera = bridge,
) {
  const pluginSupported = native !== bridge || Capacitor.isPluginAvailable("LiveCamera");
  const defaultFacing = options.defaultFacing ?? "environment";
  let state: LiveCameraState = { active: false, facing: defaultFacing };
  let active = false;
  let busy = false;
  let busyToken: number | undefined;
  let starting = false;
  let disposed = false;
  let available = false;
  let suppressed = false;
  let operationToken = 0;
  let availabilityToken = 0;
  let pendingStopReason: string | undefined;
  let listenerHandle: PluginListenerHandle | undefined;
  let identityListenerHandle: PluginListenerHandle | undefined;

  // The socket can change on return. Only the same phone call gets its camera back.
  let interruptedCall: number | undefined;
  let captureSession: ReturnType<typeof options.activeSession>;
  let matcher: MobileOwnerIdentityMatcher | undefined;

  function disposeMatcher() {
    void matcher?.dispose();
    matcher = undefined;
  }

  function canMatch(cameraId: string): boolean {
    const current = options.activeSession();
    return (
      !disposed &&
      active &&
      !busy &&
      !!cameraId &&
      cameraId === state.cameraId &&
      options.canCapture() &&
      !!current &&
      current.sessionId === captureSession?.sessionId &&
      current.connectionEpoch === captureSession.connectionEpoch
    );
  }

  function handleIdentityHint(event: NativeIdentityHintEvent) {
    const { cameraId } = event;
    if (!canMatch(cameraId)) return;
    if (!matcher) {
      let revision: string | null = null;
      matcher = createMobileOwnerIdentityMatcher({
        loadOwnerProfile: async () => {
          const response = await native.loadOwnerProfile({ cameraId });
          if (!canMatch(cameraId)) throw new Error("Camera changed while loading owner profile");
          // Local-only enrollments and daemons without explicit sharing grants are ineligible.
          if (!response.profile || !response.revision?.trim()) {
            revision = null;
            return null;
          }
          revision = response.revision;
          return response.profile;
        },
        currentRevision: () => (canMatch(cameraId) ? revision : null),
        showTrack: ({ generation, sequence, capturedAtMs, trackId, box }) => {
          if (box && !canMatch(cameraId)) return;
          void native
            .showOwnerTrack?.({
              cameraId,
              generation,
              sequence,
              capturedAtMs,
              trackId,
              ...(box ? { box } : {}),
            })
            .catch(() => {});
        },
        sendIdentityHint: async ({ hint }) => {
          if (!canMatch(cameraId)) return { accepted: false };
          return native.postIdentityHint({
            cameraId,
            hint: hint.ownerFaceIndex === undefined ? hint : { ...hint, kind: "match" },
            ...(hint.ownerFaceIndex !== undefined && revision ? { revision } : {}),
          });
        },
      });
    }
    void matcher.handleEvent(event).catch(() => {});
  }

  function render() {
    options.indicator.hidden = !active;
    options.indicator.textContent = "Camera on";
    options.toggleButton.setAttribute("aria-pressed", String(active));
    const facingName = state.facing === "environment" ? "Rear" : "Front";
    options.facingLabel.textContent = `${facingName}${state.recordingTrace ? " · Rec" : ""}`;
    options.toggleButton.hidden = suppressed || !available || !options.canCapture();
  }

  function report(error: unknown) {
    if (!disposed) options.onError(error);
  }

  function applyState(next: LiveCameraState) {
    if (!next.active || next.cameraId !== state.cameraId || next.facing !== state.facing) {
      disposeMatcher();
    }
    if (next.active) interruptedCall = undefined;
    else captureSession = undefined;
    state = {
      ...next,
      facing: next.facing ?? defaultFacing,
      ...(next.active && next.recordingTrace === undefined && state.recordingTrace !== undefined
        ? { recordingTrace: state.recordingTrace }
        : {}),
    };
    active = state.active === true;
    render();
    options.onStateChange?.(state);
  }

  function clearBusy(token: number | undefined) {
    if (busyToken === token) {
      busy = false;
      busyToken = undefined;
    }
  }

  async function start(resuming = false) {
    if (disposed || busy || active || starting) return;
    if (!available || !options.canCapture()) return;
    const session = options.activeSession();
    if (!session) return;
    if (resuming && session.callGeneration !== interruptedCall) {
      interruptedCall = undefined;
      return;
    }
    const token = ++operationToken;
    busy = true;
    busyToken = token;
    starting = true;
    captureSession = session;
    pendingStopReason = undefined;
    const facing = state.facing ?? defaultFacing;
    const recordTrace = options.recordTraceEnabled?.() === true;
    try {
      const next = await native.start({
        sessionId: session.sessionId,
        connectionEpoch: session.connectionEpoch,
        facing,
        recordTrace,
      });
      if (disposed) {
        try {
          await native.stop({ reason: "disposed" });
        } catch {
          // The controller is already disposed.
        }
        return;
      }
      if (token !== operationToken) {
        if (!active && !starting) {
          try {
            await native.stop({ reason: pendingStopReason ?? "cancelled" });
          } catch (error) {
            if (pluginErrorCode(error) !== "UNIMPLEMENTED") report(error);
          }
        }
        return;
      }
      starting = false;
      applyState(next);
    } catch (error) {
      if (!disposed && token === operationToken) {
        starting = false;
        applyState({ ...state, active: false, recordingTrace: false });
        // A reconnect or a wake from standby can precede Android bringing the app back.
        if (resuming && pluginErrorCode(error) === "NOT_FOREGROUND") return;
        interruptedCall = undefined;
        report(error);
      }
    } finally {
      clearBusy(token);
    }
  }

  async function flipFacing() {
    if (disposed || busy || !active) return;
    disposeMatcher();
    const facing: CameraFacing = state.facing === "environment" ? "user" : "environment";
    const token = ++operationToken;
    busy = true;
    busyToken = token;
    try {
      const next = await native.switchFacing({ facing });
      if (disposed || token !== operationToken) return;
      applyState(next);
    } catch (error) {
      if (!disposed && token === operationToken) report(error);
    } finally {
      clearBusy(token);
    }
  }

  function rememberInterruption(reason?: string) {
    if (
      reason === "backgrounded" ||
      reason === "screen_locked" ||
      reason === "standby" ||
      reason === "disconnected"
    ) {
      if (active) interruptedCall = captureSession?.callGeneration;
    } else {
      interruptedCall = undefined;
    }
  }

  async function stop(reason?: string): Promise<void> {
    if (disposed) return;
    rememberInterruption(reason);
    const wasActive = active;
    const wasStarting = starting;
    const token = ++operationToken;
    pendingStopReason = reason;
    disposeMatcher();
    captureSession = undefined;
    active = false;
    starting = false;
    state = {
      ...state,
      active: false,
      recordingTrace: false,
      ...(reason ? { reason } : {}),
    };
    render();
    if (!wasActive && !wasStarting) return;
    options.onStateChange?.(state);
    busy = true;
    busyToken = token;
    try {
      await native.stop(reason ? { reason } : undefined);
    } catch (error) {
      if (pluginErrorCode(error) !== "UNIMPLEMENTED") report(error);
    } finally {
      if (operationToken === token) {
        busy = false;
        busyToken = undefined;
      }
    }
  }

  function handleNativeState(next: LiveCameraState) {
    if (disposed) return;
    if (next.active === false) {
      rememberInterruption(next.reason);
      operationToken++;
      starting = false;
      busy = false;
      busyToken = undefined;
      applyState(next);
      return;
    }
    if (next.startedBy === "assistant") {
      // An earlier stop was about an earlier camera.
      operationToken++;
      pendingStopReason = undefined;
      suppressed = false;
      captureSession = options.activeSession();
    } else if (suppressed || (!active && !starting && pendingStopReason !== undefined)) {
      void native.stop({ reason: pendingStopReason ?? "cancelled" }).catch(() => {});
      return;
    }
    starting = false;
    applyState(next);
  }

  async function subscribe() {
    if (!pluginSupported) return;
    try {
      const handle = await native.addListener("state", handleNativeState);
      if (disposed) {
        await handle.remove();
        return;
      }
      listenerHandle = handle;
      const identityHandle = await native.addListener("identityHint", handleIdentityHint);
      if (disposed) {
        await identityHandle.remove();
        return;
      }
      identityListenerHandle = identityHandle;
    } catch (error) {
      if (pluginErrorCode(error) !== "UNIMPLEMENTED") report(error);
    }
  }

  async function syncAvailability() {
    if (disposed) return;
    if (!pluginSupported) {
      available = false;
      suppressed = false;
      render();
      options.onAvailabilityChange?.({ available });
      return;
    }
    const token = ++availabilityToken;
    try {
      const result = await native.availability();
      if (disposed || token !== availabilityToken) return;
      available = result.available === true;
      suppressed = false;
      render();
      options.onAvailabilityChange?.({ available });
      if (!available && (active || starting)) await stop("unavailable");
      if (available && interruptedCall !== undefined) await start(true);
    } catch (error) {
      if (disposed || token !== availabilityToken) return;
      available = false;
      suppressed = false;
      render();
      options.onAvailabilityChange?.({ available });
      if (active || starting) await stop("unavailable");
      if (pluginErrorCode(error) !== "UNIMPLEMENTED") report(error);
    }
  }

  function onToggleClick() {
    if (busy || disposed) return;
    const task = active ? stop("user") : start();
    void task.catch(options.onError);
  }

  function onFlipClick() {
    void flipFacing().catch(options.onError);
  }

  function onStopClick() {
    if (disposed) return;
    void stop("user").catch(options.onError);
  }

  options.toggleButton.addEventListener("click", onToggleClick);
  options.flipButton.addEventListener("click", onFlipClick);
  options.stopButton.addEventListener("click", onStopClick);
  render();
  void subscribe();

  return {
    syncAvailability,
    invalidateOwnerProfile: disposeMatcher,
    stop,
    currentState: () => state,
    async onCallEnded() {
      if (disposed) return;
      suppressed = true;
      render();
      await stop("call_ended");
    },
    async onStandby() {
      if (disposed) return;
      await stop("standby");
    },
    async onForegroundLost() {
      if (disposed) return;
      await stop("backgrounded");
    },
    async onDisconnected() {
      if (disposed) return;
      suppressed = true;
      render();
      await stop("disconnected");
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      disposeMatcher();
      operationToken++;
      active = false;
      options.indicator.hidden = true;
      options.toggleButton.hidden = true;
      options.toggleButton.setAttribute("aria-pressed", "false");
      options.toggleButton.removeEventListener("click", onToggleClick);
      options.flipButton.removeEventListener("click", onFlipClick);
      options.stopButton.removeEventListener("click", onStopClick);
      const handle = listenerHandle;
      listenerHandle = undefined;
      if (handle) void handle.remove().catch(() => {});
      const identityHandle = identityListenerHandle;
      identityListenerHandle = undefined;
      if (identityHandle) void identityHandle.remove().catch(() => {});
    },
  };
}
