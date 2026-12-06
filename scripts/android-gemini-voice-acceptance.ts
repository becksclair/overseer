import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANDROID_DEBUG_APPLICATION_ID,
  ANDROID_DEBUG_MAIN_ACTIVITY,
} from "./android-acceptance-enrollment.ts";
import { onlineTextThreadReady } from "./android-acceptance-ui.ts";
import { resolveVoiceFixtureService } from "./voice-fixture-service.ts";

type CaptureCounts = {
  nativeCallbacks: number;
  continuousAttempts: number;
  continuousForwarded: number;
  continuousBlocked: number;
  fixtureForwarded: number;
  fixtureBlocked: number;
  forwardFailures: number;
};
const device = process.env.OVERSEER_ANDROID_DEVICE;
if (process.env.OVERSEER_ANDROID_GEMINI_ACCEPTANCE !== "1" || !device)
  throw new Error("Set OVERSEER_ANDROID_GEMINI_ACCEPTANCE=1 and OVERSEER_ANDROID_DEVICE");

const discovery = await resolveVoiceFixtureService();

const temporary = await mkdtemp(join(tmpdir(), "overseer-android-gemini-"));
const adb = (...args: string[]) => Bun.$`adb -s ${device} ${args}`.quiet();
let forwarded = false;
let requestId = 0;
let socket: WebSocket | undefined;
let result:
  | {
      turns: number;
      speakingCycles: number;
      fixtureChunks: number[];
      capturePath: boolean;
      durableTaskCompleted: boolean;
      continuousCapture: boolean;
      captureCounts: CaptureCounts;
      checkpointReconnect: boolean;
      retainedContent: boolean;
    }
  | undefined;
let cleanupConfirmed = false;

async function speech(text: string, name: string): Promise<string[]> {
  const wav = join(temporary, `${name}.wav`);
  const pcm = join(temporary, `${name}.pcm`);
  const response = await fetch(`${discovery.openai_base_url}/audio/speech`, {
    method: "POST",
    headers: { authorization: `Bearer ${discovery.token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o-mini-tts", input: text, response_format: "wav" }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Speech fixture generation failed (${response.status})`);
  await writeFile(wav, Buffer.from(await response.arrayBuffer()));
  const conversion = Bun.spawn([
    "ffmpeg",
    "-loglevel",
    "error",
    "-y",
    "-i",
    wav,
    "-ar",
    "48000",
    "-ac",
    "1",
    "-f",
    "s16le",
    pcm,
  ]);
  if ((await conversion.exited) !== 0) throw new Error("Speech fixture conversion failed");
  const bytes = await readFile(pcm);
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 9_600)
    chunks.push(bytes.subarray(offset, offset + 9_600).toString("base64"));
  return chunks;
}

async function evaluate(connection: WebSocket, expression: string): Promise<any> {
  const value = await protocol(connection, "Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (value.result?.exceptionDetails) throw new Error("WebView evaluation failed");
  return value.result?.result?.value;
}

async function protocol(connection: WebSocket, method: string, params: unknown): Promise<any> {
  const id = ++requestId;
  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("WebView evaluation timed out")), 90_000);
    const listener = (event: MessageEvent) => {
      const value = JSON.parse(String(event.data));
      if (value.id !== id) return;
      clearTimeout(timeout);
      connection.removeEventListener("message", listener);
      if (value.error) reject(new Error("WebView protocol command failed"));
      else resolve(value);
    };
    connection.addEventListener("message", listener);
    connection.send(
      JSON.stringify({
        id,
        method,
        params,
      }),
    );
  });
}

try {
  const [first, second, third] = await Promise.all([
    speech("Say hello and briefly identify yourself.", "turn-one"),
    speech(
      "Use your delegate to operator tool now. Ask the operator to return exactly the word BUN without using any tools, then speak the result.",
      "turn-two",
    ),
    speech("Now say goodbye in one short sentence.", "turn-three"),
  ]);
  await adb("shell", "am", "force-stop", ANDROID_DEBUG_APPLICATION_ID);
  await adb("shell", "am", "start", "-n", ANDROID_DEBUG_MAIN_ACTIVITY);
  await Bun.sleep(1_000);
  const pid = (await adb("shell", "pidof", ANDROID_DEBUG_APPLICATION_ID)).text().trim();
  if (!/^\d+$/.test(pid)) throw new Error("Android app is not running");
  await adb("forward", "tcp:9223", `localabstract:webview_devtools_remote_${pid}`);
  forwarded = true;
  const targets = (await (await fetch("http://127.0.0.1:9223/json")).json()) as Array<{
    webSocketDebuggerUrl?: string;
  }>;
  const target = targets.find((item) => item.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
  if (!target) throw new Error("Android WebView debug target is unavailable");
  const debugSocket = new WebSocket(target);
  socket = debugSocket;
  await new Promise<void>((resolve, reject) => {
    debugSocket.addEventListener("open", () => resolve(), { once: true });
    debugSocket.addEventListener("error", () => reject(new Error("WebView debug socket failed")), {
      once: true,
    });
  });
  let activeTurn = 0;
  const inject = async (chunks: string[]) => {
    const encoded = JSON.stringify(chunks);
    try {
      await evaluate(
        debugSocket,
        `window.overseerAndroidAcceptance.injectCapturePcm16(${encoded}, 48000)`,
      );
    } catch {
      const snapshot = (await evaluate(
        debugSocket,
        `(() => {
          const fixture = window.overseerAndroidAcceptance;
          if (!fixture)
            return { available: false, states: [], eventCounts: {}, durableEventCounts: {} };
          const eventCounts = {};
          for (const kind of fixture.providerEvents) eventCounts[kind] = (eventCounts[kind] ?? 0) + 1;
          const durableEventCounts = {};
          for (const kind of fixture.durableEvents)
            durableEventCounts[kind] = (durableEventCounts[kind] ?? 0) + 1;
          return { available: true, states: fixture.states, eventCounts, durableEventCounts };
        })()`,
      )) as {
        available: boolean;
        states: string[];
        eventCounts: Record<string, number>;
        durableEventCounts: Record<string, number>;
      };
      throw new Error(
        `Android Gemini fixture injection failed (${JSON.stringify({ turn: activeTurn, ...snapshot })})`,
      );
    }
  };
  if (!(await evaluate(socket, "Boolean(window.overseerAndroidAcceptance)"))) {
    const controlsReadyEnd = Date.now() + 30_000;
    while (Date.now() < controlsReadyEnd) {
      if (
        await evaluate(
          socket,
          `(() => {
            const provider = document.querySelector("#new-provider");
            const voiceToggle = document.querySelector("#voice-toggle");
            return (
              provider instanceof HTMLSelectElement &&
              Array.from(provider.options).some((option) => option.value === "gemini") &&
              voiceToggle instanceof HTMLButtonElement &&
              !voiceToggle.disabled
            );
          })()`,
        )
      )
        break;
      await Bun.sleep(100);
    }
    await evaluate(
      socket,
      `(() => {
        const provider = document.querySelector("#new-provider");
        const voiceToggle = document.querySelector("#voice-toggle");
        if (
          !(provider instanceof HTMLSelectElement) ||
          !Array.from(provider.options).some((option) => option.value === "gemini") ||
          !(voiceToggle instanceof HTMLButtonElement) ||
          voiceToggle.disabled
        )
          throw new Error("Android voice controls are unavailable");
        provider.value = "gemini";
        voiceToggle.click();
      })()`,
    );
    const startupEnd = Date.now() + 45_000;
    while (Date.now() < startupEnd) {
      if (
        await evaluate(
          socket,
          'Boolean(window.overseerAndroidAcceptance?.states.includes("listening"))',
        )
      )
        break;
      await Bun.sleep(100);
    }
    if (!(await evaluate(socket, "Boolean(window.overseerAndroidAcceptance)")))
      throw new Error("Android Gemini acceptance host did not become ready");
  }
  const captureReady = (await evaluate(
    socket,
    "window.overseerAndroidAcceptance.captureReady()",
  )) as { trackLive: boolean; contextRunning: boolean; processorAttached: boolean };
  if (!captureReady.trackLive || !captureReady.contextRunning || !captureReady.processorAttached)
    throw new Error("Android Gemini physical capture path is not ready");
  await evaluate(socket, "window.overseerAndroidAcceptance.startContinuousCapture(48000)");
  const captureCounts = async () =>
    (await evaluate(socket!, "window.overseerAndroidAcceptance.captureCounts()")) as CaptureCounts;
  const requireContinuousProgress = async (after: number, phase: string) => {
    const deadline = Date.now() + 5_000;
    let counts = await captureCounts();
    while (Date.now() < deadline && counts.continuousForwarded <= after) {
      await Bun.sleep(100);
      counts = await captureCounts();
    }
    if (counts.continuousForwarded <= after)
      throw new Error(`Android Gemini continuous capture stalled during ${phase}`);
    return counts;
  };
  await Bun.sleep(500);
  let observedCapture = await captureCounts();
  if (
    observedCapture.nativeCallbacks < 1 ||
    observedCapture.continuousAttempts < 1 ||
    observedCapture.continuousForwarded < 1
  )
    throw new Error("Android Gemini live capture callbacks did not reach the provider seam");
  const waitForCycle = async (stateStart: number, eventStart: number, timeoutMs: number) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const states = (await evaluate(
        debugSocket,
        `window.overseerAndroidAcceptance.states.slice(${stateStart})`,
      )) as string[];
      const speaking = states.indexOf("speaking");
      const released = (await evaluate(
        debugSocket,
        `window.overseerAndroidAcceptance.providerEvents.slice(${eventStart}).includes("turn-released")`,
      )) as boolean;
      if (speaking >= 0 && states.slice(speaking + 1).includes("listening") && released) return;
      await Bun.sleep(100);
    }
    const providerEvents = (await evaluate(
      debugSocket,
      "window.overseerAndroidAcceptance.providerEvents",
    )) as string[];
    const counts = Object.fromEntries(
      [...new Set(providerEvents)].map((kind) => [
        kind,
        providerEvents.filter((event) => event === kind).length,
      ]),
    );
    throw new Error(
      `Android Gemini speaking cycle timed out (${JSON.stringify({ turn: activeTurn, counts })})`,
    );
  };
  let stateStart = (await evaluate(
    socket,
    "window.overseerAndroidAcceptance.states.length",
  )) as number;
  let eventStart = (await evaluate(
    socket,
    "window.overseerAndroidAcceptance.providerEvents.length",
  )) as number;
  activeTurn = 1;
  await inject(first);
  await waitForCycle(stateStart, eventStart, 45_000);
  observedCapture = await requireContinuousProgress(
    observedCapture.continuousForwarded,
    "turn-one recovery",
  );
  const checkpointEnd = Date.now() + 20_000;
  while (Date.now() < checkpointEnd) {
    if (await evaluate(socket, "window.overseerAndroidAcceptance.hasSafeCheckpoint()")) break;
    await Bun.sleep(100);
  }
  if (!(await evaluate(socket, "window.overseerAndroidAcceptance.hasSafeCheckpoint()")))
    throw new Error("Android Gemini did not publish a safe resumption checkpoint");
  stateStart = (await evaluate(socket, "window.overseerAndroidAcceptance.states.length")) as number;
  eventStart = (await evaluate(
    socket,
    "window.overseerAndroidAcceptance.providerEvents.length",
  )) as number;
  await evaluate(socket, "window.overseerAndroidAcceptance.simulateTransportDrop()");
  const reconnectEnd = Date.now() + 20_000;
  let reconnectStates: string[] = [];
  while (Date.now() < reconnectEnd) {
    reconnectStates = (await evaluate(
      socket,
      `window.overseerAndroidAcceptance.states.slice(${stateStart})`,
    )) as string[];
    const resumedSetup = (await evaluate(
      socket,
      `window.overseerAndroidAcceptance.providerEvents.slice(${eventStart}).includes("setup-complete")`,
    )) as boolean;
    if (reconnectStates.includes("connecting") && resumedSetup) break;
    await Bun.sleep(100);
  }
  const resumedSetup = (await evaluate(
    socket,
    `window.overseerAndroidAcceptance.providerEvents.slice(${eventStart}).includes("setup-complete")`,
  )) as boolean;
  if (!reconnectStates.includes("connecting") || !resumedSetup) {
    const providerEvents = (await evaluate(
      socket,
      "window.overseerAndroidAcceptance.providerEvents",
    )) as string[];
    throw new Error(
      `Android Gemini checkpoint reconnect was not observed (${JSON.stringify(providerEvents.slice(-8))})`,
    );
  }
  observedCapture = await requireContinuousProgress(
    observedCapture.continuousForwarded,
    "checkpoint reconnect",
  );
  stateStart = (await evaluate(socket, "window.overseerAndroidAcceptance.states.length")) as number;
  eventStart = (await evaluate(
    socket,
    "window.overseerAndroidAcceptance.providerEvents.length",
  )) as number;
  activeTurn = 2;
  const blockedBeforeTool = observedCapture.continuousBlocked;
  await inject(second);
  await waitForCycle(stateStart, eventStart, 90_000);
  const durableEnd = Date.now() + 10_000;
  let durableEvents: string[] = [];
  while (Date.now() < durableEnd) {
    durableEvents = (await evaluate(
      socket,
      "window.overseerAndroidAcceptance.durableEvents",
    )) as string[];
    if (durableEvents.includes("TaskCompleted")) break;
    await Bun.sleep(100);
  }
  const secondProviderEvents = (await evaluate(
    socket,
    `window.overseerAndroidAcceptance.providerEvents.slice(${eventStart})`,
  )) as string[];
  if (
    !secondProviderEvents.includes("tool-call") ||
    !durableEvents.includes("TaskAccepted") ||
    !durableEvents.includes("TaskCompleted") ||
    durableEvents.includes("TaskFailed") ||
    durableEvents.includes("TaskCancelled")
  )
    throw new Error("Android Gemini durable tool lifecycle did not complete");
  observedCapture = await requireContinuousProgress(
    observedCapture.continuousForwarded,
    "tool-result recovery",
  );
  if (observedCapture.continuousBlocked <= blockedBeforeTool)
    throw new Error("Android Gemini tool-pending capture pause was not observed");
  stateStart = (await evaluate(socket, "window.overseerAndroidAcceptance.states.length")) as number;
  eventStart = (await evaluate(
    socket,
    "window.overseerAndroidAcceptance.providerEvents.length",
  )) as number;
  activeTurn = 3;
  await inject(third);
  await waitForCycle(stateStart, eventStart, 45_000);
  observedCapture = await requireContinuousProgress(
    observedCapture.continuousForwarded,
    "post-second-reply recovery",
  );
  result = {
    turns: 3,
    speakingCycles: 3,
    fixtureChunks: [first.length, second.length, third.length],
    capturePath: true,
    durableTaskCompleted: true,
    continuousCapture: true,
    captureCounts: observedCapture,
    checkpointReconnect: true,
    retainedContent: false,
  };
} finally {
  if (socket?.readyState === WebSocket.OPEN) {
    try {
      await evaluate(
        socket,
        `(() => {
          const toggle = document.querySelector("#voice-toggle");
          if (!(toggle instanceof HTMLButtonElement) || toggle.disabled)
            throw new Error("End voice is unavailable");
          toggle.click();
        })()`,
      );
      const teardownEnd = Date.now() + 10_000;
      while (Date.now() < teardownEnd) {
        cleanupConfirmed = Boolean(
          await evaluate(
            socket,
            `(() => {
              const teardown = window.overseerAndroidAcceptanceTeardown;
              return ${onlineTextThreadReady} &&
                document.querySelector("#activity")?.textContent === "Ready" &&
                teardown?.hookRemoved === true && teardown.timerStopped === true &&
                teardown.trackEnded === true && teardown.contextClosed === true &&
                teardown.providerClosed === true && teardown.controlQueueDrained === true;
            })()`,
          ),
        );
        if (cleanupConfirmed) break;
        await Bun.sleep(100);
      }
    } catch {
      cleanupConfirmed = false;
    }
  }
  socket?.close();
  if (!cleanupConfirmed)
    await adb("shell", "am", "force-stop", ANDROID_DEBUG_APPLICATION_ID).catch(() => undefined);
  if (forwarded) await adb("forward", "--remove", "tcp:9223").catch(() => undefined);
  await rm(temporary, { recursive: true, force: true });
}

if (!result || !cleanupConfirmed) throw new Error("Android Gemini acceptance cleanup failed");
console.log(JSON.stringify({ ...result, cleanupConfirmed }));
