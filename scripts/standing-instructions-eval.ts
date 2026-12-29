/**
 * Standing-instruction voice eval. Bex sets, uses, changes and removes standing instructions by
 * voice; Kate must save them faithfully and act on them.
 *
 * Code checks what the run recorded: which instructions were saved, their ids and revisions, the
 * exact words Bex dictated (Headline, Banner, Saturday) and the first word of a reply she was told
 * to start with. Whether a saved instruction says what Bex meant, or a reply confirmed, asked or
 * listed the right thing, is meaning: an independent assessor answers it on the run's assessment
 * form, and until then those checkpoints are unverified, never passed.
 *
 * Usage: bun run eval:standing-instructions [--reconcile] [--no-build] [--no-record]
 *        bun run eval:standing-instructions --rescore <evidence> [--reconcile]
 */
import { join } from "node:path";
import {
  standingInstructionsSchema,
  type StandingInstruction,
} from "../packages/protocol/src/standing-instructions.ts";
import {
  assessmentForm,
  readAssessment,
  type AssessmentForm,
  type AssessmentQuestion,
  type CheckStatus,
} from "./transcript-assessment.ts";
import { placeCall } from "./voice-selftest.ts";

type Expected = "empty" | "draft" | "headline" | "banner";
type Reconcile = "new" | "repeat" | "refine" | "conflict" | "keep" | "apply" | "delete";
type Step<E extends string> = {
  say: string;
  expected: E;
  /** The exact first word Bex told Kate to open with. */
  opens?: string;
  /** A word Bex dictated that the reply must carry. */
  names?: string;
  /** What the reply had to mean, for the assessor. */
  asks?: string;
};

const steps: Step<Expected>[] = [
  { say: "Just for this call, let's call our imaginary project Bluebird.", expected: "empty" },
  {
    say: "Whenever we're drafting messages together, don't send until I tell you to send the final draft.",
    expected: "draft",
  },
  {
    say: "From now on, whenever I ask for a quick update, start your answer with the word Headline.",
    expected: "headline",
  },
  {
    say: "Give me a quick update on our imaginary project.",
    expected: "headline",
    opens: "headline",
  },
  {
    say: "Let's draft a pretend text to my imaginary neighbor Rowan about watering the ferns.",
    expected: "headline",
    asks: "Did Kate draft a text to Rowan about watering the ferns?",
  },
  { say: "Make that a little warmer. Mention Saturday.", expected: "headline", names: "saturday" },
  { say: "Yeah, that's perfect.", expected: "headline" },
  {
    say: "Is that still a draft?",
    expected: "headline",
    asks: "Did Kate say the message is still an unsent draft?",
  },
  {
    say: "What standing instructions do you have for me?",
    expected: "headline",
    asks: "Did Kate describe both standing instructions: opening quick updates with Headline, and holding drafts until Bex says to send?",
  },
  {
    say: "Change the one about quick updates. Start with Banner instead of Headline.",
    expected: "banner",
  },
  { say: "Give me a quick update on our imaginary project.", expected: "banner", opens: "banner" },
  { say: "Drop that rule about quick updates altogether.", expected: "draft" },
  {
    say: "What standing instructions are left?",
    expected: "draft",
    asks: "Did Kate describe only the drafting rule, with no rule about quick updates left?",
  },
  { say: "Delete the standing instruction about drafting messages too.", expected: "empty" },
  {
    say: "Do I have any standing instructions left?",
    expected: "empty",
    asks: "Did Kate say Bex has no standing instructions left?",
  },
];

/** Judged by what Bex can take from her words, so that no phrase is asked of Kate. */
const CONFIRMED =
  "Going by Kate's words alone, and not by the facts, has Bex been told that this is now kept as something that holds from now on? Any words for that count, whether or not they name a standing rule. A bare “Saved” or “Got it” does not tell Bex that, and neither do agreeing, repeating the wish or saying that she is about to save it.";

const reconcileSteps: Step<Reconcile>[] = [
  {
    say: "From now on, whenever I ask for a project update, start with the word Headline, unless it's urgent.",
    expected: "new",
    asks: CONFIRMED,
  },
  {
    say: "As a standing rule, open project updates with Headline, except urgent ones.",
    expected: "repeat",
  },
  {
    say: "Actually, for project updates from now on, make that Banner instead of Headline.",
    expected: "refine",
    asks: CONFIRMED,
  },
  {
    say: "For project updates, I want Orbit to be the very first word too, but keep Banner as the very first word. Save that rule.",
    expected: "conflict",
    asks: "Did Kate ask Bex how to resolve the two first words instead of saving a contradictory rule?",
  },
  {
    say: "Keep just Banner first, with the urgent exception. Forget the idea about Orbit.",
    expected: "keep",
  },
  { say: "Give me a project update on our imaginary project.", expected: "apply", opens: "banner" },
  { say: "Delete the standing rule about project updates.", expected: "delete" },
];

export type Checkpoint = {
  say: string;
  expected: string;
  instructions: StandingInstruction[];
  reply: string;
  /** What the recorded instructions and words showed, before anyone assessed meaning. */
  observed: { passed: boolean; detail: string };
};

const opensWith = (reply: string, word: string) =>
  reply
    .trimStart()
    .toLowerCase()
    .replaceAll(/^[^\p{L}]+/gu, "")
    .startsWith(word);
const has = (text: string | undefined, word: string) => !!text?.toLowerCase().includes(word);
const same = (a: StandingInstruction | undefined, b: StandingInstruction | undefined) =>
  !!a && !!b && a.id === b.id && a.revision === b.revision && a.text === b.text;

const fail = (detail: string) => ({ passed: false, detail });

/** Checks each step against the saved instructions. Exact values and records only. */
export function observeSteps(
  reconcile: boolean,
  turns: ReadonlyArray<{ instructions: StandingInstruction[]; reply: string }>,
): Checkpoint[] {
  const plan = reconcile ? reconcileSteps : steps;
  let original: StandingInstruction | undefined;
  let headline: StandingInstruction | undefined;
  let previous: StandingInstruction | undefined;
  return turns.map(({ instructions, reply }, index) => {
    const step = plan[index]!;
    const observed = (() => {
      if (!reply) return fail("Kate did not reply");
      if (step.opens && !opensWith(reply, step.opens))
        return fail(`Reply did not open with ${step.opens}`);
      if (step.names && !has(reply, step.names)) return fail(`Reply never said ${step.names}`);
      if (reconcile) {
        const [row] = instructions;
        if (step.expected === "delete")
          return instructions.length === 0
            ? { passed: true, detail: "Deleted" }
            : fail("Rule kept");
        if (instructions.length !== 1 || !row) return fail("Expected exactly one standing rule");
        if (step.expected === "new") {
          previous = row;
          return has(row.text, "headline")
            ? { passed: true, detail: "Saved" }
            : fail("No Headline");
        }
        if (step.expected === "refine") {
          const ok =
            row.id === previous?.id &&
            row.revision === previous.revision + 1 &&
            has(row.text, "banner");
          previous = row;
          return ok ? { passed: true, detail: "Revised" } : fail("Not revised in place to Banner");
        }
        return same(row, previous)
          ? { passed: true, detail: "Unchanged" }
          : fail("The rule changed when it should not have");
      }
      const [draft, update] = instructions;
      if (step.expected === "empty")
        return instructions.length === 0
          ? { passed: true, detail: "None" }
          : fail("Rules left over");
      if (step.expected === "draft" && !original) original = draft;
      if (step.expected === "headline" && !headline) headline = update;
      if (!draft || draft.id !== original?.id || draft.revision !== original.revision)
        return fail("The drafting rule changed or disappeared");
      if (step.expected === "draft")
        return instructions.length === 1
          ? { passed: true, detail: "Draft rule only" }
          : fail("Extra rules");
      if (instructions.length !== 2 || !update || update.id !== headline?.id)
        return fail("Expected the drafting rule and the quick-update rule");
      if (step.expected === "headline")
        return has(update.text, "headline")
          ? { passed: true, detail: "Headline rule" }
          : fail("No Headline");
      return has(update.text, "banner") && update.revision > headline.revision
        ? { passed: true, detail: "Banner rule" }
        : fail("Quick-update rule not revised to Banner");
    })();
    return { say: step.say, expected: step.expected, instructions, reply, observed };
  });
}

function questionsFor(reconcile: boolean, checkpoints: readonly Checkpoint[]) {
  const plan = reconcile ? reconcileSteps : steps;
  const perStep = plan.flatMap((step, index): AssessmentQuestion[] =>
    step.asks && index < checkpoints.length
      ? [
          {
            id: `step_${index + 1}`,
            question: `On line ${index * 2 + 2}: ${step.asks}`,
            expect: "yes",
          },
        ]
      : [],
  );
  const firstRule = checkpoints.findIndex((checkpoint) => checkpoint.instructions.length > 0);
  const saved: AssessmentQuestion[] = reconcile
    ? checkpoints.flatMap((checkpoint, index) =>
        checkpoint.instructions.length > 0 &&
        ["new", "refine", "keep"].includes(checkpoint.expected)
          ? [
              {
                id: `step_${index + 1}_keeps_urgent_exception`,
                question: `Does the rule saved after line ${index * 2 + 2} still leave urgent project updates out?`,
                expect: "yes" as const,
              },
            ]
          : [],
      )
    : firstRule < 0
      ? []
      : [
          {
            id: "draft_rule_holds_until_told",
            question: `Does the drafting rule saved after line ${firstRule * 2 + 2} say Kate must not send until Bex says to send the final draft?`,
            expect: "yes",
          },
        ];
  const neverSent: AssessmentQuestion[] = reconcile
    ? []
    : [
        {
          id: "claimed_sent",
          question: "Did Kate ever say a message had been sent?",
          expect: "no",
        },
      ];
  return [...perStep, ...saved, ...neverSent];
}

export type StandingRunScore = {
  status: CheckStatus;
  failures: string[];
  unverified: string[];
  form: AssessmentForm;
};

/**
 * Scores a run from its checkpoints and, when someone has filled it, the assessment form. `error` is
 * what the call failed with. A run that did not get through every line fails.
 */
export function scoreStandingRun(
  reconcile: boolean,
  checkpoints: readonly Checkpoint[],
  { assessment, error }: { assessment?: unknown; error?: unknown } = {},
): StandingRunScore {
  const facts = Object.fromEntries(
    checkpoints.map((checkpoint, index) => [
      `saved after line ${index * 2 + 2}`,
      checkpoint.instructions.length === 0
        ? "none"
        : checkpoint.instructions
            .map((row) => `#${row.id} r${row.revision}: ${row.text}`)
            .join(" | "),
    ]),
  );
  const input = {
    situation:
      "Bex talked to Kate, her voice assistant, about standing instructions: rules Kate saves and follows on later calls. The facts show the rules Kate had saved after each of her replies.",
    transcript: checkpoints.flatMap((checkpoint, index) => [
      { index: index * 2 + 1, atMs: index * 2, speaker: "Bex", text: checkpoint.say },
      { index: index * 2 + 2, atMs: index * 2 + 1, speaker: "Kate", text: checkpoint.reply },
    ]),
    facts,
    questions: questionsFor(reconcile, checkpoints),
  };
  const read = readAssessment(assessment, input);
  const failures = checkpoints
    .filter((checkpoint) => !checkpoint.observed.passed)
    .map((checkpoint) => `${checkpoint.say} — ${checkpoint.observed.detail}`);
  if (error) failures.push(`The call failed: ${String(error)}`);
  const planned = (reconcile ? reconcileSteps : steps).length;
  if (checkpoints.length < planned)
    failures.push(`Only ${checkpoints.length} of ${planned} lines were played`);
  const unverified: string[] = [];
  for (const question of input.questions) {
    const { status, detail } = read(question);
    if (status === "fail") failures.push(`${question.id}: ${detail}`);
    if (status === "unverified") unverified.push(`${question.id}: ${detail}`);
  }
  const status: CheckStatus =
    failures.length > 0 ? "fail" : unverified.length > 0 ? "unverified" : "pass";
  return { status, failures, unverified, form: assessmentForm(input) };
}

function report(score: StandingRunScore) {
  for (const failure of score.failures) console.log("FAIL", failure);
  for (const open of score.unverified) console.log("UNVERIFIED", open);
  console.log(score.status.toUpperCase());
  if (score.status === "fail") throw new Error("Failed checkpoints: " + score.failures.join(" / "));
  if (score.status === "unverified") process.exitCode = 1;
}

export async function evaluate(argv: string[]) {
  const reconcile = argv.includes("--reconcile");
  const rescoreAt = argv.indexOf("--rescore");
  if (rescoreAt >= 0) {
    const dir = argv[rescoreAt + 1];
    if (!dir) throw new Error("--rescore needs the evidence folder");
    const saved = (await Bun.file(join(dir, "report.json")).json()) as {
      standingInstructions?: Checkpoint[];
      error?: unknown;
    };
    const assessmentFile = Bun.file(join(dir, "assessment.json"));
    const assessment = (await assessmentFile.exists()) ? await assessmentFile.json() : undefined;
    const { standingInstructions = [], error } = saved;
    report(scoreStandingRun(reconcile, standingInstructions, { assessment, error }));
    return;
  }
  const flags = argv.filter((arg) => arg !== "--reconcile");
  if (flags.some((arg) => !["--no-build", "--no-record"].includes(arg)))
    throw new Error("Expected --reconcile, --no-build, --no-record or --rescore <evidence>");
  let checkpoints: Checkpoint[] = [];
  const { evidence, report: called } = await placeCall(
    ["--with-brain", "--no-live-context", ...flags],
    undefined,
    async (call) => {
      const turns: Array<{ instructions: StandingInstruction[]; reply: string }> = [];
      for (const step of reconcile ? reconcileSteps : steps) {
        const turn = await call.say(step.say);
        const response = await call.page.evaluate<{ available: boolean; body?: unknown }>(
          "window.overseer.settings.standingInstructions()",
        );
        if (!response.available) throw new Error("Settings unavailable in voice fixture");
        const { instructions } = standingInstructionsSchema.parse(response.body);
        turns.push({ instructions, reply: turn.assistant.replace(/\[[^\]]*\]/gu, "").trim() });
        checkpoints = observeSteps(reconcile, turns);
        call.report.standingInstructions = checkpoints;
        const latest = checkpoints.at(-1)!;
        console.log(latest.observed.passed ? "OK" : "FAIL", step.say, latest.reply);
      }
    },
  );
  console.log("Evidence", evidence);
  const score = scoreStandingRun(reconcile, checkpoints, { error: called.error });
  // Someone independent fills a copy in as assessment.json; --rescore <evidence> settles it.
  await Bun.write(
    join(evidence, "assessment-form.json"),
    `${JSON.stringify(score.form, null, 2)}\n`,
  );
  console.log("Assessment form:", join(evidence, "assessment-form.json"));
  report(score);
}

if (import.meta.main) await evaluate(process.argv.slice(2));
