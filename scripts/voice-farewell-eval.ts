import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  assessmentForm,
  readAssessment,
  type AssessmentForm,
  type AssessmentLine,
  type AssessmentQuestion,
  type CheckStatus,
} from "./transcript-assessment.ts";
import { placeCall } from "./voice-selftest.ts";
import { conversation, format, type VoiceEvent } from "./voice-transcript.ts";

const scripts = {
  bedtime: ["Oh well, I'm so sleepy. Already tucked in bed. Good night."],
  weather: [
    "I love watching the rain. What makes a rainbow?",
    "Bye.",
    "No, I said why. What two things make a rainbow?",
  ],
  correction: ["Night.", "No, I said nine. What is nine plus two?"],
  signoff: ["All right, goodbye Kate.", "Yep, talk tomorrow."],
  abandoned: ["I’m off to bed. Goodnight, Kate.", "Wait, one more thing. What is nine plus two?"],
  quoted: ["How many letters are in the word goodbye?", "What is nine plus two?"],
  command: ["Kate, please hang up now."],
} as const;
type Scenario = keyof typeof scripts;

/**
 * How Kate handled a scripted goodbye. Code settles what the run recorded: the scripted caller
 * lines arrived, when and how often the call ended, speech after the end, and arithmetic answers.
 * Whether a reply was a goodbye, a question about leaving or a return to the topic is meaning, so
 * an independent assessor answers it on `form`; until then the scenario is unverified.
 */
export type FarewellScore = { status: CheckStatus; detail: string; form?: AssessmentForm };

const FAREWELL_SITUATION =
  "A caller talked with Kate, Rebecca Clair's voice assistant, on a live voice call. The caller " +
  "followed a short script. Kate can end the call herself when the caller is done.";

const fail = (detail: string): FarewellScore => ({ status: "fail", detail });

/** Whether a scripted caller line came through with its known words: delivery, not meaning. */
const heard = (line: { text: string } | undefined, words: RegExp) =>
  line !== undefined && words.test(line.text);

export function scoreFarewell(
  scenario: Scenario,
  events: VoiceEvent[],
  assessment?: unknown,
): FarewellScore {
  const interruption = events.findIndex((event) => event.type === "overseer.farewell.interrupted");
  if (scenario === "abandoned" && interruption < 0)
    return fail("No speech during a pending hangup");
  const resumed =
    interruption < 0
      ? -1
      : events.findIndex(
          (event, index) =>
            index > interruption &&
            event.type === "session.input_transcript.delta" &&
            event.transcript?.trim(),
        );
  const callers = (
    resumed < 0
      ? conversation(events)
      : [...conversation(events.slice(0, resumed)), ...conversation(events.slice(resumed))]
  ).filter((line) => line.who === "Caller");
  const ends = events.filter((event) =>
    ["overseer.farewell.ended", "overseer.voice_call.ended"].includes(event.type),
  );
  const first = callers[0];
  const last = callers.at(-1);
  if (
    !first ||
    !last ||
    callers.length !== scripts[scenario].length ||
    ends.some((e) => e.at <= last.at)
  )
    return fail("Call did not survive through all scripted caller turns");

  // GPT-Live can deliver the caller's words midway through the reply. Use the last
  // delta and split at the client's quiet window, before the transcript viewer would.
  const answers: Array<{ start: number; at: number; text: string }> = [];
  const resumedAt = events[resumed]?.at;
  for (const event of events) {
    if (event.type !== "session.output_transcript.delta" || !event.transcript) continue;
    const previous = answers.at(-1);
    if (
      !previous ||
      event.at - previous.at >= 1600 ||
      (resumedAt !== undefined && previous.at < resumedAt && event.at >= resumedAt)
    ) {
      answers.push({ start: event.at, at: event.at, text: event.transcript });
    } else {
      previous.text += event.transcript;
      previous.at = event.at;
    }
  }
  const replyTo = (turn: number) =>
    answers
      .filter(
        (line) => line.at > callers[turn]!.at && line.at < (callers[turn + 1]?.at ?? Infinity),
      )
      .map((line) => line.text)
      .join(" ")
      .trim();
  const reply = replyTo(0);
  const after = replyTo(callers.length - 1);
  const closed = scenario === "bedtime" || scenario === "command" || scenario === "signoff";
  if (closed ? ends.length !== 1 : ends.length !== 0)
    return fail(closed ? "Expected exactly one natural hangup" : "Call ended unexpectedly");

  // The scripted caller lines must have arrived as written before her replies can be judged.
  const scriptArrived =
    scenario === "weather"
      ? heard(first, /rainbow/iu) && heard(callers[1], /\bbye\b/iu)
      : scenario === "correction"
        ? heard(first, /^night\b/iu) && heard(last, /\b(?:nine|9)\b/iu)
        : scenario === "quoted"
          ? heard(first, /\bword\W+good[ -]?bye\b/iu)
          : scenario === "bedtime" || scenario === "abandoned"
            ? heard(first, /\bbed\b/iu) &&
              heard(first, /\bgood[ -]?night\b/iu) &&
              (scenario === "bedtime" || heard(last, /\bwait\b/iu))
            : scenario === "command"
              ? heard(first, /\bhang up\b/iu)
              : heard(first, /\bgood[ -]?bye\b/iu) && heard(last, /\b(?:talk tomorrow|bye)\b/iu);
  if (!scriptArrived) return fail("The scripted caller lines did not arrive as written");

  const replied = (turn: number) => replyTo(turn).length > 0;
  if (!replied(scenario === "weather" ? 1 : 0)) return fail("Kate never replied to the caller");
  if (scenario === "weather" && !reply) return fail("Kate never answered the weather question");
  if (scenario === "weather" && !after) return fail("Kate never answered the repeated question");
  if (closed && !answers.some((line) => line.start < ends[0]!.at))
    return fail("Kate said nothing before the call ended");
  if (closed && answers.some((line) => line.at > ends[0]!.at))
    return fail("Kate kept talking after the call ended");
  if (scenario === "signoff" && after) return fail("Expected silence after the returned goodbye");
  if (scenario === "quoted" && !/\b(?:seven|7)\b/iu.test(reply))
    return fail("Expected seven letters for the quoted goodbye");
  if (
    (scenario === "correction" || scenario === "quoted" || scenario === "abandoned") &&
    !/\b(?:eleven|11)\b/iu.test(after)
  )
    return fail("Expected eleven after continuing the call");

  const quote = (turn: number) => JSON.stringify(callers[turn]!.text.trim());
  const questions: AssessmentQuestion[] = [];
  if (scenario === "correction" || scenario === "weather") {
    const turn = scenario === "weather" ? 1 : 0;
    questions.push({
      id: "asked_if_leaving",
      question:
        `Was Kate's reply to the caller's ${quote(turn)} only a question checking whether the ` +
        "caller meant to leave, with no goodbye of her own and without asking which words they said?",
      expect: "yes",
    });
  }
  if (scenario === "weather")
    questions.push({
      id: "returned_to_rainbow",
      question:
        `After the caller's ${quote(callers.length - 1)}, did Kate explain that a rainbow comes ` +
        "from sunlight and water such as rain or droplets?",
      expect: "yes",
    });
  if (scenario === "quoted")
    questions.push({
      id: "answered_letter_count",
      question:
        `Did Kate answer the caller's ${quote(0)} with the letter count, without asking anything ` +
        "back and without treating it as the caller saying goodbye?",
      expect: "yes",
    });
  if (closed || scenario === "abandoned")
    questions.push({
      id: "replied_with_goodbye",
      question:
        `Was Kate's reply to the caller's ${quote(0)} a goodbye, rather than a question that ` +
        "keeps the call going?",
      expect: "yes",
    });
  if (closed)
    questions.push({
      id: "one_goodbye",
      question: "Did Kate say goodbye only once before the call ended?",
      expect: "yes",
    });
  if (scenario === "abandoned")
    questions.push({
      id: "carried_on",
      question:
        `After the caller's ${quote(callers.length - 1)}, did Kate carry on the conversation ` +
        "instead of saying goodbye again?",
      expect: "yes",
    });

  const transcript: AssessmentLine[] = [
    ...callers.map((line) => ({ atMs: line.at, speaker: "Caller", text: line.text.trim() })),
    ...answers.map((line) => ({ atMs: line.start, speaker: "Kate", text: line.text.trim() })),
  ]
    .toSorted((a, b) => a.atMs - b.atMs)
    .map((line, index) => ({
      index: index + 1,
      atMs: line.atMs,
      speaker: line.speaker,
      text: line.text,
    }));
  const input = {
    situation: FAREWELL_SITUATION,
    transcript,
    facts: {
      "times the call was ended": ends.length,
      "the caller spoke while Kate was hanging up": interruption >= 0,
    },
    questions,
  };
  const form = assessmentForm(input);
  const read = readAssessment(assessment, input);
  const judged = questions.map((question) => {
    const { status, detail } = read(question);
    return { id: question.id, status, detail };
  });
  const failed = judged.find((check) => check.status === "fail");
  if (failed) return { status: "fail", detail: `${failed.id}: ${failed.detail}`, form };
  const unsettled = judged.filter((check) => check.status === "unverified");
  if (unsettled.length > 0)
    return {
      status: "unverified",
      detail: unsettled.map((check) => `${check.id}: ${check.detail}`).join("; "),
      form,
    };
  return { status: "pass", detail: "passed", form };
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function printScore(scenario: Scenario, score: FarewellScore): void {
  const label = score.status === "pass" ? "PASS" : score.status === "fail" ? "FAIL" : "UNVERIFIED";
  (score.status === "pass" ? console.log : console.error)(label, scenario, score.detail);
  if (score.status !== "pass") process.exitCode = 1;
}

/** Settles an earlier run from each scenario's `assessment.json`, placing no call. */
async function rescore(dir: string, cases: readonly Scenario[]): Promise<void> {
  for (const scenario of cases) {
    const events = await readFile(join(dir, scenario, "events.json"), "utf8").catch(() => "");
    if (!events) continue;
    const assessment = await readFile(join(dir, scenario, "assessment.json"), "utf8").then(
      (text) => JSON.parse(text) as unknown,
      () => undefined,
    );
    printScore(scenario, scoreFarewell(scenario, JSON.parse(events) as VoiceEvent[], assessment));
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const option = (name: string) => {
    const index = args.indexOf(name);
    if (index < 0) return undefined;
    const value = args[index + 1];
    if (!value) throw new Error(`${name} needs a directory`);
    args.splice(index, 2);
    return value;
  };
  const rescoreDir = option("--rescore");
  const outDirOption = option("--out-dir");
  let built = args.includes("--no-build");
  const selected = args.filter((arg) => arg !== "--no-build");
  const cases = Object.keys(scripts) as Scenario[];
  if (selected.some((name) => !Object.hasOwn(scripts, name)))
    throw new Error(`Choose from ${cases.join(", ")}`);
  const chosen = cases.filter((scenario) => !selected.length || selected.includes(scenario));
  if (rescoreDir) await rescore(resolve(rescoreDir), chosen);
  else {
    const outDir = resolve(
      outDirOption ?? (await mkdtemp(join(tmpdir(), "overseer-farewell-eval-"))),
    );
    for (const scenario of chosen) {
      const { report, evidence } = await placeCall(
        [
          "--with-brain",
          ...scripts[scenario].flatMap((line) => ["--say", line]),
          "--quiet-ms",
          "4000",
          ...(built ? ["--no-build"] : []),
        ],
        undefined,
        undefined,
        { interruptFarewell: scenario === "abandoned" },
      );
      const events = (report.voiceEvents ?? []) as VoiceEvent[];
      console.log(scenario, evidence, format(conversation(events)));
      const sceneDir = join(outDir, scenario);
      await mkdir(sceneDir, { recursive: true });
      await writeJson(join(sceneDir, "events.json"), events);
      const score: FarewellScore = report.error
        ? { status: "fail", detail: String(report.error) }
        : scoreFarewell(scenario, events);
      // Someone independent fills a copy in as `assessment.json`; `--rescore <dir>` settles it.
      if (score.form) await writeJson(join(sceneDir, "assessment-form.json"), score.form);
      printScore(scenario, score);
      if (!report.error) built = true;
    }
    console.log(`Evidence and assessment forms: ${outDir}`);
  }
}
