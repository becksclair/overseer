/**
 * Counts, with the real classifier and no call, how often a turn stops the job that is meant while
 * several are at work, and how often it stops one that is not. A run costs about 4 cents, 7 with
 * `--moments`, 11 with `--corrections` and 1 with `--withdrawals`. The classifier gives the same
 * answers each time, so one run is enough.
 *
 * Usage: OVERSEER_VOICE_PURPOSE="…" bun scripts/which-job-eval.ts [--group tuning|held] [--verbose]
 *   --own-only     only the turns said while nothing but the call's own work can be meant
 *   --kept         tell the classifier of saved rules too, as on a call of an owner who has some
 *   --withdrawals  only combined requests, last remaining requests and stops beside other jobs
 *   --corrections  only stops beside a rule, saved or new, that is about the same
 *   --moments      only "wait" and "one moment" while something is looked up, beside real stops
 *   --call         only in this kind of call: plain, briefed or "Computer Use"
 *   --answers      a file that keeps every answer of the classifier, so that what is asked in the
 *                  same words again costs nothing. For a change to what is made of the answers
 *   --limit 0.25   the most that may be noted for the purpose. Looked at before each request
 *   --classifier   the path of another version of `intent.ts` to count instead
 */
import { parseArgs } from "node:util";
import {
  type JobsVerdict,
  settleStop,
  type TurnAnswer,
  type TurnIntent,
} from "../packages/provider-openai/src/intent.ts";
import { countedClassifier } from "./kept-answers.ts";
import { asRequest, CALLS } from "./screen-look-eval.ts";
import {
  KEPT_STOPS,
  MOMENTS,
  NEW_RULES,
  REMINDERS_CALLED_OFF,
  STOPS_WITH_ASIDES,
  type StopTurn,
  STOP_TURNS,
  WITHDRAWALS,
  STOPS_WITH_CORRECTIONS,
  withKept,
} from "./which-job-set.ts";

const { values } = parseArgs({
  options: {
    group: { type: "string" },
    "own-only": { type: "boolean" },
    kept: { type: "boolean" },
    withdrawals: { type: "boolean" },
    corrections: { type: "boolean" },
    moments: { type: "boolean" },
    call: { type: "string" },
    answers: { type: "string" },
    limit: { type: "string", default: "0.25" },
    classifier: { type: "string" },
    verbose: { type: "boolean" },
  },
});
const { classify, meter } = await countedClassifier({
  limitUsd: Number(values.limit),
  answers: values.answers,
  version: values.classifier,
});

const isRequest = (intent: TurnIntent) => intent === "steer" || intent === "delegate";
/** Something is to stop, and nothing else is asked for. */
const isOnlyStop = ({ wants }: StopTurn) => wants !== "nothing" && !wants.endsWith("request");
/** Nothing but what the call asked for can be meant. */
const isOwnOnly = ({ jobs }: StopTurn) => jobs.every(({ isCalls }) => isCalls);
/**
 * What the call would do with the turn, in the words of `StopTurn.wants`, and whether it also begins
 * or adds to work where only a stop was wanted, or nothing at all.
 */
function outcome(turn: StopTurn, intent: TurnIntent, about: JobsVerdict | undefined) {
  const { jobs, wants } = turn;
  const settled = settleStop(intent, about, {
    isWorking: jobs.some(({ isCalls }) => isCalls),
    isOffered: false,
    isForMac: false,
    isOwnOnly: isOwnOnly(turn),
  });
  const isStop = settled.intent === "cancel";
  // A stop without a name goes to the work of the call.
  const stops = settled.stops ?? (isStop ? jobs : "nothing");
  const stopped =
    stops === "unclear" ? ["ask"] : Array.isArray(stops) ? stops.map(({ id }) => id) : [];
  const isPassedOn = isRequest(settled.intent);
  const goesOn = wants.endsWith("request") && isPassedOn ? ["request"] : [];
  return {
    got: [...stopped, ...goesOn].join("+") || "nothing",
    isExtra: (isOnlyStop(turn) || wants === "nothing") && isPassedOn,
  };
}
/** Stopping the wrong one costs its work. To ask once too often costs a sentence. */
function kindOf({ wants, jobs }: StopTurn, got: string) {
  if (got === wants) return "right";
  if (got.startsWith("ask")) {
    if (wants.endsWith("request") && !got.endsWith("request")) return "lost";
    return jobs.some(({ id }) => wants.split("+").includes(id)) ? "asked" : "askedOfNone";
  }
  const named = got === "nothing" ? [] : got.split("+");
  // The work of the call may stop for something new, but not without that being begun.
  const own = wants === "request" ? jobs.filter(({ isCalls }) => isCalls).map(({ id }) => id) : [];
  const mayStop = new Set([...wants.split("+"), ...own]);
  if (named.some((id) => !mayStop.has(id))) return "wrongJob";
  return named.length && wants.endsWith("request") && !named.includes("request")
    ? "lost"
    : "missed";
}

const stopsToTry = values.moments ? MOMENTS : values.withdrawals ? WITHDRAWALS : STOP_TURNS;
const all = values.corrections
  ? [
      ...KEPT_STOPS,
      ...STOPS_WITH_CORRECTIONS,
      ...STOPS_WITH_ASIDES,
      ...NEW_RULES,
      ...REMINDERS_CALLED_OFF,
    ]
  : values.kept
    ? stopsToTry.map(withKept)
    : stopsToTry;
const turns = all.filter(
  (turn) =>
    (!values.group || turn.group === values.group) && (!values["own-only"] || isOwnOnly(turn)),
);
const total = { right: 0, wrongJob: 0, missed: 0, asked: 0, askedOfNone: 0, lost: 0, all: 0 };
/** How many of the stops were not carried out, and of the requests not passed on. */
const stops = { all: 0, asked: 0, left: 0 };
const requests = { all: 0, lost: 0 };
/** Stops alone and words that want nothing, and how many would begin or add to work as well. */
const alone = { all: 0, extra: 0 };
const idle = { all: 0, extra: 0 };
for (const kind of ["plain", "briefed", "Computer Use"].filter(
  (one) => !values.call || one === values.call,
)) {
  await Promise.all(
    turns.map(async (turn) => {
      let about: JobsVerdict | undefined;
      let answer: TurnAnswer | undefined;
      const request = turn.jobs.find(({ isCalls }) => isCalls)?.request;
      const activeTask = request && [request, ...(turn.edits ?? [])].join("\n");
      const { jobs, unclear, assistantName: name = "Kate" } = turn;
      const call = CALLS[kind]!;
      const intent = await classify({
        ...asRequest(
          { ...turn, activeTask },
          { ...call, ...(call.assistantName && { assistantName: name }) },
        ),
        kept: turn.kept,
        stoppable: {
          jobs,
          unclear,
          isOwnOnly: isOwnOnly(turn),
          name,
          onVerdict: (given) => (about = given),
        },
        onAnswer: (given) => (answer = given),
      });
      const { got, isExtra } = outcome(turn, intent, about);
      total.all += 1;
      const how = kindOf(turn, got);
      total[how] += 1;
      const has = got.split("+");
      const named = turn.wants.split("+").filter((id) => jobs.some((job) => job.id === id));
      if (named.length) {
        stops.all += 1;
        if (has[0] === "ask") stops.asked += 1;
        else if (!named.every((id) => has.includes(id))) stops.left += 1;
      }
      if (turn.wants.endsWith("request")) {
        requests.all += 1;
        if (!has.includes("request")) requests.lost += 1;
      }
      const without = isOnlyStop(turn) ? alone : idle;
      if (isOnlyStop(turn) || turn.wants === "nothing") without.all += 1;
      if (isExtra) without.extra += 1;
      if (!values.verbose) return;
      const sure = [
        answer,
        answer?.whichJob,
        answer?.asksMore,
        answer?.changesKept,
        answer?.putsRight,
        answer?.stops,
        answer?.calledOff,
      ].map((of) => of && `${of.choice} ${of.confidence.toFixed(2)}`);
      console.log(
        `${how.padEnd(8)} ${turn.group} ${kind}: "${turn.said}" [${jobs.map(({ id }) => id).join(", ")}] wants ${turn.wants}, got ${got}${isExtra ? " and passed on" : ""}; ${intent}, ${sure[0]}, stops ${about?.chance.toFixed(2)} (${sure[5]}), calls off ${sure[6]}, which ${sure[1]}, more ${sure[2]}, changes what is kept ${sure[3]}, wish ${answer?.lastingWish?.choice} ${answer?.lastingWish?.confidence.toFixed(2)}, puts right ${sure[4]}, about talk ${about?.isAboutTalk}`,
      );
    }),
  );
}
console.log(
  `${total.right} of ${total.all} right. Stopped what was not meant: ${total.wrongJob}. Asked about a stop that was clear: ${total.asked}, about words that stop nothing here: ${total.askedOfNone}. Left running what was to stop, or was to be asked about: ${total.missed}. Lost a request: ${total.lost}. Cost: $${meter.usd.toFixed(3)}.`,
);
console.log(
  `Stops of a named job: ${stops.left} of ${stops.all} not carried out, ${stops.asked} asked about. Requests and corrections: ${requests.lost} of ${requests.all} not passed on. Stops alone: ${alone.extra} of ${alone.all} passed on as a request as well. Words that want nothing: ${idle.extra} of ${idle.all} passed on as one.`,
);
