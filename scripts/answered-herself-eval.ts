/**
 * Asks the real judges whether she has already told a result that comes after her own answer, and
 * counts their errors by what they lead to. `REPEATED`: she says it twice. `KEPT BACK`: she reads
 * it silently although it corrects or adds to what she said. That is worse.
 *
 * A result goes to the judge of heard answers, and a note to the judge that reads whether a reply
 * leaves the question open, as on a call. A note is also shown to the first one, for comparison.
 *
 * Try a change on `--group tuning` alone, and ask `--group held` once it is final.
 *
 * Usage: bun scripts/answered-herself-eval.ts --group tuning|held [--limit 0.01] [--price]
 *
 * `--price` asks nothing and prints the most that a run can cost. `--limit` is the most, in dollars,
 * that may be noted for the purpose in `OVERSEER_VOICE_PURPOSE`, or by this run without one.
 */
import { parseArgs } from "node:util";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import { createHeardJudge, createOpenTurnJudge } from "../packages/provider-openai/src/intent.ts";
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
  const judgements = asks.length + asks.filter(({ kind }) => kind === "note").length;
  console.log(`${judgements} judgements, at most about $${(judgements * costUsd).toFixed(4)}`);

  if (!values.price) {
    const apiKey = projectOpenAiKey();
    if (!apiKey) throw new Error("Needs OPENAI_API_KEY");
    const meter = meterCalls({ limitUsd: Number(values.limit) });
    let failed = 0;
    let given: Answer[] = [];
    const options = {
      apiKey,
      onUsage: meter.observe,
      onError: (error: unknown) => {
        failed++;
        console.error(String(error));
      },
      // The judges only tell a verdict. This shows how close it was.
      fetch: (async (url: string, init: RequestInit) => {
        const response = await fetch(url, init);
        ({ answers: given = [] } = (await response.clone().json()) as { answers?: Answer[] });
        return response;
      }) as typeof fetch,
    };
    const judgeHeard = createHeardJudge(options);
    const judgeOpenTurn = createOpenTurnJudge(options);
    const ask = async (question: () => Promise<boolean>) => {
      const release = await meter.hold(costUsd);
      if (!release) throw new Error(meter.refusal());
      given = [];
      const isTold = await question();
      release();
      const seen = given
        .flatMap(({ probabilities = [] }) => probabilities.slice(0, 1))
        .map(({ value, probability }) => `${value} ${probability.toFixed(2)}`);
      return { isTold, seen: seen.join(", ") };
    };
    const counts: Record<string, number> = {};
    for (const { language, name, kind, asked, reply, result, wanted } of asks) {
      const heard = () =>
        ask(async () => {
          const { verdicts } = await judgeHeard({
            dialogue: [
              { role: "user", text: asked },
              { role: "assistant", text: reply },
            ],
            results: [{ text: result }],
            isSilent: false,
          });
          return verdicts[0] === "told";
        });
      const open = () => ask(async () => !(await judgeOpenTurn({ said: asked, reply })));
      const effectOf = (isTold: boolean) =>
        isTold === (wanted === "silent") ? "right" : isTold ? "KEPT BACK" : "REPEATED";
      const { isTold, seen } = await (kind === "note" ? open() : heard());
      const effect = effectOf(isTold);
      counts[effect] = (counts[effect] ?? 0) + 1;
      console.log(`${effect}: ${language} ${kind}, ${name}: wanted ${wanted}, ${seen}`);
      if (kind === "note") {
        const other = await heard();
        console.log(`  the judge of heard answers: ${effectOf(other.isTold)}, ${other.seen}`);
      }
    }
    console.log(counts);
    console.log(`Spent $${meter.usd.toFixed(5)}`);
    if (failed) throw new Error(`${failed} requests failed, so these counts are not complete`);
  }
}
