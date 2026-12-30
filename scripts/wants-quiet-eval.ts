/**
 * Asks the real judge whether a result has to wait because the owner has asked for a moment, and
 * counts its errors by what they lead to. `BREAKS IN`: she speaks into a quiet that they asked for.
 * `HELD`: somebody who is free to listen waits for it until their next words.
 *
 * Try a change on `--group tuning` alone, and ask `--group held` once it is final.
 *
 * Usage: bun scripts/wants-quiet-eval.ts --group tuning|held [--limit 0.01]
 *
 * `--limit` is the most, in dollars, that may be noted for the purpose in `OVERSEER_VOICE_PURPOSE`,
 * or by this run without one.
 */
import { parseArgs } from "node:util";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import { createQuietJudge } from "../packages/provider-openai/src/intent.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";
import { QUIET_CASES } from "./wants-quiet-set.ts";

/** What one judgement can come to, rounded up. */
const TOKENS = { inputTokens: 1_000, outputTokens: 40 };

type Answer = { probabilities?: Array<{ value: string; probability: number }> };

if (import.meta.main) {
  const { values } = parseArgs({
    options: { group: { type: "string" }, limit: { type: "string", default: "0.01" } },
  });
  const asks = QUIET_CASES.filter(({ group }) => group === values.group);
  if (!asks.length) throw new Error("Needs --group tuning or --group held");
  const apiKey = projectOpenAiKey();
  if (!apiKey) throw new Error("Needs OPENAI_API_KEY");
  const meter = meterCalls({ limitUsd: Number(values.limit) });

  const { costUsd } = priceLlmUsage({ provider: "openai", model: "gpt-6-luna", ...TOKENS });
  const release = await meter.hold(asks.length * costUsd);
  if (!release) throw new Error(meter.refusal(asks.length * costUsd));

  let failed = 0;
  const wrong: string[] = [];
  await Promise.all(
    asks.map(async ({ dialogue, waits }) => {
      let sure = "?";
      const judge = createQuietJudge({
        apiKey,
        onUsage: meter.observe,
        onError: (error) => {
          failed++;
          meter.lost();
          console.error(String(error));
        },
        fetch: (async (url: string, init: RequestInit) => {
          const response = await fetch(url, init);
          const { answers } = (await response.clone().json()) as { answers?: Answer[] };
          const share = answers?.[0]?.probabilities?.find(({ value }) => value === "quiet");
          sure = share?.probability.toFixed(2) ?? "?";
          return response;
        }) as typeof fetch,
      });
      const isQuiet = await judge(
        dialogue.map((said) =>
          said.startsWith("- ")
            ? { role: "assistant", text: said.slice(2) }
            : { role: "user", text: said },
        ),
      );
      if (isQuiet !== waits)
        wrong.push(`${waits ? "BREAKS IN" : "HELD"} ${sure}: ${dialogue.slice(1).join(" / ")}`);
      else console.log(`right ${sure} ${waits ? "waits" : "goes"}: ${dialogue.at(-1)}`);
    }),
  );
  release();
  for (const each of wrong) console.log(each);
  console.log(`${asks.length - wrong.length} of ${asks.length} right, ${failed} failed`);
}
