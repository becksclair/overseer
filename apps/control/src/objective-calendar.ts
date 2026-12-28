import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import type { ObjectiveToolOffer } from "./objective-authority.ts";
import { clockIn, utcOffset } from "./owner-clock.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";
import { fingerprint } from "./portable-mcp-target.ts";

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
  ownerZone?: string,
): ObjectiveToolOffer {
  return {
    grant: { id, allows: current },
    effectOf: () => "grant",
    binding: {
      tools: calendar.tools
        .filter((t) => t.name === paCalendarCreateEventToolName)
        .map((tool) =>
          Object.assign({}, tool, {
            description:
              "Save a confirmed arrangement to the owner's calendar. Give venue-local start and end with their actual offsets and the venue timeZone (defaults to the owner's zone). Guarda la cita confirmada con las horas, desfases y zona del lugar.",
          }),
        ),
      async invoke(name, args, call) {
        const eventInput = times.parse(args);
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
          {
            ...call,
            calendarEventId: fingerprint([id, Date.parse(start)]).slice(0, 32),
            calendarStillAuthorized: current,
          },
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
