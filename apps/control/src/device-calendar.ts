import { z } from "zod";
import type { VoiceLocale } from "@overseer/protocol";
import type { AmbientItem } from "./ambient-context.ts";

const dayNumber = (s: string) => Date.parse(s) / 86_400_000;
const day = z.iso.date();
const timestamp = z.iso.datetime({ offset: true });
const title = z.string().trim();
/** What the owner answered to the invitation, and whether the event takes their time. */
const answers = {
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

const cleanTitle = (value: string) =>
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
    status === "tentative" ? (isEs ? "tentativo" : "tentative") : [],
    responseStatus === "declined" ? (isEs ? "invitación rechazada" : "invitation declined") : [],
    availability === "free" ? (isEs ? "marcado como libre" : "marked as free") : [],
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

/** Told with the plans. Without it nobody on the call knows that a gap between them is free. */
const REACH: Record<VoiceLocale, string> = {
  en: "Besides the plans you have been told, the calendar of this device shows nothing from two days ago to three days ahead. Changes reach you by themselves, so nothing is left to check in it. Its other days are not known on this call.",
  "es-ES":
    "Aparte de los planes que ya te han dicho, el calendario de este dispositivo no muestra nada desde hace dos días hasta dentro de tres. Los cambios te llegan solos, así que no queda nada que comprobar en él. Sus otros días no se saben en esta llamada.",
};
/** How far a calendar reaches is no plan, so it is never told as new, moved or cancelled. */
export const reachItem = (text: string): AmbientItem => ({
  key: "reach",
  text,
  isOwn: true,
  sinceMs: Infinity,
  untilMs: 0,
});

/** Keep all-day dates in the device calendar's date domain, including across DST. */
export function deviceCalendarItems(
  snapshot: DeviceCalendar,
  locale: VoiceLocale,
  timeZone?: string,
  now = Date.now(),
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
      (partly.length ? (es ? " (no en todos los calendarios)" : " (not in every calendar)") : "");
    // A moved event keeps its title and day. A second one that day with that title needs its time.
    const name = first + "\n" + foldTitle(event.title);
    const key = items.has(name) ? name + "\n" + start : name;
    const label = cleanTitle(event.title) || (es ? "Sin título" : "Untitled");
    items.set(key, {
      key,
      text: (past ? (es ? "Ya pasó · " : "Past · ") : "") + when + " · " + label + marked,
      version: fact + marked,
      ...(marked && { fact }),
      sinceMs: start - 3 * 86_400_000,
      untilMs: end,
    });
  }
  return [...items.values(), reachItem(REACH[locale])];
}
