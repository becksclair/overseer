import { z } from "zod";
import {
  phoneCallCallerNumberSchema,
  phoneCallDirectionSchema,
  type PhoneCallDirection,
} from "@overseer/protocol";

/**
 * What kind of conversation a session is running. Ordinary desktop/Android voice sessions use
 * `"standard"` (or omit it). SkyPhone bridge sessions explicitly mark themselves
 * `"phone_call"` so phone-call-only plugins and phone-call controls become available.
 */
export const sessionChannelSchema = z.enum(["standard", "phone_call"]);
export type SessionChannel = z.infer<typeof sessionChannelSchema>;

export type SessionChannelContext = {
  sessionChannel?: SessionChannel;
  isPhoneCallSession?: boolean;
};

/** Parses an optional session channel from an untrusted wire payload. */
export function parseSessionChannel(value: unknown): SessionChannel | undefined {
  if (value === undefined) return undefined;
  return sessionChannelSchema.parse(value);
}

/** Parses an optional telephony call direction from an untrusted wire payload. */
export function parsePhoneCallDirection(value: unknown): PhoneCallDirection | undefined {
  if (value === undefined) return undefined;
  return phoneCallDirectionSchema.parse(value);
}

/** Parses an optional caller number hint from an untrusted wire payload (`null` clears/omits it). */
export function parseOptionalCallerNumber(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "string" && value.trim().length === 0) return null;
  return phoneCallCallerNumberSchema.parse(value);
}

/** True only when a session context explicitly marks a phone-call session. */
export function isPhoneCallSession(context?: SessionChannelContext | null): boolean {
  return context?.isPhoneCallSession === true || context?.sessionChannel === "phone_call";
}
