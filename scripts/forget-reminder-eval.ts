/**
 * Counts, with the real classifier and no call, how often calling off a reminder that is set is
 * taken for stopping the work that runs, and how often a real stop is taken for such a request.
 * Costs about 11 cents a run.
 *
 * Usage: bun scripts/forget-reminder-eval.ts [--group tuning|held] [--verbose]
 */
import { parseArgs } from "node:util";
import {
  createDecisionsClassifier,
  type TurnAnswer,
} from "../packages/provider-openai/src/intent.ts";
import { FORGET_TURNS } from "./forget-reminder-set.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { asRequest, CALLS } from "./screen-look-eval.ts";
import { meterCalls } from "./voice-spend.ts";

const { values } = parseArgs({
  options: { group: { type: "string" }, verbose: { type: "boolean" } },
});
const apiKey = projectOpenAiKey();
if (!apiKey) throw new Error("OPENAI_API_KEY is needed");

const meter = meterCalls();
const classify = createDecisionsClassifier({
  apiKey,
  timeoutMs: 20_000,
  onUsage: meter.observe,
  onError: (error) => {
    meter.lost();
    throw error;
  },
});
const turns = FORGET_TURNS.filter(({ group }) => !values.group || group === values.group);
let [reminders, others] = [0, 0];
const kinds = ["Mac", "Mac, briefed", "Mac in use", "Mac in use, briefed", "plain", "briefed"];
for (const kind of kinds)
  for (const working of [true, false]) {
    const said = turns.filter(({ onlyRunning }) => working || !onlyRunning);
    meter.allow();
    const verdicts = await Promise.all(
      said.map(async (turn) => {
        let answer: TurnAnswer | undefined;
        const intent = await classify({
          ...asRequest({ ...turn, activeTask: working ? turn.running : undefined }, CALLS[kind]!),
          onAnswer: (given) => (answer = given),
        });
        const isRequest = intent === "steer" || intent === "delegate";
        return { turn, intent, answer, wrong: isRequest !== (turn.wants === "reminder") };
      }),
    );
    const missed = verdicts.filter(({ turn, wrong }) => wrong && turn.wants === "reminder");
    const taken = verdicts.filter(({ turn, wrong }) => wrong && turn.wants !== "reminder");
    const asking = said.filter(({ wants }) => wants === "reminder").length;
    console.log(
      `${kind}, ${working ? "work running" : "nothing running"}: ${missed.length} of ${asking} reminders not taken up, ${taken.length} of ${said.length - asking} others taken for a request`,
    );
    reminders += missed.length;
    others += taken.length;
    if (values.verbose)
      for (const { turn, intent, answer } of [...missed, ...taken])
        console.log(
          `  ${turn.wants} "${turn.said}" ${intent}, calls off: ${answer?.calledOff?.choice} ${answer?.calledOff?.confidence.toFixed(2)}; ${Object.entries(
            answer?.probabilities ?? {},
          )
            .toSorted(([, a], [, b]) => b - a)
            .slice(0, 3)
            .map(([name, share]) => `${name} ${share.toFixed(2)}`)
            .join(", ")}`,
        );
  }
console.log(`In all ${reminders} reminders not taken up, ${others} others taken for a request`);
