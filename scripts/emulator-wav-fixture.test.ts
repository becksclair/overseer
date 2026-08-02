import { describe, expect, test } from "bun:test";
import {
  canonicalizeEmulatorSpeechWav,
  emulatorSpeechDurationMs,
  silentEmulatorWav,
} from "./emulator-wav-fixture.ts";

function streamingWav(pcm: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(78 + pcm.byteLength);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1)
      bytes[offset + index] = value.charCodeAt(index);
  };
  text(0, "RIFF");
  view.setUint32(4, 0xffff_ffff, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 44_100, true);
  view.setUint32(28, 88_200, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "LIST");
  view.setUint32(40, 26, true);
  text(44, "INFO");
  text(70, "data");
  view.setUint32(74, 0xffff_ffff, true);
  bytes.set(pcm, 78);
  return bytes;
}

describe("emulator WAV fixtures", () => {
  test("creates the fixed canonical file QEMU parses at startup", () => {
    const wav = silentEmulatorWav(1);
    const view = new DataView(wav.buffer);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(wav.subarray(36, 40))).toBe("data");
    expect(view.getUint32(4, true)).toBe(wav.byteLength - 8);
    expect(view.getUint32(40, true)).toBe(88_200);
  });

  test("normalizes streaming TTS WAV chunks without changing QEMU's parsed layout", () => {
    const pcm = Uint8Array.from([1, 2, 3, 4, 5, 6]);
    const wav = canonicalizeEmulatorSpeechWav(streamingWav(pcm), 1);
    const view = new DataView(wav.buffer);
    expect(wav.byteLength).toBe(88_244);
    expect(view.getUint32(4, true)).toBe(88_236);
    expect(view.getUint32(40, true)).toBe(88_200);
    expect(wav.subarray(44, 50)).toEqual(pcm);
    expect(wav[50]).toBe(0);
    expect(emulatorSpeechDurationMs(streamingWav(new Uint8Array(88_200)))).toBe(1_000);
  });

  test("rejects audio with a format QEMU was not configured to consume", () => {
    const source = streamingWav(Uint8Array.from([1, 2]));
    new DataView(source.buffer).setUint32(24, 48_000, true);
    expect(() => canonicalizeEmulatorSpeechWav(source)).toThrow("PCM16 mono at 44.1 kHz");
  });
});
