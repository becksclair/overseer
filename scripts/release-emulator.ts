/** The one Android target release checks may touch: a throwaway emulator, proven before each use. */
import { readFile, stat } from "node:fs/promises";
import { until } from "../packages/test-support/src/index.ts";
import {
  ANDROID_DEBUG_APPLICATION_ID,
  ANDROID_DEBUG_MAIN_ACTIVITY,
  ANDROID_DEBUG_TEST_APPLICATION_ID,
} from "./android-acceptance-enrollment.ts";

const RELEASE_APPLICATION_ID = "com.heliasar.overseer";
/** Android asks for both at once. */
const CALENDAR = ["android.permission.READ_CALENDAR", "android.permission.WRITE_CALENDAR"];
const MIB = 2 ** 20;
const mib = (bytes: number) => `${Math.round(bytes / MIB)} MiB`;

/** The check could not run here. It proves nothing and is never reported as a pass. */
export class Skipped extends Error {}

/** Carry on with a fallback after an error, except when the check can no longer run at all. */
const unlessSkipped =
  <T>(fallback: T) =>
  (error: unknown): T => {
    if (error instanceof Skipped) throw error;
    return fallback;
  };

/** The caller asked for a target this command must never touch. */
export class RefusedTarget extends Error {}

/** The command ran and said no, unlike one that is missing or did not answer. */
export class CommandFailed extends Error {}

/** Ends every command and download, so an interrupted run can clean up. */
export const interruption = new AbortController();

type RunOptions = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
};
export type Run = (command: string[], timeoutMs?: number, options?: RunOptions) => Promise<string>;

export const run: Run = async (command, timeoutMs = 60_000, options = {}) => {
  const child = Bun.spawn(command, {
    signal: interruption.signal,
    ...options,
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (child.signalCode) throw new Error(`${command[0]} did not answer in ${timeoutMs / 1000}s`);
  if (code !== 0)
    throw new CommandFailed(
      `${command[0]} exited ${code}: ${`${stdout}${stderr}`.trim().slice(-400)}`,
    );
  return stdout;
};

/** Physical devices never have this form of serial, so nothing else ever reaches adb. */
export function requireEmulatorSerial(serial: string): string {
  if (!/^emulator-\d{4,5}$/.test(serial))
    throw new RefusedTarget("Release checks run only on an emulator, named as emulator-NNNN");
  return serial;
}

export type Emulator = { adb: (args: string[], timeoutMs?: number) => Promise<string> };

/**
 * `adb emu` talks to the emulator's own console on this host, never to the device, so it proves the
 * target before anything is read from it. `-read-only` discards every change when it stops, which
 * keeps the AVD and anything another task left on it intact.
 */
export async function openEmulator(
  serial: string,
  exec: Run = run,
  startupMs = 30_000,
): Promise<Emulator> {
  const adb = ["adb", "-s", requireEmulatorSerial(serial)];
  const console = async () =>
    (await exec([...adb, "emu", "avd", "discoverypath"], 10_000)).split(/\r?\n/)[0]!;

  // An emulator that was just started reaches adb after a few seconds and describes itself later.
  let problem: string | undefined;
  const { instance, details } = await until(
    async () => {
      const path = await console().catch((error) => {
        if (!(error instanceof CommandFailed)) throw error;
      });
      problem = path
        ? "could not be identified as an emulator on this host. Start it without -port"
        : "is not running";
      const text = path ? await readFile(path, "utf8").catch(() => "") : "";
      const identified = text
        .split("\n")
        .includes(`port.serial=${serial.slice("emulator-".length)}`);
      return path && identified ? { instance: path, details: text } : undefined;
    },
    "the emulator",
    { timeoutMs: startupMs, intervalMs: 500 },
  ).catch((error) => {
    throw problem ? new Skipped(`${serial} ${problem}`) : error;
  });
  if (!/^cmdline=.*"-read-only"/m.test(details))
    throw new Skipped(`${serial} must be started with -read-only so its AVD stays unchanged`);

  const requireSameEmulator = async () => {
    const current = await console().catch(() => {
      throw new Skipped(`${serial} crashed or stopped answering, which says nothing about the app`);
    });
    if (current !== instance) throw new Error(`${serial} is a different emulator now`);
  };
  const emulator: Emulator = {
    async adb(args, timeoutMs) {
      await requireSameEmulator();
      try {
        return await exec([...adb, ...args], timeoutMs);
      } catch (error) {
        await requireSameEmulator();
        throw error;
      }
    },
  };
  const booted = () =>
    emulator.adb(["shell", "getprop", "sys.boot_completed"]).catch(unlessSkipped(""));
  await until(async () => (await booted()).trim() === "1", "boot", {
    timeoutMs: 180_000,
    intervalMs: 1_000,
  }).catch((error) => {
    throw error instanceof Skipped ? error : new Skipped(`${serial} did not finish booting`);
  });
  const sdk = Number(await emulator.adb(["shell", "getprop", "ro.build.version.sdk"]));
  if (!Number.isInteger(sdk) || sdk < 36)
    throw new Skipped("The phone checks require an Android 16 (API 36) or newer emulator");
  // The store updates the WebView soon after boot, and Android then ends every app that shows one.
  const store = "com.android.vending";
  try {
    const installed = await emulator.adb(["shell", "pm", "list", "packages", store]);
    if (installed.split(/\r?\n/).includes(`package:${store}`))
      await emulator.adb(["shell", "pm", "disable-user", "--user", "0", store]);
  } catch (error) {
    throw error instanceof Skipped ? error : new Skipped(`${serial} kept its store on: ${error}`);
  }
  return emulator;
}

/** Android keeps this much of /data free and refuses installs that would use it. */
export function requiredSpace(apk: { size: number; unpacked: number }, dataSize: number): number {
  return apk.size + apk.unpacked + Math.min(dataSize * 0.05, 500 * MIB);
}

export function parseDataSpace(df: string): { size: number; free: number } {
  const columns = /^\S+\s+(\d+)\s+\d+\s+(\d+)\s+\d+%/m.exec(df);
  if (!columns) throw new Error("Cannot read free space on the emulator");
  return { size: Number(columns[1]) * 1024, free: Number(columns[2]) * 1024 };
}

/** Count the APK itself and its unpacked size, an upper bound for native libraries and dexopt. */
async function requireSpace(emulator: Emulator, apks: string[]) {
  const data = parseDataSpace(await emulator.adb(["shell", "df", "-k", "/data"]));
  const total = { size: 0, unpacked: 0 };
  for (const apk of apks) {
    total.size += (await stat(apk)).size;
    total.unpacked += Number(/(\d+)\s+\d+ files?\s*$/.exec(await run(["unzip", "-l", apk]))?.[1]);
  }
  const needed = requiredSpace(total, data.size);
  if (!(data.free >= needed))
    throw new Error(
      `The emulator has ${mib(data.free)} free and the install needs ${mib(needed)}. ` +
        "Use an AVD with a larger data partition. Do not wipe or resize this one",
    );
  return `${mib(data.free)} free of the ${mib(needed)} needed`;
}

async function installFresh(emulator: Emulator, packages: Record<string, string>) {
  const space = await requireSpace(emulator, Object.values(packages));
  const installed = (await emulator.adb(["shell", "pm", "list", "packages"])).split(/\r?\n/);
  for (const [name, apk] of Object.entries(packages)) {
    if (installed.includes(`package:${name}`)) await emulator.adb(["uninstall", name]);
    await emulator.adb(["install", apk], 300_000);
  }
  return space;
}

export type UiNode = Record<string, string>;

export function parseScreen(dump: string): UiNode[] {
  return Array.from(dump.matchAll(/<node ([^>]*)>/g), ([, attributes]) =>
    Object.fromEntries(
      Array.from(attributes!.matchAll(/([\w-]+)="([^"]*)"/g), ([, name, value]) => [
        name!,
        value!.replaceAll("&amp;", "&"),
      ]),
    ),
  );
}

const permissionControl = (node: UiNode, name: string) =>
  node["resource-id"]?.startsWith("com.android.permissioncontroller:id/") &&
  node["resource-id"].endsWith(name);

/** What the screen is asking for, if it shows an Android permission prompt. */
export function permissionPrompt(nodes: UiNode[]) {
  const message = nodes.find((node) => permissionControl(node, "/permission_message"));
  if (!message) return undefined;
  return {
    calendar: /\bcalendar\b/i.test(message.text ?? ""),
    // A second denial is a different button, because Android then stops asking.
    deny: nodes.find((node) =>
      /\/permission_deny(_and_dont_ask_again)?_button$/.test(node["resource-id"] ?? ""),
    ),
    allow: nodes.find((node) => permissionControl(node, "/permission_allow_button")),
  };
}

const OFFERS: ReadonlySet<string | undefined> = new Set([
  "Text messages and contacts",
  "Photos and files",
]);
/** One of the app's own offers, on its first launch, to let the assistant read something there. */
export function appOffer(nodes: UiNode[]) {
  if (!nodes.some(({ text }) => OFFERS.has(text))) return undefined;
  // Android can show the button in capitals.
  return { decline: nodes.find(({ text }) => text?.toLowerCase() === "no thanks") };
}

/** Android's page for choosing the assistant, which the app opens once on its first launch. */
export const assistantPage = (nodes: UiNode[]) =>
  nodes[0]?.package === "com.android.settings" &&
  nodes.some(({ text }) => text === "Default digital assistant app");

/** Android's "isn't responding" or "keeps stopping" dialog, which covers whatever is behind it. */
export function errorDialog(nodes: UiNode[]) {
  const button = (name: string) =>
    nodes.find((node) => node["resource-id"] === `android:id/aerr_${name}`);
  const wait = button("wait");
  if (!wait && !button("close")) return undefined;
  const title =
    nodes.find((node) => node["resource-id"] === "android:id/alertTitle")?.text ??
    "an app stopped working";
  return { title, wait, overseer: /\bOverseer\b/.test(title) };
}

/** Android 16 reports the name of a web page's button as its text, and Android 17 as `content-desc`. */
export const labelled = (label: string) => (nodes: UiNode[]) =>
  nodes.find((node) => node.text === label || node["content-desc"] === label);

/**
 * The button that names the open Settings section. Android 16 reads out its label. Android 17 gives
 * only the section's name, which the page also reports as a title that Android 16 leaves out.
 */
export function sectionButton(nodes: UiNode[]) {
  const title = nodes.find((node) => node["resource-id"] === "settings-section-title")?.text;
  return nodes.find(
    ({ class: type, text }) =>
      type === "android.widget.Button" &&
      (text?.startsWith("Settings section, ") || (title && text === title)),
  );
}

/** What a check was looking at when it gave up. */
export function describe(nodes: UiNode[]): string {
  if (!nodes.length) return "Android described no screen";
  const names = nodes.map((node) => node.text || node["content-desc"]).filter(Boolean);
  return `The screen belonged to ${nodes[0]!.package} and showed: ${names.join(" | ") || "no text"}`;
}

function ui(emulator: Emulator) {
  const tap = async (node: UiNode | undefined) => {
    const edges = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/
      .exec(node?.bounds ?? "")
      ?.slice(1)
      .map(Number);
    if (!edges) throw new Error("A control has no visible bounds");
    const [left, top, right, bottom] = edges as [number, number, number, number];
    const center = [(left + right) / 2, (top + bottom) / 2].map((value) => String(value | 0));
    await emulator.adb(["shell", "input", "tap", ...center]);
  };

  /**
   * What is on screen. A busy emulator can make Android's own interface miss a deadline, and its
   * dialog then hides the app until someone answers it. The same dialog about Overseer is a failure.
   */
  const screen = async () => {
    const dump = ["exec-out", "uiautomator", "dump", "/dev/tty"];
    const nodes = parseScreen(await emulator.adb(dump).catch(unlessSkipped("")));
    const dialog = errorDialog(nodes);
    if (!dialog) return nodes;
    if (dialog.overseer) throw new Error(`Android reports: ${dialog.title}`);
    if (!dialog.wait) throw new Skipped(`the emulator is unhealthy: ${dialog.title}`);
    await tap(dialog.wait);
    return [];
  };

  /** Wait for something on screen, turning down the unrelated prompts of a first launch. */
  const find = async <T>(
    what: string,
    pick: (nodes: UiNode[]) => T | undefined | Promise<T | undefined>,
  ) => {
    let last: UiNode[] = [];
    const look = async () => {
      const nodes = await screen();
      last = nodes;
      if (assistantPage(nodes)) {
        await emulator.adb(["shell", "input", "keyevent", "KEYCODE_BACK"]);
        return undefined;
      }
      const prompt = permissionPrompt(nodes);
      if (!prompt) {
        const offer = appOffer(nodes);
        if (!offer) return await pick(nodes);
        // A dialog that is still opening has no button yet. The next look finds it.
        if (offer.decline?.bounds) await tap(offer.decline);
        return undefined;
      }
      if (prompt.calendar) throw new Error("Android asked for the calendar without an opt-in");
      if (prompt.deny?.bounds) await tap(prompt.deny);
      return undefined;
    };
    const expired = `Timed out waiting for ${what}`;
    return await until(look, what, { timeoutMs: 60_000, intervalMs: 500 }).catch((error: Error) => {
      throw error.message === expired ? new Error(`${expired}. ${describe(last)}`) : error;
    });
  };

  return { screen, tap, find };
}

async function launch(emulator: Emulator, activity: string) {
  // The screen can lock while the debug app is built.
  await emulator.adb(["shell", "input", "keyevent", "KEYCODE_WAKEUP"]);
  await emulator.adb(["shell", "wm", "dismiss-keyguard"]);
  const main = "-W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n";
  const started = await emulator.adb(["shell", "am", "start", ...main.split(" "), activity]);
  if (!/^Status: ok\r?$/m.test(started)) throw new Error(`Android could not start ${activity}`);
}

/** Install the published APK, prove Android holds those bytes, and wait for its first screen. */
export async function checkReleaseInstall(
  emulator: Emulator,
  apk: string,
  release: { version: string; sha256: string },
): Promise<string> {
  const space = await installFresh(emulator, { [RELEASE_APPLICATION_ID]: apk });
  const path = (await emulator.adb(["shell", "pm", "path", RELEASE_APPLICATION_ID])).trim();
  if (!/^package:\/data\/app\/\S+\/base\.apk$/.test(path))
    throw new Error("Android did not report one installed APK");
  const digest = await emulator.adb(["shell", "sha256sum", path.slice("package:".length)]);
  if (digest.slice(0, 64) !== release.sha256)
    throw new Error("The installed APK differs from the published one");
  const info = await emulator.adb(["shell", "dumpsys", "package", RELEASE_APPLICATION_ID]);
  if (/^\s*versionName=(\S+)/m.exec(info)?.[1] !== release.version)
    throw new Error(`The installed app does not report version ${release.version}`);

  const pid = () =>
    emulator.adb(["shell", "pidof", RELEASE_APPLICATION_ID]).catch(unlessSkipped(""));
  await launch(emulator, `${RELEASE_APPLICATION_ID}/.MainActivity`);
  const started = await pid();
  await ui(emulator).find("the first screen of the release", (nodes) =>
    nodes.find((n) => n.package === RELEASE_APPLICATION_ID && n["resource-id"] === "scan"),
  );
  if (!started || (await pid()) !== started) throw new Error("The release crashed while starting");
  await emulator.adb(["shell", "am", "force-stop", RELEASE_APPLICATION_ID]);
  return `${release.version} installed from the published APK and started, ${space}`;
}

export function grantedPermissions(packageDump: string): string[] {
  return Array.from(packageDump.matchAll(/^\s+([\w.]+): granted=true/gm), ([, name]) => name!);
}

/** Evaluate an expression in the debug app's page over the WebView's DevTools socket. */
async function evaluate(emulator: Emulator, expression: string): Promise<unknown> {
  const pid = (await emulator.adb(["shell", "pidof", ANDROID_DEBUG_APPLICATION_ID])).trim();
  const socket = `localabstract:webview_devtools_remote_${pid}`;
  const port = (await emulator.adb(["forward", "tcp:0", socket])).trim();
  const signal = AbortSignal.timeout(10_000);
  let page: WebSocket | undefined;
  try {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json`, { signal })).json();
    page = new WebSocket((targets as [{ webSocketDebuggerUrl: string }])[0].webSocketDebuggerUrl);
    const command = {
      id: 1,
      method: "Runtime.evaluate",
      params: { expression, returnByValue: true },
    };
    const answer = Promise.withResolvers<string>();
    signal.addEventListener("abort", () => answer.reject(new Error("The page did not answer")));
    page.addEventListener("error", () => answer.reject(new Error("The page closed DevTools")));
    page.addEventListener("message", (event) => answer.resolve(String(event.data)));
    page.addEventListener("open", () => page!.send(JSON.stringify(command)));
    return JSON.parse(await answer.promise).result?.result?.value;
  } finally {
    page?.close();
    await emulator.adb(["forward", "--remove", `tcp:${port}`]).catch(() => undefined);
  }
}

/**
 * Read from the page itself. Android's accessibility tree can keep an old `checked` value after the
 * page changes the switch from script.
 */
const CALENDAR_SETTING = `(() => {
  const { checked, disabled } = document.querySelector("#call-calendar-enabled");
  return { checked, disabled, label: document.querySelector("#calendar-permission").textContent };
})()`;
type CalendarSetting = { checked: boolean; disabled: boolean; label: string };

/** The calendar setting, once the page has replaced its placeholder with Android's answer. */
export function calendarState(setting: CalendarSetting | undefined): string | undefined {
  const permission = /^Android calendar permission · (allowed|reading only|off)$/.exec(
    setting?.label ?? "",
  )?.[1];
  if (!setting || setting.disabled || !permission) return undefined;
  return `sharing ${setting.checked ? "on" : "off"}, permission ${permission}`;
}

const calendarSwitch = (nodes: UiNode[]) =>
  nodes.find((node) => node["resource-id"] === "call-calendar-enabled");

/** Work through the real calendar opt-in on a debug build with a made-up offline enrollment. */
export async function checkCalendarConsent(
  emulator: Emulator,
  apks: { app: string; test: string },
): Promise<string> {
  const { screen, tap, find } = ui(emulator);
  const grants = async () =>
    grantedPermissions(
      await emulator.adb(["shell", "dumpsys", "package", ANDROID_DEBUG_APPLICATION_ID]),
    );

  await installFresh(emulator, {
    [ANDROID_DEBUG_APPLICATION_ID]: apks.app,
    [ANDROID_DEBUG_TEST_APPLICATION_ID]: apks.test,
  });
  // Nothing listens on this loopback port. An enrolled app shows Settings while it is offline.
  const enrollment = {
    class:
      "com.heliasar.overseer.AcceptanceEnrollmentSeedTest#seedsOnlyAnExplicitLifecycleAcceptanceRun",
    overseerLifecycleAcceptance: "1",
    origin: "http://127.0.0.1:9",
    deviceId: "release-verification",
    displayName: "Release_verification",
    credential: "not-a-real-credential",
  };
  const seeded = await emulator.adb([
    "shell",
    "am",
    "instrument",
    "-w",
    ...Object.entries(enrollment).flatMap(([name, value]) => ["-e", name, value]),
    `${ANDROID_DEBUG_TEST_APPLICATION_ID}/androidx.test.runner.AndroidJUnitRunner`,
  ]);
  if (!seeded.includes("OK (1 test)")) throw new Error("The offline test enrollment failed");

  const openSetting = async () => {
    await launch(emulator, ANDROID_DEBUG_MAIN_ACTIVITY);
    const steps = [
      { what: "Settings", pick: labelled("Settings") },
      { what: "the list of Settings sections", pick: sectionButton },
      { what: "During calls", pick: labelled("During calls") },
    ];
    for (const [index, { what, pick }] of steps.entries()) {
      const next = steps[index + 1]?.pick;
      const opened = next ?? calendarSwitch;
      // A first-launch prompt that opens just before a tap swallows it, so tap again after a while.
      // The last tap is never repeated, because by then it could land on the calendar switch.
      let tapAt = 0;
      await find(`${what} to open`, async (nodes) => {
        if (opened(nodes)) return true;
        const control = pick(nodes);
        if (control && performance.now() >= tapAt) {
          await tap(control);
          tapAt = next ? performance.now() + 10_000 : Infinity;
        }
        return undefined;
      });
    }
  };
  const expectState = async (when: string, expected: string) => {
    let last: string | undefined;
    await until(
      async () => {
        const setting = await evaluate(emulator, CALENDAR_SETTING).catch(unlessSkipped(undefined));
        last = calendarState(setting as CalendarSetting | undefined);
        return last === expected;
      },
      when,
      { timeoutMs: 20_000, intervalMs: 250 },
    ).catch((error) => {
      if (error instanceof Skipped) throw error;
      throw new Error(`${when}: expected ${expected}, found ${last ?? "no settled answer"}`);
    });
  };
  const toggle = async () => tap(await find("the calendar switch", calendarSwitch));
  const answerPrompt = async (answer: "allow" | "deny") => {
    const prompt = await until(
      async () => {
        const shown = permissionPrompt(await screen());
        return shown?.[answer] ? shown : undefined;
      },
      "Android's calendar prompt after opting in",
      { timeoutMs: 30_000, intervalMs: 500 },
    );
    if (!prompt.calendar) throw new Error("Opting in asked for something other than the calendar");
    await tap(prompt[answer]);
  };

  await openSetting();
  await expectState("Before opting in", "sharing off, permission off");
  const before = await grants();

  await toggle();
  await answerPrompt("deny");
  await expectState("After denying", "sharing off, permission off");
  if ((await grants()).some((name) => CALENDAR.includes(name)))
    throw new Error("A denial still granted the calendar");

  await toggle();
  await answerPrompt("allow");
  await expectState("After granting", "sharing on, permission allowed");
  const added = (await grants()).filter((name) => !before.includes(name));
  if (added.toSorted().join() !== CALENDAR.join())
    throw new Error(
      `Opting in granted ${added.join(", ") || "nothing"}, expected ${CALENDAR.join(", ")}`,
    );

  await emulator.adb(["shell", "am", "force-stop", ANDROID_DEBUG_APPLICATION_ID]);
  await openSetting();
  await expectState("After a relaunch", "sharing on, permission allowed");

  await toggle();
  await expectState("After opting out", "sharing off, permission allowed");
  const kept = await grants();
  if (!CALENDAR.every((name) => kept.includes(name)))
    throw new Error("Opting out revoked Android's grant");
  return "off by default, prompt only on opt-in, denial, calendar grant, relaunch and opt-out";
}
