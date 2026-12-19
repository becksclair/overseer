import { Ipv4EndpointCache, type VocalisDiscoveryAdapter } from "./discovery.ts";
import {
  cellularCallStateEventSchema,
  VOCALIS_FRAME_BYTES,
  VOCALIS_SAMPLE_RATE,
  type CellularCallDirection,
  type CellularCallState,
  type CellularCallStateEvent,
  type VocalisConnectionHealth,
} from "./protocol.ts";
import { Pcm16Resampler, PcmFrameChunker } from "./resampler.ts";
import { VocalisGatewayClient } from "./ws-client.ts";

/**
 * Request sent by the standalone bridge to Overseer's `POST /v1/openai/calls`.
 *
 * Security & privacy invariants enforced structurally:
 * - `sessionChannel` is always `"phone_call"` (never `"standard"`).
 * - `recordCalls` is always `false` (strict zero-audio retention on disk).
 * - No owner trust claim is ever sent; `overseerd`'s `PhoneTrustGate` decides trust strictly.
 */
export type OverseerCallCreateRequest = {
  sessionId: string;
  connectionEpoch: number;
  sdp: string;
  sessionChannel: "phone_call";
  callerNumber: string | null;
  callDirection: CellularCallDirection;
  recordCalls: false;
};

export type OverseerCallEndRequest = {
  sessionId: string;
  connectionEpoch: number;
};

export interface OverseerCallSignalingClient {
  createCall(request: OverseerCallCreateRequest): Promise<{
    answerSdp: string;
    outputGainDb?: number;
  }>;
  endCall(request: OverseerCallEndRequest): Promise<{ closed: boolean }>;
  reportBridgeHealth?(health: VocalisConnectionHealth): void | Promise<void>;
}

export const DEFAULT_BRIDGE_HEALTH_TIMEOUT_MS = 2_000 as const;

export type HttpOverseerSignalingOptions = {
  baseUrl: string;
  bearerToken?: string;
  fetchImpl?: typeof fetch;
  healthReportTimeoutMs?: number;
};

/**
 * Default HTTP signaling client talking to `overseerd`'s normal `POST /v1/openai/calls` and
 * `DELETE /v1/openai/calls` endpoints, keeping raw 48 kHz PCM audio outside `overseerd`.
 */
export function createHttpOverseerSignalingClient(
  options: HttpOverseerSignalingOptions,
): OverseerCallSignalingClient {
  const fetchFn = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl.replace(/\/+$/, "");

  const headers = (): Record<string, string> => ({
    "Content-Type": "application/json",
    ...(options.bearerToken ? { Authorization: `Bearer ${options.bearerToken}` } : {}),
  });

  return {
    async createCall(
      request: OverseerCallCreateRequest,
    ): Promise<{ answerSdp: string; outputGainDb?: number }> {
      // Double-enforce strict invariants on the wire regardless of caller casts.
      const wirePayload: OverseerCallCreateRequest = {
        sessionId: request.sessionId,
        connectionEpoch: request.connectionEpoch,
        sdp: request.sdp,
        sessionChannel: "phone_call",
        callerNumber: request.callerNumber,
        callDirection: request.callDirection,
        recordCalls: false,
      };
      const response = await fetchFn(`${baseUrl}/v1/openai/calls`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(wirePayload),
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`Overseer POST /v1/openai/calls failed (${response.status}): ${text}`);
      }
      const parsed = (await response.json()) as { answerSdp?: unknown; outputGainDb?: unknown };
      if (typeof parsed.answerSdp !== "string" || !parsed.answerSdp.startsWith("v=0")) {
        throw new Error("Overseer POST /v1/openai/calls returned invalid answerSdp");
      }
      const outputGainDb =
        typeof parsed.outputGainDb === "number" && Number.isFinite(parsed.outputGainDb)
          ? parsed.outputGainDb
          : undefined;
      return {
        answerSdp: parsed.answerSdp,
        ...(outputGainDb !== undefined ? { outputGainDb } : {}),
      };
    },

    async endCall(request: OverseerCallEndRequest): Promise<{ closed: boolean }> {
      const response = await fetchFn(`${baseUrl}/v1/openai/calls`, {
        method: "DELETE",
        headers: headers(),
        body: JSON.stringify({
          sessionId: request.sessionId,
          connectionEpoch: request.connectionEpoch,
        }),
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`Overseer DELETE /v1/openai/calls failed (${response.status}): ${text}`);
      }
      const parsed = (await response.json()) as { closed?: unknown };
      return { closed: parsed.closed === true };
    },

    async reportBridgeHealth(health: VocalisConnectionHealth): Promise<void> {
      const payload: Record<string, unknown> = {
        status: health.status,
        usingCachedIp: health.usingCachedIp,
        reconnectCount: health.reconnectCount,
        lastError: health.lastError ? health.lastError.slice(0, 500) : null,
      };
      if (health.usbAudioState === "idle" || health.usbAudioState === "active") {
        payload.usbAudioState = health.usbAudioState;
      }
      const timeoutMs = options.healthReportTimeoutMs ?? DEFAULT_BRIDGE_HEALTH_TIMEOUT_MS;
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), timeoutMs);
      timer.unref?.();
      try {
        await fetchFn(`${baseUrl}/v1/phone-line/bridge-health`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(payload),
          signal: abort.signal,
        });
      } catch {
        // Health updates are best-effort so transient or stalled daemons never disrupt calls or shutdown.
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * Injectable WebRTC audio peer adapter turning Vocalis PCM16 frames into a WebRTC track connected
 * through Overseer's `createCall` signaling path.
 */
export interface WebRtcAudioPeer {
  /** Sample rate expected on `pushCallerAudio` and emitted on `onModelAudio` (e.g., 48000 or 24000). */
  readonly sampleRate: number;
  createOffer(): Promise<string>;
  applyAnswer(answerSdp: string): Promise<void>;
  /** Updates playback gain in dB (e.g., `+5.5 dB` for Marta) once resolved by Overseer signaling. */
  setOutputGainDb?(gainDb: number): void;
  /** Delivers resampled mono PCM16 LE caller audio into the WebRTC local audio track. */
  pushCallerAudio(pcm16LeBytes: Uint8Array): void;
  /** Subscribes to decoded mono PCM16 LE model audio arriving on the remote WebRTC track. */
  onModelAudio(listener: (pcm16LeBytes: Uint8Array) => void): () => void;
  close(): Promise<void> | void;
}

export interface WebRtcAudioPeerFactory {
  createPeer(context: {
    sessionId: string;
    callId: string;
    callerNumber: string | null;
    callDirection: CellularCallDirection;
    outputGainDb?: number;
  }): Promise<WebRtcAudioPeer> | WebRtcAudioPeer;
}

export type ActiveBridgedCall = {
  callId: string;
  sessionId: string;
  connectionEpoch: number;
  callerNumber: string | null;
  callDirection: CellularCallDirection;
  startedAt: string;
  callerFramesForwarded: number;
  modelFramesForwarded: number;
};

export type PhoneLineBridgeOptions = {
  vocalis: {
    deviceId: string;
    pinnedSpkiSha256: string;
    bearerToken: string;
    discovery: VocalisDiscoveryAdapter;
    cache?: Ipv4EndpointCache;
    sni?: string;
    connectTimeoutMs?: number;
    autoReconnect?: boolean;
    reconnectBaseDelayMs?: number;
    reconnectMaxDelayMs?: number;
  };
  signaling: OverseerCallSignalingClient;
  peerFactory: WebRtcAudioPeerFactory;
  /** Resolves the Overseer sessionId & connectionEpoch for each newly active cellular call. */
  allocateSession: (event: CellularCallStateEvent) =>
    | Promise<{
        sessionId: string;
        connectionEpoch: number;
        outputGainDb?: number;
        release?: () => void;
      }>
    | {
        sessionId: string;
        connectionEpoch: number;
        outputGainDb?: number;
        release?: () => void;
      };
  /** Max milliseconds `stop()` waits for queued bridge-health flushes before completing (default 2000 ms). */
  healthFlushTimeoutMs?: number;
  onCallStarted?: (call: ActiveBridgedCall) => void;
  onCallEnded?: (call: ActiveBridgedCall, reason: string) => void;
  onHealthChange?: (health: VocalisConnectionHealth) => void;
  onError?: (error: Error) => void;
};

/**
 * Standalone Overseer Phone-Line Bridge (runs outside `overseerd`'s core event loop).
 *
 * Critical invariants:
 * 1. STRICT cellular call-state gating: Overseer calls start ONLY on Android cellular
 *    `state === "active"` and end on `"idle"` / `"ended"` — NEVER on Vocalis USB `state: "active"`.
 * 2. STRICT zero-audio retention: `recordCalls: false` is hard-coded on every `createCall` and
 *    zero PCM/WAV/M4A files are ever persisted to disk.
 * 3. Mid-call Vocalis WS reconnects consume the new `hello` snapshot and resume audio cleanly
 *    without stranding the active WebRTC call.
 */
export class PhoneLineBridge {
  readonly gateway: VocalisGatewayClient;
  private readonly signaling: OverseerCallSignalingClient;
  private readonly peerFactory: WebRtcAudioPeerFactory;
  private readonly allocateSession: PhoneLineBridgeOptions["allocateSession"];
  private readonly onCallStarted?: (call: ActiveBridgedCall) => void;
  private readonly onCallEnded?: (call: ActiveBridgedCall, reason: string) => void;
  private readonly onError?: (error: Error) => void;
  private readonly healthFlushTimeoutMs: number;

  private cellularState: CellularCallState = "idle";
  private activeCall: ActiveBridgedCall | null = null;
  private activePeer: WebRtcAudioPeer | null = null;
  private activeSessionRelease: (() => void) | null = null;
  private unsubscribeModelAudio: (() => void) | null = null;
  private captureToModelResampler: Pcm16Resampler | null = null;
  private modelToPlaybackResampler: Pcm16Resampler | null = null;
  private vocalisSampleRate: number = VOCALIS_SAMPLE_RATE;
  private playbackChunker = new PcmFrameChunker(VOCALIS_FRAME_BYTES);
  private transitionChain: Promise<void> = Promise.resolve();
  private healthReportChain: Promise<void> = Promise.resolve();

  constructor(options: PhoneLineBridgeOptions) {
    this.signaling = options.signaling;
    this.peerFactory = options.peerFactory;
    this.allocateSession = options.allocateSession;
    this.onCallStarted = options.onCallStarted;
    this.onCallEnded = options.onCallEnded;
    this.onError = options.onError;
    this.healthFlushTimeoutMs = options.healthFlushTimeoutMs ?? DEFAULT_BRIDGE_HEALTH_TIMEOUT_MS;

    this.gateway = new VocalisGatewayClient({
      ...options.vocalis,
      listeners: {
        onHello: (hello, info) => {
          this.vocalisSampleRate = hello.rate;
          const expectedBytes =
            hello.frame_bytes ??
            Math.round(((hello.rate * hello.frame_ms) / 1000) * hello.channels * 2);
          if (expectedBytes !== this.playbackChunker.frameBytes) {
            this.playbackChunker = new PcmFrameChunker(expectedBytes);
          } else if (info.reconnected) {
            this.playbackChunker.reset();
          }
          // Rebuild resamplers if Vocalis negotiated a non-48k rate on reconnect.
          if (this.activePeer) {
            this.captureToModelResampler = new Pcm16Resampler(
              this.vocalisSampleRate,
              this.activePeer.sampleRate,
            );
            this.modelToPlaybackResampler = new Pcm16Resampler(
              this.activePeer.sampleRate,
              this.vocalisSampleRate,
            );
          }
        },
        onUsbAudioState: () => {
          // CRITICAL INVARIANT (#19/#20):
          // Vocalis USB `state: "active"` reflects ANY duplex USB audio app (VoIP, voice recorder,
          // media playback). NEVER start or stop an Overseer call from USB audio state!
        },
        onCaptureFrame: (frame48k) => {
          this.handleVocalisCaptureFrame(frame48k);
        },
        onDisconnect: () => {
          // Keep the WebRTC call alive while Vocalis reconnects; just flush partial playback bytes
          // so frame alignment stays exact after reconnect.
          this.playbackChunker.reset();
        },
        onHealthChange: (health) => {
          options.onHealthChange?.(health);
          if (this.signaling.reportBridgeHealth) {
            const snapshot = { ...health };
            this.healthReportChain = this.healthReportChain
              .then(() => this.signaling.reportBridgeHealth?.(snapshot))
              .catch(() => undefined);
          }
        },
        onError: (error) => {
          this.onError?.(error);
        },
      },
    });
  }

  get currentCellularState(): CellularCallState {
    return this.cellularState;
  }

  get currentCall(): ActiveBridgedCall | null {
    return this.activeCall ? { ...this.activeCall } : null;
  }

  async start(): Promise<void> {
    await this.gateway.connect();
  }

  async stop(): Promise<void> {
    await this.handleCellularCallState({ state: "idle" });
    this.gateway.close();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.healthReportChain,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.healthFlushTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Authoritative cellular call-state transition handler (driven exclusively by Android telephony
   * state events from `#19`). Serialized to prevent race conditions during rapid transitions.
   */
  handleCellularCallState(rawEvent: CellularCallStateEvent): Promise<void> {
    const event = cellularCallStateEventSchema.parse(rawEvent);
    const next = this.transitionChain.then(() => this.applyCellularState(event));
    // Keep internal queue settled so one failed transition never poisons subsequent calls or stop().
    this.transitionChain = next.catch(() => undefined);
    return next.catch((error: unknown) => {
      const err = error instanceof Error ? error : new Error(String(error));
      this.onError?.(err);
      throw err;
    });
  }

  private async applyCellularState(event: CellularCallStateEvent): Promise<void> {
    this.cellularState = event.state;

    if (event.state === "ringing" || event.state === "dialing") {
      // Do not start Overseer WebRTC call while ringing/dialing; wait strictly for cellular `active`.
      return;
    }

    if (event.state === "idle" || event.state === "ended") {
      await this.teardownActiveCall(`cellular_${event.state}`);
      return;
    }

    // Native on-device duplex audio (Shizuku / Root priv-app) owns this cellular call, OR the user
    // explicitly selected Native-only (`audioBackend === "native"`): yield cleanly so Vocalis never
    // opens a duplicate or unwanted OpenAI session.
    const nativeOnlySelected =
      event.audioBackend === "native" || event.nativeAudio?.audioBackend === "native";
    if (event.nativeAudio?.active === true || nativeOnlySelected) {
      if (this.activeCall) {
        await this.teardownActiveCall(
          event.nativeAudio?.active === true
            ? "yielded_to_native_audio"
            : "yielded_to_native_only_backend",
        );
      }
      return;
    }

    // event.state === "active"
    if (this.activeCall) {
      // Already bridging this active cellular call.
      if (!event.callId || this.activeCall.callId === event.callId) {
        return;
      }
      await this.teardownActiveCall("replaced_by_new_cellular_call");
    }

    const callId = event.callId ?? `cellular-${crypto.randomUUID()}`;
    const callDirection: CellularCallDirection = event.direction ?? "inbound";
    const callerNumber = event.callerNumber ?? null;
    const allocated = await this.allocateSession(event);

    let peer: WebRtcAudioPeer | null = null;
    let callCreated = false;
    try {
      peer = await this.peerFactory.createPeer({
        sessionId: allocated.sessionId,
        callId,
        callerNumber,
        callDirection,
        ...(allocated.outputGainDb !== undefined ? { outputGainDb: allocated.outputGainDb } : {}),
      });
      const offerSdp = await peer.createOffer();
      const { answerSdp, outputGainDb } = await this.signaling.createCall({
        sessionId: allocated.sessionId,
        connectionEpoch: allocated.connectionEpoch,
        sdp: offerSdp,
        sessionChannel: "phone_call",
        callerNumber,
        callDirection,
        recordCalls: false,
      });
      callCreated = true;
      if (outputGainDb !== undefined) {
        peer.setOutputGainDb?.(outputGainDb);
      }
      await peer.applyAnswer(answerSdp);

      const vocalisRate = this.vocalisSampleRate;
      this.captureToModelResampler = new Pcm16Resampler(vocalisRate, peer.sampleRate);
      this.modelToPlaybackResampler = new Pcm16Resampler(peer.sampleRate, vocalisRate);
      this.playbackChunker = new PcmFrameChunker(this.gateway.expectedFrameBytes);

      const callRecord: ActiveBridgedCall = {
        callId,
        sessionId: allocated.sessionId,
        connectionEpoch: allocated.connectionEpoch,
        callerNumber,
        callDirection,
        startedAt: new Date().toISOString(),
        callerFramesForwarded: 0,
        modelFramesForwarded: 0,
      };

      this.activePeer = peer;
      this.activeCall = callRecord;
      this.activeSessionRelease = allocated.release ?? null;
      this.unsubscribeModelAudio = peer.onModelAudio((modelPcm16) => {
        this.handleModelAudio(modelPcm16);
      });
      this.onCallStarted?.({ ...callRecord });
    } catch (error) {
      if (peer) {
        await Promise.resolve(peer.close()).catch(() => undefined);
      }
      if (callCreated) {
        await this.signaling
          .endCall({
            sessionId: allocated.sessionId,
            connectionEpoch: allocated.connectionEpoch,
          })
          .catch(() => undefined);
      }
      try {
        allocated.release?.();
      } catch {
        // Ignore session release errors on startup failure.
      }
      throw error;
    }
  }

  private handleVocalisCaptureFrame(frame48k: Uint8Array): void {
    // Drop capture audio whenever no cellular call is active — protects against idle USB duplex apps.
    if (this.cellularState !== "active" || !this.activeCall || !this.activePeer) return;
    if (!this.captureToModelResampler) return;
    try {
      const converted = this.captureToModelResampler.processBytes(frame48k);
      if (converted.byteLength === 0) return;
      this.activeCall.callerFramesForwarded += 1;
      this.activePeer.pushCallerAudio(converted);
    } catch (error) {
      this.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private handleModelAudio(modelPcm16: Uint8Array): void {
    if (this.cellularState !== "active" || !this.activeCall || !this.modelToPlaybackResampler) {
      return;
    }
    try {
      const resampled48k = this.modelToPlaybackResampler.processBytes(modelPcm16);
      if (resampled48k.byteLength === 0) return;
      const frames = this.playbackChunker.push(resampled48k);
      for (const frame of frames) {
        if (this.gateway.sendPlaybackFrame(frame)) {
          this.activeCall.modelFramesForwarded += 1;
        }
      }
    } catch (error) {
      this.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private async teardownActiveCall(reason: string): Promise<void> {
    const call = this.activeCall;
    const peer = this.activePeer;
    const unsub = this.unsubscribeModelAudio;
    const releaseSession = this.activeSessionRelease;

    this.activeCall = null;
    this.activePeer = null;
    this.activeSessionRelease = null;
    this.unsubscribeModelAudio = null;
    this.captureToModelResampler = null;
    this.modelToPlaybackResampler = null;
    this.playbackChunker.reset();

    try {
      unsub?.();
    } catch {
      // Ignore listener teardown failures.
    }
    try {
      await peer?.close();
    } catch (error) {
      this.onError?.(error instanceof Error ? error : new Error(String(error)));
    }

    if (call) {
      try {
        await this.signaling.endCall({
          sessionId: call.sessionId,
          connectionEpoch: call.connectionEpoch,
        });
      } catch (error) {
        this.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
    }
    try {
      releaseSession?.();
    } catch {
      // Ignore control socket release errors during teardown.
    }
    if (call) {
      this.onCallEnded?.(call, reason);
    }
  }
}
