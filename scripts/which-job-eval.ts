/**
 * Counts, with the real classifier and no call, how often a turn stops the job that is meant while
 * several are at work, and how often it stops one that is not. Costs about a cent a run.
 *
 * Usage: OVERSEER_VOICE_PURPOSE="…" bun scripts/which-job-eval.ts [--runs 3] [--verbose]
 */
import { parseArgs } from "node:util";
import {
  createDecisionsClassifier,
  type Job,
  type Stops,
  type TurnAnswer,
} from "../packages/provider-openai/src/intent.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { asRequest, CALLS } from "./screen-look-eval.ts";
import { meterCalls } from "./voice-spend.ts";
import { type StopTurn, STOP_TURNS } from "./which-job-set.ts";

const { values } = parseArgs({
  options: { runs: { type: "string", default: "3" }, verbose: { type: "boolean" } },
});
const apiKey = projectOpenAiKey();
if (!apiKey) throw new Error("OPENAI_API_KEY is needed");

const classify = createDecisionsClassifier({
  apiKey,
  timeoutMs: 20_000,
  onUsage: meterCalls().observe,
  onError: (error) => {
    throw error;
  },
});

/** What the call would do with the turn: the jobs that it stops, "ask" for which one, or "nothing". */
function outcome({ unclear }: StopTurn, intent: string, stops: Stops) {
  const named = Array.isArray(stops) ? (stops as readonly Job[]).map(({ id }) => id) : undefined;
  const isAnswer =
    unclear !== undefined && ["none", "unsure", "desktop_comment"].includes(intent) && named;
  if (intent !== "cancel" && !isAnswer) return "nothing";
  return named?.join("+") ?? (stops === "unclear" ? "ask" : "nothing");
}

const total = { right: 0, wrongJob: 0, missed: 0, asked: 0, all: 0 };
for (const kind of ["plain", "briefed", "Computer Use"])
  for (let run = 0; run < Number(values.runs); run += 1)
    await Promise.all(
      STOP_TURNS.map(async (turn) => {
        let stops: Stops = "nothing";
        let answer: TurnAnswer | undefined;
        const intent = await classify({
          ...asRequest(
            { ...turn, activeTask: turn.jobs.find(({ isCalls }) => isCalls)?.request },
            CALLS[kind]!,
          ),
          stoppable: {
            jobs: turn.jobs,
            unclear: turn.unclear,
            onStops: (given) => (stops = given),
          },
          onAnswer: (given) => (answer = given),
        });
        const got = outcome(turn, intent, stops);
        total.all += 1;
        if (got === turn.wants) return void (total.right += 1);
        // To ask once too often costs a sentence. To stop the wrong one costs its work.
        const kindOf = got === "ask" ? "asked" : got === "nothing" ? "missed" : "wrongJob";
        total[kindOf] += 1;
        if (values.verbose)
          console.log(
            `${kind}: "${turn.said}" wants ${turn.wants}, got ${got} (${kindOf}); ${intent} ${answer?.confidence.toFixed(2)}, stops ${answer?.stops?.choice} ${answer?.stops?.confidence.toFixed(2)}`,
          );
      }),
    );
console.log(
  `${total.right} of ${total.all} right. Stopped what was not meant: ${total.wrongJob}. Asked needlessly: ${total.asked}. Left all running where something was to happen: ${total.missed}.`,
);
