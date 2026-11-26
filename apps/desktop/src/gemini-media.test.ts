import { describe, expect, test } from "bun:test";
import { geminiEnabled } from "@overseer/protocol";
import {
  GEMINI_CAPTURE_CHUNK_SAMPLES,
  GenerationInFlightGate,
  PcmPlaybackTimeline,
  StreamingPcm16Resampler,
  decodedBase64ByteLength,
  floatToPcm16,
  pcm16ToFloat,
} from "./gemini-media.ts";

describe.skipIf(!geminiEnabled(process.env))("desktop Gemini media", () => {
  test("encodes and decodes bounded little-endian PCM16", () => {
    const pcm = floatToPcm16(Float32Array.of(-1, -0.5, 0, 0.5, 1));
    expect([...pcm]).toEqual([-32768, -16384, 0, 16384, 32767]);
    const decoded = pcm16ToFloat(new Uint8Array(pcm.buffer));
    expect(decoded[0]).toBe(-1);
    expect(decoded[2]).toBe(0);
    expect(decoded[4]).toBe(1);
  });

  test("resamples 48 kHz input into deterministic 100 ms 16 kHz chunks", () => {
    const resampler = new StreamingPcm16Resampler(48_000);
    const input = Float32Array.from({ length: 4_803 }, (_, index) => Math.sin(index / 20));
    const chunks: Int16Array[] = [];
    const emit = (chunk: Int16Array) => chunks.push(chunk);
    resampler.push(input, emit);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.length).toBe(GEMINI_CAPTURE_CHUNK_SAMPLES);
  });

  test("fences stale capture completions without weakening the in-flight bound", () => {
    const gate = new GenerationInFlightGate(2);
    const first = gate.rotate();
    expect(gate.tryAcquire(first)).toBe(true);
    expect(gate.tryAcquire(first)).toBe(true);
    expect(gate.tryAcquire(first)).toBe(false);
    const second = gate.rotate();
    gate.release(first);
    expect(gate.tryAcquire(second)).toBe(true);
    expect(gate.tryAcquire(second)).toBe(true);
    expect(gate.tryAcquire(second)).toBe(false);
    gate.release(first);
    expect(gate.tryAcquire(first)).toBe(false);
  });

  test("schedules playback without overlap and can fence old audio", () => {
    const timeline = new PcmPlaybackTimeline();
    expect(timeline.reserve(1, 2_400, 24_000)).toEqual({ startAt: 1, endAt: 1.1 });
    const second = timeline.reserve(1.02, 2_400, 24_000);
    expect(second.startAt).toBe(1.1);
    expect(second.endAt).toBeCloseTo(1.2);
    timeline.reset(5);
    expect(timeline.reserve(4, 2_400, 24_000)).toEqual({ startAt: 5, endAt: 5.1 });
    expect(() => timeline.reserve(5, 48_001, 24_000)).toThrow("queue exceeded");
    expect(decodedBase64ByteLength("AQI=")).toBe(2);
    expect(() => decodedBase64ByteLength("not base64")).toThrow("canonical base64");
  });
});
