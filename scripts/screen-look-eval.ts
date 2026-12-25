/**
 * Counts, with the real classifier and no call, how often it looks at the screen when nobody asked,
 * how often it misses a request to look, and on a Mac how often it misses one to do something.
 * Costs a fraction of a cent a run.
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
import { MAC_TURNS, SCREEN_TURNS, type ScreenTurn } from "./screen-look-set.ts";

const BRIEFED = {
  ownerBriefingCovers: ["episodes", "calendar", "reminders", "now_md", "memory"],
} as const;
/** The calls a screen can be looked at on. A call on the Mac starts with Computer Use off. */
export const CALLS: Record<string, Partial<TurnIntentRequest>> = {
  plain: {},
  "phone screen offered": { screenOffered: true },
  briefed: BRIEFED,
  Mac: { desktopMode: "read", assistantName: "Kate" },
  "Mac, briefed": { desktopMode: "read", assistantName: "Kate", ...BRIEFED },
  "Computer Use": { desktopMode: "on", assistantName: "Kate" },
  "Computer Use, briefed": { desktopMode: "on", assistantName: "Kate", ...BRIEFED },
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
  // The gateway passes on what she just asked only while she may operate the Mac.
  ...(call.desktopMode === "on" &&
    turn.before.at(-1)!.includes("?") && { assistantAsked: turn.before.at(-1)! }),
  ...call,
});

/** An action that was only looked at counts as a look nobody asked for. */
const faultOf = ({ look, action }: ScreenTurn, intent: string) => {
  if (look) return intent === "visual" ? undefined : "missed";
  if (intent === "visual") return "unasked";
  return action && intent !== "desktop" ? "undone" : undefined;
};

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
  const inGroup = ({ group }: ScreenTurn) => !values.group || group === values.group;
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
    const turns = [...SCREEN_TURNS, ...(call.desktopMode ? MAC_TURNS : [])].filter(inGroup);
    const wrong = { unasked: [] as number[], missed: [] as number[], undone: [] as number[] };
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
      const errors = verdicts.filter(({ turn, intent }) => faultOf(turn, intent));
      for (const kind of ["unasked", "missed", "undone"] as const)
        wrong[kind].push(
          errors.filter(({ turn, intent }) => faultOf(turn, intent) === kind).length,
        );
      for (const { turn, intent, answer } of values.verbose ? verdicts : run ? [] : errors)
        console.log(
          `  ${(faultOf(turn, intent) ?? "ok").toUpperCase().padEnd(7)} ${intent} ${JSON.stringify(turn.said)} ${Object.entries(
            answer?.probabilities ?? {},
          )
            .toSorted(([, a], [, b]) => b - a)
            .slice(0, 3)
            .map(([choice, chance]) => `${choice} ${chance.toFixed(2)}`)
            .join(", ")}`,
        );
    }
    const looks = turns.filter(({ look }) => look).length;
    const actions = turns.filter(({ action }) => action).length;
    times.sort((a, b) => a - b);
    console.log(
      `${name}: looked unasked ${wrong.unasked.join(", ")} of ${turns.length - looks}; missed a request ${wrong.missed.join(", ")} of ${looks}; ${actions ? `did not take up an action ${wrong.undone.join(", ")} of ${actions}; ` : ""}median ${Math.round(times[Math.floor(times.length / 2)]!)} ms`,
    );
  }
  if (failed) throw new Error(`${failed} requests failed, so these counts are not complete`);
}
