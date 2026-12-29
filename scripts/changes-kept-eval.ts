/**
 * Counts, with the real judges and no call, whether a correction of something that is kept for the
 * owner is taken up while talk about it stays talk, whether a wish for the future said in passing is
 * told from one for this time, also where it replaces one that was never saved, whether a promise with
 * nothing behind it is noticed, and whether a change to a standing rule is traced to the owner's own
 * words. Costs a few cents a run.
 *
 * Usage: bun scripts/changes-kept-eval.ts [--group tuning|held]
 *   [--only corrections|wishes|unsaved|promises|rules] [--verbose] [--books <file>]
 *
 * `--books` notes the cost in another file than the one that all scripts share.
 */
import { parseArgs } from "node:util";
import {
  createDecisionsClassifier,
  createPromiseJudge,
  createRuleChangeJudge,
  createWishJudge,
  type TurnAnswer,
} from "../packages/provider-openai/src/intent.ts";
import {
  KEPT_TURNS,
  REPLIES,
  RULE_CHANGES,
  RULE_REMOVALS,
  UNSAVED_TURNS,
  WISH_TURNS,
  type KeptTurn,
  type WishTurn,
} from "./changes-kept-set.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { asRequest, CALLS } from "./screen-look-eval.ts";
import { meterCalls } from "./voice-spend.ts";

const { values } = parseArgs({
  options: {
    group: { type: "string" },
    only: { type: "string" },
    verbose: { type: "boolean" },
    books: { type: "string" },
  },
});
const apiKey = projectOpenAiKey();
if (!apiKey) throw new Error("OPENAI_API_KEY is needed");

const meter = meterCalls(values.books === undefined ? {} : { path: values.books });
const options = {
  apiKey,
  timeoutMs: 20_000,
  onUsage: meter.observe,
  onError: (error: unknown) => {
    throw error;
  },
};
const isWanted = (part: string) => !values.only || part === values.only;
const inGroup = ({ group }: { group: string }) => !values.group || group === values.group;
type Verdict = { wanted: boolean; got: boolean; line: string };
/** Counts what was missed and what was taken for something that it is not. */
function report(name: string, verdicts: Verdict[]) {
  const missed = verdicts.filter(({ wanted, got }) => wanted && !got);
  const taken = verdicts.filter(({ wanted, got }) => !wanted && got);
  const wanted = verdicts.filter((verdict) => verdict.wanted).length;
  console.log(
    `${name}: ${missed.length} of ${wanted} missed, ${taken.length} of ${verdicts.length - wanted} others taken for one`,
  );
  if (values.verbose) for (const { line } of [...missed, ...taken]) console.log(`  ${line}`);
}

const classify = createDecisionsClassifier(options);
type Judged = { intent: string; answer: TurnAnswer | undefined; isLasting: boolean };
/** Reports how each turn is judged, on the calls that differ in what the judge is told. */
async function judgeTurns<Turn extends Pick<KeptTurn, "group" | "kept" | "before" | "said">>(
  name: string,
  turns: readonly Turn[],
  read: (turn: Turn, judged: Judged) => Verdict,
  unsavedOf?: (turn: Turn) => readonly string[],
) {
  for (const kind of ["plain", "briefed", "Mac", "Mac in use, briefed"])
    for (const activeTask of [undefined, "Look up the opening hours of the library"]) {
      const verdicts = await Promise.all(
        turns.filter(inGroup).map(async (turn) => {
          let answer: TurnAnswer | undefined;
          let isLasting = false;
          const intent = await classify({
            ...asRequest({ ...turn, activeTask }, CALLS[kind]!),
            kept: turn.kept,
            unsaved: unsavedOf?.(turn),
            onAnswer: (given) => (answer = given),
            onLasting: () => (isLasting = true),
          });
          return read(turn, { intent, answer, isLasting });
        }),
      );
      report(`${name}, ${kind}, ${activeTask ? "work running" : "nothing running"}`, verdicts);
    }
}
const shown = (answer: { choice: string; confidence: number } | undefined) =>
  `${answer?.choice} ${answer?.confidence.toFixed(2)}`;
const isWork = (intent: string) => intent === "steer" || intent === "delegate";

if (isWanted("corrections"))
  await judgeTurns("Corrections", KEPT_TURNS, ({ changes, said }, { intent, answer }) => ({
    wanted: changes,
    got: isWork(intent),
    line: `"${said}" ${intent} (${shown(answer)}), changes what is kept: ${shown(answer?.changesKept)}, lasting: ${shown(answer?.lastingWish)}`,
  }));

const readWish = ({ wish, said }: WishTurn, judged: Judged): Verdict => ({
  wanted: wish === "lasting",
  got: judged.isLasting,
  line: `${wish}: "${said}" ${judged.intent} (${shown(judged.answer)}), lasting: ${shown(judged.answer?.lastingWish)}, changes what is kept: ${shown(judged.answer?.changesKept)}`,
});
if (isWanted("wishes")) await judgeTurns("Lasting wishes", WISH_TURNS, readWish);

if (isWanted("unsaved")) {
  const judgeWish = createWishJudge(options);
  const requests = new Map(UNSAVED_TURNS.filter(inGroup).map((turn) => [turn.request, turn]));
  // As on a call, only what the judge finds to be a wish is told with the turns.
  const wishes = new Set<string>();
  report(
    "Written requests that were wishes",
    await Promise.all(
      [...requests].map(async ([request, { wasWish }]) => {
        const got = await judgeWish(request);
        if (got) wishes.add(request);
        return { wanted: wasWish, got, line: `"${request}"` };
      }),
    ),
  );
  await judgeTurns("Wishes after a request that failed", UNSAVED_TURNS, readWish, ({ request }) =>
    wishes.has(request) ? [request] : [],
  );
}

if (isWanted("promises")) {
  const isPromised = createPromiseJudge(options);
  report(
    "Promises",
    await Promise.all(
      REPLIES.filter(inGroup).map(
        async ({ promises, said, reply, askedEarlier = [], done = [] }) => ({
          wanted: promises,
          got: await isPromised({ said, reply, askedEarlier, done }),
          line: `"${said}" "${reply}"`,
        }),
      ),
    ),
  );
}

if (isWanted("rules")) {
  const isOwners = createRuleChangeJudge(options);
  for (const [name, changes] of [
    ["Changes to a rule", RULE_CHANGES],
    ["Removals of a rule", RULE_REMOVALS],
  ] as const)
    report(
      name,
      await Promise.all(
        changes.filter(inGroup).map(async (change) => ({
          wanted: change.isOwners,
          got: (await isOwners(change)) === true,
          line: `${change.before} -> ${change.after}, after ${JSON.stringify(change.dialogue.at(-1))}`,
        })),
      ),
    );
}
console.log(`$${meter.usd.toFixed(3)}`);
