/**
 * GPT-Live can drop, blur or double a digit it says aloud while its own transcript still shows the
 * right one, so neither it nor the transcript notices. This listens to what it really said.
 *
 * Codes and long numbers are compared by their digits, and by the letters she spelled with a word.
 * Recognisers are poor at a single letter, but not at "B for Bravo". Prices, dates and times are
 * written in too many ways to compare digit by digit.
 */
import type { CallLanguage } from "@overseer/protocol";
import type { CodeJudge } from "./intent.ts";
import { readableSigns } from "./italian-signs.ts";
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
 * One digit or spelled letter, or a break where an ordinary word was said. What is `loose` counts
 * only if the other side has the same there: an O may be a zero, and a bare letter may be misheard.
 */
type Heard = { sign?: string; loose?: boolean; code?: Code };
/** `signs` are its digits, and the letters spelled with a word: "B for Bravo, four five six" is B456. */
type Code = { signs: string; said: string };

/** One letter at a time, so that the positions still match `text`. */
const unaccented = (text: string) =>
  text.replace(/\p{L}/gu, (letter) => letter.normalize("NFD")[0]!);

const tokenize = (text: string, amounts: boolean) => [
  ...unaccented(text)
    .replace(AMOUNT, (amount) => (amounts ? amount : "_".repeat(amount.length)))
    .replace(EXCLAIMED, (oh) => "_".repeat(oh.length))
    // The end of "it's" is not the letter S.
    .replace(/['’]\p{L}+/gu, (end) => " ".repeat(end.length))
    .matchAll(/x[- ]?ray(?!\p{L})|\d+|\p{L}+|_+/giu),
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

/** X-ray, Xray and "x ray" are one word. */
/** Other ways to write some of the words that go with a letter, without accents. */
const SAME_WORD: Record<string, string> = {
  alfa: "alpha",
  juliett: "juliet",
  whisky: "whiskey",
  quilo: "kilo",
  silofono: "xilofono",
};
const plain = (word: string) => {
  const written = word.toLowerCase().replace(/[\s-]/gu, "");
  return SAME_WORD[written] ?? written;
};
const SPELLED_BY = /^(?:for|like|de|como)$/u;
/**
 * The letters a word at `index` stands for: "RES", "uve doble", "eme de Madrid". The last of them
 * may be `spelled` with a word.
 */
function lettersAt(
  matches: RegExpExecArray[],
  index: number,
): { letters: string; spelled?: { letter: string; word: string }; used: number } | undefined {
  const token = (at: number) => matches[at]?.[0].toLowerCase() ?? "";
  const word = matches[index]![0];
  const pair = `${token(index)} ${token(index + 1)}`;
  const double = /^(?:uve doble|doble uve?)$/u.test(pair) ? "W" : SPANISH_LETTERS.get(pair);
  // "TE" is written out. Only "te" is the name of a T.
  const letters = double ?? (CAPITALS.test(word) ? word : SPANISH_LETTERS.get(token(index)));
  if (!letters) return;
  const used = double ? 2 : 1;
  const by = SPELLED_BY.test(token(index + used))
    ? 1
    : token(index + used) === "as" && token(index + used + 1) === "in"
      ? 2
      : 0;
  const name = by ? (matches[index + used + by]?.[0] ?? "") : "";
  const letter = name.charAt(0).toUpperCase();
  // "OK. For Marta, 4567" spells nothing. "The PIN for Marta" might.
  const ended = letters.length > 1 && /[.!?]/u.test(between(matches[index]!.input, matches, index));
  if (ended || !(/^\p{Lu}\p{Ll}/u.test(name) || (letter && letter === letters.at(-1))))
    return { letters, used };
  return { letters, spelled: { letter, word: plain(name) }, used: used + by + 1 };
}

/** The words she spelled letters with: "B for Bravo" has bravo for B. */
function spellingWords(said: string): Map<string, string> {
  const matches = tokenize(said, false);
  return new Map(
    matches.flatMap((_, index) => {
      const { spelled } = lettersAt(matches, index) ?? {};
      return spelled ? [[spelled.word, spelled.letter] as const] : [];
    }),
  );
}

/** The dots of a hesitation can come inside a code. The end of a sentence cannot. */
const SENTENCE_END = /(?<!\.)[.!?](?!\.)/u;

const signOf = (letter: string) => (letter === "O" ? "0" : letter);

/** What stands between a word and the next one, or the end. */
function between(text: string, matches: RegExpExecArray[], index: number): string {
  const here = matches[index]!;
  return text.slice(here.index + here[0].length, matches[index + 1]?.index);
}

/**
 * The digits and spelled letters in `text`, in order, with a break wherever another word comes
 * between them. With `codes`, the ones that belong to a code or long number are marked. Otherwise
 * this is what a recogniser wrote, and every letter in it is loose. It may write "Bravo" and leave
 * the B out, so `spelledBy` has the words she used. The figures of a price or time count only with
 * `amounts`.
 */
function signsIn(
  text: string,
  {
    codes = false,
    amounts = false,
    spelledBy,
  }: { codes?: boolean; amounts?: boolean; spelledBy?: ReadonlyMap<string, string> } = {},
): Heard[] {
  const matches = tokenize(text, amounts);
  const tokens = matches.map(([token]) => token.toLowerCase());
  const out: Heard[] = [];
  let run: Heard[] = [];
  let singles = 0;
  let digits = 0;
  let capitals = false;
  let spelt = false;
  let worded = 0;
  let span: [number, number] | undefined;
  const end = () => {
    // Counting to two, a time or a house number is not a code. "RES 408" is, and so are three
    // letters in a row that each have their word.
    const code = singles >= 3 || digits >= 5 || (capitals && digits >= 3) || worded >= 3;
    if (codes && code) {
      const found = {
        signs: run.flatMap(({ sign, loose }) => (loose ? [] : sign!)).join(""),
        said: text.slice(...span!),
      };
      for (const heard of run) heard.code = found;
    }
    out.push(...run, {});
    run = [];
    singles = 0;
    digits = 0;
    capitals = false;
    spelt = false;
    worded = 0;
    span = undefined;
  };
  const joined = (index: number) => /^[\s-]*$/u.test(between(text, matches, index));
  /** "5wb2203" has letters in it, however they are written. */
  const touchesDigit = (index: number) => {
    const { index: from, 0: word } = matches[index]!;
    return /\d/u.test(text.charAt(from - 1) + text.charAt(from + word.length));
  };
  /** The words of the code reach from here to there. */
  const include = (from: number, used: number) => {
    const last = matches[from + used - 1]!;
    span = [span?.[0] ?? matches[from]!.index, last.index + last[0].length];
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const match = matches[index]!;
    const spelling = lettersAt(matches, index);
    if (codes && spelling?.spelled) {
      const { letters, spelled, used } = spelling;
      // "See you at nine. N for November, four five": the nine is no part of it.
      if (index && !spelt && SENTENCE_END.test(between(text, matches, index - 1))) end();
      include(index, used);
      // "C for Karl" may be either letter.
      const loose = spelled.letter !== letters.at(-1);
      run.push({ sign: signOf(spelled.letter), loose });
      capitals = true;
      spelt = true;
      if (!loose) worded += 1;
      index += used - 1;
      continue;
    }
    const number = numberAt(tokens, index, joined);
    if (number) {
      include(index, number.used);
      run.push(...[...number.digits].map((sign) => ({ sign })));
      digits += number.digits.length;
      if (new Set(number.digits).size === 1) singles += number.digits.length;
      index += number.used - 1;
      continue;
    }
    const letters = CAPITALS.test(match[0]);
    if (codes) {
      if (letters && match[0].includes("O")) run.push({ sign: "0", loose: true });
      if (letters || match[0].length === 1 || INSIDE_CODE.has(tokens[index]!))
        capitals ||= letters && match[0].length > 1;
      else end();
      continue;
    }
    // "Cuatro o cinco" has no zero in it.
    const or = match[0] === "o" && !spelling?.spelled && !touchesDigit(index);
    const written = or
      ? ""
      : (spelling?.letters ?? (touchesDigit(index) ? tokens[index]!.toUpperCase() : ""));
    // The recogniser may take the letter for another and get the word right, or the reverse.
    const word = spelling?.spelled?.letter ?? spelledBy?.get(plain(match[0])) ?? "";
    const heard = written.endsWith(word) ? written : written + word;
    run.push(...[...heard].map((letter) => ({ sign: signOf(letter), loose: true })));
    if (spelling) index += spelling.used - 1;
    if (!heard.includes("O")) end();
  }
  end();
  return out;
}

/** Codes and long numbers in what she meant to say. */
export const codesIn = (said: string): Code[] => [
  ...new Set(signsIn(said, { codes: true }).flatMap(({ code }) => code ?? [])),
];

/** Also ordinary words, so it is unclear whether a code starts or ends with one: "a 4567". */
const LETTER_OR_WORD = /^(?:a|e|o|y|i|be|ce|de|ka|te|u)$/iu;
/** Said inside a code without being part of it. */
const PASSED_OVER = /^(?:dash|hyphen|gui[oó]n|u[hm]+|e[hm]+|erm?|m+|hm+)$/iu;
const HYPHEN = /^(?:dash|hyphen|gui[oó]n)$/iu;

/**
 * Every code spoken in `text`, as it would be written: "eme de Madrid, tres, dos ceros" is M300.
 * Where that is unclear it gives each reading. A code has at least `least` digits, or one fewer
 * beside letters.
 */
export function writtenCodes(text: string, least = 4): string[] {
  return [...codesAsWritten(text, least).keys()];
}

/** The same codes, each with the hyphens it was written or said with: SN55027 is SN-55027. */
export function codesAsWritten(text: string, least = 4): Map<string, string> {
  // "5WV for Bravo" may be 5WB misheard, and "DNI de Marta" is no part of a code.
  const read = [...readings(text, least, false), ...readings(text, least, true)];
  const codes = new Map<string, string>();
  for (const written of read) {
    const code = written.replaceAll("-", "");
    if (!codes.get(code)?.includes("-")) codes.set(code, written);
  }
  return codes;
}

/** `text` goes by the word a letter is spelled with, `named` by its own name: "Q for Cordoba". */
type Part = {
  text: string;
  unclear?: boolean;
  named?: string;
  isSpelled?: boolean;
  at: number;
  /** `text` with the hyphens that a repeat of the code has. */
  written?: string;
  /** Whether a hyphen comes before it: a written one, or the word. */
  hyphen?: "written" | "said" | undefined;
};

const hyphened = (parts: Part[]) =>
  parts
    .map(({ text, written = text, hyphen }) => (hyphen ? `-${written}` : written))
    .join("")
    .replace(/^-/u, "");

/** `code`, hyphened as one of its repeats is: "QF3085: Q, F, dash, three zero eight five". */
function hyphenedAs(repeats: Part[], code: Part[]): Part[] {
  const text = hyphened(code);
  if (text.includes("-") || !repeats.some(({ hyphen }) => hyphen)) return code;

  const digits = text.replaceAll(/\D/gu, "");
  const forms = text.includes(digits) ? [text, digits] : [text];
  const byName = repeats.map((part) => ({ ...part, text: part.named ?? part.text }));
  for (const parts of [repeats, byName]) {
    const said = parts.map((part) => part.text).join("");
    for (const one of forms)
      for (let from = 0, at = 0; from < parts.length; at += parts[from++]!.text.length) {
        if (!said.startsWith(one, at)) continue;
        let to = from;
        for (let left = one.length; left > 0; to += 1) left -= parts[to]!.text.length;
        const written = hyphened(parts.slice(from, to));
        if (written === one || written.replaceAll("-", "") !== one) continue;

        const whole = text.replace(one, written);
        let end = 0;
        return code.map((part) => {
          const start = end;
          for (const _ of part.text) end += whole[end] === "-" ? 2 : 1;
          return { ...part, written: whole.slice(start, end) };
        });
      }
  }
  return code;
}

/** Without the hyphens of what is read out one by one: "5-5-0-27", "S-N-55027". */
function withoutReadOut(parts: Part[]): Part[] {
  const isWritten = (index: number) => parts[index]?.hyphen === "written";
  const isFigure = (index: number) => /^\d+$/u.test(parts[index]!.text);
  const isOneByOne = (index: number) =>
    parts[index - 1]!.text.length === 1 && parts[index]!.text.length === 1;
  const readOut = new Set<number>();
  for (let from = 0, to = 0; from < parts.length; from = to) {
    to = from + 1;
    while (isWritten(to) && isFigure(to - 1) === isFigure(to)) to += 1;
    const dashed = Array.from({ length: to - from - 1 }, (_, step) => from + step + 1);
    if (dashed.some(isOneByOne)) for (const index of dashed) readOut.add(index);
    if (isWritten(to) && isOneByOne(to)) readOut.add(to);
  }
  return parts.map((part, index) => (readOut.has(index) ? { ...part, hyphen: undefined } : part));
}

/**
 * A code that stands there written as one, if what is beside it says it again. Joined to it, that
 * would make another code: "QF-3085: Q for Quebec, F for Foxtrot, three zero eight five". An
 * ordinary word can look like a letter at either end: "will be QF-3085", "OK?".
 */
function saidAgain(parts: Part[], isApart: (part: Part) => boolean): Part[] | undefined {
  const lines = [parts.map(({ text }) => text), parts.map(({ text, named }) => named ?? text)].map(
    (texts) => {
      let length = 0;
      const starts = [0, ...texts.map((one) => (length += one.length))];
      const partAt = new Map(starts.map((at, part) => [at, part]));
      return { said: texts.join(""), starts, partAt };
    },
  );
  // Outside of these there are only words that stand apart and may be no letters at all.
  let firstClear = 0;
  while (parts[firstClear]?.unclear && parts[firstClear + 1] && isApart(parts[firstClear + 1]!))
    firstClear += 1;
  let lastClear = parts.length;
  while (lastClear > 1 && parts[lastClear - 1]!.unclear && isApart(parts[lastClear - 1]!))
    lastClear -= 1;

  for (let from = 0, to = 0; from < parts.length; from = to) {
    to = from + 1;
    while (to < parts.length && !isApart(parts[to]!)) to += 1;
    const code = parts
      .slice(from, to)
      .map(({ text }) => text)
      .join("");
    // Shorter figures can be a group of a longer number: "4567 4567".
    if (!/^(?=.*[A-Z])(?:\D*\d){3}|^\d{5}/u.test(code)) continue;

    const letters = code.replaceAll(/\d/gu, "");
    const again = [code, code.replaceAll(/\D/gu, ""), ...(letters.length > 1 ? [letters] : [])];
    /** How far the parts on one side of it go on saying all of it, or its digits or letters. */
    const reach = (part: number, way: 1 | -1) => {
      const ends = new Set([part]);
      for (const { said, starts, partAt } of lines) {
        const places = new Set([starts[part]!]);
        for (const at of places) {
          ends.add(partAt.get(at) ?? part);
          for (const one of again) {
            const next = at + one.length * way;
            if (next >= 0 && said.startsWith(one, Math.min(at, next))) places.add(next);
          }
        }
        // "QF-3085, Q for Quebec" has only its first letter.
        for (let size = 1; size <= letters.length; size += 1) {
          const [start, end] = way > 0 ? [part, part + size] : [part - size, part];
          if (!parts[way > 0 ? end - 1 : start]?.isSpelled) break;
          if (letters.startsWith(said.slice(starts[start], starts[end])))
            ends.add(part + size * way);
        }
      }
      return way > 0 ? Math.max(...ends) : Math.min(...ends);
    };
    const first = reach(from, -1);
    if (first > firstClear) continue;
    const last = reach(to, 1);
    // A word right beside the code may still belong to it.
    if (last >= lastClear && (first < from || last > to))
      return [
        ...(first < from ? [] : parts.slice(0, from)),
        ...hyphenedAs(parts, parts.slice(from, to)),
        ...(last > to ? [] : parts.slice(to)),
      ];
  }
  return undefined;
}

/**
 * The codes with their hyphens. `corrects`: a word may correct the last of several letters written
 * together.
 */
function readings(text: string, least: number, corrects: boolean): string[] {
  // A redacted name ends a code. "[laugh]" does not.
  const spoken = text.replaceAll("[REDACTED]", ". ").replace(/\[[^\]]*\]/gu, " ");
  const matches = tokenize(spoken, false);
  const tokens = matches.map(([token]) => token.toLowerCase());
  const joined = (index: number) => /^[\s-]*$/u.test(between(spoken, matches, index));
  const codes: string[] = [];
  /** `unclear` parts may be words beside the code: "ID 4567", "4567 a nombre de Clara". */
  let parts: Part[] = [];
  /** Whether "dash" was the last word. */
  let afterDash = false;
  /** Whether it is written apart from what comes before it. A hyphen keeps a code together. */
  const isApart = ({ at }: Part) => !/^-?$/u.test(between(spoken, matches, at - 1));
  const end = () => {
    const all = withoutReadOut(parts);
    parts = saidAgain(all, isApart) ?? all;
    const first = parts.findIndex(({ unclear }) => !unclear);
    const last = parts.findLastIndex(({ unclear }) => !unclear);
    for (let from = 0; from <= first; from += 1)
      for (let to = parts.length; to > last; to -= 1) {
        const code = hyphened(parts.slice(from, to));
        const digits = code.replaceAll(/\D/gu, "").length;
        if (digits >= (/[A-Z]/u.test(code) ? least - 1 : least)) codes.push(code);
      }
    parts = [];
    afterDash = false;
  };
  const add = (part: Part) => {
    const isWritten = parts.length && /^\s*-\s*$/u.test(between(spoken, matches, part.at - 1));
    parts.push({ ...part, hyphen: afterDash ? "said" : isWritten ? "written" : undefined });
    afterDash = false;
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const word = matches[index]![0];
    let spelling = lettersAt(matches, index);
    const { letters: together = "", spelled: by } = spelling ?? {};
    if (!corrects && by && together.length > 1 && !together.endsWith(by.letter))
      spelling = { letters: together, used: 1 };
    // "The full one's 300" is not 1300.
    const owns = tokens[index] === "one" && /^['’]\p{L}/u.test(between(spoken, matches, index));
    const number = owns || (spelling?.used ?? 1) > 1 ? undefined : numberAt(tokens, index, joined);
    if (number) {
      add({ text: number.digits, at: index });
      index += number.used - 1;
    } else if (spelling) {
      const { letters, spelled, used } = spelling;
      // The recogniser may take the letter for another, but not the word.
      add({
        text: letters.slice(0, -1) + (spelled?.letter ?? letters.at(-1)),
        unclear: letters.length > 1 || (!spelled && LETTER_OR_WORD.test(word)),
        named: letters,
        isSpelled: !!spelled,
        at: index,
      });
      index += used - 1;
    } else if (HYPHEN.test(word)) afterDash = true;
    else if (!PASSED_OVER.test(word)) end();
    if (SENTENCE_END.test(between(spoken, matches, index))) end();
  }
  end();
  return codes;
}

/**
 * The codes that did not come out as she meant them. Lines the two sequences of digits up, so that
 * a digit too many at either end shows, and so does one bad reading of a code she said twice.
 */
export function misread(said: string, heard: string): Code[] {
  const meant = signsIn(said, { codes: true });
  // "Seven oh five" may be written 7:05. In "at 7:05, code 4567" those figures only get in the way.
  const spelledBy = spellingWords(said);
  const without = differing(meant, signsIn(heard, { spelledBy }));
  const within = differing(meant, signsIn(heard, { spelledBy, amounts: true }));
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
      if (here.code && (extra || here.sign !== there.sign)) wrong.add(here.code);
      left = here.code;
      extra = false;
      i += 1;
      j += 1;
    } else if (here && near(cost[i + 1]![j]! + price(here))) {
      if (here.code && !here.loose) wrong.add(here.code);
      if (!here.sign) [left, extra] = [undefined, false];
      i += 1;
    } else {
      if (!there!.sign) [left, extra] = [undefined, false];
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
const price = (heard: Heard) => (heard.sign && !heard.loose ? 1 : 0.1);
/** A break is never mistaken for a digit. */
const swap = (a: Heard, b: Heard) =>
  a.sign === b.sign ? 0 : a.sign && b.sign && !a.loose && !b.loose ? 1 : Infinity;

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
  language: CallLanguage;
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
    language: CallLanguage,
  ): Promise<string> => {
    const body = new FormData();
    body.set("model", model);
    body.set("language", language.slice(0, 2));
    body.set("file", wav(pcm), "said.wav");
    return transcribeFile(
      options,
      body,
      model,
      minuteUsd,
      pcm.byteLength / (EAR_SAMPLE_RATE_HZ * 2),
      AbortSignal.timeout(options.timeoutMs ?? 6_000),
    );
  };
}

/** A finished message can switch languages even within one sentence. */
export function createDictationTranscriber(
  options: TranscriberOptions,
  prompt = "The speaker mixes English, Spanish and Italian within a sentence. Keep each word in the language spoken. Do not translate. Write numbers as digits.",
) {
  return (audio: Blob, seconds: number, signal: AbortSignal) => {
    const { model, minuteUsd } = RECOGNISERS[0];
    const body = new FormData();
    body.set("model", model);
    body.set("prompt", prompt);
    body.set("file", audio, audio.type.startsWith("audio/mp4") ? "message.mp4" : "message.webm");
    return transcribeFile(options, body, model, minuteUsd, seconds, signal);
  };
}

async function transcribeFile(
  options: TranscriberOptions,
  body: FormData,
  model: string,
  minuteUsd: number,
  seconds: number,
  signal: AbortSignal,
) {
  const response = await (options.fetch ?? fetch)(
    "https://api.openai.com/v1/audio/transcriptions",
    {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${options.apiKey}` },
      signal,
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
    reportedCostUsd: (seconds / 60) * minuteUsd,
  });
  return String(text ?? "");
}

export function createCodeEar(
  options: TranscriberOptions & {
    /** Asked once the digits differ, since "nine oh five" may be heard as "9:05". */
    isCode: CodeJudge;
  },
): CodeEar {
  const transcribe = createTranscriber(options);
  return async ({ pcm, said: transcript, language, allowed }) => {
    const said = readableSigns(transcript, language);
    let missed = codesIn(said);
    let heard = "";
    for (const recogniser of RECOGNISERS) {
      if (!allowed()) return;
      heard = readableSigns(await transcribe(recogniser, pcm, language), language);
      const now = new Set(misread(said, heard).map(({ signs }) => signs));
      missed = missed.filter(({ signs }) => now.has(signs));
      if (!missed.length) return;
    }
    for (const slip of missed)
      if (allowed() && (await options.isCode(said, slip.said)))
        return { code: slip.signs, said: slip.said, heard };
  };
}
