/**
 * A plan told on a call that ends before its opening hours are known, or before they were said. She
 * writes to the owner of them in the chat, once and only if they change the plan.
 */
import type { Sources } from "@overseer/protocol";
import type { EntryJudges, JobJudge } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { expect, test } from "bun:test";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { GIVEN_ON_CALL } from "./own-posts.ts";
import { lineSession, setup } from "./owner-line-fixture.ts";
import { putPhoneLineSettings } from "./phone-runtime-fixture.ts";
import { FakeOperator, operatorFinish, operatorReply, resetCommand } from "./runtime-fixture.ts";
import { NO_GOODBYE } from "./spoken-conversation-fixture.ts";
import { lastBlock, type Step, writes } from "./typed-work-fixture.ts";

useBrainDaemon();

const PLAN = "I'll drop by Fernhollow Books tomorrow around seven.";
const CLOSED = "Fernhollow Books is open from 10 to 2 tomorrow, so it is closed at seven.";
const NEWS = "Careful, Fernhollow only opens from ten to two tomorrow.";

/** She leaves the hours in the inbox. */
const notWorthIt: Step = (request) => [
  "write_to_owner",
  { not_worth_a_message: [...lastBlock(request).matchAll(/visit:[\w-]+/gu)].map(([id]) => id) },
];

/** They told of a plan on a call, whose helper has not answered yet. */
async function told({
  onApp = true,
  judgeJob,
  farewell = NO_GOODBYE.farewell,
  sources,
}: {
  onApp?: boolean;
  judgeJob?: JobJudge;
  farewell?: EntryJudges["farewell"];
  /** What the plan draws on. */
  sources?: Sources;
} = {}) {
  const helper = new FakeOperator();
  const look: { signal?: AbortSignal; isClosed?: true } = {};
  const at = await setup({
    onApp,
    extra: {
      jobAlertTiming: { seenWaitMs: 60, startDelayMs: 0 },
      judgeJob: judgeJob ?? (async () => ({ told: false, stands: "done" })),
      judgeEntry: { ...NO_GOODBYE, farewell },
      backgroundReads: {
        unread: false,
        weather: false,
        visits: true,
        async open({ signal }) {
          look.signal = signal;
          return { operator: helper, close: async () => void (look.isClosed = true) };
        },
      },
    },
  });
  const { sessionId, providerSessionId, ledger, work } = at;
  await at.say(PLAN, sources);
  const looked = work.runtime.handleOpenAiVisit({
    voiceSessionId: sessionId,
    providerSessionId,
    conversation: () => `Her: ${PLAN}`,
    said: PLAN,
  });
  await until(() => helper.actions.length === 1);
  const turns = () => work.requests.filter(({ tools }) => tools.includes("write_to_owner"));
  return {
    ...at,
    look,
    async finds(text: string) {
      operatorReply(helper, "reply", text, undefined, []);
      operatorFinish(helper, "done");
      await looked;
    },
    turns,
    posts: (session = sessionId) =>
      ledger
        .replay(session, 0)
        .events.filter(({ eventId }) => eventId.startsWith("own-post:"))
        .map(({ payload }) => (payload as { text: string }).text),
    items: () => ledger.phoneErrands.listInboxItems({ kind: "job_result" }),
    /** Long enough for a turn of hers to begin, if there is to be one. */
    async staysQuiet() {
      await Bun.sleep(300);
      expect(turns()).toEqual([]);
      expect(ledger.phoneErrands.listInboxItems({ kind: "job_result" })).toEqual([]);
    },
  };
}

test("hours that change the plan reach the chat if they come after the hang-up", async () => {
  const at = await told();
  at.work.follow([writes(NEWS)]);
  await at.hang();
  expect(at.look.signal!.aborted).toBe(false);
  await at.finds(CLOSED);
  await until(() => at.posts().length > 0);
  await Bun.sleep(300);
  expect(at.posts()).toEqual([NEWS]);
  const [turn] = at.turns();
  expect(lastBlock(turn!.text)).toContain(CLOSED);
  expect(lastBlock(turn!.text)).toContain(PLAN);
  expect(lastBlock(turn!.text)).not.toContain(GIVEN_ON_CALL);
  // It is a message of hers. They had given her no job.
  const [item, ...others] = at.items();
  expect(others).toEqual([]);
  expect(item).toMatchObject({ summary: NEWS, state: "unread" });
  expect(item!.title).not.toContain(PLAN);
  expect(item!.job?.status).toBeUndefined();
});

test.each([
  "Plan holds: Fernhollow Books is open from 9 to 8 tomorrow.",
  "Not known: Google Maps has no hours for it.",
  "Nothing relevant.",
])("nothing is written of %p", async (reply) => {
  const at = await told();
  await at.hang();
  await at.finds(reply);
  expect(at.look.isClosed).toBe(true);
  await at.staysQuiet();
});

test("a Reset after the hang-up ends the look", async () => {
  const at = await told();
  await at.hang();
  at.phone.send(resetCommand(at.sessionId, at.phone.epoch));
  await until(() => at.look.signal!.aborted);
  await at.finds(CLOSED);
  await at.staysQuiet();
});

test.each([
  ["she said it", true, "none", false],
  ["she never said it", false, "none", true],
  ["she said it only after their goodbye", true, 0, true],
  ["nobody can say whether they had gone", true, "unknown", true],
] as const)("hours that she was given on the call, and %s", async (_, isTold, place, isWritten) => {
  const at = await told({
    judgeJob: async () => ({ told: isTold, stands: "done" }),
    farewell: async () => place,
  });
  await at.finds(CLOSED);
  at.work.runtime.recordVoiceTurn({
    voiceSessionId: at.sessionId,
    providerSessionId: at.providerSessionId,
    role: "assistant",
    startMs: 60_000,
    text: "Oh, and they are only open from ten to two.",
    sources: [],
  });
  at.work.follow([writes(NEWS)]);
  await at.hang();
  if (!isWritten) return at.staysQuiet();
  await until(() => at.posts().length > 0);
  expect(at.posts()).toEqual([NEWS]);
  expect(lastBlock(at.turns()[0]!.text)).toContain(GIVEN_ON_CALL);
});

test("nothing is left behind if she finds that they know it", async () => {
  const at = await told();
  at.work.follow([
    (request) => [
      "write_to_owner",
      { already_known: [...lastBlock(request).matchAll(/visit:[\w-]+/gu)].map(([id]) => id) },
    ],
  ]);
  await at.hang();
  await at.finds(CLOSED);
  await until(() => at.turns().length > 0);
  await Bun.sleep(300);
  expect(at.posts()).toEqual([]);
  expect(at.items()).toEqual([]);
});

test("hours that she finds not worth a message are in the inbox, and alert nobody", async () => {
  const at = await told();
  at.work.follow([notWorthIt]);
  await at.hang();
  await at.finds(CLOSED);
  await until(() => at.items().length > 0);
  expect(at.items()).toMatchObject([{ summary: CLOSED, state: "unread", priority: "normal" }]);
  expect(at.posts()).toEqual([]);
});

test.each([
  ["in the app", true],
  ["on the phone line", false],
])("she writes with the plan as it was in the end of a call %s", async (_where, onApp) => {
  const moved = "Actually, I will go to Fernhollow at eleven.";
  const at = await told({ onApp });
  await at.finds(CLOSED);
  await at.say(moved);
  at.work.follow([writes(NEWS)]);
  await at.hang();
  await until(() => at.turns().length > 0);
  expect(at.turns()[0]!.text).toContain(moved);
});

test("after a call on the phone line it goes to the owner's own chat", async () => {
  const at = await told({ onApp: false });
  at.work.follow([writes(NEWS)]);
  await at.hang();
  await at.finds(CLOSED);
  await until(() => at.posts("chat").length > 0);
  expect([at.posts("chat"), at.posts(lineSession)]).toEqual([[NEWS], []]);
});

test.each(["writes", "cannot write"])(
  "a conversation that is withheld keeps it to itself if she %s",
  async (how) => {
    const at = await told();
    at.ledger.conversation.withhold(at.sessionId);
    if (how === "writes") at.work.follow([writes(NEWS)]);
    await at.hang();
    await at.finds(CLOSED);
    await until(() => at.items().length > 0);
    expect(at.posts()).toEqual(how === "writes" ? [NEWS] : []);
    expect(at.posts("chat")).toEqual([]);
    expect(at.items().map(({ sessionId }) => sessionId)).toEqual([at.sessionId]);
  },
);

test.each([
  ["writes", "kept-out", false],
  ["cannot write", "kept-out", false],
  ["finds it not worth a message", "kept-out", false],
  ["cannot write", [], true],
] as const)(
  "if she %s, a plan from %p in a withheld conversation is seen on another device: %p",
  async (how, sources, isSeen) => {
    const at = await told({ sources });
    at.ledger.conversation.withhold(at.sessionId);
    if (how !== "cannot write") at.work.follow([how === "writes" ? writes(NEWS) : notWorthIt]);
    await at.hang();
    await at.finds(CLOSED);
    await until(() => at.items().length > 0);
    const own = await fetch(`http://127.0.0.1:${at.work.runtime.port}/v1/phone-inbox`);
    expect(await own.text()).toContain(how === "writes" ? NEWS : CLOSED);
    // Only the phone that places calls gets the whole inbox.
    await putPhoneLineSettings(at.work.runtime, { outboundCompanionDeviceId: "pocket" });
    at.socket.send({ type: "phone_inbox.request", requestId: "probe", action: "get" });
    const answer = () => at.socket.messages.find(({ requestId }) => requestId === "probe");
    await until(() => !!answer());
    expect(answer()!.ok).toBe(true);
    const shown = JSON.stringify(answer());
    expect([PLAN, CLOSED, NEWS].some((words) => shown.includes(words))).toBe(isSeen);
  },
);
