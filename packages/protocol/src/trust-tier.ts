import { z } from "zod";

/**
 * Trust tier of an Overseer session or operator dispatch.
 *
 * - `owner`: authenticated desktop/Android app session or passphrase-unlocked owner phone call.
 * - `external_phone`: untrusted external telephony call (or locked owner-number call awaiting passphrase).
 */
export const trustTierSchema = z.enum(["owner", "external_phone"]);
export type TrustTier = z.infer<typeof trustTierSchema>;

/** Normal Overseer desktop and Android app sessions always default to owner trust. */
export const DEFAULT_TRUST_TIER: TrustTier = "owner";

/**
 * Authentication state machine for inbound/outbound telephony calls.
 *
 * - `external_public`: external caller (or owner-number live roleplay test bypass, or fail-closed when no passphrase is set).
 * - `owner_locked`: caller ID matched an enrolled owner number and a passphrase is configured; ZERO private tools/data until unlocked.
 * - `owner_unlocked`: spoken passphrase verified within rate/time limits; upgraded to full owner trust.
 */
export const phoneAuthStateSchema = z.enum(["external_public", "owner_locked", "owner_unlocked"]);
export type PhoneAuthState = z.infer<typeof phoneAuthStateSchema>;

/** Direction of a SkyPhone telephony call. */
export const phoneCallDirectionSchema = z.enum(["inbound", "outbound"]);
export type PhoneCallDirection = z.infer<typeof phoneCallDirectionSchema>;

/** Optional caller ID string supplied on phone-call session bootstrap / signaling. */
export const phoneCallCallerNumberSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((value) => !/[\r\n\0]/u.test(value), "Caller number cannot contain control characters");

/** Canonical placeholder replacing any spoken or logged passphrase material. */
export const REDACTED_PASSPHRASE_MARKER = "[REDACTED_PASSPHRASE]" as const;

/** Untrusted fence source label for remote phone caller utterances. */
export const PHONE_CALLER_UNTRUSTED_SOURCE = "phone_caller" as const;

/** Untrusted fence source label for unprivileged public web verification outputs. */
export const PUBLIC_WEB_UNTRUSTED_SOURCE = "public_web" as const;

/** Derives the effective trust tier from a phone call auth state. Fails closed to `external_phone`. */
export function trustTierForPhoneAuthState(authState: PhoneAuthState): TrustTier {
  return authState === "owner_unlocked" ? "owner" : "external_phone";
}
