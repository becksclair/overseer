/**
 * Asks an emulator for the invented events of chosen days, through the app and the daemon's own
 * service: a day in two weeks, a weekly event months ahead, a whole year, a day that is past, and
 * two questions at once. The app is open, closed and asleep, the phone is offline, and the owner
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
import { Ledger } from "../apps/control/src/ledger.ts";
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
const phoneReadings = new PhoneReadings(
  ledger.database,
  () => true,
  // A push only leaves the computer. What the phone makes of it is seen in its answer.
  async (_, kind, urgent) => {
    pushes.push(urgent ? `${kind}, urgent` : kind);
    wakes = phone.wake();
    wakes.catch(() => {});
  },
  Date.now,
  undefined,
  () => AbortSignal.timeout(patience),
);
const service = createControlService({
  ledger,
  phoneReadings,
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
  new AndroidHandoffs(ledger.database).register(ledger.androidDevices()[0]!.deviceId, "stand-in");
  await forget();
  await phone.shell(
    `content insert --uri ${OWNED} --bind account_name:s:${ACCOUNT} --bind account_type:s:LOCAL --bind name:s:home --bind calendar_displayName:s:home --bind calendar_access_level:i:700 --bind ownerAccount:s:${ACCOUNT} --bind visible:i:1 --bind sync_events:i:1 --bind calendar_timezone:s:UTC`,
  );
  calendar = (
    await phone.shell(
      `content query --uri ${PROVIDER}/calendars --projection _id --where "account_name='${ACCOUNT}'"`,
    )
  ).match(/_id=(\d+)/u)![1]!;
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
  await phone.online(false);
  patience = 5_000;
  const offline = await read("offline", { from: day(15) });
  check("Unknown, not free", offline.reason?.includes("not free"), offline);
  await phone.online(true);
  await wakes.catch(() => {});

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
