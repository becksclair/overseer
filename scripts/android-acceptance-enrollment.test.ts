import { expect, test } from "bun:test";
import {
  assertAndroidDeviceInteractiveUnlocked,
  createOneShotEnrollmentPayloadServer,
  parseAndroidCommunicationRoute,
  runAcceptanceCleanup,
} from "./android-acceptance-enrollment.ts";
import { cleanupDisposableAcceptanceResources } from "./android-disposable-acceptance-daemon.ts";

async function lockedAndroidDevice() {
  return {
    text: () =>
      "screenState=SCREEN_STATE_ON\ninteractiveState=INTERACTIVE_STATE_AWAKE\nshowing=true",
  };
}

test("serves an enrollment artifact exactly once without caching", async () => {
  const payload = JSON.stringify({
    version: 1,
    origin: "https://overseer.example/",
    displayName: "Acceptance phone",
    ticket: "t".repeat(48),
    expiresAt: "2099-01-01T00:00:00.000Z",
  });
  const server = createOneShotEnrollmentPayloadServer(payload);
  try {
    const first = await fetch(`http://127.0.0.1:${server.port}/enrollment`);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(await first.text()).toBe(payload);
    expect(server.consumed()).toBe(true);
    const second = await fetch(`http://127.0.0.1:${server.port}/enrollment`);
    expect(second.status).toBe(410);
    expect(await second.text()).toBe("");
  } finally {
    server.close();
  }
});

test("keeps tickets and generated credentials out of instrumentation arguments", async () => {
  const [host, daemon, physical, native] = await Promise.all([
    Bun.file(new URL("./android-acceptance-enrollment.ts", import.meta.url)).text(),
    Bun.file(new URL("./android-disposable-acceptance-daemon.ts", import.meta.url)).text(),
    Bun.file(new URL("./android-gemini-physical-voice-acceptance.ts", import.meta.url)).text(),
    Bun.file(
      new URL(
        "../apps/android/android/app/src/androidTest/java/com/heliasar/overseer/AcceptanceEnrollmentSeedTest.java",
        import.meta.url,
      ),
    ).text(),
  ]);
  expect(host).not.toContain('"-e",\n      "ticket"');
  expect(host).not.toContain('"-e",\n      "credential"');
  expect(host).toContain("ANDROID_SERIAL: options.device");
  expect(host).toContain('"payloadEndpoint"');
  expect(native).toContain("EnrollmentPayload.parse");
  expect(native).toContain('body.put("ticket", enrollment.ticket())');
  expect(native).toContain("new SecureRandom().nextBytes(secret)");
  expect(native).toContain("CredentialEnvelope.pack");
  expect(daemon).toContain('"/v1/android/enrollment-tickets"');
  expect(daemon).toContain("authorization: `Bearer ${controlToken}`");
  expect(daemon).not.toContain("console.log");
  expect(physical).not.toContain("OVERSEER_ANDROID_ENROLLMENT_PAYLOAD");
});

test("attempts every acceptance cleanup before reporting failures", async () => {
  const attempted: string[] = [];
  await expect(
    runAcceptanceCleanup(
      async () => {
        attempted.push("device");
        throw new Error("device unavailable");
      },
      async () => {
        attempted.push("daemon");
      },
    ),
  ).rejects.toThrow("Android acceptance cleanup failed");
  expect(attempted).toEqual(["device", "daemon"]);
});

test("rejects a locked or sleeping physical device before acceptance setup", async () => {
  await expect(assertAndroidDeviceInteractiveUnlocked(lockedAndroidDevice)).rejects.toThrow(
    "awake and unlocked",
  );
  await expect(
    assertAndroidDeviceInteractiveUnlocked(async () => ({
      text: () =>
        "screenState=SCREEN_STATE_ON\ninteractiveState=INTERACTIVE_STATE_AWAKE\nshowing=false",
    })),
  ).resolves.toBeUndefined();
});

test("retains only a closed-vocabulary active Android communication route", () => {
  expect(
    parseAndroidCommunicationRoute(
      "Active communication device: AudioDeviceAttributes: role:output type:speaker addr:",
    ),
  ).toBe("speaker");
  expect(
    parseAndroidCommunicationRoute(
      "Active communication device: AudioDeviceAttributes: role:output type:bt_sco_hs addr:",
    ),
  ).toBe("bt_sco_hs");
  expect(
    parseAndroidCommunicationRoute(
      "Active communication device: AudioDeviceAttributes: role:output type:private_device addr:",
    ),
  ).toBeUndefined();
});

test("preserves disposable binding evidence until every thread deletion succeeds", async () => {
  const attempted: string[] = [];
  const binding = { opencode_session_id: "session-a", directory: "/project" };
  let deletionFails = true;
  const cleanup = () =>
    cleanupDisposableAcceptanceResources({
      async removeRoute() {
        attempted.push("route");
      },
      async stopDaemon() {
        attempted.push("daemon");
      },
      async readBindings() {
        attempted.push("ledger");
        return [binding];
      },
      async deleteThread(value) {
        attempted.push(`thread:${value.opencode_session_id}`);
        if (deletionFails) throw new Error("offline");
      },
      async removeTemporary() {
        attempted.push("temporary");
      },
    });

  await expect(cleanup()).rejects.toThrow("Disposable Android acceptance cleanup failed");
  expect(attempted).toEqual(["route", "daemon", "ledger", "thread:session-a"]);
  deletionFails = false;
  await cleanup();
  expect(attempted).toEqual([
    "route",
    "daemon",
    "ledger",
    "thread:session-a",
    "route",
    "daemon",
    "ledger",
    "thread:session-a",
    "temporary",
  ]);
});
