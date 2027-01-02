/**
 * Runs commands on an emulator through the tool of the daemon's own service, the app and Termux. It
 * begins without Termux and goes through each step that the owner has to do, so it sees what the
 * assistant hears at each of them. Then it runs scripts with the app open, closed, and locked and
 * asleep: one that takes long, one that prints far more than one answer holds, one that is stopped,
 * and some whose app or Termux ends, or gives up, in the middle. No time decides whether it passes.
 *
 *   bun scripts/android-commands-acceptance.ts emulator-5580 <debug.apk> <termux.apk> <termux-api.apk>
 *
 * Start the emulator with `-gpu swangle`, or it can crash when the app opens again. It clears the
 * debug app and replaces the Termux of the emulator, so it accepts nothing else.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AndroidHandoffs } from "../apps/control/src/android-handoffs.ts";
import { CallRecords } from "../apps/control/src/call-records.ts";
import { ConversationReader } from "../apps/control/src/conversation-reader.ts";
import type { DaemonToolScope } from "../apps/control/src/daemon-tool-approvals.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { PHONE_COMMAND_SETUP, runOnPhoneTool } from "../apps/control/src/phone-commands.ts";
import { PhoneFiles } from "../apps/control/src/phone-files.ts";
import { createControlService } from "../apps/control/src/service.ts";
import { until } from "../packages/test-support/src/index.ts";
import { ANDROID_DEBUG_APPLICATION_ID as APP } from "./android-acceptance-enrollment.ts";
import { filesPhone } from "./android-files-phone.ts";

const [device = "", apk, termux, termuxApi] = process.argv.slice(2);
const phone = filesPhone(device);
if (!apk || !termux || !termuxApi) throw new Error("Give the APKs of the app, Termux and its API");

const PIN = "1111";
/** What the app asks for when it first opens. */
const PROMPTS = [
  "ACCESS_COARSE_LOCATION",
  "ACCESS_FINE_LOCATION",
  "ACCESS_BACKGROUND_LOCATION",
  "POST_NOTIFICATIONS",
  "RECORD_AUDIO",
  "READ_CALENDAR",
  "READ_CONTACTS",
  "READ_SMS",
  "ACTIVITY_RECOGNITION",
];
const folder = await mkdtemp(join(tmpdir(), "overseer-commands-"));
const ledger = new Ledger(join(folder, "ledger.sqlite"));
ledger.operatorDriver = "brain";
const calls = new CallRecords(ledger.database);
const noBriefs = { writing: () => false, canWrite: false };
let wakes = 0;
let woken = Promise.resolve();
const phoneFiles = new PhoneFiles(
  ledger.database,
  undefined,
  async () => {
    wakes++;
    woken = phone.wake().catch(() => {});
  },
  () => AbortSignal.timeout(60_000),
);
/** What the phone took up. */
const asked = new Set<string>();
const { accept } = phoneFiles;
phoneFiles.accept = (...given) => {
  const open = accept.apply(phoneFiles, given);
  for (const { id } of open ?? []) asked.add(id);
  return open;
};
const committed = Promise.withResolvers<DaemonToolScope>();
const running: DaemonToolScope[] = [];
let wasHere = false;
const service = createControlService({
  ledger,
  phoneFiles,
  // The app stays offline without one.
  conversation: new ConversationReader({
    database: ledger.database,
    conversationId: () => ledger.conversation.id,
    calls: (sessionId) => calls.list(sessionId, noBriefs),
    call: (sessionId, callId) => calls.get(sessionId, callId, noBriefs),
    unsettledCalls: () => [],
    chooseLeg: () => ({
      sessionId: "phone",
      provider: "openai",
      mode: wasHere ? "resume" : "start",
    }),
  }),
  authenticate(request) {
    const credential = request.headers.get("authorization")?.replace(/^Bearer\s+/iu, "");
    if (!credential) return { kind: "admin" };
    const found = ledger.authenticateAndroidDevice(credential);
    return found ? { kind: "device", deviceId: found.deviceId } : false;
  },
  exchangeAndroidEnrollment: (request, environment) =>
    ledger.enrollAndroidDevice(request, Date.now(), environment),
  async prepareSession({ sessionId }) {
    if (sessionId === "phone") wasHere = true;
    return { commit() {}, rollback() {} };
  },
  afterCommit(_command, _result, scope) {
    if (!scope) return;
    running.push(scope);
    committed.resolve(scope);
  },
  activeToolDispatches: () => running,
});

/** The owner asks for something on the computer, so that the assistant gets her tools. */
async function ownerAsks() {
  const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`);
  const start = { type: "start", sessionId: "desk", provider: "openai", owner: "desktop" };
  socket.addEventListener("open", () => socket.send(JSON.stringify(start)));
  socket.addEventListener("message", ({ data }) => {
    const { type, connectionEpoch, error } = JSON.parse(String(data));
    if (type === "error") committed.reject(new Error(JSON.stringify(error)));
    if (type !== "session") return;
    const task = {
      protocolVersion: 1,
      sessionId: "desk",
      provider: "openai",
      connectionEpoch,
      eventId: "event",
      commandId: "command",
      taskId: "task",
      source: "desktop",
      ingestionPolicy: "eligible",
      createdAt: new Date().toISOString(),
      type: "TaskSteer",
      payload: { instruction: "Tidy up my phone" },
    };
    socket.send(JSON.stringify(task));
  });
  return committed.promise;
}
const scope = await ownerAsks();
const tools = () => service.bindOperatorTools(scope, "user", Promise.resolve(true), () => true)!;
const isOffered = () => tools().tools.some(({ name }) => name === runOnPhoneTool.name);

type Data = Record<string, any>;
const seen: Record<string, object> = {};
async function run(what: string, args: object, signal?: AbortSignal): Promise<Data> {
  const start = performance.now();
  const before = wakes;
  const result = (await tools().invoke(runOnPhoneTool.name, args, {
    toolCallId: what,
    ...(signal && { signal }),
  })) as Data;
  const { status, exitCode } = result.data ?? {};
  const ms = Math.round(performance.now() - start);
  seen[what] = { status, exitCode, ms, by: wakes > before ? "wake" : "open app" };
  console.log(what, JSON.stringify(seen[what]));
  return result.data ?? result;
}
function check(what: string, holds: unknown, got: unknown) {
  if (!holds) throw new Error(`${what}: ${JSON.stringify(got)?.slice(0, 1_500)}`);
}
async function needs(what: string, setup: keyof typeof PHONE_COMMAND_SETUP) {
  const told = await run(what, { script: "echo hello" });
  check(what, told.message === PHONE_COMMAND_SETUP[setup], told);
}
async function finish(what: string, { job }: Data) {
  for (;;) {
    const told = await run(what, { job, wait: 60 });
    if (told.status !== "running") return told;
  }
}
/** All that a stream of a job holds, page by page. */
async function whole(job: string, stream: "stdout" | "stderr") {
  let all = "";
  for (let from = 0, pages = 1; ; pages++) {
    const told = await run(`${stream}, page ${pages}`, { job, [`${stream}From`]: from });
    all += told[stream];
    from += Buffer.byteLength(told[stream]);
    const rest = ((told.cut ?? []) as string[]).find((note) => note.includes(`of ${stream}:`));
    if (!rest || rest.includes(` to ${from} of ${from}.`)) return all;
  }
}
const isTermuxReady = async () =>
  (await phone.shell("dumpsys activity activities | grep -i topResumed || true")).includes(
    "TermuxActivity",
  );
const typeInTermux = (line: string) =>
  phone.shell(`input text '${line.replaceAll(" ", "%s")}'; input keyevent KEYCODE_ENTER`);

try {
  await phone.shell(`locksettings clear --old ${PIN} || true`);
  await phone.online(true);
  for (const name of ["com.termux.api", "com.termux"])
    await phone.shell(`pm uninstall ${name} || true`);
  const { payload } = ledger.createAndroidEnrollmentTicket({
    origin: `https://127.0.0.1:${service.port}/`,
    displayName: "Test phone",
  });
  check("No phone yet, no tool", !isOffered(), tools().tools.length);
  await phone.pair(apk, payload);
  new AndroidHandoffs(ledger.database).register(ledger.androidDevices()[0]!.deviceId, "stand-in");
  for (const name of PROMPTS) await phone.shell(`pm grant ${APP} android.permission.${name}`);
  await phone.open();
  await until(isOffered);

  await needs("no Termux", "noTermux");
  // The app was there first, and learns of the permission from Termux.
  await phone.adb("install", resolve(termux));
  await needs("no permission", "noPermission");
  await phone.shell(`pm grant ${APP} com.termux.permission.RUN_COMMAND`);
  await needs("Termux was never opened", "externalApps");
  await phone.shell("pm grant com.termux android.permission.POST_NOTIFICATIONS || true");
  await phone.shell("monkey -p com.termux -c android.intent.category.LAUNCHER 1");
  await until(isTermuxReady);
  // It sets itself up first, and what is typed until then is lost.
  await until(async () => {
    await typeInTermux(
      "mkdir -p ~/.termux; echo allow-external-apps = true >> ~/.termux/termux.properties",
    );
    return (await run("allowed", { script: "true" })).status === "finished";
  });

  // A wake ends the app, so this begins after the last one.
  await woken;
  await phone.open();
  await until(() => wasHere);
  await until(async () => {
    const before = wakes;
    await run("app in front", { script: "true" });
    return wakes === before;
  });
  const mixed = await run("both streams, without Termux:API", {
    script: "printf 'Día 1\\r\\n\\tñ 😀'; echo problem >&2; pwd >&2; exit 3",
  });
  check("Its exit code", mixed.exitCode === 3, mixed);
  check("Its stdout as it was", mixed.stdout === "Día 1\r\n\tñ 😀", mixed);
  check("Its stderr", mixed.stderr === "problem\n/data/data/com.termux/files/home\n", mixed);
  check("What is missing, and nothing else", mixed.termuxApi && !mixed.cut, mixed);

  await phone.adb("install", resolve(termuxApi));
  const battery = await run("the battery, through Termux:API", {
    script:
      "command -v termux-battery-status || { apt-get update && apt-get install -y termux-api; } >/dev/null 2>&1; termux-battery-status",
    wait: 60,
  });
  const charge = battery.status === "running" ? await finish("battery", battery) : battery;
  check("The battery", String(charge.stdout).includes('"percentage"'), charge);
  check("Nothing is missing", !charge.termuxApi, charge);

  // Longer than any single answer, and only a look at it in between.
  await phone.shell(`locksettings set-pin ${PIN}`);
  await phone.shell("am kill-all");
  await phone.sleep();
  const long = await run("a long job, locked and asleep", {
    script: "for i in $(seq 1 40); do echo step $i; sleep 1; done; exit 7",
    wait: 3,
  });
  check("It goes on", long.status === "running" && long.stdout.startsWith("step 1\n"), long);
  const later = await run("a look at it", { job: long.job, wait: 2 });
  check("It got further", later.stdout.length > long.stdout.length, later);
  const beside = await run("another one meanwhile", { script: "date" });
  check("Beside it", beside.status === "finished", beside);
  const ended = await finish("its end", long);
  check("All of its steps", ended.exitCode === 7 && ended.stdout.endsWith("step 40\n"), ended);

  const lines = 60_000;
  const large = await run("much output, locked and asleep", {
    script: `seq 1 ${lines}; seq 1 30000 | sed s/^/ñ/ >&2`,
  });
  check("It says so", large.cut?.length === 2, large);
  const numbers = Array.from({ length: lines }, (_, index) => `${index + 1}\n`);
  const stdout = await whole(large.job, "stdout");
  const stderr = await whole(large.job, "stderr");
  check("All of stdout", stdout === numbers.join(""), stdout.length);
  check(
    "All of stderr",
    stderr ===
      numbers
        .slice(0, 30_000)
        .map((line) => `ñ${line}`)
        .join(""),
    stderr.length,
  );
  console.log(
    `${Buffer.byteLength(stdout)} bytes of stdout, ${Buffer.byteLength(stderr)} of stderr`,
  );

  const endless = await run("one that never ends", { script: "sleep 1000 & wait", wait: 1 });
  const group = /kill -- -\d+/u.exec(endless.note)![0];
  await run("stop it", { script: group });
  const stopped = await finish("was it stopped?", endless);
  check("It is stopped", stopped.exitCode === 143, stopped);

  // The app ends while it waits for an answer, and that answer comes to the next one.
  const before = new AbortController();
  const old = run("the app ends", { script: "sleep 8.25; echo old", wait: 30 }, before.signal);
  await until(async () => (await phone.shell("ps -ef")).includes("sleep 8.25"));
  await phone.kill();
  before.abort();
  await old.catch(() => undefined);
  const next = await run("the next one", { script: "sleep 12; echo new", wait: 40 });
  check("It has its own answer", next.stdout === "new\n", next);

  // The phone gives up on a script that it has started.
  const lost = run("the phone gives up", { script: "sleep 4.75; echo done", wait: 30 });
  await until(async () => (await phone.shell("ps -ef")).includes("sleep 4.75"));
  for (const id of asked) phoneFiles.fail(ledger.androidDevices()[0]!.deviceId, { id });
  const unknown = await lost;
  check("It may be running", unknown.status === "unknown" && unknown.job, unknown);
  const ran = await finish("a look at it", unknown);
  check("It was", ran.exitCode === 0 && ran.stdout === "done\n", ran);
  const never = await run("a job that never was", {
    job: unknown.job.replace(/[0-9a-f]{8}$/u, "00000000"),
  });
  check("It is said so", String(never.message).includes("never started"), never);

  const torn = await run("one that Android ends", { script: "echo begun; sleep 1000", wait: 1 });
  await phone.shell("am force-stop com.termux");
  const gone = await run("what became of it", { job: torn.job });
  check("It says so", gone.status === "stopped" && gone.stdout === "begun\n", gone);

  const android = await phone.shell("getprop ro.build.version.release");
  console.log(JSON.stringify({ android: android.trim(), seen }, null, 2));
} finally {
  await phone.wakeUp().catch(() => undefined);
  await phone.shell(`locksettings clear --old ${PIN} || true`).catch(() => undefined);
  await service.close();
  ledger.close();
  await rm(folder, { recursive: true, force: true });
}
process.exit(0);
