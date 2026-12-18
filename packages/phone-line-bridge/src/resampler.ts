import { VOCALIS_FRAME_BYTES, VOCALIS_FRAME_SAMPLES } from "./protocol.ts";

function clampInt16(sample: number): number {
  if (sample >= 32767) return 32767;
  if (sample <= -32768) return -32768;
  return Math.round(sample);
}

/**
 * Decodes little-endian signed 16-bit PCM bytes into an Int16Array.
 */
export function pcm16LeBytesToInt16(bytes: Uint8Array): Int16Array {
  if (bytes.byteLength % 2 !== 0) {
    throw new Error(`PCM16 LE buffer must have an even byte length (got ${bytes.byteLength})`);
  }
  const sampleCount = bytes.byteLength / 2;
  const out = new Int16Array(sampleCount);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = view.getInt16(i * 2, true);
  }
  return out;
}

/**
 * Encodes an Int16Array into little-endian PCM16 bytes.
 */
export function int16ToPcm16LeBytes(samples: Int16Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, samples[i] ?? 0, true);
  }
  return out;
}

/**
 * Stateful anti-aliased windowed-sinc mono PCM16 resampler.
 *
 * Keeps a small history ring across consecutive 20 ms chunks so Vocalis's 48 kHz mono frames can
 * be converted cleanly to/from 24 kHz (OpenAI Realtime) or 48 kHz (WebRTC Opus passthrough)
 * without boundary clicks or aliasing distortion.
 */
export class Pcm16Resampler {
  readonly inputRate: number;
  readonly outputRate: number;
  private readonly ratio: number;
  private readonly halfTaps: number;
  private readonly cutoff: number;
  private phase = 0;
  private history: Float64Array;

  constructor(inputRate: number, outputRate: number, halfTaps = 8) {
    if (!Number.isInteger(inputRate) || inputRate <= 0) {
      throw new Error(`Invalid input sample rate: ${inputRate}`);
    }
    if (!Number.isInteger(outputRate) || outputRate <= 0) {
      throw new Error(`Invalid output sample rate: ${outputRate}`);
    }
    if (!Number.isInteger(halfTaps) || halfTaps < 2 || halfTaps > 32) {
      throw new Error(`Invalid sinc halfTaps: ${halfTaps}`);
    }
    this.inputRate = inputRate;
    this.outputRate = outputRate;
    this.ratio = inputRate / outputRate;
    this.halfTaps = halfTaps;
    // Low-pass cutoff scaled when downsampling to prevent aliasing above output Nyquist.
    this.cutoff = outputRate < inputRate ? (outputRate / inputRate) * 0.95 : 0.95;
    this.history = new Float64Array(halfTaps * 2);
  }

  reset(): void {
    this.phase = 0;
    this.history.fill(0);
  }

  processSamples(input: Int16Array): Int16Array {
    if (input.length === 0) return new Int16Array(0);
    if (this.inputRate === this.outputRate) {
      return new Int16Array(input);
    }

    const histLen = this.history.length;
    const combined = new Float64Array(histLen + input.length);
    combined.set(this.history, 0);
    for (let i = 0; i < input.length; i += 1) {
      combined[histLen + i] = input[i] ?? 0;
    }

    const half = this.halfTaps;
    const startCenter = histLen - half;
    const endLimit = histLen + input.length - half;
    const maxOut = Math.ceil((input.length + 2) / this.ratio) + 2;
    const out = new Int16Array(maxOut);
    let outIdx = 0;

    let pos = startCenter + this.phase;
    while (pos < endLimit) {
      const center = Math.floor(pos);
      let acc = 0;
      let weightSum = 0;
      for (let tap = -half + 1; tap <= half; tap += 1) {
        const sampleIdx = center + tap;
        if (sampleIdx < 0 || sampleIdx >= combined.length) continue;
        const delta = pos - sampleIdx;
        const x = delta * this.cutoff;
        const sinc = Math.abs(x) < 1e-8 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
        // Hann window over [-half, +half].
        const windowArg = (delta / half) * Math.PI;
        const window = Math.abs(delta) >= half ? 0 : 0.5 * (1 + Math.cos(windowArg));
        const weight = sinc * window;
        acc += (combined[sampleIdx] ?? 0) * weight;
        weightSum += weight;
      }
      const value = weightSum > 1e-9 ? acc / weightSum : 0;
      out[outIdx] = clampInt16(value);
      outIdx += 1;
      pos += this.ratio;
    }

    this.phase = pos - endLimit;
    // Save the last histLen samples for continuous next-frame filtering.
    this.history.set(combined.subarray(combined.length - histLen));
    return out.subarray(0, outIdx);
  }

  processBytes(pcm16LeBytes: Uint8Array): Uint8Array {
    if (pcm16LeBytes.byteLength === 0) return new Uint8Array(0);
    if (this.inputRate === this.outputRate) {
      if (pcm16LeBytes.byteLength % 2 !== 0) {
        throw new Error(
          `PCM16 LE buffer must have an even byte length (got ${pcm16LeBytes.byteLength})`,
        );
      }
      return new Uint8Array(pcm16LeBytes);
    }
    const samples = pcm16LeBytesToInt16(pcm16LeBytes);
    return int16ToPcm16LeBytes(this.processSamples(samples));
  }
}

/**
 * Exact 20 ms frame chunker for Vocalis PCM16 LE playback (default 1920 bytes = 960 samples @ 48 kHz).
 */
export class PcmFrameChunker {
  readonly frameBytes: number;
  private pending = new Uint8Array(0);

  constructor(frameBytes: number = VOCALIS_FRAME_BYTES) {
    if (!Number.isInteger(frameBytes) || frameBytes <= 0 || frameBytes % 2 !== 0) {
      throw new Error(`Invalid PCM16 frame byte size: ${frameBytes}`);
    }
    this.frameBytes = frameBytes;
  }

  get bufferedBytes(): number {
    return this.pending.byteLength;
  }

  push(chunk: Uint8Array): Uint8Array[] {
    if (chunk.byteLength === 0) return [];
    const merged = new Uint8Array(this.pending.byteLength + chunk.byteLength);
    merged.set(this.pending, 0);
    merged.set(chunk, this.pending.byteLength);

    const frames: Uint8Array[] = [];
    let offset = 0;
    while (offset + this.frameBytes <= merged.byteLength) {
      frames.push(merged.slice(offset, offset + this.frameBytes));
      offset += this.frameBytes;
    }
    this.pending = merged.slice(offset);
    return frames;
  }

  flush(options: { padSilence?: boolean } = {}): Uint8Array | null {
    if (this.pending.byteLength === 0) return null;
    if (!options.padSilence) {
      this.pending = new Uint8Array(0);
      return null;
    }
    const padded = new Uint8Array(this.frameBytes);
    padded.set(this.pending, 0);
    this.pending = new Uint8Array(0);
    return padded;
  }

  reset(): void {
    this.pending = new Uint8Array(0);
  }
}

export function expectedFrameBytesForRate(sampleRate: number, frameMs = 20, channels = 1): number {
  const samples = Math.round((sampleRate * frameMs) / 1000);
  return samples * channels * 2;
}

export const VOCALIS_SILENCE_FRAME = new Uint8Array(VOCALIS_FRAME_SAMPLES * 2);
