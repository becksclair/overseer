import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const STANDARD_WEBHOOK_SECRET_PREFIX = "whsec_";
export const DEFAULT_WEBHOOK_TOLERANCE_SEC = 300;
export const MIN_WEBHOOK_SECRET_BYTES = 24;
export const MAX_WEBHOOK_SECRET_BYTES = 64;

/** Base64 length bounds implied by the supported key sizes (24 and 64 bytes). */
const MIN_ENCODED_SECRET_CHARS = Math.ceil(MIN_WEBHOOK_SECRET_BYTES / 3) * 4;
const MAX_ENCODED_SECRET_CHARS = Math.ceil(MAX_WEBHOOK_SECRET_BYTES / 3) * 4;

/** Go's `base64.StdEncoding` alphabet, including its mandatory padding. */
const STANDARD_BASE64 = /^[A-Za-z0-9+/]+=*$/;
const SIGNATURE_VERSION = "v1";
const SHA256_DIGEST_BYTES = 32;
const UNSIGNED_INTEGER = /^\d+$/;
const WHITESPACE = /\s/;

export type StandardWebhookVerificationResult =
  | { ok: true; webhookId: string; timestampSec: number; matchedSecretIndex: number }
  | {
      ok: false;
      reason:
        | "missing_headers"
        | "invalid_timestamp"
        | "timestamp_out_of_range"
        | "invalid_signature"
        | "invalid_secret";
    };

export function generateWebhookSecret(): string {
  return `${STANDARD_WEBHOOK_SECRET_PREFIX}${randomBytes(32).toString("base64")}`;
}

/**
 * Decode a `whsec_` subscription secret into its HMAC key.
 *
 * Mirrors Go's `base64.StdEncoding.Strict()`: canonical standard base64 with agreed padding, so a
 * secret signed by the connector daemon round-trips byte for byte.
 */
export function decodeWebhookSecret(secret: string): Buffer {
  const encoded = secret.startsWith(STANDARD_WEBHOOK_SECRET_PREFIX)
    ? secret.slice(STANDARD_WEBHOOK_SECRET_PREFIX.length)
    : undefined;
  if (encoded === undefined)
    throw new Error(`Webhook secret must start with ${STANDARD_WEBHOOK_SECRET_PREFIX}.`);
  if (encoded.length < MIN_ENCODED_SECRET_CHARS || encoded.length > MAX_ENCODED_SECRET_CHARS)
    throw new Error(
      `Webhook secret must encode ${MIN_WEBHOOK_SECRET_BYTES} to ${MAX_WEBHOOK_SECRET_BYTES} bytes.`,
    );
  if (WHITESPACE.test(encoded))
    throw new Error("Webhook secret cannot contain whitespace or line breaks.");
  if (!STANDARD_BASE64.test(encoded) || encoded.length % 4 !== 0)
    throw new Error("Webhook secret must be padded standard base64.");

  const key = Buffer.from(encoded, "base64");
  if (key.toString("base64") !== encoded)
    throw new Error("Webhook secret must be canonical standard base64.");
  if (key.length < MIN_WEBHOOK_SECRET_BYTES || key.length > MAX_WEBHOOK_SECRET_BYTES)
    throw new Error(
      `Webhook secret must decode to ${MIN_WEBHOOK_SECRET_BYTES} to ${MAX_WEBHOOK_SECRET_BYTES} bytes.`,
    );
  return key;
}

export function validateWebhookSecret(secret: string): boolean {
  try {
    decodeWebhookSecret(secret);
    return true;
  } catch {
    return false;
  }
}

function bodyBytes(body: string | Uint8Array): Buffer {
  return typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
}

function signedContent(webhookId: string, timestamp: string, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${webhookId}.${timestamp}.`, "utf8"), body]);
}

function signatureDigest(key: Buffer, content: Buffer): Buffer {
  return createHmac("sha256", key).update(content).digest();
}

export interface StandardWebhookSigningInput {
  id: string;
  timestampSec: number;
  body: string | Uint8Array;
  /** One secret, or the new and previous secret during rotation. */
  secrets: readonly string[];
}

export function signStandardWebhook(input: StandardWebhookSigningInput): {
  "Webhook-Id": string;
  "Webhook-Timestamp": string;
  "Webhook-Signature": string;
} {
  if (input.id === "") throw new Error("Webhook id is required.");
  if (!Number.isSafeInteger(input.timestampSec))
    throw new Error("Webhook timestamp must be an integer number of seconds.");
  if (input.secrets.length < 1) throw new Error("Webhook signing requires at least one secret.");

  const content = signedContent(input.id, String(input.timestampSec), bodyBytes(input.body));
  const signatures = input.secrets.map(
    (secret) =>
      `${SIGNATURE_VERSION},${signatureDigest(decodeWebhookSecret(secret), content).toString("base64")}`,
  );
  return {
    "Webhook-Id": input.id,
    "Webhook-Timestamp": String(input.timestampSec),
    "Webhook-Signature": signatures.join(" "),
  };
}

/** Header lookup that tolerates a `Headers` instance or a plain record of raw values. */
function readHeader(
  headers: Headers | Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  if (headers instanceof Headers) {
    const value = headers.get(name);
    return value === null || value === "" ? undefined : value;
  }
  const wanted = name.toLowerCase();
  const values = new Set<string>();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted || value === undefined) continue;
    for (const entry of Array.isArray(value) ? value : [value]) values.add(entry);
  }
  // Repeated and conflicting values leave nothing trustworthy to verify against.
  if (values.size !== 1) return undefined;
  const [only] = values;
  return only === undefined || only === "" ? undefined : only;
}

export interface StandardWebhookVerificationInput {
  headers: Headers | Record<string, string | string[] | undefined>;
  rawBody: string | Uint8Array;
  secrets: readonly string[];
  /** Current UNIX time in seconds; defaults to the system clock. */
  nowSec?: number;
  toleranceSec?: number;
}

/**
 * Verify a Standard Webhooks delivery against one or more secrets.
 *
 * Rotation is supported: every `v1` token is checked against every valid secret, and the result
 * reports which secret matched. All comparisons run in constant time per digest.
 */
export function verifyStandardWebhook(
  input: StandardWebhookVerificationInput,
): StandardWebhookVerificationResult {
  const webhookId = readHeader(input.headers, "Webhook-Id");
  const timestampRaw = readHeader(input.headers, "Webhook-Timestamp");
  const signatureRaw = readHeader(input.headers, "Webhook-Signature");
  if (webhookId === undefined || timestampRaw === undefined || signatureRaw === undefined)
    return { ok: false, reason: "missing_headers" };

  if (!UNSIGNED_INTEGER.test(timestampRaw)) return { ok: false, reason: "invalid_timestamp" };
  const timestampSec = Number(timestampRaw);
  if (!Number.isSafeInteger(timestampSec)) return { ok: false, reason: "invalid_timestamp" };

  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const toleranceSec = input.toleranceSec ?? DEFAULT_WEBHOOK_TOLERANCE_SEC;
  if (Math.abs(nowSec - timestampSec) > toleranceSec)
    return { ok: false, reason: "timestamp_out_of_range" };

  const keys: { index: number; key: Buffer }[] = [];
  for (const [index, secret] of input.secrets.entries()) {
    try {
      keys.push({ index, key: decodeWebhookSecret(secret) });
    } catch {
      continue;
    }
  }
  if (keys.length === 0) return { ok: false, reason: "invalid_secret" };

  // Sign the timestamp exactly as sent, so a non-canonical form can never verify.
  const content = signedContent(webhookId, timestampRaw, bodyBytes(input.rawBody));
  const digests = keys.map(({ key }) => signatureDigest(key, content));

  let matchedSecretIndex = -1;
  for (const token of signatureRaw.split(" ")) {
    if (!token.startsWith(`${SIGNATURE_VERSION},`)) continue;
    const encoded = token.slice(SIGNATURE_VERSION.length + 1);
    if (encoded.length % 4 !== 0 || !STANDARD_BASE64.test(encoded)) continue;
    const candidate = Buffer.from(encoded, "base64");
    if (candidate.length !== SHA256_DIGEST_BYTES) continue;
    if (candidate.toString("base64") !== encoded) continue;
    for (const [position, digest] of digests.entries()) {
      const matches = timingSafeEqual(candidate, digest);
      if (matches && (matchedSecretIndex === -1 || keys[position]!.index < matchedSecretIndex))
        matchedSecretIndex = keys[position]!.index;
    }
  }

  if (matchedSecretIndex === -1) return { ok: false, reason: "invalid_signature" };
  return { ok: true, webhookId, timestampSec, matchedSecretIndex };
}
