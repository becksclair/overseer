/**
 * Asks the real judge of finished replies about invented ones, and counts what it does with them:
 * whether she is sent back for the rest. A reply that rightly waits for the owner, or that is whole,
 * must not be sent back. One that forgot a part should be.
 *
 * Try a change on `--group tuning` alone, and ask `--group held` once it is final. Sent back in one
 * run of each, with the wording of 26 December 2026 and with the one before it, which counted only a
 * question to the owner as an answer:
 *
 *                   tuning           held
 *                   before   now     before   now
 *   waiting  (6)    1        0       0        0
 *   whole    (4)    0        0       0        0
 *   forgotten (6)   6        6       5        6
 *
 * Usage: bun scripts/reply-judge-eval.ts [--runs 1] [--group tuning|held] [--limit 0.01] [--price]
 *
 * `--price` asks nothing and prints the most that a run can cost. `--limit` is the most, in dollars,
 * that may be noted for the purpose in `OVERSEER_VOICE_PURPOSE`, or by this run without one.
 */
import { parseArgs } from "node:util";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import { createReplyJudge } from "../packages/provider-openai/src/intent.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { REPLY_CASES } from "./reply-judge-set.ts";
import { meterCalls } from "./voice-spend.ts";

/** What one question can come to, rounded up. */
const TOKENS = { inputTokens: 1_000, outputTokens: 50 };
const KINDS = ["waiting", "whole", "forgotten"] as const;

type Answer = { choice?: string; confidence?: number };

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "1" },
      group: { type: "string" },
      limit: { type: "string", default: "0.01" },
      price: { type: "boolean" },
    },
  });
  const asks = Array.from({ length: Number(values.runs) }, () => REPLY_CASES)
    .flat()
    .filter(({ group }) => !values.group || group === values.group);
  const { costUsd } = priceLlmUsage({ provider: "openai", model: "gpt-6-luna", ...TOKENS });
  console.log(`${asks.length} replies, at most about $${(asks.length * costUsd).toFixed(4)}`);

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
        const judge = createReplyJudge({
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
        const isSentBack = (await judge(one)) === "partial";
        release();
        return { one, isSentBack, given };
      }),
    );
    for (const { one, isSentBack, given } of judged) {
      const mark = isSentBack === (one.kind === "forgotten") ? "ok   " : "WRONG";
      const effect = isSentBack ? "sent back" : "left alone";
      console.log(`${mark} ${one.group} ${one.kind}: ${one.name}: ${effect} (${given})`);
    }
    for (const group of new Set(judged.map(({ one }) => one.group)))
      console.log(
        `${group}, sent back: ${KINDS.map((kind) => {
          const of = judged.filter(({ one }) => one.group === group && one.kind === kind);
          return `${kind} ${of.filter(({ isSentBack }) => isSentBack).length} of ${of.length}`;
        }).join(", ")}`,
      );
    console.log(`Spent $${meter.usd.toFixed(5)}`);
    if (failed) throw new Error(`${failed} requests failed, so these counts are not complete`);
  }
}
