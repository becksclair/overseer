/** An emulator with the app on it, for the scripts that ask a phone for files or its calendar. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { until } from "../packages/test-support/src/index.ts";
import {
  ANDROID_DEBUG_APPLICATION_ID as APP,
  ANDROID_DEBUG_MAIN_ACTIVITY,
  ANDROID_DEBUG_TEST_APPLICATION_ID,
  seedAndroidAcceptanceEnrollment,
} from "./android-acceptance-enrollment.ts";
import { type Invented, writeInvented } from "./phone-files-fixture.ts";

const SHARED = "/sdcard";
const FOLDERS = ["DCIM", "Pictures", "Movies", "Download", "Documents"];

export function filesPhone(device: string, wakeFor = "phoneFiles") {
  // The owner's phones can be connected too.
  if (!/^emulator-\d+$/u.test(device)) throw new Error("Give an emulator");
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
  const shell = async (command: string) => (await adb("shell", command)).text();
  const permission = (verb: "grant" | "revoke", name: string) =>
    shell(`pm ${verb} ${APP} android.permission.${name}`);
  let woken = Promise.resolve();
  async function wake() {
    const output = await shell(
      `am instrument -w -e class com.heliasar.overseer.PhoneFilesWakeTest -e overseerFilesAcceptance 1 -e wake ${wakeFor} ${ANDROID_DEBUG_TEST_APPLICATION_ID}/androidx.test.runner.AndroidJUnitRunner`,
    );
    if (!output.includes("OK (1 test)")) throw new Error(`The phone did not wake: ${output}`);
  }

  return {
    adb,
    shell,
    /** Puts these on it, and nothing else that was there before. */
    async fill(files: readonly Invented[]) {
      const folder = await mkdtemp(join(tmpdir(), "phone-files-"));
      try {
        await shell(FOLDERS.map((name) => `rm -rf ${SHARED}/${name}/*`).join("; "));
        await writeInvented(folder, files);
        for (const name of FOLDERS)
          if (files.some(({ path }) => path.startsWith(`${name}/`)))
            await adb("push", "-a", join(folder, name), SHARED);
        await shell(
          "content call --uri content://media --method scan_volume --arg external_primary",
        );
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
    /** Installs the app and pairs it with the computer that gave this ticket. */
    async pair(apk: string, payload: string) {
      const port = `tcp:${new URL((JSON.parse(payload) as { origin: string }).origin).port}`;
      await adb("install", "-r", "-d", resolve(apk));
      await adb("reverse", port, port);
      await seedAndroidAcceptanceEnrollment({
        adb,
        device,
        repositoryRoot: resolve(import.meta.dir, ".."),
        payload,
        emulatorLoopback: true,
      });
    },
    /** What the owner allowed in Android. In the app they chose nothing, because that is enough. */
    async allow(photos: "all" | "picked" | "none", files: boolean) {
      for (const name of ["READ_MEDIA_IMAGES", "READ_MEDIA_VIDEO", "ACCESS_MEDIA_LOCATION"])
        await permission(photos === "all" ? "grant" : "revoke", name);
      await permission(photos === "none" ? "revoke" : "grant", "READ_MEDIA_VISUAL_USER_SELECTED");
      await shell(`appops set --uid ${APP} MANAGE_EXTERNAL_STORAGE ${files ? "allow" : "deny"}`);
      await shell(`am force-stop ${APP}`);
      const choice = '<map><boolean name="offered" value="true"/></map>';
      await shell(
        `run-as ${APP} sh -c 'mkdir -p shared_prefs; echo "${choice.replaceAll('"', '\\"')}" > shared_prefs/phone-files.xml'`,
      );
    },
    /**
     * What Firebase does on a real phone. One after the other, because Android ends the app to start
     * it for the next.
     */
    wake: () => (woken = woken.then(wake)),
    /** Ends the app in the middle of its work, as Android may at any time. */
    async interrupt() {
      woken = woken.catch(() => {});
      await shell(`am force-stop ${APP}`);
      await woken;
    },
    /** Ends only its process. Android still has what it keeps for the app, such as answers to come. */
    async kill() {
      woken = woken.catch(() => {});
      await shell(`run-as ${APP} sh -c 'kill -9 $(pidof ${APP})'`);
      await woken;
    },
    async open() {
      await shell("input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard");
      await shell(`am start -W -n ${ANDROID_DEBUG_MAIN_ACTIVITY}`);
    },
    async sleep() {
      await shell("input keyevent KEYCODE_HOME; input keyevent KEYCODE_SLEEP");
      await shell("dumpsys battery unplug; dumpsys deviceidle enable");
      await shell("dumpsys deviceidle force-idle deep");
    },
    async wakeUp() {
      await shell(
        "dumpsys deviceidle unforce; dumpsys battery reset; input keyevent KEYCODE_WAKEUP",
      );
    },
    async online(isOn: boolean) {
      const word = isOn ? "enable" : "disable";
      await shell(`svc wifi ${word}; svc data ${word}`);
      await until(
        async () =>
          (await shell("dumpsys connectivity")).includes("Active default network: none") !== isOn,
      );
    },
    /** Every shared file with a hash of what is in it. */
    async everything() {
      const found = await shell(
        `find ${FOLDERS.map((name) => `${SHARED}/${name}`).join(" ")} -type f -not -path '*/.*' -exec md5sum {} + 2>/dev/null || true`,
      );
      return new Map(
        found
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => [line.slice(34).trim(), line.slice(0, 32)] as const),
      );
    },
  };
}
