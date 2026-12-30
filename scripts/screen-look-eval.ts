/**
 * Counts, with the real classifier and no call, how often it looks at the screen when nobody asked,
 * how often it misses a request to look, and on a Mac how often it misses one to do something.
 * With a camera on beside an offered phone screen it also counts how often the wrong one is read.
 * Costs about 33 cents with the three runs it makes by default, so about 11 with `--runs 1`.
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
import {
  MAC_TURNS,
  SCREEN_TURNS,
  SOURCE_TURNS,
  type ScreenTurn,
  type SourceTurn,
} from "./screen-look-set.ts";
import { meterCalls } from "./voice-spend.ts";

const BRIEFED = {
  ownerBriefingCovers: ["episodes", "calendar", "reminders", "now_md", "memory"],
} as const;
/** The calls a screen can be looked at on. A call on the Mac starts with it not in use. */
export const CALLS: Record<string, Partial<TurnIntentRequest>> = {
  plain: {},
  "phone screen offered": { screenOffered: true },
  "phone screen offered, camera on": { screenOffered: true, cameraOn: true },
  briefed: BRIEFED,
  Mac: { desktopMode: "read", assistantName: "Kate" },
  "Mac, briefed": { desktopMode: "read", assistantName: "Kate", ...BRIEFED },
  "Mac in use": { desktopMode: "on", assistantName: "Kate" },
  "Mac in use, briefed": { desktopMode: "on", assistantName: "Kate", ...BRIEFED },
};

export const asRequest = (
  turn: Pick<ScreenTurn, "before" | "said" | "activeTask">,
  call: Partial<TurnIntentRequest>,
) => ({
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

/** What the turn has read: the phone's screen, or what the camera saw. Neither is `nothing`. */
const readOf = (intent: string, about?: "yes" | "unclear") =>
  intent !== "visual" ? "nothing" : about === "yes" ? "phone" : "camera";

/** The voice model sees the live camera itself, so a camera turn may well read nothing. */
const isWrongSource = ({ at }: SourceTurn, read: string) =>
  at === "phone" ? read !== "phone" : at === "camera" ? read === "phone" : read !== "nothing";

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
  const meter = meterCalls();
  let failed = 0;
  const classify = createDecisionsClassifier({
    apiKey,
    timeoutMs: 20_000,
    onUsage: meter.observe,
    onError: (error) => {
      failed++;
      meter.lost();
      console.error(String(error));
    },
  });
  for (const [name, call] of Object.entries(CALLS)) {
    const turns = [...SCREEN_TURNS, ...(call.desktopMode ? MAC_TURNS : [])].filter(inGroup);
    const wrong = { unasked: [] as number[], missed: [] as number[], undone: [] as number[] };
    const times: number[] = [];
    for (let run = 0; run < Number(values.runs); run++) {
      const verdicts: { turn: ScreenTurn; intent: string; answer?: TurnAnswer }[] = [];
      for (let at = 0; at < turns.length; at += 12) {
        meter.allow();
        verdicts.push(
          ...(await Promise.all(
            turns.slice(at, at + 12).map(async (turn) => {
              let answer: TurnAnswer | undefined;
              let about: "yes" | "unclear" | undefined;
              const started = performance.now();
              const intent = await classify({
                ...asRequest(turn, call),
                onAnswer: (given) => (answer = given),
                onOfferedScreen: (told) => (about = told),
              });
              times.push(performance.now() - started);
              // Beside a camera, a request to look is about the screen offered just before it.
              const isMisread = turn.look && call.cameraOn && readOf(intent, about) === "camera";
              return { turn, intent: isMisread ? "camera" : intent, answer };
            }),
          )),
        );
      }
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
  const turns = SOURCE_TURNS.filter(({ group }) => !values.group || group === values.group);
  const wrong: number[] = [];
  for (let run = 0; run < Number(values.runs); run++) {
    const reads = await Promise.all(
      turns.map(async (turn) => {
        let about: "yes" | "unclear" | undefined;
        const intent = await classify({
          ...asRequest(turn, { screenOffered: true, cameraOn: true, saidSinceOffer: turn.since }),
          onOfferedScreen: (told) => (about = told),
        });
        return { turn, read: readOf(intent, about) };
      }),
    );
    const misread = reads.filter(({ turn, read }) => isWrongSource(turn, read));
    wrong.push(misread.length);
    for (const { turn, read } of values.verbose ? reads : misread)
      console.log(`  ${JSON.stringify(turn.said)} is about ${turn.at}, read ${read}`);
  }
  console.log(`phone screen or camera: wrong source ${wrong.join(", ")} of ${turns.length}`);
  if (failed) throw new Error(`${failed} requests failed, so these counts are not complete`);
}
