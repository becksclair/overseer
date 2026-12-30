/** The voice gets the shared plans in its briefing. Work on that call and the owner's
 * concurrent chat can also read them, including changes since the briefing. */
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import type { AmbientSlots } from "./ambient-context.ts";
import { type DeviceCalendar, deviceCalendarItems } from "./device-calendar.ts";
import { wallClock } from "./reminders.ts";

export const CALENDAR_STOPPED =
  "This device has stopped sharing its calendar with the call. The voice assistant can no longer check it either. What was said about its plans earlier may be out of date by now, so do not offer it as an answer.";

/** What the operator is told once the device has stopped sharing its calendar with the call. */
export function callCalendarContext(slots: Pick<AmbientSlots, "withdrawn"> | undefined) {
  if (slots?.withdrawn("deviceCalendar"))
    return `${CALENDAR_STOPPED} If a question rests on those plans, use another calendar if your tools have one. If they have none, say right away that the plans cannot be checked now. Anywhere else you could look is an offer, not something to keep Bex waiting for.`;
}

export const callCalendarTool = {
  name: "read_call_calendar",
  description:
    "Read the calendars that the owner's device shares with the call that they are on, as it last sent them: every event from two days before to three days after. The voice assistant on that call has the same. Any other day is unknown here, not free. read_phone_calendar can have it, if there is one.",
  inputSchema: z.strictObject({}),
  validateRawArguments: true,
} as const;

/** What the device last shared with a call. */
export type CallCalendar = { snapshot: DeviceCalendar; sentAtMs: number; timeZone: string };

/**
 * For a request while the call was up. `read` gives what is shared by then, or
 * nothing if that may no longer be read. `isReplaced` knows what another calendar has changed.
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
              "The calendar that the call had can no longer be read. What it holds is unknown, not empty.",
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
