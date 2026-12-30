/**
 * Asks an emulator for the invented events of chosen days, through the app and the daemon's own
 * service: a day in two weeks, a weekly event months ahead, a whole year, a day that is past, and
 * two questions at once. Then it has the phone save, move and remove appointments. The app is open,
 * closed and asleep, the phone is offline, Android has allowed only reading, and the owner stops
 * sharing. No time decides whether it passes.
 *
 *   bun scripts/android-calendar-acceptance.ts emulator-5580 <debug.apk>
 *
 * It clears the debug app and adds a calendar to the emulator, so it accepts nothing else.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AndroidHandoffs } from "../apps/control/src/android-handoffs.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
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
  const result = await phoneReadings.bind().invoke(phoneTools.calendar.name, args, call);
  took[what] = `${Math.round(performance.now() - start)} ms`;
  console.log(`${what}: ${took[what]}`);
  const data = result as Data;
  return data.data?.readings[0] ?? data;
}
const titles = ({ events }: Data) =>
  (events as Data[] | undefined)?.map(({ title }) => title).join();
function check(what: string, holds: unknown, got: unknown) {
  if (!holds) throw new Error(`${what}: ${JSON.stringify(got)?.slice(0, 1_500)}`);
}

const today = Date.parse(new Date().toISOString().slice(0, 10));
const day = (from: number) => new Date(today + from * DAY_MS).toISOString().slice(0, 10);
async function add(title: string, inDays: number, more: string) {
  const start = today + inDays * DAY_MS;
  await phone.shell(
    `content insert --uri ${PROVIDER}/events --bind calendar_id:i:${calendar} --bind title:s:'${title}' --bind dtstart:l:${start + (more.includes("allDay") ? 0 : 10 * 3_600_000)} --bind eventTimezone:s:UTC ${more}`,
  );
}
const anHour = (inDays: number) => `--bind dtend:l:${today + inDays * DAY_MS + 11 * 3_600_000}`;
const forget = () =>
  phone.shell(`content delete --uri ${OWNED} --where "account_name='${ACCOUNT}'"`);
async function addCalendar(name: string, owner: string) {
  await phone.shell(
    `content insert --uri ${OWNED} --bind account_name:s:${ACCOUNT} --bind account_type:s:LOCAL --bind name:s:${name} --bind calendar_displayName:s:${name} --bind calendar_access_level:i:700 --bind ownerAccount:s:${owner} --bind visible:i:1 --bind sync_events:i:1 --bind calendar_timezone:s:UTC`,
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
async function save(what: string, input: Parameters<PhoneAppointments["save"]>[0]) {
  const start = performance.now();
  const result: Data = await phoneAppointments.save(input);
  took[what] = `${Math.round(performance.now() - start)} ms`;
  console.log(`${what}: ${took[what]}`);
  return result;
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
  const early = await save("save, not allowed yet", eyes);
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
  const again = await save("the same again, app closed", eyes);
  check("It is the same entry", again.saved && (await inCalendar(eyes.title)).length === 1, again);
  const { entry } = again;
  const shown = await read("the day of it", { from: day(20) });
  check("She finds what she saved", (shown.events as Data[])[0]?.entry === entry, shown);
  check("And nothing else is hers", !(open.events as Data[]).some((one) => one.entry), open);

  const lenses = { title: "New lenses", start: at(1, 9), end: at(1, 10) };
  const soon = await save("one for tomorrow", lenses);
  const tomorrow = async () => {
    const dated = await read("tomorrow", { from: day(1) });
    const copy = await read("any day", {});
    const entryOf = ({ events }: Data) =>
      (events as Data[]).find(({ title }) => title === lenses.title)?.entry;
    return { entry: entryOf(dated), isInCopy: titles(copy)?.includes(lenses.title) };
  };
  const after = await tomorrow();
  check("It is there at once", after.entry === soon.entry && after.isInCopy, after);
  await phoneAppointments.remove({ entry: soon.entry });
  const without = await tomorrow();
  check("And gone at once", !without.entry && !without.isInCopy, without);

  await phone.sleep();
  const later = { title: eyes.title, start: at(21, 9), end: at(21, 10), entry };
  const moved = await save("move it, asleep in Doze", later);
  const movedTo = await inCalendar(eyes.title);
  check(
    "It moved and kept its place",
    Bun.deepEquals(movedTo, [{ id: calendar, start: Date.parse(later.start), place }]),
    [moved, movedTo],
  );
  await phone.wakeUp();

  const other = await save("into the calendar that was named", { ...later, calendar: "Club" });
  const inClub = await inCalendar(eyes.title);
  check(
    "Only there, with its place",
    other.calendar === "club" &&
      Bun.deepEquals(inClub, [{ id: club, start: Date.parse(later.start), place }]),
    [other, inClub],
  );
  const setAccess = (level: number) =>
    phone.shell(
      `content update --uri ${OWNED} --bind calendar_access_level:i:${level} --where "_id=${calendar}"`,
    );
  await setAccess(200);
  const refused = await save("the main one is read-only", { ...eyes, title: "Lens fitting" });
  check("She can name the other one", Bun.deepEquals(refused.calendars, ["club"]), refused);
  check("Nothing was saved", !(await inCalendar("Lens fitting")).length, refused);
  await setAccess(700);

  const gone: Data = await phoneAppointments.remove({ entry });
  check("It is out again", gone.removed && !(await inCalendar(eyes.title)).length, gone);
  const missing = await save("change what is not there", later);
  check("She hears that", missing.reason?.includes("not in the calendar any more"), missing);
  check("Their own are as they were", (await inCalendar("Boiler service")).length === 1, missing);

  await wakes;
  await phone.online(false);
  patience = 5_000;
  const waiting = await save("save, offline", { ...eyes, title: "Lens fitting" });
  check("It is kept", waiting.isKept, waiting);
  const changed = {
    title: "Lens fitting",
    start: at(22, 9),
    end: at(22, 10),
    entry: waiting.entry,
  };
  check("So is a change to it", (await save("move it, offline", changed)).isKept, waiting);
  const offline = await read("offline", { from: day(15) });
  check("Unknown, not free", offline.reason?.includes("not free"), offline);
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
