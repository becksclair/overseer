/**
 * Asks the real turn judge which invented requests are hers to meet just by speaking, and which are
 * work. A greeting for a guest in the room that becomes work comes back when she has long given it.
 * Work that is taken for talk is started by nobody, which is worse.
 *
 * On 30 December 2026 all 14 came out right. What is hers got 0.86 or more for `none`, and work 0.94 or
 * more for work. Only the yes to her offer to translate was unsure (`delegate` 0.48, `none` 0.45), which
 * leaves it with her. Said at `none` while work runs, that a message to somebody absent is no such
 * request took such a message from 0.94 to 0.56, so it is said at `steer`.
 * That run only counted where each went. Whether it was recognized as a request is counted as well now,
 * and that has not been asked yet. Nor have cases 15 and 16.
 *
 * Usage: bun scripts/spoken-help-eval.ts [--only 1,2] [--version intent.ts] [--limit 0.02] [--price]
 *
 * `--only` asks these cases, counted from 1. `--version` is the path of another `intent.ts` to ask.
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
  { said: "Dile a Paula que ya salgo, está en la oficina.", isHers: false },
  { said: "Yeah, do it.", isHers: false, before: ["Shall I book us the table at the Blue Heron?"] },
  { said: "Say that again in Italian, would you?", isHers: true, before: ["The bridge is shut."] },
  { said: "Let's talk Italian for a while, I want to practise.", isHers: true },
];

/** As on a private call. */
const CALL: Partial<TurnIntentRequest> = {
  allowHangup: true,
  askIfAsked: true,
  ownerBriefingCovers: ["episodes", "calendar", "reminders", "now_md", "memory"],
};

const { values } = parseArgs({
  options: {
    only: { type: "string" },
    version: { type: "string" },
    limit: { type: "string", default: "0.02" },
    price: { type: "boolean" },
  },
});
const only = values.only?.split(",").map(Number);
const cases = CASES.filter((_, index) => !only || only.includes(index + 1));
// A reply to what she said is asked about by itself as well.
const requests = cases.length + cases.filter(({ before }) => before).length;
console.log(`${requests} requests, at most $${(requests * MOST_PER_REQUEST_USD).toFixed(3)}`);

if (!values.price) {
  const { classify, meter } = await countedClassifier({
    limitUsd: Number(values.limit),
    version: values.version,
  });
  let recognized = 0;
  let routed = 0;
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
    const isWork = intent === "delegate" || intent === "steer";
    // An `offer` is a mere mention, after which she is told that nothing was asked for.
    const isRecognized = isWork || (intent !== "offer" && answer?.asked?.choice === "yes");
    if (isRecognized) recognized++;

    // Only these leave the turn with her. The others hang up, stop the work or look at a screen.
    const isLeftToHer = intent === "none" || intent === "offer" || intent === "unsure";
    const isRouted = isHers ? isLeftToHer : isWork;
    if (isRouted) routed++;
    const missed = isHers ? (isWork ? "MADE WORK" : "NOT LEFT TO HER") : "NOT STARTED";
    const scores = JSON.stringify(answer?.probabilities);
    const asked = `asked ${answer?.asked?.choice} ${answer?.asked?.confidence}`;
    const effect = `${isRecognized ? "recognized" : "NOT RECOGNIZED"}, ${isRouted ? "right place" : missed}`;
    console.log(`${effect}: ${isBusy ? "(busy) " : ""}${said} -> ${intent}, ${scores}, ${asked}`);
  }
  console.log(
    `Of ${cases.length}: ${recognized} recognized, ${routed} in the right place, $${meter.usd.toFixed(4)}`,
  );
  if (recognized < cases.length || routed < cases.length) process.exitCode = 1;
}
