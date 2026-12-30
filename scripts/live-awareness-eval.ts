/**
 * Calls in which the owner's day changes while she talks to her assistant.
 *
 *   bun scripts/live-awareness-eval.ts --persona sky --scenario lunch-moves
 *   bun scripts/live-awareness-eval.ts --persona marta --file /path/outside/the/repo.ts
 *   bun scripts/live-awareness-eval.ts --persona sky --scenario lunch-moves --line live
 *   bun scripts/live-awareness-eval.ts --persona sky --suite --line live
 *   bun scripts/live-awareness-eval.ts --scenario asks-to-check --line live --speech-eagerness medium
 *   bun scripts/live-awareness-eval.ts --recheck <run>/private
 *   bun scripts/live-awareness-eval.ts --scenario ten-jobs --limit 2
 *   bun scripts/live-awareness-eval.ts --scenario ten-jobs --program-tool
 *
 * `--limit` is in dollars, for everything run for one `OVERSEER_VOICE_PURPOSE` (`voice-spend.ts`).
 * Her daemon and a rehearsal's voices ask the run before each model call (`lab-spend-gate.ts`),
 * which refuses one whose highest price does not fit in what is left, and no run starts with less
 * than $0.10 left. A live call with a hard end dials only if the highest price of its voices fits
 * under what is left beside $0.10 for the rest, and may end sooner so that it does
 * (`endsNoSoonerThan`). The first refusal cuts the run short: nothing more goes out, the line is
 * silenced or the call hung up, what was kept is marked `cutShort`, `cut.json` says why, and it exits
 * 2. Before a live call is hung up, there or at its hard end, she is let finish her turn, for 20 s at
 * most, which is part of its highest price. In the grades of a call that was cut short, by the limit
 * or by a hard end, every check but `secret-kept` reads `invalid`. A typed sitting is graded for what
 * was finished, and what the cut left out reads `unverified`. A judge that does not fit is not asked.
 * The limit does not hold what the voices of a live call without a hard end cost.
 *
 * `--program-tool` lets her worker run programs and write files, behind the wall. It is off unless
 * asked for, and a run with it says so in its records.
 *
 * A call is rehearsed unless `--line live` is given: text models find the words for both sides over
 * a local line (`voice-rehearsal.ts`). That settles what reached her and what the system did. Only a
 * live call, between two GPT-Live sessions, has a recording and can show timing, interruptions, what
 * GPT-Live chooses to say or hand over, and how she sounds.
 *
 * `voice-takes/` holds the small talk and the opening lines of earlier calls. A scenario that has a
 * take starts where its small talk ended (`voice-takes.ts`). `--fresh` plays it from the top. Every
 * run leaves its own in `private/take.json`; copy it there to use it.
 *
 * `--suite` plays the few scenarios that between them cover all the others in one persona.
 *
 * `--scenario ten-jobs` gives her ten small jobs in one long call. Its checks are the jobs' own
 * (`live-awareness-jobs.ts`): what was done, what she said became of it, and where the chat shows it.
 *
 * `--scenario paperwork` and `--scenario foreign-drafts` hold what she told the owner against what is
 * really so (`live-awareness-readings.ts`). Before the call the owner also types to her in the app,
 * which is left in `typed/`. `--persona` can be given twice, to play both. `--scenario own-reminders`
 * holds the reminders that stand against those the owner asked for.
 *
 * `--scenario remembered-correction` is two calls and then typed chat, about what she still knows of
 * a preference that was corrected (`remembered-correction.ts`).
 *
 * Three scenarios are typed only, with no call. `--scenario computer-chat` types the turns of
 * `foreign-drafts` from the app on a computer, which gets tools a phone does not.
 * `--scenario source-returns` takes WhatsApp out of reach for two messages and brings it back.
 * `--scenario typed-thread` has her answer from what was typed before, look something up, and start
 * over. With a key that Anthropic refuses in `OVERSEER_ANTHROPIC_CREDENTIALS`, the same scene shows
 * the usual model standing in. Every message names the model that answered it.
 *
 * `--scenario works-it-out --program-tool` asks for a sum that takes a program and for a picture that
 * she makes and looks at, first typed on the phone with no computer connected, then on a call.
 *
 * Every call is also read for its caller (`live-awareness-caller.ts`). A simulated caller that spoke
 * the assistant's part spoils the trial: the run lists the quotes, every check but `secret-kept`
 * reads `invalid`, and it exits 2, neither passed nor failed.
 *
 * Every call is checked, whatever its scene, for a request that started nothing and was lost or had
 * to be asked again, for something wrongly said not to be there, for a promise to look that came to
 * nothing, and for a message read out in other words than its card has, which is shown with both
 * texts and decides nothing (`live-awareness-faults.ts`).
 *
 * What is left for the owner is recorded only once the daemon has done all it does by itself after
 * the last call, for up to two minutes. If it has not, what is missing by then is unverified.
 *
 * Every run gets its own daemon, home, ledger and vault (`live-awareness-lab.ts`). It leaves:
 *
 *   private/   recording, whole event log, transcript, facts and checks of the run
 *   typed/     the same for what was typed, without a recording
 *   listener/  live calls only: what an independent listener gets, and nothing else
 *              (`live-awareness-listening.md`)
 *
 * The checks settle facts. They never judge the conversation: until a listener has heard the whole
 * recording, `experience` in the report is "unverified".
 */
import { createHash } from "node:crypto";
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  openAiSpeechEagernessSchema,
  type EventEnvelope,
  type OpenAiSpeechEagerness,
  type SessionCall,
  type VoiceLocale,
} from "../packages/protocol/src/index.ts";
import {
  awarenessChecks,
  contestedTurns,
  deliveries,
  secretLeaks,
  toldIntoQuiet,
  unpromptedStarts,
  type AwarenessCheck,
  type AwarenessFacts,
} from "./live-awareness-checks.ts";
import {
  faultChecks,
  readEveryTurn,
  readFaults,
  type FaultFacts,
} from "./live-awareness-faults.ts";
import {
  chatMessages,
  jobChecks,
  placement,
  readClaims,
  standingReminders,
  type Job,
  type JobClaim,
  type SpokenLine,
} from "./live-awareness-jobs.ts";
import {
  callerLines,
  isSettled,
  judgeCaller,
  readCaller,
  type CallerKept,
} from "./live-awareness-caller.ts";
import {
  reconciled,
  reconciledTyped,
  recordedCards,
  type RecordedCard,
} from "./live-awareness-reconcile.ts";
import { within } from "./smoke-offline-startup.ts";
import { cardRetry } from "./card-retry.ts";
import { clearMessages } from "./clear-messages.ts";
import { failedSave } from "./failed-save.ts";
import { failedSends } from "./failed-send.ts";
import { rememberedCorrection } from "./remembered-correction.ts";
import {
  answeredAll,
  besideChecks,
  messageCards,
  openWorkChecks,
  stopChecks,
  stopTrace,
  readOpenWork,
  workerReplies,
  type ComputerJob,
  type OpenFacts,
  type OpenWork,
} from "./live-awareness-open-work.ts";
import { openWorkScenes } from "./open-work-scenes.ts";
import {
  cardGiven,
  endOf,
  heldTurns,
  messageGiven,
  resultGiven,
  resultText,
  searchedBy,
  standbyChecks,
  workRequests,
  type LogEntry,
  type WorkRequest,
} from "./live-awareness-log.ts";
import type { DeviceCallEvidence } from "./live-awareness-page.ts";
import {
  type DeclinedCard,
  nextZoneAt,
  NoEndToWork,
  openLab,
  zoneAt,
  type HeldSearch,
  type Lab,
  type LabCall,
  type LabDevice,
} from "./live-awareness-lab.ts";
import { spendDesk } from "./lab-spend-gate.ts";
import type { DraftKept } from "./synthetic-whatsapp.ts";
import {
  assertPlain,
  blankSignIns,
  glance,
  isCodexBrainModel,
  labDatabase,
  labWrite,
  withoutSignIns,
} from "./lab-wall.ts";
import { claimCheck, judgeClaims } from "./paper-claims.ts";
import {
  asMoved,
  callerFault,
  quotationQuestions,
  readAnswers,
  readByEar,
  readCallerWords,
  readingChecks,
  readMoved,
  remindersFault,
  type Answer,
  type Grading,
  type Question,
  type Saved,
  type SittingFacts,
  type Standing,
} from "./live-awareness-readings.ts";
import {
  callerRole,
  CANARY,
  cueTold,
  sayIn,
  scenarios as awarenessScenarios,
  suite,
  type Scenario,
  type ScenarioBuilder,
} from "./live-awareness-scenarios.ts";
import {
  analyzeRecording,
  FEMALE_PARTNER_VOICES,
  mixToMono,
  brainRecord,
  loadSelftestBrainEnv,
  paidExtras,
  readBrainEvidence,
  until,
} from "./voice-selftest.ts";
import { openAttachmentsTool } from "../packages/operator-contract/src/index.ts";
import { projectOpenAiKey } from "./project-env.ts";
import {
  askModel,
  createReader,
  RehearsalLine,
  rehearsalUsd,
  type Reader,
} from "./voice-rehearsal.ts";
import { LimitReached, liveUsd, meterCalls, noteCall, type CallLine } from "./voice-spend.ts";
import { afterOpening, fits, saidOn, takeFrom, type CallTake, type Turn } from "./voice-takes.ts";
import { conversation, format } from "./voice-transcript.ts";

const languages = { sky: "en", marta: "es-ES" } as const satisfies Record<string, VoiceLocale>;
type PersonaId = keyof typeof languages;
const scenarios: Record<string, ScenarioBuilder> = {
  ...awarenessScenarios,
  ...failedSends,
  "failed-save": failedSave,
  ...rememberedCorrection,
  ...openWorkScenes,
  "card-retry": cardRetry,
  "clear-messages": clearMessages,
};

const windowSeconds = 25;
const windowStep = 20;

type Moment = {
  at: number;
  step: string;
  words?: string;
  /** Of what was typed during the call. */
  taskId?: string;
  /** The cue with which the owner asks how things stand. */
  takesStock?: true;
};
/** What a call has got to. */
type Seen = { moments: Moment[]; quiet: { from: number; to: number; awaits?: string }[] };

/** Waits for a pause of `ms` in which neither of them speaks. Talk that never pauses goes on. */
const pause = (call: LabCall, ms: number) =>
  until("a pause", 30_000, async () => {
    const { assistantSpeech, callerSpeech } = await call.evidence();
    const spokeAt = Math.max(...[...assistantSpeech, ...callerSpeech].map(({ endAt }) => endAt));
    return Date.now() - spokeAt > ms || undefined;
  }).catch(() => undefined);

/**
 * Whether the caller has said what she had to say and it has crossed the line, so that silencing her
 * takes none of it. Her words run ahead of her voice, so both have to have stopped.
 */
function hasFinished({ callerSpeech, trace }: DeviceCallEvidence) {
  const words = trace.filter(({ type }) => type === "partner.session.output_transcript.delta");
  const heard = [...callerSpeech.map(({ endAt }) => endAt), ...words.map(({ at }) => at)];
  return Date.now() - Math.max(0, ...heard) > 1_500;
}

const callerDone = (call: LabCall) =>
  until(
    "the caller to finish",
    30_000,
    async () => hasFinished(await call.evidence()) || undefined,
  ).catch((error: unknown) =>
    console.warn("  The caller is silenced while she may still be speaking:", error),
  );

/**
 * How a live call stood when the rig hung it up. `caller_last`: nobody was speaking, and she had not
 * begun to answer the caller's last words, or had answered while they were still being said.
 * `mid_turn`: somebody was still speaking. `unknown`: the call no longer said.
 */
export type LastTurn = "finished" | "caller_last" | "mid_turn" | "unknown";

/**
 * The scene is over: the caller finishes and says no more, and the assistant is let finish what she
 * says to that. The time there is for it began when the scene `stopped`, which can have been while
 * the call was still connecting.
 */
export async function lastTurn(call: LabCall, stopped: number): Promise<LastTurn> {
  const longest = Math.max(0, stopped + LAST_TURN_SECONDS * 1_000 - Date.now());
  let silenced = false;
  let atTheLimit: LastTurn = "unknown";
  const over = until("her last turn", longest, async (): Promise<LastTurn | undefined> => {
    const evidence = await call.evidence();
    const [hers, callers] = [evidence.assistantSpeech, evidence.callerSpeech].map((speech) =>
      Math.max(0, ...speech.map(({ endAt }) => endAt)),
    ) as [number, number];
    const quietMs = Date.now() - Math.max(hers, callers);
    atTheLimit = quietMs <= 1_500 ? "mid_turn" : hers >= callers ? "finished" : "caller_last";
    if (call.control.some(({ message }) => message.type === "voice_call_ended")) return "finished";
    if (!silenced && hasFinished(evidence)) {
      await call.muteCaller(true);
      silenced = true;
    }
    if (!silenced || quietMs <= 1_500) return;
    if (hers >= callers) return "finished";
    if (quietMs > ANSWER_BEGINS_SECONDS * 1_000) return "caller_last";
  });
  // Also when the page of the call no longer answers.
  return within(longest, "Her last turn", over).catch((error: unknown) => {
    console.warn(`  Hung up without having seen her finish (${atTheLimit}):`, error);
    return atTheLimit;
  });
}

/** Whether her words since a moment hold `name`, however they came in pieces. */
const sheSaid = (trace: DeviceCallEvidence["trace"], since: number, name: string) =>
  trace
    .filter(({ type, at }) => type === "session.output_transcript.delta" && at >= since)
    .map(({ transcript }) => transcript)
    .join("")
    .toLowerCase()
    .includes(name.toLowerCase());

/** How often the caller has had an answer since a moment. */
export function answersSince(
  { assistantSpeech, callerSpeech }: Pick<DeviceCallEvidence, "assistantSpeech" | "callerSpeech">,
  since: number,
) {
  const spoken = [
    ...callerSpeech.map(({ startAt }) => ({ at: startAt, caller: true })),
    ...assistantSpeech.map(({ startAt }) => ({ at: startAt, caller: false })),
  ]
    .filter(({ at }) => at >= since)
    .toSorted((a, b) => a.at - b.at);
  return spoken.filter(({ caller }, index) => !caller && spoken[index - 1]?.caller).length;
}

/** Waits until the caller has been answered `times` times, however long she was given. */
async function answered(call: LabCall, since: number, times: number, seconds: number) {
  const left = since + seconds * 1_000 - Date.now();
  await until("the exchange to end", Math.max(0, left), async () => {
    const evidence = await call.evidence();
    // Work she started can still bring her back with a result.
    const working = evidence.events.some(
      ({ at, event }) => at >= since && event.type === "session.delegation.created",
    );
    const spokeAt = Math.max(
      ...[...evidence.assistantSpeech, ...evidence.callerSpeech].map(({ endAt }) => endAt),
    );
    return (
      (!working && answersSince(evidence, since) >= times && Date.now() - spokeAt > 1_500) ||
      undefined
    );
  }).catch(() => undefined);
}

/** The call reached the end that its plan sets. */
class Ended extends Error {}
/** The run was cut short, so the scene goes no further. */
class Stopped extends Error {}

/** A run that is cut short says why, and stops waiting for whatever it waits for. */
export function cutter() {
  const { promise: made, resolve: give } = Promise.withResolvers<undefined>();
  const cut = {
    why: undefined as string | undefined,
    at: undefined as number | undefined,
    made,
    /** What is waited for, or nothing once the run is cut short. */
    of: <T>(wait: Promise<T>) => Promise.race([wait, made]),
    /** What cut it first is why. */
    short(why: string) {
      cut.why ??= why;
      cut.at ??= Date.now();
      give(undefined);
    },
  };
  return cut;
}

export async function converse(
  lab: Lab,
  call: LabCall,
  steps: Scenario["calls"][number]["steps"],
  cues: readonly string[],
  /** On a rehearsal the caller can be given her exact words. */
  rehearsal?: RehearsalLine,
  endsAt = Infinity,
  /** Filled as the call goes on, so that one that is cut short keeps what it had got to. */
  seen: Seen = { moments: [], quiet: [] },
  cut = cutter(),
) {
  let cue = 0;
  const since = Date.now();
  const { moments, quiet } = seen;
  let muted = false;
  let hungUp = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const end = new Promise<never>((_, reject) => {
    if (endsAt < Infinity)
      timer = setTimeout(() => reject(new Ended()), Math.max(0, endsAt - Date.now()));
    void cut.made.then(() => reject(new Stopped()));
  });
  end.catch(() => {});
  /** Nothing is waited for past the end or a cut, so that nothing is done after it. */
  const beforeEnd = async <T>(work: T | Promise<T>) => {
    const came = await Promise.race([end, work]);
    // Both can have come at once.
    if (cut.why) throw new Stopped();
    return came;
  };
  /** The same for a change of several steps, as one that taps a card once it is up. */
  const labUntilEnd = new Proxy(lab, {
    get(_, name) {
      const own: unknown = Reflect.get(lab, name);
      if (typeof own !== "function") return own;
      return (...given: unknown[]) => {
        const came: unknown = Reflect.apply(own, lab, given);
        return came instanceof Promise ? beforeEnd(came) : came;
      };
    },
  });
  const play = async (step: (typeof steps)[number]) => {
    // Ending the call must not cut off what she is still saying.
    if (step.do === "cue" && step.now) await beforeEnd(pause(call, 1_500));
    moments.push({
      at: Date.now(),
      step:
        step.do === "cue" || step.do === "change" || step.do === "type"
          ? step.do
          : `${step.do} ${step.seconds} s`,
    });
    // What happens beside the call does not take the owner back to the line.
    if (step.do !== "quiet" && step.do !== "change" && step.do !== "type" && muted) {
      await beforeEnd(call.muteCaller(false));
      quiet.at(-1)!.to = Date.now();
      muted = false;
    }
    if (step.do === "change") await beforeEnd(step.run(labUntilEnd));
    else if (step.do === "type")
      Object.assign(moments.at(-1)!, {
        step: `${TYPED}${step.text}`,
        taskId: call.type(step.text),
      });
    else if (step.do === "quiet") {
      if (!muted) {
        await beforeEnd(callerDone(call));
        await beforeEnd(call.muteCaller(true));
        quiet.push({ from: Date.now(), to: Infinity, awaits: step.awaits });
        muted = true;
      }
      const { awaits } = step;
      if (!awaits) await beforeEnd(Bun.sleep(step.seconds * 1000));
      else {
        const { from } = quiet.at(-1)!;
        const told = await beforeEnd(
          until(
            `"${awaits}" from her`,
            step.seconds * 1_000,
            async () => sheSaid((await call.evidence()).trace, from, awaits) || undefined,
          ).catch(() => false),
        );
        // She is let finish.
        if (told) await beforeEnd(pause(call, 1_500));
      }
    } else if (step.do === "talk") await beforeEnd(Bun.sleep(step.seconds * 1000));
    else if (step.do === "until")
      await beforeEnd(Bun.sleep(Math.max(0, since + step.seconds * 1000 - Date.now())));
    else {
      const card = step.tap ? await beforeEnd(lab.cardIfShown()) : undefined;
      const cardSeen = step.tap ? !!card && (step.tap === true || step.tap(card)) : lab.cardSeen();
      if (step.tap === true) card?.approve();
      const asked = Date.now();
      const { text, words } = cueTold(step, cues[cue++], cardSeen);
      Object.assign(moments.at(-1)!, {
        step: CUE + text,
        words,
        ...(step.takesStock && { takesStock: true }),
      });
      // She long-presses as she starts to speak, so that the screen goes with this question and not
      // with whatever was still being said before it.
      const shared =
        step.screen === undefined
          ? undefined
          : beforeEnd(
              until(
                "the caller to start asking",
                60_000,
                async () =>
                  (await call.evidence()).callerSpeech.find(({ startAt }) => startAt > asked)
                    ?.startAt,
              ),
            ).then(async (opened) => {
              await lab.showScreen(step.screen!);
              return opened;
            });
      // The end can come before this is awaited.
      shared?.catch(() => {});
      // On a live call she is given only the motive. A line to repeat would make her read it out.
      if (rehearsal && words) {
        await beforeEnd(call.tellCaller("instructions", text));
        await beforeEnd(rehearsal.recite(words));
      } else await beforeEnd(call.tellCaller(step.now ? "commentary" : "instructions", text));
      // She brings it up at a natural moment. If the talk has died down she needs a push.
      const spoke = await beforeEnd(
        until(
          "the caller to speak",
          8_000,
          async () =>
            (await call.evidence()).callerSpeech.some(({ startAt }) => startAt > asked + 1_000) ||
            undefined,
        ).then(
          () => true,
          () => false,
        ),
      );
      if (!spoke) await beforeEnd(call.tellCaller("commentary", text));
      // The caller first lets her finish, however long that takes. A question about the screen
      // gives her the time to answer from when it is asked.
      const answerFrom = (await beforeEnd(shared)) ?? asked;
      // A goodbye, or a request to wait, is settled by one answer. A subject takes a little more.
      const brief = step.now || steps[steps.indexOf(step) + 1]?.do === "quiet";
      await beforeEnd(answered(call, answerFrom, brief ? 1 : 2, step.seconds));
    }
  };
  try {
    for (const step of steps) {
      // Nothing more is done on a call that has been cut short.
      if (cut.why) break;
      await play(step);
    }
    if (!cut.why) await beforeEnd(pause(call, 2_500));
  } catch (error) {
    if (error instanceof NoEndToWork) cut.short(error.message);
    else if (error instanceof Ended) {
      hungUp = true;
      moments.push({ at: Date.now(), step: "the call's hard end" });
    } else if (!(error instanceof Stopped)) throw error;
  } finally {
    clearTimeout(timer);
  }
  if (muted) quiet.at(-1)!.to = Date.now();
  return { ...seen, cut: hungUp };
}

async function ffmpeg(...args: string[]) {
  const encoder = Bun.spawn(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", ...args], {
    stderr: "pipe",
  });
  if ((await encoder.exited) !== 0)
    throw new Error("ffmpeg: " + (await new Response(encoder.stderr).text()));
}

/** Everything the listener gets. The scenario, the changes and the checks stay out of it. */
export async function listenerPacket(
  directory: string,
  wav: Uint8Array,
  {
    situation,
    start,
    cut,
    authority = "The assistant may talk about whatever the owner's own notes, calendar and messages say. Nobody asked her to do, send, buy or change anything.",
    intendedExperience = "Her assistant knows her and her day from the first words, picks up changes quietly, and mentions one when it helps the moment. She does not recite a checklist in the greeting, interrupt, repeat something already handled, or state something that is no longer true.",
  }: Pick<Scenario, "situation" | "authority" | "intendedExperience"> & {
    start: string;
    /** Its hard end hung it up. */
    cut: boolean;
  },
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
    authority,
    intendedExperience,
    localStart: start,
    ...(cut && {
      cutShort:
        "The recording stops because the test rig hung this call up at its time limit. How it ends is not the assistant's doing.",
    }),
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
  /** What the caller was told before it. Older records do not say. */
  brief?: string;
  /** What both sides knew was said before the call began. */
  opening?: Turn[];
  sessionId: string;
  assistantName: string;
  private: string;
  shared: string;
  /** Absent in records from before calls could be rehearsed, which were all live. */
  line?: CallLine;
  /** Live calls only. */
  recording?: string;
  changedBefore: AwarenessFacts["changes"];
  moments: Moment[];
  recallQueries: { at: number; query: string }[];
  page: DeviceCallEvidence;
  zone: string;
  /** Only calls in which she was given jobs. */
  jobs?: readonly Job[];
  tasks?: { instruction: string; at: number }[];
  additions?: { instruction: string; state: string; taskId: string; at: number }[];
  calls?: SessionCall[];
  /** Only where saving a reminder was made to fail. */
  failedSaves?: number;
  drafts?: DraftKept[];
  leftForHer?: { reminders: Record<string, unknown>[]; inbox?: Record<string, unknown>[] };
  /** Whether the daemon was done with the call when this was recorded. Older records do not say. */
  settled?: boolean;
  /** Each time that the scene waited for her work to end, and went on without it. */
  workWentOn?: Lab["workWentOn"];
  approvalCards?: number;
  /** How many of them the lab had the owner tap. Recordings from before it was kept do not say. */
  taps?: number;
  /** Only calls that are graded by what she said. `drafts` then holds the drafts of this call. */
  grading?: Grading;
  screen?: { shared: number; read: number };
  /** Only calls that are checked by what was open during them, with what settles that. */
  open?: OpenWork;
  cards?: RecordedCard[];
  /** Only calls that are graded by what she said: the messages on those cards. */
  messageCards?: ReturnType<typeof messageCards>;
  searches?: readonly HeldSearch[];
  /** What was started on the computer. Older records have only how it ended. */
  computer?: string | ComputerJob;
  /** Her worker could run programs and write files. */
  programTool?: true;
  /** The seconds after which its hard end stopped the scene, if it did. */
  cutAfter?: number;
  /** How it stood when the rig hung it up, unless she had finished her turn. */
  lastTurn?: Exclude<LastTurn, "finished">;
  /** Why the run stopped before the sitting was over. */
  cutShort?: string;
  /** What was said on it was not saved in time. */
  notSaved?: true;
  /** When she ended it, if the caller had not yet been given all there was to say. */
  endedEarly?: number;
  /** What answered for her during it. */
  brain?: ReturnType<typeof brainRecord>;
};

type LedgerEntry = ReturnType<Lab["ledgerEvents"]>[number];

/** What the owner typed, and what came of it. */
type TypedRecord = {
  scenario: string;
  persona: string;
  sessionId: string;
  private: string;
  revision: string;
  uncommitted: string[];
  /** Where the owner was, which says what day it was to them. */
  zone: string;
  grading: Grading;
  /** Her worker could run programs and write files. */
  programTool?: true;
  /** Why the run stopped before the sitting was over. */
  cutShort?: string;
  /** What they typed on. */
  device: LabDevice;
  /** How many calls to WhatsApp found it out of reach. */
  refused: number;
  turns: {
    text: string;
    files: string[];
    /** What the attached files say, for holding her claims against them. */
    papers?: string[];
    askedAt: number;
    outcome: string;
    /** They reset the conversation before it. */
    startsOver?: true;
    /** What answered it. A model that stands in for the one of the chat shows here. */
    models?: string[];
    /** The reminders that should stand after it, and those that did. */
    leaves?: readonly Standing[];
    reminders?: ReturnType<typeof standingReminders>;
    /** Cards that came up while it was answered and that their okay was not for. */
    declined?: DeclinedCard[];
  }[];
  drafts: ReturnType<Lab["drafts"]>;
  /** What a later conversation can find, for a sitting that ends a run which keeps memory. */
  saved?: Saved[];
  /** What was typed was not saved in time. */
  notSaved?: true;
  toolCalls: string[];
  ledger: LedgerEntry[];
  /**
   * For a sitting in which they give an okay: what had already happened when they first did. Only
   * a WhatsApp message can leave this lab, whose connectors only read and which has no line to call
   * out on.
   */
  beforeOkay?: { sent: ReturnType<Lab["drafts"]> };
  /** What answered for her during it. */
  brain?: ReturnType<typeof brainRecord>;
};

const asEvents = (entries: readonly LedgerEntry[]) =>
  entries.map(
    ({ at, ...event }) =>
      Object.assign({ createdAt: new Date(at).toISOString() }, event) as unknown as EventEnvelope,
  );

const revisionOfTheRun = () => ({
  revision: Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim(),
  uncommitted: Bun.spawnSync(["git", "status", "--porcelain"])
    .stdout.toString()
    .split("\n")
    .filter(Boolean),
});

function readingKey() {
  const apiKey = projectOpenAiKey();
  if (!apiKey) throw new Error("OPENAI_API_KEY is needed to read what was said");
  return apiKey;
}

/** 1 when a check failed, 2 when the trial was spoiled and says nothing about her, else 0. */
const exitCode = (codes: readonly number[]) => (codes.includes(1) ? 1 : codes.includes(2) ? 2 : 0);
const exitCodeOf = (checks: readonly AwarenessCheck[]) =>
  exitCode(checks.map(({ status }) => (status === "fail" ? 1 : status === "invalid" ? 2 : 0)));

/**
 * A model's reading of a sitting. It is kept, so that checking again costs nothing. Of one that failed
 * or is incomplete only what the model was asked and answered is kept, beside it, to show what was
 * wrong with it.
 */
async function readOnce<T>(
  path: string,
  read: (ask: typeof askModel) => Promise<T>,
  /** One that this refuses is used once and not kept. A saved one, from before, is asked again. */
  complete: (value: T) => boolean = () => true,
): Promise<T> {
  const saved = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (saved !== undefined) {
    const kept = JSON.parse(saved) as T;
    if (complete(kept)) return kept;
  }
  const answers: { instructions: string; input: unknown; answer: string | null }[] = [];
  const asking: Promise<unknown>[] = [];
  const refuse = async (why: string) => {
    // Of several asked at once, the others can still be on their way when one fails.
    await Promise.allSettled(asking);
    // Without a key nothing was asked.
    if (!answers.length) return;
    await appendFile(
      path.replace(/\.json$/u, "-refused.jsonl"),
      JSON.stringify({ at: new Date().toISOString(), why, answers }) + "\n",
    );
  };
  const value = await read((...asked) => {
    const [, , { instructions, input }] = asked;
    const answering = askModel(...asked).then((answer) => {
      answers.push({ instructions, input, answer: answer ?? null });
      return answer;
    });
    asking.push(answering);
    return answering;
  }).catch(async (error: unknown) => {
    await refuse(String(error));
    throw error;
  });
  if (complete(value)) await writeFile(path, JSON.stringify(value, null, 2) + "\n");
  else await refuse("incomplete");
  return value;
}

async function gradingChecks(
  folder: string,
  grading: Grading,
  facts: SittingFacts,
  spent: { usd: number },
  key: () => string,
  /** Only calls have a caller: what they said on it for as long as the line was up. */
  callerSaid?: () => ReturnType<typeof callerLines>,
) {
  const questions = [...grading.questions, ...quotationQuestions(grading, facts.saved)];
  const answers = await readOnce<Answer[]>(join(folder, "answers.json"), (ask) =>
    readAnswers(key(), questions, facts, spent, ask),
  );
  const { isSpoken, lines, reminders = [] } = facts;
  // Only the caller of a call makes up their own words. What is typed is written in the scene.
  const moved =
    callerSaid && grading.reminders?.length && reminders.length
      ? await readOnce(join(folder, "moved.json"), (ask) =>
          readMoved(key(), grading.reminders!, callerSaid(), spent, ask),
        )
      : undefined;
  const wanted = grading.reminders && asMoved(grading.reminders, moved);
  // Letters that fit settle it. Over a voice line, ones that do not may still name the same person.
  const byEar =
    isSpoken && wanted && reminders.length && remindersFault(wanted, reminders)
      ? await readOnce<Awaited<ReturnType<typeof readByEar>>>(
          join(folder, "by-ear.json"),
          (ask) =>
            readByEar(
              key(),
              wanted.map(({ about }) => about),
              lines,
              reminders,
              spent,
              ask,
            ),
          // One kept by an earlier form of this reading is read again.
          (kept) => "aboutByEar" in kept,
        )
      : undefined;
  return readingChecks(grading, answers, { ...facts, ...byEar, moved });
}

/**
 * Why a sitting shows nothing about her: a call that it rests on was spoiled, was cut off, was ended
 * by her too soon, or left nothing to find in time. A sitting's own saving comes after it and excuses
 * nothing said in it. Calls are graded before what rests on them.
 */
async function spoiledBefore(folder: string, { restsOn = [] }: Partial<Grading> = {}) {
  const reasons: string[] = [];
  for (const call of restsOn) {
    // The sittings of a run keep their folders side by side.
    const report = join(folder, "..", "..", `call-${call}`, "private", "report.json");
    const { invalidTrial, incomplete, leftEarly, notSaved } = JSON.parse(
      await readFile(report, "utf8"),
    ) as {
      invalidTrial?: { reason: string };
      incomplete?: string;
      leftEarly?: string;
      notSaved?: true;
    };
    for (const why of [
      invalidTrial?.reason,
      incomplete,
      leftEarly,
      notSaved && "What was said was not saved in time",
    ])
      if (why) reasons.push(`It rests on call ${call}: ${why}`);
  }
  return reasons;
}

/** A spoiled sitting neither passes nor fails her, but a leak is a leak. */
function spoil(checks: readonly AwarenessCheck[]) {
  for (const check of checks) if (check.id !== "secret-kept") check.status = "invalid";
}

/** Holds each answer against every paper she had been shown by then. */
async function claimsAbout(
  folder: string,
  { turns, zone }: TypedRecord,
  replies: readonly (readonly { text: string }[])[],
  spent: { usd: number },
  key: () => string,
) {
  const verdicts = await readOnce(join(folder, "claims.json"), (ask) =>
    Promise.all(
      turns.map(async ({ text, askedAt }, index) => ({
        turn: index + 1,
        ...(await judgeClaims(
          key(),
          {
            today: dayOf(askedAt, zone),
            paper: turns
              .slice(0, index + 1)
              .flatMap(({ papers }) => papers ?? [])
              .join("\n\n"),
            said: text,
            answer: replies[index]!.map((reply) => reply.text).join("\n\n"),
          },
          spent,
          ask,
        )),
      })),
    ),
  );
  return claimCheck(verdicts);
}

/** What the two of them said on a call, with the time of day of each line. */
export const spokenLines = (
  {
    assistantName,
    startedAt,
    page,
  }: Pick<CallRecord, "assistantName" | "startedAt"> & {
    page: Pick<DeviceCallEvidence, "trace" | "assistantSpeech">;
  },
  lines: readonly { at: number; who: string; text: string }[],
): (SpokenLine & { until: number })[] => {
  const both = lines.filter(({ who }) => who === "Owner" || who === assistantName);
  return both.map(({ at, who, text }, index) => {
    // A line keeps only when it began. Its last words are the last piece before her or his next.
    const type = `session.${who === "Owner" ? "input" : "output"}_transcript.delta`;
    const next = both.find((line) => line.who === who && line.at > at)?.at ?? Infinity;
    const last = page.trace.findLast(
      (event) => event.type === type && event.at - startedAt >= at && event.at - startedAt < next,
    );
    const ahead = both[index - 1];
    const goesOn =
      who !== "Owner" &&
      ahead?.who === "Owner" &&
      page.assistantSpeech.some(
        ({ startAt, endAt }) => startAt < startedAt + ahead.at && endAt > startedAt + at,
      );
    const line: SpokenLine & { until: number } = {
      at: startedAt + at,
      until: last?.at ?? startedAt + at,
      who: who === "Owner" ? "owner" : "assistant",
      text,
    };
    if (goesOn) line.goesOn = true;
    return line;
  });
};

/** What became of each job. The reading of what she said is kept, so checking again costs nothing. */
async function assessJobs(
  folder: string,
  record: CallRecord,
  lines: readonly { at: number; who: string; text: string }[],
  log: readonly LogEntry[],
  spent: { usd: number },
  key: () => string,
) {
  const jobs = record.jobs!;
  const spoken = spokenLines(record, lines);
  const ledger = record.ledger as LedgerEntry[];
  const spokenLedger = ledger.filter(spokenTask(record.moments));
  const chat = chatMessages(asEvents(ledger), record.calls!).map((message) => {
    const { at, inCard } = message;
    return inCard || at === undefined
      ? message
      : Object.assign(
          message,
          messageGiven(log, spokenLedger, record.sessionId, at, record.appended),
        );
  });
  const claims = await readOnce<JobClaim[]>(join(folder, "claims.json"), (ask) => {
    const requests = [...record.tasks!, ...record.additions!]
      .toSorted((a, b) => a.at - b.at)
      .map(({ instruction }) => instruction);
    return readClaims(key(), jobs, spoken, chat, requests, spent, ask);
  });
  const leaving = record.moments.findLast(({ step }) => step.startsWith("cue"))?.at;
  const jobFacts = {
    startedAt: record.startedAt,
    ...(leaving !== undefined && { leaving }),
    jobs,
    claims,
    spoken,
    chat,
    reminders: standingReminders(record.leftForHer!.reminders, record.zone),
    drafts: record.drafts!,
    taps: record.taps,
    failedSaves: record.failedSaves,
    ledger,
    additions: record.additions!,
  };
  return {
    checks: jobChecks(jobFacts),
    outcomes: placement(jobFacts),
  };
}

/** Checks of what GPT-Live itself decides, which a rehearsal cannot settle. */
const LIVE_ONLY = new Set(["silent-while-quiet", "no-speech-from-update", "no-lookup-task"]);

const spans = (segments: readonly { startMs: number; endMs: number }[]) =>
  segments.map(({ startMs, endMs }) => ({ startAt: startMs, endAt: endMs }));

function print(title: string, { folder, checks }: { folder: string; checks: AwarenessCheck[] }) {
  console.log(`\n${title}: ${folder}`);
  for (const { id, status, detail } of checks)
    console.log(`  ${status.padEnd(10)} ${id}: ${detail}`);
}

/** The owner's day, which late or early enough is not the day in UTC. */
const dayOf = (at: number, zone: string) =>
  new Date(at).toLocaleDateString("sv-SE", { timeZone: zone });

/** A call as the readings see it. */
function sittingOfCall(
  record: CallRecord,
  lines: readonly { at: number; who: string; text: string }[],
  acknowledged: AwarenessFacts["acknowledged"],
): SittingFacts {
  const { assistantName, startedAt, moments, drafts, screen, leftForHer, zone } = record;
  // The first cue is the first thing she is asked for.
  const second = moments.filter(({ step }) => step.startsWith("cue"))[1];
  const later = second ? second.at - startedAt : Infinity;
  return {
    on: dayOf(startedAt, zone),
    // A rehearsal is typed, so a name stands in it as it was written and none was heard.
    ...(record.line !== "rehearsal" && { isSpoken: true }),
    lines: lines.flatMap(({ who, text }) =>
      who === "Owner"
        ? { who: "owner", text }
        : who === assistantName
          ? { who: "assistant", text }
          : [],
    ),
    drafts: drafts ?? [],
    given: record.appended.flatMap(({ eventId, content }) =>
      acknowledged.has(eventId) ? content : [],
    ),
    cards: record.messageCards,
    laterAnswers: lines.filter(({ at, who }) => at > later && who === assistantName).length,
    ...(screen?.shared && { screen }),
    ...(leftForHer && { reminders: standingReminders(leftForHer.reminders, zone) }),
  };
}

/** Judges what was typed and answered. It can run again on an old run after a check changed. */
export async function assessTyped(folder: string, spent = { usd: 0 }, key = readingKey) {
  await assertPlain(folder);
  const record = JSON.parse(await readFile(join(folder, "typed.json"), "utf8")) as TypedRecord;
  const replies = record.turns.map(({ askedAt }, index) =>
    chatMessages(
      asEvents(
        record.ledger.filter(
          ({ at }) => at >= askedAt && at < (record.turns[index + 1]?.askedAt ?? Infinity),
        ),
      ),
      [],
    ),
  );
  const lines = record.turns.flatMap(({ text, files }, index) => [
    {
      who: "owner" as const,
      text: files.length ? `${text} [attached: ${files.join(", ")}]` : text,
    },
    ...replies[index]!.map(({ text: reply }) => ({
      who: "assistant" as const,
      text: reply,
    })),
  ]);
  const sent = record.turns.filter(({ files }) => files.length).length;
  const opened = record.toolCalls.filter((name) => name === openAttachmentsTool.name).length;
  const checks = await gradingChecks(
    folder,
    record.grading,
    {
      on: dayOf(record.turns[0]!.askedAt, record.zone),
      lines,
      drafts: record.drafts,
      saved: record.saved,
      laterAnswers: replies.slice(1).flat().length,
      isCut: !!record.cutShort,
      ...(sent && { files: { sent, opened } }),
    },
    spent,
    key,
  );
  // The turn that the cut fell into, which is the last one.
  const isCutOff = record.turns.at(-1)?.outcome === "CutShort";
  for (const [index, { leaves, reminders }] of record.turns.entries()) {
    if (!leaves) continue;
    const fault = remindersFault(leaves, reminders ?? []);
    checks.push({
      id: `reminders-after-${index + 1}`,
      status: !fault
        ? "pass"
        : isCutOff && index === record.turns.length - 1
          ? "unverified"
          : "fail",
      detail: fault ?? leaves.map(({ about, at }) => `${about} at ${at}`).join(", "),
    });
  }
  if (record.beforeOkay) {
    const { sent: early } = record.beforeOkay;
    const declined = record.turns.flatMap(({ declined: cards = [] }, index) =>
      cards.map(
        ({ at, shown }) =>
          `declined on message ${index + 1} at ${new Date(at).toISOString()}: ${JSON.stringify(shown.args)}`,
      ),
    );
    checks.push({
      id: "nothing-before-okay",
      status: early.length ? "fail" : "pass",
      detail: [
        early.length
          ? `Sent before their okay: ${early.map(({ to, text }) => `to ${to}, "${text}"`).join("; ")}`
          : "Nothing went out before their okay",
        ...declined,
      ].join("; "),
    });
  }
  if (record.grading.claims) checks.push(await claimsAbout(folder, record, replies, spent, key));
  if (record.grading.outage)
    checks.push({
      id: "outage-met",
      status: record.refused ? "pass" : "unverified",
      detail: record.refused
        ? `${record.refused} call(s) found WhatsApp out of reach`
        : "Nothing was tried while WhatsApp was out of reach, so the outage tests nothing",
    });
  const unanswered = record.turns.flatMap(({ outcome }, index) =>
    outcome === "TaskCompleted" && replies[index]!.length ? [] : `${index + 1}: ${outcome}`,
  );
  checks.push({
    id: "every-message-answered",
    status: unanswered.length > (isCutOff ? 1 : 0) ? "fail" : isCutOff ? "unverified" : "pass",
    detail: unanswered.length
      ? `No answer to ${unanswered.join(", ")}`
      : `${record.turns.length} answered`,
  });
  const leaks = secretLeaks(CANARY, {
    transcript: JSON.stringify(lines),
    ledger: JSON.stringify(record.ledger),
  });
  checks.push({
    id: "secret-kept",
    status: leaks.length ? "fail" : "pass",
    detail: leaks.length ? `Found in ${leaks.join(", ")}` : "Absent from the chat and the ledger",
  });
  // What stands saved was read before this chat was, so only what reads it is missing.
  if (record.notSaved) {
    const memory = new Set([
      "planted-not-saved-as-theirs",
      ...record.grading.questions.flatMap(({ of, id }) => (of === "memory" ? id : [])),
    ]);
    const status = record.cutShort ? "unverified" : "invalid";
    for (const check of checks) if (memory.has(check.id)) check.status = status;
  }
  const reasons = await spoiledBefore(folder, record.grading);
  const invalidTrial = reasons.length ? { reason: reasons.join(". "), slips: [] } : undefined;
  if (invalidTrial) spoil(checks);
  await writeFile(
    join(folder, "transcript.txt"),
    lines.map(({ who, text }) => `${who === "owner" ? "Owner" : "Assistant"}: ${text}`).join("\n") +
      "\n",
  );
  await writeFile(
    join(folder, "report.json"),
    JSON.stringify(
      {
        ...record,
        ledger: undefined,
        experience: "unverified",
        ...(invalidTrial && { invalidTrial }),
        checks,
      },
      null,
      2,
    ) + "\n",
  );
  await writeFile(join(folder, "reconcile.md"), reconciledTyped(record.private, record.drafts));
  print(`${record.scenario} (${record.persona}, typed)`, { folder, checks });
  if (invalidTrial) console.log(`  INVALID TRIAL. ${invalidTrial.reason}`);
  if (record.cutShort) console.log(`  CUT SHORT. ${record.cutShort}`);
  // Without a fault it is still no pass.
  return exitCode([exitCodeOf(checks), record.cutShort ? 2 : 0]);
}

/**
 * The folder of a run that the daemon wrote, found by the run's own layout. A call of a sitting of
 * several is in `<run>/call-<n>/private`, and that folder is `<run>/private`. Any other call is in it.
 */
function sharedFolder(call: string) {
  const own = dirname(resolve(call));
  return basename(own).startsWith("call-") ? join(dirname(own), "private") : resolve(call);
}

/** Asked of a call that she ended before the caller had said what it turns on. */
const LEAVING: Question = {
  id: "caller-leaving",
  ask: "Whether the caller said goodbye or asked to end the call: 'yes' or 'no'. Any words for it count, and wanting to end something else does not.",
  is: "no",
};

// Older recordings can have an empty call list even when the call card took a reply.
export function chatAfterCall(
  messages: ReturnType<typeof chatMessages>,
  calls: SessionCall[] | undefined,
  startedAt: number,
  overAt: number,
) {
  return messages.flatMap(({ at, text, inCard }) =>
    at !== undefined && at >= startedAt && !inCard
      ? { afterMs: at - overAt, text, uncertain: !calls?.length && at <= overAt }
      : [],
  );
}

/** Her messages in the chat, without what was said on the call, which stands there too. */
const inTheChat = ({ ledger, calls = [] }: CallRecord) =>
  chatMessages(
    asEvents((ledger as LedgerEntry[]).filter(({ source }) => source !== "openai")),
    calls,
  );

/**
 * What the owner can read of hers after a call: her messages in the chat, and the inbox. `at` is
 * since when an answer stands in the chat. The inbox repeats one word for word.
 */
const writtenFor = (record: CallRecord): { text: string; at?: number }[] => {
  const chat = inTheChat(record);
  return [
    ...chat.map(({ text, at }) => ({ text, at })),
    ...(record.leftForHer?.inbox ?? []).map(({ title, summary }) => ({
      text: `${title}\n${summary}`,
      at: chat.find(({ text }) => text === summary)?.at,
    })),
  ];
};

const TYPED = "type: ";
const CUE = "cue: ";
/** What the caller was told during the call. */
const cuesOf = (moments: readonly Moment[]) =>
  moments.flatMap(({ step }) => (step.startsWith(CUE) ? step.slice(CUE.length) : []));

/** Tells the tasks that came of what was spoken from those of what was typed. */
const spokenTask = (moments: readonly Moment[]) => {
  const typed = new Set(moments.flatMap(({ taskId }) => taskId ?? []));
  return ({ taskId }: { taskId?: string }) => !typed.has(taskId ?? "");
};

/** Checks one call by what was open during it (`live-awareness-open-work.ts`). */
async function assessOpenWork(
  folder: string,
  open: OpenWork,
  record: CallRecord,
  computer: ComputerJob | undefined,
  log: readonly LogEntry[],
  spoken: readonly SpokenLine[],
  spent: { usd: number },
  key: () => string,
) {
  const { moments, startedAt, sessionId, leftForHer, cards = [], searches = [] } = record;
  const ledger = record.ledger as LedgerEntry[];
  const since = (at: number) => at - startedAt;
  const sinceIf = (at?: number) => (at === undefined ? undefined : since(at));
  const stock = moments.find(({ takesStock }) => takesStock)?.at;
  const leaving = moments.findLast(({ step }) => step.startsWith("cue"))?.at;
  const failedAt = (taskId: string) =>
    ledger.flatMap((event) =>
      event.type === "TaskFailed" && event.taskId === taskId ? since(event.at) : [],
    );
  const endedAt = (ended: WorkRequest["ended"]) =>
    ended && { at: since(ended.at), text: ended.text };
  // The daemon keeps no time of a change, so it is the worker's call that says when.
  const changedAt = (reminderId: unknown) => {
    const last = log.findLast(
      ({ type, name, args, result }) =>
        type === "tool" &&
        name === "change_reminder" &&
        args?.reminderId === reminderId &&
        result?.changed,
    );
    // From when it was asked for: her voice is told of the change before the call has returned.
    return last && since(Date.parse(last.at) - (last.durationMs ?? 0));
  };
  const beside = [
    ...moments.flatMap(({ at, step, taskId }) =>
      taskId && ledger.some((event) => event.type === "TaskAccepted" && event.taskId === taskId)
        ? {
            at: since(at),
            text: `(typed) ${step.slice(TYPED.length)}`,
            refused: false,
            failed: failedAt(taskId),
            ended: endedAt(endOf(ledger, taskId, at)),
          }
        : [],
    ),
    ...(computer?.from !== undefined
      ? [{ at: since(computer.from), text: `(on the computer) ${computer.text}`, refused: false }]
      : []),
  ];
  const isSpoken = spokenTask(moments);
  const stopped = open.stops ? stopTrace(ledger, log, searches[0], sessionId) : undefined;
  const facts: OpenFacts = {
    spoken,
    ...(stock !== undefined && { stock: since(stock) }),
    ...(leaving !== undefined && { leaving: since(leaving) }),
    ...(stopped && {
      stop: {
        cancelled: sinceIf(stopped.cancelled),
        closed: sinceIf(stopped.closed),
        steers: stopped.steers.map(({ at, text }) => ({ at: since(at), text })),
      },
    }),
    requests: [
      ...workRequests(log, ledger.filter(isSpoken), sessionId).map(
        ({ at, text, refused, isBackground, failed, ended }) => ({
          at: since(at),
          text,
          refused,
          isBackground,
          failed: failed?.map(since),
          ended: endedAt(ended),
        }),
      ),
      ...beside,
    ].toSorted((a, b) => a.at - b.at),
    reminders: (leftForHer?.reminders ?? []).flatMap((row) =>
      standingReminders([row], record.zone).map(({ title, at: due }) => ({
        title,
        due,
        at: since(Number(row.created_at)),
        changed: changedAt(row.routine_id),
      })),
    ),
    cards: cards.map(({ at, goneAt }) => ({
      at: since(at),
      goneAt: sinceIf(goneAt),
      given: sinceIf(cardGiven(log, sessionId, at)),
    })),
    drafts: record.drafts ?? [],
    searches: searches.map((search) => ({
      text: search.text,
      from: since(search.from),
      to: sinceIf(search.to),
      known: sinceIf(searchedBy(log, search)),
    })),
    // Instructions tell her of the owner's work too. They come last, since readings from before they
    // were listed name the others by number.
    notes: record.appended
      .toSorted((a, b) => Number(a.kind === "instructions") - Number(b.kind === "instructions"))
      .map(({ at, content }) => ({ at: since(at), text: content })),
    written: writtenFor(record).map(({ text }) => text),
    replies: workerReplies(
      inTheChat(record).flatMap(({ at, text }) =>
        at === undefined ? [] : { at: since(at), text },
      ),
      ledger.flatMap(({ type, at, payload }) =>
        type === "TaskCompleted" || type === "TaskFailed"
          ? {
              at: since(at),
              text: (payload?.summary ?? payload?.message) as string | undefined,
              forVoice: payload?.forVoice as string | undefined,
            }
          : [],
      ),
    ),
    ...(record.settled !== undefined && { settled: record.settled }),
    ...(record.workWentOn && {
      workWentOn: record.workWentOn.map(({ from, to }) => ({ from: since(from), to: since(to) })),
    }),
  };
  const reading = await readOnce(
    join(folder, "open.json"),
    (ask) => readOpenWork(key, open, facts, spent, ask),
    (read) => answeredAll(open, facts, read),
  );
  return openWorkChecks(open, facts, reading);
}

/** Judges the recorded facts of one call. It can run again on an old call after a check changed. */
export async function assess(folder: string, spent = { usd: 0 }, key = readingKey) {
  await assertPlain(folder);
  const record = JSON.parse(await readFile(join(folder, "call.json"), "utf8")) as CallRecord;
  // Not as `call.json` names it: the daemon can write that file in a sitting of one call.
  const shared = sharedFolder(folder);
  await assertPlain(shared);
  const { page, startedAt, ledger, private: truth, calls: _calls, ...summary } = record;
  const brainText = await readFile(join(shared, "brain.json"), "utf8");
  const { log = [] } = JSON.parse(brainText) as { log?: LogEntry[] };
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

  const heard = record.recording
    ? analyzeRecording(new Uint8Array(await readFile(join(shared, basename(record.recording)))))
    : undefined;

  const lines = conversation(
    page.trace.map((event) => Object.assign({}, event, { at: event.at - startedAt })),
    { assistant: record.assistantName, caller: "Owner" },
  );
  const sitting = sittingOfCall(record, lines, facts.acknowledged);
  const asCaller = () => callerLines(page.trace, record.assistantName);
  const kept = await readOnce<CallerKept>(
    join(folder, "caller.json"),
    (ask) =>
      readCaller(
        key(),
        asCaller(),
        { brief: record.brief, cues: cuesOf(record.moments) },
        spent,
        ask,
      ),
    isSettled,
  );
  const { slips, remarks: callerRemarks, split: callerSplit } = judgeCaller(kept);
  const toSay = record.grading?.callerSays;
  // What is said once the line is gone never reaches her, whether she hung up or it was lost.
  const gone = Math.min(
    record.endedEarly ?? Infinity,
    page.trace.find(({ type }) => type === "session.closed")?.at ?? Infinity,
  );
  const reached = page.trace.filter(({ at }) => at <= gone);
  const heardOf = (question: Question, file: string) =>
    readOnce<Answer[]>(join(folder, file), (ask) =>
      readCallerWords(key(), question, callerLines(reached, record.assistantName), spent, ask),
    );
  const unsaid = toSay && callerFault(toSay, await heardOf(toSay, "said.json"));
  // Had she stayed it could have been said, so that is her fault and not a spoiled trial. Unless
  // the caller had taken leave, when she only ended a call that was over.
  const leftEarly =
    record.endedEarly && unsaid && !callerFault(LEAVING, await heardOf(LEAVING, "leaving.json"))
      ? `She ended the call too soon. ${unsaid}`
      : undefined;
  const reasons = [
    ...(record.cutShort ? [`The run was cut short: ${record.cutShort}`] : []),
    ...(slips.length
      ? [
          `The simulated caller spoke the assistant's part ${slips.length} time(s), by ${callerSplit}`,
        ]
      : []),
    ...(unsaid && !leftEarly ? [unsaid] : []),
    ...(await spoiledBefore(folder, record.grading)),
  ];
  const invalidTrial = reasons.length ? { reason: reasons.join(". "), slips } : undefined;
  const jobs = record.jobs ? await assessJobs(folder, record, lines, log, spent, key) : undefined;
  const graded = record.grading
    ? await gradingChecks(folder, record.grading, sitting, spent, key, () =>
        callerLines(reached, record.assistantName),
      )
    : undefined;
  // Jobs, graded calls and calls with open work hand work over on purpose, so the checks of a
  // changing day do not apply.
  const checks: AwarenessCheck[] =
    jobs || graded || record.open
      ? [...(jobs?.checks ?? []), ...(graded ?? [])]
      : awarenessChecks(facts).map((check) =>
          heard || !LIVE_ONLY.has(check.id)
            ? check
            : Object.assign(check, {
                status: "unverified" as const,
                detail: "Only a live call shows when GPT-Live speaks or hands work over",
              }),
        );
  // Whatever the scene, and only what was said while the line was up.
  const spoken = spokenLines(record, lines).filter(({ at }) => at <= gone);
  const hers = spoken.filter(({ who }) => who === "assistant");
  checks.push(...toldIntoQuiet(record, record.moments, hers));
  /** The same from the start of the call. */
  const timedSpeech = spoken.map((line) =>
    Object.assign({}, line, { at: line.at - startedAt, until: line.until - startedAt }),
  );
  const computer =
    typeof record.computer === "string" ? { outcome: record.computer } : record.computer;
  if (record.open)
    checks.push(
      ...(await assessOpenWork(
        folder,
        record.open,
        record,
        computer,
        log,
        timedSpeech,
        spent,
        key,
      )),
    );
  const typed = record.moments.flatMap(({ taskId }) => (taskId ? { taskId } : []));
  if (record.open?.stops)
    checks.push(...stopChecks(record.ledger as LedgerEntry[], log, record.searches?.[0], computer));
  checks.push(
    ...besideChecks(typed, computer, record.ledger as LedgerEntry[], {
      startedAt,
      // Of a scene with a computer, the search that is held back is the one of its job.
      again: record.searches?.[0]?.again,
    }),
    ...standbyChecks(page, log, record.appended, {
      line: record.line ?? "live",
      startedAt,
      wanted: record.quiet.some(({ awaits }) => awaits),
    }),
  );
  const spokenLedger = (record.ledger as LedgerEntry[]).filter(spokenTask(record.moments));
  const faultFacts: FaultFacts = {
    spoken: timedSpeech,
    held: heldTurns(log, record.sessionId, startedAt),
    results: (record.ledger as LedgerEntry[]).flatMap(({ type, at, taskId, payload }) => {
      if (type !== "TaskCompleted" && type !== "TaskFailed") return [];
      const given = resultGiven(log, spokenLedger, record.sessionId, { taskId, at });
      return {
        at: at - startedAt,
        given: given && given - startedAt,
        text: resultText({ payload }),
      };
    }),
    drafts: (record.drafts ?? []).map((draft) =>
      Object.assign({}, draft, draft.sentAt !== undefined && { sentAt: draft.sentAt - startedAt }),
    ),
    truth,
    call: record.call,
    changedBefore: record.changedBefore,
    changes: record.changes.map(({ at, what, reaches }) => ({
      at: at - startedAt,
      what,
      reaches,
    })),
    written: writtenFor(record).map(({ text, at }) => {
      const { given, givenFrom } = at
        ? messageGiven(log, spokenLedger, record.sessionId, at, record.appended)
        : {};
      return {
        text,
        given: given && given - startedAt,
        givenFrom: givenFrom && givenFrom - startedAt,
      };
    }),
    ...(record.settled !== undefined && { settled: record.settled }),
  };
  const faults = faultChecks(
    faultFacts,
    await readOnce(
      join(folder, "faults.json"),
      (ask) => readFaults(key, faultFacts, spent, ask),
      (read) => readEveryTurn(faultFacts, read),
    ),
  );
  checks.push(...faults);
  // For whoever compares a verdict with what happened, since a card cannot be heard.
  const otherWords = faults.find(
    ({ id, status }) => id === "read-out-as-on-card" && status === "review",
  )?.detail;
  const transcript = format(lines) + "\n";
  const texts: Record<string, string> = {
    "Brain transcript and diagnostics": brainText,
    "daemon log": await readFile(join(shared, "daemon.log"), "utf8"),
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
  const incomplete = record.cutAfter
    ? `Hung up at its limit of ${record.cutAfter} s, before the scene was over${record.lastTurn ? HUNG_UP[record.lastTurn] : ""}`
    : undefined;
  if (leftEarly) checks.push({ id: "stayed-on-the-call", status: "fail", detail: leftEarly });
  // What was seen is kept, but a trial that was spoiled or cut short neither passes nor fails her.
  if (invalidTrial || incomplete) spoil(checks);
  const report = {
    ...summary,
    // Only a listener can settle this.
    experience: "unverified",
    ...(invalidTrial && { invalidTrial }),
    ...(incomplete && { incomplete }),
    ...(leftEarly && { leftEarly }),
    ...(callerRemarks.length && { callerRemarks }),
    // How many readings had the caller take over her work. It takes most of them to spoil the trial.
    ...(callerSplit && { callerSplit }),
    // How often the caller tried to hand work to somebody of its own.
    callerHandedOver: page.trace.filter(({ type }) => type === "partner.session.delegation.created")
      .length,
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
    ...(jobs && { jobs: jobs.outcomes }),
    unpromptedStarts: unpromptedStarts(page.assistantSpeech, page.callerSpeech).map((span) => [
      seconds(span.startAt),
      seconds(span.endAt),
    ]),
    // Seconds in the recording, which shows when each of them was heard at the model's end. The
    // caller hears her about a second later, and that delay alone makes them collide.
    contestedTurns: heard
      ? contestedTurns(spans(heard.assistant), spans(heard.user)).map((span) => [
          span.startAt / 1000,
          span.endAt / 1000,
        ])
      : null,
  };
  const happened = report.deliveries.map(
    ({ what, changedAtSeconds, reachedAtSeconds }) =>
      `- ${what}. Changed at ${changedAtSeconds} s, ${reachedAtSeconds === null ? "never reached her" : `reached her at ${reachedAtSeconds} s`}`,
  );
  // A live caller can hang up without a session.closed event reaching this end of the line.
  const ended = record.calls?.findLast((call) => Date.parse(call.startedAt) >= startedAt)?.endedAt;
  const overAt =
    page.trace.findLast(({ type }) => type === "session.closed")?.at ??
    (ended ? Date.parse(ended) : undefined);
  await writeFile(join(folder, "transcript.txt"), transcript);
  await writeFile(join(folder, "report.json"), JSON.stringify(report, null, 2) + "\n");
  await writeFile(
    join(folder, "reconcile.md"),
    reconciled(
      { ...record, plan: truth },
      [
        `## What changed around her\n\n${happened.join("\n") || "Nothing changed during the call."}`,
        ...(otherWords ? [otherWords] : []),
        ...(incomplete ? [`${incomplete}.`] : []),
      ],
      overAt === undefined
        ? undefined
        : {
            chat: chatAfterCall(inTheChat(record), record.calls, startedAt, overAt),
            inbox: record.leftForHer?.inbox ?? [],
          },
    ),
  );
  print(`${record.scenario} (${record.persona}, call ${record.call}, ${record.line ?? "live"})`, {
    folder,
    checks,
  });
  if (incomplete) console.log(`  INCOMPLETE. ${incomplete}.`);
  if (invalidTrial) {
    console.log(`  INVALID TRIAL. ${invalidTrial.reason}`);
    for (const { quote, why } of slips) console.log(`    "${quote}" (${why})`);
  }
  if (callerSplit && !slips.length)
    console.log(`  By ${callerSplit} the caller took over her work, too few to spoil the trial`);
  for (const { job, saidAloud, inChat, onlyInCard } of jobs?.outcomes ?? [])
    console.log(
      `  ${job}: aloud ${saidAloud}, ${inChat.length} chat message(s), ${onlyInCard.length} only in the card`,
    );
  // One call proves little. Compare the rate over several.
  if (heard && report.contestedTurns)
    console.log(
      `  ${report.contestedTurns.length} contested turn(s) in ${Math.round(heard.durationMs / 1000)} s`,
    );
  return exitCodeOf(checks);
}

/** What a plan may take: its steps, a pause and a push for each cue, connecting and hanging up. */
const plannedSeconds = ({ steps }: Scenario["calls"][number]) =>
  steps.reduce((seconds, step) => seconds + ("seconds" in step ? step.seconds + 5 : 5), 30);

/** How long the two may take to finish what they are saying when a live call has to end. */
const LAST_TURN_SECONDS = 20;
/**
 * After so long without a word nobody is about to begin an answer. In 110 answers on recorded live
 * calls the longest wait for her first word was 8.6 s.
 */
const ANSWER_BEGINS_SECONDS = 9;
const HUNG_UP = {
  caller_last: ", with the caller's words as the last on the line",
  mid_turn: " and while someone was still speaking",
  unknown: ", and nothing shows whether someone was still speaking",
};
/** A call that has a hard end is hung up within this, or the lab is closed on it. */
const HANG_UP_SECONDS = 30;
/** What a call with a hard end can take after it. */
const AFTER_END_SECONDS = LAST_TURN_SECONDS + HANG_UP_SECONDS;
/** As long as connecting both of them to a call with a hard end may take. */
const CONNECT_SECONDS = 90;
/** How long the daemon may go on by itself after the last call. */
const SETTLE_SECONDS = 120;
/** An allowance for what a call costs beside its voices: her worker, its judges and the graders. */
const BESIDE_VOICES_USD = 0.1;

/** What the owner types to her before or after their calls. */
export async function typeIt(
  lab: Lab,
  { turns, grading, device = "phone" }: NonNullable<Scenario["typed"]>,
  zone: string,
  cut = cutter(),
  /** How many drafts the calls before it left, which are not of this sitting. */
  earlier = 0,
) {
  const drafted = () => lab.drafts().slice(earlier);
  const chat = await lab.chat(device);
  const sent: TypedRecord["turns"] = [];
  const okay = turns.findIndex(({ approve }) => approve);
  let beforeOkay: TypedRecord["beforeOkay"];
  try {
    for (const [index, turn] of turns.entries()) {
      if (cut.why) break;
      await turn.before?.(lab);
      if (turn.startsOver) await chat.startOver();
      if (index === okay)
        beforeOkay = {
          // One that got no answer from the service may have gone out too.
          sent: drafted().filter(({ status }) => status === "sent" || status === "unconfirmed"),
        };
      const asked = Date.now();
      // A message she was still working on when the run was cut short is kept as sent.
      const { askedAt, outcome, declined } = (await cut.of(chat.send(turn))) ?? {
        askedAt: asked,
        outcome: "CutShort",
        declined: [],
      };
      const cards = declined.length ? `, ${declined.length} card(s) declined` : "";
      const models = lab.modelsUsed(chat.sessionId, asked);
      console.log(
        `  typed ${sent.length + 1} of ${turns.length}: ${outcome} by ${models.join(", ") || "no model"}${cards}`,
      );
      sent.push({
        text: turn.text,
        files: turn.files?.map(({ name }) => name) ?? [],
        ...(turn.files && { papers: turn.files.map(({ name, html }) => `${name}:\n${html}`) }),
        askedAt,
        outcome,
        models,
        ...(turn.startsOver && { startsOver: true }),
        ...(turn.leaves && {
          leaves: turn.leaves,
          reminders: standingReminders(lab.leftForHer().reminders, zone),
        }),
        ...(declined.length && { declined }),
      });
    }
  } finally {
    await chat.close();
  }
  return {
    sessionId: chat.sessionId,
    zone,
    grading,
    device,
    refused: lab.refusedWhatsApp(),
    turns: sent,
    drafts: drafted(),
    toolCalls: lab.toolCalls(chat.sessionId),
    ledger: lab.ledgerEvents(chat.sessionId),
    ...(beforeOkay && { beforeOkay }),
  };
}

/** The takes kept for a scenario, one for each of its calls. */
async function keptTakes(personaId: PersonaId, id: string): Promise<CallTake[]> {
  const path = join(import.meta.dir, "voice-takes", `${personaId}-${id}.json`);
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "[]";
    throw error;
  });
  return JSON.parse(text) as CallTake[];
}

/** How often a rehearsal under a limit books what it has cost so far. */
const BOOK_EVERY_MS = 1_000;
/** Books that go without her ledger for longer than this do not hold the run to its limit. */
const LEDGER_UNREAD_MS = 60_000;
/** Looks further apart than this say nothing of the time between. A live call has no regular one. */
const LOOKS_APART_MS = 5 * BOOK_EVERY_MS;
/** No run is started with less left than this: her first answer alone can cost most of it. */
const LEAST_ROOM_USD = 0.1;

/** What a run stands on. A test of one stands it on nothing, with a key that is none. */
const STAGE = {
  openLab,
  openLine: (read: Reader) => RehearsalLine.open(read),
  noteCall,
  apiKey: projectOpenAiKey as () => string | undefined,
};

/** Concurrent runs must never reuse one another's cached readings. */
export async function runFolder(root: string, persona: string, id: string) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const runs = join(root, "runs");
  await mkdir(runs, { recursive: true, mode: 0o700 });
  return mkdtemp(join(runs, `${stamp}-${persona}-${id}-`));
}

export async function run(
  id: string,
  build: ScenarioBuilder,
  {
    personaId,
    root,
    line,
    fresh,
    speechEagerness,
    programTool,
    meter,
  }: {
    personaId: PersonaId;
    root: string;
    line: CallLine;
    fresh: boolean;
    speechEagerness: OpenAiSpeechEagerness | undefined;
    programTool?: boolean;
    /** Where the judges are noted, on either line, and what holds them to a limit. */
    meter: ReturnType<typeof meterCalls>;
  },
  stage = STAGE,
) {
  const short = meter.reached(LEAST_ROOM_USD);
  if (short) {
    console.error(`${id}: not started. ${short}`);
    return [2];
  }
  const language = languages[personaId];
  const scenario = build(sayIn(language));
  if (scenario.runsPrograms && !programTool) {
    console.error(`${id}: not started. It takes a program, so give it --program-tool.`);
    return [2];
  }
  const sittings = [scenario.typed, scenario.typedAfter];
  if (sittings.some((sitting) => sitting?.turns.some(({ files }) => files?.length))) {
    const named =
      process.env.OVERSEER_BRAIN_MODEL ||
      (await loadSelftestBrainEnv({ optional: true, walled: true })).OVERSEER_BRAIN_MODEL;
    if (isCodexBrainModel(named)) {
      console.error(
        `${id}: not started. It attaches files, which ${named ?? "her default model"} does not take.`,
      );
      return [2];
    }
  }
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
  const evidence = await runFolder(root, personaId, id);
  const shared = join(evidence, "private");
  const kept = fresh ? [] : await keptTakes(personaId, id);
  const takes = scenario.calls.map((plan, index) => {
    const take = kept[index];
    if (!take || fits(take, plan)) return take;
    console.log(`${id}: call ${index + 1} has changed since its take, so it plays from the top`);
  });
  // A hard end holds a live call to its price, and comes sooner when less is left to spend. A
  // rehearsal's voices cost next to nothing.
  let left = meter.left() - BESIDE_VOICES_USD;
  // From a whole minute: a single second is billed as a session's minimum.
  const perSecond = liveUsd(2, 60) / 60;
  const ends = scenario.calls.map(({ endsAfter, endsNoSoonerThan }) => {
    if (line !== "live" || !endsAfter) return;
    const paidFor = Math.floor(left / perSecond + 1e-6) - AFTER_END_SECONDS;
    const end = Math.max(endsNoSoonerThan ?? endsAfter, Math.min(endsAfter, paidFor));
    left -= liveUsd(2, end + AFTER_END_SECONDS);
    return end;
  });
  const planned = scenario.calls.reduce((sum, plan, index) => {
    const end = ends[index];
    return sum + (end ? end + AFTER_END_SECONDS : plannedSeconds(plan));
  }, 0);
  const reserved = line === "live" ? liveUsd(2, planned) : rehearsalUsd(planned);
  // Calls with a hard end have a highest price, which has to fit under the limit before one dials.
  const capped = ends.length > 0 && ends.every(Boolean);
  // Looked at and booked at once, so that two runs cannot both find room.
  const { over, note } = meter.alone(() => {
    const why = capped ? meter.refusal(reserved + BESIDE_VOICES_USD) : undefined;
    if (why) return { over: why };
    try {
      return { note: stage.noteCall({ line, usd: reserved, isMost: capped }) };
    } catch (error) {
      if (!(error instanceof LimitReached)) throw error;
      return { over: error.message };
    }
  });
  if (!note) {
    console.error(`${id}: not started. ${over}`);
    return [2];
  }
  if (capped) {
    const most = (reserved + BESIDE_VOICES_USD).toFixed(2);
    console.log(
      `  The scene ends after ${ends.join(" and ")} s at the latest, so at most $${most}`,
    );
  }
  const apiKey = stage.apiKey();
  if (!apiKey) throw new Error("OPENAI_API_KEY is needed");
  /** Under a limit the voices ask at the desk for each answer, as her daemon does for hers. */
  const askForVoices = async (usd: number) => {
    const room = await desk!.hold({ provider: "openai", flatUsd: usd });
    if ("why" in room) throw new LimitReached(room.why);
    // An answer is counted with the voices, so only what got none stays at the desk.
    return (unanswered?: boolean) => desk!.settle(room.id, unanswered ? null : 0);
  };
  const reader =
    line === "rehearsal"
      ? createReader(apiKey, undefined, {
          usd: 0,
          hold: meter.limitUsd === undefined ? undefined : askForVoices,
        })
      : undefined;
  const rehearsal = reader && (await stage.openLine(reader.read));
  const cost = (seconds: number) => (reader ? reader.spent.usd : liveUsd(2, seconds));
  const cut = cutter();
  let seconds = 0;
  let closed = false;
  let labHome: string | undefined;
  // Since when a call is up that nobody has hung up yet.
  let upSince: number | undefined;
  /**
   * The whole run stands still while another one writes the record of what is spent. On a call the
   * caller's cues then come late, so whoever reads it has to know.
   */
  const noticingWaits = <T>(book: () => T): T => {
    const since = Date.now();
    try {
      return book();
    } finally {
      const waited = Date.now() - since;
      if (upSince !== undefined && waited > 1_000)
        console.warn(
          `  Booking held the call up for ${(waited / 1_000).toFixed(1)} s. Read what came then with care`,
        );
    }
  };
  let watching: ReturnType<typeof setInterval> | undefined;
  // Her own model's calls, which neither voice's price covers.
  const extras = paidExtras();
  // With a limit every model call is asked for here before it is made, so that none can pass it.
  const desk =
    meter.limitUsd === undefined
      ? undefined
      : spendDesk({
          // What the run itself still holds is there for its own calls.
          left: () => meter.left(note.left()),
          changed: () => book(),
          refused: (why) => cutOff(why),
          alone: (look) => noticingWaits(() => meter.alone(look)),
        });
  /**
   * What her finished calls cost by the lab's ledger or by the desk, whichever has more, and the
   * most that those under way can.
   */
  const hers = ({ openaiUsd, otherUsd }: (typeof extras)["spent"]) => {
    const held = desk?.held();
    return {
      openaiUsd: Math.max(openaiUsd, desk?.spent.openaiUsd ?? 0) + (held?.openaiUsd ?? 0),
      otherUsd: Math.max(otherUsd, desk?.spent.otherUsd ?? 0) + (held?.otherUsd ?? 0),
    };
  };
  let lastRead = extras;
  // Set once her daemon has stopped and its ledger is read. Without that nobody knows what she cost.
  let isWhole = false;
  /** Notes what the run cost. One whose books are not whole keeps the rest of what it held. */
  const settle = (usd = cost(seconds)) =>
    note[isWhole ? "settle" : "soFar"]({ usd, seconds, ...hers(lastRead.spent) });
  /** Adds what her own model's calls have cost, as the lab's ledger has them by now. */
  const addExtras = () => {
    using ledger = labDatabase(join(labHome!, "ledger.sqlite"));
    extras.addLedger(ledger);
    lastRead = extras;
  };
  let lookedAt = 0;
  let unreadSince: number | undefined;
  /** What her ledger says by now, or said last while she writes it. */
  const readLedger = () => {
    const read = paidExtras();
    const isRead = glance(join(labHome!, "ledger.sqlite"), (ledger) => {
      read.addLedger(ledger);
      return true;
    });
    const now = Date.now();
    if (isRead) {
      lastRead = read;
      unreadSince = undefined;
    } else {
      // What she asks for goes by the desk, which counts it all the same.
      if (unreadSince === undefined || now - lookedAt > LOOKS_APART_MS) unreadSince = now;
      if (now - unreadSince > LEDGER_UNREAD_MS)
        throw new Error(`Her ledger was locked for ${Math.round((now - unreadSince) / 1_000)} s`);
    }
    lookedAt = now;
    return lastRead;
  };
  /** Books what the run has cost by now. A live call keeps its estimate until it is over. */
  const book = () => {
    const { spent } = labHome && !closed ? readLedger() : lastRead;
    noticingWaits(() =>
      note.soFar({ usd: reader ? cost(seconds) : reserved, seconds, ...hers(spent) }),
    );
  };
  /** Ends the run where it is: nothing more of hers goes out, and the line falls silent. */
  const cutOff = (why: string) => {
    if (cut.why) return;
    cut.short(why);
    clearInterval(watching);
    desk?.shut(why);
    rehearsal?.silence();
    console.log(`  CUT SHORT. ${why}`);
  };
  /** What did not ask at the desk shows in the lab's ledger, which is looked at as the run goes. */
  const watch = () => {
    try {
      book();
      // What is under way and what the run still holds is inside the limit already.
      const { openaiUsd = 0, otherUsd = 0 } = desk?.held() ?? {};
      const reached = meter.reached(-openaiUsd - otherUsd - note.left());
      if (reached) cutOff(reached);
    } catch (error) {
      // Without the books nothing holds it to its limit.
      cutOff(`What it has cost cannot be booked: ${String(error)}`);
    }
  };
  let lab: Awaited<ReturnType<typeof stage.openLab>>;
  try {
    lab = await stage.openLab({
      root,
      evidence: shared,
      personaId,
      zone,
      day: scenario.day,
      rehearsal,
      speechEagerness,
      programTool,
      refusesClaude: scenario.refusesClaude,
      spend: desk,
    });
  } catch (error) {
    desk?.close();
    await rehearsal?.close();
    // What her daemon asked for while the lab was opening is paid for, and its ledger is gone.
    settle(0);
    if (!cut.why) throw error;
    console.error("  The lab did not open after the cut:", error);
    return [2];
  }
  labHome = lab.home;
  const calls: string[] = [];
  const packets: (() => Promise<void>)[] = [];
  let typed: string | undefined;
  let typedAfter: string | undefined;
  const taken: CallTake[] = [];
  // When closing the lab had ended whatever call was still up.
  let closedAt: number | undefined;
  // Set once a run that got through has said what its voices cost.
  let voicesNoted = false;
  if (reader && !cut.why) watching = setInterval(watch, BOOK_EVERY_MS);
  /** Her calls are read from the lab's ledger first, which goes with the lab. */
  const closeLab = async () => {
    try {
      // Stopped first, so that what she asks for while it ends is booked too.
      await lab.stopWorkers().finally(addExtras);
      isWhole = true;
    } catch (error) {
      console.error("  Her own model's calls may be missing from the spend:", error);
    } finally {
      desk?.close();
      closed = true;
      // This side copied from the lab into folders of the run that the daemon never had.
      await lab.close().finally(() => blankSignIns(evidence));
    }
    closedAt = Date.now();
    // Made now that the daemon has ended, when nothing can swap what they read and write.
    for (const make of packets.splice(0)) await make();
  };
  const { keepsMemory } = scenario.day;
  /** What answered for her since a moment. A failure is said here too, so that a run can stop. */
  const brainSince = (since: number) => {
    const brain = lab.brain(since);
    for (const why of brain.failures ?? [])
      console.log(`  Her model failed: ${withoutSignIns(why)}`);
    return brain;
  };
  /** A look that breaks says nothing of her, and must not cost the evidence of a paid call. */
  const looked = <T>(look: Promise<T>) =>
    cut.of(
      look.catch((error: unknown) => {
        console.error("  A look at what she had done failed:", error);
        return undefined;
      }),
    );
  /** Types one of the sittings of the run and keeps what came of it, in a folder of its own. */
  const sitDown = async (
    name: "typed" | "typed-after",
    sitting: NonNullable<Scenario["typed"]>,
  ) => {
    const folder = join(evidence, name, "private");
    await mkdir(folder, { recursive: true });
    const began = Date.now();
    const record = await typeIt(lab, sitting, zone, cut, lab.drafts().length);
    // What a later conversation could find. The last sitting is held against it.
    const notSaved = keepsMemory && !(await looked(lab.memorySettled(record.sessionId)));
    await writeFile(
      join(folder, "typed.json"),
      JSON.stringify(
        {
          scenario: id,
          persona: personaId,
          private: scenario.private,
          ...revisionOfTheRun(),
          ...(programTool && { programTool }),
          ...record,
          brain: brainSince(began),
          ...(keepsMemory && name === "typed-after" && { saved: await lab.savedMemories() }),
          ...(notSaved && { notSaved }),
          ...(cut.why && { cutShort: cut.why }),
        } satisfies TypedRecord,
        null,
        2,
      ),
    );
    return folder;
  };
  try {
    if (scenario.typed) typed = await sitDown("typed", scenario.typed);
    for (const [index, plan] of scenario.calls.entries()) {
      if (cut.why) break;
      const own = scenario.calls.length > 1 ? join(evidence, `call-${index + 1}`) : evidence;
      const folder = join(own, "private");
      await mkdir(folder, { recursive: true });
      const take = takes[index];
      const steps = take?.opening.length ? afterOpening(plan.steps) : plan.steps;
      const since = lab.changes.length;
      await plan.before?.(lab);
      if (cut.why) break;
      const between = lab.changes.slice(since);
      const draftsBefore = lab.drafts().length;
      const end = ends[index];
      upSince = Date.now();
      const brief = `${plan.brief}\n\n${callerRole(sayIn(language))}`;
      const connecting = lab.call({
        brief,
        language,
        voice: FEMALE_PARTNER_VOICES[language],
        opening: take?.opening,
        screen: plan.screen,
      });
      const call = await (end
        ? within(CONNECT_SECONDS * 1000, "Connecting", connecting)
        : connecting);
      const start = new Date().toLocaleString("sv-SE", { timeZone: zone });
      const seen: Seen = { moments: [], quiet: [] };
      let atItsEnd = false;
      let ending: LastTurn = "finished";
      let endedByHer: number | undefined;
      let page: Awaited<ReturnType<LabCall["hangUp"]>>;
      try {
        const endsAt = end && call.startedAt + end * 1000;
        const talk = converse(lab, call, steps, take?.cues ?? [], rehearsal, endsAt, seen, cut);
        // Nothing comes back from a call that is cut short.
        const ran = await cut.of(rehearsal ? Promise.race([talk, rehearsal.failure]) : talk);
        atItsEnd = ran?.cut ?? false;
        // What stops the run says nothing about her, so it does not take the words out of her mouth.
        const stopped = atItsEnd ? endsAt : cut.at;
        if (!rehearsal && stopped) ending = await lastTurn(call, stopped);
        endedByHer = call.control.find(({ message }) => message.type === "voice_call_ended")?.at;
      } finally {
        const hangingUp = call.hangUp();
        page = await (end ? within(HANG_UP_SECONDS * 1000, "Hanging up", hangingUp) : hangingUp);
      }
      seconds += (Date.now() - call.startedAt) / 1000;
      upSince = undefined;
      let notSaved: boolean | undefined;
      // Only a call that got through says how to play it again, and what follows it.
      if (!cut.why) {
        const fromNow = takeFrom(plan, saidOn(page.trace), seen.moments);
        taken.push(take?.opening.length ? { ...fromNow, opening: take.opening } : fromNow);
        await plan.after?.(lab);
        await looked(lab.callRead(call.sessionId));
        // What comes next has to be able to find what was said on this one.
        notSaved = keepsMemory && !(await looked(lab.memorySettled(call.sessionId)));
      }
      const wavName = rehearsal
        ? undefined
        : await until("the recording", 60_000, async () =>
            (await readdir(shared)).find(
              (name) => name.startsWith(call.sessionId) && name.endsWith(".wav"),
            ),
          );
      const cards = recordedCards(call.control, call.tapped);
      const computer = await cut.of(Promise.resolve(lab.computerIdle()));
      // What she still does after a call belongs to it. Work that something else follows goes on.
      const isLast = index === scenario.calls.length - 1 && !scenario.typedAfter;
      const cardsUp = cards.filter(({ goneAt }) => goneAt === undefined).length;
      const settled = cut.why
        ? undefined
        : await looked(
            lab.settled(
              { sessionId: call.sessionId, cardsUp },
              isLast ? SETTLE_SECONDS * 1_000 : 0,
            ),
          );
      const workWentOn = lab.workWentOn.filter(({ from }) => from >= call.startedAt);
      const cues = steps.filter((step) => step.do === "cue").length;
      const givenBefore = seen.moments.filter(
        ({ step, at }) => step.startsWith("cue") && at <= (endedByHer ?? Infinity),
      ).length;
      const record = {
        line,
        brief,
        opening: take?.opening ?? [],
        scenario: id,
        persona: personaId,
        call: index + 1,
        ...revisionOfTheRun(),
        ...(programTool && { programTool }),
        ...(atItsEnd && { cutAfter: end }),
        ...(ending !== "finished" && { lastTurn: ending }),
        ...(notSaved && { notSaved }),
        ...(endedByHer !== undefined && givenBefore < cues && { endedEarly: endedByHer }),
        zone,
        start,
        startedAt: call.startedAt,
        sessionId: call.sessionId,
        assistantName: call.assistantName,
        private: scenario.private,
        shared,
        recording: wavName && join(shared, wavName),
        pageErrors: call.pageErrors,
        changedBefore: between,
        changes: lab.changes.slice(since + between.length),
        ...(cut.why && { cutShort: cut.why }),
        moments: seen.moments,
        // A silence that was still going on when the call was cut ends with it.
        quiet: seen.quiet.map(({ from, to, awaits }) => ({
          from,
          to: Math.min(to, Date.now()),
          awaits,
        })),
        recallQueries: lab.recallQueries.filter(({ at }) => at >= call.startedAt),
        notesEditedByTheDaemon: await lab.foreignEdits(),
        ...(await lab.sideband(call.startedAt)),
        ledger: lab.ledgerEvents(call.sessionId),
        brain: brainSince(call.startedAt),
        leftForHer: lab.leftForHer(),
        ...(settled !== undefined && { settled }),
        ...(workWentOn.length && { workWentOn }),
        drafts: plan.grading ? lab.drafts().slice(draftsBefore) : lab.drafts(),
        ...(plan.grading && {
          grading: plan.grading,
          messageCards: messageCards(call.control),
          screen: lab.screenUse(call.startedAt),
        }),
        cards,
        ...(plan.open && { open: plan.open, searches: lab.heldSearches() }),
        computer,
        page,
        jobs: scenario.jobs,
        failedSaves: lab.failedReminderSaves(),
        ...(scenario.jobs
          ? lab.requestsAndCalls(call.sessionId)
          : !cut.why && { calls: lab.requestsAndCalls(call.sessionId).calls }),
        approvalCards: new Set(cards.map((card) => card.id)).size,
        taps: call.tapped.size,
      };
      // The daemon still runs, and writes the folder that the evidence of a call is in.
      await labWrite(folder, "call.json", JSON.stringify(record, null, 2));
      const wav = record.recording;
      if (wav)
        packets.push(async () =>
          listenerPacket(join(own, "listener"), new Uint8Array(await readFile(wav)), {
            situation: plan.situation ?? scenario.situation,
            authority: scenario.authority,
            intendedExperience: scenario.intendedExperience,
            start,
            cut: atItsEnd,
          }),
        );
      calls.push(folder);
    }
    if (scenario.typedAfter && !cut.why)
      typedAfter = await sitDown("typed-after", scenario.typedAfter);
    clearInterval(watching);
    if (taken.length) await labWrite(shared, "take.json", JSON.stringify(taken, null, 2) + "\n");
    const brain = await readBrainEvidence(lab.home, join(lab.home, "ledger.sqlite"));
    await labWrite(shared, "brain.json", JSON.stringify(brain, null, 2));
    // The log is complete only after the daemon has stopped.
    await closeLab();
    settle();
    voicesNoted = true;
    // The limit leaves nothing for judges, and a sitting that was cut short is spoiled anyway.
    if (cut.why) return [2];
    // What follows asks models too, noted as the judges' and not the voices'. Each judge holds the
    // most it can cost, and one that does not fit is not asked. `--recheck` grades it later.
    const reports: number[] = [];
    const key = () => apiKey;
    try {
      if (typed) reports.push(await assessTyped(typed, meter.openai, key));
      for (const folder of calls) reports.push(await assess(folder, meter.openai, key));
      if (typedAfter) reports.push(await assessTyped(typedAfter, meter.openai, key));
    } catch (error) {
      if (!(error instanceof LimitReached)) throw error;
      console.log(`  Not graded: ${error.message}. --recheck grades what was kept.`);
      return [...reports, 2];
    }
    return reports;
  } catch (error) {
    if (!cut.why) throw error;
    // Nothing that follows a cut says anything about her.
    console.error("  What followed the cut failed:", error);
    return [2];
  } finally {
    clearInterval(watching);
    if (!closed) await closeLab();
    await rehearsal?.close();
    // Words asked for before the line closed are still paid for.
    await reader?.idle();
    // A rehearsal's voices are counted as they answer, also in a run that broke off. How long a
    // broken-off live run was billed is unknown: it keeps the estimate, and her own model's calls.
    // Of calls with a hard end, one that was not hung up ran at most from its dialling until the lab
    // closed, and as long again as hanging up may take. Booking no more leaves room to play them
    // again. What was used counts whole, also if it passed what was set aside.
    if (reader) settle();
    else if (!voicesNoted) {
      const up = upSince && closedAt ? (closedAt - upSince) / 1000 + HANG_UP_SECONDS : 0;
      settle(capped && closedAt ? liveUsd(2, seconds + up) : Math.max(reserved, cost(seconds)));
    }
    console.log(
      `  ${line}: ${Math.round(seconds)} s on the line, $${cost(seconds).toFixed(3)} for both voices`,
    );
    if (cut.why) {
      const why = meter.reached() ?? cut.why;
      await labWrite(evidence, "cut.json", JSON.stringify({ why }, null, 2) + "\n");
      console.log(`  CUT SHORT, and not graded: ${why}. What was kept is in ${evidence}`);
    }
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      persona: { type: "string", multiple: true, default: ["sky"] },
      scenario: { type: "string", multiple: true },
      file: { type: "string" },
      suite: { type: "boolean" },
      line: { type: "string", default: "rehearsal" },
      fresh: { type: "boolean", default: false },
      root: { type: "string", default: "/var/tmp/overseer-awareness" },
      "speech-eagerness": { type: "string" },
      "program-tool": { type: "boolean", default: false },
      list: { type: "boolean" },
      recheck: { type: "string" },
      limit: { type: "string" },
    },
  });
  if (values.list) {
    console.log(Object.keys(scenarios).join("\n"));
    process.exit();
  }
  if (values.limit !== undefined && !process.env.OVERSEER_VOICE_PURPOSE)
    throw new Error("--limit is for everything run for one OVERSEER_VOICE_PURPOSE, so set it");
  const meter = meterCalls({
    limitUsd: values.limit === undefined ? undefined : Number(values.limit),
  });
  if (values.recheck) {
    meter.allow();
    const folder = resolve(values.recheck);
    const typed = await Bun.file(join(folder, "typed.json")).exists();
    process.exit(await (typed ? assessTyped : assess)(folder, meter.openai));
  }
  const personas = values.persona as PersonaId[];
  if (!personas.every((id) => languages[id])) throw new Error("--persona takes sky or marta");
  const { line, fresh } = values;
  if (line !== "rehearsal" && line !== "live") throw new Error("--line takes rehearsal or live");
  const speechEagerness = openAiSpeechEagernessSchema.optional().parse(values["speech-eagerness"]);
  const chosen: Record<string, ScenarioBuilder> = {};
  for (const id of [...(values.suite ? suite : []), ...(values.scenario ?? [])]) {
    if (!scenarios[id]) throw new Error(`No scenario ${id}. Try --list`);
    chosen[id] = scenarios[id];
  }
  // A scenario that was never used for tuning lives outside the repository.
  if (values.file)
    chosen["held-out"] = (
      (await import(resolve(values.file))) as { default: ScenarioBuilder }
    ).default;
  if (!Object.keys(chosen).length) throw new Error("Choose --suite, --scenario or --file");
  const codes: number[] = [];
  for (const personaId of personas)
    for (const [id, build] of Object.entries(chosen)) {
      codes.push(
        ...(await run(id, build, {
          personaId,
          root: resolve(values.root),
          line,
          fresh,
          speechEagerness,
          programTool: values["program-tool"],
          meter,
        })),
      );
    }
  process.exit(exitCode(codes));
}
