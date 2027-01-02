import { expect, test } from "bun:test";
import type { z } from "zod";
import { AndroidHandoffs } from "./android-handoffs.ts";
import { DeferredToolRegistry } from "./brain-tool-search.ts";
import { ownerCalendar } from "./owner-calendar.ts";
import {
  type appointmentAnswer,
  PhoneAppointments,
  removeAppointment,
  saveAppointment,
} from "./phone-appointments.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";
import { eventOn, type PhoneCalendar, PhoneReadings } from "./phone-readings.ts";
import { toolService } from "./control-service-fixture.ts";

type Ask = {
  id: string;
  revision: number;
  appointment?: Record<string, string>;
  event?: string;
  which?: string;
  isKnown?: true;
};
type Outcome = Record<string, unknown>;

const optician = {
  title: "Optician",
  start: "2026-03-19T17:00:00+01:00",
  end: "2026-03-19T17:30:00+01:00",
  location: "12 Example Street",
};
const inCalendar = {
  event: "7@1773936000000",
  title: "Optician",
  start: optician.start,
  end: optician.end,
  calendar: "Ana",
  reminders: [],
};
const saved = { kind: "saved" as const, calendar: "Ana", now: inCalendar };

/**
 * A phone that shares its calendar. It wakes on a push unless it is off, uploads as its app does, and
 * answers what it is asked to save.
 */
function fixture(does: (ask: Ask) => Outcome | undefined = () => saved, app = "?days=1&saves=any") {
  const phone = {
    isOn: true,
    app,
    asked: [] as Ask[],
    has: [] as object[],
    pushes: 0,
    revision: 0,
    calendars: undefined as PhoneCalendar[] | undefined,
  };
  const told: string[] = [];
  let patience = new AbortController();
  let appointments!: PhoneAppointments;
  let readings!: PhoneReadings;
  const push = async () => {
    phone.pushes++;
    if (phone.isOn) await upload();
    else patience.abort();
  };
  const wait = () => (patience = new AbortController()).signal;
  const control = toolService((ledger) => {
    const phoneReadings = new PhoneReadings(
      ledger.database,
      () => true,
      push,
      undefined,
      wait,
      wait,
    );
    const start = () =>
      new PhoneAppointments(ledger.database, phoneReadings.calendarPhones, push, wait);
    readings = phoneReadings;
    appointments = start();
    appointments.tellOwner = (text) => told.push(text("en"), text("es-ES"), text("it-IT"));
    return { phoneReadings, phoneAppointments: appointments };
  }, "Save my appointment");
  const { ledger, service } = control;
  const send = (method: string, path: string, body: unknown) =>
    fetch(`http://127.0.0.1:${service.port}/v1/android/devices/self/${path}`, {
      method,
      headers: { "x-fixture-device": "1" },
      body: JSON.stringify(body),
    });
  async function upload(isShared = true) {
    const response = await send("PUT", `reading${phone.app}`, {
      kind: "calendar",
      revision: ++phone.revision,
      canRefresh: isShared,
      reading: isShared
        ? {
            observedAt: "2026-03-05T10:00:00Z",
            timeZone: "Etc/UTC",
            events: [],
            calendars: phone.calendars,
          }
        : null,
    });
    if (response.status !== 200) return;
    const open = (await response.json()) as { appointments?: Ask[]; asked?: { id: string }[] };
    for (const { id } of open.asked ?? []) {
      const reading = {
        observedAt: "2026-03-05T10:00:00Z",
        timeZone: "Etc/UTC",
        events: phone.has,
      };
      expect((await send("POST", "calendar-days", { id, reading })).status).toBe(204);
    }
    for (const ask of open.appointments ?? []) {
      phone.asked.push(ask);
      const outcome = does(ask);
      const { id, revision } = ask;
      if (outcome)
        expect((await send("POST", "appointment", { id, revision, outcome })).status).toBe(204);
    }
  }
  const device = ledger.androidDevices()[0]!.deviceId;
  new AndroidHandoffs(ledger.database).register(device, "fixture");
  return {
    phone,
    told,
    upload,
    appointments,
    readings,
    ledger,
    control,
    device,
    giveUp: () => patience.abort(),
    [Symbol.asyncDispose]: () => control[Symbol.asyncDispose](),
  };
}

test("the phone saves an appointment for the chat, and nothing of it stays here", async () => {
  await using f = fixture();
  await f.upload();
  await f.control.connect("private", "android");
  const chat = f.control.offered("private");
  const answer = await chat.invoke(saveAppointment.name, optician, { toolCallId: "save" });
  const there = { ...inCalendar, event: eventOn(f.device, inCalendar.event) };
  expect(answer).toEqual({ saved: true, now: there });
  expect(f.phone.asked).toMatchObject([{ revision: 1, appointment: optician }]);
  expect(
    JSON.stringify(f.ledger.database.query("SELECT * FROM phone_appointments").all()),
  ).not.toContain("Optician");
  // They have her answer, so no message tells it again.
  expect(f.told).toEqual([]);
});

const onPhone = (name: string, account: string, more: Partial<PhoneCalendar> = {}) => ({
  name,
  account,
  isOn: true,
  isSynced: true,
  canWrite: true,
  ...more,
});
/** A private and a work account, and what nothing can be saved in. */
const PRIVATE_AND_WORK = [
  onPhone("Work", "ana@work.example"),
  onPhone("Ana", "ana@example.com"),
  onPhone("Holidays", "ana@example.com", { canWrite: false }),
  onPhone("Shifts", "ana@work.example", { isOn: false }),
  onPhone("Old", "old@example.com", { isSynced: false }),
];
const WRITABLE: [string, string] = ["Ana (ana@example.com)", "Work (ana@work.example)"];
const calendarOf = (tool: { inputSchema: z.ZodType } | undefined) =>
  tool!.inputSchema.toJSONSchema({ io: "input" }) as unknown as {
    required?: string[];
    properties: { calendar: { description: string } };
  };

test("she sees the calendars that she can choose from before she saves, and none is chosen for her", async () => {
  await using f = fixture();
  f.phone.calendars = PRIVATE_AND_WORK;
  await f.upload();
  await f.control.connect("private", "android");
  const chat = f.control.offered("private");
  const { description } = calendarOf(chat.tools.find(({ name }) => name === saveAppointment.name))
    .properties.calendar;
  for (const name of WRITABLE) expect(description).toContain(`"${name}"`);
  expect(description).not.toMatch(/Holidays|Shifts|Old/u);

  const pushes = f.phone.pushes;
  const unnamed = await chat.invoke(saveAppointment.name, optician, { toolCallId: "unnamed" });
  expect(unnamed).toMatchObject({ kind: "unavailable", calendars: WRITABLE });
  expect(f.phone.pushes).toBe(pushes);
  const named = { ...optician, calendar: WRITABLE[0] };
  expect(await chat.invoke(saveAppointment.name, named, { toolCallId: "named" })).toMatchObject({
    saved: true,
  });
  // A change leaves it where it is, unless she names another one.
  const event = eventOn(f.device, inCalendar.event);
  await f.appointments.save({ event, title: "Eye test" });
  await f.appointments.save({ event, calendar: WRITABLE[1] });
  expect(f.phone.asked.map(({ appointment }) => appointment)).toEqual([
    named,
    { title: "Eye test" },
    { calendar: WRITABLE[1] },
  ]);
});

test("on a call the calendar is asked for with the appointment", async () => {
  await using f = fixture();
  f.phone.calendars = PRIVATE_AND_WORK;
  await f.upload();
  const { tools, invoke } = f.appointments.bindCall(() => true)!;
  const { required, properties } = calendarOf(tools[0]);
  expect(required).toContain("calendar");
  expect(properties.calendar.description).toContain(`"${WRITABLE[0]}"`);
  const save = (more: object) =>
    invoke(paCalendarCreateEventToolName, { ...optician, ...more }, { toolCallId: "call" });
  expect(await save({})).toMatchObject({ kind: "unavailable", calendars: WRITABLE });
  expect(f.phone.asked).toEqual([]);
  expect(await save({ calendar: WRITABLE[0] })).toMatchObject({ kind: "untrusted" });
  expect(ownerCalendar(f.readings, f.appointments)!.calendars()).toEqual(WRITABLE);
});

test.each([
  ["with only one that can be used", PRIVATE_AND_WORK.slice(1)],
  ["of an app that does not list them", undefined],
])("nothing has to be chosen on a phone %s", async (_, calendars) => {
  await using f = fixture();
  f.phone.calendars = calendars;
  await f.upload();
  const { tools } = f.appointments.bindCall(() => true)!;
  expect(calendarOf(tools[0]).required).not.toContain("calendar");
  expect(await f.appointments.save(optician)).toMatchObject({ saved: true });
});

test("a call finds and changes what the owner had in their calendar", async () => {
  const now = { ...inCalendar, title: "Check-up", event: "12@1773936000000" };
  await using f = fixture(({ appointment }) =>
    appointment ? { ...saved, now, was: now } : { kind: "removed", was: now },
  );
  f.phone.has = [
    {
      event: now.event,
      title: now.title,
      start: "2026-03-19T16:00:00Z",
      endExclusive: "2026-03-19T16:30:00Z",
      allDay: false,
    },
  ];
  expect(ownerCalendar(f.readings, f.appointments)).toBeUndefined();
  await f.upload();
  const calendar = ownerCalendar(f.readings, f.appointments)!;
  const entries = await calendar.entries({ from: "2026-03-06", to: "2026-09-05" }, []);
  const event = eventOn(f.device, now.event);
  expect(entries).toMatchObject({
    found: [{ event, title: "Check-up", start: "2026-03-19T16:00:00Z" }],
    isAll: true,
  });

  const start = "2026-03-20T09:00:00Z";
  expect(await calendar.change(event, { start })).toMatchObject({ became: "done", end: now.end });
  expect(await calendar.change(event)).toMatchObject({ became: "done" });
  expect(f.phone.asked).toMatchObject([
    { event: now.event, which: "this", appointment: { start } },
    { event: now.event, which: "this" },
  ]);
  // A phone that is off keeps it, and says nothing about what is in its calendar.
  f.phone.isOn = false;
  expect(await calendar.change(event, { start: "2026-03-21T09:00:00Z" })).toMatchObject({
    became: "kept",
  });
});

const dayOf = (index: number) => new Date(Date.UTC(2026, 2, 6 + index)).toISOString().slice(0, 10);
test("a call sees all that the owner has, also what does not fit in one answer", async () => {
  await using f = fixture();
  f.phone.has = Array.from({ length: 180 }, (_, index) => ({
    event: `${index}@1`,
    title: `Meeting ${index} ${"about the garden ".repeat(9)}`.trim(),
    start: `${dayOf(index)}T16:00:00Z`,
    endExclusive: `${dayOf(index)}T16:30:00Z`,
    allDay: false,
  }));
  await f.upload();
  const calendar = ownerCalendar(f.readings, f.appointments)!;
  const all = await calendar.entries({ from: dayOf(0), to: dayOf(182) }, []);
  expect(all?.found.map(({ title }) => title.split(" ")[1])).toEqual(
    f.phone.has.map((_, index) => `${index}`),
  );
});

test("a day that left its series comes with an event for the others", async () => {
  const was = { ...inCalendar, title: "Band", event: "12@1773936000000" };
  const now = { ...was, title: "Big band", event: "31@1773936000000" };
  await using f = fixture(({ event }) =>
    event === was.event
      ? { ...saved, now, was, series: "30@1774540800000" }
      : { ...saved, now, was },
  );
  await f.upload();
  await f.control.connect("private", "android");
  const chat = f.control.offered("private");
  const change = { event: eventOn(f.device, was.event), which: "later", title: "Big band" };
  const answer = await chat.invoke(saveAppointment.name, change, { toolCallId: "split" });
  const { series } = (answer as { data: { series: { event: string } } }).data;
  const others = { event: series.event, which: "all", reminders: [30] };
  await chat.invoke(saveAppointment.name, others, { toolCallId: "others" });
  expect(f.phone.asked.at(-1)).toMatchObject({ event: "30@1774540800000", which: "all" });
});

test("any event is changed and removed by the ID that the calendar gives it", async () => {
  const was = { ...inCalendar, title: "Choir", event: "12@1773936000000" };
  const now = { ...was, start: "2026-03-20T09:00:00Z", end: "2026-03-20T09:30:00Z" };
  await using f = fixture(({ appointment }) =>
    appointment ? { ...saved, now, was } : { kind: "removed", was },
  );
  await f.upload();
  await f.control.connect("private", "android");
  const chat = f.control.offered("private");
  const start = "2026-03-20T09:00:00Z";
  // She gets and gives it with the phone that it is on, which the phone itself does not need.
  const event = eventOn(f.device, was.event);
  const change = { event, which: "this", start };
  expect(await chat.invoke(saveAppointment.name, change, { toolCallId: "move" })).toMatchObject({
    kind: "untrusted",
    data: { saved: true, now: { ...now, event }, was: { ...was, event } },
  });
  const removal = { event, which: "all" };
  expect(await chat.invoke(removeAppointment.name, removal, { toolCallId: "out" })).toMatchObject({
    kind: "untrusted",
    data: { removed: true, was: { ...was, event } },
  });
  const id = expect.stringMatching(/^[a-f0-9]{32}$/u);
  expect(f.phone.asked).toEqual([
    { id, revision: 1, event: was.event, which: "this", appointment: { start } },
    { id, revision: 1, event: was.event, which: "all" },
  ]);
});

test("the same new event is asked for under one ID", async () => {
  await using f = fixture();
  await f.upload();
  await f.appointments.save(optician);
  await f.appointments.save({ ...optician, title: "optician" });
  const [first, second] = f.phone.asked;
  expect([second!.id, second!.revision]).toEqual([first!.id, 2]);
});

test.each([
  [{ title: "Optician" }, "needs a title and a start"],
  [
    { event: "12@0@0123abcd", which: "this" as const, repeat: "FREQ=DAILY" },
    "One day cannot repeat",
  ],
  [{ ...optician, end: "2026-03-19T16:00:00Z" }, "end before it starts"],
  [{ ...optician, end: "2026-03-20" }, "end before it starts"],
])("what cannot be is not asked of the phone: %j", async (input, why) => {
  await using f = fixture();
  await f.upload();
  expect(await f.appointments.save(input)).toMatchObject({ reason: expect.stringContaining(why) });
  expect(f.phone.asked).toEqual([]);
});

test("she hears that somebody else's event can be put back", async () => {
  const now = { ...inCalendar, organizer: "luis@example.com" };
  await using f = fixture(() => ({ ...saved, now, was: now }));
  await f.upload();
  const event = eventOn(f.device, now.event);
  expect(await f.appointments.save({ event, title: "Lunch" })).toMatchObject({
    data: { saved: true, caution: expect.stringContaining("luis@example.com") },
  });
});

test("the owner's chat and calls have the calendar tools without a search, also with no phone", async () => {
  for (const isShared of [true, false]) {
    await using f = fixture();
    if (isShared) await f.upload();
    await f.control.connect("private", "android");
    const chat = f.control.offered("private");
    const wrapped = new DeferredToolRegistry().wrap(chat, { sessionId: "s", threadGeneration: 1 });
    const names = wrapped.tools.map(({ name }) => name);
    expect(names).toContain(saveAppointment.name);
    expect(names).toContain(removeAppointment.name);
    expect(names.includes("read_phone_calendar")).toBe(isShared);
    if (isShared) continue;
    expect(await chat.invoke(saveAppointment.name, optician, { toolCallId: "s" })).toMatchObject({
      reason: expect.stringContaining('"Let my assistant see and change my calendar"'),
    });
  }
});

test.each([
  ["notMain", { calendars: ["Family", "Club"] }, 'by their name: "Family", "Club"'],
  ["notMain", { calendars: [] }, "no other calendar"],
  ["notThat", { calendars: ["Ana"] }, 'by their name: "Ana"'],
  ["gone", {}, "Read its day again"],
  ["readOnly", { calendar: "Holidays" }, '"Holidays" is read-only'],
  ["repeats", {}, "Ask again with which"],
  ["needsRepeat", { repeats: "FREQ=MONTHLY;BYDAY=2TU" }, "(FREQ=MONTHLY;BYDAY=2TU)"],
  ["notAfter", {}, "end before it starts"],
  ["failed", {}, "did not take it"],
])("the phone cannot do it: %s %j", async (kind, more, why) => {
  await using f = fixture(() => ({ kind, ...more }));
  await f.upload();
  const answer = await f.appointments.save(optician);
  expect(answer).toMatchObject({ kind: "unavailable", reason: expect.stringContaining(why) });
  expect(answer).not.toHaveProperty("isKept");
  // It is over, so the next upload does not ask for it again.
  await f.upload();
  expect(f.phone.asked).toHaveLength(1);
});

test("a phone that is off saves it when it is back, also after a restart, and the owner hears it", async () => {
  await using f = fixture();
  await f.upload();
  f.phone.isOn = false;
  expect(await f.appointments.save(optician)).toMatchObject({
    isKept: true,
    reason: expect.stringMatching(/^Not done yet\. The phone did not answer/u),
  });
  expect(f.told).toEqual([]);
  // Whatever waited in memory is gone. The table has it.
  const again = new PhoneAppointments(f.ledger.database, () => []);
  expect(again.open(f.device)).toMatchObject([{ revision: 1, appointment: optician }]);
  await f.upload();
  expect(f.told).toEqual([
    '"Optician" is now in your calendar "Ana".',
    "«Optician» ya está en tu calendario «Ana».",
    "«Optician» adesso è nel tuo calendario «Ana».",
  ]);
  await f.upload();
  expect(f.phone.asked).toHaveLength(1);
});

test("what waited and then cannot be saved is told too, with what could be used", async () => {
  await using f = fixture(() => ({ kind: "notMain", calendars: ["Family"] }));
  await f.upload();
  f.phone.isOn = false;
  await f.appointments.save(optician);
  await f.upload();
  expect(f.told[0]).toBe(
    '"Optician" could not be saved to your calendar after all. Your phone can write to these: Family.',
  );
});

test("an app that cannot do it yet keeps it until it is updated and allowed", async () => {
  let isAllowed = false;
  await using f = fixture(() => (isAllowed ? saved : { kind: "notAllowed" }), "?days=1");
  await f.upload();
  expect(await f.appointments.save(optician)).toMatchObject({
    isKept: true,
    reason: expect.stringContaining("tap Update"),
  });
  f.phone.app = "?days=1&saves=any";
  expect(await f.appointments.save(optician)).toMatchObject({
    isKept: true,
    reason: expect.stringMatching(/open Overseer on the phone and tap Allow.*Calendar permission/u),
  });
  isAllowed = true;
  await f.upload();
  expect(f.told[0]).toContain("is now in your calendar");
});

test("one that still waits can be changed or taken back before the phone has heard of it", async () => {
  await using f = fixture();
  await f.upload();
  f.phone.isOn = false;
  const { event } = (await f.appointments.save(optician)) as { event: string };
  const start = "2026-03-19T18:00:00+01:00";
  expect(await f.appointments.save({ start, event })).toMatchObject({ isKept: true, event });
  await f.upload();
  // The phone never had it, so it is still one to add, with what was not named again.
  const end = "2026-03-19T17:30:00.000Z";
  expect(f.phone.asked).toEqual([
    { id: event, revision: 2, appointment: { ...optician, start, end } },
  ]);

  const dentist = { ...optician, title: "Dentist" };
  const { event: second } = (await f.appointments.save(dentist)) as { event: string };
  expect(await f.appointments.remove({ event: second })).toMatchObject({ isKept: true });
  await f.upload();
  expect(f.phone.asked.slice(1)).toEqual([{ id: second, revision: 2 }]);
});

test("a change of an event that is there waits too, is added to, and is told once done", async () => {
  const now = { ...inCalendar, title: "Choir" };
  await using f = fixture(({ appointment }) =>
    appointment ? { ...saved, now } : { kind: "removed", was: now },
  );
  await f.upload();
  f.phone.isOn = false;
  const start = "2026-03-20T09:00:00Z";
  const known = "12@1773936000000";
  const on = (event: string) => eventOn(f.device, event);
  const kept = await f.appointments.save({ event: on(known), start });
  const { event } = kept as { event: string };
  expect(await f.appointments.save({ event, location: "Hall" })).toMatchObject({ isKept: true });
  await f.appointments.remove({ event: on("13@1773936000000"), which: "later" });
  await f.upload();
  expect(f.phone.asked).toMatchObject([
    { id: event, event: known, appointment: { start, location: "Hall" } },
    { event: "13@1773936000000", which: "later" },
  ]);
  expect(f.phone.asked[0]).not.toHaveProperty("isKnown");
  expect(f.told).toEqual([
    '"Choir" is now changed in your calendar "Ana".',
    "«Choir» ya está cambiado en tu calendario «Ana».",
    "«Choir» adesso è modificato nel tuo calendario «Ana».",
    '"Choir" is now out of your calendar.',
    "«Choir» ya no está en tu calendario.",
    "«Choir» non è più nel tuo calendario.",
  ]);
});

test("a second turn sees what the phone has still to write, also while the phone is off", async () => {
  await using f = fixture();
  await f.upload();
  await f.control.connect("private", "android");
  const chat = f.control.offered("private");
  const read = async (args: object = {}) =>
    (await chat.invoke("read_phone_calendar", args, { toolCallId: "read" })) as {
      kind: string;
      data: { readings: object[]; notWrittenYet?: object[]; aboutReadings?: string };
    };
  expect((await read()).data).not.toHaveProperty("notWrittenYet");

  f.phone.isOn = false;
  const on = (event: string) => eventOn(f.device, event);
  const { event } = (await f.appointments.save(optician)) as { event: string };
  const moved = { event: on("12@1773936000000"), which: "this", location: "Hall" } as const;
  await f.appointments.save(moved);
  await f.appointments.remove({ event: on("13@1773936000000") });
  const waiting = [
    { device: "Fixture", event, waitsFor: "adding", ...optician },
    { device: "Fixture", waitsFor: "change", ...moved },
    { device: "Fixture", event: on("13@1773936000000"), waitsFor: "removal" },
  ];
  for (const days of [{}, { from: "2026-03-19" }]) {
    const { kind, data } = await read(days);
    expect(kind).toBe("untrusted");
    expect(data.notWrittenYet).toEqual(waiting);
    // With a copy from before something is known of these days. Else they are unknown, not free.
    if (days.from) expect(data.aboutReadings).toContain("not free");
    else expect(data).not.toHaveProperty("aboutReadings");
  }
  // Each phone has its own to write.
  const other = pairSecond(f);
  const reading = { observedAt: "2026-03-05T10:00:00Z", timeZone: "Etc/UTC", events: [] };
  f.readings.accept(other, { kind: "calendar", revision: 1, canRefresh: false, reading });
  const there = { event: eventOn(other, "5@1773936000000"), location: "Gate 2" };
  await f.appointments.save(there);
  const { data: both } = await read();
  expect(both.notWrittenYet).toHaveLength(4);
  expect(both.notWrittenYet).toEqual(
    expect.arrayContaining([...waiting, { device: "Second", waitsFor: "change", ...there }]),
  );
  // On a line with somebody else nothing more is said than before.
  const line = await f.readings.bind().invoke("read_phone_calendar", {}, { toolCallId: "line" });
  expect(JSON.stringify(line)).not.toContain("Optician");

  await f.upload();
  expect((await read()).data.notWrittenYet).toMatchObject([{ device: "Second" }]);
});

test("she can tell the events that she added from the owner's own", async () => {
  await using f = fixture();
  const own = {
    title: "Choir",
    start: "2026-03-19T17:00:00Z",
    endExclusive: "2026-03-19T18:00:00Z",
    allDay: false,
    event: "12@1773936000000",
  };
  const hers = { ...own, title: "Optician", event: "13@1773936000000", madeByYou: true };
  f.phone.has = [own, hers];
  await f.upload();
  const read = await f.readings
    .bind(true)
    .invoke("read_phone_calendar", { from: "2026-03-19" }, { toolCallId: "read" });
  const { readings } = (read as { data: { readings: { events: object[] }[] } }).data;
  expect(readings[0]!.events).toEqual([
    { ...own, event: eventOn(f.device, own.event) },
    { ...hers, event: eventOn(f.device, hers.event) },
  ]);
});

/** A second phone of the owner, which was heard from after the first. */
function pairSecond(f: ReturnType<typeof fixture>) {
  const { payload } = f.ledger.createAndroidEnrollmentTicket({
    origin: "https://fixture.invalid",
    displayName: "Second",
  });
  const deviceId = crypto.randomUUID();
  const { ticket } = JSON.parse(payload);
  f.ledger.enrollAndroidDevice({
    ticket,
    deviceId,
    credential: "b".repeat(43),
    displayName: "Second",
  });
  return deviceId;
}

const readingOf = (...calendars: PhoneCalendar[]) => JSON.stringify({ calendars });
test("an event goes to a phone that has the calendar it belongs in", async () => {
  await using f = fixture();
  const other = pairSecond(f);
  const [personal, work] = [onPhone("Personal", "ana@example.com"), PRIVATE_AND_WORK[0]!];
  // The one with only the work account was heard from last.
  const appointments = new PhoneAppointments(f.ledger.database, () => [
    { id: other, token: null, displayName: "Second", reading: readingOf(work) },
    { id: f.device, token: null, displayName: "First", reading: readingOf(work, personal) },
  ]);
  const names = ["Personal (ana@example.com)", "Work (ana@work.example)"];
  expect(appointments.calendars()).toEqual(names);
  const { description } = calendarOf(appointments.saveTool()).properties.calendar;
  for (const name of names) expect(description).toContain(`"${name}"`);
  expect(await appointments.save(optician)).toMatchObject({ calendars: names });
  // However she writes it, as the phone takes all of these.
  for (const calendar of [names[0]!, "personal", "ana@example.com"])
    await appointments.save({ ...optician, calendar });
  expect(appointments.open(f.device)).toHaveLength(3);
  expect(appointments.open(other)).toEqual([]);
  await appointments.save({ ...optician, calendar: names[1]! });
  expect(appointments.open(other)).toHaveLength(1);

  // A phone cannot move an event to a calendar that only another one has.
  const event = eventOn(other, inCalendar.event);
  expect(await appointments.save({ event, calendar: names[0]! })).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("another phone"),
  });
  expect(appointments.open(other)).toHaveLength(1);
});

test("what one phone refused can go to another, and what it saved stays with it", async () => {
  await using f = fixture();
  const other = pairSecond(f);
  const phones = [
    { id: other, name: "Work" },
    { id: f.device, name: "Ana" },
  ].map(({ id, name }) => ({
    id,
    token: null,
    displayName: name,
    reading: readingOf(onPhone(name, "ana@example.com")),
  }));
  const appointments = new PhoneAppointments(f.ledger.database, () => phones);
  const binding = appointments.bindCall(() => true)!;
  const save = (calendar: string, calendarEventId: string) =>
    binding.invoke(
      paCalendarCreateEventToolName,
      { ...optician, calendar },
      { toolCallId: "call", calendarEventId },
    );
  const [refused, done] = ["a".repeat(32), "b".repeat(32)] as const;
  for (const id of [refused, done]) await save("Work", id);
  for (const { id, revision } of appointments.open(other))
    appointments.answer(other, {
      id,
      revision,
      outcome: id === done ? saved : { kind: "notThat", calendars: [] },
    });
  // Opening it again changes nothing of that.
  expect(appointments.open(other)).toEqual([]);
  for (const id of [refused, done]) await save("Ana", id);
  expect(appointments.open(f.device).map(({ id }) => id)).toEqual([refused]);
  expect(appointments.open(other).map(({ id }) => id)).toEqual([done]);
});

test("what is saved stays with its phone when a change of it is refused", async () => {
  await using f = fixture();
  const other = pairSecond(f);
  const phones = [
    { id: other, name: "Work" },
    { id: f.device, name: "Ana" },
  ].map(({ id, name }) => ({
    id,
    token: null,
    displayName: name,
    reading: readingOf(onPhone(name, "ana@example.com")),
  }));
  const appointments = new PhoneAppointments(f.ledger.database, () => phones);
  const binding = appointments.bindCall(() => true)!;
  const save = (calendar: string, title = optician.title) =>
    binding.invoke(
      paCalendarCreateEventToolName,
      { ...optician, calendar, title },
      { toolCallId: "call", calendarEventId: "a".repeat(32) },
    );
  const answers = (outcome: z.infer<typeof appointmentAnswer>["outcome"]) => {
    for (const { id, revision, ...change } of appointments.open(other)) {
      // Where it is saved is not for the phone to hear.
      expect(Object.keys(change)).toEqual(["appointment"]);
      appointments.answer(other, { id, revision, outcome });
    }
  };
  await save("Work");
  answers(saved);
  // The second time two changes wait, and both are refused at once.
  for (const titles of [["Optician"], ["Eye test", "Optician"]]) {
    for (const title of titles) await save("Ana", title);
    expect(appointments.open(f.device)).toEqual([]);
    answers({ kind: "notThat", calendars: ["Work"] });
  }
  await save("Ana");
  expect(appointments.open(f.device)).toEqual([]);
  expect(appointments.open(other)).toHaveLength(1);

  // Once it is out of that calendar, it can go to the other phone.
  answers({ kind: "removed" });
  await save("Ana");
  expect(appointments.open(f.device)).toHaveLength(1);
});

test("an event is changed on the phone that it was read from, and on no other", async () => {
  await using f = fixture();
  const other = pairSecond(f);
  let shared = [other, f.device];
  const appointments = new PhoneAppointments(f.ledger.database, () =>
    shared.map((id) => ({ id, token: null, displayName: id })),
  );
  const event = eventOn(f.device, "12@1773936000000");
  await appointments.remove({ event });
  expect(appointments.open(other)).toEqual([]);
  expect(appointments.open(f.device)).toMatchObject([{ event: "12@1773936000000" }]);
  shared = [other];
  for (const asked of [appointments.remove({ event }), appointments.save({ event, title: "Tea" })])
    expect(await asked).toMatchObject({ reason: expect.stringContaining("not there any more") });
  expect(appointments.open(other)).toEqual([]);
});

test("what waits for one day of a series is not put on all of it", async () => {
  await using f = fixture();
  await f.upload();
  f.phone.isOn = false;
  const event = eventOn(f.device, "12@1773936000000");
  const day = { event, which: "this" as const, location: "Hall" };
  const kept = (await f.appointments.save(day)) as { event: string };
  await f.appointments.save({ event: kept.event, which: "all", title: "Big choir" });
  await f.appointments.save({ event: kept.event, notes: "Bring the key" });
  expect(f.appointments.open(f.device)).toMatchObject([
    { which: "this", appointment: { location: "Hall", notes: "Bring the key" } },
    { event: "12@1773936000000", which: "all", appointment: { title: "Big choir" } },
  ]);
  expect(f.appointments.open(f.device)[1]!.appointment).toEqual({ title: "Big choir" });
});

test("the same trip in two calendars is two entries", async () => {
  await using f = fixture();
  await f.upload();
  f.phone.isOn = false;
  await f.appointments.save({ ...optician, calendar: "Ana" });
  await f.appointments.save({ ...optician, calendar: "Club" });
  await f.appointments.save({ ...optician, calendar: "club" });
  expect(f.appointments.open(f.device).map(({ appointment }) => appointment?.calendar)).toEqual([
    "Ana",
    "club",
  ]);
});

test("one day of a series that still waits does not take the series along", async () => {
  await using f = fixture();
  await f.upload();
  f.phone.isOn = false;
  const series = { ...optician, repeat: "FREQ=WEEKLY" };
  const { event } = (await f.appointments.save(series)) as { event: string };
  expect(await f.appointments.remove({ event, which: "this" })).toMatchObject({ kind: "denied" });
  expect(f.appointments.open(f.device)).toMatchObject([{ appointment: series }]);
});

test("a change that is stopped leaves what was kept before", async () => {
  await using f = fixture();
  await f.upload();
  f.phone.isOn = false;
  const { event } = (await f.appointments.save(optician)) as { event: string };
  const stopped = new AbortController();
  stopped.abort();
  await f.appointments.save({ ...optician, title: "Lenses", event }, stopped.signal);
  await f.upload();
  expect(f.phone.asked).toMatchObject([{ id: event, appointment: optician }]);
  expect(f.told[0]).toBe('"Optician" is now in your calendar "Ana".');
});

test("a withdrawal that comes late drops nothing of what was asked for since", async () => {
  await using f = fixture();
  await f.upload();
  f.phone.isOn = false;
  f.phone.revision = 5;
  await f.upload();
  await f.appointments.save(optician);
  f.phone.revision = 2;
  await f.upload(false);
  expect(f.told).toEqual([]);
  f.phone.revision = 6;
  await f.upload();
  expect(f.phone.asked).toHaveLength(1);
  expect(f.told[0]).toContain("is now in your calendar");
});

test.each(["she waits", "she has gone on"])(
  "sharing that ends while the phone is at it leaves it open, and its answer still counts (%s)",
  async (when) => {
    const taken = Promise.withResolvers<Ask>();
    await using f = fixture((ask) => void taken.resolve(ask));
    await f.upload();
    const saving = f.appointments.save(optician);
    const { id, revision } = await taken.promise;
    if (when !== "she waits") f.giveUp();
    if (when !== "she waits") expect(await saving).toMatchObject({ isKept: true });
    await f.upload(false);
    if (when === "she waits") expect(await saving).toMatchObject({ unconfirmed: true });
    else expect(f.told.splice(0)[0]).toContain('while it was at "Optician"');
    f.appointments.answer(f.device, { id, revision, outcome: saved });
    expect(f.told[0]).toBe('"Optician" is now in your calendar "Ana".');
    expect(f.appointments.open(f.device)).toEqual([]);
  },
);

test("what the phone has not taken or not been allowed to do is dropped with the sharing", async () => {
  await using f = fixture(() => ({ kind: "notAllowed" }));
  await f.upload();
  await f.appointments.save(optician);
  f.phone.isOn = false;
  await f.appointments.save({ ...optician, title: "Dentist" });
  // The phone sends its calendar again after a change, while something else has come up.
  f.phone.app = "?days=1&saves=later";
  await f.upload();
  expect(f.phone.asked).toMatchObject([{ appointment: optician }]);
  await f.upload(false);
  expect(f.told.filter((_, index) => index % 3 === 0)).toEqual([
    '"Optician" could not be saved to your calendar after all.',
    '"Dentist" could not be saved to your calendar after all.',
  ]);
  expect(f.appointments.open(f.device)).toEqual([]);
});

test("one that comes up while the phone sends its calendar again can still be stopped", async () => {
  await using f = fixture();
  await f.upload();
  f.phone.app = "?days=1&saves=later";
  const refreshed = Promise.withResolvers<void>();
  const phones = () => [{ id: f.device, token: "fixture", displayName: "Fixture" }];
  const appointments = new PhoneAppointments(
    f.ledger.database,
    phones,
    async () => f.upload().then(refreshed.resolve, refreshed.reject),
    () => new AbortController().signal,
  );
  const stopped = new AbortController();
  const saving = appointments.save(optician, stopped.signal);
  await refreshed.promise;
  stopped.abort();
  await saving;
  f.phone.app = "?days=1&saves=any";
  await f.upload();
  expect(f.phone.asked).toEqual([]);
});

test("sharing that ends takes along what still waits", async () => {
  await using f = fixture();
  await f.upload();
  f.phone.isOn = false;
  await f.appointments.save(optician);
  await f.upload(false);
  expect(f.told[0]).toBe('"Optician" could not be saved to your calendar after all.');
  expect(f.appointments.open(f.device)).toEqual([]);
  expect(f.appointments.bindCall(() => true)).toBeUndefined();
  expect(await f.appointments.save(optician)).toMatchObject({
    reason: expect.stringContaining("shares its calendar"),
  });
});

test("whoever stops the request stops the phone, unless that is at it already", async () => {
  const taken = Promise.withResolvers<Ask>();
  await using f = fixture((ask) => void taken.resolve(ask));
  await f.upload();
  const stopped = new AbortController();
  const pending = f.appointments.save(optician, stopped.signal);
  const { id, revision } = await taken.promise;
  stopped.abort();
  expect(await pending).toMatchObject({ unconfirmed: true });
  f.appointments.answer(f.device, { id, revision, outcome: saved });
  expect(f.told[0]).toContain("is now in your calendar");

  f.phone.app = "";
  const phoneless = new PhoneAppointments(
    f.ledger.database,
    () => [{ id: f.device, token: "fixture", displayName: "Fixture" }],
    async () => {},
    () => new AbortController().signal,
  );
  const early = new AbortController();
  const unheard = phoneless.save(optician, early.signal);
  early.abort();
  await unheard;
  expect(phoneless.open(f.device)).toEqual([]);
});

test("an answer to an earlier version of the entry changes nothing", async () => {
  await using f = fixture(() => undefined);
  await f.upload();
  const first = f.appointments.save(optician);
  const second = f.appointments.save({ ...optician, notes: "Bring the old glasses" });
  expect(await first).toMatchObject({ isKept: true });
  const [{ id }] = f.appointments.open(f.device) as [Ask];
  f.appointments.answer(f.device, { id, revision: 1, outcome: { kind: "failed" } });
  f.appointments.answer("another", { id, revision: 2, outcome: { kind: "failed" } });
  f.appointments.answer(f.device, { id, revision: 2, outcome: saved });
  expect(await second).toMatchObject({ saved: true });
});

test("a call saves through the phone as through a calendar of the line", async () => {
  let outcome: Outcome = saved;
  await using f = fixture(({ appointment }) => (appointment ? outcome : { kind: "removed" }));
  await f.upload();
  let isCurrent = true;
  const { tools, invoke } = f.appointments.bindCall(() => isCurrent)!;
  expect(tools.map(({ name }) => name)).toEqual([paCalendarCreateEventToolName]);
  const calendarEventId = "ab".repeat(16);
  const guard = { toolCallId: "call", calendarEventId };
  const save = () => invoke(paCalendarCreateEventToolName, optician, guard);
  expect(await save()).toEqual({
    kind: "untrusted",
    source: "pa_calendar",
    data: {
      eventId: calendarEventId,
      calendarName: "Ana",
      start: optician.start,
      end: optician.end,
    },
  });
  outcome = { kind: "notMain", calendars: ["Family"] };
  expect(await save()).toMatchObject({ kind: "unavailable", calendars: ["Family"] });
  const calendarEntry = {
    marker: () => "",
    replaceCancelled: (id: string) => id,
    action: "remove" as const,
  };
  expect(
    await invoke(paCalendarCreateEventToolName, {}, { ...guard, calendarEntry }),
  ).toMatchObject({ data: { removed: calendarEventId } });
  isCurrent = false;
  const pushes = f.phone.pushes;
  expect(await save()).toMatchObject({ kind: "denied" });
  expect(f.phone.pushes).toBe(pushes);
});
