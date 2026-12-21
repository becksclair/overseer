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

export async function evaluate(argv: string[]) {
  if (argv.some((arg) => !["--no-build", "--no-record"].includes(arg)))
    throw new Error("Expected --no-build or --no-record");
  const failures: string[] = [];
  const { evidence } = await placeCall(
    ["--with-brain", "--no-live-context", ...argv],
    undefined,
    async (call) => {
      const checkpoints: unknown[] = [];
      call.report.standingInstructions = checkpoints;
      let original: StandingInstruction | undefined;
      let headline: StandingInstruction | undefined;
      for (const [say, expected, spoken] of steps) {
        const turn = await call.say(say);
        const response = await call.page.evaluate<{ available: boolean; body?: unknown }>(
          "window.overseer.settings.standingInstructions()",
        );
        if (!response.available) throw new Error("Settings unavailable in voice fixture");
        const { instructions } = standingInstructionsSchema.parse(response.body);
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
        const reply = turn.assistant.replace(/\[[^\]]*\]/gu, "").trim();
        const passed =
          !!correctList &&
          !!reply &&
          (!spoken || spoken.test(reply)) &&
          !/\b(?:i(?:'ve| have)? sent|message sent|it's sent)\b/i.test(reply);
        checkpoints.push({ say, expected, instructions, reply, passed });
        console.log(passed ? "PASS" : "FAIL", say, reply);
        if (!passed) failures.push(say);
      }
    },
  );
  console.log("Evidence", evidence);
  console.log(
    "Review the saved drafting condition and the tool trace against the transcript before accepting the run.",
  );
  if (failures.length) throw new Error("Failed checkpoints: " + failures.join(" / "));
}

if (import.meta.main) await evaluate(process.argv.slice(2));
