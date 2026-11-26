type Adb = (...args: string[]) => Promise<{ text(): string }>;

export const ANDROID_DEBUG_APPLICATION_ID = "com.heliasar.overseer.dev";
export const ANDROID_DEBUG_TEST_APPLICATION_ID = `${ANDROID_DEBUG_APPLICATION_ID}.test`;
export const ANDROID_DEBUG_MAIN_ACTIVITY = `${ANDROID_DEBUG_APPLICATION_ID}/com.heliasar.overseer.MainActivity`;

const ANDROID_COMMUNICATION_ROUTES = new Set([
  "earpiece",
  "speaker",
  "headset",
  "headphone",
  "bt_sco",
  "bt_sco_hs",
  "bt_a2dp",
  "usb_headset",
  "ble_headset",
]);

export function parseAndroidCommunicationRoute(audioDump: string): string | undefined {
  const route = audioDump.match(/Active communication device:.*?\btype:([a-z0-9_]+)/)?.[1];
  return route && ANDROID_COMMUNICATION_ROUTES.has(route) ? route : undefined;
}

export async function assertAndroidDeviceInteractiveUnlocked(adb: Adb): Promise<void> {
  const policy = (await adb("shell", "dumpsys", "window", "policy")).text();
  const hasInteractiveState = policy.includes("interactiveState=");
  const awake = hasInteractiveState
    ? policy.includes("interactiveState=INTERACTIVE_STATE_AWAKE")
    : policy.includes("screenState=SCREEN_STATE_ON");
  const locked = /\bshowing=true\b/.test(policy);
  if (!awake || locked)
    throw new Error("Android acceptance requires the device to be awake and unlocked");
}

export async function readAndroidCommunicationRoute(adb: Adb): Promise<string> {
  const route = parseAndroidCommunicationRoute((await adb("shell", "dumpsys", "audio")).text());
  if (!route) throw new Error("Android communication route is unavailable");
  return route;
}

export async function runAcceptanceCleanup(
  ...cleanups: Array<(() => Promise<void>) | undefined>
): Promise<void> {
  const failures: unknown[] = [];
  for (const cleanup of cleanups) {
    if (!cleanup) continue;
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "Android acceptance cleanup failed");
}

export function createOneShotEnrollmentPayloadServer(payload: string) {
  let enrollmentPayload: string | undefined = payload;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== "/enrollment" || request.method !== "GET")
        return new Response(null, { status: 404 });
      if (enrollmentPayload === undefined) return new Response(null, { status: 410 });
      const response = new Response(enrollmentPayload, {
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
      enrollmentPayload = undefined;
      return response;
    },
  });
  return {
    port: server.port,
    consumed: () => enrollmentPayload === undefined,
    close() {
      enrollmentPayload = undefined;
      server.stop(true);
    },
  };
}

export async function seedAndroidAcceptanceEnrollment(options: {
  adb: Adb;
  device: string;
  repositoryRoot: string;
  payload: string;
  emulatorLoopback?: boolean;
}): Promise<() => Promise<void>> {
  const parsed = JSON.parse(options.payload) as Record<string, unknown>;
  if (
    parsed.version !== 1 ||
    typeof parsed.origin !== "string" ||
    typeof parsed.displayName !== "string" ||
    typeof parsed.ticket !== "string" ||
    typeof parsed.expiresAt !== "string"
  )
    throw new Error("Invalid Android enrollment artifact");

  const payloadServer = createOneShotEnrollmentPayloadServer(options.payload);
  const reverse = `tcp:${payloadServer.port}`;
  let reverseCreated = false;
  try {
    const gradle = Bun.spawn(
      ["mise", "exec", "--", "./gradlew", ":app:installDebugAndroidTest", "--console=plain"],
      {
        cwd: `${options.repositoryRoot}/apps/android/android`,
        env: {
          ...process.env,
          ANDROID_SERIAL: options.device,
          MISE_TRUSTED_CONFIG_PATHS: `${options.repositoryRoot}/mise.toml`,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    await Promise.all([
      new Response(gradle.stdout).text(),
      new Response(gradle.stderr).text(),
      gradle.exited.then((code) => {
        if (code !== 0) throw new Error("Android acceptance test installation failed");
      }),
    ]);
    await options.adb("reverse", reverse, reverse);
    reverseCreated = true;
    await options.adb("shell", "pm", "clear", ANDROID_DEBUG_APPLICATION_ID);
    const instrumentation = Bun.spawn([
      "adb",
      "-s",
      options.device,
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
      `http://127.0.0.1:${payloadServer.port}/enrollment`,
      ...(options.emulatorLoopback ? ["-e", "emulatorLoopback", "1"] : []),
      `${ANDROID_DEBUG_TEST_APPLICATION_ID}/androidx.test.runner.AndroidJUnitRunner`,
    ]);
    const output = await new Response(instrumentation.stdout).text();
    if ((await instrumentation.exited) !== 0 || !output.includes("OK (1 test)"))
      throw new Error("Android one-time enrollment failed");
    if (!payloadServer.consumed())
      throw new Error("Android did not consume the one-time enrollment artifact");
  } catch (error) {
    await options.adb("shell", "pm", "clear", ANDROID_DEBUG_APPLICATION_ID).catch(() => undefined);
    throw error;
  } finally {
    if (reverseCreated) await options.adb("reverse", "--remove", reverse).catch(() => undefined);
    payloadServer.close();
  }

  let cleaned = false;
  return async () => {
    if (cleaned) return;
    cleaned = true;
    await options
      .adb("shell", "am", "force-stop", ANDROID_DEBUG_APPLICATION_ID)
      .catch(() => undefined);
    await options.adb("shell", "pm", "clear", ANDROID_DEBUG_APPLICATION_ID);
  };
}
