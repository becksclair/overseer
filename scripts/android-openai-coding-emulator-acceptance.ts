import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { ANDROID_DEBUG_APPLICATION_ID } from "./android-acceptance-enrollment.ts";
import { silentEmulatorWav } from "./emulator-wav-fixture.ts";

const repositoryRoot = resolvePath(import.meta.dir, "..");
const emulator = join(
  process.env.ANDROID_SDK_ROOT ?? join(process.env.HOME ?? "", "Android/Sdk"),
  "emulator/emulator",
);
const avd = process.env.OVERSEER_ANDROID_ACCEPTANCE_AVD ?? "Pixel_9a";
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

async function availablePort() {
  const server = createServer();
  await new Promise<void>((accept, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", accept);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not reserve a gRPC port");
  await new Promise<void>((accept, reject) =>
    server.close((error) => (error ? reject(error) : accept())),
  );
  return address.port;
}

async function emulatorGrpcToken(pid: number) {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (!runtime) throw new Error("XDG_RUNTIME_DIR is unavailable for emulator discovery");
  const discoveryPaths = [
    join(runtime, "avd/running", `pid_${pid}.ini`),
    join(runtime, "avd/running", `pid_${pid}_info.ini`),
  ];
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    for (const discovery of discoveryPaths) {
      const contents = await readFile(discovery, "utf8").catch(() => "");
      const token = contents
        .split(/\r?\n/)
        .find((line) => line.startsWith("grpc.token="))
        ?.slice("grpc.token=".length);
      if (token) return token;
    }
    await Bun.sleep(100);
  }
  throw new Error("Android Emulator gRPC token was not published");
}

const temporary = await mkdtemp(join(tmpdir(), "overseer-android-openai-emulator-"));
const input = join(temporary, "qemu_in.wav");
const output = join(temporary, "qemu_out.wav");
const audioSocket = join(temporary, "microphone.sock");
const grpcPort = await availablePort();
let serial: string | undefined;
let stderrTail = "";
let virtualDevice: ReturnType<typeof Bun.spawn> | undefined;

try {
  // The headless emulator still needs a functioning audio backend before the
  // gRPC microphone can replace its input stream. Its default Pulse backend is
  // not available in the acceptance environment.
  await writeFile(input, silentEmulatorWav(45), { mode: 0o600 });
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
      "-grpc",
      String(grpcPort),
      "-grpc-use-token",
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
  if (!virtualDevice.pid) throw new Error("Android emulator process ID is unavailable");
  const grpcToken = await emulatorGrpcToken(virtualDevice.pid);
  await command(["adb", "-s", serial, "shell", "input", "keyevent", "KEYCODE_WAKEUP"]);
  await command(["adb", "-s", serial, "shell", "wm", "dismiss-keyguard"]);
  await command(["adb", "-s", serial, "shell", "input", "keyevent", "82"]);

  const install = Bun.spawn(["bun", "run", "android:install"], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      ANDROID_SERIAL: serial,
      VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO: "1",
      VITE_OVERSEER_ANDROID_ACCEPTANCE_OPENAI_SENDONLY:
        process.env.OVERSEER_ANDROID_OPENAI_SENDONLY_DIAGNOSTIC ?? "0",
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
      OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_GRPC: `127.0.0.1:${grpcPort}`,
      OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_AUDIO_SOCKET: audioSocket,
      OVERSEER_EMULATOR_GRPC_TOKEN: grpcToken,
      OVERSEER_ANDROID_DEVICE: serial,
    },
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await acceptance.exited) !== 0)
    throw new Error("Android OpenAI coding emulator acceptance failed");
} finally {
  if (serial) {
    await command([
      "adb",
      "-s",
      serial,
      "shell",
      "pm",
      "clear",
      ANDROID_DEBUG_APPLICATION_ID,
    ]).catch(() => undefined);
    await command(["adb", "-s", serial, "emu", "kill"]).catch(() => undefined);
  } else if (virtualDevice) virtualDevice.kill("SIGTERM");
  if (virtualDevice) {
    await Promise.race([virtualDevice.exited, Bun.sleep(10_000)]);
    if (virtualDevice.exitCode === null) virtualDevice.kill("SIGKILL");
    await virtualDevice.exited.catch(() => undefined);
  }
  await rm(temporary, { recursive: true, force: true });
}
