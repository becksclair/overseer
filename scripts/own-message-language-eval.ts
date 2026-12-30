/**
 * Has the real chat model tell the owner of calls that were held in another language than the one
 * their chat is in, and counts in which language it writes. The turn is the daemon's own
 * (`own-posts.ts`), with its prompts and its tool, on a thread that has nothing of the chat yet, as
 * the thread of the work has. The people, places and calls are invented.
 *
 * Usage: OVERSEER_VOICE_PURPOSE="…" OVERSEER_ANTHROPIC_CREDENTIALS=<file>
 *   bun scripts/own-message-language-eval.ts [--chat en|es-ES|it-IT] [--call es-ES|it-IT|en]
 *   [--report "summed up"|quoted] [--runs 10] [--at-once 10] [--model claude-sonnet-5-6]
 *   [--effort medium] [--limit 1] [--books <file>] [--verbose]
 *
 * `--runs` is for each kind of report of each pair of a chat and a call. `--limit` is the most, in
 * dollars, that may be noted for the purpose before no further run starts. `--verbose` prints every
 * message, also a right one.
 */
import { parseArgs } from "node:util";
import { parseThreadId } from "../apps/control/src/brain-transcript-store.ts";
import { brainChatPrompt } from "../apps/control/src/operator-drivers.ts";
import { type EndedWork, OwnPosts } from "../apps/control/src/own-posts.ts";
import { ANTHROPIC_PROVIDER, BrainOperatorManager } from "../packages/brain-operator/src/index.ts";
import { ASKED_IN_APP, type OperatorContract } from "../packages/operator-contract/src/index.ts";
import type { VoiceLocale } from "../packages/protocol/src/index.ts";
import { OWN_MESSAGE_CASES, writtenIn } from "./own-message-language-set.ts";
import { NO_PURPOSE, opensKeys } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

/** More than one message has cost. */
const MOST_FOR_ONE = 0.05;
/** Ends a run that hangs, and decides nothing else. */
const LIMIT_MS = 180_000;

const { values } = parseArgs({
  options: {
    chat: { type: "string" },
    call: { type: "string" },
    report: { type: "string" },
    runs: { type: "string", default: "10" },
    model: { type: "string", default: "claude-sonnet-5-6" },
    effort: { type: "string", default: "medium" },
    "at-once": { type: "string", default: "10" },
    limit: { type: "string", default: "1" },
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
/** What the chat of each thread is in. */
const chats = new Map<string, VoiceLocale>();
const manager = new BrainOperatorManager({
  systemPrompt: "Unused: every turn here is one in the chat.",
  chatSystemPrompt: (threadId) =>
    brainChatPrompt(chats.get(parseThreadId(threadId).voiceSessionId)!),
  anthropicKeyFile,
  onUsage: meter.observe,
  onDiagnostic: ({ type, error, status }) => {
    if (type === "model.response" && typeof status === "number" && status >= 400)
      problems.push(`HTTP ${status}`);
    else if (type === "model.request_failed" || type === "model.failed")
      problems.push(`${type}: ${String(error)}`);
  },
});
const selection = {
  instanceId: ANTHROPIC_PROVIDER,
  model: values.model,
  options: [{ id: "reasoningEffort", value: values.effort }],
};

/** What she wrote of a call, how the turn ended after that, and how often the owner was alerted. */
type Turn = { text?: string; end?: string; alerts: number };

/** Offers her one finished call, and lets her turn run to its end. */
async function tell(
  { about, outcome }: Pick<EndedWork, "about" | "outcome">,
  chat: VoiceLocale,
  at: number,
): Promise<Turn> {
  const sessionId = `own-message-${at}`;
  chats.set(sessionId, chat);
  const over = new AbortController();
  const done = Promise.withResolvers<void>();
  const turn: Turn = { alerts: 0 };
  let operator: OperatorContract | undefined;
  let isUntold = true;
  const posts: OwnPosts = new OwnPosts({
    mayWrite: () => "yes",
    hold: () => done.resolve,
    async open() {
      operator = await manager.create(sessionId, 1, selection, "approval-required", ASKED_IN_APP);
      const events = await operator.events(over.signal);
      void (async () => {
        for await (const event of events) {
          if (["completed", "failed", "cancelled"].includes(event.kind)) turn.end = event.kind;
          posts.takes(event);
        }
      })().catch(() => {});
      return operator;
    },
    context: () => ({ isChat: true }),
    language: () => chat,
    answersSince: () => ({ texts: [], sources: [] }),
    transaction: (work) => work(),
    post(_session, text) {
      turn.text = text;
      return () => void turn.alerts++;
    },
    recheck() {},
    reachedAt: () => Date.now(),
    readHeard: () => undefined,
    whenFree: () => {},
    onAbort() {},
    stopWaitMs: 0,
    patienceMs: LIMIT_MS,
    onError: (error) => problems.push(String(error)),
  });
  posts.offer({
    id: "item:call",
    sessionId,
    about,
    status: "finished",
    outcome,
    endedAt: new Date().toISOString(),
    forCall: outcome,
    onlyWhole: true,
    sources: [{ kind: "phone" }],
    isUntold: () => isUntold,
    settle(as) {
      isUntold = false;
      if (as === "alert") turn.alerts++;
    },
  });
  posts.next();
  try {
    await done.promise;
    return turn;
  } finally {
    posts.close();
    over.abort();
    if (operator) await manager.discard(operator);
  }
}

type Told = { of: (typeof OWN_MESSAGE_CASES)[number]; language: string } & Turn;
const told: Told[] = [];
const cases = OWN_MESSAGE_CASES.filter(
  ({ chat, call, report }) =>
    (!values.chat || chat === values.chat) &&
    (!values.call || call === values.call) &&
    (!values.report || report === values.report),
);
const runs = cases.flatMap((of) =>
  Array.from({ length: Number(values.runs) }, (_, run) => ({
    of,
    work: of.works[run % of.works.length]!,
  })),
);
/** The next one that nobody has taken, until something goes wrong. */
const next = () => (problems.length ? undefined : runs.shift());
let at = 0;
await Promise.all(
  Array.from({ length: Number(values["at-once"]) }, async () => {
    for (let one = next(); one; one = next()) {
      const { of, work } = one;
      const { chat, call } = of;
      const release = await meter.hold(MOST_FOR_ONE, MOST_FOR_ONE);
      if (!release) {
        problems.push(String(meter.refusal(MOST_FOR_ONE)));
        return;
      }
      const turn = await tell(work, chat, at++).finally(release);
      const { text } = turn;
      const language = text ? (writtenIn(text) ?? "unclear") : "nothing";
      told.push({ of, language, ...turn });
      if (values.verbose || language !== chat)
        console.log(`[chat ${chat}, call ${call}: ${language}] ${text ?? ""}\n`);
    }
  }),
);
await manager.close();

for (const one of cases) {
  const { chat, call, report } = one;
  const written = told.filter(({ of }) => of === one);
  const count = (language: string) => written.filter((each) => each.language === language).length;
  const others = [...new Set(written.map(({ language }) => language))].filter(
    (language) => language !== chat,
  );
  console.log(
    `chat ${chat}, call ${call}, ${report}: ${count(chat)} of ${written.length} in the language of the chat${others.map((language) => `, ${count(language)} in ${language}`).join("")}`,
  );
}
const endings = told.map(({ end, alerts }) => `ended as ${end}, alerts: ${alerts}`);
for (const ending of new Set(endings))
  console.log(`${endings.filter((each) => each === ending).length} ${ending}`);
console.log(`$${meter.usd.toFixed(3)}`);
if (problems.length) {
  console.log(problems.join("\n"));
  process.exitCode = 1;
}
