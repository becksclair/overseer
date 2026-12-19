import { OPENAI_WEBRTC_DATA_CHANNEL_ID, type OwningClientSession } from "@overseer/protocol";
import { createOpenAiEventChannel } from "@overseer/provider-openai";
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
        | "peer_closed";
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

  hasFresh(sessionId: string): boolean {
    if (!this.#ready || this.#ready.sessionId !== sessionId) return false;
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
    if (this.hasFresh(normalized)) return true;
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

  takeReady(sessionId: string): TakeWarmPeerResult {
    const normalized = sessionId.trim();
    if (this.#ready && this.#ready.sessionId === normalized) {
      const candidate = this.#ready;
      this.#ready = undefined;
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
