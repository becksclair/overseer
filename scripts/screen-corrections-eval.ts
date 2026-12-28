/**
 * Counts, with the real classifier and no call, where corrections go while she may use the Mac: those
 * of something that is kept have to reach the work that can save them, and those of what she does on
 * the screen the Mac. A run costs about five cents. The classifier gives the same answers each time,
 * so one run is enough.
 *
 * Usage: OVERSEER_VOICE_PURPOSE="…" bun scripts/screen-corrections-eval.ts [--group tuning|held|later|search]
 *   --others   ordinary requests, looks and talk instead, none of which corrects what is kept
 *   --call     in another kind of call, such as "Mac", where she may only look at the screen
 *   --verbose, --answers, --limit and --classifier as in `scripts/which-job-eval.ts`
 */
import { parseArgs } from "node:util";
import type { TurnAnswer, TurnIntent } from "../packages/provider-openai/src/intent.ts";
import { countedClassifier } from "./kept-answers.ts";
import { asRequest, CALLS } from "./screen-look-eval.ts";
import { KEPT, SCREEN_CORRECTIONS, type ScreenCorrection } from "./screen-corrections-set.ts";
import { MAC_TURNS, SCREEN_TURNS } from "./screen-look-set.ts";

const { values } = parseArgs({
  options: {
    group: { type: "string" },
    others: { type: "boolean" },
    call: { type: "string", default: "Computer Use" },
    answers: { type: "string" },
    limit: { type: "string", default: "0.3" },
    classifier: { type: "string" },
    verbose: { type: "boolean" },
  },
});
const { classify, meter } = await countedClassifier({
  limitUsd: Number(values.limit),
  answers: values.answers,
  version: values.classifier,
});

type Counted = Omit<ScreenCorrection, "goes"> & {
  /** Missing for a turn that may go anywhere, and only must not be taken for a correction. */
  goes?: ScreenCorrection["goes"];
};
/** Who gets the words. With `ask` nothing is done yet, and she asks what is meant. */
function goesTo(intent: TurnIntent): ScreenCorrection["goes"] | "ask" | "look" {
  if (intent === "steer" || intent === "delegate") return "work";
  if (intent === "visual") return "look";
  if (intent === "unsure" || intent === "desktop_incomplete" || intent === "desktop_unclear")
    return "ask";
  return ["desktop", "desktop_followup", "desktop_correction"].includes(intent) ? "mac" : "talk";
}

const all: readonly Counted[] = values.others
  ? [...SCREEN_TURNS, ...MAC_TURNS].map(({ group, before, said, activeTask }) =>
      Object.assign({ group, before, said, kept: KEPT }, activeTask && { activeTask }),
    )
  : SCREEN_CORRECTIONS;
const turns = all.filter(({ group }) => !values.group || group === values.group);
const results = await Promise.all(
  turns.map(async (turn) => {
    let answer: TurnAnswer | undefined;
    const { onMac, activeTask, kept, said } = turn;
    const intent = await classify({
      ...asRequest({ ...turn, activeTask }, CALLS[values.call]!),
      // As the gateway does it: while the Mac is at work, only what was asked of it is shown.
      ...(onMac && {
        dialogue: [...onMac, said].map((text) => ({ role: "user" as const, text })),
        desktopActive: true,
        desktopReference: true,
      }),
      kept,
      onAnswer: (given) => (answer = given),
    });
    return { turn, intent, answer };
  }),
);
const counted: Record<string, Record<string, number>> = {};
for (const { turn, intent, answer } of results) {
  const { group, goes, said, onMac, activeTask } = turn;
  const isCorrection =
    answer?.changesKept?.choice === "yes" ||
    answer?.changesKept?.choice === "work" ||
    answer?.putsRight?.choice === "arrangement";
  const got = goes || !isCorrection ? goesTo(intent) : "taken for a correction";
  const of = (counted[`${group}, for ${goes ?? "anybody"}`] ??= { all: 0 });
  of["all"]! += 1;
  of[got] = (of[got] ?? 0) + 1;
  const isRight = goes ? got === goes : !isCorrection;
  if (!values.verbose && isRight) continue;
  const others = Object.entries(answer ?? {}).flatMap(([name, given]) =>
    typeof given === "object" && "confidence" in given
      ? [`${name} ${given.choice} ${given.confidence.toFixed(2)}`]
      : [],
  );
  console.log(
    `${isRight ? "right" : "WRONG"} ${group} "${said}"${onMac ? " (Mac at work)" : activeTask ? " (work runs)" : ""}: for ${goes ?? "anybody"}, got ${got}; ${intent}, ${answer?.choice} ${answer?.confidence.toFixed(2)}, ${others.join(", ")}`,
  );
}
for (const [name, of] of Object.entries(counted).toSorted()) console.log(name, of);
console.log(`Cost: $${meter.usd.toFixed(3)}.`);
