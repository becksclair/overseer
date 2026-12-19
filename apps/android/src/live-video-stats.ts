/**
 * Normalized mobile `client.live_video.stats` publisher for Android & iOS WebRTC video calls.
 *
 * Matches `apps/control/src/service.ts`'s strict 5-key `clientLiveVideoStatsMessageSchema`
 * (`type`, `sessionId`, `connectionEpoch`, `swapGeneration`, `activeSource`, `stats`), normalizes both Android
 * (`OpenAiMediaPeer.java`) and iOS (`VoicePeer.swift`) native `stats()` shapes, drops in-flight
 * samples whose `{ sessionId, connectionEpoch, activeSource, peerGeneration }` changed during
 * `await readStats()`, and runs completely independently of orb visibility / `document.hidden`.
 */
import type { NativeMediaStats } from "./native-openai-media.ts";

export const LIVE_VIDEO_STATS_MIME_REGEX =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,20}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,40}$/u;

export const MOBILE_LIVE_VIDEO_STATS_INTERVAL_MS = 2_500 as const;

export type MobileLiveVideoSource = "camera" | "screen" | "none";

export type MobileLiveVideoDirection =
  | "sendonly"
  | "sendrecv"
  | "recvonly"
  | "inactive"
  | "stopped";

const VALID_DIRECTIONS = new Set<MobileLiveVideoDirection>([
  "sendonly",
  "sendrecv",
  "recvonly",
  "inactive",
  "stopped",
]);

export interface MobileLiveVideoOutboundStats {
  bytesSent: number;
  framesEncoded: number;
  framesSent: number;
  fps: number | null;
  codec: string | null;
  currentDirection: MobileLiveVideoDirection | null;
}

export interface MobileLiveVideoStatsMessage {
  type: "client.live_video.stats";
  sessionId: string;
  connectionEpoch: number;
  swapGeneration: number;
  activeSource: MobileLiveVideoSource | null;
  stats: MobileLiveVideoOutboundStats | null;
}

export interface MobileLiveVideoIdentity {
  sessionId: string;
  connectionEpoch: number;
}

export interface MobileLiveVideoDeltaContext {
  nowMs: number;
  previous?: {
    framesSent: number;
    atMs: number;
  };
}

export interface MobileLiveVideoStatsPublisherOptions {
  getIdentity: () => MobileLiveVideoIdentity | undefined;
  getActiveSource: () => MobileLiveVideoSource;
  getPeerGeneration: () => number;
  readStats: () => Promise<
    Pick<NativeMediaStats, "video"> | { video?: unknown } | null | undefined
  >;
  send: (payload: MobileLiveVideoStatsMessage) => Promise<unknown> | unknown;
  intervalMs?: number;
  now?: () => number;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (timer: ReturnType<typeof setInterval>) => void;
}

export interface MobileLiveVideoStatsPublisher {
  sync(): void;
  onSourceChange(source?: MobileLiveVideoSource): void;
  onPeerChanged(swapGeneration?: number): void;
  beginSwap(): void;
  onCallEnded(fallbackIdentity?: MobileLiveVideoIdentity): void;
  publishNow(): Promise<void>;
  dispose(): void;
}

function isValidIdentity(
  identity: MobileLiveVideoIdentity | undefined,
): identity is MobileLiveVideoIdentity {
  return (
    identity !== undefined &&
    typeof identity.sessionId === "string" &&
    identity.sessionId.length >= 1 &&
    identity.sessionId.length <= 128 &&
    Number.isInteger(identity.connectionEpoch) &&
    identity.connectionEpoch > 0
  );
}

function nonNegativeFinite(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.round(value);
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

export function sanitizeMobileLiveVideoCodec(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length < 3 || trimmed.length > 64 || !LIVE_VIDEO_STATS_MIME_REGEX.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function sanitizeMobileLiveVideoDirection(raw: unknown): MobileLiveVideoDirection | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase() as MobileLiveVideoDirection;
  return VALID_DIRECTIONS.has(normalized) ? normalized : null;
}

/**
 * Normalizes Android or iOS native `stats().video` payloads into the strict 6-field
 * `liveVideoOutboundStatsPayloadSchema` object expected by `apps/control/src/service.ts`.
 */
export function normalizeMobileLiveVideoStats(
  rawVideo: unknown,
  delta?: MobileLiveVideoDeltaContext,
): MobileLiveVideoOutboundStats | null {
  if (!rawVideo || typeof rawVideo !== "object") return null;
  const record = rawVideo as Record<string, unknown>;
  const bytesSent = nonNegativeFinite(record.bytesSent);
  const framesEncoded = nonNegativeFinite(record.framesEncoded);
  const framesSent = nonNegativeFinite(record.framesSent);

  const rawFps = record.fps ?? record.framesPerSecond;
  let fps: number | null = null;
  if (typeof rawFps === "number" && Number.isFinite(rawFps) && rawFps >= 0) {
    fps = roundTenth(rawFps);
  } else if (
    delta?.previous &&
    Number.isFinite(delta.nowMs) &&
    delta.nowMs > delta.previous.atMs &&
    framesSent >= delta.previous.framesSent
  ) {
    const computed =
      ((framesSent - delta.previous.framesSent) * 1000) / (delta.nowMs - delta.previous.atMs);
    if (Number.isFinite(computed) && computed >= 0) {
      fps = roundTenth(computed);
    }
  }

  return {
    bytesSent,
    framesEncoded,
    framesSent,
    fps,
    codec: sanitizeMobileLiveVideoCodec(record.codec),
    currentDirection: sanitizeMobileLiveVideoDirection(record.currentDirection),
  };
}

export function createMobileLiveVideoStatsPublisher(
  options: MobileLiveVideoStatsPublisherOptions,
): MobileLiveVideoStatsPublisher {
  const intervalMs = options.intervalMs ?? MOBILE_LIVE_VIDEO_STATS_INTERVAL_MS;
  const now = options.now ?? (() => performance.now());
  const setIntervalFn = options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
  const clearIntervalFn = options.clearIntervalFn ?? ((timer) => clearInterval(timer));

  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  let inFlight = false;
  let pendingPublish = false;
  let swapping = false;
  let swapGeneration = 0;
  let transitionGeneration = 0;
  let lastActive = false;
  let lastIdentity: MobileLiveVideoIdentity | undefined;
  let lastDelta:
    | {
        contextKey: string;
        framesSent: number;
        atMs: number;
      }
    | undefined;

  const stopTimer = () => {
    if (timer !== undefined) {
      clearIntervalFn(timer);
      timer = undefined;
    }
  };

  const ensureTimer = () => {
    if (timer !== undefined || disposed) return;
    timer = setIntervalFn(() => {
      void publishSample();
    }, intervalMs);
  };

  const dispatch = (payload: MobileLiveVideoStatsMessage): Promise<void> =>
    Promise.resolve()
      .then(() => options.send(payload))
      .then(() => undefined)
      .catch(() => undefined);

  const emitStopReport = (fallbackIdentity?: MobileLiveVideoIdentity): Promise<void> => {
    const rawIdentity = options.getIdentity() ?? fallbackIdentity ?? lastIdentity;
    lastActive = false;
    lastIdentity = undefined;
    lastDelta = undefined;
    if (!isValidIdentity(rawIdentity)) return Promise.resolve();
    return dispatch({
      type: "client.live_video.stats",
      sessionId: rawIdentity.sessionId,
      connectionEpoch: rawIdentity.connectionEpoch,
      swapGeneration,
      activeSource: "none",
      stats: null,
    });
  };

  const publishSample = async (): Promise<void> => {
    if (disposed || swapping) return;
    if (inFlight) {
      pendingPublish = true;
      return;
    }

    const beforeIdentity = options.getIdentity();
    const beforeSource = options.getActiveSource();
    const beforePeerGeneration = options.getPeerGeneration();
    if (!isValidIdentity(beforeIdentity) || beforeSource === "none") {
      stopTimer();
      return;
    }

    const beforeTransitionGeneration = transitionGeneration;
    const contextKey = `${beforeIdentity.sessionId}:${beforeIdentity.connectionEpoch}:${beforePeerGeneration}:${beforeSource}`;
    inFlight = true;
    let raw: Pick<NativeMediaStats, "video"> | { video?: unknown } | null | undefined;
    try {
      raw = await options.readStats().catch(() => null);
    } finally {
      inFlight = false;
      if (pendingPublish) {
        pendingPublish = false;
        queueMicrotask(() => void publishSample());
      }
    }

    if (disposed || transitionGeneration !== beforeTransitionGeneration) return;

    const afterIdentity = options.getIdentity();
    const afterSource = options.getActiveSource();
    const afterPeerGeneration = options.getPeerGeneration();
    if (
      !isValidIdentity(afterIdentity) ||
      afterIdentity.sessionId !== beforeIdentity.sessionId ||
      afterIdentity.connectionEpoch !== beforeIdentity.connectionEpoch ||
      afterSource !== beforeSource ||
      afterPeerGeneration !== beforePeerGeneration
    ) {
      if (!isValidIdentity(afterIdentity) || afterSource === "none") {
        stopTimer();
      }
      return;
    }

    const sampleAtMs = now();
    const previous =
      lastDelta && lastDelta.contextKey === contextKey
        ? { framesSent: lastDelta.framesSent, atMs: lastDelta.atMs }
        : undefined;
    const normalized = normalizeMobileLiveVideoStats(raw?.video, {
      nowMs: sampleAtMs,
      ...(previous ? { previous } : {}),
    });
    if (normalized) {
      lastDelta = {
        contextKey,
        framesSent: normalized.framesSent,
        atMs: sampleAtMs,
      };
    }

    lastActive = true;
    lastIdentity = {
      sessionId: afterIdentity.sessionId,
      connectionEpoch: afterIdentity.connectionEpoch,
    };

    await dispatch({
      type: "client.live_video.stats",
      sessionId: afterIdentity.sessionId,
      connectionEpoch: afterIdentity.connectionEpoch,
      swapGeneration,
      activeSource: afterSource,
      stats: normalized,
    });
  };

  const handleSourceTransition = (explicitSource?: MobileLiveVideoSource) => {
    if (disposed) return;
    const source = explicitSource ?? options.getActiveSource();
    if (source === "none") {
      stopTimer();
      transitionGeneration += 1;
      const wasActive = lastActive;
      lastDelta = undefined;
      if (wasActive) {
        void emitStopReport();
      } else {
        lastIdentity = undefined;
      }
      return;
    }
    const identity = options.getIdentity();
    if (!isValidIdentity(identity)) {
      stopTimer();
      return;
    }
    const identityChanged =
      lastIdentity?.sessionId !== identity.sessionId ||
      lastIdentity?.connectionEpoch !== identity.connectionEpoch;
    const becameActive = !lastActive;
    lastActive = true;
    lastIdentity = {
      sessionId: identity.sessionId,
      connectionEpoch: identity.connectionEpoch,
    };
    if (becameActive || identityChanged) {
      transitionGeneration += 1;
      lastDelta = undefined;
      ensureTimer();
      void publishSample();
    } else {
      ensureTimer();
    }
  };

  return {
    sync() {
      handleSourceTransition();
    },

    onSourceChange(source?: MobileLiveVideoSource) {
      handleSourceTransition(source);
    },

    beginSwap() {
      swapping = true;
      transitionGeneration += 1;
      pendingPublish = false;
      stopTimer();
    },

    onPeerChanged(generation = 0) {
      swapping = false;
      swapGeneration = generation;
      if (disposed) return;
      transitionGeneration += 1;
      lastDelta = undefined;
      if (options.getActiveSource() !== "none" && isValidIdentity(options.getIdentity())) {
        ensureTimer();
        void publishSample();
      }
    },

    onCallEnded(fallbackIdentity?: MobileLiveVideoIdentity) {
      if (disposed) return;
      stopTimer();
      pendingPublish = false;
      swapping = false;
      transitionGeneration += 1;
      if (lastActive) {
        void emitStopReport(fallbackIdentity);
      } else {
        lastIdentity = undefined;
        lastDelta = undefined;
      }
      swapGeneration = 0;
    },

    async publishNow() {
      await publishSample();
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      stopTimer();
      transitionGeneration += 1;
      lastActive = false;
      lastIdentity = undefined;
      lastDelta = undefined;
    },
  };
}
