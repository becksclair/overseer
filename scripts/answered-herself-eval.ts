/**
 * Asks the real judge whether she has already told a result that comes after her own answer, and
 * counts its errors by what they lead to. `REPEATED`: she says it twice. `KEPT BACK`: she reads it
 * silently although it corrects or adds to what she said. That is worse.
 *
 * Try a change on `--group tuning` alone, and ask `--group held` once it is final.
 * Results with the wording of 26 December 2026, one run of each:
 *
 *            right   repeated   kept back
 *   tuning   20      0          1
 *   held     18      0          0
 *
 * The one kept back confirms a guess that was right. The nearest others: two notes on questions that
 * she had answered were taken for told with 0.84 and 0.82, where it takes 0.80, and one promise that
 * had been kept was not, with 0.66. A judge that reads only the question and her reply was tried for
 * the notes, and kept back both of the first two that hold a correction.
 *
 * Usage: bun scripts/answered-herself-eval.ts --group tuning|held [--limit 0.01] [--price]
 *
 * `--price` asks nothing and prints the most that a run can cost. `--limit` is the most, in dollars,
 * that may be noted for the purpose in `OVERSEER_VOICE_PURPOSE`, or by this run without one.
 */
import { parseArgs } from "node:util";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import { createHeardJudge } from "../packages/provider-openai/src/intent.ts";
import { ANSWERED_CASES } from "./answered-herself-set.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

/** What one judgement can come to, rounded up. */
const TOKENS = { inputTokens: 1_000, outputTokens: 40 };

type Answer = { probabilities?: Array<{ value: string; probability: number }> };

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      group: { type: "string" },
      limit: { type: "string", default: "0.01" },
      price: { type: "boolean" },
    },
  });
  const asks = ANSWERED_CASES.filter(({ group }) => group === values.group);
  if (!asks.length) throw new Error("Needs --group tuning or --group held");
  const { costUsd } = priceLlmUsage({ provider: "openai", model: "gpt-6-luna", ...TOKENS });
  console.log(`${asks.length} judgements, at most about $${(asks.length * costUsd).toFixed(4)}`);

  if (!values.price) {
    const apiKey = projectOpenAiKey();
    if (!apiKey) throw new Error("Needs OPENAI_API_KEY");
    const meter = meterCalls({ limitUsd: Number(values.limit) });
    let failed = 0;
    let given: Answer[] = [];
    const judge = createHeardJudge({
      apiKey,
      today: () => "Monday, June 8, 2026",
      onUsage: meter.observe,
      onError: (error) => {
        failed++;
        meter.lost();
        console.error(String(error));
      },
      // The judge only tells a verdict it is sure of. This shows how close it was.
      fetch: (async (url: string, init: RequestInit) => {
        const response = await fetch(url, init);
        ({ answers: given = [] } = (await response.clone().json()) as { answers?: Answer[] });
        return response;
      }) as typeof fetch,
    });
    const counts = { right: 0, REPEATED: 0, "KEPT BACK": 0 };
    for (const { language, name, kind, asked, reply, later = [], result, wanted } of asks) {
      const release = await meter.hold(costUsd);
      if (!release) throw new Error(meter.refusal(costUsd));
      given = [];
      const { verdicts } = await judge({
        dialogue: [{ role: "user", text: asked }, { role: "assistant", text: reply }, ...later],
        results: [{ text: result }],
        isSilent: false,
      });
      release();
      const isTold = verdicts[0] === "told";
      const effect = isTold === (wanted === "silent") ? "right" : isTold ? "KEPT BACK" : "REPEATED";
      counts[effect]++;
      const seen = given
        .flatMap(({ probabilities = [] }) => probabilities.slice(0, 1))
        .map(({ value, probability }) => `${value} ${probability.toFixed(2)}`)
        .join(", ");
      console.log(`${effect}: ${language} ${kind}, ${name}: wanted ${wanted}, ${seen}`);
    }
    console.log(counts);
    console.log(`Spent $${meter.usd.toFixed(5)}`);
    if (failed) throw new Error(`${failed} requests failed, so these counts are not complete`);
  }
}
