/**
 * A live voice call in which a GPT-Live partner asks Kate to drive a real desktop, against the
 * packaged app that owns its bundled daemon. Runs only inside a disposable Sky Box Mac.
 *
 * `voice:selftest` runs the daemon from source and points the app at it, so the app does not own
 * that daemon and Computer Use is rightly refused. This launches a built Overseer.app as a person
 * would, in a temporary home, with the Brain on Fireworks. The partner only speaks and this driver
 * only starts the call and presses the Computer Use button, with mouse input. Everything that
 * happens on the desktop is Kate's operator.
 *
 * Usage: voice-desktop-harness --app </abs/Overseer.app> --partner </abs/scene.md>
 *          --fixture </abs/manifest.json> --keys <-|/abs/keys.json> --evidence </abs/new-folder>
 *          --sky-cua-manifest-sha256 <verified RELEASE.json digest>
 *          [--partner-name Joe] [--partner-voice vesper] [--max-s 720] [--sky-cua-client </abs/path>]
 *          [--max-requests 140] [--max-usd <n>] [--live]
 *
 *        voice-desktop-harness --rehearse --app </abs/Overseer.app> --evidence </abs/new-folder>
 *          [--max-s 90]
 *
 *   --rehearse  prove the recording for free: launch the same app with no daemon, no keys and no
 *               call, play timed tones through both sides, and check each one in recording.wav.
 *               It proves nothing about voice, Computer Use or the fixture.
 *   --live      place the call. Without it the run checks the guest, app, fixture and sky-cua, and
 *               stops before anything is sent or billed.
 *   --fixture   the manifest `desktop-fixture.ts setup` wrote.
 *   --compare   deepseek or terra, only with a non-publishable --desktop-eval build
 *   --keys      {"openai": "...", "fireworks": "fw_..."}, on stdin (-) or in an owner-only file.
 *   --max-s     longest call, up to 1200 seconds. The run also stops when nobody speaks for three
 *               minutes, or when the partner never asks for Computer Use.
 *   --max-requests  default 140. Multi-task scenes can allow up to 240 in total, always at most
 *                   140 per task. Unattributed requests count against the busiest task.
 *   --max-usd   stop at this upper estimate of the cost. Without it, cost never stops the run; the
 *               estimate is in the report either way.
 *
 * Writes report.json, recording.wav (partner left, Kate right, as sent and received in the app,
 * from report.audioStartMs on, silent where nothing came), recording.m4a (both mixed),
 * recording-provider.wav (the provider's copy), capture-timing.json (when each buffer arrived),
 * desktop-trace.jsonl, run.json (process IDs) and a filtered daemon.log to the evidence folder.
 *
 * SIGTERM, a limit or an error stops a live run: Computer Use off, both sessions closed, evidence
 * saved, app ended, all within 60 seconds. Signal this process and not its group, wait 75 seconds,
 * and only then kill it and the app. recording-partial.wav is kept up to date during the call and
 * stays if recording.wav could not be saved. Exit 3 is a run stopped early with its recording and
 * report saved, and 1 any other failure.
 *
 * Start it from inside /Users/admin/sky-box/<SKY_BOX_RUN_ID>, with that variable and SKY_BOX=1 set.
 * When Sky Box reports a system alert in that run, the dry run is blocked and a live run stops the
 * same way, with the reason "system-alert". If that run's folder can no longer be checked for one,
 * the reason is "alert-monitor-unavailable". Both are faults of the guest and score nobody.
 *
 * Build it for a guest without Bun:
 *   bun build --compile --env=disable --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
 *     scripts/voice-desktop-harness.ts --outfile dist/voice-desktop-harness
 */
import { FIREWORKS_BRAIN_MODEL } from "../packages/operator-contract/src/index.ts";
import { copyFileSync, cpSync, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { writeConnectionPreference } from "../apps/desktop/src/connection-preference.ts";
import { partnerCueEvent, partnerCues } from "./desktop-partner-cues.ts";
import { stopGuestService, verifySkyPackage, verifySkyService } from "./desktop-qa/sky-cua.ts";
import {
  checkTones,
  clientCapture,
  DRAIN_CAPTURE,
  partialRecording,
  PRIME_PLAYBACK,
  START_CAPTURE,
  START_REHEARSAL,
  STOP_CAPTURE,
  STOP_REHEARSAL,
  type ClientRecording,
  type Drained,
  type Rehearsal,
} from "./voice-desktop-harness-capture.ts";
import {
  assertGuest,
  cueListener,
  CUES,
  deltaTimes,
  mediaTiming,
  fillScene,
  holdsImage,
  ledgerEvidence,
  liveUsage,
  outcomeChecks,
  parseFixture,
  parseKeys,
  parseOptions,
  parseRehearsal,
  redact,
  safeLogLine,
  SESSION_CLOSED_LINE,
  usageNumbers,
  utterances,
  type Keys,
  type PageEvent,
} from "./voice-desktop-harness-evidence.ts";
import {
  awaitDaemonAnswer,
  budget,
  endCall,
  readPartnerWork,
  interruptedBoth,
  isInfrastructure,
  receiptsOf,
  STOP_MS,
  stopControl,
  stopMessage,
  systemAlert,
  unconfirmed,
  untilStopped,
  watchAlert,
  WATCH_SESSIONS,
  withDaemonClose,
  wavMs,
  withRecording,
} from "./voice-desktop-harness-stop.ts";
import {
  readStatusReplies,
  requestAnswers,
  statusAnswers,
  statusAssessment,
  type RequestAnswer,
  type StatusAnswer,
} from "./voice-desktop-harness-status.ts";
import {
  interruptions,
  readTrace,
  stopFileWatch,
  type HeardAudio,
} from "./voice-desktop-harness-interruptions.ts";
import { analyzeRecording, attach, mixToMono, startPartner, until } from "./voice-selftest.ts";
import { freePort } from "../packages/test-support/src/index.ts";

type Page = Awaited<ReturnType<typeof attach>>;

const STARTUP_MS = 90_000;
const SILENCE_MS = 180_000;
/** The partner asks for one look first, so this leaves time for that. */
const TURN_ON_MS = 180_000;
/** A stopped run waits this long for the provider's recording, and leaves this much to finish in. */
const PROVIDER_STOPPED_MS = 10_000;
const PROVIDER_LEFT_MS = 28_000;

/** Takes what happened since the last poll, so the app's bounded trace never drops any of it. */
const POLL = `(() => ({
  events: window.overseerSyntheticMic?.trace.splice(0) ?? [],
  capture: ${DRAIN_CAPTURE},
  activity: document.querySelector("#activity-label")?.textContent ?? "",
}))()`;

/**
 * Ends the call if it is still up, and says whether it was. The same button starts a call, and she
 * hangs up by herself after a goodbye, so this reads the button's label and presses it in one step:
 * the app relabels it as it starts to hang up.
 */
const HANG_UP = `(() => {
  const button = document.querySelector("#start-session");
  const up = button.querySelector(".voice-toggle__label").textContent === "End voice";
  if (up) button.click();
  return up;
})()`;

/** The app is done hanging up and has not begun another call. */
const CALL_OVER = `document.querySelector("#activity-label")?.textContent === "Ready" &&
  document.querySelector("#start-session .voice-toggle__label").textContent === "Start voice"`;

/**
 * The composer's Computer Use button, found the way a screen reader would: by its name and its
 * pressed state. The centre is given only when a click there would land on it.
 */
const COMPUTER_USE = `(() => {
  const named = (button) =>
    /computer use/i.test(button.getAttribute("aria-label") || button.textContent || "");
  const button = [...document.querySelectorAll("#task-form button")].find(named);
  if (!button) return null;
  const box = button.getBoundingClientRect();
  const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
  return {
    on: (button.getAttribute("aria-pressed") ?? button.getAttribute("aria-checked")) === "true",
    ready: !button.disabled && button.contains(document.elementFromPoint(x, y)),
    x,
    y,
  };
})()`;

const centreOf = (selector: string) => `(() => {
  const target = document.querySelector(${JSON.stringify(selector)});
  const box = target?.getBoundingClientRect();
  if (!box?.width || target.disabled) return null;
  const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
  return target.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
})()`;

function output(command: string[], env?: Record<string, string>, timeout = 30_000): string {
  const result = Bun.spawnSync(command, { env, stderr: "ignore", timeout });
  // The command's own words can name windows or paths.
  if (!result.success) throw new Error(`${command[0]!.split("/").at(-1)} failed`);
  return result.stdout.toString().trim();
}

const sysctl = (name: string) => output(["/usr/sbin/sysctl", "-n", name]);

async function readKeys(source: string): Promise<Keys> {
  if (source === "-") return parseKeys(await new Response(Bun.stdin.stream()).text());
  const file = await stat(source);
  if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077) !== 0)
    throw new Error("--keys must be a file only its owner can read (0600)");
  return parseKeys(await readFile(source, "utf8"));
}

async function pressComputerUse(
  page: Pick<Page, "evaluate" | "click">,
  on: boolean,
): Promise<number> {
  type Button = { on: boolean; ready: boolean; x: number; y: number } | null;
  const button = await until("the Computer Use button", 10_000, async () => {
    const found = await page.evaluate<Button>(COMPUTER_USE);
    return found?.ready ? found : undefined;
  });
  if (button.on === on) throw new Error(`Computer Use was already ${on ? "on" : "off"}`);
  const at = Date.now();
  await page.click(button.x, button.y);
  await until(`Computer Use to turn ${on ? "on" : "off"}`, 10_000, async () =>
    (await page.evaluate<Button>(COMPUTER_USE))?.on === on ? true : undefined,
  );
  return at;
}

// The guest sound device runs at 48 kHz. At 256 frames its I/O budget was
// about 6 ms. On two loaded calls the scheduler alone took 14–16 ms at p95
// and client work typically took another 2 ms. 1024 frames give one real
// output callback about 21 ms. This Chromium request applies only to the
// isolated rehearsal and call. It does not change timestamps or samples.
const GUEST_AUDIO_BUFFER_FRAMES = 1024;

/** How both a call and its rehearsal start the app. */
export const appCommand = (app: string, home: string, debugPort: number) => [
  join(app, "Contents/MacOS/Overseer"),
  `--user-data-dir=${join(home, "electron")}`,
  `--remote-debugging-port=${debugPort}`,
  "--synthetic-mic",
  "--mute-audio",
  `--audio-buffer-size=${GUEST_AUDIO_BUFFER_FRAMES}`,
  "--use-mock-keychain",
  // Other windows cover this one while Kate works, and its timers must keep their pace.
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
];

const appEnvironment = (home: string, temporary: string) => {
  const { username } = userInfo();
  return {
    HOME: home,
    TMPDIR: temporary,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    USER: username,
    LOGNAME: username,
    LANG: "en_US.UTF-8",
  };
};

function assertReady() {
  assertGuest(process.env, {
    platform: process.platform,
    model: sysctl("hw.model"),
    virtual: sysctl("kern.hv_vmm_present"),
  });
  if (Bun.spawnSync(["/usr/bin/pgrep", "-x", "Overseer"]).success)
    throw new Error("Overseer is already running in this guest");
}

function reportCapture(report: Record<string, unknown>, heard: ClientRecording) {
  report.requestedAudioBufferFrames = GUEST_AUDIO_BUFFER_FRAMES;
  report.capture = heard.diagnostics;
  report.audioStartMs = heard.audioStartMs;
  report.clockUncertaintyMs = heard.clockUncertaintyMs;
  report.recordingSegments = heard.segments ?? null;
  report.recordingPauses = heard.pauses ?? null;
  if (heard.problem) report.audioClockError = heard.problem;
  // The times of what was heard still hold, but this take did not hear everything.
  if (heard.interruption)
    report.recordingError = `The recording is not whole: ${heard.interruption}`;
}

/** The client recording as the interruptions are judged by, if its times hold. */
function heardAudio(report: Record<string, unknown>): HeardAudio | undefined {
  const { audioStartMs, clockUncertaintyMs, recordingAnalysis, recordingPauses } = report;
  if (report.recordingSource !== "client" || !recordingAnalysis || !recordingPauses)
    return undefined;
  if (typeof audioStartMs !== "number" || typeof clockUncertaintyMs !== "number") return undefined;
  const { user, assistant } = recordingAnalysis as ReturnType<typeof analyzeRecording>;
  const { caller } = recordingPauses as NonNullable<ClientRecording["pauses"]>;
  return {
    startedAtMs: audioStartMs,
    clockUncertaintyMs,
    caller: user,
    assistant,
    callerGaps: caller
      .filter(({ samples }) => samples !== "present")
      .map(({ startMs, ms }) => ({ startMs, endMs: startMs + ms })),
  };
}

const saveTiming = (capture: ReturnType<typeof clientCapture>, evidence: string) =>
  writeFile(join(evidence, "capture-timing.json"), `${JSON.stringify(capture.timing())}\n`, {
    mode: 0o600,
  });

/** Keeps the stereo recording before anything else is done with it. */
async function saveStereo(report: Record<string, unknown>, stereo: Uint8Array, evidence: string) {
  const recording = join(evidence, "recording.wav");
  await writeFile(recording, stereo, { mode: 0o600 });
  report.recordingStereo = recording;
}

/** Mixes the recording for listening, and returns when each side was heard. */
async function analyzeStereo(
  report: Record<string, unknown>,
  stereo: Uint8Array,
  evidence: string,
  home: string,
  mixMs?: number,
) {
  const analysis = analyzeRecording(stereo);
  report.recordingAnalysis = analysis;
  const mono = join(home, "recording-mono.wav");
  const mixed = join(evidence, "recording.m4a");
  await writeFile(mono, mixToMono(stereo));
  output(["/usr/bin/afconvert", "-f", "m4af", "-d", "aac", mono, mixed], undefined, mixMs);
  report.recording = mixed;
  return analysis;
}

/** The recording path of a call, in the same app, with nothing that could be billed. */
async function rehearse() {
  const { app: bundle, evidence, seconds } = parseRehearsal(process.argv.slice(2));
  assertReady();
  await mkdir(evidence, { mode: 0o700 });
  const home = await mkdtemp("/private/tmp/ovj-");
  const temporary = join(home, "tmp");
  await mkdir(temporary, { mode: 0o700 });
  // A server that is not there. The app then starts no daemon, and its window opens without one.
  writeConnectionPreference(join(home, ".overseer"), {
    mode: "remote",
    url: `ws://127.0.0.1:${freePort()}/v1/control`,
    token: "rehearsal",
  });

  const report: Record<string, unknown> = {
    startedAt: new Date().toISOString(),
    mode: "rehearsal",
    ok: false,
    audioStartMs: null,
    clockUncertaintyMs: null,
  };
  const partial = partialRecording(evidence);
  const debugPort = freePort();
  const app = Bun.spawn(appCommand(bundle, home, debugPort), {
    cwd: home,
    env: appEnvironment(home, temporary),
    stdio: ["ignore", "ignore", "ignore"],
  });
  const wall = setTimeout(() => app.kill("SIGKILL"), STARTUP_MS + seconds * 1_000);
  const abandon = () => void app.kill("SIGKILL");
  process.once("SIGINT", abandon);
  process.once("SIGTERM", abandon);
  try {
    const page = await attach(debugPort);
    await until("the start button", 30_000, async () =>
      (await page.evaluate<boolean>(`Boolean(document.querySelector("#start-session"))`))
        ? true
        : undefined,
    );
    const capture = clientCapture();
    const drain = async () => {
      const drained = await page.evaluate<Drained | null>(DRAIN_CAPTURE);
      capture.add(drained);
      partial.add(drained);
    };
    report.playbackReady = await page.evaluate(PRIME_PLAYBACK);
    await page.evaluate(START_CAPTURE);
    await page.evaluate(START_REHEARSAL);
    const connectedAt = Date.now();
    while (Date.now() < connectedAt + seconds * 1_000) {
      await drain();
      await Bun.sleep(250);
    }
    const { tones, motion } = await page.evaluate<Rehearsal>(STOP_REHEARSAL);
    const endedAt = Date.now();
    await page.evaluate(STOP_CAPTURE);
    await drain();
    page.close();

    report.motion = motion;
    report.markers = [
      { at: connectedAt, name: "call.connected" },
      { at: endedAt, name: "call.ended" },
    ];
    await saveTiming(capture, evidence);
    const heard = capture.finish(endedAt);
    reportCapture(report, heard);
    if (!heard.wav) throw new Error(heard.problem);
    await saveStereo(report, heard.wav, evidence);
    const analysis = await analyzeStereo(report, heard.wav, evidence, home);
    if (heard.audioStartMs === null) throw new Error(heard.problem);
    const checked = checkTones(tones, heard.audioStartMs, analysis);
    report.tones = checked.tones;
    if (heard.interruption) throw new Error(String(report.recordingError));
    if (!checked.ok) throw new Error("Tones are missing, late or cut in the recording");
    report.ok = true;
  } catch (error) {
    report.error = error instanceof Error ? error.message : "The rehearsal failed";
  } finally {
    clearTimeout(wall);
    app.kill("SIGTERM");
    await Promise.race([app.exited, Bun.sleep(10_000)]);
    if (app.exitCode === null) app.kill("SIGKILL");
    await app.exited;
  }
  report.partialRecordingFailed = partial.failed;
  report.finishedAt = new Date().toISOString();
  await writeFile(join(evidence, "report.json"), `${JSON.stringify(report, null, 2)}\n`, {
    mode: 0o600,
  });
  if (report.recordingStereo) partial.remove();
  await rm(home, { recursive: true, force: true });
  console.log(
    `REHEARSAL ${report.ok ? "PASSED" : "FAILED"}${report.error ? `: ${report.error}` : ""}`,
  );
  console.log(`Evidence: ${evidence}`);
  process.exit(report.ok ? 0 : 1);
}

async function main() {
  const selected = parseOptions(process.argv.slice(2));
  assertReady();
  const alertPresent = systemAlert(process.env, process.cwd());

  const fixture = parseFixture(await readFile(selected.fixture, "utf8"));
  const brief = fillScene(await readFile(selected.scene, "utf8"), fixture.scene);
  const partner = partnerCues(fixture.scene, fixture.play);
  const outcomes = outcomeChecks(fixture);
  /** The video scene has nothing to correct or stop. */
  const stopFileUntouched = fixture.play === "desk" ? stopFileWatch(fixture) : undefined;
  const firstSeen = new Map<string, number>();
  const keys = await readKeys(selected.keys);
  // A new folder, so nothing from another run is mistaken for this one's evidence.
  await mkdir(selected.evidence, { mode: 0o700 });

  // Short, because the sky-cua socket lives under it and a socket path is limited to 104 bytes.
  const home = await mkdtemp("/private/tmp/ovj-");
  const daemonDirectory = join(home, ".overseer");
  const recordings = join(home, "recordings");
  const temporary = join(home, "tmp");
  const database = join(daemonDirectory, "eval.sqlite");
  const terra = selected.arm === "terra";
  const modelId = terra ? "gpt-6.1-terra" : FIREWORKS_BRAIN_MODEL;
  const providerId = terra ? "openai" : "fireworks";
  const keyFile = join(daemonDirectory, (selected.arm ?? "fireworks") + ".key");
  const logPath = join(selected.evidence, "daemon.log");
  const environment = appEnvironment(home, temporary);

  const report: Record<string, unknown> = {
    startedAt: new Date().toISOString(),
    mode: selected.live ? "live" : "check",
    ...(selected.arm && {
      experiment: {
        arm: selected.arm,
        model: modelId,
        provider: providerId,
        reasoningEffort: "high",
        serviceTier: terra ? "priority" : null,
      },
    }),
    // `--partner` runs have no scripted turns; read the conversation with voice:transcript.
    turns: [],
    voiceStartMs: null,
    audioStartMs: null,
    clockUncertaintyMs: null,
  };
  const markers: Array<{ at: number; name: string }> = [];
  const mark = (name: string, at = Date.now()) => void markers.push({ at, name });
  const events: PageEvent[] = [];
  const capture = clientCapture();
  const partial = selected.live ? partialRecording(selected.evidence) : undefined;
  const partnerUsage: Array<Record<string, number>> = [];
  let phase = "preflight";
  let page: Page | undefined;
  let app: ReturnType<typeof Bun.spawn> | undefined;
  let logging: Promise<unknown> | undefined;
  let sky: Awaited<ReturnType<typeof verifySkyService>> | undefined;
  let droppedLogLines = 0;
  const daemonClosedAt: number[] = [];
  let cuts: ReturnType<typeof interruptions> | undefined;
  let statuses: StatusAnswer[] | undefined;
  let answers: RequestAnswer[] | undefined;
  let partnerJoinedAt: number | undefined;
  let decisions = 0;
  let failure: unknown;
  let clientSaved = false;
  let trace: string | undefined;
  let spending: ReturnType<typeof budget> | undefined;
  const started = { kate: false, partner: false };
  let closed = receiptsOf(started);
  const collectionErrors: string[] = [];

  const stopApp = async () => {
    if (!app) return;
    app.kill("SIGTERM");
    await Promise.race([app.exited, Bun.sleep(10_000)]);
    // The daemon stops by itself once the app's end of its stdin closes.
    if (app.exitCode === null) app.kill("SIGKILL");
    await app.exited;
  };
  const keepTrace = () => {
    // The log the released app keeps, so a call here can be read the way one of the owner's is.
    const diagnostics = join(daemonDirectory, "diagnostics");
    if (existsSync(diagnostics))
      cpSync(diagnostics, join(selected.evidence, "diagnostics"), { recursive: true });
    report.desktopTrace = trace !== undefined && existsSync(trace);
    if (report.desktopTrace) copyFileSync(trace!, join(selected.evidence, "desktop-trace.jsonl"));
    // What she was told about the work, beside the trace, which never holds any words.
    if (trace)
      report.statusReplies = readStatusReplies(
        join(dirname(trace), "status-replies.jsonl"),
        events[0]?.at ?? 0,
      );
    if (trace && selected.arm) {
      for (const name of ["provider-requests.jsonl", "provider-tools.jsonl"]) {
        const source = join(dirname(trace), name);
        if (existsSync(source)) copyFileSync(source, join(selected.evidence, name));
      }
    }
  };
  /** Written as soon as there is audio to go with it, and again with everything in it. */
  const writeReport = (finished: boolean) => {
    const results = outcomes.map(({ name, optional, check }) => ({
      name,
      optional,
      firstSeenAt: firstSeen.get(name) ?? null,
      ok: check(),
    }));
    const missed = results.filter(({ ok, optional }) => !ok && !optional);
    if (finished && selected.live && failure === undefined && missed.length)
      failure = new Error(`Not done on disk: ${missed.map(({ name }) => name).join(", ")}`);
    const caller = partner.receipts();
    const missedCuts = (["correction", "stop"] as const).filter(
      (name) => stopFileUntouched && !cuts?.[name].passed,
    );
    if (finished && selected.live && failure === undefined && missedCuts.length)
      failure = new Error(
        `Not shown to cut off pending Mac work: ${missedCuts
          .map((name) => `${name} (${cuts?.[name].reason ?? "not judged"})`)
          .join(", ")}`,
      );
    // Whether she only said "no update" is for an independent assessor: the form goes beside the
    // evidence, and `voice-desktop-harness-status.ts --rescore` settles it once filled.
    const statusCheck = statusAssessment(statuses ?? []);
    if (finished && statusCheck.verdicts.length)
      writeFileSync(
        join(selected.evidence, "status-assessment-form.json"),
        `${JSON.stringify(statusCheck.form, null, 2)}\n`,
      );
    const unanswered = answers?.filter(({ missing, failed }) => missing || failed);
    if (
      finished &&
      selected.live &&
      failure === undefined &&
      fixture.answers.length &&
      (!unanswered || unanswered.length)
    )
      failure = new Error(
        `Not answered: ${
          unanswered
            ?.map(
              ({ label, missing, failed }) =>
                `${label} (${failed ?? `never said ${missing!.join(" or ")}`})`,
            )
            .join(", ") ?? "not judged"
        }`,
      );
    Object.assign(report, {
      markers,
      voiceStartMs: events[0]?.at ?? null,
      partnerCues: caller,
      interruptions: cuts ?? null,
      statusAnswers: statuses ?? null,
      statusAssessment: statusCheck.verdicts.length
        ? { status: "unverified", form: "status-assessment-form.json" }
        : null,
      requestAnswers: answers ?? null,
      interruptedInputByTranscript: interruptedBoth(caller.lines),
      mediaTiming: mediaTiming(events),
      voiceEvents: utterances(events),
      deltaTimes: deltaTimes(events),
      outcomes: results,
      phase,
      droppedLogLines,
      finished,
      ok: finished && failure === undefined && collectionErrors.length === 0,
      finishedAt: new Date().toISOString(),
    });
    if (selected.live) {
      report.sessions = closed;
      report.budget = spending?.report(unconfirmed(closed).length) ?? null;
      report.shutdown = stop.steps;
      report.partialRecordingFailed = partial!.failed;
    }
    if (stop.reason)
      report.stop = {
        reason: stop.reason,
        at: stop.at,
        ...(isInfrastructure(stop.reason) && { kind: "infrastructure" }),
      };
    report.systemAlertSeenAt = alert.seenAt;
    report.alertMonitorUnavailableAt = alert.unavailableAt;
    if (collectionErrors.length) report.collectionErrors = collectionErrors;
    if (failure !== undefined)
      report.error = redact(
        failure instanceof Error ? failure.message : "The run failed",
        keys,
      ).slice(0, 500);
    const path = join(selected.evidence, "report.json");
    const text = redact(JSON.stringify(report, null, 2), keys);
    writeFileSync(`${path}.new`, `${text}\n`, { mode: 0o600 });
    renameSync(`${path}.new`, path);
  };
  const exitCode = () =>
    report.ok ? 0 : stop.reason && stop.reason !== "error" && clientSaved ? 3 : 1;

  const stop = stopControl(() => {
    // Out of time. The daemon hangs up by itself once the app is gone.
    app?.kill("SIGKILL");
    if (sky) void stopGuestService(sky, home).catch(() => {});
    failure ??= new Error("The run was stopped");
    collectionErrors.push("deadline");
    let code = 1;
    for (const last of [
      keepTrace,
      () => {
        writeReport(false);
        code = exitCode();
      },
      () => rmSync(home, { recursive: true, force: true }),
    ])
      try {
        last();
      } catch {
        // Whatever else can be kept still is.
      }
    process.exit(code);
  });
  const signalled = () => stop.request("signal");
  process.on("SIGINT", signalled);
  process.on("SIGTERM", signalled);
  const alert = watchAlert(alertPresent, stop);
  const wall = setTimeout(
    () => stop.request("wall-limit"),
    STARTUP_MS + (selected.maxSeconds + 30) * 1_000,
  );

  try {
    alert.look();
    stop.check();
    for (const path of [daemonDirectory, recordings, temporary]) await mkdir(path, { mode: 0o700 });
    const traceDirectory = await mkdtemp(join(temporary, "overseer-desktop-eval-"));
    trace = join(traceDirectory, "trace.jsonl");

    // The app finds sky-cua in its home, and this home is new.
    const client = join(home, ".local/bin/sky-cua-client");
    await mkdir(join(home, ".local/bin"), { recursive: true });
    await symlink(
      await realpath(selected.skyCuaClient ?? join(homedir(), ".local/bin/sky-cua-client")),
      client,
    );
    const distribution = await verifySkyPackage(client, selected.skyCuaManifestSha256);
    const health = JSON.parse(output([client, "health"], environment));
    if (health?.ok !== true || health.service_socket !== join(home, ".cache/sky-cua/service.sock"))
      throw new Error("sky-cua did not start a service in the temporary home");
    sky = await verifySkyService(health.service_socket, distribution);
    const readiness = Object.fromEntries(
      Object.entries(JSON.parse(output([client, "doctor"], environment))?.readiness ?? {}).filter(
        ([, value]) => typeof value === "boolean",
      ),
    );
    report.skyCua = { ...sky.receipt, readiness };
    if (readiness.can_capture_screen !== true)
      throw new Error("sky-cua cannot capture this guest's screen; grant it Screen Recording");

    const helper = join(selected.app, "Contents/Helpers/overseerd");
    if (
      Boolean(selected.arm) !==
      existsSync(join(selected.app, "Contents/Resources/overseerd/desktop-eval"))
    )
      throw new Error("The --compare option and isolated desktop build must match");
    output(["/usr/bin/codesign", "--verify", "--deep", "--strict", selected.app]);
    report.app = {
      version: output([helper, "--version"], environment),
      helperSha256: new Bun.CryptoHasher("sha256").update(await readFile(helper)).digest("hex"),
    };

    if (selected.live) {
      phase = "launch";
      // The checks above block, so the timer may not have run.
      alert.look();
      stop.check();
      spending = budget({ trace, ledger: database }, selected.limits, selected.arm);
      await writeFile(keyFile, terra ? keys.openai : keys.fireworks, { mode: 0o600, flag: "wx" });
      const [controlPort, debugPort] = [freePort(), freePort()];
      app = Bun.spawn(appCommand(selected.app, home, debugPort), {
        cwd: home,
        env: {
          ...environment,
          OPENAI_API_KEY: keys.openai,
          OVERSEER_BRAIN_MODEL: modelId,
          ...(selected.arm && { OVERSEER_DESKTOP_EVAL_ARM: selected.arm }),
          OVERSEER_FIREWORKS_KEY_FILE: keyFile,
          // A comparison build ignores this and measures the live router.
          OVERSEER_FIREWORKS_SERVICE_TIER: "priority",
          OVERSEER_PORT: String(controlPort),
          OVERSEER_DATABASE: database,
          OVERSEER_RECORD_CALLS_DIR: recordings,
          OVERSEER_DESKTOP_EVAL_TRACE: trace,
          // Nothing on this guest to look up, and each look-up would be billed.
          OVERSEER_BACKGROUND_CHECKS: "0",
          OVERSEER_SNAPSHOT_SHORTCUT: "off",
          OVERSEER_REGION_SHORTCUT: "off",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const keepLog = async (stream: ReadableStream<Uint8Array>, fromDaemon: boolean) => {
        for await (const line of createInterface({ input: Readable.fromWeb(stream as never) })) {
          if (line.startsWith("Register after user turn ")) decisions += 1;
          // The app relays what the daemon prints on the stream of its own it came on.
          if (fromDaemon && line === SESSION_CLOSED_LINE) daemonClosedAt.push(Date.now());
          const safe = safeLogLine(line, keys);
          if (safe === undefined) droppedLogLines += 1;
          else await appendFile(logPath, `${safe}\n`, { mode: 0o600 });
        }
      };
      logging = Promise.all([
        keepLog(app.stdout as ReadableStream<Uint8Array>, true),
        keepLog(app.stderr as ReadableStream<Uint8Array>, false),
      ]);

      await writeFile(
        join(selected.evidence, "run.json"),
        `${JSON.stringify({ harnessPid: process.pid, appPid: app.pid, limits: selected.limits })}\n`,
        { mode: 0o600 },
      );

      const cues = cueListener();
      let connectedAt: number | undefined;
      let joinedAt: number | undefined;
      let startedAt = Date.now();
      let lastWordAt = startedAt;
      /** Reads the page whatever the run is doing: what it takes from there is nowhere else. */
      const poll = async () => {
        const now = await page!.evaluate<{
          events: PageEvent[];
          capture: Drained | null;
          activity: string;
        }>(POLL);
        capture.add(now.capture);
        partial!.add(now.capture);
        for (const event of now.events) {
          const usage = usageNumbers(event.usage);
          if (event.type.startsWith("partner.") && Object.keys(usage).length)
            partnerUsage.push(usage);
          if (event.transcript !== undefined) lastWordAt = event.at;
          if (event.type === "partner.session.output_transcript.delta")
            cues.hear(event.transcript ?? "");
        }
        events.push(...now.events);
        stopFileUntouched?.();
        for (const { name, check } of outcomes)
          if (!firstSeen.has(name) && check()) {
            firstSeen.set(name, Date.now());
            mark(`outcome.${name}`, firstSeen.get(name));
          }
        return now;
      };
      let turnedOn = false;
      let turningOff: Promise<void> | undefined;
      /** Pressed once only: a second press would turn it on again. */
      const turnOff = () =>
        (turningOff ??= pressComputerUse(page!, false).then((at) => mark("computer-use.off", at)));
      let joining: Promise<void> | undefined;

      const converse = async () => {
        page = await attach(debugPort);
        const current = untilStopped(page, stop);
        const clickOn = async (selector: string) => {
          const point = await until(
            `${selector} to be clickable`,
            30_000,
            async () =>
              (await current.evaluate<{ x: number; y: number } | null>(centreOf(selector))) ??
              undefined,
          );
          await current.click(point.x, point.y);
        };
        // Before the call, so a page that cannot record stops the run while it is still free.
        await until("the start button", 30_000, async () =>
          (await current.evaluate<unknown>(centreOf("#start-session"))) ? true : undefined,
        );
        report.playbackReady = await current.evaluate(PRIME_PLAYBACK);
        await current.evaluate(START_CAPTURE);
        await current.evaluate(WATCH_SESSIONS);
        started.kate = true;
        await clickOn("#start-session");

        phase = "connect";
        await until("the call to connect", 30_000, async () =>
          (await current.evaluate<boolean>(
            `["listening", "speaking"].includes(document.querySelector("#activity-label")?.textContent) && Boolean(window.overseerSyntheticMic?.heard)`,
          ))
            ? true
            : undefined,
        );
        connectedAt = Date.now();
        mark("call.connected", connectedAt);
        /** Polls until the partner says `cue`, within the call's limits. */
        const heard = async (cue: string, limitMs = Infinity) => {
          for (;;) {
            stop.check();
            const { activity, events: drained } = await poll();
            const now = Date.now();
            // Only the synthetic caller sees these prompts. Kate gets the caller's voice.
            const prompt = partner.advance(
              now - startedAt,
              drained.flatMap((event) =>
                event.type === "partner.session.output_transcript.delta" && event.transcript
                  ? [{ atMs: Math.max(0, event.at - startedAt), text: event.transcript }]
                  : [],
              ),
              readPartnerWork(trace, startedAt),
            );
            if (cues.said(cue, partner.given(cue))) return;
            if (events.some((event) => event.type === "overseer.farewell.ended"))
              throw new Error(`She ended the call before the partner said "${cue}"`);
            if (activity === "Ready") throw new Error("The call dropped");
            if (now - startedAt > selected.maxSeconds * 1_000)
              throw new Error(`The call reached --max-s before the partner said "${cue}"`);
            if (now - startedAt > limitMs) throw new Error(`The partner never said "${cue}"`);
            if (now - lastWordAt > SILENCE_MS) throw new Error("Nobody spoke for three minutes");
            if (prompt) {
              const message = JSON.stringify(partnerCueEvent(prompt));
              const sent = await current.evaluate<boolean>(`(() => {
                const caller = window.__partnerEvents;
                if (caller?.readyState !== "open") return false;
                caller.send(${JSON.stringify(message)});
                return true;
              })()`);
              if (!sent) throw new Error("The partner's voice channel is not open");
            }
            await Bun.sleep(partner.awaitsWork ? 50 : 250);
          }
        };

        if (
          await current.evaluate<boolean>(
            `document.querySelector("#chat-drawer")?.dataset.open !== "true"`,
          )
        )
          await clickOn("#chat-drawer-toggle");
        // Fail before paying for the partner if this build has no button.
        await until("the Computer Use button", 10_000, async () =>
          (await current.evaluate<{ ready: boolean } | null>(COMPUTER_USE))?.ready
            ? true
            : undefined,
        );
        stop.check();
        started.partner = true;
        joinedAt = Date.now();
        // On the plain page: a session already asked for has to be joined before it can be closed.
        joining = startPartner(
          page,
          { brief, voice: selected.partnerVoice, name: selected.partnerName },
          keys.openai,
        ).catch((error: unknown) => {
          // The provider's answer can name the session.
          const status = /HTTP \d{3}/u.exec(error instanceof Error ? error.message : "")?.[0];
          throw new Error(`The partner could not join${status ? `: ${status}` : ""}`);
        });
        await joining;
        stop.check();
        mark("partner.joined");
        startedAt = lastWordAt = partnerJoinedAt = Date.now();

        phase = "computer-use.off.read";
        await heard(CUES.on, TURN_ON_MS);
        turnedOn = true;
        mark("computer-use.on", await pressComputerUse(current, true));
        phase = "computer-use.on";
        await heard(CUES.off);
        await turnOff();
        phase = "goodbye";
        await heard(CUES.end);
        // Give the final phrase time to finish and keep the call open for Kate’s goodbye.
        await Bun.sleep(6_000);
        partner.advance(Date.now() - startedAt);
      };

      // On its own timer, so a page that hangs cannot hold up the limits.
      const watching = setInterval(() => {
        const now = Date.now();
        const since = (at: number | undefined) => (at === undefined ? 0 : now - at);
        const over = spending!.check(now, {
          voiceMs: since(connectedAt) + since(joinedAt),
          decisions,
          working: turnedOn,
        });
        if (over) stop.request(over);
      }, 250);
      const talking = converse();
      talking.catch(() => undefined);
      try {
        await Promise.race([talking, stop.stopped]);
        phase = "hang-up";
      } catch (error) {
        failure ??= error;
        stop.request("error");
      }

      if (page && started.kate) {
        const current = page;
        if (joining) await stop.step("partner-joined", 5_000, () => joining!);
        let hungUpAt: number | undefined;
        let over = false;
        closed = await endCall(stop, current, started, {
          off: turnedOn
            ? async () => {
                if (!turningOff)
                  await until("Computer Use to be on", 2_000, async () =>
                    (await current.evaluate<{ on: boolean } | null>(COMPUTER_USE))?.on
                      ? true
                      : undefined,
                  );
                await turnOff();
              }
            : undefined,
          hangUp: async () => {
            // Whatever the provider made of the close, the partner is heard no more.
            await current.evaluate(`window.__partner?.close()`);
            const up = await current.evaluate<boolean>(HANG_UP);
            if (up) hungUpAt = Date.now();
            await until("the call to end", 20_000, async () => {
              await poll();
              return (await current.evaluate<boolean>(CALL_OVER)) ? true : undefined;
            });
            over = true;
          },
          finishCapture: async () => {
            await current.evaluate(STOP_CAPTURE);
            await poll();
          },
        });
        const farewell = events.findLast(({ type }) => type === "overseer.farewell.ended");
        // A session that closed when asked went quiet before the app hung up.
        const closedAt = closed.kate.closedAt === null ? null : closed.kate.sentAt;
        mark("call.ended", closedAt ?? hungUpAt ?? farewell?.at);
        report.endedBy =
          closedAt !== null || hungUpAt !== undefined
            ? "driver"
            : farewell
              ? "farewell"
              : over
                ? "app"
                : "unknown";
      }
      clearInterval(watching);
      if (failure === undefined) phase = "collect";
    }
  } catch (error) {
    failure ??= error;
    stop.request("error");
  }

  // Every step from here has its own limit, and a stop has one for them all.
  clearTimeout(wall);
  alert.end();

  const collect = async (what: string, work: () => Promise<void> | void) => {
    try {
      await work();
    } catch {
      // What failed is enough; its message can quote what it was reading.
      collectionErrors.push(what);
    }
  };
  if (app) {
    let stereo: Uint8Array | undefined;
    await collect("recording", async () => {
      await saveTiming(capture, selected.evidence);
      const heard = capture.finish(markers.find(({ name }) => name === "call.ended")?.at);
      reportCapture(report, heard);
      if (!heard.wav) return;
      stereo = heard.wav;
      await saveStereo(report, stereo, selected.evidence);
      report.recordingSource = "client";
      clientSaved = true;
    });
    await collect("trace", keepTrace);
    // All that cannot be had again is on disk after this.
    await collect("report", () => writeReport(false));

    if (markers.some(({ name }) => name === "call.connected") && app.exitCode === null)
      await collect("provider-recording", async () => {
        const from = Date.now();
        const path = await until("the call recording", 90_000, async () => {
          // The daemon is fetching it anyway. A stopped run waits for it only a little.
          if (
            stop.at !== undefined &&
            (Date.now() - from > PROVIDER_STOPPED_MS || stop.within(0, STOP_MS) < PROVIDER_LEFT_MS)
          )
            return null;
          const name = (await readdir(recordings)).find((file) => file.endsWith(".wav"));
          if (!name) return undefined;
          // The daemon writes it in one go, so a size that holds still is a whole file.
          const { size } = await stat(join(recordings, name));
          await Bun.sleep(500);
          const settled = size > 44 && (await stat(join(recordings, name))).size === size;
          return settled ? join(recordings, name) : undefined;
        }).catch(() => null);
        if (!path) return;
        const copy = await readFile(path);
        const recordingMs = wavMs(copy);
        const startedAt = events.find(({ type }) => type === "session.started")?.at;
        const endedAt = markers.find(({ name }) => name === "call.ended")?.at;
        if (recordingMs !== undefined && startedAt !== undefined && endedAt !== undefined)
          closed.kate = withRecording(closed.kate, { startedAt, endedAt, recordingMs });
        if (stereo) {
          await writeFile(join(selected.evidence, "recording-provider.wav"), copy, { mode: 0o600 });
          return;
        }
        // It has the voices but not when they were heard, so it has no start time.
        stereo = copy;
        await saveStereo(report, copy, selected.evidence);
        report.recordingSource = "provider";
      });
    if (!stereo)
      report.recordingError = "No recording was captured, and none arrived from the provider";
    await awaitDaemonAnswer(
      closed.kate,
      () => daemonClosedAt.length > 0 || app?.exitCode !== null,
      () => stop.at === undefined || stop.within(0, STOP_MS) > PROVIDER_LEFT_MS,
    );
    page?.close();
    await stopApp();
    // Ends once the daemon, which shares the app's output, has exited too.
    await Promise.race([logging, Bun.sleep(stop.within(8_000, 3_000))]);
    closed.kate = withDaemonClose(
      closed.kate,
      events.filter(({ type }) => type === "session.started").length,
      daemonClosedAt,
    );
    await collect("trace", keepTrace);
    let brainUsage: ReturnType<typeof ledgerEvidence>["brainUsage"] = null;
    let decisionsUsage: ReturnType<typeof ledgerEvidence>["decisionsUsage"] = null;
    await collect("ledger", () => {
      const { operators, events: taskEvents, ...used } = ledgerEvidence(database);
      report.operators = operators;
      report.events = taskEvents;
      brainUsage = used.brainUsage;
      decisionsUsage = used.decisionsUsage;
      const onRoute = operators.every(
        ({ driver, provider, model }) =>
          driver === "brain" && provider === providerId && model === modelId,
      );
      if (failure === undefined && !(operators.length && onRoute))
        failure = new Error("The operator did not run on the selected foreground Brain");
    });
    await collect("privacy", async () => {
      const stored: string[] = [];
      for (const file of [database, `${database}-wal`, logPath])
        if (existsSync(file) && holdsImage(await readFile(file))) stored.push(file);
      report.imageDataFound = stored.length > 0;
      if (stored.length) failure ??= new Error("Image data was written to the ledger or the log");
    });
    await collect("usage", async () => {
      const log = existsSync(logPath) ? await readFile(logPath, "utf8") : "";
      report.usage = {
        kate: closed.kate.usage ?? liveUsage(log),
        partner: closed.partner.usage ?? partnerUsage.at(-1) ?? null,
        brain: brainUsage,
        decisions: decisionsUsage,
      };
    });
    if (stereo)
      await collect("recording-analysis", async () => {
        // It blocks, so it must leave the deadline enough time to be kept.
        const mixMs = Math.max(1, stop.within(30_000, 10_000));
        await analyzeStereo(report, stereo!, selected.evidence, home, mixMs);
      });
  }

  if (partnerJoinedAt !== undefined) {
    const joinedAtMs = partnerJoinedAt;
    await collect("interruptions", () => {
      if (!stopFileUntouched) return;
      const { lines } = partner.receipts();
      cuts = interruptions({
        trace: readTrace(join(selected.evidence, "desktop-trace.jsonl")),
        lines,
        joinedAtMs,
        audio: heardAudio(report),
        stopFileUntouched: stopFileUntouched(),
        shutdownAtMs: isInfrastructure(stop.reason) ? stop.at : undefined,
      });
    });
    await collect("status-answers", () => {
      statuses = statusAnswers({
        trace: readTrace(join(selected.evidence, "desktop-trace.jsonl")),
        lines: partner.receipts().lines,
        joinedAtMs,
        voiceStartMs: events[0]?.at ?? joinedAtMs,
        voiceEvents: utterances(events),
      });
    });
    if (fixture.answers.length)
      await collect("request-answers", () => {
        answers = requestAnswers({
          trace: readTrace(join(selected.evidence, "desktop-trace.jsonl")),
          lines: partner.receipts().lines,
          expected: fixture.answers,
          joinedAtMs,
          voiceStartMs: events[0]?.at ?? joinedAtMs,
          voiceEvents: utterances(events),
        });
      });
  }

  if (sky) {
    const peer = sky;
    await collect("sky-cua-peer", async () => {
      await peer.recheck();
      report.skyCuaPeerRechecked = true;
      sky = undefined;
      await stopGuestService(peer, home);
      report.skyCuaServiceExited = true;
    });
  }
  // Sky Box may report an alert a little after it appeared, and a pass needs a last look that
  // worked. Nothing is left to cut short by now.
  alert.look();
  if (stop.reason) failure ??= new Error(stopMessage(stop.reason));
  if (partial && !clientSaved) report.recordingPartial = "recording-partial.wav";
  writeReport(true);
  if (clientSaved) partial?.remove();
  await rm(home, { recursive: true, force: true });

  console.log(
    `${report.ok ? "PASSED" : "FAILED"} (${phase})${report.error ? `: ${report.error}` : ""}`,
  );
  for (const name of unconfirmed(closed))
    console.log(
      `The provider did not confirm that the ${name} session closed${closed[name].state === "recording-complete" ? ", but its recording is as long as the call" : ""}`,
    );
  console.log(`Evidence: ${selected.evidence}`);
  process.exit(exitCode());
}

if (import.meta.main)
  await (process.argv.includes("--rehearse") ? rehearse() : main()).catch((error: unknown) => {
    console.error(`Could not run: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exit(1);
  });
