/**
 * The voice of a simulated caller, for a live call with one GPT-Live session instead of two.
 *
 * `voice-rehearsal.ts` finds her words with a text model. This turns them into speech, sentence by
 * sentence, and keeps every clip, so a line that is replayed costs nothing and sounds the same each
 * time. English goes to pocket-tts when its key is there. It speaks Spanish with an accent, so
 * Spanish, and English without that key, go to OpenAI.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { VoiceLocale } from "../packages/protocol/src/index.ts";
import { projectEnv } from "./project-env.ts";

export type Clip = { wav: Uint8Array; ms: number };
/** A sentence and its speech, which is made when it is first asked for. */
export type Sentence = { text: string; clip: () => Promise<Clip> };
export type CallerVoice = {
  sentences(text: string): Sentence[];
  /** What the clips of this run cost. Those already kept cost nothing. */
  spent: { usd: number };
};
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const OPENAI_MODEL = "gpt-4o-mini-tts";
/** Estimate for a minute of speech. The endpoint reports no usage. */
const OPENAI_USD_PER_MINUTE = 0.015;

const ACCENT: Record<VoiceLocale, string> = {
  en: "A natural, relaxed voice on a phone call with someone she knows.",
  "es-ES":
    "Castellano de España, con acento de Madrid. Tono natural y relajado, de charla por teléfono.",
};

/** Speech is 16-bit PCM. A streamed file can state no length, so the bytes are what counts. */
export function clipMs(wav: Uint8Array): number {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let bytesPerSecond = 48_000;
  for (let at = 12; at + 8 <= wav.byteLength;) {
    const id = String.fromCharCode(...wav.subarray(at, at + 4));
    if (id === "fmt ") bytesPerSecond = view.getUint32(at + 16, true);
    if (id === "data") return ((wav.byteLength - at - 8) / bytesPerSecond) * 1_000;
    const size = view.getUint32(at + 4, true);
    at += 8 + size + (size % 2);
  }
  throw new Error("The speech service did not answer with a WAV file");
}

export const sentences = (text: string, locale: VoiceLocale) =>
  [...new Intl.Segmenter(locale, { granularity: "sentence" }).segment(text)]
    .map(({ segment }) => segment.trim())
    .filter(Boolean);

export function createCallerVoice({
  locale,
  masculine = false,
  apiKey,
  env = { ...process.env, ...projectEnv() },
  cache = join(homedir(), ".cache", "overseer", "voice-clips"),
  fetch: request = fetch as Fetch,
}: {
  locale: VoiceLocale;
  masculine?: boolean;
  apiKey: string;
  env?: NodeJS.ProcessEnv;
  cache?: string;
  fetch?: Fetch;
}): CallerVoice {
  const spent = { usd: 0 };
  const pocket =
    locale === "en" && env.POCKET_TTS_API_KEY
      ? (masculine ? env.TTS_VOICE_MALE : env.TTS_VOICE_FEMALE) || undefined
      : undefined;
  const service = pocket
    ? {
        url: `${env.POCKET_TTS_URL ?? "https://tts.heliasar.com"}/v1/audio/speech`,
        key: env.POCKET_TTS_API_KEY!,
        body: { model: "pocket-tts", voice: pocket },
        usdPerMinute: 0,
      }
    : {
        url: "https://api.openai.com/v1/audio/speech",
        key: apiKey,
        body: {
          model: OPENAI_MODEL,
          voice: masculine ? "ash" : "coral",
          instructions: ACCENT[locale],
        },
        usdPerMinute: OPENAI_USD_PER_MINUTE,
      };

  const clip = async (input: string): Promise<Clip> => {
    const body = JSON.stringify({ ...service.body, input, response_format: "wav" });
    const path = join(cache, `${createHash("sha256").update(body).digest("hex")}.wav`);
    const kept = await readFile(path).catch(() => undefined);
    if (kept) return { wav: kept, ms: clipMs(kept) };

    const response = await request(service.url, {
      method: "POST",
      headers: { authorization: `Bearer ${service.key}`, "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
      throw new Error(`The caller's voice (${service.body.model}): HTTP ${response.status}`);
    const wav = new Uint8Array(await response.arrayBuffer());
    const ms = clipMs(wav);
    spent.usd += (ms / 60_000) * service.usdPerMinute;

    // Calls run in parallel and can want the same clip, so none may read half of one.
    await mkdir(cache, { recursive: true });
    const temporary = `${path}.${crypto.randomUUID()}`;
    await writeFile(temporary, wav);
    await rename(temporary, path);
    return { wav, ms };
  };

  return {
    spent,
    sentences: (text) =>
      sentences(text, locale).map((sentence) => {
        let made: Promise<Clip> | undefined;
        return { text: sentence, clip: () => (made ??= clip(sentence)) };
      }),
  };
}
