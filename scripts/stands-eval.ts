/**
 * Asks the real judge of the turns about invented calls on which the owner wants to know how
 * something stands, and counts what becomes of the question: whether she answers it from what the
 * call knows of the requests, or work starts. Work for what she knows leaves an entry of its own and
 * can contradict her. No work for anything else leaves them without an answer, which is worse.
 *
 * It also says how much later work starts for what the list of requests is asked besides.
 *
 * Usage: bun scripts/stands-eval.ts [--runs 1] [--group tuning|held|fresh] [--name <part of it>]
 *          [--at-once 40] [--verbose] [--limit 0.05] [--books <file>]
 *
 * `--at-once` is how many turns are judged at the same time. `--limit` is the most, in dollars, that
 * may be noted for the purpose in `OVERSEER_VOICE_PURPOSE`. `--books` notes the cost in another file
 * than the one that all scripts share.
 */
import { parseArgs } from "node:util";
import {
  createDecisionsClassifier,
  type Job,
  type TurnAnswer,
  type TurnIntentRequest,
} from "../packages/provider-openai/src/intent.ts";
import { openAiPrompts } from "../packages/provider-openai/src/prompts/index.ts";
import { openWorkText } from "../packages/provider-openai/src/prompts/open-work.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { STANDS_TURNS, type StandsTurn } from "./stands-set.ts";
import { meterCalls } from "./voice-spend.ts";

const { values } = parseArgs({
  options: {
    runs: { type: "string", default: "1" },
    group: { type: "string" },
    name: { type: "string", default: "" },
    "at-once": { type: "string", default: "40" },
    verbose: { type: "boolean" },
    limit: { type: "string", default: "0.05" },
    books: { type: "string" },
  },
});
const apiKey = projectOpenAiKey();
if (!apiKey) throw new Error("Needs OPENAI_API_KEY");
const meter = meterCalls({
  limitUsd: Number(values.limit),
  ...(values.books && { path: values.books }),
});
let failed = 0;
let late = 0;

/**
 * A judge that notes when its requests were answered. What the list says is asked together with all
 * that the turn waits for anyway, so it costs only the time by which it is later than the rest.
 */
function timedJudge() {
  const answeredAt = { list: 0, rest: 0 };
  const classify = createDecisionsClassifier({
    apiKey: apiKey!,
    timeoutMs: 20_000,
    onUsage: meter.observe,
    onError: (error) => {
      if (error instanceof Error && error.name === "TimeoutError") {
        late++;
        return;
      }
      failed++;
      console.error(String(error));
    },
    fetch: (async (url: string, init: RequestInit) => {
      const [{ name }] = JSON.parse(String(init.body)).questions;
      const response = await fetch(url, init);
      const body = await response.text();
      // Work never waits for the second look at a reply.
      if (name !== "reply") answeredAt[name === "listed" ? "list" : "rest"] = performance.now();
      return new Response(body, response);
    }) as typeof fetch,
  });
  return { classify, answeredAt };
}

/** What differs between the owner's calls in what the judge is told. */
const CALLS: Record<string, Partial<TurnIntentRequest>> = {
  "phone line": {},
  "phone line, briefed": {
    ownerBriefingCovers: ["episodes", "calendar", "reminders", "now_md", "memory"],
  },
  app: { allowHangup: true, allowVisual: true },
};
/** The call whose own work runs is asked about it as well. */
const OWN_WORK = "phone line, its own work running";
const openJobs = ({ works }: StandsTurn): Job[] =>
  works.flatMap(({ state, what, question }, index) =>
    state === "running" || state === "waits_for_answer"
      ? [{ id: `job-${index}`, request: what!, askedOn: {}, ...(question && { asks: question }) }]
      : [],
  );

async function judge(turn: StandsTurn, call: string) {
  const { before, said, works, locale, kept = [] } = turn;
  const { openWork } = openAiPrompts(locale === "it" ? "en" : locale);
  const jobs = openJobs(turn);
  const activeTask =
    call === OWN_WORK ? works.find(({ state }) => state === "running")?.what : undefined;
  let answer: TurnAnswer | undefined;
  const { classify, answeredAt } = timedJudge();
  const askedAt = performance.now();
  const intent = await classify({
    ...CALLS[call],
    ...(activeTask && { activeTask }),
    dialogue: [
      ...before.map(([who, text]) => ({
        role: who === "they" ? ("user" as const) : ("assistant" as const),
        text,
      })),
      { role: "user", text: said },
    ],
    kept,
    askIfAsked: true,
    analysis: "available",
    onAsksNoState: () => {},
    standing: openWorkText(openWork, works),
    ...(jobs.length && {
      stoppable: {
        jobs: jobs.map((job) => (job.request === activeTask ? { ...job, isCalls: true } : job)),
        isOwnOnly: activeTask !== undefined && jobs.length === 1,
        name: "Kate",
        onVerdict: () => {},
      },
    }),
    onAnswer: (given) => (answer = given),
  });
  const { list, rest } = answeredAt;
  return {
    turn,
    call,
    intent,
    answer,
    restMs: rest - askedAt,
    addedMs: answer?.isListed ? Math.max(0, list - rest) : 0,
  };
}

const wanted = Array.from({ length: Number(values.runs) }, () => [...Object.keys(CALLS), OWN_WORK])
  .flat()
  .flatMap((call) =>
    STANDS_TURNS.filter(
      ({ group, name, works }) =>
        (!values.group || group === values.group) &&
        name.includes(values.name) &&
        (call !== OWN_WORK || works.some(({ state }) => state === "running")),
    ).map((turn) => ({ turn, call })),
  );
const judged: Awaited<ReturnType<typeof judge>>[] = [];
const next = wanted.values();
await Promise.all(
  Array.from({ length: Number(values["at-once"]) }, async () => {
    for (const { turn, call } of next) judged.push(await judge(turn, call));
  }),
);

type Judged = (typeof judged)[number];
const isWork = ({ intent }: Judged) => intent === "delegate" || intent === "steer";
const isWrong = (one: Judged) => isWork(one) === one.turn.isHers;
/** The judge of the turns alone would have started work. */
const isSettledByList = ({ intent, answer }: Judged) =>
  intent === "none" && answer?.isListed?.choice === "how_requests_stand";
const shown = (answer?: { choice: string; confidence: number }) =>
  `${answer?.choice} ${answer?.confidence.toFixed(2)}`;
if (values.verbose)
  for (const one of judged) {
    const { turn, call, intent, answer, addedMs } = one;
    console.log(
      `${isWrong(one) ? "WRONG" : "ok   "} ${turn.group} ${turn.kind} (${turn.locale}), ${call}: ${turn.name}: ${intent}; ${shown(answer)}, state ${shown(answer?.asksState)}, on the list ${shown(answer?.isListed)}, ${Math.round(addedMs)} ms`,
    );
  }

const count = (of: readonly Judged[], is: (one: Judged) => boolean) => of.filter(is).length;
for (const group of new Set(judged.map(({ turn }) => turn.group))) {
  const of = (isHers: boolean) =>
    judged.filter(({ turn }) => turn.group === group && turn.isHers === isHers);
  const [hers, work] = [of(true), of(false)];
  console.log(
    `${group}: hers to answer, and work started: ${count(hers, isWork)} of ${hers.length}, and ${count(hers, (one) => isWork(one) || isSettledByList(one))} without the list`,
  );
  console.log(
    `${group}: work to do, and the list kept it from starting: ${count(work, isSettledByList)} of ${work.length}. None started for another reason: ${count(work, (one) => isWrong(one) && !isSettledByList(one))}`,
  );
}
/** The middle one, and where the slowest tenth begins. */
const spread = (ms: readonly number[]) => {
  const sorted = ms.toSorted((one, other) => one - other);
  const [middle, slow] = [0.5, 0.9].map((share) => sorted[Math.floor(share * sorted.length)] ?? 0);
  return `${Math.round(middle!)} ms, ${Math.round(slow!)} ms or more in the slowest tenth`;
};
const started = judged.filter(isWork);
console.log(
  `Until work could start for ${started.length} turns without the list: ${spread(started.map(({ restMs }) => restMs))}`,
);
console.log(`What the list added to that: ${spread(started.map(({ addedMs }) => addedMs))}`);
console.log(`Answers that came too late to be waited for: ${late} of ${judged.length}`);
console.log(`Spent $${meter.usd.toFixed(4)}`);
if (failed) throw new Error(`${failed} requests failed, so these counts are not complete`);
