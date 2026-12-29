import { resolveCallLanguage, type CallLanguage } from "@overseer/protocol";

/**
 * GPT-Live can garble a code it reads from a block of digits: `00745218` came out as "007451218",
 * while its own transcript still showed the right number. Read from words, it says every digit.
 */
const SPOKEN: Record<
  CallLanguage,
  { label: string; words: Record<string, string>; spelled: (name: string, word: string) => string }
> = {
  en: {
    label: "say it as",
    spelled: (name, word) => `${name} for ${word}`,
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
      "/": "slash",
    },
  },
  // A label that is itself a number, such as "uno a uno", gets read out as part of the code.
  "es-ES": {
    label: "se dice así",
    spelled: (name, word) => `${name} de ${word}`,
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
      "/": "barra",
      // Left as letters, "RES" is said as a word and heard as "tres".
      ...Object.fromEntries(
        "A a,B be,C ce,D de,E e,F efe,G ge,H hache,I i,J jota,K ka,L ele,M eme,N ene,O o,P pe,Q cu,R erre,S ese,T te,U u,V uve,W uve doble,X equis,Y i griega,Z zeta"
          .split(",")
          .map((entry) => [entry[0]!, entry.slice(2)]),
      ),
    },
  },
  "it-IT": {
    label: "si dice così",
    spelled: (name, word) => `${name} come ${word}`,
    words: {
      "0": "zero",
      "1": "uno",
      "2": "due",
      "3": "tre",
      "4": "quattro",
      "5": "cinque",
      "6": "sei",
      "7": "sette",
      "8": "otto",
      "9": "nove",
      "-": "trattino",
      "+": "più",
      "/": "barra",
      ...Object.fromEntries(
        "A a,B bi,C ci,D di,E e,F effe,G gi,H acca,I i,J i lunga,K kappa,L elle,M emme,N enne,O o,P pi,Q cu,R erre,S esse,T ti,U u,V vu,W doppia vu,X ics,Y ipsilon,Z zeta"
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

const byInitial = (words: string) =>
  new Map(words.split(" ").map((word) => [plainLetter(word[0]!), word]));
const plainLetter = (letter: string) => letter.normalize("NFD")[0]!;
/**
 * A word for each letter that a phone line turns into another: said bare, GTC came out as GPC and
 * MNF as MNS. With its word beside it, the letter survives even when its own name does not.
 */
const LETTER_WORDS: Record<CallLanguage, Map<string, string>> = {
  en: byInitial(
    "Bravo Charlie Delta Echo Foxtrot Golf Mike November Papa Sierra Tango Victor Zulu",
  ),
  "es-ES": byInitial(
    "Barcelona Cáceres Dinamarca España Francia Granada Kilo Madrid Navarra París Sevilla Toledo Valencia Washington",
  ),
  // The cities every Italian spells with.
  "it-IT": byInitial(
    "Bologna Como Domodossola Empoli Firenze Genova Milano Napoli Palermo Savona Torino Venezia",
  ),
};

/**
 * The other letters come through on their own, but not between words: "H, B for Bravo" was heard as
 * "H for Bravo", and "K, P for Papa" as "K for Papa". So a code that is mostly letters has a word
 * for each of them.
 */
const OTHER_WORDS: Record<CallLanguage, Map<string, string>> = {
  en: byInitial(
    "Alpha Hotel India Juliet Kilo Lima Oscar Quebec Romeo Uniform Whiskey X-ray Yankee",
  ),
  "es-ES": byInitial(
    "Ávila Huelva Italia Jaén Lugo Oviedo Quito Roma Uruguay Xilófono Yate Zaragoza",
  ),
  "it-IT": byInitial(
    "Ancona Hotel Imola Jolly Kursaal Livorno Otranto Quarto Roma Udine Washington Xilofono York Zara",
  ),
};

/** Web and email addresses, and paths. Codes inside them are not read out on their own. */
const ADDRESS = String.raw`(?<!\S)\S*(?:://|@|/)\S*`;
/** An invisible sign that holds a marked code together where it is written with a space. */
const JOINER = "\u2060";
/** Not an amount, or part of a longer word or code. */
const STARTS = String.raw`(?<![\p{L}\p{N}_.,+${JOINER}-]|[€$£] ?)`;
const ENDS = String.raw`(?![\p{L}\p{N}_%€$£]| ?${JOINER}|[.,:]\d|-[\p{L}\d]| ?(?:€|%|EUR\b|euros?\b))`;
/** A phone number, or a run of capitals, digits and hyphens. */
const CODE = String.raw`${STARTS}(?:\+?\d{2,4}(?: \d{2,4}){2,4}|\+\d{1,3} ?\d{6,12}|[A-Z0-9]+(?:-[A-Z0-9]+)*)${ENDS}`;
const TOKENS = new RegExp(`${ADDRESS}|(${CODE})`, "gu");
const DATE = /^(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}-\d{1,2}-\d{2,4})$/u;
const MAX_CODE_CHARS = 20;
const PARTS = /-?\d?[A-Z]+(?:\d(?!\d))?|[-+]?\d+|\//gu;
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

/** A group as it is said. A letter with its word stands on its own: "five, B for Bravo". */
function aloud(group: string, locale: CallLanguage, lettered: boolean): string {
  const { words, spelled } = SPOKEN[locale];
  let said = "";
  let apart = false;
  for (const character of group) {
    const name = words[character] ?? character;
    const word =
      LETTER_WORDS[locale].get(character) ??
      (lettered ? OTHER_WORDS[locale].get(character) : undefined);
    if (said) said += word || apart ? ", " : " ";
    said += word ? spelled(name, word) : name;
    apart = word !== undefined;
  }
  return said;
}

/** `text` with the exact words for each code beside it. Prices, sizes, dates and links are left alone. */
export function withSpokenCodes(text: string, language?: CallLanguage): string {
  const locale = resolveCallLanguage(language);
  return text.replaceAll(TOKENS, (match, code: string | undefined, at: number) =>
    code && isCode(code) ? withWords(text, at, code, code, locale) : match,
  );
}

/**
 * The same for `codes` only, however they are written. A booking reference can be nothing but
 * letters, or read like a word, so whoever wrote the text has to say which ones are codes.
 */
export function withMarkedCodes(
  text: string,
  codes: readonly string[],
  language?: CallLanguage,
): string {
  // A sign without a name would be left out, and the words would then be another code.
  const signs = new Map(
    codes.flatMap((code): [string, string][] => {
      const plain = /^#?((?:\+(?=\d))?[A-Z0-9]+(?:[ /-][A-Z0-9]+)*)$/u.exec(
        code.toUpperCase(),
      )?.[1];
      return plain ? [[code, plain.replaceAll("/", " / ")]] : [];
    }),
  );
  if (!signs.size) return text;
  const locale = resolveCallLanguage(language);
  // The longest first, so that a code inside another one does not cut it in two.
  const written = [...signs.keys()]
    .toSorted((a, b) => b.length - a.length)
    .map((code) => code.replace("+", String.raw`\+`))
    .join("|");
  const marked = new RegExp(String.raw`(?<!\S)\S*(?:://|@)\S*|${STARTS}(${written})${ENDS}`, "gu");
  return text.replaceAll(marked, (match, code: string | undefined, at: number) =>
    code
      ? withWords(text, at, code, signs.get(code)!, locale).replace(code, (found) =>
          found.replaceAll(" ", ` ${JOINER}`),
        )
      : match,
  );
}

/** `code`, found in `text` at `at`, and how to say its `signs`, unless that already follows it. */
function withWords(
  text: string,
  at: number,
  code: string,
  signs: string,
  locale: CallLanguage,
): string {
  const { label } = SPOKEN[locale];
  if (text.startsWith(` (${label}: `, at + code.length)) return code;
  const letters = signs.replaceAll(/[^A-Z]/gu, "");
  const lettered =
    letters.length > signs.replaceAll(/\D/gu, "").length &&
    [...letters].some((letter) => LETTER_WORDS[locale].has(letter));
  const said = groups(signs).map((group) => aloud(group, locale, lettered));
  return `${code} (${label}: ${said.join(", ")})`;
}
