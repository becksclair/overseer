import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { SAGA_PRODUCTION_CONTROL_URL } from "../apps/desktop/src/control-routing.ts";
import {
  installInterruptedCleanup,
  runAllCleanupActions,
  throwIfInterrupted,
} from "./run-saga-production-artifact-integration.ts";
import { resolveVoiceFixtureService } from "./voice-fixture-service.ts";
import {
  createLeaseHttpClient,
  deleteExactLeaseSession,
  environmentWithoutSagaProductionSecrets,
  sagaProductionCodingInputs,
  sanitizedProductionCodingResult,
  type DeletionStatus,
  type ExactSessionDeletionTransport,
} from "./saga-production-coding-lease-client.ts";

type LocalFallbackState = { overseerdProcesses: number; port8787Listeners: number };

function controlHttpBaseUrl(): string {
  const url = new URL(SAGA_PRODUCTION_CONTROL_URL);
  url.protocol = "https:";
  url.pathname = "/";
  return url.toString();
}

async function localFallbackState(procRoot = "/proc"): Promise<LocalFallbackState> {
  const names: string[] = [];
  for (const entry of await readdir(procRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const name = await readFile(join(procRoot, entry.name, "comm"), "utf8").catch(() => "");
    if (name) names.push(name.trim());
  }
  const expectedPort = (8787).toString(16).toUpperCase().padStart(4, "0");
  const listeners = (
    await Promise.all(["tcp", "tcp6"].map((name) => readFile(join(procRoot, "net", name), "utf8")))
  ).flatMap((table) => table.split("\n").slice(1));
  return {
    overseerdProcesses: names.filter((name) => name === "overseerd").length,
    port8787Listeners: listeners.filter((line) => {
      const fields = line.trim().split(/\s+/);
      return fields[1]?.split(":").at(-1)?.toUpperCase() === expectedPort && fields[3] === "0A";
    }).length,
  };
}

function assertNoLocalFallback(state: LocalFallbackState, phase: string): void {
  if (state.overseerdProcesses || state.port8787Listeners)
    throw new Error(`Local overseerd/:8787 fallback exists ${phase}`);
}

async function runCommand(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    onSpawn?: (child: ChildProcess) => void;
  },
): Promise<void> {
  const child = spawn(command, args, {
    cwd: options.cwd,
    detached: true,
    env: options.env,
    stdio: ["ignore", "inherit", "inherit"],
  });
  options.onSpawn?.(child);
  const code = await new Promise<number | null>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", resolveExit);
  });
  if (code !== 0) throw new Error(`${command} failed with code ${code}`);
}

export function createSerializedProductionCodingCleanup(
  actions: readonly (() => Promise<void>)[],
): () => Promise<unknown[]> {
  let cleanup: Promise<unknown[]> | undefined;
  return () => (cleanup ??= runAllCleanupActions(actions));
}

export function createCleanupOwnedLeaseAcquisition<T extends { credential: string }>() {
  let preparation: Promise<T> | undefined;
  let credential: string | undefined;
  return {
    start(operation: Promise<T>): Promise<T> {
      if (preparation) throw new Error("Production coding lease acquisition already started");
      preparation = operation.then((prepared) => {
        credential = prepared.credential;
        return prepared;
      });
      return preparation;
    },
    async credentialForCleanup(): Promise<string | undefined> {
      if (!credential && preparation) credential = (await preparation).credential;
      return credential;
    },
  };
}

async function synthesizeFixture(output: string): Promise<void> {
  const service = await resolveVoiceFixtureService();
  const native = `${output}.native.wav`;
  const response = await fetch(`${service.openai_base_url}/audio/speech`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${service.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-4o-mini-tts",
      input:
        "Ask the operator to complete the production coding acceptance task. Do not do it yourself.",
      response_format: "wav",
      speed: 1,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Voice fixture synthesis returned HTTP ${response.status}`);
  await writeFile(native, Buffer.from(await response.arrayBuffer()), { mode: 0o600 });
  const converted = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      native,
      "-ar",
      "48000",
      "-ac",
      "2",
      "-af",
      "silenceremove=stop_periods=-1:stop_duration=0.25:stop_threshold=-42dB,adelay=3000:all=1,apad=pad_dur=1",
      "-c:a",
      "pcm_s16le",
      output,
    ],
    { stdio: "ignore" },
  );
  if (converted.status !== 0) throw new Error("ffmpeg could not create the fixed voice fixture");
}

async function waitForAppResult(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ pass: boolean }> {
  return await new Promise((resolveResult, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("Production coding app timed out")), timeoutMs);
    const receive = (chunk: Buffer | string) => {
      output = `${output}${String(chunk)}`.slice(-256_000);
      const match = /OVERSEER_VOICE_RESULT=(\{[^\n]+\})/.exec(output);
      if (!match?.[1]) return;
      clearTimeout(timer);
      try {
        resolveResult(JSON.parse(match[1]));
      } catch {
        reject(new Error("Production coding app emitted invalid evidence"));
      }
    };
    child.stdout?.on("data", receive);
    child.stderr?.on("data", receive);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Production coding app exited before evidence with code ${code}`));
    });
  });
}

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  const pid = child?.pid;
  if (!pid || !processGroupExists(pid)) return;
  process.kill(-pid, "SIGTERM");
  const deadline = Date.now() + 3_000;
  while (processGroupExists(pid) && Date.now() < deadline) await Bun.sleep(50);
  if (!processGroupExists(pid)) return;
  process.kill(-pid, "SIGKILL");
  const killDeadline = Date.now() + 3_000;
  while (processGroupExists(pid) && Date.now() < killDeadline) await Bun.sleep(50);
  if (processGroupExists(pid)) throw new Error("Production coding app process group did not exit");
}

function websocketMessage(
  socket: WebSocket,
  predicate: (value: any) => boolean,
  timeoutMs = 15_000,
) {
  return new Promise<any>((resolveMessage, reject) => {
    const timer = setTimeout(
      () => finish(undefined, new Error("Saga control response timed out")),
      timeoutMs,
    );
    const receive = (raw: WebSocket.RawData) => {
      let value: any;
      try {
        value = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (value?.type === "error") {
        finish(undefined, new Error(value.error?.message ?? "Saga control rejected the request"));
        return;
      }
      if (predicate(value)) finish(value);
    };
    const finish = (value?: any, error?: Error) => {
      clearTimeout(timer);
      socket.off("message", receive);
      if (error) reject(error);
      else resolveMessage(value);
    };
    socket.on("message", receive);
  });
}

async function controlResponseBody(response: Response) {
  const body = (await response.json()) as any;
  if (!response.ok) throw new Error(body?.error?.message ?? `Saga control HTTP ${response.status}`);
  return body;
}

function exactDeletionTransport(
  baseUrl: string,
  controlToken: string,
  clientId: string,
): ExactSessionDeletionTransport {
  const headers = {
    Authorization: `Bearer ${controlToken}`,
    "Content-Type": "application/json",
    "X-Client-Id": clientId,
  };
  return {
    async preview(sessionId) {
      return await controlResponseBody(
        await fetch(new URL("/v1/history/deletion-previews", baseUrl), {
          method: "POST",
          headers,
          body: JSON.stringify({ scope: { kind: "session", sessionId } }),
          signal: AbortSignal.timeout(10_000),
        }),
      );
    },
    async confirm(sessionId, confirmationToken) {
      const socket = new WebSocket(SAGA_PRODUCTION_CONTROL_URL, {
        headers: { Authorization: `Bearer ${controlToken}`, "X-Client-Id": clientId },
        handshakeTimeout: 10_000,
      });
      try {
        await new Promise<void>((resolveOpen, reject) => {
          socket.once("open", resolveOpen);
          socket.once("error", reject);
        });
        const sessionResponse = websocketMessage(
          socket,
          (value) => value?.type === "session" && value.sessionId === sessionId,
        );
        socket.send(
          JSON.stringify({
            type: "resume",
            sessionId,
            provider: "openai",
            owner: "desktop",
            afterSequence: 0,
          }),
        );
        const session = await sessionResponse;
        const commandId = randomUUID();
        const commandResponse = websocketMessage(
          socket,
          (value) => value?.type === "command" && value.commandId === commandId,
          60_000,
        );
        socket.send(
          JSON.stringify({
            protocolVersion: 1,
            sessionId,
            provider: "openai",
            connectionEpoch: session.connectionEpoch,
            eventId: randomUUID(),
            commandId,
            source: "desktop",
            ingestionPolicy: "eligible",
            createdAt: new Date().toISOString(),
            type: "HistoryDeleteSession",
            payload: { targetSessionId: sessionId, confirmationToken },
          }),
        );
        const response = await commandResponse;
        const deletion = response?.outcome?.deletion;
        if (!deletion?.deletionOperationId || !deletion.state)
          throw new Error("Exact session deletion returned no status");
        return deletion as DeletionStatus;
      } finally {
        socket.close();
      }
    },
    async retry(deletionOperationId) {
      return await controlResponseBody(
        await fetch(
          new URL(
            `/v1/history/deletion-operations/${encodeURIComponent(deletionOperationId)}/retry`,
            baseUrl,
          ),
          { method: "POST", headers, signal: AbortSignal.timeout(60_000) },
        ),
      );
    },
    async sessionExists(sessionId) {
      const catalog = await controlResponseBody(
        await fetch(new URL("/v1/sessions", baseUrl), {
          headers: { Authorization: `Bearer ${controlToken}` },
          signal: AbortSignal.timeout(10_000),
        }),
      );
      return Array.isArray(catalog.sessions)
        ? catalog.sessions.some((session: any) => session?.sessionId === sessionId)
        : true;
    },
  };
}

export async function runSagaProductionCodingAcceptance() {
  const projectRoot = resolve(import.meta.dir, "..");
  const inputs = sagaProductionCodingInputs(process.env);
  const runId = randomUUID();
  const stagedRoot = join(projectRoot, "dist", "release", `saga-production-coding-${runId}`);
  const temporaryRoot = await mkdtemp(join(tmpdir(), "overseer-saga-production-coding-"));
  const profile = join(temporaryRoot, "profile");
  const audioFixture = join(temporaryRoot, "caller.wav");
  const leaseClient = createLeaseHttpClient(controlHttpBaseUrl(), inputs.controlToken);
  const leaseAcquisition =
    createCleanupOwnedLeaseAcquisition<Awaited<ReturnType<typeof leaseClient.prepare>>>();
  let leaseCredential: string | undefined;
  let buildChild: ChildProcess | undefined;
  let child: ChildProcess | undefined;
  let appPassed = false;
  let observedStatus: Awaited<ReturnType<typeof leaseClient.status>> | undefined;
  let deletion: { retryCount: number; verifiedAbsent: true } | undefined;
  let fixtureReleased = false;
  let primaryError: unknown;
  let interrupted = false;
  const fallbackStates: LocalFallbackState[] = [];
  const cleanup = createSerializedProductionCodingCleanup([
    async () => await stopChild(child),
    async () => await stopChild(buildChild),
    async () => {
      leaseCredential ??= await leaseAcquisition.credentialForCleanup();
      if (!leaseCredential) return;
      observedStatus ??= await leaseClient.status(leaseCredential);
      if (observedStatus.voiceSessionId && observedStatus.opencodeSessionId) {
        const result = await deleteExactLeaseSession(
          {
            voiceSessionId: observedStatus.voiceSessionId,
            opencodeSessionId: observedStatus.opencodeSessionId,
          },
          exactDeletionTransport(controlHttpBaseUrl(), inputs.controlToken, `acceptance-${runId}`),
        );
        deletion = { retryCount: result.retryCount, verifiedAbsent: true };
      }
      const released = await leaseClient.release(leaseCredential);
      fixtureReleased = released.state === "cleaned" && !released.fixture.present;
    },
    async () => {
      const after = await localFallbackState();
      assertNoLocalFallback(after, "after cleanup");
      fallbackStates.push(after);
    },
    async () => await rm(temporaryRoot, { recursive: true, force: true }),
    async () => await rm(stagedRoot, { recursive: true, force: true }),
  ]);
  const disposeInterruptedCleanup = installInterruptedCleanup(cleanup, process, () => {
    interrupted = true;
  });
  try {
    throwIfInterrupted(interrupted);
    const buildEnvironment = environmentWithoutSagaProductionSecrets(process.env);
    buildEnvironment.EWC_NATIVE_ARTIFACT = inputs.nativeArtifact;
    await runCommand(
      "bun",
      ["run", "release:build", "--version", "0.1.0-saga-coding", "--output", stagedRoot],
      {
        cwd: projectRoot,
        env: buildEnvironment,
        onSpawn: (spawned) => (buildChild = spawned),
      },
    );
    throwIfInterrupted(interrupted);
    await synthesizeFixture(audioFixture);
    throwIfInterrupted(interrupted);
    const before = await localFallbackState();
    assertNoLocalFallback(before, "before launch");
    fallbackStates.push(before);

    throwIfInterrupted(interrupted);
    const prepared = await leaseAcquisition.start(leaseClient.prepare(runId));
    leaseCredential = prepared.credential;
    throwIfInterrupted(interrupted);
    const environment = environmentWithoutSagaProductionSecrets(process.env);
    environment.OVERSEER_RUNTIME_ENVIRONMENT = "production";
    environment.OVERSEER_CONTROL_TOKEN = inputs.controlToken;
    environment.OVERSEER_PRODUCTION_CODING_LEASE = leaseCredential;
    const executable = join(stagedRoot, "usr/lib/overseer/electron/overseer");
    child = spawn(
      executable,
      [
        "--no-sandbox",
        `--user-data-dir=${profile}`,
        "--fake-media",
        "--voice-harness",
        "--voice-scenario=coding-acceptance",
        `--audio-fixture=${audioFixture}%noloop`,
      ],
      {
        cwd: projectRoot,
        detached: true,
        env: environment,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const appResult = await waitForAppResult(child, 240_000);
    throwIfInterrupted(interrupted);
    appPassed = appResult.pass === true;
    if (!appPassed) throw new Error("Packaged production coding app reported failure");
    observedStatus = await leaseClient.status(leaseCredential);
    if (
      !observedStatus.fixture.artifactChanged ||
      !observedStatus.instructionDispatched ||
      JSON.stringify(observedStatus.fixture.files) !==
        JSON.stringify(["acceptance-target.test.ts", "acceptance-target.ts"])
    )
      throw new Error("Daemon-owned fixed coding workflow was not verified");
    const during = await localFallbackState();
    assertNoLocalFallback(during, "during launch");
    fallbackStates.push(during);
  } catch (error) {
    primaryError = error;
  } finally {
    const cleanupErrors = await cleanup();
    primaryError ??= cleanupErrors[0];
    disposeInterruptedCleanup();
  }
  if (primaryError) throw primaryError;
  if (!observedStatus || !deletion || fallbackStates.length !== 3)
    throw new Error("Production coding acceptance evidence was incomplete");
  return sanitizedProductionCodingResult({
    appPassed,
    status: observedStatus,
    deletion,
    fixtureReleased,
    localFallbackAbsent: fallbackStates.every(
      (state) => state.overseerdProcesses === 0 && state.port8787Listeners === 0,
    ),
  });
}

if (import.meta.main) {
  try {
    process.stdout.write(`${JSON.stringify(await runSagaProductionCodingAcceptance())}\n`);
  } catch {
    process.stderr.write(
      "Saga production coding acceptance failed; protected details suppressed\n",
    );
    process.exitCode = 1;
  }
}
