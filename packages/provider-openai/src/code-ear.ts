/**
 * GPT-Live can drop, blur or double a digit it says aloud while its own transcript still shows the
 * right one, so neither it nor the transcript notices. This listens to what it really said.
 *
 * Only the digits of codes and long numbers are compared. Recognisers are poor at single letters,
 * and prices, dates and times are written in too many ways to compare digit by digit.
 */
import type { VoiceLocale } from "@overseer/protocol";
import type { CodeJudge } from "./intent.ts";
import type { UsageObserver } from "./request-usage.ts";
import { SPANISH_LETTERS } from "./spoken-codes.ts";

const words = (text: string) => text.split(" ");
const numbered = (text: string, from = 0): [string, number][] =>
  words(text).map((word, index) => [word, index + from]);

const DIGIT = new Map([
  ...numbered("zero one two three four five six seven eight nine"),
  ...numbered("cero uno dos tres cuatro cinco seis siete ocho nueve"),
  ["oh", 0],
]);
const TEEN = new Map([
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
const HUNDREDS = new Map([
  ["cien", 1],
  ...numbered(
    "ciento doscientos trescientos cuatrocientos quinientos seiscientos setecientos ochocientos novecientos",
    1,
  ),
]);
const REPEAT = new Map([
  ["double", 2],
  ["doble", 2],
  ["triple", 3],
]);
/** Letter names, and the words said between the parts of a code. They do not end it. */
const INSIDE_CODE = new Set(
  words(
    "ay bee be see sea dee ee eff gee aitch jay kay el ell em en pee cue queue are ar ess tee tea you vee double ex why zee zed ce de efe ge hache jota ka ca ele eme ene pe cu erre ere ese te uve ve doble equis griega zeta ceta dash hyphen guion plus mas and",
  ),
);
const CAPITALS = /^\p{Lu}+$/u;
/** Recognisers write these as they like: 2:30, half past two, €24.90, twenty-four ninety. */
const AMOUNT =
  /[€$£]\s?\d[\d.,]*|\d[\d.,]*\s?(?:[€$£%]|(?:euros?|pounds?|dollars?)\b)|\d{1,2}:\d{2}/giu;
/** "Oh, four five six": not a zero. */
const EXCLAIMED = /(^|[.!?…]\s*)oh,/giu;

/**
 * One digit, or a break where an ordinary word was said. A letter O may be `loose`: it is a zero if
 * the other side has one there, and nothing otherwise.
 */
type Heard = { digit?: string; loose?: boolean; code?: Code };
type Code = { digits: string; said: string };

const tokenize = (text: string, amounts: boolean) => [
  ...text
    // Accents go one letter at a time, so that the positions still match `text`.
    .replace(/\p{L}/gu, (letter) => letter.normalize("NFD")[0]!)
    .replace(AMOUNT, (amount) => (amounts ? amount : "_".repeat(amount.length)))
    .replace(EXCLAIMED, (oh) => "_".repeat(oh.length))
    // The end of "it's" is not the letter S.
    .replace(/['’]\p{L}+/gu, (end) => " ".repeat(end.length))
    .matchAll(/\d+|\p{L}+|_+/gu),
];

const digitOf = (token = "") => (/^\d$/u.test(token) ? Number(token) : DIGIT.get(token));

/** The digits a number at `index` stands for, however it is said or written: 612, six one two. */
function numberAt(
  tokens: string[],
  index: number,
  /** Whether nothing but a space or hyphen comes between a word and the next: "fifty-five". */
  joined: (index: number) => boolean,
): { digits: string; used: number } | undefined {
  const word = tokens[index]!;
  const next = tokens[index + 1] ?? "";
  const times = REPEAT.get(word);
  if (times) {
    // "uve doble tres" is W3.
    if (digitOf(next) === undefined || !joined(index) || /^u?ve?$/u.test(tokens[index - 1] ?? ""))
      return;
    return { digits: String(digitOf(next)).repeat(times), used: 2 };
  }
  if (/^\d+$/u.test(word) && !/^\d$/u.test(word)) return { digits: word, used: 1 };

  const below100 = (at: number): { value: number; used: number } => {
    const teen = TEEN.get(tokens[at] ?? "");
    if (teen !== undefined) return { value: teen, used: 1 };
    const tens = TENS.get(tokens[at] ?? "");
    if (tens === undefined) return { value: DIGIT.get(tokens[at] ?? "") ?? 0, used: 0 };
    // "Treinta, cinco" is 30 5. Only "treinta y cinco" is 35.
    const spanish = tokens[at] !== "ninety" && tokens[at]!.endsWith("a");
    const step = spanish ? 2 : 1;
    const unit =
      (spanish ? tokens[at + 1] === "y" : joined(at)) && DIGIT.get(tokens[at + step] ?? "");
    return unit ? { value: tens * 10 + unit, used: step + 1 } : { value: tens * 10, used: 1 };
  };
  const one = digitOf(word);
  const hundreds = HUNDREDS.get(word) ?? (next === "hundred" ? one : undefined);
  if (hundreds !== undefined) {
    const from = index + (next === "hundred" ? 2 : 1);
    const rest = below100(from + (tokens[from] === "and" ? 1 : 0));
    if (!rest.used) return { digits: `${hundreds}00`, used: from - index };
    const used = from - index + (tokens[from] === "and" ? 1 : 0) + rest.used;
    return { digits: String(hundreds * 100 + rest.value), used };
  }
  if (one !== undefined) {
    // "tres ceros", "two sevens"
    const many = DIGIT.has(next)
      ? undefined
      : (DIGIT.get(next.replace(/s$/u, "")) ?? DIGIT.get(next.replace(/es$/u, "")));
    if (one > 1 && one < 5 && many !== undefined)
      return { digits: String(many).repeat(one), used: 2 };
    return { digits: String(one), used: 1 };
  }
  const { value, used } = below100(index);
  return used ? { digits: String(value), used } : undefined;
}

/** What stands between a word and the next one, or the end. */
function between(text: string, matches: RegExpExecArray[], index: number): string {
  const here = matches[index]!;
  return text.slice(here.index + here[0].length, matches[index + 1]?.index);
}

/**
 * The digits in `text`, in order, with a break wherever another word comes between them. With
 * `codes`, the ones that belong to a code or long number are marked. Those of a price or time in
 * figures count only with `amounts`.
 */
function digitsIn(text: string, { codes = false, amounts = false } = {}): Heard[] {
  const matches = tokenize(text, amounts);
  const tokens = matches.map(([token]) => token.toLowerCase());
  const out: Heard[] = [];
  let run: Heard[] = [];
  let singles = 0;
  let capitals = false;
  let span: [number, number] | undefined;
  const end = () => {
    // Counting to two, a time or a house number is not a code. "RES 408" is.
    const digits = run.flatMap(({ digit, loose }) => (loose ? [] : digit!)).join("");
    const code = singles >= 3 || digits.length >= 5 || (capitals && digits.length >= 3);
    if (codes && code) {
      const found = {
        digits,
        said: text.slice(...span!),
      };
      for (const heard of run) heard.code = found;
    }
    out.push(...run, {});
    run = [];
    singles = 0;
    capitals = false;
    span = undefined;
  };
  const joined = (index: number) => /^[\s-]*$/u.test(between(text, matches, index));
  for (let index = 0; index < tokens.length; index += 1) {
    const match = matches[index]!;
    const number = numberAt(tokens, index, joined);
    if (number) {
      const last = matches[index + number.used - 1]!;
      span = [span?.[0] ?? match.index, last.index + last[0].length];
      run.push(...[...number.digits].map((digit) => ({ digit })));
      if (new Set(number.digits).size === 1) singles += number.digits.length;
      index += number.used - 1;
      continue;
    }
    const letters = CAPITALS.test(match[0]);
    if (letters && match[0].includes("O")) run.push({ digit: "0", loose: true });
    if (letters && !codes && match[0].includes("O")) continue;
    if (codes && (letters || match[0].length === 1 || INSIDE_CODE.has(tokens[index]!)))
      capitals ||= letters && match[0].length > 1;
    else end();
  }
  end();
  return out;
}

/** Codes and long numbers in what she meant to say. */
export const codesIn = (said: string): Code[] => [
  ...new Set(digitsIn(said, { codes: true }).flatMap(({ code }) => code ?? [])),
];

/** Also ordinary words, so it is unclear whether a code starts or ends with one: "a 4567". */
const LETTER_OR_WORD = /^(?:a|e|o|y|i|be|ce|de|ka|te|u)$/iu;
/** Said inside a code without being part of it. */
const PASSED_OVER = /^(?:dash|hyphen|gui[oó]n|u[hm]+|e[hm]+|erm?|m+|hm+)$/iu;
const SPELLED_BY = /^(?:for|like|de|como)$/u;

/**
 * Every code spoken in `text`, as it would be written: "eme de Madrid, tres, dos ceros" is M300.
 * Where that is unclear it gives each reading. A code has at least `least` digits, or one fewer
 * beside letters.
 */
export function writtenCodes(text: string, least = 4): string[] {
  // A redacted name ends a code. "[laugh]" does not.
  const spoken = text.replaceAll("[REDACTED]", ". ").replace(/\[[^\]]*\]/gu, " ");
  const matches = tokenize(spoken, false);
  const tokens = matches.map(([token]) => token.toLowerCase());
  const joined = (index: number) => /^[\s-]*$/u.test(between(spoken, matches, index));
  const codes: string[] = [];
  /** `unclear` parts may be words beside the code: "ID 4567", "4567 a nombre de Clara". */
  let parts: { text: string; unclear?: boolean }[] = [];
  const end = () => {
    const first = parts.findIndex(({ unclear }) => !unclear);
    const last = parts.findLastIndex(({ unclear }) => !unclear);
    for (let from = 0; from <= first; from += 1)
      for (let to = parts.length; to > last; to -= 1) {
        const code = parts
          .slice(from, to)
          .map((part) => part.text)
          .join("");
        const digits = code.replaceAll(/\D/gu, "").length;
        if (digits >= (/[A-Z]/u.test(code) ? least - 1 : least)) codes.push(code);
      }
    parts = [];
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const word = matches[index]![0];
    const pair = `${tokens[index]} ${tokens[index + 1]}`;
    const double = /^(?:uve doble|doble uve?)$/u.test(pair) ? "W" : SPANISH_LETTERS.get(pair);
    // "The full one's 300" is not 1300.
    const owns = tokens[index] === "one" && /^['’]\p{L}/u.test(between(spoken, matches, index));
    const number = double || owns ? undefined : numberAt(tokens, index, joined);
    const letters =
      double ?? SPANISH_LETTERS.get(tokens[index]!) ?? (CAPITALS.test(word) ? word : undefined);
    if (number) {
      parts.push({ text: number.digits });
      index += number.used - 1;
    } else if (letters) {
      if (double) index += 1;
      const by = SPELLED_BY.test(tokens[index + 1] ?? "")
        ? 2
        : tokens[index + 1] === "as" && tokens[index + 2] === "in"
          ? 3
          : 0;
      const name = by ? (matches[index + by]?.[0] ?? "") : "";
      // "D for Delta". The recogniser may take the letter for another, but not the word.
      const named = /^\p{Lu}\p{Ll}/u.test(name) || name.startsWith(letters.toLowerCase());
      parts.push(
        named
          ? { text: name[0]!.toUpperCase() }
          : { text: letters, unclear: letters.length > 1 || LETTER_OR_WORD.test(word) },
      );
      if (named) index += by;
    } else if (!PASSED_OVER.test(word)) end();
    // The dots of a hesitation can come inside a code. The end of a sentence cannot.
    if (/(?<!\.)[.!?](?!\.)/u.test(between(spoken, matches, index))) end();
  }
  end();
  return [...new Set(codes)];
}

/**
 * The codes that did not come out as she meant them. Lines the two sequences of digits up, so that
 * a digit too many at either end shows, and so does one bad reading of a code she said twice.
 */
export function misread(said: string, heard: string): Code[] {
  const meant = digitsIn(said, { codes: true });
  // "Seven oh five" may be written 7:05. In "at 7:05, code 4567" those figures only get in the way.
  const without = differing(meant, digitsIn(heard));
  const within = differing(meant, digitsIn(heard, { amounts: true }));
  return [...without].filter((code) => within.has(code));
}

function differing(meant: Heard[], came: Heard[]): Set<Code> {
  // The cheapest way to turn one into the other, from each point on.
  const cost: number[][] = [];
  for (let i = meant.length; i >= 0; i -= 1) {
    cost[i] = [];
    for (let j = came.length; j >= 0; j -= 1) {
      const options = [
        i < meant.length ? cost[i + 1]![j]! + price(meant[i]!) : Infinity,
        j < came.length ? cost[i]![j + 1]! + price(came[j]!) : Infinity,
        i < meant.length && j < came.length
          ? cost[i + 1]![j + 1]! + swap(meant[i]!, came[j]!)
          : Infinity,
      ];
      cost[i]![j] = i === meant.length && j === came.length ? 0 : Math.min(...options);
    }
  }
  const wrong = new Set<Code>();
  // Digits nobody meant, touching the code on their left. One on their right may follow.
  let extra = false;
  let left: Code | undefined;
  for (let i = 0, j = 0; i < meant.length || j < came.length;) {
    const here = meant[i];
    const there = came[j];
    const total = cost[i]![j]!;
    const near = (value: number) => Math.abs(total - value) < 1e-6;
    if (here && there && near(cost[i + 1]![j + 1]! + swap(here, there))) {
      if (here.code && (extra || here.digit !== there.digit)) wrong.add(here.code);
      left = here.code;
      extra = false;
      i += 1;
      j += 1;
    } else if (here && near(cost[i + 1]![j]! + price(here))) {
      if (here.code && !here.loose) wrong.add(here.code);
      if (!here.digit) [left, extra] = [undefined, false];
      i += 1;
    } else {
      if (!there!.digit) [left, extra] = [undefined, false];
      else if (!there!.loose) {
        if (left) wrong.add(left);
        extra = true;
      }
      j += 1;
    }
  }
  return wrong;
}

/** What leaving one out costs. A break costs little: recognisers place them freely. */
const price = (heard: Heard) => (heard.digit && !heard.loose ? 1 : 0.1);
/** A break is never mistaken for a digit. */
const swap = (a: Heard, b: Heard) =>
  a.digit === b.digit ? 0 : a.digit && b.digit && !a.loose && !b.loose ? 1 : Infinity;

export const EAR_SAMPLE_RATE_HZ = 24_000;

/** Mono unless `channels` says otherwise. */
export function wav(pcm: Uint8Array, channels = 1): Blob {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(EAR_SAMPLE_RATE_HZ, 24);
  header.writeUInt32LE(EAR_SAMPLE_RATE_HZ * 2 * channels, 28);
  header.writeUInt16LE(2 * channels, 32);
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
  /** Asked before each upload: the call may have been locked since the last one. */
  allowed: () => boolean;
}) => Promise<{ code: string; said: string; heard: string } | undefined>;

/** A recogniser sometimes drops a digit itself, so a slip counts only when two of them miss it. */
export const RECOGNISERS = [
  { model: "gpt-transcribe", minuteUsd: 0.0045 },
  { model: "gpt-4o-transcribe", minuteUsd: 0.006 },
] as const;

type TranscriberOptions = {
  apiKey: string;
  onUsage?: UsageObserver;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
};

/** What one recogniser hears in a clip of 24 kHz mono PCM16. */
export function createTranscriber(options: TranscriberOptions) {
  return async (
    { model, minuteUsd }: (typeof RECOGNISERS)[number],
    pcm: Uint8Array,
    locale: VoiceLocale,
  ): Promise<string> => {
    const body = new FormData();
    body.set("model", model);
    body.set("language", locale.slice(0, 2));
    body.set("file", wav(pcm), "said.wav");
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
    const { text } = (await response.json()) as { text?: unknown };
    // Billed by the length of the clip, so the tokens it reports are left out.
    options.onUsage?.({
      provider: "openai",
      model,
      createdAt: new Date().toISOString(),
      requestId: crypto.randomUUID(),
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reportedCostUsd: (pcm.byteLength / (EAR_SAMPLE_RATE_HZ * 2 * 60)) * minuteUsd,
    });
    return String(text ?? "");
  };
}

export function createCodeEar(
  options: TranscriberOptions & {
    /** Asked once the digits differ, since "nine oh five" may be heard as "9:05". */
    isCode: CodeJudge;
  },
): CodeEar {
  const transcribe = createTranscriber(options);
  return async ({ pcm, said, locale, allowed }) => {
    let missed = codesIn(said);
    let heard = "";
    for (const recogniser of RECOGNISERS) {
      if (!allowed()) return;
      heard = await transcribe(recogniser, pcm, locale);
      const now = new Set(misread(said, heard).map(({ digits }) => digits));
      missed = missed.filter(({ digits }) => now.has(digits));
      if (!missed.length) return;
    }
    for (const slip of missed)
      if (allowed() && (await options.isCode(said, slip.said)))
        return { code: slip.digits, said: slip.said, heard };
  };
}
