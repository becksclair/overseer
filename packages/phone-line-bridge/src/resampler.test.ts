import { describe, expect, it } from "bun:test";
import {
  expectedFrameBytesForRate,
  int16ToPcm16LeBytes,
  Pcm16Resampler,
  PcmFrameChunker,
  pcm16LeBytesToInt16,
  VOCALIS_SILENCE_FRAME,
} from "./resampler.ts";
import { VOCALIS_FRAME_BYTES, VOCALIS_FRAME_SAMPLES, VOCALIS_SAMPLE_RATE } from "./protocol.ts";

const FRAME_MS = 20;
const SAMPLE_RATE_48K = 48_000;
const SAMPLE_RATE_24K = 24_000;

/**
 * `PcmFrameChunker`'s default parameter is narrowed to the literal type `1920` by
 * `VOCALIS_FRAME_BYTES`, so non-default frame sizes need the widened constructor signature.
 */
const AnyFrameChunker = PcmFrameChunker as unknown as new (frameBytes?: number) => PcmFrameChunker;

/** Continuous 440 Hz mono PCM16 LE sine generator so multi-frame tests keep phase continuity. */
function sineFrames(options: {
  sampleRate: number;
  amplitude: number;
  frequency?: number;
  frameMs?: number;
  frames?: number;
}): Uint8Array[] {
  const frequency = options.frequency ?? 440;
  const frameMs = options.frameMs ?? FRAME_MS;
  const frames = options.frames ?? 10;
  const samplesPerFrame = Math.round((options.sampleRate * frameMs) / 1000);
  const total = samplesPerFrame * frames;
  const all = new Int16Array(total);
  for (let i = 0; i < total; i += 1) {
    all[i] = Math.round(
      options.amplitude * Math.sin((2 * Math.PI * frequency * i) / options.sampleRate),
    );
  }
  const chunks: Uint8Array[] = [];
  for (let f = 0; f < frames; f += 1) {
    chunks.push(int16ToPcm16LeBytes(all.subarray(f * samplesPerFrame, (f + 1) * samplesPerFrame)));
  }
  return chunks;
}

function concatSamples(chunks: Int16Array[]): Int16Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Int16Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Single-bin DFT magnitude, used to prove which frequency dominates a decoded frame train. */
function magnitudeAt(samples: Int16Array, sampleRate: number, frequency: number): number {
  let real = 0;
  let imag = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const angle = (2 * Math.PI * frequency * i) / sampleRate;
    real += (samples[i] ?? 0) * Math.cos(angle);
    imag += (samples[i] ?? 0) * Math.sin(angle);
  }
  return Math.hypot(real, imag) / samples.length;
}

function peakAmplitude(samples: Int16Array): number {
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  return peak;
}

function maxStep(samples: Int16Array): number {
  let max = 0;
  for (let i = 1; i < samples.length; i += 1) {
    max = Math.max(max, Math.abs((samples[i] ?? 0) - (samples[i - 1] ?? 0)));
  }
  return max;
}

describe("pcm16LeBytesToInt16", () => {
  it("decodes little-endian signed 16-bit PCM", () => {
    const bytes = new Uint8Array([
      0x01,
      0x00, // 1
      0xff,
      0xff, // -1
      0x00,
      0x80, // -32768
      0xff,
      0x7f, // 32767
    ]);
    expect(Array.from(pcm16LeBytesToInt16(bytes))).toEqual([1, -1, -32768, 32767]);
  });

  it("decodes an empty buffer into an empty array", () => {
    expect(pcm16LeBytesToInt16(new Uint8Array(0)).length).toBe(0);
  });

  it("rejects odd byte lengths", () => {
    expect(() => pcm16LeBytesToInt16(new Uint8Array(3))).toThrow(
      "PCM16 LE buffer must have an even byte length (got 3)",
    );
  });

  it("honours a byte offset into a larger backing buffer", () => {
    const backing = new Uint8Array([0xaa, 0xbb, 0x2c, 0x01, 0xd4, 0xfe]);
    const view = backing.subarray(2);
    expect(Array.from(pcm16LeBytesToInt16(view))).toEqual([300, -300]);
  });
});

describe("int16ToPcm16LeBytes", () => {
  it("encodes little-endian signed 16-bit PCM", () => {
    const bytes = int16ToPcm16LeBytes(new Int16Array([1, -1, -32768, 32767]));
    expect(Array.from(bytes)).toEqual([0x01, 0x00, 0xff, 0xff, 0x00, 0x80, 0xff, 0x7f]);
  });

  it("encodes an empty array into an empty buffer", () => {
    expect(int16ToPcm16LeBytes(new Int16Array(0)).byteLength).toBe(0);
  });
});

describe("PCM16 LE round-trip", () => {
  it("round-trips every representable sample value exactly", () => {
    const samples = new Int16Array([0, 1, -1, 123, -123, 32767, -32768, 16_384, -16_384]);
    expect(Array.from(pcm16LeBytesToInt16(int16ToPcm16LeBytes(samples)))).toEqual(
      Array.from(samples),
    );
  });

  it("round-trips a full 20 ms 48 kHz frame", () => {
    const frame = new Uint8Array(VOCALIS_FRAME_BYTES);
    for (let i = 0; i < frame.byteLength; i += 1) frame[i] = i % 256;
    const decoded = pcm16LeBytesToInt16(frame);
    expect(decoded.length).toBe(VOCALIS_FRAME_SAMPLES);
    expect(int16ToPcm16LeBytes(decoded)).toEqual(frame);
  });
});

describe("Pcm16Resampler", () => {
  it("rejects invalid rates and tap counts", () => {
    expect(() => new Pcm16Resampler(0, 48_000)).toThrow(/Invalid input sample rate/);
    expect(() => new Pcm16Resampler(48_000, -1)).toThrow(/Invalid output sample rate/);
    expect(() => new Pcm16Resampler(48_000, 24_000, 1)).toThrow(/Invalid sinc halfTaps/);
    expect(() => new Pcm16Resampler(48_000, 24_000, 33)).toThrow(/Invalid sinc halfTaps/);
  });

  it("passes 48 kHz frames through byte-identically", () => {
    const resampler = new Pcm16Resampler(48_000, 48_000);
    const frames = sineFrames({ sampleRate: 48_000, amplitude: 12_000, frames: 4 });

    for (const frame of frames) {
      expect(frame.byteLength).toBe(1920);
      expect(resampler.processBytes(frame)).toEqual(frame);
    }
  });

  it("returns an empty buffer for empty input", () => {
    const passthrough = new Pcm16Resampler(48_000, 48_000);
    expect(passthrough.processBytes(new Uint8Array(0)).byteLength).toBe(0);

    const downsample = new Pcm16Resampler(48_000, 24_000);
    expect(downsample.processBytes(new Uint8Array(0)).byteLength).toBe(0);
    expect(downsample.processSamples(new Int16Array(0)).length).toBe(0);
  });

  it("rejects odd byte lengths when rates differ", () => {
    const resampler = new Pcm16Resampler(48_000, 24_000);
    expect(() => resampler.processBytes(new Uint8Array(3))).toThrow(
      "PCM16 LE buffer must have an even byte length (got 3)",
    );
  });

  it("rejects odd byte lengths even when rates match", () => {
    const resampler = new Pcm16Resampler(48_000, 48_000);
    expect(() => resampler.processBytes(new Uint8Array([1, 2, 3]))).toThrow(
      "PCM16 LE buffer must have an even byte length (got 3)",
    );
  });

  describe("48 kHz -> 24 kHz", () => {
    it("decimates a 440 Hz sine to exactly 480 samples per 20 ms frame", () => {
      const resampler = new Pcm16Resampler(48_000, 24_000);
      const frames = sineFrames({ sampleRate: 48_000, amplitude: 12_000, frames: 10 });
      const outputs: Int16Array[] = [];

      for (const frame of frames) {
        expect(frame.byteLength).toBe(1920);
        const converted = resampler.processBytes(frame);
        const samples = pcm16LeBytesToInt16(converted);
        expect(samples.length).toBe(480);
        expect(converted.byteLength).toBe(960);
        outputs.push(samples);
      }
    });

    it("preserves a continuous 440 Hz tone across frame boundaries", () => {
      const resampler = new Pcm16Resampler(48_000, 24_000);
      const amplitude = 12_000;
      const frames = sineFrames({ sampleRate: 48_000, amplitude, frames: 10 });
      const outputs = frames.map((frame) => pcm16LeBytesToInt16(resampler.processBytes(frame)));
      const samples = concatSamples(outputs);

      // Output is 24 kHz: 10 x 20 ms = 200 ms = 4800 samples.
      expect(samples.length).toBe(4800);

      // Dominant frequency stays 440 Hz, so no aliasing or rate drift crept in.
      expect(magnitudeAt(samples, SAMPLE_RATE_24K, 440)).toBeGreaterThan(
        magnitudeAt(samples, SAMPLE_RATE_24K, 220) * 5,
      );
      expect(magnitudeAt(samples, SAMPLE_RATE_24K, 440)).toBeGreaterThan(
        magnitudeAt(samples, SAMPLE_RATE_24K, 880) * 5,
      );
      expect(magnitudeAt(samples, SAMPLE_RATE_24K, 440)).toBeGreaterThan(
        magnitudeAt(samples, SAMPLE_RATE_24K, 300) * 5,
      );

      // Roughly the same number of cycles as a 200 ms 440 Hz tone.
      let zeroCrossings = 0;
      for (let i = 1; i < samples.length; i += 1) {
        if ((samples[i - 1] ?? 0) < 0 !== (samples[i] ?? 0) < 0) zeroCrossings += 1;
      }
      expect(zeroCrossings).toBeGreaterThan(150);
      expect(zeroCrossings).toBeLessThan(200);

      // Amplitude survives the low-pass, and nothing clips.
      const peak = peakAmplitude(samples);
      expect(peak).toBeGreaterThan(amplitude * 0.9);
      expect(peak).toBeLessThanOrEqual(amplitude + 64);
      expect(peak).toBeLessThan(32767);

      // Frame boundaries are seamless: no step exceeds the natural sample-to-sample slope.
      const naturalStep = ((2 * Math.PI * 440) / SAMPLE_RATE_24K) * amplitude;
      expect(maxStep(samples)).toBeLessThan(naturalStep * 1.5);
    });

    it("keeps frames contiguous through reset-free repeated processing", () => {
      const resampler = new Pcm16Resampler(48_000, 24_000);
      const tone = sineFrames({ sampleRate: 48_000, amplitude: 8_000, frames: 1 })[0]!;
      const first = pcm16LeBytesToInt16(resampler.processBytes(tone));
      const second = pcm16LeBytesToInt16(resampler.processBytes(tone));

      expect(first.length).toBe(480);
      expect(second.length).toBe(480);
      // Phase carries over, so the second frame is not a byte-for-byte clone of the first.
      expect(Array.from(second)).not.toEqual(Array.from(first));
    });

    it("restarts phase and history after reset()", () => {
      const fresh = new Pcm16Resampler(48_000, 24_000);
      const reused = new Pcm16Resampler(48_000, 24_000);
      const tone = sineFrames({ sampleRate: 48_000, amplitude: 5_000, frames: 1 })[0]!;

      const firstPass = reused.processBytes(tone);
      reused.reset();
      const afterReset = reused.processBytes(tone);

      expect(afterReset).toEqual(firstPass);
      expect(afterReset).toEqual(fresh.processBytes(tone));
    });
  });

  describe("24 kHz -> 48 kHz", () => {
    it("upsamples a 440 Hz sine to exactly 960 samples per 20 ms frame", () => {
      const resampler = new Pcm16Resampler(24_000, 48_000);
      const frames = sineFrames({ sampleRate: 24_000, amplitude: 12_000, frames: 10 });
      expect(frames[0]!.byteLength).toBe(960);

      for (const frame of frames) {
        const converted = resampler.processBytes(frame);
        expect(converted.byteLength).toBe(1920);
        expect(pcm16LeBytesToInt16(converted).length).toBe(960);
      }
    });

    it("preserves a continuous 440 Hz tone across frame boundaries", () => {
      const resampler = new Pcm16Resampler(24_000, 48_000);
      const amplitude = 12_000;
      const frames = sineFrames({ sampleRate: 24_000, amplitude, frames: 10 });
      const outputs = frames.map((frame) => pcm16LeBytesToInt16(resampler.processBytes(frame)));
      const samples = concatSamples(outputs);

      // Output is 48 kHz: 10 x 20 ms = 200 ms = 9600 samples.
      expect(samples.length).toBe(9600);

      expect(magnitudeAt(samples, SAMPLE_RATE_48K, 440)).toBeGreaterThan(
        magnitudeAt(samples, SAMPLE_RATE_48K, 220) * 5,
      );
      expect(magnitudeAt(samples, SAMPLE_RATE_48K, 440)).toBeGreaterThan(
        magnitudeAt(samples, SAMPLE_RATE_48K, 880) * 5,
      );

      let zeroCrossings = 0;
      for (let i = 1; i < samples.length; i += 1) {
        if ((samples[i - 1] ?? 0) < 0 !== (samples[i] ?? 0) < 0) zeroCrossings += 1;
      }
      expect(zeroCrossings).toBeGreaterThan(150);
      expect(zeroCrossings).toBeLessThan(200);

      const peak = peakAmplitude(samples);
      expect(peak).toBeGreaterThan(amplitude * 0.9);
      expect(peak).toBeLessThanOrEqual(amplitude + 64);
      expect(peak).toBeLessThan(32767);

      const naturalStep = ((2 * Math.PI * 440) / SAMPLE_RATE_48K) * amplitude;
      expect(maxStep(samples)).toBeLessThan(naturalStep * 1.5);
    });
  });

  describe("rate mismatches that Vocalis never negotiates", () => {
    it("resamples 48 kHz -> 16 kHz at the expected frame size", () => {
      const resampler = new Pcm16Resampler(48_000, 16_000);
      const frame = sineFrames({ sampleRate: 48_000, amplitude: 6_000, frames: 1 })[0]!;
      expect(pcm16LeBytesToInt16(resampler.processBytes(frame)).length).toBe(320);
    });

    it("resamples 8 kHz -> 48 kHz at the expected frame size", () => {
      const resampler = new Pcm16Resampler(8_000, 48_000);
      const frame = sineFrames({
        sampleRate: 8_000,
        amplitude: 6_000,
        frequency: 300,
        frames: 1,
      })[0]!;
      // 160 samples in at 6x expansion: 960 output samples (one sample of float drift allowed).
      const samples = pcm16LeBytesToInt16(resampler.processBytes(frame));
      expect(samples.length).toBeGreaterThanOrEqual(959);
      expect(samples.length).toBeLessThanOrEqual(961);
    });
  });
});

describe("PcmFrameChunker", () => {
  it("defaults to exact 20 ms 48 kHz frames", () => {
    const chunker = new PcmFrameChunker();
    expect(chunker.frameBytes).toBe(VOCALIS_FRAME_BYTES);
    expect(chunker.frameBytes).toBe(1920);
    expect(chunker.bufferedBytes).toBe(0);
  });

  it("rejects invalid frame sizes", () => {
    expect(() => new AnyFrameChunker(0)).toThrow(/Invalid PCM16 frame byte size/);
    expect(() => new AnyFrameChunker(-1920)).toThrow(/Invalid PCM16 frame byte size/);
    expect(() => new AnyFrameChunker(2.5)).toThrow(/Invalid PCM16 frame byte size/);
    expect(() => new AnyFrameChunker(1919)).toThrow(/Invalid PCM16 frame byte size/);
  });

  it("coalesces arbitrary chunk sizes into exact 1920-byte frames", () => {
    const chunker = new PcmFrameChunker();
    const source = new Uint8Array(1920 * 2);
    for (let i = 0; i < source.byteLength; i += 1) source[i] = i % 251;

    const frames: Uint8Array[] = [];
    frames.push(...chunker.push(source.subarray(0, 100)));
    expect(chunker.bufferedBytes).toBe(100);
    frames.push(...chunker.push(source.subarray(100, 800)));
    expect(chunker.bufferedBytes).toBe(800);
    frames.push(...chunker.push(source.subarray(800, 1920)));

    expect(frames.length).toBe(1);
    expect(frames[0]!.byteLength).toBe(1920);
    expect(frames[0]).toEqual(source.subarray(0, 1920));
    expect(chunker.bufferedBytes).toBe(0);

    frames.push(...chunker.push(source.subarray(1920)));
    expect(frames.length).toBe(2);
    expect(frames[1]).toEqual(source.subarray(1920));
  });

  it("splits an oversized chunk into multiple frames plus a remainder", () => {
    const chunker = new PcmFrameChunker();
    const chunk = new Uint8Array(1920 * 3 + 500);

    const frames = chunker.push(chunk);
    expect(frames.length).toBe(3);
    for (const frame of frames) expect(frame.byteLength).toBe(1920);
    expect(chunker.bufferedBytes).toBe(500);

    // Frames are copies, so later mutation of the source cannot corrupt queued audio.
    frames[0]!.fill(0xff);
    expect(chunker.push(new Uint8Array(1420)).length).toBe(1);
  });

  it("returns no frames for empty pushes", () => {
    const chunker = new PcmFrameChunker();
    expect(chunker.push(new Uint8Array(0))).toEqual([]);
    expect(chunker.bufferedBytes).toBe(0);
  });

  it("zero-pads trailing bytes on flush({ padSilence: true })", () => {
    const chunker = new PcmFrameChunker();
    const source = new Uint8Array(700).fill(9);
    expect(chunker.push(source)).toEqual([]);

    const padded = chunker.flush({ padSilence: true });
    expect(padded).not.toBeNull();
    expect(padded!.byteLength).toBe(1920);
    expect(Array.from(padded!.subarray(0, 700))).toEqual(Array.from(source));
    expect(Array.from(padded!.subarray(700))).toEqual(Array.from(new Uint8Array(1220)));
    expect(chunker.bufferedBytes).toBe(0);
    expect(chunker.flush({ padSilence: true })).toBeNull();
  });

  it("drops trailing bytes on flush({ padSilence: false })", () => {
    const chunker = new PcmFrameChunker();
    chunker.push(new Uint8Array(700));
    expect(chunker.bufferedBytes).toBe(700);

    expect(chunker.flush({ padSilence: false })).toBeNull();
    expect(chunker.bufferedBytes).toBe(0);
    expect(chunker.push(new Uint8Array(1920)).length).toBe(1);
  });

  it("drops trailing bytes on flush() with no options", () => {
    const chunker = new PcmFrameChunker();
    chunker.push(new Uint8Array(100));
    expect(chunker.flush()).toBeNull();
    expect(chunker.bufferedBytes).toBe(0);
  });

  it("returns null when flushing an empty buffer", () => {
    const chunker = new PcmFrameChunker();
    expect(chunker.flush({ padSilence: true })).toBeNull();
    expect(chunker.flush({ padSilence: false })).toBeNull();
  });

  it("clears the buffer on reset()", () => {
    const chunker = new PcmFrameChunker();
    chunker.push(new Uint8Array(1500));
    expect(chunker.bufferedBytes).toBe(1500);

    chunker.reset();
    expect(chunker.bufferedBytes).toBe(0);
    expect(chunker.flush({ padSilence: true })).toBeNull();

    const frames = chunker.push(new Uint8Array(1920));
    expect(frames.length).toBe(1);
  });

  it("supports custom even frame sizes", () => {
    const chunker = new AnyFrameChunker(960);
    expect(chunker.frameBytes).toBe(960);
    const frames = chunker.push(new Uint8Array(960 * 2));
    expect(frames.length).toBe(2);
    expect(frames.every((frame) => frame.byteLength === 960)).toBe(true);
  });
});

describe("expectedFrameBytesForRate", () => {
  it("matches the Vocalis 20 ms 48 kHz frame", () => {
    expect(expectedFrameBytesForRate(VOCALIS_SAMPLE_RATE)).toBe(VOCALIS_FRAME_BYTES);
    expect(expectedFrameBytesForRate(48_000, FRAME_MS, 1)).toBe(1920);
  });

  it("scales with rate, frame length, and channels", () => {
    expect(expectedFrameBytesForRate(24_000)).toBe(960);
    expect(expectedFrameBytesForRate(48_000, 10)).toBe(960);
    expect(expectedFrameBytesForRate(48_000, 20, 2)).toBe(3840);
  });
});

describe("VOCALIS_SILENCE_FRAME", () => {
  it("is a full 20 ms frame of digital silence", () => {
    expect(VOCALIS_SILENCE_FRAME.byteLength).toBe(1920);
    expect(VOCALIS_SILENCE_FRAME.every((byte) => byte === 0)).toBe(true);
  });
});
