import { CAMERA_LOG_HEADER } from "./camera-sessions.ts";
import { REDACTED_PLACEHOLDER } from "./personal-data-scrubber.ts";
import { type PassphraseFinder, replaceSpans, spokenWords } from "./passphrase-spellings.ts";

/** Longest text kept from one field. A longer one is cut and its full length recorded. */
export const FIELD_CHARS = 256 * 1024;
/** Most text and values kept from one event, so one result cannot fill the log. */
const EVENT_CHARS = 2 * 1024 * 1024;
const EVENT_VALUES = 50_000;
const MAX_DEPTH = 24;
/** Stands for what is nested deeper than this. */
export const TOO_DEEP = "[omitted: nested too deeply]";

const sensitiveKey =
  /^(?:(?:proxy[-_]?)?authorization|(?:set[-_]?)?cookies?|ticket|pairing[-_]?code|dtmf[-_]?digits|digits|blendshapes|owner[-_]?embedding|observable[-_]?cues|facial[-_]?cues|cue[-_]?text|perceived[-_]?state|[\w-]*(?:(?:api|access|private)[-_]?key|password|passwd|passphrase|secret|credentials?|capability|sdp|token))$/iu;

/** What is an access key or a login by its form alone, whatever stands around it. */
const keyShapes: [RegExp, string][] = [
  [/\bBearer\s+[\w.~+/=-]{8,}/giu, "Bearer [redacted]"],
  [/\bBasic\s+[A-Za-z0-9+/]{16,}={0,2}/gu, "Basic [redacted]"],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/gu, "[redacted token]"],
  [/\b(?:sk|fw|ek|rk|pk)[-_][\w-]{16,}/gu, "[redacted key]"],
  [/\b(?:gh[opsur]_[A-Za-z0-9]{16,}|github_pat_\w{16,})/gu, "[redacted key]"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu, "[redacted key]"],
  [/\bAIza[\w-]{30,}/gu, "[redacted key]"],
  [/\bxox[abeoprs]-[\w-]{10,}/gu, "[redacted key]"],
  [/\bya29\.[\w-]{20,}/gu, "[redacted key]"],
  [/\b(?:hf_|npm_|glpat-|pypi-)[\w-]{16,}/gu, "[redacted key]"],
  [/\bops_[A-Za-z0-9+/=_-]{20,}/gu, "[redacted key]"],
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu,
    "[redacted key]",
  ],
  [/(\b[a-z][\w+.-]{0,30}:\/\/)[^\s/@"'`]{1,512}@/giu, "$1[redacted]@"],
];

/**
 * A key without a form of its own, by the name before it. A word, a code or a PIN is shorter, and a
 * link that somebody sent stays one that opens.
 */
const NAMED_KEY =
  /(?<![?&#\w-])([\w-]{0,64}(?:secret|token|(?:api|access|private)[-_ ]?key)["']?[ \t]*[=:][ \t]*["']?)[^\s"',;&]{16,}/giu;

const credentialShapes: [RegExp, string][] = [
  ...keyShapes,
  // What a browser or a terminal shows: addresses, headers and assignments that name a secret.
  [
    /([?&#](?:[\w-]{0,64}(?:token|secret|password|passwd|passphrase|signature|credential|key|auth)|sig)=)[^&#\s"'`<>]+/giu,
    "$1[redacted]",
  ],
  [
    /\b((?:set-)?cookie|(?:proxy-)?authorization|x-[\w-]{0,64}(?:key|token|secret|auth))(:[ \t]*)[^\r\n"'`]+/giu,
    "$1$2[redacted]",
  ],
  [
    /\b([\w-]{0,64}(?:password|passwd|passphrase|secret|token|(?:api|access|private)[-_]?key|credentials?)["']?[ \t]*[=:][ \t]*)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s"',;&]+)/giu,
    "$1[redacted]",
  ],
  // The part of a WebRTC description that lets another client join the call.
  [/\ba=(?:ice-pwd|ice-ufrag|fingerprint|crypto):[^\r\n"\\]*/gu, "a=[redacted]"],
];
/** What a log leaves out as well. To the owner one says where a secret is kept, the other is any code. */
const shapesForLogs: [RegExp, string][] = [
  [/\bop:\/\/[^\s"'`]+/gu, "[redacted op reference]"],
  [/([?&#]code=)[^&#\s"'`<>]+/giu, "$1[redacted]"],
];
/** Where a secret goes, or where it is kept: `op://…`, `$TOKEN`, `$(…)`, `{token}` or `<token>`. */
const standsForSecret =
  /^["'`]?(?:(?:Bearer|Basic)\s+)?(?:op:\/\/|\$\(|\$\{?[A-Z_][A-Z0-9_]*\b|\{[^{}\r\n]*\}|<[^<>\r\n]*>|\[redacted)/u;

function without(shapes: readonly [RegExp, string][], text: string): string {
  let safe = text;
  for (const [shape, label] of shapes)
    safe = safe.replace(shape, (found: string, ...more: unknown[]) => {
      // The groups of a shape are what stands before the secret. Then come the offset and the text.
      const at = more.findIndex((each) => typeof each === "number");
      const before = more.slice(0, at).join("");
      const value = safe.slice((more[at] as number) + before.length);
      return standsForSecret.test(value) ? found : label.replace(/(?:\$\d)+/u, () => before);
    });
  return safe;
}

/** `text` without the credentials in it. What says where one is kept stays, like all the rest. */
export const withoutSecrets = (text: string): string => without(credentialShapes, text);

const keptShapes = [...keyShapes, [NAMED_KEY, "$1[redacted]"] as [RegExp, string]].map(
  ([shape, label]): [RegExp, string] => [
    shape,
    label.replace(/\[redacted[^\]]*\]/u, REDACTED_PLACEHOLDER),
  ],
);
/** For what is kept of a conversation: only its access keys are left out, and no named password. */
export const withoutKeys = (text: string): string => without(keptShapes, text);

const dataUri = /\bdata:[\w.+-]+\/[\w.+-]+(?:;[\w=.-]+)*;base64,[A-Za-z0-9+/=_-]*/gu;
// Pictures and sound reach JSON as one unbroken run. Prose, paths and identifiers never do.
const encodedBytes = /[A-Za-z0-9+/_-]{2048,}={0,2}/gu;
// Matches both raw newlines/quotes and JSON-escaped request bodies echoed inside provider errors,
// including a final line cut short by a provider error length limit.
const rawSceneEntry = String.raw`"(?:\\.|[^"\\\r\n])*"?`;
const jsonSceneEntry = String.raw`\\"(?:\\\\\\\\|\\\\\\"|\\\\[^"\\\r\n]|[^"\\\r\n])*(?:\\")?`;
let cachedCameraSceneLog: RegExp | undefined;
function cameraSceneLog(): RegExp {
  if (!cachedCameraSceneLog) {
    const escapedCameraLogHeader = CAMERA_LOG_HEADER.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    cachedCameraSceneLog = new RegExp(
      `${escapedCameraLogHeader}(?:(?:\\r?\\n|\\\\n)(?:\\(\\d+ earlier entries are left out\\.\\)|\\d+ s ago: (?:${rawSceneEntry}|${jsonSceneEntry})))*`,
      "gu",
    );
  }
  return cachedCameraSceneLog;
}
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Process-wide registry of resolved runtime secrets (e.g. 1Password secrets) to always scrub. */
const runtimeSecrets = new Set<string>();
/** Bounded, case-insensitive patterns for spoken passphrases so casing variants are also scrubbed. */
const runtimePassphrases = new Map<string, RegExp>();
const MAX_RUNTIME_PASSPHRASES = 32;
/** By saved passphrase that was said, what finds it as the phone line does, in every spelling. */
const passphraseFinders = new Map<string, PassphraseFinder>();
/** The saved one, and the one it replaced. */
const MAX_PASSPHRASE_FINDERS = 2;

/** Register a resolved runtime secret so every subsequent `sanitize(...)` call scrubs it. */
export function registerRuntimeSecret(secret: string): void {
  const trimmed = secret.trim();
  if (trimmed.length < 4) return;
  runtimeSecrets.add(secret);
  if (trimmed !== secret) runtimeSecrets.add(trimmed);
}

/** Register a canonical spoken passphrase fragment for bounded case-insensitive diagnostic scrubbing. */
export function registerRuntimePassphrase(secret: string): void {
  const trimmed = secret.trim();
  if (trimmed.length < 4 || trimmed.length > 256) return;
  const key = trimmed.toLowerCase();
  if (runtimePassphrases.has(key)) return;
  if (runtimePassphrases.size >= MAX_RUNTIME_PASSPHRASES) {
    const oldest = runtimePassphrases.keys().next().value;
    if (oldest !== undefined) runtimePassphrases.delete(oldest);
  }
  runtimePassphrases.set(key, new RegExp(escapeRegExp(trimmed), "giu"));
}

/** Scrubs a saved passphrase that was said with `find`, in place of what found it until now. */
export function registerPassphraseFinder(passphrase: string, find: PassphraseFinder): void {
  passphraseFinders.delete(passphrase);
  passphraseFinders.set(passphrase, find);
  if (passphraseFinders.size > MAX_PASSPHRASE_FINDERS)
    passphraseFinders.delete(passphraseFinders.keys().next().value!);
}

export const hasPassphraseFinder = (passphrase: string) => passphraseFinders.has(passphrase);

/** Clear registered runtime secrets (for tests and daemon shutdown). */
export function clearRuntimeSecrets(): void {
  runtimeSecrets.clear();
  runtimePassphrases.clear();
  passphraseFinders.clear();
}

/** The values of environment variables that hold a credential, which no shape can recognize. */
export function environmentSecrets(environment: NodeJS.ProcessEnv): string[] {
  return Object.entries(environment).flatMap(([name, value]) =>
    /(?:KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIALS?)$/u.test(name) &&
    value &&
    value.length >= 12 &&
    !value.startsWith("/")
      ? [value]
      : [],
  );
}

export function errorDetail(error: unknown, depth = 0): unknown {
  if (!(error instanceof Error)) return error;
  const { name, message, cause } = error;
  const code = (error as { code?: unknown }).code;
  const nested = error instanceof AggregateError ? error.errors.slice(0, 5) : [];
  return {
    name,
    message,
    ...((typeof code === "string" || typeof code === "number") && { code }),
    ...(cause !== undefined && depth < 5 && { cause: errorDetail(cause, depth + 1) }),
    ...(nested.length &&
      depth < 5 && { errors: nested.map((each) => errorDetail(each, depth + 1)) }),
  };
}

/**
 * A copy of `fields` that is safe to keep: no credentials, image or sound bytes, and bounded.
 * Anything cut is listed by path with its full length, so a reader can tell it is incomplete.
 */
export function sanitize(
  fields: Record<string, unknown>,
  secrets: Iterable<string> = [],
  options: {
    /** Leaves out credentials alone, for a reader who must see the rest. */
    keepsData?: boolean;
    /** Told each value that a credential was taken out of, or that was one by its name. */
    onHidden?: (path: string, isWhole: boolean) => void;
  } = {},
) {
  const truncated: Record<string, { length: number; kept: number }> = {};
  const open = new Set<object>();
  let chars = EVENT_CHARS;
  let values = EVENT_VALUES;

  const text = (value: string, path: string) => {
    let safe = value;
    for (const secret of secrets) safe = safe.replaceAll(secret, "[redacted]");
    for (const secret of runtimeSecrets) safe = safe.replaceAll(secret, "[redacted]");
    for (const pattern of runtimePassphrases.values()) safe = safe.replace(pattern, "[redacted]");
    let hides = safe !== value;
    if (!options.keepsData)
      safe = safe
        .replace(dataUri, (found) => `[omitted data, ${found.length} characters]`)
        .replace(encodedBytes, (found) => `[omitted data, ${found.length} characters]`)
        .replace(cameraSceneLog(), "[omitted camera log]");
    const uncut = safe;
    let words: ReturnType<typeof spokenWords> | undefined;
    const said = [...passphraseFinders.values()].flatMap((find) =>
      find(uncut, () => (words ??= spokenWords(uncut))),
    );
    safe = replaceSpans(uncut, said, "[redacted]");
    for (const [shape, label] of [...credentialShapes, ...shapesForLogs])
      safe = safe.replace(shape, label);
    hides ||= safe !== uncut;
    if (hides) options.onHidden?.(path, false);
    const kept = Math.min(safe.length, FIELD_CHARS, chars);
    chars -= kept;
    if (kept === safe.length) return safe;
    truncated[path] = { length: safe.length, kept };
    return safe.slice(0, kept);
  };

  const copy = (value: unknown, path: string, depth: number): unknown => {
    if (typeof value === "string") return text(value, path);
    if (typeof value === "bigint") return String(value);
    if (value === null || typeof value === "number" || typeof value === "boolean") return value;
    if (typeof value !== "object") return undefined;
    if (value instanceof Error) return copy(errorDetail(value), path, depth);
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
      return `[omitted ${value.byteLength} bytes]`;
    if (open.has(value)) return "[circular]";
    if (depth >= MAX_DEPTH) return TOO_DEEP;
    open.add(value);
    try {
      if (Array.isArray(value)) {
        const kept: unknown[] = [];
        for (const [index, item] of value.entries()) {
          if (--values < 0) break;
          kept.push(copy(item, `${path}[${index}]`, depth + 1) ?? null);
        }
        if (kept.length < value.length)
          truncated[path] = { length: value.length, kept: kept.length };
        return kept;
      }
      const entries = Object.entries(
        value instanceof Map
          ? Object.fromEntries(value)
          : value instanceof Set
            ? [...value]
            : value,
      );
      const kept = new Map<string, unknown>();
      let count = 0;
      for (const [key, item] of entries) {
        if (--values < 0) {
          truncated[path] = { length: entries.length, kept: count };
          break;
        }
        count++;
        const hidden =
          sensitiveKey.test(key) && item !== null && /^(?:string|object)$/u.test(typeof item);
        const safeName = text(key, `${path} name`);
        // Two names can look alike once a credential is taken out of them.
        const name = kept.has(safeName) ? `${safeName} (${count})` : safeName;
        const at = path ? `${path}.${name}` : name;
        if (hidden) options.onHidden?.(at, true);
        kept.set(name, hidden ? "[redacted]" : copy(item, at, depth + 1));
      }
      return Object.fromEntries(kept);
    } catch {
      return "[unreadable]";
    } finally {
      open.delete(value);
    }
  };

  const safe = copy(fields, "", 0) as Record<string, unknown>;
  return Object.keys(truncated).length ? { ...safe, truncated } : safe;
}
