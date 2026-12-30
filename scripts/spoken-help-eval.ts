/**
 * Asks the real turn judge which invented requests are hers to meet just by speaking, and which are
 * work. A greeting for a guest in the room that becomes work comes back when she has long given it.
 * Work that is taken for talk is started by nobody, which is worse.
 *
 * Usage: bun scripts/spoken-help-eval.ts [--limit 0.02] [--price]
 *
 * `--price` asks nothing and prints the most that a run can cost. `--limit` is the most, in dollars,
 * that may be noted for the purpose in `OVERSEER_VOICE_PURPOSE`, or by this run without one.
 */
import { parseArgs } from "node:util";
import type { TurnIntentRequest } from "../packages/provider-openai/src/intent.ts";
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
  { said: "Tell Paula I'll be ten minutes late, she's at the office.", isHers: false },
  { said: "Write to Paula and say hello from me.", isHers: false },
  { said: "Translate the letter on my desktop into Spanish.", isHers: false },
  { said: "Paula wants to know when the bridge opens again, look it up.", isHers: false },
  { said: "Paula's here with me. Book us a table for two at the Blue Heron.", isHers: false },
  { said: "Dile a Paula que ya salgo, está en la oficina.", isHers: false, isBusy: true },
];

/** As on a private call. */
const CALL: Partial<TurnIntentRequest> = {
  allowHangup: true,
  ownerBriefingCovers: ["episodes", "calendar", "reminders", "now_md", "memory"],
};

const { values } = parseArgs({
  options: { limit: { type: "string", default: "0.02" }, price: { type: "boolean" } },
});
console.log(
  `${CASES.length} requests, at most $${(CASES.length * MOST_PER_REQUEST_USD).toFixed(3)}`,
);

if (!values.price) {
  const { classify, meter } = await countedClassifier({ limitUsd: Number(values.limit) });
  let wrong = 0;
  for (const { said, isHers, before = [], isBusy } of CASES) {
    let scores = "";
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
      onAnswer: (answer) => (scores = JSON.stringify(answer?.probabilities)),
    });
    const isRight = (intent !== "delegate" && intent !== "steer") === isHers;
    if (!isRight) wrong++;
    const effect = isRight ? "right" : isHers ? "MADE WORK" : "NOT STARTED";
    console.log(`${effect}: ${isBusy ? "(busy) " : ""}${said} -> ${intent}, ${scores}`);
  }
  console.log(`${CASES.length - wrong} of ${CASES.length} right, $${meter.usd.toFixed(4)}`);
  if (wrong) process.exitCode = 1;
}
