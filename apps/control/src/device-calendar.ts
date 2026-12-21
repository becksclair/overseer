import { z } from "zod";
import type { VoiceLocale } from "@overseer/protocol";

const dayNumber = (s: string) => Date.parse(s) / 86_400_000;
const day = z.iso.date();
const timestamp = z.iso.datetime({ offset: true });
const title = z.string().trim();
export const deviceCalendar = z
  .object({
    events: z.array(
      z
        .discriminatedUnion("allDay", [
          z.strictObject({ title, start: day, endExclusive: day, allDay: z.literal(true) }),
          z.strictObject({
            title,
            start: timestamp,
            endExclusive: timestamp,
            allDay: z.literal(false),
          }),
        ])
        .refine((e) => Date.parse(e.start) < Date.parse(e.endExclusive)),
    ),
    overflow: z.literal(true).optional(),
  })
  .refine((value) => !value.overflow || value.events.length === 0);
export type DeviceCalendar = z.infer<typeof deviceCalendar>;

/** Keep all-day dates in the device calendar's date domain, including across DST. */
export function deviceCalendarBrief(
  snapshot: DeviceCalendar,
  locale: VoiceLocale,
  timeZone?: string,
  now = Date.now(),
) {
  const es = locale === "es-ES";
  if (timeZone) {
    try {
      Intl.DateTimeFormat("en", { timeZone });
    } catch {
      timeZone = undefined;
    }
  }
  const date = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const clock = new Intl.DateTimeFormat(es ? "es-ES" : "en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const today = date.format(now);
  const center = dayNumber(today);
  const format = (s: string) => date.format(Date.parse(s)) + " " + clock.format(Date.parse(s));
  const rows = snapshot.events
    .flatMap((event) => {
      const start = Date.parse(event.start),
        end = Date.parse(event.endExclusive);
      const first = event.allDay ? event.start : date.format(start);
      const last = event.allDay
        ? new Date(end - 1).toISOString().slice(0, 10)
        : date.format(end - 1);
      if (dayNumber(first) > center + 3 || dayNumber(last) < center - 2) return [];
      const past = event.allDay ? last < today : end <= now;
      const when = event.allDay
        ? first === last
          ? first
          : first + " – " + last
        : format(event.start) + " – " + format(event.endExclusive);
      const label = event.title
        .replace(/[\p{C}\s]+/gu, " ")
        .replace(/[<>]{3,}/gu, " ")
        .trim();

      return [
        {
          past,
          start,
          line:
            "- " +
            (past ? (es ? "Ya pasó · " : "Past · ") : "") +
            when +
            " · " +
            (label || (es ? "Sin título" : "Untitled")),
        },
      ];
    })
    .toSorted((a, b) =>
      a.past === b.past ? (a.past ? b.start - a.start : a.start - b.start) : a.past ? 1 : -1,
    );
  if (!rows.length) return;
  return [
    es
      ? "Calendario del dispositivo · hoy " +
        today +
        ". Esta lista sustituye a las anteriores del dispositivo. Las citas pasadas no confirman asistencia."
      : "Device calendar · today " +
        today +
        ". This replaces all prior device calendar entries. Past events do not prove attendance.",
    ...new Set(rows.map((r) => r.line)),
  ].join("\n");
}
