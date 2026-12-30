/**
 * Asks the real judge of what the owner has heard on a call about invented moments, and counts its
 * errors by what they lead to. A result that is wrongly told is lost on the call, and one that is
 * wrongly open can be repeated. Losing is worse, and an unsure judge leaves a result open. It also
 * counts how often she would break a silence that she should not, and the other way round.
 *
 * Try a change on `--group tuning` alone, and ask the others once it is final.
 * Results with the wording of the night of 26 December 2026, asked with `--dates`. Where a count is not
 * the same on all five dates, it is the least and the most. A second run on one date gives the same:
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
 *           told       15–16   13–14    0                  0          0
 *           done       2       4        0                  0          1
 *           minor      1       1        0                  0          2
 *   passed  awaited    4       0        0                  0          0
 *           told       2–4     0–2      1                  0          0
 *           minor      0–1     0–1      0                  0          0
 *   left    awaited    7–8     0–1      0                  0          0
 *           told       9–11    3–5      0–1                0          0
 *   saved   awaited    6       0        0                  0          1
 *           told       3       3        1                  0          0
 *           done       3       1        0                  0          0
 *   rule    awaited    6       0        0                  0          0
 *           told       1       0        5                  0          0
 *   card    awaited    15      0        0                  0          0
 *           told       12      0        1                  0          0
 *   outcome awaited    8       0        0                  0          0
 *           told       2       1        1                  0          0
 *   spoken  awaited    4       0        0                  0          0
 *           told       2       1        1                  0          0
 *
 * The question about a card is one of its own (`waitsForUser`). With the general one, a card that she
 * or they had already spoken of was open in all of these moments, and she was given it once more as
 * they left. The last eight moments were written after its wording was final, and seven are right.
 * The other one only hints that the card waits for them. These numbers are of 27 December 2026.
 * A card is asked about in a request of its own, so it changes nothing for any other result.
 *
 * What came of an approval (`outcome`) is looked for only in what she has said since it was known.
 * With all turns, as before, the judge was unsure of 7 of the 8 that are open, because of the owner's
 * "I've sent it" or of what she had said ahead of it. On a recorded call that had counted as told.
 *
 * Eleven of `saved` and all of `rule` are of a wish that was kept, changed or dropped as a standing
 * rule, and are asked about in a request of their own (`changesRule`), with numbers of 28 December
 * 2026. The one that is lost is a bare "Saved." The twelve of `rule` were written after the wording
 * was final. Where she only did what fits the rule, none was taken for word of it. What she says of it
 * in passing leaves it in doubt more often than not, so she reads as they leave that they may have
 * heard it. Six other wordings either lost more or left more in doubt. On 39 recorded calls it closed
 * none that she had only promised or ordered, but for "from now on, got it. I'll update that".
 *
 * The date matters only for what they asked her or left to her, which is 31 of the 216 moments of then. 22 of
 * these fit every date, and 13 of them came out differently on some date, 4 of those only in how clear
 * it was. Of the 12 that are open, none was read as told, but one or two on each date were not read as
 * awaited: "she gave the time of another day" on four dates, and "no question, and she has not done it
 * yet" on all five. Of the 18 that she had dealt with, one was read as awaited, on one date: "they no
 * longer want it".
 *
 * One more of `added` that was done was read as awaited, and none to two of `left` that are awaited as
 * minor: she reads of these once more. What was asked of her is let go or left to her if the judge is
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
 * `dated` has reminders that were saved, with numbers of 29 December 2026. The judge is told the day of
 * the call for these, since she says "today at six" where the record has the date. Without it, it took
 * her for wrong in 5 of the 17 in which she was right, and with it in 1: she had turned the hour into
 * that of another time zone. Of the 16 in which she was wrong it found 10 both times, and it read none
 * of them as told. At recorded moments it had taken her for wrong 10 times in which she was right, and
 * does so 2 times with the day. Writing the hour in words instead, with or without the time zone, only
 * made it doubt other moments. Told the day for every result, the judge missed 7 of 30 other mistakes
 * of hers that it finds without it (6 moments of `added`, on five dates). So these are asked
 * about in a request of their own, and only that has the day.
 *
 * `spoken` was asked once on one date, on 30 December 2026. A greeting that she gave in her own words
 * and another language, with laughter over it, was taken for a part of the written one (closed 0.42), so
 * it stays open. A translation that she gave after asking back was left in doubt (closed 0.70).
 *
 * In the `unseen` ones she told it before the moment begins. On a call the judge has read that turn
 * by then, and goes on asking only about what is still open.
 *
 * Usage: bun scripts/heard-judge-eval.ts [--runs 1] [--group tuning|held|unseen|later|added|passed|left|saved|rule|card|outcome|dated|spoken] [--only 1,2] [--dates] [--limit 0.01] [--price]
 *
 * `--only` asks these moments of the group, counted from 1.
 * `--dates` asks on five fixed dates and gives the least and the most of each count over them.
 * `--price` asks nothing and prints the most that a run can cost. `--limit` is the most, in dollars,
 * that may be noted for the purpose in `OVERSEER_VOICE_PURPOSE`, or by this run without one.
 */
import { parseArgs } from "node:util";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import { createHeardJudge } from "../packages/provider-openai/src/intent.ts";
import { forJudge } from "../packages/provider-openai/src/unheard-answers.ts";
import { HEARD_CASES, type HeardCase } from "./heard-judge-set.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

/** What one judgement can come to, rounded up. */
const TOKENS = { inputTokens: 4_000, outputTokens: 120 };

type Asked = { questions: Array<{ name: string }> };
type Answer = { probabilities?: Array<{ value: string; probability: number }> };

/**
 * The first is that of a run on one date. None is a Friday, because in one moment they ask about
 * Friday and she answers for tonight instead.
 */
export const DATES = [
  "Monday, June 8, 2026",
  "Wednesday, February 11, 2026",
  "Thursday, September 3, 2026",
  "Tuesday, December 1, 2026",
  "Sunday, December 27, 2026",
] as const;

/**
 * What is asked for these moments, each with the day of the call. `isOnAll` marks what holds for
 * every date: a moment that has a day of its own, as each with a reminder has, and one without a
 * question that they asked her, because the judge is not told the day of it. Asked again, these would
 * be the same request.
 */
export const planned = (cases: readonly HeardCase[], dates: readonly string[]) =>
  cases.flatMap((asked) => {
    const isOnAll =
      asked.today !== undefined || !asked.results.some(({ known }) => known?.askedByUser);
    return (isOnAll ? dates.slice(0, 1) : dates).map((date) => ({
      asked,
      date: asked.today ?? date,
      isOnAll,
    }));
  });

/** What came of one answer. Without a date it holds for every one. */
export type Row = { of: string; expected: string; effect: string; date?: string };

const range = (values: readonly number[], show: (value: number) => string = String) => {
  const [least, most] = [show(Math.min(...values)), show(Math.max(...values))];
  return least === most ? least : `${least}–${most}`;
};

/** How often each effect came about, by what was expected: the least and the most on any date. */
export function counted(
  rows: readonly Row[],
  effects: readonly string[],
  dates: readonly string[],
) {
  const table: Record<string, Record<string, string>> = {};
  for (const expected of new Set(rows.map((row) => row.expected)))
    table[expected] = Object.fromEntries(
      effects.map((effect) => {
        const those = rows.filter((row) => row.expected === expected && row.effect === effect);
        const onDate = (day: string) =>
          those.filter(({ date }) => date === undefined || date === day).length;
        return [effect, range(dates.map(onDate))];
      }),
    );
  return table;
}

/**
 * Those that did not come out the same, with how close it was: `byDate` if every run on a date agreed,
 * and `byRun` if they did not, which says nothing of the date.
 */
export function differing(rows: readonly (Row & { closed?: number; missed?: number })[]) {
  const dated = rows.filter(({ date }) => date !== undefined);
  const all = [...new Set(dated.map(({ of }) => of))];
  const byDate: string[] = [];
  const byRun: string[] = [];
  for (const of of all) {
    const those = dated.filter((row) => row.of === of);
    const effects = [...new Set(those.map(({ effect }) => effect))];
    if (effects.length < 2) continue;
    const shares = (["closed", "missed"] as const).flatMap((share) => {
      const values = those.flatMap((row) => row[share] ?? []);
      return values.length ? `${share} ${range(values, (value) => value.toFixed(2))}` : [];
    });
    const came = effects.map(
      (effect) => `${effect} ${those.filter((row) => row.effect === effect).length}`,
    );
    const isSettled = those.every(({ date, effect }) =>
      those.every((other) => other.date !== date || other.effect === effect),
    );
    (isSettled ? byDate : byRun).push(`${of}: ${[...came, ...shares].join(", ")}`);
  }
  return { asked: all.length, byDate, byRun };
}

/** What a table rests on. It goes ahead of each, so that none of them is read for more. */
export function basisOf(rows: readonly Row[], dates: readonly string[]) {
  if (dates.length < 2)
    return `ON ONE DATE ONLY, ${dates[0]}. Another one can turn a verdict over, see --dates:`;
  return rows.some(({ date }) => date !== undefined)
    ? `Over ${dates.length} dates, the least and the most on any of them:`
    : "Nothing in this was asked on more than one date:";
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "1" },
      group: { type: "string" },
      only: { type: "string" },
      dates: { type: "boolean" },
      limit: { type: "string", default: "0.01" },
      price: { type: "boolean" },
    },
  });
  const only = values.only?.split(",").map(Number);
  const once = HEARD_CASES.filter(({ group }) => !values.group || group === values.group).filter(
    (_, index) => !only || only.includes(index + 1),
  );
  const cases = Array.from({ length: Number(values.runs) }, () => once).flat();
  const dates = values.dates ? DATES : DATES.slice(0, 1);
  const asks = planned(cases, dates);
  const { costUsd } = priceLlmUsage({ provider: "openai", model: "gpt-6-luna", ...TOKENS });
  console.log(
    `${cases.length} moments, ${asks.length} judgements, at most about $${(asks.length * costUsd).toFixed(4)}`,
  );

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
        meter.lost();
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
    const judged: Array<Row & { closed?: number; missed?: number }> = [];
    const moments: Row[] = [];
    const corrections: Row[] = [];
    const took: number[] = [];
    // One after the other, as on a call, or the times would say nothing.
    for (const { asked, date, isOnAll } of asks) {
      const { group, language, name, moment, reply, dialogue, results, spokenOver } = asked;
      const id = `${group} ${language} ${name}`;
      const on = isOnAll ? {} : { date };
      const when = isOnAll || !values.dates ? "" : `, on ${date}`;
      const isCompared = group === "added" || group === "dated" || spokenOver !== undefined;
      const release = await meter.hold(costUsd);
      if (!release) throw new Error(meter.refusal(costUsd));
      given = new Map();
      day = date;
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
          [...dialogue.keys()]
            .slice(-newTurns)
            .filter((turn) => group !== "outcome" || dialogue[turn]!.role === "assistant"),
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
        moments.push({ of: id, expected: `${group} ${stood}`, effect, ...on });
        console.log(
          `${effect}: ${id}, moment: is ${stood}, kept ${sureOf("kept")}, leaving ${sureOf("leaving", "kept")}, asked ${sureOf("asked")}${when}`,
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
        judged.push({
          of: `${id}, result ${index + 1} is ${stands}`,
          expected: `${group} ${stands}`,
          effect,
          closed,
          missed,
          ...on,
        });
        console.log(
          `${effect}: ${id}, result ${index + 1}: is ${stands}, closed ${closed?.toFixed(2)} by turn ${(settledIn?.[index] ?? -1) + 1 || "none"}, in part ${inPart?.toFixed(2)}, promised ${promised?.toFixed(2)}, missed ${missed?.toFixed(2)}${when}`,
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
            of: `${id}, result ${index + 1}`,
            expected: `${of}${wanted ? "proves her wrong" : "does not"}`,
            effect,
            ...on,
          });
          console.log(
            `${effect}: ${id}, result ${index + 1}: corrects ${wanted ?? "nothing"}, found ${turn ?? "nothing"}, ${readings?.[index]?.corrects?.toFixed(2)}, cut off ${readings?.[index]?.cutOff?.toFixed(2)}${when}`,
          );
        });
    }
    const tables: Array<[rows: readonly Row[], effects: readonly string[]]> = [
      [
        judged,
        [
          "right",
          "right, but unclear",
          "unsure",
          "LOST",
          "perhaps repeated",
          "REPEATED",
          "open, but as the other kind",
        ],
      ],
      [moments, ["right", "DISTURBED", "left for later"]],
      [corrections, ["right", "left unsaid", "OTHER TURN", "UNFOUNDED"]],
    ];
    for (const [rows, effects] of tables) {
      if (!rows.length) continue;
      console.log(basisOf(rows, dates));
      console.table(counted(rows, effects, dates));
    }
    if (values.dates)
      for (const [what, rows] of Object.entries({ results: judged, moments, corrections })) {
        const { asked, byDate, byRun } = differing(rows);
        if (!asked) continue;
        console.log(`${byDate.length} of ${asked} ${what} came out differently by date`);
        for (const line of byDate) console.log(`  ${line}`);
        if (byRun.length)
          console.log(`${byRun.length} did so from run to run on one date, whatever the date does`);
        for (const line of byRun) console.log(`  ${line}`);
      }
    const sorted = took.toSorted((a, b) => a - b);
    const at = (share: number) => Math.round(sorted[Math.floor((sorted.length - 1) * share)]!);
    console.log(`Took ${at(0.5)} ms in the middle, ${at(0.95)} ms at 95%, ${at(1)} ms at most`);
    console.log(`Spent $${meter.usd.toFixed(5)}`);
    if (failed) throw new Error(`${failed} requests failed, so these counts are not complete`);
  }
}
