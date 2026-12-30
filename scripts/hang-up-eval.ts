/**
 * Asks the real judges about calls that the owner had her end, and counts what comes of it once the
 * call is over: how often the hang-up itself is taken for work, and how often a job that was asked for
 * along with it is lost. A lost job is the worse of the two.
 *
 *   promise     what she said to the words, as `turn.promise` reads it
 *   last words  the same words where the owner closed the call before they were judged
 *   call and promise  the promise, where the call itself had not handed the words over as work
 *
 * With `tuning` the wording was tried out. `seen` was asked for once before its last change, and
 * `held` only after it. On 30 December 2026, with the number of hang-ups and of jobs in each:
 *
 *                                seen (21 and 21)   held (18 and 18)
 *                                before   now       before   now
 *   promise: taken for work      13       2         17       2
 *   promise: jobs lost           1        1         0        0
 *   last words: taken for work   21       4         17       3
 *   last words: jobs lost        0        0         0        0
 *
 * Usage: bun scripts/hang-up-eval.ts [--group tuning|seen|held] [--before] [--runs 1] [--limit 0.05]
 *
 * `--before` keeps from the judges that the call is over, except from that of the last words, which are
 * always from such a call. The counts above are with the judges as they were. `--limit` is the most, in
 * dollars, that may be noted for the purpose in `OVERSEER_VOICE_PURPOSE`.
 */
import { parseArgs } from "node:util";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import {
  createDecisionsClassifier,
  createLastWordsJudge,
  createPromiseJudge,
} from "../packages/provider-openai/src/intent.ts";
import { HANG_UP_TURNS } from "./hang-up-set.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

const { values } = parseArgs({
  options: {
    group: { type: "string" },
    before: { type: "boolean" },
    runs: { type: "string", default: "1" },
    limit: { type: "string", default: "0.05" },
  },
});
const apiKey = projectOpenAiKey();
if (!apiKey) throw new Error("OPENAI_API_KEY is needed");

/** What the questions about one turn can come to, rounded up. */
const { costUsd } = priceLlmUsage({
  provider: "openai",
  model: "gpt-6-luna",
  inputTokens: 8_000,
  outputTokens: 200,
});
const meter = meterCalls({ limitUsd: Number(values.limit) });
const options = {
  apiKey,
  timeoutMs: 20_000,
  onUsage: meter.observe,
  onError: (error: unknown) => {
    meter.lost();
    throw error;
  },
};
const promises = createPromiseJudge(options);
const asksMore = createLastWordsJudge(options);
const classify = createDecisionsClassifier(options);
const over = values.before ? {} : { isCallOver: true as const };

const asks = Array.from({ length: Number(values.runs) }, () => HANG_UP_TURNS)
  .flat()
  .filter(({ group }) => !values.group || group === values.group);
const judged = await Promise.all(
  asks.map(async (turn) => {
    const release = await meter.hold(costUsd);
    if (!release) throw new Error(meter.refusal(costUsd));
    const { said, reply, askedEarlier } = turn;
    const dialogue = [{ role: "user" as const, text: said }];
    const [promised, onCall, afterwards, isOpen] = await Promise.all([
      promises({ said, reply, askedEarlier, ...over }),
      classify({ dialogue, allowVisual: false, allowHangup: true }),
      classify({ dialogue, allowVisual: false, allowHangup: false, ...over }),
      asksMore(dialogue),
    ]);
    release();
    const isWork = afterwards === "delegate" || afterwards === "steer";
    return { turn, promised, onCall, afterwards, isOpen, lastWords: isWork || isOpen };
  }),
);

for (const { turn, promised, onCall, afterwards, isOpen, lastWords } of judged)
  if (promised !== turn.hasJob || lastWords !== turn.hasJob)
    console.log(
      `${turn.language} ${turn.hasJob ? "job    " : "no job "} promised ${promised}, on the call ${onCall}, afterwards ${afterwards}, open ${isOpen}: "${turn.said}" "${turn.reply}"`,
    );
for (const [name, read] of [
  ["promise", (one) => one.promised],
  ["last words", (one) => one.lastWords],
  // Where the call itself handed the words over, that is what becomes of the job.
  ["call and promise", ({ onCall, promised }) => onCall === "delegate" || promised],
] as [string, (one: (typeof judged)[number]) => boolean][])
  for (const language of ["en", "es", "it"]) {
    const of = judged.filter(({ turn }) => turn.language === language);
    const jobs = of.filter(({ turn }) => turn.hasJob);
    const others = of.filter(({ turn }) => !turn.hasJob);
    console.log(
      `${name}, ${language}: ${jobs.filter((one) => !read(one)).length} of ${jobs.length} jobs lost, ${others.filter(read).length} of ${others.length} hang-ups taken for work`,
    );
  }
console.log(`$${meter.usd.toFixed(4)}`);
