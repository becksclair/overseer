/**
 * Who answers from the owner's calendars on a call. The voice was given them and has no tool to
 * look further. The operator has no calendar for work that was handed over on a call, so it leaves
 * the answer to the voice. Each of them has to know this, or both wait for the other to look. What
 * the owner types meanwhile is answered in the chat, which can read the same calendars itself.
 */
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import type { AmbientSlots } from "./ambient-context.ts";
import { type DeviceCalendar, deviceCalendarItems } from "./device-calendar.ts";
import { wallClock } from "./reminders.ts";

const REACH = {
  deviceCalendar:
    "the calendars that this device shares with the call, as it last sent them, from two days before to three days after",
  calendar:
    "the one Google calendar that the owner selected, as it was last read, for the 36 hours after",
};
const SOURCES = ["deviceCalendar", "calendar"] as const satisfies (keyof typeof REACH)[];
type Slots = Pick<AmbientSlots, "knowledge" | "withdrawn">;

export const CALENDAR_STOPPED =
  "This device has stopped sharing its calendar with the call. The voice assistant can no longer check it either. What was said about its plans earlier may be out of date by now, so do not offer it as an answer.";

/** The calendars that the voice was given in full, and told how far they reach. */
export function heldCalendars(slots: Slots | undefined) {
  const complete = slots?.knowledge().complete ?? [];
  return SOURCES.filter((source) => complete.includes(source));
}

/**
 * What the operator is told of them. `tag` marks off what only the voice should read. A typed request
 * has none: its answer goes to the chat, where a note for the voice would pass for an answer. What
 * names the tag is one paragraph, which the first thread of the chat leaves out of its history.
 */
export function callCalendarContext(slots: Slots | undefined, tag?: string): string | undefined {
  const held = tag ? heldCalendars(slots) : [];
  const stopped = slots?.withdrawn("deviceCalendar") && CALENDAR_STOPPED;
  if (held.length)
    return [
      stopped,
      `The voice assistant already has ${held.map((source) => REACH[source]).join(", and ")}. It was told when that was. It can read that, not change it. Its events are not included here. What only the voice assistant should read goes inside <${tag}> and </${tag}>, which keeps it out of the owner's chat. If a question is about those days and your tools do not show them, leave that question to the voice assistant there: it has all that this call will show of them and should answer now, as of that time. It has nothing to look them up with, so a request to check them leads nowhere. What it needs from you is the question, with the day and time that it is about. Word it as what the owner asked, such as whether 10:15 on Sunday works for the roofer: if the call ends before it is answered, the owner reads it in the chat. Answer anything else outside the tags. The owner knows the two of you as one assistant, so outside the tags nobody else is going to check or answer. Do not write that you cannot see a calendar for those days. If neither of you has the day in question, say openly that it cannot be looked up on this call.`,
    ]
      .filter(Boolean)
      .join("\n\n");
  if (stopped)
    return `${stopped} If a question rests on those plans, use another calendar if your tools have one. If they have none, say right away that the plans cannot be checked now. Anywhere else you could look is an offer, not something to keep Bex waiting for.`;
}

export const callCalendarTool = {
  name: "read_call_calendar",
  description:
    "Read the calendars that the owner's device shares with the call that they are on, as it last sent them: every event from two days before to three days after. The voice assistant on that call has the same. Any other day is unknown, not free.",
  inputSchema: z.strictObject({}),
  validateRawArguments: true,
} as const;

/** What the device last shared with a call. */
export type CallCalendar = { snapshot: DeviceCalendar; sentAtMs: number; timeZone: string };

/**
 * For a request that the owner typed while the call was up. `read` gives what is shared by then, or
 * nothing if the device has stopped sharing. `isReplaced` knows what another calendar has changed.
 */
export const callCalendarRead = (
  read: () => CallCalendar | undefined,
  isReplaced: (version: string) => boolean = () => false,
) => ({
  bind: (isAuthorized: () => boolean) =>
    ({
      tools: [callCalendarTool],
      async invoke(name, args, { signal }) {
        if (signal?.aborted || !isAuthorized())
          return { kind: "denied", reason: "Calendar read is no longer authorized" };
        if (name !== callCalendarTool.name || !callCalendarTool.inputSchema.safeParse(args).success)
          return { kind: "denied", reason: "Invalid calendar read request" };
        const calendar = read();
        if (!calendar)
          return {
            kind: "unavailable",
            reason:
              "The device has stopped sharing its calendar with the call. What it holds is unknown, not empty.",
          };
        const { snapshot, sentAtMs, timeZone } = calendar;
        if (snapshot.overflow)
          return {
            kind: "unavailable",
            reason:
              "The device has more events around today than it can share with a call, so it sent none of them. What they are is unknown, not empty.",
          };
        const events = deviceCalendarItems(snapshot, "en", timeZone, Date.now(), sentAtMs)
          .filter(({ isReach }) => !isReach)
          .map(({ text, version, fact = version }) =>
            fact && isReplaced(fact)
              ? `${text} (since moved or cancelled in another calendar of the owner)`
              : text,
          );
        const data = {
          sentAt: wallClock(sentAtMs, timeZone),
          timeZone,
          covers: "From two days before sentAt to three days after. A later change can be missing.",
          events,
        };
        return { kind: "untrusted", source: "call-calendar", data };
      },
    }) satisfies OperatorToolBinding,
});
export type CallCalendarRead = ReturnType<typeof callCalendarRead>;
