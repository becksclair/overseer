import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import type { AffectTriggerSnapshot } from "@overseer/camera-affect";
import type { MobileAffectStatusPayload, NativeAffectSampleEvent } from "./camera-affect-mobile.ts";

export type CameraFacing = "user" | "environment";
export type LiveCameraAvailability = {
  available: boolean;
  affectAvailable?: boolean;
  reason?: string;
};
export type LiveCameraState = {
  active: boolean;
  cameraId?: string;
  facing: CameraFacing;
  recordingTrace?: boolean;
  reason?: string;
  error?: string;
};
export type NativeLiveCamera = {
  availability(): Promise<LiveCameraAvailability>;
  start(options: {
    sessionId: string;
    connectionEpoch: number;
    facing: CameraFacing;
    affectEnabled?: boolean;
    recordTrace?: boolean;
  }): Promise<LiveCameraState>;
  switchFacing(options: { facing: CameraFacing }): Promise<LiveCameraState>;
  stop(options?: { reason?: string }): Promise<{ stopped: boolean; traceDir?: string }>;
  postAffect?(options: {
    cameraId: string;
    snapshot: AffectTriggerSnapshot;
  }): Promise<{ accepted: boolean }>;
  postAffectStatus?(options: {
    cameraId: string;
    status: MobileAffectStatusPayload;
  }): Promise<{ accepted: boolean }>;
  addListener(
    event: "state",
    listener: (state: LiveCameraState) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: "affectSample",
    listener: (sample: NativeAffectSampleEvent) => void,
  ): Promise<PluginListenerHandle>;
};

const bridge = registerPlugin<NativeLiveCamera>("LiveCamera");

function isUnimplementedPluginError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code === "UNIMPLEMENTED";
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
    activeSession: () => { sessionId: string; connectionEpoch: number } | undefined;
    canCapture: () => boolean;
    onStateChange?: (state: LiveCameraState) => void;
    onAvailabilityChange?: (availability: { available: boolean; affectAvailable: boolean }) => void;
    onAffectSample?: (sample: NativeAffectSampleEvent) => void;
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
  let affectAvailable = false;
  let suppressed = false;
  let operationToken = 0;
  let availabilityToken = 0;
  let pendingStopReason: string | undefined;
  let listenerHandle: PluginListenerHandle | undefined;
  let affectListenerHandle: PluginListenerHandle | undefined;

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

  async function startFromTap() {
    if (disposed || busy || active || starting) return;
    if (!available || !options.canCapture()) return;
    const session = options.activeSession();
    if (!session) return;
    const token = ++operationToken;
    busy = true;
    busyToken = token;
    starting = true;
    pendingStopReason = undefined;
    const facing = state.facing ?? defaultFacing;
    const recordTrace = options.recordTraceEnabled?.() === true;
    try {
      const next = await native.start({
        sessionId: session.sessionId,
        connectionEpoch: session.connectionEpoch,
        facing,
        ...(affectAvailable ? { affectEnabled: true } : {}),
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
            if (!isUnimplementedPluginError(error)) report(error);
          }
        }
        return;
      }
      starting = false;
      applyState(next);
    } catch (error) {
      if (!disposed && token === operationToken) {
        starting = false;
        active = false;
        state = { ...state, active: false, recordingTrace: false };
        render();
        options.onStateChange?.(state);
        report(error);
      }
    } finally {
      clearBusy(token);
    }
  }

  async function flipFacing() {
    if (disposed || busy || !active) return;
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

  async function stop(reason?: string): Promise<void> {
    if (disposed) return;
    const wasActive = active;
    const wasStarting = starting;
    const token = ++operationToken;
    pendingStopReason = reason;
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
      if (!isUnimplementedPluginError(error)) report(error);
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
      operationToken++;
      starting = false;
      busy = false;
      busyToken = undefined;
      applyState(next);
      return;
    }
    if (suppressed || (!active && !starting && pendingStopReason !== undefined)) {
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
      if (options.onAffectSample) {
        const affectHandle = await native.addListener("affectSample", (sample) => {
          if (!disposed) options.onAffectSample?.(sample);
        });
        if (disposed) {
          await affectHandle.remove();
          return;
        }
        affectListenerHandle = affectHandle;
      }
    } catch (error) {
      if (!isUnimplementedPluginError(error)) report(error);
    }
  }

  async function syncAvailability() {
    if (disposed) return;
    if (!pluginSupported) {
      available = false;
      affectAvailable = false;
      suppressed = false;
      render();
      options.onAvailabilityChange?.({ available, affectAvailable });
      return;
    }
    const token = ++availabilityToken;
    try {
      const result = await native.availability();
      if (disposed || token !== availabilityToken) return;
      available = result.available === true;
      affectAvailable = available && result.affectAvailable === true;
      suppressed = false;
      render();
      options.onAvailabilityChange?.({ available, affectAvailable });
      if (!available && (active || starting)) await stop("unavailable");
    } catch (error) {
      if (disposed || token !== availabilityToken) return;
      available = false;
      affectAvailable = false;
      suppressed = false;
      render();
      options.onAvailabilityChange?.({ available, affectAvailable });
      if (active || starting) await stop("unavailable");
      if (!isUnimplementedPluginError(error)) report(error);
    }
  }

  function onToggleClick() {
    if (busy || disposed) return;
    const task = active ? stop("user") : startFromTap();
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
    stop,
    affectAvailable: () => affectAvailable,
    currentState: () => state,
    async postAffect(
      cameraId: string,
      snapshot: AffectTriggerSnapshot,
    ): Promise<{ accepted: boolean }> {
      if (disposed || !pluginSupported || !native.postAffect) return { accepted: false };
      try {
        return await native.postAffect({ cameraId, snapshot });
      } catch {
        return { accepted: false };
      }
    },
    async postAffectStatus(
      cameraId: string,
      status: MobileAffectStatusPayload,
    ): Promise<{ accepted: boolean }> {
      if (disposed || !pluginSupported || !native.postAffectStatus) return { accepted: false };
      try {
        return await native.postAffectStatus({ cameraId, status });
      } catch {
        return { accepted: false };
      }
    },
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
      const affectHandle = affectListenerHandle;
      affectListenerHandle = undefined;
      if (affectHandle) void affectHandle.remove().catch(() => {});
    },
  };
}
