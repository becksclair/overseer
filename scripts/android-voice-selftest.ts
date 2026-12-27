// Drive a dedicated emulator through the T3 Device panel with an isolated control daemon.
import type { Database } from "bun:sqlite";
import { randomInt } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { WatchRuleStore } from "../apps/control/src/watch-rule-store.ts";
import {
  ANDROID_DEBUG_APPLICATION_ID,
  runAcceptanceCleanup,
  seedAndroidAcceptanceEnrollment,
} from "./android-acceptance-enrollment.ts";
import { startDisposableAndroidAcceptanceDaemon } from "./android-disposable-acceptance-daemon.ts";
import { transcribeVoiceFixture } from "./voice-fixture-service.ts";
import { blankSignIns, labDatabase } from "./lab-wall.ts";
import { NO_PURPOSE, projectOpenAiKey } from "./project-env.ts";
import { loadSelftestBrainEnv } from "./voice-selftest.ts";

const root = resolve(import.meta.dir, "..");

const codeWords =
  "apple basket beach birch blanket bottle bubble cactus candle carrot cedar cherry circle comet coral cotton dolphin eagle feather fern garden ginger grape harbor hazel jacket jungle kettle lantern lemon lilac linen maple marble meadow melon mirror muffin olive orange otter panda paper peach pebble pepper piano pillow planet plum pocket pond poppy rabbit raven river robin rocket salad scarf silver spider spoon tiger tulip walnut willow zebra".split(
    " ",
  );

export function createSpokenChallenge(database: Database) {
  const choices = [...codeWords];
  const words = Array.from({ length: 4 }, () => choices.splice(randomInt(choices.length), 1)[0]!);
  const code = words.join(" ");
  new WatchRuleStore(database).addRule({
    id: crypto.randomUUID(),
    name: code,
    source: "any",
    action: "silent",
    active: false,
    createdAt: new Date().toISOString(),
  });
  const prompt =
    "List my watch rules and read the four words of the disabled rule's name verbatim.";
  return { code, prompt };
}

function containsCode(text: string, expected: string) {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return ` ${words.join(" ")} `.includes(` ${expected} `);
}

export function spokenAnswerVerdict(expected: string, operator: string, speaker: string) {
  const operatorMatched = containsCode(operator, expected);
  const speakerMatched = containsCode(speaker, expected);
  return { expected, operatorMatched, speakerMatched, passed: operatorMatched && speakerMatched };
}

async function checked(argv: string[]) {
  const child = Bun.spawn(argv, { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (status !== 0) throw new Error(`${argv[0]} ${argv[1]} failed: ${stderr || stdout}`);
  return stdout;
}

export async function extractGuestSpeaker(recording: string, speaker: string) {
  // The audio driver records injected caller PCM on the left and the emulator speaker on the right.
  await checked([
    "ffmpeg",
    "-nostdin",
    "-loglevel",
    "error",
    "-i",
    recording,
    "-af",
    "pan=mono|c0=c1,loudnorm",
    "-ar",
    "16000",
    speaker,
  ]);
}

async function verifySpokenAnswer(
  evidence: string,
  expected: string,
  completed: string,
  key: string,
) {
  const audio = join(evidence, "audio");
  const speaker = join(audio, "speaker.wav");
  await extractGuestSpeaker(join(audio, "recording.wav"), speaker);
  const transcript = await transcribeVoiceFixture(
    { openai_base_url: "https://api.openai.com/v1", token: key },
    speaker,
  );
  await writeFile(join(audio, "speaker-transcript.txt"), transcript + "\n", { mode: 0o600 });
  const verdict = spokenAnswerVerdict(expected, completed, transcript);
  await writeFile(join(evidence, "spoken-answer.json"), JSON.stringify(verdict, null, 2), {
    mode: 0o600,
  });
  await blankSignIns(evidence);
  if (!verdict.passed)
    throw new Error(
      `Incorrect code in ${!verdict.operatorMatched ? "Brain task completion" : "emulator speaker audio"}; see ${evidence}`,
    );
  console.log("Brain read the fresh code and the Android speaker repeated it in order.");
}

async function saveEvidence(
  run: Awaited<ReturnType<typeof startDisposableAndroidAcceptanceDaemon>>,
  evidence: string,
  expectedTurns: number | undefined,
  expectTask: boolean,
) {
  using db = labDatabase(run.database);
  const events = db
    .query<
      { sessionId: string; sequence: number; type: string; source: string; payload: string },
      []
    >(
      "SELECT session_id AS sessionId, sequence, event_type AS type, json_extract(envelope_json, '$.source') AS source, json_extract(envelope_json, '$.payload') AS payload FROM session_events ORDER BY created_at, sequence",
    )
    .all()
    .map(({ sessionId, sequence, type, source, payload }) => ({
      sessionId,
      sequence,
      type,
      source,
      payload: JSON.parse(payload),
    }));
  const bindings = db
    .query<{ sessionId: string; projectId: string; threadId: string; agent: string }, []>(
      "SELECT voice_session_id AS sessionId, directory AS projectId, opencode_session_id AS threadId, agent FROM operator_thread_bindings",
    )
    .all();
  await writeFile(join(evidence, "ledger.json"), JSON.stringify({ events, bindings }, null, 2), {
    mode: 0o600,
  });
  await writeFile(join(evidence, "daemon.log"), run.diagnostics(), { mode: 0o600 });
  if (expectedTurns !== undefined) {
    const heard = events.filter(
      (e) => e.source === "openai" && e.type === "UserTurnFinal" && e.payload?.text,
    );
    const lastHeard = heard.at(-1);
    const finished = events.findLast(
      (e) =>
        e.type === "TaskCompleted" &&
        e.source === "operator" &&
        e.sessionId === lastHeard?.sessionId,
    );
    const lastReply = events.findLast(
      (e) =>
        e.source === "openai" &&
        e.type === "AssistantTurnFinal" &&
        e.sessionId === lastHeard?.sessionId &&
        e.payload?.text,
    );
    if (
      heard.length < expectedTurns ||
      !lastHeard ||
      !lastReply ||
      lastReply.sequence <= lastHeard.sequence
    )
      throw new Error("Missing caller transcript or spoken response in the session ledger");
    if (
      expectTask &&
      (!finished ||
        !bindings.some((b) => b.agent === "brain" && b.sessionId === finished.sessionId))
    )
      throw new Error(
        "The default read-only demo needs a Brain task completion in the same session as the spoken result",
      );
    return String(finished?.payload?.summary ?? "");
  }
  return "";
}

async function main() {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      device: { type: "string" },
      driver: { type: "string" },
      hold: { type: "boolean" },
      say: { type: "string", multiple: true },
    },
  });
  const expectTask = !values.say?.length && !values.hold;
  // Read now: found missing only at the end, a paid call would be lost.
  const speakerKey = expectTask ? projectOpenAiKey() : undefined;
  if (expectTask && !speakerKey)
    throw new Error(
      `OPENAI_API_KEY is required for the independent speaker transcription. ${NO_PURPOSE}`,
    );
  let challenge: ReturnType<typeof createSpokenChallenge> | undefined;
  let completed = "";
  const lines = values.say ?? [];
  const device = values.device ?? process.env.ANDROID_SERIAL;
  const driver = values.driver ?? process.env.OVERSEER_ANDROID_DRIVER;
  if (!device || !/^emulator-\d+$/.test(device) || !driver)
    throw new Error(
      "Pass --device emulator-<port> and --driver <agent-device command from T3 device_open>.",
    );
  const adb = async (...args: string[]) => {
    const result = await checked(["adb", "-s", device, ...args]);
    return { text: () => result };
  };
  const avd = (await adb("emu", "avd", "name")).text().split(/\r?\n/)[0];
  if (avd !== "Overseer_Voice_QA")
    throw new Error(
      "Use the dedicated Overseer_Voice_QA AVD. Its debug app data is reset for each demo.",
    );
  const evidence = join(
    root,
    ".overseer/android-voice-selftest",
    new Date().toISOString().replaceAll(":", "-"),
  );
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  console.log(`Evidence: ${evidence}`);
  const run = await startDisposableAndroidAcceptanceDaemon(root, {
    emulatorLoopback: true,
    displayName: "Overseer emulator demo",
    brain: await loadSelftestBrainEnv({ optional: true, walled: true }),
  });
  const route = `tcp:${run.daemonPort}`;
  let enrolled: (() => Promise<void>) | undefined;
  let forwarded = false;
  let callStarted = false;
  let audioPassed = false;
  let audio: ReturnType<typeof Bun.spawn> | undefined;
  const ui = (...args: string[]) => checked([driver, ...args]);
  const stop = new AbortController();
  const abort = () => stop.abort(new Error("Android demo interrupted"));
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  try {
    await adb("reverse", "--no-rebind", route, route);
    forwarded = true;
    enrolled = await seedAndroidAcceptanceEnrollment({
      adb,
      device,
      repositoryRoot: root,
      payload: run.enrollmentPayload,
      emulatorLoopback: true,
    });
    if (Number((await adb("shell", "getprop", "ro.build.version.sdk")).text().trim()) >= 33)
      await adb(
        "shell",
        "pm",
        "grant",
        ANDROID_DEBUG_APPLICATION_ID,
        "android.permission.POST_NOTIFICATIONS",
      );
    await ui("open", ANDROID_DEBUG_APPLICATION_ID, "--relaunch");
    await ui("wait", "text", "Start voice", "20000");
    console.log("Enrolled; ready for voice.");
    if (values.hold) {
      console.log("Drive the call in the Device panel. Press Enter after hanging up.");
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      try {
        await terminal.question("", { signal: stop.signal });
      } finally {
        terminal.close();
      }
    } else {
      stop.signal.throwIfAborted();
      if (expectTask) {
        using db = labDatabase(run.database, { readonly: false });
        challenge = createSpokenChallenge(db);
        lines.push(challenge.prompt);
      }
      audio = Bun.spawn(
        [
          "uv",
          "run",
          "--script",
          "scripts/android-voice-audio.py",
          "--ledger",
          run.database,
          "--device",
          device,
          "--output",
          join(evidence, "audio"),
          ...(expectTask ? ["--wait-for-result", "--linger-s", "2"] : []),
          ...lines.flatMap((line) => ["--say", line]),
        ],
        {
          cwd: root,
          signal: stop.signal,
          stdout: "inherit",
          stderr: "inherit",
        },
      );
      const readyDeadline = Date.now() + 30_000;
      while (!(await Bun.file(join(evidence, "audio", "audio-ready")).exists())) {
        if (audio.exitCode !== null || Date.now() > readyDeadline)
          throw new Error("Emulator audio capture failed to start");
        await Bun.sleep(100);
      }
      await ui("find", "Start voice", "click");
      await ui("alert", "wait", "15000");
      // During the permission sheet's slide-in the initial bounds can point at Deny.
      await ui("wait", "stable", "800", "5000");
      await ui("find", "While using the app", "click");
      await ui("wait", "text", "End voice", "30000");
      callStarted = true;
      if (challenge) {
        const expected = challenge.code;
        using db = labDatabase(run.database);
        // The operator can stream the answer before its completion is committed.
        const replies = db.query<{ text: string }, []>(`
          SELECT json_extract(reply.envelope_json, '$.payload.text') AS text
          FROM session_events reply
          WHERE reply.event_type = 'AssistantTurnFinal'
            AND json_extract(reply.envelope_json, '$.source') = 'openai'
            AND EXISTS (SELECT 1 FROM session_events accepted WHERE accepted.session_id = reply.session_id
              AND accepted.event_type = 'TaskAccepted' AND accepted.sequence < reply.sequence)
            AND EXISTS (SELECT 1 FROM session_events done WHERE done.session_id = reply.session_id
              AND done.event_type = 'TaskCompleted')`);
        while (
          audio.exitCode === null &&
          !replies.all().some(({ text }) => containsCode(text, expected))
        ) {
          stop.signal.throwIfAborted();
          await Bun.sleep(250);
        }
        await Bun.write(join(evidence, "audio", "result-ready"), "");
      }
      if ((await audio.exited) !== 0) throw new Error("Emulator audio test failed");
      audioPassed = true;
    }
  } finally {
    await runAcceptanceCleanup(
      async () => {
        if (audio && audio.exitCode === null) {
          audio.kill();
          await audio.exited;
        }
      },
      async () => {
        if (callStarted) {
          await ui("find", "End voice", "click");
          await ui("wait", "text", "Start voice", "15000");
        }
      },
      async () => {
        completed = await saveEvidence(
          run,
          evidence,
          audioPassed ? lines.length : undefined,
          expectTask,
        );
      },
      enrolled,
      async () => {
        if (forwarded) await adb("reverse", "--remove", route);
      },
      run.cleanup,
      // The evidence folder has copies of what the daemon kept, taken while it ran.
      () => blankSignIns(evidence),
      async () => {
        process.off("SIGINT", abort);
        process.off("SIGTERM", abort);
      },
    );
  }
  if (challenge) await verifySpokenAnswer(evidence, challenge.code, completed, speakerKey!);
}

if (import.meta.main) await main();
