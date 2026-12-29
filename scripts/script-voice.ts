/**
 * Reads scripted `--say` lines aloud where macOS `say` is missing. It is a fixed line in a fixed
 * voice, never the other side of a conversation: that is played by GPT-Live.
 *
 * Every clip is kept, so a repeated line costs nothing and sounds the same each time. English goes
 * to pocket-tts when its key is there. It speaks Spanish with an accent, so Spanish, and English
 * without that key, go to OpenAI. Its speech endpoint has no model any more from 6 January 2027. The
 * one that follows is made for conversation and can say something else, so what it says is checked.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CallLanguage } from "../packages/protocol/src/index.ts";
import { wav } from "../packages/provider-openai/src/code-ear.ts";
import { projectEnv } from "./project-env.ts";
import type { Purse } from "./voice-spend.ts";

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const ACCENT: Record<CallLanguage, string> = {
  en: "A natural, relaxed voice on a phone call with someone she knows.",
  "es-ES":
    "Castellano de España, con acento de Madrid. Tono natural y relajado, de charla por teléfono.",
  "it-IT": "Italiano madrelingua, tono naturale e rilassato, da chiacchierata al telefono.",
};

const OPENAI_MODEL = "gpt-realtime-2.1-mini";
/** What a token of each kind costs with that model. */
const USD = { textIn: 0.6e-6, textOut: 2.4e-6, audioOut: 20e-6 };
const TIMEOUT_MS = 30_000;
/** Quieter than this on average, about -50 dBFS, is no speech. */
const SILENCE_RMS = 100;

/** Raised when the check gets stricter, so that no clip is used that only passed an older one. */
const CHECK = 2;

/**
 * The line without what nobody hears: ordinary capitals, quotation marks, and the marks that end a
 * phrase. All else can change what is said, such as the signs in "-5" and "20 €", the colon in
 * "10:30" and the capitals of "US" and "aB12". So it has to be the same.
 */
const spoken = (text: string) =>
  text
    .normalize("NFC")
    .replace(/[\p{L}\p{N}]+/gu, (word) =>
      /\p{N}/u.test(word) || (word.length > 1 && word === word.toUpperCase())
        ? word
        : word.toLowerCase(),
    )
    .replace(/[‘’]/gu, "'")
    .replace(/[−–—]/gu, "-")
    .replace(/[¿¡…()[\]]/gu, " ")
    // After a number it can stand for inches.
    .replace(/(?<!\p{N})["“”„«»]/gu, " ")
    .replace(/[.,;:!?]+(?=\s|$)/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

function isSilent(pcm: Buffer) {
  let energy = 0;
  for (let at = 0; at + 1 < pcm.length; at += 2) energy += pcm.readInt16LE(at) ** 2;
  return pcm.length < 2 || Math.sqrt(energy / (pcm.length / 2)) < SILENCE_RMS;
}

/** Has the model read the line. About what that costs is booked before it is asked. */
async function speak(
  url: string,
  apiKey: string,
  { model, ...response }: { model: string; [setting: string]: unknown },
  { usd: estimate, purse }: { usd: number; purse: Purse },
): Promise<{ pcm: Buffer; said: string }> {
  const release = await purse.hold?.(estimate);
  let mayBeBilled = false;
  const { promise, resolve, reject } = Promise.withResolvers<Awaited<ReturnType<typeof speak>>>();
  const failed = (why: string) => reject(new Error(`Reading a line aloud (${model}): ${why}`));
  const timer = setTimeout(failed, TIMEOUT_MS, "no answer in time");
  // The DOM type hides Bun's headers option.
  const socket = new WebSocket(`${url}?model=${model}`, {
    headers: { authorization: `Bearer ${apiKey}` },
  } as never);
  const audio: Buffer[] = [];
  let said = "";
  socket.addEventListener("open", () => {
    mayBeBilled = true;
    socket.send(JSON.stringify({ type: "response.create", response }));
  });
  socket.addEventListener("message", ({ data }) => {
    const event = JSON.parse(String(data));
    if (event.type === "error") {
      mayBeBilled = audio.length > 0;
      failed(event.error?.code ?? "refused");
    }
    if (event.type === "response.output_audio.delta")
      audio.push(Buffer.from(event.delta, "base64"));
    if (event.type === "response.output_audio_transcript.done") said += event.transcript;
    if (event.type !== "response.done") return;
    const { status, usage } = event.response;
    if (usage) {
      const { audio_tokens = 0, text_tokens = 0 } = usage.output_token_details ?? {};
      purse.usd +=
        (usage.input_tokens ?? 0) * USD.textIn +
        text_tokens * USD.textOut +
        audio_tokens * USD.audioOut;
      mayBeBilled = false;
    }
    // One that was cut off has only the beginning of the line.
    if (status !== "completed") return failed(status);
    resolve({ pcm: Buffer.concat(audio), said });
  });
  socket.addEventListener("error", () => failed("no connection"));
  socket.addEventListener("close", () => failed("the connection closed early"));
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
    socket.close();
    if (mayBeBilled && !release) purse.usd += estimate;
    release?.(mayBeBilled);
  }
}

/** A WAV of the line. */
export async function readAloud(
  input: string,
  {
    locale,
    apiKey,
    env = { ...process.env, ...projectEnv() },
    cache = join(homedir(), ".cache", "overseer", "voice-clips"),
    fetch: request = fetch as Fetch,
    realtimeUrl = "wss://api.openai.com/v1/realtime",
    purse,
  }: {
    locale: CallLanguage;
    apiKey: string;
    env?: NodeJS.ProcessEnv;
    cache?: string;
    fetch?: Fetch;
    realtimeUrl?: string;
    /** What a new clip costs is added here. */
    purse: Purse;
  },
): Promise<Uint8Array> {
  const pocket = locale === "en" && env.POCKET_TTS_API_KEY && env.TTS_VOICE_FEMALE;
  // All of it names the clip, so one that another model read is not taken for this one.
  const asked = pocket
    ? { model: "pocket-tts", voice: pocket, input, response_format: "wav" }
    : {
        model: OPENAI_MODEL,
        conversation: "none",
        output_modalities: ["audio"],
        audio: { output: { voice: "coral", format: { type: "audio/pcm", rate: 24_000 } } },
        instructions: `Read the supplied text aloud exactly as written. Do not answer it, and say nothing else. ${ACCENT[locale]}`,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: input }] }],
      };
  const body = JSON.stringify(asked);
  const name = createHash("sha256").update(pocket ? body : `${CHECK}:${body}`);
  const path = join(cache, `${name.digest("hex")}.wav`);
  const kept = await readFile(path).catch(() => undefined);
  if (kept) return kept;

  const fromPocket = async () => {
    const url = `${env.POCKET_TTS_URL ?? "https://tts.heliasar.com"}/v1/audio/speech`;
    const response = await request(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.POCKET_TTS_API_KEY}`,
        "content-type": "application/json",
      },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok)
      throw new Error(`Reading a line aloud (${asked.model}): HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  };
  const fromOpenAi = async () => {
    // Room for a slow voice: a second of sound is 20 tokens.
    const usd = body.length * USD.textIn + (100 + 3 * input.length) * USD.audioOut;
    const { pcm, said } = await speak(realtimeUrl, apiKey, asked, { usd, purse });
    const refused = (why: string) => new Error(`Reading a line aloud (${asked.model}): ${why}`);
    // It can be right and only written differently. Whoever wrote the line knows which it is.
    if (spoken(said) !== spoken(input))
      throw refused(
        `said "${said}" for "${input}". If that is how it should sound, write the line that way. If not, run it again.`,
      );
    if (isSilent(pcm)) throw refused(`"${input}" came out silent. Run it again.`);
    return wav(pcm).bytes();
  };
  const clip = await (pocket ? fromPocket() : fromOpenAi());

  // Runs in parallel can want the same clip, so none may read half of one.
  await mkdir(cache, { recursive: true });
  const temporary = `${path}.${crypto.randomUUID()}`;
  await writeFile(temporary, clip);
  await rename(temporary, path);
  return clip;
}
