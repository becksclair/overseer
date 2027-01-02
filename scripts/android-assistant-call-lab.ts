/**
 * The real daemon with a pretend voice, for calls that the phone's assistant button starts. It reaches
 * no provider, spends nothing and opens nothing of the owner's: its ledger is in memory.
 *
 *   ANDROID_SERIAL=emulator-5554 bun test ./scripts/android-assistant-call-lab.ts
 *
 * Without a call, an app behind another one is woken. To see that, turn Wi-Fi and mobile data off
 * before you open the app: `adb shell svc wifi disable`, `adb shell svc data disable`.
 *
 * It enrolls the debug app of `ANDROID_SERIAL` and then serves until it is stopped. While it runs:
 *
 *   curl localhost:8931/state                                         the calls, their audio and connections
 *   curl localhost:8931/say -d '{"role":"assistant","text":"Hello"}'  one turn of the transcript
 *   curl localhost:8931/hangup                                        she ends the call by voice
 *   curl localhost:8931/ask                                           she starts a request in the call
 *   curl localhost:8931/finish                                        and ends it
 *   curl localhost:8931/act -d '{"tool":"open_link","args":{"url":"https://example.org/"}}'
 *                                                                     a tool in the latest request, also a typed one
 *   curl localhost:8931/told                                          what the voice was told, silently or to speak on
 *
 * Its camera works too, and `take_photo` with it. An emulator shows it people with
 * `-camera-back imagefile:<jpg>`.
 */
import { test } from "bun:test";
import type { OperatorDispatchContext } from "../packages/operator-contract/src/index.ts";
import { OpenAiLiveGateway } from "../packages/provider-openai/src/index.ts";
import { FakeSocket } from "../packages/provider-openai/src/gateway-fixture.ts";
import { FakeOperator, managerFor, operatorFinish } from "../apps/control/src/runtime-fixture.ts";
import { BRAIN_PROJECT_ID } from "../apps/control/src/operator-drivers.ts";
import { createOperatorRuntime } from "../apps/control/src/runtime.ts";
import { AndroidHandoffs } from "../apps/control/src/android-handoffs.ts";
import { PhotoFramingNotes } from "../apps/control/src/camera-framing.ts";
import { CameraSessions } from "../apps/control/src/camera-sessions.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { PhoneFiles } from "../apps/control/src/phone-files.ts";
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
  const camera = new CameraSessions({
    note: (sessionId, note) => gateway.noteCamera(sessionId, note),
    providerSessionId: () => calls.at(-1)?.id,
  });
  const photoFraming = new PhotoFramingNotes({
    note: (sessionId, text) => gateway.noteFraming(sessionId, text),
    cue: (sessionId, text) => gateway.cueFraming(sessionId, text),
    locale: () => "en",
  });
  let tools: OperatorDispatchContext["tools"];
  /** The one that got the latest request. */
  let asked: FakeOperator | undefined;
  const operators = new Map<string, FakeOperator>();
  const operatorOf = (threadId: string) => {
    const known = operators.get(threadId);
    if (known) return known;
    const operator = new FakeOperator(threadId);
    operators.set(threadId, operator);
    operator.target.projectId = BRAIN_PROJECT_ID;
    const dispatch = operator.dispatch.bind(operator);
    operator.dispatch = async (action, context) => {
      tools = context?.tools ?? tools;
      asked = operator;
      const result = await dispatch(action, context);
      if (action.kind === "abort")
        setImmediate(() => operatorFinish(operator, crypto.randomUUID()));
      return result;
    };
    return operator;
  };
  const runtime: Awaited<ReturnType<typeof createOperatorRuntime>> = await createOperatorRuntime({
    port: DAEMON,
    ledger,
    operators: Object.assign(managerFor(new FakeOperator()), {
      projectId: BRAIN_PROJECT_ID,
      create: async (session: string, generation: number) => operatorOf(`${session}-${generation}`),
      bind: async ({ threadId }: { threadId: string }) => operatorOf(threadId),
    }),
    openAiRealtime: gateway,
    camera,
    photoFraming,
    // There is no push here. Work that Android holds for a network runs as soon as it has one.
    phoneFiles: new PhoneFiles(
      ledger.database,
      () => false,
      async () => void (await adb("shell", "svc", "wifi", "enable")),
    ),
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
    error: (failure) => new Response(failure.message, { status: 500 }),
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const call = calls.at(-1);
      if (pathname === "/state")
        return Response.json({
          media: await ask("/state"),
          connections: connections(),
        });
      if (pathname === "/act") {
        if (!tools) return new Response("There was no request yet", { status: 409 });
        const { tool, args } = (await request.json()) as { tool: string; args: unknown };
        // Whoever breaks off the request stops the tool, as an owner who takes it back.
        const use = { toolCallId: crypto.randomUUID(), signal: request.signal };
        return Response.json(await tools.invoke(tool, args, use));
      }
      if (pathname === "/finish") {
        if (!asked) return new Response("There was no request yet", { status: 409 });
        const { threadId } = asked.target;
        const id = crypto.randomUUID();
        asked.emit({
          kind: "assistant-text",
          eventId: id,
          threadId,
          messageID: id,
          text: "Done",
          finalized: true,
        });
        operatorFinish(asked, crypto.randomUUID());
        return Response.json({});
      }
      if (!call?.sideband) return new Response("There was no call yet", { status: 409 });
      if (pathname === "/told")
        return Response.json(
          call.sideband.sent
            .filter(({ type }) => /^session\.(thinking|commentary)\.append$/u.test(`${type}`))
            .map(({ type, content }) => ({ type, content })),
        );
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
      if (pathname === "/ask") {
        await runtime.handleOpenAiFunctionCall({
          voiceSessionId: connections().at(-1)!.session,
          providerSessionId: call.id,
          providerCallId: crypto.randomUUID(),
          name: "delegate_to_operator",
          instruction: "Lab request",
        });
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
    new AndroidHandoffs(ledger.database).register(deviceId, deviceId);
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
      "READ_SMS",
      "READ_CONTACTS",
      "READ_MEDIA_IMAGES",
      "READ_MEDIA_VIDEO",
      "ACCESS_MEDIA_LOCATION",
      "CAMERA",
    ])
      await adb(
        "shell",
        "pm",
        "grant",
        ANDROID_DEBUG_APPLICATION_ID,
        `android.permission.${permission}`,
      );
    // Clearing the app ends Android's connection to its assistant service. A new choice brings it back.
    for (const change of ["remove-role-holder", "add-role-holder"])
      await adb(
        "shell",
        "cmd",
        "role",
        change,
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
