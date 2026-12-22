import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ANDROID_DEBUG_APPLICATION_ID } from "./android-acceptance-enrollment.ts";
import { silentEmulatorWav } from "./emulator-wav-fixture.ts";

const repositoryRoot = resolve(import.meta.dir, "..");
const emulator = join(
  process.env.ANDROID_SDK_ROOT ?? join(process.env.HOME ?? "", "Android/Sdk"),
  "emulator/emulator",
);

async function command(args: string[]) {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0)
    throw new Error(
      `Acceptance command failed (${JSON.stringify({
        command: args.slice(0, 3),
        code,
        stdout: stdout.slice(-500),
        stderr: stderr.slice(-500),
      })})`,
    );
  return stdout;
}

async function emulatorSerials() {
  const output = await command(["adb", "devices"]);
  return new Set(
    output
      .split("\n")
      .map((line) => line.match(/^(emulator-\d+)\s+device$/)?.[1])
      .filter((serial): serial is string => serial !== undefined),
  );
}

async function runScript(script: string, env: Record<string, string>, failure: string) {
  const child = Bun.spawn(["bun", "run", script], {
    cwd: repositoryRoot,
    env: { ...process.env, ...env },
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await child.exited) !== 0) throw new Error(failure);
}

/**
 * Boot a disposable emulator, install the acceptance APK on it and run one live acceptance there.
 *
 * QEMU's rewindable WAV backend is the production capture source. The fixed length input is
 * rewritten by the acceptance after boot and replayed with `emu avd rewindaudio` for its turn.
 * The app's data and the emulator are removed whether or not the acceptance passes.
 */
export async function runEmulatorAcceptance(options: {
  name: string;
  avd: string;
  inputSeconds?: number;
  installEnv?: Record<string, string>;
  script: string;
  scriptEnv: Record<string, string>;
}) {
  if (!process.env.VOICE_HELIASAR_API_KEY)
    throw new Error("voice.heliasar.com authorization is unavailable");
  const temporary = await mkdtemp(join(tmpdir(), "overseer-android-emulator-"));
  const input = join(temporary, "qemu_in.wav");
  const output = join(temporary, "qemu_out.wav");
  let serial: string | undefined;
  let virtualDevice: Bun.Subprocess<"ignore", "ignore", "pipe"> | undefined;

  try {
    await writeFile(input, silentEmulatorWav(options.inputSeconds), { mode: 0o600 });
    const existing = await emulatorSerials();
    const device = Bun.spawn(
      [
        emulator,
        `@${options.avd}`,
        "-allow-host-audio",
        "-no-boot-anim",
        "-no-snapshot",
        "-read-only",
        "-no-window",
      ],
      {
        cwd: temporary,
        env: { ...process.env, QEMU_AUDIO_DRV: "wav", QEMU_WAV_PATH: output },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    virtualDevice = device;
    let stderrTail = "";
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of device.stderr)
        stderrTail = `${stderrTail}${decoder.decode(chunk, { stream: true })}`.slice(-4_000);
    })();

    const deadline = Date.now() + 120_000;
    while (!serial && Date.now() < deadline) {
      for (const candidate of await emulatorSerials()) {
        if (existing.has(candidate)) continue;
        const booted = (
          await command(["adb", "-s", candidate, "shell", "getprop", "sys.boot_completed"]).catch(
            () => "",
          )
        ).trim();
        if (booted === "1") {
          serial = candidate;
          break;
        }
      }
      if (serial) break;
      if (device.exitCode !== null)
        throw new Error(`Android emulator exited during startup (${stderrTail.slice(-1_000)})`);
      await Bun.sleep(500);
    }
    if (!serial) throw new Error("Android emulator did not finish booting");
    await command(["adb", "-s", serial, "shell", "input", "keyevent", "KEYCODE_WAKEUP"]);
    await command(["adb", "-s", serial, "shell", "wm", "dismiss-keyguard"]);
    await command(["adb", "-s", serial, "shell", "input", "keyevent", "82"]);

    await runScript(
      "android:install",
      {
        ANDROID_SERIAL: serial,
        VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO: "1",
        ...options.installEnv,
        MISE_TRUSTED_CONFIG_PATHS: join(repositoryRoot, "mise.toml"),
      },
      "Android acceptance APK installation failed",
    );
    await runScript(
      options.script,
      {
        ...options.scriptEnv,
        OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV: input,
        OVERSEER_ANDROID_DEVICE: serial,
      },
      `${options.name} emulator acceptance failed`,
    );
  } finally {
    if (serial) {
      const clear = ["shell", "pm", "clear", ANDROID_DEBUG_APPLICATION_ID];
      await command(["adb", "-s", serial, ...clear]).catch(() => undefined);
      await command(["adb", "-s", serial, "emu", "kill"]).catch(() => undefined);
    } else virtualDevice?.kill("SIGTERM");
    const force = setTimeout(() => virtualDevice?.kill("SIGKILL"), 10_000);
    await virtualDevice?.exited.catch(() => undefined);
    clearTimeout(force);
    await rm(temporary, { recursive: true, force: true });
  }
}
