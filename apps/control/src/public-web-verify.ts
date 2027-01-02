import {
  readMeteredResponse,
  type UsageObserver,
  type UsageOwner,
} from "@overseer/provider-openai";
import { readPublicPdf } from "./public-web-pdf.ts";
import { lookup as nodeDnsLookup } from "node:dns/promises";
import { request as nodeHttpRequest } from "node:http";
import { request as nodeHttpsRequest } from "node:https";
import { isIP } from "node:net";
import { domainToUnicode } from "node:url";
import { z } from "zod";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { PUBLIC_WEB_UNTRUSTED_SOURCE } from "@overseer/protocol";
import { protectText } from "./diagnostic-note.ts";
import { normalizeE164PhoneNumber } from "./phone-trust-gate.ts";
import { TWO_PART_PUBLIC_SUFFIXES } from "./public-suffixes.ts";

/** Only a complete, successful response can stand in for the same page on a later check.
 * Hash the whole download, including content outside the excerpt the model read. */
const fingerprints = new WeakMap<object, string>();
export function publicPageFingerprint(result: unknown) {
  return result && typeof result === "object" ? fingerprints.get(result) : undefined;
}

export const PUBLIC_WEB_SEARCH_TOOL_NAME = "public_web_search" as const;
export const PUBLIC_WEB_FETCH_TOOL_NAME = "public_web_fetch" as const;
export const PUBLIC_WEB_TOOL_NAMES = [
  PUBLIC_WEB_SEARCH_TOOL_NAME,
  PUBLIC_WEB_FETCH_TOOL_NAME,
] as const;

export const PUBLIC_WEB_MAX_QUERY_CHARS = 160;
export const PUBLIC_WEB_MAX_URL_CHARS = 512;
export const PUBLIC_WEB_DEFAULT_TIMEOUT_MS = 6_000;
export const PUBLIC_WEB_MAX_REDIRECTS = 3;
export const PUBLIC_WEB_MAX_RESPONSE_BYTES = 256 * 1024;
export const PUBLIC_WEB_MAX_EXTRACTED_TEXT_BYTES = 8 * 1024;
export const PUBLIC_WEB_MAX_SEARCH_RESULTS = 5;

const OPENAI_SEARCH_MODEL = "gpt-5.4-mini";
const BRAVE_SEARCH_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
const DUCKDUCKGO_HTML_ENDPOINT = "https://html.duckduckgo.com/html/";
const NEUTRAL_USER_AGENT = "OverseerPublicVerify/1.0";

const ALLOWED_CONTENT_TYPES = new Set([
  "text/html",
  "text/plain",
  "text/markdown",
  "text/xml",
  "application/xhtml+xml",
  "application/json",
  "application/xml",
]);

const HIDDEN_HTML_TAGS = new Set(["script", "style", "noscript", "svg", "template"]);
const BLOCK_HTML_TAGS = new Set([
  "p",
  "div",
  "br",
  "li",
  "tr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "section",
  "article",
  "header",
  "footer",
  "main",
  "nav",
  "dd",
  "dt",
]);

export type PublicWebDnsLookup = (
  hostname: string,
) => Promise<readonly { address: string; family?: number }[]>;

export type PublicWebSearchResultItem = {
  title: string;
  url: string;
  snippet: string;
};

export type PublicWebSearchBackend = (
  query: string,
  maxResults: number,
  signal: AbortSignal,
) => Promise<{ backend: string; results: PublicWebSearchResultItem[] }>;

export type PublicWebVerifyOptions = {
  /** Direct owner requests can follow links, page through text and read PDF menus. */
  ownerResearch?: boolean;
  voiceRequest?: boolean;
  /** For a call with somebody else, which limits what may go into a search or an address. */
  isWithOthers?: boolean;
  /** Injectable HTTP fetch for deterministic tests (defaults to pinned-IP stateless transport). */
  fetch?: typeof globalThis.fetch;
  /** Injectable DNS resolver for deterministic SSRF/rebinding tests. */
  dnsLookup?: PublicWebDnsLookup;
  /** Optional Brave Search API key (sent ONLY to pinned `api.search.brave.com` with no redirects). */
  braveSearchApiKey?: string;
  openAiApiKey?: string;
  onUsage?: UsageObserver;
  usageOwner?: UsageOwner;
  /** Optional custom search backend override. */
  searchBackend?: PublicWebSearchBackend;
  /**
   * Optional enrolled owner phone numbers to block from leaving in queries/URLs on calls with others.
   *
   * Security note: intentionally does NOT accept a `PassphraseVerifier` or test queries/URLs
   * against the owner's spoken passphrase. In `external_public`, the encrypted passphrase is never
   * exposed to model context, so checking it on unauthenticated public-web lookups would not stop
   * exfiltration and would instead create an unauthenticated passphrase-confirmation oracle
   * outside `PhoneTrustGate`'s 3-attempt / 60s lockout.
   */
  ownerPhoneNumbers?: readonly string[];
  /** What the public web gave earlier in the conversation. Without it, only this binding counts. */
  addresses?: WebAddresses;
  /** The most searches and pages of this binding, for work that goes on in a later one. */
  maxLookupsPerCall?: number;
  /** Per-request timeout in ms (defaults to 6_000ms). */
  timeoutMs?: number;
  /** Maximum redirect hops (defaults to 3). */
  maxRedirects?: number;
  /** Maximum raw response bytes read from the socket (defaults to 256 KB). */
  maxResponseBytes?: number;
  /** Maximum extracted plain text bytes returned to the model (defaults to 8 KB). */
  maxExtractedTextBytes?: number;
  /** Test-only flag to permit `http:` scheme (defaults to `false`; production is `https:` only). */
  allowHttpForTests?: boolean;
};

const publicWebSearchInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(PUBLIC_WEB_MAX_QUERY_CHARS),
  maxResults: z.number().int().min(1).max(PUBLIC_WEB_MAX_SEARCH_RESULTS).optional(),
});

const publicWebFetchInputSchema = z.strictObject({
  url: z.string().trim().min(1).max(PUBLIC_WEB_MAX_URL_CHARS),
});

/** For the owner an address can be as long as it is. Links in mails and maps often are. */
const ownerSearchSchema = publicWebSearchInputSchema.extend({
  query: z.string().trim().min(1),
});
const ownerFetchSchema = z.strictObject({
  url: z.string().trim().min(1),
  offset: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("For continuation, the exact nextOffset returned with this URL."),
});

const defaultDnsLookup: PublicWebDnsLookup = async (hostname) => {
  const records = await nodeDnsLookup(hostname, { all: true, verbatim: true });
  return records.map((record) => ({ address: record.address, family: record.family }));
};

function parseCanonicalIpv4(ip: string): [number, number, number, number] | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return undefined;
    const value = Number(part);
    if (value < 0 || value > 255) return undefined;
    nums.push(value);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 deprecated 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6Group(group: string): number[] | undefined {
  if (group === "") return [];
  const tokens = group.split(":");
  const out: number[] = [];
  for (const token of tokens) {
    if (!/^[0-9a-f]{1,4}$/u.test(token)) return undefined;
    out.push(Number.parseInt(token, 16));
  }
  return out;
}

function expandIpv6Hextets(raw: string): number[] | undefined {
  let addr = raw.toLowerCase();
  if (addr.includes("%")) return undefined; // Zone IDs are always local/link-scoped.

  // Convert trailing embedded dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) to two 16-bit hextets.
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const ipv4Part = addr.slice(lastColon + 1);
    const octets = parseCanonicalIpv4(ipv4Part);
    if (!octets) return undefined;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = addr.split("::");
  if (doubleColonParts.length > 2) return undefined;

  if (doubleColonParts.length === 1) {
    const groups = parseIpv6Group(doubleColonParts[0]!);
    return groups && groups.length === 8 ? groups : undefined;
  }

  const left = parseIpv6Group(doubleColonParts[0]!);
  const right = parseIpv6Group(doubleColonParts[1]!);
  if (!left || !right) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

/**
 * Returns true if `ip` is not a globally routable public IPv4 or IPv6 address (or is unparseable).
 *
 * IPv6 uses an allowlist-first policy: only Global Unicast `2000::/3` minus IANA special-purpose
 * allocations inside `2000::/3` is permitted; all other IPv6 ranges (loopback, ULA, link-local,
 * multicast, IPv4-mapped/SIIT/NAT64, reserved/unallocated) are blocked.
 */
export function isBlockedIpAddress(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/gu, "");
  if (!cleaned) return true;
  if (cleaned.includes("%")) return true;

  const ipv4 = parseCanonicalIpv4(cleaned);
  if (ipv4) {
    return isBlockedIpv4Octets(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
  }

  // Reject non-canonical IPv4 literals (decimal, hex, octal, shorthand like 127.1).
  if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){0,3}$/iu.test(cleaned)) {
    return true;
  }

  const hextets = expandIpv6Hextets(cleaned);
  if (!hextets) return true; // Fail closed on unrecognized IP syntax.

  const [h0, h1, h2] = hextets as [number, number, number];
  // Allowlist-first: ONLY Global Unicast (2000::/3) may be public.
  if ((h0 & 0xe000) !== 0x2000) return true;
  // Special-purpose allocations inside 2000::/3:
  // 2001::/32 (IETF protocol assignments / Teredo)
  if (h0 === 0x2001 && h1 === 0x0000) return true;
  // 2001:2::/48 (benchmarking)
  if (h0 === 0x2001 && h1 === 0x0002 && h2 === 0x0000) return true;
  // 2001:3::/32 (AMT)
  if (h0 === 0x2001 && h1 === 0x0003) return true;
  // 2001:4:112::/48 (AS112-v6)
  if (h0 === 0x2001 && h1 === 0x0004 && h2 === 0x0112) return true;
  // 2001:10::/28 (ORCHID), 2001:20::/28 (ORCHIDv2), 2001:30::/28 (drone/special)
  if (
    h0 === 0x2001 &&
    ((h1 & 0xfff0) === 0x0010 || (h1 & 0xfff0) === 0x0020 || (h1 & 0xfff0) === 0x0030)
  ) {
    return true;
  }
  // 2001:db8::/32 (documentation)
  if (h0 === 0x2001 && h1 === 0x0db8) return true;
  // 2002::/16 (6to4)
  if (h0 === 0x2002) return true;
  // 3fff::/20 (RFC 9637 documentation)
  if (h0 === 0x3fff && (h1 & 0xf000) === 0x0000) return true;
  return false;
}

const BLOCKED_EXACT_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "instance-data",
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
  ".lan",
  ".intranet",
  ".corp",
];

/** Returns true if a hostname points to localhost, internal/local domains, or a single-label host. */
export function isBlockedHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/u, "");
  if (!host) return true;
  if (BLOCKED_EXACT_HOSTNAMES.has(host)) return true;
  for (const suffix of BLOCKED_HOSTNAME_SUFFIXES) {
    if (host.endsWith(suffix)) return true;
  }
  const stripped = host.replace(/^\[|\]$/gu, "");
  if (isIP(stripped) !== 0) {
    return isBlockedIpAddress(stripped);
  }
  if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){0,3}$/iu.test(stripped)) {
    return true;
  }
  if (!host.includes(".")) return true;
  return false;
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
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

function isHexDigit(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 70) || // A-F
    (code >= 97 && code <= 102) // a-f
  );
}

/**
 * Decodes valid `%XX` UTF-8 byte runs incrementally without letting an invalid `%` (e.g., `%ZZ` or
 * `100%`) abort decoding of the rest of the string.
 */
function decodeValidPercentEscapes(input: string): {
  decoded: string;
  hasMalformedPercent: boolean;
  decodedAny: boolean;
} {
  let out = "";
  let hasMalformedPercent = false;
  let decodedAny = false;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let i = 0;
  while (i < input.length) {
    if (input[i] !== "%") {
      out += input[i]!;
      i += 1;
      continue;
    }
    if (
      i + 2 < input.length &&
      isHexDigit(input.charCodeAt(i + 1)) &&
      isHexDigit(input.charCodeAt(i + 2))
    ) {
      const bytes: number[] = [];
      while (
        i + 2 < input.length &&
        input[i] === "%" &&
        isHexDigit(input.charCodeAt(i + 1)) &&
        isHexDigit(input.charCodeAt(i + 2))
      ) {
        bytes.push(Number.parseInt(input.slice(i + 1, i + 3), 16));
        i += 3;
      }
      decodedAny = true;
      out += decoder.decode(Uint8Array.from(bytes));
    } else {
      hasMalformedPercent = true;
      out += "%";
      i += 1;
    }
  }
  return { decoded: out, hasMalformedPercent, decodedAny };
}

function decodeCandidateVariants(input: string): {
  variants: string[];
  hasMalformedPercent: boolean;
  excessiveNesting: boolean;
} {
  const variants = new Set<string>([input]);
  let current = input;
  let hasMalformedPercent = false;
  for (let pass = 0; pass < 3; pass += 1) {
    variants.add(current.replaceAll("+", " "));
    const step = decodeValidPercentEscapes(current);
    // Only flag malformed `%` on the raw input (pass 0); e.g. `"50% discount"` encodes to
    // `?q=50%25+discount`, which validly decodes `%25` -> `%` on pass 0 before pass 1 sees `%+`.
    if (pass === 0 && step.hasMalformedPercent) hasMalformedPercent = true;
    if (!step.decodedAny) break;
    current = step.decoded;
    variants.add(current);
    variants.add(current.replaceAll("+", " "));
  }
  const excessiveNesting = /%[0-9a-f]{2}/iu.test(current);
  // Also include a delimiter-normalized variant for structural PII matching across URL paths/slugs.
  const delimiterNormalized: string[] = [];
  for (const variant of variants) {
    const normalized = variant.replace(/[-_./+]+/gu, " ");
    if (normalized !== variant) delimiterNormalized.push(normalized);
  }
  for (const item of delimiterNormalized) variants.add(item);
  return { variants: [...variants], hasMalformedPercent, excessiveNesting };
}

const IBAN_CANDIDATE = /(?<![A-Z0-9])[A-Z]{2}\d{2}(?:[\s._-]?[A-Z0-9]){11,30}(?![A-Z0-9])/giu;
const CARD_CANDIDATE = /(?<!\d)(?:\d[\s._-]?){13,19}(?!\d)/gu;
const SPANISH_DNI = /(?<!\d)\d{2}\.?\d{3}\.?\d{3}[\s._-]?[A-HJ-NP-TV-Z](?![A-Z0-9])/iu;
const SPANISH_NIE = /(?<![A-Z0-9])[XYZ][\s._-]?\d{7}[\s._-]?[A-HJ-NP-TV-Z](?![A-Z0-9])/iu;
const US_SSN = /(?<!\d)\d{3}[\s._-]\d{2}[\s._-]\d{4}(?!\d)/u;
const EMAIL_ADDRESS = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/iu;
const INTERNATIONAL_PHONE = /(?<!\d)\+[1-9](?:[\s().-]?\d){6,14}(?!\d)/u;
const SECRET_TOKEN_SHAPE =
  /\b(?:op:\/\/[^\s]+|Bearer\s+[\w.~+/=-]{8,}|Basic\s+[A-Za-z0-9+/]{16,}={0,2}|eyJ[\w-]{8,}\.[\w-]{8,}|(?:sk|fw|ek|rk|pk)[-_][\w-]{16,}|gh[opsur]_[A-Za-z0-9]{16,}|github_pat_\w{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{30,}|xox[abeoprs]-[\w-]{10,}|ops_[A-Za-z0-9+/=_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/iu;
/**
 * A real key, by how its issuer begins it. The unbroken run behind that is what a key has and a name does
 * not, such as `sk-hynix-platinum-p41-2tb`.
 */
const ACCESS_KEY =
  /(?<![\w-])(?:(?:sk[-_]|ek_|rk_|fw_)[\w-]*?(?=[A-Za-z]*\d)[A-Za-z0-9]{16}|gh[opsur]_[A-Za-z0-9]{16}|github_pat_\w{16}|glpat-[\w-]{16}|ops_eyJ|AIza[\w-]{30}|xox[abeoprs]-[\w-]{10})|-----BEGIN [A-Z ]*PRIVATE KEY-----/u;
const SENSITIVE_QUERY_PARAM =
  /[?&#](?:[\w-]*(?:token|secret|password|passwd|passphrase|api[_-]?key|auth|credential|cookie|session|iban|dni|nie|ssn|card)[\w-]*)=/iu;
// Unbroken base64/hex-style payload runs (avoids false positives on natural hyphenated English slugs).
const ENCODED_BLOB_NO_DASH = /[A-Za-z0-9+/_]{40,}={0,2}/u;
const ENCODED_BLOB_QUERY = /[A-Za-z0-9+/_-]{48,}={0,2}/u;
const LONG_HEX_RUN = /\b[0-9a-f]{32,}\b/iu;

function hasIban(text: string): boolean {
  IBAN_CANDIDATE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IBAN_CANDIDATE.exec(text)) !== null) {
    const compact = match[0].replace(/[\s._-]+/gu, "");
    if (compact.length < 15 || compact.length > 34) continue;
    const digitCount = compact.replace(/[^0-9]/gu, "").length;
    if (digitCount >= 8) return true;
  }
  return false;
}

function hasPaymentCard(text: string): boolean {
  CARD_CANDIDATE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CARD_CANDIDATE.exec(text)) !== null) {
    const digits = match[0].replace(/\D+/gu, "");
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) {
      return true;
    }
  }
  return false;
}

function matchesOwnerPhoneNumber(
  text: string,
  ownerPhoneNumbers: readonly string[] | undefined,
): boolean {
  if (!ownerPhoneNumbers?.length) return false;
  const digitsOnly = text.replace(/\D+/gu, "");
  if (digitsOnly.length < 7) return false;
  for (const raw of ownerPhoneNumbers) {
    const normalized = normalizeE164PhoneNumber(raw);
    if (!normalized) continue;
    const fullDigits = normalized.slice(1);
    if (digitsOnly.includes(fullDigits)) return true;
    if (fullDigits.length >= 10 && digitsOnly.includes(fullDigits.slice(-9))) return true;
  }
  return false;
}

function hasEncodedPayloadInSection(section: string, allowDashes: boolean): boolean {
  if (!section) return false;
  const { variants } = decodeCandidateVariants(section);
  for (const value of variants) {
    if (allowDashes ? ENCODED_BLOB_QUERY.test(value) : ENCODED_BLOB_NO_DASH.test(value)) {
      return true;
    }
    if (LONG_HEX_RUN.test(value)) return true;
  }
  return false;
}

function hasSuspiciousUrlEncodedPayload(trimmedUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    return false;
  }
  if (hasEncodedPayloadInSection(parsed.search, true)) return true;
  if (hasEncodedPayloadInSection(parsed.hash, true)) return true;
  // Inspect each URL path segment for base64/hex smuggling while preserving normal hyphenated slugs.
  for (const segment of parsed.pathname.split("/")) {
    if (!segment) continue;
    if (hasEncodedPayloadInSection(segment, false)) return true;
  }
  // Inspect subdomain labels (everything before the last two labels) for DNS tunneling/exfiltration.
  const labels = parsed.hostname.toLowerCase().replace(/\.+$/u, "").split(".");
  if (labels.length > 2) {
    for (const label of labels.slice(0, -2)) {
      if (label.length >= 32 && (/^[0-9a-f]+$/iu.test(label) || !label.includes("-"))) {
        return true;
      }
      if (label.length >= 48) return true;
    }
  }
  return false;
}

/**
 * For calls with other people. Checks a search query or URL for structural PII and secret material
 * to prevent blind
 * exfiltration (IBANs, cards, DNI/NIE/SSN, emails, phone numbers, API tokens, `op://`,
 * sensitive query params, encoded data blobs, malformed/nested percent-encoding).
 *
 * Security invariant: intentionally does NOT check the owner's spoken passphrase verifier.
 * Because `public_web_search` / `public_web_fetch` are allowlisted for unauthenticated
 * `external_public` callers outside `PhoneTrustGate`'s 3-attempt / 60s lockout—and the owner's
 * spoken passphrase is never placed in untrusted model prompts, memory, or tool outputs—checking
 * the passphrase here would add zero exfiltration protection while creating an unauthenticated
 * passphrase-confirmation oracle.
 */
export async function checkExfiltrationRisk(
  input: string,
  options: {
    mode: "query" | "url";
    ownerPhoneNumbers?: readonly string[];
  },
): Promise<{ safe: true } | { safe: false; reason: string }> {
  const maxLen = options.mode === "query" ? PUBLIC_WEB_MAX_QUERY_CHARS : PUBLIC_WEB_MAX_URL_CHARS;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > maxLen) {
    return {
      safe: false,
      reason:
        options.mode === "query"
          ? `Search query must be between 1 and ${PUBLIC_WEB_MAX_QUERY_CHARS} characters.`
          : `URL must be between 1 and ${PUBLIC_WEB_MAX_URL_CHARS} characters.`,
    };
  }

  const { variants, hasMalformedPercent, excessiveNesting } = decodeCandidateVariants(trimmed);
  if (options.mode === "url" && hasMalformedPercent) {
    return { safe: false, reason: "Blocked: URL contains malformed percent-encoding." };
  }
  if (excessiveNesting) {
    return { safe: false, reason: "Blocked: input contains excessive nested percent-encoding." };
  }

  for (const variant of variants) {
    if (hasIban(variant)) {
      return { safe: false, reason: "Blocked: input contains a sensitive financial identifier." };
    }
    if (hasPaymentCard(variant)) {
      return { safe: false, reason: "Blocked: input contains a payment card number." };
    }
    if (SPANISH_DNI.test(variant) || SPANISH_NIE.test(variant) || US_SSN.test(variant)) {
      return { safe: false, reason: "Blocked: input contains a personal government ID." };
    }
    if (EMAIL_ADDRESS.test(variant)) {
      return { safe: false, reason: "Blocked: input contains an email address." };
    }
    if (
      INTERNATIONAL_PHONE.test(variant) ||
      matchesOwnerPhoneNumber(variant, options.ownerPhoneNumbers)
    ) {
      return { safe: false, reason: "Blocked: input contains a phone number." };
    }
    if (SECRET_TOKEN_SHAPE.test(variant)) {
      return { safe: false, reason: "Blocked: input contains credential or secret material." };
    }
    if (options.mode === "url" && SENSITIVE_QUERY_PARAM.test(variant)) {
      return { safe: false, reason: "Blocked: URL contains a sensitive query parameter." };
    }
    if (
      options.mode === "query" &&
      (ENCODED_BLOB_QUERY.test(variant) || LONG_HEX_RUN.test(variant))
    ) {
      return { safe: false, reason: "Blocked: query contains an encoded data payload." };
    }
  }

  if (options.mode === "url" && hasSuspiciousUrlEncodedPayload(trimmed)) {
    return { safe: false, reason: "Blocked: URL contains an encoded data payload." };
  }

  return { safe: true };
}

/**
 * Why this may not go out in a search or an address, if so. For the owner only a real access key is
 * kept back. What they look up is theirs to send, as if they typed it themselves.
 */
async function keptBack(
  input: string,
  mode: "query" | "url",
  { isWithOthers, ownerPhoneNumbers }: Pick<UrlCheckOptions, "isWithOthers" | "ownerPhoneNumbers">,
): Promise<string | undefined> {
  if (!isWithOthers)
    return ACCESS_KEY.test(decodeValidPercentEscapes(input).decoded)
      ? "Blocked: this contains an access key."
      : undefined;
  const checked = await checkExfiltrationRisk(input, { mode, ownerPhoneNumbers });
  return checked.safe ? undefined : checked.reason;
}

type UrlCheckOptions = {
  dnsLookup?: PublicWebDnsLookup;
  allowHttpForTests?: boolean;
  /** A call with somebody else, whose limits are stricter than the owner's own. */
  isWithOthers?: boolean;
  ownerPhoneNumbers?: readonly string[];
  purpose?: "video";
};

/** The part of `validatePublicWebUrl` that asks nobody, not even for the address of the host. */
async function checkUrlOffline(
  rawUrl: string,
  options: UrlCheckOptions,
): Promise<{ ok: true; url: URL } | { ok: false; reason: string }> {
  const trimmed = rawUrl.trim();

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Invalid URL." };
  }

  const allowedProtocols = options.allowHttpForTests
    ? new Set(["https:", "http:"])
    : new Set(["https:"]);
  if (!allowedProtocols.has(url.protocol)) {
    return {
      ok: false,
      reason: `Disallowed URL scheme "${url.protocol}" (only https: is permitted).`,
    };
  }

  if (url.username || url.password) {
    return { ok: false, reason: "URLs containing embedded credentials are not permitted." };
  }

  const allowedPorts = options.allowHttpForTests
    ? new Set(["", "443", "80"])
    : new Set(["", "443"]);
  if (!allowedPorts.has(url.port)) {
    return {
      ok: false,
      reason: `Disallowed port "${url.port}" (only standard HTTPS port 443 is permitted).`,
    };
  }

  // Media hosts routinely sign the path and query, including long token values.
  const reason = options.purpose !== "video" && (await keptBack(trimmed, "url", options));
  if (reason) return { ok: false, reason };

  // Strip fragment after exfiltration inspection so fragments never leave the host.
  url.hash = "";

  const hostname = url.hostname.toLowerCase();
  const strippedHost = hostname.replace(/^\[|\]$/gu, "");
  if (isBlockedHostname(hostname)) {
    return { ok: false, reason: "Blocked URL host (private, local, or internal destination)." };
  }

  if (isIP(strippedHost) !== 0 && isBlockedIpAddress(strippedHost)) {
    return { ok: false, reason: "Blocked IP address (non-public range)." };
  }
  return { ok: true, url };
}

/**
 * Validates a URL for SSRF safety: scheme (`https:` only by default), no credentials,
 * standard port only, non-internal hostname, and DNS resolution where EVERY resolved A/AAAA
 * record must be a public IP address.
 */
export async function validatePublicWebUrl(
  rawUrl: string,
  options: UrlCheckOptions = {},
): Promise<{ ok: true; url: URL; resolvedIps: string[] } | { ok: false; reason: string }> {
  const checked = await checkUrlOffline(rawUrl, options);
  if (!checked.ok) return checked;
  const { url } = checked;
  const strippedHost = url.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (isIP(strippedHost) !== 0) return { ok: true, url, resolvedIps: [strippedHost] };

  const resolve = options.dnsLookup ?? defaultDnsLookup;
  let records: readonly { address: string }[];
  try {
    records = await resolve(strippedHost);
  } catch {
    return { ok: false, reason: "DNS lookup failed for URL host." };
  }
  if (!records.length) {
    return { ok: false, reason: "DNS lookup returned no addresses for URL host." };
  }

  const resolvedIps: string[] = [];
  for (const record of records) {
    if (isBlockedIpAddress(record.address)) {
      return {
        ok: false,
        reason: "Blocked destination: hostname resolved to a private or non-public IP address.",
      };
    }
    resolvedIps.push(record.address);
  }

  return { ok: true, url, resolvedIps };
}

/**
 * Builds a Node `net.connect` custom DNS lookup callback pinned strictly to pre-validated public IPs,
 * eliminating DNS rebinding TOCTOU between validation and TCP/TLS connect.
 */
export function createPinnedLookup(resolvedIps: readonly string[]) {
  if (!resolvedIps.length) {
    throw new Error("Pinned lookup requires at least one validated IP");
  }
  const validated = resolvedIps.map((ip) => {
    const family = isIP(ip);
    if ((family !== 4 && family !== 6) || isBlockedIpAddress(ip)) {
      throw new Error("Pinned lookup received a non-public IP address");
    }
    return { address: ip, family: family as 4 | 6 };
  });
  return (
    _hostname: string,
    lookupOptions:
      | { all?: boolean }
      | ((err: NodeJS.ErrnoException | null, address: string, family: number) => void),
    maybeCallback?: (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void,
  ) => {
    if (typeof lookupOptions === "function") {
      const first = validated[0]!;
      lookupOptions(null, first.address, first.family);
      return;
    }
    if (!maybeCallback) return;
    if (lookupOptions?.all === true) {
      maybeCallback(
        null,
        validated.map((item) => ({ address: item.address, family: item.family })),
      );
      return;
    }
    const first = validated[0]!;
    maybeCallback(null, first.address, first.family);
  };
}

export type NodeResponseStreamLike = {
  complete?: boolean;
  pause(): unknown;
  resume(): unknown;
  destroy(error?: Error): unknown;
  on(event: "data", listener: (chunk: Buffer | Uint8Array) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "close", listener: () => void): unknown;
};

/**
 * Wraps a Node `IncomingMessage`-like response stream in a pull-driven Web `ReadableStream`
 * with explicit backpressure (`res.pause()` / `pull() { res.resume(); }`) and a hard raw-byte
 * cap (`maxBytes + 1`, destroying the socket immediately once exceeded) so a fast server can
 * never buffer unbounded memory.
 */
export function createBoundedResponseStream(
  res: NodeResponseStreamLike,
  maxBytes: number,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  // Allow +1 byte past `maxBytes` so downstream `readBoundedResponseBytes` can reliably detect
  // truncation on exact-boundary payloads without buffering more than 1 extra byte.
  const hardByteCap = Math.max(1, Math.floor(maxBytes) + 1);
  let receivedBytes = 0;
  let settled = false;
  let truncatedByCap = false;

  let onAbort: (() => void) | undefined;

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const abortHandler = () => {
          if (settled) return;
          settled = true;
          res.destroy(new Error("Request aborted"));
          try {
            controller.error(new Error("Request aborted"));
          } catch {
            // Controller already closed/errored.
          }
        };
        onAbort = abortHandler;
        if (signal.aborted) {
          abortHandler();
          return;
        }
        signal.addEventListener("abort", abortHandler, { once: true });

        res.on("data", (chunk: Buffer | Uint8Array) => {
          if (settled) {
            res.destroy();
            return;
          }
          const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(Buffer.from(chunk));
          if (bytes.byteLength === 0) return;

          const remaining = hardByteCap - receivedBytes;
          if (remaining <= 0) {
            truncatedByCap = true;
            settled = true;
            signal.removeEventListener("abort", abortHandler);
            try {
              controller.close();
            } catch {
              // Already closed.
            }
            res.destroy();
            return;
          }

          const bounded = bytes.byteLength > remaining ? bytes.subarray(0, remaining) : bytes;
          receivedBytes += bounded.byteLength;
          try {
            controller.enqueue(new Uint8Array(bounded));
          } catch {
            settled = true;
            signal.removeEventListener("abort", abortHandler);
            res.destroy();
            return;
          }

          if (receivedBytes >= hardByteCap) {
            truncatedByCap = true;
            settled = true;
            signal.removeEventListener("abort", abortHandler);
            try {
              controller.close();
            } catch {
              // Already closed.
            }
            res.destroy();
            return;
          }

          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            res.pause();
          }
        });

        res.on("end", () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", abortHandler);
          try {
            controller.close();
          } catch {
            // Already closed.
          }
        });

        res.on("error", (err) => {
          if (settled || truncatedByCap) return;
          settled = true;
          signal.removeEventListener("abort", abortHandler);
          try {
            controller.error(err);
          } catch {
            // Already errored/closed.
          }
        });

        res.on("close", () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", abortHandler);
          try {
            if (res.complete === false) {
              controller.error(new Error("Response closed prematurely"));
            } else {
              controller.close();
            }
          } catch {
            // Already closed/errored.
          }
        });

        // Pause AFTER attaching the `data` listener: on real Node `IncomingMessage` streams,
        // `res.on("data", ...)` switches the stream into flowing mode unless paused afterward.
        res.pause();
      },
      pull() {
        if (!settled) {
          res.resume();
        }
      },
      cancel() {
        if (settled) return;
        settled = true;
        if (onAbort) signal.removeEventListener("abort", onAbort);
        res.destroy();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: Math.min(hardByteCap, 64 * 1024) }),
  );
}

/**
 * Stateless, zero-cookie, pinned-IP HTTP/HTTPS request preserving TLS SNI and Host headers while
 * preventing DNS rebinding between DNS validation and socket connect.
 */
function pinnedNodeFetch(
  url: URL,
  resolvedIps: readonly string[],
  headers: Record<string, string>,
  signal: AbortSignal,
  maxBytes: number,
  requestBody?: string,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("Request aborted"));
      return;
    }
    const isHttps = url.protocol === "https:";
    const hostname = url.hostname.replace(/^\[|\]$/gu, "");
    const lookup = createPinnedLookup(resolvedIps);
    const requestFn = isHttps ? nodeHttpsRequest : nodeHttpRequest;
    const req = requestFn(
      {
        protocol: url.protocol,
        hostname,
        port: url.port ? Number(url.port) : isHttps ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: requestBody ? "POST" : "GET",
        headers: {
          ...headers,
          Host: url.host,
        },
        agent: false,
        lookup: lookup as never,
        ...(isHttps && isIP(hostname) === 0 ? { servername: hostname } : {}),
        ...(isHttps ? { rejectUnauthorized: true } : {}),
      },
      (res) => {
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(key, item);
          } else {
            responseHeaders.set(key, value);
          }
        }
        const status = res.statusCode ?? 500;
        const nullBodyStatus = status === 204 || status === 205 || status === 304;
        if (nullBodyStatus) {
          res.destroy();
          resolve(new Response(null, { status, headers: responseHeaders }));
          return;
        }
        const body = createBoundedResponseStream(res, maxBytes, signal);
        resolve(
          new Response(body, {
            status,
            headers: responseHeaders,
          }),
        );
      },
    );

    const onAbort = () => {
      req.destroy(new Error("Request aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      reject(err);
    });
    req.on("close", () => {
      signal.removeEventListener("abort", onAbort);
    });
    req.end(requestBody);
  });
}

export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]{1,6});/giu, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#(\d{1,7});/gu, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replaceAll("&nbsp;", " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'");
}

function findTagEnd(html: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function extractTagName(tagInner: string): { closing: boolean; name: string } | undefined {
  let i = 0;
  while (i < tagInner.length && /\s/u.test(tagInner[i]!)) i += 1;
  const closing = tagInner[i] === "/";
  if (closing) i += 1;
  while (i < tagInner.length && /\s/u.test(tagInner[i]!)) i += 1;
  const start = i;
  while (i < tagInner.length && /[a-z0-9-]/iu.test(tagInner[i]!)) i += 1;
  if (i === start) return undefined;
  return { closing, name: tagInner.slice(start, i).toLowerCase() };
}

/**
 * Linear-time (`O(N)`) HTML-to-plain-text extractor.
 *
 * Strips comments and active/hidden tags (`script`, `style`, `noscript`, `svg`, `template`) —
 * including unclosed blocks caused by 256 KB truncation at EOF so raw script/comment bodies never
 * leak into extracted text.
 */
export function extractPlainTextFromHtml(
  html: string,
  baseUrl?: string,
  /** Gets the address of each link that the text names. */
  links: string[] = [],
): { title?: string; text: string } {
  const lower = html.toLowerCase();
  const out: string[] = [];
  let title: string | undefined;
  let destination: string | undefined;
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out.push(html.slice(i));
      break;
    }
    if (lt > i) {
      out.push(html.slice(i, lt));
    }

    // HTML comment: drop through `-->`, or drop to EOF if truncated/unclosed.
    if (html.startsWith("<!--", lt)) {
      const endComment = html.indexOf("-->", lt + 4);
      if (endComment === -1) break;
      out.push(" ");
      i = endComment + 3;
      continue;
    }

    const gt = findTagEnd(html, lt + 1);
    if (gt === -1) {
      // Unclosed tag tail at EOF: drop safely.
      break;
    }

    const tagInfo = extractTagName(html.slice(lt + 1, gt));
    i = gt + 1;
    if (!tagInfo) {
      out.push(" ");
      continue;
    }

    if (!tagInfo.closing && HIDDEN_HTML_TAGS.has(tagInfo.name)) {
      // Skip everything until matching `</tagName>` (case-insensitive); if unclosed, drop to EOF.
      const closeNeedle = `</${tagInfo.name}`;
      let searchFrom = i;
      let closed = false;
      while (searchFrom < lower.length) {
        const closePos = lower.indexOf(closeNeedle, searchFrom);
        if (closePos === -1) break;
        const afterName = closePos + closeNeedle.length;
        const boundaryChar = lower[afterName];
        if (
          boundaryChar === ">" ||
          boundaryChar === undefined ||
          /\s/u.test(boundaryChar) ||
          boundaryChar === "/"
        ) {
          const closeGt = html.indexOf(">", afterName);
          i = closeGt === -1 ? html.length : closeGt + 1;
          closed = true;
          break;
        }
        searchFrom = afterName;
      }
      if (!closed) break;
      out.push(" ");
      continue;
    }

    if (!tagInfo.closing && tagInfo.name === "title" && title === undefined) {
      const closePos = lower.indexOf("</title", i);
      if (closePos !== -1) {
        const closeGt = html.indexOf(">", closePos + 7);
        const rawTitle = html.slice(i, closePos);
        const parsedTitle = decodeHtmlEntities(rawTitle).replace(/\s+/gu, " ").trim();
        if (parsedTitle) {
          title = parsedTitle;
          out.push(parsedTitle, " ");
        }
        i = closeGt === -1 ? html.length : closeGt + 1;
        continue;
      }
    }

    if (baseUrl && tagInfo.name === "a") {
      if (tagInfo.closing) {
        if (destination) {
          out.push(" (" + destination + ")");
          links.push(destination);
        }
        destination = undefined;
      } else {
        destination = undefined;
        const href = parseTagAttributes(html.slice(lt + 1, gt)).href?.trim();
        if (href && !href.startsWith("#")) {
          try {
            const url = new URL(decodeHtmlEntities(href), baseUrl);
            url.hash = "";
            if (
              url.protocol === "https:" &&
              !url.username &&
              !url.password &&
              !url.port &&
              !isBlockedHostname(url.hostname)
            ) {
              destination = url.href;
            }
          } catch {
            destination = undefined;
          }
        }
      }
    }

    if (BLOCK_HTML_TAGS.has(tagInfo.name)) {
      out.push("\n");
    } else {
      out.push(" ");
    }
  }

  const decoded = decodeHtmlEntities(out.join(""))
    .replace(/[ \t\r\f\v]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

  return { ...(title ? { title } : {}), text: decoded };
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const encoder = new TextEncoder();
  const encoded = encoder.encode(text);
  if (encoded.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  const decoder = new TextDecoder("utf-8", { fatal: false });
  return { text: decoder.decode(encoded.subarray(0, end)), truncated: true };
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (signal.aborted) {
    throw new Error("Public web response read aborted");
  }
  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength <= maxBytes) return { bytes: buffer, truncated: false };
    return { bytes: buffer.subarray(0, maxBytes), truncated: true };
  }

  const reader = response.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      if (signal.aborted) {
        throw new Error("Public web response read aborted");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        if (value.byteLength > remaining) truncated = true;
        if (!truncated) {
          const extra = await reader.read();
          if (!extra.done && extra.value && extra.value.byteLength > 0) {
            truncated = true;
          }
        }
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  if (signal.aborted) {
    throw new Error("Public web response read aborted");
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: combined, truncated };
}

function createCombinedAbortSignal(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("Public web request timed out")),
    timeoutMs,
  );
  const onParentAbort = () => controller.abort(parentSignal?.reason ?? new Error("Aborted"));
  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

function parseTagAttributes(tagSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  // Skip tag name.
  while (i < tagSource.length && !/\s/u.test(tagSource[i]!)) i += 1;
  while (i < tagSource.length) {
    while (i < tagSource.length && /[\s/]/u.test(tagSource[i]!)) i += 1;
    if (i >= tagSource.length) break;
    const nameStart = i;
    while (i < tagSource.length && /[a-z0-9_:-]/iu.test(tagSource[i]!)) i += 1;
    const name = tagSource.slice(nameStart, i).toLowerCase();
    if (!name) {
      i += 1;
      continue;
    }
    while (i < tagSource.length && /\s/u.test(tagSource[i]!)) i += 1;
    if (tagSource[i] !== "=") {
      attrs[name] = "";
      continue;
    }
    i += 1;
    while (i < tagSource.length && /\s/u.test(tagSource[i]!)) i += 1;
    if (i >= tagSource.length) break;
    const quote = tagSource[i];
    if (quote === '"' || quote === "'") {
      i += 1;
      const valStart = i;
      const valEnd = tagSource.indexOf(quote, valStart);
      if (valEnd === -1) {
        attrs[name] = tagSource.slice(valStart);
        break;
      }
      attrs[name] = tagSource.slice(valStart, valEnd);
      i = valEnd + 1;
    } else {
      const valStart = i;
      while (i < tagSource.length && !/[\s>]/u.test(tagSource[i]!)) i += 1;
      attrs[name] = tagSource.slice(valStart, i);
    }
  }
  return attrs;
}

function hasCssClass(classValue: string | undefined, target: string): boolean {
  if (!classValue) return false;
  return classValue.split(/\s+/u).includes(target);
}

/** One page has one address, by either scheme, with or without `www.` and a final slash. */
function pageAddress(raw: string): string | undefined {
  const url = URL.parse(raw);
  if (!url || !/^https?:$/u.test(url.protocol)) return;
  url.protocol = "https:";
  url.hostname = url.hostname.replace(/^www\./u, "");
  url.pathname = url.pathname.replace(/\/$/u, "");
  url.hash = "";
  return url.href;
}

const OPENS = new Set("('[{“‘«*");
const CLOSES = new Set(")'’]}”»*.,;:!?…");

/** Whether an address ends before this character. */
const isBreak = (code: number) =>
  code <= 0x20 ||
  code === 0x22 || // "
  code === 0x3c || // <
  code === 0x3e || // >
  code === 0x60 || // `
  (code >= 0x80 && /\s/u.test(String.fromCharCode(code)));
/** What an address cannot do without. Ordinary words are passed over quickly. */
const ADDRESS_MARK = /https?:\/\/|\.\p{L}{2}/giu;
/** Without a scheme, a number, a mail address or the end of a sentence would pass for a host. */
const HOST = /^[^/?#:@\\]+\.(?:\p{L}{2,}|xn--[a-z\d-]+)(?::\d+)?(?:[/?#]|$)/iu;
/**
 * How many addresses of one text are looked at, so that a huge one cannot hold up a call. One after
 * that counts as made up.
 */
export const MAX_ADDRESSES = 5_000;

/**
 * The addresses that stand in a text, each as it is opened. People leave out the scheme, and the
 * space before one. One that is written with a sign behind it can be meant with or without that.
 */
function wordsWithAddresses(text: string, limit = MAX_ADDRESSES): string[][] {
  const found: string[][] = [];
  let next = 0;
  for (let looked = 0; looked < limit;) {
    ADDRESS_MARK.lastIndex = next;
    const mark = ADDRESS_MARK.exec(text);
    if (!mark) break;
    let from = mark.index;
    while (from > next && !isBreak(text.charCodeAt(from - 1))) from--;
    next = mark.index;
    while (next < text.length && !isBreak(text.charCodeAt(next))) next++;

    const word = text.slice(from, next);
    const scheme = word.search(/https?:\/\//iu);
    let start = Math.max(scheme, 0);
    let end = word.length;
    if (scheme < 0) while (OPENS.has(word[start]!)) start++;
    while (end > start && CLOSES.has(word[end - 1]!)) end--;
    const bare = word.slice(start, end);
    const written = new Set([word.slice(start), bare, bare.replace(/['’]s$/u, "")]);
    const likely = [...written].filter((one) => scheme >= 0 || HOST.test(one));
    if (!likely.length) continue;
    looked++;
    found.push(likely.flatMap((one) => URL.parse(scheme < 0 ? `https://${one}` : one)?.href ?? []));
  }
  return found;
}
const addressesIn = (text: string, limit?: number) => wordsWithAddresses(text, limit).flat();

/** Every text in what a tool was given or gave back. Some tools send JSON as a text. */
function* textsIn(value: unknown): Generator<string> {
  if (typeof value === "string") {
    yield value;
    if (!/^\s*[[{]/u.test(value)) return;
    try {
      yield* textsIn(JSON.parse(value));
    } catch {
      // It only looks like JSON.
    }
  } else if (value && typeof value === "object")
    for (const one of Object.values(value)) yield* textsIn(one);
}

/** What somebody finishes themselves in the app that opens. Nothing goes out before that. */
const ONLY_PREPARES: ReadonlySet<string> = new Set([
  "SEND",
  "SENDTO",
  "INSERT",
  "EDIT",
  "INSERT_OR_EDIT",
]);
/**
 * The web addresses that an app may open for this request, each as it can be meant. An address can be
 * a parameter of another scheme or a text to search for. A bare host is left out, because the name of
 * an Android package looks the same.
 */
export function addressesOpenedBy(request: {
  action?: unknown;
  data?: unknown;
  extras?: unknown;
}): string[][] {
  const { action, data, extras } = request;
  if (
    ONLY_PREPARES.has(
      String(action)
        .trim()
        .replace(/^android\.intent\.action\./u, ""),
    )
  )
    return [];
  const url = typeof data === "string" ? URL.parse(data.trim()) : null;
  if (url && /^https?:$/u.test(url.protocol)) return [[url.href], ...addressesOpenedBy({ extras })];
  const texts = new Set<string>();
  const add = (text: string) => {
    texts.add(text);
    let decoded = decodeValidPercentEscapes(text);
    for (let pass = 0; decoded.decodedAny && pass < 3; pass++) {
      texts.add(decoded.decoded);
      decoded = decodeValidPercentEscapes(decoded.decoded);
    }
  };
  for (const text of textsIn([data, extras])) {
    add(text);
    for (const value of URL.parse(text)?.searchParams.values() ?? []) add(value);
  }
  return [...texts].flatMap((text) => {
    const hasScheme = /https?:\/\//iu.test(text);
    return wordsWithAddresses(text).filter(
      (word) => hasScheme || word.some((address) => address !== `${new URL(address).origin}/`),
    );
  });
}

/** Text without the differences that an address can have between a query and a result. */
const foldAddress = (text: string) =>
  decodeValidPercentEscapes(text)
    .decoded.replace(/[\s+]+/gu, "")
    .toLowerCase();

/**
 * Whether a search only repeats an address that a query already named. Its path or one of its
 * parameters is enough, because a provider may complete or tidy the rest. A bare home page has
 * neither, and opening one does nothing. She may not add to it (`found`).
 */
function isRepeated(address: string, foldedQueries: string[]): boolean {
  const url = URL.parse(address);
  if (!url) return true;
  const parameters = url.search.slice(1).split("&");
  return [url.pathname.replace(/\/+$/u, ""), ...parameters.filter((part) => part.includes("="))]
    .map(foldAddress)
    .some((part) => part && foldedQueries.some((query) => query.includes(part)));
}

/** Behind the `#` stands what a page's own scripts can read, though the request leaves it out. */
const hashOf = (address: string) => URL.parse(address)?.hash ?? "";
const pageOf = (address: string) => pageAddress(address) ?? address;
/** A page, whatever a query adds to it, after every page above it on its site. */
function pagesDownTo(address: string): string[] {
  const { host = "", pathname = "", username, password } = URL.parse(pageOf(address)) ?? {};
  if (!host || username || password) return [];
  const parts = pathname.replace(/\/$/u, "").split("/");
  return parts.map((_, at) => host + parts.slice(0, at + 1).join("/"));
}
const barePageOf = (address: string) => pagesDownTo(address).at(-1) ?? address;
/**
 * How a query may name the host: also with accents, or without what stands before its domain. A public
 * ending such as `co.uk` alone names no site.
 */
function hostNamesOf(address: string): string[] {
  const hostname = (URL.parse(address)?.hostname ?? "").replace(/\.+$/u, "");
  return [hostname, domainToUnicode(hostname)].flatMap((host) => {
    const labels = host.split(".");
    return labels
      .slice(0, -1)
      .map((_, n) => labels.slice(n).join("."))
      .filter((name) => !TWO_PART_PUBLIC_SUFFIXES.has(name));
  });
}
/** Whether the owner's words name the page of this address. */
export const isTypedIn = (ownerWords: string, address: string) =>
  addressesIn(ownerWords).map(pageOf).includes(pageOf(address));
/** The words alone, because a page writes its own sections with hyphens or without. */
const lettersOf = (text: string) => foldAddress(text).replace(/[^\p{L}\p{N}]+/gu, "");
/**
 * What goes on with the word that this letter is at the edge of. A word in Latin letters ends where
 * another script begins, as in `collect.exampleの`. Other scripts can do without spaces, so that nobody
 * can tell where a word of theirs ends.
 */
const wordBeside = (letter = "") =>
  /[\p{Script=Latin}\p{N}]/u.test(letter) ? "[\\p{Script=Latin}\\p{N}]" : "[]";
/**
 * Whether a query names this host, however its letters are parted. It has to begin and end where a word
 * does: "Madrid España" does not name `madrid.es`.
 */
function namesHost(query: string, host: string) {
  const letters = [...lettersOf(host)];
  const whole = new RegExp(
    `(?<!${wordBeside(letters[0])})${letters.join("[^\\p{L}\\p{N}]*")}(?!${wordBeside(letters.at(-1))})`,
    "u",
  );
  return whole.test(decodeValidPercentEscapes(query).decoded.toLowerCase());
}

/**
 * The addresses that somebody gave in one conversation, so she did not put them together. She may
 * reuse what an earlier request found, so they are kept as long as it has the same thread.
 */
export class WebAddresses {
  /** What a search found, and the addresses on pages that were reached from there. */
  readonly #offered = new Set<string>();
  /**
   * Those that she may add to: the same pages, whatever a query adds to them, and those that the owner
   * typed. Not one whose host her own search named, or what she reached from there, because she can have
   * the name from what she read.
   */
  readonly #pages = new Set<string>();
  /** Every page that was opened, the addresses on it, and those that the owner typed. */
  readonly #linked = new Set<string>();
  /** Those that came with something behind the `#`. */
  readonly #sections = new Set<string>();
  /** The addresses in what she read of the owner's, letter by letter. */
  readonly #read = new Set<string>();
  /**
   * The addresses that she put together and gave a tool, with what stands behind the `#` and without. A tool
   * that repeats one does not give it, and neither does one that cuts it short.
   */
  readonly #written = new Set<string>();
  readonly #queries: string[] = [];

  #give(address: string) {
    this.#linked.add(pageOf(address));
    if (hashOf(address)) this.#sections.add(pageOf(address) + hashOf(address));
  }

  #offer(address: string, mayAdd: boolean) {
    this.#offered.add(pageOf(address));
    if (mayAdd) this.#pages.add(barePageOf(address));
  }

  searched(query: string) {
    this.#queries.push(query);
  }

  found(results: PublicWebSearchResultItem[]) {
    const folded = this.#queries.map(foldAddress);
    for (const { url } of results) {
      if (isRepeated(url, folded)) continue;
      const hosts = hostNamesOf(url);
      const naming = this.#queries.filter((query) => hosts.some((host) => namesHost(query, host)));
      this.#offer(url, !naming.length);
      // A provider can only repeat words behind the `#` if the query names the page as well.
      const section = lettersOf(hashOf(url));
      if (section && !naming.some((query) => lettersOf(query).includes(section))) this.#give(url);
    }
  }

  /** A page from elsewhere, such as one that a mail names, offers nothing. */
  opened(asked: string, page: string, links: readonly string[], text: string) {
    const isOffered = this.isOffered(asked);
    const mayAdd = this.#pages.has(barePageOf(asked));
    const linked = links.slice(0, MAX_ADDRESSES);
    for (const address of [
      // Behind the `#` of the page itself is only what she asked for.
      pageOf(page),
      ...linked,
      ...addressesIn(text, MAX_ADDRESSES - linked.length),
    ]) {
      this.#give(address);
      if (isOffered) this.#offer(address, mayAdd);
    }
  }

  /** The owner typed this. */
  typed(words: string) {
    for (const address of addressesIn(words)) {
      this.#give(address);
      this.#pages.add(barePageOf(address));
    }
  }

  /** She gave this to a tool. What somebody gave her before is not hers. */
  wrote(input: unknown) {
    const isKnown = (address: string) => this.isRead(address) || this.isGivenLink(address, "");
    for (const text of textsIn(input))
      for (const word of wordsWithAddresses(text))
        if (!word.some(isKnown))
          for (const address of word)
            this.#written.add(pageOf(address)).add(pageOf(address) + hashOf(address));
  }

  /** She read this in the owner's notes, calendar, mail or messages. */
  read(data: unknown) {
    const written = [...this.#written];
    const isHers = (address: string) => {
      const page = pageOf(address);
      const start = (page + hashOf(address)).replace(/\/$/u, "");
      return this.#written.has(page) || written.some((one) => one.startsWith(start));
    };
    for (const text of textsIn(data))
      for (const word of wordsWithAddresses(text))
        if (!word.some(isHers)) for (const address of word) this.#read.add(address);
  }

  isOffered(url: string) {
    return this.#offered.has(pageOf(url));
  }

  /**
   * Whether it only adds to the end of a page that a search led to or that the owner named. A slash that
   * is written as `%2F` or `%5C` can lead a server back up from there, to another page, and so can `..;`.
   */
  addsToPage(url: string, ownerWords: string) {
    const typed = new Set(addressesIn(ownerWords).map(barePageOf));
    const whole = barePageOf(url);
    return pagesDownTo(url).some(
      (page) =>
        (this.#pages.has(page) || typed.has(page)) &&
        !/%(?:2f|5c)|\/(?:\.|%2e){2};/iu.test(whole.slice(page.length)),
    );
  }

  /** Whether it stands, letter by letter, in what she read of the owner's. */
  isRead(url: string) {
    return this.#read.has(URL.parse(url)?.href ?? "");
  }

  /**
   * Whether somebody gave the address of this page, other than by what she read of the owner's.
   * `ownerWords` is what they just said.
   */
  isGiven(url: string, ownerWords: string) {
    const address = pageAddress(url);
    return (
      address !== undefined &&
      (this.#offered.has(address) || this.#linked.has(address) || isTypedIn(ownerWords, address))
    );
  }

  /** The same for a link, which takes along what stands behind the `#`. */
  isGivenLink(url: string, ownerWords: string) {
    const hash = hashOf(url);
    return (
      this.isGiven(url, ownerWords) &&
      (!hash ||
        this.#sections.has(pageOf(url) + hash) ||
        [hash, decodeValidPercentEscapes(hash).decoded].some((part) => ownerWords.includes(part)))
    );
  }
}

function publicSourceUrl(raw: string) {
  const url = URL.parse(raw);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    isBlockedHostname(url.hostname)
  )
    return;
  if (url.searchParams.get("utm_source") === "openai") url.searchParams.delete("utm_source");
  return url.href;
}

type SearchOutput = {
  type: string;
  status?: string;
  action?: { sources?: { type: string; url?: string }[] };
  content?: { annotations?: { type: string; title?: string; url?: string }[] }[];
};
function openAiResults({ output = [] }: { output?: SearchOutput[] }, limit: number) {
  const sources = new Set<string>();
  const titles = new Map<string, string>();
  for (const item of output) {
    if (item.type !== "message") continue;
    for (const part of item.content ?? []) {
      for (const citation of part.annotations ?? []) {
        if (citation.type !== "url_citation" || !citation.url || !citation.title) continue;
        const url = publicSourceUrl(citation.url);
        if (url) titles.set(url, truncateUtf8(citation.title, 200).text);
      }
    }
  }
  for (const item of output) {
    if (item.type !== "web_search_call" || item.status !== "completed") continue;
    for (const source of item.action?.sources ?? []) {
      if (source.type !== "url" || !source.url) continue;
      const url = publicSourceUrl(source.url);
      if (url) sources.add(url);
    }
  }
  const cited = [...titles.keys()].filter((url) => sources.has(url));
  return [...new Set([...cited, ...sources])].slice(0, limit).map((url) => ({
    title: titles.get(url) ?? new URL(url).hostname,
    url,
    snippet: "",
  }));
}

/** Linear-time DuckDuckGo HTML result parser handling attributes in any order. */
function parseDuckDuckGoHtmlResults(html: string, maxResults: number): PublicWebSearchResultItem[] {
  const lower = html.toLowerCase();
  const anchors: Array<{ href: string; title: string }> = [];
  const snippets: string[] = [];
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    const gt = findTagEnd(html, lt + 1);
    if (gt === -1) break;
    const rawTag = html.slice(lt + 1, gt);
    const info = extractTagName(rawTag);
    i = gt + 1;
    if (!info || info.closing) continue;

    if (info.name === "a" || info.name === "div" || info.name === "span") {
      const attrs = parseTagAttributes(rawTag);
      const isResultAnchor =
        info.name === "a" && hasCssClass(attrs.class, "result__a") && attrs.href;
      const isSnippet = hasCssClass(attrs.class, "result__snippet");
      if (!isResultAnchor && !isSnippet) continue;

      const closeNeedle = `</${info.name}`;
      const closePos = lower.indexOf(closeNeedle, i);
      if (closePos === -1) break;
      const closeGt = html.indexOf(">", closePos + closeNeedle.length);
      const innerHtml = html.slice(i, closePos);
      const plain = extractPlainTextFromHtml(innerHtml).text.replace(/\s+/gu, " ").trim();
      i = closeGt === -1 ? html.length : closeGt + 1;

      if (isResultAnchor) {
        anchors.push({ href: decodeHtmlEntities(attrs.href!), title: plain });
      } else if (isSnippet) {
        snippets.push(plain);
      }
    }
  }

  const results: PublicWebSearchResultItem[] = [];
  for (let idx = 0; idx < anchors.length && results.length < maxResults; idx += 1) {
    const { href, title } = anchors[idx]!;
    const snippet = snippets[idx] ?? "";
    if (!title) continue;
    let url = href;
    try {
      const parsed = new URL(href, DUCKDUCKGO_HTML_ENDPOINT);
      if (parsed.hostname.endsWith("duckduckgo.com") && parsed.searchParams.has("uddg")) {
        url = parsed.searchParams.get("uddg") ?? href;
      } else {
        url = parsed.toString();
      }
      const checked = new URL(url);
      if (checked.protocol !== "https:" && checked.protocol !== "http:") continue;
      url = checked.toString();
    } catch {
      continue;
    }
    results.push({
      title: truncateUtf8(title, 200).text,
      url: truncateUtf8(url, PUBLIC_WEB_MAX_URL_CHARS).text,
      snippet: truncateUtf8(snippet, 400).text,
    });
  }
  return results;
}

/**
 * Creates a stateless, unprivileged, SSRF-hardened `OperatorToolBinding` providing
 * `public_web_search` and `public_web_fetch` for owner research or external phone verification.
 *
 * Results are always returned as `{ kind: "untrusted", source: "public_web", data }` so
 * `BrainOperator` fences them inside `<untrusted_data_<nonce> source="public_web">`.
 */
export function createPublicWebVerifyBinding(
  options: PublicWebVerifyOptions = {},
): OperatorToolBinding {
  if (options.braveSearchApiKey) {
    protectText(options.braveSearchApiKey);
  }
  const braveKey = options.braveSearchApiKey?.trim();
  const openAiKey = options.ownerResearch && !braveKey ? options.openAiApiKey?.trim() : undefined;
  if (openAiKey) protectText(openAiKey);
  const customFetch = options.fetch;
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  const maxLookups = options.maxLookupsPerCall ?? Number.POSITIVE_INFINITY;
  const timeoutMs = options.timeoutMs ?? PUBLIC_WEB_DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? PUBLIC_WEB_MAX_REDIRECTS;
  const owner = options.ownerResearch === true;
  const isWithOthers = !owner || options.isWithOthers === true;
  const whole = (url: string) =>
    isWithOthers ? truncateUtf8(url, PUBLIC_WEB_MAX_URL_CHARS).text : url;
  const maxResponseBytes =
    options.maxResponseBytes ?? (owner ? 4 * 1024 * 1024 : PUBLIC_WEB_MAX_RESPONSE_BYTES);
  const voiceAnswer =
    owner && options.voiceRequest
      ? " Live call. Give just the requested fact or a single recommendation with a reason. Keep any essential qualification brief."
      : "";
  const searchSchema = isWithOthers ? publicWebSearchInputSchema : ownerSearchSchema;
  const fetchSchema = owner ? ownerFetchSchema : publicWebFetchInputSchema;
  type WebPage = {
    text: string;
    nextOffset: number;
    contentType: string;
    title?: string;
    truncated: boolean;
    status: number;
  };
  const pages = new Map<string, WebPage>();
  const { addresses = new WebAddresses() } = options;
  const maxExtractedTextBytes =
    options.maxExtractedTextBytes ?? (owner ? 16 * 1024 : PUBLIC_WEB_MAX_EXTRACTED_TEXT_BYTES);
  const urlChecks: UrlCheckOptions = {
    dnsLookup,
    allowHttpForTests: options.allowHttpForTests === true,
    isWithOthers,
    ownerPhoneNumbers: options.ownerPhoneNumbers,
  };

  function pageResult(url: string, page: WebPage) {
    const { text, title, nextOffset: offset, truncated, ...metadata } = page;
    const chunk = truncateUtf8(text.slice(offset), maxExtractedTextBytes);
    const nextOffset =
      owner && chunk.truncated && chunk.text.length ? offset + chunk.text.length : undefined;
    if (nextOffset) pages.set(url, { ...page, nextOffset });
    else pages.delete(url);
    return {
      kind: "untrusted",
      source: PUBLIC_WEB_UNTRUSTED_SOURCE,
      data: {
        url,
        ...metadata,
        ...(title && { title: truncateUtf8(title, 200).text }),
        text: chunk.text,
        truncated: truncated || chunk.truncated,
        ...(nextOffset && { nextOffset }),
        ...(owner && truncated && { downloadTruncated: true }),
      },
    };
  }

  let lookupsUsed = 0;
  let searching = false;

  async function executeIsolatedRequest(
    url: URL,
    resolvedIps: readonly string[],
    headers: Record<string, string>,
    redirectMode: "manual" | "error",
    signal: AbortSignal,
    body?: string,
  ): Promise<Response> {
    if (customFetch) {
      return customFetch(url.toString(), {
        method: body ? "POST" : "GET",
        body,
        credentials: "omit",
        redirect: redirectMode,
        cache: "no-store",
        signal,
        headers,
      });
    }
    const response = await pinnedNodeFetch(
      url,
      resolvedIps,
      headers,
      signal,
      maxResponseBytes,
      body,
    );
    if (
      redirectMode === "error" &&
      (response.status === 301 ||
        response.status === 302 ||
        response.status === 303 ||
        response.status === 307 ||
        response.status === 308)
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Unexpected redirect on pinned API request");
    }
    return response;
  }

  async function safeStatelessFetch(
    initialUrl: string,
    signal: AbortSignal,
    fetchOpts: { maxHops?: number; allowedRedirectHostSuffix?: string } = {},
  ): Promise<
    | {
        ok: true;
        finalUrl: string;
        status: number;
        contentType: string;
        bytes: Uint8Array;
        truncated: boolean;
      }
    | { ok: false; reason: string }
  > {
    const hopLimit = fetchOpts.maxHops ?? maxRedirects;
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= hopLimit; hop += 1) {
      const checked = await validatePublicWebUrl(currentUrl, urlChecks);
      if (!checked.ok) {
        return { ok: false, reason: checked.reason };
      }
      if (hop > 0 && fetchOpts.allowedRedirectHostSuffix) {
        const host = checked.url.hostname.toLowerCase();
        const suffix = fetchOpts.allowedRedirectHostSuffix;
        if (host !== suffix && !host.endsWith(`.${suffix}`)) {
          return { ok: false, reason: "Blocked off-origin redirect on pinned search endpoint." };
        }
      }

      let response: Response;
      try {
        response = await executeIsolatedRequest(
          checked.url,
          checked.resolvedIps,
          {
            Accept: "text/html, text/plain, application/json;q=0.8",
            "User-Agent": NEUTRAL_USER_AGENT,
          },
          "manual",
          signal,
        );
      } catch {
        return { ok: false, reason: "Public web fetch failed or timed out." };
      }

      if (
        response.status === 301 ||
        response.status === 302 ||
        response.status === 303 ||
        response.status === 307 ||
        response.status === 308
      ) {
        await response.body?.cancel().catch(() => undefined);
        if (hop >= hopLimit) {
          return { ok: false, reason: `Too many redirects (max ${hopLimit}).` };
        }
        const location = response.headers.get("location");
        if (!location) {
          return { ok: false, reason: "Redirect response missing Location header." };
        }
        try {
          currentUrl = new URL(location, checked.url).toString();
        } catch {
          return { ok: false, reason: "Redirect Location header is not a valid URL." };
        }
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { ok: false, reason: `Public web request returned HTTP ${response.status}.` };
      }

      const rawContentType = (response.headers.get("content-type") ?? "text/plain")
        .split(";")[0]!
        .trim()
        .toLowerCase();
      if (
        !ALLOWED_CONTENT_TYPES.has(rawContentType) &&
        !(owner && !fetchOpts.allowedRedirectHostSuffix && rawContentType === "application/pdf")
      ) {
        await response.body?.cancel().catch(() => undefined);
        return {
          ok: false,
          reason: `Unsupported content type "${rawContentType}" for public web verification.`,
        };
      }

      try {
        const { bytes, truncated } = await readBoundedResponseBytes(
          response,
          maxResponseBytes,
          signal,
        );
        return {
          ok: true,
          finalUrl: checked.url.toString(),
          status: response.status,
          contentType: rawContentType,
          bytes,
          truncated,
        };
      } catch {
        return { ok: false, reason: "Public web fetch failed or timed out." };
      }
    }

    return { ok: false, reason: `Too many redirects (max ${hopLimit}).` };
  }

  /** The provider sometimes answers at once with no sources, and the same query then works. */
  async function runSearchApi(query: string, maxResults: number, signal: AbortSignal) {
    const first = await searchApiOnce(query, maxResults, signal);
    if (!("empty" in first) || signal.aborted || lookupsUsed >= maxLookups) return first;
    lookupsUsed += 1;
    return searchApiOnce(query, maxResults, signal);
  }

  async function searchApiOnce(
    query: string,
    maxResults: number,
    signal: AbortSignal,
  ): Promise<
    | { backend: "brave" | "openai"; results: PublicWebSearchResultItem[] }
    | { denied: string; empty?: true }
  > {
    if (!braveKey && !openAiKey) return { denied: "Public web search is not configured." };
    const createdAt = new Date().toISOString();
    const searchUrl = new URL(
      braveKey ? BRAVE_SEARCH_ENDPOINT : "https://api.openai.com/v1/responses",
    );
    let body: string | undefined;
    if (braveKey) {
      searchUrl.searchParams.set("q", query);
      searchUrl.searchParams.set("count", String(maxResults));
    } else {
      body = JSON.stringify({
        model: OPENAI_SEARCH_MODEL,
        reasoning: { effort: "none" },
        store: false,
        instructions:
          "Run exactly one search with the given query verbatim. Return only the titles of the results with citations, ranking official primary sources and matching locations first. Never answer the query or run follow-up searches.",
        input: query,
        tools: [{ type: "web_search", search_context_size: "medium" }],
        tool_choice: "required",
        max_tool_calls: 1,
        max_output_tokens: 500,
        include: ["web_search_call.action.sources"],
      });
    }
    const checked = await validatePublicWebUrl(searchUrl.toString(), {
      dnsLookup,
      allowHttpForTests: false,
      isWithOthers,
      ownerPhoneNumbers: options.ownerPhoneNumbers,
    });
    if (!checked.ok) return { denied: checked.reason };

    let response: Response;
    try {
      response = await executeIsolatedRequest(
        checked.url,
        checked.resolvedIps,
        {
          "User-Agent": NEUTRAL_USER_AGENT,
          Accept: "application/json",
          ...(braveKey
            ? { "X-Subscription-Token": braveKey }
            : {
                Authorization: `Bearer ${openAiKey}`,
                "Content-Type": "application/json",
              }),
        },
        // Never follow redirects when sending a search API subscription key.
        "error",
        signal,
        body,
      );
    } catch {
      return { denied: "Public web search request failed or timed out." };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { denied: `Public web search returned HTTP ${response.status}.` };
    }

    let bytes: Uint8Array;
    try {
      ({ bytes } = await readBoundedResponseBytes(response, maxResponseBytes, signal));
    } catch {
      return { denied: "Public web search request failed or timed out." };
    }

    try {
      if (!braveKey) {
        const payload = await readMeteredResponse(
          new Response(new TextDecoder().decode(bytes)),
          OPENAI_SEARCH_MODEL,
          createdAt,
          options.onUsage,
          options.usageOwner,
        );
        const results = openAiResults(payload, maxResults);
        return results.length
          ? { backend: "openai", results }
          : {
              denied: "No usable public search results. The search provider may be unavailable.",
              empty: true,
            };
      }
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
        web?: { results?: Array<{ title?: unknown; url?: unknown; description?: unknown }> };
      };
      const rawItems = Array.isArray(parsed.web?.results) ? parsed.web.results : [];
      const results: PublicWebSearchResultItem[] = [];
      for (const item of rawItems) {
        if (results.length >= maxResults) break;
        if (typeof item.title !== "string" || typeof item.url !== "string") continue;
        try {
          const parsedUrl = new URL(item.url);
          if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") continue;
        } catch {
          continue;
        }
        results.push({
          title: truncateUtf8(item.title.trim(), 200).text,
          url: whole(item.url.trim()),
          snippet:
            typeof item.description === "string"
              ? truncateUtf8(
                  extractPlainTextFromHtml(item.description).text.replace(/\s+/gu, " ").trim(),
                  400,
                ).text
              : "",
        });
      }
      return { backend: "brave", results };
    } catch {
      return { denied: "Public web search returned unreadable JSON." };
    }
  }

  async function runDuckDuckGoSearch(
    query: string,
    maxResults: number,
    signal: AbortSignal,
  ): Promise<{ backend: "duckduckgo"; results: PublicWebSearchResultItem[] } | { denied: string }> {
    const searchUrl = new URL(DUCKDUCKGO_HTML_ENDPOINT);
    searchUrl.searchParams.set("q", query);
    const fetched = await safeStatelessFetch(searchUrl.toString(), signal, {
      maxHops: 1,
      allowedRedirectHostSuffix: "duckduckgo.com",
    });
    if (!fetched.ok) return { denied: fetched.reason };
    const html = new TextDecoder("utf-8", { fatal: false }).decode(fetched.bytes);
    return {
      backend: "duckduckgo",
      results: parseDuckDuckGoHtmlResults(html, maxResults),
    };
  }

  return {
    tools: [
      {
        name: PUBLIC_WEB_SEARCH_TOOL_NAME,
        description: owner
          ? "Search the public web for current facts. Reuse relevant results already in this conversation for follow-ups unless a refresh is needed. Use the latest corrected public name and locality. For a common business name with no locality in context, ask which town before searching. Start with ONE focused query, then open the official source with public_web_fetch. Search again only for missing information. On a service outage, report the failure and ask for a direct link." +
            (isWithOthers ? " Never send private context, personal data or secrets." : "") +
            voiceAnswer
          : "Run a stateless, unprivileged public web search to verify public business info (opening hours, addresses, specs). Never pass personal data, phone numbers, emails, IDs, or passphrases.",
        inputSchema: searchSchema,
        ...(owner && { publicSubjectField: "query" }),
        validateRawArguments: true as const,
      },
      {
        name: PUBLIC_WEB_FETCH_TOOL_NAME,
        description: owner
          ? "Read a public HTTPS page or text PDF. For a menu request, follow the official menu link through any overview to the actual dish and price list. Use url with nextOffset as offset for more. Reuse a page you already read. Match the branch, item and price, preserving units and conditions. Omit rankings. Never guess ingredients or prices from an image or missing text. If unavailable, explain briefly and ask for a link or photo. Once this request has read something private of the owner's, such as mail, messages, notes, the calendar, files or memories, an address that you put together or add to is not opened. Use one from a search, an opened page, what you read or the owner's words, exactly as it stands there. After only their calendar, notes, reminders or memories you may add to the end of a page that a search led to or that they named, such as the date and time on a booking page. Searching for the address itself does not help." +
            (isWithOthers ? " Never send private data." : "") +
            voiceAnswer
          : "Fetch a public HTTPS webpage with zero cookies or authentication and return bounded plain text to verify public facts mid-call. Private networks, local hosts, and personal data in URLs are blocked.",
        inputSchema: fetchSchema,
        validateRawArguments: true as const,
      },
    ],
    async invoke(name, rawArgs, call) {
      if (call.signal?.aborted) {
        return { kind: "denied", reason: "Public web lookup was aborted." };
      }
      if (name !== PUBLIC_WEB_SEARCH_TOOL_NAME && name !== PUBLIC_WEB_FETCH_TOOL_NAME) {
        return { kind: "denied", reason: `Unknown public web tool "${name}".` };
      }

      const input =
        name === PUBLIC_WEB_FETCH_TOOL_NAME ? fetchSchema.safeParse(rawArgs).data : undefined;
      if (input && "offset" in input && input.offset !== undefined) {
        const page = pages.get(input.url);
        if (!page || page.nextOffset !== input.offset)
          return {
            kind: "denied",
            reason: "Use the returned URL and nextOffset from the current lookup.",
          };
        return pageResult(input.url, page);
      }

      const voiceSearch = owner && options.voiceRequest && name === PUBLIC_WEB_SEARCH_TOOL_NAME;
      if (voiceSearch && searching) {
        return {
          kind: "denied",
          reason:
            "Skipped parallel search. Read the first results, then search again if still needed.",
        };
      }
      if (lookupsUsed >= maxLookups) {
        return {
          kind: "denied",
          reason: `Public web lookup limit (${maxLookups} per call) reached.`,
        };
      }
      // Consume budget before any network I/O to prevent blind probing/exfiltration retries.
      lookupsUsed += 1;

      const { signal, cleanup } = createCombinedAbortSignal(
        openAiKey && name === PUBLIC_WEB_SEARCH_TOOL_NAME
          ? (options.timeoutMs ?? 15_000)
          : timeoutMs,
        call.signal,
      );
      if (voiceSearch) searching = true;
      try {
        if (name === PUBLIC_WEB_SEARCH_TOOL_NAME) {
          const parsed = searchSchema.safeParse(rawArgs);
          if (!parsed.success) {
            return { kind: "denied", reason: "Invalid public_web_search arguments." };
          }
          const { query, maxResults = PUBLIC_WEB_MAX_SEARCH_RESULTS } = parsed.data;
          const reason = await keptBack(query, "query", urlChecks);
          if (reason) return { kind: "denied", reason };
          addresses.searched(query);

          if (options.searchBackend) {
            try {
              const out = await options.searchBackend(query, maxResults, signal);
              addresses.found(out.results);
              return {
                kind: "untrusted",
                source: PUBLIC_WEB_UNTRUSTED_SOURCE,
                data: {
                  query,
                  backend: out.backend,
                  results: out.results.slice(0, maxResults).map((item) => ({
                    title: truncateUtf8(item.title, 200).text,
                    url: whole(item.url),
                    snippet: truncateUtf8(item.snippet, 400).text,
                  })),
                },
              };
            } catch {
              return { kind: "denied", reason: "Public web search failed." };
            }
          }

          const searchResult =
            owner || braveKey
              ? await runSearchApi(query, maxResults, signal)
              : await runDuckDuckGoSearch(query, maxResults, signal);
          if ("denied" in searchResult) {
            return { kind: "denied", reason: searchResult.denied };
          }
          addresses.found(searchResult.results);
          return {
            kind: "untrusted",
            source: PUBLIC_WEB_UNTRUSTED_SOURCE,
            data: {
              query,
              backend: searchResult.backend,
              results: searchResult.results,
            },
          };
        }

        if (!input) return { kind: "denied", reason: "Invalid public_web_fetch arguments." };
        const fetched = await safeStatelessFetch(input.url, signal);
        if (!fetched.ok) {
          return { kind: "denied", reason: fetched.reason };
        }
        if (fetched.contentType === "application/pdf") {
          if (fetched.truncated)
            return { kind: "denied", reason: "PDF exceeds the download limit." };
          try {
            const text = await readPublicPdf(fetched.bytes, signal);
            if (!text)
              return { kind: "denied", reason: "No readable text in this PDF. It may be a scan." };
            addresses.opened(input.url, fetched.finalUrl, [], text);
            return pageResult(fetched.finalUrl, {
              text,
              contentType: fetched.contentType,
              status: fetched.status,
              truncated: false,
              nextOffset: 0,
            });
          } catch {
            return { kind: "denied", reason: "Could not extract PDF text. Try another source." };
          }
        }
        const decodedBody = new TextDecoder("utf-8", { fatal: false }).decode(fetched.bytes);
        const isHtml =
          fetched.contentType === "text/html" || fetched.contentType === "application/xhtml+xml";
        const links: string[] = [];
        const extracted = isHtml
          ? extractPlainTextFromHtml(decodedBody, owner ? fetched.finalUrl : undefined, links)
          : { text: decodedBody.trim() };
        addresses.opened(input.url, fetched.finalUrl, links, extracted.text);
        const result = pageResult(fetched.finalUrl, {
          ...extracted,
          contentType: fetched.contentType,
          status: fetched.status,
          truncated: fetched.truncated,
          nextOffset: 0,
        });
        if (
          fetched.status === 200 &&
          !result.data.truncated &&
          result.data.text &&
          fetched.finalUrl === input.url
        )
          fingerprints.set(
            result,
            new Bun.CryptoHasher("sha256")
              .update(fetched.contentType)
              .update(fetched.bytes)
              .digest("hex"),
          );
        return result;
      } finally {
        if (voiceSearch) searching = false;
        cleanup();
      }
    },
  };
}
