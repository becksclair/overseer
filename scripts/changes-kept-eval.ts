/**
 * Counts, with the real judges and no call, whether a correction of something that is kept for the
 * owner is taken up while talk about it stays talk, whether a promise with nothing behind it is
 * noticed, and whether a change to a standing rule is traced to the owner's own words. Costs a
 * fraction of a cent a run.
 *
 * Usage: bun scripts/changes-kept-eval.ts [--group tuning|held] [--verbose]
 */
import { parseArgs } from "node:util";
import {
  createDecisionsClassifier,
  createPromiseJudge,
  createRuleChangeJudge,
  type TurnAnswer,
} from "../packages/provider-openai/src/intent.ts";
import { KEPT_TURNS, REPLIES, RULE_CHANGES } from "./changes-kept-set.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { asRequest, CALLS } from "./screen-look-eval.ts";
import { meterCalls } from "./voice-spend.ts";

const { values } = parseArgs({
  options: { group: { type: "string" }, verbose: { type: "boolean" } },
});
const apiKey = projectOpenAiKey();
if (!apiKey) throw new Error("OPENAI_API_KEY is needed");

const options = {
  apiKey,
  timeoutMs: 20_000,
  onUsage: meterCalls().observe,
  onError: (error: unknown) => {
    throw error;
  },
};
const inGroup = ({ group }: { group: string }) => !values.group || group === values.group;
/** Counts what was missed and what was taken for something that it is not. */
function report(name: string, verdicts: { wanted: boolean; got: boolean; line: string }[]) {
  const missed = verdicts.filter(({ wanted, got }) => wanted && !got);
  const taken = verdicts.filter(({ wanted, got }) => !wanted && got);
  const wanted = verdicts.filter((verdict) => verdict.wanted).length;
  console.log(
    `${name}: ${missed.length} of ${wanted} missed, ${taken.length} of ${verdicts.length - wanted} others taken for one`,
  );
  if (values.verbose) for (const { line } of [...missed, ...taken]) console.log(`  ${line}`);
}

const classify = createDecisionsClassifier(options);
for (const kind of ["plain", "briefed", "Mac", "Computer Use, briefed"])
  for (const activeTask of [undefined, "Look up the opening hours of the library"]) {
    const verdicts = await Promise.all(
      KEPT_TURNS.filter(inGroup).map(async (turn) => {
        let answer: TurnAnswer | undefined;
        const intent = await classify({
          ...asRequest({ ...turn, activeTask }, CALLS[kind]!),
          kept: turn.kept,
          onAnswer: (given) => (answer = given),
        });
        const { choice, confidence } = answer?.changesKept ?? {};
        return {
          wanted: turn.changes,
          got: intent === "steer" || intent === "delegate",
          line: `"${turn.said}" ${intent} (${answer?.choice} ${answer?.confidence.toFixed(2)}), changes what is kept: ${choice} ${confidence?.toFixed(2)}`,
        };
      }),
    );
    report(`Corrections, ${kind}, ${activeTask ? "work running" : "nothing running"}`, verdicts);
  }

const isPromised = createPromiseJudge(options);
report(
  "Promises",
  await Promise.all(
    REPLIES.filter(inGroup).map(async ({ promises, said, reply, askedEarlier = [] }) => ({
      wanted: promises,
      got: await isPromised({ said, reply, askedEarlier }),
      line: `"${said}" "${reply}"`,
    })),
  ),
);

const isOwners = createRuleChangeJudge(options);
report(
  "Changes to a rule",
  await Promise.all(
    RULE_CHANGES.filter(inGroup).map(async (change) => ({
      wanted: change.isOwners,
      got: (await isOwners(change)) === true,
      line: `${change.before} -> ${change.after}, after ${JSON.stringify(change.dialogue.at(-1))}`,
    })),
  ),
);
