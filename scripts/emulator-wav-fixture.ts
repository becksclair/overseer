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

function emulatorSpeechPcm(source: Uint8Array): { pcm: Uint8Array; sampleRate: number } {
  if (
    source.byteLength < 44 ||
    readText(source, 0, 4) !== "RIFF" ||
    readText(source, 8, 4) !== "WAVE"
  )
    throw new Error("Emulator speech fixture is not a RIFF/WAVE file");
  const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  let format:
    | {
        audioFormat: number;
        channels: number;
        sampleRate: number;
        bitsPerSample: number;
        blockAlign: number;
        byteRate: number;
      }
    | undefined;
  let pcm: Uint8Array | undefined;
  for (let offset = 12; offset + 8 <= source.byteLength;) {
    const id = readText(source, offset, 4);
    const declaredSize = view.getUint32(offset + 4, true);
    const payloadOffset = offset + 8;
    const available = source.byteLength - payloadOffset;
    if (declaredSize !== 0xffff_ffff && declaredSize > available)
      throw new Error("Emulator speech fixture has a truncated RIFF chunk");
    const payloadSize = declaredSize === 0xffff_ffff ? available : declaredSize;
    if (id === "fmt ") {
      if (payloadSize < 16) throw new Error("Emulator speech fixture has a truncated format chunk");
      format = {
        audioFormat: view.getUint16(payloadOffset, true),
        channels: view.getUint16(payloadOffset + 2, true),
        sampleRate: view.getUint32(payloadOffset + 4, true),
        byteRate: view.getUint32(payloadOffset + 8, true),
        blockAlign: view.getUint16(payloadOffset + 12, true),
        bitsPerSample: view.getUint16(payloadOffset + 14, true),
      };
    }
    if (id === "data") {
      pcm = source.subarray(payloadOffset, payloadOffset + payloadSize);
      break;
    }
    if (declaredSize === 0xffff_ffff) break;
    offset = payloadOffset + declaredSize + (declaredSize & 1);
  }
  if (
    !format ||
    format.audioFormat !== 1 ||
    format.channels !== CHANNELS ||
    format.sampleRate <= 0 ||
    format.bitsPerSample !== BITS_PER_SAMPLE ||
    format.blockAlign !== CHANNELS * (BITS_PER_SAMPLE / 8) ||
    format.byteRate !== format.sampleRate * format.blockAlign
  )
    throw new Error("Emulator speech fixture must be positive-rate PCM16 mono");
  if (!pcm) throw new Error("Emulator speech fixture has no PCM data chunk");
  if (pcm.byteLength === 0) throw new Error("Emulator speech fixture has empty PCM data");
  if (pcm.byteLength % (BITS_PER_SAMPLE / 8) !== 0)
    throw new Error("Emulator speech fixture has an incomplete PCM16 sample");

  return { pcm, sampleRate: format.sampleRate };
}

export function emulatorSpeechDurationMs(source: Uint8Array): number {
  const { pcm, sampleRate } = emulatorSpeechPcm(source);
  return Math.ceil((pcm.byteLength / (sampleRate * 2)) * 1_000);
}

function resamplePcm16(pcm: Uint8Array, sourceRate: number): Uint8Array {
  if (sourceRate === SAMPLE_RATE) return pcm;
  const sourceSamples = pcm.byteLength / 2;
  const outputSamples = Math.round((sourceSamples * SAMPLE_RATE) / sourceRate);
  const sourceView = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const output = new Uint8Array(outputSamples * 2);
  const outputView = new DataView(output.buffer);
  for (let index = 0; index < outputSamples; index += 1) {
    const sourcePosition = (index * sourceRate) / SAMPLE_RATE;
    const left = Math.min(Math.floor(sourcePosition), sourceSamples - 1);
    const right = Math.min(left + 1, sourceSamples - 1);
    const fraction = sourcePosition - left;
    const sample =
      sourceView.getInt16(left * 2, true) * (1 - fraction) +
      sourceView.getInt16(right * 2, true) * fraction;
    outputView.setInt16(index * 2, Math.round(sample), true);
  }
  return output;
}

export function canonicalizeEmulatorSpeechWav(
  source: Uint8Array,
  durationSeconds = 30,
): Uint8Array {
  const { pcm, sampleRate } = emulatorSpeechPcm(source);
  const normalizedPcm = resamplePcm16(pcm, sampleRate);
  const normalized = silentEmulatorWav(durationSeconds);
  normalized.set(normalizedPcm.subarray(0, normalized.byteLength - 44), 44);
  return normalized;
}
