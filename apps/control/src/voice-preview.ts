import { Mp3Encoder } from "@breezystack/lamejs";
import { personaCallLanguage, personaReadingStyle, type PersonaSnapshot } from "@overseer/personas";
import {
  dbToLinearGain,
  loudnessLevels,
  voicePreviewSchema,
  type CallLanguage,
  type VoicePreview,
  type VoicePreviewRequest,
} from "@overseer/protocol";

type Audio = Pick<VoicePreview, "audioBase64" | "seconds" | "levels">;
export type GenerateVoicePreview = (
  voice: string,
  language: CallLanguage,
  style: string,
) => Promise<Uint8Array>;

const RATE = 24_000;
const ENCODE_CHUNK = 10 * 1152;

export function amplified(bytes: Uint8Array, gainDb: number): Int16Array {
  const pcm = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = new Int16Array(bytes.length / 2);
  const gain = dbToLinearGain(gainDb);
  for (let i = 0; i < samples.length; i++) {
    const level = Math.round(pcm.readInt16LE(i * 2) * gain);
    samples[i] = Math.max(-32768, Math.min(32767, level));
  }
  return samples;
}

async function encode(bytes: Uint8Array, gainDb: number): Promise<Audio> {
  if (!bytes.length || bytes.length % 2 || bytes.length > 15 * RATE * 2)
    throw new Error("Invalid voice preview");
  const samples = amplified(bytes, gainDb);
  const levels = loudnessLevels(samples);
  if (!levels.some(Boolean)) throw new Error("Silent voice preview");
  const encoder = new Mp3Encoder(1, RATE, 96);
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < samples.length; i += ENCODE_CHUNK) {
    chunks.push(new Uint8Array(encoder.encodeBuffer(samples.subarray(i, i + ENCODE_CHUNK))));
    await Bun.sleep(0);
  }
  chunks.push(new Uint8Array(encoder.flush()));
  return {
    audioBase64: Buffer.concat(chunks).toString("base64"),
    seconds: samples.length / RATE,
    levels,
  };
}

export function createVoicePreviewer(generate: GenerateVoicePreview) {
  const samples = new Map<string, Promise<Audio>>();
  return (input: VoicePreviewRequest, persona: PersonaSnapshot) => {
    const option = persona.voiceOptions?.openai?.find((v) => v.id === input.voice);
    if (!option) return;

    const language = personaCallLanguage(persona);
    const style = personaReadingStyle(persona, input.voice);
    const gain = option.outputGainDb ?? 0;
    const key = JSON.stringify([input.provider, language, input.voice, gain, style]);
    let sample = samples.get(key);
    if (!sample) {
      sample = generate(input.voice, language, style).then((pcm) => encode(pcm, gain));
      samples.set(key, sample);
      sample.catch(() => samples.delete(key));
    }
    return sample.then((audio) => voicePreviewSchema.parse({ ...input, ...audio }));
  };
}
