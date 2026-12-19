import { OPENAI_WEBRTC_DATA_CHANNEL_ID, type OwningClientSession } from "@overseer/protocol";
import {
  createOpenAiEventChannel,
  extractInstantConnectStartedSession,
} from "@overseer/provider-openai";
import type { PreparedVideoTransceiver, VideoPeerLike } from "./live-video-transport.ts";

export const DESKTOP_INSTANT_CONNECT_EXPIRY_SAFETY_MARGIN_MS = 30_000 as const;

export interface WarmConnectionResult {
  available: true;
  ticketId: string;
  answerSdp: string;
  expiresAtMs: number;
  surface: string;
  dcid?: number;
}

export type WarmConnectionResponse = WarmConnectionResult | { available: false; reason: string };

export interface DesktopWarmPeer {
  sessionId: string;
  ticketId: string;
  answerSdp: string;
  expiresAtMs: number;
  warmedAtMs: number;
  offerReadyAtMs: number;
  dcid: OwningClientSession["openaiDataChannelId"];
  peer: RTCPeerConnection;
  events: ReturnType<typeof createOpenAiEventChannel>;
  audioTransceiver: RTCRtpTransceiver;
  preparedVideo: PreparedVideoTransceiver;
}

export type TakeWarmPeerResult =
  | { ready: true; warm: DesktopWarmPeer }
  | {
      ready: false;
      fallbackReason:
        | "not_warmed"
        | "warmup_in_flight"
        | "warmup_failed"
        | "expired"
        | "peer_closed"
        | "dcid_mismatch";
    };

export type DesktopWarmActivateResponse =
  | {
      available: true;
      ok: true;
      providerSessionId: string;
      connectMode: "instant_connect";
      ticketAgeMs: number;
      refreshedCount: number;
      briefingDeltaSent?: number;
    }
  | {
      available: true;
      ok: false;
      connectMode: "instant_connect_fallback";
      fallbackReason: string;
      ticketId?: string;
    }
  | { available: false; reason: string; status?: number };

export type DesktopWarmActivationResult =
  | {
      outcome: "activated";
      providerSessionId: string;
      ticketAgeMs: number;
      channelOpenAtMs?: number;
      answerAppliedAtMs: number;
      sessionStartedAtMs?: number;
      bufferedMessages: string[];
      bufferedTrackEvent?: RTCTrackEvent;
    }
  | {
      outcome: "cancelled";
      endedRemoteCall: boolean;
    }
  | {
      outcome: "fallback";
      fallbackReason: string;
    };

export interface DesktopInstantConnectPrewarmerOptions {
  createPeer?: () => RTCPeerConnection;
  prepareVideo: (peer: VideoPeerLike) => PreparedVideoTransceiver;
  warmConnection: (input: {
    sessionId: string;
    sdp: string;
    dcid?: OwningClientSession["openaiDataChannelId"];
    videoEnabled?: boolean;
  }) => Promise<WarmConnectionResponse>;
  revokeConnection: (ticketId: string) => Promise<unknown>;
  nowMs?: () => number;
  monotonicNowMs?: () => number;
  safetyMarginMs?: number;
}

/**
 * Opportunistically pre-warms at most one idle Desktop WebRTC RTCPeerConnection
 * (with sendrecv audio transceiver with `sender.track = null` and idle H.264 sendonly video
 * transceiver) via `POST /v1/openai/connections`, keeping idle calls at $0 until Call tap.
 */
export class DesktopInstantConnectPrewarmer {
  readonly #createPeer: () => RTCPeerConnection;
  readonly #prepareVideo: (peer: VideoPeerLike) => PreparedVideoTransceiver;
  readonly #warmConnection: DesktopInstantConnectPrewarmerOptions["warmConnection"];
  readonly #revokeConnection: DesktopInstantConnectPrewarmerOptions["revokeConnection"];
  readonly #nowMs: () => number;
  readonly #monotonicNowMs: () => number;
  readonly #safetyMarginMs: number;

  #generation = 0;
  #ready: DesktopWarmPeer | undefined;
  #inFlight:
    | {
        generation: number;
        sessionId: string;
        peer: RTCPeerConnection;
        events: ReturnType<typeof createOpenAiEventChannel>;
      }
    | undefined;
  #lastFailedSessionId: string | undefined;

  constructor(options: DesktopInstantConnectPrewarmerOptions) {
    this.#createPeer = options.createPeer ?? (() => new RTCPeerConnection());
    this.#prepareVideo = options.prepareVideo;
    this.#warmConnection = options.warmConnection;
    this.#revokeConnection = options.revokeConnection;
    this.#nowMs = options.nowMs ?? Date.now;
    this.#monotonicNowMs = options.monotonicNowMs ?? (() => performance.now());
    this.#safetyMarginMs =
      options.safetyMarginMs ?? DESKTOP_INSTANT_CONNECT_EXPIRY_SAFETY_MARGIN_MS;
  }

  get warmedSessionId(): string | undefined {
    return this.#ready?.sessionId;
  }

  get warmingSessionId(): string | undefined {
    return this.#inFlight?.sessionId;
  }

  hasFresh(sessionId: string, expectedDcid?: OwningClientSession["openaiDataChannelId"]): boolean {
    if (!this.#ready || this.#ready.sessionId !== sessionId) return false;
    if (expectedDcid !== undefined && this.#ready.dcid !== expectedDcid) return false;
    if (
      this.#ready.peer.connectionState === "closed" ||
      this.#ready.peer.connectionState === "failed"
    ) {
      return false;
    }
    return this.#ready.expiresAtMs - this.#nowMs() > this.#safetyMarginMs;
  }

  async prewarm(
    sessionId: string,
    dcid: OwningClientSession["openaiDataChannelId"] = OPENAI_WEBRTC_DATA_CHANNEL_ID,
  ): Promise<boolean> {
    const normalized = sessionId.trim();
    if (!normalized) return false;
    if (this.hasFresh(normalized, dcid)) return true;
    if (this.#inFlight?.sessionId === normalized) return false;

    this.invalidate();
    const generation = this.#generation;
    let warmPeer: RTCPeerConnection | undefined;
    let warmEvents: ReturnType<typeof createOpenAiEventChannel> | undefined;
    try {
      warmPeer = this.#createPeer();
      warmEvents = createOpenAiEventChannel(warmPeer, dcid);
      const audioTransceiver = warmPeer.addTransceiver("audio", { direction: "sendrecv" });
      const preparedVideo = this.#prepareVideo(warmPeer as unknown as VideoPeerLike);
      this.#inFlight = {
        generation,
        sessionId: normalized,
        peer: warmPeer,
        events: warmEvents,
      };
      const offer = await warmPeer.createOffer();
      if (this.#generation !== generation) {
        this.#closePeerQuietly(warmPeer, warmEvents);
        return false;
      }
      await warmPeer.setLocalDescription(offer);
      const offerReadyAtMs = this.#monotonicNowMs();
      const sdp = warmPeer.localDescription?.sdp ?? "";
      if (!sdp.startsWith("v=0") || this.#generation !== generation) {
        this.#closePeerQuietly(warmPeer, warmEvents);
        return false;
      }
      const response = await this.#warmConnection({
        sessionId: normalized,
        sdp,
        dcid,
        videoEnabled: true,
      });
      if (!response.available) {
        if (this.#generation === generation) {
          this.#lastFailedSessionId = normalized;
        }
        this.#closePeerQuietly(warmPeer, warmEvents);
        return false;
      }
      if (this.#generation !== generation) {
        this.#closePeerQuietly(warmPeer, warmEvents);
        void this.#revokeConnection(response.ticketId).catch(() => {});
        return false;
      }
      this.#inFlight = undefined;
      this.#lastFailedSessionId = undefined;
      this.#ready = {
        sessionId: normalized,
        ticketId: response.ticketId,
        answerSdp: response.answerSdp,
        expiresAtMs: response.expiresAtMs,
        warmedAtMs: this.#nowMs(),
        offerReadyAtMs,
        dcid,
        peer: warmPeer,
        events: warmEvents,
        audioTransceiver,
        preparedVideo,
      };
      return true;
    } catch {
      if (this.#generation === generation) {
        this.#lastFailedSessionId = normalized;
      }
      if (warmPeer) this.#closePeerQuietly(warmPeer, warmEvents);
      return false;
    } finally {
      if (this.#inFlight?.generation === generation) {
        this.#inFlight = undefined;
      }
    }
  }

  takeReady(
    sessionId: string,
    expectedDcid?: OwningClientSession["openaiDataChannelId"],
  ): TakeWarmPeerResult {
    const normalized = sessionId.trim();
    if (this.#ready && this.#ready.sessionId === normalized) {
      const candidate = this.#ready;
      this.#ready = undefined;
      if (expectedDcid !== undefined && candidate.dcid !== expectedDcid) {
        this.#closePeerQuietly(candidate.peer, candidate.events);
        void this.#revokeConnection(candidate.ticketId).catch(() => {});
        return { ready: false, fallbackReason: "dcid_mismatch" };
      }
      if (
        candidate.peer.connectionState === "closed" ||
        candidate.peer.connectionState === "failed"
      ) {
        this.#closePeerQuietly(candidate.peer, candidate.events);
        void this.#revokeConnection(candidate.ticketId).catch(() => {});
        return { ready: false, fallbackReason: "peer_closed" };
      }
      if (candidate.expiresAtMs - this.#nowMs() <= this.#safetyMarginMs) {
        this.#closePeerQuietly(candidate.peer, candidate.events);
        void this.#revokeConnection(candidate.ticketId).catch(() => {});
        return { ready: false, fallbackReason: "expired" };
      }
      return { ready: true, warm: candidate };
    }
    const wasInFlight = this.#inFlight?.sessionId === normalized;
    const wasFailed = this.#lastFailedSessionId === normalized;
    this.invalidate();
    if (wasInFlight) return { ready: false, fallbackReason: "warmup_in_flight" };
    if (wasFailed) return { ready: false, fallbackReason: "warmup_failed" };
    return { ready: false, fallbackReason: "not_warmed" };
  }

  invalidate(): void {
    this.#generation += 1;
    this.#lastFailedSessionId = undefined;
    if (this.#inFlight) {
      const { peer, events } = this.#inFlight;
      this.#inFlight = undefined;
      this.#closePeerQuietly(peer, events);
    }
    if (this.#ready) {
      const ready = this.#ready;
      this.#ready = undefined;
      this.#closePeerQuietly(ready.peer, ready.events);
      void this.#revokeConnection(ready.ticketId).catch(() => {});
    }
  }

  #closePeerQuietly(
    peer: RTCPeerConnection,
    events?: ReturnType<typeof createOpenAiEventChannel>,
  ): void {
    try {
      events?.channel.close();
    } catch {
      // Best-effort cleanup.
    }
    try {
      peer.close();
    } catch {
      // Best-effort cleanup.
    }
  }
}

function closeWarmPeerQuietly(warm: Pick<DesktopWarmPeer, "peer" | "events">): void {
  try {
    warm.events.channel.close();
  } catch {
    // Best-effort cleanup.
  }
  try {
    warm.peer.close();
  } catch {
    // Best-effort cleanup.
  }
}

export function untilCallEnds<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * Activates a pre-warmed Desktop RTCPeerConnection in isolation BEFORE committing it to
 * live UI state, remote audio playback, or disconnect handlers:
 * - Buffers `track` and data-channel messages until `activateConnection` returns `{ ok: true }`.
 * - Suppresses disconnect side effects on fallback so transparent direct fallback runs cleanly.
 * - Guards cancellation immediately after `activateConnection` and calls `endCall` if already live.
 */
export async function activateDesktopWarmPeer(input: {
  signal?: AbortSignal;
  warm: DesktopWarmPeer;
  micTracks: readonly MediaStreamTrack[] | Promise<readonly MediaStreamTrack[]>;
  recoverCall: (providerSessionId: string) => Promise<void>;
  isStillActive: () => boolean;
  activateConnection: (request: {
    ticketId: string;
    providerSessionId: string;
    supportsAnalysisSwap: boolean;
  }) => Promise<DesktopWarmActivateResponse>;
  endCall: (providerSessionId: string) => Promise<unknown>;
  nowMs?: () => number;
  timeoutMs?: number;
}): Promise<DesktopWarmActivationResult> {
  const { warm } = input;
  const nowMs = input.nowMs ?? (() => performance.now());
  const timeoutMs = input.timeoutMs ?? 10_000;
  const bufferedMessages: string[] = [];
  let bufferedTrackEvent: RTCTrackEvent | undefined;
  let channelOpenAtMs: number | undefined;
  let sessionStartedAtMs: number | undefined;

  const onOpen = () => {
    if (channelOpenAtMs === undefined) channelOpenAtMs = nowMs();
  };
  const onTrack = (event: Event) => {
    if (!bufferedTrackEvent) {
      bufferedTrackEvent = event as RTCTrackEvent;
    }
  };
  const onBufferMessage = (event: MessageEvent) => {
    const raw = String(event.data);
    bufferedMessages.push(raw);
    try {
      const parsed = JSON.parse(raw) as { type?: unknown };
      if (parsed?.type === "session.started" && sessionStartedAtMs === undefined) {
        sessionStartedAtMs = nowMs();
      }
    } catch {
      // Ignore non-JSON frames.
    }
  };

  warm.events.channel.addEventListener("open", onOpen);
  warm.events.channel.addEventListener("message", onBufferMessage);
  warm.peer.addEventListener("track", onTrack);

  const detachTemporaryListeners = () => {
    warm.events.channel.removeEventListener("open", onOpen);
    warm.events.channel.removeEventListener("message", onBufferMessage);
    warm.peer.removeEventListener("track", onTrack);
  };

  let fallbackReason = "instant_connect_failed";
  let activationPending: string | undefined;
  let definitiveRejection = false;
  const assertConnected = () => {
    if (
      warm.events.channel.readyState !== "open" ||
      ["closed", "failed", "disconnected"].includes(warm.peer.connectionState)
    )
      throw new Error("instant_connect_channel_closed");
  };
  let stopWaiting: (() => void) | undefined;
  try {
    const startedProviderSessionId = new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        warm.events.channel.removeEventListener("message", onStartMessage);
        warm.events.channel.removeEventListener("close", onClosed);
        warm.peer.removeEventListener("connectionstatechange", onState);
        fn();
      };
      const timer = setTimeout(
        () => finish(() => reject(new Error("instant_connect_timeout"))),
        timeoutMs,
      );
      const onStartMessage = (event: MessageEvent) => {
        try {
          const parsed = JSON.parse(String(event.data));
          const started = extractInstantConnectStartedSession(parsed);
          if (started?.providerSessionId) {
            finish(() => resolve(started.providerSessionId));
          }
        } catch {
          // Ignore non-JSON frames.
        }
      };
      const onClosed = () => finish(() => reject(new Error("instant_connect_channel_closed")));
      const onState = () => {
        if (warm.peer.connectionState === "failed" || warm.peer.connectionState === "closed") {
          finish(() => reject(new Error("instant_connect_peer_failed")));
        }
      };
      stopWaiting = onClosed;
      warm.events.channel.addEventListener("message", onStartMessage);
      warm.events.channel.addEventListener("close", onClosed);
      warm.peer.addEventListener("connectionstatechange", onState);
    });

    // Start transport with an empty sender while the OS opens the microphone.
    const [providerSessionId, answerAppliedAtMs, micTracks] = await untilCallEnds(
      Promise.all([
        startedProviderSessionId,
        warm.peer.setRemoteDescription({ type: "answer", sdp: warm.answerSdp }).then(nowMs),
        input.micTracks,
      ]),
      input.signal,
    );

    if (!input.isStillActive()) {
      closeWarmPeerQuietly(warm);
      return { outcome: "cancelled", endedRemoteCall: false };
    }

    assertConnected();
    activationPending = providerSessionId;
    const activated = await untilCallEnds(
      input.activateConnection({
        ticketId: warm.ticketId,
        providerSessionId,
        supportsAnalysisSwap: true,
      }),
      input.signal,
    );

    if (
      !activated.available &&
      activated.status !== undefined &&
      activated.status >= 400 &&
      activated.status < 500 &&
      activated.status !== 408
    ) {
      activationPending = undefined;
      definitiveRejection = true;
      throw new Error(activated.reason);
    }
    if (activated.available && !activated.ok) activationPending = undefined;
    if (input.isStillActive() && activated.available && activated.ok) {
      if (activated.providerSessionId !== providerSessionId)
        throw new Error("instant_connect_session_mismatch");
      assertConnected();
      const primaryMic = micTracks.find((track) => track.readyState === "live");
      if (!primaryMic) throw new Error("instant_connect_microphone_ended");
      await untilCallEnds(warm.audioTransceiver.sender.replaceTrack(primaryMic), input.signal);
      assertConnected();
    }

    if (!input.isStillActive()) {
      closeWarmPeerQuietly(warm);
      const endedRemoteCall = activationPending !== undefined;
      if (activationPending) {
        await input.endCall(activationPending).catch(() => {});
      }
      return { outcome: "cancelled", endedRemoteCall };
    }

    if (activated.available && activated.ok) {
      return {
        outcome: "activated",
        providerSessionId: activated.providerSessionId,
        ticketAgeMs: activated.ticketAgeMs,
        ...(channelOpenAtMs !== undefined ? { channelOpenAtMs } : {}),
        answerAppliedAtMs,
        ...(sessionStartedAtMs !== undefined ? { sessionStartedAtMs } : {}),
        bufferedMessages,
        ...(bufferedTrackEvent ? { bufferedTrackEvent } : {}),
      };
    }
    fallbackReason = activated.available ? activated.fallbackReason : "activate_unavailable";
  } catch (error) {
    fallbackReason = error instanceof Error ? error.message : "instant_connect_failed";
  } finally {
    stopWaiting?.();
    detachTemporaryListeners();
  }

  closeWarmPeerQuietly(warm);
  if (definitiveRejection) throw new Error(fallbackReason);
  if (activationPending) {
    if (input.signal?.aborted || !input.isStillActive()) {
      await input.endCall(activationPending).catch(() => {});
      return { outcome: "cancelled", endedRemoteCall: true };
    }
    // A lost POST response or a failed sender promotion can leave a bound call.
    // Never create a direct leg before the daemon confirms cleanup.
    await input.recoverCall(activationPending);
  }
  if (input.signal?.aborted || !input.isStillActive())
    return { outcome: "cancelled", endedRemoteCall: false };
  return { outcome: "fallback", fallbackReason };
}

/**
 * Checks whether inbound audio has actually started arriving or playing on a peer connection
 * (real RTP `inbound-rtp` audio bytes/packets > 0 or non-silent analyser energy, never `ontrack`).
 */
export async function hasInboundAudioStarted(input: {
  peer: Pick<RTCPeerConnection, "getStats"> | undefined;
  isAudible?: () => boolean;
}): Promise<boolean> {
  if (input.isAudible?.()) return true;
  if (!input.peer || typeof input.peer.getStats !== "function") return false;
  try {
    const stats = await input.peer.getStats();
    let started = false;
    stats.forEach((report) => {
      if (started || !report || typeof report !== "object") return;
      const entry = report as {
        type?: unknown;
        kind?: unknown;
        mediaType?: unknown;
        bytesReceived?: unknown;
        packetsReceived?: unknown;
      };
      if (entry.type !== "inbound-rtp") return;
      const kind = entry.kind ?? entry.mediaType;
      if (kind !== "audio") return;
      if (
        (typeof entry.bytesReceived === "number" && entry.bytesReceived > 0) ||
        (typeof entry.packetsReceived === "number" && entry.packetsReceived > 0)
      ) {
        started = true;
      }
    });
    return started;
  } catch {
    return false;
  }
}
