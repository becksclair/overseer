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
const ADDRESS = String.raw`\S*(?:://|@|/)\S*`;
/** A phone number in groups, or a run of capitals, digits and hyphens. */
const CODE = String.raw`(?<![\p{L}\p{N}_.,:+#-])(?:\+?\d{2,4}(?: \d{2,4}){2,4}|[A-Z0-9]+(?:-[A-Z0-9]+)*)(?![\p{L}\p{N}_%€$£]|[.,:-]\d| ?(?:€|%|EUR\b|euros?\b))`;
const TOKENS = new RegExp(`${ADDRESS}|(${CODE})`, "gu");
const MAX_CODE_CHARS = 20;

function isCode(token: string): boolean {
  const digits = token.replaceAll(/\D/gu, "").length;
  if (token.length > MAX_CODE_CHARS || /^\d{4}-\d{2}-\d{2}$/u.test(token)) return false;
  if (/[A-Z]/u.test(token)) return digits >= 3;
  if (token.includes(" ")) return digits >= 8;
  return digits >= 6 || (token.startsWith("0") && digits >= 4);
}

/** `text` with the exact words for each code beside it. Prices, sizes, dates and links are left alone. */
export function withSpokenCodes(text: string, language?: VoiceLocale): string {
  const { label, words } = SPOKEN[resolveVoiceLocale(language)];
  return text.replaceAll(TOKENS, (match, code: string | undefined) => {
    if (!code || !isCode(code)) return match;
    const said = [...code.replaceAll(" ", "")].map((character) => words[character] ?? character);
    return `${code} (${label}: ${said.join(" ")})`;
  });
}
