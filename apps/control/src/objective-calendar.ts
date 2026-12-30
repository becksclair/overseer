import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import type { ObjectiveToolOffer } from "./objective-authority.ts";
import { clockIn, utcOffset } from "./owner-clock.ts";
import { createEventInputSchema, paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";
import type { ObjectiveGrants } from "./objective-grants.ts";
import { fingerprint } from "./portable-mcp-target.ts";

export const removeAppointment = "remove_goal_appointment";
export const occasion = z
  .string()
  .trim()
  .min(1)
  .optional()
  .describe(
    "Leave out for the main appointment. For additional appointments use the same key across changes of time or venue.",
  );
type SaveSchema = typeof createEventInputSchema;
const times = z.looseObject({
  start: z.iso.datetime({ offset: true }),
  end: z.iso.datetime({ offset: true }),
  timeZone: z.string().optional(),
});
const saved = z.looseObject({ kind: z.literal("untrusted"), data: times });

/** The booking is in the venue's civil time. The owner may be in a different zone. */
export function goalCalendar(
  id: string,
  calendar: OperatorToolBinding,
  current: () => boolean,
  ownerZone: string | undefined,
  grants: ObjectiveGrants,
): ObjectiveToolOffer {
  const save = calendar.tools.find((tool) => tool.name === paCalendarCreateEventToolName);
  // The owner's phone takes the name of a calendar too.
  const entrySchema = ((save?.inputSchema ?? createEventInputSchema) as SaveSchema).extend({
    occasion,
  });
  return {
    grant: { id, allows: current },
    effectOf: () => "grant",
    binding: {
      tools: save
        ? [
            {
              name: paCalendarCreateEventToolName,
              inputSchema: entrySchema,
              validateRawArguments: true,
              description:
                "Save or move this goal's appointment. The same appointment follows a change of time. Give venue-local start and end with actual offsets and the venue timeZone (defaults to the owner's zone). Guarda o mueve la cita con las horas, desfases y zona del lugar.",
            },
            {
              name: removeAppointment,
              inputSchema: z.strictObject({ occasion }),
              validateRawArguments: true,
              description:
                "Remove this goal's calendar entry for a cancelled arrangement. This does not cancel the booking itself. Borra del calendario la cita cancelada de este encargo.",
            },
          ]
        : [],
      async invoke(name, args, call) {
        const { occasion: key = "main" } = z.looseObject({ occasion }).parse(args);
        if (!current()) return { kind: "denied", reason: "The goal changed. Nothing saved." };
        const eventId = grants.calendarEvent(id, key);
        const context = {
          ...call,
          calendarEventId: eventId,
          calendarEntry: {
            marker: (event: string) => fingerprint(["goal", event]),
            replaceCancelled: (cancelled: string) => grants.calendarEvent(id, key, cancelled),
            action: name === removeAppointment ? ("remove" as const) : ("save" as const),
          },
          calendarStillAuthorized: current,
        };
        if (name === removeAppointment)
          return calendar.invoke(paCalendarCreateEventToolName, {}, context);
        const { occasion: _, ...eventInput } = entrySchema.parse(args);
        const { start, end, timeZone } = eventInput;
        const owner = clockIn(ownerZone);
        let venue;
        try {
          venue = clockIn(timeZone ?? owner.zone);
        } catch {
          return { kind: "denied", reason: "Unknown time zone. Nothing saved." };
        }
        for (const at of [start, end]) {
          const offset = utcOffset(Date.parse(at), venue.zone).slice(3);
          const given = at.endsWith("Z") ? "+00:00" : at.slice(-6);
          if (given !== offset)
            return {
              kind: "denied",
              reason: `Nothing saved. ${at} would be ${venue.full(at)}. Give the agreed local time with the correct offset (${offset} at this instant).`,
            };
        }
        const result = await calendar.invoke(
          name,
          { ...eventInput, timeZone: venue.zone },
          context,
        );
        const event = saved.safeParse(result).data;
        if (!event) return result;
        const { data } = event;
        return {
          ...event,
          data: {
            ...data,
            localStart: venue.full(data.start),
            localEnd: venue.full(data.end),
            ownerStart: owner.full(data.start),
          },
        };
      },
    },
  };
}
