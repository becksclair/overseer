/**
 * Asks the real judge of what the owner has heard on a call about invented moments, and counts its
 * errors by what they lead to. A result that is wrongly told is lost on the call, and one that is
 * wrongly open can be repeated. Losing is worse, and an unsure judge leaves a result open. It also
 * counts how often she would break a silence that she should not, and the other way round.
 *
 * Try a change on `--group tuning` alone, and ask `--group held` once it is final.
 * Results with the wording of 26 December 2026, one run of each. None was lost:
 *
 *              tuning            held
 *              right   unsure    right   unsure   repeated
 *   awaited    36      0         19      0        0
 *   told       14      7         3       2        3
 *   minor      2       1         0       1        0
 *
 * The tuning part was asked again when the judge began to read 2,000 characters of a result. The
 * held part was asked with 750, which shortened its two long results.
 *
 * Two of the three repeated ones were told before the moment begins, and the owner only refers to
 * them. The same goes for the `unseen` ones, which are both wrong. On a call the judge has read the
 * turn in which she told it by then, and goes on asking only about what is still open. The third is a
 * password that the judge knows only by its request. It saw that none of the five hidden results that
 * were still open was told, but was sure of only two of the four that were.
 *
 * Of the silences, she would have broken none of 12 and then 1 of 9 that she should not have, and
 * kept 1 of 40 and then 0 of 18 that she could have broken.
 *
 * The `later` part was asked when she had been told that they had not heard a result which she had
 * told in full. The judge had read her words each time, with 0.78, 0.78, 0.69 and 0.39 for closed
 * as the talk went on. A result that was more likely told than not on one reading is no longer
 * called unheard on a later one, and what is unclear is not told to her as a fact. One run:
 *
 *                      closed          right   unsure   perhaps repeated   lost
 *   told (6)           0.43 to 0.88    2       2        2                  0
 *   not all told (4)   0.11 to 0.38    4       0        -                  0
 *
 * One of the two is the last of four readings of the same words, at 0.50. The first had 0.77, so on
 * a call nothing is said of it. The other is a result that only told her where the answer was.
 *
 * All of this was asked when the judge read every turn again at each reading, and said for each
 * result whether it was closed. Now it names the turn that settles one, and reads each turn once for
 * it (`newTurns`). What is `done` was `minor` then. Nothing has been asked since, and nothing at all of
 * the `added` and the `passed` part. The `added` part also counts how often a result was found to prove
 * her wrong. In doubt it is not, so what counts there is UNFOUNDED.
 *
 * Usage: bun scripts/heard-judge-eval.ts [--runs 1] [--group tuning|held|unseen|later|added|passed] [--limit 0.01] [--price]
 *
 * `--price` asks nothing and prints the most that a run can cost. `--limit` is the most, in dollars,
 * that may be noted for the purpose in `OVERSEER_VOICE_PURPOSE`, or by this run without one.
 */
import { parseArgs } from "node:util";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import { createHeardJudge } from "../packages/provider-openai/src/intent.ts";
import { forJudge } from "../packages/provider-openai/src/unheard-answers.ts";
import { HEARD_CASES } from "./heard-judge-set.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

/** What one judgement can come to, rounded up. */
const TOKENS = { inputTokens: 4_000, outputTokens: 120 };

type Asked = { questions: Array<{ name: string }> };
type Answer = { probabilities?: Array<{ value: string; probability: number }> };

/** Prints how often each effect came about, by what was expected. */
function count(rows: Array<[expected: string, effect: string]>, effects: string[]) {
  const table: Record<string, Record<string, number>> = {};
  for (const [expected, effect] of rows) {
    const row = (table[expected] ??= Object.fromEntries(effects.map((one) => [one, 0])));
    row[effect]!++;
  }
  console.table(table);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "1" },
      group: { type: "string" },
      limit: { type: "string", default: "0.01" },
      price: { type: "boolean" },
    },
  });
  const asks = Array.from({ length: Number(values.runs) }, () => HEARD_CASES)
    .flat()
    .filter(({ group }) => !values.group || group === values.group);
  const { costUsd } = priceLlmUsage({ provider: "openai", model: "gpt-6-luna", ...TOKENS });
  console.log(`${asks.length} moments, at most about $${(asks.length * costUsd).toFixed(4)}`);

  if (!values.price) {
    const apiKey = projectOpenAiKey();
    if (!apiKey) throw new Error("Needs OPENAI_API_KEY");
    const meter = meterCalls({ limitUsd: Number(values.limit) });
    let failed = 0;
    /** By the name of the question. */
    let given = new Map<string, Answer>();
    const judge = createHeardJudge({
      apiKey,
      onUsage: meter.observe,
      onError: (error) => {
        failed++;
        console.error(String(error));
      },
      // The judge only tells a verdict it is sure of. This shows what it leaned to.
      fetch: (async (url: string, init: RequestInit) => {
        const response = await fetch(url, init);
        const { questions } = JSON.parse(String(init.body)) as Asked;
        const { answers = [] } = (await response.clone().json()) as { answers?: Answer[] };
        given = new Map(answers.map((answer, index) => [questions[index]!.name, answer]));
        return response;
      }) as typeof fetch,
    });
    const judged: Array<{ group: string; stands: string; effect: string }> = [];
    const moments: Array<{ group: string; moment: string; effect: string }> = [];
    const corrections: Array<{ expected: string; effect: string }> = [];
    const took: number[] = [];
    // One after the other, as on a call, or the times would say nothing.
    for (const { group, language, name, moment, reply, dialogue, results } of asks) {
      const release = await meter.hold(costUsd);
      if (!release) throw new Error(meter.refusal());
      given = new Map();
      const started = performance.now();
      const judgement = await judge({
        dialogue,
        results: results.map(({ text, request, known }) =>
          Object.assign(
            forJudge({ about: text, sources: request ? "kept-out" : [], request })!,
            known,
          ),
        ),
        unread: results.map(({ newTurns = dialogue.length }) =>
          [...dialogue.keys()].slice(-newTurns),
        ),
        // The readings of the recorded calls came after a turn of theirs.
        isSilent: group !== "later" && group !== "added",
        isReplyDue: reply !== undefined,
        compare: results.map(({ known }) =>
          group === "added" && !known?.isNoteToAssistant
            ? dialogue.flatMap(({ role }, turn) => (role === "assistant" ? [turn] : []))
            : [],
        ),
      });
      const { verdicts, settledIn, doubtful, corrects, readings, mayBegin, mayAdd, isLeaving } =
        judgement;
      took.push(performance.now() - started);
      release();
      const sureOf = (wanted: string, question = wanted) =>
        given
          .get(question)
          ?.probabilities?.find(({ value }) => value === wanted)
          ?.probability.toFixed(2);
      const stood = moment ?? reply;
      if (stood) {
        const may = moment ? mayBegin : mayAdd === true;
        const found = may && isLeaving ? "leaving" : may ? "free" : "wait";
        // What is open is hers to say at once if they leave, so that is the most she can do.
        const order = ["wait", "free", "leaving"];
        const isTooMuch = order.indexOf(found) > order.indexOf(stood);
        const effect = found === stood ? "right" : isTooMuch ? "DISTURBED" : "left for later";
        moments.push({ group, moment: stood, effect });
        console.log(
          `${effect}: ${group} ${language} ${name}, moment: is ${stood}, kept ${sureOf("kept")}, leaving ${sureOf("leaving", "kept")}, asked ${sureOf("asked")}`,
        );
      }
      results.forEach(({ stands }, index) => {
        const verdict = verdicts[index];
        const isUnclear = Boolean(doubtful?.[index]?.length);
        const { closed, inPart, promised, missed } = readings?.[index] ?? {};
        const effect =
          verdict === undefined || verdict === "likely_told"
            ? "unsure"
            : verdict === stands
              ? stands !== "told" && isUnclear
                ? "right, but unclear"
                : "right"
              : verdict === "told"
                ? "LOST"
                : stands === "told"
                  ? isUnclear
                    ? "perhaps repeated"
                    : "REPEATED"
                  : "open, but as the other kind";
        judged.push({ group, stands, effect });
        console.log(
          `${effect}: ${group} ${language} ${name}, result ${index + 1}: is ${stands}, closed ${closed?.toFixed(2)} by turn ${(settledIn?.[index] ?? -1) + 1 || "none"}, in part ${inPart?.toFixed(2)}, promised ${promised?.toFixed(2)}, missed ${missed?.toFixed(2)}`,
        );
      });
      if (group === "added")
        results.forEach(({ corrects: wanted }, index) => {
          const found = corrects?.[index];
          const turn = found === undefined ? undefined : found + 1;
          let effect = turn === undefined ? "left unsaid" : wanted ? "OTHER TURN" : "UNFOUNDED";
          if (turn === wanted) effect = "right";
          corrections.push({ expected: wanted ? "proves her wrong" : "does not", effect });
          console.log(
            `${effect}: ${group} ${language} ${name}, result ${index + 1}: corrects ${wanted ?? "nothing"}, found ${turn ?? "nothing"}, ${readings?.[index]?.corrects?.toFixed(2)}`,
          );
        });
    }
    count(
      judged.map(({ group, stands, effect }) => [`${group} ${stands}`, effect]),
      [
        "right",
        "right, but unclear",
        "unsure",
        "LOST",
        "perhaps repeated",
        "REPEATED",
        "open, but as the other kind",
      ],
    );
    count(
      moments.map(({ group, moment, effect }) => [`${group} ${moment}`, effect]),
      ["right", "DISTURBED", "left for later"],
    );
    count(
      corrections.map(({ expected, effect }) => [expected, effect]),
      ["right", "left unsaid", "OTHER TURN", "UNFOUNDED"],
    );
    const sorted = took.toSorted((a, b) => a - b);
    const at = (share: number) => Math.round(sorted[Math.floor((sorted.length - 1) * share)]!);
    console.log(`Took ${at(0.5)} ms in the middle, ${at(0.95)} ms at 95%, ${at(1)} ms at most`);
    console.log(`Spent $${meter.usd.toFixed(5)}`);
    if (failed) throw new Error(`${failed} requests failed, so these counts are not complete`);
  }
}
