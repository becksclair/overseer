import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import {
  validateOwnerEmbedding,
  type OwnerEmbedding,
  type OwnerFaceBox,
} from "@overseer/camera-vision";
import type { MobileOwnerIdentityModelAssets } from "./owner-identity-matcher.ts";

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
  reason?: string;
  error?: string;
};
export type NativeIdentityHintEvent = {
  cameraId?: string;
  faceCount: number;
  boxes?: readonly OwnerFaceBox[];
  cropsRgb112?: readonly string[];
  ownerFaceIndex?: number;
  ownerBox?: OwnerFaceBox;
  atMs: number;
};
export type NativeIdentityHintPost = Omit<
  NativeIdentityHintEvent,
  "cameraId" | "boxes" | "cropsRgb112"
>;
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
  postIdentityHint?(options: {
    cameraId: string;
    hint: NativeIdentityHintPost;
  }): Promise<{ accepted: boolean }>;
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

export type NativeCameraOwnerProfileResponse = {
  status?: number;
  enrolled: boolean;
  profile: OwnerEmbedding | null;
  revision: string | null;
  revoked?: boolean;
};

export type NativeCameraOwnerModelResponse = {
  status?: number;
  available?: boolean;
  notModified?: boolean;
  base64?: string;
  etag?: string;
  modelName?: string;
  reason?: string;
  revoked?: boolean;
};

export type OwnerIdentityInvalidationReason =
  | "profile_stale"
  | "unenrolled"
  | "revision_changed"
  | "unauthorized"
  | "logout";

const DEFAULT_OWNER_PROFILE_FRESHNESS_MS = 30_000;

export interface MobileOwnerIdentitySyncNative {
  getCameraOwnerProfile?(): Promise<NativeCameraOwnerProfileResponse>;
  getCameraOwnerModel?(options?: { etag?: string }): Promise<NativeCameraOwnerModelResponse>;
}

export interface MobileOwnerIdentitySync {
  /** Refreshes `GET /v1/camera/owner-profile` (no-store) and invalidates caches on removal/revision change/401/403. */
  refreshOwnerProfile(): Promise<OwnerEmbedding | null>;
  /** Marks the cached profile stale with zero network I/O so the next `faceCount >= 2` event refreshes lazily. */
  invalidateProfile(): void;
  /** Returns the cached enrolled profile or fetches it on demand; returns `null` when unavailable. */
  loadOwnerProfile(): Promise<OwnerEmbedding | null>;
  /** Fetches `GET /v1/camera/owner-model` with `If-None-Match` (`304 Not Modified` reuses cached bytes). */
  loadEmbedderModel(): Promise<MobileOwnerIdentityModelAssets | null>;
  /** Clears cached profile, revision, and ONNX model bytes immediately (e.g. logout or revocation). */
  clearAll(reason?: OwnerIdentityInvalidationReason): void;
  /** Current cached profile revision (or `null`). */
  currentRevision(): string | null;
  /** True when the ONNX model bytes are currently held in memory. */
  hasCachedModel(): boolean;
}

function isUnimplementedPluginError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return typeof error === "string" && /\bunimplemented\b|not implemented/i.test(error);
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && code.toUpperCase() === "UNIMPLEMENTED") return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /\bunimplemented\b|not implemented/i.test(message);
}

function isUnauthorizedHttpError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "HTTP_401" || code === "HTTP_403") return true;
  const status = (error as { status?: unknown }).status;
  return status === 401 || status === 403;
}

/** Decodes a base64 ONNX model payload into raw bytes without logging sensitive data. */
export function decodeOwnerModelBase64(encoded: string | undefined): Uint8Array | null {
  if (typeof encoded !== "string" || encoded.length === 0) return null;
  try {
    if (typeof atob === "function") {
      const binary = atob(encoded);
      if (binary.length === 0) return null;
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i) & 0xff;
      }
      return bytes;
    }
    if (typeof Buffer !== "undefined") {
      const buf = Buffer.from(encoded, "base64");
      if (buf.byteLength === 0) return null;
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Authenticated owner-only sync client for `/v1/camera/owner-profile` and `/v1/camera/owner-model`.
 *
 * Keeps the enrolled profile and ONNX bytes strictly in transient memory, validates revision changes
 * and enrollment removals, honors `If-None-Match` / `304 Not Modified`, and immediately purges all
 * cached state on `401`/`403` revocation or logout.
 */
export function createMobileOwnerIdentitySync(options: {
  native: MobileOwnerIdentitySyncNative;
  onInvalidated?: (reason: OwnerIdentityInvalidationReason) => void;
  profileFreshnessMs?: number;
  now?: () => number;
}): MobileOwnerIdentitySync {
  const now = options.now ?? (() => Date.now());
  const profileFreshnessMs = Math.max(
    0,
    options.profileFreshnessMs ?? DEFAULT_OWNER_PROFILE_FRESHNESS_MS,
  );
  let profileUnsupported = false;
  let modelUnsupported = false;
  let cacheGeneration = 0;
  let profileGeneration = 0;
  let profileFetched = false;
  let profileFetchedAtMs = Number.NEGATIVE_INFINITY;
  let cachedProfile: OwnerEmbedding | null = null;
  let cachedRevision: string | null = null;
  let cachedModel:
    | {
        bytes: Uint8Array;
        etag?: string;
        modelName?: string;
      }
    | undefined;
  let pendingProfile: Promise<OwnerEmbedding | null> | undefined;
  let pendingModel: Promise<MobileOwnerIdentityModelAssets | null> | undefined;

  const clearCachedProfile = () => {
    profileFetched = false;
    profileFetchedAtMs = Number.NEGATIVE_INFINITY;
    cachedProfile = null;
    cachedRevision = null;
  };

  const clearCachedModel = () => {
    cachedModel = undefined;
  };

  const invalidateUnauthorized = () => {
    cacheGeneration += 1;
    profileGeneration += 1;
    clearCachedProfile();
    clearCachedModel();
    options.onInvalidated?.("unauthorized");
  };

  const invalidateProfile = () => {
    profileGeneration += 1;
    clearCachedProfile();
    pendingProfile = undefined;
    options.onInvalidated?.("profile_stale");
  };

  const refreshOwnerProfile = async (): Promise<OwnerEmbedding | null> => {
    if (profileUnsupported || !options.native.getCameraOwnerProfile) return null;
    if (pendingProfile) return pendingProfile;
    const generation = cacheGeneration;
    const myProfileGeneration = profileGeneration;
    let request: Promise<OwnerEmbedding | null> | undefined;
    request = (async (): Promise<OwnerEmbedding | null> => {
      try {
        const response = await options.native.getCameraOwnerProfile!();
        if (generation !== cacheGeneration || myProfileGeneration !== profileGeneration)
          return null;
        if (response.revoked === true || response.status === 401 || response.status === 403) {
          invalidateUnauthorized();
          return null;
        }
        if (response.enrolled !== true || response.profile === null) {
          const hadProfile = cachedProfile !== null || cachedRevision !== null;
          const hadModel = cachedModel !== undefined;
          profileFetched = true;
          profileFetchedAtMs = now();
          cachedProfile = null;
          cachedRevision = null;
          clearCachedModel();
          if (hadProfile || hadModel || response.enrolled === false) {
            options.onInvalidated?.("unenrolled");
          }
          return null;
        }
        const validated = validateOwnerEmbedding(response.profile);
        const nextRevision =
          typeof response.revision === "string" && response.revision.trim().length > 0
            ? response.revision.trim()
            : null;
        if (!validated) {
          profileFetched = true;
          profileFetchedAtMs = now();
          cachedProfile = null;
          cachedRevision = null;
          clearCachedModel();
          options.onInvalidated?.("unenrolled");
          return null;
        }
        const revisionChanged = cachedProfile !== null && cachedRevision !== nextRevision;
        const profileBecameEnrolled = cachedProfile === null && profileFetched;
        profileFetched = true;
        profileFetchedAtMs = now();
        cachedProfile = validated;
        cachedRevision = nextRevision;
        if (revisionChanged || profileBecameEnrolled) {
          options.onInvalidated?.("revision_changed");
        }
        return cachedProfile;
      } catch (error) {
        if (generation !== cacheGeneration || myProfileGeneration !== profileGeneration)
          return null;
        // A missed opt-out notification must not extend the last grant offline.
        if (isUnimplementedPluginError(error)) profileUnsupported = true;
        if (isUnauthorizedHttpError(error)) invalidateUnauthorized();
        else {
          clearCachedProfile();
          // Cache only the anonymous outcome, not a stale grant, during an outage.
          profileFetched = true;
          profileFetchedAtMs = now();
        }
        return null;
      } finally {
        if (pendingProfile === request) {
          pendingProfile = undefined;
        }
      }
    })();
    pendingProfile = request;
    return request;
  };

  const loadOwnerProfile = async (): Promise<OwnerEmbedding | null> => {
    if (pendingProfile) return pendingProfile;
    if (profileFetched && now() - profileFetchedAtMs < profileFreshnessMs) {
      return cachedProfile;
    }
    return refreshOwnerProfile();
  };

  const loadEmbedderModel = async (): Promise<MobileOwnerIdentityModelAssets | null> => {
    if (modelUnsupported || !options.native.getCameraOwnerModel) return null;
    if (pendingModel) return pendingModel;
    const generation = cacheGeneration;
    const previousModel = cachedModel;
    let request: Promise<MobileOwnerIdentityModelAssets | null> | undefined;
    request = (async (): Promise<MobileOwnerIdentityModelAssets | null> => {
      try {
        const response = await options.native.getCameraOwnerModel!(
          previousModel?.etag ? { etag: previousModel.etag } : undefined,
        );
        if (generation !== cacheGeneration) return null;
        if (response.revoked === true || response.status === 401 || response.status === 403) {
          invalidateUnauthorized();
          return null;
        }
        if (response.status === 304 || response.notModified === true) {
          if (!previousModel) return null;
          const nextEtag = response.etag ?? previousModel.etag;
          const nextModelName = response.modelName ?? previousModel.modelName;
          cachedModel = {
            bytes: previousModel.bytes,
            ...(nextEtag ? { etag: nextEtag } : {}),
            ...(nextModelName ? { modelName: nextModelName } : {}),
          };
          return {
            embedderBytes: cachedModel.bytes,
            ...(cachedModel.modelName ? { embedderModelName: cachedModel.modelName } : {}),
          };
        }
        if (response.available !== true || !response.base64) {
          return null;
        }
        const bytes = decodeOwnerModelBase64(response.base64);
        if (!bytes || bytes.byteLength === 0) return null;
        cachedModel = {
          bytes,
          ...(response.etag ? { etag: response.etag } : {}),
          ...(response.modelName ? { modelName: response.modelName } : {}),
        };
        return {
          embedderBytes: bytes,
          ...(cachedModel.modelName ? { embedderModelName: cachedModel.modelName } : {}),
        };
      } catch (error) {
        if (generation !== cacheGeneration) return null;
        if (isUnimplementedPluginError(error)) {
          modelUnsupported = true;
          return null;
        }
        if (isUnauthorizedHttpError(error)) {
          invalidateUnauthorized();
          return null;
        }
        return previousModel
          ? {
              embedderBytes: previousModel.bytes,
              ...(previousModel.modelName ? { embedderModelName: previousModel.modelName } : {}),
            }
          : null;
      } finally {
        if (pendingModel === request) {
          pendingModel = undefined;
        }
      }
    })();
    pendingModel = request;
    return request;
  };

  return {
    refreshOwnerProfile,
    invalidateProfile,
    loadOwnerProfile,
    loadEmbedderModel,
    clearAll(reason: OwnerIdentityInvalidationReason = "logout") {
      cacheGeneration += 1;
      profileGeneration += 1;
      pendingProfile = undefined;
      pendingModel = undefined;
      clearCachedProfile();
      clearCachedModel();
      options.onInvalidated?.(reason);
    },
    currentRevision: () => cachedRevision,
    hasCachedModel: () => cachedModel !== undefined,
  };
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
    onAvailabilityChange?: (availability: { available: boolean }) => void;
    onIdentityHint?: (hint: NativeIdentityHintEvent) => void;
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
      if (options.onIdentityHint) {
        const identityHandle = await native.addListener("identityHint", (hint) => {
          if (!disposed && hint.faceCount >= 2) options.onIdentityHint?.(hint);
        });
        if (disposed) {
          await identityHandle.remove();
          return;
        }
        identityListenerHandle = identityHandle;
      }
    } catch (error) {
      if (!isUnimplementedPluginError(error)) report(error);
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
    } catch (error) {
      if (disposed || token !== availabilityToken) return;
      available = false;
      suppressed = false;
      render();
      options.onAvailabilityChange?.({ available });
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
    currentState: () => state,
    async postIdentityHint(
      cameraId: string,
      hint: NativeIdentityHintPost,
    ): Promise<{ accepted: boolean }> {
      if (disposed || !pluginSupported || !native.postIdentityHint || hint.faceCount < 2) {
        return { accepted: false };
      }
      const safeHint: NativeIdentityHintPost = {
        faceCount: Math.trunc(hint.faceCount),
        ...(hint.ownerFaceIndex !== undefined ? { ownerFaceIndex: hint.ownerFaceIndex } : {}),
        ...(hint.ownerBox !== undefined ? { ownerBox: hint.ownerBox } : {}),
        atMs: Math.max(0, hint.atMs),
      };
      try {
        return await native.postIdentityHint({ cameraId, hint: safeHint });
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
      const identityHandle = identityListenerHandle;
      identityListenerHandle = undefined;
      if (identityHandle) void identityHandle.remove().catch(() => {});
    },
  };
}
