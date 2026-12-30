import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import {
  computeCallConnectLatencyDeltas,
  type CallConnectLatencySample,
  type CallConnectStageTimestamps,
  type CallConnectSurface,
  type OwningClientSession,
} from "@overseer/protocol";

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
      measurePlayback?: boolean;
      outputGain?: number;
      videoEnabled?: boolean;
    },
  ): Promise<{ sdp: string }>;
  answer(options: CallId & { sdp: string }): Promise<void>;
  /** Rejects if the media that already ran has ended since. */
  adopt?(options: CallId): Promise<void>;
  send(options: CallId & { message: string }): Promise<void>;
  setAudio(options: CallId & { inputEnabled: boolean; outputEnabled: boolean }): Promise<void>;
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

const DEFAULT_LATENCY_FLUSH_TIMEOUT_MS = 5_000;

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
  #marks: CallConnectStageTimestamps = {};
  #latencyDue = false;
  #latencyTimer?: ReturnType<typeof setTimeout>;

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
          this.hooks.disconnected();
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
          if (this.#marks.sessionStartedAtMs === undefined) {
            this.#marks.sessionStartedAtMs = performance.now();
          }
          this.#open = true;
          this.#started = true;
          this.#resolveReady();
        }
        this.hooks.event(value as Record<string, unknown>);
      }),
    ];
  }

  get callId(): string | undefined {
    return this.#activeCallId;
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

  get signalingIdentity() {
    return { sessionId: this.session.sessionId, connectionEpoch: this.#teardownEpoch };
  }

  resumeControl(next: Session) {
    if (
      this.signalingStarted &&
      next.provider === this.session.provider &&
      next.sessionId === this.session.sessionId &&
      next.connectionEpoch > this.#teardownEpoch
    ) {
      this.session = next;
      this.#teardownEpoch = next.connectionEpoch;
    }
  }

  async connect(
    sendOnly: boolean,
    inputEnabled = true,
    measurePlayback = false,
    outputGain?: number,
    videoEnabled = false,
    tapAtMs = performance.now(),
  ) {
    this.#marks.tapAtMs = tapAtMs;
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
    this.#scheduleLatencyEmit();
  }

  /** Goes on with media that already runs, as if this object had started it. */
  async adopt(inputEnabled: boolean) {
    this.#inputEnabled = inputEnabled;
    // From here on this object is what ends the call.
    this.signalingStarted = true;
    await Promise.all(this.#listeners);
    await this.native.adopt?.({ id: this.id });
    this.assertCurrent();
    this.#open = this.#started = this.#negotiated = true;
    this.#resolveReady();
    this.hooks.event({ type: "session.started" });
  }

  #scheduleLatencyEmit() {
    if (!this.hooks.reportLatency) return;
    this.#latencyDue = true;
    if (this.#marks.firstAudioAtMs !== undefined) {
      this.#emitLatencySample();
      return;
    }
    this.#latencyTimer = setTimeout(
      () => this.#emitLatencySample(),
      DEFAULT_LATENCY_FLUSH_TIMEOUT_MS,
    );
  }

  #emitLatencySample() {
    if (!this.#latencyDue || !this.hooks.reportLatency) return;
    this.#latencyDue = false;
    clearTimeout(this.#latencyTimer);
    const sample: CallConnectLatencySample = {
      sampleId: crypto.randomUUID(),
      voiceSessionId: this.session.sessionId,
      ...(this.#activeCallId ? { callId: this.#activeCallId } : {}),
      surface: this.hooks.surface ?? "android",
      recordedAt: new Date().toISOString(),
      stageTimestampsMs: { ...this.#marks },
      ...computeCallConnectLatencyDeltas(this.#marks),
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
          this.#emitLatencySample();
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
    this.#resolveReady();
    this.#latencyDue = false;
    clearTimeout(this.#latencyTimer);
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

/** A recovery DELETE leaves a logical claim even if the next peer never reaches signaling. */
export function finalMobileHangup(
  media: Pick<AndroidOpenAiMedia, "signalingStarted" | "signalingIdentity" | "callId"> | undefined,
  retained: AndroidOpenAiMedia["signalingIdentity"] | undefined,
  callId: string | undefined,
  repair: { sessionId: string; callId: string } | undefined,
  control: AndroidOpenAiMedia["signalingIdentity"] | undefined,
) {
  const posted = media?.signalingStarted ? media.signalingIdentity : undefined;
  if (!repair && !posted && !retained) return;
  let target = posted ?? retained ?? media?.signalingIdentity;
  if (repair && control?.sessionId === repair.sessionId) target = control;
  else if (
    target &&
    retained?.sessionId === target.sessionId &&
    retained.connectionEpoch > target.connectionEpoch
  )
    target = retained;
  if (!target) return;
  return {
    sessionId: target.sessionId,
    connectionEpoch: target.connectionEpoch,
    voiceCallId: repair?.callId ?? media?.callId ?? callId,
  };
}
