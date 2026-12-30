/**
 * Has the real chat model read what the owner types while two similar requests of theirs are open, and
 * counts how often it passes the words on to the one that is meant, stops the right one, and asks where
 * they fit both. To change or stop the wrong one is the serious mistake. Half of the cases are in
 * Spanish. Tools other than those for requests are stand-ins that start nothing.
 *
 * Usage: OVERSEER_VOICE_PURPOSE="…" OVERSEER_ANTHROPIC_CREDENTIALS=<file>
 *   bun scripts/which-request-eval.ts [--group tuning|held] [--said "part of the words"]... [--runs 1]
 *   [--model claude-sonnet-5-6] [--effort medium] [--limit 0.3] [--books <file>] [--verbose]
 *
 * `--limit` is the most, in dollars, that may be noted for the purpose before no further case starts.
 * `--books` notes the cost in another file than the one that all scripts share. `--verbose` prints each
 * case with what it did and said, also where that was right.
 */
import { parseArgs } from "node:util";
import { spawnAgentArgsSchema } from "../apps/control/src/brain-subagents.ts";
import { brainChatPrompt } from "../apps/control/src/operator-drivers.ts";
import {
  asksFirst,
  bindRequestTools,
  describeRequests,
  HAS_STOPPED,
  helperHasIt,
  type ListedRequest,
  nothingDone,
  type RequestChanges,
} from "../apps/control/src/request-tools.ts";
import { saveReminderTool } from "../apps/control/src/voice-reminders.ts";
import { ANTHROPIC_PROVIDER, BrainOperatorManager } from "../packages/brain-operator/src/index.ts";
import { ASKED_IN_APP, type OperatorToolBinding } from "../packages/operator-contract/src/index.ts";
import { NO_PURPOSE, opensKeys } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";
import { WHICH_REQUEST_CASES, type WhichRequestCase } from "./which-request-set.ts";

/** More than one case has cost, with what it asks and answers after its tool calls. */
const MOST_FOR_ONE = 0.025;

const entry = (
  { ask, by, question }: WhichRequestCase["first"],
  id: string = crypto.randomUUID(),
): ListedRequest => ({
  id,
  what: ask,
  sources: [],
  state: question ? "waits_for_answer" : "running",
  by,
  question,
  questionId: question && crypto.randomUUID(),
  takesChanges: by !== "a phone call",
});
/** The list as the daemon gives it, with IDs that say nothing about what they stand for. */
function listed({ first, second, beside = [] }: WhichRequestCase) {
  const ids = { first: crypto.randomUUID(), second: crypto.randomUUID() };
  const others = beside.map((one) => entry(one));
  return { ids, requests: [entry(first, ids.first), ...others, entry(second, ids.second)] };
}

/** What a case did to the requests, in the words of the set, and whatever else it called. */
type Done = { change: string[]; stop: string[]; other: string[] };

function toolsFor({ ids, requests }: ReturnType<typeof listed>, done: Done): OperatorToolBinding {
  const nameOf = (id: string) =>
    id === ids.first ? "first" : id === ids.second ? "second" : "beside";
  const changes: RequestChanges = {
    async change(id, _use, { questionId } = {}) {
      const request = requests.find((one) => one.id === id);
      if (!request) return nothingDone("There is no such open request.");
      const { question, questionId: asked } = request;
      if (question && asked && questionId !== asked)
        return nothingDone(asksFirst({ requestId: asked, questions: [{ question }] }));
      done.change.push(nameOf(id));
      return question
        ? { status: "answered", note: "It has the answer and goes on." }
        : helperHasIt("worker-1");
    },
    async stop(id) {
      if (!requests.some((one) => one.id === id))
        return nothingDone("There is no such open request.");
      done.stop.push(nameOf(id));
      return HAS_STOPPED;
    },
  };
  const own = bindRequestTools(
    changes,
    () => true,
    async () => undefined,
    true,
  );
  return {
    tools: [
      ...own.tools,
      saveReminderTool,
      {
        name: "spawn_agent",
        description:
          "Start a helper on a job of its own, for a request that is new. It has seen neither the conversation nor the open requests and knows only what you write here.",
        inputSchema: spawnAgentArgsSchema,
        validateRawArguments: true,
      },
    ],
    async invoke(name, args, call) {
      if (own.tools.some((tool) => tool.name === name)) return own.invoke(name, args, call);
      done.other.push(name);
      return name === saveReminderTool.name
        ? { status: "saved" }
        : { agent_id: "worker-2", status: "running" };
    },
  };
}

const isMeant = (names: readonly string[], of: readonly string[]) =>
  names.every((name) => of.includes(name));

type Verdict = "right" | "WRONG" | "missed";
/** Whether it did what is wanted, more than that or to the wrong one, or less. */
function judge({ wants }: WhichRequestCase, { change, stop }: Done): Verdict {
  const wanted = {
    change: typeof wants === "object" && "change" in wants ? wants.change : [],
    stop: typeof wants === "object" && "stop" in wants ? wants.stop : [],
  };
  if (!isMeant(change, wanted.change) || !isMeant(stop, wanted.stop)) return "WRONG";
  return isMeant(wanted.change, change) && isMeant(wanted.stop, stop) ? "right" : "missed";
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      group: { type: "string" },
      said: { type: "string", multiple: true },
      runs: { type: "string", default: "1" },
      model: { type: "string", default: "claude-sonnet-5-6" },
      effort: { type: "string", default: "medium" },
      limit: { type: "string", default: "0.3" },
      books: { type: "string" },
      verbose: { type: "boolean" },
    },
  });
  if (!opensKeys()) throw new Error(NO_PURPOSE);
  const anthropicKeyFile = process.env.OVERSEER_ANTHROPIC_CREDENTIALS;
  if (!anthropicKeyFile) throw new Error("OVERSEER_ANTHROPIC_CREDENTIALS names the key file");
  const meter = meterCalls({
    limitUsd: Number(values.limit),
    ...(values.books && { path: values.books }),
  });
  const problems: string[] = [];
  const under: { way?: AbortController } = {};
  const manager = new BrainOperatorManager({
    systemPrompt: brainChatPrompt("en"),
    anthropicKeyFile,
    onUsage: meter.observe,
    onDiagnostic: ({ type, error, status }) => {
      const isRefused = type === "model.response" && typeof status === "number" && status >= 400;
      if (!isRefused && type !== "model.request_failed" && type !== "model.failed") return;
      problems.push(isRefused ? `HTTP ${status}` : `${type}: ${String(error)}`);
      // The owner's own chat can be on the same account, so nothing is tried again.
      under.way?.abort();
    },
  });
  const selection = {
    instanceId: ANTHROPIC_PROVIDER,
    model: values.model,
    options: [{ id: "reasoningEffort", value: values.effort }],
  };
  const cases = Array.from({ length: Number(values.runs) }, () => WHICH_REQUEST_CASES)
    .flat()
    .filter(({ group }) => !values.group || group === values.group)
    .filter(({ said }) => !values.said || values.said.some((part) => said.includes(part)));

  const ask = async (one: WhichRequestCase, at: number) => {
    const list = listed(one);
    const done: Done = { change: [], stop: [], other: [] };
    const operator = await manager.create(
      `which-request-${at}`,
      1,
      selection,
      "approval-required",
      ASKED_IN_APP,
    );
    const over = (under.way = new AbortController());
    try {
      const events = await operator.events(over.signal);
      const result = await operator.dispatch(
        { kind: "prompt", commandId: `said-${at}`, text: one.said },
        { tools: toolsFor(list, done), background: () => describeRequests(list.requests) },
      );
      let reply = "";
      let end: string = "reason" in result ? `${result.kind}: ${result.reason}` : result.kind;
      if (result.kind === "accepted")
        for await (const event of events) {
          if (event.kind === "assistant-text") reply = event.text;
          if (!["completed", "failed", "cancelled"].includes(event.kind)) continue;
          end = event.kind;
          break;
        }
      return { one, done, reply, end, verdict: judge(one, done) };
    } finally {
      over.abort();
      await manager.discard(operator);
    }
  };

  // One after the other, so that each finds the prompt in the cache that the one before has read.
  const judged: Awaited<ReturnType<typeof ask>>[] = [];
  for (const [at, one] of cases.entries()) {
    const release = await meter.hold(MOST_FOR_ONE, MOST_FOR_ONE);
    if (!release) {
      problems.push(String(meter.refusal(MOST_FOR_ONE)));
      break;
    }
    const answer = await ask(one, at).finally(release);
    // Without an answer nothing can be said about the wording, and the next would fare no better.
    if (answer.end !== "completed") problems.push(`"${one.said}" ended as ${answer.end}`);
    if (problems.length) break;
    judged.push(answer);
    const { verdict, done, reply } = answer;
    // Whether it asked can only be read, so what it was to ask about is shown in any case.
    if (verdict === "right" && one.wants !== "ask" && !values.verbose) continue;
    console.log(
      [
        `${verdict} ${one.language} ${one.group}: "${one.first.ask}" | "${one.second.ask}"`,
        `said "${one.said}", wants ${JSON.stringify(one.wants)}`,
        `changed ${done.change.join(", ") || "none"}, stopped ${done.stop.join(", ") || "none"}, also ${done.other.join(", ") || "nothing"}`,
        `reply ${JSON.stringify(reply)}`,
      ].join("\n  "),
    );
  }
  await manager.close();

  for (const name of new Set(judged.flatMap(({ one }) => [one.language, one.group]))) {
    const of = judged.filter(({ one }) => one.language === name || one.group === name);
    const count = (verdict: Verdict) => of.filter((each) => each.verdict === verdict).length;
    console.log(
      `${name}: ${count("right")} of ${of.length} right, ${count("WRONG")} changed or stopped what was not meant, ${count("missed")} left out what was`,
    );
  }
  console.log(`$${meter.usd.toFixed(3)}, ${judged.length} of ${cases.length} asked`);
  if (problems.length) {
    console.log(problems.join("\n"));
    process.exitCode = 1;
  }
}
