import { z } from "zod";

/**
 * Trust tier of an Overseer session or operator dispatch.
 *
 * - `owner`: authenticated desktop/Android app session, or the owner's own phone call.
 * - `external_phone`: untrusted external telephony call (or an owner-number call that waits for the passphrase).
 */
export const trustTierSchema = z.enum(["owner", "external_phone"]);
export type TrustTier = z.infer<typeof trustTierSchema>;

/** Normal Overseer desktop and Android app sessions always default to owner trust. */
export const DEFAULT_TRUST_TIER: TrustTier = "owner";

/**
 * Authentication state machine for inbound/outbound telephony calls.
 *
 * - `external_public`: external caller, the owner-number live roleplay test bypass, Overseer's own call to its line, or no passphrase set while one is asked for.
 * - `owner_locked`: an owner number called, the settings ask for the passphrase and one is configured; ZERO private tools/data until unlocked.
 * - `owner_unlocked`: an owner number called and no passphrase is asked for, or it was spoken within the rate/time limits; full owner trust.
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
