import { randomUUID } from "node:crypto";

export interface LiveAudioControlFlags {
  serverMuteEnabled: boolean;
  reflectedAudioEnabled: boolean;
}

export function resolveLiveAudioControlFlags(
  env: Record<string, string | undefined> = process.env,
): LiveAudioControlFlags {
  return {
    serverMuteEnabled: env.OVERSEER_LIVE_SERVER_MUTE === "1",
    reflectedAudioEnabled: env.OVERSEER_LIVE_REFLECTED_AUDIO === "1",
  };
}

export interface LiveServerMuteControllerOptions {
  enabled: boolean;
  now?: () => number;
}

export interface LiveServerMutePending {
  eventId: string;
  targetMuted: boolean;
  sentAt: number;
}

export interface LiveServerMuteSnapshot {
  enabled: boolean;
  desiredMuted: boolean;
  confirmedMuted: boolean;
  pending: boolean;
}

export type LiveServerMuteRequestResult = LiveServerMutePending | false;

export interface LiveServerMuteEventResult {
  handled: boolean;
  rejected: boolean;
  needsResync: boolean;
  snapshot: LiveServerMuteSnapshot;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function ackEventIdentifier(event: Record<string, unknown>): string | undefined {
  if (typeof event.client_event_id === "string") return event.client_event_id;
  if (typeof event.event_id === "string") return event.event_id;
  return undefined;
}

function errorEventIdentifier(event: Record<string, unknown>): string | undefined {
  const error = event.error;
  if (isRecord(error) && typeof error.client_event_id === "string") {
    return error.client_event_id;
  }
  if (typeof event.client_event_id === "string") return event.client_event_id;
  if (isRecord(error) && typeof error.event_id === "string") {
    return error.event_id;
  }
  return undefined;
}

export class LiveServerMuteController {
  private readonly enabledValue: boolean;
  private readonly now: () => number;
  private desired = false;
  private confirmed = false;
  private pendingState: LiveServerMutePending | undefined;

  constructor(options: LiveServerMuteControllerOptions) {
    this.enabledValue = options.enabled;
    this.now = options.now ?? Date.now;
  }

  get enabled(): boolean {
    return this.enabledValue;
  }

  get desiredMuted(): boolean {
    return this.desired;
  }

  get confirmedMuted(): boolean {
    return this.confirmed;
  }

  get pending(): LiveServerMutePending | undefined {
    return this.pendingState;
  }

  requestMute(
    muted: boolean,
    send: (event: Record<string, unknown>) => boolean,
    options: { force?: boolean } = {},
  ): LiveServerMuteRequestResult {
    if (!this.enabledValue) return false;

    const force = options.force === true;
    if (!force) {
      if (this.pendingState) {
        if (this.pendingState.targetMuted === muted) {
          this.desired = muted;
          return false;
        }
        // Remember the latest intent while the in-flight command settles. The
        // acknowledgement will report needsResync so the caller can re-issue it.
        this.desired = muted;
        return false;
      }
      if (this.desired === muted && this.confirmed === muted) return false;
    }

    this.desired = muted;
    const eventId = `live_audio_${randomUUID()}`;
    const event = {
      type: muted ? "session.input_audio.mute" : "session.input_audio.unmute",
      event_id: eventId,
    };
    const sentAt = this.now();
    if (!send(event)) {
      if (this.pendingState?.eventId === eventId) this.pendingState = undefined;
      return false;
    }

    const pending = { eventId, targetMuted: muted, sentAt };
    this.pendingState = pending;
    return pending;
  }

  handleServerEvent(event: Record<string, unknown>): LiveServerMuteEventResult {
    if (!this.enabledValue) return this.ignoredResult();

    const type = event.type;
    if (type === "session.input_audio.muted" || type === "session.input_audio.unmuted") {
      const pending = this.pendingState;
      if (!pending) return this.ignoredResult();
      if (ackEventIdentifier(event) !== pending.eventId) return this.ignoredResult();

      this.confirmed = type === "session.input_audio.muted";
      this.pendingState = undefined;
      return {
        handled: true,
        rejected: false,
        needsResync: this.desired !== this.confirmed,
        snapshot: this.snapshot(),
      };
    }

    if (type === "error") {
      const pending = this.pendingState;
      if (!pending) return this.ignoredResult();
      if (errorEventIdentifier(event) !== pending.eventId) return this.ignoredResult();

      this.pendingState = undefined;
      this.desired = this.confirmed;
      return {
        handled: true,
        rejected: true,
        needsResync: false,
        snapshot: this.snapshot(),
      };
    }

    return this.ignoredResult();
  }

  onSidebandReconnected(
    send: (event: Record<string, unknown>) => boolean,
  ): LiveServerMuteRequestResult {
    if (!this.enabledValue) return false;

    this.pendingState = undefined;
    const shouldResync = this.desired || this.desired !== this.confirmed;
    if (!shouldResync) return false;
    return this.requestMute(this.desired, send, { force: true });
  }

  snapshot(): LiveServerMuteSnapshot {
    return {
      enabled: this.enabledValue,
      desiredMuted: this.desired,
      confirmedMuted: this.confirmed,
      pending: this.pendingState !== undefined,
    };
  }

  private ignoredResult(): LiveServerMuteEventResult {
    return {
      handled: false,
      rejected: false,
      needsResync: false,
      snapshot: this.snapshot(),
    };
  }
}

export const REFLECTED_AUDIO_SAMPLE_RATE_HZ = 24_000;
export const REFLECTED_AUDIO_CHANNELS = 1;
export const REFLECTED_AUDIO_BYTES_PER_MS = 48;
export const REFLECTED_AUDIO_CHUNK_MS = 200;
export const DEFAULT_REFLECTED_AUDIO_WINDOW_MS = 15_000;
export const REFLECTED_AUDIO_MAX_BYTES_PER_CHANNEL = 1_500_000;
const MAX_REFLECTED_SEEN_EVENT_IDS = 512;

export interface ReflectedAudioTapOptions {
  enabled: boolean;
  maxWindowMs?: number;
  maxBytesPerChannel?: number;
}

export interface ReflectedAudioStats {
  enabled: boolean;
  inputChunks: number;
  outputChunks: number;
  inputBytes: number;
  outputBytes: number;
  droppedChunks: number;
}

export interface InputPcmSnapshot {
  pcm: Uint8Array;
  sampleRateHz: typeof REFLECTED_AUDIO_SAMPLE_RATE_HZ;
  channels: typeof REFLECTED_AUDIO_CHANNELS;
  durationMs: number;
  truncated: boolean;
}

export interface OutputPcmSnapshot extends InputPcmSnapshot {
  startMs?: number;
  endMs?: number;
}

interface InputChunk {
  pcm: Uint8Array;
  muted: boolean;
}

interface OutputChunk {
  pcm: Uint8Array;
  startMs?: number;
  endMs?: number;
}

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodePcm16Base64(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (!BASE64_PATTERN.test(value)) return null;
  const decoded = Buffer.from(value, "base64");
  if (decoded.byteLength === 0 || decoded.byteLength % 2 !== 0) return null;
  return decoded;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function evenByteLimit(maxMs: number): number {
  if (!Number.isFinite(maxMs)) return 0;
  const bytes = Math.max(0, Math.floor(maxMs * REFLECTED_AUDIO_BYTES_PER_MS));
  return bytes - (bytes % 2);
}

function pcmDurationMs(byteLength: number): number {
  return byteLength / REFLECTED_AUDIO_BYTES_PER_MS;
}

function concatPcm(chunks: readonly { pcm: Uint8Array }[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.pcm.byteLength;
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk.pcm, offset);
    offset += chunk.pcm.byteLength;
  }
  return output;
}

function outputRangeAfterClip(
  chunks: readonly OutputChunk[],
  cutBytes: number,
): { startMs?: number; endMs?: number } {
  if (chunks.length === 0) return {};
  let remainingCut = cutBytes;
  let startMs: number | undefined;
  for (const chunk of chunks) {
    if (remainingCut < chunk.pcm.byteLength) {
      if (chunk.startMs !== undefined) {
        startMs = chunk.startMs + pcmDurationMs(remainingCut);
      }
      break;
    }
    remainingCut -= chunk.pcm.byteLength;
  }
  const last = chunks[chunks.length - 1];
  const endMs = last?.endMs;
  return {
    ...(startMs !== undefined ? { startMs } : {}),
    ...(endMs !== undefined ? { endMs } : {}),
  };
}

/** Chunk times may be rounded, so a gap this small is none. */
const CHUNK_ROUNDING_MS = 20;
/** Between words GPT-Live sends digital silence, or close to it. Speech is ten times as loud. */
const SILENT_RMS = 64;

function isSilent(pcm: Uint8Array): boolean {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let sum = 0;
  for (let at = 0; at < pcm.byteLength; at += 2) sum += view.getInt16(at, true) ** 2;
  return Math.sqrt(sum / (pcm.byteLength / 2)) < SILENT_RMS;
}

export class ReflectedAudioTap {
  private readonly enabledValue: boolean;
  private readonly maxBytesPerChannel: number;
  private input: InputChunk[] = [];
  private output: OutputChunk[] = [];
  private inputBytes = 0;
  private outputBytes = 0;
  private droppedChunks = 0;
  private inputEvicted = false;
  private outputEvicted = false;
  private readonly seenEventIds = new Set<string>();
  private lastOutputEndMs: number | undefined;

  constructor(options: ReflectedAudioTapOptions) {
    this.enabledValue = options.enabled;
    const windowMs =
      typeof options.maxWindowMs === "number" && Number.isFinite(options.maxWindowMs)
        ? options.maxWindowMs
        : DEFAULT_REFLECTED_AUDIO_WINDOW_MS;
    const windowBytes = Math.max(0, Math.floor(windowMs * REFLECTED_AUDIO_BYTES_PER_MS));
    const requested =
      typeof options.maxBytesPerChannel === "number" && Number.isFinite(options.maxBytesPerChannel)
        ? options.maxBytesPerChannel
        : REFLECTED_AUDIO_MAX_BYTES_PER_CHANNEL;
    this.maxBytesPerChannel = Math.max(
      0,
      Math.min(windowBytes, requested, REFLECTED_AUDIO_MAX_BYTES_PER_CHANNEL),
    );
  }

  get enabled(): boolean {
    return this.enabledValue;
  }

  observe(event: Record<string, unknown>, muted = false): boolean {
    if (!this.enabledValue) return false;

    const type = event.type;
    if (type !== "session.input_audio.append" && type !== "session.output_audio.delta") {
      return false;
    }

    const eventId =
      typeof event.event_id === "string" && event.event_id.length > 0 ? event.event_id : undefined;
    if (eventId && this.seenEventIds.has(eventId)) return false;

    if (type === "session.input_audio.append") {
      const pcm = decodePcm16Base64(event.audio);
      if (!pcm) {
        this.droppedChunks += 1;
        return false;
      }
      if (!this.pushInput(pcm, muted === true)) return false;
      if (eventId) this.rememberEventId(eventId);
      return true;
    }

    const pcm = decodePcm16Base64(event.delta);
    if (!pcm) {
      this.droppedChunks += 1;
      return false;
    }
    const startMs = finiteNumber(event.start_ms) ?? finiteNumber(event.startMs);
    const endMs = finiteNumber(event.end_ms) ?? finiteNumber(event.endMs);
    if (
      endMs !== undefined &&
      this.lastOutputEndMs !== undefined &&
      endMs <= this.lastOutputEndMs
    ) {
      return false;
    }
    if (!this.pushOutput(pcm, startMs, endMs)) return false;
    if (endMs !== undefined) this.lastOutputEndMs = endMs;
    if (eventId) this.rememberEventId(eventId);
    return true;
  }

  snapshotInputPcm(options: { maxMs?: number; excludeMuted?: boolean } = {}): InputPcmSnapshot {
    const selected = options.excludeMuted ? this.input.filter((chunk) => !chunk.muted) : this.input;
    const excluded = selected.length !== this.input.length;
    let pcm = concatPcm(selected);
    let clipped = false;
    const maxBytes =
      typeof options.maxMs === "number" && Number.isFinite(options.maxMs)
        ? evenByteLimit(options.maxMs)
        : undefined;
    if (maxBytes !== undefined && pcm.byteLength > maxBytes) {
      pcm = pcm.slice(pcm.byteLength - maxBytes);
      clipped = true;
    }
    return {
      pcm,
      sampleRateHz: REFLECTED_AUDIO_SAMPLE_RATE_HZ,
      channels: REFLECTED_AUDIO_CHANNELS,
      durationMs: pcmDurationMs(pcm.byteLength),
      truncated: clipped || excluded || this.inputEvicted,
    };
  }

  snapshotOutputPcm(options: { maxMs?: number } = {}): OutputPcmSnapshot {
    const selected = this.output;
    let pcm = concatPcm(selected);
    let clipped = false;
    let cutBytes = 0;
    const maxBytes =
      typeof options.maxMs === "number" && Number.isFinite(options.maxMs)
        ? evenByteLimit(options.maxMs)
        : undefined;
    if (maxBytes !== undefined && pcm.byteLength > maxBytes) {
      cutBytes = pcm.byteLength - maxBytes;
      pcm = pcm.slice(cutBytes);
      clipped = true;
    }
    const range = pcm.byteLength === 0 ? {} : outputRangeAfterClip(selected, cutBytes);
    return {
      pcm,
      sampleRateHz: REFLECTED_AUDIO_SAMPLE_RATE_HZ,
      channels: REFLECTED_AUDIO_CHANNELS,
      durationMs: pcmDurationMs(pcm.byteLength),
      ...range,
      truncated: clipped || this.outputEvicted,
    };
  }

  /** When the output ends, and how long it has been silent by then. */
  outputPause(): { endMs: number; silentMs: number } | undefined {
    const endMs = this.output.at(-1)?.endMs;
    if (endMs === undefined) return;
    const sound = this.output.findLast(({ pcm }) => !isSilent(pcm));
    return { endMs, silentMs: endMs - (sound?.endMs ?? this.output[0]!.startMs ?? endMs) };
  }

  /** The output from `fromMs` to its end, or nothing if any of it after `neededMs` is missing. */
  outputSince(fromMs: number, neededMs: number): Uint8Array | undefined {
    const chunks = this.output.filter((chunk) => chunk.endMs! > fromMs + CHUNK_ROUNDING_MS);
    let until = neededMs;
    for (const chunk of chunks) {
      if (chunk.endMs! <= neededMs) continue;
      if (chunk.startMs! > until + CHUNK_ROUNDING_MS) return;
      until = chunk.endMs!;
    }
    return until > neededMs ? concatPcm(chunks) : undefined;
  }

  stats(): ReflectedAudioStats {
    return {
      enabled: this.enabledValue,
      inputChunks: this.input.length,
      outputChunks: this.output.length,
      inputBytes: this.inputBytes,
      outputBytes: this.outputBytes,
      droppedChunks: this.droppedChunks,
    };
  }

  toJSON(): ReflectedAudioStats {
    return this.stats();
  }

  clear(): void {
    for (const chunk of this.input) chunk.pcm.fill(0);
    for (const chunk of this.output) chunk.pcm.fill(0);
    this.input = [];
    this.output = [];
    this.inputBytes = 0;
    this.outputBytes = 0;
    this.droppedChunks = 0;
    this.inputEvicted = false;
    this.outputEvicted = false;
    this.seenEventIds.clear();
    this.lastOutputEndMs = undefined;
  }

  private rememberEventId(eventId: string): void {
    this.seenEventIds.add(eventId);
    if (this.seenEventIds.size > MAX_REFLECTED_SEEN_EVENT_IDS) {
      const oldest = this.seenEventIds.values().next().value;
      if (oldest !== undefined) this.seenEventIds.delete(oldest);
    }
  }

  private pushInput(pcm: Uint8Array, muted: boolean): boolean {
    if (pcm.byteLength === 0 || pcm.byteLength > this.maxBytesPerChannel) {
      this.droppedChunks += 1;
      return false;
    }
    while (this.input.length > 0 && this.inputBytes + pcm.byteLength > this.maxBytesPerChannel) {
      const evicted = this.input.shift();
      if (evicted) {
        evicted.pcm.fill(0);
        this.inputBytes -= evicted.pcm.byteLength;
        this.droppedChunks += 1;
        this.inputEvicted = true;
      }
    }
    this.input.push({ pcm, muted });
    this.inputBytes += pcm.byteLength;
    return true;
  }

  private pushOutput(pcm: Uint8Array, startMs?: number, endMs?: number): boolean {
    if (pcm.byteLength === 0 || pcm.byteLength > this.maxBytesPerChannel) {
      this.droppedChunks += 1;
      return false;
    }
    while (this.output.length > 0 && this.outputBytes + pcm.byteLength > this.maxBytesPerChannel) {
      const evicted = this.output.shift();
      if (evicted) {
        evicted.pcm.fill(0);
        this.outputBytes -= evicted.pcm.byteLength;
        this.droppedChunks += 1;
        this.outputEvicted = true;
      }
    }
    this.output.push({ pcm, startMs, endMs });
    this.outputBytes += pcm.byteLength;
    return true;
  }
}
