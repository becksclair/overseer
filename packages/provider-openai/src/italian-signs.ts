import { resolveCallLanguage } from "@overseer/protocol";

const UNITS = "zero uno due tre quattro cinque sei sette otto nove".split(" ");
const TEENS =
  "dieci undici dodici tredici quattordici quindici sedici diciassette diciotto diciannove".split(
    " ",
  );
const TENS = "venti trenta quaranta cinquanta sessanta settanta ottanta novanta".split(" ");

/** Every number from zero to 999. Italians write each as one word: "trentatre", "centoventuno". */
const NUMBERS = new Map<string, string>(
  Array.from({ length: 1_000 }, (_, value) => [numberWord(value), String(value)]),
);
function numberWord(value: number): string {
  if (value >= 100) {
    const hundreds = Math.floor(value / 100);
    const rest = value % 100;
    return `${hundreds > 1 ? UNITS[hundreds]! : ""}cento${rest ? numberWord(rest) : ""}`;
  }
  if (value >= 20) {
    const tens = TENS[Math.floor(value / 10) - 2]!;
    const unit = value % 10;
    // Ventuno and ventotto lose a vowel.
    return unit === 1 || unit === 8
      ? tens.slice(0, -1) + UNITS[unit]!
      : tens + (unit ? UNITS[unit]! : "");
  }
  return UNITS[value] ?? TEENS[value - 10]!;
}

/** Letter names of two words, then those that are no word of their own. */
const LETTERS: [string, string][] = [
  ["doppia vu", "W"],
  ["vu doppia", "W"],
  ["doppio vu", "W"],
  ["i lunga", "J"],
  ["i greca", "Y"],
  ...Object.entries({
    effe: "F",
    acca: "H",
    kappa: "K",
    cappa: "K",
    elle: "L",
    emme: "M",
    enne: "N",
    erre: "R",
    esse: "S",
    ics: "X",
    ipsilon: "Y",
    zeta: "Z",
  }),
];
/** These are also ordinary words or syllables, so they count only as "bi come Bologna". */
const SHORT_LETTERS: Record<string, string> = {
  bi: "B",
  ci: "C",
  di: "D",
  gi: "G",
  pi: "P",
  cu: "Q",
  qu: "Q",
  ti: "T",
  vu: "V",
  vi: "V",
};

const word = (inner: string) => new RegExp(`(?<!\\p{L})(${inner})(?!\\p{L})`, "giu");
const LETTER_NAMES = new Map(LETTERS);
const NAMED = word(LETTERS.map(([name]) => name.replace(" ", String.raw`\s+`)).join("|"));
const SPELLED = word(String.raw`${Object.keys(SHORT_LETTERS).join("|")}|\p{L}`);
const SPELLED_BY = new RegExp(`${SPELLED.source}\\s+come\\s+(?=\\p{L})`, "giu");
/** One letter long, but words unless a city follows. "È 4702" and "4702. E se arriva" have no E in the code. */
const LITTLE_WORDS: Record<string, string> = { è: "is", e: "and", a: "to", o: "or", i: "the" };
const LITTLE_WORD =
  /(?<!\p{L})[èÈ](?!\p{L})|(?<![\p{L}\d])(?:[eaoi]|[EAOI](?=\s+\p{Ll}))(?![\p{L}\d]|\s+como\s)/gu;
const OTHER_SIGNS = new Map([
  ["zeri", "zeros"],
  ["doppio", "double"],
  ["triplo", "triple"],
  ["trattino", "dash"],
]);

/**
 * Italian numbers and letters as the code readers know them: "bi come Bologna, tre zeri" becomes
 * "B como Bologna, 3 zeros". They already know English and Spanish, and "due" means something else
 * in English, so only a call in Italian goes through this.
 */
export function italianNumbers(text: string): string {
  return text
    .replace(NAMED, (name) => LETTER_NAMES.get(name.toLowerCase().replace(/\s+/gu, " ")) ?? name)
    .replace(
      SPELLED_BY,
      (_, letter: string) => `${SHORT_LETTERS[letter.toLowerCase()] ?? letter.toUpperCase()} como `,
    )
    .replace(/\p{L}+/gu, (said) => {
      const plain = said.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
      return NUMBERS.get(plain) ?? OTHER_SIGNS.get(plain) ?? said;
    });
}

/** `text` for `codesIn`, `misread` and `writtenCodes`, whatever language it was said in. */
export const readableSigns = (text: string, language?: string | null): string =>
  resolveCallLanguage(language) === "it-IT"
    ? italianNumbers(text).replace(LITTLE_WORD, (said) => LITTLE_WORDS[said.toLowerCase()]!)
    : text;

const DIGIT = `(?:${UNITS.join("|")})`;
const DICTATED = new RegExp(`(?<!\\p{L})(?:${DIGIT}[\\s,]+){2,}${DIGIT}(?!\\p{L})`, "giu");

/** Digits dictated one by one, written as the number they make, for a reviewer who compares codes. */
export const dictatedDigits = (text: string, language?: string | null): string =>
  resolveCallLanguage(language) === "it-IT"
    ? text.replace(DICTATED, (said) => italianNumbers(said).replace(/\D/gu, ""))
    : text;
