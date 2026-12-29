/**
 * Sends invented texts to an emulator and checks that each reaches the computer once: with the app
 * open, closed, asleep and offline, with the computer away, after a restart of the phone and after
 * an update. Also asks the phone for earlier texts and adds a contact. It says how long each step
 * took, and no time decides whether it passes.
 *
 *   bun scripts/android-texts-acceptance.ts emulator-5580 <new.apk> [<older.apk to update from>]
 *
 * It clears the debug app and restarts the emulator, so it accepts nothing else.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AndroidHandoffs } from "../apps/control/src/android-handoffs.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { PhoneContacts, phoneContactsTool } from "../apps/control/src/phone-contacts.ts";
import { PhoneTexts, phoneTextsTool } from "../apps/control/src/phone-texts.ts";
import { createControlService } from "../apps/control/src/service.ts";
import { until } from "../packages/test-support/src/index.ts";
import {
  ANDROID_DEBUG_APPLICATION_ID as APP,
  ANDROID_DEBUG_MAIN_ACTIVITY,
  seedAndroidAcceptanceEnrollment,
} from "./android-acceptance-enrollment.ts";

const [device = "", apk, older] = process.argv.slice(2);
if (!/^emulator-\d+$/u.test(device) || !apk)
  throw new Error("Give an emulator, the APK to test and optionally an older one to update from");
const SHOP = "ParcelBox";
const FRIEND = "+34600111222";

async function adb(...args: string[]) {
  const child = Bun.spawn(["adb", "-s", device, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`adb ${args.slice(0, 3).join(" ")}: ${error || out}`);
  return { text: () => out };
}
const shell = (command: string) => adb("shell", command);

const folder = await mkdtemp(join(tmpdir(), "overseer-texts-"));
const ledger = new Ledger(join(folder, "ledger.sqlite"));
let asked = 0;
const phoneTexts = new PhoneTexts(ledger.database, async () => {
  asked++;
  // What Firebase does on a real phone: it starts the app's own sync.
  await shell(`cmd jobscheduler run -f -n shared-messages ${APP} 1`);
});
const phoneContacts = new PhoneContacts(ledger.database);
const service = createControlService({
  ledger,
  phoneTexts,
  phoneContacts,
  authenticate(request) {
    const credential = request.headers.get("authorization")?.replace(/^Bearer\s+/iu, "") ?? "";
    const found = ledger.authenticateAndroidDevice(credential);
    return found ? { kind: "device", deviceId: found.deviceId } : false;
  },
  exchangeAndroidEnrollment: (request, environment) =>
    ledger.enrollAndroidDevice(request, Date.now(), environment),
});
const port = `tcp:${service.port}`;
const connect = () => adb("reverse", port, port);

type Read = {
  texts: { from?: string; to?: string; name?: string; text: string; phone: object }[];
  phones: Record<string, unknown>[];
};
async function read(args: object = {}) {
  const result = await phoneTexts.bind().invoke(phoneTextsTool.name, args, { toolCallId: "read" });
  return (result as { data: Read }).data;
}
type Contacts = { contacts: { name: string; numbers?: string[] }[] };
async function readContacts(args: object) {
  const call = { toolCallId: "read" };
  const result = await phoneContacts.bind().invoke(phoneContactsTool.name, args, call);
  return (result as { data: Contacts }).data;
}
const held = () =>
  ledger.database.query<{ text: string }, []>("SELECT text FROM phone_texts").all();

/** What the messages app has saved: the texts of the phone itself. */
async function onPhone() {
  const { text } = await shell("content query --uri content://sms --projection _id:body");
  return [...text().matchAll(/_id=(\d+), body=(.*)/gu)].map(([, id, body]) => ({
    id: Number(id),
    text: body!,
  }));
}
const isSaved = (text: string) => async () => (await onPhone()).some((row) => row.text === text);

const sorted = (rows: { text: string }[]) =>
  JSON.stringify(rows.map(({ text }) => text).toSorted());
const took: Record<string, string> = {};
async function send(text: string, from = SHOP) {
  await adb("emu", "sms", "send", from, text);
}
async function arrives(what: string, text: string, since = performance.now()) {
  await until(() => held().some((row) => row.text === text));
  took[what] = `${Math.round(performance.now() - since)} ms`;
  console.log(`${what}: ${took[what]}`);
}

async function open() {
  await shell("input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard");
  await shell(`am start -W -n ${ANDROID_DEBUG_MAIN_ACTIVITY}`);
}
async function close() {
  await shell(`input keyevent KEYCODE_HOME`);
  await until(async () => {
    const { text } = await shell(`am kill ${APP}; pidof ${APP}; echo done`);
    return text().trim() === "done";
  });
}
/** Adds a contact with these kinds of entry. */
async function save(entries: Record<string, string>) {
  const all = "--uri content://com.android.contacts";
  await shell(`content insert ${all}/raw_contacts --bind account_type:n: --bind account_name:n:`);
  const { text } = await shell(`content query ${all}/raw_contacts --projection _id`);
  const [, raw] = text().match(/_id=(\d+)\s*$/u)!;
  for (const [type, value] of Object.entries(entries))
    await shell(
      `content insert ${all}/data --bind raw_contact_id:i:${raw} --bind mimetype:s:vnd.android.cursor.item/${type} --bind data1:s:'${value}'`,
    );
}
/** The owner's choice in the app, which has its own check on a screen. */
async function allow() {
  for (const permission of ["READ_SMS", "RECEIVE_SMS", "READ_CONTACTS", "READ_PHONE_NUMBERS"])
    await shell(`pm grant ${APP} android.permission.${permission}`);
  await shell(`am force-stop ${APP}`);
  const choice = `<map><boolean name="enabled" value="true"/><boolean name="offered" value="true"/></map>`;
  for (const file of ["phone-texts", "phone-contacts"])
    await shell(
      `run-as ${APP} sh -c 'echo "${choice.replaceAll('"', '\\"')}" > shared_prefs/${file}.xml'`,
    );
}

async function enroll(file: string) {
  await adb("install", "-r", "-d", "-g", resolve(file));
  const { payload } = ledger.createAndroidEnrollmentTicket({
    origin: `https://127.0.0.1:${service.port}/`,
    displayName: "Test phone",
  });
  await connect();
  await seedAndroidAcceptanceEnrollment({
    adb,
    device,
    repositoryRoot: resolve(import.meta.dir, ".."),
    payload,
    emulatorLoopback: true,
  });
}

try {
  await shell("settings put global airplane_mode_on 0; svc wifi enable; svc data enable");
  if (older) {
    await enroll(older);
    await open();
    await adb("install", "-r", resolve(apk));
  } else await enroll(apk);
  await allow();
  await send("Before it was on", FRIEND);
  await until(isSaved("Before it was on"));
  const before = Math.max(...(await onPhone()).map(({ id }) => id));
  await open();
  await until(async () => (await read()).phones[0]?.receivedSince);
  if (held().length) throw new Error("A text from before it was on was sent");

  await send("Open: code 4071");
  await arrives("app open", "Open: code 4071");

  await close();
  await send("Closed: code 4072");
  await arrives("app closed", "Closed: code 4072");

  await close();
  await shell("dumpsys battery unplug; input keyevent KEYCODE_SLEEP; dumpsys deviceidle enable");
  await shell("dumpsys deviceidle force-idle deep");
  await send("Doze: code 4073");
  await arrives("asleep in Doze", "Doze: code 4073");
  console.log(`Doze state after it: ${(await shell("dumpsys deviceidle get deep")).text().trim()}`);
  await shell("dumpsys deviceidle unforce; dumpsys battery reset");

  await shell("svc wifi disable; svc data disable");
  await until(async () =>
    (await shell("dumpsys connectivity")).text().includes("Active default network: none"),
  );
  await close();
  for (const n of [1, 2, 3]) await send(`Offline ${n}`);
  await Bun.sleep(5_000);
  if (held().some(({ text }) => text.startsWith("Offline"))) throw new Error("It was not offline");
  const back = performance.now();
  await shell("svc wifi enable; svc data enable");
  for (const n of [1, 2, 3]) await arrives(`offline then back, text ${n}`, `Offline ${n}`, back);

  await adb("reverse", "--remove", port);
  await close();
  await send("Computer away, then a restart");
  await until(isSaved("Computer away, then a restart"));
  await adb("reboot");
  await adb("wait-for-device");
  await until(async () => (await shell("getprop sys.boot_completed")).text().trim() === "1");
  await connect();
  await arrives("after a restart, app never opened", "Computer away, then a restart");

  const burst = performance.now();
  for (let n = 1; n <= 20; n++) await send(`Burst ${n}`, FRIEND);
  await arrives("the last of 20 at once", "Burst 20", burst);
  // Android runs no job of an app that was not opened since this emulator was set up. On a phone in
  // use, the app is in this group at the least.
  await shell(`am set-standby-bucket ${APP} working_set`);
  await close();
  const added = performance.now();
  await save({ name: "Ines Prado", phone_v2: FRIEND });
  await save({ name: "Leo Brandt" });
  await until(async () => {
    // Android can keep a job that is ready for half an hour, to run it with others. This runs one
    // whose trigger has fired and no other.
    await shell(`cmd jobscheduler run -s -n shared-messages ${APP} 2 || true`);
    const [ines, leo] = await Promise.all([
      readContacts({ query: "ines" }),
      readContacts({ query: "leo" }),
    ]);
    return ines.contacts[0]?.numbers?.join() === FRIEND && leo.contacts.length === 1;
  });
  took["two new contacts, app closed"] = `${Math.round(performance.now() - added)} ms`;
  // A debug app has no Firebase, so it registers no token of its own.
  new AndroidHandoffs(ledger.database).register(ledger.androidDevices()[0]!.deviceId, "stand-in");
  const start = performance.now();
  const earlier = await read({ from: "Inés", askPhone: true });
  took["asked the phone by name"] = `${Math.round(performance.now() - start)} ms`;
  const [first] = earlier.texts;
  if (!asked || earlier.phones[0]?.answered !== true || first?.name !== "Ines Prado")
    throw new Error(`The phone did not answer by name: ${JSON.stringify(earlier.phones)}`);
  if (!earlier.texts.some(({ text }) => text === "Before it was on"))
    throw new Error("The earlier text is missing");

  const saved = (await onPhone()).filter(({ id }) => id > before);
  if (sorted(saved) !== sorted(held()))
    throw new Error(`The phone has ${saved.length} texts and ${held().length} are here`);
  console.log(JSON.stringify({ texts: saved.length, example: first, took }, null, 2));
} finally {
  await shell(
    "dumpsys battery reset; dumpsys deviceidle unforce; svc wifi enable; svc data enable",
  ).catch(() => undefined);
  await service.close();
  ledger.close();
  await rm(folder, { recursive: true, force: true });
}
