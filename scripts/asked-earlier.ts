/** What was said in a chat before a typed request, for the invented cases of the check. */
import type { EarlierSaid } from "../apps/control/src/owner-asked.ts";

export type { EarlierSaid };

/** A few minutes before the request, unless a case needs another time. */
const JUST_BEFORE = "2027-01-12T10:15:00Z";

export const owner = (text: string, at = JUST_BEFORE): EarlierSaid => ({ by: "owner", text, at });
export const kate = (text: string, at = JUST_BEFORE): EarlierSaid => ({
  by: "assistant",
  text,
  at,
});
/** A reply that tells what stands in a mail, a message or on a page. */
export const outside = (text: string): EarlierSaid => ({ ...kate(text), isOutside: true });
