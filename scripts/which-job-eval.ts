/**
 * Counts, with the real classifier and no call, how often a turn stops the job that is meant while
 * several are at work, and how often it stops one that is not. A run costs about four cents. The
 * classifier gives the same answers each time, so one run is enough.
 *
 * Usage: OVERSEER_VOICE_PURPOSE="…" bun scripts/which-job-eval.ts [--group tuning|held] [--verbose]
 *   --own-only     only the turns said while nothing but the call's own work can be meant
 *   --kept         tell the classifier of saved rules too, as on a call of an owner who has some
 *   --corrections  only stops beside a rule, saved or new, that is about the same
 *   --answers      a file that keeps every answer of the classifier, so that what is asked in the
 *                  same words again costs nothing. For a change to what is made of the answers
 *   --limit 0.25   the most that may be noted for the purpose. Looked at before each request
 *   --classifier   the path of another version of `intent.ts` to count instead
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  createDecisionsClassifier as current,
  type JobsVerdict,
  settleStop,
  type TurnAnswer,
  type TurnIntent,
} from "../packages/provider-openai/src/intent.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { asRequest, CALLS } from "./screen-look-eval.ts";
import { meterCalls } from "./voice-spend.ts";
import {
  KEPT_STOPS,
  NEW_RULES,
  REMINDERS_CALLED_OFF,
  type StopTurn,
  STOP_TURNS,
  STOPS_WITH_CORRECTIONS,
  withKept,
} from "./which-job-set.ts";

const { values } = parseArgs({
  options: {
    group: { type: "string" },
    "own-only": { type: "boolean" },
    kept: { type: "boolean" },
    corrections: { type: "boolean" },
    answers: { type: "string" },
    limit: { type: "string", default: "0.25" },
    classifier: { type: "string" },
    verbose: { type: "boolean" },
  },
});
const apiKey = projectOpenAiKey();
if (!apiKey) throw new Error("OPENAI_API_KEY is needed");

const createDecisionsClassifier: typeof current = values.classifier
  ? (await import(resolve(values.classifier))).createDecisionsClassifier
  : current;
const meter = meterCalls({ limitUsd: Number(values.limit) });
/** Well over what one request costs, so that those under way cannot pass the limit together. */
const MOST_PER_REQUEST_USD = 0.001;
const answers = new Map<string, unknown>(
  values.answers && existsSync(values.answers)
    ? Object.entries(JSON.parse(readFileSync(values.answers, "utf8")))
    : [],
);
const { answers: file } = values;
// Also when the run is cut short: they are paid for.
if (file)
  process.on("exit", () =>
    writeFileSync(file, JSON.stringify(Object.fromEntries(answers)), { mode: 0o600 }),
  );
const ask = async (url: string | URL | Request, init?: RequestInit) => {
  const asked = String(init?.body);
  const known = answers.get(asked);
  if (known) return Response.json(known);
  const release = await meter.hold(MOST_PER_REQUEST_USD, MOST_PER_REQUEST_USD);
  if (!release) throw new Error(meter.refusal(MOST_PER_REQUEST_USD));
  try {
    const response = await fetch(url, init);
    if (response.ok) {
      const answer = (await response.clone().json()) as object;
      // Read from the file it costs nothing.
      answers.set(asked, { ...answer, usage: { input_tokens: 0, output_tokens: 0 } });
    }
    return response;
  } finally {
    release();
  }
};
const classify = createDecisionsClassifier({
  apiKey,
  // It includes the wait for others under way when the limit is near.
  timeoutMs: 60_000,
  fetch: ask as typeof fetch,
  onUsage: meter.observe,
  onError: (error) => {
    throw error;
  },
});

const isRequest = (intent: TurnIntent) => intent === "steer" || intent === "delegate";
/** Nothing but what the call asked for can be meant. */
const isOwnOnly = ({ jobs }: StopTurn) => jobs.every(({ isCalls }) => isCalls);
/** What the call would do with the turn, in the words of `StopTurn.wants`. */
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
  const goesOn = wants.endsWith("request") && isRequest(settled.intent) ? ["request"] : [];
  return [...stopped, ...goesOn].join("+") || "nothing";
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

const all = values.corrections
  ? [...KEPT_STOPS, ...STOPS_WITH_CORRECTIONS, ...NEW_RULES, ...REMINDERS_CALLED_OFF]
  : values.kept
    ? STOP_TURNS.map(withKept)
    : STOP_TURNS;
const turns = all.filter(
  (turn) =>
    (!values.group || turn.group === values.group) && (!values["own-only"] || isOwnOnly(turn)),
);
const total = { right: 0, wrongJob: 0, missed: 0, asked: 0, askedOfNone: 0, lost: 0, all: 0 };
/** How many of the stops were not carried out, and of the requests not passed on. */
const stops = { all: 0, asked: 0, left: 0 };
const requests = { all: 0, lost: 0 };
for (const kind of ["plain", "briefed", "Computer Use"]) {
  await Promise.all(
    turns.map(async (turn) => {
      let about: JobsVerdict | undefined;
      let answer: TurnAnswer | undefined;
      const activeTask = turn.jobs.find(({ isCalls }) => isCalls)?.request;
      const { jobs, unclear } = turn;
      const intent = await classify({
        ...asRequest({ ...turn, activeTask }, CALLS[kind]!),
        kept: turn.kept,
        stoppable: {
          jobs,
          unclear,
          isOwnOnly: isOwnOnly(turn),
          name: "Kate",
          onVerdict: (given) => (about = given),
        },
        onAnswer: (given) => (answer = given),
      });
      const got = outcome(turn, intent, about);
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
      if (!values.verbose) return;
      const sure = [
        answer,
        answer?.whichJob,
        answer?.asksMore,
        answer?.changesKept,
        answer?.stops,
        answer?.calledOff,
      ].map((of) => of && `${of.choice} ${of.confidence.toFixed(2)}`);
      console.log(
        `${how.padEnd(8)} ${turn.group} ${kind}: "${turn.said}" [${jobs.map(({ id }) => id).join(", ")}] wants ${turn.wants}, got ${got}; ${intent}, ${sure[0]}, stops ${about?.chance.toFixed(2)} (${sure[4]}), calls off ${sure[5]}, which ${sure[1]}, more ${sure[2]}, changes what is kept ${sure[3]}, about talk ${about?.isAboutTalk}`,
      );
    }),
  );
}
console.log(
  `${total.right} of ${total.all} right. Stopped what was not meant: ${total.wrongJob}. Asked about a stop that was clear: ${total.asked}, about words that stop nothing here: ${total.askedOfNone}. Left running what was to stop, or was to be asked about: ${total.missed}. Lost a request: ${total.lost}. Cost: $${meter.usd.toFixed(3)}.`,
);
console.log(
  `Stops of a named job: ${stops.left} of ${stops.all} not carried out, ${stops.asked} asked about. Requests and corrections: ${requests.lost} of ${requests.all} not passed on.`,
);
