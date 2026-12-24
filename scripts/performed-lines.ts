/**
 * Lines for the other side of a one-sided test, performed once by a GPT-Live voice and kept.
 *
 * Synthesized speech reads a number like a machine and sometimes loses a digit of it, which then
 * looks like the assistant's mistake. These are spoken as a person on the phone would, and a line
 * with a code in it is kept only once two recognisers have heard every digit.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { VoiceLocale } from "../packages/protocol/src/index.ts";
import {
  createTranscriber,
  misread,
  RECOGNISERS,
} from "../packages/provider-openai/src/code-ear.ts";
import type { UsageObserver } from "../packages/provider-openai/src/request-usage.ts";
import { LiveLine } from "./live-line.ts";
import { liveUsd, noteCall } from "./voice-spend.ts";

export type Cue = {
  text: string;
  /** A code dictated in it, as it is written. */
  code?: string;
};

const ACTOR: Record<VoiceLocale, { voice: string; brief: string; line: (text: string) => string }> =
  {
    en: {
      voice: "vesper",
      brief:
        "You are a voice actor recording the lines of someone who works the counter of a busy spare parts shop and is on the phone. You are given one line at a time. Say exactly those words once, as that person would to a customer: quick, relaxed, a little distracted. Say every digit that is written, in groups as written. Add nothing before or after it, and never comment on the work.",
      line: (text) => `Record this line now: ${text}`,
    },
    "es-ES": {
      voice: "voice_6b269624c38081919a0eb65b07c6e96a",
      brief:
        "Eres un actor de voz. Grabas las frases de alguien que atiende el mostrador de una tienda de recambios con mucho jaleo y está al teléfono. Te dan una frase cada vez. Di exactamente esas palabras, una sola vez, como se las diría a un cliente: con prisa, relajado, algo distraído, en español de España. Di todas las cifras escritas, en los grupos en que están escritas. No añadas nada antes ni después, ni comentes el trabajo.",
      line: (text) => `Graba ahora esta frase: ${text}`,
    },
  };

const TAKES = 4;
const LINES_PER_SESSION = 5;
const defaultCache = () => join(homedir(), ".cache", "overseer", "performed-lines");

/** The digits apart, so that a code of any length is taken for one. */
export const spelled = (code: string) => code.replace(/\d/gu, "$& ").trim();

const NUMBERS = new Set(
  "zero one two three four five six seven eight nine cero uno dos tres cuatro cinco seis siete ocho nueve".split(
    " ",
  ),
);

/** Without numbers and single letters, which a recogniser may write as figures. */
const wordsOf = (text: string) =>
  (text.toLowerCase().match(/\p{L}+/gu) ?? []).filter(
    (word) => word.length > 1 && !NUMBERS.has(word),
  );

/** Whether the line was said without words missing or added. Digits are checked on their own. */
export function sameWords(line: string, heard: string): boolean {
  const [wanted, came] = [wordsOf(line), wordsOf(heard)];
  const kept = wanted.filter((word) => came.includes(word)).length;
  return kept >= wanted.length * 0.75 && came.length <= wanted.length * 1.5 + 3;
}

/** 24 kHz mono PCM16 for each cue, performed now if it was not before. */
export async function performed(
  cues: readonly Cue[],
  {
    locale,
    apiKey,
    onUsage,
    cache = defaultCache(),
  }: { locale: VoiceLocale; apiKey: string; onUsage?: UsageObserver; cache?: string },
): Promise<Uint8Array[]> {
  const actor = ACTOR[locale];
  const pathOf = ({ text }: Cue) =>
    join(
      cache,
      `${createHash("sha256")
        .update(JSON.stringify([actor.voice, actor.brief, text]))
        .digest("hex")}.pcm`,
    );
  const read = (cue: Cue) => readFile(pathOf(cue)).catch(() => undefined);
  const kept = await Promise.all(cues.map(read));
  const missing = cues.filter((_, index) => !kept[index]);
  if (!missing.length) return kept as Buffer[];

  await mkdir(cache, { recursive: true });
  const transcribe = createTranscriber({ apiKey, onUsage, timeoutMs: 20_000 });
  const record = async (batch: readonly Cue[]) => {
    const note = noteCall({
      harness: "performed-lines",
      line: "live",
      usd: liveUsd(1, 20 + batch.length * 10),
    });
    const line = await LiveLine.open(
      { instructions: actor.brief, voice: actor.voice },
      apiKey,
    ).catch((error: unknown) => {
      note.settle({ usd: 0, seconds: 0 });
      throw error;
    });
    const take = async (cue: Cue) => {
      const from = line.clockMs;
      line.send({
        type: "session.instructions.append",
        event_id: crypto.randomUUID(),
        delegation_id: null,
        content: actor.line(cue.text),
      });
      if (!(await line.until(() => line.lastSpokeMs > from, 8_000))) return;
      await line.until(() => line.clockMs - line.lastSpokeMs > 1_100, 25_000);
      const pcm = trimmed(line.voice(from, line.lastSpokeMs + 80));
      const heard = await Promise.all(RECOGNISERS.map((model) => transcribe(model, pcm, locale)));
      const exact = heard.every((text) => !cue.code || !misread(spelled(cue.code), text).length);
      return exact && heard.some((text) => sameWords(cue.text, text)) ? pcm : undefined;
    };
    try {
      for (const cue of batch) {
        let pcm: Uint8Array | undefined;
        for (let tries = 0; !pcm && tries < TAKES; tries += 1) pcm = await take(cue);
        if (!pcm) throw new Error(`No good take in ${TAKES} of: ${cue.text}`);
        const temporary = `${pathOf(cue)}.${crypto.randomUUID()}`;
        await writeFile(temporary, pcm);
        await rename(temporary, pathOf(cue));
      }
    } finally {
      const seconds = line.clockMs / 1_000;
      line.close();
      note.settle({ usd: liveUsd(1, seconds), seconds });
    }
  };
  const batches = Array.from(
    { length: Math.ceil(missing.length / LINES_PER_SESSION) },
    (_, index) => missing.slice(index * LINES_PER_SESSION, (index + 1) * LINES_PER_SESSION),
  );
  // Every session ends before one that failed is reported, so that none is left open.
  const failed = (await Promise.allSettled(batches.map(record))).find(
    (result) => result.status === "rejected",
  );
  if (failed) throw failed.reason;
  return (await Promise.all(cues.map(read))) as Buffer[];
}

/** Without the silence before the first word. */
function trimmed(pcm: Buffer): Buffer {
  for (let at = 0; at < pcm.length; at += 2)
    if (Math.abs(pcm.readInt16LE(at)) > 400) return pcm.subarray(Math.max(0, at - 24 * 2 * 40));
  return pcm;
}
