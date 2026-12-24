/**
 * GPT-Live can drop, blur or double a digit it says aloud while its own transcript still shows the
 * right one, so neither it nor the transcript notices. This listens to what it really said.
 *
 * Only runs of characters said one at a time are compared: a reference, a booking code, a phone
 * number. Prices, dates and times are said as whole numbers and are never touched.
 */
import type { VoiceLocale } from "@overseer/protocol";

const words = (text: string) => text.split(" ");
const numbered = (text: string, from = 0): [string, string][] =>
  words(text).map((word, index) => [word, String(index + from)]);

const DIGIT = new Map([
  ...numbered("zero one two three four five six seven eight nine"),
  ...numbered("cero uno dos tres cuatro cinco seis siete ocho nueve"),
  ["oh", "0"],
]);
const TWO_DIGITS = new Map([
  ...numbered(
    "ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen",
    10,
  ),
  ...numbered(
    "diez once doce trece catorce quince dieciseis diecisiete dieciocho diecinueve veinte veintiuno veintidos veintitres veinticuatro veinticinco veintiseis veintisiete veintiocho veintinueve",
    10,
  ),
]);
const TENS = new Map([
  ...numbered("twenty thirty forty fifty sixty seventy eighty ninety", 2),
  ...numbered("treinta cuarenta cincuenta sesenta setenta ochenta noventa", 3),
]);
const REPEAT = new Map([
  ["double", 2],
  ["doble", 2],
  ["triple", 3],
]);
const LETTER: Record<VoiceLocale, Map<string, string>> = {
  en: new Map(
    Object.entries({
      ay: "A", bee: "B", be: "B", see: "C", sea: "C", dee: "D", ee: "E", eff: "F", gee: "G",
      aitch: "H", jay: "J", kay: "K", el: "L", ell: "L", em: "M", en: "N", pee: "P", cue: "Q",
      queue: "Q", are: "R", ar: "R", ess: "S", tee: "T", tea: "T", you: "U", vee: "V", ex: "X",
      why: "Y", zee: "Z", zed: "Z",
    }),
  ), // prettier-ignore
  "es-ES": new Map(
    Object.entries({
      be: "B", ce: "C", de: "D", efe: "F", ge: "G", hache: "H", jota: "J", ka: "K", ca: "K",
      ele: "L", eme: "M", ene: "N", pe: "P", cu: "Q", erre: "R", ere: "R", ese: "S", te: "T",
      uve: "V", equis: "X", zeta: "Z", ceta: "Z",
    }),
  ), // prettier-ignore
};

/** Shorter runs are counting, a house number or a time. */
const MIN_RUN = 4;
const MIN_DIGITS = 3;

const tokens = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    // The end of "it's" is not the letter S.
    .replace(/['’]\p{L}+/gu, " ")
    .match(/\d+|\p{L}+/gu) ?? [];

/** The character a word stands for when a code is spelled out. O and 0 sound alike. */
function character(token: string, locale: VoiceLocale): string | undefined {
  const word = token.toLowerCase();
  const said = /^\d$/u.test(word) ? word : (DIGIT.get(word) ?? LETTER[locale].get(word));
  if (said) return said;
  if (word.length === 1) return word === "o" ? "0" : word.toUpperCase();
  // "RES" and "KD" are written in capitals. An ordinary word is not.
  if (/^\p{Lu}{2,4}$/u.test(token)) return token.replaceAll("O", "0");
}

/** The codes and numbers in `text` that were said one character at a time. */
export function spelledOut(text: string, locale: VoiceLocale): string[] {
  const runs: string[] = [];
  let run = "";
  const all = tokens(text);
  const end = () => {
    if (run.length >= MIN_RUN && run.replaceAll(/\D/gu, "").length >= MIN_DIGITS) runs.push(run);
    run = "";
  };
  for (let index = 0; index < all.length; index += 1) {
    const token = all[index]!;
    const times = REPEAT.get(token.toLowerCase());
    const repeated = times && all[index + 1] && character(all[index + 1]!, locale);
    const said = repeated ? repeated.repeat(times) : character(token, locale);
    if (repeated) index += 1;
    if (said) run += said;
    else if (/^\d{5,}$/u.test(token)) run += token;
    else end();
  }
  end();
  return runs;
}

/** Everything in `text` as characters, however the listener chose to write it: 612, six one two. */
function characters(text: string, locale: VoiceLocale): string {
  let out = "";
  const all = tokens(text);
  for (let index = 0; index < all.length; index += 1) {
    const token = all[index]!;
    const word = token.toLowerCase();
    const next = all[index + 1];
    const times = REPEAT.get(word);
    if (times && next && character(next, locale)) {
      out += character(next, locale)!.repeat(times);
      index += 1;
    } else if (/^\d+$/u.test(token)) out += token;
    else if (TWO_DIGITS.has(word)) out += TWO_DIGITS.get(word);
    else if (TENS.has(word)) {
      const unit = next?.toLowerCase() === "y" ? all[index + 2] : next;
      const digit = unit && DIGIT.get(unit.toLowerCase());
      out += TENS.get(word)! + (digit && digit !== "0" ? digit : "0");
      if (digit && digit !== "0") index += next === unit ? 1 : 2;
    } else out += character(token, locale) ?? "";
  }
  return out;
}

/** The codes she meant to say that are not in what was heard. */
export function misread(said: readonly string[], heard: string, locale: VoiceLocale): string[] {
  const characterRun = characters(heard, locale);
  return said.filter((code) => !characterRun.includes(code));
}

export const EAR_SAMPLE_RATE_HZ = 24_000;

function wav(pcm: Uint8Array): Blob {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(EAR_SAMPLE_RATE_HZ, 24);
  header.writeUInt32LE(EAR_SAMPLE_RATE_HZ * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.byteLength, 40);
  return new Blob([header, pcm as Uint8Array<ArrayBuffer>], { type: "audio/wav" });
}

/** Hears the clip with fresh ears. `said` is what her transcript shows. */
export type CodeEar = (clip: {
  pcm: Uint8Array;
  said: string;
  locale: VoiceLocale;
}) => Promise<{ code: string; heard: string } | undefined>;

/** A recogniser sometimes drops a digit itself, so a slip counts only when two of them miss it. */
const RECOGNISERS = ["gpt-transcribe", "gpt-4o-transcribe"] as const;

export function createCodeEar(options: {
  apiKey: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}): CodeEar {
  const transcribe = async (model: string, clip: Blob, locale: VoiceLocale) => {
    const body = new FormData();
    body.set("model", model);
    body.set("language", locale.slice(0, 2));
    body.set("file", clip, "said.wav");
    const response = await (options.fetch ?? fetch)(
      "https://api.openai.com/v1/audio/transcriptions",
      {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Bearer ${options.apiKey}` },
        signal: AbortSignal.timeout(options.timeoutMs ?? 6_000),
        body,
      },
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Transcription responded with HTTP ${response.status}`);
    }
    return String(((await response.json()) as { text?: unknown }).text ?? "");
  };
  return async ({ pcm, said, locale }) => {
    let missed = spelledOut(said, locale);
    if (!missed.length) return;
    const clip = wav(pcm);
    let heard = "";
    for (const model of RECOGNISERS) {
      heard = await transcribe(model, clip, locale);
      missed = misread(missed, heard, locale);
      if (!missed.length) return;
    }
    return { code: missed[0]!, heard };
  };
}
