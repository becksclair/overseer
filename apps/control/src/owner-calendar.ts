import { z } from "zod";
import type { PhoneAppointments } from "./phone-appointments.ts";
import { type PhoneReadings, phoneTools } from "./phone-readings.ts";

const entry = z.object({
  event: z.string(),
  title: z.string(),
  start: z.string(),
  endExclusive: z.string(),
  location: z.string().optional(),
});
export type CalendarEntry = z.infer<typeof entry>;

/** What reading some days gives. Only an event with a reference can be changed. */
const answer = z.object({
  data: z.object({
    readings: z.array(
      z.object({
        events: z.array(z.unknown()).default([]),
        unknown: z.string().optional(),
        cannotChange: z.string().optional(),
        leftOutFrom: z.string().optional(),
      }),
    ),
  }),
});

/** `kept`: the phone does it once it can, and the owner hears of it then. */
export type EntryChange = "done" | "kept" | "failed";
export type OwnerCalendar = {
  /** `isWhole` if there is nothing on these days that is not in it. */
  entries(from: string, to: string): Promise<{ entries: CalendarEntry[]; isWhole: boolean }>;
  /** Without a start it is taken out. It keeps its length, and of a series only that day changes. */
  change(
    event: string,
    start?: string,
  ): Promise<{ became: EntryChange; end?: string | undefined; calendarName?: string | undefined }>;
};

/** The calendar on the owner's phones, for a call that moved or cancelled what is already in it. */
export function ownerCalendar(
  readings: PhoneReadings,
  appointments: PhoneAppointments,
): OwnerCalendar | undefined {
  if (!appointments.isThere()) return;
  return {
    async entries(from, to) {
      const phones = answer.safeParse(
        await readings
          .bind(true)
          .invoke(phoneTools.calendar.name, { from, to }, { toolCallId: crypto.randomUUID() }),
      ).data?.data.readings;
      if (!phones) return { entries: [], isWhole: false };
      const found = phones.flatMap(({ events }) => events.map((one) => entry.safeParse(one).data));
      return {
        entries: found.filter((one) => one !== undefined),
        isWhole:
          !found.includes(undefined) &&
          !phones.some((phone) => phone.unknown || phone.cannotChange || phone.leftOutFrom),
      };
    },
    async change(event, start) {
      const which = "this" as const;
      const result = await (start
        ? appointments.save({ event, which, start })
        : appointments.remove({ event, which }));
      if ("isKept" in result) return { became: "kept" };
      const { now } =
        z
          .object({
            data: z.object({ now: z.object({ end: z.string(), calendar: z.string() }).partial() }),
          })
          .safeParse(result).data?.data ?? {};
      const isDone = "removed" in result || ("kind" in result && result.kind === "untrusted");
      return { became: isDone ? "done" : "failed", end: now?.end, calendarName: now?.calendar };
    },
  };
}
