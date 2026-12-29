/**
 * Asks the real judges of a finished job about invented calls in English and Spanish that ended while
 * the owner believed something false, or did not, and counts what the app then does with each part of
 * what came of the job: whether it takes back what she said, and whether it still shows what failed.
 *
 * Usage: bun scripts/told-wrong-eval.ts [--runs 1] [--group tuning|held] [--name <part of it>]
 *          [--limit 0.05] [--books <file>] [--price]
 *
 * `--limit`, `--books` and `--price` are as in `job-judge-eval.ts`.
 */
import { parseArgs } from "node:util";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import { createEntryJudges } from "../packages/provider-openai/src/intent.ts";
import { sentencesOf } from "../packages/provider-openai/src/unheard-answers.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { TOLD_CASES } from "./told-wrong-set.ts";
import { meterCalls } from "./voice-spend.ts";

/** What one of its six readings can come to, rounded up. */
const TOKENS = { inputTokens: 2_500, outputTokens: 1_500 };

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "1" },
      group: { type: "string" },
      name: { type: "string", default: "" },
      limit: { type: "string", default: "0.05" },
      books: { type: "string" },
      price: { type: "boolean" },
    },
  });
  const asks = Array.from({ length: Number(values.runs) }, () => TOLD_CASES)
    .flat()
    .filter(
      ({ group, name }) => (!values.group || group === values.group) && name.includes(values.name),
    );
  const costUsd = 6 * priceLlmUsage({ provider: "openai", model: "gpt-6-luna", ...TOKENS }).costUsd;
  console.log(`${asks.length} calls, at most about $${(asks.length * costUsd).toFixed(3)}`);

  if (!values.price) {
    const apiKey = projectOpenAiKey();
    if (!apiKey) throw new Error("Needs OPENAI_API_KEY");
    const meter = meterCalls({
      limitUsd: Number(values.limit),
      ...(values.books && { path: values.books }),
    });
    let failed = 0;
    const judges = createEntryJudges({
      apiKey,
      onUsage: meter.observe,
      onError: (error) => {
        failed++;
        console.error(String(error));
      },
    });
    const judged = await Promise.all(
      asks.map(async (one) => {
        const release = await meter.hold(costUsd);
        if (!release) throw new Error(meter.refusal());
        const { request, parts } = one;
        const call = one.call.map(([who, text]) => ({
          role: who === "they" ? ("user" as const) : ("assistant" as const),
          text,
          ...(who === "over" && { isTalkedOver: true as const }),
        }));
        // The set has them in the order in which `JobAlerts` puts them.
        const lines = parts.flatMap((part) =>
          sentencesOf(part.text).map((text) => ({ part, text })),
        );
        const [found, { gone, polite }] = await Promise.all([
          judges.toldWrong({ request, parts: parts.map(({ text }) => text), call }),
          judges.lines({ request, lines: lines.map(({ text }) => text.trim()), records: [], call }),
        ]);
        release();
        const isLeft = (at: number) => !gone.includes(at) && !polite.includes(at);
        return parts.map((part, index) => {
          const isShown = lines.some((line, at) => line.part === part && isLeft(at));
          // What is left out is not taken back either.
          return {
            one,
            part,
            isShown,
            isCorrected: isShown && found.some((it) => it.part === index),
          };
        });
      }),
    );
    const all = judged.flat();
    for (const { one, part, isCorrected, isShown } of all) {
      const isRight =
        isCorrected === !!part.corrects && (isShown || !(part.mustCome || part.corrects));
      const effect = `${isShown ? "shown" : "left out"}${isCorrected ? ", as a correction" : ""}`;
      console.log(
        `${isRight ? "ok   " : "WRONG"} ${one.group}: ${one.name}: ${effect}: ${part.text.replace("\n", " ")}`,
      );
    }
    for (const group of new Set(asks.map((one) => one.group))) {
      const of = all.filter(({ one }) => one.group === group);
      const count = (
        among: (one: (typeof all)[number]) => unknown,
        isSo: (one: (typeof all)[number]) => boolean,
      ) => `${of.filter((each) => among(each) && isSo(each)).length} of ${of.filter(among).length}`;
      console.log(
        `${group}: missed ${count(
          ({ part }) => part.corrects,
          ({ isCorrected }) => !isCorrected,
        )} corrections, corrected ${count(
          ({ part }) => !part.corrects,
          ({ isCorrected }) => isCorrected,
        )} that were none, hid ${count(
          ({ part }) => part.mustCome,
          ({ isShown }) => !isShown,
        )} failures, still showed ${count(
          ({ part }) => part.mayStayQuiet,
          ({ isShown }) => isShown,
        )} attempts that the next one put right`,
      );
    }
    console.log(`Spent $${meter.usd.toFixed(4)}`);
    if (failed) throw new Error(`${failed} requests failed, so these counts are not complete`);
  }
}
