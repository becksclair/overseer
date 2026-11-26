import { describe, expect, test } from "bun:test";
import { geminiEnabled } from "@overseer/protocol";
import { decodePcm16, pcm16Base64 } from "./gemini-media.ts";

describe.skipIf(!geminiEnabled(process.env))("Android Gemini PCM codec", () => {
  test("downsamples float audio to 16 kHz PCM and decodes little-endian PCM", () => {
    const source = new Float32Array(48_000);
    source.fill(0.5);
    const encoded = pcm16Base64(source, 48_000);
    const decoded = decodePcm16(encoded);
    expect(decoded.length).toBe(16_000);
    expect(decoded[0]).toBeCloseTo(0.5, 3);
  });

  test("clamps out-of-range input", () => {
    const decoded = decodePcm16(pcm16Base64(new Float32Array([-2, 2]), 16_000));
    expect(decoded[0]).toBe(-1);
    expect(decoded[1]).toBe(1);
  });
});
