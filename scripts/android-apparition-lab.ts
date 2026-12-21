import { Database } from "bun:sqlite";
import { createOneShotEnrollmentPayloadServer } from "./android-acceptance-enrollment.ts";
import { startDisposableAndroidAcceptanceDaemon } from "./android-disposable-acceptance-daemon.ts";
import { guardLabCall, labUsage } from "./apparition-lab.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const [mode, device, apparitionLab, scenario, ...extra] = process.argv.slice(2);
if (mode !== "--live" || !device || !/^emulator-\d+$/.test(device) || !apparitionLab)
  throw new Error("Use --live emulator-<port> <lab-directory>");
if (
  extra.length ||
  (scenario !== undefined &&
    (scenario !== "--madrid" || device !== "emulator-5554" || !process.env.OVERSEER_ANDROID_DRIVER))
)
  throw new Error("Use --madrid only on emulator-5554 with its bound OVERSEER_ANDROID_DRIVER");
const root = resolve(import.meta.dir, "..");
const folder = join(root, ".overseer", "android-voice", crypto.randomUUID());
await mkdir(folder, { recursive: true, mode: 0o700 });
async function adb(...args: string[]) {
  const child = Bun.spawn(["adb", "-s", device!, ...args], { stdout: "pipe", stderr: "inherit" });
  const output = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw new Error("Lab setup failed");
  return output;
}
const run = await startDisposableAndroidAcceptanceDaemon(root, {
  emulatorLoopback: true,
  displayName: "Overseer Scene Lab",
  apparitionLab,
  spanishLab: scenario === "--madrid",
});
const port = "tcp:" + run.daemonPort;
let forwarded = false;
const stop = new AbortController();
const end = () => stop.abort();
process.once("SIGINT", end);
process.once("SIGTERM", end);
let cancelGuard: (() => void) | undefined;
try {
  await adb("reverse", "--no-rebind", port, port);
  forwarded = true;
  const ticket = createOneShotEnrollmentPayloadServer(run.enrollmentPayload);
  const exchange = "tcp:" + ticket.port;
  let reserved = false;
  try {
    await adb("reverse", "--no-rebind", exchange, exchange);
    reserved = true;
    const result = await adb(
      "shell",
      "am",
      "instrument",
      "-w",
      "-e",
      "class",
      "com.heliasar.overseer.AcceptanceEnrollmentSeedTest#exchangesOneTimeArtifactWithoutExposingCredentialToTheRunner",
      "-e",
      "overseerTokenAcceptance",
      "1",
      "-e",
      "payloadEndpoint",
      "http://127.0.0.1:" + ticket.port + "/enrollment",
      "-e",
      "emulatorLoopback",
      "1",
      "com.heliasar.overseer.dev.scenelab.test/androidx.test.runner.AndroidJUnitRunner",
    );
    if (!ticket.consumed() || !result.includes("OK (1 test)"))
      throw new Error("Lab enrollment failed");
  } finally {
    ticket.close();
    if (reserved) await adb("reverse", "--remove", exchange);
  }
  cancelGuard = guardLabCall(run.database, end);
  console.log("Lab ready", folder, run.database);
  if (scenario === "--madrid") {
    const { runMadrid } = await import("./android-apparition-madrid.ts");
    await runMadrid(
      folder,
      run.database,
      apparitionLab,
      process.env.OVERSEER_ANDROID_DRIVER!,
      stop.signal,
    );
  } else
    while (!stop.signal.aborted && !(await Bun.file(join(folder, "stop")).exists()))
      await Bun.sleep(200);
} finally {
  cancelGuard?.();
  try {
    if (forwarded) await adb("reverse", "--remove", port);
    using db = new Database(run.database, { readonly: true });
    db.exec("PRAGMA busy_timeout=2000");
    const usage = labUsage(db);
    console.log("Final usage", usage);
    const events = db
      .query(
        "SELECT session_id,created_at,event_type,json_extract(envelope_json,'$.source') AS source,json_extract(envelope_json,'$.payload.text') AS text FROM session_events ORDER BY created_at,sequence",
      )
      .all();
    await writeFile(join(folder, "report.json"), JSON.stringify({ usage, events }, null, 2), {
      mode: 0o600,
    });
  } finally {
    await run.cleanup();
  }
}
