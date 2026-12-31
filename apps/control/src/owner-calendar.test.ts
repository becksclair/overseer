import { expect, test } from "bun:test";
import { AndroidHandoffs } from "./android-handoffs.ts";
import type { AppointmentChange } from "./booking-reader.ts";
import { Ledger } from "./ledger.ts";
import {
  type CallAppointment,
  earlierEntryNews,
  OutboundErrandOrchestrator,
} from "./outbound-errand.ts";
import { ownerCalendar } from "./owner-calendar.ts";
import { PhoneAppointments } from "./phone-appointments.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";
import { PhoneReadings } from "./phone-readings.ts";

const RANG = "2026-03-02T09:00:00Z";
const DENTIST = {
  title: "Dentist",
  start: "2026-03-10T09:00:00.000Z",
  end: "2026-03-10T09:30:00.000Z",
};
const NEW = {
  title: "Check-up",
  start: "2026-03-12T10:00:00.000Z",
  end: "2026-03-12T11:00:00.000Z",
};
const moved: AppointmentChange = { change: "moved", earlier: "The dentist on the 10th", ...NEW };
const told = ({ title, start }: { title: string; start: string }) =>
  `${title} ${new Date(start).toISOString()}`;

/** Two phones with one account, so each shows every event of it under an ID of its own. */
function phones() {
  const ledger = new Ledger(":memory:");
  /** The events of the account, by the row that the first phone has them under. */
  const synced = new Map([[1, { ...DENTIST }]]);
  let rows = 1;
  let revision = 0;
  const made = ["daily", "drawer"].map((name, index) => {
    const deviceId = crypto.randomUUID();
    const { payload } = ledger.createAndroidEnrollmentTicket({
      origin: "https://fixture.invalid",
      displayName: name,
    });
    const { ticket } = JSON.parse(payload) as { ticket: string };
    const credential = name.padEnd(43, "a");
    ledger.enrollAndroidDevice({ ticket, deviceId, credential, displayName: name });
    new AndroidHandoffs(ledger.database).register(deviceId, name);
    return { name, id: deviceId, first: index * 100, isOn: true, refuses: false, asked: 0 };
  });
  const [daily, drawer] = made as [(typeof made)[number], (typeof made)[number]];
  /** Which phone changed something, and how. */
  const changes: string[] = [];

  function wake(phone: typeof daily, observedAt = new Date().toISOString()) {
    const reading = { observedAt, timeZone: "Etc/UTC", events: [] };
    const update = { kind: "calendar" as const, revision: ++revision, canRefresh: true, reading };
    readings.accept(phone.id, update, true);
    for (const { id, revision: at, appointment, ...known } of appointments.open(phone.id)) {
      const outcome = phone.refuses
        ? { kind: "notMain" as const, calendars: [] }
        : change(phone, "event" in known ? known.event : undefined, appointment);
      appointments.answer(phone.id, { id, revision: at, outcome });
    }
    for (const { id } of readings.asked(phone.id)) {
      phone.asked++;
      const events = [...synced].map(([row, { title, start, end }]) => ({
        title,
        start,
        event: `${row + phone.first}@${Date.parse(start)}`,
        endExclusive: end,
        allDay: false as const,
      }));
      readings.answer(phone.id, { id, reading: { ...reading, events } });
    }
  }
  function change(phone: typeof daily, event?: string, wanted?: Partial<typeof DENTIST>) {
    const row = event ? Number(event.split("@")[0]) - phone.first : ++rows;
    const was = synced.get(row);
    if (event && !was) return { kind: "gone" as const };
    changes.push(`${phone.name} ${!wanted ? "removes" : event ? "changes" : "adds"}`);
    if (!wanted) {
      synced.delete(row);
      return { kind: "removed" as const };
    }
    const start = wanted.start ?? was!.start;
    const lasts = was ? Date.parse(was.end) - Date.parse(was.start) : 0;
    const end = wanted.end ?? new Date(Date.parse(start) + lasts).toISOString();
    const one = { title: wanted.title ?? was!.title, start, end };
    synced.set(row, one);
    const now = { ...one, event: `${row + phone.first}@${Date.parse(start)}`, reminders: [] };
    return { kind: "saved" as const, calendar: "Family", now };
  }

  const push = async (token: string) => {
    const phone = made.find(({ name }) => name === token)!;
    if (!phone.isOn) throw new Error("It is off");
    wake(phone);
  };
  const readings = new PhoneReadings(ledger.database, () => true, push);
  const appointments = new PhoneAppointments(ledger.database, readings.calendarPhones, push);
  const messages: string[] = [];
  appointments.tellOwner = (text) => void messages.push(text("en"));
  wake(drawer, "2025-06-01T10:00:00Z");
  wake(daily);

  /** Somebody rings and moves or cancels the dentist, after this was saved on the call. */
  async function rings(heard: AppointmentChange, saved: CallAppointment[] = []) {
    const calls = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => ledger.phoneLineSettings(),
      schedulerIntervalMs: 0,
      researchSources: {},
      timeZone: "Etc/UTC",
      ownerCalendar: () => ownerCalendar(readings, appointments),
      readAppointmentChange: async () => heard,
      readEarlierEntry: async ({ entries }) => {
        const named = (title: string) =>
          entries.flatMap((one) => (one.title === title ? one.entry : []));
        const old = named("Dentist");
        return { old, isClear: old.length === 1, new: named("Check-up") };
      },
    });
    const entry = await calls.entryAfterIncomingCall({
      phoneSessionId: "call",
      startedAt: RANG,
      turns: [{ speaker: "caller", text: "It is about the appointment." }],
      saved,
    });
    calls.close();
    return { entry, report: earlierEntryNews(entry!, "en") };
  }
  /** She saves the new time while the caller is on the line. */
  async function saves(): Promise<CallAppointment> {
    const event = "c".repeat(32);
    const binding = appointments.bindCall(() => true)!;
    const result = await binding.invoke(paCalendarCreateEventToolName, NEW, {
      toolCallId: "save",
      calendarEventId: event,
    });
    return { ...NEW, event, state: "isKept" in (result as object) ? "kept" : "saved" };
  }
  return {
    daily,
    drawer,
    wake,
    changes,
    messages,
    rings,
    saves,
    stands: () => [...synced.values()].map(told),
    [Symbol.dispose]: () => ledger.close(),
  };
}

test.each([
  ["was saved on the call", true, ["daily adds", "daily removes"], "Check-up"],
  ["is only moved", false, ["daily changes"], "Dentist"],
])(
  "two phones with one account are left with one entry when it %s",
  async (_what, isSaved, did, title) => {
    using f = phones();
    const saved = isSaved ? [await f.saves()] : [];
    // The other one has the new event by now too, and is the last to be heard from.
    if (isSaved) f.wake(f.drawer, new Date(Date.now() + 60_000).toISOString());
    f.drawer.asked = 0;
    const { report } = await f.rings(moved, saved);
    expect(f.stands()).toEqual([told({ ...NEW, title })]);
    expect(f.changes).toEqual(did);
    expect(f.drawer.asked).toBe(0);
    expect(report).toContain('"Dentist"');
  },
);

test("a phone that is off for good keeps nothing from being done on the other", async () => {
  using f = phones();
  f.drawer.isOn = false;
  const { report } = await f.rings({ change: "cancelled", earlier: "The dentist" });
  expect(f.stands()).toEqual([]);
  expect(report).toContain("has been taken out of your calendar");
});

test("nothing is changed while the phone itself is off", async () => {
  using f = phones();
  const saved = await f.saves();
  f.daily.isOn = false;
  const { report } = await f.rings(moved, [saved]);
  expect(f.stands()).toEqual([told(DENTIST), told(NEW)]);
  expect(report).toContain("I could not read all of your calendar.");
});

test("the old entry stays if the phone refuses the new one after the call", async () => {
  using f = phones();
  f.daily.isOn = false;
  const saved = await f.saves();
  expect(saved.state).toBe("kept");
  f.daily.isOn = true;
  f.daily.refuses = true;
  const { report } = await f.rings(moved, [saved]);
  expect(f.stands()).toEqual([told(DENTIST)]);
  expect(f.messages).toEqual(['"Check-up" could not be saved to your calendar after all.']);
  expect(report).toContain(
    'what was there before stays: "Dentist" on Tuesday, 10 March 2026, 09:00–09:30.',
  );
});

test("the old entry goes once the phone has added what it kept during the call", async () => {
  using f = phones();
  f.daily.isOn = false;
  const saved = await f.saves();
  f.daily.isOn = true;
  const { report } = await f.rings(moved, [saved]);
  expect(f.stands()).toEqual([told(NEW)]);
  expect(report).toContain(
    '"Dentist" has moved in your calendar, from Tuesday, 10 March 2026, 09:00–09:30 to Thursday, 12 March 2026, 10:00–11:00.',
  );
});
