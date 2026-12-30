import type { VoiceLocale } from "@overseer/protocol";
import { z } from "zod";
import { cleanTitle, dayIn, daysOf, deviceCalendar, eventMarks } from "./device-calendar.ts";
import { phoneCalendarListToolName } from "./phone-calendar-tools.ts";
import { covered, type Days, phoneTools } from "./phone-readings.ts";

const { events } = deviceCalendar.shape;
const instant = z.iso.datetime({ offset: true });
const read = z.object({
  observedAt: instant,
  lastKnown: z.boolean().optional(),
  timeZone: z.string(),
  events,
  leftOutFrom: z.string().optional(),
  covers: z.object({ from: z.string(), to: z.string() }).optional(),
});
const phoneReading = z.object({
  device: z.string(),
  from: z.string().optional(),
  to: z.string().optional(),
  unknown: z.string().optional(),
  copy: read.optional(),
});
const phoneCalendars = z.object({
  readings: z.array(z.union([phoneReading.extend(read.shape), phoneReading])),
});
const connectedCalendars = z.object({
  observedAt: instant,
  timeMin: instant,
  timeMax: instant,
  timeZone: z.string().nullable(),
  truncated: z.boolean(),
  events: z.array(
    z.object({
      title: z.string(),
      status: z.string(),
      allDay: z.boolean(),
      start: z.string(),
      end: z.string(),
    }),
  ),
});
type Read = Omit<z.infer<typeof read>, "events"> & {
  events: readonly (z.infer<typeof events>[number] & { status?: string })[];
};

type Words = {
  head: (days: string, zone: string) => string;
  device: (name: string) => string;
  nothing: string;
  noMore: string;
  allDay: string;
  untitled: string;
  asOf: (at: string) => string;
  leftOut: (day: string) => string;
  cut: string;
  unknown: (days: string) => string;
};

const WORDS: Record<VoiceLocale, Words> = {
  en: {
    head: (days: string, zone: string) => `The calendar for ${days}, times in ${zone}.`,
    device: (name: string) => `From “${name}”:`,
    nothing: "Nothing is in it for that time.",
    noMore: "Nothing else is in it for that time.",
    allDay: "all day",
    untitled: "Untitled",
    asOf: (at: string) => `This is as of ${at}. A later change may be missing.`,
    leftOut: (day: string) => `What starts on ${day} or later is not in this list.`,
    cut: "There is more in it than this list has.",
    unknown: (days: string) =>
      `Nobody could read ${days} just now, so those days are unknown and not free.`,
  },
  "es-ES": {
    head: (days, zone) => `La agenda para ${days}, horas de ${zone}.`,
    device: (name) => `De «${name}»:`,
    nothing: "No hay nada en ese tiempo.",
    noMore: "No hay nada más en ese tiempo.",
    allDay: "todo el día",
    untitled: "Sin título",
    asOf: (at) => `Así estaba el ${at}. Puede faltar un cambio posterior.`,
    leftOut: (day) => `Lo que empieza el ${day} o después no está en esta lista.`,
    cut: "Hay más de lo que recoge esta lista.",
    unknown: (days) =>
      `Ahora mismo no se ha podido leer ${days}, así que de esos días no se sabe nada: no es que estén libres.`,
  },
  "it-IT": {
    head: (days, zone) => `L'agenda per ${days}, orari di ${zone}.`,
    device: (name) => `Da «${name}»:`,
    nothing: "In quel periodo non c'è niente.",
    noMore: "In quel periodo non c'è altro.",
    allDay: "tutto il giorno",
    untitled: "Senza titolo",
    asOf: (at) => `Risale a ${at}. Potrebbe mancare una modifica successiva.`,
    leftOut: (day) => `Quello che comincia da ${day} in poi non è in questo elenco.`,
    cut: "C'è più di quello che riporta questo elenco.",
    unknown: (days) =>
      `Adesso non si è riusciti a leggere ${days}: di quei giorni non si sa niente, non è che siano liberi.`,
  },
};

function wording(locale: VoiceLocale) {
  const words = WORDS[locale];
  const language = locale === "en" ? "en-GB" : locale;
  // A date without a time is the same day in every zone.
  const long = new Intl.DateTimeFormat(language, { timeZone: "UTC", dateStyle: "full" });
  const day = (date: string) => long.format(Date.parse(date));
  const days = ({ from, to }: Days) => (from === to ? day(from) : `${day(from)} – ${day(to)}`);
  const clockIn = (timeZone: string) =>
    new Intl.DateTimeFormat(language, { timeZone, timeStyle: "short", hourCycle: "h23" });

  const list = ({ timeZone, events: all, observedAt, lastKnown, leftOutFrom }: Read) => {
    const date = dayIn(timeZone);
    const clock = clockIn(timeZone);
    const at = (time: string, on?: string) => {
      const its = date.format(Date.parse(time));
      return `${its === on ? "" : `${day(its)}, `}${clock.format(Date.parse(time))}`;
    };
    const rows = all.map((event) => {
      const { first, last } = daysOf(event, date);
      const when = event.allDay
        ? `${days({ from: first, to: last })}, ${words.allDay}`
        : `${at(event.start)}–${at(event.endExclusive, first)}`;
      return `- ${when}: ${cleanTitle(event.title) || words.untitled}${eventMarks(event, locale)}`;
    });
    return [
      ...rows,
      ...(leftOutFrom
        ? [words.leftOut(day(leftOutFrom))]
        : [rows.length ? words.noMore : words.nothing]),
      ...(lastKnown ? [words.asOf(at(observedAt))] : []),
    ];
  };
  /** From one moment to another, with the times unless these are whole days. */
  const span = (from: string, to: string, timeZone: string) => {
    const date = dayIn(timeZone);
    const clock = clockIn(timeZone);
    const time = (at: number) => clock.format(at);
    const [start, end] = [Date.parse(from), Date.parse(to)];
    const [first, last] = [date.format(start), date.format(end)];
    if ([start, end].every((at) => date.format(at - 1) !== date.format(at)))
      return days({ from: first, to: date.format(end - 1) });
    return `${day(first)}, ${time(start)} – ${first === last ? "" : `${day(last)}, `}${time(end)}`;
  };
  return { words, days, span, list };
}

/**
 * What a calendar says, as the voice on a call is given it: all that was read, with the titles, and
 * which days nobody knows. Nothing if this is no reading of one, or if it has none of the days.
 */
export function calendarOnCall(
  tool: string,
  data: unknown,
  locale: VoiceLocale,
): string | undefined {
  const { words, days, span, list } = wording(locale);

  if (tool === phoneCalendarListToolName) {
    const found = connectedCalendars.safeParse(data);
    if (!found.success) return;
    const { timeMin, timeMax, truncated, observedAt } = found.data;
    const timeZone = found.data.timeZone ?? "UTC";
    const its = events.safeParse(
      found.data.events.map(({ title, allDay, start, end }) => ({
        title,
        allDay,
        start,
        endExclusive: end,
      })),
    );
    if (!its.success) return;
    const marked = its.data.map((event, at) =>
      Object.assign(event, { status: found.data.events[at]!.status }),
    );
    const lines = list({ observedAt, timeZone, events: marked });
    return [
      words.head(span(timeMin, timeMax, timeZone), timeZone),
      ...(truncated ? [...lines.slice(0, -1), words.cut] : lines),
    ].join("\n");
  }

  if (tool !== phoneTools.calendar.name) return;
  const found = phoneCalendars.safeParse(data);
  if (!found.success) return;
  const { readings } = found.data;
  const sections = readings.flatMap((reading) => {
    const { device, from, to } = reading;
    const its = "events" in reading ? reading : reading.copy;
    const asked = from && to ? { from, to } : undefined;
    const unread = "events" in reading || !asked ? [] : [words.unknown(days(asked))];
    if (!its) return unread.length ? [[words.device(device), ...unread].join("\n")] : [];
    // A copy can cover more days than were asked for, and it has only the events of those.
    const has = "covers" in its && its.covers ? its.covers : (asked ?? covered(its));
    const shown = {
      from: asked && asked.from > has.from ? asked.from : has.from,
      to: asked && asked.to < has.to ? asked.to : has.to,
    };
    if (shown.from > shown.to) return [[words.device(device), ...unread].join("\n")];
    return [
      [
        ...(readings.length > 1 ? [words.device(device)] : []),
        ...unread,
        words.head(days(shown), its.timeZone),
        ...list(its),
      ].join("\n"),
    ];
  });
  return sections.join("\n\n") || undefined;
}
