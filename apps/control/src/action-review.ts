import { z } from "zod";
import { forCard } from "./approval-display.ts";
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

/** The details, and the arguments they stand for on the card. */
export type ActionDetails = {
  details: z.infer<typeof reviewedAction>["details"];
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
  return { details: parsed.data.details, covers };
}

/**
 * Says what a call is about in place of the arguments that `covers` names, or nothing if one of the
 * lines is unknown.
 */
export function aboutCall(
  covers: string[],
  lines: Record<string, unknown>,
): ActionDetails | undefined {
  if (Object.values(lines).some((value) => typeof value !== "string")) return;
  const card = forCard(lines, true);
  if (!card) return;
  const details = Object.entries(card.shown).map(([label, value]) => ({
    label,
    value: `${value}`,
  }));
  return { details: [...details, ...card.hidden], covers };
}
