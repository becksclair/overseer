import { BRAIN_FAILURES } from "@overseer/brain-operator";
import type { OperatorEvent } from "@overseer/operator-contract";
import type { VoiceLocale } from "@overseer/protocol";
import { controlPrompts } from "./prompts/index.ts";
import { formatSpokenLocalDateTime } from "./spoken-clock.ts";

type Failure = Pick<
  Extract<OperatorEvent, { kind: "failed" }>,
  "message" | "tryAgainInSeconds" | "until" | "also"
>;
type Told = { locale?: VoiceLocale | undefined; timeZone?: string | undefined };

export const isBrainFailure = (message: string) =>
  Object.values(BRAIN_FAILURES).some((failure) => failure === message);

/**
 * Why the work failed, in words that can be said aloud: the provider's own reason when the
 * operator reported one ("Claude API is overloaded"), otherwise a plain description. If another
 * model was to answer instead, its reason follows, because the owner can mend either.
 */
export const spokenFailureReason = ({ also, ...failure }: Failure, told: Told = {}): string =>
  [failure, ...(also ? [also] : [])].map((one) => reasonOf(one, told)).join(". ");

function reasonOf(
  { message, until, tryAgainInSeconds: asked }: Omit<Failure, "also">,
  { locale, timeZone }: Told,
): string {
  const prompts = controlPrompts(locale);
  for (const [cause, text] of Object.entries(BRAIN_FAILURES)) {
    if (message !== text) continue;
    const passing = (prompts.passingFailures as Partial<Record<string, string>>)[cause];
    const seconds = until ? Math.max(1, Math.ceil((until - Date.now()) / 1000)) : asked;
    if (!passing || seconds === undefined)
      return prompts.brainFailures[cause as keyof typeof BRAIN_FAILURES];
    // A plan is used up for hours or days, so its end is a time and not a wait.
    const when =
      until && cause === "chatGptUsedUp"
        ? prompts.usableFrom(formatSpokenLocalDateTime(until, { timeZone, locale }).formatted)
        : prompts.tryAgainIn(seconds);
    return `${passing}. ${when}`;
  }
  if (message === "The operator finished without a reply") return prompts.brainFailures.noReply;
  if (/^T3 run \w+$/u.test(message) || !message.trim()) return prompts.failureWithoutReason;
  return message.trim().slice(0, 300);
}
