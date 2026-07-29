export const GEMINI_INPUT_SAMPLE_RATE = 16_000;
export const GEMINI_OUTPUT_SAMPLE_RATE = 24_000;
export const GEMINI_CAPTURE_CHUNK_SAMPLES = 1_600;
export const GEMINI_MAX_PLAYBACK_AHEAD_SECONDS = 2;
export const GEMINI_MAX_PLAYBACK_SOURCES = 32;

export class GenerationInFlightGate {
  readonly #limit: number;
  #generation = 0;
  #inFlight = 0;

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit < 1)
      throw new Error("In-flight limit must be a positive integer");
    this.#limit = limit;
  }

  rotate(): number {
    this.#generation += 1;
    this.#inFlight = 0;
    return this.#generation;
  }

  isCurrent(generation: number): boolean {
    return generation === this.#generation;
  }

  tryAcquire(generation: number): boolean {
    if (!this.isCurrent(generation) || this.#inFlight >= this.#limit) return false;
    this.#inFlight += 1;
    return true;
  }

  release(generation: number): void {
    if (this.isCurrent(generation) && this.#inFlight > 0) this.#inFlight -= 1;
  }
}

export function decodedBase64ByteLength(value: string): number {
  if (value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value))
    throw new Error("PCM audio data is not canonical base64");
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

export function floatToPcm16(samples: Float32Array): Int16Array {
  const output = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index] ?? 0));
    output[index] = sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
  }
  return output;
}

export function pcm16ToFloat(bytes: Uint8Array): Float32Array {
  if (bytes.byteLength % 2 !== 0) throw new Error("PCM16 byte length must be even");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const output = new Float32Array(bytes.byteLength / 2);
  for (let index = 0; index < output.length; index += 1) {
    const sample = view.getInt16(index * 2, true);
    output[index] = sample < 0 ? sample / 0x8000 : sample / 0x7fff;
  }
  return output;
}

export class StreamingPcm16Resampler {
  readonly #ratio: number;
  readonly #chunkSamples: number;
  #tail?: number;
  #position = 0;
  #output: Int16Array;
  #outputLength = 0;

  constructor(
    inputRate: number,
    outputRate = GEMINI_INPUT_SAMPLE_RATE,
    chunkSamples = GEMINI_CAPTURE_CHUNK_SAMPLES,
  ) {
    if (!(inputRate > 0) || !(outputRate > 0) || !(chunkSamples > 0))
      throw new Error("PCM resampler rates and chunk size must be positive");
    this.#ratio = inputRate / outputRate;
    this.#chunkSamples = chunkSamples;
    this.#output = new Int16Array(chunkSamples);
  }

  push(input: Float32Array, emit: (chunk: Int16Array) => void): void {
    if (input.length === 0) return;
    const hasTail = this.#tail !== undefined;
    const sourceLength = input.length + (hasTail ? 1 : 0);
    while (this.#position < sourceLength - 1) {
      const left = Math.floor(this.#position);
      const fraction = this.#position - left;
      const first =
        hasTail && left === 0 ? (this.#tail ?? 0) : (input[left - (hasTail ? 1 : 0)] ?? 0);
      const secondIndex = left + 1;
      const second =
        hasTail && secondIndex === 0
          ? (this.#tail ?? 0)
          : (input[secondIndex - (hasTail ? 1 : 0)] ?? 0);
      const sample = Math.max(-1, Math.min(1, first + (second - first) * fraction));
      this.#output[this.#outputLength] =
        sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
      this.#outputLength += 1;
      if (this.#outputLength === this.#chunkSamples) {
        emit(this.#output);
        this.#output = new Int16Array(this.#chunkSamples);
        this.#outputLength = 0;
      }
      this.#position += this.#ratio;
    }
    this.#position -= sourceLength - 1;
    this.#tail = input.at(-1);
  }
}

export class PcmPlaybackTimeline {
  #nextAt = 0;

  reserve(
    now: number,
    sampleCount: number,
    sampleRate: number,
    maxAheadSeconds = GEMINI_MAX_PLAYBACK_AHEAD_SECONDS,
  ): { startAt: number; endAt: number } {
    if (now < 0 || sampleCount <= 0 || sampleRate <= 0)
      throw new Error("PCM playback reservation is invalid");
    const startAt = Math.max(now, this.#nextAt);
    const endAt = startAt + sampleCount / sampleRate;
    if (endAt - now > maxAheadSeconds) throw new Error("Gemini playback queue exceeded its bound");
    this.#nextAt = endAt;
    return { startAt, endAt };
  }

  reset(now = 0): void {
    this.#nextAt = now;
  }
}
