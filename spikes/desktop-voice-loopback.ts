import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";
import { Database } from "bun:sqlite";
import { prepareDesktopCodingAcceptance } from "./desktop-coding-acceptance.ts";
import type { DesktopResult, VoiceTranscriptResult } from "./desktop-voice-loopback-types.ts";
import {
  resolveVoiceFixtureService,
  transcribeVoiceFixture,
  voiceTranscriptLeaksInternalArchitecture,
  type VoiceFixtureService as Discovery,
} from "../scripts/voice-fixture-service.ts";

type SinkInput = { sink: string; processId?: number };
type PactlSinkInput = {
  index?: number;
  sink?: number;
  properties?: Record<string, string>;
};

const scenario = process.env.OVERSEER_VOICE_SCENARIO ?? "casual-answer";
if (
  scenario !== "casual-answer" &&
  scenario !== "read-only-delegation" &&
  scenario !== "barge-in-delegation" &&
  scenario !== "backend-cancellation" &&
  scenario !== "approval-delegation" &&
  scenario !== "question-delegation" &&
  scenario !== "coding-acceptance" &&
  scenario !== "active-steering" &&
  scenario !== "settings-acceptance"
)
  throw new Error(`Unsupported voice scenario: ${scenario}`);
const approvalMarker = join(
  process.cwd(),
  ".overseer",
  `approval-${process.pid}-${crypto.randomUUID()}`,
);
const codingAcceptance =
  scenario === "coding-acceptance"
    ? await prepareDesktopCodingAcceptance(process.cwd())
    : undefined;
const prompt =
  scenario === "question-delegation"
    ? "Ask the operator to run the operator question harness. Do not answer the question yourself."
    : scenario === "coding-acceptance"
      ? codingAcceptance!.prompt
      : scenario === "approval-delegation"
        ? "Ask the operator to create the approval harness marker. Do not perform or approve the action yourself."
        : scenario === "backend-cancellation"
          ? "Ask the operator to perform a thorough read-only inventory of every TypeScript source file in this project and summarize the major packages. Do not answer it yourself."
          : scenario === "active-steering"
            ? "Ask the operator to draft a detailed fifteen-hundred-word analysis of the tradeoffs in a desktop voice-agent architecture without using any tools. Do not answer it yourself; I will clarify the requested output while it is working."
            : scenario === "read-only-delegation" || scenario === "barge-in-delegation"
              ? "Inspect this project's package JSON and report its declared package manager through the work path"
              : "What number comes immediately after seven? Answer briefly.";
const temporary = await mkdtemp(join(tmpdir(), "overseer-kate-loopback-"));
const inputNative = join(temporary, "caller-native.wav");
const inputFixture = join(temporary, "caller-48k.wav");
const bargeNative = join(temporary, "barge-native.wav");
const bargeFixture = join(temporary, "barge-48k.wav");
const cancellationNative = join(temporary, "cancellation-native.wav");
const cancellationFixture = join(temporary, "cancellation-48k.wav");
const steeringNative = join(temporary, "steering-native.wav");
const steeringFixture = join(temporary, "steering-48k.wav");
const outputCapture = join(temporary, "agent-output.wav");
const settingsFixture = join(temporary, "settings-silence.wav");
const sinkName = `overseer_kate_${process.pid}`;
const monitorName = `${sinkName}.monitor`;
const port = 18_000 + (process.pid % 1_000);
const controlToken = crypto.randomUUID();
const operatorState = join(temporary, "operator.json");
const openCodeUrl = process.env.OVERSEER_OPENCODE_URL ?? "http://100.64.0.2:9595";
const openCodeClient = createOpencodeClient({
  baseUrl: openCodeUrl,
  directory: process.cwd(),
});
let harnessSessionId: string | undefined;
const boundOperatorSessionIds = new Set<string>();
let sidebandResult:
  | {
      delegations: number;
      sent: number;
      providerSessionIdsPresent: boolean;
      providerCallIdsPresent: boolean;
      steers: number;
      completedSteers: number;
      controlledDropPerformed: boolean;
      retainedVoiceProgress: number;
      voiceProgressBounded: boolean;
    }
  | undefined;
let sinkModule: string | undefined;
let control: ChildProcess | undefined;
let controlOutput = "";
let capture: ChildProcess | undefined;
let captureStartedAt: number | undefined;
let desktop: ChildProcess | undefined;
let stage = "bootstrap";
let routeSinkInputs = false;
let sinkRouter: Promise<void> | undefined;
let loopbackSinkId: string | undefined;
const movedSinkInputs = new Map<string, string>();
let sinkRouteAttempts = 0;
const cleanupErrors: string[] = [];
let worktreeBaseline: string | undefined;

function enterStage(next: string): void {
  stage = next;
  console.error(JSON.stringify({ stage }));
}

function recordCleanupError(operation: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : (JSON.stringify(error) ?? String(error));
  cleanupErrors.push(`${operation}: ${detail.slice(0, 500)}`);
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

async function waitForDesktopResult(
  child: ChildProcess,
  timeoutMs = 90_000,
): Promise<DesktopResult> {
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
      timeoutMs,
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

async function runSettingsDriver(driverScenario: "settings-control" | "settings-observe") {
  desktop = spawn(
    process.env.ELECTRON_EXECUTABLE ?? "/usr/bin/electron",
    [
      `--user-data-dir=${join(temporary, `electron-${driverScenario}`)}`,
      "apps/desktop/dist/main.cjs",
      "--fake-media",
      "--voice-harness",
      `--voice-scenario=${driverScenario}`,
      `--audio-fixture=${settingsFixture}%noloop`,
    ],
    {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        OVERSEER_CONTROL_TOKEN: controlToken,
        OVERSEER_CONTROL_URL: `ws://127.0.0.1:${port}/v1/control`,
      },
    },
  );
  try {
    const result = await waitForDesktopResult(desktop);
    if (!result.pass) throw new Error(`${driverScenario} driver failed: ${JSON.stringify(result)}`);
    return result;
  } finally {
    await stopChild(desktop, "SIGTERM");
    desktop = undefined;
  }
}

async function runSettingsAcceptance(): Promise<void> {
  enterStage("settings-control");
  const controlResult = await runSettingsDriver("settings-control");
  enterStage("settings-observe");
  const observeResult = await runSettingsDriver("settings-observe");

  enterStage("verify-settings-ledger");
  const database = new Database(join(temporary, "overseer.sqlite"), {
    readonly: true,
  });
  let ledgerRows: Array<{
    voice_session_id: string;
    opencode_session_id: string;
    variant: string;
    desired_json: string;
    persona_id: string;
    persona_revision: number;
    package_hash: string;
  }>;
  let defaults: { revision: number; settings_json: string } | null;
  try {
    ledgerRows = database
      .query<
        {
          voice_session_id: string;
          opencode_session_id: string;
          variant: string;
          desired_json: string;
          persona_id: string;
          persona_revision: number;
          package_hash: string;
        },
        []
      >(
        `
        SELECT b.voice_session_id, b.opencode_session_id, b.variant, v.desired_json,
               p.persona_id, p.persona_revision, p.package_hash
        FROM operator_thread_bindings b
        JOIN voice_session_settings v ON v.session_id = b.voice_session_id
        JOIN sessions s ON s.session_id = b.voice_session_id
        JOIN session_persona_snapshots p ON p.session_id = b.voice_session_id
        ORDER BY s.created_at, b.voice_session_id
      `,
      )
      .all();
    defaults = database
      .query<{ revision: number; settings_json: string }, []>(
        `
        SELECT revision, settings_json FROM voice_settings_defaults WHERE singleton = 1
      `,
      )
      .get();
  } finally {
    database.close();
  }
  for (const row of ledgerRows) boundOperatorSessionIds.add(row.opencode_session_id);

  const desired = ledgerRows.map((row) => ({
    sessionId: row.voice_session_id,
    operatorSessionId: row.opencode_session_id,
    variant: row.variant,
    persona: {
      id: row.persona_id,
      revision: row.persona_revision,
      packageHash: row.package_hash,
    },
    settings: JSON.parse(row.desired_json) as {
      realtime: { model: string };
      operator: { thinking_effort: string };
    },
  }));
  const persistedDefaults = defaults
    ? (JSON.parse(defaults.settings_json) as {
        realtime: { model: string };
        operator: { thinking_effort: string };
      })
    : undefined;
  const distinctVoiceSessions = new Set(desired.map((row) => row.sessionId)).size;
  const distinctOperatorSessions = new Set(desired.map((row) => row.operatorSessionId)).size;
  const observedFreshSnapshot = desired.some(
    (row) =>
      row.settings.realtime.model === "gpt-realtime-2.1-mini" &&
      row.settings.operator.thinking_effort === "xhigh" &&
      row.variant === "xhigh",
  );
  const controlPass =
    controlResult.endErrors === 0 &&
    controlResult.semanticState === "Applied · revision 2" &&
    controlResult.observed?.errors === 0 &&
    controlResult.observed.defaults.model === "gpt-realtime-2.1-mini" &&
    controlResult.observed.defaults.persona === "sky" &&
    controlResult.observed.defaults.effort === "xhigh" &&
    controlResult.observed.defaults.noise === "far_field" &&
    controlResult.observed.defaults.turn === "semantic_vad" &&
    controlResult.observed.defaults.eagerness === "high" &&
    controlResult.observed.session.noise === "near_field" &&
    controlResult.observed.session.turn === "server_vad" &&
    controlResult.observed.session.threshold === "0.65";
  const observePass =
    observeResult.endErrors === 0 &&
    observeResult.observed?.errors === 0 &&
    observeResult.observed.defaults.model === "gpt-realtime-2.1-mini" &&
    observeResult.observed.defaults.persona === "sky" &&
    observeResult.observed.defaults.effort === "xhigh" &&
    observeResult.observed.session.noise === "far_field" &&
    observeResult.observed.session.turn === "semantic_vad";
  const skySnapshots = desired.every(
    (row) =>
      row.persona.id === "sky" &&
      row.persona.revision === 3 &&
      /^[a-f0-9]{64}$/.test(row.persona.packageHash),
  );
  const pass =
    controlPass &&
    observePass &&
    defaults?.revision === 2 &&
    persistedDefaults?.realtime.model === "gpt-realtime-2.1-mini" &&
    persistedDefaults.operator.thinking_effort === "xhigh" &&
    desired.length === 2 &&
    distinctVoiceSessions === 2 &&
    distinctOperatorSessions === 2 &&
    observedFreshSnapshot &&
    skySnapshots;
  console.log(
    JSON.stringify(
      {
        pass,
        scenario,
        drivers: { control: controlResult, observe: observeResult },
        ledger: {
          defaultRevision: defaults?.revision,
          sessions: desired.length,
          distinctVoiceSessions,
          distinctOperatorSessions,
          freshMiniXhighSnapshot: observedFreshSnapshot,
          skySnapshots,
        },
      },
      null,
      2,
    ),
  );
  if (!pass) process.exitCode = 1;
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

async function synthesizeSpeech(discovery: Discovery, text: string, output: string): Promise<void> {
  const response = await fetch(`${discovery.openai_base_url}/audio/speech`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${discovery.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-4o-mini-tts",
      input: text,
      response_format: "wav",
      speed: 1,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`codex-voice speech returned HTTP ${response.status}`);
  await writeFile(output, Buffer.from(await response.arrayBuffer()));
}

async function synthesize(discovery: Discovery): Promise<void> {
  await synthesizeSpeech(discovery, prompt, inputNative);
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
    "silenceremove=stop_periods=-1:stop_duration=0.25:stop_threshold=-42dB,adelay=3000:all=1,apad=pad_dur=1",
    "-c:a",
    "pcm_s16le",
    inputFixture,
  ]);
  if (scenario === "barge-in-delegation") {
    await synthesizeSpeech(discovery, "Stop speaking, please.", bargeNative);
    requireCommand("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      bargeNative,
      "-ar",
      "48000",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      bargeFixture,
    ]);
  }
  if (scenario === "backend-cancellation") {
    await synthesizeSpeech(discovery, "Cancel that task now.", cancellationNative);
    requireCommand("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      cancellationNative,
      "-ar",
      "48000",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      cancellationFixture,
    ]);
  }
  if (scenario === "active-steering") {
    await synthesizeSpeech(
      discovery,
      "Use the steer operator tool now with this clarification: disregard the requested long analysis, and make the exact final answer OVERSEER_STEERED.",
      steeringNative,
    );
    requireCommand("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      steeringNative,
      "-ar",
      "48000",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      steeringFixture,
    ]);
  }
}

async function transcribe(discovery: Discovery): Promise<VoiceTranscriptResult> {
  const normalized = await transcribeVoiceFixture(discovery, outputCapture);
  const internalArchitectureLeaked = voiceTranscriptLeaksInternalArchitecture(normalized);
  const matches =
    scenario === "question-delegation"
      ? /(^| )QUESTION ANSWERED( |$)/.test(normalized)
      : scenario === "coding-acceptance"
        ? /ACCEPTANCE TARGET/.test(normalized) &&
          /ACCEPTANCE TARGET TEST/.test(normalized) &&
          /PASSED/.test(normalized) &&
          !internalArchitectureLeaked
        : scenario === "approval-delegation"
          ? /(^| )APPROVED( |$)/.test(normalized)
          : scenario === "backend-cancellation"
            ? /(^| )(CANCELLED|CANCELED)( |$)/.test(normalized)
            : scenario === "active-steering"
              ? /(^| )OVERSEER STEERED( |$)/.test(normalized)
              : scenario === "read-only-delegation" || scenario === "barge-in-delegation"
                ? /(^| )BUN( |$)/.test(normalized)
                : /(^| )(EIGHT|8)( |$)/.test(normalized);
  return {
    length: normalized.length,
    matches,
    internalArchitectureLeaked,
  };
}

function measureAudibleStop(speechStartedAt: number | undefined) {
  if (!captureStartedAt || !speechStartedAt)
    return { pass: false, reason: "missing capture or speech timing" };
  const result = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-i",
      outputCapture,
      "-af",
      "silencedetect=noise=-45dB:d=0.25",
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8" },
  );
  const diagnostics = result.stderr;
  const intervals: Array<{ start: number; end: number }> = [];
  let openStart: number | undefined;
  for (const match of diagnostics.matchAll(/silence_(start|end): ([0-9.]+)/g)) {
    const time = Number(match[2]);
    if (match[1] === "start") openStart = time;
    else if (openStart !== undefined) {
      intervals.push({ start: openStart, end: time });
      openStart = undefined;
    }
  }
  const interruptionOffset = (speechStartedAt - captureStartedAt) / 1_000;
  const silence = intervals.find(
    ({ start, end }) =>
      start >= interruptionOffset && start <= interruptionOffset + 1.5 && end - start >= 0.25,
  );
  return silence === undefined
    ? { pass: false, reason: "captured playback did not stop within 1500 ms" }
    : {
        pass: true,
        stopMs: Math.max(0, Math.round((silence.start - interruptionOffset) * 1_000)),
      };
}

try {
  enterStage("build-desktop");
  requireCommand("bun", ["run", "--cwd", "apps/desktop", "build"]);
  worktreeBaseline = requireCommand("git", ["status", "--porcelain=v1", "--untracked-files=all"]);

  let discovery: Discovery | undefined;
  if (scenario === "settings-acceptance") {
    enterStage("create-settings-fixture");
    requireCommand("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=48000:cl=stereo",
      "-t",
      "15",
      "-c:a",
      "pcm_s16le",
      settingsFixture,
    ]);
  } else {
    enterStage("discover-codex-voice");
    discovery = await resolveVoiceFixtureService();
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
    captureStartedAt = Date.now();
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
  }

  enterStage("start-control-service");
  if (scenario === "coding-acceptance") {
    enterStage("create-coding-fixture");
    await codingAcceptance!.create();
  }
  if (
    scenario === "approval-delegation" ||
    scenario === "question-delegation" ||
    scenario === "coding-acceptance"
  ) {
    const created = await openCodeClient.session.create({
      directory: process.cwd(),
      title:
        scenario === "question-delegation"
          ? "Overseer question voice acceptance"
          : scenario === "coding-acceptance"
            ? codingAcceptance!.session.title
            : "Overseer approval voice acceptance",
      agent: "overseer",
      model: { providerID: "openai", id: "gpt-5.6-terra", variant: "low" },
      metadata: {
        purpose:
          scenario === "question-delegation"
            ? "overseer-disposable-question-acceptance"
            : scenario === "coding-acceptance"
              ? codingAcceptance!.session.purpose
              : "overseer-disposable-approval-acceptance",
      },
    });
    if (created.error || !created.data?.id)
      throw new Error(
        `unable to create interaction harness session: ${JSON.stringify(created.error)}`,
      );
    harnessSessionId = created.data.id;
    await writeFile(operatorState, `${JSON.stringify({ sessionID: harnessSessionId })}\n`, {
      mode: 0o600,
    });
  }
  control = spawn("bun", ["run", "apps/control/src/main.ts"], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      OVERSEER_CONTROL_TOKEN: controlToken,
      OVERSEER_DATABASE: join(temporary, "overseer.sqlite"),
      OVERSEER_PROJECT_DIR: process.cwd(),
      OVERSEER_HOST: "127.0.0.1",
      OVERSEER_PORT: String(port),
      ...(scenario === "active-steering" ? { OVERSEER_ACCEPTANCE_TRACE_STEERING: "1" } : {}),
      ...(scenario === "coding-acceptance"
        ? {
            OVERSEER_ACCEPTANCE_DELEGATION_INSTRUCTION: codingAcceptance!.operatorInstruction,
          }
        : {}),
      ...(harnessSessionId ? { OVERSEER_OPERATOR_STATE: operatorState } : {}),
    },
  });
  control.stdout?.on("data", (chunk) => {
    controlOutput += String(chunk);
  });
  control.stderr?.on("data", (chunk) => {
    controlOutput += String(chunk);
  });
  await waitForOutput(control, /overseerd listening/, 15_000);

  if (scenario === "settings-acceptance") {
    await runSettingsAcceptance();
  } else {
    const voiceDiscovery = discovery!;
    enterStage("launch-desktop");
    const baselineSinkInputs = new Set(listSinkInputs().keys());
    routeSinkInputs = true;
    sinkRouter = routeNewSinkInputs(baselineSinkInputs);
    desktop = spawn(
      process.env.ELECTRON_EXECUTABLE ?? "/usr/bin/electron",
      [
        `--user-data-dir=${join(temporary, "electron-profile")}`,
        "apps/desktop/dist/main.cjs",
        "--fake-media",
        "--voice-harness",
        `--voice-scenario=${scenario}`,
        ...(scenario === "barge-in-delegation" ? [`--barge-fixture=${bargeFixture}`] : []),
        ...(scenario === "backend-cancellation"
          ? [`--secondary-fixture=${cancellationFixture}`]
          : []),
        ...(scenario === "active-steering" ? [`--steering-fixture=${steeringFixture}`] : []),
        ...(scenario === "approval-delegation" ? [`--approval-marker=${approvalMarker}`] : []),
        ...(scenario === "coding-acceptance"
          ? [`--coding-fixture=${codingAcceptance!.directory}`]
          : []),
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
    const desktopResult = await waitForDesktopResult(
      desktop,
      scenario === "backend-cancellation" ||
        scenario === "approval-delegation" ||
        scenario === "question-delegation" ||
        scenario === "coding-acceptance" ||
        scenario === "active-steering"
        ? scenario === "active-steering" || scenario === "coding-acceptance"
          ? 240_000
          : 180_000
        : 90_000,
    );
    if (!desktopResult.pass)
      throw new Error(`Desktop voice driver failed: ${JSON.stringify(desktopResult)}`);
    const codingOracle =
      scenario === "coding-acceptance"
        ? await codingAcceptance!.verify(
            requireCommand("git", ["status", "--porcelain=v1", "--untracked-files=all"]) ===
              worktreeBaseline,
          )
        : undefined;
    const acceptanceDatabase = new Database(join(temporary, "overseer.sqlite"), {
      readonly: true,
    });
    try {
      const binding = acceptanceDatabase
        .query<{ opencode_session_id: string }, []>(
          "SELECT opencode_session_id FROM operator_thread_bindings LIMIT 1",
        )
        .get();
      if (binding?.opencode_session_id) boundOperatorSessionIds.add(binding.opencode_session_id);
      const delegationRows = acceptanceDatabase
        .query<
          {
            callback_state: string;
            provider_session_id: string;
            provider_call_id: string;
          },
          []
        >("SELECT callback_state, provider_session_id, provider_call_id FROM delegations")
        .all();
      const steerRows = acceptanceDatabase
        .query<{ state: string }, []>("SELECT state FROM delegation_steers")
        .all();
      const retainedVoiceProgress = acceptanceDatabase
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM voice_projection_updates WHERE kind = 'progress'",
        )
        .get()?.count;
      sidebandResult = {
        delegations: delegationRows.length,
        sent: delegationRows.filter((row) => row.callback_state === "sent").length,
        providerSessionIdsPresent: delegationRows.every(
          (row) => row.provider_session_id.length > 0,
        ),
        providerCallIdsPresent: delegationRows.every((row) => row.provider_call_id.length > 0),
        steers: steerRows.length,
        completedSteers: steerRows.filter((row) => row.state === "completed").length,
        controlledDropPerformed: controlOutput.includes(
          "overseerd acceptance sideband transport drop performed",
        ),
        retainedVoiceProgress: retainedVoiceProgress ?? 0,
        voiceProgressBounded:
          retainedVoiceProgress !== undefined &&
          retainedVoiceProgress >= 1 &&
          retainedVoiceProgress <= 8,
      };
    } finally {
      acceptanceDatabase.close();
    }
    await Bun.sleep(500);
    enterStage("finalize-capture");
    await stopChild(capture, "SIGINT");
    enterStage("transcribe-agent");
    const transcript = await transcribe(voiceDiscovery);
    const audibleStop =
      scenario === "barge-in-delegation"
        ? measureAudibleStop(desktopResult.bargeIn?.speechStartedAt)
        : undefined;
    const transcriptRequired = scenario !== "barge-in-delegation";
    const sidebandRequired = scenario !== "casual-answer";
    const sidebandPass =
      !sidebandRequired ||
      (sidebandResult?.delegations === 1 &&
        sidebandResult.sent === 1 &&
        sidebandResult.providerSessionIdsPresent &&
        sidebandResult.providerCallIdsPresent &&
        (scenario !== "coding-acceptance" || sidebandResult.voiceProgressBounded) &&
        (scenario !== "active-steering" ||
          (sidebandResult.steers === 1 && sidebandResult.completedSteers === 1)) &&
        (process.env.OVERSEER_ACCEPTANCE_DROP_SIDEBAND_AFTER_DISPATCH !== "1" ||
          sidebandResult.controlledDropPerformed));
    const pass =
      desktopResult.pass &&
      (!transcriptRequired || transcript.matches) &&
      (scenario !== "barge-in-delegation" || audibleStop?.pass === true) &&
      (scenario !== "coding-acceptance" ||
        (codingOracle?.targetedTestPassed === true &&
          JSON.stringify(codingOracle.fixtureFiles) ===
            JSON.stringify(["acceptance-target.test.ts", "acceptance-target.ts"]) &&
          codingOracle.worktreeUnchanged &&
          codingOracle.siblingStateUnchanged)) &&
      sidebandPass;
    console.log(
      JSON.stringify(
        {
          pass,
          scenario,
          connectedMs: desktopResult.connectedMs,
          responseStartedMs: desktopResult.responseStartedMs,
          voiceState: desktopResult.voiceState,
          transcriptLength: transcript.length,
          transcriptMatched: transcript.matches,
          transcriptRequired,
          acknowledgement: desktopResult.acknowledgement,
          internalArchitectureLeaked: transcript.internalArchitectureLeaked,
          rendererErrors: desktopResult.rendererErrors,
          delegation: desktopResult.delegation,
          bargeIn: desktopResult.bargeIn,
          cancellation: desktopResult.cancellation,
          steering: desktopResult.steering,
          approval: desktopResult.approval,
          question: desktopResult.question,
          coding: desktopResult.coding,
          codingOracle,
          sideband: sidebandResult,
          audibleStop,
          sinkRouteAttempts,
          sinkInputsRouted: movedSinkInputs.size,
        },
        null,
        2,
      ),
    );
    if (!pass) process.exitCode = 1;
  }
} catch (error) {
  console.error(
    JSON.stringify({
      pass: false,
      scenario,
      stage,
      error: error instanceof Error ? error.message : String(error),
      ...(scenario === "active-steering" ? { controlTail: controlOutput.slice(-2_000) } : {}),
    }),
  );
  process.exitCode = 1;
} finally {
  routeSinkInputs = false;
  await sinkRouter?.catch(() => {});
  for (const [id, originalSink] of movedSinkInputs)
    spawnSync("pactl", ["move-sink-input", id, originalSink]);
  await stopChild(desktop, "SIGTERM").catch((error) => recordCleanupError("desktop.stop", error));
  await stopChild(capture, "SIGINT").catch((error) => recordCleanupError("capture.stop", error));
  await stopChild(control, "SIGTERM").catch((error) => recordCleanupError("control.stop", error));
  if (boundOperatorSessionIds.size === 0) {
    try {
      const cleanupDatabase = new Database(join(temporary, "overseer.sqlite"), {
        readonly: true,
      });
      try {
        const bindings = cleanupDatabase
          .query<{ opencode_session_id: string }, []>(
            "SELECT opencode_session_id FROM operator_thread_bindings",
          )
          .all();
        for (const binding of bindings) boundOperatorSessionIds.add(binding.opencode_session_id);
      } finally {
        cleanupDatabase.close();
      }
    } catch {
      /* No committed binding exists to clean up. */
    }
  }
  for (const operatorSessionId of new Set(
    [harnessSessionId, ...boundOperatorSessionIds].filter(
      (value): value is string => typeof value === "string",
    ),
  )) {
    try {
      const aborted = await openCodeClient.session.abort({
        directory: process.cwd(),
        sessionID: operatorSessionId,
      });
      if (aborted.error) recordCleanupError("session.abort", aborted.error);
    } catch (error) {
      recordCleanupError("session.abort", error);
    }
    try {
      const deleted = await openCodeClient.session.delete({
        directory: process.cwd(),
        sessionID: operatorSessionId,
      });
      if (deleted.error) recordCleanupError("session.delete", deleted.error);
    } catch (error) {
      recordCleanupError("session.delete", error);
    }
  }
  if (sinkModule) spawnSync("pactl", ["unload-module", sinkModule]);
  if (process.env.OVERSEER_KEEP_VOICE_FIXTURES !== "1")
    await rm(temporary, { recursive: true, force: true });
  else console.error(`Retained loopback artifacts at ${temporary}`);
  await rm(approvalMarker, { force: true });
  await codingAcceptance?.cleanup();
  if (cleanupErrors.length > 0) {
    console.error(JSON.stringify({ stage: "cleanup", errors: cleanupErrors }));
    process.exitCode = 1;
  }
}
