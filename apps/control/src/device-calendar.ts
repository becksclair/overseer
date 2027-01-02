import { z } from "zod";
import type { VoiceLocale } from "@overseer/protocol";
import type { AmbientItem } from "./ambient-context.ts";
import { wallClock } from "./reminders.ts";

const dayNumber = (s: string) => Date.parse(s) / 86_400_000;
const day = z.iso.date();
const timestamp = z.iso.datetime({ offset: true });
const title = z.string().trim();
/** What the owner answered to the invitation, and whether the event takes their time. */
const answers = {
  /** By this `save_to_phone_calendar` finds it again. An app from before it gave `entry` for some. */
  event: z.string().optional(),
  entry: z.string().optional(),
  /** She added it. Nobody knows that of one from an app from before it said so. */
  madeByYou: z.literal(true).optional(),
  calendar: z.string().optional(),
  location: z.string().optional(),
  notes: z.string().optional(),
  /** The rule by which it repeats. */
  repeats: z.string().optional(),
  responseStatus: z.enum(["needsAction", "declined", "tentative", "accepted"]).optional(),
  availability: z.enum(["busy", "free"]).optional(),
};
export const deviceCalendar = z
  .object({
    events: z.array(
      z
        .discriminatedUnion("allDay", [
          z.strictObject({
            title,
            start: day,
            endExclusive: day,
            allDay: z.literal(true),
            ...answers,
          }),
          z.strictObject({
            title,
            start: timestamp,
            endExclusive: timestamp,
            allDay: z.literal(false),
            ...answers,
          }),
        ])
        .refine((e) => Date.parse(e.start) < Date.parse(e.endExclusive)),
    ),
    overflow: z.literal(true).optional(),
  })
  .refine((value) => !value.overflow || value.events.length === 0);
export type DeviceCalendar = z.infer<typeof deviceCalendar>;

export const cleanTitle = (value: string) =>
  value
    .replace(/[\p{C}\s]+/gu, " ")
    .replace(/[<>]{3,}/gu, " ")
    .trim();
export const foldTitle = (value: string) => cleanTitle(value).toLowerCase();

/** The same for one event in every calendar that shows it, and different once it is edited. */
export function eventVersion(event: {
  title: string;
  start: string;
  endExclusive?: string;
  allDay?: boolean;
}) {
  const at = (value?: string) => (event.allDay || !value ? value : Date.parse(value));
  return ["event", at(event.start), at(event.endExclusive), foldTitle(event.title)].join("\n");
}

type Answered = { status?: string; responseStatus?: string; availability?: string };

/** What sets an event apart from one that the owner goes to, as far as it is known. */
function marksOf({ status, responseStatus, availability }: Answered, locale: VoiceLocale) {
  const isEs = locale === "es-ES";
  return [
    status === "tentative"
      ? locale === "it-IT"
        ? "provvisorio"
        : isEs
          ? "tentativo"
          : "tentative"
      : [],
    responseStatus === "declined"
      ? locale === "it-IT"
        ? "invito rifiutato"
        : isEs
          ? "invitación rechazada"
          : "invitation declined"
      : [],
    availability === "free"
      ? locale === "it-IT"
        ? "segnato come libero"
        : isEs
          ? "marcado como libre"
          : "marked as free"
      : [],
  ].flat();
}
const inBrackets = (marks: string[]) => (marks.length ? ` (${marks.join("; ")})` : "");
export const eventMarks = (event: Answered, locale: VoiceLocale) =>
  inBrackets(marksOf(event, locale));

export type TimeUntil = { at: string; hours: number; minutes: number };

/** How long it is until each plan that still starts today, without those that are no plan. */
export function timeUntilPlans(
  events: DeviceCalendar["events"],
  timeZone: string,
  now = Date.now(),
): TimeUntil[] {
  const date = new Intl.DateTimeFormat("sv-SE", { timeZone });
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone, timeStyle: "short" });
  const starts = events
    .filter(
      ({ allDay, responseStatus, availability }) =>
        !allDay && responseStatus !== "declined" && availability !== "free",
    )
    .map((event) => Date.parse(event.start))
    .filter((start) => start > now && date.format(start) === date.format(now));
  return [...new Set(starts)]
    .toSorted((a, b) => a - b)
    .map((start) => {
      const minutes = Math.round((start - now) / 60_000);
      return { at: clock.format(start), hours: Math.floor(minutes / 60), minutes: minutes % 60 };
    });
}

/**
 * Told with the plans, so that it is known what a gap between them means. A locked phone holds
 * changes back, so this says only what was sent, and when.
 */
const REACH: Record<VoiceLocale, (when: string) => string> = {
  en: (when) =>
    `This device sent its shared calendars on ${when}. From two days before that to three days after it, they showed nothing besides the plans you have been told. A later change can be missing. Their other days are unknown here until somebody has looked them up.`,
  "es-ES": (when) =>
    `Este dispositivo envió los calendarios que comparte el ${when}. Desde dos días antes hasta tres días después no mostraban nada aparte de los planes que ya te han dicho. Puede faltar un cambio posterior. Sus otros días no se saben aquí hasta que alguien los consulte.`,
  "it-IT": (when) =>
    `Questo dispositivo ha inviato i calendari che condivide in data ${when}. Dai due giorni prima ai tre giorni dopo risultavano solo gli impegni già segnalati. Potrebbero esserci modifiche successive. Per gli altri giorni qui non ci sono dati, ma puoi chiedere al telefono di controllare qualsiasi data, anche tra diverse settimane, con \`read_phone_calendar\`.`,
};
/**
 * How far a calendar was read, or why nobody knows. It is no plan, so it is never told as new, moved
 * or cancelled, and only once while it stays the same.
 */
export const reachItem = (
  source: "calendar" | "deviceCalendar",
  how: "read" | "cut" | "unread",
  text: string,
): AmbientItem => ({
  key: "reach",
  version: `${source} ${how}`,
  text,
  isOwn: true,
  ...(how === "read" && { isReach: true }),
  // That a read failed says nothing of what is held, so it does not go stale with it.
  ...(how === "unread" && { freshUntilMs: Infinity }),
  sinceMs: Infinity,
  untilMs: 0,
});

/** Writes the day of an instant in a zone, or in that of this computer if nobody knows the zone. */
export function dayIn(timeZone?: string) {
  const options = { year: "numeric", month: "2-digit", day: "2-digit" } as const;
  try {
    return new Intl.DateTimeFormat("sv-SE", { ...options, timeZone });
  } catch {
    return new Intl.DateTimeFormat("sv-SE", options);
  }
}

/** The first and the last day of an event, by a calendar of days from `dayIn`. */
export function daysOf(event: DeviceCalendar["events"][number], date: Intl.DateTimeFormat) {
  const last = Date.parse(event.endExclusive) - 1;
  return event.allDay
    ? { first: event.start, last: new Date(last).toISOString().slice(0, 10) }
    : { first: date.format(Date.parse(event.start)), last: date.format(last) };
}

/** When a date without a time begins where the owner is. */
export function startOfDay(date: string, timeZone?: string): number {
  const utc = Date.parse(date.slice(0, 10));
  if (Number.isNaN(utc)) return utc;
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const offsetAt = (instant: number) => Date.parse(`${wallClock(instant, zone)}Z`) - instant;
  // The clocks can change between that instant in UTC and the one in the zone.
  return utc - offsetAt(utc - offsetAt(utc));
}

/**
 * Keep all-day dates in the device calendar's date domain, including across DST. The days it holds
 * are those around `sentAtMs`, as the text on its reach says, also once a new day has begun.
 */
export function deviceCalendarItems(
  snapshot: DeviceCalendar,
  locale: VoiceLocale,
  timeZone?: string,
  now = Date.now(),
  sentAtMs = now,
): AmbientItem[] {
  if (snapshot.overflow) return [];
  const es = locale === "es-ES";
  if (timeZone) {
    try {
      Intl.DateTimeFormat("en", { timeZone });
    } catch {
      timeZone = undefined;
    }
  }
  const date = dayIn(timeZone);
  const clock = new Intl.DateTimeFormat(locale === "en" ? "en-GB" : locale, {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const today = date.format(now);
  const center = dayNumber(date.format(sentAtMs));
  const format = (s: string) => date.format(Date.parse(s)) + " " + clock.format(Date.parse(s));
  const rows = snapshot.events
    .flatMap((event) => {
      const instant = (at: string) => (event.allDay ? startOfDay(at, timeZone) : Date.parse(at));
      const start = instant(event.start),
        end = instant(event.endExclusive);
      const { first, last } = daysOf(event, date);
      if (dayNumber(first) > center + 3 || dayNumber(last) < center - 2) return [];
      const past = event.allDay ? last < today : end <= now;
      const when = event.allDay
        ? first === last
          ? first
          : first + " – " + last
        : format(event.start) + " – " + format(event.endExclusive);
      return [{ past, start, end, first, when, event }];
    })
    .toSorted((a, b) =>
      a.past === b.past ? (a.past ? b.start - a.start : a.start - b.start) : a.past ? 1 : -1,
    );

  // Two calendars of the device can show one event, and the owner may have answered in only one.
  const copies = new Map<string, DeviceCalendar["events"]>();
  for (const { event } of rows) {
    const fact = eventVersion(event);
    copies.set(fact, [...(copies.get(fact) ?? []), event]);
  }
  const items = new Map<string, AmbientItem>();
  for (const { past, start, end, first, when, event } of rows) {
    const fact = eventVersion(event);
    const same = copies.get(fact);
    if (!same) continue;
    copies.delete(fact);
    // Whoever accepted in one of them goes.
    const isAccepted = same.some(({ responseStatus }) => responseStatus === "accepted");
    const found = same.map((copy) =>
      marksOf(isAccepted ? { ...copy, responseStatus: undefined } : copy, locale),
    );
    const all = [...new Set(found.flat())].toSorted();
    const partly = all.filter((mark) => !found.every((marks) => marks.includes(mark)));
    const marked =
      inBrackets(all.filter((mark) => !partly.includes(mark))) +
      inBrackets(partly) +
      (partly.length
        ? locale === "it-IT"
          ? " (non in tutti i calendari)"
          : es
            ? " (no en todos los calendarios)"
            : " (not in every calendar)"
        : "");
    // A moved event keeps its title and day. A second one that day with that title needs its time.
    const name = first + "\n" + foldTitle(event.title);
    const key = items.has(name) ? name + "\n" + start : name;
    const label =
      cleanTitle(event.title) ||
      (locale === "it-IT" ? "Senza titolo" : es ? "Sin título" : "Untitled");
    items.set(key, {
      key,
      text:
        (past ? (locale === "it-IT" ? "Passato · " : es ? "Ya pasó · " : "Past · ") : "") +
        when +
        " · " +
        label +
        marked,
      version: fact + marked,
      ...(marked && { fact }),
      sinceMs: start - 3 * 86_400_000,
      untilMs: end,
    });
  }
  const sentAt = format(new Date(sentAtMs).toISOString());
  return [...items.values(), reachItem("deviceCalendar", "read", REACH[locale](sentAt))];
}
