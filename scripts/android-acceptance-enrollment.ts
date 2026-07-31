type Adb = (...args: string[]) => Promise<{ text(): string }>;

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
      [
        "mise",
        "exec",
        "java@21",
        "--",
        "./gradlew",
        ":app:installDebugAndroidTest",
        "--console=plain",
      ],
      {
        cwd: `${options.repositoryRoot}/apps/android/android`,
        env: {
          ...process.env,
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
    await options.adb("shell", "pm", "clear", "com.heliasar.overseer");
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
      "com.heliasar.overseer.test/androidx.test.runner.AndroidJUnitRunner",
    ]);
    const output = await new Response(instrumentation.stdout).text();
    if ((await instrumentation.exited) !== 0 || !output.includes("OK (1 test)"))
      throw new Error("Android one-time enrollment failed");
    if (!payloadServer.consumed())
      throw new Error("Android did not consume the one-time enrollment artifact");
  } catch (error) {
    await options.adb("shell", "pm", "clear", "com.heliasar.overseer").catch(() => undefined);
    throw error;
  } finally {
    if (reverseCreated) await options.adb("reverse", "--remove", reverse).catch(() => undefined);
    payloadServer.close();
  }

  let cleaned = false;
  return async () => {
    if (cleaned) return;
    cleaned = true;
    await options.adb("shell", "am", "force-stop", "com.heliasar.overseer").catch(() => undefined);
    await options.adb("shell", "pm", "clear", "com.heliasar.overseer");
  };
}
