/**
 * Who answers from the owner's calendars on a call. The voice was given them and has no tool to
 * look further. The operator has no calendar for work that was handed over on a call, so it leaves
 * the answer to the voice. Each of them has to know this, or both wait for the other to look.
 */
import type { AmbientSlots } from "./ambient-context.ts";

const REACH = {
  deviceCalendar:
    "the calendar that this device shares with the call, from two days ago to three days ahead",
  calendar: "what the owner's Google calendar has in the next 36 hours",
};
const SOURCES = ["deviceCalendar", "calendar"] as const satisfies (keyof typeof REACH)[];
type Slots = Pick<AmbientSlots, "knowledge" | "withdrawn">;

/** The calendars that the voice was given in full, as far as they reach on a call. */
export function heldCalendars(slots: Slots | undefined) {
  const complete = slots?.knowledge().complete ?? [];
  return SOURCES.filter((source) => complete.includes(source));
}

/** What the operator is told of them. `tag` marks off what only the voice should read. */
export function callCalendarContext(slots: Slots | undefined, tag: string): string | undefined {
  const held = heldCalendars(slots);
  const stopped =
    slots?.withdrawn("deviceCalendar") &&
    "This device has stopped sharing its calendar with the call. The voice assistant can no longer check it either. What was said about its plans earlier may be out of date by now, so do not offer it as an answer.";
  if (held.length)
    return [
      stopped,
      `The voice assistant already has ${held.map((source) => REACH[source]).join(", and ")}, and it stays current while the call has it. It can read that, not change it. Its events are not included here. What only the voice assistant should read goes inside <${tag}> and </${tag}>, which keeps it out of the owner's chat. If a question is about those days and your tools do not show them, leave that question to the voice assistant there: it holds the answer and should give it now. It has the plans in front of it and nothing to look them up with, so a request to check them leads nowhere. What it needs from you is the question, with the day and time that it is about. Answer anything else outside the tags. The owner knows the two of you as one assistant, so outside the tags nobody else is going to check or answer. Do not write that you cannot see a calendar for those days. If neither of you has the day in question, say openly that it cannot be looked up on this call.`,
    ]
      .filter(Boolean)
      .join(" ");
  if (stopped)
    return `${stopped} If a question rests on those plans, use another calendar if your tools have one. If they have none, say right away that the plans cannot be checked now. Anywhere else you could look is an offer, not something to keep Bex waiting for.`;
}
