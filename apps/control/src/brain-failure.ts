import { BRAIN_FAILURES, BRAIN_PROVIDER } from "@overseer/brain-operator";
import type { OperatorEvent } from "@overseer/operator-contract";
import { effortLabel, type VoiceLocale } from "@overseer/protocol";
import { brainCapabilitiesFor } from "./operator-drivers.ts";
import { controlPrompts } from "./prompts/index.ts";
import { formatSpokenLocalDateTime } from "./spoken-clock.ts";

type Failure = Pick<
  Extract<OperatorEvent, { kind: "failed" }>,
  "message" | "tryAgainInSeconds" | "until" | "refused" | "also"
>;
/** Where Settings has the effort of the work that failed, by the name of the field. */
const EFFORT_FIELDS = {
  brain: "Operator effort",
  chat: "Chat effort",
  worker: "Worker models",
} as const;
type Told = {
  locale?: VoiceLocale | undefined;
  timeZone?: string | undefined;
  /** What had the effort. The Brain unless it is given. */
  of?: keyof typeof EFFORT_FIELDS;
};

export const isBrainFailure = (message: string) =>
  Object.values(BRAIN_FAILURES).some((failure) => failure === message);

/**
 * Why the work failed, in words that can be said aloud: the provider's own reason when the
 * operator reported one ("Claude API is overloaded"), otherwise a plain description. If another
 * model was to answer instead, its reason follows, because the owner can mend either.
 */
export const spokenFailureReason = ({ also, ...failure }: Failure, told: Told = {}): string =>
  [
    reasonOf(failure, told),
    // The model that answers in place of the chat's own is the Brain's.
    ...(also ? [reasonOf(also, { ...told, of: "brain" })] : []),
  ].join(". ");

function reasonOf(
  { message, until, tryAgainInSeconds: asked, refused }: Omit<Failure, "also">,
  { locale, timeZone, of = "brain" }: Told,
): string {
  const prompts = controlPrompts(locale);
  for (const [cause, text] of Object.entries(BRAIN_FAILURES)) {
    if (message !== text) continue;
    if (refused) {
      const { model_label } = brainCapabilitiesFor(BRAIN_PROVIDER, refused.model);
      const which = prompts.refusedEffort(
        model_label,
        effortLabel(refused.effort),
        EFFORT_FIELDS[of],
      );
      return `${prompts.brainFailures.chatGptEffort}. ${which}`;
    }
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
