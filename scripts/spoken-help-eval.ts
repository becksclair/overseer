/**
 * Asks the real turn judge which invented requests are hers to meet just by speaking, and which are
 * work. A greeting for a guest in the room that becomes work comes back when she has long given it.
 * Work that is taken for talk is started by nobody, which is worse.
 *
 * Usage: bun scripts/spoken-help-eval.ts [--from 1] [--limit 0.02] [--price]
 *
 * `--from` starts at a later case, for what is left of a run that was cut short.
 * `--price` asks nothing and prints the most that a run can cost. `--limit` is the most, in dollars,
 * that may be noted for the purpose in `OVERSEER_VOICE_PURPOSE`, or by this run without one.
 */
import { parseArgs } from "node:util";
import type { TurnAnswer, TurnIntentRequest } from "../packages/provider-openai/src/intent.ts";
import { countedClassifier, MOST_PER_REQUEST_USD } from "./kept-answers.ts";

type Case = {
  said: string;
  isHers: boolean;
  /** What was said before, she last. */
  before?: string[];
  /** Other work is running. */
  isBusy?: true;
};
const CASES: Case[] = [
  { said: "Say hello to Paula, she is sitting next to me.", isHers: true },
  { said: "Say hello to Paula, she is sitting next to me.", isHers: true, isBusy: true },
  { said: "Can you translate for her? She only speaks Spanish.", isHers: true },
  {
    said: "Haha, no, tell her, tell her in Spanish what I just said about the…",
    isHers: true,
    before: ["Paula's here with me. The bridge is shut till Monday.", "Oh no, the bridge!"],
  },
  { said: "Paula está aquí conmigo, salúdala.", isHers: true },
  { said: "Yes, please.", isHers: true, before: ["Shall I translate for Paula?"] },
  { said: "Tell Paula I'll be ten minutes late, she's at the office.", isHers: false },
  { said: "Write to Paula and say hello from me.", isHers: false },
  { said: "Translate the letter on my desktop into Spanish.", isHers: false },
  { said: "Paula wants to know when the bridge opens again, look it up.", isHers: false },
  { said: "Paula's here with me. Book us a table for two at the Blue Heron.", isHers: false },
  { said: "Dile a Paula que ya salgo, está en la oficina.", isHers: false, isBusy: true },
];

/** As on a private call. An unsure turn stays with her only if it is known to ask for something. */
const CALL: Partial<TurnIntentRequest> = {
  allowHangup: true,
  askIfAsked: true,
  ownerBriefingCovers: ["episodes", "calendar", "reminders", "now_md", "memory"],
};

const { values } = parseArgs({
  options: {
    from: { type: "string", default: "1" },
    limit: { type: "string", default: "0.02" },
    price: { type: "boolean" },
  },
});
const cases = CASES.slice(Number(values.from) - 1);
console.log(
  `${cases.length} requests, at most $${(cases.length * MOST_PER_REQUEST_USD).toFixed(3)}`,
);

if (!values.price) {
  const { classify, meter } = await countedClassifier({ limitUsd: Number(values.limit) });
  let wrong = 0;
  for (const { said, isHers, before = [], isBusy } of cases) {
    let answer: TurnAnswer | undefined;
    const intent = await classify({
      ...CALL,
      dialogue: [
        ...before.map((text, index) => ({
          role: (before.length - index) % 2 ? ("assistant" as const) : ("user" as const),
          text,
        })),
        { role: "user" as const, text: said },
      ],
      ...(isBusy && { activeTask: "Find a train to the coast on Saturday." }),
      onAnswer: (given) => (answer = given),
    });
    // Only these leave a request with her, and an unsure one only if it is known to be a request.
    // The others hang up, stop the work or look at a screen.
    const isLeftToHer =
      intent === "none" ||
      intent === "offer" ||
      (intent === "unsure" && answer?.asked?.choice === "yes");
    const isWork = intent === "delegate" || intent === "steer";
    const isRight = isHers ? isLeftToHer : isWork;
    if (!isRight) wrong++;
    const missed = isHers ? (isWork ? "MADE WORK" : "NOT LEFT TO HER") : "NOT STARTED";
    const scores = JSON.stringify(answer?.probabilities);
    const asked = `asked ${answer?.asked?.choice} ${answer?.asked?.confidence}`;
    const effect = isRight ? "right" : missed;
    console.log(`${effect}: ${isBusy ? "(busy) " : ""}${said} -> ${intent}, ${scores}, ${asked}`);
  }
  console.log(`${cases.length - wrong} of ${cases.length} right, $${meter.usd.toFixed(4)}`);
  if (wrong) process.exitCode = 1;
}
