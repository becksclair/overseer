import { z } from "zod";
import type { PhoneAppointments } from "./phone-appointments.ts";
import { type PhoneReadings, phoneTools } from "./phone-readings.ts";

const entry = z.object({
  event: z.string(),
  title: z.string(),
  start: z.string(),
  endExclusive: z.string(),
  location: z.string().optional(),
  calendar: z.string().optional(),
});
export type CalendarEntry = z.infer<typeof entry> & {
  /** The phone still has to add it. */
  isWaiting?: boolean;
};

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
type Changed = {
  became: EntryChange;
  end?: string | undefined;
  calendarName?: string | undefined;
};
export type OwnerCalendar = {
  /** `isWhole` if there is nothing on these days that is not in it. */
  entries(from: string, to: string): Promise<{ entries: CalendarEntry[]; isWhole: boolean }>;
  add(event: { title: string; start: string; end: string }): Promise<Changed>;
  /**
   * Without a time it is taken out. Without an end it keeps its length. Of a series only that day
   * changes.
   */
  change(event: string, to?: { start: string; end?: string }): Promise<Changed>;
};

/** The same event, whichever ID it goes by. */
const keyOf = ({ title, start }: Pick<CalendarEntry, "title" | "start">) =>
  `${Date.parse(start)} ${title.trim()}`;

/** The calendar on the owner's phones, for a call that moved or cancelled what is already in it. */
export function ownerCalendar(
  readings: PhoneReadings,
  appointments: PhoneAppointments,
): OwnerCalendar | undefined {
  if (!appointments.isThere()) return;
  /** Nothing if some of it is not known, or cannot be changed. */
  const read = async (from: string, to: string) => {
    const phones = answer.safeParse(
      await readings
        .bind(true)
        .invoke(phoneTools.calendar.name, { from, to }, { toolCallId: crypto.randomUUID() }),
    ).data?.data.readings;
    if (!phones || phones.some((phone) => phone.unknown || phone.cannotChange)) return;
    const entries = z.array(entry).safeParse(phones.flatMap(({ events }) => events)).data;
    const [leftOutFrom] = phones.flatMap((phone) => phone.leftOutFrom ?? []).toSorted();
    return entries && { entries, leftOutFrom };
  };
  return {
    async entries(from, to) {
      // The phone can add these at any time from now on.
      const waiting = appointments.waiting();
      const found = new Map<string, CalendarEntry>();
      let day: string | undefined = from;
      while (day) {
        const page = await read(day, to);
        for (const one of page?.entries ?? []) found.set(one.event, one);
        if (!page) break;
        // Each answer holds as many days as fit.
        day = page.leftOutFrom;
      }
      const known = new Set([...found.values()].map(keyOf));
      return {
        entries: [
          ...found.values(),
          ...waiting
            .filter((one) => !known.has(keyOf(one)))
            .map((one) => Object.assign(one, { isWaiting: true })),
        ],
        isWhole: !day,
      };
    },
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
