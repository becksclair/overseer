import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";
import { buildDesktopArtifacts } from "../scripts/build-desktop.ts";
import { GEMINI_TURN_SETTLE_MS } from "../apps/desktop/src/gemini-main-host.ts";
import { resolveCurrentKdeSessionEnvironment } from "./kde-session-environment.ts";

export type GeminiEvidenceRecord = {
  sequence: number;
  recordedAtMs: number;
  elapsedMs: number;
  kind: string;
  kindCount: number;
  resumed?: boolean;
  turnComplete?: boolean;
  generationComplete?: boolean;
  interrupted?: boolean;
  audioChunks?: number;
  calls?: number;
  ids?: number;
  resumable?: boolean;
  hasHandle?: boolean;
  explicit?: boolean;
  closeCode?: number;
  errorCode?: "socket-error" | "protocol-error" | "ambiguous-send" | "unknown";
  protocolCategory?:
    | "frame-not-text"
    | "unsupported-message-shape"
    | "setup-malformed"
    | "setup-duplicate"
    | "message-before-setup"
    | "other";
};

const allowedEvidenceFields = new Set([
  "sequence",
  "recordedAtMs",
  "elapsedMs",
  "kind",
  "kindCount",
  "resumed",
  "turnComplete",
  "generationComplete",
  "interrupted",
  "audioChunks",
  "calls",
  "ids",
  "resumable",
  "hasHandle",
  "explicit",
  "closeCode",
  "errorCode",
  "protocolCategory",
]);
const evidenceKinds = new Set([
  "main-start",
  "create-window",
  "did-finish-load",
  "did-fail-load",
  "render-process-gone",
  "watchdog",
  "operation-complete",
  "setup-complete",
  "tool-call",
  "tool-call-cancellation",
  "input-transcript",
  "output-transcript",
  "server-content",
  "turn-released",
  "session-resumption",
  "go-away",
  "closed",
  "error",
  "unknown-event",
]);
const failureKinds = new Set(["did-fail-load", "render-process-gone", "watchdog", "error"]);

export function parseGeminiEvidence(text: string): GeminiEvidenceRecord[] {
  const records = text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as GeminiEvidenceRecord);
  for (const record of records) {
    if (
      Object.keys(record).some((key) => !allowedEvidenceFields.has(key)) ||
      !Number.isInteger(record.sequence) ||
      record.sequence < 1 ||
      !Number.isInteger(record.recordedAtMs) ||
      record.recordedAtMs < 1 ||
      !Number.isInteger(record.elapsedMs) ||
      record.elapsedMs < 0 ||
      typeof record.kind !== "string" ||
      !evidenceKinds.has(record.kind) ||
      !Number.isInteger(record.kindCount) ||
      record.kindCount < 1 ||
      [
        record.resumed,
        record.turnComplete,
        record.generationComplete,
        record.interrupted,
        record.resumable,
        record.hasHandle,
        record.explicit,
      ].some((value) => value !== undefined && typeof value !== "boolean") ||
      [record.audioChunks, record.calls, record.ids, record.closeCode].some(
        (value) => value !== undefined && (!Number.isInteger(value) || value < 0),
      ) ||
      (record.errorCode !== undefined &&
        !["socket-error", "protocol-error", "ambiguous-send", "unknown"].includes(
          record.errorCode,
        )) ||
      (record.protocolCategory !== undefined &&
        ![
          "frame-not-text",
          "unsupported-message-shape",
          "setup-malformed",
          "setup-duplicate",
          "message-before-setup",
          "other",
        ].includes(record.protocolCategory))
    )
      throw new Error("Gemini evidence ledger is malformed");
  }
  return records;
}

export function assertGeminiConversationEvidence(records: GeminiEvidenceRecord[]): void {
  const count = (kind: string) => records.filter((record) => record.kind === kind).length;
  let generationComplete = false;
  let turnComplete = false;
  let interrupted = false;
  let inputTranscripts = 0;
  let outputTranscripts = 0;
  let audioChunks = 0;
  let qualifyingEventAt: number | undefined;
  let qualifiedReleases = 0;
  for (const record of records) {
    if (record.kind === "input-transcript") inputTranscripts += 1;
    if (record.kind === "output-transcript") outputTranscripts += 1;
    if (record.kind === "server-content") {
      generationComplete ||= record.generationComplete === true;
      turnComplete ||= record.turnComplete === true;
      interrupted ||= record.interrupted === true;
      audioChunks += record.audioChunks ?? 0;
    }
    if (
      qualifyingEventAt !== undefined &&
      (record.kind === "server-content" ||
        record.kind === "input-transcript" ||
        record.kind === "output-transcript")
    ) {
      if (record.elapsedMs - qualifyingEventAt > GEMINI_TURN_SETTLE_MS + 500)
        throw new Error("Gemini evidence did not release its completed turn in time");
      qualifyingEventAt = record.elapsedMs;
    }
    if (turnComplete && (generationComplete || interrupted)) {
      qualifyingEventAt ??= record.elapsedMs;
    }
    if (record.kind === "turn-released") {
      const settleElapsed =
        qualifyingEventAt === undefined ? -1 : record.elapsedMs - qualifyingEventAt;
      if (settleElapsed < GEMINI_TURN_SETTLE_MS || settleElapsed > GEMINI_TURN_SETTLE_MS + 500)
        throw new Error("Gemini evidence released outside its completed turn boundary");
      if (
        inputTranscripts < 1 ||
        outputTranscripts < 1 ||
        audioChunks < 1 ||
        !turnComplete ||
        (!generationComplete && !interrupted)
      )
        throw new Error("Gemini evidence released an incomplete audio turn");
      qualifiedReleases += 1;
      generationComplete = false;
      turnComplete = false;
      interrupted = false;
      inputTranscripts = 0;
      outputTranscripts = 0;
      audioChunks = 0;
      qualifyingEventAt = undefined;
    }
  }
  if (
    count("setup-complete") !== 1 ||
    qualifiedReleases < 2 ||
    count("error") > 0 ||
    count("unknown-event") > 0
  )
    throw new Error("Gemini evidence did not prove two completed audio turns");
}

export function geminiEvidencePassed(
  failure: string | undefined,
  cleanupErrors: readonly string[],
): boolean {
  return failure === undefined && cleanupErrors.length === 0;
}

export async function waitForGeminiEvidenceCompletion(options: {
  child: ChildProcess;
  evidencePath: string;
  timeoutMs: number;
  pollMs?: number;
}): Promise<GeminiEvidenceRecord[]> {
  if (options.child.exitCode !== null || options.child.signalCode !== null)
    throw new Error("Electron exited before Gemini evidence supervision started");
  let exit:
    | { code: number | null; signal: NodeJS.Signals | null; observedAtMs: number }
    | undefined;
  options.child.once("exit", (code, signal) => {
    exit = { code, signal, observedAtMs: Date.now() };
  });
  const deadline = Date.now() + options.timeoutMs;
  while (Date.now() < deadline) {
    const records = await readFile(options.evidencePath, "utf8")
      .then((text) => (text.endsWith("\n") ? parseGeminiEvidence(text) : []))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
    const failure = records.find((record) => failureKinds.has(record.kind));
    if (failure) throw new Error(`Gemini evidence driver failed at ${failure.kind}`);
    const completion = records.find((record) => record.kind === "operation-complete");
    if (completion) {
      if (exit && completion.recordedAtMs > exit.observedAtMs)
        throw new Error("Electron exited before Gemini evidence completion");
      return records;
    }
    if (exit)
      throw new Error(
        `Electron exited before Gemini evidence completion (${exit.code ?? exit.signal ?? "unknown"})`,
      );
    await Bun.sleep(options.pollMs ?? 25);
  }
  throw new Error("Gemini evidence driver timed out before a completion marker");
}

/* oxlint-disable no-useless-escape -- Quotes cross the generated CommonJS source boundary. */
export function patchDesktopForGeminiEvidence(source: string): string {
  const recorder = `\nvar __overseerGeminiEvidenceFile = process.env.OVERSEER_GEMINI_EVIDENCE_FILE;\nvar __overseerGeminiEvidenceStartedAt = Date.now();\nvar __overseerGeminiEvidenceFast = process.env.OVERSEER_GEMINI_EVIDENCE_FAST === \"1\";\nvar __overseerGeminiWatchdogMs = __overseerGeminiEvidenceFast ? 3000 : 60000;\nvar __overseerGeminiStartMs = __overseerGeminiEvidenceFast ? 100 : 250;\nvar __overseerGeminiEndMs = __overseerGeminiEvidenceFast ? 1000 : 50000;\nvar __overseerGeminiCompleteMs = __overseerGeminiEvidenceFast ? 1200 : 52000;\nvar __overseerGeminiEvidenceSequence = 0;\nvar __overseerGeminiEvidenceCounts = Object.create(null);\nfunction __overseerRecordGeminiEvidence(event) {\n  if (!__overseerGeminiEvidenceFile) return;\n  var __allowedKinds = ["main-start", "create-window", "did-finish-load", "did-fail-load", "render-process-gone", "watchdog", "operation-complete", "setup-complete", "tool-call", "tool-call-cancellation", "input-transcript", "output-transcript", "server-content", "session-resumption", "go-away", "closed", "error"];\n  var kind = __allowedKinds.includes(event.kind) ? event.kind : "unknown-event";\n  var kindCount = (__overseerGeminiEvidenceCounts[kind] ?? 0) + 1;\n  __overseerGeminiEvidenceCounts[kind] = kindCount;\n  var recordedAtMs = Date.now();\n  var row = { sequence: ++__overseerGeminiEvidenceSequence, recordedAtMs, elapsedMs: recordedAtMs - __overseerGeminiEvidenceStartedAt, kind, kindCount };\n  if (kind === \"setup-complete\") row.resumed = event.resumed === true;\n  if (kind === \"server-content\") { row.turnComplete = event.turnComplete === true; row.generationComplete = event.generationComplete === true; row.interrupted = event.interrupted === true; row.audioChunks = Array.isArray(event.audio) ? event.audio.length : 0; }\n  if (kind === \"tool-call\") row.calls = Array.isArray(event.calls) ? event.calls.length : 0;\n  if (kind === \"tool-call-cancellation\") row.ids = Array.isArray(event.ids) ? event.ids.length : 0;\n  if (kind === \"session-resumption\") { row.resumable = event.resumable === true; row.hasHandle = typeof event.newHandle === \"string\" && event.newHandle.length > 0; }\n  if (kind === \"closed\") { row.explicit = event.explicit === true; if (Number.isInteger(event.code)) row.closeCode = event.code; }\n  if (kind === \"error\") {\n    row.errorCode = [\"socket-error\", \"protocol-error\", \"ambiguous-send\"].includes(event.code) ? event.code : \"unknown\";\n    if (event.code === \"protocol-error\") {\n      var __protocolCategories = new Map([[\"Gemini frame must be text JSON\", \"frame-not-text\"], [\"Gemini frame must contain exactly one supported message type\", \"unsupported-message-shape\"], [\"Gemini setup completion is malformed\", \"setup-malformed\"], [\"Duplicate Gemini setup completion\", \"setup-duplicate\"], [\"Gemini application message arrived before setup completion\", \"message-before-setup\"]]);\n      row.protocolCategory = __protocolCategories.get(event.message) ?? \"other\";\n    }\n  }\n  require(\"node:fs\").appendFileSync(__overseerGeminiEvidenceFile, JSON.stringify(row) + \"\\n\", { mode: 384 });\n}\n__overseerRecordGeminiEvidence({ kind: \"main-start\" });\n`;
  const releaseAwareRecorder = recorder.replace(
    '"server-content", "session-resumption"',
    '"server-content", "turn-released", "session-resumption"',
  );
  if (releaseAwareRecorder === recorder)
    throw new Error("Gemini evidence turn-release hook is absent");
  let patched = `${releaseAwareRecorder}${source}`;
  const createNeedle = "function createWindow() {\n";
  if (!patched.includes(createNeedle)) throw new Error("Electron createWindow hook is absent");
  patched = patched.replace(
    createNeedle,
    `${createNeedle}  __overseerRecordGeminiEvidence({ kind: \"create-window\" });\n  var __overseerGeminiWatchdog = setTimeout(() => { __overseerRecordGeminiEvidence({ kind: \"watchdog\" }); import_electron.app.exit(1); }, __overseerGeminiWatchdogMs);\n`,
  );
  const acceptNeedle = "  #acceptProviderEvent(event) {\n";
  if (!patched.includes(acceptNeedle)) throw new Error("Gemini provider event hook is absent");
  patched = patched.replace(
    acceptNeedle,
    `${acceptNeedle}    __overseerRecordGeminiEvidence(event);\n`,
  );
  const loadNeedle = '  window.webContents.once("did-finish-load", () => {\n';
  if (!patched.includes(loadNeedle)) throw new Error("Electron load hook is absent");
  patched = patched.replace(
    loadNeedle,
    `  window.webContents.once(\"did-fail-load\", () => __overseerRecordGeminiEvidence({ kind: \"did-fail-load\" }));\n  window.webContents.once(\"render-process-gone\", () => __overseerRecordGeminiEvidence({ kind: \"render-process-gone\" }));\n${loadNeedle}    __overseerRecordGeminiEvidence({ kind: \"did-finish-load\" });\n    if (process.argv.includes(\"--gemini-evidence\")) {\n      window.hide();\n      setTimeout(() => window.webContents.executeJavaScript('document.querySelector(\"#start-session\").click()').catch(() => {}), __overseerGeminiStartMs);\n      setTimeout(() => window.webContents.executeJavaScript('document.querySelector(\"#start-session\").textContent === \"End voice\" && document.querySelector(\"#start-session\").click()').catch(() => {}), __overseerGeminiEndMs);\n      setTimeout(() => { clearTimeout(__overseerGeminiWatchdog); __overseerRecordGeminiEvidence({ kind: \"operation-complete\" }); import_electron.app.quit(); }, __overseerGeminiCompleteMs);\n      return;\n    }\n`,
  );
  return patched;
}
/* oxlint-enable no-useless-escape */

type Discovery = {
  openai_base_url: string;
  token: string;
  capabilities?: { speech?: boolean };
};

function run(command: string, args: string[]): string {
  const result = spawnSync(command, args, { cwd: process.cwd(), encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${command} failed with status ${result.status}`);
  return result.stdout.trim();
}

async function speech(discovery: Discovery, input: string, output: string): Promise<void> {
  const response = await fetch(`${discovery.openai_base_url}/audio/speech`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${discovery.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: "gpt-4o-mini-tts", input, response_format: "wav", speed: 1 }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`speech endpoint returned HTTP ${response.status}`);
  await writeFile(output, Buffer.from(await response.arrayBuffer()), { mode: 0o600 });
}

async function waitForOutput(
  child: ChildProcess,
  pattern: RegExp,
  timeoutMs: number,
): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    let bounded = "";
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.stdout?.off("data", receive);
      child.stderr?.off("data", receive);
      child.off("exit", exited);
      if (error) reject(error);
      else resolvePromise();
    };
    const receive = (chunk: Buffer | string) => {
      bounded = (bounded + String(chunk)).slice(-8_192);
      if (pattern.test(bounded)) finish();
    };
    const exited = (code: number | null) => finish(new Error(`child exited with ${code}`));
    const timer = setTimeout(() => finish(new Error("child readiness timed out")), timeoutMs);
    child.stdout?.on("data", receive);
    child.stderr?.on("data", receive);
    child.once("exit", exited);
  });
}

async function stopChild(child: ChildProcess | undefined, signal: NodeJS.Signals): Promise<void> {
  if (!child?.pid) return;
  const processGroupExists = () => {
    try {
      process.kill(-child.pid!, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };
  if (processGroupExists()) process.kill(-child.pid, signal);
  const deadline = Date.now() + 4_000;
  while (processGroupExists() && Date.now() < deadline) await Bun.sleep(25);
  if (processGroupExists()) {
    process.kill(-child.pid, "SIGKILL");
    await Bun.sleep(100);
  }
  if (processGroupExists()) throw new Error(`process group ${child.pid} survived cleanup`);
}

async function main(): Promise<void> {
  const graphicalEnvironment = await resolveCurrentKdeSessionEnvironment(process.env);
  if (!process.env.GEMINI_API_KEY && !process.env.GOOGLE_GENERATIVE_AI_API_KEY)
    throw new Error("Gemini API key is required for the explicit live evidence run");
  const temporary = await mkdtemp(join(tmpdir(), "overseer-gemini-live-"));
  const dist = join(temporary, "dist");
  const evidencePath = join(temporary, "evidence.jsonl");
  const profile = join(temporary, "electron-profile");
  const databasePath = join(temporary, "overseer.sqlite");
  const firstNative = join(temporary, "first-native.wav");
  const secondNative = join(temporary, "second-native.wav");
  const firstPrepared = join(temporary, "first-prepared.wav");
  const secondPrepared = join(temporary, "second-prepared.wav");
  const fixture = join(temporary, "caller.wav");
  const sinkName = `overseer_gemini_evidence_${process.pid}`;
  const port = 19_000 + (process.pid % 500);
  const controlToken = crypto.randomUUID();
  const openCodeClient = createOpencodeClient({
    baseUrl: process.env.OVERSEER_OPENCODE_URL ?? "http://100.64.0.2:9595",
    directory: process.cwd(),
  });
  const operatorSessions = new Set<string>();
  const cleanupErrors: string[] = [];
  let sinkModule: string | undefined;
  let control: ChildProcess | undefined;
  let desktop: ChildProcess | undefined;
  let records: GeminiEvidenceRecord[] = [];
  let failure: "evidence-timeout" | "evidence-driver-failed" | undefined;
  try {
    const discoveryPath = join(
      process.env.XDG_STATE_HOME ?? join(process.env.HOME ?? "", ".local/state"),
      "codex-voice/transcriber.json",
    );
    const discovery = JSON.parse(await readFile(discoveryPath, "utf8")) as Discovery;
    if (!discovery.openai_base_url || !discovery.token || !discovery.capabilities?.speech)
      throw new Error("codex-voice speech discovery is incomplete");
    await Promise.all([
      speech(discovery, "Please answer briefly: what color is a clear daytime sky?", firstNative),
      speech(
        discovery,
        "Please answer briefly: what number comes immediately after twelve?",
        secondNative,
      ),
    ]);
    run("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      firstNative,
      "-ar",
      "48000",
      "-ac",
      "2",
      "-af",
      "adelay=3000:all=1,apad=pad_dur=8",
      "-c:a",
      "pcm_s16le",
      firstPrepared,
    ]);
    run("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      secondNative,
      "-ar",
      "48000",
      "-ac",
      "2",
      "-af",
      "apad=pad_dur=12",
      "-c:a",
      "pcm_s16le",
      secondPrepared,
    ]);
    run("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      firstPrepared,
      "-i",
      secondPrepared,
      "-filter_complex",
      "[0:a][1:a]concat=n=2:v=0:a=1[out]",
      "-map",
      "[out]",
      "-c:a",
      "pcm_s16le",
      fixture,
    ]);
    await buildDesktopArtifacts({ outputRoot: dist });
    await copyFile(resolve("apps/desktop/renderer.html"), join(temporary, "renderer.html"));
    const mainPath = join(dist, "main.cjs");
    await writeFile(mainPath, patchDesktopForGeminiEvidence(await readFile(mainPath, "utf8")), {
      mode: 0o700,
    });
    sinkModule = run("pactl", [
      "load-module",
      "module-null-sink",
      `sink_name=${sinkName}`,
      "rate=48000",
      "channels=2",
    ]);
    control = spawn("bun", ["run", "apps/control/src/main.ts"], {
      cwd: process.cwd(),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        OVERSEER_CONTROL_TOKEN: controlToken,
        OVERSEER_DATABASE: databasePath,
        OVERSEER_HOST: "127.0.0.1",
        OVERSEER_PORT: String(port),
      },
    });
    await waitForOutput(control, /overseerd listening/, 15_000);
    desktop = spawn(
      process.env.ELECTRON_EXECUTABLE ?? "/usr/bin/electron",
      [
        `--user-data-dir=${profile}`,
        mainPath,
        "--fake-media",
        "--gemini-evidence",
        `--audio-fixture=${fixture}%noloop`,
      ],
      {
        cwd: process.cwd(),
        detached: true,
        stdio: ["ignore", "ignore", "ignore"],
        env: {
          ...process.env,
          ...graphicalEnvironment,
          OVERSEER_GEMINI_EVIDENCE_FILE: evidencePath,
          PULSE_SINK: sinkName,
          OVERSEER_VOICE_PROVIDER: "gemini",
          OVERSEER_CONTROL_TOKEN: controlToken,
          OVERSEER_CONTROL_URL: `ws://127.0.0.1:${port}/v1/control`,
        },
      },
    );
    records = await waitForGeminiEvidenceCompletion({
      child: desktop,
      evidencePath,
      timeoutMs: 65_000,
    });
    assertGeminiConversationEvidence(records);
  } catch (error) {
    failure =
      error instanceof Error && error.message.includes("timed out")
        ? "evidence-timeout"
        : "evidence-driver-failed";
    records = await readFile(evidencePath, "utf8")
      .then((text) => (text.endsWith("\n") ? parseGeminiEvidence(text) : []))
      .catch(() => []);
  } finally {
    await stopChild(desktop, "SIGTERM").catch(() => cleanupErrors.push("desktop-cleanup-failed"));
    await stopChild(control, "SIGTERM").catch(() => cleanupErrors.push("control-cleanup-failed"));
    try {
      const database = new Database(databasePath, { readonly: true });
      try {
        const rows = database
          .query<{ opencode_session_id: string }, []>(
            "SELECT opencode_session_id FROM operator_thread_bindings",
          )
          .all();
        for (const row of rows) operatorSessions.add(row.opencode_session_id);
      } finally {
        database.close();
      }
    } catch {
      cleanupErrors.push("operator-session-discovery-failed");
    }
    for (const sessionID of operatorSessions) {
      try {
        await openCodeClient.session.abort({ directory: process.cwd(), sessionID });
      } catch {}
      try {
        await openCodeClient.session.delete({ directory: process.cwd(), sessionID });
        const verified = await openCodeClient.session.get({ directory: process.cwd(), sessionID });
        if (!verified.error) cleanupErrors.push("operator-session-still-present");
      } catch {
        cleanupErrors.push("operator-session-cleanup-failed");
      }
    }
    if (sinkModule) {
      const unload = spawnSync("pactl", ["unload-module", sinkModule]);
      if (unload.status !== 0) cleanupErrors.push("sink-unload-failed");
    }
    spawnSync("pkill", ["-TERM", "-f", "--", `--user-data-dir=${profile}`]);
    await Bun.sleep(250);
    spawnSync("pkill", ["-KILL", "-f", "--", `--user-data-dir=${profile}`]);
    await rm(temporary, { recursive: true, force: true });
  }
  const counts = Object.fromEntries(
    [...new Set(records.map((record) => record.kind))].map((kind) => [
      kind,
      records.filter((record) => record.kind === kind).length,
    ]),
  );
  console.log(
    JSON.stringify(
      {
        pass: geminiEvidencePassed(failure, cleanupErrors),
        failure,
        events: records,
        counts,
        utteranceCount: 2,
        resolvedSession: {
          display: Boolean(graphicalEnvironment.DISPLAY),
          wayland: Boolean(graphicalEnvironment.WAYLAND_DISPLAY),
          runtime: Boolean(graphicalEnvironment.XDG_RUNTIME_DIR),
          authority: Boolean(graphicalEnvironment.XAUTHORITY),
        },
        cleanupErrors,
      },
      null,
      2,
    ),
  );
  if (failure || cleanupErrors.length > 0) process.exitCode = 1;
}

if (import.meta.main) await main();
