import { expect, test } from "bun:test";
import { AndroidHandoffs } from "./android-handoffs.ts";
import { PhoneAppointments, saveAppointment } from "./phone-appointments.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";
import { PhoneReadings } from "./phone-readings.ts";
import { toolService } from "./control-service-fixture.ts";

type Ask = { id: string; revision: number; appointment?: Record<string, string>; isKnown?: true };
type Outcome = Record<string, unknown>;

const optician = {
  title: "Optician",
  start: "2026-03-19T17:00:00+01:00",
  end: "2026-03-19T17:30:00+01:00",
  location: "12 Example Street",
};
const saved = { kind: "saved", calendar: "Ana" };

/**
 * A phone that shares its calendar. It wakes on a push unless it is off, uploads as its app does, and
 * answers what it is asked to save.
 */
function fixture(does: (ask: Ask) => Outcome | undefined = () => saved, app = "?days=1&saves=1") {
  const phone = { isOn: true, app, asked: [] as Ask[], pushes: 0, revision: 0 };
  const told: string[] = [];
  let patience = new AbortController();
  let appointments!: PhoneAppointments;
  const control = toolService((ledger) => {
    const phoneReadings = new PhoneReadings(ledger.database, () => true);
    const start = () =>
      new PhoneAppointments(
        ledger.database,
        phoneReadings.calendarPhones,
        async () => {
          phone.pushes++;
          if (phone.isOn) await upload();
          else patience.abort();
        },
        () => (patience = new AbortController()).signal,
      );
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
        ? { observedAt: "2026-03-05T10:00:00Z", timeZone: "Etc/UTC", events: [] }
        : null,
    });
    if (response.status !== 200) return;
    for (const ask of ((await response.json()) as { appointments?: Ask[] }).appointments ?? []) {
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
  const entry = expect.stringMatching(/^[a-f0-9]{32}$/u);
  const answer = await chat.invoke(saveAppointment.name, optician, { toolCallId: "save" });
  expect(answer).toMatchObject({ saved: true, calendar: "Ana", entry, start: optician.start });
  expect(f.phone.asked).toMatchObject([{ revision: 1, appointment: optician }]);
  expect(
    JSON.stringify(f.ledger.database.query("SELECT * FROM phone_appointments").all()),
  ).not.toContain("Optician");
  // They have her answer, so no message tells it again.
  expect(f.told).toEqual([]);
});

test("asking again, moving and removing all reach the same entry", async () => {
  await using f = fixture(({ appointment }) => (appointment ? saved : { kind: "removed" }));
  await f.upload();
  const first = await f.appointments.save(optician);
  await f.appointments.save({ ...optician, title: "optician" });
  const { entry } = first as { entry: string };
  const moved = { ...optician, entry, start: "2026-03-20T09:00:00Z", end: "2026-03-20T09:30:00Z" };
  expect(await f.appointments.save(moved)).toMatchObject({ saved: true, entry });
  expect(await f.appointments.remove({ entry })).toEqual({ removed: true, entry });
  expect(f.phone.asked.map(({ id, revision, isKnown }) => [id, revision, isKnown])).toEqual([
    [entry, 1, undefined],
    [entry, 2, undefined],
    [entry, 3, true],
    [entry, 4, undefined],
  ]);
  expect(f.phone.asked[3]!.appointment).toBeUndefined();
});

test.each([
  ["notMain", { calendars: ["Family", "Club"] }, 'by their name: "Family", "Club"'],
  ["notMain", { calendars: [] }, "no other calendar"],
  ["notThat", { calendars: ["Ana"] }, 'by their name: "Ana"'],
  ["gone", {}, "not in the calendar any more"],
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
    reason: expect.stringContaining("has to be updated"),
  });
  f.phone.app = "?days=1&saves=1";
  expect(await f.appointments.save(optician)).toMatchObject({
    isKept: true,
    reason: expect.stringContaining("has to open Overseer on the phone once"),
  });
  isAllowed = true;
  await f.upload();
  expect(f.told[0]).toContain("is now in your calendar");
});

test("one that still waits can be changed or taken back before the phone has heard of it", async () => {
  await using f = fixture();
  await f.upload();
  f.phone.isOn = false;
  const { entry } = (await f.appointments.save(optician)) as { entry: string };
  const { location: _, ...later } = { ...optician, start: "2026-03-19T16:30:00+01:00" };
  expect(await f.appointments.save({ ...later, entry })).toMatchObject({ isKept: true, entry });
  await f.upload();
  // The phone never had it, so it is still one to add, with what was not named again.
  expect(f.phone.asked).toEqual([
    { id: entry, revision: 2, appointment: { ...optician, start: later.start } },
  ]);

  const dentist = { ...optician, title: "Dentist" };
  const { entry: second } = (await f.appointments.save(dentist)) as { entry: string };
  expect(await f.appointments.remove({ entry: second })).toMatchObject({ isKept: true });
  await f.upload();
  expect(f.phone.asked.slice(1)).toEqual([{ id: second, revision: 2 }]);
});

test("a change that is stopped leaves what was kept before", async () => {
  await using f = fixture();
  await f.upload();
  f.phone.isOn = false;
  const { entry } = (await f.appointments.save(optician)) as { entry: string };
  const stopped = new AbortController();
  stopped.abort();
  await f.appointments.save({ ...optician, title: "Lenses", entry }, stopped.signal);
  await f.upload();
  expect(f.phone.asked).toMatchObject([{ id: entry, appointment: optician }]);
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
    f.appointments.answer(f.device, { id, revision, outcome: { kind: "saved", calendar: "Ana" } });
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
  f.phone.app = "?days=1&saves=1";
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
    reason: expect.stringContaining("does not share its calendar"),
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
  f.appointments.answer(f.device, { id, revision, outcome: { kind: "saved", calendar: "Ana" } });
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
  f.appointments.answer(f.device, { id, revision: 2, outcome: { kind: "saved", calendar: "Ana" } });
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
