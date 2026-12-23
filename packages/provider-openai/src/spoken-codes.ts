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
    },
  },
};

/** Web and email addresses, and paths. Codes inside them are not read out on their own. */
const ADDRESS = String.raw`(?<!\S)\S*(?:://|@|/)\S*`;
/** A phone number, or a run of capitals, digits and hyphens. Not an amount, or part of a longer word. */
const CODE = String.raw`(?<![\p{L}\p{N}_.,+-]|[€$£] ?)(?:\+?\d{2,4}(?: \d{2,4}){2,4}|\+\d{1,3} ?\d{6,12}|[A-Z0-9]+(?:-[A-Z0-9]+)*)(?![\p{L}\p{N}_%€$£]|[.,:-]\d| ?(?:€|%|EUR\b|euros?\b))`;
const TOKENS = new RegExp(`${ADDRESS}|(${CODE})`, "gu");
const DATE = /^(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}-\d{1,2}-\d{2,4})$/u;
const MAX_CODE_CHARS = 20;
/** The short groups a person dictates in: 007, 452, 18 or 3CG, 5172, B0. One even run sounds robotic. */
const GROUPS = /-?\d?[A-Z]+(?:\d(?!\d))?|[-+]?\d{3}(?=\d{2})|[-+]?\d+/gu;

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
    // Letters stay together: spelled out, "R E S" loses its E in Spanish.
    const said = code.match(GROUPS)!.map((group) =>
      group
        .match(/[A-Z]+|./gu)!
        .map((part) => words[part] ?? part)
        .join(" "),
    );
    return `${code} (${label}: ${said.join(", ")})`;
  });
}
