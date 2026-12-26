import { z } from "zod";
import { LAST_REMINDER_INSTANT } from "./reminders.ts";

/**
 * Text a card would render invisibly, reorder or garble: controls, line separators, lone
 * surrogates, private-use and unassigned code points, blank fillers, and format characters
 * other than the joiners emoji and some scripts need.
 */
const HIDDEN_TEXT =
  /[\p{Cc}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\u034F\u115F\u1160\u3164\uFFA0]|(?![\u200C\u200D])\p{Cf}/u;

/** Something that draws: joiners and variation selectors alone render as an empty title. */
const VISIBLE_TEXT = /[^\s\p{Default_Ignorable_Code_Point}]/u;

/** A named IANA zone exactly as the runtime resolves it, never an offset or a rewritten alias. */
export function namedZone(zone: string) {
  if (!/^(?:UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(zone)) return false;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone === zone;
  } catch {
    return false;
  }
}

/**
 * A calendar-valid instant with an explicit offset, at most millisecond precision, so the
 * stored instant is exactly the one requested: nothing is normalized or rounded.
 */
export const reminderDueAt = z.iso
  .datetime({ offset: true })
  .refine(
    (dueAt) => /:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(dueAt),
    "dueAt must have at most millisecond precision",
  )
  .refine(
    (dueAt) => Date.parse(dueAt) <= LAST_REMINDER_INSTANT,
    "dueAt must be no later than year 9999",
  );

/** The exact reminder that is saved. */
export const reminderInput = z.strictObject({
  title: z
    .string()
    .min(1)
    .max(500)
    // The store counts UTF-16 units, so astral characters count twice there.
    .refine((title) => title.length <= 500, "title must be at most 500 UTF-16 code units")
    .refine((title) => title === title.trim(), "title must not start or end with spaces")
    .refine((title) => VISIBLE_TEXT.test(title), "title must contain visible text")
    .refine(
      (title) => !HIDDEN_TEXT.test(title),
      "title must not contain hidden control or formatting characters",
    ),
  dueAt: reminderDueAt,
  timezone: z.string().refine(namedZone, "timezone must be a named IANA time zone"),
});

/** Whether a stored title, however it was created, can be shown exactly on a card. */
export const displayableTitle = (title: string) =>
  reminderInput.shape.title.safeParse(title).success;
