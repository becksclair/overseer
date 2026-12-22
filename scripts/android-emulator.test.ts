import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { temporaryDirectories } from "../packages/test-support/src/index.ts";

const directories = temporaryDirectories("overseer-emulator-test-");
afterEach(directories.clean);

const runners = {
  gemini: {
    file: "android-gemini-emulator-voice-acceptance.ts",
    gate: "OVERSEER_ANDROID_GEMINI_EMULATOR_ACCEPTANCE",
    avd: "@Medium_Phone_API_36.1",
    inputBytes: 44 + 44_100 * 2 * 30,
    acceptance: "run spike:android-gemini-physical",
    enables: "OVERSEER_ANDROID_GEMINI_PHYSICAL_ACCEPTANCE=1",
    failure: "Android Gemini emulator acceptance failed",
  },
  openai: {
    file: "android-openai-coding-emulator-acceptance.ts",
    gate: "OVERSEER_ANDROID_OPENAI_CODING_EMULATOR_ACCEPTANCE",
    avd: "@Pixel_9a",
    inputBytes: 44 + 44_100 * 2 * 45,
    acceptance: "run spike:android-openai-coding",
    enables: "OVERSEER_ANDROID_OPENAI_CODING_ACCEPTANCE=1",
    failure: "Android OpenAI coding emulator acceptance failed",
  },
};

/** Runs a launcher with stand-ins for adb, the emulator and bun that log how they were called. */
async function launch(runner: (typeof runners)["gemini"], fails = "nothing") {
  const root = directories.make();
  const temporary = join(root, "tmp");
  const log = join(root, "log");
  const pid = join(root, "pid");
  const stubs = {
    "bin/adb": `echo "adb $*" >> "${log}"
      if [ "$1" = devices ]; then
        printf 'emulator-5554\\tdevice\\n'
        [ "$FAILS" = discovery ] && { echo "adb is broken" >&2; exit 5; }
        [ -f "${pid}" ] && printf 'emulator-5556\\tdevice\\n'
      fi
      case "$*" in
        *getprop*) echo 1 ;;
        *"emu kill") kill "$(cat "${pid}")" ;;
      esac
      exit 0`,
    "emulator/emulator": `echo "emulator $1 $QEMU_AUDIO_DRV $(($(wc -c < qemu_in.wav)))" >> "${log}"
      echo "output $QEMU_WAV_PATH from $PWD" >> "${log}"
      [ "$FAILS" = boot ] && { echo "no such device" >&2; exit 3; }
      echo $$ > "${pid}.new" && mv "${pid}.new" "${pid}"
      exec sleep 30`,
    "bin/bun": `echo "bun $*" >> "${log}"
      env | grep -E '^(ANDROID_SERIAL|VITE_OVERSEER|OVERSEER_ANDROID)' | sort >> "${log}"
      case "$FAILS $*" in "install "*install | "acceptance "*spike*) exit 4 ;; esac
      exit 0`,
  };
  await mkdir(temporary);
  for (const [name, script] of Object.entries(stubs)) {
    const path = join(root, name);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, `#!/bin/sh\n${script}\n`);
    await chmod(path, 0o755);
  }

  const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, runner.file)], {
    env: {
      PATH: `${join(root, "bin")}:/usr/bin:/bin`,
      HOME: root,
      TMPDIR: temporary,
      ANDROID_SDK_ROOT: root,
      VOICE_HELIASAR_API_KEY: "stub",
      [runner.gate]: "1",
      FAILS: fails,
    },
    stdout: "ignore",
    stderr: "pipe",
  });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  const alive = () => {
    try {
      return process.kill(Number(readFileSync(pid, "utf8")), 0);
    } catch {
      return false;
    }
  };
  return {
    code,
    stderr,
    calls: readFileSync(log, "utf8").trim().split("\n"),
    emulatorAlive: existsSync(pid) && alive(),
    leftovers: readdirSync(temporary),
  };
}

test.each(Object.values(runners))(
  "$file boots its own emulator, installs, runs the live acceptance and cleans up",
  async (runner) => {
    const result = await launch(runner);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);

    const { calls } = result;
    expect(calls).toContain(`emulator ${runner.avd} wav ${runner.inputBytes}`);
    // The spoken reply is recorded beside the input, in the folder that is removed afterwards.
    expect(calls.join("\n")).toMatch(/^output (\S+)\/qemu_out\.wav from \S*\1$/mu);
    const install = calls.indexOf("bun run android:install");
    const acceptance = calls.indexOf(`bun ${runner.acceptance}`);
    expect(install).toBeGreaterThan(calls.indexOf("adb -s emulator-5556 shell input keyevent 82"));
    expect(acceptance).toBeGreaterThan(install);
    expect(calls.slice(install, acceptance)).toContain("ANDROID_SERIAL=emulator-5556");
    expect(calls.slice(install, acceptance)).toContain("VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO=1");
    expect(calls.slice(acceptance)).toContain(runner.enables);
    expect(calls.slice(acceptance)).toContain("OVERSEER_ANDROID_DEVICE=emulator-5556");
    expect(calls.slice(acceptance).join("\n")).toMatch(/_EMULATOR_WAV=\S+qemu_in\.wav/);

    // The emulator that was already running is never touched.
    expect(calls.filter((call) => call.includes("emulator-5554"))).toEqual([]);
    expect(calls.at(-1)).toBe("adb -s emulator-5556 emu kill");
    expect(result.emulatorAlive).toBe(false);
    expect(result.leftovers).toEqual([]);
  },
);

test.each(
  Object.values(runners).flatMap((runner) => [
    { file: runner.file, runner, fails: "discovery", message: "adb is broken" },
    { file: runner.file, runner, fails: "boot", message: "exited during startup (no such device" },
    { file: runner.file, runner, fails: "install", message: "APK installation failed" },
    { file: runner.file, runner, fails: "acceptance", message: runner.failure },
  ]),
)("$file reports a failed $fails and leaves nothing behind", async (scenario) => {
  const result = await launch(scenario.runner, scenario.fails);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(scenario.message);
  expect(result.emulatorAlive).toBe(false);
  expect(result.leftovers).toEqual([]);
});
