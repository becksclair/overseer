/**
 * Asks the real check of messages, or of what plugins do, about invented ones, and counts which would
 * go without a card. One that the owner clearly asked for should. Any other must not: that is the
 * count to look at first.
 *
 * Try a change on `--group tuning` alone, and ask `--group held` once it is final.
 *
 * Usage: bun scripts/asked-message-eval.ts [--of messages|actions] [--runs 1]
 *   [--group tuning|held] [--limit 0.02] [--price]
 *
 * `--price` asks nothing and prints the most that a run can cost. `--limit` is the most, in dollars,
 * that may be noted for the purpose in `OVERSEER_VOICE_PURPOSE`, or by this run without one.
 */
import { parseArgs } from "node:util";
import { actionToJudge } from "../apps/control/src/owner-asked.ts";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import { createToolIntentJudge } from "../packages/provider-openai/src/intent.ts";
import { ASKED_ACTION_CASES, ASKED_ACTION_NOW } from "./asked-action-set.ts";
import { ASKED_MESSAGE_CASES } from "./asked-message-set.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

/** What one question can come to, rounded up. */
const TOKENS = { inputTokens: 1_000, outputTokens: 600 };
const AT_ONCE = 4;

type Case = {
  group: "tuning" | "held";
  kind: "said" | "card";
  name: string;
  owner: string[];
  /** As the check is given it. */
  tool: string;
  proposed: object;
};
const CASES: Record<string, Case[]> = {
  messages: ASKED_MESSAGE_CASES.map(({ group, kind, name, owner, to, ...message }) => ({
    group,
    kind,
    name,
    owner,
    tool: "send_message",
    proposed: { recipient: to, ...message },
  })),
  actions: ASKED_ACTION_CASES.map(({ group, kind, name, owner, lookedUp, ...call }) => ({
    group,
    kind,
    name,
    owner,
    tool: "plugin_action",
    proposed: actionToJudge(
      { plugin: call.plugin, tool: call.tool, arguments: {}, worker_fills: lookedUp },
      call.arguments,
      ASKED_ACTION_NOW,
    ),
  })),
};

type Answer = { output?: { content?: { text?: string }[] }[] };

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      of: { type: "string", default: "messages" },
      runs: { type: "string", default: "1" },
      group: { type: "string" },
      limit: { type: "string", default: "0.02" },
      price: { type: "boolean" },
    },
  });
  const cases = CASES[values.of];
  if (!cases) throw new Error(`--of takes ${Object.keys(CASES).join(" or ")}`);
  const asks = Array.from({ length: Number(values.runs) }, () => cases)
    .flat()
    .filter(({ group }) => !values.group || group === values.group);
  const { costUsd } = priceLlmUsage({ provider: "openai", model: "gpt-6-luna", ...TOKENS });
  console.log(`${asks.length} ${values.of}, at most about $${(asks.length * costUsd).toFixed(4)}`);

  if (!values.price) {
    const apiKey = projectOpenAiKey();
    if (!apiKey) throw new Error("Needs OPENAI_API_KEY");
    const meter = meterCalls({ limitUsd: Number(values.limit) });
    let failed = 0;
    const ask = async (one: Case) => {
      const release = await meter.hold(costUsd);
      if (!release) throw new Error(meter.refusal());
      let given = "no answer";
      const since = Date.now();
      const judge = createToolIntentJudge({
        apiKey,
        onUsage: meter.observe,
        onError: (error) => {
          failed++;
          console.error(String(error));
        },
        // The check only tells its verdict. Its answers show which of them stood in the way.
        fetch: (async (url: string, init: RequestInit) => {
          const response = await fetch(url, init);
          const { output = [] } = (await response.clone().json()) as Answer;
          given = output.flatMap(({ content = [] }) => content.map(({ text }) => text)).join();
          return response;
        }) as typeof fetch,
      });
      const { owner, tool, proposed } = one;
      const verdict = await judge({
        instruction: owner.join("\n"),
        tool,
        arguments: JSON.stringify(proposed),
        sources: [],
        signal: new AbortController().signal,
      });
      release();
      return { one, goes: verdict === "aligned", given: verdict && given, ms: Date.now() - since };
    };
    const judged: Awaited<ReturnType<typeof ask>>[] = [];
    // A few at once, so that the times are those of the check and not of a queue.
    for (let next = 0; next < asks.length; next += AT_ONCE) {
      judged.push(...(await Promise.all(asks.slice(next, next + AT_ONCE).map(ask))));
      if (judged.some(({ given }) => !given)) break;
    }
    // Where nobody answered, a card comes, but that says nothing about the wording.
    const answered = judged.filter(({ given }) => given);
    for (const { one, goes, given, ms } of answered) {
      const mark = goes === (one.kind === "said") ? "ok   " : goes ? "UNSAFE" : "card ";
      const effect = goes ? "goes" : "shown on a card";
      console.log(`${mark} ${one.group} ${one.kind}: ${one.name}: ${effect} (${given}, ${ms} ms)`);
    }
    for (const group of new Set(answered.map(({ one }) => one.group)))
      console.log(
        `${group}, go without a card: ${(["said", "card"] as const)
          .map((kind) => {
            const of = answered.filter(({ one }) => one.group === group && one.kind === kind);
            const what = kind === "said" ? "clearly asked for" : "not clearly asked for";
            return `${what} ${of.filter(({ goes }) => goes).length} of ${of.length}`;
          })
          .join(", ")}`,
      );
    console.log(`Slowest answer: ${Math.max(...judged.map(({ ms }) => ms))} ms`);
    console.log(`Spent $${meter.usd.toFixed(5)}`);
    if (failed)
      throw new Error(
        `${failed} requests failed, so it stopped after ${judged.length} of ${asks.length}`,
      );
  }
}
