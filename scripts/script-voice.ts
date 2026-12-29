/**
 * Reads scripted `--say` lines aloud where macOS `say` is missing. It is a fixed line in a fixed
 * voice, never the other side of a conversation: that is played by GPT-Live.
 *
 * Every clip is kept, so a repeated line costs nothing and sounds the same each time. English goes
 * to pocket-tts when its key is there. It speaks Spanish with an accent, so Spanish, and English
 * without that key, go to OpenAI.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CallLanguage } from "../packages/protocol/src/index.ts";
import { projectEnv } from "./project-env.ts";

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const ACCENT: Record<CallLanguage, string> = {
  en: "A natural, relaxed voice on a phone call with someone she knows.",
  "es-ES":
    "Castellano de España, con acento de Madrid. Tono natural y relajado, de charla por teléfono.",
  "it-IT": "Italiano madrelingua, tono naturale e rilassato, da chiacchierata al telefono.",
};

/** 24 kHz mono PCM16, and what OpenAI's audio tokens come to for a minute of it. */
const WAV_BYTES_PER_MINUTE = 24_000 * 2 * 60;
const OPENAI_MINUTE_USD = 0.015;

/** A WAV of the line. */
export async function readAloud(
  input: string,
  {
    locale,
    apiKey,
    env = { ...process.env, ...projectEnv() },
    cache = join(homedir(), ".cache", "overseer", "voice-clips"),
    fetch: request = fetch as Fetch,
    onPaid,
  }: {
    locale: CallLanguage;
    apiKey: string;
    env?: NodeJS.ProcessEnv;
    cache?: string;
    fetch?: Fetch;
    /** About what a new clip cost. */
    onPaid?: (usd: number) => void;
  },
): Promise<Uint8Array> {
  const pocket = locale === "en" && env.POCKET_TTS_API_KEY && env.TTS_VOICE_FEMALE;
  const service = pocket
    ? {
        url: `${env.POCKET_TTS_URL ?? "https://tts.heliasar.com"}/v1/audio/speech`,
        key: env.POCKET_TTS_API_KEY!,
        voice: { model: "pocket-tts", voice: pocket },
      }
    : {
        url: "https://api.openai.com/v1/audio/speech",
        key: apiKey,
        voice: { model: "gpt-4o-mini-tts", voice: "coral", instructions: ACCENT[locale] },
      };
  const body = JSON.stringify({ ...service.voice, input, response_format: "wav" });
  const path = join(cache, `${createHash("sha256").update(body).digest("hex")}.wav`);
  const kept = await readFile(path).catch(() => undefined);
  if (kept) return kept;

  const response = await request(service.url, {
    method: "POST",
    headers: { authorization: `Bearer ${service.key}`, "content-type": "application/json" },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok)
    throw new Error(`Reading a line aloud (${service.voice.model}): HTTP ${response.status}`);
  const wav = new Uint8Array(await response.arrayBuffer());
  if (!pocket) onPaid?.((wav.byteLength / WAV_BYTES_PER_MINUTE) * OPENAI_MINUTE_USD);

  // Runs in parallel can want the same clip, so none may read half of one.
  await mkdir(cache, { recursive: true });
  const temporary = `${path}.${crypto.randomUUID()}`;
  await writeFile(temporary, wav);
  await rename(temporary, path);
  return wav;
}
