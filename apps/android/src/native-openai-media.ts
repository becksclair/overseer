import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import type { OwningClientSession } from "@overseer/protocol";

type CallId = { id: string };
type Session = Pick<
  OwningClientSession,
  "sessionId" | "connectionEpoch" | "openaiDataChannelId" | "provider"
>;
export type NativeMediaVideoStats = {
  enabled: boolean;
  sending: boolean;
  bytesSent: number;
  framesEncoded: number;
  framesSent: number;
  packetsSent: number;
  direction?: RTCRtpTransceiverDirection;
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
      measurePlayback?: boolean;
      outputGain?: number;
      videoEnabled?: boolean;
    },
  ): Promise<{ sdp: string }>;
  answer(options: CallId & { sdp: string }): Promise<void>;
  send(options: CallId & { message: string }): Promise<void>;
  setAudio(options: CallId & { inputEnabled: boolean; outputEnabled: boolean }): Promise<void>;
  setVideoEnabled?(options: CallId & { enabled: boolean }): Promise<void>;
  stats(options: CallId): Promise<NativeMediaStats>;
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

  constructor(
    readonly id: string,
    private readonly session: Session,
    private hooks: Hooks,
    private native = bridge,
    readonly callId?: string,
  ) {
    this.#teardownEpoch = session.connectionEpoch;
    this.#listeners = [
      native.addListener("state", ({ id: peerId, state }) => {
        if (peerId !== this.id || !this.current()) return;
        this.#open = state === "open";
        if (state === "closed" || state === "failed") {
          this.#closed = true;
          this.#resolveReady();
          hooks.disconnected();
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
          this.#open = true;
          this.#started = true;
          this.#resolveReady();
        }
        hooks.event(value as Record<string, unknown>);
      }),
    ];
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
    )
      this.#teardownEpoch = next.connectionEpoch;
  }

  async connect(
    sendOnly: boolean,
    inputEnabled = true,
    measurePlayback = false,
    outputGain?: number,
    videoEnabled = false,
  ) {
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
      ...(this.callId && { callId: this.callId }),
      ...(!inputEnabled && { inputEnabled }),
      ...(measurePlayback && { measurePlayback }),
      ...(typeof outputGain === "number" && Number.isFinite(outputGain) && outputGain !== 1
        ? { outputGain }
        : {}),
      ...(videoEnabled ? { videoEnabled: true } : {}),
    });
    this.assertCurrent();
    if (this.hooks.stage) {
      this.hooks.stage("local-description", await this.stats());
      this.assertCurrent();
    }
    this.signalingStarted = true;
    const { answerSdp } = await this.hooks.signal({ sessionId, connectionEpoch, sdp, ...dcid });
    this.assertCurrent();
    await this.native.answer({ id: this.id, sdp: answerSdp });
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

  async stats() {
    try {
      const stats = await this.native.stats({ id: this.id });
      this.#lastPlaybackSample = performance.now();
      // Match the native playout probe's -48 dBFS threshold and bridge gaps between meter samples.
      if (stats.outputLevel > 0.004) this.#lastAudiblePlayback = this.#lastPlaybackSample;
      return stats;
    } catch (error) {
      this.#lastPlaybackSample = -Infinity;
      throw error;
    }
  }

  close() {
    this.#closed = true;
    this.#resolveReady();
    return (this.#closing ??= (async () => {
      const results = await Promise.allSettled([
        this.native.close({ id: this.id, ...(this.callId && { callId: this.callId }) }),
        ...this.#listeners.map(async (listener) => (await listener).remove()),
      ]);
      for (const result of results) if (result.status === "rejected") throw result.reason;
    })());
  }
}
