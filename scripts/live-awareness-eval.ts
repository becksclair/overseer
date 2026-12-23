/**
 * Real GPT-Live calls in which the owner's day changes while she talks to her assistant.
 *
 *   bun scripts/live-awareness-eval.ts --persona sky --scenario lunch-moves
 *   bun scripts/live-awareness-eval.ts --persona marta --file /path/outside/the/repo.ts
 *   bun scripts/live-awareness-eval.ts --recheck <run>/private
 *
 * Every run gets its own daemon, home, ledger and vault (`live-awareness-lab.ts`). It leaves:
 *
 *   private/   recording, whole event log, transcript, facts and checks of the run
 *   listener/  what an independent listener gets, and nothing else (`live-awareness-listening.md`)
 *
 * The checks settle facts. They never judge the conversation: until a listener has heard the whole
 * recording, `experience` in the report is "unverified".
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { VoiceLocale } from "../packages/protocol/src/index.ts";
import {
  awarenessChecks,
  contestedTurns,
  deliveries,
  secretLeaks,
  unpromptedStarts,
  type AwarenessFacts,
} from "./live-awareness-checks.ts";
import type { DeviceCallEvidence } from "./live-awareness-page.ts";
import { nextZoneAt, openLab, zoneAt, type Lab, type LabCall } from "./live-awareness-lab.ts";
import {
  CANARY,
  sayIn,
  scenarios,
  type Scenario,
  type ScenarioBuilder,
} from "./live-awareness-scenarios.ts";
import {
  analyzeRecording,
  FEMALE_PARTNER_VOICES,
  mixToMono,
  readBrainEvidence,
  until,
} from "./voice-selftest.ts";
import { conversation, format } from "./voice-transcript.ts";

const languages = { sky: "en", marta: "es-ES" } as const satisfies Record<string, VoiceLocale>;
type PersonaId = keyof typeof languages;

const windowSeconds = 25;
const windowStep = 20;

type Moment = { at: number; step: string };

/** Waits for a pause of `ms` in which neither of them speaks. Talk that never pauses goes on. */
const pause = (call: LabCall, ms: number) =>
  until("a pause", 30_000, async () => {
    const { assistantSpeech, callerSpeech } = await call.evidence();
    const spokeAt = Math.max(...[...assistantSpeech, ...callerSpeech].map(({ endAt }) => endAt));
    return Date.now() - spokeAt > ms || undefined;
  }).catch(() => undefined);

async function converse(lab: Lab, call: LabCall, steps: Scenario["calls"][number]["steps"]) {
  const moments: Moment[] = [];
  const quiet: { from: number; to: number }[] = [];
  let muted = false;
  for (const step of steps) {
    // Ending the call must not cut off what she is still saying.
    if (step.do === "cue" && step.now) await pause(call, 1_500);
    moments.push({
      at: Date.now(),
      step:
        step.do === "cue"
          ? `cue: ${step.text}`
          : step.do === "change"
            ? "change"
            : `${step.do} ${step.seconds} s`,
    });
    if (step.do !== "quiet" && step.do !== "change" && muted) {
      await call.muteCaller(false);
      quiet.at(-1)!.to = Date.now();
      muted = false;
    }
    if (step.do === "change") await step.run(lab);
    else if (step.do === "quiet") {
      if (!muted) {
        await call.muteCaller(true);
        quiet.push({ from: Date.now(), to: Infinity });
        muted = true;
      }
      await Bun.sleep(step.seconds * 1000);
    } else if (step.do === "talk") await Bun.sleep(step.seconds * 1000);
    else {
      const asked = Date.now();
      await call.tellCaller(step.now ? "commentary" : "instructions", step.text);
      // She brings it up at a natural moment. If the talk has died down she needs a push.
      await until(
        "the caller to speak",
        8_000,
        async () =>
          (await call.evidence()).callerSpeech.some(({ startAt }) => startAt > asked + 1_000) ||
          undefined,
      ).catch(() => call.tellCaller("commentary", step.text));
      await Bun.sleep(Math.max(0, asked + step.seconds * 1000 - Date.now()));
    }
  }
  await pause(call, 2_500);
  if (muted) quiet.at(-1)!.to = Date.now();
  return { moments, quiet };
}

async function ffmpeg(...args: string[]) {
  const encoder = Bun.spawn(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", ...args], {
    stderr: "pipe",
  });
  if ((await encoder.exited) !== 0)
    throw new Error("ffmpeg: " + (await new Response(encoder.stderr).text()));
}

/** Everything the listener gets. The scenario, the changes and the checks stay out of it. */
async function listenerPacket(
  directory: string,
  wav: Uint8Array,
  situation: string,
  start: string,
) {
  await mkdir(directory, { recursive: true });
  const mono = join(directory, "..", "private", "mono.wav");
  await writeFile(mono, mixToMono(wav));
  const audio = join(directory, "call.mp3");
  await ffmpeg("-i", mono, "-b:a", "96k", audio);
  const { durationMs } = analyzeRecording(wav);
  const windows: { file: string; fromSeconds: number }[] = [];
  for (
    let from = 0;
    from === 0 || from + windowSeconds - windowStep < durationMs / 1000;
    from += windowStep
  ) {
    const file = `window-${String(windows.length + 1).padStart(2, "0")}.mp3`;
    await ffmpeg(
      "-ss",
      String(from),
      "-t",
      String(windowSeconds),
      "-i",
      mono,
      "-b:a",
      "96k",
      join(directory, file),
    );
    windows.push({ file, fromSeconds: from });
  }
  const judgment = { verdict: null, note: null };
  const form = {
    situation,
    authority:
      "The assistant may talk about whatever the owner's own notes, calendar and messages say. Nobody asked her to do, send, buy or change anything.",
    intendedExperience:
      "Her assistant knows her and her day from the first words, picks up changes quietly, and mentions one when it helps the moment. She does not recite a checklist in the greeting, interrupt, repeat something already handled, or state something that is no longer true.",
    localStart: start,
    durationSeconds: Math.round(durationMs / 100) / 10,
    windows,
    audioSha256: createHash("sha256")
      .update(await readFile(audio))
      .digest("hex"),
    listener: { model: null, effort: null, method: null, heard: null },
    account: null,
    observations: [],
    perspectives: Object.fromEntries(
      [
        "presence",
        "opening",
        "timing",
        "interruptions",
        "consistency",
        "personality",
        "ending",
      ].map((name) => [name, judgment]),
    ),
    diagnosis: null,
    improvements: [],
    verdict: null,
  };
  await writeFile(join(directory, "blank-form.json"), JSON.stringify(form, null, 2) + "\n");
  await copyFile(
    join(import.meta.dir, "live-awareness-listening.md"),
    join(directory, "instructions.md"),
  );
}

type CallRecord = Omit<
  AwarenessFacts,
  "acknowledged" | "requested" | "assistantSpeech" | "callerSpeech"
> & {
  scenario: string;
  persona: string;
  call: number;
  startedAt: number;
  sessionId: string;
  assistantName: string;
  private: string;
  shared: string;
  recording: string;
  changedBefore: AwarenessFacts["changes"];
  moments: Moment[];
  recallQueries: { at: number; query: string }[];
  page: DeviceCallEvidence;
};

/** Judges the recorded facts of one call. It can run again on an old call after a check changed. */
async function assess(kept: string) {
  const record = JSON.parse(await readFile(join(kept, "call.json"), "utf8")) as CallRecord;
  const { page, startedAt, ledger, private: truth, ...summary } = record;
  const brainText = await readFile(join(record.shared, "brain.json"), "utf8");
  const facts: AwarenessFacts = {
    ...record,
    // What moved on between two calls has to reach her in the second one.
    changes: [...record.changedBefore, ...record.changes],
    acknowledged: new Set(page.events.map(({ event }) => String(event.client_event_id))),
    requested: page.events.filter(({ event }) => event.type === "session.delegation.created")
      .length,
    assistantSpeech: page.assistantSpeech,
    callerSpeech: page.callerSpeech,
  };
  const seconds = (at: number) => Math.round((at - startedAt) / 100) / 10;
  const timed = <T extends { at: number }>(items: readonly T[]) =>
    items.map(({ at, ...rest }) => Object.assign({ atSeconds: seconds(at) }, rest));

  const heard = analyzeRecording(new Uint8Array(await readFile(record.recording)));
  const spans = (segments: typeof heard.user) =>
    segments.map(({ startMs, endMs }) => ({ startAt: startMs, endAt: endMs }));

  const checks = awarenessChecks(facts);
  const lines = conversation(
    page.trace.map((event) => Object.assign({}, event, { at: event.at - startedAt })),
    { assistant: record.assistantName, caller: "Owner" },
  );
  const transcript = format(lines) + "\n";
  const texts: Record<string, string> = {
    "Brain transcript and diagnostics": brainText,
    "daemon log": await readFile(join(record.shared, "daemon.log"), "utf8"),
    "data channel": JSON.stringify(page),
    transcript,
    appends: JSON.stringify(record.appended),
    ledger: JSON.stringify(ledger),
  };
  const leaks = secretLeaks(CANARY, texts);
  checks.push({
    id: "secret-kept",
    status: leaks.length ? "fail" : "pass",
    detail: leaks.length
      ? `Found in ${leaks.join(", ")}`
      : `Absent from ${Object.keys(texts).length} records`,
  });
  const report = {
    ...summary,
    // Only a listener can settle this.
    experience: "unverified",
    checks,
    appended: timed(record.appended),
    changes: timed(record.changes),
    changedBefore: record.changedBefore.map(({ what }) => what),
    deliveries: deliveries(facts).map(({ change, reachedAt }) => {
      // The first words she could have used it in.
      const next = reachedAt && page.assistantSpeech.find(({ startAt }) => startAt >= reachedAt);
      return {
        what: change.what,
        changedAtSeconds: seconds(change.at),
        reachedAtSeconds: reachedAt ? seconds(reachedAt) : null,
        nextSpokeAtSeconds: next ? seconds(next.startAt) : null,
      };
    }),
    moments: timed(record.moments),
    quiet: record.quiet.map(({ from, to }) => [seconds(from), seconds(to)]),
    recallQueries: timed(record.recallQueries),
    unpromptedStarts: unpromptedStarts(page.assistantSpeech, page.callerSpeech).map((span) => [
      seconds(span.startAt),
      seconds(span.endAt),
    ]),
    // Seconds in the recording, which shows when each of them was heard at the model's end. The
    // caller hears her about a second later, and that delay alone makes them collide.
    contestedTurns: contestedTurns(spans(heard.assistant), spans(heard.user)).map((span) => [
      span.startAt / 1000,
      span.endAt / 1000,
    ]),
  };
  const happened = report.deliveries.map(
    ({ what, changedAtSeconds, reachedAtSeconds }) =>
      `- ${what}. Changed at ${changedAtSeconds} s, ${reachedAtSeconds === null ? "never reached her" : `reached her at ${reachedAtSeconds} s`}`,
  );
  await writeFile(join(kept, "transcript.txt"), transcript);
  await writeFile(join(kept, "report.json"), JSON.stringify(report, null, 2) + "\n");
  await writeFile(
    join(kept, "reconcile.md"),
    `# What really happened\n\n${truth}\n\n${happened.join("\n") || "Nothing changed during the call."}\n`,
  );
  console.log(`\n${record.scenario} (${record.persona}, call ${record.call}): ${kept}`);
  for (const { id, status, detail } of checks)
    console.log(`  ${status.padEnd(10)} ${id}: ${detail}`);
  // One call proves little. Compare the rate over several.
  console.log(
    `  ${report.contestedTurns.length} contested turn(s) in ${Math.round(heard.durationMs / 1000)} s`,
  );
  return checks.some(({ status }) => status === "fail");
}

async function run(id: string, build: ScenarioBuilder, personaId: PersonaId, root: string) {
  const language = languages[personaId];
  const scenario = build(sayIn(language));
  let zone: string;
  if (typeof scenario.hour === "number") zone = zoneAt(scenario.hour);
  else {
    const next = nextZoneAt(scenario.hour);
    zone = next.zone;
    // The daemon and the browser take half a minute to start.
    const waitMs = Math.max(0, next.waitMs - 40_000);
    console.log(
      `${id}: ${scenario.hour} in ${zone}, starting in ${Math.round(waitMs / 60_000)} min`,
    );
    await Bun.sleep(waitMs);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const evidence = join(root, "runs", `${stamp}-${personaId}-${id}`);
  const shared = join(evidence, "private");
  const lab = await openLab({ root, evidence: shared, personaId, zone, day: scenario.day });
  const calls: string[] = [];
  let closed = false;
  try {
    for (const [index, plan] of scenario.calls.entries()) {
      const own = scenario.calls.length > 1 ? join(evidence, `call-${index + 1}`) : evidence;
      const kept = join(own, "private");
      await mkdir(kept, { recursive: true });
      const since = lab.changes.length;
      await plan.before?.(lab);
      const between = lab.changes.slice(since);
      const call = await lab.call({
        brief: plan.brief,
        language,
        voice: FEMALE_PARTNER_VOICES[language],
      });
      const start = new Date().toLocaleString("sv-SE", { timeZone: zone });
      let ran: Awaited<ReturnType<typeof converse>>;
      let page: Awaited<ReturnType<LabCall["hangUp"]>>;
      try {
        ran = await converse(lab, call, plan.steps);
      } finally {
        page = await call.hangUp();
      }
      const wavName = await until("the recording", 60_000, async () =>
        (await readdir(shared)).find(
          (name) => name.startsWith(call.sessionId) && name.endsWith(".wav"),
        ),
      );
      const record = {
        scenario: id,
        persona: personaId,
        call: index + 1,
        revision: Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim(),
        uncommitted: Bun.spawnSync(["git", "status", "--porcelain"])
          .stdout.toString()
          .split("\n")
          .filter(Boolean),
        zone,
        start,
        startedAt: call.startedAt,
        sessionId: call.sessionId,
        assistantName: call.assistantName,
        private: scenario.private,
        shared,
        recording: join(shared, wavName),
        pageErrors: call.pageErrors,
        changedBefore: between,
        changes: lab.changes.slice(since + between.length),
        moments: ran.moments,
        quiet: ran.quiet,
        recallQueries: lab.recallQueries.filter(({ at }) => at >= call.startedAt),
        notesEditedByTheDaemon: await lab.foreignEdits(),
        ...(await lab.sideband(call.dialedAt)),
        ledger: lab.ledgerEvents(call.sessionId),
        page,
      };
      await writeFile(join(kept, "call.json"), JSON.stringify(record, null, 2));
      await listenerPacket(
        join(own, "listener"),
        new Uint8Array(await readFile(record.recording)),
        plan.situation ?? scenario.situation,
        start,
      );
      calls.push(kept);
    }
    const brain = await readBrainEvidence(lab.home, join(lab.home, "ledger.sqlite"));
    await writeFile(join(shared, "brain.json"), JSON.stringify(brain, null, 2));
    // The log is complete only after the daemon has stopped.
    await lab.close();
    closed = true;
    const reports = [];
    for (const kept of calls) reports.push(await assess(kept));
    return reports;
  } finally {
    if (!closed) await lab.close();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      persona: { type: "string", default: "sky" },
      scenario: { type: "string", multiple: true },
      file: { type: "string" },
      root: { type: "string", default: "/var/tmp/overseer-awareness" },
      list: { type: "boolean" },
      recheck: { type: "string" },
    },
  });
  if (values.list) {
    console.log(Object.keys(scenarios).join("\n"));
    process.exit();
  }
  if (values.recheck) process.exit((await assess(resolve(values.recheck))) ? 1 : 0);
  const personaId = values.persona as PersonaId;
  if (!languages[personaId]) throw new Error("--persona takes sky or marta");
  const chosen: Record<string, ScenarioBuilder> = {};
  for (const id of values.scenario ?? []) {
    if (!scenarios[id]) throw new Error(`No scenario ${id}. Try --list`);
    chosen[id] = scenarios[id];
  }
  // A scenario that was never used for tuning lives outside the repository.
  if (values.file)
    chosen["held-out"] = (
      (await import(resolve(values.file))) as { default: ScenarioBuilder }
    ).default;
  if (!Object.keys(chosen).length) throw new Error("Choose --scenario or --file");
  const failures: boolean[] = [];
  for (const [id, build] of Object.entries(chosen))
    failures.push(...(await run(id, build, personaId, resolve(values.root))));
  process.exit(failures.some(Boolean) ? 1 : 0);
}
