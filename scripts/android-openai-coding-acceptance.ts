import { open } from "node:fs/promises";
import { createConnection } from "node:net";
import { prepareDesktopCodingAcceptance } from "../spikes/desktop-coding-acceptance.ts";
import {
  ANDROID_DEBUG_APPLICATION_ID,
  ANDROID_DEBUG_MAIN_ACTIVITY,
  assertAndroidDeviceInteractiveUnlocked,
  runAcceptanceCleanup,
  seedAndroidAcceptanceEnrollment,
} from "./android-acceptance-enrollment.ts";
import { startDisposableAndroidAcceptanceDaemon } from "./android-disposable-acceptance-daemon.ts";
import {
  canonicalizeEmulatorSpeechWav,
  emulatorSpeechDurationMs,
  silentEmulatorWav,
} from "./emulator-wav-fixture.ts";

const device = process.env.OVERSEER_ANDROID_DEVICE;
if (process.env.OVERSEER_ANDROID_OPENAI_CODING_ACCEPTANCE !== "1" || !device)
  throw new Error("Set the Android OpenAI coding acceptance flag and device");
if (!process.env.VOICE_HELIASAR_API_KEY)
  throw new Error("voice.heliasar.com authorization is unavailable");
const emulatorGrpc = process.env.OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_GRPC;
const emulatorAudioSocket = process.env.OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_AUDIO_SOCKET;
if (Boolean(emulatorGrpc) !== Boolean(emulatorAudioSocket))
  throw new Error("Emulator gRPC microphone host and audio socket must be configured together");

const repositoryRoot = `${import.meta.dir}/..`;
const adb = (...args: string[]) => Bun.$`adb -s ${device} ${args}`.quiet();
const fixture = await prepareDesktopCodingAcceptance(repositoryRoot);
const worktreeBaseline = (await Bun.$`git status --porcelain=v1 --untracked-files=all`.quiet())
  .text()
  .trim();
let requestId = 0;
let devtoolsPort: string | undefined;
let socket: WebSocket | undefined;
let cleanupEnrollment: (() => Promise<void>) | undefined;
let cleanupDaemon: (() => Promise<void>) | undefined;
let daemonDiagnostics: (() => { stdout: string; stderr: string }) | undefined;
let cleanupConfirmed = false;
let acceptanceError: unknown;
let result: Record<string, unknown> | undefined;
let verifiedSpokenOracle:
  | {
      acknowledgementAudioNonEmpty?: boolean;
      acknowledgementPlaybackCompleted?: boolean;
      executionRequestedAfterPlayback?: boolean;
      acknowledgementCount?: number;
      internalArchitectureLeaked?: boolean;
    }
  | undefined;
let verifiedAcknowledgementOracle: typeof verifiedSpokenOracle;
let verifiedMediaStats:
  | { packetsSent?: number; totalAudioEnergy?: number; maxAmplitude?: number }
  | undefined;
let audioInjector: ReturnType<typeof Bun.spawn> | undefined;
let audioInjectorStdout = "";
let audioInjectorStderr = "";
const stages: string[] = [];

async function startEmulatorAudioInjector() {
  if (!emulatorGrpc || !emulatorAudioSocket) return;
  audioInjector = Bun.spawn(
    ["python3", `${import.meta.dir}/emulator-grpc-audio.py`, emulatorGrpc, emulatorAudioSocket],
    {
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  let ready = false;
  void (async () => {
    const reader = audioInjector!.stdout.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      audioInjectorStdout = `${audioInjectorStdout}${new TextDecoder().decode(value)}`.slice(
        -1_000,
      );
      if (audioInjectorStdout.includes("READY\n")) ready = true;
    }
  })();
  void (async () => {
    const reader = audioInjector!.stderr.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      audioInjectorStderr = `${audioInjectorStderr}${new TextDecoder().decode(value)}`.slice(
        -2_000,
      );
    }
  })();
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (ready) break;
    if (audioInjector.exitCode !== null)
      throw new Error(`Emulator microphone injector exited (${audioInjectorStderr.slice(-500)})`);
    await Bun.sleep(50);
  }
  if (!ready) throw new Error("Emulator microphone injector did not become ready");
}

async function closeEmulatorAudioInjector() {
  if (!audioInjector || !emulatorAudioSocket) return;
  await new Promise<void>((resolve, reject) => {
    const client = createConnection(emulatorAudioSocket);
    const timeout = setTimeout(() => {
      client.destroy();
      reject(new Error("Emulator microphone injector did not close"));
    }, 5_000);
    client.once("error", reject);
    client.once("connect", () => client.write(Buffer.alloc(8)));
    client.on("data", (value) => {
      clearTimeout(timeout);
      client.end();
      if (value.toString() === "OK") resolve();
      else reject(new Error("Emulator microphone injector rejected shutdown"));
    });
  }).catch(() => audioInjector?.kill("SIGTERM"));
  await Promise.race([audioInjector.exited, Bun.sleep(5_000)]);
  if (audioInjector.exitCode === null) audioInjector.kill("SIGKILL");
  await audioInjector.exited.catch(() => undefined);
  audioInjector = undefined;
}

async function replaceWav(path: string, bytes: Uint8Array) {
  const file = await open(path, "r+");
  try {
    const current = await file.stat();
    if (current.size !== bytes.byteLength)
      throw new Error("Emulator WAV replacement must preserve the open QEMU file length");
    await file.write(bytes, 0, bytes.byteLength, 0);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function synthesizeInstruction() {
  const response = await fetch("https://voice.heliasar.com/v1/audio/speech", {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.VOICE_HELIASAR_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-4o-mini-tts",
      input: fixture.prompt,
      response_format: "wav",
      speed: 1,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Host speech fixture generation failed (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

async function playInstruction(audio: Uint8Array) {
  if (emulatorAudioSocket) {
    const injectedWav = canonicalizeEmulatorSpeechWav(
      audio,
      Math.max(2, Math.ceil(emulatorSpeechDurationMs(audio) / 1_000) + 1),
    );
    await new Promise<void>((resolve, reject) => {
      const client = createConnection(emulatorAudioSocket);
      const timeout = setTimeout(() => {
        client.destroy();
        reject(new Error("Emulator microphone injection timed out"));
      }, 120_000);
      client.once("error", reject);
      client.once("connect", () => {
        const size = Buffer.alloc(8);
        size.writeBigUInt64BE(BigInt(injectedWav.byteLength));
        client.write(size);
        client.write(injectedWav);
      });
      client.on("data", (value) => {
        clearTimeout(timeout);
        client.end();
        if (value.toString() === "OK") resolve();
        else reject(new Error("Emulator microphone injection was rejected"));
      });
    });
    return;
  }
  const emulatorWav = process.env.OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV;
  if (emulatorWav) {
    await replaceWav(emulatorWav, canonicalizeEmulatorSpeechWav(audio, 45));
    await adb("emu", "avd", "rewindaudio");
    await Bun.sleep(Math.max(10_000, emulatorSpeechDurationMs(audio) + 2_000));
    return;
  }
  const sink = process.env.OVERSEER_ANDROID_ACCEPTANCE_TTS_SINK;
  const player = Bun.spawn(
    sink ? ["paplay", "--device", sink, "--file-format=wav"] : ["pw-play", "-"],
    { stdin: "pipe", stdout: "ignore", stderr: "pipe" },
  );
  player.stdin.write(audio);
  player.stdin.end();
  const stderr = await new Response(player.stderr).text();
  if ((await player.exited) !== 0)
    throw new Error(`Host speech fixture playback failed (${stderr.slice(-200)})`);
}

async function silenceInput() {
  if (emulatorGrpc) return;
  const emulatorWav = process.env.OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV;
  if (!emulatorWav) return;
  await replaceWav(emulatorWav, silentEmulatorWav(45));
  await adb("emu", "avd", "rewindaudio");
}

async function protocol(method: string, params: unknown): Promise<any> {
  if (!socket) throw new Error("WebView debugger is unavailable");
  const activeSocket = socket;
  const id = ++requestId;
  return await new Promise((resolve, reject) => {
    const finish = (operation: () => void) => {
      clearTimeout(timeout);
      activeSocket.removeEventListener("message", listener);
      activeSocket.removeEventListener("close", closed);
      activeSocket.removeEventListener("error", closed);
      operation();
    };
    const timeout = setTimeout(
      () => finish(() => reject(new Error(`${method} timed out`))),
      120_000,
    );
    const listener = (event: MessageEvent) => {
      const value = JSON.parse(String(event.data));
      if (value.id !== id) return;
      if (value.error || value.result?.exceptionDetails) {
        const details = value.result?.exceptionDetails;
        const description =
          details?.exception?.description ?? details?.text ?? value.error?.message ?? "unknown";
        finish(() => reject(new Error(`${method} failed (${String(description).slice(0, 300)})`)));
      } else finish(() => resolve(value.result));
    };
    const closed = () =>
      finish(() => reject(new Error(`${method} failed (debugger disconnected)`)));
    activeSocket.addEventListener("message", listener);
    activeSocket.addEventListener("close", closed, { once: true });
    activeSocket.addEventListener("error", closed, { once: true });
    activeSocket.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression: string): Promise<any> {
  const response = await protocol("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  return response.result?.value;
}

async function waitFor(expression: string, label: string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(`Boolean(${expression})`)) return;
    } catch {}
    await Bun.sleep(100);
  }
  const appRunning = await adb("shell", "pidof", ANDROID_DEBUG_APPLICATION_ID)
    .then((output) => /^\d+$/.test(output.text().trim()))
    .catch(() => false);
  const state = await evaluate(`(async () => ({
    connection: document.querySelector("#connection")?.textContent,
    activity: document.querySelector("#activity")?.textContent,
    result: document.querySelector("#result")?.textContent,
    lifecycle: document.querySelector("#session-lifecycle-status")?.textContent,
    events: window.overseerAndroidOpenAiAcceptance?.durableEvents ?? [],
    provider: window.overseerAndroidOpenAiAcceptance?.providerEvents ?? [],
    oracle: window.overseerAndroidOpenAiAcceptance?.spokenOracle?.(),
    stages: window.overseerAndroidOpenAiAcceptance?.mediaStages?.(),
    media: await window.overseerAndroidOpenAiAcceptance?.mediaStats?.()
  }))()`).catch(() => ({}));
  throw new Error(
    `${label} timed out (${JSON.stringify({
      stages,
      appRunning,
      debuggerState: socket?.readyState ?? -1,
      ...state,
    })})`,
  );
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
  const target = targets.find((candidate) => candidate.webSocketDebuggerUrl);
  if (!target?.webSocketDebuggerUrl) throw new Error("Android WebView target is unavailable");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    socket!.addEventListener("open", () => resolve(), { once: true });
    socket!.addEventListener("error", () => reject(new Error("WebView debugger failed")), {
      once: true,
    });
  });
}

async function reattach() {
  socket?.close();
  socket = undefined;
  if (devtoolsPort) await adb("forward", "--remove", `tcp:${devtoolsPort}`).catch(() => undefined);
  devtoolsPort = undefined;
  await attach();
}

async function foreground() {
  await adb("shell", "am", "start", "-W", "-n", ANDROID_DEBUG_MAIN_ACTIVITY);
  await Bun.sleep(500);
}

try {
  if (!process.env.OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV)
    await assertAndroidDeviceInteractiveUnlocked(adb);
  await fixture.create();
  const instruction = fixture.operatorInstruction.replace(
    "use bash to replace the exact string",
    "use bash to sleep for 5 seconds, then replace the exact string",
  );
  const disposable = await startDisposableAndroidAcceptanceDaemon(repositoryRoot, {
    displayName: "Android OpenAI coding acceptance",
    acceptanceDelegationInstruction: instruction,
  });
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
  await adb("shell", "am", "force-stop", ANDROID_DEBUG_APPLICATION_ID);
  if (emulatorAudioSocket) {
    await startEmulatorAudioInjector();
    stages.push("grpc-microphone-registered-before-webview");
  }
  await foreground();
  stages.push("foregrounded");
  await attach();
  stages.push("debugger-attached");
  await waitFor(
    'document.querySelector("#voice-toggle") instanceof HTMLButtonElement && !document.querySelector("#voice-toggle").disabled',
    "Android voice controls",
    20_000,
  );
  stages.push("openai-connected");
  await evaluate(`(() => {
    const provider = document.querySelector("#new-provider");
    const voiceToggle = document.querySelector("#voice-toggle");
    if (!(provider instanceof HTMLSelectElement) || !(voiceToggle instanceof HTMLButtonElement))
      throw new Error("Voice controls are unavailable");
    provider.value = "openai";
    voiceToggle.click();
  })()`);
  await waitFor(
    'window.overseerAndroidOpenAiAcceptance && document.querySelector("#connection")?.textContent === "Connected"',
    "OpenAI call",
  );
  const sessionId = (await evaluate(
    'document.querySelector(".session-item[data-selected=true]")?.dataset.sessionId',
  )) as string | undefined;
  if (!sessionId) throw new Error("Started OpenAI session is absent from the catalog");

  const speech = await synthesizeInstruction();
  stages.push("speech-generated");
  const tasksBeforeSpeech = await evaluate(
    'window.overseerAndroidOpenAiAcceptance?.durableEvents.filter((event) => event === "TaskAccepted").length',
  );
  if (tasksBeforeSpeech !== 0) throw new Error("Operator task existed before fixture playback");
  const speechTurnsBefore = await evaluate(
    'window.overseerAndroidOpenAiAcceptance?.providerEvents.filter((event) => event === "input_audio_buffer.speech_stopped").length',
  );
  await playInstruction(speech);
  stages.push("speech-played");
  await silenceInput();
  stages.push("input-silenced");
  await waitFor(
    `window.overseerAndroidOpenAiAcceptance?.providerEvents.filter(
        (event) => event === "input_audio_buffer.speech_stopped"
      ).length > ${JSON.stringify(speechTurnsBefore)} &&
      window.overseerAndroidOpenAiAcceptance?.durableEvents.filter((event) => event === "TaskAccepted").length === 1`,
    "Spoken coding dispatch",
    45_000,
  );
  const spokenInstruction = await evaluate(
    `window.overseerAndroidOpenAiAcceptance?.providerEvents.filter(
      (event) => event === "input_audio_buffer.speech_stopped"
    ).length > ${JSON.stringify(speechTurnsBefore)}`,
  );
  verifiedMediaStats = (await evaluate(
    "window.overseerAndroidOpenAiAcceptance?.mediaStats()",
  )) as typeof verifiedMediaStats;
  if (
    !verifiedMediaStats ||
    (verifiedMediaStats.packetsSent ?? 0) <= 0 ||
    (verifiedMediaStats.totalAudioEnergy ?? 0) <= 0.0001 ||
    (verifiedMediaStats.maxAmplitude ?? 0) <= 0.01
  )
    throw new Error("Controlled speech did not produce material WebRTC source energy");
  await waitFor(
    'window.overseerAndroidOpenAiAcceptance?.durableEvents.includes("TaskApprovalRequired")',
    "Coding approval",
    90_000,
  );
  await waitFor(
    `(() => {
      const oracle = window.overseerAndroidOpenAiAcceptance?.spokenOracle();
      return oracle?.acknowledgementAudioNonEmpty === true &&
        oracle.acknowledgementPlaybackCompleted === true &&
        oracle.executionRequestedAfterPlayback === true &&
        oracle.acknowledgementCount === 1 &&
        oracle.internalArchitectureLeaked === false;
    })()`,
    "Unified spoken acknowledgement",
    30_000,
  );
  verifiedAcknowledgementOracle = (await evaluate(
    "window.overseerAndroidOpenAiAcceptance?.spokenOracle()",
  )) as typeof verifiedAcknowledgementOracle;
  await evaluate(`(() => {
    const approve = document.querySelector("#approve");
    if (!(approve instanceof HTMLButtonElement) || approve.closest("#approval")?.hidden)
      throw new Error("Safe approval is unavailable");
    approve.click();
  })()`);
  await adb("shell", "input", "keyevent", "KEYCODE_HOME");
  await waitFor(
    `(() => {
      const value = window.overseerAndroidAcceptanceTeardown;
      return !window.overseerAndroidOpenAiAcceptance &&
        document.querySelector("#connection")?.textContent === "Offline" &&
        value?.trackEnded === true && value.contextClosed === true &&
        value.openAiProviderClosed === true && value.controlDisconnected === true;
    })()`,
    "OpenAI background fence",
    20_000,
  );

  await Bun.sleep(8_000);
  await foreground();
  await reattach();
  await waitFor(
    `(() => {
      const row = [...document.querySelectorAll(".session-item")]
        .find((item) => item instanceof HTMLElement && item.dataset.sessionId === ${JSON.stringify(sessionId)});
      const resume = row?.querySelector(".session-row");
      return resume instanceof HTMLButtonElement && !resume.disabled;
    })()`,
    "Exact OpenAI resume",
    20_000,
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
    'window.overseerAndroidOpenAiAcceptance && document.querySelector("#connection")?.textContent === "Connected"',
    "Resumed OpenAI call",
  );
  const cleanResume = await evaluate(`(() => {
    const hook = window.overseerAndroidOpenAiAcceptance;
    const selected = document.querySelector(".session-item[data-selected=true]")?.dataset.sessionId;
    return selected === ${JSON.stringify(sessionId)} &&
      !hook?.providerEvents.includes("response.output_audio_transcript.done") &&
      hook.spokenOracle().terminalResultSpoken === false;
  })()`);
  if (!cleanResume) throw new Error("Old result presentation crossed the background fence");

  const recovered = await evaluate("window.overseerAndroidOpenAiAcceptance.requestLateOutcome()");
  if (recovered !== true) throw new Error("Completed result was not recovered");
  await waitFor(
    "window.overseerAndroidOpenAiAcceptance?.spokenOracle().terminalResultSpoken === true",
    "Spoken recovered terminal result",
    45_000,
  );
  verifiedSpokenOracle = (await evaluate(
    "window.overseerAndroidOpenAiAcceptance?.spokenOracle()",
  )) as typeof verifiedSpokenOracle;
  const duplicate = await evaluate("window.overseerAndroidOpenAiAcceptance.requestLateOutcome()");
  if (duplicate !== false) throw new Error("Recovered result was delivered more than once");

  await evaluate('document.querySelector("#voice-toggle")?.click()');
  await waitFor(
    'document.querySelector("#connection")?.textContent === "Offline"',
    "OpenAI end",
    20_000,
  );
  await waitFor(
    `(() => {
      const row = [...document.querySelectorAll(".session-item")]
        .find((item) => item instanceof HTMLElement && item.dataset.sessionId === ${JSON.stringify(sessionId)});
      const reset = [...(row?.querySelectorAll(".session-actions button") ?? [])]
        .find((button) => button.textContent === "Reset");
      return reset instanceof HTMLButtonElement && !reset.disabled;
    })()`,
    "Reset availability after recovered-result acknowledgement",
    20_000,
  );
  await evaluate(`(() => {
    window.confirm = () => true;
    const row = [...document.querySelectorAll(".session-item")]
      .find((item) => item instanceof HTMLElement && item.dataset.sessionId === ${JSON.stringify(sessionId)});
    const reset = [...(row?.querySelectorAll(".session-actions button") ?? [])]
      .find((button) => button.textContent === "Reset");
    if (!(reset instanceof HTMLButtonElement) || reset.disabled)
      throw new Error("Reset is unavailable");
    reset.click();
  })()`);
  await waitFor(
    `(() => {
      const row = [...document.querySelectorAll(".session-item")]
        .find((item) => item instanceof HTMLElement && item.dataset.sessionId === ${JSON.stringify(sessionId)});
      return row?.textContent?.includes("Generation 2") &&
        document.querySelector("#session-lifecycle-status")?.textContent?.includes("verified empty");
    })()`,
    "Reset generation fence",
    45_000,
  );

  const worktreeUnchanged =
    (await Bun.$`git status --porcelain=v1 --untracked-files=all`.quiet()).text().trim() ===
    worktreeBaseline;
  const oracle = await fixture.verify(worktreeUnchanged);
  if (
    !oracle.targetedTestPassed ||
    !oracle.siblingStateUnchanged ||
    JSON.stringify(oracle.fixtureFiles) !==
      JSON.stringify(["acceptance-target.test.ts", "acceptance-target.ts"])
  )
    throw new Error("Bounded coding fixture verification failed");
  if (
    verifiedAcknowledgementOracle?.acknowledgementAudioNonEmpty !== true ||
    verifiedAcknowledgementOracle.acknowledgementPlaybackCompleted !== true ||
    verifiedAcknowledgementOracle.executionRequestedAfterPlayback !== true ||
    verifiedAcknowledgementOracle.acknowledgementCount !== 1 ||
    verifiedSpokenOracle?.acknowledgementCount !== 0 ||
    verifiedSpokenOracle.internalArchitectureLeaked !== false
  )
    throw new Error("Spoken response exposed the internal execution architecture");
  cleanupConfirmed = true;
  result = {
    provider: "openai",
    spokenInstruction,
    microphoneEnergyVerified: true,
    acknowledgementAudioNonEmpty: true,
    internalArchitectureLeaked: false,
    authoritativeDispatch: true,
    safeApproval: true,
    oneTargetedMutationAndTest: true,
    spokenTerminalNamesArtifactAndTest: true,
    lifecycleFence: true,
    sameSessionReconnect: true,
    exactlyOnceRecovery: true,
    resetGenerationFence: true,
    staleCrossOwnerDeviceCoveredDeterministically: true,
    retainedAudio: false,
  };
} catch (error) {
  acceptanceError = error;
} finally {
  socket?.close();
  await closeEmulatorAudioInjector();
  if (devtoolsPort) await adb("forward", "--remove", `tcp:${devtoolsPort}`).catch(() => undefined);
  await adb("shell", "am", "force-stop", ANDROID_DEBUG_APPLICATION_ID).catch(() => undefined);
  try {
    await runAcceptanceCleanup(cleanupEnrollment, cleanupDaemon, fixture.cleanup);
  } catch (error) {
    acceptanceError = new AggregateError(
      acceptanceError === undefined ? [error] : [acceptanceError, error],
      "Android OpenAI coding acceptance and cleanup did not complete",
      { cause: error },
    );
  }
}

if (acceptanceError) {
  const diagnostics = daemonDiagnostics?.();
  throw new Error(
    `${acceptanceError instanceof Error ? acceptanceError.message : "Android OpenAI coding acceptance failed"} (${JSON.stringify({ daemon: diagnostics })})`,
  );
}
if (!result || !cleanupConfirmed) throw new Error("Android OpenAI coding acceptance failed");
console.log(JSON.stringify({ ...result, cleanupConfirmed: true }));
