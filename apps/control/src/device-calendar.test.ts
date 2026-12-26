import { expect, test } from "bun:test";
import { deviceCalendar, deviceCalendarItems } from "./device-calendar.ts";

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
