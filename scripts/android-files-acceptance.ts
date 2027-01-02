/**
 * Finds, opens and saves invented files on an emulator, through the app and the daemon's own
 * service: the newest screenshot, a PDF by name, a scan, a photo by its place, and one that is saved
 * and found again. The app is open, closed and asleep, the phone is offline, and Android allows all,
 * some or none of it. No file that was there may change, and a save that is interrupted or asked for
 * again leaves one file. No time decides whether it passes.
 *
 *   bun scripts/android-files-acceptance.ts emulator-5580 <debug.apk> [<folder for what was seen>]
 *
 * It clears the debug app and the shared files of the emulator, so it accepts nothing else.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AndroidHandoffs } from "../apps/control/src/android-handoffs.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import {
  findPhoneFilesTool,
  openPhoneFileTool,
  PhoneFiles,
} from "../apps/control/src/phone-files.ts";
import { createControlService } from "../apps/control/src/service.ts";
import { until } from "../packages/test-support/src/index.ts";
import { filesPhone } from "./android-files-phone.ts";
import { HARBOUR, inventedFiles } from "./phone-files-fixture.ts";

const [device = "", apk, seen] = process.argv.slice(2);
const phone = filesPhone(device);
if (!apk) throw new Error("Give the APK to test");

const folder = await mkdtemp(join(tmpdir(), "overseer-files-"));
const ledger = new Ledger(join(folder, "ledger.sqlite"));
/** The last of the wakes. If one fails, so do those after it, and the script. */
let wakes = Promise.resolve();
let push = () => {
  wakes = phone.wake();
  wakes.catch(() => {});
};
let patience = 60_000;
const phoneFiles = new PhoneFiles(
  ledger.database,
  undefined,
  // A push only leaves the computer. What the phone makes of it is seen in its answer.
  async () => push(),
  () => AbortSignal.timeout(patience),
);
const service = createControlService({
  ledger,
  phoneFiles,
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
async function ask(what: string, tool: { name: string }, args: object): Promise<Data> {
  const start = performance.now();
  const result = (await phoneFiles.bind().invoke(tool.name, args, { toolCallId: what })) as Data;
  took[what] = `${Math.round(performance.now() - start)} ms`;
  console.log(`${what}: ${took[what]}`);
  return result.data ?? result;
}
const find = (what: string, args: object) => ask(what, findPhoneFilesTool, args);
const look = (what: string, file: string, more = {}) =>
  ask(what, openPhoneFileTool, { file, ...more });
const names = (data: Data) => (data.files as Data[]).map(({ name }) => name).join(", ");
function check(what: string, holds: unknown, got: unknown) {
  if (!holds) throw new Error(`${what}: ${JSON.stringify(got)?.slice(0, 1_500)}`);
}
/** Keeps a picture as she got it, for a person to look at. */
async function keep(name: string, { images }: Data) {
  if (!seen) return;
  await mkdir(seen, { recursive: true });
  await writeFile(join(seen, `${name}.jpg`), Buffer.from(images[0].data, "base64"));
}

try {
  await phone.online(true);
  const { payload } = ledger.createAndroidEnrollmentTicket({
    origin: `https://127.0.0.1:${service.port}/`,
    displayName: "Test phone",
  });
  await phone.pair(apk, payload);
  new AndroidHandoffs(ledger.database).register(ledger.androidDevices()[0]!.deviceId, "stand-in");
  const files = await inventedFiles();
  await phone.fill(files);
  await phone.allow("all", true);
  await phone.open();
  await until(() => phoneFiles.isThere());
  const before = await phone.everything();
  check("The files are on the phone", before.size === files.length, [...before.keys()]);

  const all = await find("everything, app open", {});
  check("All are found", all.matching === files.length && all.moreAfterThese === 0, all);
  check("Both are shared", all.phones[0].downloadsAndFiles === "shared", all.phones);
  const camera = await find("photos by the time they were taken", { folder: "camera" });
  check("The boat is the last one", names(camera) === "PXL_0003.jpg, PXL_0001.jpg", camera);
  const age = Date.now() - Date.parse(camera.files[0].takenAt);
  check("Its time", Math.abs(age - 95 * 60_000) < 30 * 60_000, camera.files[0]);
  const shots = await find("newest screenshot", { type: "screenshot" });
  check("The screenshot", names(shots) === "Screenshot_0002.png", shots);
  const shot = await look("look at the screenshot", shots.files[0].file);
  check("It is a picture", shot.images?.[0]?.mimeType === "image/jpeg", shot.reason);
  await keep("screenshot", shot);

  await phone.sleep();
  const tickets = await find("a PDF by name, asleep in Doze", {
    name: "Harbour ticket",
    folder: "download",
  });
  check("The ticket", names(tickets) === "ticket-harbour-museum.pdf", tickets);
  const ticket = await look("read the PDF", tickets.files[0].file);
  check("Its words", String(ticket.text).includes("Booking HM-5521"), ticket);
  await phone.wakeUp();

  const scans = await find("a scan", { name: "storage" });
  const scan = await look("look at the scan", scans.files[0].file);
  check("A page as a picture", scan.pages === 1 && scan.images?.length === 1, scan.reason);
  await keep("scan", scan);
  const photos = await find("photos by place", { type: "picture", near: { ...HARBOUR, km: 1 } });
  check("The boat", names(photos) === "PXL_0003.jpg" && photos.notLookedThroughYet === 0, photos);
  const { latitude } = photos.files[0].place;
  check("Its place", Math.abs(latitude - HARBOUR.latitude) < 0.001, photos.files[0]);
  await keep("photo", await look("look at the photo", photos.files[0].file));

  // The bytes go to the phone as they are and come back the same.
  const door = files.find(({ path }) => path.endsWith("PXL_0001.jpg"))!;
  const paper = files.find(({ path }) => path.endsWith("ticket-harbour-museum.pdf"))!;
  /** The ticket with something added, so that the phone does not have it yet. */
  const other = (name: string, added = name) => ({
    name,
    mime: "application/pdf",
    bytes: Buffer.concat([paper.bytes, Buffer.from(`%${added}\n`)]),
  });
  const given = [
    { name: "Jardín de Kate.jpg", mime: "image/jpeg", bytes: door.bytes },
    other("Plan.pdf"),
  ];
  const start = performance.now();
  const saved = (await phoneFiles.save(given, {})).files as Data[];
  took["save two files"] = `${Math.round(performance.now() - start)} ms`;
  check(
    "Both are saved",
    saved.every((file) => file.saved === true),
    saved,
  );
  check(
    "In the gallery and in Downloads",
    saved[0]!.folder.startsWith("Pictures/") && saved[1]!.folder.startsWith("Download"),
    saved,
  );
  const again = await find("what was saved", { name: "jardin kate" });
  check("Found again", again.files[0]?.file === saved[0]!.file, again);
  const back = await phoneFiles.whole(again.files[0].file);
  check("The same bytes", Buffer.from(back.content.bytes).equals(door.bytes), back.content.file);
  const second = (await phoneFiles.save([other("Plan.pdf", "Another")], {})).files as Data[];
  check(
    "Nothing is replaced",
    second[0]!.saved === true && second[0]!.file !== saved[1]!.file && !second[0]!.wasThere,
    second,
  );
  const twice = (await phoneFiles.save([{ ...given[1]!, name: "Plan from the mail.pdf" }], {}))
    .files as Data[];
  check(
    "The same is not saved twice",
    twice[0]!.wasThere && twice[0]!.file === saved[1]!.file,
    twice,
  );

  // The app can end after it saved a file and before the computer heard of it.
  const lost = Promise.withResolvers<void>();
  const { answer } = phoneFiles;
  phoneFiles.answer = () => lost.resolve();
  const interrupted = phoneFiles.save([other("Once.pdf")], {});
  await lost.promise;
  await phone.interrupt();
  phoneFiles.answer = answer;
  push();
  const once = (await interrupted).files as Data[];
  check("Saved although the app ended", once[0]!.saved === true, once);
  const copies = await find("a save that was interrupted", { name: "once" });
  check("Saved only once", names(copies) === "Once.pdf", copies);

  const after = await phone.everything();
  check("Four more", after.size === before.size + 4, [...after.keys()]);
  for (const [path, hash] of before) check(`${path} is unchanged`, after.get(path) === hash, path);

  // A connection that cuts a file short, and says so nowhere.
  const { contentFor } = phoneFiles;
  phoneFiles.contentFor = (...asked) => contentFor.apply(phoneFiles, asked)?.slice(0, 100);
  const cut = (await phoneFiles.save([other("Cut.pdf")], {})).files as Data[];
  phoneFiles.contentFor = contentFor;
  check("Half a file is not saved", cut[0]!.saved === false, cut);
  check("It left nothing", (await phone.everything()).size === after.size, cut);

  const plan = await find("a file that is about to change", { name: "Once" });
  const large = "Download/Large.bin";
  await phone.shell(
    `echo more >> /sdcard/Download/Once.pdf; dd if=/dev/zero of=/sdcard/${large} bs=1M count=33 2>/dev/null; content call --uri content://media --method scan_volume --arg external_primary`,
  );
  const changed = await look("open it by the old reference", plan.files[0].file);
  check("Another file is not opened", String(changed.reason).includes("has changed"), changed);
  const film = await find("a large file", { name: "Large" });
  const refused = await phoneFiles.whole(film.files[0].file).catch((error: Error) => error.message);
  check("Too large, and said so", String(refused).includes("too large"), refused);
  await phone.shell(`rm /sdcard/${large}`);

  await wakes;
  await phone.allow("none", true);
  await phone.wake();
  const nowhere = await find("by place without the permission for it", {
    near: { ...HARBOUR, km: 1 },
  });
  check("No picture is opened for it", nowhere.places && nowhere.files.length === 0, nowhere);

  await wakes;
  await phone.allow("all", false);
  await phone.wake();
  const onlyPhotos = await find("photos without all files access", {});
  check("The PDFs are not there", !names(onlyPhotos).includes("ticket-harbour"), onlyPhotos);
  check("The photos are", names(onlyPhotos).includes("PXL_0003.jpg"), onlyPhotos);
  check(
    "And why",
    String(onlyPhotos.phones[0].downloadsAndFiles).includes("Android has not"),
    onlyPhotos,
  );
  check(
    "With their place",
    photos.files[0].place && onlyPhotos.files.some((file: Data) => file.place),
    onlyPhotos,
  );

  await wakes;
  await phone.allow("picked", false);
  await phone.wake();
  const picked = await find("only what the owner picked", {});
  check(
    "That it is only some",
    String(picked.phones[0].photosAndVideos).includes("picked"),
    picked,
  );
  check("The others are not there", !names(picked).includes("PXL_0003.jpg"), picked);

  await wakes;
  await phone.allow("none", false);
  await phone.wake();
  const none = await find("nothing allowed", {});
  check("Unknown, not missing", none.files === "unknown", none);
  const another = { ...given[0]!, name: "Still saved.jpg", bytes: Buffer.from([...door.bytes, 0]) };
  const kept = (await phoneFiles.save([another], {})).files as Data[];
  check("Saving needs no permission", kept[0]!.saved === true && !kept[0]!.wasThere, kept);
  const known = (await phoneFiles.save([another], {})).files as Data[];
  check("Nor does knowing it again", known[0]!.wasThere, known);

  await wakes;
  await phone.allow("all", true);
  await phone.wake();
  await phone.online(false);
  await phone.adb("reverse", "--remove-all");
  // A push does not reach a phone that is offline.
  push = () => {};
  patience = 5_000;
  const offline = await find("offline", {});
  check("The reason", String(offline.reason).includes("did not answer"), offline);

  console.log(
    JSON.stringify(
      { android: await phone.shell("getprop ro.build.version.release"), took },
      null,
      2,
    ),
  );
} finally {
  await phone.wakeUp().catch(() => undefined);
  await phone.online(true).catch(() => undefined);
  await service.close();
  ledger.close();
  await rm(folder, { recursive: true, force: true });
}
