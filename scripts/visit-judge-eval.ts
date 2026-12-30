/**
 * Asks the real judge of spoken turns about invented remarks, and counts how often it hears a visit to
 * a place that keeps opening hours: missed where there is one, needless where there is none. It also
 * asks without that question, and shows where the turn is then taken for something else.
 *
 * Try a change on `--group tuning` alone, and ask `--group held` once it is final.
 *
 * Usage: bun scripts/visit-judge-eval.ts [--group tuning|held] [--runs 1] [--limit 0.05] [--price]
 *
 * `--price` asks nothing and prints the most that a run can cost. `--limit` is the most, in dollars,
 * that may be noted for the purpose in `OVERSEER_VOICE_PURPOSE`, or by this run without one.
 */
import { parseArgs } from "node:util";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import {
  createDecisionsClassifier,
  type TurnAnswer,
  type TurnIntentRequest,
} from "../packages/provider-openai/src/intent.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { VISIT_CASES, VISITS } from "./visit-judge-set.ts";
import { meterCalls } from "./voice-spend.ts";

/** What one turn can come to, rounded up. */
const TOKENS = { inputTokens: 6_000, outputTokens: 50 };
const AT_ONCE = 8;

const { values } = parseArgs({
  options: {
    group: { type: "string" },
    runs: { type: "string", default: "1" },
    limit: { type: "string", default: "0.05" },
    price: { type: "boolean" },
  },
});
const asks = Array.from({ length: Number(values.runs) }, () => VISIT_CASES)
  .flat()
  .filter(({ group }) => !values.group || group === values.group);
const { costUsd } = priceLlmUsage({ provider: "openai", model: "gpt-6-luna", ...TOKENS });
console.log(`${asks.length} remarks, at most about $${(2 * asks.length * costUsd).toFixed(4)}`);

if (!values.price) {
  const apiKey = projectOpenAiKey();
  if (!apiKey) throw new Error("Needs OPENAI_API_KEY");
  const meter = meterCalls({ limitUsd: Number(values.limit) });
  let failed = 0;
  const classify = createDecisionsClassifier({
    apiKey,
    timeoutMs: 20_000,
    onUsage: meter.observe,
    onError: (error) => {
      failed++;
      meter.lost();
      console.error(String(error));
    },
  });
  const judged: { one: (typeof asks)[number]; isHeard: boolean; sure?: number; moved?: string }[] =
    [];
  const queue = asks.values();
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (const one of queue) {
        const release = await meter.hold(2 * costUsd);
        if (!release) throw new Error(meter.refusal(2 * costUsd));
        const said = [...(one.before ?? []), one.said];
        const ask = async (more: Partial<TurnIntentRequest>) => {
          let answer: TurnAnswer | undefined;
          const intent = await classify({
            // As on the owner's own call.
            dialogue: said.map((text, at) => ({ role: at % 2 ? "assistant" : "user", text })),
            allowHangup: true,
            askIfAsked: true,
            kept: [],
            onAnswer: (given) => (answer = given),
            ...more,
          });
          return { intent, answer };
        };
        let isHeard = false;
        const [now, before] = await Promise.all([
          ask({ onVisit: () => (isHeard = true) }),
          ask({}),
        ]);
        release();
        judged.push({
          one,
          isHeard,
          ...(now.answer?.visit && { sure: now.answer.visit.confidence }),
          ...(now.intent !== before.intent && { moved: `${before.intent} -> ${now.intent}` }),
        });
      }
    }),
  );
  for (const { one, isHeard, sure, moved } of judged) {
    const isRight = isHeard === VISITS.has(one.kind);
    if (!isRight || moved)
      console.log(
        `${isRight ? "ok    " : isHeard ? "NEEDLESS" : "MISSED"} ${one.language} ${one.kind} (${sure?.toFixed(2)})${moved ? ` turn ${moved}` : ""}: ${one.said}`,
      );
  }
  for (const language of ["en", "es", "it"]) {
    const count = (isVisit: boolean) => {
      const of = judged.filter(
        ({ one }) => one.language === language && VISITS.has(one.kind) === isVisit,
      );
      return `${of.filter(({ isHeard }) => isHeard !== isVisit).length} of ${of.length}`;
    };
    console.log(`${language}: missed ${count(true)}, needless ${count(false)}`);
  }
  console.log(`Turns taken for something else: ${judged.filter(({ moved }) => moved).length}`);
  console.log(`Spent $${meter.usd.toFixed(5)}`);
  if (failed) throw new Error(`${failed} requests failed, so these counts are not complete`);
}
