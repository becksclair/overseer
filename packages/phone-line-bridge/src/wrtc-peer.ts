import { createRequire } from "node:module";
import { dbToLinearGain } from "@overseer/protocol";
import type { WebRtcAudioPeer, WebRtcAudioPeerFactory } from "./bridge.ts";
import {
  int16ToPcm16LeBytes,
  Pcm16Resampler,
  PcmFrameChunker,
  pcm16LeBytesToInt16,
} from "./resampler.ts";

export const WRTC_AUDIO_SAMPLE_RATE = 48_000 as const;
export const WRTC_AUDIO_FRAME_MS = 10 as const;
export const WRTC_AUDIO_FRAME_SAMPLES = 480 as const;
export const WRTC_AUDIO_FRAME_BYTES = WRTC_AUDIO_FRAME_SAMPLES * 2;
export const DEFAULT_ICE_GATHERING_TIMEOUT_MS = 3_000 as const;

const SOFT_LIMIT_KNEE = 0.85;
const INT16_SCALE = 32_768;

export type WrtcAudioData = {
  samples: Int16Array;
  sampleRate: number;
  bitsPerSample?: number;
  channelCount?: number;
  numberOfFrames?: number;
};

export interface WrtcAudioSourceLike {
  createTrack(): WrtcMediaStreamTrackLike;
  onData(data: WrtcAudioData): void;
}

export interface WrtcAudioSinkLike {
  ondata: ((data: WrtcAudioData) => void) | null;
  stop(): void;
}

export interface WrtcMediaStreamTrackLike {
  kind?: string;
  stop(): void;
}

export interface WrtcDataChannelLike {
  close(): void;
}

export interface WrtcPeerConnectionLike {
  iceGatheringState: string;
  localDescription: { type?: string; sdp?: string } | null;
  onicecandidate: ((event: { candidate: unknown | null }) => void) | null;
  onicegatheringstatechange: (() => void) | null;
  ontrack: ((event: { track: WrtcMediaStreamTrackLike }) => void) | null;
  addTrack(track: WrtcMediaStreamTrackLike, stream?: unknown): unknown;
  createDataChannel(
    label: string,
    init?: { negotiated?: boolean; id?: number },
  ): WrtcDataChannelLike;
  createOffer(): Promise<{ type: string; sdp?: string }>;
  setLocalDescription(desc: { type: string; sdp?: string }): Promise<void>;
  setRemoteDescription(desc: { type: string; sdp: string }): Promise<void>;
  close(): void;
}

export interface WrtcModuleLike {
  RTCPeerConnection: new (config?: {
    iceServers?: Array<{ urls: string | string[] }>;
  }) => WrtcPeerConnectionLike;
  MediaStream: new (tracks?: WrtcMediaStreamTrackLike[]) => unknown;
  nonstandard: {
    RTCAudioSource: new () => WrtcAudioSourceLike;
    RTCAudioSink: new (track: WrtcMediaStreamTrackLike) => WrtcAudioSinkLike;
  };
}

export type WrtcAudioPeerFactoryOptions = {
  /** Injectable `@roamhq/wrtc`-compatible implementation (used in tests or custom runtimes). */
  wrtc?: WrtcModuleLike;
  iceServers?: Array<{ urls: string | string[] }>;
  iceGatheringTimeoutMs?: number;
  /** Default playback gain in dB when `createPeer` context does not specify `outputGainDb`. */
  outputGainDb?: number;
  /** DataChannel label advertised in the SDP offer (defaults to `"oai-events"`). */
  dataChannelLabel?: string;
};

/**
 * Downmixes interleaved multi-channel PCM16 samples to mono by averaging channels per frame.
 */
export function downmixToMonoInt16(samples: Int16Array, channelCount: number): Int16Array {
  if (!Number.isInteger(channelCount) || channelCount <= 1) return samples;
  const frameCount = Math.floor(samples.length / channelCount);
  const mono = new Int16Array(frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    let sum = 0;
    const base = frame * channelCount;
    for (let ch = 0; ch < channelCount; ch += 1) {
      sum += samples[base + ch] ?? 0;
    }
    const averaged = Math.round(sum / channelCount);
    mono[frame] = averaged > 32_767 ? 32_767 : averaged < -32_768 ? -32_768 : averaged;
  }
  return mono;
}

/**
 * Applies a dB output gain with a smooth tanh soft-limiter knee above 0.85 full-scale so louder
 * voice presets (e.g. Marta `+5.5 dB`) stay intelligible without harsh digital clipping.
 */
export function applySoftLimitedOutputGain(samples: Int16Array, gainDb: number): Int16Array {
  const linear = dbToLinearGain(gainDb);
  if (linear === 1) return samples;

  const out = new Int16Array(samples.length);
  const headroom = 1 - SOFT_LIMIT_KNEE;
  for (let i = 0; i < samples.length; i += 1) {
    const scaled = ((samples[i] ?? 0) / INT16_SCALE) * linear;
    const abs = Math.abs(scaled);
    let limited: number;
    if (abs <= SOFT_LIMIT_KNEE) {
      limited = scaled;
    } else {
      const excess = (abs - SOFT_LIMIT_KNEE) / headroom;
      limited = Math.sign(scaled) * (SOFT_LIMIT_KNEE + headroom * Math.tanh(excess));
    }
    const quantized = Math.round(limited * INT16_SCALE);
    out[i] = quantized > 32_767 ? 32_767 : quantized < -32_768 ? -32_768 : quantized;
  }
  return out;
}

let cachedDefaultWrtc: WrtcModuleLike | null = null;

function loadNativeWrtc(): WrtcModuleLike {
  if ("Bun" in globalThis) {
    throw new Error(
      "@roamhq/wrtc native audio sinks must run under Node (not Bun). Launch the standalone bridge via `bun run phone-line:bridge` (Node runtime) or pass a custom WebRtcAudioPeerFactory.",
    );
  }
  if (!cachedDefaultWrtc) {
    const req = createRequire(import.meta.url);
    cachedDefaultWrtc = req("@roamhq/wrtc") as WrtcModuleLike;
  }
  return cachedDefaultWrtc;
}

function waitForIceGatheringComplete(
  pc: WrtcPeerConnectionLike,
  timeoutMs: number,
  onAbortRegister?: (abort: () => void) => void,
): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pc.onicecandidate = null;
      pc.onicegatheringstatechange = null;
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    onAbortRegister?.(done);
    pc.onicecandidate = (event) => {
      if (!event.candidate) done();
    };
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === "complete") done();
    };
  });
}

/**
 * Production WebRTC audio peer adapter backed by `@roamhq/wrtc` (`libwebrtc` Opus 48 kHz).
 *
 * Bridges Vocalis mono 48 kHz PCM16 frames directly into an `RTCAudioSource` (10 ms / 480-sample
 * chunks) and forwards remote OpenAI Realtime audio from `RTCAudioSink` back to Vocalis with
 * optional per-voice soft-limited gain (`outputGainDb`).
 */
export function createWrtcAudioPeerFactory(
  options: WrtcAudioPeerFactoryOptions = {},
): WebRtcAudioPeerFactory {
  const iceGatheringTimeoutMs = options.iceGatheringTimeoutMs ?? DEFAULT_ICE_GATHERING_TIMEOUT_MS;
  const dataChannelLabel = options.dataChannelLabel ?? "oai-events";
  const defaultOutputGainDb = options.outputGainDb ?? 0;

  return {
    createPeer(context): WebRtcAudioPeer {
      const wrtc = options.wrtc ?? loadNativeWrtc();
      let gainDb = context.outputGainDb ?? defaultOutputGainDb;

      const pc = new wrtc.RTCPeerConnection(
        options.iceServers ? { iceServers: options.iceServers } : undefined,
      );
      const audioSource = new wrtc.nonstandard.RTCAudioSource();
      const localTrack = audioSource.createTrack();
      const localStream = new wrtc.MediaStream([localTrack]);
      pc.addTrack(localTrack, localStream);
      const dataChannel = pc.createDataChannel(dataChannelLabel);

      const listeners = new Set<(pcm16LeBytes: Uint8Array) => void>();
      const callerChunker = new PcmFrameChunker(WRTC_AUDIO_FRAME_BYTES);
      let remoteSink: WrtcAudioSinkLike | null = null;
      let remoteResampler: Pcm16Resampler | null = null;
      let remoteSampleRate: number = WRTC_AUDIO_SAMPLE_RATE;
      let abortIceWait: (() => void) | null = null;
      let closed = false;

      const detachRemoteSink = () => {
        if (!remoteSink) return;
        const sink = remoteSink;
        remoteSink = null;
        try {
          sink.ondata = null;
          sink.stop();
        } catch {
          // Ignore sink stop failures during teardown.
        }
      };

      pc.ontrack = (event) => {
        if (closed) return;
        if (event.track.kind && event.track.kind !== "audio") return;
        detachRemoteSink();
        const sink = new wrtc.nonstandard.RTCAudioSink(event.track);
        remoteSink = sink;
        sink.ondata = (data) => {
          if (closed || listeners.size === 0) return;
          const channels = data.channelCount ?? 1;
          const mono = downmixToMonoInt16(data.samples, channels);
          const rate = data.sampleRate || WRTC_AUDIO_SAMPLE_RATE;
          let at48k: Int16Array;
          if (rate === WRTC_AUDIO_SAMPLE_RATE) {
            at48k = mono;
          } else {
            if (!remoteResampler || remoteSampleRate !== rate) {
              remoteSampleRate = rate;
              remoteResampler = new Pcm16Resampler(rate, WRTC_AUDIO_SAMPLE_RATE);
            }
            at48k = remoteResampler.processSamples(mono);
          }
          if (at48k.length === 0) return;
          const gained = applySoftLimitedOutputGain(at48k, gainDb);
          const bytes = int16ToPcm16LeBytes(gained);
          for (const listener of listeners) {
            try {
              listener(bytes);
            } catch {
              // Isolate downstream listener errors so audio streaming continues cleanly.
            }
          }
        };
      };

      return {
        sampleRate: WRTC_AUDIO_SAMPLE_RATE,

        async createOffer(): Promise<string> {
          if (closed) throw new Error("Cannot create SDP offer on a closed WebRTC audio peer");
          const offer = await pc.createOffer();
          if (closed) throw new Error("WebRTC audio peer was closed during offer creation");
          await pc.setLocalDescription(offer);
          if (closed)
            throw new Error("WebRTC audio peer was closed while setting local description");
          await waitForIceGatheringComplete(pc, iceGatheringTimeoutMs, (abort) => {
            abortIceWait = abort;
          });
          abortIceWait = null;
          if (closed)
            throw new Error("WebRTC audio peer was closed while gathering ICE candidates");
          const sdp = pc.localDescription?.sdp ?? offer.sdp ?? "";
          if (!sdp.startsWith("v=0")) {
            throw new Error("WebRTC peer produced an invalid SDP offer");
          }
          return sdp;
        },

        setOutputGainDb(nextGainDb: number): void {
          if (Number.isFinite(nextGainDb)) {
            gainDb = nextGainDb;
          }
        },

        async applyAnswer(answerSdp: string): Promise<void> {
          if (closed) throw new Error("Cannot apply SDP answer on a closed WebRTC audio peer");
          await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
        },

        pushCallerAudio(pcm16LeBytes: Uint8Array): void {
          if (closed || pcm16LeBytes.byteLength === 0) return;
          const chunks = callerChunker.push(pcm16LeBytes);
          for (const chunk of chunks) {
            const samples = pcm16LeBytesToInt16(chunk);
            audioSource.onData({
              samples,
              sampleRate: WRTC_AUDIO_SAMPLE_RATE,
              bitsPerSample: 16,
              channelCount: 1,
              numberOfFrames: WRTC_AUDIO_FRAME_SAMPLES,
            });
          }
        },

        onModelAudio(listener: (pcm16LeBytes: Uint8Array) => void): () => void {
          if (closed) return () => {};
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },

        close(): void {
          if (closed) return;
          closed = true;
          abortIceWait?.();
          abortIceWait = null;
          listeners.clear();
          callerChunker.reset();
          remoteResampler = null;
          detachRemoteSink();
          try {
            pc.ontrack = null;
            pc.onicecandidate = null;
            pc.onicegatheringstatechange = null;
          } catch {
            // Ignore handler cleanup errors.
          }
          try {
            dataChannel.close();
          } catch {
            // Ignore DataChannel close errors.
          }
          try {
            localTrack.stop();
          } catch {
            // Ignore local track stop errors.
          }
          try {
            pc.close();
          } catch {
            // Ignore peer close errors.
          }
        },
      };
    },
  };
}
