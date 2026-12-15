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
 *          [--partner-name Joe] [--partner-voice vesper] [--max-s 720] [--sky-cua-client </abs/path>]
 *          [--live]
 *
 *   --live      place the call. Without it the run checks the guest, app, fixture and sky-cua, and
 *               stops before anything is sent or billed.
 *   --fixture   the manifest `desktop-fixture.ts setup` wrote.
 *   --keys      {"openai": "...", "fireworks": "fw_..."}, on stdin (-) or in an owner-only file.
 *   --max-s     longest call, up to 1200 seconds. The run also stops when nobody speaks for three
 *               minutes, or when the partner never asks for Computer Use.
 *
 * Writes report.json, recording.wav (partner left, Kate right, as sent and received in the app,
 * from report.audioStartMs on), recording.m4a (both mixed), recording-provider.wav (the provider's
 * copy), desktop-trace.jsonl and a filtered daemon.log to the evidence folder.
 *
 * Build it for a guest without Bun:
 *   bun build --compile --env=disable --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
 *     scripts/voice-desktop-harness.ts --outfile dist/voice-desktop-harness
 */
import { FIREWORKS_BRAIN_MODEL } from "../packages/operator-contract/src/index.ts";
import { existsSync } from "node:fs";
import {
  appendFile,
  copyFile,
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
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import {
  clientCapture,
  DRAIN_CAPTURE,
  START_CAPTURE,
  STOP_CAPTURE,
  type Drained,
} from "./voice-desktop-harness-capture.ts";
import {
  assertGuest,
  cueListener,
  CUES,
  fillScene,
  holdsImage,
  ledgerEvidence,
  liveUsage,
  outcomeChecks,
  parseFixture,
  parseKeys,
  parseOptions,
  redact,
  safeLogLine,
  usageNumbers,
  utterances,
  type Keys,
  type PageEvent,
} from "./voice-desktop-harness-evidence.ts";
import {
  analyzeRecording,
  attach,
  freePort,
  mixToMono,
  startPartner,
  until,
} from "./voice-selftest.ts";

type Page = Awaited<ReturnType<typeof attach>>;

const STARTUP_MS = 90_000;
const SILENCE_MS = 180_000;
/** The partner asks for one look first, so this leaves time for that. */
const TURN_ON_MS = 180_000;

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

function output(command: string[], env?: Record<string, string>): string {
  const result = Bun.spawnSync(command, { env, stderr: "ignore", timeout: 30_000 });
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

async function pressComputerUse(page: Page, on: boolean): Promise<number> {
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

async function main() {
  const selected = parseOptions(process.argv.slice(2));
  assertGuest(process.env, {
    platform: process.platform,
    model: sysctl("hw.model"),
    virtual: sysctl("kern.hv_vmm_present"),
  });

  const fixture = parseFixture(await readFile(selected.fixture, "utf8"));
  const brief = fillScene(await readFile(selected.scene, "utf8"), fixture.scene);
  const outcomes = outcomeChecks(fixture);
  const firstSeen = new Map<string, number>();
  const keys = await readKeys(selected.keys);
  if (Bun.spawnSync(["/usr/bin/pgrep", "-x", "Overseer"]).success)
    throw new Error("Overseer is already running in this guest");
  // A new folder, so nothing from another run is mistaken for this one's evidence.
  await mkdir(selected.evidence, { mode: 0o700 });

  // Short, because the sky-cua socket lives under it and a socket path is limited to 104 bytes.
  const home = await mkdtemp("/private/tmp/ovj-");
  const daemonDirectory = join(home, ".overseer");
  const recordings = join(home, "recordings");
  const temporary = join(home, "tmp");
  const database = join(daemonDirectory, "eval.sqlite");
  const keyFile = join(daemonDirectory, "fireworks.key");
  const logPath = join(selected.evidence, "daemon.log");
  const { username } = userInfo();
  const environment = {
    HOME: home,
    TMPDIR: temporary,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    USER: username,
    LOGNAME: username,
    LANG: "en_US.UTF-8",
  };

  const report: Record<string, unknown> = {
    startedAt: new Date().toISOString(),
    mode: selected.live ? "live" : "check",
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
  const partnerUsage: Array<Record<string, number>> = [];
  let phase = "preflight";
  let page: Page | undefined;
  let app: ReturnType<typeof Bun.spawn> | undefined;
  let logging: Promise<unknown> | undefined;
  let droppedLogLines = 0;
  let failure: unknown;

  const stopApp = async () => {
    if (!app) return;
    app.kill("SIGTERM");
    await Promise.race([app.exited, Bun.sleep(10_000)]);
    // The daemon stops by itself once the app's end of its stdin closes.
    if (app.exitCode === null) app.kill("SIGKILL");
    await app.exited;
  };
  const abandon = () => {
    void stopApp()
      .then(() => rm(home, { recursive: true, force: true }))
      .finally(() => process.exit(1));
  };
  process.once("SIGINT", abandon);
  process.once("SIGTERM", abandon);
  // Whatever hangs, the call ends: killing the app fails every pending step below.
  const wall = setTimeout(
    () => {
      failure ??= new Error("The run reached its wall limit");
      app?.kill("SIGKILL");
    },
    STARTUP_MS + (selected.maxSeconds + 30) * 1_000,
  );

  try {
    for (const path of [daemonDirectory, recordings, temporary]) await mkdir(path, { mode: 0o700 });
    const traceDirectory = await mkdtemp(join(temporary, "overseer-desktop-eval-"));
    const trace = join(traceDirectory, "trace.jsonl");

    // The app finds sky-cua in its home, and this home is new.
    const client = join(home, ".local/bin/sky-cua-client");
    await mkdir(join(home, ".local/bin"), { recursive: true });
    await symlink(
      await realpath(selected.skyCuaClient ?? join(homedir(), ".local/bin/sky-cua-client")),
      client,
    );
    const health = JSON.parse(output([client, "health"], environment));
    if (health?.ok !== true || health.service_socket !== join(home, ".cache/sky-cua/service.sock"))
      throw new Error("sky-cua did not start a service in the temporary home");
    const readiness = Object.fromEntries(
      Object.entries(JSON.parse(output([client, "doctor"], environment))?.readiness ?? {}).filter(
        ([, value]) => typeof value === "boolean",
      ),
    );
    report.skyCua = { readiness };
    if (readiness.can_capture_screen !== true)
      throw new Error("sky-cua cannot capture this guest's screen; grant it Screen Recording");

    const helper = join(selected.app, "Contents/Helpers/overseerd");
    output(["/usr/bin/codesign", "--verify", "--deep", "--strict", selected.app]);
    report.app = {
      version: output([helper, "--version"], environment),
      helperSha256: new Bun.CryptoHasher("sha256").update(await readFile(helper)).digest("hex"),
    };

    if (selected.live) {
      phase = "launch";
      await writeFile(keyFile, keys.fireworks, { mode: 0o600 });
      const [controlPort, debugPort] = [await freePort(), await freePort()];
      app = Bun.spawn(
        [
          join(selected.app, "Contents/MacOS/Overseer"),
          `--user-data-dir=${join(home, "electron")}`,
          `--remote-debugging-port=${debugPort}`,
          "--synthetic-mic",
          "--mute-audio",
          "--use-mock-keychain",
          // Other windows cover this one while Kate works, and its timers must keep their pace.
          "--disable-background-timer-throttling",
          "--disable-backgrounding-occluded-windows",
          "--disable-renderer-backgrounding",
        ],
        {
          cwd: home,
          env: {
            ...environment,
            OPENAI_API_KEY: keys.openai,
            OVERSEER_OPERATOR_DRIVER: "brain",
            OVERSEER_BRAIN_MODEL: FIREWORKS_BRAIN_MODEL,
            OVERSEER_FIREWORKS_KEY_FILE: keyFile,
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
        },
      );
      const keepLog = async (stream: ReadableStream<Uint8Array>) => {
        for await (const line of createInterface({ input: Readable.fromWeb(stream as never) })) {
          const safe = safeLogLine(line, keys);
          if (safe === undefined) droppedLogLines += 1;
          else await appendFile(logPath, `${safe}\n`, { mode: 0o600 });
        }
      };
      logging = Promise.all([
        keepLog(app.stdout as ReadableStream<Uint8Array>),
        keepLog(app.stderr as ReadableStream<Uint8Array>),
      ]);

      page = await attach(debugPort);
      const current = page;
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
      await current.evaluate(START_CAPTURE);
      await clickOn("#start-session");

      phase = "connect";
      await until("the call to connect", 30_000, async () =>
        (await current.evaluate<boolean>(
          `["listening", "speaking"].includes(document.querySelector("#activity-label")?.textContent) && Boolean(window.overseerSyntheticMic?.heard)`,
        ))
          ? true
          : undefined,
      );
      mark("call.connected");
      const cues = cueListener();
      let startedAt = Date.now();
      let lastWordAt = startedAt;
      const poll = async () => {
        const now = await current.evaluate<{
          events: PageEvent[];
          capture: Drained | null;
          activity: string;
        }>(POLL);
        for (const event of now.events) {
          const usage = usageNumbers(event.usage);
          if (event.type.startsWith("partner.") && Object.keys(usage).length)
            partnerUsage.push(usage);
          if (event.transcript !== undefined) lastWordAt = event.at;
          if (event.type === "partner.session.output_transcript.delta")
            cues.hear(event.transcript ?? "");
        }
        events.push(...now.events);
        capture.add(now.capture);
        for (const { name, check } of outcomes)
          if (!firstSeen.has(name) && check()) {
            firstSeen.set(name, Date.now());
            mark(`outcome.${name}`, firstSeen.get(name));
          }
        return now;
      };
      /** Polls until the partner says `cue`, within the call's limits. */
      const heard = async (cue: string, limitMs = Infinity) => {
        for (;;) {
          const { activity } = await poll();
          if (cues.said(cue)) return;
          const now = Date.now();
          if (events.some((event) => event.type === "overseer.farewell.ended"))
            throw new Error(`She ended the call before the partner said "${cue}"`);
          if (activity === "Ready") throw new Error("The call dropped");
          if (now - startedAt > selected.maxSeconds * 1_000)
            throw new Error(`The call reached --max-s before the partner said "${cue}"`);
          if (now - startedAt > limitMs) throw new Error(`The partner never said "${cue}"`);
          if (now - lastWordAt > SILENCE_MS) throw new Error("Nobody spoke for three minutes");
          await Bun.sleep(250);
        }
      };

      try {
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
        await startPartner(
          current,
          { brief, voice: selected.partnerVoice, name: selected.partnerName },
          keys.openai,
        );
        mark("partner.joined");
        startedAt = lastWordAt = Date.now();

        phase = "computer-use.off.read";
        await heard(CUES.on, TURN_ON_MS);
        mark("computer-use.on", await pressComputerUse(current, true));
        phase = "computer-use.on";
        await heard(CUES.off);
        mark("computer-use.off", await pressComputerUse(current, false));
        phase = "goodbye";
        await heard(CUES.end);
        // Her goodbye, and time to show that nothing on the desktop outlives the button.
        await Bun.sleep(6_000);
      } catch (error) {
        failure ??= error;
        // Stop any desktop work first. This throws when the button is already off; a hang-up and
        // the app's exit follow either way.
        await pressComputerUse(current, false)
          .then((at) => mark("computer-use.off", at))
          .catch(() => undefined);
      }

      if (failure === undefined) phase = "hang-up";
      // The partner's final bill arrives as its session closes.
      await current.evaluate(
        `window.__partnerEvents?.readyState === "open" && window.__partnerEvents.send('{"type":"session.close"}')`,
      );
      await Bun.sleep(2_000);
      await poll();
      await current.evaluate(`window.__partner?.close()`);
      const hungUp = await current.evaluate<boolean>(HANG_UP);
      const farewell = events.findLast(({ type }) => type === "overseer.farewell.ended");
      mark("call.ended", hungUp ? undefined : farewell?.at);
      report.endedBy = hungUp ? "driver" : farewell ? "farewell" : "app";
      try {
        await until("the call to end", 20_000, async () => {
          await poll();
          return (await current.evaluate<boolean>(CALL_OVER)) ? true : undefined;
        });
      } finally {
        await current.evaluate(STOP_CAPTURE);
        await poll();
      }
      if (failure === undefined) phase = "collect";
    }
  } catch (error) {
    failure ??= error;
  }

  // Every step from here has its own limit, and the recording needs the app for a little longer.
  clearTimeout(wall);

  const collectionErrors: string[] = [];
  const collect = async (what: string, work: () => Promise<void> | void) => {
    try {
      await work();
    } catch {
      // What failed is enough; its message can quote what it was reading.
      collectionErrors.push(what);
    }
  };
  if (app) {
    let providerCopy: Buffer | undefined;
    if (markers.some(({ name }) => name === "call.connected") && app.exitCode === null)
      await collect("provider-recording", async () => {
        const path = await until("the call recording", 90_000, async () => {
          const name = (await readdir(recordings)).find((file) => file.endsWith(".wav"));
          if (!name) return undefined;
          // The daemon writes it in one go, so a size that holds still is a whole file.
          const { size } = await stat(join(recordings, name));
          await Bun.sleep(500);
          const settled = size > 44 && (await stat(join(recordings, name))).size === size;
          return settled ? join(recordings, name) : undefined;
        }).catch(() => undefined);
        if (path) providerCopy = await readFile(path);
      });
    await collect("recording", async () => {
      const heard = capture.finish();
      report.capture = heard.diagnostics;
      report.audioStartMs = heard.audioStartMs;
      report.clockUncertaintyMs = heard.clockUncertaintyMs;
      if (heard.problem) report.audioClockError = heard.problem;
      // The provider's copy has the voices but not when they were heard, so it has no start time.
      const stereo = heard.wav ?? providerCopy;
      if (heard.wav && providerCopy)
        await writeFile(join(selected.evidence, "recording-provider.wav"), providerCopy, {
          mode: 0o600,
        });
      if (!stereo) {
        report.recordingError = "No recording was captured, and none arrived within 90 seconds";
        return;
      }
      report.recordingSource = heard.wav ? "client" : "provider";
      const recording = join(selected.evidence, "recording.wav");
      await writeFile(recording, stereo, { mode: 0o600 });
      report.recordingStereo = recording;
      report.recordingAnalysis = analyzeRecording(stereo);
      const mono = join(home, "recording-mono.wav");
      const mixed = join(selected.evidence, "recording.m4a");
      await writeFile(mono, mixToMono(stereo));
      output(["/usr/bin/afconvert", "-f", "m4af", "-d", "aac", mono, mixed]);
      report.recording = mixed;
    });
    page?.close();
    await stopApp();
    // Ends once the daemon, which shares the app's output, has exited too.
    await Promise.race([logging, Bun.sleep(8_000)]);
    await collect("trace", async () => {
      const directory = (await readdir(temporary)).find((name) =>
        name.startsWith("overseer-desktop-eval-"),
      );
      const trace = join(temporary, directory!, "trace.jsonl");
      report.desktopTrace = existsSync(trace);
      if (report.desktopTrace)
        await copyFile(trace, join(selected.evidence, "desktop-trace.jsonl"));
    });
    let brainUsage: ReturnType<typeof ledgerEvidence>["brainUsage"] = null;
    await collect("ledger", () => {
      const { operators, events: taskEvents, ...used } = ledgerEvidence(database);
      report.operators = operators;
      report.events = taskEvents;
      brainUsage = used.brainUsage;
      const onFireworks = operators.every(
        ({ driver, provider, model }) =>
          driver === "brain" && provider === "fireworks" && model === FIREWORKS_BRAIN_MODEL,
      );
      if (failure === undefined && !(operators.length && onFireworks))
        failure = new Error("The operator did not run on the Fireworks Brain");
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
        kate: liveUsage(log),
        partner: partnerUsage.at(-1) ?? null,
        brain: brainUsage,
        // Billed, but nothing the app exposes reports it.
        notMetered: ["OpenAI Decisions requests"],
      };
    });
  }

  report.markers = markers;
  report.voiceStartMs = events[0]?.at ?? null;
  report.voiceEvents = utterances(events);
  const results = outcomes.map(({ name, optional, check }) => ({
    name,
    optional,
    firstSeenAt: firstSeen.get(name) ?? null,
    ok: check(),
  }));
  report.outcomes = results;
  const missed = results.filter(({ ok, optional }) => !ok && !optional);
  if (selected.live && failure === undefined && missed.length)
    failure = new Error(`Not done on disk: ${missed.map(({ name }) => name).join(", ")}`);
  report.phase = phase;
  report.droppedLogLines = droppedLogLines;
  if (collectionErrors.length) report.collectionErrors = collectionErrors;
  if (failure !== undefined)
    report.error = redact(
      failure instanceof Error ? failure.message : "The run failed",
      keys,
    ).slice(0, 500);
  report.ok = failure === undefined && collectionErrors.length === 0;
  report.finishedAt = new Date().toISOString();
  const text = redact(JSON.stringify(report, null, 2), keys);
  await writeFile(join(selected.evidence, "report.json"), `${text}\n`, { mode: 0o600 });
  await rm(home, { recursive: true, force: true });

  console.log(
    `${report.ok ? "PASSED" : "FAILED"} (${phase})${report.error ? `: ${report.error}` : ""}`,
  );
  console.log(`Evidence: ${selected.evidence}`);
  process.exit(report.ok ? 0 : 1);
}

if (import.meta.main)
  await main().catch((error: unknown) => {
    console.error(`Could not run: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exit(1);
  });
