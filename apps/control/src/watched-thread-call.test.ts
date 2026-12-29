import { describe, expect, test } from "bun:test";
import type { HeardJudge, JobJudge } from "@overseer/provider-openai";
import { stoppedClock } from "@overseer/test-support/clock";
import { T3McpError } from "@overseer/t3-operator";
import { conversation } from "./spoken-conversation-fixture.ts";
import { T3WatchNews } from "./t3-watch-news.ts";
import { WatchRuleStore } from "./watch-rule-store.ts";
import { WatchRulesBroker } from "./watch-rules.ts";
import { awaitCodingEnd } from "./coding-ends.ts";
import { saveCodingEnd } from "./worker-jobs.ts";

const LOOK_MS = 5_000;
/** Delegated threads have long IDs. */
const THREAD = `thread:delegated-task:${"x".repeat(230)}`;

type Look = {
  /** T3 Code answers only after this. */
  held?: Promise<void>;
  questions?: string[];
  approvals?: string[];
  /** Approvals that are only counted. */
  counted?: number;
  status?: string;
  run?: string;
  moved?: boolean;
  archived?: boolean;
  deleted?: boolean;
  /** The last that its run wrote. */
  wrote?: string;
  /** T3 Code gives only this many characters of it at first. */
  shownChars?: number;
  /** What its run failed with. */
  error?: string;
  /** T3 Code takes this long to show the question about the colour. */
  colour?: Promise<void>;
};

const heardAll: () => ReturnType<JobJudge> = async () => ({ told: true, stands: "done" });

type Conversation = Awaited<ReturnType<typeof conversation>>;
/**
 * A call of an owner who has one coding thread watched, or the daemon that starts again after an
 * earlier one, without a call and with what T3 Code shows by then.
 */
async function watchedCall(
  before?: Pick<Conversation, "ledger" | "created">,
  shown: Look = {},
  { isFollowed = false } = {},
) {
  const timers = stoppedClock();
  let look = shown;
  /** What the judge was given to read, and what it finds. */
  const judged: Parameters<JobJudge>[0][] = [];
  let verdict = heardAll;
  /** Whether what the owner said last is taken for a goodbye. */
  let isLeaving = false;
  /** What the judge of the call takes for told. */
  const telling = new Set<string>();
  const judgeHeard: HeardJudge = async ({ dialogue, results, unread, isReplyDue }) => {
    const settledIn = results.map((_, index) =>
      unread?.[index]?.findLast((turn) => telling.has(dialogue[turn]!.text)),
    );
    return {
      verdicts: settledIn.map((turn) => (turn === undefined ? "awaited" : "told")),
      settledIn,
      doubtful: results.map(() => []),
      isMissed: results.map(() => true),
      mayBegin: true,
      ...(isReplyDue && { mayAdd: false, isLeaving }),
    };
  };
  let answer: Promise<void> | undefined;
  const talk = await timers.through(
    conversation({
      judgeScreen: async () => "ordinary",
      isBriefed: false,
      answer: () => answer,
      judgeJob(input) {
        judged.push(input);
        return verdict();
      },
      ...(before && { goesOn: before }),
      ...(isFollowed && { judgeHeard }),
      t3Inspector: {
        listThreads: async () => ({ threads: [] }),
        readThreadActivity: async (threadId) => {
          await look.held;
          const { questions = [], approvals = [], counted = 0, status = "running" } = look;
          const { run = "run", moved, archived = false } = look;
          if (look.deleted) throw new T3McpError("Not found", "definite", "thread_not_found");
          return {
            thread: {
              threadId,
              title: "Harbour map",
              status,
              latestRunId: run,
              pendingRequestCount: questions.length + approvals.length + counted,
              archived,
              ...(moved && {
                movedTo: { environmentId: "asgard", label: "Asgard", threadId: "continued" },
              }),
            },
            items: [
              ...approvals.map((itemId) => ({
                itemId,
                type: "approval_request",
                status: "waiting",
              })),
              { itemId: "earlier", type: "assistant_message", runId: "earlier", text: "Hello." },
              ...(look.wrote
                ? [
                    {
                      itemId: "last",
                      type: "assistant_message",
                      runId: run,
                      text: look.wrote.slice(0, look.shownChars),
                      textTruncated: look.shownChars !== undefined,
                    },
                  ]
                : []),
              ...(look.error
                ? [{ itemId: "error", type: "error", runId: run, text: look.error }]
                : []),
            ],
          };
        },
        readItemText: async (_, itemId) => (itemId === "last" && look.wrote) || "",
        listPendingQuestions: async () => ({ requestIds: look.questions ?? [] }),
        readPendingQuestion: async (_, id) => {
          if (id === "colour") await look.colour;
          return { questions: [{ question: `Which ${id}?` }] };
        },
      },
    }),
  );
  if (!before) {
    expect((await timers.through(talk.call("POST"))).ok).toBe(true);
    await timers.through(talk.watch(THREAD));
  }
  await timers.pass(LOOK_MS);
  const start = talk.sent.length;
  const startedAt = Date.now();
  /** Where on the clock of the call they speak now. */
  const now = () => 1 + Date.now() - startedAt;
  let isStopped = false;
  return {
    ...talk,
    timers,
    judged,
    telling,
    finds: (next: typeof verdict) => void (verdict = next),
    leaves: (next: boolean) => void (isLeaving = next),
    /** She says this. The owner hears it, unless they speak at the same time. */
    async she(words: string, { over }: { over?: string } = {}) {
      talk.say("output", words, now(), 900);
      if (over) talk.say("input", over, now(), 900);
      await timers.pass(1_000);
    },
    async owner(words: string) {
      talk.say("input", words, now(), 900);
      await timers.pass(5_000);
    },
    /** What she was given to say of the thread, whole. */
    async given() {
      await timers.pass(4 * LOOK_MS);
      return talk.sent.slice(start).filter((message) => message.includes("<<<watch"));
    },
    /** What T3 Code shows next, while the owner goes on talking or is quiet. */
    async shows(next: Look, { talking = false } = {}) {
      look = next;
      for (let passed = 0; passed < LOOK_MS; passed += 1_000) {
        if (talking) talk.say("input", "la ", now());
        await timers.pass(1_000);
      }
    },
    /** What she was given to say of the thread, once there is a pause. */
    async heard() {
      await timers.pass(4 * LOOK_MS);
      return talk.sent
        .slice(start)
        .flatMap(
          (message) =>
            message
              .match(/Harbour map (?:is waiting on your|was|moved|finished)[^\\]*/gu)
              ?.slice(0, 1) ?? [],
        )
        .map(
          (told) =>
            told.match(/Which \w+|permission approval|interrupted|moved|finished/u)?.[0] ?? told,
        );
    },
    /** What came of the request to watch it, with what was read of the owner hearing that. */
    listed() {
      const { requests } = talk.ledger;
      const [entry, ...others] = requests.open().filter(({ line }) => line === "app");
      expect(others).toEqual([]);
      return requests.results(entry!.id).map(({ news }) => [news?.kind, news?.heard]);
    },
    async hangUp() {
      expect((await timers.through(talk.call("DELETE"))).ok).toBe(true);
      await timers.pass(LOOK_MS);
    },
    /** The owner calls, and the provider answers only once this is called. */
    dial() {
      const { promise, resolve } = Promise.withResolvers<void>();
      answer = promise;
      const response = talk.call("POST");
      return async () => {
        resolve();
        expect((await timers.through(response)).ok).toBe(true);
      };
    },
    /** What the inbox has of the thread, oldest first. */
    inbox: () =>
      talk.ledger.phoneErrands
        .listInboxItems({ kind: "job_result" })
        .toReversed()
        .map(({ title, job, state, summary }) => {
          expect(title).toBe("Harbour map");
          return [job?.status, state, summary.replace("Harbour map ", "")];
        }),
    /** The daemon stops. The ledger stays for the next one. */
    async stop() {
      timers[Symbol.dispose]();
      await talk.stop();
      isStopped = true;
    },
    async [Symbol.asyncDispose]() {
      if (isStopped) return;
      timers[Symbol.dispose]();
      await talk.close();
    },
  };
}

test("requests of one thread that are open together are each told on a call", async () => {
  await using call = await watchedCall();
  await call.shows({ questions: ["branch", "colour"], approvals: ["push"] });
  expect(await call.heard()).toEqual(["Which branch", "Which colour", "permission approval"]);
});

test("a request does not take the place of an earlier one that waits for a pause", async () => {
  await using call = await watchedCall();
  await call.shows({ questions: ["branch"] }, { talking: true });
  await call.shows({ questions: ["branch"], counted: 1 }, { talking: true });
  // Counted twice, it is taken for an approval, and stays one while the owner goes on talking.
  await call.shows({ questions: ["branch"], counted: 1 }, { talking: true });
  await call.shows({ questions: ["branch"], counted: 1 }, { talking: true });
  expect(await call.heard()).toEqual(["Which branch", "permission approval"]);
});

const open = { questions: ["branch"], approvals: ["push"] };
test.each<[string, Look, string[]]>([
  ["answered", { approvals: ["push"] }, ["permission approval"]],
  ["answered out of sight", { questions: ["branch"] }, ["Which branch"]],
  ["left behind by a run that ended", { status: "interrupted" }, ["interrupted"]],
  ["of a thread that moved", { ...open, moved: true }, ["moved"]],
])("a request is not told once it is %s", async (_, later, expected) => {
  await using call = await watchedCall();
  await call.shows(open, { talking: true });
  await call.shows(later, { talking: true });
  expect(await call.heard()).toEqual(expected);
});

test("a request is not told once the owner stops watching its thread", async () => {
  await using call = await watchedCall();
  await call.shows(open, { talking: true });
  await call.timers.through(call.watch(THREAD, false));
  expect(await call.heard()).toEqual([]);
});

test("a question that outlives its run is told together with the end", async () => {
  await using call = await watchedCall();
  await call.shows({ questions: ["branch"] }, { talking: true });
  await call.shows({ questions: ["branch"], status: "interrupted" }, { talking: true });
  expect(await call.heard()).toEqual(["Which branch", "interrupted"]);
});

test.each<[string, Look]>([
  ["moved", { moved: true }],
  ["was archived", { archived: true }],
  ["was deleted", { deleted: true }],
])("no device says that a job is finished when the thread %s", async (_, look) => {
  await using call = await watchedCall();
  await call.hangUp();
  await call.shows(look);
  const [item, ...others] = call.ledger.phoneErrands.listInboxItems({ kind: "job_result" });
  expect(others).toEqual([]);
  expect(item).toMatchObject({
    title: "Harbour map",
    priority: "high",
    state: "unread",
    lockScreenSummary: "Open Overseer to review this update.",
  });
  // The apps choose their words by how the job stands, and have general ones without it.
  expect(item!.job).toBeUndefined();
});

const FINISHED = [
  "finished",
  "unread",
  "finished its run in T3 Code, but nobody knows whether it worked: it left no word of what came of it.",
];

test("what the owner heard on a call is not in the inbox afterwards", async () => {
  await using call = await watchedCall();
  await call.shows({ status: "completed" });
  expect(await call.heard()).toEqual(["finished"]);
  await call.she("The map is done, but nothing says what came of it.");
  await call.hangUp();
  expect(call.inbox()).toEqual([]);
  expect(call.listed()).toEqual([["completed", "heard"]]);
});

const DRAWN = "The harbour map is drawn. The lighthouse is on the north quay now.";
const CAME = `finished its run in T3 Code.\n\n${DRAWN}`;

/** She was given it, and spoke of something else. */
async function passedOver(look: Look) {
  const call = await watchedCall(undefined, {}, { isFollowed: true });
  await call.shows(look);
  expect(await call.given()).toHaveLength(1);
  let start = 0;
  const turnsTo = async (hers: string, theirs: string) => {
    start = call.sent.length;
    await call.she(hers);
    await call.owner(theirs);
  };
  await turnsTo("I'll write to Teo.", "Thanks. It is raining here.");
  return {
    call,
    turnsTo,
    [Symbol.asyncDispose]: () => call[Symbol.asyncDispose](),
    /** How often she was given these words since they last spoke, silently or to say. */
    given: (kind: "thinking" | "commentary", words: string) =>
      call.sent
        .slice(start)
        .filter((message) => message.includes(`session.${kind}.`) && message.includes(words))
        .length,
  };
}

describe("until they have heard what she was given to say", () => {
  const NORTH = "The lighthouse is on the north quay now.";
  const SOUTH = "The lighthouse went back to the south quay.";
  const drawn = { status: "completed", wrote: DRAWN };

  test("she knows that it is open", async () => {
    await using c = await passedOver(drawn);
    expect(c.given("thinking", NORTH)).toBe(1);
  });

  test("it is brought up in one silence", async () => {
    await using call = await watchedCall(undefined, {}, { isFollowed: true });
    await call.shows(drawn);
    const cues = () =>
      call.sent.filter(
        (message) => message.includes("session.commentary.") && message.includes(NORTH),
      ).length;
    await call.timers.pass(4 * LOOK_MS);
    expect(cues()).toBe(2);
    await call.timers.pass(60_000);
    expect(cues()).toBe(2);
  });

  test("she reads no more of it once she has told it", async () => {
    await using c = await passedOver(drawn);
    const told = "Your map is ready, with the lighthouse on the north quay.";
    c.call.telling.add(told);
    await c.call.she(told);
    await c.turnsTo("And the rain?", "It has stopped.");
    await c.call.timers.pass(60_000);
    expect([c.given("thinking", NORTH), c.given("commentary", NORTH)]).toEqual([0, 0]);
  });

  test("a newer update of the thread takes its place", async () => {
    await using c = await passedOver(drawn);
    await c.call.shows({ run: "next", status: "completed", wrote: SOUTH });
    await c.call.timers.pass(4 * LOOK_MS);
    await c.turnsTo("I'll write to Teo.", "Thanks. It is raining here.");
    await c.call.timers.pass(60_000);
    expect([c.given("thinking", NORTH), c.given("commentary", NORTH)]).toEqual([0, 0]);
    expect(c.given("thinking", SOUTH)).toBe(1);
  });

  test("so does a newer update of something else that is watched", async () => {
    await using c = await passedOver(drawn);
    const { reportBuild, timers } = c.call;
    const report = async (kind: string, summary: string) => {
      await timers.through(reportBuild(kind, summary));
      await timers.pass(10 * 60_000);
      await c.turnsTo("I'll write to Teo.", "Thanks. It is raining here.");
    };
    await report("failed", "The build is broken.");
    expect(c.given("thinking", "The build is broken.")).toBe(1);
    await report("passed", "The build works again.");
    expect(c.given("thinking", "The build is broken.")).toBe(0);
    expect(c.given("thinking", "The build works again.")).toBe(1);
  });

  test("so does one that comes in standby, or that she is only to know", async () => {
    for (const newer of [undefined, "nudge", "silent"] as const) {
      await using c = await passedOver(drawn);
      const { reportBuild, setStandby, timers } = c.call;
      await timers.through(reportBuild("failed", "The build is broken."));
      await timers.pass(10 * 60_000);
      setStandby(newer !== "silent");
      if (newer) await timers.through(reportBuild("passed", "The build works again.", newer));
      await timers.pass(10_000);
      setStandby(false);
      await c.turnsTo("I'll write to Teo.", "Thanks. It is raining here.");
      expect(c.given("thinking", "The build is broken.")).toBe(newer ? 0 : 1);
    }
  });

  test("she knows that it is open also if they had said goodbye and then stayed", async () => {
    await using call = await watchedCall(undefined, {}, { isFollowed: true });
    const { reportBuild, timers } = call;
    const BROKEN = "The build is broken.";
    const given = (kind: "thinking" | "commentary", from = 0) =>
      call.sent
        .slice(from)
        .filter((message) => message.includes(`session.${kind}.`) && message.includes(BROKEN))
        .length;
    call.leaves(true);
    call.say("input", "I have to go, bye!", 1, 900);
    await timers.through(reportBuild("failed", BROKEN));
    await timers.pass(60_000);
    expect(given("commentary")).toBe(0);
    call.leaves(false);
    await call.owner("Wait, one more thing.");
    expect(given("commentary")).toBe(1);
    const from = call.sent.length;
    await call.she("Sure, what is it?");
    await call.owner("How is the weather?");
    expect(given("thinking", from)).toBe(1);
  });

  test("the inbox waits for the call again if they stayed after a goodbye", async () => {
    await using call = await watchedCall(undefined, {}, { isFollowed: true });
    await call.shows(drawn, { talking: true });
    // Nothing is saved between two looks.
    const { promise: held, resolve } = Promise.withResolvers<void>();
    call.leaves(true);
    const next = call.shows({ ...drawn, held });
    await call.owner("I have to go, bye!");
    await next;
    await call.timers.pass(10_000);
    expect(call.inbox()).toEqual([]);
    call.leaves(false);
    await call.owner("Wait, one more thing.");
    expect(await call.given()).toHaveLength(1);
    resolve();
    await call.timers.pass(4 * LOOK_MS);
    expect(call.inbox()).toEqual([]);
  });

  test("a question is open only until it has its answer in T3 Code", async () => {
    await using c = await passedOver({ questions: ["branch"] });
    expect(c.given("thinking", "Which branch?")).toBe(1);
    await c.call.shows({});
    await c.turnsTo("I'll write to Teo.", "Thanks. It is raining here.");
    await c.call.timers.pass(60_000);
    expect([c.given("thinking", "Which branch?"), c.given("commentary", "Which branch?")]).toEqual([
      0, 0,
    ]);
  });
});

describe("what came of it", () => {
  test("is what she is given to say, however long it is", async () => {
    await using call = await watchedCall();
    const wrote = `${DRAWN}\n\n${"The east pier has its depths. ".repeat(60)}\n\nThe ferry is left to do.`;
    await call.shows({ status: "completed", wrote, shownChars: 40 });
    const given = (await call.given()).join(" ");
    expect(given).toContain("The lighthouse is on the north quay now.");
    expect(given).toContain("The ferry is left to do.");
    expect(given).not.toContain("Hello.");
  });

  test("is in the inbox if she said only that it has ended", async () => {
    await using call = await watchedCall();
    call.finds(async () => ({ told: false, stands: "done", open: [0] }));
    await call.shows({ status: "completed", wrote: DRAWN });
    expect(await call.heard()).toEqual(["finished"]);
    await call.she("Harbour map has finished running.");
    expect(call.inbox()).toEqual([]);
    await call.hangUp();
    expect(call.inbox()).toEqual([["finished", "unread", CAME]]);
    expect(call.listed()).toEqual([["completed", "open"]]);
    expect(call.judged).toMatchObject([
      {
        result: `Harbour map ${CAME}`,
        said: ["Harbour map has finished running."],
        call: [{ role: "assistant", text: "Harbour map has finished running." }],
      },
    ]);
  });

  test("is not in the inbox once she has told it", async () => {
    await using call = await watchedCall();
    await call.shows({ status: "completed", wrote: DRAWN });
    await call.given();
    await call.she("Your map is ready, with the lighthouse on the north quay.");
    await call.hangUp();
    expect(call.inbox()).toEqual([]);
    expect(call.judged).toHaveLength(1);
    await call.shows({ status: "completed", wrote: DRAWN });
    expect(call.judged).toHaveLength(1);
  });

  test("is read from the whole call, with what the owner talked over", async () => {
    await using call = await watchedCall();
    call.finds(async () => ({ told: false, stands: "done", open: [0] }));
    await call.shows({ status: "completed", wrote: DRAWN });
    await call.given();
    await call.she("Your map is ready, with the lighthouse on the north quay.", { over: "Wait." });
    await call.she("Never mind, it's done.");
    await call.hangUp();
    const [judged] = call.judged;
    expect(judged?.said).toEqual(["Never mind, it's done."]);
    expect(judged?.call?.filter(({ role }) => role === "assistant")).toMatchObject([
      { text: "Your map is ready, with the lighthouse on the north quay.", isTalkedOver: true },
      { text: "Never mind, it's done.", isTalkedOver: false },
    ]);
    expect(call.inbox()).toEqual([["finished", "unread", CAME]]);
  });

  test("is in the inbox if she said nothing after she was given it", async () => {
    await using call = await watchedCall();
    await call.shows({ status: "completed", wrote: DRAWN });
    await call.given();
    await call.hangUp();
    expect(call.judged).toEqual([]);
    expect(call.inbox()).toEqual([["finished", "unread", CAME]]);
  });

  test("waits for the judge, and is in the inbox if that fails", async () => {
    await using call = await watchedCall();
    const reading = Promise.withResolvers<never>();
    call.finds(() => reading.promise);
    await call.shows({ status: "completed", wrote: DRAWN });
    await call.given();
    await call.she("Your map is ready.");
    await call.hangUp();
    await call.shows({ status: "completed", wrote: DRAWN });
    expect(call.inbox()).toEqual([]);
    reading.reject(new Error("The judge is away"));
    await call.shows({ status: "completed", wrote: DRAWN });
    expect(call.inbox()).toEqual([["finished", "unread", CAME]]);
  });

  test("alerts nobody if she has perhaps told it", async () => {
    await using call = await watchedCall();
    call.finds(async () => ({ told: false, stands: "done", open: [0], doubtful: [0] }));
    await call.shows({ status: "completed", wrote: DRAWN });
    await call.given();
    await call.she("Your map is ready.");
    await call.hangUp();
    const [item] = call.ledger.phoneErrands.listInboxItems({ kind: "job_result" });
    expect(item).toMatchObject({ state: "unread", priority: "normal" });
  });

  test.each<[string, Look, string, string]>([
    [
      "failed",
      { status: "failed", error: "The chart server refused the key.", wrote: DRAWN },
      "failed",
      `failed in T3 Code: The chart server refused the key.\n\nBefore that, it wrote:\n\n${DRAWN}`,
    ],
    [
      "was stopped",
      { status: "interrupted", wrote: "The piers are drawn." },
      "failed",
      "was interrupted in T3 Code before it finished.\n\nBefore that, it wrote:\n\nThe piers are drawn.",
    ],
    [
      "waits for an answer",
      { questions: [`${"long ".repeat(50)}colour`] },
      "needs_decision",
      `is waiting on your answer in T3 Code.\n\nWhich ${"long ".repeat(50)}colour?`,
    ],
  ])("is told whole of a thread that %s", async (_, look, status, text) => {
    await using call = await watchedCall();
    await call.hangUp();
    await call.shows(look);
    expect(call.inbox()).toEqual([[status, "unread", text]]);
  });

  test("asks for a decision if its last words do", async () => {
    await using call = await watchedCall();
    call.finds(async () => ({ told: false, stands: "needs_decision", open: [0] }));
    await call.shows({ status: "completed", wrote: "Shall the ferry go on the map as well?" });
    await call.given();
    await call.she("The map has ended.");
    await call.hangUp();
    expect(call.inbox().map(([status]) => status)).toEqual(["needs_decision"]);
  });
});

test.each(["heard on a call", "saved in the inbox"])(
  "an end that was %s is on record with its thread and run",
  async (how) => {
    await using call = await watchedCall();
    if (how !== "heard on a call") await call.hangUp();
    await call.shows({ status: "completed" });
    if (how === "heard on a call") {
      expect(await call.heard()).toEqual(["finished"]);
      await call.she("Your map is done.");
      await call.hangUp();
    }
    const recorded = call.ledger.database
      .query("SELECT event_json ->> '$.thread' AS thread, unread FROM watch_events")
      .all();
    expect(recorded).toEqual([
      { thread: JSON.stringify({ threadId: THREAD, runId: "run" }), unread: 0 },
    ]);
  },
);

test("what they did not hear because they hung up is in the inbox", async () => {
  await using call = await watchedCall();
  await call.shows({ status: "completed" }, { talking: true });
  expect(call.inbox()).toEqual([]);
  await call.hangUp();
  expect(call.inbox()).toEqual([FINISHED]);
});

test.each([
  ["it ended before", { talking: true }],
  ["it ended meanwhile", {}],
])("on a call that sleeps the inbox has it, and it is not told again: %s", async (when, how) => {
  await using call = await watchedCall();
  if (when === "it ended before") await call.shows({ status: "completed" }, how);
  call.setStandby(true);
  await call.shows({ status: "completed" });
  expect(call.inbox()).toEqual([FINISHED]);
  call.setStandby(false);
  expect(await call.heard()).toEqual([]);
});

test("what newer updates pushed out of a call is in the inbox while the call goes on", async () => {
  await using call = await watchedCall();
  await call.shows({ questions: ["colour"] }, { talking: true });
  expect(call.inbox()).toEqual([]);
  const { watchRules } = call.runtime;
  watchRules.addRule({ name: "Builds", source: "build", action: "nudge" });
  for (const name of ["Ada", "Ben", "Cleo", "Dina", "Emil", "Fay", "Gus", "Hana"])
    await watchRules.ingest({
      eventId: name,
      source: "build",
      subjectId: name,
      kind: "failed",
      title: "Build",
      summary: `The build of ${name} failed.`,
    });
  await call.shows({ questions: ["colour"] }, { talking: true });
  expect(call.inbox()).toEqual([
    ["needs_decision", "unread", "is waiting on your answer in T3 Code: Which colour?"],
  ]);
  expect(await call.heard()).toEqual([]);
});

test("news that comes while a call is still coming up is in the inbox at once", async () => {
  await using call = await watchedCall();
  await call.hangUp();
  const answered = call.dial();
  await call.shows({ status: "completed" });
  expect(call.inbox()).toEqual([FINISHED]);
  await answered();
  expect(await call.heard()).toEqual([]);
});

test.each(["comes up", "wakes up"])(
  "what a call missed that %s during the same look is in the inbox at once",
  async (how) => {
    await using call = await watchedCall();
    let answered = async () => call.setStandby(false);
    if (how === "comes up") {
      await call.hangUp();
      answered = call.dial();
    } else call.setStandby(true);
    const colour = Promise.withResolvers<void>();
    const questions = ["branch", "colour"];
    await call.shows({ questions, colour: colour.promise });
    await answered();
    colour.resolve();
    await call.shows({ questions }, { talking: true });
    const missed = [
      ["needs_decision", "unread", "is waiting on your answer in T3 Code: Which branch?"],
    ];
    expect(call.inbox()).toEqual(missed);
    expect(await call.heard()).toEqual(["Which colour"]);
    await call.she("Which colour do you want?");
    await call.hangUp();
    expect(call.inbox()).toEqual(missed);
  },
);

test("what waits for a pause is still told on the call after it was connected anew", async () => {
  await using call = await watchedCall();
  const colour = Promise.withResolvers<void>();
  const questions = ["branch", "colour"];
  // The look lasts until it is connected again, so none falls between the two connections.
  await call.shows({ questions, colour: colour.promise }, { talking: true });
  await call.timers.through(call.call("DELETE", { reason: "media-recovery" }));
  expect((await call.timers.through(call.call("POST"))).ok).toBe(true);
  colour.resolve();
  await call.shows({ questions }, { talking: true });
  expect(call.inbox()).toEqual([]);
  expect(await call.heard()).toEqual(["Which branch", "Which colour"]);
  await call.she("Which branch, and which colour?");
  await call.hangUp();
  expect(call.inbox()).toEqual([]);
});

test("a call with a public persona hears nothing of it", async () => {
  await using call = await watchedCall();
  call.ledger.database.run("UPDATE session_persona_snapshots SET persona_id = 'kate-public'");
  await call.shows({ status: "completed" });
  expect(await call.heard()).toEqual([]);
  expect(call.inbox()).toEqual([FINISHED]);
});

test.each([
  ["on a call", []],
  ["after it", [["failed", "unread", "was interrupted in T3 Code before it finished."]]],
])("only the newest of what a thread did is told, %s", async (when, inbox) => {
  await using call = await watchedCall();
  await call.shows({ status: "completed" }, { talking: true });
  await call.shows({ run: "second" }, { talking: true });
  await call.shows({ run: "second", status: "interrupted" }, { talking: true });
  if (when === "on a call") {
    expect(await call.heard()).toEqual(["interrupted"]);
    await call.she("The map was stopped before it was done.");
  }
  await call.hangUp();
  expect(call.inbox()).toEqual(inbox);
});

test("a request that was answered before the call ended is not in the inbox", async () => {
  await using call = await watchedCall();
  await call.shows(open, { talking: true });
  await call.shows({}, { talking: true });
  await call.hangUp();
  expect(call.inbox()).toEqual([]);
});

test("a request without a call is in the inbox until it is answered", async () => {
  await using call = await watchedCall();
  await call.hangUp();
  await call.shows(open);
  const question = "is waiting on your answer in T3 Code: Which branch?";
  const approval = "is waiting on your permission approval in T3 Code.";
  expect(call.inbox().toSorted()).toEqual([
    ["needs_decision", "unread", question],
    ["needs_decision", "unread", approval],
  ]);
  expect(call.listed().toSorted()).toEqual([
    ["waiting_approval", undefined],
    ["waiting_question", undefined],
  ]);
  await call.stop();

  await using later = await watchedCall(call, open);
  expect(later.inbox()).toHaveLength(2);
  await later.shows({ approvals: ["push"] });
  expect(later.inbox().toSorted()).toEqual([
    ["needs_decision", "acted", question],
    ["needs_decision", "unread", approval],
  ]);
});

/** The thread is one that she started for the owner, and it has an instruction. */
function ownJob({ ledger }: Conversation) {
  const { database } = ledger;
  const { id } = database.query<{ id: string }, []>("SELECT session_id AS id FROM sessions").get()!;
  const job = { job_id: "job", session_id: id, thread_id: THREAD, thread_generation: 1 };
  database.run(
    `INSERT INTO coding_worker_jobs (job_id, session_id, thread_id, thread_generation, namespace,
       project_id, instance_id, model, state, created_at)
     VALUES (?, ?, ?, 1, 'fixture', 'fixture', 'fixture', 'fixture', 'open', 0)`,
    [job.job_id, id, THREAD],
  );
  awaitCodingEnd(database, job);
  return {
    ends: (end: Parameters<typeof saveCodingEnd>[2]) => saveCodingEnd(ledger, job, end),
    /** The owner knows of the end, or was alerted to it. */
    told: () => void database.run("DELETE FROM job_alerts WHERE task_id GLOB 'item:*'"),
    unread: () =>
      database
        .query<{ unread: number }, []>("SELECT unread FROM watch_events ORDER BY seq")
        .all()
        .map((event) => event.unread),
    titles: () =>
      ledger.phoneErrands.listInboxItems({ kind: "job_result" }).map(({ title }) => title),
  };
}
const DONE = { status: "completed", latest: "Two tests were wrong.", runId: "run" };

test("the end of the owner's own job is left to that job", async () => {
  await using call = await watchedCall();
  const job = ownJob(call);
  await call.hangUp();
  await call.shows({ status: "completed" });
  // The job reports by itself in a moment, with more than that it ended.
  expect([job.titles(), job.unread()]).toEqual([[], [1]]);
  job.ends(DONE);
  await call.shows({ status: "completed" });
  // She has yet to write of it, and must not find that they know.
  expect([job.titles(), job.unread()]).toEqual([["A coding job"], [1]]);
  job.told();
  await call.shows({ status: "completed" });
  expect([job.titles(), job.unread()]).toEqual([["A coding job"], [0]]);
});

test("a call hears of it only from the job, and of a later run from the watch", async () => {
  await using call = await watchedCall();
  const job = ownJob(call);
  await call.shows({ status: "completed" });
  expect(await call.heard()).toEqual([]);
  job.ends(DONE);
  job.told();
  await call.shows({ status: "running", run: "next" });
  await call.shows({ status: "completed", run: "next" });
  expect(await call.heard()).toEqual(["finished"]);
});

test("a call hears that the thread of such a job has moved", async () => {
  await using call = await watchedCall();
  ownJob(call);
  await call.shows({ moved: true });
  expect(await call.heard()).toEqual(["moved"]);
});

test("a watch tells the end of a job that can no longer be followed", async () => {
  await using call = await watchedCall();
  const job = ownJob(call);
  await call.hangUp();
  await call.shows({ status: "completed" });
  job.ends({ status: "manual" });
  await call.shows({ status: "completed" });
  expect(job.titles().toSorted()).toEqual(["A coding job", "Harbour map"]);
  expect(job.unread()).toEqual([0]);
});

test("a request that an admin client reports is in the inbox, however many badges there are", async () => {
  await using call = await watchedCall();
  await call.hangUp();
  const { ledger } = call;
  let age = 4 * 24 * 60 * 60_000;
  const rules = new WatchRulesBroker({
    now: () => Date.now() - age,
    store: new WatchRuleStore(ledger.database),
    triageAmbiguous: async ({ source }) => (source === "t3" ? "nudge" : "badge"),
    deliverNudge: () => false,
  });
  const summary = "Harbour map needs an answer.";
  const request = { source: "t3", kind: "waiting_question", title: "Harbour map" } as const;
  await rules.ingest({ ...request, summary: "This is long over." });
  age = 0;
  await rules.ingest({ ...request, summary });
  for (let n = 0; n < 60; n += 1)
    await rules.ingest({ source: "build", kind: "passed", title: "Build", summary: `Build ${n}` });
  const saved: string[] = [];
  const news = new T3WatchNews({
    ledger,
    rules,
    openRequests: () => [],
    isOnCall: () => false,
    readHeard: async () => ({ standing: "open", asksThem: false }),
    onSaved: (_, key) => saved.push(key),
  });
  news.update();
  news.update();
  expect(saved).toHaveLength(1);
  expect(call.inbox()).toEqual([["needs_decision", "unread", "needs an answer."]]);
});

test("a run that ends while the daemon is down is told once, afterwards", async () => {
  await using call = await watchedCall();
  await call.shows({});
  await call.stop();
  expect(call.inbox()).toEqual([]);

  await using later = await watchedCall(call, { status: "completed" });
  expect(later.inbox()).toEqual([FINISHED]);
  await later.stop();
  await using last = await watchedCall(call, { status: "completed" });
  await last.shows({ status: "completed" });
  expect(last.inbox()).toEqual([FINISHED]);
});
