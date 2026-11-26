import { DEFAULT_VOICE_SETTINGS } from "../packages/protocol/src/index.ts";
import { Ledger, type OperatorBinding } from "../apps/control/src/ledger.ts";
import { createControlService } from "../apps/control/src/service.ts";
import {
  ANDROID_DEBUG_APPLICATION_ID,
  ANDROID_DEBUG_MAIN_ACTIVITY,
  ANDROID_DEBUG_TEST_APPLICATION_ID,
} from "./android-acceptance-enrollment.ts";

const device = process.env.OVERSEER_ANDROID_DEVICE;
if (process.env.OVERSEER_ANDROID_LIFECYCLE_ACCEPTANCE !== "1" || !device)
  throw new Error("Set OVERSEER_ANDROID_LIFECYCLE_ACCEPTANCE=1 and OVERSEER_ANDROID_DEVICE");

const deviceId = "7fe8a136-0a4e-4e18-a1b4-android-lifecycle";
const credential = "android-lifecycle-acceptance-credential-00000000000000000000";
const displayName = "Lifecycle acceptance phone";
const sessionA = "android-lifecycle-a";
const sessionB = "android-lifecycle-b";
const blockedSession = "android-lifecycle-blocked";
const blockedCommandId = "android-lifecycle-blocked-command";
const repositoryRoot = `${import.meta.dir}/..`;
const androidProject = `${repositoryRoot}/apps/android/android`;
const ledger = new Ledger(":memory:");
const backendGenerations = new Map<string, { contentItems: number }>();
let explicitResumeSessionId: string | undefined;
let explicitResumeEpoch: number | undefined;
let injectedIndeterminate = false;
let requestId = 0;
let forwarded = false;
let devtoolsForwardPort: string | undefined;
let socket: WebSocket | undefined;

function binding(sessionId: string, generation = 1): OperatorBinding {
  return {
    voiceSessionId: sessionId,
    threadGeneration: generation,
    contextEpoch: generation,
    opencodeSessionId: `operator-${sessionId}-g${generation}`,
    directory: "/acceptance",
    agent: "overseer",
    providerId: "openai",
    modelId: "gpt-5.6-terra",
    variant: "low",
  };
}

function enrollDevice() {
  const ticket = ledger.createAndroidEnrollmentTicket({
    origin: "https://acceptance.invalid/",
    displayName,
  });
  ledger.enrollAndroidDevice({
    ticket: (JSON.parse(ticket.payload) as { ticket: string }).ticket,
    deviceId,
    displayName,
    credential,
  });
}

enrollDevice();
for (const sessionId of [sessionA, sessionB, blockedSession]) {
  const initial = binding(sessionId);
  backendGenerations.set(initial.opencodeSessionId, { contentItems: 0 });
  ledger.startSessionConnection(
    sessionId,
    "openai",
    "android",
    initial,
    DEFAULT_VOICE_SETTINGS,
    deviceId,
  );
}
const blockedEpoch = ledger
  .sessionCatalogPage(deviceId, { limit: 50 })
  .sessions.find(({ sessionId }) => sessionId === blockedSession)!.contextEpoch;
ledger.commitCommand({
  protocolVersion: 1,
  sessionId: blockedSession,
  provider: "openai",
  connectionEpoch: blockedEpoch,
  eventId: "android-lifecycle-blocked-event",
  commandId: blockedCommandId,
  taskId: "android-lifecycle-blocked-task",
  source: "android",
  ingestionPolicy: "eligible",
  createdAt: new Date().toISOString(),
  type: "TaskSteer",
  payload: { instruction: "Remain pending for lifecycle blocking proof" },
});

// A pending question is replayed from history even when microphone permission was never granted.
ledger.appendEvent(sessionA, 1, {
  eventId: "library-ask",
  taskId: "library-task",
  type: "TaskQuestion",
  source: "operator",
  ingestionPolicy: "eligible",
  payload: {
    questionId: "color",
    prompt: "Choose a color",
    questions: [
      {
        header: "Color",
        question: "Which color?",
        options: [{ label: "Blue", description: "Use blue" }],
      },
    ],
  },
});
let silentAnswer = false;
const service = createControlService({
  decide(command) {
    if (command.type !== "QuestionRespond") return [];
    if (
      command.sessionId !== sessionA ||
      command.payload.questionId !== "color" ||
      command.payload.answers[0]?.[0] !== "Blue"
    )
      throw new Error("Unexpected fixture reply");
    return [
      {
        eventId: "library-done",
        taskId: "library-task",
        type: "TaskCompleted",
        source: "operator",
        ingestionPolicy: "eligible",
        payload: { summary: "Color saved" },
      },
    ];
  },
  afterCommit(command) {
    if (command.type === "QuestionRespond") {
      ledger.transitionOperatorAction(command.commandId, "pending", "completed");
      silentAnswer = true;
    }
  },
  hostname: "127.0.0.1",
  port: 0,
  ledger,
  authenticate(request) {
    const authorization = request.headers.get("authorization");
    const enrolled = authorization?.startsWith("Bearer ")
      ? ledger.authenticateAndroidDevice(authorization.slice("Bearer ".length))
      : undefined;
    return enrolled ? { kind: "device" as const, deviceId: enrolled.deviceId } : false;
  },
  prepareSession: async () => ({ commit() {}, async rollback() {} }),
  onSession: ({ sessionId, connectionEpoch }) => {
    if (sessionId === sessionA && explicitResumeSessionId === undefined) {
      explicitResumeSessionId = sessionId;
      explicitResumeEpoch = connectionEpoch;
    }
  },
  prepareReset: async (command) => {
    const current = ledger.assertSessionResetAllowed(command);
    const next = binding(command.sessionId, current.threadGeneration + 1);
    backendGenerations.set(next.opencodeSessionId, { contentItems: 0 });
    let committed = false;
    return {
      binding: next,
      commit() {
        committed = true;
      },
      async rollback() {
        if (!committed) backendGenerations.delete(next.opencodeSessionId);
      },
    };
  },
  executeDeletion: async (command, actorId, androidDeviceId) => {
    const prepared = ledger.prepareDeletion(command, actorId, androidDeviceId);
    let operation = prepared.operation;
    for (const target of operation.targets) {
      if (target.state === "verified-absent") continue;
      if (
        !injectedIndeterminate &&
        command.type === "HistoryDeleteSession" &&
        command.payload.targetSessionId === sessionA
      ) {
        await Bun.sleep(350);
        injectedIndeterminate = true;
        operation = ledger.recordDeletionTargetResult(
          operation.deletionOperationId,
          target.opencodeSessionId,
          { state: "indeterminate", error: "acceptance absence verification timeout" },
        );
        continue;
      }
      backendGenerations.delete(target.opencodeSessionId);
      operation = ledger.recordDeletionTargetResult(
        operation.deletionOperationId,
        target.opencodeSessionId,
        { state: "verified-absent" },
      );
    }
    return operation.state === "backend-verified"
      ? ledger.finalizeDeletion(operation.deletionOperationId)
      : ledger.deletionResult(operation.deletionOperationId, prepared.duplicate);
  },
  retryDeletion: async (deletionOperationId, actorId, androidDeviceId) => {
    await Bun.sleep(350);
    let operation = ledger.deletionOperationForRetry(deletionOperationId, actorId, androidDeviceId);
    for (const target of operation.targets) {
      if (target.state === "verified-absent") continue;
      backendGenerations.delete(target.opencodeSessionId);
      operation = ledger.recordDeletionTargetResult(deletionOperationId, target.opencodeSessionId, {
        state: "verified-absent",
      });
    }
    return ledger.finalizeDeletion(operation.deletionOperationId);
  },
  revokeAndroidDevice: (revokedDeviceId) => ledger.revokeAndroidDevice(revokedDeviceId),
});

const adb = (...args: string[]) => Bun.$`adb -s ${device} ${args}`.quiet();

async function runChecked(command: string[], cwd: string) {
  const child = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0)
    throw new Error(
      `Acceptance prerequisite failed: ${command.join(" ")} (${JSON.stringify({ stdout, stderr })})`,
    );
}

async function protocol(connection: WebSocket, method: string, params: unknown): Promise<any> {
  const id = ++requestId;
  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`${method} timed out`)), 20_000);
    const listener = (event: MessageEvent) => {
      const value = JSON.parse(String(event.data));
      if (value.id !== id) return;
      clearTimeout(timeout);
      connection.removeEventListener("message", listener);
      if (value.error || value.result?.exceptionDetails) reject(new Error(`${method} failed`));
      else resolve(value.result);
    };
    connection.addEventListener("message", listener);
    connection.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression: string): Promise<any> {
  if (!socket) throw new Error("WebView debugger is unavailable");
  const value = await protocol(socket, "Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  return value.result?.value;
}

async function waitFor(expression: string, description: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(`Boolean(${expression})`)) return;
    } catch {
      // A reload briefly invalidates the execution context.
    }
    await Bun.sleep(100);
  }
  let ui: unknown;
  try {
    ui = await evaluate(`({
      result: document.querySelector('#result')?.textContent,
      connection: document.querySelector('#connection')?.textContent,
      voiceAction: document.querySelector('#voice-toggle')?.textContent.trim(),
      lifecycle: document.querySelector('#session-lifecycle-status')?.textContent,
      sessions: [...document.querySelectorAll('.session-item')].map((item) => item.textContent),
    })`);
  } catch {
    ui = "unavailable";
  }
  throw new Error(
    `Timed out waiting for ${description} (${JSON.stringify({
      ui,
      catalog: ledger.sessionCatalogPage(deviceId, { limit: 50 }),
      status: ledger.sessionCatalogStatus(deviceId),
    })})`,
  );
}

async function waitForServer(predicate: () => boolean, description: string, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

const row = (sessionId: string) => `document.querySelector('[data-session-id="${sessionId}"]')`;
const action = (sessionId: string, label: string) =>
  `[...(${row(sessionId)}?.querySelectorAll('.session-actions button') ?? [])].find(b => b.textContent === ${JSON.stringify(label)})`;
const clickAction = (sessionId: string, label: string) =>
  `(() => { const button = ${action(sessionId, label)}; if (!(button instanceof HTMLButtonElement)) throw new Error('session action unavailable'); button.click(); })()`;

let result:
  | {
      exactResume: boolean;
      silentAnswer: boolean;
      resetEmptyGeneration: boolean;
      outstandingBlocked: boolean;
      indeterminateVisible: boolean;
      revocationBlocked: boolean;
      retryRevocationBlocked: boolean;
      deleteOneFinalized: boolean;
      deleteAllFinalized: boolean;
      revokedAfterward: boolean;
      confirmations: number;
      backendGenerationsAbsent: boolean;
    }
  | undefined;

try {
  await runChecked([process.execPath, "run", "android:sync"], repositoryRoot);
  await runChecked(
    ["mise", "exec", "--", "./gradlew", ":app:installDebug", ":app:installDebugAndroidTest"],
    androidProject,
  );
  await adb("reverse", `tcp:${service.port}`, `tcp:${service.port}`);
  forwarded = true;
  await adb("shell", "pm", "clear", ANDROID_DEBUG_APPLICATION_ID);
  const instrumentation = Bun.spawn([
    "adb",
    "-s",
    device,
    "shell",
    "am",
    "instrument",
    "-w",
    "-e",
    "class",
    "com.heliasar.overseer.AcceptanceEnrollmentSeedTest#seedsOnlyAnExplicitLifecycleAcceptanceRun",
    "-e",
    "overseerLifecycleAcceptance",
    "1",
    "-e",
    "origin",
    `http://127.0.0.1:${service.port}`,
    "-e",
    "deviceId",
    deviceId,
    "-e",
    "displayName",
    displayName.replaceAll(" ", "_"),
    "-e",
    "credential",
    credential,
    `${ANDROID_DEBUG_TEST_APPLICATION_ID}/androidx.test.runner.AndroidJUnitRunner`,
  ]);
  const instrumentationOutput = await new Response(instrumentation.stdout).text();
  if ((await instrumentation.exited) !== 0 || !instrumentationOutput.includes("OK (1 test)"))
    throw new Error("Acceptance enrollment instrumentation failed");

  const driver = process.env.OVERSEER_ANDROID_DRIVER;
  if (driver)
    await runChecked([driver, "open", ANDROID_DEBUG_APPLICATION_ID, "--relaunch"], repositoryRoot);
  else await adb("shell", "am", "start", "-n", ANDROID_DEBUG_MAIN_ACTIVITY);
  await Bun.sleep(1_000);
  const pid = (await adb("shell", "pidof", ANDROID_DEBUG_APPLICATION_ID)).text().trim();
  if (!/^\d+$/.test(pid)) throw new Error("Android app is not running");
  devtoolsForwardPort = (
    await adb("forward", "tcp:0", `localabstract:webview_devtools_remote_${pid}`)
  )
    .text()
    .trim();
  if (!/^\d+$/.test(devtoolsForwardPort)) throw new Error("ADB did not allocate a DevTools port");
  const targets = (await (
    await fetch(`http://127.0.0.1:${devtoolsForwardPort}/json`)
  ).json()) as Array<{ webSocketDebuggerUrl?: string }>;
  const target = targets.find(
    ({ webSocketDebuggerUrl }) => webSocketDebuggerUrl,
  )?.webSocketDebuggerUrl;
  if (!target) throw new Error("Android WebView debug target is unavailable");
  socket = new WebSocket(target);
  await new Promise<void>((resolve, reject) => {
    socket!.addEventListener("open", () => resolve(), { once: true });
    socket!.addEventListener("error", () => reject(new Error("WebView debug socket failed")), {
      once: true,
    });
  });
  await waitFor(
    `${row(sessionA)} && ${row(sessionB)} && ${row(blockedSession)}`,
    "session catalog",
  );
  await evaluate(
    "window.__overseerConfirmations = []; window.confirm = (message) => { window.__overseerConfirmations.push(String(message)); return true; };",
  );

  const resumedBinding = ledger.operatorBinding(sessionA)!;
  await evaluate(`${row(sessionA)}?.querySelector('.session-row')?.click()`);
  await waitForServer(() => explicitResumeSessionId === sessionA, "explicit Resume control path");
  const bindingAfterResume = ledger.operatorBinding(sessionA)!;
  const exactResume =
    explicitResumeEpoch !== undefined &&
    explicitResumeEpoch > 1 &&
    bindingAfterResume.opencodeSessionId === resumedBinding.opencodeSessionId &&
    bindingAfterResume.threadGeneration === resumedBinding.threadGeneration &&
    bindingAfterResume.contextEpoch === resumedBinding.contextEpoch;
  await waitFor(
    "document.querySelector('#connection')?.textContent === 'Thread connected' && document.querySelector('#voice-toggle')?.textContent.trim() === 'Start voice'",
    "silent control resume without starting voice",
  );
  await waitFor(
    `${action(sessionA, "Reset")}?.disabled === false`,
    "lifecycle controls after exact Resume cleanup",
  );

  await waitFor("document.querySelector('#question')?.hidden === false", "silent question replay");
  await evaluate(
    "document.querySelector('#question-form input[value=Blue]').click(); document.querySelector('#question-form').requestSubmit()",
  );
  await waitForServer(() => silentAnswer, "answer sent without starting voice");

  await evaluate(clickAction(sessionA, "Reset"));
  await waitFor(
    "document.querySelector('#session-lifecycle-status')?.textContent?.includes('verified empty operator thread')",
    "verified Reset generation",
  );
  const resetBinding = ledger.operatorBinding(sessionA);
  const resetEmptyGeneration =
    resetBinding?.threadGeneration === 2 &&
    resetBinding.contextEpoch === 2 &&
    backendGenerations.get(resetBinding.opencodeSessionId)?.contentItems === 0;

  const outstandingBlocked = Boolean(
    await evaluate(`(() => {
      return ${action(blockedSession, "Reset")}?.disabled === true && ${action(blockedSession, "Delete")}?.disabled === true &&
        document.querySelector('#delete-all-sessions')?.disabled === true;
    })()`),
  );

  await evaluate(clickAction(sessionA, "Delete"));
  await waitFor(
    "document.querySelector('#revoke')?.disabled === true",
    "revocation blocking during lifecycle work",
  );
  const revocationBlocked = true;
  await waitFor(
    "document.querySelector('#session-lifecycle-status')?.textContent?.includes('Deletion is uncertain')",
    "visible indeterminate deletion",
  );
  const indeterminateVisible = Boolean(await evaluate(`!!${action(sessionA, "Retry deletion")}`));
  await evaluate(clickAction(sessionA, "Retry deletion"));
  await waitFor(
    "document.querySelector('#revoke')?.disabled === true",
    "revocation blocking during deletion retry",
  );
  const retryRevocationBlocked = true;
  await waitFor(`!${row(sessionA)}`, "delete-one local finalization");
  const deleteOneFinalized =
    ledger.deletionOperation(
      ledger.database
        .query<{ deletion_operation_id: string }, []>(
          "SELECT deletion_operation_id FROM deletion_operations WHERE target_session_id = ? ORDER BY created_at DESC LIMIT 1",
        )
        .get(sessionA)!.deletion_operation_id,
    )?.state === "finalized";
  const confirmationsBeforeReload = Number(
    await evaluate("window.__overseerConfirmations?.length ?? 0"),
  );

  ledger.transitionTaskDispatch(blockedCommandId, "pending", "completed");
  await evaluate("location.reload()");
  await waitFor(`${row(sessionB)} && ${row(blockedSession)}`, "refreshed unblocked catalog");
  await evaluate(
    "window.__overseerConfirmations = []; window.confirm = (message) => { window.__overseerConfirmations.push(String(message)); return true; };",
  );
  await waitFor(
    "document.querySelector('#delete-all-sessions')?.disabled === false",
    "enabled device-scoped delete all",
  );
  await evaluate("document.querySelector('#delete-all-sessions').click()");
  await waitFor(
    "document.querySelectorAll('.session-item').length === 0 && document.querySelector('#session-lifecycle-status')?.textContent?.includes('owned by this phone was deleted')",
    "delete-all backend and local finalization",
  );
  const deleteAllFinalized = !ledger.sessionCatalogStatus(deviceId).hasSessions;

  await evaluate("document.querySelector('#revoke').click()");
  await waitFor(
    "document.querySelector('#enrollment')?.hidden === false",
    "revocation enrollment screen",
  );
  const revokedAfterward = ledger
    .androidDevices()
    .some((item) => item.deviceId === deviceId && item.status === "revoked");
  const confirmations =
    confirmationsBeforeReload +
    Number(await evaluate("window.__overseerConfirmations?.length ?? 0"));
  result = {
    exactResume,
    silentAnswer,
    resetEmptyGeneration,
    outstandingBlocked,
    indeterminateVisible,
    revocationBlocked,
    retryRevocationBlocked,
    deleteOneFinalized,
    deleteAllFinalized,
    revokedAfterward,
    confirmations,
    backendGenerationsAbsent: backendGenerations.size === 0,
  };
} finally {
  socket?.close();
  await adb("shell", "am", "force-stop", ANDROID_DEBUG_APPLICATION_ID).catch(() => undefined);
  if (devtoolsForwardPort)
    await adb("forward", "--remove", `tcp:${devtoolsForwardPort}`).catch(() => undefined);
  if (forwarded) await adb("reverse", "--remove", `tcp:${service.port}`).catch(() => undefined);
  await adb("shell", "pm", "clear", ANDROID_DEBUG_APPLICATION_ID).catch(() => undefined);
  await adb("shell", "pm", "clear", ANDROID_DEBUG_TEST_APPLICATION_ID).catch(() => undefined);
  await service.close();
  ledger.close();
}

if (
  !result ||
  Object.entries(result).some(([key, value]) => key !== "confirmations" && value !== true)
)
  throw new Error(`Android lifecycle acceptance failed (${JSON.stringify(result)})`);
if (result.confirmations < 4)
  throw new Error("Reset, delete-one, delete-all, and revocation confirmations were not observed");
console.log(JSON.stringify(result));
