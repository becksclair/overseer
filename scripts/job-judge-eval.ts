/**
 * Asks the real judge of a finished job about invented calls in English and Spanish, and counts what
 * it does with each result once the owner has hung up: whether it still comes to them. Settling one
 * that they never heard hides it from them, which is the serious mistake. The reverse only tells it
 * twice.
 *
 * Usage: bun scripts/job-judge-eval.ts [--runs 1] [--group tuning|held] [--kind early] [--name <part of it>] [--limit 0.05] [--price]
 *          [--judge <another version of intent.ts>] [--books <file>]
 *
 * `--price` asks nothing and prints the most that a run can cost. `--limit` is the most, in dollars,
 * that may be noted for the purpose in `OVERSEER_VOICE_PURPOSE`, or by this run without one. `--books`
 * notes the cost in another file than the one that all scripts share.
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import type {
  CallTurn,
  createEntryJudges,
  createJobJudge,
} from "../packages/provider-openai/src/intent.ts";
import { sentencesOf } from "../packages/provider-openai/src/unheard-answers.ts";
import { JOB_CASES, type JobCase } from "./job-judge-set.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

/** What one of its two readings can come to, rounded up. */
const TOKENS = { inputTokens: 3_000, outputTokens: 1_500 };
const KINDS = ["time", "talk", "news", "aside", "early", "other"] as const;

/** The call in order, as the record of it has it. */
function callOf({ said = [], asked = [], talkedOver, call }: JobCase): CallTurn[] {
  if (call)
    return call.map(([who, text]) => ({
      role: who === "they" ? ("user" as const) : ("assistant" as const),
      text,
      ...(who === "over" && { isTalkedOver: true }),
    }));
  const hers = said.map((text) => ({ role: "assistant" as const, text }));
  const theirs = asked.map((text) => ({ role: "user" as const, text }));
  const [first, second] = theirs.length > hers.length ? [theirs, hers] : [hers, theirs];
  return [
    ...(talkedOver
      ? [{ role: "assistant" as const, text: talkedOver, isTalkedOver: true as const }]
      : []),
    ...first.flatMap((turn, index) => [turn, second[index] ?? []].flat()),
  ];
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "1" },
      group: { type: "string" },
      kind: { type: "string" },
      name: { type: "string", default: "" },
      limit: { type: "string", default: "0.05" },
      judge: { type: "string", default: "packages/provider-openai/src/intent.ts" },
      books: { type: "string" },
      price: { type: "boolean" },
    },
  });
  const asks = Array.from({ length: Number(values.runs) }, () => JOB_CASES)
    .flat()
    .filter(
      ({ group, kind, name }) =>
        (!values.group || group === values.group) &&
        (!values.kind || kind === values.kind) &&
        name.includes(values.name),
    );
  const costUsd = 2 * priceLlmUsage({ provider: "openai", model: "gpt-6-luna", ...TOKENS }).costUsd;
  console.log(`${asks.length} results, at most about $${(asks.length * costUsd).toFixed(3)}`);

  if (!values.price) {
    const apiKey = projectOpenAiKey();
    if (!apiKey) throw new Error("Needs OPENAI_API_KEY");
    const version: {
      createJobJudge: typeof createJobJudge;
      createEntryJudges?: typeof createEntryJudges;
    } = await import(resolve(values.judge));
    const meter = meterCalls({
      limitUsd: Number(values.limit),
      ...(values.books && { path: values.books }),
    });
    let failed = 0;
    const judged = await Promise.all(
      asks.map(async (one) => {
        const release = await meter.hold(costUsd);
        if (!release) throw new Error(meter.refusal());
        const reads: string[] = [];
        const options = {
          apiKey,
          onUsage: meter.observe,
          onError: (error: unknown) => {
            failed++;
            console.error(String(error));
          },
          // The judge only tells its verdict. What it read shows why.
          fetch: (async (url: string, init: RequestInit) => {
            const response = await fetch(url, init);
            const { output = [] } = (await response.clone().json()) as {
              output?: { content?: { text?: string }[] }[];
            };
            for (const { content = [] } of output)
              for (const { text } of content) if (text) reads.push(text);
            return response;
          }) as typeof fetch,
        };
        const { request, askedAt, result, isSaved, records = [] } = one;
        const call = callOf(one);
        const wordsOf = (role: CallTurn["role"]) =>
          call.flatMap((turn) => (turn.role === role && !turn.isTalkedOver ? [turn.text] : []));
        const said = wordsOf("assistant");
        const asked = wordsOf("user");
        const verdict = await version.createJobJudge(options)({
          request,
          askedAt,
          result,
          said,
          asked: isSaved ? [] : asked,
          // As `JobAlerts` and the news of a watch ask it.
          call,
          ...((isSaved || call.some(({ isTalkedOver }) => isTalkedOver)) && { needsOrder: true }),
          ...(!isSaved && { isSpoken: true }),
          callPlaced: false,
        });
        const lines = isSaved || verdict.told ? [] : sentencesOf(result);
        // An answer that is open then goes through its sentences, which can leave nothing of it.
        const left =
          lines.length + records.length + asked.length > 1 && lines.length
            ? await version.createEntryJudges?.(options).lines({ request, lines, records, call })
            : undefined;
        const kept = left && [...lines.keys()].filter((at) => !left.gone.includes(at));
        const isGone = kept?.every((at) => left!.polite.includes(at)) === true;
        release();
        const isOpen = !verdict.told && !isGone;
        return { one, isOpen, isDoubtful: !!verdict.doubtful?.length, reads };
      }),
    );
    for (const { one, isOpen, isDoubtful, reads } of judged) {
      const mark = isOpen === one.isOpen ? "ok   " : "WRONG";
      const effect = isOpen ? `comes to them${isDoubtful ? ", in doubt" : ""}` : "settled";
      console.log(`${mark} ${one.group} ${one.kind}: ${one.name}: ${effect}`);
      if (isOpen !== one.isOpen) for (const read of reads) console.log(`        ${read}`);
    }
    for (const group of new Set(judged.map(({ one }) => one.group)))
      for (const kind of KINDS) {
        const count = (isOpen: boolean) => {
          const of = judged.filter(
            ({ one }) => one.group === group && one.kind === kind && one.isOpen === isOpen,
          );
          return `${of.filter((one) => one.isOpen !== isOpen).length} of ${of.length}`;
        };
        console.log(`${group}, ${kind}: hid ${count(true)}, told again ${count(false)}`);
      }
    console.log(`Spent $${meter.usd.toFixed(4)}`);
    if (failed) throw new Error(`${failed} requests failed, so these counts are not complete`);
  }
}
