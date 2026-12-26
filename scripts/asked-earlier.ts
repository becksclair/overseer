/** What was said in a chat before a typed request, for the invented cases of the check. */
import type { SentBefore } from "../packages/provider-openai/src/intent.ts";
import type { EarlierSaid } from "../apps/control/src/owner-asked.ts";

export type { EarlierSaid, SentBefore };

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

const A_MOMENT_AGO = "Tuesday, January 12, 2027 at 11:20 AM";
export const sent = (text: string): SentBefore => ({ at: A_MOMENT_AGO, outcome: "went_out", text });
/** Nobody knows whether it arrived. */
export const unclear = (text: string): SentBefore => ({ ...sent(text), outcome: "unclear" });
/** The daemon has restarted since, and keeps nothing of what a message said. */
export const wordless = ({ at, outcome }: SentBefore): SentBefore => ({ at, outcome });
