import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { temporaryDirectories, until } from "../packages/test-support/src/index.ts";
import {
  appOffer,
  assistantPage,
  calendarState,
  checkReleaseInstall,
  CommandFailed,
  describe,
  errorDialog,
  grantedPermissions,
  labelled,
  openEmulator,
  parseDataSpace,
  parseScreen,
  permissionPrompt,
  RefusedTarget,
  requiredSpace,
  sectionButton,
  Skipped,
  type Emulator,
  type Run,
} from "./release-emulator.ts";
import { check, exitStatus, judgeMac, readStableRelease, type Result } from "./verify-release.ts";

const directories = temporaryDirectories("overseer-verify-release-");
afterEach(directories.clean);

const release = {
  version: "1.2.3",
  requirement: "designated => leaf",
  executable: async () => "a".repeat(64),
};
const mac = (overrides: Record<string, string> = {}) =>
  Object.entries({
    installed: "1",
    version: release.version,
    executable: "a".repeat(64),
    requirement: release.requirement,
    signature: "0",
    grant: "0 granted",
    record: "0",
    ...overrides,
  })
    .map(([key, value]) => `${key}=${value}\n`)
    .join("");
const judged = (report: string) => check("mac", async () => judgeMac(report, release));

test("passes a matching Mac app that holds the grant", async () => {
  expect(await judged(mac())).toMatchObject({ status: "passed" });
});

test.each([
  ["no report", "", "no report"],
  ["an unfinished report", mac().replace(/^(?:grant|record)=.*\n/gm, ""), "did not finish"],
  ["not installed", "installed=0\n", "not installed"],
  ["two copies", "installed=2\n", "2 copies"],
  ["an older version", mac({ version: "1.2.2" }), "runs 1.2.2, not 1.2.3"],
  ["a broken signature", mac({ signature: "1" }), "signature verification"],
  ["another signer", mac({ requirement: "designated => other" }), "different identity"],
  ["other contents", mac({ executable: "b".repeat(64) }), "differs from the released bundle"],
  ["a denial", mac({ grant: "1 denied" }), "denies Overseer the microphone"],
  // tccutil answers "denied" here too. Only the missing record tells them apart.
  ["no decision", mac({ grant: "1 denied", record: "1" }), "no microphone decision"],
])("fails the Mac check for %s", async (_name, report, detail) => {
  expect(await judged(report)).toEqual({
    check: "mac",
    status: "failed",
    detail: expect.stringContaining(detail),
  });
});

test("does not download the released bundle for a Mac on another version", async () => {
  let downloads = 0;
  const executable = async () => String(++downloads);
  await expect(judgeMac(mac({ version: "1.2.2" }), { ...release, executable })).rejects.toThrow();
  expect(downloads).toBe(0);
});

test("skips a grant macOS cannot report, but still fails a mismatched app there", async () => {
  for (const grant of ["unsupported", "2 limited", "1 Operation not permitted"])
    expect(await judged(mac({ grant }))).toMatchObject({ status: "skipped" });
  expect(await judged(mac({ grant: "unsupported", version: "1.0.0" }))).toMatchObject({
    status: "failed",
  });
});

const results = (...statuses: Result["status"][]) =>
  exitStatus(statuses.map((status) => ({ check: "", status, detail: "" })));

test("exits zero only when every check passed", () => {
  expect(results("passed", "passed")).toBe(0);
  expect(results("passed", "skipped")).toBe(2);
  expect(results("skipped", "failed", "passed")).toBe(1);
});

const refused = [
  "R5CT10ABCDE",
  "192.0.2.7:5555",
  "adb-R5CT-x._adb-tls-connect._tcp",
  "",
  "emulator",
];

test("never gives adb a serial that is not an emulator's", async () => {
  const calls: string[][] = [];
  const exec: Run = async (command) => {
    calls.push(command);
    return "";
  };
  for (const serial of [...refused, "emulator-5554 -s phone", "emulator-5554\n"])
    await expect(openEmulator(serial, exec)).rejects.toBeInstanceOf(RefusedTarget);
  expect(calls).toEqual([]);
});

test("the command refuses a phone before it runs adb, ssh or a build", async () => {
  const bin = join(directories.make(), "bin");
  const log = join(bin, "log");
  await mkdir(bin);
  for (const name of ["adb", "ssh", "git", "mise"]) {
    await writeFile(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n`);
    await chmod(join(bin, name), 0o755);
  }
  for (const serial of refused) {
    const command = Bun.spawn(
      [process.execPath, "run", join(import.meta.dir, "verify-release.ts"), "v1.2.3"].concat(
        `--serial=${serial}`,
        "--mac=mac",
      ),
      { env: { ...process.env, PATH: bin }, stdout: "ignore", stderr: "pipe" },
    );
    expect(await new Response(command.stderr).text()).toContain("only on an emulator");
    expect(await command.exited).toBe(64);
  }
  expect(existsSync(log) ? readFileSync(log, "utf8") : "").toBe("");
});

test("names no host when the update channel cannot be reached", async () => {
  const failure = readStableRelease("https://private-host.invalid/updates", "v1.2.3");
  await expect(failure).rejects.toThrow("The update channel did not answer");
  await expect(failure).rejects.not.toThrow("private-host");
});

const leftovers = () =>
  readdirSync(join(import.meta.dir, "../dist")).filter((name) => name.startsWith("verify-"));

test.each([
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const)("%s stops the checks and leaves nothing behind", async (signal, status) => {
  const directory = directories.make();
  const tls = { key: join(directory, "key.pem"), cert: join(directory, "cert.pem") };
  await Bun.$`openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -keyout ${tls.key} -out ${tls.cert}`.quiet();
  const server = Bun.serve({
    port: 0,
    tls: { key: Bun.file(tls.key), cert: Bun.file(tls.cert) },
    fetch: () => Response.json({ tag: "v1.2.3", commit: "0".repeat(40), files: {} }),
  });
  const bin = join(directory, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "ssh"), `#!/bin/sh\ntouch "${bin}/started"\nexec sleep 60\n`);
  await chmod(join(bin, "ssh"), 0o755);
  try {
    const command = Bun.spawn(
      [process.execPath, "run", join(import.meta.dir, "verify-release.ts"), "v1.2.3", "--mac=mac"],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          NODE_TLS_REJECT_UNAUTHORIZED: "0",
          OVERSEER_UPDATES_ORIGIN: `https://localhost:${server.port}`,
        },
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    await until(() => existsSync(join(bin, "started")), "the Mac check to start");
    const during = leftovers();
    command.kill(signal);
    expect(await command.exited).toBe(status);
    expect(await new Response(command.stdout).text()).not.toContain("Mac microphone");
    expect(during.length).toBeGreaterThan(0);
    expect(leftovers().filter((name) => during.includes(name)).length).toBeLessThan(during.length);
  } finally {
    await server.stop(true);
  }
});

/** An emulator console that points at a real details file, as the Android emulator does. */
async function emulatorWith(details: string) {
  const path = join(directories.make(), "pid_1.ini");
  await writeFile(path, details);
  const calls: string[] = [];
  const state = { console: path, unanswered: 0, refused: "", packages: "", sdk: "36" };
  const exec: Run = async (command) => {
    const call = command.slice(3).join(" ");
    calls.push(call);
    if (call === "shell getprop ro.build.version.sdk") return state.sdk;
    if (call === state.refused) throw new CommandFailed("adb exited 1: not allowed");
    if (call.startsWith("shell pm list packages")) return state.packages;
    if (state.unanswered-- > 0)
      throw new CommandFailed("adb exited 1: device 'emulator-5554' not found");
    return command.includes("discoverypath") ? `${state.console}\r\nOK\r\n` : "1\n";
  };
  return { calls, state, open: (startupMs = 0) => openEmulator("emulator-5554", exec, startupMs) };
}

test("uses only a read-only emulator and notices when another takes its place", async () => {
  const writable = await emulatorWith(`cmdline="emulator" "@AVD"\nport.serial=5554\n`);
  await expect(writable.open()).rejects.toThrow("-read-only");
  const other = await emulatorWith(`cmdline="emulator" "-read-only"\nport.serial=5556\n`);
  await expect(other.open()).rejects.toBeInstanceOf(Skipped);
  expect([...writable.calls, ...other.calls].every((call) => call.startsWith("emu avd"))).toBe(
    true,
  );

  const throwaway = await emulatorWith(`cmdline="emulator" "-read-only"\nport.serial=5554\n`);
  const emulator = await throwaway.open();
  expect(await emulator.adb(["shell", "id"])).toBe("1\n");
  throwaway.state.console = "/another/pid_2.ini";
  await expect(emulator.adb(["install", "app.apk"])).rejects.toThrow("different emulator");
  expect(throwaway.calls).not.toContain("install app.apk");
});

test("skips a pre-Android 16 emulator before changing it", async () => {
  const older = await emulatorWith(`cmdline="emulator" "-read-only"\nport.serial=5554\n`);
  older.state.sdk = "35";
  await expect(older.open()).rejects.toThrow("Android 16");
  expect(older.calls.at(-1)).toBe("shell getprop ro.build.version.sdk");
});

test("waits for an emulator that is still starting", async () => {
  const starting = await emulatorWith(`cmdline="emulator" "-read-only"\nport.serial=5554\n`);
  starting.state.unanswered = 1;
  await starting.open(5_000);
  expect(starting.calls.filter((call) => call.startsWith("emu avd")).length).toBeGreaterThan(1);
});

test("skips a check whose emulator crashes instead of blaming the app", async () => {
  const crashing = await emulatorWith(`cmdline="emulator" "-read-only"\nport.serial=5554\n`);
  const emulator = await crashing.open();
  crashing.state.unanswered = Infinity;
  const result = await check("calendar", async () => emulator.adb(["shell", "id"]));
  expect(result).toMatchObject({ status: "skipped", detail: expect.stringContaining("crashed") });
});

test("keeps the store from replacing the WebView under a running check", async () => {
  const stopUpdates = "shell pm disable-user --user 0 com.android.vending";
  const details = `cmdline="emulator" "-read-only"\nport.serial=5554\n`;
  const writable = await emulatorWith(details.replace("-read-only", "@AVD"));
  await expect(writable.open()).rejects.toThrow("-read-only");
  expect(writable.calls).not.toContain(stopUpdates);

  const withoutStore = await emulatorWith(details);
  await withoutStore.open();
  expect(withoutStore.calls).not.toContain(stopUpdates);

  const withStore = await emulatorWith(details);
  withStore.state.packages = "package:com.android.vending\r\n";
  await withStore.open();
  expect(withStore.calls).toContain(stopUpdates);

  withStore.state.refused = stopUpdates;
  await expect(withStore.open()).rejects.toThrow("kept its store on");
  await expect(withStore.open()).rejects.toBeInstanceOf(Skipped);
});

const notRunning: Run = async () => {
  throw new CommandFailed("adb exited 1: device 'emulator-5554' not found");
};

test("skips the Android checks when the emulator is not running", async () => {
  const offline = openEmulator("emulator-5554", notRunning, 0);
  await expect(offline).rejects.toEqual(new Skipped("emulator-5554 is not running"));
  const broken = openEmulator("emulator-5554", async () => {
    throw new Error("Executable not found in $PATH: adb");
  });
  await expect(broken).rejects.not.toBeInstanceOf(Skipped);
});

const df = (size: number, free: number) =>
  `Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/block/dm-5 ${size} 9 ${free} 10% /data\n`;

test("counts the APK, its unpacked files and Android's own reserve", () => {
  expect(parseDataSpace(df(6_000_000, 500_000))).toEqual({
    size: 6_144_000_000,
    free: 512_000_000,
  });
  expect(() => parseDataSpace("df: /data: No such file")).toThrow("Cannot read free space");
  const mib = 2 ** 20;
  expect(requiredSpace({ size: 100, unpacked: 200 }, 1000)).toBe(350);
  expect(requiredSpace({ size: 0, unpacked: 0 }, 2 ** 40)).toBe(500 * mib);
});

test("fails for lack of space before it changes anything", async () => {
  const directory = directories.make();
  await writeFile(join(directory, "file"), "contents");
  const apk = join(directory, "app.apk");
  await Bun.$`zip -qj ${apk} ${join(directory, "file")}`;
  const calls: string[] = [];
  const emulator: Emulator = {
    async adb(args) {
      calls.push(args.join(" "));
      return df(6_000_000, 1_000);
    },
  };
  await expect(
    checkReleaseInstall(emulator, apk, { version: "1.2.3", sha256: "" }),
  ).rejects.toThrow("Use an AVD with a larger data partition");
  expect(calls).toEqual(["shell df -k /data"]);
});

const node = (attributes: Record<string, string>) =>
  `<node ${Object.entries(attributes)
    .map(([name, value]) => `${name}="${value}"`)
    .join(" ")} />`;
const prompt = (message: string, deny: string) =>
  parseScreen(
    [
      { "resource-id": "com.android.permissioncontroller:id/permission_message", text: message },
      { "resource-id": "com.android.permissioncontroller:id/permission_allow_button", text: "" },
      { "resource-id": `com.android.permissioncontroller:id/${deny}`, text: "" },
    ]
      .map(node)
      .join(""),
  );

test("recognizes the calendar prompt and both ways Android offers to deny it", () => {
  for (const deny of ["permission_deny_button", "permission_deny_and_dont_ask_again_button"]) {
    const shown = permissionPrompt(prompt("Allow Overseer to access your calendar?", deny));
    expect(shown?.calendar).toBe(true);
    expect(shown?.allow).toBeDefined();
    expect(shown?.deny?.["resource-id"]).toEndWith(deny);
  }
  const location = prompt(
    "Allow Overseer to access this device’s location?",
    "permission_deny_button",
  );
  expect(permissionPrompt(location)?.calendar).toBe(false);
  expect(permissionPrompt(parseScreen(node({ text: "Share calendar" })))).toBeUndefined();
});

test("declines only the app's own offers of a first launch", () => {
  const button = node({ class: "android.widget.Button", text: "NO THANKS" });
  for (const text of ["Text messages and contacts", "Photos and files"]) {
    const offer = parseScreen(node({ text }) + button);
    expect(appOffer(offer)?.decline).toBe(offer[1]);
  }
  const calendar = parseScreen(node({ text: "Share your calendar?" }) + button);
  expect(appOffer(calendar)).toBeUndefined();
});

test("knows Android's assistant page from a page of the app", () => {
  const title = node({ text: "Default digital assistant app", package: "com.android.settings" });
  expect(assistantPage(parseScreen(title))).toBe(true);
  expect(assistantPage(parseScreen(title.replace("android.settings", "heliasar.overseer")))).toBe(
    false,
  );
  expect(assistantPage(parseScreen(title.replace("Default ", "")))).toBe(false);
});

test("finds a button by name on Android 16 and 17", () => {
  for (const attribute of ["text", "content-desc"]) {
    const nodes = parseScreen(node({ text: "" }) + node({ [attribute]: "Settings" }));
    expect(labelled("Settings")(nodes)).toBe(nodes[1]);
    expect(labelled("Sessions")(nodes)).toBeUndefined();
  }
});

test("finds the open Settings section on Android 16 and 17", () => {
  const button = (text: string) => node({ class: "android.widget.Button", text });
  const title = node({ "resource-id": "settings-section-title", text: "Voice &amp; replies" });
  const android16 = parseScreen(button("Back") + button("Settings section, Voice &amp; replies"));
  expect(sectionButton(android16)).toBe(android16[1]);
  const android17 = parseScreen(button("Back") + title + button("Voice &amp; replies"));
  expect(sectionButton(android17)).toBe(android17[2]);
  expect(sectionButton(parseScreen(button("Back") + button("")))).toBeUndefined();
});

test("says what was on screen when a wait runs out", () => {
  const screen: Record<string, string>[] = [
    { package: "com.android.systemui" },
    { text: "Wait" },
    { "content-desc": "Home" },
  ];
  expect(describe(parseScreen(screen.map(node).join("")))).toBe(
    "The screen belonged to com.android.systemui and showed: Wait | Home",
  );
  expect(describe([])).toBe("Android described no screen");
});

const errorScreen = (title: string, ...buttons: string[]) =>
  errorDialog(
    parseScreen(
      [
        { "resource-id": "android:id/alertTitle", text: title },
        ...buttons.map((name) => ({ "resource-id": `android:id/aerr_${name}`, text: name })),
      ]
        .map(node)
        .join(""),
    ),
  );

test("tells a stalled Android interface apart from an Overseer that stopped", () => {
  const system = errorScreen("System UI isn't responding", "close", "wait");
  expect(system).toMatchObject({ overseer: false, wait: { text: "wait" } });
  const stalled = errorScreen("Overseer Dev isn't responding", "close", "wait");
  expect(stalled).toMatchObject({ overseer: true });
  const crashed = errorScreen("Overseer Dev keeps stopping", "close");
  expect(crashed).toMatchObject({ overseer: true });
  expect(errorScreen("Overseer")).toBeUndefined();
});

const setting = (checked: boolean, label: string, disabled = false) =>
  calendarState({ checked, label, disabled });

test("reads the calendar setting only after the page has Android's answer", () => {
  expect(setting(false, "Android calendar permission · off")).toBe("sharing off, permission off");
  expect(setting(true, "Android calendar permission · allowed")).toBe(
    "sharing on, permission allowed",
  );
  expect(setting(true, "Android calendar permission · reading only")).toBe(
    "sharing on, permission reading only",
  );
  expect(setting(false, "Calendar permission")).toBeUndefined();
  expect(calendarState(undefined)).toBeUndefined();
  expect(setting(true, "Android calendar permission · off", true)).toBeUndefined();
});

test("lists only the permissions Android granted", () => {
  const dump = `    requested permissions:
      android.permission.CAMERA
    runtime permissions:
        android.permission.READ_CALENDAR: granted=true, flags=[ USER_SET]
        android.permission.CAMERA: granted=false, flags=[ USER_SET]
`;
  expect(grantedPermissions(dump)).toEqual(["android.permission.READ_CALENDAR"]);
});
