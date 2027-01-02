/**
 * Asks an emulator for the invented events of chosen days, through the app and the daemon's own
 * service: a day in two weeks, a weekly event months ahead, a whole year, a day that is past, and
 * two questions at once. Then it has the phone add, change and remove events: its own and those that
 * the app did not make, all-day ones, and of a repeating one a day, the later days and all. The app is
 * open, closed and asleep, the phone is offline, Android has allowed only reading, and the owner
 * stops sharing. No time decides whether it passes.
 *
 *   bun scripts/android-calendar-acceptance.ts emulator-5580 <debug.apk>
 *
 * It clears the debug app and adds a calendar to the emulator, so it accepts nothing else.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AndroidHandoffs } from "../apps/control/src/android-handoffs.ts";
import type { AppointmentChange } from "../apps/control/src/booking-reader.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { OutboundErrandOrchestrator } from "../apps/control/src/outbound-errand.ts";
import { ownerCalendar } from "../apps/control/src/owner-calendar.ts";
import { PhoneAppointments } from "../apps/control/src/phone-appointments.ts";
import { PhoneReadings, phoneTools } from "../apps/control/src/phone-readings.ts";
import { createControlService } from "../apps/control/src/service.ts";
import { until } from "../packages/test-support/src/index.ts";
import { ANDROID_DEBUG_APPLICATION_ID as APP } from "./android-acceptance-enrollment.ts";
import { filesPhone } from "./android-files-phone.ts";

const [device = "", apk] = process.argv.slice(2);
const phone = filesPhone(device, "phoneCalendar");
if (!apk) throw new Error("Give the APK to test");
const DAY_MS = 86_400_000;
const PROVIDER = "content://com.android.calendar";
const ACCOUNT = "overseer-calendar-acceptance";
const OWNED = `${PROVIDER}/calendars?caller_is_syncadapter=true\\&account_name=${ACCOUNT}\\&account_type=LOCAL`;

const folder = await mkdtemp(join(tmpdir(), "overseer-calendar-"));
const ledger = new Ledger(join(folder, "ledger.sqlite"));
/** The last of the wakes. If one fails, so do those after it, and the script. */
let wakes = Promise.resolve();
let patience = 60_000;
const pushes: string[] = [];
// A push only leaves the computer. What the phone makes of it is seen in its answer.
async function push(what: string) {
  pushes.push(what);
  wakes = phone.wake();
  wakes.catch(() => {});
}
const phoneReadings = new PhoneReadings(
  ledger.database,
  () => true,
  (_, kind, urgent) => push(urgent ? `${kind}, urgent` : kind),
  Date.now,
  undefined,
  () => AbortSignal.timeout(patience),
);
const phoneAppointments = new PhoneAppointments(
  ledger.database,
  phoneReadings.calendarPhones,
  () => push("appointment"),
  () => AbortSignal.timeout(patience),
);
const told: string[] = [];
phoneAppointments.tellOwner = (text) => void told.push(text("en"));
const service = createControlService({
  ledger,
  phoneReadings,
  phoneAppointments,
  authenticate(request) {
    const credential = request.headers.get("authorization")?.replace(/^Bearer\s+/iu, "") ?? "";
    const found = ledger.authenticateAndroidDevice(credential);
    return found ? { kind: "device", deviceId: found.deviceId } : false;
  },
  exchangeAndroidEnrollment: (request, environment) =>
    ledger.enrollAndroidDevice(request, Date.now(), environment),
});

type Data = Record<string, any>;
const took: Record<string, string> = {};
async function read(what: string, args: object): Promise<Data> {
  const start = performance.now();
  const call = { toolCallId: what };
  const result = await phoneReadings.bind(true).invoke(phoneTools.calendar.name, args, call);
  took[what] = `${Math.round(performance.now() - start)} ms`;
  console.log(`${what}: ${took[what]}`);
  const { data } = result as Data;
  return data ? { ...data, ...data.readings[0] } : (result as Data);
}
const titles = ({ events }: Data) =>
  (events as Data[] | undefined)?.map(({ title }) => title).join();
function check(what: string, holds: unknown, got: unknown) {
  if (!holds) throw new Error(`${what}: ${JSON.stringify(got)?.slice(0, 1_500)}`);
}

const today = Date.parse(new Date().toISOString().slice(0, 10));
const day = (from: number) => new Date(today + from * DAY_MS).toISOString().slice(0, 10);
async function add(title: string, inDays: number, more: string, to = calendar) {
  const start = today + inDays * DAY_MS;
  await phone.shell(
    `content insert --uri ${PROVIDER}/events --bind calendar_id:i:${to} --bind title:s:'${title}' --bind dtstart:l:${start + (more.includes("allDay") ? 0 : 10 * 3_600_000)} --bind eventTimezone:s:UTC ${more}`,
  );
}
const anHour = (inDays: number) => `--bind dtend:l:${today + inDays * DAY_MS + 11 * 3_600_000}`;
async function forget() {
  for (const owned of [OWNED, OWNED.replace("LOCAL", "com.example")])
    await phone.shell(`content delete --uri ${owned} --where "account_name='${ACCOUNT}'"`);
}
/** One that is not synced belongs to an account of another kind, as a local one has nothing to sync. */
async function addCalendar(name: string, owner: string, { isOn = true, isSynced = true } = {}) {
  const type = isSynced ? "LOCAL" : "com.example";
  await phone.shell(
    `content insert --uri ${OWNED.replace("LOCAL", type)} --bind account_name:s:${ACCOUNT} --bind account_type:s:${type} --bind name:s:${name} --bind calendar_displayName:s:${name} --bind calendar_access_level:i:700 --bind ownerAccount:s:${owner} --bind visible:i:${Number(isOn)} --bind sync_events:i:${Number(isSynced)} --bind calendar_timezone:s:UTC`,
  );
  const found = await phone.shell(
    `content query --uri ${PROVIDER}/calendars --projection _id --where "account_name='${ACCOUNT}' AND name='${name}'"`,
  );
  return found.match(/_id=(\d+)/u)![1]!;
}
/** The events with this title as Android has them, each as calendar, start and place. */
async function inCalendar(title: string) {
  const rows = await phone.shell(
    `content query --uri ${PROVIDER}/events --projection calendar_id:dtstart:eventLocation --where "title='${title}' AND deleted=0"`,
  );
  return [...rows.matchAll(/calendar_id=(\d+), dtstart=(\d+), eventLocation=(.*)/gu)].map(
    ([, id, start, place]) => ({ id, start: Number(start), place }),
  );
}
const mayWrite = async () =>
  /WRITE_CALENDAR: granted=true/u.test(await phone.shell(`dumpsys package ${APP}`));
/** What an event said before comes marked as text that others can have written. */
const plain = (result: Data): Data => result.data ?? result;
const remove = async (input: Parameters<PhoneAppointments["remove"]>[0]) =>
  plain(await phoneAppointments.remove(input));
/** A new one goes into the calendar "home" unless another is named. */
async function save(what: string, input: Parameters<PhoneAppointments["save"]>[0]) {
  const start = performance.now();
  const where = input.event ? {} : { calendar: "home" };
  const result = plain(await phoneAppointments.save({ ...where, ...input }));
  took[what] = `${Math.round(performance.now() - start)} ms`;
  console.log(`${what}: ${took[what]}`);
  return result;
}
/** The weeks of the choir, counted from the first. */
const week = (n: number) => 1 + n * 7;
const dates = (title: string, ...on: [number, number][]) =>
  on.map(([inDays, hours]) => `${title} ${inDays * 24 + hours}`);
/** In hours from today: four weeks of a series from that day on, without the second. */
const leftOf = (first: number, hours: number) => [0, 14, 21].map((n) => (first + n) * 24 + hours);
const every = (from: number, count: number, hours: number) =>
  Array.from({ length: count }, (_, n) => (from + n * 7) * 24 + hours);
const same = (one: string, other: string) => Date.parse(one) === Date.parse(other);
/** The event of this day, as she would look for it. */
async function find(inDays: number, title: string): Promise<Data> {
  const reading = await read(`looking for ${title}`, { from: day(inDays) });
  const found = (reading.events as Data[]).find((one) => one.title === title);
  if (!found) throw new Error(`${title} is not there: ${JSON.stringify(reading)}`);
  return found;
}
/** The owner's choice in the app, which has its own check on a screen. */
async function share(isOn: boolean) {
  await phone.shell(`pm grant ${APP} android.permission.READ_CALENDAR; am force-stop ${APP}`);
  const choice = `<map><boolean name=\\"enabled\\" value=\\"${isOn}\\"/></map>`;
  await phone.shell(
    `run-as ${APP} sh -c 'mkdir -p shared_prefs; echo "${choice}" > shared_prefs/call-calendar.xml'`,
  );
}

let calendar = "";
try {
  await phone.online(true);
  await phone.shell("cmd alarm set-timezone UTC");
  const { payload } = ledger.createAndroidEnrollmentTicket({
    origin: `https://127.0.0.1:${service.port}/`,
    displayName: "Test phone",
  });
  await phone.pair(apk, payload);
  // The app asks for the location when it opens, which would cover what this looks at.
  for (const kind of ["COARSE", "FINE"])
    await phone.shell(`pm grant ${APP} android.permission.ACCESS_${kind}_LOCATION`);
  new AndroidHandoffs(ledger.database).register(ledger.androidDevices()[0]!.deviceId, "stand-in");
  await forget();
  // The one of the account itself is the main one.
  calendar = await addCalendar("home", ACCOUNT);
  const club = await addCalendar("club", "club");
  const shifts = await addCalendar("shifts", "shifts", { isOn: false });
  await addCalendar("school", "school", { isSynced: false });
  await add("Night shift", 15, anHour(15), shifts);
  await add("Boiler service", 15, anHour(15));
  await add("Garden fair", 16, `--bind allDay:i:1 --bind dtend:l:${today + 18 * DAY_MS}`);
  await add("Choir", 1, "--bind duration:s:P3600S --bind rrule:s:FREQ=WEEKLY");
  await add("Shelf fitting", -30, anHour(-30));

  await share(true);
  await phone.open();
  await until(() => phoneReadings.bind().tools.length > 0);
  const near = await read("without days, app open", {});
  check("Only the days around today", titles(near) === "Choir", near);
  check("Nothing was asked of the phone", !pushes.length, pushes);

  const open = await read("in 15 days, app open", { from: day(15) });
  check("The appointment", titles(open) === "Boiler service,Choir", open);
  // One is on with events, one on and empty, one off, and one not synced.
  const listed = (reading: Data) =>
    ["home", "club", "shifts", "school"].map((name) =>
      (reading.calendars as Data[]).find((one) => one.name === name),
    );
  const states = [
    { name: "home", isOn: true, isSynced: true, canWrite: true },
    { name: "club", isOn: true, isSynced: true, canWrite: true },
    { name: "shifts", isOn: false, isSynced: true, canWrite: true },
    { name: "school", isOn: true, isSynced: false, canWrite: true },
  ];
  for (const reading of [near, open])
    check("Every calendar and its state", Bun.deepEquals(listed(reading), states), reading);
  console.log("calendars:", JSON.stringify([open.calendars, open.aboutCalendars]));
  await phone.shell(`input keyevent KEYCODE_HOME; am kill ${APP}`);
  const closed = await read("in 17 days, app closed", { from: day(17), to: day(17) });
  check("An event of two days on its second", titles(closed) === "Garden fair", closed);
  const free = await read("a day with nothing on it", { from: day(19) });
  check("It is empty, and known to be", titles(free) === "" && !free.unknown, free);
  const past = await read("last month", { from: day(-31), to: day(-29) });
  check("The past too", titles(past) === "Shelf fitting", past);

  await phone.sleep();
  const asleep = await read("in 200 days and a week, asleep in Doze", {
    from: day(200),
    to: day(206),
  });
  check("The weekly event", titles(asleep) === "Choir", asleep);
  await phone.wakeUp();

  const [first, second] = await Promise.all([
    read("two at once: in 15 days", { from: day(15) }),
    read("two at once: in 16 days", { from: day(16) }),
  ]);
  check("Its own day", titles(first) === "Boiler service,Choir", first);
  check("And its own", titles(second) === "Garden fair", second);

  const year = await read("a whole year", { from: day(0), to: day(364) });
  const weekly = (year.events as Data[]).filter(({ title }) => title === "Choir").length;
  check("Every week of it", weekly === 52 && !year.leftOutFrom, year);
  check("Each of them urgent", new Set(pushes).size === 1 && pushes[0]!.includes("urgent"), pushes);

  await wakes;
  // The owner shared the calendar before appointments could be saved, so only reading is allowed.
  await phone.shell(`pm revoke ${APP} android.permission.WRITE_CALENDAR`);
  const at = (inDays: number, hour: number) =>
    new Date(today + inDays * DAY_MS + hour * 3_600_000).toISOString();
  const place = "12 Example Street";
  const eyes = { title: "Eye test", start: at(20, 16), end: at(20, 17), location: place };
  const choice = phoneAppointments.calendars();
  check("Those to choose from", !/shifts|school/u.test(choice.join()), choice);
  const unnamed: Data = await phoneAppointments.save(eyes);
  check("She has to choose", Bun.deepEquals(unnamed.calendars, choice), unnamed);
  // With a list that is missing here, the phone is asked, and it chooses none of them either.
  ledger.database.run("UPDATE phone_readings SET reading = json_remove(reading, '$.calendars')");
  await phone.shell(`pm grant ${APP} android.permission.WRITE_CALENDAR`);
  const unlisted = await save("no calendar, and no list", { ...eyes, calendar: undefined });
  check("The phone does not choose", unlisted.calendars?.length > 1, unlisted);
  check("Nothing is there", !(await inCalendar(eyes.title)).length, unlisted);
  await phone.shell(`pm revoke ${APP} android.permission.WRITE_CALENDAR`);
  const inHome = choice.find((name) => name === `home (${ACCOUNT})`);
  const early = await save("save, not allowed yet", { ...eyes, calendar: inHome });
  check("It waits", early.isKept && early.reason.includes("open Overseer"), early);
  check("Nothing is there", !(await inCalendar(eyes.title)).length, early);
  await phone.open();
  await until(() => told.length > 0);
  check("Opening the app is enough", await mayWrite(), told);
  const onTop = async () =>
    (await phone.shell("dumpsys activity activities")).match(/topResumedActivity=.*/u)?.[0];
  await until(async () => (await onTop())?.includes(`${APP}/`), "the app without a dialog");
  check("The owner hears that it is there", told.pop()?.includes('in your calendar "home"'), told);
  const start = Date.parse(eyes.start);
  const savedOnce = await inCalendar(eyes.title);
  check("Once, as asked", Bun.deepEquals(savedOnce, [{ id: calendar, start, place }]), savedOnce);

  await phone.shell(`input keyevent KEYCODE_HOME; am kill ${APP}`);
  const again = await save("the same again, app closed", { ...eyes, calendar: inHome });
  check("It is the same entry", again.saved && (await inCalendar(eyes.title)).length === 1, again);
  const { event } = again.now;
  const shown = await read("the day of it", { from: day(20) });
  check("She finds what she saved", (shown.events as Data[])[0]?.event === event, shown);
  check("With where it is", (shown.events as Data[])[0]?.location === place, shown);
  check("And that she added it", (shown.events as Data[])[0]?.madeByYou === true, shown);
  check("The owner's own say nothing of that", !JSON.stringify(open).includes("madeByYou"), open);

  const lenses = { title: "New lenses", start: at(1, 9), end: at(1, 10) };
  const soon = await save("one for tomorrow", lenses);
  const tomorrow = async () => {
    const dated = await read("tomorrow", { from: day(1) });
    const copy = await read("any day", {});
    const eventOf = ({ events }: Data) =>
      (events as Data[]).find(({ title }) => title === lenses.title)?.event;
    return { event: eventOf(dated), isInCopy: titles(copy)?.includes(lenses.title) };
  };
  const after = await tomorrow();
  check("It is there at once", after.event === soon.now.event && after.isInCopy, after);
  await remove({ event: soon.now.event });
  const without = await tomorrow();
  check("And gone at once", !without.event && !without.isInCopy, without);

  await phone.sleep();
  const later = { start: at(21, 9), event };
  const moved = await save("move it, asleep in Doze", later);
  const movedTo = await inCalendar(eyes.title);
  check(
    "It moved and kept its place",
    Bun.deepEquals(movedTo, [{ id: calendar, start: Date.parse(later.start), place }]),
    [moved, movedTo],
  );
  await phone.wakeUp();

  const other = await save("into the calendar that was named", {
    event: moved.now.event,
    calendar: "Club",
  });
  const inClub = await inCalendar(eyes.title);
  check(
    "Only there, with its place",
    other.now?.calendar === "club" &&
      Bun.deepEquals(inClub, [{ id: club, start: Date.parse(later.start), place }]),
    [other, inClub],
  );
  const setAccess = (level: number) =>
    phone.shell(
      `content update --uri ${OWNED} --bind calendar_access_level:i:${level} --where "_id=${calendar}"`,
    );
  await setAccess(200);
  const instead = await save("the one she named is read-only", { ...eyes, title: "Frame repair" });
  check("She hears which ones can be used", instead.calendars?.includes("club"), instead);
  const boilerNow = (await find(15, "Boiler service")).event;
  const fixed = await save("one in a read-only calendar", { event: boilerNow, start: at(15, 12) });
  check("She hears why not", fixed.reason?.includes('"home" is read-only'), fixed);
  await setAccess(700);

  const gone = await remove({ event: other.now.event });
  check("It is out again", gone.removed && !(await inCalendar(eyes.title)).length, gone);
  const missing = await save("change what is not there", later);
  check("She hears that", missing.reason?.includes("not there any more"), missing);
  check("Their own are as they were", (await inCalendar("Boiler service")).length === 1, missing);

  // Somebody rang about an appointment that the owner made. Only the models that read the call are
  // stood in for.
  await add("Dentist", 22, anHour(22));
  let heard: AppointmentChange = { change: "none" };
  const calls = new OutboundErrandOrchestrator({
    getPhoneLineSettings: () => ledger.phoneLineSettings(),
    schedulerIntervalMs: 0,
    researchSources: {},
    ownerCalendar: () => ownerCalendar(phoneReadings, phoneAppointments),
    readAppointmentChange: async () => heard,
    readEarlierEntry: async ({ entries }) => {
      const old = entries.flatMap(({ title, entry }) => (title === "Dentist" ? entry : []));
      return { old, isClear: old.length === 1, new: [] };
    },
  });
  const rang = (change: AppointmentChange) => {
    heard = change;
    return calls.entryAfterIncomingCall({
      phoneSessionId: crypto.randomUUID(),
      startedAt: new Date().toISOString(),
      turns: [{ speaker: "caller", text: "It is about the appointment." }],
      saved: [],
    });
  };
  const dentist = async () => (await inCalendar("Dentist")).map(({ start: on }) => on);
  const earlier = "the dentist";
  const toLater = { start: at(23, 12), end: at(23, 13) };
  const calledOn = await rang({ change: "moved", earlier, title: "Dentist", ...toLater });
  check("The entry moved with the call", calledOn?.now?.state === "saved", calledOn);
  check("On the phone too", (await dentist()).join() === `${Date.parse(at(23, 12))}`, calledOn);
  const calledOff = await rang({ change: "cancelled", earlier });
  check("It is out after a call", calledOff?.old?.state === "gone", calledOff);
  check("On the phone too", !(await dentist()).length, calledOff);
  const noneFits = await rang({ change: "cancelled", earlier });
  check("Nothing fits any more", noneFits?.old?.state === "missing", noneFits);
  calls.close();
  console.log("after calls:", JSON.stringify([calledOn, calledOff, noneFits]));

  // What the owner made themselves.
  const boiler = await find(15, "Boiler service");
  const hour = await save("theirs, two hours later", { event: boiler.event, start: at(15, 12) });
  check(
    "It moved and is as long as before",
    same(hour.now.start, at(15, 12)) && same(hour.now.end, at(15, 13)),
    hour,
  );
  check("With what was there before", same(hour.was.start, at(15, 10)), hour);
  const told15 = await save("theirs, with a place, notes and reminders", {
    event: hour.now.event,
    title: "Boiler check",
    location: place,
    notes: "The key is with Ana",
    reminders: [60, 1440],
  });
  const known = await find(15, "Boiler check");
  check(
    "All of it is there",
    known.location === place &&
      known.notes === "The key is with Ana" &&
      Bun.deepEquals(told15.now.reminders.toSorted(), [1440, 60]) &&
      same(known.start, at(15, 12)),
    [told15, known],
  );
  const toClub = await save("theirs, into another calendar", {
    event: known.event,
    calendar: "club",
  });
  check(
    "It took all along",
    toClub.now.calendar === "club" &&
      toClub.now.notes === "The key is with Ana" &&
      toClub.now.reminders.length === 2 &&
      (await inCalendar("Boiler check")).length === 1,
    toClub,
  );
  const whole = await save("theirs, now all day", { event: toClub.now.event, start: day(15) });
  check("One whole day", whole.now.start === day(15) && whole.now.end === day(15), whole);
  const back = await save("and at a time again", {
    event: whole.now.event,
    start: at(15, 9),
    end: at(15, 11),
  });
  check("At that time", same(back.now.start, at(15, 9)) && same(back.now.end, at(15, 11)), back);
  const out = await remove({ event: back.now.event });
  check("It is out", out.removed && out.was.title === "Boiler check", out);
  check("And stays out", !(await inCalendar("Boiler check")).length, out);

  const fair = await find(16, "Garden fair");
  const longer = await save("an all-day event of theirs", {
    event: fair.event,
    start: day(17),
    end: day(19),
  });
  check("Its days", longer.now.start === day(17) && longer.now.end === day(19), longer);
  const days17 = await read("a week with it", { from: day(15), to: day(20) });
  const seen = (days17.events as Data[]).find(({ title }) => title === "Garden fair");
  check("As a reading has it", seen?.start === day(17) && seen.endExclusive === day(20), days17);
  const trip = await save("a new one over several days", {
    title: "Trip",
    start: day(24),
    end: day(26),
    reminders: [720],
  });
  check("It is there", trip.now.end === day(26) && trip.now.reminders[0] === 720, trip);
  await remove({ event: longer.now.event });
  check("The fair is gone", !(await inCalendar("Garden fair")).length, longer);

  // As in an account that syncs, where a server gave the series an ID. The course below has none.
  const syncs = (title: string) =>
    phone.shell(
      `content update --uri ${PROVIDER}/events?caller_is_syncadapter=true\\&account_name=${ACCOUNT}\\&account_type=LOCAL --bind _sync_id:s:${title} --where "title='${title}'"`,
    );
  await syncs("Choir");
  // Their choir, each week from tomorrow at ten.
  const choir = async (weeks = 9) => {
    const { events } = await read("the choir", { from: day(1), to: day(week(weeks)) });
    return (events as Data[])
      .filter(({ title }) => /choir/iu.test(title))
      .map(({ title, start: from }) => `${title} ${new Date(from).toISOString().slice(0, 13)}`);
  };
  const onAt = (inDays: number, hours: number, title = "Choir") =>
    `${title} ${at(inDays, hours).slice(0, 13)}`;
  const third = await find(week(2), "Choir");
  check("She sees how it repeats", third.repeats === "FREQ=WEEKLY", third);
  const open2 = await save("a day of a series, without saying which", {
    event: third.event,
    start: at(week(2), 12),
  });
  check("She has to know which", open2.reason?.includes("This event repeats"), open2);
  const oneDay = await save("one day of it", {
    event: third.event,
    which: "this",
    start: at(week(2) + 1, 12),
    reminders: [30],
  });
  check("Only that one", same(oneDay.now.start, at(week(2) + 1, 12)), oneDay);
  const skipped = await remove({
    event: (await find(week(3), "Choir")).event,
    which: "this",
  });
  check("One is out", skipped.removed, skipped);
  const weeks = await choir(6);
  const expected = [
    onAt(week(0), 10),
    onAt(week(1), 10),
    onAt(week(2) + 1, 12),
    ...[4, 5, 6].map((n) => onAt(week(n), 10)),
  ];
  check("The others are as they were", Bun.deepEquals(weeks, expected), [weeks, expected]);
  const again2 = await save("the changed day once more, by its first ID", {
    event: third.event,
    which: "this",
    start: at(week(2), 13),
  });
  check("It is the same day", same(again2.now.start, at(week(2), 13)), again2);
  // Two of the later ones are different already: one is out, and one is at noon.
  await remove({ event: (await find(week(7), "Choir")).event, which: "this" });
  await save("another day of it", {
    event: (await find(week(8), "Choir")).event,
    which: "this",
    start: at(week(8), 12),
  });
  const later5 = await save("from the sixth week on", {
    event: (await find(week(5), "Choir")).event,
    which: "later",
    start: at(week(5) + 1, 18),
    title: "Big choir",
  });
  check("A series of its own", same(later5.now.start, at(week(5) + 1, 18)), later5);
  const split = await choir(10);
  const afterSplit = [
    onAt(week(0), 10),
    onAt(week(1), 10),
    onAt(week(2), 13),
    onAt(week(4), 10),
    ...[5, 6].map((n) => onAt(week(n) + 1, 18, "Big choir")),
    onAt(week(8), 12, "Big choir"),
    onAt(week(9) + 1, 18, "Big choir"),
  ];
  check("Each part has its own", Bun.deepEquals(split, afterSplit), [split, afterSplit]);
  const all = await save("all of the later ones", {
    event: (await find(week(6) + 1, "Big choir")).event,
    which: "all",
    start: at(week(6) + 1, 19),
  });
  check("It is the day that was meant", same(all.now.start, at(week(6) + 1, 19)), all);
  await remove({
    event: (await find(week(9) + 1, "Big choir")).event,
    which: "later",
  });
  const ends = await choir(11);
  const afterEnd = [
    onAt(week(0), 10),
    onAt(week(1), 10),
    onAt(week(2), 13),
    onAt(week(4), 10),
    ...[5, 6].map((n) => onAt(week(n) + 1, 19, "Big choir")),
    onAt(week(8), 12, "Big choir"),
  ];
  check("It ends there", Bun.deepEquals(ends, afterEnd), [ends, afterEnd]);
  await remove({ event: (await find(week(1), "Choir")).event, which: "all" });
  const rest = await choir(11);
  check("The first series is gone whole", Bun.deepEquals(rest, afterEnd.slice(4)), rest);

  // One that ends on a date, with a day that is out. Its server gave it an ID as well.
  const swims = async () => {
    const { events } = await read("swimming", { from: day(43), to: day(80) });
    return (events as Data[])
      .filter(({ title }) => title === "Swimming")
      .map(({ start: from }) => (Date.parse(from) - today) / 3_600_000);
  };
  const swim = await save("one that ends on a date", {
    title: "Swimming",
    start: at(45, 18),
    repeat: `FREQ=WEEKLY;UNTIL=${at(66, 18).replace(/[-:]|\.000/gu, "")}`,
  });
  check("Four times", Bun.deepEquals(await swims(), every(45, 4, 18)), [swim, await swims()]);
  await syncs("Swimming");
  await remove({ event: (await find(52, "Swimming")).event, which: "this" });
  const swimAll = async (inDays: number, to: number, hours: number) =>
    save("all of it, on another day", {
      event: (await find(inDays, "Swimming")).event,
      which: "all",
      start: at(to, hours),
    });
  await swimAll(45, 46, 20);
  check("As many as before", Bun.deepEquals(await swims(), leftOf(46, 20)), await swims());
  await swimAll(60, 59, 9);
  check("And once more", Bun.deepEquals(await swims(), leftOf(45, 9)), await swims());

  /** Four weeks of a series that a server knows, where the second is changed by itself. */
  const seriesOf = async (title: string, hours: number, changed: Data) => {
    await save(`${title}, each week`, {
      title,
      start: at(90, hours),
      repeat: "FREQ=WEEKLY;COUNT=4",
      reminders: [10],
    });
    await syncs(title);
    const found = await find(97, title);
    return save("its second day by itself", { event: found.event, which: "this", ...changed });
  };
  const datesOf = async (title: RegExp) => {
    const { events } = await read("a series", { from: day(88), to: day(125) });
    return (events as Data[])
      .filter((one) => title.test(one.title))
      .map((one) => `${one.title} ${(Date.parse(one.start) - today) / 3_600_000}`);
  };

  // From a day on that was different already.
  const noon = await seriesOf("Band", 10, {
    start: at(97, 12),
    notes: "Bring the amp",
    reminders: [60],
  });
  const big = await save("from the changed day on", {
    event: noon.now.event,
    which: "later",
    title: "Big band",
  });
  const bands = await datesOf(/band/iu);
  const theirs = [...dates("Band", [90, 10]), ...dates("Big band", [97, 12], [104, 10], [111, 10])];
  check("It is still at noon", Bun.deepEquals(bands, theirs), [bands, theirs]);
  const amp = await find(97, "Big band");
  check(
    "With its notes and its reminder, and she hears of that day",
    amp.notes === "Bring the amp" &&
      Bun.deepEquals(big.now.reminders, [60]) &&
      same(big.now.start, at(97, 12)) &&
      same(big.was.start, at(97, 12)) &&
      !big.now.repeats,
    [amp, big],
  );
  // That day is an event of its own now, and the answer leads to the others.
  const small = await save("all the others", {
    event: big.series.event,
    which: "all",
    title: "Small band",
    reminders: [30],
  });
  const three = await datesOf(/band/iu);
  const both = [
    ...dates("Band", [90, 10]),
    ...dates("Big band", [97, 12]),
    ...dates("Small band", [104, 10], [111, 10]),
  ];
  check(
    "Both of them, and not that day",
    Bun.deepEquals(three, both) && Bun.deepEquals(small.now.reminders, [30]) && small.now.repeats,
    [three, small],
  );

  // All of it into another calendar, said of its third day, which is then the one to go.
  await save("Chess, each week", {
    title: "Chess",
    start: at(90, 20),
    repeat: "FREQ=WEEKLY;COUNT=4",
  });
  const chess = await save("all of it into another calendar", {
    event: (await find(104, "Chess")).event,
    which: "all",
    calendar: "Club",
  });
  check("She hears of the third", same(chess.now.start, at(104, 20)), chess);
  await remove({ event: chess.now.event, which: "this" });
  const games = await datesOf(/chess/iu);
  const kept = dates("Chess", [90, 20], [97, 20], [111, 20]);
  check("Only the third is gone", Bun.deepEquals(games, kept), [games, kept]);

  // The whole series on another weekday, while one was put on a day of its own.
  await seriesOf("Yoga", 8, { start: at(99, 8) });
  await save("all of it, with another name", {
    event: (await find(90, "Yoga")).event,
    which: "all",
    title: "Pilates",
  });
  const renamed = dates("Pilates", [90, 8], [99, 8], [104, 8], [111, 8]);
  check("The changed one too", Bun.deepEquals(await datesOf(/yoga|pilates/iu), renamed), renamed);
  await save("all of it, a day later", {
    event: (await find(90, "Pilates")).event,
    which: "all",
    start: at(91, 8),
  });
  const once = await datesOf(/pilates/iu);
  const pilates = dates("Pilates", [91, 8], [99, 8], [105, 8], [112, 8]);
  check("One in each week", Bun.deepEquals(once, pilates), [once, pilates]);

  // Another hour for all of it, said of the one that is on another day.
  const judo = await seriesOf("Judo", 14, { start: at(99, 14) });
  await save("all of it, by its changed day", {
    event: judo.now.event,
    which: "all",
    start: at(99, 16),
  });
  const judos = await datesOf(/judo/iu);
  const hours16 = dates("Judo", [90, 16], [99, 16], [104, 16], [111, 16]);
  check("Each stays on its day", Bun.deepEquals(judos, hours16), [judos, hours16]);

  // One that she adds, each week on that weekday, ten times.
  const weekday = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
  const on = (inDays: number) => weekday[new Date(today + inDays * DAY_MS).getUTCDay()]!;
  const course = await save("a new one that repeats", {
    title: "Course",
    start: at(40, 17),
    end: at(40, 18),
    repeat: `FREQ=WEEKLY;BYDAY=${on(40)};COUNT=10`,
    reminders: [15],
  });
  const lessons = async () => {
    const { events } = await read("the course", { from: day(38), to: day(120) });
    return (events as Data[])
      .filter(({ title }) => title === "Course")
      .map(({ start: from }) => (Date.parse(from) - today) / 3_600_000);
  };
  check("Ten times", Bun.deepEquals(await lessons(), every(40, 10, 17)), course);
  const movedOn = await save("another weekday from the fourth on", {
    event: (await find(61, "Course")).event,
    which: "later",
    start: at(62, 17),
  });
  const parts = [...every(40, 3, 17), ...every(62, 7, 17)];
  check("Still ten", Bun.deepEquals(await lessons(), parts), [movedOn, await lessons(), parts]);
  check(
    "With its reminder and its new weekday",
    movedOn.now.reminders[0] === 15 && movedOn.now.repeats.includes(`BYDAY=${on(62)}`),
    movedOn,
  );
  const single = await save("one day of it, before any sync", {
    event: (await find(69, "Course")).event,
    which: "this",
    start: at(70, 9),
  });
  await remove({ event: (await find(76, "Course")).event, which: "this" });
  const left = [...every(40, 3, 17), 62 * 24 + 17, 70 * 24 + 9, ...every(83, 4, 17)];
  check("The others stay", Bun.deepEquals(await lessons(), left), [single, await lessons(), left]);
  const holiday = await save("all-day and repeating", {
    title: "Market",
    start: day(30),
    repeat: "FREQ=WEEKLY;COUNT=3",
  });
  await remove({ event: (await find(37, "Market")).event, which: "this" });
  const markets = await read("the market", { from: day(28), to: day(60) });
  const marketDays = (markets.events as Data[])
    .filter(({ title }) => title === "Market")
    .map(({ start: from }) => from);
  check("Without that day", Bun.deepEquals(marketDays, [day(30), day(44)]), [holiday, marketDays]);

  await wakes;
  await phone.online(false);
  patience = 5_000;
  const waiting = await save("save, offline", { ...eyes, title: "Lens fitting" });
  check("It is kept", waiting.isKept, waiting);
  const changed = {
    start: at(22, 9),
    end: at(22, 10),
    event: waiting.event,
  };
  check("So is a change to it", (await save("move it, offline", changed)).isKept, waiting);
  const offline = await read("offline", { from: day(15) });
  check("Unknown, not free", offline.aboutReadings?.includes("not free"), offline);
  check(
    "And what is still to be written",
    offline.notWrittenYet?.length === 1 && offline.notWrittenYet[0].title === "Lens fitting",
    offline,
  );
  await phone.online(true);
  await wakes.catch(() => {});
  // Firebase brings the push once the phone is back.
  await phone.wake();
  await until(() => told.length > 0);
  const fitted = await inCalendar("Lens fitting");
  check(
    "Then it is saved once, as changed",
    Bun.deepEquals(fitted, [{ id: calendar, start: Date.parse(changed.start), place }]),
    [told, fitted],
  );

  patience = 60_000;
  await share(false);
  const off = await read("no longer shared", { from: day(15) });
  check(
    "Nothing is told",
    off.kind === "unavailable" && !JSON.stringify(off).includes("Boiler"),
    off,
  );
  check("And the reading is gone", !phoneReadings.bind().tools.length, off);
  console.log(JSON.stringify(took, null, 2));
} finally {
  await phone.wakeUp().catch(() => {});
  await phone.online(true).catch(() => {});
  await forget().catch(() => {});
  await service.close();
  ledger.close();
  await rm(folder, { recursive: true, force: true });
}
