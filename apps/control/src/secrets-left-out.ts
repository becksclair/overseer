import {
  BEARER_TOKEN_RE,
  PEM_PRIVATE_KEY_RE,
  redactMultilineCodeLists,
  TOKEN_PATTERNS,
} from "./personal-data-scrubber.ts";

/** She sees that something was there, and why she cannot read it out. */
export const CODE_LEFT_OUT = "[one-time code left out, because this call came in]";
export const SECRET_LEFT_OUT = "[password or key left out, because this call came in]";

/** Emphasis and quotes round a label or a value, also as they stand in JSON text. */
const MARKS = "[*_`\"'\\\\]{0,4}";
/** Blanks and line breaks, also a line break written as `\n` in JSON text. */
const GAP = "(?:\\s|\\\\[nrt]|<[^<>]{1,80}>)";

/** Codes that prove who somebody is. A ticket, customer, booking or postal code is none of these. */
const CODE_LABEL = [
  "(?:verification|authentication|authori[sz]ation|sign[- ]?in|log[- ]?in|security|access|one[- ]time|single[- ]use|two[- ]factor|(?:two|2)[- ]step|otp|2fa|mfa|totp)[ _-]?(?:pass)?codes?",
  "one[- ]time (?:password|pin)",
  "(?:c[oó]digo|clave|contrase[nñ]a|pin) (?:de )?(?:verificaci[oó]n|autenticaci[oó]n|autorizaci[oó]n|seguridad|acceso|inicio de sesi[oó]n|(?:un )?solo uso|[uú]nic[oa]|otp|sms)",
  "(?:codice|password|pin) (?:di )?(?:verifica|autenticazione|autorizzazione|sicurezza|accesso|monouso|otp)",
  "otp|totp|2fa|mfa|cvv2?|cvc2?",
].join("|");
/** `480216`, `480 216`, `G-480216` or `7KQ2-M9XA`. It always has a digit. */
const CODE =
  "(?:[A-Za-z]{1,3}-)?(?:\\d{3}[ -]\\d{3}|(?=[A-Za-z-]*\\d)[A-Za-z0-9]{3,10}(?:-[A-Za-z0-9]{3,10})?)";
const IS = "(?:is|es|è)";
const YOUR = "(?:your|the|tu|su|vuestro|(?:il )?(?:tuo|suo))";
const FOR_WHOM = "(?: (?:for|to|at|with|para|en|de|per|di|su) [^\\r\\n.:;\\d]{1,60}?)?";

const codePatterns = [
  // "Verification code: 480216", "tu código de verificación para Banco Ejemplo es 480216"
  new RegExp(
    `\\b((?:${CODE_LABEL})\\b${MARKS}(?:${FOR_WHOM}${GAP}*(?:[:=#|-]|\\b${IS}\\b|(?<=\\s)è)${GAP}*|${GAP}+)${MARKS})${CODE}(?![A-Za-z0-9]|-\\d)`,
    "giu",
  ),
  // "Your code is 480216". The words between "your" and "code" would name another kind.
  new RegExp(
    `\\b(${YOUR} (?:code|c[oó]digo|codice)${MARKS}(?: ${IS}|:| ${IS}:)${GAP}*${MARKS})(?:[A-Za-z]-)?(?:\\d{3}[ -]\\d{3}|\\d{4,8})(?![A-Za-z0-9])`,
    "giu",
  ),
];
/** "480216 is your Example verification code" */
const codeFirst = new RegExp(
  `(?<![A-Za-z0-9-])${CODE}(${MARKS} ${IS} ${YOUR} (?:[^\\r\\n.:;\\d]{1,40} )?(?:${CODE_LABEL})\\b)`,
  "giu",
);
/** A code alone on its line, in a message that is about one. */
const aloneOnLine =
  /((?:^|[\r\n]|\\n|>)[ \t*_`"']*)(?:[A-Za-z]-)?(?:\d{3}[ -]\d{3}|\d{4,8})(?=[ \t*_`"'.]*(?:$|[\r\n]|\\[nr]|<))/gu;
const aboutCode = new RegExp(`\\b(?:${CODE_LABEL})\\b`, "iu");
const NEARBY = 300;

const SECRET_LABEL =
  "pass(?:word|wd|phrase|code)?|contrase[nñ]a|clave|pin(?: code)?|c[oó]digo pin|secret(?:[ _-]?key)?|api[ _-]?(?:key|token)|(?:access|refresh|auth|session|bearer)[ _-]?token|(?:private|master|vault)[ _-]?key|client[ _-]?secret|(?:recovery|backup)[ _-]?codes?|c[oó]digos? de recuperaci[oó]n|codic[ei] di (?:recupero|backup)|(?:seed|recovery)[ _-]?phrase";
const secretPatterns = [
  // The value may have several words. It ends with its clause, so that what follows is still there.
  new RegExp(
    `\\b((?:${SECRET_LABEL})\\b${MARKS}[ \\t]*[:=]${GAP}*)(?!\\[(?:one-time|password))[^\\r\\n]+?(?=\\\\[nr"]|["'](?:[,}\\]]|$)|[.,;](?:\\s|$)|[ \\t]*\\||[\\r\\n]|$)`,
    "giu",
  ),
  // "The password is hunter2", but not "the password is on the note".
  new RegExp(
    `\\b((?:${SECRET_LABEL})\\b${MARKS} ${IS}:?${GAP}+${MARKS})(?=[^\\s.,;]*[\\d!@#$%^&*_])[^\\s,;]*[^\\s,;.]`,
    "giu",
  ),
  // A row of a table.
  new RegExp(
    `(\\|[ \\t]*${MARKS}(?:${SECRET_LABEL})${MARKS}[ \\t]*\\|[ \\t]*)[^|\\r\\n]+?(?=[ \\t]*\\|)`,
    "giu",
  ),
];

const CODE_KEY =
  /^(?:otp|totp|mfa|2fa|cvv2?|cvc2?)(?:_?code)?$|^(?:verification|security|login|sign_?in|auth(?:entication)?|one_?time)_?(?:pass)?code$/iu;
const SECRET_KEY =
  /(?:^|_)(?:pass|passwd|password|passphrase|passcode|pin|secret|api_?key|(?:private|master|vault)_?key|(?:access|refresh|auth|api|bearer|session|oauth|csrf)_?token|(?:recovery|backup)_?codes?|(?:seed|recovery)_?phrase)$/iu;

function fromText(text: string, about: string): string {
  let left = redactMultilineCodeLists(text.replace(PEM_PRIVATE_KEY_RE, SECRET_LEFT_OUT)).text;
  for (const pattern of codePatterns) left = left.replace(pattern, `$1${CODE_LEFT_OUT}`);
  left = left.replace(codeFirst, `${CODE_LEFT_OUT}$1`);
  const whole = left;
  left = left.replace(aloneOnLine, (match, before: string, at: number) =>
    aboutCode.test(about) ||
    aboutCode.test(whole.slice(Math.max(0, at - NEARBY), at + match.length + NEARBY))
      ? before + CODE_LEFT_OUT
      : match,
  );
  for (const pattern of secretPatterns) left = left.replace(pattern, `$1${SECRET_LEFT_OUT}`);
  for (const pattern of TOKEN_PATTERNS) left = left.replace(pattern, SECRET_LEFT_OUT);
  return left.replace(BEARER_TOKEN_RE, `$1 ${SECRET_LEFT_OUT}`);
}

/**
 * What a source says, without the codes that sign somebody in and without passwords and keys. A
 * person who calls could have sent such a code themselves. Every other number stays, such as a
 * ticket, customer, contract, phone or identity number: which of them to say is her judgement.
 */
export function withoutSecrets(value: unknown, about = ""): unknown {
  if (typeof value === "string") return fromText(value, about);
  if (Array.isArray(value)) return value.map((entry) => withoutSecrets(entry, about));
  if (!value || typeof value !== "object") return value;
  // The subject of a message says what the number in its body is.
  const fields = Object.entries(value);
  const said = fields.flatMap(([, entry]) =>
    typeof entry === "string" ? [entry.slice(0, NEARBY)] : [],
  );
  return Object.fromEntries(
    fields.map(([key, entry]) => {
      const name = key.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").replaceAll("-", "_");
      // An object here describes the field, as in the schema of a tool.
      if (["string", "number"].includes(typeof entry) || Array.isArray(entry)) {
        if (CODE_KEY.test(name)) return [key, CODE_LEFT_OUT];
        if (SECRET_KEY.test(name)) return [key, SECRET_LEFT_OUT];
      }
      return [key, withoutSecrets(entry, said.join("\n"))];
    }),
  );
}
