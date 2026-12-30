import type { LocaleCatalog, VoiceLocale } from "@overseer/protocol";
import { z } from "zod";
import { forCard, isHiddenOnCard } from "./approval-display.ts";
import { MessageReviewError } from "./message-review.ts";

/**
 * How a plugin names what an action is about, for a card that would otherwise show only an ID. The
 * tool's `_meta` names the read-only tool that looks it up and the arguments to pass on. That
 * tool's result holds the details under the same key.
 */
const META_KEY = "heliasar/action-review";

const actionReview = z.object({
  tool: z.string().min(1),
  arguments: z.array(z.string().min(1)),
});
const reviewedAction = z.object({
  version: z.literal(1),
  details: z.array(z.object({ label: z.string().min(1), value: z.string() })).min(1),
});

export type ActionDetail = z.infer<typeof reviewedAction>["details"][number];
/** The details, and the arguments they stand for on the card. */
export type ActionDetails = {
  /** As the owner reads them. What a plugin says of itself comes in its own words alone. */
  details: (language: VoiceLocale) => ActionDetail[];
  covers: string[];
};

export function actionReviewOf(meta: Record<string, unknown> | undefined) {
  return actionReview.safeParse(meta?.[META_KEY]).data;
}

export function actionDetails(
  meta: Record<string, unknown> | undefined,
  covers: string[],
): ActionDetails {
  const parsed = reviewedAction.safeParse(meta?.[META_KEY]);
  if (!parsed.success)
    throw new MessageReviewError("The plugin did not say what this action is about.");
  const { details } = parsed.data;
  return { details: () => details, covers };
}

/**
 * Says what a call is about in place of the arguments that `covers` names, or nothing if one of the
 * lines is unknown. `labels` has what each line is called.
 */
export function aboutCall<Line extends string>(
  covers: string[],
  lines: Partial<Record<Line, unknown>>,
  labels: LocaleCatalog<Record<Line, string>>,
): ActionDetails | undefined {
  if (Object.values(lines).some((value) => typeof value !== "string")) return;
  const card = forCard(lines, true);
  if (!card) return;
  const label = (line: string, language: VoiceLocale) => labels[language][line as Line];
  return {
    details: (language) => [
      ...Object.entries(card.shown).map(([line, value]) => ({
        label: label(line, language),
        value: `${value}`,
      })),
      ...card.hidden.map(({ path, isWhole }) => ({
        label: label(path, language),
        value: isHiddenOnCard(isWhole, language),
      })),
    ],
    covers,
  };
}
