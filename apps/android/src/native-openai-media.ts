import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import {
  computeCallConnectLatencyDeltas,
  type CallConnectLatencySample,
  type CallConnectMode,
  type CallConnectStageTimestamps,
  type CallConnectSurface,
  type OwningClientSession,
} from "@overseer/protocol";
import { extractInstantConnectStartedSession } from "@overseer/provider-openai";

type CallId = { id: string };
type Session = Pick<
  OwningClientSession,
  "sessionId" | "connectionEpoch" | "openaiDataChannelId" | "provider"
>;
export type NativeMediaVideoStats = {
  enabled?: boolean;
  sending?: boolean;
  bytesSent: number;
  framesEncoded: number;
  framesSent: number;
  packetsSent?: number;
  fps?: number | null;
  codec?: string | null;
  direction?: RTCRtpTransceiverDirection | null;
  currentDirection?: string | null;
};
export type NativeMediaStats = {
  startupMs?: Record<string, number>;
  connectionState: RTCPeerConnectionState;
  dataChannel: { negotiated: boolean; id: number | null; readyState: RTCDataChannelState };
  track: { enabled: boolean; muted: boolean; readyState: MediaStreamTrackState };
  transceiver: { direction: RTCRtpTransceiverDirection; currentDirection: string | null };
  packetsSent: number;
  packetsReceived: number;
  bytesSent: number;
  totalAudioEnergy: number;
  totalSamplesDuration: number;
  inputLevel: number;
  outputLevel: number;
  maxAmplitude: number;
  tlsVersion: string | null;
  offerSnap: boolean;
  answerSnap: boolean;
  localAudioDirection: string | null;
  remoteAudioDirection: string | null;
  video?: NativeMediaVideoStats;
};
type NativeState = "open" | "closed" | "failed";
export interface NativeOpenAiBridge {
  offer(
    options: CallId & {
      dcid?: 4;
      sendOnly: boolean;
      callId?: string;
      inputEnabled?: boolean;
      outputEnabled?: boolean;
      prewarm?: boolean;
      startMuted?: boolean;
      measurePlayback?: boolean;
      outputGain?: number;
      videoEnabled?: boolean;
    },
  ): Promise<{ sdp: string }>;
  answer(options: CallId & { sdp: string }): Promise<void>;
  send(options: CallId & { message: string }): Promise<void>;
  setAudio(
    options: CallId & { inputEnabled: boolean; outputEnabled: boolean; callId?: string },
  ): Promise<void>;
  activatePrewarmed?(
    options: CallId & { callId?: string; inputEnabled: boolean; outputEnabled: boolean },
  ): Promise<void>;
  setVideoEnabled?(options: CallId & { enabled: boolean }): Promise<void>;
  stats(options: CallId & { includeVideoStats?: boolean }): Promise<NativeMediaStats>;
  close(options: CallId & { callId?: string }): Promise<void>;
  addListener(
    event: "event",
    listener: (event: CallId & { message: string }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: "state",
    listener: (event: CallId & { state: NativeState }) => void,
  ): Promise<PluginListenerHandle>;
}
const bridge = registerPlugin<NativeOpenAiBridge>("NativeOpenAiMedia");

type WarmConnectionResult = {
  ticketId: string;
  answerSdp: string;
  expiresAtMs: number;
  surface?: CallConnectSurface;
  dcid?: number;
};

type ActivateConnectionResult =
  | {
      ok: true;
      providerSessionId: string;
      connectMode: "instant_connect";
      ticketAgeMs: number;
      refreshedCount: number;
    }
  | {
      ok: false;
      connectMode: "instant_connect_fallback";
      fallbackReason: string;
      ticketId?: string;
    };

export type AndroidPrewarmOptions = {
  sendOnly?: boolean;
  measurePlayback?: boolean;
  outputGain?: number;
  videoEnabled?: boolean;
  /** Apply the answer SDP muted during prewarm (default false so idle prewarm stays $0). */
  applyAnswerOnPrewarm?: boolean;
};

export type AndroidActivateOptions = {
  callId?: string;
  inputEnabled?: boolean;
  outputEnabled?: boolean;
  supportsAnalysisSwap?: boolean;
  tapAtMs?: number;
  expirySafetyMarginMs?: number;
  /** Adopts the live call's cancellation predicate before activation without binding UI callbacks. */
  current?: () => boolean;
  /**
   * When `true`, leaves audio muted and data-channel events buffered after `/activate` returns
   * `{ ok: true }` so the caller can bind `openAiMedia`, check cancellation, and rebind live UI
   * callbacks before calling `commitActivation()`.
   */
  deferCommit?: boolean;
};

export type AndroidCommitActivationOptions = {
  inputEnabled: boolean;
  outputEnabled?: boolean;
};

export type AndroidConnectTelemetryOptions = {
  tapAtMs?: number;
  connectMode?: CallConnectMode;
  fallbackReason?: string;
};

const DEFAULT_EXPIRY_SAFETY_MARGIN_MS = 30_000;
const DEFAULT_LATENCY_FLUSH_TIMEOUT_MS = 5_000;
// Latency telemetry must never contain arbitrary native errors, URLs or response bodies.
export function sanitizeInstantConnectFallbackReason(reason: unknown): string {
  const code =
    typeof reason === "object" && reason !== null && "code" in reason ? reason.code : reason;
  return typeof code === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(code)
    ? code
    : "instant_connect_failed";
}

/**
 * Detects Capacitor plugin proxy rejections when a native method is not implemented yet
 * (`registerPlugin` returns a JS Proxy where every property has `typeof === "function"`).
 */
export function isCapacitorUnimplementedError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return typeof error === "string" && /\bunimplemented\b|not implemented/i.test(error);
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && code.toUpperCase() === "UNIMPLEMENTED") {
    return true;
  }
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /\bunimplemented\b|not implemented/i.test(message);
}

/**
 * Safely wraps optional Capacitor Instant Connect & latency bridge methods so unimplemented
 * native methods cache `unsupported` cleanly on first `UNIMPLEMENTED` rejection without noise.
 */
export function createSafeNativeInstantConnectHooks(native: {
  warmOpenAiConnection?: (options: {
    sessionId: string;
    sdp: string;
    dcid?: 4;
    surface: CallConnectSurface;
    voiceCallId?: string;
    audioOnly?: boolean;
    videoEnabled?: boolean;
  }) => Promise<WarmConnectionResult>;
  activateOpenAiConnection?: (options: {
    sessionId: string;
    connectionEpoch: number;
    ticketId: string;
    providerSessionId: string;
    surface: CallConnectSurface;
    voiceCallId?: string;
    audioOnly?: boolean;
    videoEnabled?: boolean;
    supportsAnalysisSwap?: boolean;
  }) => Promise<ActivateConnectionResult>;
  revokeOpenAiConnection?: (options: { ticketId: string }) => Promise<unknown>;
  reportCallLatency?: (sample: CallConnectLatencySample) => Promise<unknown>;
}): {
  readonly instantConnectUnsupported: boolean;
  readonly latencyTelemetryUnsupported: boolean;
  warmConnection: NonNullable<Hooks["warmConnection"]>;
  activateConnection: NonNullable<Hooks["activateConnection"]>;
  revokeConnection: NonNullable<Hooks["revokeConnection"]>;
  reportLatency: NonNullable<Hooks["reportLatency"]>;
} {
  let instantConnectUnsupported = false;
  let latencyTelemetryUnsupported = false;

  return {
    get instantConnectUnsupported() {
      return instantConnectUnsupported;
    },
    get latencyTelemetryUnsupported() {
      return latencyTelemetryUnsupported;
    },
    async warmConnection(options) {
      if (instantConnectUnsupported || !native.warmOpenAiConnection) {
        throw Object.assign(new Error("Native Instant Connect is not supported"), {
          code: "UNIMPLEMENTED",
        });
      }
      try {
        return await native.warmOpenAiConnection(options);
      } catch (error) {
        if (isCapacitorUnimplementedError(error)) {
          instantConnectUnsupported = true;
        }
        throw error;
      }
    },
    async activateConnection(options) {
      if (instantConnectUnsupported || !native.activateOpenAiConnection) {
        return {
          ok: false,
          connectMode: "instant_connect_fallback",
          fallbackReason: "native_unimplemented",
          ticketId: options.ticketId,
        };
      }
      try {
        return await native.activateOpenAiConnection(options);
      } catch (error) {
        if (isCapacitorUnimplementedError(error)) {
          instantConnectUnsupported = true;
          return {
            ok: false,
            connectMode: "instant_connect_fallback",
            fallbackReason: "native_unimplemented",
            ticketId: options.ticketId,
          };
        }
        throw error;
      }
    },
    async revokeConnection(ticketId) {
      if (instantConnectUnsupported || !native.revokeOpenAiConnection) return;
      try {
        await native.revokeOpenAiConnection({ ticketId });
      } catch (error) {
        if (isCapacitorUnimplementedError(error)) {
          instantConnectUnsupported = true;
          return;
        }
        throw error;
      }
    },
    async reportLatency(sample) {
      if (latencyTelemetryUnsupported || !native.reportCallLatency) return;
      try {
        await native.reportCallLatency(sample);
      } catch (error) {
        if (isCapacitorUnimplementedError(error)) {
          latencyTelemetryUnsupported = true;
          return;
        }
        // Telemetry errors never disrupt active calls.
      }
    },
  };
}

type Hooks = {
  current(): boolean;
  controlSession(): Session | undefined;
  event(value: Record<string, unknown>): void;
  disconnected(): void;
  signal(options: {
    sessionId: string;
    connectionEpoch: number;
    sdp: string;
    dcid?: 4;
  }): Promise<{ answerSdp: string }>;
  stage?(stage: string, stats: NativeMediaStats): void;
  surface?: CallConnectSurface;
  warmConnection?(options: {
    sessionId: string;
    sdp: string;
    dcid?: 4;
    surface: CallConnectSurface;
    voiceCallId?: string;
    audioOnly?: boolean;
    videoEnabled?: boolean;
  }): Promise<WarmConnectionResult>;
  activateConnection?(options: {
    sessionId: string;
    connectionEpoch: number;
    ticketId: string;
    providerSessionId: string;
    surface: CallConnectSurface;
    voiceCallId?: string;
    audioOnly?: boolean;
    videoEnabled?: boolean;
    supportsAnalysisSwap?: boolean;
  }): Promise<ActivateConnectionResult>;
  revokeConnection?(ticketId: string): Promise<unknown>;
  reportLatency?(sample: CallConnectLatencySample): Promise<unknown> | void;
};

/** The POST uses the authorizing epoch. Its accepted answer follows the same logical call across a resume. */
export class AndroidOpenAiMedia {
  #open = false;
  #started = false;
  #negotiated = false;
  #closed = false;
  #inputEnabled = true;
  #outputEnabled = true;
  #closing?: Promise<void>;
  #lastAudiblePlayback = -Infinity;
  #lastPlaybackSample = -Infinity;
  #resolveReady!: () => void;
  #ready = new Promise<void>((resolve) => {
    this.#resolveReady = resolve;
  });
  #listeners: Promise<PluginListenerHandle>[];
  signalingStarted = false;
  #teardownEpoch: number;
  #activeCallId?: string;
  #providerSessionId?: string;
  #suppressDisconnect = false;
  #bufferingEvents = false;
  #bufferedEvents: Record<string, unknown>[] = [];
  #activatedTicketAgeMs?: number;
  #activationCommitted = false;
  #marks: CallConnectStageTimestamps = {};
  #warmState?: {
    ticketId: string;
    answerSdp: string;
    expiresAtMs: number;
    warmedAtMs: number;
    videoEnabled: boolean;
    answerApplied: boolean;
    consumed: boolean;
  };
  #pendingLatency?: {
    connectMode: CallConnectMode;
    fallbackReason?: string;
    ticketAgeMs?: number;
    reported: boolean;
    flushTimer?: ReturnType<typeof setTimeout>;
  };

  constructor(
    readonly id: string,
    private session: Session,
    private hooks: Hooks,
    private native = bridge,
    callId?: string,
  ) {
    this.#activeCallId = callId;
    this.#teardownEpoch = session.connectionEpoch;
    this.#listeners = [
      native.addListener("state", ({ id: peerId, state }) => {
        if (peerId !== this.id || !this.current()) return;
        this.#open = state === "open";
        if (state === "open" && this.#marks.channelOpenAtMs === undefined) {
          this.#marks.channelOpenAtMs = performance.now();
        }
        if (state === "closed" || state === "failed") {
          this.#closed = true;
          this.#resolveReady();
          if (!this.#suppressDisconnect) {
            this.hooks.disconnected();
          }
        }
      }),
      native.addListener("event", ({ id: peerId, message }) => {
        if (peerId !== this.id || !this.current()) return;
        let value: unknown;
        try {
          value = JSON.parse(message);
        } catch {
          return;
        }
        if (
          !value ||
          typeof value !== "object" ||
          !("type" in value) ||
          typeof value.type !== "string"
        )
          return;
        if (value.type === "session.started") {
          const started = extractInstantConnectStartedSession(value);
          if (started?.providerSessionId) {
            this.#providerSessionId = started.providerSessionId;
          }
          if (this.#marks.sessionStartedAtMs === undefined) {
            this.#marks.sessionStartedAtMs = performance.now();
          }
          this.#open = true;
          this.#started = true;
          this.#resolveReady();
        }
        if (this.#bufferingEvents) {
          this.#bufferedEvents.push(value as Record<string, unknown>);
          return;
        }
        this.hooks.event(value as Record<string, unknown>);
      }),
    ];
  }

  get callId(): string | undefined {
    return this.#activeCallId;
  }

  /** Rebinds live call callbacks when an idle prewarmed peer is adopted by an active voice call. */
  rebindActiveHooks(
    next: Pick<Hooks, "current" | "event" | "disconnected"> & { stage?: Hooks["stage"] },
  ) {
    this.hooks = {
      ...this.hooks,
      current: next.current,
      event: next.event,
      disconnected: next.disconnected,
      ...(next.stage !== undefined ? { stage: next.stage } : {}),
    };
  }

  private current() {
    return (
      !this.#closed &&
      this.hooks.current() &&
      (this.signalingStarted || this.hooks.controlSession() === this.session)
    );
  }

  private assertCurrent() {
    if (!this.current()) throw new Error("OpenAI voice startup was cancelled");
  }

  get sessionStarted() {
    return this.current() && this.#started;
  }

  get survivesControlDisconnect() {
    return this.signalingStarted && this.current();
  }

  get negotiated() {
    return this.#negotiated;
  }

  get warmed() {
    return this.#warmState !== undefined && !this.#warmState.consumed && !this.#closed;
  }

  get warmTicketId() {
    return this.#warmState?.ticketId;
  }

  get providerSessionId() {
    return this.#providerSessionId;
  }

  get stageTimestamps(): CallConnectStageTimestamps {
    return { ...this.#marks };
  }

  get signalingIdentity() {
    return { sessionId: this.session.sessionId, connectionEpoch: this.#teardownEpoch };
  }

  resumeControl(next: Session) {
    if (
      (this.signalingStarted || this.warmed) &&
      next.provider === this.session.provider &&
      next.sessionId === this.session.sessionId &&
      (next.connectionEpoch > this.#teardownEpoch ||
        (this.warmed && next.connectionEpoch === this.#teardownEpoch))
    ) {
      this.session = next;
      this.#teardownEpoch = next.connectionEpoch;
    }
  }

  async prewarm(options: AndroidPrewarmOptions = {}): Promise<{
    ticketId: string;
    expiresAtMs: number;
  }> {
    if (!this.hooks.warmConnection) {
      throw new Error("Instant Connect warmup hook is not configured");
    }
    this.#suppressDisconnect = true;
    this.#bufferingEvents = true;
    this.#bufferedEvents = [];
    this.#activationCommitted = false;
    this.#activatedTicketAgeMs = undefined;
    this.#inputEnabled = false;
    this.#outputEnabled = false;
    await Promise.all(this.#listeners);
    this.assertCurrent();
    const { sessionId, openaiDataChannelId } = this.session;
    const dcid = openaiDataChannelId === undefined ? {} : { dcid: openaiDataChannelId };
    const videoEnabled = options.videoEnabled === true;
    const sendOnly = options.sendOnly ?? true;
    const { sdp } = await this.native.offer({
      id: this.id,
      sendOnly,
      ...dcid,
      ...(this.#activeCallId && { callId: this.#activeCallId }),
      prewarm: true,
      startMuted: true,
      inputEnabled: false,
      outputEnabled: false,
      ...(options.measurePlayback && { measurePlayback: true }),
      ...(typeof options.outputGain === "number" &&
      Number.isFinite(options.outputGain) &&
      options.outputGain !== 1
        ? { outputGain: options.outputGain }
        : {}),
      ...(videoEnabled ? { videoEnabled: true } : {}),
    });
    this.#marks.offerReadyAtMs = performance.now();
    this.assertCurrent();

    const surface: CallConnectSurface = this.hooks.surface ?? "android";
    const warmed = await this.hooks.warmConnection({
      sessionId,
      sdp,
      ...dcid,
      surface,
      ...(this.#activeCallId ? { voiceCallId: this.#activeCallId } : {}),
      audioOnly: !videoEnabled,
      ...(videoEnabled ? { videoEnabled: true } : {}),
    });
    if (!this.current()) {
      void this.hooks.revokeConnection?.(warmed.ticketId)?.catch?.(() => {});
      throw new Error("OpenAI voice startup was cancelled");
    }
    let answerApplied = false;
    if (options.applyAnswerOnPrewarm) {
      await this.native.setAudio({
        id: this.id,
        inputEnabled: false,
        outputEnabled: false,
      });
      this.assertCurrent();
      await this.native.answer({ id: this.id, sdp: warmed.answerSdp });
      this.#marks.answerAppliedAtMs = performance.now();
      this.assertCurrent();
      answerApplied = true;
    }
    this.#warmState = {
      ticketId: warmed.ticketId,
      answerSdp: warmed.answerSdp,
      expiresAtMs: warmed.expiresAtMs,
      warmedAtMs: Date.now(),
      videoEnabled,
      answerApplied,
      consumed: false,
    };
    return {
      ticketId: warmed.ticketId,
      expiresAtMs: warmed.expiresAtMs,
    };
  }

  async activate(options: AndroidActivateOptions = {}): Promise<ActivateConnectionResult> {
    if (options.current) {
      this.hooks = { ...this.hooks, current: options.current };
    }
    const tapAtMs = options.tapAtMs ?? performance.now();
    this.#marks.tapAtMs = tapAtMs;
    const warm = this.#warmState;
    if (!warm || warm.consumed || !this.hooks.activateConnection) {
      return {
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: warm?.consumed ? "already_consumed" : "not_warmed",
      };
    }
    const safetyMarginMs = options.expirySafetyMarginMs ?? DEFAULT_EXPIRY_SAFETY_MARGIN_MS;
    if (Date.now() >= warm.expiresAtMs - safetyMarginMs) {
      warm.consumed = true;
      void this.hooks.revokeConnection?.(warm.ticketId)?.catch?.(() => {});
      return {
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: "expired",
        ticketId: warm.ticketId,
      };
    }

    this.assertCurrent();
    if (options.callId && !this.#activeCallId) {
      this.#activeCallId = options.callId;
    }
    // Keep mic & speaker muted and buffer data-channel events until /activate confirms ok: true.
    this.#bufferingEvents = true;
    this.#inputEnabled = false;
    this.#outputEnabled = false;

    const revokeBeforeActivate = async () => {
      if (warm.consumed) return;
      warm.consumed = true;
      await this.hooks.revokeConnection?.(warm.ticketId)?.catch?.(() => {});
    };

    if (!warm.answerApplied) {
      await this.native.answer({ id: this.id, sdp: warm.answerSdp });
      this.#marks.answerAppliedAtMs = performance.now();
      if (!this.hooks.current()) {
        this.#bufferedEvents = [];
        await revokeBeforeActivate();
        throw new Error("OpenAI voice startup was cancelled");
      }
      if (this.#closed) {
        this.#bufferedEvents = [];
        await revokeBeforeActivate();
        return {
          ok: false,
          connectMode: "instant_connect_fallback",
          fallbackReason: "peer_closed",
          ticketId: warm.ticketId,
        };
      }
      this.assertCurrent();
    }

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      this.#closed = true;
      this.#resolveReady();
    }, 15_000);
    try {
      await this.#ready;
      if (timedOut) {
        this.#bufferedEvents = [];
        await revokeBeforeActivate();
        return {
          ok: false,
          connectMode: "instant_connect_fallback",
          fallbackReason: "session_start_timeout",
          ticketId: warm.ticketId,
        };
      }
      if (!this.hooks.current()) {
        this.#bufferedEvents = [];
        await revokeBeforeActivate();
        throw new Error("OpenAI voice startup was cancelled");
      }
      if (this.#closed) {
        this.#bufferedEvents = [];
        await revokeBeforeActivate();
        return {
          ok: false,
          connectMode: "instant_connect_fallback",
          fallbackReason: "peer_closed",
          ticketId: warm.ticketId,
        };
      }
      this.assertCurrent();
    } finally {
      clearTimeout(timeout);
    }

    const providerSessionId = this.#providerSessionId;
    if (!providerSessionId) {
      this.#bufferedEvents = [];
      await revokeBeforeActivate();
      return {
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: "missing_provider_session_id",
        ticketId: warm.ticketId,
      };
    }

    warm.consumed = true;
    const surface: CallConnectSurface = this.hooks.surface ?? "android";
    // A lost POST response is indistinguishable from an attached provider leg.
    this.signalingStarted = true;
    const activated = await this.hooks.activateConnection({
      sessionId: this.session.sessionId,
      connectionEpoch: this.#teardownEpoch,
      ticketId: warm.ticketId,
      providerSessionId,
      surface,
      ...(this.#activeCallId ? { voiceCallId: this.#activeCallId } : {}),
      ...(warm.videoEnabled ? { audioOnly: false, videoEnabled: true } : {}),
      ...(options.supportsAnalysisSwap !== undefined
        ? { supportsAnalysisSwap: options.supportsAnalysisSwap }
        : {}),
    });
    // Both Capacitor bridges return untrusted JSON. Keep the teardown fence on ambiguity.
    if (
      typeof activated?.ok !== "boolean" ||
      (activated.ok && activated.providerSessionId !== providerSessionId)
    ) {
      throw new Error("Invalid OpenAI activation reply");
    }
    if (!activated.ok) {
      this.signalingStarted = false;
      this.#bufferedEvents = [];
      return activated;
    }

    this.#negotiated = true;
    this.#activatedTicketAgeMs = activated.ticketAgeMs;
    if (!options.deferCommit) {
      await this.commitActivation({
        inputEnabled: options.inputEnabled ?? true,
        outputEnabled: options.outputEnabled ?? true,
      });
    }
    return activated;
  }

  /**
   * Promotes native audio from muted prewarm mode, enables live disconnect handling, and replays
   * buffered data-channel events (including `session.started`) after `/activate` returned `ok: true`.
   */
  async commitActivation(options: AndroidCommitActivationOptions): Promise<void> {
    if (this.#activationCommitted) return;
    this.assertCurrent();
    this.#inputEnabled = options.inputEnabled;
    this.#outputEnabled = options.outputEnabled ?? true;

    let activatedNativePrewarm = false;
    if (this.native.activatePrewarmed) {
      try {
        await this.native.activatePrewarmed({
          id: this.id,
          ...(this.#activeCallId ? { callId: this.#activeCallId } : {}),
          inputEnabled: this.#inputEnabled,
          outputEnabled: this.#outputEnabled,
        });
        activatedNativePrewarm = true;
      } catch (error) {
        if (!isCapacitorUnimplementedError(error)) throw error;
      }
    }
    if (!activatedNativePrewarm) {
      await this.native.setAudio({
        id: this.id,
        ...(this.#activeCallId ? { callId: this.#activeCallId } : {}),
        inputEnabled: this.#inputEnabled,
        outputEnabled: this.#outputEnabled,
      });
    }
    this.assertCurrent();

    this.#activationCommitted = true;
    this.#suppressDisconnect = false;
    this.#bufferingEvents = false;
    this.#pendingLatency = {
      connectMode: "instant_connect",
      ...(this.#activatedTicketAgeMs !== undefined
        ? { ticketAgeMs: this.#activatedTicketAgeMs }
        : {}),
      reported: false,
    };
    this.#scheduleLatencyEmit();

    const queued = this.#bufferedEvents.splice(0);
    for (const buffered of queued) {
      if (!this.current()) break;
      this.hooks.event(buffered);
    }
  }

  async connect(
    sendOnly: boolean,
    inputEnabled = true,
    measurePlayback = false,
    outputGain?: number,
    videoEnabled = false,
    telemetry?: AndroidConnectTelemetryOptions,
  ) {
    this.#marks.tapAtMs = telemetry?.tapAtMs ?? performance.now();
    this.#inputEnabled = inputEnabled;
    this.#outputEnabled = true;
    await Promise.all(this.#listeners);
    this.assertCurrent();
    const { sessionId, connectionEpoch, openaiDataChannelId } = this.session;
    const dcid = openaiDataChannelId === undefined ? {} : { dcid: openaiDataChannelId };
    const { sdp } = await this.native.offer({
      id: this.id,
      sendOnly,
      ...dcid,
      ...(this.#activeCallId && { callId: this.#activeCallId }),
      ...(!inputEnabled && { inputEnabled }),
      ...(measurePlayback && { measurePlayback }),
      ...(typeof outputGain === "number" && Number.isFinite(outputGain) && outputGain !== 1
        ? { outputGain }
        : {}),
      ...(videoEnabled ? { videoEnabled: true } : {}),
    });
    this.#marks.offerReadyAtMs = performance.now();
    this.assertCurrent();
    if (this.hooks.stage) {
      this.hooks.stage("local-description", await this.stats());
      this.assertCurrent();
    }
    this.signalingStarted = true;
    const { answerSdp } = await this.hooks.signal({ sessionId, connectionEpoch, sdp, ...dcid });
    this.assertCurrent();
    await this.native.answer({ id: this.id, sdp: answerSdp });
    this.#marks.answerAppliedAtMs = performance.now();
    this.assertCurrent();
    if (this.hooks.stage) {
      this.hooks.stage("remote-description", await this.stats());
      this.assertCurrent();
    }
    this.#negotiated = true;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      this.#closed = true;
      this.#resolveReady();
    }, 15_000);
    try {
      await this.#ready;
      if (timedOut) throw new Error("OpenAI voice session start timed out");
      this.assertCurrent();
    } finally {
      clearTimeout(timeout);
    }
    this.#pendingLatency = {
      connectMode: telemetry?.connectMode ?? "direct",
      ...(telemetry?.fallbackReason
        ? { fallbackReason: sanitizeInstantConnectFallbackReason(telemetry.fallbackReason) }
        : {}),
      reported: false,
    };
    this.#scheduleLatencyEmit();
  }

  #scheduleLatencyEmit() {
    const pending = this.#pendingLatency;
    if (!pending || pending.reported || !this.hooks.reportLatency) return;
    if (this.#marks.firstAudioAtMs !== undefined) {
      this.#emitLatencySample();
      return;
    }
    if (pending.flushTimer === undefined) {
      pending.flushTimer = setTimeout(() => {
        pending.flushTimer = undefined;
        this.#emitLatencySample();
      }, DEFAULT_LATENCY_FLUSH_TIMEOUT_MS);
    }
  }

  #emitLatencySample() {
    const pending = this.#pendingLatency;
    if (!pending || pending.reported || !this.hooks.reportLatency) return;
    pending.reported = true;
    if (pending.flushTimer !== undefined) {
      clearTimeout(pending.flushTimer);
      pending.flushTimer = undefined;
    }
    const deltas = computeCallConnectLatencyDeltas(this.#marks);
    const sample: CallConnectLatencySample = {
      sampleId: crypto.randomUUID(),
      voiceSessionId: this.session.sessionId,
      ...(this.#activeCallId ? { callId: this.#activeCallId } : {}),
      surface: this.hooks.surface ?? "android",
      connectMode: pending.connectMode,
      recordedAt: new Date().toISOString(),
      ...(pending.fallbackReason
        ? { fallbackReason: sanitizeInstantConnectFallbackReason(pending.fallbackReason) }
        : {}),
      ...(pending.ticketAgeMs !== undefined ? { ticketAgeMs: pending.ticketAgeMs } : {}),
      stageTimestampsMs: { ...this.#marks },
      ...deltas,
    };
    try {
      void Promise.resolve(this.hooks.reportLatency(sample)).catch(() => {});
    } catch {
      // Telemetry never interrupts voice calls.
    }
  }

  async send(event: unknown) {
    if (!this.#open || !this.current()) return false;
    await this.#ready;
    if (!this.sessionStarted) return false;
    await this.native.send({ id: this.id, message: JSON.stringify(event) });
    return true;
  }

  setInputEnabled(inputEnabled: boolean) {
    this.#inputEnabled = inputEnabled;
    return this.native.setAudio({
      id: this.id,
      inputEnabled: this.#inputEnabled,
      outputEnabled: this.#outputEnabled,
    });
  }

  setOutputEnabled(outputEnabled: boolean) {
    this.#outputEnabled = outputEnabled;
    return this.native.setAudio({
      id: this.id,
      inputEnabled: this.#inputEnabled,
      outputEnabled: this.#outputEnabled,
    });
  }

  setVideoEnabled(enabled: boolean) {
    return this.native.setVideoEnabled?.({ id: this.id, enabled }) ?? Promise.resolve();
  }

  get playbackActive() {
    const now = performance.now();
    // A missing or stale sample cannot establish that playout has gone quiet.
    return (
      this.sessionStarted &&
      (now - this.#lastPlaybackSample >= 750 || now - this.#lastAudiblePlayback < 750)
    );
  }

  async stats(options?: { includeVideoStats?: boolean }) {
    try {
      const stats = await this.native.stats({
        id: this.id,
        ...(options?.includeVideoStats === false ? { includeVideoStats: false } : {}),
      });
      this.#lastPlaybackSample = performance.now();
      // Match the native playout probe's -48 dBFS threshold and bridge gaps between meter samples.
      if (stats.outputLevel > 0.004) {
        this.#lastAudiblePlayback = this.#lastPlaybackSample;
        if (this.#marks.firstAudioAtMs === undefined) {
          this.#marks.firstAudioAtMs = this.#lastPlaybackSample;
          if (this.#pendingLatency && !this.#pendingLatency.reported) {
            this.#emitLatencySample();
          }
        }
      }
      return stats;
    } catch (error) {
      this.#lastPlaybackSample = -Infinity;
      throw error;
    }
  }

  close() {
    this.#closed = true;
    this.#bufferingEvents = false;
    this.#bufferedEvents = [];
    this.#resolveReady();
    if (this.#pendingLatency?.flushTimer !== undefined) {
      clearTimeout(this.#pendingLatency.flushTimer);
      this.#pendingLatency.flushTimer = undefined;
    }
    if (this.#warmState && !this.#warmState.consumed) {
      const ticketId = this.#warmState.ticketId;
      this.#warmState.consumed = true;
      void this.hooks.revokeConnection?.(ticketId)?.catch?.(() => {});
    }
    return (this.#closing ??= (async () => {
      const results = await Promise.allSettled([
        this.native.close({
          id: this.id,
          ...(this.#activeCallId && { callId: this.#activeCallId }),
        }),
        ...this.#listeners.map(async (listener) => (await listener).remove()),
      ]);
      for (const result of results) if (result.status === "rejected") throw result.reason;
    })());
  }
}
