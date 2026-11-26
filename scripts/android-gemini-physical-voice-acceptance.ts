import {
  ANDROID_DEBUG_APPLICATION_ID,
  ANDROID_DEBUG_MAIN_ACTIVITY,
  assertAndroidDeviceInteractiveUnlocked,
  readAndroidCommunicationRoute,
  runAcceptanceCleanup,
  seedAndroidAcceptanceEnrollment,
} from "./android-acceptance-enrollment.ts";
import { startDisposableAndroidAcceptanceDaemon } from "./android-disposable-acceptance-daemon.ts";
import { open } from "node:fs/promises";
import {
  canonicalizeEmulatorSpeechWav,
  emulatorSpeechDurationMs,
  silentEmulatorWav,
} from "./emulator-wav-fixture.ts";

type CaptureCounts = {
  nativeCallbacks: number;
  microphoneForwarded: number;
  microphoneBlocked: number;
  forwardFailures: number;
  maxAmplitude: number;
};

const device = process.env.OVERSEER_ANDROID_DEVICE;
if (process.env.OVERSEER_ANDROID_GEMINI_PHYSICAL_ACCEPTANCE !== "1" || !device)
  throw new Error("Set the physical acceptance flag and Android device");

const adb = (...args: string[]) => Bun.$`adb -s ${device} ${args}`.quiet();
const repositoryRoot = `${import.meta.dir}/..`;
let requestId = 0;
let devtoolsPort: string | undefined;
let socket: WebSocket | undefined;
let cleanupConfirmed = false;
let cleanupEnrollment: (() => Promise<void>) | undefined;
let cleanupDaemon: (() => Promise<void>) | undefined;
let daemonDiagnostics: (() => { stdout: string; stderr: string }) | undefined;
let result: Record<string, unknown> | undefined;
let acceptanceError: unknown;
let originalMediaVolume: number | undefined;

async function replaceEmulatorWav(path: string, bytes: Uint8Array) {
  const fixtureFile = await open(path, "r+");
  try {
    const current = await fixtureFile.stat();
    if (current.size !== bytes.byteLength)
      throw new Error("Emulator WAV replacement must preserve the open QEMU file length");
    await fixtureFile.write(bytes, 0, bytes.byteLength, 0);
    await fixtureFile.sync();
  } finally {
    await fixtureFile.close();
  }
}

async function protocol(method: string, params: unknown): Promise<any> {
  if (!socket) throw new Error("WebView debugger is unavailable");
  const id = ++requestId;
  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`${method} timed out`)), 90_000);
    const listener = (event: MessageEvent) => {
      const value = JSON.parse(String(event.data));
      if (value.id !== id) return;
      clearTimeout(timeout);
      socket!.removeEventListener("message", listener);
      if (value.error || value.result?.exceptionDetails) {
        const details = value.result?.exceptionDetails;
        const description =
          details?.exception?.description ?? details?.text ?? value.error?.message ?? "unknown";
        reject(new Error(`${method} failed (${String(description).slice(0, 300)})`));
      } else resolve(value.result);
    };
    socket!.addEventListener("message", listener);
    socket!.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression: string): Promise<any> {
  const value = await protocol("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  return value.result?.value;
}

async function waitFor(expression: string, label: string, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(`Boolean(${expression})`)) return;
    } catch {}
    await Bun.sleep(100);
  }
  const state = await evaluate(`({
    connection: document.querySelector("#connection")?.textContent,
    activity: document.querySelector("#activity")?.textContent,
    result: document.querySelector("#result")?.textContent,
    startupEvents: window.overseerAndroidStartupAcceptance ?? [],
    teardown: window.overseerAndroidAcceptanceTeardown,
    acceptance: window.overseerAndroidAcceptance ? {
      states: window.overseerAndroidAcceptance.states,
      providerEvents: window.overseerAndroidAcceptance.providerEvents,
      captureCounts: window.overseerAndroidAcceptance.captureCounts()
    } : undefined
  })`).catch(() => ({}));
  throw new Error(`${label} timed out (${JSON.stringify(state)})`);
}

async function attach() {
  const pid = (await adb("shell", "pidof", ANDROID_DEBUG_APPLICATION_ID)).text().trim();
  if (!/^\d+$/.test(pid)) throw new Error("Android app is not running");
  devtoolsPort = (await adb("forward", "tcp:0", `localabstract:webview_devtools_remote_${pid}`))
    .text()
    .trim();
  if (!/^\d+$/.test(devtoolsPort)) throw new Error("ADB did not allocate a DevTools port");
  const targets = (await (await fetch(`http://127.0.0.1:${devtoolsPort}/json`)).json()) as Array<{
    webSocketDebuggerUrl?: string;
  }>;
  const target = targets.find(({ webSocketDebuggerUrl }) => webSocketDebuggerUrl);
  if (!target?.webSocketDebuggerUrl) throw new Error("Android WebView target is unavailable");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    socket!.addEventListener("open", () => resolve(), { once: true });
    socket!.addEventListener("error", () => reject(new Error("WebView debugger failed")), {
      once: true,
    });
  });
}

async function waitForTurn(stateStart: number, eventStart: number, turn: number) {
  await waitFor(
    `(() => {
      const fixture = window.overseerAndroidAcceptance;
      if (!fixture) return false;
      const states = fixture.states.slice(${stateStart});
      const speaking = states.indexOf("speaking");
      return speaking >= 0 && states.slice(speaking + 1).includes("listening") &&
        fixture.providerEvents.slice(${eventStart}).includes("turn-released");
    })()`,
    `Gemini turn ${turn}`,
    60_000,
  );
}

async function speak(fixture: "turn-one" | "turn-two") {
  if (process.env.OVERSEER_ANDROID_ACCEPTANCE_HOST_TTS === "1") {
    const text =
      fixture === "turn-one"
        ? "Hello Gemini. Please answer me now by saying hello and briefly identifying yourself."
        : "Hello Gemini. This is my second request. Please say goodbye in one short sentence.";
    const apiKey = process.env.VOICE_HELIASAR_API_KEY;
    if (!apiKey) throw new Error("Host speech fixture authorization is unavailable");
    const response = await fetch("https://voice.heliasar.com/v1/audio/speech", {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini-tts",
        input: text,
        response_format: "wav",
        speed: 1,
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`Host speech fixture generation failed (${response.status})`);
    const audio = new Uint8Array(await response.arrayBuffer());
    const emulatorWav = process.env.OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV;
    if (emulatorWav) {
      await replaceEmulatorWav(emulatorWav, canonicalizeEmulatorSpeechWav(audio));
      await adb("emu", "avd", "rewindaudio");
      await Bun.sleep(Math.max(10_000, emulatorSpeechDurationMs(audio) + 2_000));
      return;
    }
    const privateSink = process.env.OVERSEER_ANDROID_ACCEPTANCE_TTS_SINK;
    const command = privateSink
      ? ["paplay", "--device", privateSink, "--file-format=wav"]
      : ["pw-play", "--volume", "1.0", "-"];
    const speech = Bun.spawn(command, {
      stdin: "pipe",
      stdout: "ignore",
      stderr: "pipe",
    });
    speech.stdin.write(audio);
    speech.stdin.end();
    const stderr = await new Response(speech.stderr).text();
    if ((await speech.exited) !== 0)
      throw new Error(`Host speech fixture failed (${stderr.slice(-200)})`);
    await Bun.sleep(1_500);
    return;
  }
  const response = (await evaluate(
    `window.Capacitor.Plugins.SecureCredential.speakGeminiAcceptanceFixture({fixture:${JSON.stringify(fixture)}})`,
  )) as { spoken?: boolean };
  if (response.spoken !== true) throw new Error(`Android TTS fixture ${fixture} did not complete`);
}

async function teardownComplete() {
  return Boolean(
    await evaluate(`(() => {
      const value = window.overseerAndroidAcceptanceTeardown;
      return !window.overseerAndroidAcceptance &&
        document.querySelector("#connection")?.textContent === "Thread connected" &&
        document.querySelector("#activity")?.textContent === "Ready" &&
        value?.hookRemoved === true && value.timerStopped === true &&
        value.trackEnded === true && value.contextClosed === true &&
        value.providerClosed === true && value.controlQueueDrained === true;
    })()`),
  );
}

try {
  if (!process.env.OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV)
    await assertAndroidDeviceInteractiveUnlocked(adb);
  const emulatorWav = process.env.OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV;
  if (emulatorWav) {
    await replaceEmulatorWav(emulatorWav, silentEmulatorWav());
    await adb("emu", "avd", "rewindaudio");
  }
  const disposable = await startDisposableAndroidAcceptanceDaemon(repositoryRoot);
  cleanupDaemon = disposable.cleanup;
  daemonDiagnostics = disposable.diagnostics;
  cleanupEnrollment = await seedAndroidAcceptanceEnrollment({
    adb,
    device,
    repositoryRoot,
    payload: disposable.enrollmentPayload,
  });
  await adb(
    "shell",
    "pm",
    "grant",
    ANDROID_DEBUG_APPLICATION_ID,
    "android.permission.RECORD_AUDIO",
  );
  const volume = (
    await adb("shell", "cmd", "media_session", "volume", "--get", "--stream", "3")
  ).text();
  originalMediaVolume = Number(volume.match(/volume is (\d+)/)?.[1] ?? "0");
  if (originalMediaVolume < 1) throw new Error("Android media volume is muted");
  if (originalMediaVolume < 10)
    await adb("shell", "cmd", "media_session", "volume", "--set", "10", "--stream", "3");
  await adb("shell", "am", "force-stop", ANDROID_DEBUG_APPLICATION_ID);
  if (process.env.OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV) {
    await adb("shell", "input", "keyevent", "KEYCODE_WAKEUP");
    await adb("shell", "wm", "dismiss-keyguard");
    await adb("shell", "input", "keyevent", "82");
  }
  await adb("shell", "am", "start", "-W", "-n", ANDROID_DEBUG_MAIN_ACTIVITY);
  await Bun.sleep(1_000);
  await attach();
  await waitFor(
    'document.querySelector("#voice-toggle") instanceof HTMLButtonElement && !document.querySelector("#voice-toggle").disabled',
    "Android voice controls",
    15_000,
  );
  await evaluate(`(() => {
    const provider = document.querySelector("#new-provider");
    const voiceToggle = document.querySelector("#voice-toggle");
    if (!(provider instanceof HTMLSelectElement) || !(voiceToggle instanceof HTMLButtonElement))
      throw new Error("Voice controls are unavailable");
    provider.value = "gemini";
    voiceToggle.click();
  })()`);
  await waitFor(
    'window.overseerAndroidAcceptance?.states.includes("listening")',
    "Initial Gemini host",
  );
  await waitFor(
    'document.querySelector(".session-item[data-selected=true]")?.dataset.sessionId',
    "Started session catalog",
  );
  const sessionId = (await evaluate(
    'document.querySelector(".session-item[data-selected=true]")?.dataset.sessionId',
  )) as string | undefined;
  if (!sessionId) throw new Error("Started session is absent from the catalog");
  const persona = (await evaluate("window.overseerAndroidAcceptance.persona")) as {
    id: string;
    revision: number;
    displayName: string;
    provider: string;
    voice: string;
    promptHash: string;
  };
  if (
    persona.id !== "sky" ||
    persona.revision !== 2 ||
    persona.displayName !== "Sky" ||
    persona.provider !== "gemini" ||
    persona.voice !== "Kore" ||
    !/^[a-f0-9]{64}$/.test(persona.promptHash)
  )
    throw new Error("Android Gemini persona snapshot is invalid");
  const ready = await evaluate("window.overseerAndroidAcceptance.captureReady()");
  if (!ready?.trackLive || !ready.contextRunning || !ready.processorAttached)
    throw new Error("Physical microphone path is not ready");

  let stateStart = await evaluate("window.overseerAndroidAcceptance.states.length");
  let eventStart = await evaluate("window.overseerAndroidAcceptance.providerEvents.length");
  const beforeFirst = (await evaluate(
    "window.overseerAndroidAcceptance.captureCounts()",
  )) as CaptureCounts;
  await speak("turn-one");
  await waitForTurn(stateStart, eventStart, 1);
  const afterFirst = (await evaluate(
    "window.overseerAndroidAcceptance.captureCounts()",
  )) as CaptureCounts;
  if (
    afterFirst.nativeCallbacks <= beforeFirst.nativeCallbacks ||
    afterFirst.microphoneForwarded <= beforeFirst.microphoneForwarded
  )
    throw new Error("Turn one bypassed the physical microphone path");
  const initialCommunicationRoute = await readAndroidCommunicationRoute(adb);

  await adb("shell", "input", "keyevent", "KEYCODE_HOME");
  await waitFor("document.hidden", "Background activity", 15_000);
  const backgroundFrames = await evaluate(
    "window.overseerAndroidAcceptance.captureCounts().microphoneForwarded",
  );
  await waitFor(
    `document.hidden && window.overseerAndroidAcceptance?.captureCounts().microphoneForwarded > ${backgroundFrames}`,
    "Microphone capture while backgrounded",
    15_000,
  );
  await adb("shell", "am", "start", "-n", ANDROID_DEBUG_MAIN_ACTIVITY);
  await waitFor(
    'window.overseerAndroidAcceptance && document.querySelector("#voice-toggle")?.textContent === "End voice"',
    "Active call after foreground return",
  );
  await evaluate('document.querySelector("#voice-toggle")?.click()');
  await waitFor(
    'document.querySelector("#connection")?.textContent === "Thread connected"',
    "Return to text",
  );
  if (!(await teardownComplete())) throw new Error("Gemini media survived hangup");
  await waitFor(
    `(() => {
      const row = [...document.querySelectorAll(".session-item")]
        .find((item) => item instanceof HTMLElement && item.dataset.sessionId === ${JSON.stringify(sessionId)});
      const resume = row?.querySelector(".session-row");
      return resume instanceof HTMLButtonElement && !resume.disabled;
    })()`,
    "Exact resume availability",
    15_000,
  );
  await evaluate(`(() => {
    const row = [...document.querySelectorAll(".session-item")]
      .find((item) => item instanceof HTMLElement && item.dataset.sessionId === ${JSON.stringify(sessionId)});
    const resume = row?.querySelector(".session-row");
    if (!(resume instanceof HTMLButtonElement) || resume.disabled)
      throw new Error("Exact resume is unavailable");
    resume.click();
  })()`);
  await waitFor(
    'document.querySelector("#connection")?.textContent === "Thread connected"',
    "Silent resume",
  );
  await evaluate('document.querySelector("#voice-toggle")?.click()');
  await waitFor(
    'window.overseerAndroidAcceptance?.states.includes("listening")',
    "Resumed Gemini host",
  );
  const cleanResume = await evaluate(`(() => {
    const fixture = window.overseerAndroidAcceptance;
    const selected = document.querySelector(".session-item[data-selected=true]")?.dataset.sessionId;
    return selected === ${JSON.stringify(sessionId)} &&
      fixture?.states.length === 1 && fixture.states[0] === "listening" &&
      !fixture.providerEvents.includes("turn-released") && fixture.durableEvents.length === 0;
  })()`);
  if (!cleanResume) throw new Error("Old audio or result state crossed the background fence");

  stateStart = await evaluate("window.overseerAndroidAcceptance.states.length");
  eventStart = await evaluate("window.overseerAndroidAcceptance.providerEvents.length");
  const beforeSecond = (await evaluate(
    "window.overseerAndroidAcceptance.captureCounts()",
  )) as CaptureCounts;
  await speak("turn-two");
  await waitForTurn(stateStart, eventStart, 2);
  const afterSecond = (await evaluate(
    "window.overseerAndroidAcceptance.captureCounts()",
  )) as CaptureCounts;
  if (
    afterSecond.nativeCallbacks <= beforeSecond.nativeCallbacks ||
    afterSecond.microphoneForwarded <= beforeSecond.microphoneForwarded
  )
    throw new Error("Turn two bypassed the physical microphone path");
  const resumedCommunicationRoute = await readAndroidCommunicationRoute(adb);

  result = {
    turns: 2,
    speakingCycles: 2,
    productionMicrophone: true,
    physicalMicrophone: process.env.OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV === undefined,
    fixtureSource:
      process.env.OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV !== undefined
        ? "voice.heliasar.com-emulator-wav"
        : process.env.OVERSEER_ANDROID_ACCEPTANCE_HOST_TTS === "1"
          ? "voice.heliasar.com-host-playback"
          : "android-native-tts",
    fixtureCausallyVerified: process.env.OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV !== undefined,
    androidTtsInvoked: process.env.OVERSEER_ANDROID_ACCEPTANCE_HOST_TTS !== "1",
    audiblePlayback: process.env.OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV === undefined,
    privatePlayback: process.env.OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV !== undefined,
    lifecycleFence: true,
    sameSession: true,
    staleEventsExcluded: true,
    initialCommunicationRoute,
    resumedCommunicationRoute,
    captureCounts: afterSecond,
    retainedContent: false,
    persona,
  };
} catch (error) {
  acceptanceError = error;
} finally {
  if (socket?.readyState === WebSocket.OPEN) {
    try {
      await evaluate(`document.querySelector("#voice-toggle")?.click()`);
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        cleanupConfirmed = await teardownComplete();
        if (cleanupConfirmed) break;
        await Bun.sleep(100);
      }
    } catch {}
  }
  socket?.close();
  if (!cleanupConfirmed)
    await adb("shell", "am", "force-stop", ANDROID_DEBUG_APPLICATION_ID).catch(() => undefined);
  if (devtoolsPort) await adb("forward", "--remove", `tcp:${devtoolsPort}`).catch(() => undefined);
  if (originalMediaVolume !== undefined)
    await adb(
      "shell",
      "cmd",
      "media_session",
      "volume",
      "--set",
      String(originalMediaVolume),
      "--stream",
      "3",
    ).catch(() => undefined);
  try {
    await runAcceptanceCleanup(cleanupEnrollment, cleanupDaemon);
  } catch (error) {
    acceptanceError = new AggregateError(
      acceptanceError === undefined ? [error] : [acceptanceError, error],
      "Android Gemini acceptance and cleanup did not complete",
      { cause: error },
    );
  }
}

if (acceptanceError) {
  const diagnostics = daemonDiagnostics?.();
  throw new Error(
    `${acceptanceError instanceof Error ? acceptanceError.message : "Android Gemini physical acceptance failed"} (${JSON.stringify({ daemon: diagnostics })})`,
  );
}
if (!result || !cleanupConfirmed) throw new Error("Android Gemini physical acceptance failed");
console.log(JSON.stringify({ ...result, cleanupConfirmed }));
