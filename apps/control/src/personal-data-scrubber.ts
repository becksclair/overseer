/**
 * Deterministic daemon-side scrubber applied before personal data reaches an `external_phone`
 * model. Strips forbidden Markdown sections physically and redacts financial, identity, and
 * credential secrets without corrupting benign scheduling, address, or preference text.
 */

export const REDACTED_PLACEHOLDER = "[REDACTED]";

export const DEFAULT_FORBIDDEN_MARKDOWN_SECTIONS = [
  "Banking",
  "Key Accounts",
  "Additional Info in Vaultwarden",
  "Documents",
] as const;

export type PersonalDataScrubOptions = {
  /** Strip forbidden Markdown headings and all nested content before regex scrubbing. */
  stripForbiddenSections?: boolean;
  /** Override or extend the default forbidden Markdown heading titles (case-insensitive). */
  forbiddenSections?: readonly string[];
  /** Extra literal secrets (for example an active phone passphrase) to redact everywhere. */
  extraSecrets?: readonly string[];
  /**
   * For text that goes to a call the assistant places: the codes that whoever asked for it named as
   * those of its matter. They stay, whatever they are labeled, and so does a one-time code that
   * stands alone. What is redacted takes only the secret, and not the rest of its line.
   */
  matterCodes?: readonly string[];
  /**
   * For the same: whether details of a card stand in what this text belongs to, so that a short code
   * can be one of them. Without it, the text itself tells.
   */
  isNearCard?: boolean;
  /**
   * For what the owner reads of a call: the cards that were talked of on it, besides those in the
   * text itself. Codes, account numbers and identity numbers that were said there stay, and so does
   * a date if there was no card.
   */
  reportOf?: ReturnType<typeof cardsIn>;
  /** Optional additional daemon-side scrubber callback (for example passphrase scrubbing). */
  extraScrubber?: (text: string) => string;
};

export type PersonalDataScrubResult = {
  text: string;
  strippedSections: string[];
  redactionCount: number;
};

/** Official ISO 13616 IBAN lengths by two-letter country code. */
const IBAN_LENGTH_BY_COUNTRY: Readonly<Record<string, number>> = {
  AD: 24,
  AE: 23,
  AL: 28,
  AT: 20,
  AZ: 28,
  BA: 20,
  BE: 16,
  BG: 22,
  BH: 22,
  BR: 29,
  BY: 28,
  CH: 21,
  CR: 22,
  CY: 28,
  CZ: 24,
  DE: 22,
  DK: 18,
  DO: 28,
  EE: 20,
  EG: 29,
  ES: 24,
  FI: 18,
  FO: 18,
  FR: 27,
  GB: 22,
  GE: 22,
  GI: 23,
  GL: 18,
  GR: 27,
  GT: 28,
  HR: 21,
  HU: 28,
  IE: 22,
  IL: 23,
  IQ: 23,
  IS: 26,
  IT: 27,
  JO: 30,
  KW: 30,
  KZ: 20,
  LB: 28,
  LC: 32,
  LI: 21,
  LT: 20,
  LU: 20,
  LV: 21,
  LY: 25,
  MC: 27,
  MD: 24,
  ME: 22,
  MK: 19,
  MR: 27,
  MT: 31,
  MU: 30,
  NL: 18,
  NO: 15,
  PK: 24,
  PL: 28,
  PS: 29,
  PT: 25,
  QA: 29,
  RO: 24,
  RS: 22,
  SA: 24,
  SC: 31,
  SD: 18,
  SE: 24,
  SI: 19,
  SK: 24,
  SM: 27,
  ST: 25,
  SV: 28,
  TL: 23,
  TN: 24,
  TR: 26,
  UA: 29,
  VA: 22,
  VG: 24,
  XK: 20,
};

// Strictly linear O(n) CommonMark heading and fence patterns (only up to 3 ASCII spaces, never tabs).
const ATX_HEADING_RE = /^ {0,3}(#{1,6})[ \t\u00A0]+(.+)$/;
export const SETEXT_UNDERLINE_RE = /^ {0,3}(={2,}|-{2,})[ \t]*$/;
/** One character is enough to underline a heading. Only the search for private sections needs that. */
const PRIVATE_UNDERLINE_RE = /^ {0,3}(=+|-+)[ \t]*$/;
const FRONT_MATTER_LINE_RE = /^(?:\s*$|\s+[^\s#]|-\s|[^\s#][^:]*:(?:\s|$))/;
const FRONT_MATTER_KEY_RE = /^[^\s-]/;
/** Lines that open and close out of sight, which run to the end of the note when left open. */
const HIDDEN_BLOCK_PATTERNS = [
  /<!--[\s\S]*?(?:-->|$)/g,
  /%%[\s\S]*?(?:%%|$)/g,
  /<pre\b[\s\S]*?(?:<\/pre>|$)/gi,
];
const NON_SETEXT_CANDIDATE_RE = /^(?: {4}|\t| {0,3}(?:>|[-*+][ \t]|\d{1,9}[.)][ \t]))/;

function isThematicBreakLine(line: string): boolean {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i++;
  if (i >= line.length) return false;
  const marker = line[i]!;
  if (marker !== "-" && marker !== "*" && marker !== "_") return false;
  let count = 0;
  for (; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === marker) count++;
    else if (ch !== " " && ch !== "\t") return false;
  }
  return count >= 3;
}
const BACKTICK_OPEN_FENCE_RE = /^ {0,3}(`{3,})([^`]*)$/;
const TILDE_OPEN_FENCE_RE = /^ {0,3}(~{3,})(.*)$/;
const CLOSE_FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;

const TOKEN_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bpk_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bop:\/\/[^\s"'`<>)}\]]+/g,
];

const BEARER_TOKEN_RE = /\b(Bearer)[ \t]+[A-Za-z0-9._~+/-]{8,}=*/gi;

// Unicode horizontal whitespace (\t + all \p{Zs} spaces like NBSP \u00A0, narrow NBSP \u202F, thin space) and dashes.
const HSPACE_OR_DASH =
  "[ \\t\\u00A0\\u1680\\u2000-\\u200A\\u202F\\u205F\\u3000\\u2010-\\u2015\\u2212-]";
const HSPACE_OR_DASH_CHAR_RE =
  /[ \t\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\u2010-\u2015\u2212-]/;
const HSPACE_OR_DASH_GLOBAL_RE =
  /[ \t\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\u2010-\u2015\u2212-]+/g;

// Disjoint compact vs separator-delimited IBAN branches (linear time, zero exponential backtracking).
const IBAN_BODY_PATTERN = `[A-Za-z]{2}\\d{2}(?:[A-Za-z0-9]{11,30}|${HSPACE_OR_DASH}[A-Za-z0-9]{11,30}|[A-Za-z0-9]{0,8}(?:${HSPACE_OR_DASH}[A-Za-z0-9]{1,8}){2,10})`;
const LABELED_IBAN_RE = new RegExp(
  `\\b(IBAN)[*_\`"']{0,3}[ \\t\\u00A0]*[:=#-]?[ \\t\\u00A0]*[*_\`"']{0,3}[ \\t\\u00A0]*${IBAN_BODY_PATTERN}\\b`,
  "gi",
);
const SPANISH_IBAN_RE = new RegExp(`\\bES\\d{2}(?:${HSPACE_OR_DASH}?\\d{4}){5}\\b`, "gi");
const GENERAL_IBAN_CANDIDATE_RE = new RegExp(`\\b(${IBAN_BODY_PATTERN})\\b`, "g");

const CARD_CANDIDATE_RE = new RegExp(
  `(?<![+\\w])(\\d(?:${HSPACE_OR_DASH}?\\d){12,18})(?!\\w)`,
  "g",
);
const LABELED_CARD_RE = new RegExp(
  `\\b((?:credit|debit|payment|bank)?[ \\t]*card(?:[ \\t]+(?:no\\.?|num(?:ber)?|#))?|tarjeta(?:[ \\t]+(?:de[ \\t]+(?:cr[eé]dito|d[eé]bito))?)?)([*_\`"']{0,3}[ \\t\\u00A0]*[:=#-]?[ \\t\\u00A0]*[*_\`"']{0,3}[ \\t\\u00A0]*)\\d(?:${HSPACE_OR_DASH}?\\d){12,18}\\b`,
  "gi",
);

const LABELED_CVV_RE =
  /\b(cvv2?|cvc2?|cid|security[ \t]+code|card[ \t]+code|c[oó]digo[ \t]+de[ \t]+seguridad)[*_`"']{0,3}[ \t]*[:=#-]?[ \t]*[*_`"']{0,3}[ \t]*\d{3,4}\b/gi;
const LABELED_EXPIRY_RE =
  /\b(exp(?:iry|iration|ires)?(?:[ \t]+date)?|valid[ \t]+thru|caducidad)[*_`"']{0,3}[ \t]*[:=#-]?[ \t]*[*_`"']{0,3}[ \t]*(?:0?[1-9]|1[0-2])[ \t]*[/-][ \t]*(?:\d{2}|\d{4})\b/gi;
const LABELED_PIN_SEPARATOR_RE =
  /\b(pin(?:[ \t]+code)?|c[oó]digo[ \t]+pin|clave[ \t]+pin)[*_`"']{0,3}[ \t]*[:=#-][ \t]*[*_`"']{0,3}[ \t]*\d{4,8}\b/gi;
/** A PIN of one of these is no code that a place gives. */
const PRIVATE_PIN = "card|atm|sim|bank|debit|credit|phone|account|login";
/** Between two words of a label, either of which can be marked up. */
const LABEL_GAP = "[*_`\"' \\t]{1,8}";
const LABELED_PIN_CONTEXT_RE = new RegExp(
  `((?:^|[\\r\\n([,;|])[ \\t]*(?:[-*][ \\t]+)?|\\b(?:${PRIVATE_PIN})${LABEL_GAP})[*_\`"']{0,3}(pin(?:[ \\t]+code)?|c[oó]digo[ \\t]+pin|clave[ \\t]+pin)[*_\`"']{0,3}[ \\t]*[:=#-]?[ \\t]*[*_\`"']{0,3}[ \\t]*\\d{4,8}\\b`,
  "gi",
);

// Spanish DNI: 8 digits (optional dots `12.345.678`) + check letter from TRWAGMYFPDXBNJZSQVHLCKE.
const SPANISH_DNI_RE = new RegExp(
  `\\b(?:\\d{8}|\\d{2}\\.\\d{3}\\.\\d{3})(?:${HSPACE_OR_DASH}?[A-HJ-NP-TV-Za-hj-np-tv-z]|[ \\t\\u00A0]+[A-HJ-NP-TV-Z])\\b`,
  "g",
);
// Spanish NIE: X/Y/Z + 7 digits + check letter.
const SPANISH_NIE_RE = new RegExp(
  `\\b[XYZxyz]${HSPACE_OR_DASH}?\\d{7}${HSPACE_OR_DASH}?[A-HJ-NP-TV-Za-hj-np-tv-z]\\b`,
  "g",
);

// Labeled government IDs; replacer requires at least one digit inside the matched ID token so prose is untouched.
const LABELED_GOV_ID_RE =
  /\b(passport(?:[ \t]+(?:no\.?|num(?:ber)?|#))?|pasaporte(?:[ \t]+(?:n[º°]?|n[uú]m(?:ero)?))?|nif|cif|nss|n[uú]mero[ \t]+de[ \t]+seguridad[ \t]+social|seguridad[ \t]+social|social[ \t]+security(?:[ \t]+(?:no\.?|num(?:ber)?|#))?|ssn|dni|nie)[*_`"']{0,3}[ \t]*[:=#-]?[ \t]*[*_`"']{0,3}[ \t]*([A-Za-z]{1,4}[ \t-]\d{4,12}|\d{2}\/\d{6,10}\/\d{2}|[A-Za-z0-9][A-Za-z0-9./-]{4,24}|(?:\d[ \t-]?){6,14}\d)\b/gi;

const UNAMBIGUOUS_SECRET_LABEL =
  "password|passwd|passphrase|contrase[nñ]a|clave|secret(?:[ \\t_-]+key)?|api[ \\t_-]?key|api[ \\t_-]?token|access[ \\t_-]?token|refresh[ \\t_-]?token|auth[ \\t_-]?token|private[ \\t_-]?key|client[ \\t_-]?secret|recovery[ \\t_-]?codes?|backup[ \\t_-]?codes?|mfa(?:[ \\t_-]+(?:backup[ \\t_-]?)?codes?)?|otp(?:[ \\t_-]+(?:backup[ \\t_-]?)?codes?)?|2fa(?:[ \\t_-]+(?:backup[ \\t_-]?)?codes?)?|totp(?:[ \\t_-]+(?:secret|code))?|verification[ \\t_-]+code|c[oó]digo[ \\t]+de[ \\t]+verificaci[oó]n|seed[ \\t_-]?phrase|master[ \\t_-]?key|vault[ \\t_-]?key";

// Markdown table cells with lookahead trailing pipe so adjacent cells on one row are both redacted.
const identifiers = "|iban|dni|nie|passport|pasaporte|nss|nif|ssn";
const markdownSecrets = (ids: string) =>
  new RegExp(
    `(\\|[ \\t]*[*_\`"']{0,3}(?:${UNAMBIGUOUS_SECRET_LABEL}|pass|pin|cvv2?|cvc2?${ids})[*_\`"']{0,3}[ \\t]*\\|[ \\t]*)(?![ \\t]*\uE000)[^|\\r\\n]+?(?=[ \\t]*\\|)`,
    "gi",
  );

// JSON-style quoted key/value pairs: `"password": "hunter2"`, `"pin": 4321`, `"cvv": "123"`
const jsonSecrets = (ids: string) =>
  new RegExp(
    `(["'](?:${UNAMBIGUOUS_SECRET_LABEL}|pass|pin|cvv2?|cvc2?${ids})["'][ \\t]*:[ \\t]*)(?!["']\uE000)(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|\\d{3,19})`,
    "gi",
  );

const credentialFields = { table: markdownSecrets(""), json: jsonSecrets("") };
const privateFields = { table: markdownSecrets(identifiers), json: jsonSecrets(identifiers) };

const LABELED_SECRET_LINE_RE = new RegExp(
  `\\b(${UNAMBIGUOUS_SECRET_LABEL})[*_\`"']{0,3}[ \\t]*[:=][*_\`"']{0,3}[ \\t]*[^\\r\\n]+`,
  "gi",
);

const LABELED_PASS_LINE_RE =
  /((?:^|[\r\n([,;|])[ \t]*(?:[-*][ \t]+)?|\b(?:account|login|wifi|wi-fi|email|router|vault|admin)[ \t]+)[*_`"']{0,3}(pass)[*_`"']{0,3}[ \t]*[:=][*_`"']{0,3}[ \t]*[^\r\n]+/gi;

/** The same labels, up to where the secret begins. */
const SECRET_BEGINS_RE = new RegExp(
  `\\b(?:${UNAMBIGUOUS_SECRET_LABEL}|pass(?<=(?:(?:^|[\\r\\n([,;|])[ \\t]{0,8}(?:[-*][ \\t]{1,8})?|\\b(?:account|login|wifi|wi-fi|email|router|vault|admin)[ \\t]{1,8})[*_\`"']{0,3}pass))[*_\`"']{0,3}[ \\t]*[:=](?![*_\`"' \\t]*\\[REDACTED\\])[*_]{0,3}[ \\t]*[*_]{0,3}(?=[^\\r\\n])`,
  "gi",
);
/** A whole list of words or codes can stand after these. */
const SECRET_LIST_RE = /^(?:recovery|backup|seed)|codes\W*$/i;
/** "17", "17:00", "5pm", "3rd", "€20", "12/06/27": no part of a password that came before it. */
const ORDINARY_FIGURE_RE =
  /^[€$£]?\d{1,2}(?:[:.,h]\d{2})?(?:h|am|pm|st|nd|rd|th|[ºª€$£])?$|^\d{1,2}[/-]\d{1,2}(?:[/-]\d+)?$/iu;

const MULTILINE_CODES_HEADER_RE =
  /^ {0,3}(?:#{1,6}[ \t]+|[-*][ \t]+)?[*_`]{0,3}(?:recovery|backup|mfa(?:[ \t]+backup)?|otp(?:[ \t]+backup)?|2fa(?:[ \t]+backup)?)[ \t]+codes?[*_`]{0,3}[ \t]*:?[ \t]*$/i;
const MULTILINE_CODE_ITEM_RE =
  /^([ \t]*(?:[-*][ \t]+)?)(?:[*_`]{0,2}[A-Za-z0-9]{3,}(?:[ \t-][A-Za-z0-9]{3,})*[*_`]{0,2})[ \t]*$/;

const SENSITIVE_OBJECT_KEY_RE =
  /(?:^|[_-])(?:password|passwd|passphrase|pass|pin|cvv2?|cvc2?|secret|api[_-]?key|private[_-]?key|client[_-]?secret|(?:access|refresh|auth|api|bearer|session|oauth|csrf|secret|private)[_-]?token|iban|dni|nie|passport|pasaporte|ssn|nif|nss|otp(?:[_-]?code)?|totp(?:[_-]?(?:secret|code))?|2fa(?:[_-]?code)?|mfa(?:[_-]?code)?|recovery(?:[_-]?codes?)?|backup[_-]?codes?|card[_-]?number|expiry|expiration|seed[_-]?phrase|master[_-]?key|vault[_-]?key)(?:$|[_-])|^token$/i;

function isSensitiveObjectKey(key: string): boolean {
  // Normalize camelCase / PascalCase into snake_case so keys like `userPassword`, `accessToken`, `cardCvv` match.
  const snake = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  return SENSITIVE_OBJECT_KEY_RE.test(snake);
}

function stripClosingAtxHashes(title: string): string {
  let end = title.length;
  while (end > 0) {
    const ch = title[end - 1]!;
    if (ch === " " || ch === "\t" || ch === "\u00A0") end--;
    else break;
  }
  let hashStart = end;
  while (hashStart > 0 && title[hashStart - 1] === "#") hashStart--;
  if (hashStart < end && hashStart > 0) {
    const before = title[hashStart - 1]!;
    if (before === " " || before === "\t" || before === "\u00A0") {
      end = hashStart - 1;
      while (end > 0) {
        const ch = title[end - 1]!;
        if (ch === " " || ch === "\t" || ch === "\u00A0") end--;
        else break;
      }
    }
  }
  return title.slice(0, end).trim();
}

function stripTrailingBlockIdLinear(value: string): string {
  let end = value.length;
  while (end > 0 && /\s/.test(value[end - 1]!)) end--;
  let caret = end;
  while (caret > 0 && /[A-Za-z0-9-]/.test(value[caret - 1]!)) caret--;
  if (caret < end && caret > 1 && value[caret - 1] === "^" && /\s/.test(value[caret - 2]!)) {
    end = caret - 2;
    while (end > 0 && /\s/.test(value[end - 1]!)) end--;
  }
  return value.slice(0, end);
}

function stripTrailingColonsLinear(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === ":") end--;
  return value.slice(0, end);
}

export function normalizeMarkdownHeadingTitle(raw: string): string {
  const cleaned = raw
    // Strip zero-width characters and normalize non-breaking spaces.
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\u00A0/g, " ")
    // Unwrap Markdown links `[text](url)` and Obsidian wikilinks `[[target|alias]]` / `[[target]]` without O(n^2) backtracking.
    .replace(/\[([^[\]]+)\]\([^()]*\)/g, "$1")
    .replace(/\[\[([^[\]|]+)\|([^[\]]+)\]\]/g, "$2")
    .replace(/\[\[([^[\]]+)\]\]/g, "$1")
    // Strip inline HTML tags, Obsidian highlights, and emphasis.
    .replace(/<[^<>]*>/g, "")
    .replace(/==/g, "")
    .replace(/[*_`~]/g, "");

  return (
    stripTrailingColonsLinear(stripTrailingBlockIdLinear(cleaned))
      // Strip leading emoji/pictographs/symbols often used in Obsidian headings.
      .replace(/^[\p{Extended_Pictographic}\p{Emoji_Presentation}\p{So}\uFE0F\u200D\s]+/gu, "")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase()
  );
}

export function isPlainSetextHeadingCandidate(line: string): boolean {
  return (
    line.trim().length > 0 &&
    !ATX_HEADING_RE.test(line) &&
    !NON_SETEXT_CANDIDATE_RE.test(line) &&
    !isThematicBreakLine(line) &&
    !matchOpeningFence(line)
  );
}

function matchForbiddenHeading(
  normalized: string,
  forbidden: ReadonlyMap<string, string>,
): string | undefined {
  const exact = forbidden.get(normalized);
  if (exact !== undefined) return exact;
  // Any separator after the name leaves it private, as in "Banking — Spain" or "Documents & IDs".
  for (const [name, canonical] of forbidden)
    if (normalized.startsWith(name) && /^\s*[^\p{L}\p{N}\s]/u.test(normalized.slice(name.length)))
      return canonical;
  return undefined;
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return false;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function matchesKnownCardPrefix(digits: string): boolean {
  return (
    /^4\d{12}(?:\d{3})?(?:\d{3})?$/.test(digits) || // Visa (13, 16, 19)
    /^(?:5[1-5]\d{14}|2(?:22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720)\d{12})$/.test(digits) || // Mastercard (16)
    /^3[47]\d{13}$/.test(digits) || // Amex (15)
    /^6(?:011\d{12}|5\d{14}|4[4-9]\d{13})$/.test(digits) || // Discover (16)
    /^3(?:0[0-5]|[68]\d)\d{11}$/.test(digits) || // Diners Club (14)
    /^35(?:2[89]|[3-8]\d)\d{12}$/.test(digits) || // JCB (16)
    /^(?:5018|5020|5038|5893|6304|6759|676[1-3])\d{8,15}$/.test(digits) || // Maestro (12-19)
    /^62\d{14,17}$/.test(digits) // UnionPay (16-19)
  );
}

/** Standard grouped 4-4-4-4 / 4-6-5 Visa, Mastercard, or Amex formatting (even for synthetic test cards). */
const FORMATTED_VISA_RE = new RegExp(
  `^4\\d{3}${HSPACE_OR_DASH}\\d{4}${HSPACE_OR_DASH}\\d{4}${HSPACE_OR_DASH}\\d{4}$`,
);
const FORMATTED_MC_RE = new RegExp(
  `^(?:5[1-5]\\d{2}|2(?:22[1-9]|2[3-9]\\d|[3-6]\\d{2}|7[01]\\d|720))${HSPACE_OR_DASH}\\d{4}${HSPACE_OR_DASH}\\d{4}${HSPACE_OR_DASH}\\d{4}$`,
);
const FORMATTED_AMEX_RE = new RegExp(`^3[47]\\d{2}${HSPACE_OR_DASH}\\d{6}${HSPACE_OR_DASH}\\d{5}$`);

function isFormattedMajorCard(raw: string): boolean {
  return FORMATTED_VISA_RE.test(raw) || FORMATTED_MC_RE.test(raw) || FORMATTED_AMEX_RE.test(raw);
}

function findValidIsoIbanPrefixEnd(candidate: string): number {
  const country = candidate.slice(0, 2).toUpperCase();
  const expectedLength = IBAN_LENGTH_BY_COUNTRY[country];
  if (expectedLength === undefined) return -1;

  let alnumCount = 0;
  let digitCount = 0;
  let endIndex = -1;
  for (let i = 0; i < candidate.length; i++) {
    const ch = candidate[i]!;
    if (HSPACE_OR_DASH_CHAR_RE.test(ch)) continue;
    alnumCount++;
    if (ch >= "0" && ch <= "9") digitCount++;
    if (alnumCount === expectedLength) {
      endIndex = i + 1;
      break;
    }
  }
  if (endIndex === -1 || digitCount < 8) return -1;
  // Require a clean token boundary immediately after the IBAN's exact ISO length.
  if (endIndex < candidate.length) {
    const next = candidate[endIndex]!;
    if (!HSPACE_OR_DASH_CHAR_RE.test(next)) return -1;
  }
  return endIndex;
}

/** What can belong to the word before it, if that is a password or a code. */
const isCodeLike = (word: string) =>
  (/\d/.test(word) && !ORDINARY_FIGURE_RE.test(word)) || /^[A-Z\d]{3,}(?:-[A-Z\d]+)+$/.test(word);

const withoutEndSigns = (word: string) => {
  let end = word.length;
  while (end > 0 && ".,;:)]".includes(word[end - 1]!)) end -= 1;
  return word.slice(0, end);
};

/**
 * How much of `line` is the secret that it begins with. One with a figure ends where ordinary words
 * begin. Words alone go on to the end of the sentence, since a password can be made of them.
 */
function secretLength(line: string): number {
  const quote = /^["'`]/.exec(line)?.[0];
  const closing = quote ? line.indexOf(quote, 1) : -1;
  if (closing > 0) return closing + 1;
  // "7 3 9"
  const figures = /^\d(?:[ -]\d){2,}(?!\w)/.exec(line);
  if (figures) return figures[0].length;

  let end = 0;
  for (const { 0: whole, index } of line.matchAll(/\S+/g)) {
    const word = withoutEndSigns(whole);
    const isSecret = end
      ? isCodeLike(word)
      : /\d/.test(word) && (word.length > 3 || word.startsWith("\uE000"));
    if (!isSecret) break;
    end = index + word.length;
    if (word.length < whole.length) {
      // "480216, 593027"
      const next = /^\S+/.exec(line.slice(index + whole.length).trimStart())?.[0] ?? "";
      const isMore = /[,;]$/.test(whole)
        ? next.length > 2 && isCodeLike(withoutEndSigns(next))
        : /\d{4}/.test(next);
      if (!isMore) break;
    }
  }
  if (end) return end;
  const stop = line.search(/[.;](?=\s)|\s[—–]\s/);
  return stop < 0 ? withoutEndSigns(line).length : stop;
}

/** Redacts each password and key, and leaves what else its line says, and the hidden codes. */
function redactSecrets(text: string): { text: string; count: number } {
  let kept = "";
  let count = 0;
  let from = 0;
  let lineEnd = -1;
  SECRET_BEGINS_RE.lastIndex = 0;
  for (let label; (label = SECRET_BEGINS_RE.exec(text));) {
    const begin = SECRET_BEGINS_RE.lastIndex;
    if (lineEnd < begin) lineEnd = begin + /^[^\r\n]*/.exec(text.slice(begin))![0].length;
    const line = text.slice(begin, lineEnd);
    const isList = SECRET_LIST_RE.test(label[0]);
    const secret = line.slice(0, Math.max(isList ? line.length : secretLength(line), 1));
    const parts = isList ? [secret] : secret.split(/(\s*\uE000\d+\uE000[.,;:]*\s*)/);
    kept += text.slice(from, begin);
    parts.forEach((part, index) => {
      const isSecret = index % 2 === 0 && isCode(part);
      if (isSecret) count += 1;
      kept += isSecret ? REDACTED_PLACEHOLDER : part;
    });
    from = begin + secret.length;
    SECRET_BEGINS_RE.lastIndex = from;
  }
  return { text: kept + text.slice(from), count };
}

function isCardNumber(match: string): boolean {
  const digits = match.replace(HSPACE_OR_DASH_GLOBAL_RE, "");
  // Skip `00`-prefixed international dialing sequences (e.g. `0034 912 345 674`).
  if (digits.length < 13 || digits.length > 19 || digits.startsWith("00")) return false;
  return (passesLuhn(digits) && matchesKnownCardPrefix(digits)) || isFormattedMajorCard(match);
}

const ONE_TIME_LABEL =
  "(?:otp|2fa|mfa|totp)(?:[ \\t_-]+code)?|verification[ \\t_-]+code|c[oó]digo[ \\t]+de[ \\t]+verificaci[oó]n";

const CARD_DETAILS = [
  LABELED_CARD_RE,
  new RegExp(`\\b(?:cvv|cvc)2?\\b|\\bcard${LABEL_GAP}(?:pin|verification|security)\\b`, "i"),
];

const blank = (match: string) => " ".repeat(match.length);

const replaceIbans = (text: string, replacement: (iban: string) => string) =>
  text.replace(GENERAL_IBAN_CANDIDATE_RE, (match) => {
    const end = Math.max(findValidIsoIbanPrefixEnd(match), 0);
    return (end ? replacement(match.slice(0, end)) : "") + match.slice(end);
  });

/** Whether `text` has details of a payment card. A date alone is none, since an offer expires too. */
export function hasCardDetails(text: string): boolean {
  // Some groups of an account number look like a card.
  const searched = replaceIbans(text, blank);
  return (
    CARD_DETAILS.some((detail) => searched.search(detail) >= 0) ||
    !!searched.match(CARD_CANDIDATE_RE)?.some(isCardNumber)
  );
}

/** The cards that were talked of in all that was said on a call. */
export const cardsIn = (said: string) => ({ hasCard: hasCardDetails(said) });

/** The codes, account numbers and identity numbers that `answer` has, which it gives on purpose. */
export function numbersGiven(answer: string): string[] {
  const figures = /(?<!\d[ -]?)\d(?:[ -]?\d){2,7}(?![ -]?\d)/gu;
  const numbers = [figures, SPANISH_DNI_RE, SPANISH_NIE_RE].flatMap<string>(
    (kind) => answer.match(kind) ?? [],
  );
  replaceIbans(answer, (iban) => `${numbers.push(iban)}`);
  for (const [, , number] of answer.matchAll(LABELED_GOV_ID_RE)) numbers.push(number!);
  return numbers.filter((number) => /\d/.test(number));
}

/** `code`, however it is grouped on its line. A brief keeps the groups together with a word joiner. */
const grouped = (code: string) =>
  [...code.replaceAll(/[\s-]/gu, "")].map(escapeRegExp).join("[ \\t\\u2060-]{0,2}");

const isCode = (code: string) => /[\p{L}\p{N}]/u.test(code);

/** `code` as `text` writes it, which is "48-02" for "4802". It is not in "948027". */
export const writtenCode = (code: string, text: string) =>
  isCode(code)
    ? new RegExp(`(?<!(?![ªº])[\\p{L}\\p{N}])${grouped(code)}(?![\\p{L}\\p{N}])`, "iu").exec(
        text,
      )?.[0]
    : undefined;

const MARKUP = "*_`\"'()\\[\\]{}«»|";
// "4802" is no code of its own in "4802-5930" or in "4802!harbour".
const CODE_BEGINS = `(?<=(?:^|[\\s:=])[${MARKUP}#]{0,3})`;
const CODE_ENDS = `(?=[${MARKUP}.,;:!?…]*(?:\\s|$))`;
/** One group of figures, with one gap at most. Beside a card, its own code can stand before a gap. */
const ONE_CODE = "\\d{4,8}|\\d{2,4}(?: \\u2060?|-)\\d{2,4}";
const ONE_CODE_NEAR_CARD = "\\d{5,8}";
/** With no other code right after it, on its line or the next. */
const loneOneTimeCode = (code: string) =>
  `(?<=\\b(?:${ONE_TIME_LABEL})[*_\`"' \\t:=#-]{0,12})(?:${code})(?=[${MARKUP}]{0,3}(?:[ \\t]*$|(?:[ \\t]*\\r?\\n|(?:[.;:!?]|[ \\t]+[—–-])[${MARKUP}]{0,3}(?:$|\\s))(?!\\s*\\S*\\d{3})|,?\\s+["'(]?\\p{L}+(?![\\p{L}\\p{N}-])))`;

const PLACE_PIN = `(?<!\\b(?:${PRIVATE_PIN})${LABEL_GAP})pin(?:[ \\t]+code)?`;
const SAID_CODE = "\\d(?:[ -]?\\d){2,7}";
/** What a place gives: "447", "4471, 5582", and after a label for a one-time code also "QF-3085". */
const saidCodes = (code: string) =>
  `(?:(?<=\\b(?:${ONE_TIME_LABEL}|${PLACE_PIN}|clave|security[ \\t]+code|c[oó]digo[ \\t]+de[ \\t]+seguridad)[*_\`"' \\t:=#-]{0,12})${code}(?:(?:[,/][ \\t]*|[ \\t]+)${code})*|(?<=\\b(?:${ONE_TIME_LABEL})[*_\`"' \\t]{0,6}[:=][*_\`"' \\t]{0,6})[\\p{L}\\d](?:-?[\\p{L}\\d]){3,9})${CODE_ENDS}`;

/** Puts the codes of the matter out of sight, so that no rule redacts them, and lists them. */
function hideCodes(
  input: string,
  { matterCodes = [], isNearCard, reportOf }: PersonalDataScrubOptions,
) {
  const hidden: string[] = [];
  const hide = (value: string) => `\uE000${hidden.push(value) - 1}\uE000`;
  const text = replaceIbans(input.replaceAll("\uE000", ""), hide);
  const hasCard = reportOf
    ? reportOf.hasCard || hasCardDetails(text)
    : (isNearCard ?? hasCardDetails(text));
  // A group of a longer number is no code either.
  const searched = replaceIbans(text, blank)
    .replace(LABELED_CARD_RE, blank)
    .replace(CARD_CANDIDATE_RE, (match) => (isCardNumber(match) ? blank(match) : match));

  const named = matterCodes
    .filter(isCode)
    .toSorted((a, b) => b.length - a.length)
    .map(grouped);
  const [unnamed, figures] = reportOf ? [saidCodes, SAID_CODE] : [loneOneTimeCode, ONE_CODE];
  const wanted = [unnamed(hasCard ? ONE_CODE_NEAR_CARD : figures)];
  if (named.length) wanted.unshift(`${CODE_BEGINS}(?:${named.join("|")})${CODE_ENDS}`);
  let kept = "";
  let from = 0;
  for (const { 0: code, index } of searched.matchAll(new RegExp(wanted.join("|"), "giu"))) {
    // As short as a card's own codes.
    if (hasCard && /^(?:\d[^\p{L}\d]*){3,4}$/u.test(code)) continue;
    kept += text.slice(from, index) + hide(code);
    from = index + code.length;
  }
  return { text: kept + text.slice(from), hidden, hasCard };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchOpeningFence(line: string): { char: "`" | "~"; length: number } | undefined {
  const bt = BACKTICK_OPEN_FENCE_RE.exec(line);
  if (bt) return { char: "`", length: bt[1]!.length };
  const tilde = TILDE_OPEN_FENCE_RE.exec(line);
  if (tilde) return { char: "~", length: tilde[1]!.length };
  return undefined;
}

function isMatchingCloseFence(line: string, fence: { char: "`" | "~"; length: number }): boolean {
  const close = CLOSE_FENCE_RE.exec(line);
  if (!close) return false;
  const token = close[1]!;
  return token[0] === fence.char && token.length >= fence.length;
}

/**
 * Pre-scans lines in O(n) time to find properly closed fenced code blocks.
 * Unclosed fences are skipped in O(1) via precomputed suffix maxima and excluded so an unclosed
 * ``` earlier in a note can never suppress stripping a subsequent forbidden heading (fail-closed).
 */
export function findClosedFenceLineIndices(lines: readonly string[]): ReadonlySet<number> {
  const n = lines.length;
  const maxCloseBacktick = new Int32Array(n + 1);
  const maxCloseTilde = new Int32Array(n + 1);
  for (let i = n - 1; i >= 0; i--) {
    let bt = maxCloseBacktick[i + 1]!;
    let td = maxCloseTilde[i + 1]!;
    const close = CLOSE_FENCE_RE.exec(lines[i]!);
    if (close) {
      const token = close[1]!;
      if (token[0] === "`" && token.length > bt) bt = token.length;
      else if (token[0] === "~" && token.length > td) td = token.length;
    }
    maxCloseBacktick[i] = bt;
    maxCloseTilde[i] = td;
  }

  const fenced = new Set<number>();
  let i = 0;
  while (i < n) {
    const open = matchOpeningFence(lines[i]!);
    if (!open) {
      i++;
      continue;
    }
    const maxAvail = open.char === "`" ? maxCloseBacktick[i + 1]! : maxCloseTilde[i + 1]!;
    if (maxAvail < open.length) {
      // No matching closer exists anywhere later in the file — skip in O(1).
      i++;
      continue;
    }
    let closeIndex = -1;
    for (let j = i + 1; j < n; j++) {
      if (isMatchingCloseFence(lines[j]!, open)) {
        closeIndex = j;
        break;
      }
    }
    if (closeIndex !== -1) {
      for (let k = i; k <= closeIndex; k++) fenced.add(k);
      i = closeIndex + 1;
    } else {
      i++;
    }
  }
  return fenced;
}

/** How many lines the YAML front matter takes, with both of its rules. */
export function countFrontMatterLines(lines: readonly string[]): number {
  if (lines[0]?.trimEnd() !== "---") return 0;
  const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---");
  return lines.slice(1, Math.max(end, 1)).every((line) => FRONT_MATTER_LINE_RE.test(line))
    ? end + 1
    : 0;
}

/** Lines that begin inside a comment or preformatted text. A heading there is not one. */
function findHiddenLines(lines: readonly string[]): ReadonlySet<number> {
  const text = lines.join("\n");
  const hidden = new Set<number>();
  for (const pattern of HIDDEN_BLOCK_PATTERNS) {
    let line = 0;
    let start = 0;
    for (const { index, 0: block } of text.matchAll(pattern))
      while (line < lines.length && start < index + block.length) {
        if (start > index) hidden.add(line);
        start += lines[line++]!.length + 1;
      }
  }
  return hidden;
}

/**
 * Physically strips forbidden Markdown sections with everything under them. Whatever may be a private
 * heading begins one. Only an unindented `#` heading of the same or a higher level ends it, outside
 * comments and code, so that no table, list or rule can let the rest of a private section through.
 */
export function stripForbiddenMarkdownSections(
  markdown: string,
  forbiddenSections: readonly string[] = DEFAULT_FORBIDDEN_MARKDOWN_SECTIONS,
): { text: string; strippedSections: string[] } {
  const cleaned = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const forbidden = new Map<string, string>();
  for (const name of forbiddenSections) {
    const normalized = normalizeMarkdownHeadingTitle(name);
    if (normalized && !forbidden.has(normalized)) {
      forbidden.set(normalized, name.trim());
    }
  }
  if (forbidden.size === 0) return { text: cleaned, strippedSections: [] };

  const lineEnding = cleaned.includes("\r\n") ? "\r\n" : "\n";
  const lines = cleaned.split(/\r?\n/);
  const kept: string[] = [];
  const strippedSections: string[] = [];

  const frontMatter = countFrontMatterLines(lines);
  let isPrivateProperty = false;
  for (const line of lines.slice(0, frontMatter)) {
    if (FRONT_MATTER_KEY_RE.test(line) || line.trimEnd() === "---") {
      const property = matchForbiddenHeading(normalizeMarkdownHeadingTitle(line), forbidden);
      isPrivateProperty = property !== undefined;
      if (property !== undefined) strippedSections.push(property);
    }
    if (!isPrivateProperty) kept.push(line);
  }

  const hidden = findHiddenLines(lines);
  let strippedLevel: number | undefined;
  let fence: ReturnType<typeof matchOpeningFence>;

  for (let i = frontMatter; i < lines.length; i++) {
    const line = lines[i]!;
    const heading = ATX_HEADING_RE.exec(line);

    if (strippedLevel !== undefined) {
      if (fence) {
        if (isMatchingCloseFence(line, fence)) fence = undefined;
        continue;
      }
      if (hidden.has(i)) continue;
      fence = matchOpeningFence(line);
      if (!heading || !line.startsWith("#") || heading[1]!.length > strippedLevel) continue;
      strippedLevel = undefined;
    }

    const underline = isPlainSetextHeadingCandidate(line)
      ? PRIVATE_UNDERLINE_RE.exec(lines[i + 1] ?? "")
      : null;
    const title = heading ? stripClosingAtxHashes(heading[2]!) : underline ? line.trim() : "";
    const section = matchForbiddenHeading(normalizeMarkdownHeadingTitle(title), forbidden);
    if (section === undefined) {
      kept.push(line);
      continue;
    }
    strippedLevel = heading ? heading[1]!.length : underline![1]!.startsWith("=") ? 1 : 2;
    // Record ONLY the canonical configured section name, never untrusted raw heading text.
    strippedSections.push(section);
  }

  let text = kept.join(lineEnding);
  if (strippedSections.length > 0) {
    // Collapse excess blank lines created where sections were excised.
    const tripleBlank = new RegExp(`(?:${escapeRegExp(lineEnding)}){3,}`, "g");
    text = text.replace(tripleBlank, `${lineEnding}${lineEnding}`);
    text = text.replace(new RegExp(`(?:${escapeRegExp(lineEnding)})+$`), lineEnding);
    text = text.replace(new RegExp(`^(?:${escapeRegExp(lineEnding)})+`), "");
  }

  return { text, strippedSections };
}

function redactMultilineCodeLists(text: string): { text: string; count: number } {
  const lineEnding = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let inCodeList = false;
  let blankTolerance = false;
  let count = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (MULTILINE_CODES_HEADER_RE.test(line)) {
      inCodeList = true;
      blankTolerance = true;
      continue;
    }
    if (!inCodeList) continue;

    if (line.trim() === "") {
      if (blankTolerance) {
        blankTolerance = false;
        continue;
      }
      inCodeList = false;
      continue;
    }
    blankTolerance = false;

    if (ATX_HEADING_RE.test(line)) {
      inCodeList = false;
      continue;
    }
    const item = MULTILINE_CODE_ITEM_RE.exec(line);
    const trimmed = line
      .replace(/^[ \t]*(?:[-*][ \t]+)?/, "")
      .replace(/[*_`]/g, "")
      .trim();
    const looksLikeRecoveryCode =
      item !== null &&
      trimmed.length <= 48 &&
      (/\d/.test(trimmed) || /^[A-Z0-9]{3,}(?:[ \t-][A-Z0-9]{3,})+$/.test(trimmed));

    if (looksLikeRecoveryCode) {
      lines[i] = `${item[1]!}${REDACTED_PLACEHOLDER}`;
      count++;
    } else {
      inCodeList = false;
    }
  }

  return { text: lines.join(lineEnding), count };
}

/**
 * Scrubs sensitive financial, identity, and credential data from text, returning both the
 * scrubbed text and audit counts.
 */
export function scrubPersonalDataDetailed(
  input: string,
  options: PersonalDataScrubOptions = {},
): PersonalDataScrubResult {
  let text = input;
  let strippedSections: string[] = [];
  let redactionCount = 0;

  if (options.stripForbiddenSections) {
    const stripped = stripForbiddenMarkdownSections(text, options.forbiddenSections);
    text = stripped.text;
    strippedSections = stripped.strippedSections;
  }

  const replace = (pattern: RegExp, replacer: string | ((...args: string[]) => string)) => {
    text =
      typeof replacer === "string"
        ? text.replace(pattern, (...args) => {
            redactionCount++;
            return replacer.replace(/\$(\d+)/g, (_, idx) => args[Number(idx)] ?? "");
          })
        : text.replace(pattern, (...args) => replacer(...(args as string[])));
  };

  // 1. Multi-line private keys & recovery/backup code blocks
  replace(PEM_PRIVATE_KEY_RE, REDACTED_PLACEHOLDER);
  const codeList = redactMultilineCodeLists(text);
  text = codeList.text;
  redactionCount += codeList.count;

  const { reportOf } = options;
  const kept = options.matterCodes || reportOf ? hideCodes(text, options) : undefined;
  if (kept) text = kept.text;

  // 2. Structured Markdown tables and JSON-quoted secret fields
  const fields = kept ? credentialFields : privateFields;
  replace(fields.table, `$1${REDACTED_PLACEHOLDER}`);
  replace(fields.json, `$1"${REDACTED_PLACEHOLDER}"`);

  // 3. Labeled secrets, passwords, passphrases, API keys, OTP/2FA/recovery codes
  if (kept) {
    const secrets = redactSecrets(text);
    text = secrets.text;
    redactionCount += secrets.count;
  } else {
    replace(LABELED_SECRET_LINE_RE, `$1: ${REDACTED_PLACEHOLDER}`);
    replace(LABELED_PASS_LINE_RE, `$1$2: ${REDACTED_PLACEHOLDER}`);
  }

  // 4. Prefixed API tokens, 1Password references, Bearer tokens
  for (const pattern of TOKEN_PATTERNS) {
    replace(pattern, REDACTED_PLACEHOLDER);
  }
  replace(BEARER_TOKEN_RE, `$1 ${REDACTED_PLACEHOLDER}`);

  // 5. IBANs (labeled, Spanish ES..., and general ISO 13616 including 1-char trailing groups)
  if (!kept) {
    replace(LABELED_IBAN_RE, (match, label) => {
      const bodyStart = match.search(/[A-Za-z]{2}\d{2}/);
      if (bodyStart < 0) {
        redactionCount++;
        return `${label}: ${REDACTED_PLACEHOLDER}`;
      }
      const candidate = match.slice(bodyStart);
      const prefixEnd = findValidIsoIbanPrefixEnd(candidate);
      redactionCount++;
      if (prefixEnd > 0 && prefixEnd < candidate.length) {
        return `${label}: ${REDACTED_PLACEHOLDER}${candidate.slice(prefixEnd)}`;
      }
      return `${label}: ${REDACTED_PLACEHOLDER}`;
    });
    replace(SPANISH_IBAN_RE, REDACTED_PLACEHOLDER);
    text = replaceIbans(text, () => {
      redactionCount++;
      return REDACTED_PLACEHOLDER;
    });
  }

  // 6. Payment card numbers + labeled CVV/CVC/expiry/PINs
  replace(LABELED_CARD_RE, `$1$2${REDACTED_PLACEHOLDER}`);
  text = text.replace(CARD_CANDIDATE_RE, (match) => {
    if (!isCardNumber(match)) return match;
    redactionCount++;
    return REDACTED_PLACEHOLDER;
  });
  replace(LABELED_CVV_RE, `$1: ${REDACTED_PLACEHOLDER}`);
  if (!reportOf || kept?.hasCard) replace(LABELED_EXPIRY_RE, `$1: ${REDACTED_PLACEHOLDER}`);
  replace(LABELED_PIN_SEPARATOR_RE, `$1: ${REDACTED_PLACEHOLDER}`);
  replace(LABELED_PIN_CONTEXT_RE, `$1$2: ${REDACTED_PLACEHOLDER}`);

  // 7. Spanish DNI, NIE, and labeled Passport/NIF/NSS/SSN
  if (!kept) {
    replace(LABELED_GOV_ID_RE, (match, label, value) => {
      if (!/\d/.test(value)) return match;
      redactionCount++;
      return `${label}: ${REDACTED_PLACEHOLDER}`;
    });
    replace(SPANISH_DNI_RE, REDACTED_PLACEHOLDER);
    replace(SPANISH_NIE_RE, REDACTED_PLACEHOLDER);
  }

  if (kept)
    text = text.replace(/\uE000(\d+)\uE000/gu, (_, index) => kept.hidden[Number(index)] ?? "");

  // 8. Extra explicit secrets (e.g., active phone passphrase)
  if (options.extraSecrets) {
    for (const secret of options.extraSecrets) {
      const trimmed = secret.trim();
      if (trimmed.length < 3) continue;
      const re = new RegExp(escapeRegExp(trimmed), "gi");
      replace(re, REDACTED_PLACEHOLDER);
    }
  }

  // 9. Optional custom scrubber callback
  if (options.extraScrubber) {
    const after = options.extraScrubber(text);
    if (after !== text) {
      redactionCount++;
      text = after;
    }
  }

  return { text, strippedSections, redactionCount };
}

/** Convenience wrapper returning only the scrubbed text. */
export function scrubPersonalData(input: string, options: PersonalDataScrubOptions = {}): string {
  return scrubPersonalDataDetailed(input, options).text;
}

function defineSafeOwnProperty(target: Record<string, unknown>, key: string, value: unknown) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export type AsyncPersonalDataScrubber = (text: string) => Promise<string>;

const ASYNC_SCRUB_MAX_DEPTH = 24;

/** Applies an async scrubber (for example `PhoneLinePassphraseStore.scrubPassphrase`), failing closed. */
export async function applyAsyncScrubber(
  text: string,
  asyncScrubber?: AsyncPersonalDataScrubber,
): Promise<string> {
  if (!asyncScrubber || text.length === 0) return text;
  try {
    const scrubbed = await asyncScrubber(text);
    return typeof scrubbed === "string" ? scrubbed : REDACTED_PLACEHOLDER;
  } catch {
    return REDACTED_PLACEHOLDER;
  }
}

/** Recursively applies an async scrubber to every string in a JSON-compatible value, failing closed. */
export async function scrubPersonalDataValueAsync<T>(
  value: T,
  asyncScrubber?: AsyncPersonalDataScrubber,
  depth = 0,
): Promise<T> {
  if (!asyncScrubber) return value;
  if (depth > ASYNC_SCRUB_MAX_DEPTH) return REDACTED_PLACEHOLDER as T;
  if (typeof value === "string") {
    return (await applyAsyncScrubber(value, asyncScrubber)) as T;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      out.push(await scrubPersonalDataValueAsync(item, asyncScrubber, depth + 1));
    }
    return out as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const scrubbedKey = await applyAsyncScrubber(key, asyncScrubber);
      defineSafeOwnProperty(
        out,
        scrubbedKey,
        await scrubPersonalDataValueAsync(entry, asyncScrubber, depth + 1),
      );
    }
    return out as T;
  }
  return value;
}

/** Recursively scrubs all string values and sensitive-key fields within a JSON-compatible value. */
export function scrubPersonalDataValue<T>(value: T, options: PersonalDataScrubOptions = {}): T {
  if (typeof value === "string") {
    return scrubPersonalData(value, options) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubPersonalDataValue(item, options)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveObjectKey(key)) {
        if (typeof entry === "string" || typeof entry === "number") {
          defineSafeOwnProperty(out, key, REDACTED_PLACEHOLDER);
          continue;
        }
        if (Array.isArray(entry)) {
          defineSafeOwnProperty(
            out,
            key,
            entry.map((item) =>
              typeof item === "string" || typeof item === "number"
                ? REDACTED_PLACEHOLDER
                : scrubPersonalDataValue(item, options),
            ),
          );
          continue;
        }
      }
      defineSafeOwnProperty(out, key, scrubPersonalDataValue(entry, options));
    }
    return out as T;
  }
  return value;
}
