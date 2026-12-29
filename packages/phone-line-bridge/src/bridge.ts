import {
  OWNER_SPEECH_INTERVAL_MS,
  type OwnerSpeech,
  PHONE_LINE_MAX_LATENCY_SAMPLES,
  type PhoneLineCallLatencyMetrics,
  type PhoneLineDuplexFailureReason,
} from "@overseer/protocol";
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
  reportCallLatencyMetrics?(metrics: PhoneLineCallLatencyMetrics): void | Promise<void>;
}

export const DEFAULT_BRIDGE_HEALTH_TIMEOUT_MS = 2_000 as const;
export const DEFAULT_SPEECH_RMS_THRESHOLD = 250 as const;
export const DEFAULT_SILENCE_HOLD_MS = 450 as const;
export const DEFAULT_DUPLEX_STALL_THRESHOLD_MS = 4_000 as const;
export const DEFAULT_DUPLEX_CHECK_INTERVAL_MS = 500 as const;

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

    async reportCallLatencyMetrics(metrics: PhoneLineCallLatencyMetrics): Promise<void> {
      const timeoutMs = options.healthReportTimeoutMs ?? DEFAULT_BRIDGE_HEALTH_TIMEOUT_MS;
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), timeoutMs);
      timer.unref?.();
      try {
        await fetchFn(`${baseUrl}/v1/phone-line/call-metrics`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({ ...metrics, recordCalls: false }),
          signal: abort.signal,
        });
      } catch {
        // Telemetry upload is best-effort and never disrupts call lifecycle.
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
  prewarmed: boolean;
  mediaGateOpen: boolean;
  droppedPreActiveCaptureFrames: number;
  droppedPreActivePlaybackFrames: number;
};

export type MediaGateSnapshot = {
  mediaGateOpen: boolean;
  txMuted: boolean;
  rxMuted: boolean;
  prewarmedCallId: string | null;
  droppedPreActiveCaptureFrames: number;
  droppedPreActivePlaybackFrames: number;
};

/**
 * Local-only prewarmed WebRTC peer prepared during cellular `ringing`/`dialing`.
 * NEVER calls `POST /v1/openai/calls` before cellular `active` — only allocates the local session,
 * constructs the local peer, gathers local SDP offer/ICE, and builds resamplers.
 */
type PrewarmedLocalPeer = {
  reportSpeech: BridgeSession["reportSpeech"];
  callId: string;
  sessionId: string;
  connectionEpoch: number;
  callerNumber: string | null;
  callDirection: CellularCallDirection;
  peer: WebRtcAudioPeer;
  offerSdp: string;
  release: (() => void) | null;
  unsubscribeModelAudio: () => void;
  captureToModelResampler: Pcm16Resampler;
  modelToPlaybackResampler: Pcm16Resampler;
  prewarmStartedAtMs: number;
  prewarmReadyAtMs: number;
};

type CallTelemetryState = {
  reportSpeech: BridgeSession["reportSpeech"];
  lastReportMs?: number;
  callId: string;
  sessionId: string;
  ringToPrewarmReadyMs: number | null;
  activeAtMs: number;
  activeToMediaGateOpenMs: number;
  activeToFirstGreetingMs: number | null;
  turnLatencyMs: number[];
  bargeInLatencyMs: number[];
  duplexFallbackTriggered: boolean;
  duplexFailureReason?: PhoneLineDuplexFailureReason;
  lastCaptureAtMs: number;
  lastPlaybackAtMs: number;
  playbackDemandAtMs: number | null;
  callerSpeaking: boolean;
  callerLastSpeechAtMs: number | null;
  callerSpeechEndedAtMs: number | null;
  assistantSpeaking: boolean;
  assistantLastSpeechAtMs: number | null;
  bargeInStartedAtMs: number | null;
};

type BridgeSession = OverseerCallEndRequest & {
  outputGainDb?: number;
  release?: () => void;
  reportSpeech?: (report: OwnerSpeech) => void;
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
  allocateSession: (event: CellularCallStateEvent) => Promise<BridgeSession> | BridgeSession;
  /**
   * Enables local-only WebRTC peer + SDP/ICE prewarm during cellular `ringing` / `dialing` while
   * deferring `POST /v1/openai/calls` and keeping the strict `cellularState === "active"` media
   * gate closed until cellular `active` (defaults to `true`).
   */
  prewarmOnRinging?: boolean;
  /** Optional monotonic/wall clock override for deterministic latency & stall testing. */
  nowMs?: () => number;
  /** PCM16 RMS threshold for zero-audio speech/turn/barge-in timing (default 250). */
  speechRmsThreshold?: number;
  /** Silence duration in ms to mark end of caller/assistant utterance (default 450 ms). */
  silenceHoldMs?: number;
  /** Duplex stall threshold in ms before reporting duplex fallback (default 4000 ms). */
  duplexStallThresholdMs?: number;
  /** Periodic duplex health check interval in ms during ACTIVE calls (default 500 ms; 0 disables timer). */
  duplexCheckIntervalMs?: number;
  /** Max milliseconds `stop()` waits for queued bridge-health flushes before completing (default 2000 ms). */
  healthFlushTimeoutMs?: number;
  onCallStarted?: (call: ActiveBridgedCall) => void;
  onCallEnded?: (call: ActiveBridgedCall, reason: string) => void;
  onLatencyMetrics?: (metrics: PhoneLineCallLatencyMetrics) => void;
  onDuplexStall?: (reason: PhoneLineDuplexFailureReason, call: ActiveBridgedCall) => void;
  onHealthChange?: (health: VocalisConnectionHealth) => void;
  onError?: (error: Error) => void;
};

function computePcm16Rms(bytes: Uint8Array): number {
  const sampleCount = Math.floor(bytes.byteLength / 2);
  if (sampleCount === 0) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sumSquares = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = view.getInt16(i * 2, true);
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / sampleCount);
}

/**
 * Standalone Overseer Phone-Line Bridge (runs outside `overseerd`'s core event loop).
 *
 * Critical invariants:
 * 1. STRICT ACTIVE MEDIA GATE & NO PREMATURE OPENAI CALLS: Local peer + SDP/ICE offer gathering
 *    may prewarm during cellular `ringing`/`dialing`, but `POST /v1/openai/calls` is invoked ONLY
 *    on Android cellular `state === "active"`, and ZERO caller capture frames (`txMuted = true`)
 *    or model playback frames (`rxMuted = true`) flow until cellular state is strictly `"active"`.
 *    Vocalis USB `state: "active"` NEVER starts or opens a call.
 * 2. STRICT zero-audio retention: `recordCalls: false` is hard-coded on every `createCall` and
 *    telemetry payload, and zero PCM/WAV/M4A files are ever persisted to disk.
 * 3. Mid-call Vocalis WS reconnects consume the new `hello` snapshot and resume audio cleanly
 *    without stranding the active WebRTC call.
 */
export class PhoneLineBridge {
  readonly gateway: VocalisGatewayClient;
  private readonly deviceId: string;
  private readonly signaling: OverseerCallSignalingClient;
  private readonly peerFactory: WebRtcAudioPeerFactory;
  private readonly allocateSession: PhoneLineBridgeOptions["allocateSession"];
  private readonly prewarmOnRinging: boolean;
  private readonly nowMs: () => number;
  private readonly speechRmsThreshold: number;
  private readonly silenceHoldMs: number;
  private readonly duplexStallThresholdMs: number;
  private readonly duplexCheckIntervalMs: number;
  private readonly onCallStarted?: (call: ActiveBridgedCall) => void;
  private readonly onCallEnded?: (call: ActiveBridgedCall, reason: string) => void;
  private readonly onLatencyMetrics?: (metrics: PhoneLineCallLatencyMetrics) => void;
  private readonly onDuplexStall?: (
    reason: PhoneLineDuplexFailureReason,
    call: ActiveBridgedCall,
  ) => void;
  private readonly onError?: (error: Error) => void;
  private readonly healthFlushTimeoutMs: number;

  private cellularState: CellularCallState = "idle";
  private mediaGateOpen = false;
  private droppedPreActiveCaptureFrames = 0;
  private droppedPreActivePlaybackFrames = 0;

  private prewarmedSession: PrewarmedLocalPeer | null = null;
  private activeCall: ActiveBridgedCall | null = null;
  private activePeer: WebRtcAudioPeer | null = null;
  private activeSessionRelease: (() => void) | null = null;
  private unsubscribeModelAudio: (() => void) | null = null;
  private captureToModelResampler: Pcm16Resampler | null = null;
  private modelToPlaybackResampler: Pcm16Resampler | null = null;
  private callTelemetry: CallTelemetryState | null = null;
  private lastLatencyMetrics: PhoneLineCallLatencyMetrics | null = null;
  private duplexWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  private vocalisSampleRate: number = VOCALIS_SAMPLE_RATE;
  private playbackChunker = new PcmFrameChunker(VOCALIS_FRAME_BYTES);
  private transitionChain: Promise<void> = Promise.resolve();
  private healthReportChain: Promise<void> = Promise.resolve();

  constructor(options: PhoneLineBridgeOptions) {
    this.deviceId = options.vocalis.deviceId;
    this.signaling = options.signaling;
    this.peerFactory = options.peerFactory;
    this.allocateSession = options.allocateSession;
    this.prewarmOnRinging = options.prewarmOnRinging ?? true;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.speechRmsThreshold = options.speechRmsThreshold ?? DEFAULT_SPEECH_RMS_THRESHOLD;
    this.silenceHoldMs = options.silenceHoldMs ?? DEFAULT_SILENCE_HOLD_MS;
    this.duplexStallThresholdMs =
      options.duplexStallThresholdMs ?? DEFAULT_DUPLEX_STALL_THRESHOLD_MS;
    this.duplexCheckIntervalMs = options.duplexCheckIntervalMs ?? DEFAULT_DUPLEX_CHECK_INTERVAL_MS;
    this.onCallStarted = options.onCallStarted;
    this.onCallEnded = options.onCallEnded;
    this.onLatencyMetrics = options.onLatencyMetrics;
    this.onDuplexStall = options.onDuplexStall;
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
          if (this.prewarmedSession) {
            this.prewarmedSession.captureToModelResampler = new Pcm16Resampler(
              this.vocalisSampleRate,
              this.prewarmedSession.peer.sampleRate,
            );
            this.prewarmedSession.modelToPlaybackResampler = new Pcm16Resampler(
              this.prewarmedSession.peer.sampleRate,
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

  get mediaGate(): MediaGateSnapshot {
    return {
      mediaGateOpen: this.mediaGateOpen,
      txMuted: !this.mediaGateOpen,
      rxMuted: !this.mediaGateOpen,
      prewarmedCallId: this.prewarmedSession?.callId ?? null,
      droppedPreActiveCaptureFrames: this.droppedPreActiveCaptureFrames,
      droppedPreActivePlaybackFrames: this.droppedPreActivePlaybackFrames,
    };
  }

  get currentLatencyMetrics(): PhoneLineCallLatencyMetrics | null {
    if (this.callTelemetry) {
      return this.snapshotTelemetry(this.callTelemetry);
    }
    return this.lastLatencyMetrics
      ? {
          ...this.lastLatencyMetrics,
          turnLatencyMs: [...this.lastLatencyMetrics.turnLatencyMs],
          bargeInLatencyMs: [...this.lastLatencyMetrics.bargeInLatencyMs],
        }
      : null;
  }

  /**
   * Evaluates active-call duplex health against pure frame timestamps (zero audio retained).
   * Returns a failure reason if RX or TX stalled beyond `duplexStallThresholdMs`.
   */
  checkDuplexHealth(nowOverrideMs?: number): PhoneLineDuplexFailureReason | null {
    if (!this.activeCall || !this.callTelemetry || !this.mediaGateOpen) return null;
    if (this.callTelemetry.duplexFallbackTriggered) {
      return this.callTelemetry.duplexFailureReason ?? null;
    }
    const now = nowOverrideMs ?? this.nowMs();
    if (now - this.callTelemetry.lastCaptureAtMs >= this.duplexStallThresholdMs) {
      this.recordDuplexStall("duplex_rx_stalled");
      return "duplex_rx_stalled";
    }
    if (
      this.callTelemetry.playbackDemandAtMs !== null &&
      now - Math.max(this.callTelemetry.lastPlaybackAtMs, this.callTelemetry.playbackDemandAtMs) >=
        this.duplexStallThresholdMs
    ) {
      this.recordDuplexStall("duplex_tx_stalled");
      return "duplex_tx_stalled";
    }
    return null;
  }

  async start(): Promise<void> {
    await this.gateway.connect();
  }

  async stop(): Promise<void> {
    this.stopDuplexWatchdog();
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

    // Native on-device duplex audio (Shizuku / Root priv-app) owns this cellular call, OR the user
    // explicitly selected Native-only (`audioBackend === "native"`): yield cleanly so Vocalis never
    // opens a duplicate or unwanted OpenAI session (including prewarmed local peers).
    const nativeOnlySelected =
      event.audioBackend === "native" || event.nativeAudio?.audioBackend === "native";
    if (event.nativeAudio?.active === true || nativeOnlySelected) {
      const reason =
        event.nativeAudio?.active === true
          ? "yielded_to_native_audio"
          : "yielded_to_native_only_backend";
      await this.abortPrewarmedSession();
      if (this.activeCall) {
        await this.teardownActiveCall(reason);
      }
      return;
    }

    if (event.state === "idle" || event.state === "ended") {
      await this.abortPrewarmedSession();
      await this.teardownActiveCall(`cellular_${event.state}`);
      return;
    }

    if (event.state === "ringing" || event.state === "dialing") {
      // STRICT ACTIVE MEDIA GATE: close/keep media gate closed during ringing/dialing.
      this.mediaGateOpen = false;
      if (!this.prewarmOnRinging || this.activeCall) {
        return;
      }
      // S7: Do not prewarm Vocalis bridge when Android native audio is available in auto/native mode.
      const effectiveBackend = event.audioBackend ?? event.nativeAudio?.audioBackend ?? "auto";
      if (effectiveBackend !== "vocalis" && event.nativeAudio?.available === true) {
        await this.abortPrewarmedSession();
        return;
      }
      // S7: Reuse existing prewarmed peer on repeated ringing updates when callId is omitted or matches.
      if (
        this.prewarmedSession &&
        (!event.callId || this.prewarmedSession.callId === event.callId)
      ) {
        return;
      }
      if (this.prewarmedSession) {
        await this.abortPrewarmedSession();
      }
      const targetCallId = event.callId ?? `cellular-${crypto.randomUUID()}`;
      this.droppedPreActiveCaptureFrames = 0;
      this.droppedPreActivePlaybackFrames = 0;
      const prewarmStartedAt = this.nowMs();
      this.prewarmedSession = await this.createLocalPrewarmedPeer(
        event,
        targetCallId,
        prewarmStartedAt,
      );
      return;
    }

    // event.state === "active"
    const activeEnteredAtMs = this.nowMs();
    if (this.activeCall) {
      // Already bridging this active cellular call.
      if (!event.callId || this.activeCall.callId === event.callId) {
        this.mediaGateOpen = true;
        this.activeCall.mediaGateOpen = true;
        return;
      }
      await this.teardownActiveCall("replaced_by_new_cellular_call");
    }

    let prepared: PrewarmedLocalPeer;
    let wasPrewarmed = false;
    if (this.prewarmedSession && (!event.callId || this.prewarmedSession.callId === event.callId)) {
      prepared = this.prewarmedSession;
      this.prewarmedSession = null;
      wasPrewarmed = true;
    } else {
      if (this.prewarmedSession) {
        await this.abortPrewarmedSession();
      }
      const callId = event.callId ?? `cellular-${crypto.randomUUID()}`;
      this.droppedPreActiveCaptureFrames = 0;
      this.droppedPreActivePlaybackFrames = 0;
      prepared = await this.createLocalPrewarmedPeer(event, callId, activeEnteredAtMs);
    }

    let callCreated = false;
    try {
      // S1: Submit the already-gathered SDP offer to POST /v1/openai/calls ONLY on cellular ACTIVE!
      const { answerSdp, outputGainDb } = await this.signaling.createCall({
        sessionId: prepared.sessionId,
        connectionEpoch: prepared.connectionEpoch,
        sdp: prepared.offerSdp,
        sessionChannel: "phone_call",
        callerNumber: prepared.callerNumber,
        callDirection: prepared.callDirection,
        recordCalls: false,
      });
      callCreated = true;
      if (outputGainDb !== undefined) {
        prepared.peer.setOutputGainDb?.(outputGainDb);
      }
      await prepared.peer.applyAnswer(answerSdp);

      this.captureToModelResampler = prepared.captureToModelResampler;
      this.modelToPlaybackResampler = prepared.modelToPlaybackResampler;
      this.playbackChunker = new PcmFrameChunker(this.gateway.expectedFrameBytes);

      const mediaGateOpenedAtMs = this.nowMs();
      this.mediaGateOpen = true;

      const callRecord: ActiveBridgedCall = {
        callId: prepared.callId,
        sessionId: prepared.sessionId,
        connectionEpoch: prepared.connectionEpoch,
        callerNumber: prepared.callerNumber,
        callDirection: prepared.callDirection,
        startedAt: new Date(activeEnteredAtMs).toISOString(),
        callerFramesForwarded: 0,
        modelFramesForwarded: 0,
        prewarmed: wasPrewarmed,
        mediaGateOpen: true,
        droppedPreActiveCaptureFrames: this.droppedPreActiveCaptureFrames,
        droppedPreActivePlaybackFrames: this.droppedPreActivePlaybackFrames,
      };

      const ringToPrewarmReadyMs = wasPrewarmed
        ? Math.max(0, prepared.prewarmReadyAtMs - prepared.prewarmStartedAtMs)
        : null;

      this.callTelemetry = {
        reportSpeech: prepared.reportSpeech,
        callId: prepared.callId,
        sessionId: prepared.sessionId,
        ringToPrewarmReadyMs,
        activeAtMs: activeEnteredAtMs,
        activeToMediaGateOpenMs: Math.max(0, mediaGateOpenedAtMs - activeEnteredAtMs),
        activeToFirstGreetingMs: null,
        turnLatencyMs: [],
        bargeInLatencyMs: [],
        duplexFallbackTriggered: false,
        lastCaptureAtMs: mediaGateOpenedAtMs,
        lastPlaybackAtMs: mediaGateOpenedAtMs,
        playbackDemandAtMs: null,
        callerSpeaking: false,
        callerLastSpeechAtMs: null,
        callerSpeechEndedAtMs: null,
        assistantSpeaking: false,
        assistantLastSpeechAtMs: null,
        bargeInStartedAtMs: null,
      };

      this.activePeer = prepared.peer;
      this.activeCall = callRecord;
      this.activeSessionRelease = prepared.release;
      this.unsubscribeModelAudio = prepared.unsubscribeModelAudio;
      this.startDuplexWatchdog();
      this.onCallStarted?.({ ...callRecord });
    } catch (error) {
      await this.disposeLocalPeer(prepared);
      if (callCreated) {
        await this.signaling
          .endCall({
            sessionId: prepared.sessionId,
            connectionEpoch: prepared.connectionEpoch,
          })
          .catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * Local-only peer + SDP offer prewarm (never calls `POST /v1/openai/calls`).
   */
  private async createLocalPrewarmedPeer(
    event: CellularCallStateEvent,
    callId: string,
    prewarmStartedAtMs: number,
  ): Promise<PrewarmedLocalPeer> {
    const callDirection: CellularCallDirection = event.direction ?? "inbound";
    const callerNumber = event.callerNumber ?? null;
    const allocated = await this.allocateSession(event);

    let peer: WebRtcAudioPeer | null = null;
    let unsubscribeModelAudio: (() => void) | null = null;
    try {
      peer = await this.peerFactory.createPeer({
        sessionId: allocated.sessionId,
        callId,
        callerNumber,
        callDirection,
        ...(allocated.outputGainDb !== undefined ? { outputGainDb: allocated.outputGainDb } : {}),
      });
      const offerSdp = await peer.createOffer();
      const vocalisRate = this.vocalisSampleRate;
      const captureToModelResampler = new Pcm16Resampler(vocalisRate, peer.sampleRate);
      const modelToPlaybackResampler = new Pcm16Resampler(peer.sampleRate, vocalisRate);
      // Subscribe immediately so any premature model audio emitted before cellular `active`
      // is explicitly observed and dropped at the strict ACTIVE media gate.
      unsubscribeModelAudio = peer.onModelAudio((modelPcm16) => {
        this.handleModelAudio(modelPcm16);
      });

      return {
        callId,
        sessionId: allocated.sessionId,
        connectionEpoch: allocated.connectionEpoch,
        callerNumber,
        callDirection,
        peer,
        offerSdp,
        reportSpeech: allocated.reportSpeech,
        release: allocated.release ?? null,
        unsubscribeModelAudio,
        captureToModelResampler,
        modelToPlaybackResampler,
        prewarmStartedAtMs,
        prewarmReadyAtMs: this.nowMs(),
      };
    } catch (error) {
      try {
        unsubscribeModelAudio?.();
      } catch {
        // Ignore unsubscribe failure on startup error.
      }
      if (peer) {
        await Promise.resolve(peer.close()).catch(() => undefined);
      }
      try {
        allocated.release?.();
      } catch {
        // Ignore session release errors on startup failure.
      }
      throw error;
    }
  }

  private async abortPrewarmedSession(): Promise<void> {
    const prewarmed = this.prewarmedSession;
    this.prewarmedSession = null;
    if (!prewarmed) return;
    await this.disposeLocalPeer(prewarmed);
  }

  private async disposeLocalPeer(prepared: PrewarmedLocalPeer): Promise<void> {
    try {
      prepared.unsubscribeModelAudio();
    } catch {
      // Ignore listener teardown failures.
    }
    try {
      await prepared.peer.close();
    } catch (error) {
      this.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
    try {
      prepared.release?.();
    } catch {
      // Ignore control socket release errors during teardown.
    }
  }

  private startDuplexWatchdog(): void {
    this.stopDuplexWatchdog();
    if (this.duplexCheckIntervalMs <= 0) return;
    this.duplexWatchdogTimer = setInterval(() => {
      this.checkDuplexHealth();
    }, this.duplexCheckIntervalMs);
    this.duplexWatchdogTimer.unref?.();
  }

  private stopDuplexWatchdog(): void {
    if (this.duplexWatchdogTimer !== null) {
      clearInterval(this.duplexWatchdogTimer);
      this.duplexWatchdogTimer = null;
    }
  }

  private handleVocalisCaptureFrame(frame48k: Uint8Array): void {
    // STRICT ACTIVE MEDIA GATE: Drop 100% of capture frames whenever cellular is not strictly active
    // or the media gate is closed — protects against ringing prewarm leakage and idle USB duplex apps.
    if (
      this.cellularState !== "active" ||
      !this.mediaGateOpen ||
      !this.activeCall ||
      !this.activePeer
    ) {
      if (
        this.prewarmedSession ||
        this.cellularState === "ringing" ||
        this.cellularState === "dialing"
      ) {
        this.droppedPreActiveCaptureFrames += 1;
      }
      return;
    }
    if (!this.captureToModelResampler) return;
    try {
      const converted = this.captureToModelResampler.processBytes(frame48k);
      if (converted.byteLength === 0) return;
      this.activeCall.callerFramesForwarded += 1;
      this.updateCaptureTelemetry(frame48k);
      this.activePeer.pushCallerAudio(converted);
    } catch (error) {
      this.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private handleModelAudio(modelPcm16: Uint8Array): void {
    // STRICT ACTIVE MEDIA GATE: Drop 100% of model playback frames until cellular state is strictly active.
    if (
      this.cellularState !== "active" ||
      !this.mediaGateOpen ||
      !this.activeCall ||
      !this.modelToPlaybackResampler
    ) {
      if (
        this.prewarmedSession ||
        this.cellularState === "ringing" ||
        this.cellularState === "dialing"
      ) {
        this.droppedPreActivePlaybackFrames += 1;
      }
      return;
    }
    try {
      const resampled48k = this.modelToPlaybackResampler.processBytes(modelPcm16);
      if (resampled48k.byteLength === 0) return;
      const frames = this.playbackChunker.push(resampled48k);
      for (const frame of frames) {
        if (this.gateway.sendPlaybackFrame(frame)) {
          this.activeCall.modelFramesForwarded += 1;
          if (this.callTelemetry) {
            // S6: Clear pending playback demand on successful write so quiet listening never trips TX stall.
            this.callTelemetry.playbackDemandAtMs = null;
          }
          this.updatePlaybackTelemetry(frame);
        } else if (this.callTelemetry && this.callTelemetry.playbackDemandAtMs === null) {
          this.callTelemetry.playbackDemandAtMs = this.nowMs();
        }
      }
    } catch (error) {
      this.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private updateCaptureTelemetry(framePcm16: Uint8Array): void {
    const telemetry = this.callTelemetry;
    if (!telemetry) return;
    const now = this.nowMs();
    const wasSpeaking = telemetry.callerSpeaking;
    telemetry.lastCaptureAtMs = now;
    const rms = computePcm16Rms(framePcm16);
    if (rms >= this.speechRmsThreshold) {
      telemetry.callerLastSpeechAtMs = now;
      if (!telemetry.callerSpeaking) {
        telemetry.callerSpeaking = true;
        telemetry.callerSpeechEndedAtMs = null;
        if (telemetry.assistantSpeaking && telemetry.bargeInStartedAtMs === null) {
          telemetry.bargeInStartedAtMs = now;
        }
      }
    } else if (
      telemetry.callerSpeaking &&
      telemetry.callerLastSpeechAtMs !== null &&
      now - telemetry.callerLastSpeechAtMs >= this.silenceHoldMs
    ) {
      telemetry.callerSpeaking = false;
      telemetry.callerSpeechEndedAtMs = telemetry.callerLastSpeechAtMs;
    }

    const call = this.activeCall;
    if (!call || !telemetry.reportSpeech) return;
    const edge = wasSpeaking !== telemetry.callerSpeaking;
    if (
      !edge &&
      telemetry.lastReportMs !== undefined &&
      now - telemetry.lastReportMs < OWNER_SPEECH_INTERVAL_MS
    )
      return;
    telemetry.lastReportMs = now;
    const phase = edge ? (wasSpeaking ? "end" : "start") : wasSpeaking ? "speaking" : "quiet";
    const frameMs = Math.round((framePcm16.byteLength * 500) / this.vocalisSampleRate);
    try {
      telemetry.reportSpeech({
        type: "client.owner-speech",
        sessionId: call.sessionId,
        connectionEpoch: call.connectionEpoch,
        phase,
        atMs:
          phase === "end"
            ? telemetry.callerLastSpeechAtMs!
            : phase === "start"
              ? Math.max(0, now - frameMs)
              : now,
        detectedAtMs: now,
      });
    } catch {
      // A broken control socket must never interrupt the audio path.
    }
  }

  private updatePlaybackTelemetry(framePcm16: Uint8Array): void {
    const telemetry = this.callTelemetry;
    if (!telemetry) return;
    const now = this.nowMs();
    telemetry.lastPlaybackAtMs = now;
    const rms = computePcm16Rms(framePcm16);
    if (rms >= this.speechRmsThreshold) {
      telemetry.assistantLastSpeechAtMs = now;
      if (telemetry.activeToFirstGreetingMs === null) {
        telemetry.activeToFirstGreetingMs = Math.max(0, now - telemetry.activeAtMs);
      }
      if (!telemetry.assistantSpeaking) {
        telemetry.assistantSpeaking = true;
        if (
          telemetry.callerSpeechEndedAtMs !== null &&
          now >= telemetry.callerSpeechEndedAtMs &&
          telemetry.turnLatencyMs.length < PHONE_LINE_MAX_LATENCY_SAMPLES
        ) {
          telemetry.turnLatencyMs.push(Math.max(0, now - telemetry.callerSpeechEndedAtMs));
          telemetry.callerSpeechEndedAtMs = null;
        }
      }
    } else if (
      telemetry.assistantSpeaking &&
      telemetry.assistantLastSpeechAtMs !== null &&
      now - telemetry.assistantLastSpeechAtMs >= this.silenceHoldMs
    ) {
      telemetry.assistantSpeaking = false;
      if (
        telemetry.bargeInStartedAtMs !== null &&
        now >= telemetry.bargeInStartedAtMs &&
        telemetry.bargeInLatencyMs.length < PHONE_LINE_MAX_LATENCY_SAMPLES
      ) {
        telemetry.bargeInLatencyMs.push(Math.max(0, now - telemetry.bargeInStartedAtMs));
        telemetry.bargeInStartedAtMs = null;
      }
    }
  }

  private recordDuplexStall(reason: PhoneLineDuplexFailureReason): void {
    if (!this.callTelemetry || this.callTelemetry.duplexFallbackTriggered) return;
    this.callTelemetry.duplexFallbackTriggered = true;
    this.callTelemetry.duplexFailureReason = reason;
    if (this.activeCall) {
      this.onDuplexStall?.(reason, { ...this.activeCall });
    }
  }

  private snapshotTelemetry(telemetry: CallTelemetryState): PhoneLineCallLatencyMetrics {
    return {
      callId: telemetry.callId,
      deviceId: this.deviceId,
      sessionId: telemetry.sessionId,
      ringToPrewarmReadyMs: telemetry.ringToPrewarmReadyMs,
      activeToMediaGateOpenMs: telemetry.activeToMediaGateOpenMs,
      activeToFirstGreetingMs: telemetry.activeToFirstGreetingMs,
      turnLatencyMs: [...telemetry.turnLatencyMs],
      bargeInLatencyMs: [...telemetry.bargeInLatencyMs],
      duplexFallbackTriggered: telemetry.duplexFallbackTriggered,
      ...(telemetry.duplexFailureReason
        ? { duplexFailureReason: telemetry.duplexFailureReason }
        : {}),
      recordCalls: false,
      recordedAt: new Date(this.nowMs()).toISOString(),
    };
  }

  private async teardownActiveCall(reason: string): Promise<void> {
    this.stopDuplexWatchdog();
    const call = this.activeCall;
    const peer = this.activePeer;
    const unsub = this.unsubscribeModelAudio;
    const releaseSession = this.activeSessionRelease;
    const telemetry = this.callTelemetry;

    this.mediaGateOpen = false;
    this.activeCall = null;
    this.activePeer = null;
    this.activeSessionRelease = null;
    this.unsubscribeModelAudio = null;
    this.captureToModelResampler = null;
    this.modelToPlaybackResampler = null;
    this.callTelemetry = null;
    this.playbackChunker.reset();

    if (telemetry) {
      const finalMetrics = this.snapshotTelemetry(telemetry);
      this.lastLatencyMetrics = finalMetrics;
      this.onLatencyMetrics?.(finalMetrics);
      if (this.signaling.reportCallLatencyMetrics) {
        this.healthReportChain = this.healthReportChain
          .then(() => this.signaling.reportCallLatencyMetrics?.(finalMetrics))
          .catch(() => undefined);
      }
    }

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
