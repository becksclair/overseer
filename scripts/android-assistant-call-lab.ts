/**
 * The real daemon with a pretend voice, for calls that the phone's assistant button starts. It reaches
 * no provider, spends nothing and opens nothing of the owner's: its ledger is in memory.
 *
 *   ANDROID_SERIAL=emulator-5554 bun test ./scripts/android-assistant-call-lab.ts
 *
 * It enrolls the debug app of `ANDROID_SERIAL` and then serves until it is stopped. While it runs:
 *
 *   curl localhost:8931/state                                         the calls, their audio and connections
 *   curl localhost:8931/say -d '{"role":"assistant","text":"Hello"}'  one turn of the transcript
 *   curl localhost:8931/hangup                                        she ends the call by voice
 */
import { test } from "bun:test";
import { OpenAiLiveGateway } from "../packages/provider-openai/src/index.ts";
import { FakeSocket } from "../packages/provider-openai/src/gateway-fixture.ts";
import { FakeOperator, managerFor } from "../apps/control/src/runtime-fixture.ts";
import { createOperatorRuntime } from "../apps/control/src/runtime.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import {
  ANDROID_DEBUG_APPLICATION_ID,
  ANDROID_DEBUG_TEST_APPLICATION_ID,
} from "./android-acceptance-enrollment.ts";

const device = process.env.ANDROID_SERIAL;
if (!device || !/^emulator-\d+$/.test(device))
  throw new Error("Set ANDROID_SERIAL to an emulator. This clears the debug app on it.");
const DAEMON = 8930;
const LAB = 8931;
const VOICE = 8932;
const adb = (...args: string[]) => Bun.$`adb -s ${device} ${args}`.text();

const isSdp = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith("v=0");

test("assistant call lab", async () => {
  const voice = Bun.spawn(
    ["uv", "run", "--script", `${import.meta.dir}/android-assistant-call-voice.py`, String(VOICE)],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  // Its only line says that it listens. The output ends without it when it could not start.
  if ((await voice.stdout.getReader().read()).done) throw new Error("The pretend voice stopped");
  const ask = async (path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${VOICE}${path}`, {
      ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`The pretend voice answered ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  };

  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  const calls: { id: string; sideband?: FakeSocket; saidMs: number }[] = [];
  const answer = async (url: unknown, init?: RequestInit) => {
    if (!String(url).endsWith("/v1/live/sessions"))
      return Response.json({ error: { message: "The lab has no judges" } }, { status: 503 });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const sdp = [body.sdp, ...Object.values((body.transport ?? {}) as object)].find(isSdp);
    const id = `live_lab_${calls.length + 1}`;
    calls.push({ id, saidMs: 0 });
    return Response.json({
      session: { id },
      transport: { sdp: (await ask("/offer", { call: id, sdp })).sdp },
    });
  };
  const gateway = new OpenAiLiveGateway({
    apiKey: "lab",
    onFunctionCall: () => {},
    onTurn: (turn) => runtime.recordVoiceTurn(turn),
    fetch: Object.assign(answer, fetch) as typeof fetch,
    socketFactory: async () => {
      const sideband = new FakeSocket();
      calls.at(-1)!.sideband = sideband;
      setImmediate(() => {
        sideband.onopen?.();
        sideband.emit({ type: "session.started" });
      });
      return sideband;
    },
  });
  const runtime: Awaited<ReturnType<typeof createOperatorRuntime>> = await createOperatorRuntime({
    port: DAEMON,
    ledger,
    operators: managerFor(new FakeOperator()),
    openAiRealtime: gateway,
    authenticate(request) {
      const authorization = request.headers.get("authorization");
      const enrolled = authorization?.startsWith("Bearer ")
        ? ledger.authenticateAndroidDevice(authorization.slice("Bearer ".length))
        : undefined;
      return enrolled ? { kind: "device" as const, deviceId: enrolled.deviceId } : false;
    },
  });

  const connections = () =>
    ledger.database
      .query<{ session: string; epoch: number }, []>(
        "SELECT session_id AS session, connection_epoch AS epoch FROM sessions ORDER BY rowid",
      )
      .all();
  const lab = Bun.serve({
    hostname: "127.0.0.1",
    port: LAB,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const call = calls.at(-1);
      if (pathname === "/state")
        return Response.json({
          media: await ask("/state"),
          connections: connections(),
        });
      if (!call?.sideband) return new Response("There was no call yet", { status: 409 });
      if (pathname === "/say") {
        // The gateway keeps a turn until a judge has read it, and the lab has none.
        const { role, text } = (await request.json()) as {
          role: "user" | "assistant";
          text: string;
        };
        const said = { startMs: (call.saidMs += 1_000), sources: [], role, text };
        const voiceSessionId = connections().at(-1)!.session;
        runtime.recordVoiceTurn({ ...said, voiceSessionId, providerSessionId: call.id });
        return Response.json({});
      }
      if (pathname === "/hangup") {
        // What the daemon tells the phone when her goodbye has been heard. The session ends with it.
        const { session, epoch } = connections().at(-1)!;
        runtime.broadcastVoiceCallEnded(session, { connectionEpoch: epoch, reason: "Goodbye" });
        await ask("/close", { call: call.id });
        return Response.json({});
      }
      return new Response("Unknown", { status: 404 });
    },
  });

  try {
    await adb("reverse", `tcp:${DAEMON}`, `tcp:${DAEMON}`);
    await adb("shell", "pm", "clear", ANDROID_DEBUG_APPLICATION_ID);
    const deviceId = crypto.randomUUID();
    const credential = `lab-${crypto.randomUUID()}-${crypto.randomUUID()}`;
    const displayName = "Assistant call lab";
    const { payload } = ledger.createAndroidEnrollmentTicket({
      origin: "https://lab.invalid/",
      displayName,
    });
    const { ticket } = JSON.parse(payload) as { ticket: string };
    ledger.enrollAndroidDevice({ ticket, deviceId, displayName, credential });
    const seeded = await adb(
      "shell",
      "am",
      "instrument",
      "-w",
      "-e",
      "class",
      "com.heliasar.overseer.AcceptanceEnrollmentSeedTest",
      "-e",
      "overseerLifecycleAcceptance",
      "1",
      "-e",
      "origin",
      `http://127.0.0.1:${DAEMON}/`,
      "-e",
      "deviceId",
      deviceId,
      "-e",
      "displayName",
      "Lab",
      "-e",
      "credential",
      credential,
      `${ANDROID_DEBUG_TEST_APPLICATION_ID}/androidx.test.runner.AndroidJUnitRunner`,
    );
    if (!seeded.includes("OK (")) throw new Error(`The app was not enrolled: ${seeded}`);
    for (const permission of [
      "RECORD_AUDIO",
      "POST_NOTIFICATIONS",
      "ACCESS_FINE_LOCATION",
      "ACCESS_COARSE_LOCATION",
      "ACTIVITY_RECOGNITION",
      "ACCESS_BACKGROUND_LOCATION",
    ])
      await adb(
        "shell",
        "pm",
        "grant",
        ANDROID_DEBUG_APPLICATION_ID,
        `android.permission.${permission}`,
      );
    await adb(
      "shell",
      "cmd",
      "role",
      "add-role-holder",
      "android.app.role.ASSISTANT",
      ANDROID_DEBUG_APPLICATION_ID,
    );
    console.log("The lab is ready.");
    await new Promise<void>((resolve) => {
      process.once("SIGINT", () => resolve());
      process.once("SIGTERM", () => resolve());
    });
  } finally {
    await lab.stop(true);
    voice.kill();
    await runtime.close();
    ledger.close();
    await adb("reverse", "--remove", `tcp:${DAEMON}`).catch(() => undefined);
  }
}, 7_200_000);
