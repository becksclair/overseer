import { resolveVoiceLocale, type VoiceLocale } from "@overseer/protocol";

/**
 * GPT-Live can garble a code it reads from a block of digits: `00745218` came out as "007451218",
 * while its own transcript still showed the right number. Read from words, it says every digit.
 */
const SPOKEN: Record<VoiceLocale, { label: string; words: Record<string, string> }> = {
  en: {
    label: "say it as",
    words: {
      "0": "zero",
      "1": "one",
      "2": "two",
      "3": "three",
      "4": "four",
      "5": "five",
      "6": "six",
      "7": "seven",
      "8": "eight",
      "9": "nine",
      "-": "dash",
      "+": "plus",
    },
  },
  // A label that is itself a number, such as "uno a uno", gets read out as part of the code.
  "es-ES": {
    label: "se dice así",
    words: {
      "0": "cero",
      "1": "uno",
      "2": "dos",
      "3": "tres",
      "4": "cuatro",
      "5": "cinco",
      "6": "seis",
      "7": "siete",
      "8": "ocho",
      "9": "nueve",
      "-": "guion",
      "+": "más",
      // Left as letters, "RES" is said as a word and heard as "tres".
      ...Object.fromEntries(
        "A a,B be,C ce,D de,E e,F efe,G ge,H hache,I i,J jota,K ka,L ele,M eme,N ene,O o,P pe,Q cu,R erre,S ese,T te,U u,V uve,W uve doble,X equis,Y i griega,Z zeta"
          .split(",")
          .map((entry) => [entry[0]!, entry.slice(2)]),
      ),
    },
  },
};

/** The names of the letters in Spanish: "eme" is M. In English her transcript writes the letter. */
export const SPANISH_LETTERS = new Map(
  Object.entries(SPOKEN["es-ES"].words).flatMap(([letter, name]): [string, string][] =>
    /[A-Z]/u.test(letter) ? [[name, letter]] : [],
  ),
);

/** Web and email addresses, and paths. Codes inside them are not read out on their own. */
const ADDRESS = String.raw`(?<!\S)\S*(?:://|@|/)\S*`;
/** A phone number, or a run of capitals, digits and hyphens. Not an amount, or part of a longer word. */
const CODE = String.raw`(?<![\p{L}\p{N}_.,+-]|[€$£] ?)(?:\+?\d{2,4}(?: \d{2,4}){2,4}|\+\d{1,3} ?\d{6,12}|[A-Z0-9]+(?:-[A-Z0-9]+)*)(?![\p{L}\p{N}_%€$£]|[.,:-]\d| ?(?:€|%|EUR\b|euros?\b))`;
const TOKENS = new RegExp(`${ADDRESS}|(${CODE})`, "gu");
const DATE = /^(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}-\d{1,2}-\d{2,4})$/u;
const MAX_CODE_CHARS = 20;
const PARTS = /-?\d?[A-Z]+(?:\d(?!\d))?|[-+]?\d+/gu;
/** Four or more of the same digit, or the digits before them. */
const RUNS = /(\d)\1{3,}|(?:(\d)(?!\2{3}))+/gu;
/** A digit with its repeats, in twos and threes. */
const REPEATS = /(\d)\1{2}(?!\1(?!\1))|(\d)\2|\d/gu;
/** How odd a group of one, two, three or four digits sounds. */
const ODD = [0, 3, 0.5, 0, 1.2];

/**
 * The short groups a person dictates in: 007, 452, 18 or 3CG, 51, 72, B0. The same digit twice in a
 * row stays in one group. Cut in two, as in "226, 66, 00", one of them can get lost. A longer run
 * has groups to itself: 7335, 22, 22.
 */
const digitGroups = (digits: string) => digits.match(RUNS)!.flatMap(bestSplit);

function bestSplit(digits: string): string[] {
  // From the end, so that of two equally good splits the shorter group comes last.
  let splits: Split[] = [{ odd: 0, parts: [""] }];
  for (const repeat of digits.match(REPEATS)!.toReversed()) {
    const least = splits.toSorted(byOddness)[0]!;
    splits = splits
      .map(({ odd, parts }) => ({ odd, parts: parts.with(0, repeat + parts[0]!) }))
      .concat({ odd: oddness(least), parts: [repeat].concat(least.parts) })
      .filter(({ parts }) => parts[0]!.length < ODD.length);
  }
  return splits.toSorted(byOddness)[0]!.parts.filter(Boolean);
}

type Split = { odd: number; parts: string[] };
/** `odd` covers the finished groups. The first one can still grow. */
const oddness = ({ odd, parts }: Split) => odd + ODD[parts[0]!.length]!;
const byOddness = (a: Split, b: Split) => oddness(a) - oddness(b);

function groups(code: string): string[] {
  const written = code.split(" ");
  // A phone number keeps the groups it was written in, unless they cut a repeat in two.
  const [country, ...local] = code.startsWith("+") ? written : ["", ...written];
  if (local.some((group, index) => group.at(-1) === local[index + 1]?.[0]))
    return groups([country, local.join("")].join(" ").trim());
  return written.flatMap((group) =>
    group.match(PARTS)!.flatMap((part) => {
      const [sign = ""] = part.match(/^[-+]/u) ?? [];
      const rest = part.slice(sign.length);
      const [first, ...others] =
        /[A-Z]/u.test(rest) || rest.length <= 3 ? [rest] : digitGroups(rest);
      return [sign + first].concat(others);
    }),
  );
}

function isCode(token: string): boolean {
  const digits = token.replaceAll(/\D/gu, "").length;
  if (token.length > MAX_CODE_CHARS || DATE.test(token)) return false;
  if (/[A-Z]/u.test(token)) return digits >= 3;
  if (token.includes(" ")) return digits >= 8;
  return digits >= 6 || (token.startsWith("0") && digits >= 4);
}

/** `text` with the exact words for each code beside it. Prices, sizes, dates and links are left alone. */
export function withSpokenCodes(text: string, language?: VoiceLocale): string {
  const { label, words } = SPOKEN[resolveVoiceLocale(language)];
  return text.replaceAll(TOKENS, (match, code: string | undefined) => {
    if (!code || !isCode(code)) return match;
    const said = groups(code).map((group) =>
      [...group].map((character) => words[character] ?? character).join(" "),
    );
    return `${code} (${label}: ${said.join(", ")})`;
  });
}
