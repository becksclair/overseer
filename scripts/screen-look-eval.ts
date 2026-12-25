/**
 * Counts, with the real classifier and no call, how often it looks at the screen when nobody asked
 * and how often it misses a request to look. Costs a fraction of a cent a run.
 *
 * Usage: bun scripts/screen-look-eval.ts [--runs 3] [--group tuning|held] [--verbose]
 */
import { parseArgs } from "node:util";
import {
  createDecisionsClassifier,
  type TurnAnswer,
  type TurnIntentRequest,
} from "../packages/provider-openai/src/intent.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { SCREEN_TURNS, type ScreenTurn } from "./screen-look-set.ts";

/** The calls a screen can be looked at on: without Computer Use, briefed at the start, and with it. */
export const CALLS: Record<string, Partial<TurnIntentRequest>> = {
  plain: {},
  "phone screen offered": { screenOffered: true },
  briefed: { ownerBriefingCovers: ["episodes", "calendar", "reminders", "now_md", "memory"] },
  "Computer Use": { desktopMode: "on", assistantName: "Kate" },
};

export const asRequest = (turn: ScreenTurn, call: Partial<TurnIntentRequest>) => ({
  dialogue: [
    ...turn.before.slice(-6).map((text, index, { length }) => ({
      role: (length - index) % 2 ? ("assistant" as const) : ("user" as const),
      text,
    })),
    { role: "user" as const, text: turn.said },
  ],
  allowVisual: true,
  allowHangup: true,
  analysis: "available" as const,
  ...(turn.activeTask && { activeTask: turn.activeTask }),
  ...call,
});

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "3" },
      group: { type: "string" },
      verbose: { type: "boolean" },
    },
  });
  const apiKey = projectOpenAiKey();
  if (!apiKey) throw new Error("Needs OPENAI_API_KEY");
  const turns = SCREEN_TURNS.filter(({ group }) => !values.group || group === values.group);
  let failed = 0;
  const classify = createDecisionsClassifier({
    apiKey,
    timeoutMs: 20_000,
    onError: (error) => {
      failed++;
      console.error(String(error));
    },
  });
  for (const [name, call] of Object.entries(CALLS)) {
    const wrong = { unasked: [] as number[], missed: [] as number[] };
    const times: number[] = [];
    for (let run = 0; run < Number(values.runs); run++) {
      const verdicts: { turn: ScreenTurn; intent: string; answer?: TurnAnswer }[] = [];
      for (let at = 0; at < turns.length; at += 12)
        verdicts.push(
          ...(await Promise.all(
            turns.slice(at, at + 12).map(async (turn) => {
              let answer: TurnAnswer | undefined;
              const started = performance.now();
              const intent = await classify({
                ...asRequest(turn, call),
                onAnswer: (given) => (answer = given),
              });
              times.push(performance.now() - started);
              return { turn, intent, answer };
            }),
          )),
        );
      const errors = verdicts.filter(({ turn, intent }) => (intent === "visual") !== turn.look);
      wrong.unasked.push(errors.filter(({ turn }) => !turn.look).length);
      wrong.missed.push(errors.filter(({ turn }) => turn.look).length);
      for (const { turn, intent, answer } of values.verbose ? verdicts : run ? [] : errors)
        console.log(
          `  ${(intent === "visual") === turn.look ? "ok " : turn.look ? "MISSED " : "UNASKED"} ${intent} ${JSON.stringify(turn.said)} ${Object.entries(
            answer?.probabilities ?? {},
          )
            .toSorted(([, a], [, b]) => b - a)
            .slice(0, 3)
            .map(([choice, chance]) => `${choice} ${chance.toFixed(2)}`)
            .join(", ")}`,
        );
    }
    const ordinary = turns.filter(({ look }) => !look).length;
    times.sort((a, b) => a - b);
    console.log(
      `${name}: looked unasked ${wrong.unasked.join(", ")} of ${ordinary}; missed a request ${wrong.missed.join(", ")} of ${turns.length - ordinary}; median ${Math.round(times[Math.floor(times.length / 2)]!)} ms`,
    );
  }
  if (failed) throw new Error(`${failed} requests failed, so these counts are not complete`);
}
