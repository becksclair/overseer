import { z } from "zod";
import { eventVersion } from "./device-calendar.ts";
import type { PhoneAppointments } from "./phone-appointments.ts";
import { type Days, type PhoneReadings, writableCalendars } from "./phone-readings.ts";

const entry = z.object({
  event: z.string(),
  title: z.string(),
  start: z.string(),
  endExclusive: z.string(),
  location: z.string().optional(),
  calendar: z.string().optional(),
});
type CalendarEntry = z.infer<typeof entry>;

/** `kept`: the phone does it once it can, and the owner hears of it then. */
export type EntryChange = "done" | "kept" | "failed";
type Changed = {
  became: EntryChange;
  end?: string | undefined;
  calendarName?: string | undefined;
};
export type OwnerCalendar = {
  /**
   * All that is on these days, on the phone that has one of the `saved` events, or else the one that
   * was heard from last. Other phones add the calendars that it lacks. Nothing if some of its own is
   * unknown or cannot be changed, and not `isAll` if that is so of another phone.
   */
  entries(
    days: Days,
    saved: readonly string[],
  ): Promise<{ found: CalendarEntry[]; isAll: boolean } | undefined>;
  /** Those that a new event can go to. Of several, whoever adds one names one. */
  calendars(): string[];
  add(event: { title: string; start: string; end: string; calendar?: string }): Promise<Changed>;
  /**
   * Without a time it is taken out. Without an end it keeps its length. Of a series only that day
   * changes.
   */
  change(event: string, to?: { start: string; end?: string }): Promise<Changed>;
};

/**
 * The owner's calendar, for a call that moved or cancelled what is already in it. Each calendar is
 * read on a single phone: two phones can show the same synced event, each under an ID of its own, and
 * what is changed on one reaches the other through the account.
 */
export function ownerCalendar(
  readings: PhoneReadings,
  appointments: PhoneAppointments,
): OwnerCalendar | undefined {
  if (!appointments.isThere()) return;
  async function onPhone(phone: string, { from, to }: Days) {
    const found: CalendarEntry[] = [];
    let day: string | undefined = from;
    while (day) {
      const page = await readings.onPhone(phone, { from: day, to });
      if (!page || "unknown" in page || "cannotChange" in page) return;
      found.push(...z.array(entry).parse(page.events));
      // Each answer holds as many days as fit.
      day = "leftOutFrom" in page ? page.leftOutFrom : undefined;
    }
    // An event over several days can be on two pages.
    return [...new Map(found.map((one) => [one.event, one])).values()];
  }
  return {
    async entries(days, saved) {
      const [first, ...others] = appointments.phonesFrom(saved);
      const found = first && (await onPhone(first.id, days));
      if (!found) return;
      const read = new Set(writableCalendars(first).map(({ full }) => full));
      const missing = new Set<string>();
      for (const phone of others) {
        const lacks = writableCalendars(phone).filter(({ full }) => !read.has(full));
        if (!lacks.length) continue;
        const events = await onPhone(phone.id, days);
        for (const { full } of lacks) (events ? read : missing).add(full);
        // An event says only the name of its calendar, which those of two accounts can share.
        const known = new Set(found.map(eventVersion));
        const isNew = (one: CalendarEntry) =>
          lacks.some(({ name }) => name === one.calendar) && !known.has(eventVersion(one));
        found.push(...(events ?? []).filter(isNew));
      }
      return { found, isAll: [...missing].every((one) => read.has(one)) };
    },
    calendars: () => appointments.calendars(),
    add: async (event) => became(await appointments.save(event)),
    async change(event, to) {
      // One that a call saved goes by its own ID, and is no day of a series.
      const which = event.includes("@") ? { which: "this" as const } : {};
      return became(
        await (to
          ? appointments.save({ event, ...which, ...to })
          : appointments.remove({ event, ...which })),
      );
    },
  };
}

/** An event that others can have written comes marked, and a new one plain. */
const told = z.object({ now: z.object({ end: z.string(), calendar: z.string() }).partial() });
function became(result: object): Changed {
  if ("isKept" in result) return { became: "kept" };
  const { now } =
    z.union([told, z.object({ data: told }).transform(({ data }) => data)]).safeParse(result)
      .data ?? {};
  const isDone =
    "saved" in result || "removed" in result || ("kind" in result && result.kind === "untrusted");
  return { became: isDone ? "done" : "failed", end: now?.end, calendarName: now?.calendar };
}
