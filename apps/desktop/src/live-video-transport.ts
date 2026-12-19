/**
 * Manages full-duplex H.264 outbound WebRTC video for Desktop OpenAI Realtime calls:
 * - Pre-negotiates a sendonly video transceiver with H.264 prioritized before createOffer().
 * - Keeps videoSender.track === null until camera or live screen share is explicitly enabled ($0 idle).
 * - Guards track attachment on accepted remote direction (sendonly / sendrecv).
 * - Supports zero-restart camera <-> screen share switching on the single videoSender.
 * - Preserves live video continuity across Analysis Mode WebRTC peer hot-swaps (enter & exit).
 * - Reads outbound-rtp WebRTC video stats cleanly for diagnostics.
 */

export type LiveVideoSource = "none" | "camera" | "screen";

export type ScreenSharePhase = "off" | "starting" | "on";

export type ScreenShareStopReason = "user" | "ended" | "standby" | "call-ended" | "window-closed";

export interface VideoCodecCapabilityLike {
  mimeType: string;
  clockRate: number;
  channels?: number;
  sdpFmtpLine?: string;
}

export interface VideoTrackLike {
  readonly id?: string;
  readonly kind: string;
  readonly readyState: string;
  readonly label?: string;
  stop(): void;
  addEventListener?(type: "ended", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener?(type: "ended", listener: () => void): void;
}

export interface VideoStreamLike {
  getTracks(): VideoTrackLike[];
  getVideoTracks(): VideoTrackLike[];
}

export interface VideoSenderLike {
  readonly track: VideoTrackLike | null;
  replaceTrack(track: VideoTrackLike | null): Promise<void>;
  getStats?(): Promise<RTCStatsReportLike>;
}

export interface VideoTransceiverLike {
  readonly sender: VideoSenderLike;
  readonly direction?: RTCRtpTransceiverDirection;
  readonly currentDirection: RTCRtpTransceiverDirection | null;
  setCodecPreferences?(codecs: VideoCodecCapabilityLike[]): void;
}

export interface RTCStatsReportLike {
  forEach(callback: (value: unknown, key: string) => void): void;
  get?(key: string): unknown;
}

export interface VideoPeerLike {
  addTransceiver(trackOrKind: string, init?: RTCRtpTransceiverInit): VideoTransceiverLike;
  getStats?(): Promise<RTCStatsReportLike>;
}

export type GetVideoCapabilities = () =>
  | { codecs: readonly VideoCodecCapabilityLike[] }
  | null
  | undefined;

export type GetDisplayMedia = (constraints: DisplayMediaStreamOptions) => Promise<VideoStreamLike>;

export interface PreparedVideoTransceiver {
  transceiver: VideoTransceiverLike;
  h264Preferred: boolean;
}

export interface LiveVideoOutboundStats {
  bytesSent: number;
  framesEncoded: number;
  framesSent: number;
  fps: number | null;
  codec: string | null;
  currentDirection: RTCRtpTransceiverDirection | null;
  timestampMs: number;
}

export interface LiveVideoViewState {
  source: LiveVideoSource;
  screenSharePhase: ScreenSharePhase;
  screenShareStream: VideoStreamLike | null;
  screenShareSourceName: string | null;
  canSendVideo: boolean;
  h264Preferred: boolean;
  currentDirection: RTCRtpTransceiverDirection | null;
  trackAttached: boolean;
  notice: string | undefined;
  announcement: string;
}

export interface LiveVideoTransportSnapshot {
  source: LiveVideoSource;
  trackAttached: boolean;
  currentDirection: RTCRtpTransceiverDirection | null;
  canSendVideo: boolean;
  h264Preferred: boolean;
  stats: LiveVideoOutboundStats | null;
}

export interface LiveVideoSwapSession {
  commit(
    nextPeer: VideoPeerLike,
    nextPrepared: PreparedVideoTransceiver,
  ): Promise<{ attached: boolean }>;
  restore(): Promise<{ restored: boolean }>;
  abandon(): void;
}

export interface LiveVideoTransportOptions {
  getCapabilities?: GetVideoCapabilities;
  getDisplayMedia?: GetDisplayMedia;
  now?: () => number;
  /**
   * Consumes the human-readable source name explicitly chosen in the in-app fallback picker,
   * if one was used for the current `getDisplayMedia` request. Falls back to `track.label`.
   */
  consumeChosenScreenSourceName?: () => string | null | undefined;
  /**
   * Invoked before `getDisplayMedia` for one-step ambient screen sharing (not explicit picker
   * selections) so the host resets any previously aborted switch back to ambient mode.
   */
  onPrepareAmbientScreenShare?: () => void | Promise<void>;
  /** Invoked once a started or switched screen-share track has been committed onto the sender. */
  onScreenShareCommitted?: () => void | Promise<void>;
  /** Invoked when a screen-share start or switch fails/cancels before committing its track. */
  onScreenShareAborted?: () => void | Promise<void>;
  /** Invoked when switching to live screen share while camera is active so camera shuts down cleanly. */
  onStopCamera?: () => void | Promise<void>;
  /** Invoked whenever view/transport state changes. */
  onStateChange?: (state: LiveVideoViewState) => void;
}

const defaultGetVideoCapabilities: GetVideoCapabilities = () => {
  if (typeof RTCRtpSender === "undefined" || typeof RTCRtpSender.getCapabilities !== "function")
    return undefined;
  return RTCRtpSender.getCapabilities("video");
};

const defaultGetDisplayMedia: GetDisplayMedia = async (constraints) => {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getDisplayMedia !== "function"
  ) {
    const error = new Error("getDisplayMedia is not supported");
    error.name = "NotSupportedError";
    throw error;
  }
  return navigator.mediaDevices.getDisplayMedia(constraints);
};

/**
 * Reorders WebRTC video codecs so `video/H264` is strictly prioritized first, followed by
 * `video/rtx` and remaining codecs in their original order as fallback.
 */
export function prioritizeH264Codecs(
  codecs: readonly VideoCodecCapabilityLike[],
): VideoCodecCapabilityLike[] {
  const h264: VideoCodecCapabilityLike[] = [];
  const rtx: VideoCodecCapabilityLike[] = [];
  const other: VideoCodecCapabilityLike[] = [];
  for (const codec of codecs) {
    const mime = codec.mimeType.toLowerCase();
    if (mime === "video/h264") h264.push(codec);
    else if (mime === "video/rtx") rtx.push(codec);
    else other.push(codec);
  }
  if (h264.length === 0) return [...codecs];
  return [...h264, ...rtx, ...other];
}

/**
 * Pre-negotiates a sendonly video transceiver on `peer` before `createOffer()` with `track === null`
 * and H.264 prioritized when codec capabilities are available.
 */
export function prepareVideoTransceiver(
  peer: VideoPeerLike,
  options: { getCapabilities?: GetVideoCapabilities } = {},
): PreparedVideoTransceiver {
  const transceiver = peer.addTransceiver("video", { direction: "sendonly" });
  const getCapabilities = options.getCapabilities ?? defaultGetVideoCapabilities;
  let h264Preferred = false;
  try {
    const capabilities = getCapabilities();
    const codecs = capabilities?.codecs;
    if (
      codecs &&
      codecs.length > 0 &&
      typeof transceiver.setCodecPreferences === "function" &&
      codecs.some((codec) => codec.mimeType.toLowerCase() === "video/h264")
    ) {
      const ordered = prioritizeH264Codecs(codecs);
      transceiver.setCodecPreferences(ordered);
      h264Preferred = true;
    }
  } catch {
    // Gracefully no-op when codec preferences are unsupported by the runtime or mock.
  }
  return { transceiver, h264Preferred };
}

/** Returns true only when the remote SDP answer accepted outbound video on this transceiver. */
export function canSendVideoOnTransceiver(transceiver: VideoTransceiverLike | undefined): boolean {
  return (
    transceiver?.currentDirection === "sendonly" || transceiver?.currentDirection === "sendrecv"
  );
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

function nonNegativeRounded(value: unknown, digits = 1): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Reads `outbound-rtp` video statistics (bytesSent, framesEncoded, framesSent, fps, codec,
 * currentDirection) from the active peer or video sender.
 */
export async function readOutboundVideoStats(
  peer: VideoPeerLike | undefined,
  transceiver: VideoTransceiverLike | undefined,
  options: { now?: () => number; previous?: LiveVideoOutboundStats | null } = {},
): Promise<LiveVideoOutboundStats | null> {
  if (!peer && !transceiver) return null;
  let report: RTCStatsReportLike | undefined;
  try {
    if (typeof peer?.getStats === "function") report = await peer.getStats();
    else if (typeof transceiver?.sender.getStats === "function")
      report = await transceiver.sender.getStats();
  } catch {
    return null;
  }
  if (!report || typeof report.forEach !== "function") return null;

  const codecs = new Map<string, string>();
  let outboundVideo: Record<string, unknown> | undefined;

  report.forEach((raw, key) => {
    if (!raw || typeof raw !== "object") return;
    const entry = raw as Record<string, unknown>;
    if (entry.type === "codec" && typeof entry.mimeType === "string") {
      const id = typeof entry.id === "string" ? entry.id : key;
      codecs.set(id, entry.mimeType);
    } else if (
      entry.type === "outbound-rtp" &&
      (entry.kind === "video" || entry.mediaType === "video")
    ) {
      outboundVideo = entry;
    }
  });

  if (!outboundVideo) return null;

  const timestampMs = (options.now ?? Date.now)();
  const bytesSent = nonNegativeInt(outboundVideo.bytesSent);
  const framesEncoded = nonNegativeInt(outboundVideo.framesEncoded);
  const framesSent = nonNegativeInt(outboundVideo.framesSent);

  let fps = nonNegativeRounded(outboundVideo.framesPerSecond, 1);
  if (fps === null && options.previous) {
    const dtMs = timestampMs - options.previous.timestampMs;
    const dFrames = framesSent - options.previous.framesSent;
    if (dtMs >= 250 && dFrames >= 0) {
      fps = Math.round((dFrames / (dtMs / 1000)) * 10) / 10;
    }
  }

  let codec: string | null = null;
  if (typeof outboundVideo.codecId === "string") {
    codec = codecs.get(outboundVideo.codecId) ?? null;
    if (codec === null && typeof report.get === "function") {
      const codecEntry = report.get(outboundVideo.codecId) as Record<string, unknown> | undefined;
      if (typeof codecEntry?.mimeType === "string") codec = codecEntry.mimeType;
    }
  }

  return {
    bytesSent,
    framesEncoded,
    framesSent,
    fps,
    codec,
    currentDirection: transceiver?.currentDirection ?? null,
    timestampMs,
  };
}

/** Converts display-capture errors (including Electron desktopCapturer / permission denial) into a calm notice. */
export function friendlyScreenShareError(error: unknown): string {
  const name =
    error && typeof error === "object" && "name" in error && typeof error.name === "string"
      ? error.name
      : "";
  const message =
    error instanceof Error
      ? error.message
      : error &&
          typeof error === "object" &&
          "message" in error &&
          typeof error.message === "string"
        ? error.message
        : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return "Screen sharing was denied or cancelled.";
  }
  if (name === "AbortError") {
    return "Screen sharing was cancelled.";
  }
  if (name === "NotFoundError") {
    return "No shareable screen or window was found.";
  }
  if (
    name === "NotSupportedError" ||
    /not supported|desktopCapturer|display media/iu.test(message)
  ) {
    return "Live screen sharing is not available in this desktop host.";
  }
  return "Screen sharing could not be started.";
}

function stopUniqueTracks(stream: VideoStreamLike | undefined, extraTrack?: VideoTrackLike): void {
  const tracks = new Set<VideoTrackLike>();
  if (stream) {
    for (const track of stream.getTracks()) tracks.add(track);
  }
  if (extraTrack) tracks.add(extraTrack);
  for (const track of tracks) {
    try {
      track.stop();
    } catch {
      // Track may already be stopped.
    }
  }
}

function stopSingleTrack(track: VideoTrackLike | undefined): void {
  if (!track) return;
  try {
    track.stop();
  } catch {
    // Track may already be stopped.
  }
}

function subscribeTrackEnded(track: VideoTrackLike, onEnded: () => void): () => void {
  if (typeof track.addEventListener !== "function") return () => {};
  track.addEventListener("ended", onEnded, { once: true });
  return () => {
    track.removeEventListener?.("ended", onEnded);
  };
}

type PendingScreenShareBlock =
  | { kind: "permission-denied"; reason: string }
  | { kind: "needs-choice" };

export function createLiveVideoTransport(options: LiveVideoTransportOptions = {}) {
  const getCapabilities = options.getCapabilities ?? defaultGetVideoCapabilities;
  const getDisplayMedia = options.getDisplayMedia ?? defaultGetDisplayMedia;
  const now = options.now ?? Date.now;

  let activePeer: VideoPeerLike | undefined;
  let activeTransceiver: VideoTransceiverLike | undefined;
  let h264Preferred = false;
  let source: LiveVideoSource = "none";
  let screenSharePhase: ScreenSharePhase = "off";
  let activeTrack: VideoTrackLike | undefined;
  let activeScreenStream: VideoStreamLike | undefined;
  let screenShareSourceName: string | null = null;
  let pendingGrantedSourceName: string | null = null;
  let screenShareSwitching = false;
  let pendingScreenShareBlock: PendingScreenShareBlock | null = null;
  let lastScreenShareRejectedEpoch = 0;
  let unsubscribeEnded: (() => void) | undefined;
  let trackAttached = false;
  let swapping = false;
  let swapEpoch = 0;
  let peerGeneration = 0;
  let screenStartEpoch = 0;
  let sourceEpoch = 0;
  let senderOpEpoch = 0;
  let senderOpChain: Promise<void> = Promise.resolve();
  let notice: string | undefined;
  let announcement = "";
  let lastStats: LiveVideoOutboundStats | null = null;

  const enqueueSenderOp = <T>(op: () => Promise<T>): Promise<T> => {
    const next = senderOpChain.then(op, op);
    senderOpChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const notifyScreenShareCommitted = () => {
    try {
      void Promise.resolve(options.onScreenShareCommitted?.()).catch(() => {});
    } catch {
      // Host observer failure must not break active screen sharing.
    }
  };

  const notifyScreenShareAborted = () => {
    try {
      void Promise.resolve(options.onScreenShareAborted?.()).catch(() => {});
    } catch {
      // Host observer failure must not break screen-share cleanup.
    }
  };

  const viewState = (): LiveVideoViewState => ({
    source,
    screenSharePhase,
    screenShareStream: activeScreenStream ?? null,
    screenShareSourceName,
    canSendVideo: canSendVideoOnTransceiver(activeTransceiver),
    h264Preferred,
    currentDirection: activeTransceiver?.currentDirection ?? null,
    trackAttached,
    notice,
    announcement,
  });

  const emit = () => {
    options.onStateChange?.(viewState());
  };

  const clearEndedListener = () => {
    unsubscribeEnded?.();
    unsubscribeEnded = undefined;
  };

  const detachSenderTrack = async (
    transceiver: VideoTransceiverLike | undefined,
  ): Promise<void> => {
    if (!transceiver) return;
    const myEpoch = ++senderOpEpoch;
    await enqueueSenderOp(async () => {
      // If a newer attach/detach superseded us on the same active transceiver while a live track
      // is already queued to replace it, skip the redundant null hop so we never detach it.
      if (
        transceiver === activeTransceiver &&
        myEpoch !== senderOpEpoch &&
        activeTrack !== undefined &&
        !swapping
      ) {
        return;
      }
      if (transceiver.sender.track !== null) {
        await transceiver.sender.replaceTrack(null).catch(() => {});
      }
      if (transceiver === activeTransceiver && myEpoch === senderOpEpoch) {
        trackAttached = false;
      }
    });
  };

  const attachTrackToActiveSender = async (
    track: VideoTrackLike,
  ): Promise<{ attached: boolean; reason?: string }> => {
    if (swapping) {
      trackAttached = false;
      return { attached: false, reason: "swap-in-progress" };
    }
    const transceiver = activeTransceiver;
    if (!transceiver || !canSendVideoOnTransceiver(transceiver)) {
      trackAttached = false;
      return { attached: false, reason: "negotiated-direction-disallows-send" };
    }
    if (track.readyState === "ended") {
      trackAttached = false;
      return { attached: false, reason: "track-ended" };
    }
    const myEpoch = ++senderOpEpoch;
    return enqueueSenderOp(async () => {
      if (
        myEpoch !== senderOpEpoch ||
        swapping ||
        transceiver !== activeTransceiver ||
        activeTrack !== track
      ) {
        return { attached: false, reason: "state-changed" };
      }
      if (track.readyState === "ended") {
        if (transceiver === activeTransceiver) trackAttached = false;
        return { attached: false, reason: "track-ended" };
      }
      await transceiver.sender.replaceTrack(track);
      if (transceiver !== activeTransceiver || activeTrack !== track || swapping) {
        // Only clear the sender if this op is still the latest sender op on this transceiver (or
        // if the transceiver itself was swapped out). When a newer stop/start/attach already bumped
        // `senderOpEpoch`, that queued op owns the sender and we must NOT call `replaceTrack(null)`
        // after it.
        const ownsTransceiver = transceiver !== activeTransceiver || myEpoch === senderOpEpoch;
        if (ownsTransceiver && transceiver.sender.track === track) {
          await transceiver.sender.replaceTrack(null).catch(() => {});
          if (transceiver === activeTransceiver) trackAttached = false;
        } else if (
          transceiver === activeTransceiver &&
          myEpoch === senderOpEpoch &&
          (!activeTrack || swapping)
        ) {
          trackAttached = false;
        }
        return { attached: false, reason: "state-changed" };
      }
      trackAttached = transceiver.sender.track === track;
      return { attached: trackAttached };
    });
  };

  const consumeResolvedScreenSourceName = (): string | null => {
    const granted = pendingGrantedSourceName;
    pendingGrantedSourceName = null;
    const chosen = options.consumeChosenScreenSourceName?.()?.trim() || null;
    return granted ?? chosen;
  };

  const consumePendingScreenShareBlock = (): PendingScreenShareBlock | null => {
    const blocked = pendingScreenShareBlock;
    pendingScreenShareBlock = null;
    return blocked;
  };

  const stopScreenShareInternal = async (
    reason: ScreenShareStopReason = "user",
    optionsArg: { clearNotice?: boolean; emitState?: boolean; bumpSourceEpoch?: boolean } = {},
  ): Promise<void> => {
    screenStartEpoch += 1;
    const hadScreen =
      source === "screen" || screenSharePhase !== "off" || activeScreenStream !== undefined;
    const stream = activeScreenStream;
    const track = source === "screen" ? activeTrack : undefined;

    if (source === "screen") {
      if (optionsArg.bumpSourceEpoch !== false) sourceEpoch += 1;
      clearEndedListener();
      source = "none";
      activeTrack = undefined;
      trackAttached = false;
      lastStats = null;
    }
    screenSharePhase = "off";
    screenShareSwitching = false;
    activeScreenStream = undefined;
    screenShareSourceName = null;
    pendingGrantedSourceName = null;
    pendingScreenShareBlock = null;
    lastScreenShareRejectedEpoch = 0;
    options.consumeChosenScreenSourceName?.();

    if (hadScreen) {
      if (optionsArg.clearNotice) {
        notice = undefined;
      } else if (reason === "standby") {
        notice = "Screen sharing stopped for standby.";
      } else if (reason === "ended") {
        notice = "Screen sharing stopped.";
      } else {
        notice = undefined;
      }
      announcement = notice ?? "Screen sharing off";
      if (optionsArg.emitState !== false) emit();
    }

    if (track !== undefined) {
      await detachSenderTrack(activeTransceiver);
    }
    stopUniqueTracks(stream, track);
  };

  return {
    state: viewState,

    /** Monotonic peer generation incremented on bindPeer, beginSwap, commit, restore, abandon, and reset. */
    getPeerGeneration(): number {
      return peerGeneration;
    },

    /** Whether an Analysis Mode WebRTC hot-swap is currently in flight. */
    isSwapping(): boolean {
      return swapping;
    },

    snapshot(): LiveVideoTransportSnapshot {
      return {
        source,
        trackAttached,
        currentDirection: activeTransceiver?.currentDirection ?? null,
        canSendVideo: canSendVideoOnTransceiver(activeTransceiver),
        h264Preferred,
        stats: lastStats,
      };
    },

    /** Pre-negotiate a sendonly video transceiver with H.264 prioritized before createOffer(). */
    preparePeer(peer: VideoPeerLike): PreparedVideoTransceiver {
      return prepareVideoTransceiver(peer, { getCapabilities });
    },

    /** Bind a newly negotiated peer after setRemoteDescription(). Leaves sender.track null when idle. */
    async bindPeer(peer: VideoPeerLike, prepared: PreparedVideoTransceiver): Promise<boolean> {
      peerGeneration += 1;
      activePeer = peer;
      activeTransceiver = prepared.transceiver;
      h264Preferred = prepared.h264Preferred;
      swapping = false;
      lastStats = null;
      trackAttached = false;

      if (activeTrack && activeTrack.readyState !== "ended") {
        await attachTrackToActiveSender(activeTrack).catch(() => {});
      }
      emit();
      return canSendVideoOnTransceiver(activeTransceiver);
    },

    /**
     * Attaches a live camera video track onto the single videoSender without restarting WebRTC.
     * Mutually exclusive with live screen share: cleanly stops any active screen share first.
     */
    async attachCameraTrack(
      track: VideoTrackLike,
    ): Promise<{ attached: boolean; reason?: string }> {
      const epoch = ++sourceEpoch;
      if (source === "screen" || screenSharePhase !== "off" || activeScreenStream) {
        await stopScreenShareInternal("user", {
          clearNotice: true,
          emitState: false,
          bumpSourceEpoch: false,
        });
      }
      if (epoch !== sourceEpoch) {
        return { attached: false, reason: "cancelled" };
      }
      clearEndedListener();
      source = "camera";
      activeTrack = track;
      lastStats = null;
      unsubscribeEnded = subscribeTrackEnded(track, () => {
        if (source === "camera" && activeTrack === track) {
          void detachCamera({ stopTrack: true });
        }
      });
      const result = await attachTrackToActiveSender(track);
      if (epoch !== sourceEpoch) {
        return { attached: false, reason: "cancelled" };
      }
      emit();
      return result;
    },

    /** Immediately detaches the camera track (`replaceTrack(null)`) and stops it so video stops flowing. */
    detachCamera,

    /**
     * Starts lightweight view-only live screen sharing via `getDisplayMedia({ video: true, audio: false })`
     * on the same `videoSender`. Distinct from Computer Use (no GUI input/click/file authority).
     */
    async startScreenShare(
      startOptions: { explicitSelection?: boolean } = {},
    ): Promise<{ started: boolean; reason?: string }> {
      if (screenSharePhase === "starting") return { started: false, reason: "starting" };
      if (screenSharePhase === "on") return { started: true };
      if (!swapping && !canSendVideoOnTransceiver(activeTransceiver)) {
        notice = "Live video is not available on this call.";
        announcement = notice;
        emit();
        return { started: false, reason: "negotiated-direction-disallows-send" };
      }

      const epoch = ++screenStartEpoch;
      sourceEpoch += 1;
      screenSharePhase = "starting";
      screenShareSourceName = null;
      pendingGrantedSourceName = null;
      pendingScreenShareBlock = null;
      lastScreenShareRejectedEpoch = 0;
      notice = undefined;
      announcement = "Starting screen share";
      emit();

      if (!startOptions.explicitSelection && options.onPrepareAmbientScreenShare) {
        try {
          await options.onPrepareAmbientScreenShare();
        } catch {
          // Host preparation failure must not block getDisplayMedia.
        }
        if (epoch !== screenStartEpoch) {
          return { started: false, reason: "cancelled" };
        }
      }

      let stream: VideoStreamLike;
      try {
        stream = await getDisplayMedia({ video: true, audio: false });
      } catch (error) {
        consumeResolvedScreenSourceName();
        if (epoch !== screenStartEpoch) return { started: false, reason: "cancelled" };
        notifyScreenShareAborted();
        const blocked = consumePendingScreenShareBlock();
        lastScreenShareRejectedEpoch = epoch;
        screenSharePhase = "off";
        screenShareSourceName = null;
        if (blocked?.kind === "needs-choice") {
          notice = undefined;
          announcement = "Choose a display or window to share";
          emit();
          return { started: false, reason: "needs-choice" };
        }
        const message =
          blocked?.kind === "permission-denied" ? blocked.reason : friendlyScreenShareError(error);
        notice = message;
        announcement = message;
        emit();
        return { started: false, reason: message };
      }

      const displayTrack = stream
        .getVideoTracks()
        .find((candidate) => candidate.readyState !== "ended");
      if (!displayTrack) {
        consumeResolvedScreenSourceName();
        stopUniqueTracks(stream);
        if (epoch === screenStartEpoch) {
          notifyScreenShareAborted();
          screenSharePhase = "off";
          screenShareSourceName = null;
          notice = "No live screen video track was returned.";
          announcement = notice;
          emit();
        }
        return { started: false, reason: "no-video-track" };
      }

      if (epoch !== screenStartEpoch) {
        consumeResolvedScreenSourceName();
        stopUniqueTracks(stream);
        return { started: false, reason: "cancelled" };
      }

      // Mutually exclusive with camera: cleanly stop camera before attaching screen share.
      const previousCameraTrack = source === "camera" ? activeTrack : undefined;
      if (source === "camera") {
        clearEndedListener();
        source = "none";
        activeTrack = undefined;
        trackAttached = false;
      }
      if (options.onStopCamera) {
        try {
          await options.onStopCamera();
        } catch {
          // Camera shutdown failure must not break screen sharing.
        }
      }
      stopSingleTrack(previousCameraTrack);

      if (epoch !== screenStartEpoch || displayTrack.readyState === "ended") {
        consumeResolvedScreenSourceName();
        stopUniqueTracks(stream);
        if (epoch === screenStartEpoch) {
          notifyScreenShareAborted();
          screenSharePhase = "off";
          screenShareSourceName = null;
          emit();
        }
        return { started: false, reason: "cancelled" };
      }

      const chosenSourceName = consumeResolvedScreenSourceName();
      const trackLabel =
        typeof displayTrack.label === "string" && displayTrack.label.trim()
          ? displayTrack.label.trim()
          : null;
      source = "screen";
      screenSharePhase = "on";
      activeScreenStream = stream;
      activeTrack = displayTrack;
      lastStats = null;
      screenShareSourceName = chosenSourceName ?? trackLabel;
      notice = undefined;
      announcement = screenShareSourceName
        ? `Sharing ${screenShareSourceName}`
        : "Screen sharing on";

      clearEndedListener();
      unsubscribeEnded = subscribeTrackEnded(displayTrack, () => {
        if (source === "screen" && activeTrack === displayTrack) {
          void stopScreenShareInternal("ended");
        }
      });

      try {
        const result = await attachTrackToActiveSender(displayTrack);
        if (epoch !== screenStartEpoch) {
          stopUniqueTracks(stream, displayTrack);
          return { started: false, reason: "cancelled" };
        }
        if (!result.attached && !swapping) {
          notifyScreenShareAborted();
          await stopScreenShareInternal("call-ended", { clearNotice: false, emitState: false });
          notice = "Live video is not available on this call.";
          announcement = notice;
          emit();
          return { started: false, reason: result.reason };
        }
      } catch (error) {
        if (epoch !== screenStartEpoch) {
          stopUniqueTracks(stream, displayTrack);
          return { started: false, reason: "cancelled" };
        }
        notifyScreenShareAborted();
        await stopScreenShareInternal("call-ended", { clearNotice: false, emitState: false });
        const message = friendlyScreenShareError(error);
        notice = message;
        announcement = message;
        emit();
        return { started: false, reason: message };
      }

      notifyScreenShareCommitted();
      emit();
      return { started: true };
    },

    async stopScreenShare(reason: ScreenShareStopReason = "user"): Promise<void> {
      await stopScreenShareInternal(reason);
    },

    /**
     * Records a main-process screen-share refusal (e.g. macOS Screen Recording permission denied
     * or multi-display Linux chooser required) regardless of whether the IPC event arrives before
     * or after `getDisplayMedia()` rejects. Returns true when an active or just-rejected attempt
     * (or permission notice) handled the signal.
     */
    reportScreenShareBlocked(
      blocked: { kind: "permission-denied"; reason: string } | { kind: "needs-choice" },
    ): boolean {
      if (screenSharePhase === "starting" || screenShareSwitching) {
        pendingScreenShareBlock = blocked;
        return true;
      }
      if (lastScreenShareRejectedEpoch === screenStartEpoch && lastScreenShareRejectedEpoch > 0) {
        lastScreenShareRejectedEpoch = 0;
        if (blocked.kind === "permission-denied") {
          notice = blocked.reason;
          announcement = blocked.reason;
        } else {
          notice = undefined;
          announcement = "Choose a display or window to share";
        }
        emit();
        return true;
      }
      if (blocked.kind === "permission-denied") {
        notice = blocked.reason;
        announcement = blocked.reason;
        emit();
        return true;
      }
      return false;
    },

    /**
     * Updates the human-readable active source label when the main process reports which display
     * or window was granted (for example when Chromium reports a raw ID as `track.label`).
     * Caches updates while starting or switching so late IPC isn't dropped and failed switches
     * never overwrite the active badge.
     */
    setScreenShareSourceName(name: string | null): void {
      const clean = typeof name === "string" && name.trim() ? name.trim() : null;
      if (!clean) return;
      if (screenSharePhase === "starting" || screenShareSwitching) {
        pendingGrantedSourceName = clean;
        return;
      }
      if (source !== "screen" || screenSharePhase !== "on") return;
      if (clean === screenShareSourceName) return;
      screenShareSourceName = clean;
      announcement = `Sharing ${clean}`;
      emit();
    },

    /**
     * Switches an active live screen share to a newly selected display/window on the same
     * `videoSender` without restarting WebRTC. Never restarts sharing if already stopped.
     * Leaves the current share running untouched if acquisition fails or is cancelled.
     */
    async switchScreenShare(): Promise<{ switched: boolean; reason?: string }> {
      if (screenSharePhase === "starting") return { switched: false, reason: "starting" };
      if (screenSharePhase !== "on" || source !== "screen") {
        consumeResolvedScreenSourceName();
        return { switched: false, reason: "not-sharing" };
      }
      if (screenShareSwitching) return { switched: false, reason: "switching" };

      const epoch = ++screenStartEpoch;
      screenShareSwitching = true;
      pendingGrantedSourceName = null;
      pendingScreenShareBlock = null;
      lastScreenShareRejectedEpoch = 0;

      let stream: VideoStreamLike;
      try {
        try {
          stream = await getDisplayMedia({ video: true, audio: false });
        } catch (error) {
          consumeResolvedScreenSourceName();
          if (epoch !== screenStartEpoch) return { switched: false, reason: "cancelled" };
          notifyScreenShareAborted();
          const blocked = consumePendingScreenShareBlock();
          lastScreenShareRejectedEpoch = epoch;
          const message =
            blocked?.kind === "permission-denied"
              ? blocked.reason
              : friendlyScreenShareError(error);
          notice = message;
          announcement = message;
          emit();
          return { switched: false, reason: message };
        }

        const displayTrack = stream
          .getVideoTracks()
          .find((candidate) => candidate.readyState !== "ended");
        if (!displayTrack) {
          consumeResolvedScreenSourceName();
          stopUniqueTracks(stream);
          if (epoch === screenStartEpoch) {
            notifyScreenShareAborted();
            notice = "No live screen video track was returned.";
            announcement = notice;
            emit();
          }
          return { switched: false, reason: "no-video-track" };
        }

        if (epoch !== screenStartEpoch || source !== "screen" || screenSharePhase !== "on") {
          consumeResolvedScreenSourceName();
          if (epoch === screenStartEpoch) notifyScreenShareAborted();
          stopUniqueTracks(stream);
          return { switched: false, reason: "cancelled" };
        }

        const previousStream = activeScreenStream;
        const previousTrack = activeTrack;
        const chosenSourceName = consumeResolvedScreenSourceName();
        const trackLabel =
          typeof displayTrack.label === "string" && displayTrack.label.trim()
            ? displayTrack.label.trim()
            : null;

        sourceEpoch += 1;
        activeScreenStream = stream;
        activeTrack = displayTrack;
        lastStats = null;
        screenShareSourceName = chosenSourceName ?? trackLabel;
        notice = undefined;
        announcement = screenShareSourceName
          ? `Sharing ${screenShareSourceName}`
          : "Screen sharing on";

        clearEndedListener();
        unsubscribeEnded = subscribeTrackEnded(displayTrack, () => {
          if (source === "screen" && activeTrack === displayTrack) {
            void stopScreenShareInternal("ended");
          }
        });

        try {
          const result = await attachTrackToActiveSender(displayTrack);
          if (epoch !== screenStartEpoch) {
            stopUniqueTracks(stream, displayTrack);
            if (previousTrack !== displayTrack) {
              stopUniqueTracks(previousStream, previousTrack);
            }
            return { switched: false, reason: "cancelled" };
          }
          if (!result.attached && !swapping) {
            notifyScreenShareAborted();
            await stopScreenShareInternal("call-ended", { clearNotice: false, emitState: false });
            stopUniqueTracks(previousStream, previousTrack);
            notice = "Live video is not available on this call.";
            announcement = notice;
            emit();
            return { switched: false, reason: result.reason };
          }
        } catch (error) {
          if (epoch !== screenStartEpoch) {
            stopUniqueTracks(stream, displayTrack);
            if (previousTrack !== displayTrack) {
              stopUniqueTracks(previousStream, previousTrack);
            }
            return { switched: false, reason: "cancelled" };
          }
          notifyScreenShareAborted();
          await stopScreenShareInternal("call-ended", { clearNotice: false, emitState: false });
          stopUniqueTracks(previousStream, previousTrack);
          const message = friendlyScreenShareError(error);
          notice = message;
          announcement = message;
          emit();
          return { switched: false, reason: message };
        }

        const lateGrantedName = consumeResolvedScreenSourceName();
        if (lateGrantedName) {
          screenShareSourceName = lateGrantedName;
          announcement = `Sharing ${lateGrantedName}`;
        }

        if (previousTrack !== displayTrack) {
          stopUniqueTracks(previousStream, previousTrack);
        }
        notifyScreenShareCommitted();
        emit();
        return { switched: true };
      } finally {
        if (epoch === screenStartEpoch) {
          screenShareSwitching = false;
        }
      }
    },

    async toggleScreenShare(): Promise<void> {
      if (screenSharePhase === "off") await this.startScreenShare();
      else await this.stopScreenShare("user");
    },

    /**
     * Begins an Analysis Mode WebRTC hot-swap (enter or exit): detaches any active video track
     * from `oldPeer`'s videoSender WITHOUT stopping the live `MediaStreamTrack`.
     */
    async beginSwap(): Promise<LiveVideoSwapSession> {
      const token = ++swapEpoch;
      peerGeneration += 1;
      const previousPeer = activePeer;
      const previousTransceiver = activeTransceiver;
      const previousH264Preferred = h264Preferred;
      swapping = true;
      await detachSenderTrack(previousTransceiver);
      emit();

      return {
        async commit(nextPeer, nextPrepared) {
          if (token !== swapEpoch) return { attached: false };
          peerGeneration += 1;
          swapping = false;
          activePeer = nextPeer;
          activeTransceiver = nextPrepared.transceiver;
          h264Preferred = nextPrepared.h264Preferred;
          lastStats = null;
          trackAttached = false;

          const track = activeTrack;
          if (track && track.readyState !== "ended") {
            let attached = false;
            try {
              const result = await attachTrackToActiveSender(track);
              attached = result.attached;
            } catch {
              trackAttached = false;
              attached = false;
            }
            if (
              !attached &&
              token === swapEpoch &&
              source === "screen" &&
              !canSendVideoOnTransceiver(activeTransceiver)
            ) {
              await stopScreenShareInternal("call-ended", { clearNotice: false, emitState: false });
              notice = "Live video is not available on this call.";
              announcement = notice;
            }
            emit();
            return { attached };
          }
          if (source === "screen" && !canSendVideoOnTransceiver(activeTransceiver)) {
            await stopScreenShareInternal("call-ended", { clearNotice: false, emitState: false });
            notice = "Live video is not available on this call.";
            announcement = notice;
          } else if (source === "screen" && track?.readyState === "ended") {
            await stopScreenShareInternal("ended", { clearNotice: false, emitState: false });
          }
          emit();
          return { attached: false };
        },
        async restore() {
          if (token !== swapEpoch) return { restored: false };
          peerGeneration += 1;
          swapping = false;
          activePeer = previousPeer;
          activeTransceiver = previousTransceiver;
          h264Preferred = previousH264Preferred;
          trackAttached = false;

          const track = activeTrack;
          if (track && track.readyState !== "ended") {
            let restored = false;
            try {
              const result = await attachTrackToActiveSender(track);
              restored = result.attached;
            } catch {
              trackAttached = false;
              restored = false;
            }
            emit();
            return { restored };
          }
          emit();
          return { restored: false };
        },
        abandon() {
          if (token !== swapEpoch) return;
          peerGeneration += 1;
          swapping = false;
          activePeer = undefined;
          activeTransceiver = undefined;
          trackAttached = false;
          emit();
        },
      };
    },

    /** Reads outbound-rtp WebRTC video stats for diagnostics / `inspect_live_video`. */
    async readStats(): Promise<LiveVideoOutboundStats | null> {
      if (swapping) return null;
      const readPeerGeneration = peerGeneration;
      const readSource = source;
      const readSourceEpoch = sourceEpoch;
      const stats = await readOutboundVideoStats(activePeer, activeTransceiver, {
        now,
        previous: lastStats,
      });
      if (
        swapping ||
        readPeerGeneration !== peerGeneration ||
        readSource !== source ||
        readSourceEpoch !== sourceEpoch
      ) {
        return null;
      }
      if (stats) lastStats = stats;
      return stats;
    },

    /** Tears down all video transport state on call end or disconnect. */
    async reset(): Promise<void> {
      swapEpoch += 1;
      peerGeneration += 1;
      screenStartEpoch += 1;
      sourceEpoch += 1;
      swapping = false;
      clearEndedListener();

      const transceiver = activeTransceiver;
      const stream = activeScreenStream;
      const track = activeTrack;

      activePeer = undefined;
      activeTransceiver = undefined;
      h264Preferred = false;
      source = "none";
      screenSharePhase = "off";
      screenShareSwitching = false;
      activeTrack = undefined;
      activeScreenStream = undefined;
      screenShareSourceName = null;
      pendingGrantedSourceName = null;
      pendingScreenShareBlock = null;
      lastScreenShareRejectedEpoch = 0;
      options.consumeChosenScreenSourceName?.();
      trackAttached = false;
      notice = undefined;
      announcement = "";
      lastStats = null;

      await detachSenderTrack(transceiver);
      stopUniqueTracks(stream, track);
      emit();
    },
  };

  async function detachCamera(optionsArg: { stopTrack?: boolean } = {}): Promise<void> {
    sourceEpoch += 1;
    if (source !== "camera") return;
    const track = activeTrack;
    clearEndedListener();
    source = "none";
    activeTrack = undefined;
    trackAttached = false;
    lastStats = null;
    await detachSenderTrack(activeTransceiver);
    if (optionsArg.stopTrack !== false) stopSingleTrack(track);
    emit();
  }
}

const LIVE_VIDEO_STATS_MIME_REGEX =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,20}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,40}$/u;

export interface LiveVideoStatsPayload {
  type: "client.live_video.stats";
  sessionId: string;
  connectionEpoch: number;
  swapGeneration?: number;
  activeSource: "camera" | "screen" | null;
  stats: {
    bytesSent: number;
    framesEncoded: number;
    framesSent: number;
    fps: number | null;
    codec: string | null;
    currentDirection: RTCRtpTransceiverDirection | null;
  } | null;
}

export interface LiveVideoStatsPublisherOptions {
  getIdentity: () => { sessionId: string; connectionEpoch: number } | undefined;
  getSource: () => LiveVideoSource;
  getPeerGeneration?: () => number;
  getSwapGeneration?: () => number | undefined;
  isSwapping?: () => boolean;
  readStats: () => Promise<LiveVideoOutboundStats | null>;
  send: (payload: LiveVideoStatsPayload) => Promise<unknown> | unknown;
  intervalMs?: number;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (timer: ReturnType<typeof setInterval>) => void;
}

function sanitizeStatsCodec(codec: string | null): string | null {
  if (typeof codec !== "string") return null;
  const trimmed = codec.trim();
  if (trimmed.length < 3 || trimmed.length > 64 || !LIVE_VIDEO_STATS_MIME_REGEX.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Publishes `client.live_video.stats` telemetry on activeSource transitions and periodically while
 * live video is active, stopping its interval immediately when video stops or the call ends.
 */
export function createLiveVideoStatsPublisher(options: LiveVideoStatsPublisherOptions) {
  const intervalMs = options.intervalMs ?? 2_500;
  const setIntervalFn = options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
  const clearIntervalFn = options.clearIntervalFn ?? ((timer) => clearInterval(timer));

  let timer: ReturnType<typeof setInterval> | undefined;
  let lastSource: LiveVideoSource = "none";
  let lastTrackAttached = false;
  let lastPublishedIdentityKey: string | undefined;
  let lastPublishedPeerGeneration: number | undefined;
  let lastPublishedSwapGeneration: number | undefined;
  let generation = 0;
  let inFlight = false;
  let pendingPublish = false;

  const readSwapGeneration = (): number | undefined => {
    const value = options.getSwapGeneration?.();
    return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
  };

  const stopTimer = () => {
    if (timer !== undefined) {
      clearIntervalFn(timer);
      timer = undefined;
    }
  };

  const ensureTimer = () => {
    if (timer !== undefined) return;
    timer = setIntervalFn(() => {
      void publish();
    }, intervalMs);
  };

  const sendPayload = (payload: LiveVideoStatsPayload): Promise<void> =>
    Promise.resolve()
      .then(() => options.send(payload))
      .then(() => undefined)
      .catch(() => undefined);

  const flushPendingPublish = () => {
    if (!pendingPublish) return;
    pendingPublish = false;
    if (!options.isSwapping?.() && options.getSource() !== "none" && options.getIdentity()) {
      void publish();
    }
  };

  const publish = async (forcedSource?: LiveVideoSource): Promise<void> => {
    if (options.isSwapping?.()) return;
    const currentIdentity = options.getIdentity();
    if (!currentIdentity) {
      stopTimer();
      return;
    }
    const currentSource = forcedSource ?? options.getSource();
    const startSwapGeneration = readSwapGeneration();
    if (currentSource === "none") {
      await sendPayload({
        type: "client.live_video.stats",
        sessionId: currentIdentity.sessionId,
        connectionEpoch: currentIdentity.connectionEpoch,
        ...(startSwapGeneration !== undefined ? { swapGeneration: startSwapGeneration } : {}),
        activeSource: null,
        stats: null,
      });
      return;
    }
    if (inFlight) return;
    const publishGeneration = generation;
    const startPeerGeneration = options.getPeerGeneration?.();
    inFlight = true;
    let rawStats: LiveVideoOutboundStats | null = null;
    try {
      rawStats = await options.readStats().catch(() => null);
    } finally {
      inFlight = false;
    }
    if (publishGeneration !== generation) {
      flushPendingPublish();
      return;
    }
    const latestIdentity = options.getIdentity();
    if (
      !latestIdentity ||
      latestIdentity.sessionId !== currentIdentity.sessionId ||
      latestIdentity.connectionEpoch !== currentIdentity.connectionEpoch
    ) {
      stopTimer();
      pendingPublish = false;
      return;
    }
    const latestSource = options.getSource();
    const latestPeerGeneration = options.getPeerGeneration?.();
    const latestSwapGeneration = readSwapGeneration();
    if (
      options.isSwapping?.() ||
      latestSource === "none" ||
      latestSource !== currentSource ||
      latestPeerGeneration !== startPeerGeneration ||
      latestSwapGeneration !== startSwapGeneration
    ) {
      flushPendingPublish();
      return;
    }

    await sendPayload({
      type: "client.live_video.stats",
      sessionId: latestIdentity.sessionId,
      connectionEpoch: latestIdentity.connectionEpoch,
      ...(latestSwapGeneration !== undefined ? { swapGeneration: latestSwapGeneration } : {}),
      activeSource: currentSource,
      stats: rawStats
        ? {
            bytesSent: rawStats.bytesSent,
            framesEncoded: rawStats.framesEncoded,
            framesSent: rawStats.framesSent,
            fps: rawStats.fps,
            codec: sanitizeStatsCodec(rawStats.codec),
            currentDirection: rawStats.currentDirection,
          }
        : null,
    });
    flushPendingPublish();
  };

  return {
    onStateChange(state: LiveVideoViewState): void {
      if (options.isSwapping?.()) {
        stopTimer();
        generation += 1;
        pendingPublish = false;
        lastPublishedIdentityKey = undefined;
        lastPublishedPeerGeneration = undefined;
        lastPublishedSwapGeneration = undefined;
        return;
      }
      if (state.source === "none") {
        stopTimer();
        generation += 1;
        pendingPublish = false;
        const wasActive = lastSource !== "none";
        lastSource = "none";
        lastTrackAttached = false;
        lastPublishedIdentityKey = undefined;
        lastPublishedPeerGeneration = undefined;
        lastPublishedSwapGeneration = undefined;
        if (wasActive) void publish("none");
        return;
      }
      const currentIdentity = options.getIdentity();
      if (!currentIdentity) {
        stopTimer();
        pendingPublish = false;
        lastSource = state.source;
        lastTrackAttached = state.trackAttached;
        lastPublishedIdentityKey = undefined;
        lastPublishedPeerGeneration = undefined;
        lastPublishedSwapGeneration = undefined;
        return;
      }
      ensureTimer();
      const identityKey = `${currentIdentity.sessionId}:${currentIdentity.connectionEpoch}`;
      const peerGeneration = options.getPeerGeneration?.();
      const swapGeneration = readSwapGeneration();
      if (
        state.source !== lastSource ||
        state.trackAttached !== lastTrackAttached ||
        identityKey !== lastPublishedIdentityKey ||
        peerGeneration !== lastPublishedPeerGeneration ||
        swapGeneration !== lastPublishedSwapGeneration
      ) {
        if (
          state.source !== lastSource ||
          identityKey !== lastPublishedIdentityKey ||
          peerGeneration !== lastPublishedPeerGeneration ||
          swapGeneration !== lastPublishedSwapGeneration
        ) {
          generation += 1;
        }
        lastSource = state.source;
        lastTrackAttached = state.trackAttached;
        lastPublishedIdentityKey = identityKey;
        lastPublishedPeerGeneration = peerGeneration;
        lastPublishedSwapGeneration = swapGeneration;
        if (inFlight) {
          pendingPublish = true;
        } else {
          void publish();
        }
      }
    },

    publishNow(): Promise<void> {
      return publish();
    },

    stop(): void {
      stopTimer();
      generation += 1;
      pendingPublish = false;
      lastSource = "none";
      lastTrackAttached = false;
      lastPublishedIdentityKey = undefined;
      lastPublishedPeerGeneration = undefined;
      lastPublishedSwapGeneration = undefined;
    },
  };
}

export type LiveVideoTransport = ReturnType<typeof createLiveVideoTransport>;
