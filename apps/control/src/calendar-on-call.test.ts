import { expect, test } from "bun:test";
import { calendarOnCall } from "./calendar-on-call.ts";
import { phoneCalendarListToolName } from "./phone-calendar-tools.ts";
import { phoneTools } from "./phone-readings.ts";

const phone = phoneTools.calendar.name;
const at = (start: string, endExclusive: string, title = "Dentist") => ({
  title,
  start,
  endExclusive,
  allDay: false,
});
const saturday = {
  device: "Pocket",
  from: "2027-01-09",
  to: "2027-01-09",
  observedAt: "2027-01-07T09:00:00Z",
  timeZone: "Europe/Madrid",
  events: [at("2027-01-09T14:30:00Z", "2027-01-09T15:15:00Z")],
};
const SATURDAY = "Saturday, 9 January 2027";
const lines = (data: unknown, tool = phone, locale: "en" | "es-ES" | "it-IT" = "en") =>
  calendarOnCall(tool, data, locale)?.split("\n");

test("the day is told with its titles, in the time zone of the phone", () => {
  expect(lines({ readings: [saturday] })).toEqual([
    "The calendar for Saturday, 9 January 2027, times in Europe/Madrid.",
    `- ${SATURDAY}, 15:30–16:15: Dentist`,
    "Nothing else is in it for that time.",
  ]);
});

test.each([
  ["it-IT", "sabato 9 gennaio 2027", "In quel periodo non c'è altro."],
  ["es-ES", "sábado, 9 de enero de 2027", "No hay nada más en ese tiempo."],
] as const)("it is told in the language of the call (%s)", (locale, day, end) => {
  const [head, entry, last] = lines({ readings: [saturday] }, phone, locale)!;
  expect(head).toContain(day);
  expect(entry).toBe(`- ${day}, 15:30–16:15: Dentist`);
  expect(last).toBe(end);
});

test("whole days, a night, an answer to an invitation and a title that is missing all show", () => {
  const events = [
    { title: "Trip", start: "2027-01-08", endExclusive: "2027-01-11", allDay: true },
    at("2027-01-09T22:30:00Z", "2027-01-10T01:00:00Z", "Night train"),
    { ...at("2027-01-09T10:00:00Z", "2027-01-09T11:00:00Z", ""), responseStatus: "declined" },
  ];
  const [, trip, night, untitled] = lines({ readings: [{ ...saturday, events }] })!;
  expect(trip).toBe("- Friday, 8 January 2027 – Sunday, 10 January 2027, all day: Trip");
  expect(night).toBe(
    "- Saturday, 9 January 2027, 23:30–Sunday, 10 January 2027, 02:00: Night train",
  );
  expect(untitled).toMatch(/^- Saturday, 9 January 2027, 11:00–12:00: Untitled \(.+\)$/u);
});

test("an event on another day than the first one names its day", () => {
  const events = [at("2027-01-10T14:30:00Z", "2027-01-10T15:15:00Z")];
  expect(lines({ readings: [{ ...saturday, to: "2027-01-10", events }] })![1]).toBe(
    "- Sunday, 10 January 2027, 15:30–16:15: Dentist",
  );
});

test("days that nobody could read are unknown, and what a copy has is told beside them", () => {
  const { device, from, to, ...read } = saturday;
  const unread = { device, from, to: "2027-01-12", unknown: "It did not answer." };
  const isUnknown =
    "Nobody could read Saturday, 9 January 2027 – Tuesday, 12 January 2027 just now, so those days are unknown and not free.";
  expect(lines({ readings: [unread] })).toEqual(["From “Pocket”:", isUnknown]);
  expect(
    lines({ readings: [{ ...unread, copy: { ...read, lastKnown: true, covers: { from, to } } }] }),
  ).toEqual([
    isUnknown,
    "The calendar for Saturday, 9 January 2027, times in Europe/Madrid.",
    `- ${SATURDAY}, 15:30–16:15: Dentist`,
    "Nothing else is in it for that time.",
    "This is as of Thursday, 7 January 2027, 10:00. A later change may be missing.",
  ]);
});

test("a copy speaks only for the days that were asked for, however many it covers", () => {
  const { device, from, to, ...copied } = saturday;
  const told = (covers: { from: string; to: string }) =>
    lines({
      readings: [
        {
          device,
          from,
          to,
          unknown: "It did not answer.",
          copy: { ...copied, events: [], covers },
        },
      ],
    })!;
  expect(told({ from: "2027-01-07", to: "2027-01-12" }).slice(1)).toEqual([
    "The calendar for Saturday, 9 January 2027, times in Europe/Madrid.",
    "Nothing is in it for that time.",
  ]);
  expect(told({ from: "2027-01-01", to: "2027-01-05" })).toEqual([
    "From “Pocket”:",
    expect.stringContaining("are unknown and not free"),
  ]);
});

test("a list that was cut never says that there is nothing else", () => {
  const cut = lines({ readings: [{ ...saturday, leftOutFrom: "2027-01-10" }] })!;
  expect(cut.at(-1)).toBe("What starts on Sunday, 10 January 2027 or later is not in this list.");
  expect(cut.join()).not.toContain("Nothing");
});

test("two phones are told apart", () => {
  const all = lines({ readings: [saturday, { ...saturday, device: "Desk", events: [] }] })!;
  expect(all).toContain("From “Pocket”:");
  expect(all.slice(all.indexOf("From “Desk”:"))).toEqual([
    "From “Desk”:",
    "The calendar for Saturday, 9 January 2027, times in Europe/Madrid.",
    "Nothing is in it for that time.",
  ]);
});

const connected = {
  kind: "ok",
  observedAt: "2027-01-07T09:00:00.000Z",
  timeMin: "2027-01-08T23:00:00Z",
  timeMax: "2027-01-09T23:00:00Z",
  timeZone: "Europe/Madrid",
  truncated: false,
  events: [
    {
      title: "Dentist",
      status: "confirmed",
      allDay: false,
      start: "2027-01-09T15:30:00+01:00",
      end: "2027-01-09T16:15:00+01:00",
    },
  ],
};
test.each([
  [false, "Nothing else is in it for that time."],
  [true, "There is more in it than this list has."],
])("the connected calendar is told the same way, also if it was cut: %s", (truncated, last) => {
  expect(lines({ ...connected, truncated }, phoneCalendarListToolName)).toEqual([
    "The calendar for Saturday, 9 January 2027, times in Europe/Madrid.",
    `- ${SATURDAY}, 15:30–16:15: Dentist`,
    last,
  ]);
});

test.each([
  ["en", "Saturday, 9 January 2027, 14:00 – 15:00,", "Nothing is in it for that time."],
  ["es-ES", "sábado, 9 de enero de 2027, 14:00 – 15:00,", "No hay nada en ese tiempo."],
  ["it-IT", "sabato 9 gennaio 2027, 14:00 – 15:00,", "In quel periodo non c'è niente."],
] as const)("a look at one hour says nothing of the rest of the day (%s)", (locale, hour, none) => {
  const hourOnly = {
    ...connected,
    timeMin: "2027-01-09T13:00:00Z",
    timeMax: "2027-01-09T14:00:00Z",
    events: [],
  };
  const [head, ...rest] = lines(hourOnly, phoneCalendarListToolName, locale)!;
  expect(head).toContain(hour);
  expect(rest).toEqual([none]);
});

test("a look from now on names the moment that it begins and the one that it ends", () => {
  const fromNow = {
    ...connected,
    timeMin: "2027-01-09T13:07:00Z",
    timeMax: "2027-01-23T13:07:00Z",
  };
  expect(lines(fromNow, phoneCalendarListToolName)![0]).toBe(
    "The calendar for Saturday, 9 January 2027, 14:07 – Saturday, 23 January 2027, 14:07, times in Europe/Madrid.",
  );
});

test.each([
  ["en", "tentative"],
  ["es-ES", "tentativo"],
  ["it-IT", "provvisorio"],
] as const)("an entry that is not settled says so (%s)", (locale, mark) => {
  const events = [{ ...connected.events[0]!, status: "tentative" }];
  const told = lines({ ...connected, events }, phoneCalendarListToolName, locale)!;
  expect(told[1]).toEndWith(`: Dentist (${mark})`);
});

test("what is no reading of a calendar is nothing to give", () => {
  expect(lines({ readings: [saturday] }, "read_phone_location")).toBeUndefined();
  expect(lines({ readings: [] })).toBeUndefined();
  expect(lines({ readings: [{ device: "Pocket" }] })).toBeUndefined();
  expect(lines("Nobody could read it.")).toBeUndefined();
  expect(lines({ events: [] }, phoneCalendarListToolName)).toBeUndefined();
});
