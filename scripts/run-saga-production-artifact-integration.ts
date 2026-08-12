import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  resolveDesktopControlRoute,
  SAGA_PRODUCTION_CONTROL_URL,
} from "../apps/desktop/src/control-routing";

export const SAGA_PRODUCTION_ARTIFACT_OPT_IN =
  "I_UNDERSTAND_THIS_LAUNCHES_THE_PRODUCTION_APP_AGAINST_SAGA_READ_ONLY";

export interface ProductionArtifactIntegrationInputs {
  controlToken: string;
  nativeArtifact: string;
}

export interface LocalFallbackState {
  overseerdProcesses: number;
  port8787Listeners: number;
}

interface ObservedRendererProof {
  artifactRenderer: boolean;
  healthOnline: boolean;
  catalogAvailable: boolean;
  catalogBodyKeys: string[];
  catalogEnvelopeValid: boolean;
  sessionCount: number | null;
}

interface ProductionArtifactProof {
  kind: "saga-production-artifact-integration";
  outcome: "observed-pass";
  endpoint: "canonical-saga";
  productionRuntime: true;
  artifactRenderer: true;
  healthOnline: true;
  authenticatedSessionCatalog: true;
  catalogBodyKeys: ["hasMore", "nextCursor", "sessions"];
  sessionCount: number;
  localFallback: {
    before: LocalFallbackState;
    during: LocalFallbackState;
    after: LocalFallbackState;
  };
  cleanup: {
    artifactExited: true;
    profileRemoved: true;
    stagedArtifactRemoved: true;
  };
}

class InputError extends Error {}

function required(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name];
  if (!value) throw new InputError(`${name} is required`);
  if (value.includes("\n") || value.includes("\r"))
    throw new InputError(`${name} must be a single-line value`);
  return value;
}

export function productionArtifactIntegrationInputs(
  environment: NodeJS.ProcessEnv,
): ProductionArtifactIntegrationInputs {
  if (environment.OVERSEER_SAGA_PRODUCTION_ARTIFACT_READ_ONLY !== SAGA_PRODUCTION_ARTIFACT_OPT_IN) {
    throw new InputError(
      `OVERSEER_SAGA_PRODUCTION_ARTIFACT_READ_ONLY must equal ${SAGA_PRODUCTION_ARTIFACT_OPT_IN}`,
    );
  }
  if (environment.OVERSEER_CONTROL_URL !== undefined) {
    throw new InputError("OVERSEER_CONTROL_URL must be unset for the production artifact test");
  }
  const controlToken = required(environment, "OVERSEER_CONTROL_TOKEN");
  const nativeArtifact = required(environment, "EWC_NATIVE_ARTIFACT");
  if (!nativeArtifact.startsWith("/")) {
    throw new InputError("EWC_NATIVE_ARTIFACT must be an absolute path");
  }
  const route = resolveDesktopControlRoute(true, {
    OVERSEER_RUNTIME_ENVIRONMENT: "production",
    OVERSEER_CONTROL_TOKEN: controlToken,
  });
  if (route.url !== SAGA_PRODUCTION_CONTROL_URL || route.environment !== "production") {
    throw new InputError("packaged production routing must target canonical Saga");
  }
  return { controlToken, nativeArtifact };
}

export function environmentWithoutProductionSecrets(
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const sanitized = { ...environment };
  delete sanitized.OVERSEER_CONTROL_TOKEN;
  delete sanitized.OVERSEER_CONTROL_URL;
  delete sanitized.OVERSEER_DESKTOP_DEV_URL;
  delete sanitized.OVERSEER_SAGA_PRODUCTION_ARTIFACT_READ_ONLY;
  delete sanitized.OVERSEER_SAGA_INTEGRATION_READ_ONLY;
  delete sanitized.OVERSEER_SAGA_INTEGRATION_CONTROL_URL;
  delete sanitized.OVERSEER_SAGA_INTEGRATION_CONTROL_TOKEN;
  return sanitized;
}

export function countListeningPort(table: string, port: number): number {
  const expectedPort = port.toString(16).toUpperCase().padStart(4, "0");
  return table
    .split("\n")
    .slice(1)
    .filter((line) => {
      const fields = line.trim().split(/\s+/);
      const localPort = fields[1]?.split(":").at(-1)?.toUpperCase();
      return localPort === expectedPort && fields[3] === "0A";
    }).length;
}

export function localFallbackStateFrom(
  processNames: readonly string[],
  tcpTables: readonly string[],
): LocalFallbackState {
  return {
    overseerdProcesses: processNames.filter((name) => name.trim() === "overseerd").length,
    port8787Listeners: tcpTables.reduce(
      (count, table) => count + countListeningPort(table, 8787),
      0,
    ),
  };
}

async function readLocalFallbackState(procRoot = "/proc"): Promise<LocalFallbackState> {
  const processNames: string[] = [];
  for (const entry of await readdir(procRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const name = await readFile(join(procRoot, entry.name, "comm"), "utf8").catch(() => "");
    if (name) processNames.push(name);
  }
  const tcpTables = await Promise.all(
    ["tcp", "tcp6"].map((name) => readFile(join(procRoot, "net", name), "utf8")),
  );
  return localFallbackStateFrom(processNames, tcpTables);
}

function assertNoLocalFallback(state: LocalFallbackState, phase: string): void {
  if (state.overseerdProcesses !== 0 || state.port8787Listeners !== 0) {
    throw new Error(`local daemon fallback guard failed ${phase}`);
  }
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise((resolveExit) => {
    const timer = setTimeout(() => resolveExit(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit(true);
    });
  });
}

interface ProcessGroupOperations {
  exists(pid: number): boolean;
  signal(pid: number, signal: NodeJS.Signals): void;
  sleep(milliseconds: number): Promise<void>;
  now(): number;
}

const processGroupOperations: ProcessGroupOperations = {
  exists(pid) {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return false;
      if (code === "EPERM") return true;
      throw error;
    }
  },
  signal(pid, signal) {
    process.kill(-pid, signal);
  },
  sleep(milliseconds) {
    return Bun.sleep(milliseconds);
  },
  now() {
    return Date.now();
  },
};

async function waitForProcessGroupExit(
  pid: number,
  timeoutMs: number,
  operations: ProcessGroupOperations,
): Promise<boolean> {
  const deadline = operations.now() + timeoutMs;
  while (operations.exists(pid)) {
    if (operations.now() >= deadline) return false;
    await operations.sleep(Math.min(50, deadline - operations.now()));
  }
  return true;
}

export async function stopProcessGroupById(
  pid: number,
  operations: ProcessGroupOperations = processGroupOperations,
): Promise<void> {
  if (!operations.exists(pid)) return;
  try {
    operations.signal(pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  if (await waitForProcessGroupExit(pid, 3_000, operations)) return;
  try {
    operations.signal(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  if (!(await waitForProcessGroupExit(pid, 3_000, operations))) {
    throw new Error("test-owned process group did not exit");
  }
}

async function stopExactProcessGroup(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  await stopProcessGroupById(child.pid);
  if (!(await waitForExit(child, 3_000))) throw new Error("process group leader did not exit");
}

export async function runAllCleanupActions(
  actions: readonly (() => Promise<void>)[],
): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const action of actions) {
    try {
      await action();
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

interface InterruptableProcess {
  once(signal: NodeJS.Signals, listener: () => void): unknown;
  off(signal: NodeJS.Signals, listener: () => void): unknown;
  exitCode: number | undefined;
  exit(code?: number): never;
}

export function installInterruptedCleanup(
  cleanup: () => Promise<void>,
  runtime: InterruptableProcess = process,
  onInterruption?: () => void,
): () => void {
  let handlingInterruption = false;
  const dispose = () => {
    runtime.off("SIGINT", onSigint);
    runtime.off("SIGTERM", onSigterm);
  };
  const handleInterruption = (exitCode: number) => {
    if (handlingInterruption) return;
    handlingInterruption = true;
    onInterruption?.();
    void cleanup().finally(() => {
      dispose();
      runtime.exitCode = exitCode;
      runtime.exit();
    });
  };
  const onSigint = () => handleInterruption(130);
  const onSigterm = () => handleInterruption(143);
  runtime.once("SIGINT", onSigint);
  runtime.once("SIGTERM", onSigterm);
  return dispose;
}

export function throwIfInterrupted(interrupted: boolean): void {
  if (interrupted) throw new Error("production integration interrupted");
}

async function runCommand(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; onSpawn?: (child: ChildProcess) => void },
): Promise<void> {
  const child = spawn(command, args, {
    cwd: options.cwd,
    detached: true,
    env: options.env,
    stdio: "ignore",
  });
  options.onSpawn?.(child);
  if (!(await waitForExit(child, 120_000))) {
    await stopExactProcessGroup(child);
    throw new Error("production artifact build timed out");
  }
  await stopExactProcessGroup(child);
  if (child.exitCode !== 0) throw new Error("production artifact build failed");
}

async function waitForCdpPort(profile: string, child: ChildProcess): Promise<number> {
  const activePort = join(profile, "DevToolsActivePort");
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error("production artifact exited before renderer inspection");
    const value = await readFile(activePort, "utf8").catch(() => "");
    const port = Number(value.split("\n", 1)[0]);
    if (Number.isInteger(port) && port >= 1_024 && port <= 65_535) return port;
    await Bun.sleep(50);
  }
  throw new Error("production artifact did not expose its bounded CDP endpoint");
}

export function rendererInspectionEnvironment(
  port: number,
  stagedRoot: string,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    PATH: environment.PATH,
    CDP_PORT: String(port),
    STAGED_ROOT: stagedRoot,
  };
}

const rendererInspectionProgram = String.raw`
import { chromium } from "playwright-core";

const browser = await chromium.connectOverCDP(
  "http://127.0.0.1:" + process.env.CDP_PORT,
  { timeout: 15_000 },
);
const expectedSuffix = "/usr/lib/overseer/electron/resources/app/renderer.html";
const deadline = Date.now() + 15_000;
let renderer;
while (Date.now() < deadline) {
  renderer = browser
    .contexts()
    .flatMap((context) => context.pages())
    .find((candidate) => candidate.url().endsWith(expectedSuffix));
  if (renderer) break;
  await new Promise((resolve) => setTimeout(resolve, 50));
}
if (!renderer) throw new Error("production artifact renderer was unavailable");
await renderer.waitForLoadState("domcontentloaded");
if (!decodeURIComponent(new URL(renderer.url()).pathname).startsWith(process.env.STAGED_ROOT + "/")) {
  throw new Error("renderer did not load from the staged production artifact");
}
const observed = await renderer.evaluate(async () => {
  const health = await window.overseer.service.health();
  const catalog = await window.overseer.history.page({ limit: 50 });
  const body =
    catalog?.available === true && catalog.body && typeof catalog.body === "object"
      ? catalog.body
      : null;
  const catalogBodyKeys = body ? Object.keys(body).toSorted() : [];
  const sessions = body && Array.isArray(body.sessions) ? body.sessions : null;
  const hasMore = body?.hasMore;
  const nextCursor = body?.nextCursor;
  const nextCursorValid =
    nextCursor === null || (typeof nextCursor === "string" && nextCursor.length > 0);
  return {
    artifactRenderer: location.pathname.endsWith(
      "/usr/lib/overseer/electron/resources/app/renderer.html",
    ),
    healthOnline: health?.online === true,
    catalogAvailable: catalog?.available === true,
    catalogBodyKeys,
    catalogEnvelopeValid:
      catalogBodyKeys.length === 3 &&
      catalogBodyKeys[0] === "hasMore" &&
      catalogBodyKeys[1] === "nextCursor" &&
      catalogBodyKeys[2] === "sessions" &&
      Array.isArray(sessions) &&
      typeof hasMore === "boolean" &&
      nextCursorValid &&
      hasMore === (nextCursor !== null),
    sessionCount: sessions?.length ?? null,
  };
});
process.stdout.write(JSON.stringify(observed) + "\n");
process.exit(0);
`;

async function inspectRenderer(port: number, stagedRoot: string): Promise<ObservedRendererProof> {
  const child = spawn("node", ["--input-type=module", "--eval", rendererInspectionProgram], {
    cwd: resolve(import.meta.dir, ".."),
    env: rendererInspectionEnvironment(port, stagedRoot, process.env),
    stdio: ["ignore", "pipe", "ignore"],
  });
  let output = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    output += chunk;
    if (output.length > 16_384) child.kill("SIGKILL");
  });
  if (!(await waitForExit(child, 35_000))) {
    child.kill("SIGKILL");
    throw new Error("production renderer inspection timed out");
  }
  if (child.exitCode !== 0 || output.length > 16_384) {
    throw new Error("production renderer inspection failed");
  }
  try {
    return JSON.parse(output) as ObservedRendererProof;
  } catch {
    throw new Error("production renderer inspection returned invalid evidence");
  }
}

export function sanitizedProductionProof(
  observed: ObservedRendererProof,
  localFallback: ProductionArtifactProof["localFallback"],
): Omit<ProductionArtifactProof, "cleanup"> {
  if (
    observed.artifactRenderer !== true ||
    observed.healthOnline !== true ||
    observed.catalogAvailable !== true ||
    observed.catalogEnvelopeValid !== true ||
    observed.sessionCount === null ||
    observed.catalogBodyKeys.length !== 3 ||
    observed.catalogBodyKeys[0] !== "hasMore" ||
    observed.catalogBodyKeys[1] !== "nextCursor" ||
    observed.catalogBodyKeys[2] !== "sessions"
  ) {
    throw new Error("production renderer did not return the required read-only Saga proof");
  }
  assertNoLocalFallback(localFallback.before, "before launch");
  assertNoLocalFallback(localFallback.during, "during launch");
  assertNoLocalFallback(localFallback.after, "after cleanup");
  return {
    kind: "saga-production-artifact-integration",
    outcome: "observed-pass",
    endpoint: "canonical-saga",
    productionRuntime: true,
    artifactRenderer: true,
    healthOnline: true,
    authenticatedSessionCatalog: true,
    catalogBodyKeys: ["hasMore", "nextCursor", "sessions"],
    sessionCount: observed.sessionCount,
    localFallback,
  };
}

async function run(): Promise<ProductionArtifactProof> {
  const projectRoot = resolve(import.meta.dir, "..");
  const inputs = productionArtifactIntegrationInputs(process.env);
  const stagedRoot = join(
    projectRoot,
    "dist/release",
    `saga-production-integration-${randomUUID()}`,
  );
  const temporaryRoot = await mkdtemp(join(tmpdir(), "overseer-saga-production-"));
  const profile = join(temporaryRoot, "profile");
  const logPath = join(temporaryRoot, "electron.log");
  let buildChild: ChildProcess | undefined;
  let child: ChildProcess | undefined;
  let observed: ObservedRendererProof | undefined;
  let before: LocalFallbackState | undefined;
  let during: LocalFallbackState | undefined;
  let runError: unknown;
  let interrupted = false;
  const disposeInterruptedCleanup = installInterruptedCleanup(
    async () => {
      await runAllCleanupActions([
        async () => {
          if (child) await stopExactProcessGroup(child);
        },
        async () => {
          if (buildChild) await stopExactProcessGroup(buildChild);
        },
        () => rm(temporaryRoot, { recursive: true, force: true }),
        () => rm(stagedRoot, { recursive: true, force: true }),
      ]);
    },
    process,
    () => {
      interrupted = true;
    },
  );
  try {
    try {
      throwIfInterrupted(interrupted);
      const buildEnvironment = environmentWithoutProductionSecrets(process.env);
      buildEnvironment.EWC_NATIVE_ARTIFACT = inputs.nativeArtifact;
      await runCommand(
        "bun",
        ["run", "release:build", "--version", "0.1.0-saga-integration", "--output", stagedRoot],
        { cwd: projectRoot, env: buildEnvironment, onSpawn: (spawned) => (buildChild = spawned) },
      );
      throwIfInterrupted(interrupted);
      before = await readLocalFallbackState();
      assertNoLocalFallback(before, "before launch");

      const executable = join(stagedRoot, "usr/lib/overseer/electron/overseer");
      const applicationEnvironment = environmentWithoutProductionSecrets(process.env);
      applicationEnvironment.OVERSEER_RUNTIME_ENVIRONMENT = "production";
      applicationEnvironment.OVERSEER_CONTROL_TOKEN = inputs.controlToken;
      const log = openSync(logPath, "w", 0o600);
      try {
        throwIfInterrupted(interrupted);
        child = spawn(
          executable,
          [
            "--no-sandbox",
            "--remote-debugging-address=127.0.0.1",
            "--remote-debugging-port=0",
            `--user-data-dir=${profile}`,
          ],
          {
            cwd: projectRoot,
            detached: true,
            env: applicationEnvironment,
            stdio: ["ignore", log, log],
          },
        );
      } finally {
        closeSync(log);
      }
      const port = await waitForCdpPort(profile, child);
      observed = await inspectRenderer(port, stagedRoot);
      during = await readLocalFallbackState();
      assertNoLocalFallback(during, "during launch");
    } catch (error) {
      runError = error;
    } finally {
      if (child) {
        try {
          await stopExactProcessGroup(child);
        } catch (error) {
          runError ??= error;
        }
      }
    }

    let after: LocalFallbackState | undefined;
    const cleanupErrors = await runAllCleanupActions([
      async () => {
        after = await readLocalFallbackState();
      },
      () => rm(temporaryRoot, { recursive: true, force: true }),
      () => rm(stagedRoot, { recursive: true, force: true }),
    ]);
    runError ??= cleanupErrors[0];
    if (runError) throw runError;
    if (!observed || !before || !during || !after) {
      throw new Error("production proof was incomplete");
    }
    const proof = sanitizedProductionProof(observed, { before, during, after });
    return {
      ...proof,
      cleanup: {
        artifactExited: true,
        profileRemoved: true,
        stagedArtifactRemoved: true,
      },
    };
  } finally {
    disposeInterruptedCleanup();
  }
}

if (import.meta.main) {
  try {
    process.stdout.write(`${JSON.stringify(await run())}\n`);
  } catch (error) {
    const reason = error instanceof InputError ? error.message : "production integration failed";
    process.stderr.write(
      `${JSON.stringify({ kind: "saga-production-artifact-integration", outcome: "failed", reason })}\n`,
    );
    process.exitCode = 1;
  }
}
