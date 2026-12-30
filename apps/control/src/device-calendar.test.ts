import { expect, test } from "bun:test";
import {
  deviceCalendar,
  deviceCalendarItems,
  startOfDay,
  timeUntilPlans,
} from "./device-calendar.ts";

test("calendar dates stay local across DST, overlap edges inclusively and omit extra data", () => {
  const day = { start: "2026-03-29", endExclusive: "2026-03-30", allDay: true, title: "Festivo" };
  const events = [
    day,
    day,
    { ...day, start: "2026-03-26", endExclusive: "2026-03-27", title: "Old" },
    { ...day, start: "2026-04-02", endExclusive: "2026-04-03", title: "Future" },
    { ...day, start: "2026-03-27", endExclusive: "2026-03-28", title: "Pasado" },
    { ...day, start: "2026-04-01", endExclusive: "2026-04-03", title: "Viaje" },
    {
      start: "2026-03-29T01:30:00Z",
      endExclusive: "2026-03-29T02:30:00Z",
      title: "Test\n<<<note>>>",
      allDay: false,
    },
  ];
  const snapshot = deviceCalendar.parse({ events });
  const items = deviceCalendarItems(
    snapshot,
    "es-ES",
    "Europe/Madrid",
    Date.parse("2026-03-29T09:00:00Z"),
  );
  const brief = items.map(({ text }) => text).join("\n");
  expect(brief.match(/Festivo/g)).toHaveLength(1);
  expect(brief).toContain("Ya pasó · 2026-03-27 · Pasado");
  expect(brief).toContain("2026-04-01 – 2026-04-02 · Viaje");
  expect(brief).toContain("03:30");
  expect(brief).not.toMatch(/Old|Future|<<<|>>>/);
  expect(
    deviceCalendar.safeParse({ events: [{ ...day, description: "Not shared" }] }).success,
  ).toBeFalse();
  expect(
    deviceCalendar.safeParse({ events: [{ ...day, endExclusive: day.start }] }).success,
  ).toBeFalse();
  expect(deviceCalendar.safeParse({ events, overflow: true }).success).toBeFalse();
  expect(deviceCalendarItems({ events: [], overflow: true }, "en", "No/Such")).toEqual([]);
  // That nothing else is on it is known only when all of it was given.
  expect(items.at(-1)).toMatchObject({ key: "reach", isOwn: true });
  expect(deviceCalendarItems({ events: [] }, "en").map(({ key }) => key)).toEqual(["reach"]);
});

const event = (title: string, hour: number, more: object = {}) => ({
  title,
  start: `2026-03-29T${hour}:00:00Z`,
  endExclusive: `2026-03-29T${hour + 1}:00:00Z`,
  allDay: false,
  ...more,
});

test("a day without a time lasts until midnight where the owner is, and the device says when it sent", () => {
  const snapshot = deviceCalendar.parse({
    events: [{ title: "Fair", start: "2026-03-05", endExclusive: "2026-03-06", allDay: true }],
  });
  // 20:30 on the 5th in New York. The device had sent its calendar at 13:05.
  const [fair, reach] = deviceCalendarItems(
    snapshot,
    "en",
    "America/New_York",
    Date.parse("2026-03-06T01:30:00Z"),
    Date.parse("2026-03-05T18:05:00Z"),
  );
  expect(fair).toMatchObject({
    text: "2026-03-05 · Fair",
    untilMs: Date.parse("2026-03-06T05:00:00Z"),
  });
  expect(reach!.text).toStartWith("This device sent its shared calendars on 2026-03-05 13:05.");
  // Two of the clock changes of Madrid lie between these.
  expect(
    ["2026-03-29", "2026-03-30", "2026-10-26"].map((date) => startOfDay(date, "Europe/Madrid")),
  ).toEqual([
    Date.parse("2026-03-28T23:00:00Z"),
    Date.parse("2026-03-29T22:00:00Z"),
    Date.parse("2026-10-25T23:00:00Z"),
  ]);
});

test("an event says what the owner answered, and one without an answer says nothing", () => {
  const now = Date.parse("2026-03-29T09:00:00Z");
  const snapshot = deviceCalendar.parse({
    events: [
      event("Unknown", 10),
      event("Going", 11, { responseStatus: "accepted", availability: "busy" }),
      event("Open", 12, { responseStatus: "needsAction" }),
      event("Declined", 13, { responseStatus: "declined", availability: "free" }),
      // The same event in two calendars, with an answer in one of them.
      event("Shared", 14),
      event("Shared", 14, { responseStatus: "declined" }),
      event("Shared", 14),
      event("Tea", 15, { responseStatus: "declined" }),
      event("Tea", 15, { responseStatus: "accepted" }),
      event("Choir", 16, { responseStatus: "declined" }),
      event("Choir", 16, { responseStatus: "declined", availability: "free" }),
      {
        ...event("Fair", 0),
        start: "2026-03-29",
        endExclusive: "2026-03-30",
        allDay: true,
        availability: "free",
      },
    ],
  });
  const texts = (locale: "en" | "es-ES") =>
    deviceCalendarItems(snapshot, locale, "UTC", now)
      .filter(({ isOwn }) => !isOwn)
      .map(({ text }) => text.split(" · ").at(-1)!);
  expect(texts("en")).toEqual([
    "Fair (marked as free)",
    "Unknown",
    "Going",
    "Open",
    "Declined (invitation declined; marked as free)",
    "Shared (invitation declined) (not in every calendar)",
    "Tea",
    "Choir (invitation declined) (marked as free) (not in every calendar)",
  ]);
  expect(texts("es-ES")).toContain("Declined (invitación rechazada; marcado como libre)");
  expect(timeUntilPlans(snapshot.events, "UTC", now).map(({ at }) => at)).toEqual([
    "10:00",
    "11:00",
    "12:00",
    "14:00",
    "15:00",
  ]);
  expect(
    deviceCalendar.safeParse({ events: [event("Odd", 10, { responseStatus: "maybe" })] }).success,
  ).toBeFalse();
});

test("Renata can ask the phone about dates beyond its last calendar update", () => {
  const now = Date.parse("2026-03-05T18:05:00Z");
  const [reach] = deviceCalendarItems(
    deviceCalendar.parse({ events: [] }),
    "it-IT",
    "Europe/Rome",
    now,
    now,
  );
  expect(reach!.text).toContain("2026-03-05 19:05");
  expect(reach!.text).toContain("puoi chiedere al telefono di controllare qualsiasi data");
});
