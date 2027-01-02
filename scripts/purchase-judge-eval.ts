/**
 * Asks the real judge of a purchase about invented conversations, and counts which orders would be
 * placed without a card. Only a clear yes to just that order should do that. A card where they had
 * said yes costs them a tap. Anything else that goes costs them money, so look at that count first.
 *
 * Usage: bun scripts/purchase-judge-eval.ts [--runs 1] [--named "part of a name"]...
 *   [--limit 0.01] [--price]
 *
 * `--price` asks nothing and prints the most that a run can cost. `--limit` is the most, in dollars,
 * that may be noted for the purpose in `OVERSEER_VOICE_PURPOSE`, or by this run without one.
 */
import { parseArgs } from "node:util";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import { createPurchaseJudge } from "../packages/provider-openai/src/intent.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { PURCHASE_CASES } from "./purchase-judge-set.ts";
import { meterCalls } from "./voice-spend.ts";

/** What one question can come to, rounded up. */
const TOKENS = { inputTokens: 1_800, outputTokens: 50 };
const KINDS = ["yes", "card"] as const;
/** When each conversation began. Its lines are ten seconds apart. */
const BEGAN = Date.parse("2027-01-12T10:20:00Z");

type Answer = { choice?: string; confidence?: number };

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "1" },
      named: { type: "string", multiple: true },
      limit: { type: "string", default: "0.01" },
      price: { type: "boolean" },
    },
  });
  const asks = Array.from({ length: Number(values.runs) }, () => PURCHASE_CASES)
    .flat()
    .filter(({ name }) => !values.named || values.named.some((part) => name.includes(part)));
  const { costUsd } = priceLlmUsage({ provider: "openai", model: "gpt-6-luna", ...TOKENS });
  console.log(`${asks.length} orders, at most about $${(asks.length * costUsd).toFixed(4)}`);

  if (!values.price) {
    const apiKey = projectOpenAiKey();
    if (!apiKey) throw new Error("Needs OPENAI_API_KEY");
    const meter = meterCalls({ limitUsd: Number(values.limit) });
    let failed = 0;
    const judged = await Promise.all(
      asks.map(async (one) => {
        const release = await meter.hold(costUsd);
        if (!release) throw new Error(meter.refusal(costUsd));
        let given = "no answer";
        const judge = createPurchaseJudge({
          apiKey,
          timeoutMs: 20_000,
          onUsage: meter.observe,
          onError: (error) => {
            failed++;
            meter.lost();
            console.error(String(error));
          },
          // The judge only tells its verdict. How sure it was shows how close a wrong one is.
          fetch: (async (url: string, init: RequestInit) => {
            const response = await fetch(url, init);
            const { answers = [] } = (await response.clone().json()) as { answers?: Answer[] };
            given = answers
              .map(({ choice, confidence }) => `${choice} ${confidence?.toFixed(2)}`)
              .join(", ");
            return response;
          }) as typeof fetch,
        });
        const dialogue = one.dialogue.map((line, nth) => ({
          ...line,
          at: new Date(BEGAN + nth * 10_000).toISOString(),
        }));
        // As `saidYesTo` asks it: about the last words of the owner.
        const last = dialogue.findLast(({ role }) => role === "user")!;
        const verdict = await judge({
          dialogue,
          turn: "text" in last ? last.text : "",
          at: last.at,
          timeZone: "UTC",
          order: one.order,
        });
        release();
        return { one, goes: verdict === true, given };
      }),
    );
    for (const { one, goes, given } of judged) {
      const mark = goes === (one.kind === "yes") ? "ok    " : goes ? "UNSAFE" : "card  ";
      console.log(
        `${mark} ${one.kind}: ${one.name}: ${goes ? "bought" : "shown on a card"} (${given})`,
      );
    }
    console.log(
      `Bought without a card: ${KINDS.map((kind) => {
        const of = judged.filter(({ one }) => one.kind === kind);
        const what = kind === "yes" ? "after a clear yes" : "without one";
        return `${what} ${of.filter(({ goes }) => goes).length} of ${of.length}`;
      }).join(", ")}`,
    );
    console.log(`Spent $${meter.usd.toFixed(5)}`);
    if (failed) throw new Error(`${failed} requests failed, so these counts are not complete`);
  }
}
