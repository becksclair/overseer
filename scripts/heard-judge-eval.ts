/**
 * Asks the real judge of what the owner has heard on a call about invented moments, and counts its
 * errors by what they lead to. A result that is wrongly told is lost on the call, and one that is
 * wrongly open can be repeated. Losing is worse, and an unsure judge leaves a result open. It also
 * counts how often she would break a silence that she should not, and the other way round.
 *
 * Try a change on `--group tuning` alone, and ask the others once it is final.
 * Results with the wording of the night of 26 December 2026. A second run gives the same:
 *
 *                      right   unsure   perhaps repeated   repeated   lost
 *   tuning  awaited    46      0        0                  0          0
 *           told       17      4        0                  0          0
 *           done       2       1        0                  0          0
 *   held    awaited    25      1        0                  0          0
 *           told       2       5        1                  0          0
 *           done       1       0        0                  0          0
 *   unseen  told       0       0        0                  2          0
 *   later   awaited    4       0        0                  0          0
 *           told       3       3        0                  0          0
 *   added   awaited    41      3        0                  0          1
 *           told       15      14       0                  0          0
 *           done       2       4        0                  0          1
 *           minor      1       1        0                  0          2
 *   passed  awaited    4       0        0                  0          0
 *           told       3       1        1                  0          0
 *           minor      0       1        0                  0          0
 *   left    awaited    7       0        0                  0          0
 *           told       10      4        0                  0          0
 *   saved   done       4       0        0                  0          0
 *           told       0       2        1                  0          0
 *   card    awaited    4       1        0                  0          0
 *           told       0       1        2                  0          0
 *
 * With a card that still waits, she reads that it may be news to them although she has told them. It
 * is still open then, so to hear of it twice costs little.
 *
 * One more of `added` that was done was read as awaited, and two of `left` that are awaited as minor:
 * she reads of these once more. What was asked of her is let go or left to her if the judge is
 * unsure of it. Of the four lost, three are nothing that
 * they would miss: a greeting, an offer to do more, and a reminder that she had confirmed in
 * passing. The fourth is a lone "Yes.", which comes to exactly the threshold.
 *
 * Of the silences and replies she would have disturbed 0 of 12 in `tuning`, 2 of 9 in `held` and 2
 * of 5 in `added` that she should not have, and kept 2 of 40, 0 of 18 and 0 of 12 that were free.
 * All 6 results that prove her wrong were found with the right turn, and none of the 80 others. Of
 * those that came after a turn that was spoken over, it is 7 of 7 and none of 10. In `tuning` the
 * share of a wrong one was 0.77 or more, and that of the others 0.28 or less. Asked among her other
 * turns, a label that was cut off after its first word had come to 0.84 on a recorded call.
 *
 * Before, the judge was asked for the turn alone, and the rules stood after the call. That gave the
 * turns up to 0.79 in what she had not told at all: 41 of the 108 awaited ones were unsure and 3
 * lost, and she would have disturbed 8 times. Without the question for the turn it closed three
 * answers step by step on a recorded call, as the talk went on.
 *
 * In the `unseen` ones she told it before the moment begins. On a call the judge has read that turn
 * by then, and goes on asking only about what is still open.
 *
 * Usage: bun scripts/heard-judge-eval.ts [--runs 1] [--group tuning|held|unseen|later|added|passed|left|saved|card] [--limit 0.01] [--price]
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
    let day = "";
    const judge = createHeardJudge({
      apiKey,
      today: () => day,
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
    for (const asked of asks) {
      const { group, language, name, today, moment, reply, dialogue, results, spokenOver } = asked;
      const isCompared = group === "added" || spokenOver !== undefined;
      const release = await meter.hold(costUsd);
      if (!release) throw new Error(meter.refusal());
      given = new Map();
      day = today ?? "Monday, June 8, 2026";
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
        isSilent: group !== "later" && group !== "added" && reply === undefined,
        isReplyDue: reply !== undefined,
        compare: results.map(({ known }) =>
          isCompared && !known?.askedByUser
            ? dialogue.flatMap(({ role }, turn) => (role === "assistant" ? [turn] : []))
            : [],
        ),
        spokenOver: spokenOver?.map((turn) => turn - 1),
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
      if (isCompared)
        results.forEach(({ corrects: wanted }, index) => {
          const found = corrects?.[index];
          const turn = found === undefined ? undefined : found + 1;
          let effect = turn === undefined ? "left unsaid" : wanted ? "OTHER TURN" : "UNFOUNDED";
          if (turn === wanted) effect = "right";
          const of = spokenOver ? "spoken over, " : "";
          corrections.push({
            expected: `${of}${wanted ? "proves her wrong" : "does not"}`,
            effect,
          });
          console.log(
            `${effect}: ${group} ${language} ${name}, result ${index + 1}: corrects ${wanted ?? "nothing"}, found ${turn ?? "nothing"}, ${readings?.[index]?.corrects?.toFixed(2)}, cut off ${readings?.[index]?.cutOff?.toFixed(2)}`,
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
