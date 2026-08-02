const SAMPLE_RATE = 44_100;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;

function writeText(bytes: Uint8Array, offset: number, value: string): void {
  for (let index = 0; index < value.length; index += 1)
    bytes[offset + index] = value.charCodeAt(index);
}

function readText(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

export function silentEmulatorWav(durationSeconds = 30): Uint8Array {
  const samples = SAMPLE_RATE * durationSeconds;
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  writeText(bytes, 0, "RIFF");
  view.setUint32(4, bytes.byteLength - 8, true);
  writeText(bytes, 8, "WAVE");
  writeText(bytes, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, CHANNELS, true);
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * CHANNELS * (BITS_PER_SAMPLE / 8), true);
  view.setUint16(32, CHANNELS * (BITS_PER_SAMPLE / 8), true);
  view.setUint16(34, BITS_PER_SAMPLE, true);
  writeText(bytes, 36, "data");
  view.setUint32(40, samples * 2, true);
  return bytes;
}

function emulatorSpeechPcm(source: Uint8Array): Uint8Array {
  if (
    source.byteLength < 44 ||
    readText(source, 0, 4) !== "RIFF" ||
    readText(source, 8, 4) !== "WAVE"
  )
    throw new Error("Emulator speech fixture is not a RIFF/WAVE file");
  const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  let formatMatches = false;
  let pcm: Uint8Array | undefined;
  for (let offset = 12; offset + 8 <= source.byteLength;) {
    const id = readText(source, offset, 4);
    const declaredSize = view.getUint32(offset + 4, true);
    const payloadOffset = offset + 8;
    const available = source.byteLength - payloadOffset;
    const payloadSize =
      declaredSize === 0xffff_ffff ? available : Math.min(declaredSize, available);
    if (id === "fmt ") {
      if (payloadSize < 16) throw new Error("Emulator speech fixture has a truncated format chunk");
      formatMatches =
        view.getUint16(payloadOffset, true) === 1 &&
        view.getUint16(payloadOffset + 2, true) === CHANNELS &&
        view.getUint32(payloadOffset + 4, true) === SAMPLE_RATE &&
        view.getUint16(payloadOffset + 14, true) === BITS_PER_SAMPLE;
    }
    if (id === "data") {
      pcm = source.subarray(payloadOffset, payloadOffset + payloadSize);
      break;
    }
    if (declaredSize === 0xffff_ffff) break;
    offset = payloadOffset + declaredSize + (declaredSize & 1);
  }
  if (!formatMatches) throw new Error("Emulator speech fixture must be PCM16 mono at 44.1 kHz");
  if (!pcm) throw new Error("Emulator speech fixture has no PCM data chunk");

  return pcm;
}

export function emulatorSpeechDurationMs(source: Uint8Array): number {
  return Math.ceil((emulatorSpeechPcm(source).byteLength / (SAMPLE_RATE * 2)) * 1_000);
}

export function canonicalizeEmulatorSpeechWav(
  source: Uint8Array,
  durationSeconds = 30,
): Uint8Array {
  const pcm = emulatorSpeechPcm(source);
  const normalized = silentEmulatorWav(durationSeconds);
  normalized.set(pcm.subarray(0, normalized.byteLength - 44), 44);
  return normalized;
}
