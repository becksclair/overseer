import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Discovery = {
  openai_base_url: string;
  token: string;
  capabilities?: { transcriptions?: boolean; speech?: boolean };
};

type DesktopResult = {
  pass: boolean;
  connectedMs?: number;
  responseStartedMs?: number;
  rendererErrors?: number;
  stage?: string;
  error?: string;
};

type SinkInput = { sink: string; processId?: number };
type PactlSinkInput = {
  index?: number;
  sink?: number;
  properties?: Record<string, string>;
};

const prompt = "What number comes immediately after seven? Answer briefly.";
const temporary = await mkdtemp(join(tmpdir(), "overseer-kate-loopback-"));
const inputNative = join(temporary, "caller-native.wav");
const inputFixture = join(temporary, "caller-48k.wav");
const outputCapture = join(temporary, "agent-output.wav");
const sinkName = `overseer_kate_${process.pid}`;
const monitorName = `${sinkName}.monitor`;
const port = 18_000 + (process.pid % 1_000);
const controlToken = crypto.randomUUID();
let sinkModule: string | undefined;
let control: ChildProcess | undefined;
let capture: ChildProcess | undefined;
let desktop: ChildProcess | undefined;
let stage = "bootstrap";
let routeSinkInputs = false;
let sinkRouter: Promise<void> | undefined;
let loopbackSinkId: string | undefined;
const movedSinkInputs = new Map<string, string>();
let sinkRouteAttempts = 0;

function enterStage(next: string): void {
  stage = next;
  console.error(JSON.stringify({ stage }));
}

function discoveryPath(): string {
  const state = process.env.XDG_STATE_HOME ?? join(process.env.HOME ?? "", ".local/state");
  return join(state, "codex-voice/transcriber.json");
}

async function waitForOutput(
  child: ChildProcess,
  pattern: RegExp,
  timeoutMs: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let output = "";
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.stdout?.off("data", receive);
      child.stderr?.off("data", receive);
      child.off("exit", exited);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(
      () => finish(new Error(`Timed out waiting for ${pattern}`)),
      timeoutMs,
    );
    const receive = (chunk: Buffer | string) => {
      output += String(chunk);
      if (!pattern.test(output)) return;
      finish();
    };
    const exited = (code: number | null) =>
      finish(new Error(`Child exited before readiness with code ${code}`));
    child.stdout?.on("data", receive);
    child.stderr?.on("data", receive);
    child.once("exit", exited);
  });
}

async function waitForDesktopResult(child: ChildProcess): Promise<DesktopResult> {
  return await new Promise<DesktopResult>((resolve, reject) => {
    let output = "";
    const finish = (result?: DesktopResult, error?: Error) => {
      clearTimeout(timer);
      child.stdout?.off("data", receive);
      child.stderr?.off("data", receive);
      child.off("exit", exited);
      if (error) reject(error);
      else if (result) resolve(result);
    };
    const timer = setTimeout(
      () => finish(undefined, new Error("Timed out waiting for the desktop voice result")),
      90_000,
    );
    const receive = (chunk: Buffer | string) => {
      output += String(chunk);
      const match = /OVERSEER_VOICE_RESULT=(\{[^\n]+\})/.exec(output);
      if (!match?.[1]) return;
      try {
        finish(JSON.parse(match[1]) as DesktopResult);
      } catch {
        finish(undefined, new Error("Desktop voice result was not valid JSON"));
      }
    };
    const exited = (code: number | null) =>
      finish(undefined, new Error(`Desktop exited before reporting a result with code ${code}`));
    child.stdout?.on("data", receive);
    child.stderr?.on("data", receive);
    child.once("exit", exited);
  });
}

async function stopChild(child: ChildProcess | undefined, signal: NodeJS.Signals): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill(signal);
  const stoppedGracefully = await Promise.race([
    exited.then(() => true),
    Bun.sleep(2_000).then(() => false),
  ]);
  if (stoppedGracefully) return;
  child.kill("SIGKILL");
  const stoppedAfterKill = await Promise.race([
    exited.then(() => true),
    Bun.sleep(2_000).then(() => false),
  ]);
  if (!stoppedAfterKill) throw new Error(`Child ${child.pid ?? "unknown"} did not terminate`);
}

function requireCommand(command: string, args: string[]) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(`${command} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

function listSinkInputs(): Map<string, SinkInput> {
  const entries = new Map<string, SinkInput>();
  const inputs = JSON.parse(
    requireCommand("pactl", ["--format=json", "list", "sink-inputs"]),
  ) as PactlSinkInput[];
  for (const input of inputs) {
    if (input.index === undefined || input.sink === undefined) continue;
    const rawProcessId = input.properties?.["application.process.id"];
    const processId = rawProcessId === undefined ? undefined : Number(rawProcessId);
    entries.set(String(input.index), {
      sink: String(input.sink),
      ...(Number.isInteger(processId) ? { processId } : {}),
    });
  }
  return entries;
}

function descendantProcessIds(root: number): Set<number> {
  const children = new Map<number, number[]>();
  for (const line of requireCommand("ps", ["-eo", "pid=,ppid="]).split("\n")) {
    const [rawPid, rawParent] = line.trim().split(/\s+/);
    const pid = Number(rawPid);
    const parent = Number(rawParent);
    if (!Number.isInteger(pid) || !Number.isInteger(parent)) continue;
    const siblings = children.get(parent) ?? [];
    siblings.push(pid);
    children.set(parent, siblings);
  }
  const descendants = new Set([root]);
  const pending = [root];
  while (pending.length > 0) {
    const parent = pending.pop()!;
    for (const child of children.get(parent) ?? []) {
      if (descendants.has(child)) continue;
      descendants.add(child);
      pending.push(child);
    }
  }
  return descendants;
}

async function routeNewSinkInputs(baseline: Set<string>): Promise<void> {
  while (true) {
    if (!routeSinkInputs) return;
    const rootPid = desktop?.pid;
    const ownedProcesses =
      rootPid === undefined ? new Set<number>() : descendantProcessIds(rootPid);
    for (const [id, input] of listSinkInputs()) {
      if (
        baseline.has(id) ||
        input.sink === loopbackSinkId ||
        input.processId === undefined ||
        !ownedProcesses.has(input.processId)
      )
        continue;
      sinkRouteAttempts += 1;
      try {
        requireCommand("pactl", ["move-sink-input", id, sinkName]);
        if (!movedSinkInputs.has(id)) movedSinkInputs.set(id, input.sink);
      } catch {
        // PipeWire can publish a stream immediately before it becomes movable.
      }
    }
    await Bun.sleep(100);
  }
}

async function synthesize(discovery: Discovery): Promise<void> {
  const response = await fetch(`${discovery.openai_base_url}/audio/speech`, {
    method: "POST",
    headers: { Authorization: `Bearer ${discovery.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "gpt-4o-mini-tts",
      input: prompt,
      response_format: "wav",
      speed: 1,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`codex-voice speech returned HTTP ${response.status}`);
  await writeFile(inputNative, Buffer.from(await response.arrayBuffer()));
  requireCommand("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    inputNative,
    "-ar",
    "48000",
    "-ac",
    "2",
    "-af",
    "adelay=3000:all=1,apad=pad_dur=1",
    "-c:a",
    "pcm_s16le",
    inputFixture,
  ]);
}

async function transcribe(discovery: Discovery): Promise<{ length: number; matches: boolean }> {
  const form = new FormData();
  form.set("model", "whisper-1");
  form.set("file", Bun.file(outputCapture), "agent-output.wav");
  const response = await fetch(`${discovery.openai_base_url}/audio/transcriptions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${discovery.token}` },
    body: form,
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`codex-voice transcription returned HTTP ${response.status}`);
  const body = (await response.json()) as { text?: string };
  const normalized = String(body.text ?? "")
    .toUpperCase()
    .replaceAll(/[^A-Z0-9]+/g, " ")
    .trim();
  const matches = /(^| )(EIGHT|8)( |$)/.test(normalized);
  return { length: normalized.length, matches };
}

try {
  enterStage("discover-codex-voice");
  const discovery = JSON.parse(await readFile(discoveryPath(), "utf8")) as Discovery;
  if (!discovery.openai_base_url || !discovery.token)
    throw new Error("codex-voice discovery is incomplete");
  if (!discovery.capabilities?.speech || !discovery.capabilities?.transcriptions)
    throw new Error("codex-voice speech and transcription capabilities are required");
  enterStage("synthesize-caller");
  await synthesize(discovery);

  enterStage("create-loopback-sink");
  sinkModule = requireCommand("pactl", [
    "load-module",
    "module-null-sink",
    `sink_name=${sinkName}`,
    "rate=48000",
    "channels=2",
  ]);
  loopbackSinkId = requireCommand("pactl", ["list", "short", "sinks"])
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .find(([, name]) => name === sinkName)?.[0];
  if (!loopbackSinkId) throw new Error("temporary loopback sink was not published");
  capture = spawn(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "pulse",
      "-i",
      monitorName,
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "pcm_s16le",
      outputCapture,
    ],
    { stdio: ["pipe", "ignore", "pipe"] },
  );
  await Bun.sleep(250);

  enterStage("start-control-service");
  control = spawn(
    "bun",
    [
      "-e",
      `import { createControlService } from "./apps/control/src/service.ts"; const service=createControlService({hostname:"127.0.0.1",port:${port}}); console.log("control-ready"); await new Promise(()=>{});`,
    ],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
  );
  await waitForOutput(control, /control-ready/, 8_000);

  enterStage("launch-desktop");
  const baselineSinkInputs = new Set(listSinkInputs().keys());
  routeSinkInputs = true;
  sinkRouter = routeNewSinkInputs(baselineSinkInputs);
  desktop = spawn(
    process.env.ELECTRON_EXECUTABLE ?? "/usr/bin/electron",
    [
      `--user-data-dir=${join(temporary, "electron-profile")}`,
      "apps/desktop/main.cjs",
      "--fake-media",
      "--voice-harness",
      `--audio-fixture=${inputFixture}%noloop`,
    ],
    {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PULSE_SINK: sinkName,
        OVERSEER_CONTROL_TOKEN: controlToken,
        OVERSEER_CONTROL_URL: `ws://127.0.0.1:${port}/v1/control`,
      },
    },
  );
  const desktopResult = await waitForDesktopResult(desktop);
  if (!desktopResult.pass)
    throw new Error(
      `Desktop voice driver failed at ${desktopResult.stage ?? "unknown"}: ${desktopResult.error ?? "renderer error"}`,
    );
  await Bun.sleep(500);
  enterStage("finalize-capture");
  await stopChild(capture, "SIGINT");
  enterStage("transcribe-agent");
  const transcript = await transcribe(discovery);
  const pass = transcript.matches;
  console.log(
    JSON.stringify(
      {
        pass,
        scenario: "casual-answer",
        connectedMs: desktopResult.connectedMs,
        responseStartedMs: desktopResult.responseStartedMs,
        transcriptLength: transcript.length,
        transcriptMatched: transcript.matches,
        rendererErrors: desktopResult.rendererErrors,
        sinkRouteAttempts,
        sinkInputsRouted: movedSinkInputs.size,
      },
      null,
      2,
    ),
  );
  if (!pass) process.exitCode = 1;
} catch (error) {
  console.error(
    JSON.stringify({
      pass: false,
      scenario: "casual-answer",
      stage,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
} finally {
  routeSinkInputs = false;
  await sinkRouter?.catch(() => {});
  for (const [id, originalSink] of movedSinkInputs)
    spawnSync("pactl", ["move-sink-input", id, originalSink]);
  await stopChild(desktop, "SIGTERM").catch(() => {});
  await stopChild(capture, "SIGINT").catch(() => {});
  await stopChild(control, "SIGTERM").catch(() => {});
  if (sinkModule) spawnSync("pactl", ["unload-module", sinkModule]);
  if (process.env.OVERSEER_KEEP_VOICE_FIXTURES !== "1")
    await rm(temporary, { recursive: true, force: true });
  else console.error(`Retained loopback artifacts at ${temporary}`);
}
