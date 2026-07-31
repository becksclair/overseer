import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repositoryRoot = resolve(import.meta.dir, "..");
const emulator = join(
  process.env.ANDROID_SDK_ROOT ?? join(process.env.HOME ?? "", "Android/Sdk"),
  "emulator/emulator",
);
const avd = process.env.OVERSEER_ANDROID_ACCEPTANCE_AVD ?? "Medium_Phone_API_36.1";
if (process.env.OVERSEER_ANDROID_OPENAI_CODING_EMULATOR_ACCEPTANCE !== "1")
  throw new Error("Set OVERSEER_ANDROID_OPENAI_CODING_EMULATOR_ACCEPTANCE=1");
if (!process.env.VOICE_HELIASAR_API_KEY)
  throw new Error("voice.heliasar.com authorization is unavailable");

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

function silentWav(durationSeconds = 45) {
  const sampleRate = 44_100;
  const samples = sampleRate * durationSeconds;
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1)
      bytes[offset + index] = value.charCodeAt(index);
  };
  text(0, "RIFF");
  view.setUint32(4, bytes.byteLength - 8, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples * 2, true);
  return bytes;
}

const temporary = await mkdtemp(join(tmpdir(), "overseer-android-openai-emulator-"));
const input = join(temporary, "qemu_in.wav");
const output = join(temporary, "qemu_out.wav");
let serial: string | undefined;
let stderrTail = "";
let virtualDevice: ReturnType<typeof Bun.spawn> | undefined;

try {
  await writeFile(input, silentWav(), { mode: 0o600 });
  const existing = await emulatorSerials();
  virtualDevice = Bun.spawn(
    [
      emulator,
      `@${avd}`,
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
  void (async () => {
    const reader = virtualDevice!.stderr.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      stderrTail = `${stderrTail}${new TextDecoder().decode(value)}`.slice(-4_000);
    }
  })();
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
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
    if (virtualDevice.exitCode !== null)
      throw new Error(`Android emulator exited during startup (${stderrTail.slice(-1_000)})`);
    await Bun.sleep(500);
  }
  if (!serial) throw new Error("Android emulator did not finish booting");
  await command(["adb", "-s", serial, "shell", "input", "keyevent", "KEYCODE_WAKEUP"]);
  await command(["adb", "-s", serial, "shell", "wm", "dismiss-keyguard"]);
  await command(["adb", "-s", serial, "shell", "input", "keyevent", "82"]);

  const install = Bun.spawn(["bun", "run", "android:install"], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      ANDROID_SERIAL: serial,
      VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO: "1",
      MISE_TRUSTED_CONFIG_PATHS: join(repositoryRoot, "mise.toml"),
    },
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await install.exited) !== 0) throw new Error("Android acceptance APK installation failed");

  const acceptance = Bun.spawn(["bun", "run", "spike:android-openai-coding"], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      OVERSEER_ANDROID_OPENAI_CODING_ACCEPTANCE: "1",
      OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV: input,
      OVERSEER_ANDROID_DEVICE: serial,
    },
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await acceptance.exited) !== 0)
    throw new Error("Android OpenAI coding emulator acceptance failed");
} finally {
  if (serial) {
    await command(["adb", "-s", serial, "shell", "pm", "clear", "com.heliasar.overseer"]).catch(
      () => undefined,
    );
    await command(["adb", "-s", serial, "emu", "kill"]).catch(() => undefined);
  } else if (virtualDevice) virtualDevice.kill("SIGTERM");
  if (virtualDevice) {
    await Promise.race([virtualDevice.exited, Bun.sleep(10_000)]);
    if (virtualDevice.exitCode === null) virtualDevice.kill("SIGKILL");
    await virtualDevice.exited.catch(() => undefined);
  }
  await rm(temporary, { recursive: true, force: true });
}
