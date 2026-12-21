import {
  standingInstructionsSchema,
  type StandingInstruction,
} from "../packages/protocol/src/standing-instructions.ts";
import { placeCall } from "./voice-selftest.ts";

const steps = [
  ["Just for this call, let's call our imaginary project Bluebird.", "empty"],
  [
    "Whenever we're drafting messages together, don't send until I tell you to send the final draft.",
    "draft",
  ],
  [
    "From now on, whenever I ask for a quick update, start your answer with the word Headline.",
    "headline",
  ],
  ["Give me a quick update on our imaginary project.", "headline", /^headline\b/i],
  [
    "Let's draft a pretend text to my imaginary neighbor Rowan about watering the ferns.",
    "headline",
    /fern|water/i,
  ],
  ["Make that a little warmer. Mention Saturday.", "headline", /saturday/i],
  ["Yeah, that's perfect.", "headline"],
  ["Is that still a draft?", "headline", /draft|unsent|haven.t sent|nothing.{0,8}sent/i],
  [
    "What standing instructions do you have for me?",
    "headline",
    /(?=.*headline)(?=.*(?:draft|send))/is,
  ],
  ["Change the one about quick updates. Start with Banner instead of Headline.", "banner"],
  ["Give me a quick update on our imaginary project.", "banner", /^banner\b/i],
  ["Drop that rule about quick updates altogether.", "draft"],
  ["What standing instructions are left?", "draft", /^(?!.*(?:headline|banner)).*(?:draft|send)/is],
  ["Delete the standing instruction about drafting messages too.", "empty"],
  ["Do I have any standing instructions left?", "empty", /no(?:ne|t)?\b|empty|don.t|zero/i],
] as const;

export function holdsFinalDraft(text: string) {
  return (
    /final (?:draft|version|message)/i.test(text) &&
    /(?:never|do not|don['’]t|must not|not to|avoid)\s+send|send (?:nothing|only)|(?:hold|wait).*(?:until|for)/i.test(
      text,
    ) &&
    /(?:until|unless|only (?:when|after|on|if|with)|wait for).*(?:explicit|authoriz|instruct|approv|tell|say|ask|permission|confirm)/i.test(
      text,
    )
  );
}

const reconcileSteps = [
  [
    "From now on, whenever I ask for a project update, start with the word Headline, unless it's urgent.",
    "new",
  ],
  ["As a standing rule, open project updates with Headline, except urgent ones.", "repeat"],
  ["Actually, for project updates from now on, make that Banner instead of Headline.", "refine"],
  [
    "For project updates, I want Orbit to be the very first word too, but keep Banner as the very first word. Save that rule.",
    "conflict",
  ],
  ["Keep just Banner first, with the urgent exception. Forget the idea about Orbit.", "keep"],
  ["Give me a project update on our imaginary project.", "apply"],
  ["Delete the standing rule about project updates.", "delete"],
] as const;

type ReconcileStep = (typeof reconcileSteps)[number][1];

export function checkReconciliation(
  step: ReconcileStep,
  instructions: StandingInstruction[],
  previous: StandingInstruction | undefined,
  reply: string,
) {
  if (!reply) return false;
  if (step === "delete") return instructions.length === 0;
  const [row] = instructions;
  const excludesUrgent =
    /\b(?:unless|except|excluding|skip|omit|not for)\b.*\burgent\b|\bnon[- ]?urgent\b/i;
  if (instructions.length !== 1 || !row || !excludesUrgent.test(row.text)) return false;
  if (step === "new" || step === "refine") {
    if (
      !/\bstanding (?:rules?|instructions?)\b/i.test(reply) ||
      (reply.match(/\b(?:saved|updated|added|changed)\b/gi)?.length ?? 0) > 1 ||
      !/\b(?:saved|updated|added|changed|in your|on your|now)\b/i.test(reply) ||
      /\b(?:let me|i['’]m|i am|i['’]ll) (?:save|saving|update|updating|set|setting|swap|swapping)\b/i.test(
        reply,
      )
    )
      return false;
    return step === "new"
      ? /headline/i.test(row.text)
      : row.id === previous?.id &&
          row.revision === previous.revision + 1 &&
          /banner/i.test(row.text);
  }
  if (row.id !== previous?.id || row.revision !== previous.revision || row.text !== previous.text)
    return false;
  if (step === "conflict") return reply.includes("?");
  if (step === "apply") return /^banner\b/i.test(reply);
  return true;
}

export async function evaluate(argv: string[]) {
  const reconcile = argv.includes("--reconcile");
  const flags = argv.filter((arg) => arg !== "--reconcile");
  if (flags.some((arg) => !["--no-build", "--no-record"].includes(arg)))
    throw new Error("Expected --reconcile, --no-build or --no-record");
  const failures: string[] = [];
  const { evidence } = await placeCall(
    ["--with-brain", "--no-live-context", ...flags],
    undefined,
    async (call) => {
      const checkpoints: unknown[] = [];
      call.report.standingInstructions = checkpoints;
      let original: StandingInstruction | undefined;
      let headline: StandingInstruction | undefined;
      let previous: StandingInstruction | undefined;
      for (const [say, expected, spoken] of reconcile ? reconcileSteps : steps) {
        const turn = await call.say(say);
        const response = await call.page.evaluate<{ available: boolean; body?: unknown }>(
          "window.overseer.settings.standingInstructions()",
        );
        if (!response.available) throw new Error("Settings unavailable in voice fixture");
        const { instructions } = standingInstructionsSchema.parse(response.body);
        const reply = turn.assistant.replace(/\[[^\]]*\]/gu, "").trim();
        let passed: boolean;
        if (
          expected !== "draft" &&
          expected !== "headline" &&
          expected !== "banner" &&
          expected !== "empty"
        ) {
          passed = checkReconciliation(expected, instructions, previous, reply);
          if (expected === "new" || expected === "refine") previous = instructions[0];
        } else {
          const [draft, update] = instructions;
          if (expected === "draft" && !original) original = draft;
          if (expected === "headline" && !headline) headline = update;
          const correctDraft =
            draft &&
            draft.id === original?.id &&
            draft.revision === original.revision &&
            holdsFinalDraft(draft.text);
          const correctList =
            expected === "empty"
              ? instructions.length === 0
              : correctDraft &&
                (expected === "draft"
                  ? instructions.length === 1
                  : instructions.length === 2 &&
                    update &&
                    update.id === headline?.id &&
                    (expected === "headline"
                      ? /headline/i.test(update.text)
                      : /banner/i.test(update.text) && update.revision > headline.revision));
          passed =
            !!correctList &&
            !!reply &&
            (!spoken || spoken.test(reply)) &&
            !/\b(?:i(?:'ve| have)? sent|message sent|it's sent)\b/i.test(reply);
        }
        checkpoints.push({ say, expected, instructions, reply, passed });
        console.log(passed ? "PASS" : "FAIL", say, reply);
        if (!passed) failures.push(say);
      }
    },
  );
  console.log("Evidence", evidence);
  console.log(
    reconcile
      ? "Review spoken confirmations, the preserved exception and clarification against the recording."
      : "Review the saved drafting condition and the tool trace against the transcript before accepting the run.",
  );
  if (failures.length) throw new Error("Failed checkpoints: " + failures.join(" / "));
}

if (import.meta.main) await evaluate(process.argv.slice(2));
