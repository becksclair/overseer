/**
 * What she writes to the owner by herself once work has ended. Real sockets against the real daemon
 * and Brain, with scripted models and a real worker of a made-up plugin.
 */
import { describe, expect, test } from "bun:test";
import type {
  OperatorAction,
  OperatorContract,
  OperatorDispatchContext,
  OperatorEvent,
} from "@overseer/operator-contract";
import type { CodingWorkerState } from "@overseer/t3-operator";
import { areNamed } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { enrollPhone, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { openAiCall, resetCommand } from "./runtime-fixture.ts";
import { type EndedWork, type MayWrite, OwnPosts } from "./own-posts.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { helperSource, recordedSources, recordSources } from "./source-labels.ts";
import { type Call, codingLane, send, startTypedWork, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

const NOTE = "Note the bakery opens at nine";
const looksUp = (note = NOTE): Call => [
  "spawn_agent",
  { task_name: "Look it up", message: note, plugins: ["messenger"], wait: false },
];
const lastBlock = (request: string) => request.slice(request.lastIndexOf("BEGIN ENDED WORK"));
/** The IDs of the work that she was given in the last block. */
const given = (request: string) =>
  [...lastBlock(request).matchAll(/\\"id\\":\\"([^\\]+)\\"/gu)].map(([, id]) => id!);
const writes =
  (message: string, more: object = {}): Step =>
  (request) => ["write_to_owner", { message, covers: given(request), ...more }];

/** The owner asked for something on the Mac, whose worker is still at it when they leave. */
async function asked(
  options:
    | Partial<OperatorRuntimeOptions>
    | ((ledger: Ledger) => Partial<OperatorRuntimeOptions>) = {},
  notes = [NOTE],
) {
  const work = await startTypedWork((ledger) => ({
    openAiRealtime: new FakePhoneRealtime(),
    judgeJob: async () => ({ told: false, stands: "done" }),
    jobAlertTiming: { seenWaitMs: 60, startDelayMs: 0 },
    ...(typeof options === "function" ? options(ledger) : options),
  }));
  enrollPhone(work.ledger, "phone");
  const desk = await work.owner("mac");
  const finish = work.holdWorkers();
  for (const [index, note] of notes.entries()) {
    work.follow([looksUp(note)]);
    desk.socket.send(task("mac", desk.socket.epoch, `ask-${index}`, "When does the bakery open?"));
    await until(() => work.state(`ask-${index}`) === "completed");
  }
  return {
    work,
    desk,
    finish,
    async leaves() {
      desk.socket.close();
      await until(() => !work.runtime.appConnected("mac"));
    },
    /** Her own messages in the chat. */
    posts: () =>
      work.ledger
        .replay("mac", 0)
        .events.filter(({ eventId }) => eventId.startsWith("own-post:"))
        .map(({ payload }) => (payload as { text: string }).text),
    items: () =>
      work.ledger.phoneErrands
        .listInboxItems({ kind: "job_result" })
        .filter(({ sessionId }) => sessionId === "mac"),
    /** What is still open to be told or alerted. */
    open: () => work.ledger.database.query("SELECT task_id FROM job_alerts").all(),
    turns: () => work.requests.filter(({ tools }) => tools.includes("write_to_owner")),
  };
}

const quiet = () => Bun.sleep(150);
/** How many workers have finished. */
const ended = ({ ledger }: Awaited<ReturnType<typeof startTypedWork>>) =>
  ledger.database.query("SELECT 1 FROM brain_worker_runs WHERE finished_at IS NOT NULL").all()
    .length;

describe("a worker that finishes while the owner is away", () => {
  test("reaches the chat once in her own words, with an alert", async () => {
    const { work, finish, leaves, posts, items, open, turns } = await asked();
    await leaves();
    work.follow([writes("The bakery opens at nine tomorrow.")]);
    finish();
    await until(() => posts().length > 0 && open().length === 0);
    expect(posts()).toEqual(["The bakery opens at nine tomorrow."]);
    expect(items()).toMatchObject([
      {
        state: "unread",
        priority: "high",
        sessionId: "mac",
        title: "When does the bakery open?",
        summary: "The bakery opens at nine tomorrow.",
        lockScreenSummary: "A job is finished.",
        job: { status: "finished", eventSequence: expect.any(Number) },
      },
    ]);
    // She has that one tool, and reads what came of the work as data.
    const [first] = turns();
    expect(first!.tools).toEqual(["write_to_owner"]);
    expect(first!.text).toContain("BEGIN ENDED WORK");
    expect(first!.text).toContain("Nobody has written to you now.");

    // Her thread has it now, so the next request does not bring it once more.
    const again = await work.owner("mac");
    const [request] = await again.say("next", "And the market?", [], []);
    expect(request!.text).toContain("BEGIN ENDED WORK");
    expect(request!.text).not.toContain("BEGIN WORKER RESULTS");
  });

  test("is known on their other devices, and ends nothing that memory may keep", async () => {
    const { work, finish, leaves, open } = await asked();
    await leaves();
    work.follow([writes("The bakery opens at nine tomorrow.")]);
    finish();
    await until(() => open().length === 0);
    const { events } = work.ledger.replay("mac", 0);
    const post = events.find(({ eventId }) => eventId.startsWith("own-post:"))!;
    expect(post.ingestionPolicy).toBe("eligible");
    expect(areNamed(recordedSources(work.ledger.database, "mac", post.eventId))).toBeTrue();

    const pocket = await work.owner("pocket", "phone");
    const [request] = await pocket.say("later", "Which bakery was that?", [], []);
    expect(request!.text).toContain("The bakery opens at nine tomorrow.");
    const desk = await work.owner("mac");
    await desk.say("thanks", "Thanks", [], []);
    expect(areNamed(recordedSources(work.ledger.database, "mac", "task-thanks"))).toBeTrue();
  });

  test("stays out of what others are told if her thread holds something private", async () => {
    const { work, desk, finish, leaves, posts, open } = await asked();
    const secret = task("mac", desk.socket.epoch, "secret", "Remember my marzipan submarine");
    desk.socket.send({ ...secret, ingestionPolicy: "exclude" });
    await until(() => work.state("secret") === "completed");
    await leaves();
    work.follow([writes("The bakery opens at nine tomorrow.")]);
    finish();
    await until(() => open().length === 0);
    expect(posts()).toHaveLength(1);
    const { events } = work.ledger.replay("mac", 0);
    expect(events.find(({ eventId }) => eventId.startsWith("own-post:"))!.ingestionPolicy).toBe(
      "exclude",
    );
    const pocket = await work.owner("pocket", "phone");
    const [request] = await pocket.say("later", "Which bakery was that?", [], []);
    expect(request!.text).not.toContain("opens at nine tomorrow");
  });

  test("shares one turn and one message with others that ended by then", async () => {
    const { work, finish, leaves, posts, items, open, turns } = await asked({}, [
      NOTE,
      "Note the market is closed",
    ]);
    const pocket = await work.owner("pocket", "phone");
    const goOn = work.keepBusy();
    pocket.socket.send({
      ...task("pocket", pocket.socket.epoch, "busy", "Hello"),
      source: "android",
    });
    await until(() => work.state("busy") === "active");
    await leaves();
    finish();
    await until(() => ended(work) === 2);
    work.follow([writes("Bakery at nine, and no market.")]);
    // She is still at work for the owner, who comes first.
    expect(turns()).toEqual([]);
    goOn();
    await until(() => posts().length > 0 && open().length === 0);
    expect(posts()).toEqual(["Bakery at nine, and no market."]);
    expect(items()).toHaveLength(1);
    expect(given(turns()[0]!.text).toSorted()).toEqual(["task-ask-0", "task-ask-1"]);
  });

  test("is told after a call on which it finished and she did not say it", async () => {
    const { work, desk, finish, posts, items, open, turns } = await asked();
    await openCall(work.runtime, "mac", desk.socket.epoch);
    finish();
    await until(() => ended(work) === 1);
    await quiet();
    expect([posts(), items(), turns()]).toEqual([[], [], []]);
    work.follow([writes("The bakery opens at nine.")]);
    await openAiCall(work.runtime, "DELETE", {
      sessionId: "mac",
      connectionEpoch: desk.socket.epoch,
    });
    await until(() => open().length === 0);
    expect(posts()).toEqual(["The bakery opens at nine."]);
  });

  test("is not posted after a call on which she told them", async () => {
    const { work, desk, finish, posts, items, open, turns } = await asked({
      judgeJob: async () => ({ told: true, stands: "done" }),
    });
    await openCall(work.runtime, "mac", desk.socket.epoch);
    finish();
    await until(() => ended(work) === 1);
    await openAiCall(work.runtime, "DELETE", {
      sessionId: "mac",
      connectionEpoch: desk.socket.epoch,
    });
    await until(() => open().length === 0);
    expect([posts(), items(), turns()]).toEqual([[], [], []]);
  });

  test("alerts nobody if the owner has the chat open and sees it", async () => {
    const { work, desk, finish, posts, items, open } = await asked({
      jobAlertTiming: { startDelayMs: 0 },
    });
    work.follow([writes("The bakery opens at nine.")]);
    finish();
    await until(() => posts().length > 0);
    expect(items()).toMatchObject([{ state: "unread", priority: "normal" }]);
    desk.socket.send({
      ...task("mac", desk.socket.epoch, "seen", ""),
      taskId: undefined,
      type: "ClientAck",
      payload: { throughSequence: items()[0]!.job!.eventSequence!, seen: true },
    });
    await until(() => open().length === 0);
    expect(items()).toMatchObject([{ state: "read", priority: "normal" }]);
  });

  test.each<[string, Step]>([
    ["the provider fails", "fails"],
    ["she says nothing of it", "answers"],
    ["she writes outside of the tool", { says: "The bakery opens at nine." }],
  ])("reaches the inbox as it is if %s, and no second turn is tried", async (_why, step) => {
    const { work, finish, leaves, posts, items, open, turns } = await asked();
    await leaves();
    work.follow([step]);
    finish();
    await until(() => open().length === 0);
    expect(posts()).toEqual([]);
    expect(items()).toMatchObject([
      {
        priority: "high",
        state: "unread",
        summary: expect.stringMatching(/^Done\n\n.*messenger/u),
      },
    ]);
    work.runtime.workerResultsChanged("mac");
    await quiet();
    expect(turns()).toHaveLength(1);
    expect(items()).toHaveLength(1);
  });

  test("stays unread without an alert if she finds it not worth a message", async () => {
    const { work, finish, leaves, posts, items, open } = await asked();
    await leaves();
    work.follow([(request) => ["write_to_owner", { not_worth_a_message: given(request) }]]);
    finish();
    await until(() => open().length === 0);
    expect(posts()).toEqual([]);
    expect(items()).toMatchObject([{ priority: "normal", state: "unread" }]);
  });

  test("is over if she knows that the owner has heard it", async () => {
    const { work, finish, leaves, posts, items, open } = await asked();
    await leaves();
    work.follow([(request) => ["write_to_owner", { already_known: given(request) }]]);
    finish();
    await until(() => open().length === 0);
    expect([posts(), items()]).toEqual([[], []]);
  });

  test("does not wait for another part of the job that waits on a card", async () => {
    const { work, desk, finish, posts, items, open, turns } = await asked({}, []);
    const file = await desk.upload("menu.txt", "Menu");
    const [name, args] = send("Ana", `overseer-file:${file}`);
    work.follow([looksUp(), [name, { ...args, wait: false }]]);
    const both = task("mac", desk.socket.epoch, "both", "Look it up and send Ana the menu");
    both.payload.attachmentIds.push(file);
    desk.socket.send(both);
    await until(() => work.state("both") === "completed");
    work.follow([writes("The bakery opens at nine. The menu waits for you.")]);
    finish();
    const card = await desk.card();
    await until(() => posts().length === 1);
    expect(turns()[0]!.text).toContain("waits for the owner to answer a card");
    await until(() => items().length === 1 && open().length === 1);

    work.follow([writes("Ana has the menu.")]);
    desk.approve(card);
    await until(() => open().length === 0);
    expect(posts()).toEqual([
      "The bakery opens at nine. The menu waits for you.",
      "Ana has the menu.",
    ]);
    const last = turns().at(-1)!.text;
    expect(given(last)).toContainEqual(expect.stringMatching(/^worker:.*:task-both$/u));
    expect(lastBlock(last)).not.toContain("remember");
  });

  test("is not posted under an ID that she was not given", async () => {
    const { work, finish, leaves, posts, open, turns } = await asked();
    await leaves();
    work.follow([
      ["write_to_owner", { message: "Your flight is booked.", covers: ["task-other"] }],
      ["write_to_owner", { message: "Your flight is booked." }],
      writes("The bakery opens at nine."),
    ]);
    finish();
    await until(() => open().length === 0);
    expect(posts()).toEqual(["The bakery opens at nine."]);
    expect(turns()[1]!.text).toContain("only work that is still open");
  });

  test("is left to the inbox if it may repeat what stays out of memory", async () => {
    const { work, finish, leaves, posts, items, open, turns } = await asked();
    await leaves();
    const [worker] = work.ledger.subagents.listForSession("mac");
    recordSources(work.ledger.database, "mac", helperSource(worker!.agentId), "kept-out");
    finish();
    await until(() => open().length === 0);
    expect([posts(), turns()]).toEqual([[], []]);
    expect(items()).toMatchObject([{ priority: "high", state: "unread" }]);
  });
});

describe("an errand that ends while the owner is away", () => {
  const GOAL = "Ask when the glasses are ready";
  /** The shop promised to call back and has not. */
  async function missed(options: Partial<OperatorRuntimeOptions> = {}) {
    const all = await asked(options, []);
    const { ledger, runtime } = all.work;
    const now = () => all.work.ledger;
    ledger.phoneErrands.createErrand({
      errandId: "errand-glasses",
      originatingSessionId: "mac",
      venueName: "Corner Optics",
      normalizedPhone: "+34910000222",
      goal: GOAL,
      state: "awaiting_venue_callback",
      callbackExpectedUntil: new Date(Date.now() - 60_000).toISOString(),
      retryCount: 1,
      policy: { maxRetryAttempts: 1 },
      brief: {
        goal: GOAL,
        venueName: "Corner Optics",
        phoneNumber: "+34910000222",
        targetLanguage: "en",
        personaId: "kate-public",
        personaDisplayName: "Kate",
        orderOrDetails: "One pair",
        officialBusiness: false,
        clientNameForExternalParty: "Mia",
        originatingGeneration: ledger.operatorGeneration("mac")!.threadGeneration,
      },
    });
    return {
      ...all,
      ends: () => runtime.outboundErrands.processScheduledWork(new Date()),
      item: () =>
        now()
          .phoneErrands.listInboxItems()
          .find(({ errandId }) => errandId === "errand-glasses"),
      /** What the daemon wrote in the chat in her place. */
      raw: () =>
        now()
          .replay("mac", 0)
          .events.filter(({ eventId }) => eventId.startsWith("owner-msg:"))
          .map(({ payload }) => (payload as { text: string }).text),
    };
  }

  test("is told by her, and alerts them once", async () => {
    const { work, leaves, ends, posts, items, item, raw, open, turns } = await missed();
    await leaves();
    work.follow([writes("The optician never called back.")]);
    await ends();
    await until(() => posts().length > 0 && open().length === 0);
    expect(posts()).toEqual(["The optician never called back."]);
    expect(raw()).toEqual([]);
    expect(items()).toMatchObject([
      { title: GOAL, priority: "high", state: "unread", job: { status: "needs_decision" } },
    ]);
    expect(item()).toMatchObject({ priority: "normal", state: "read" });
    expect(lastBlock(turns()[0]!.text)).toContain("did not call back");
    const before = turns().length;
    await ends();
    await quiet();
    expect(turns()).toHaveLength(before);
  });

  test("alerts them as it is if her turn fails", async () => {
    const { work, leaves, ends, posts, items, item, open } = await missed();
    await leaves();
    work.follow(["fails"]);
    await ends();
    await until(() => open().length === 0);
    expect([posts(), items()]).toEqual([[], []]);
    expect(item()).toMatchObject({ priority: "high", state: "unread" });
  });

  test("is not posted once they have read it in the inbox while she writes", async () => {
    const { work, ends, posts, item, open } = await missed();
    const goOn = work.keepBusy();
    work.follow([writes("The optician never called back.")]);
    await ends();
    await until(() => work.requests.length === 1);
    work.ledger.phoneErrands.markInboxItemReviewed(item()!.itemId, "read");
    goOn();
    await until(() => open().length === 0);
    expect(posts()).toEqual([]);
  });

  test("alerts them as it is after a Reset, and no model reads it any more", async () => {
    const { work, desk, ends, posts, item, open, turns } = await missed();
    const goOn = work.keepBusy();
    work.follow([writes("The optician never called back.")]);
    await ends();
    await until(() => work.requests.length === 1);
    desk.socket.send(resetCommand("mac", desk.socket.epoch));
    await until(() => work.ledger.operatorGeneration("mac")?.threadGeneration === 2);
    goOn();
    await until(() => open().length === 0);
    expect(posts()).toEqual([]);
    expect(turns()).toHaveLength(1);
    expect(item()).toMatchObject({ priority: "high", state: "unread" });
  });

  test("is told as it is now if more came in while she writes", async () => {
    const { work, ends, posts, item, open, turns } = await missed();
    const goOn = work.keepBusy();
    work.follow([
      writes("The optician never called back."),
      "answers",
      writes("They called: the glasses are ready."),
    ]);
    await ends();
    await until(() => work.requests.length === 1);
    work.ledger.phoneErrands.upsertInboxItem({
      ...item()!,
      summary: "They called after all. The glasses are ready.",
    });
    goOn();
    await until(() => open().length === 0);
    expect(posts()).toEqual(["They called: the glasses are ready."]);
    expect(lastBlock(turns().at(-1)!.text)).toContain("They called after all.");
  });

  test("reaches them as it is during a call, which can last", async () => {
    const { work, ends, posts, item, raw, open } = await missed();
    const pocket = await work.owner("pocket", "phone");
    await openCall(work.runtime, "pocket", pocket.socket.epoch);
    await ends();
    expect(raw()).toEqual([expect.stringContaining("Missed callback — Corner Optics")]);
    expect(item()).toMatchObject({ priority: "high", state: "unread" });
    expect([posts(), open()]).toEqual([[], []]);
  });

  test("does not wait for the end of a call that begins while she writes", async () => {
    const { work, ends, posts, item, open } = await missed();
    const pocket = await work.owner("pocket", "phone");
    const goOn = work.keepBusy();
    work.follow([writes("The optician never called back.")]);
    await ends();
    await until(() => work.requests.length === 1);
    await openCall(work.runtime, "pocket", pocket.socket.epoch);
    goOn();
    await until(() => open().length === 0);
    expect(posts()).toEqual([]);
    expect(item()).toMatchObject({ priority: "high", state: "unread" });
  });

  test("is still told after the daemon was killed while she wrote", async () => {
    const { work, leaves, ends, posts, raw, open } = await missed();
    await leaves();
    const stuck = work.keepBusy();
    work.follow([writes("Too late.")]);
    await ends();
    await until(() => work.requests.length === 1);
    const goOn = work.keepBusy();
    await work.kill();
    stuck();
    work.follow([writes("The optician never called back.")]);
    goOn();
    await until(() => open().length === 0);
    expect([posts(), raw()]).toEqual([["The optician never called back."], []]);
  });
});

test("a coding job that ends is told by her, once", async () => {
  let state: CodingWorkerState = { status: "running", running: true };
  let lane: ReturnType<typeof codingLane> | undefined;
  let runtime: { codingJobEnded(sessionId: string): void } | undefined;
  const { work, desk, leaves, posts, items, open, turns } = await asked(
    (ledger) => ({
      codingWorkers: (lane = codingLane(
        ledger,
        [],
        async () => state,
        (sessionId) => runtime?.codingJobEnded(sessionId),
      )),
    }),
    [],
  );
  runtime = work.runtime;
  work.follow([["delegate_coding", { task: "Fix the parser" }]]);
  desk.socket.send(task("mac", desk.socket.epoch, "code", "Have the parser fixed"));
  await until(() => work.state("code") === "completed");
  await leaves();
  // The answer to the request itself, which nobody saw.
  await until(() => open().length === 1);

  state = { status: "completed", running: false, latest: "Two tests were wrong.", runId: "run-1" };
  work.follow([writes("The parser is fixed.")]);
  await lane!.start();
  await until(() => posts().length === 1 && open().length === 0);
  expect(posts()).toEqual(["The parser is fixed."]);
  expect(lastBlock(turns()[0]!.text)).toContain("Two tests were wrong.");
  expect(items().find(({ dedupeKey }) => dedupeKey.startsWith("coding:"))).toMatchObject({
    title: "Have the parser fixed",
    state: "read",
  });
  const post = work.ledger
    .replay("mac", 0)
    .events.find(({ eventId }) => eventId.startsWith("own-post:"))!;
  expect(recordedSources(work.ledger.database, "mac", post.eventId)).toContainEqual(
    expect.objectContaining({ kind: "coding" }),
  );
});

/** She has begun and the model has not answered yet. */
async function writing(options: Partial<OperatorRuntimeOptions> = {}) {
  const all = await asked(options);
  const pocket = await all.work.owner("pocket", "phone");
  const goOn = all.work.keepBusy();
  all.work.follow([writes("The bakery opens at nine.")]);
  all.finish();
  await until(() => all.turns().length === 1);
  return { ...all, pocket, goOn };
}

describe("the owner comes first while she writes", () => {
  test("a message is answered at once, and she writes after it", async () => {
    const { work, desk, goOn, posts, open, turns } = await writing();
    desk.socket.send(task("mac", desk.socket.epoch, "next", "And the market?"));
    await until(() => work.state("next") !== undefined);
    work.follow(["answers", writes("The bakery opens at nine.")]);
    goOn();
    await until(() => work.state("next") === "completed");
    await until(() => open().length === 0);
    const chat = work.ledger
      .replay("mac", 0)
      .events.flatMap(({ type, eventId }) =>
        type === "TaskCompleted" ? "done" : eventId.startsWith("own-post:") ? "post" : [],
      );
    expect(chat).toEqual(["done", "done", "post"]);
    expect(posts()).toHaveLength(1);
    expect(turns()).toHaveLength(2 + 1);
  });

  test("a call ends her turn, and she writes once they have hung up", async () => {
    const { work, pocket, goOn, posts, items, open } = await writing();
    await openCall(work.runtime, "pocket", pocket.socket.epoch);
    goOn();
    await quiet();
    expect([posts(), items()]).toEqual([[], []]);
    expect(open()).toHaveLength(1);
    work.follow([writes("The bakery opens at nine.")]);
    await openAiCall(work.runtime, "DELETE", {
      sessionId: "pocket",
      connectionEpoch: pocket.socket.epoch,
    });
    await until(() => open().length === 0);
    expect(posts()).toEqual(["The bakery opens at nine."]);
  });

  test("turning it off ends it, and the outcome alerts them as it is", async () => {
    const { work, pocket, goOn, posts, items, open, turns } = await writing();
    const response = await fetch(`http://127.0.0.1:${work.runtime.port}/v1/settings/own-writing`, {
      method: "PUT",
      headers: { Authorization: "Bearer token", "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: 1, enabled: false }),
    });
    expect(response.status).toBe(200);
    goOn();
    await until(() => open().length === 0);
    expect(posts()).toEqual([]);
    expect(turns()).toHaveLength(1);
    expect(items()).toMatchObject([{ priority: "high", state: "unread" }]);
    pocket.socket.close();
  });

  test("a Reset ends it, and no model reads the outcome any more", async () => {
    const { work, desk, goOn, posts, items, open, turns } = await writing();
    desk.socket.send(resetCommand("mac", desk.socket.epoch));
    await until(() => work.ledger.operatorGeneration("mac")?.threadGeneration === 2);
    goOn();
    work.runtime.workerResultsChanged("mac");
    await until(() => open().length === 0);
    expect(posts()).toEqual([]);
    expect(turns()).toHaveLength(1);
    expect(items().length).toBeLessThanOrEqual(1);
  });
});

test("a daemon that is killed while she writes posts it once after the restart", async () => {
  const { work, finish, posts, items, open, turns } = await asked();
  work.keepBusy();
  work.follow([writes("Too late.")]);
  finish();
  await until(() => turns().length === 1);
  const goOn = work.keepBusy();
  await work.kill();
  work.follow([writes("The bakery opens at nine.")]);
  goOn();
  await until(() => open().length === 0);
  expect(posts()).toEqual(["The bakery opens at nine."]);
  expect(items()).toHaveLength(1);
});

test("while the owner has it turned off, no model runs and the outcome alerts them as it is", async () => {
  const { work, finish, leaves, posts, items, open, turns } = await asked();
  await leaves();
  work.ledger.setOwnWriting(work.ledger.ownWriting().revision, false);
  finish();
  await until(() => open().length === 0);
  expect([posts(), turns()]).toEqual([[], []]);
  expect(items()).toMatchObject([
    { priority: "high", state: "unread", summary: expect.stringMatching(/^Done\n\n.*messenger/u) },
  ]);
});

/** She has been given a finished job and has not answered. */
async function begunAlone() {
  const settled: string[] = [];
  const posted: string[] = [];
  let may: MayWrite = "yes";
  let turn: { commandId: string; context: OperatorDispatchContext } | undefined;
  const operator = {
    async dispatch({ commandId }: OperatorAction, context: OperatorDispatchContext = {}) {
      turn = { commandId, context };
      const read = context.background;
      if (typeof read === "function") read([]);
      return { kind: "accepted", commandId };
    },
  } as unknown as OperatorContract;
  const posts = new OwnPosts({
    mayWrite: () => may,
    hold: () => () => {},
    open: async () => operator,
    context: () => ({}),
    transaction: (work) => work(),
    post(_sessionId, text) {
      posted.push(text);
      return () => {};
    },
    recheck() {},
    whenFree() {},
    onAbort() {},
    stopWaitMs: 0,
  });
  const work: EndedWork = {
    id: "job",
    sessionId: "mac",
    about: "When does the bakery open?",
    status: "finished",
    outcome: "At nine.",
    sources: [],
    isUntold: () => !settled.length,
    settle: (as) => settled.push(as),
  };
  posts.offer(work);
  posts.next();
  await until(() => turn !== undefined);
  const { commandId, context } = turn!;
  return {
    posts,
    posted,
    settled,
    commandId,
    forbid: () => void (may = { no: "Not now" }),
    writes: () =>
      context.tools!.invoke(
        "write_to_owner",
        { message: "It opens at nine.", covers: ["job"] },
        { toolCallId: "write" },
      ),
  };
}
const endOf = (lastPromptId: string): OperatorEvent => ({
  kind: "completed",
  eventId: `ended-${lastPromptId}`,
  threadId: "thread",
  lastPromptId,
});

describe("one turn, without a daemon", () => {
  test("goes on when earlier work of its thread reports its end", async () => {
    const { posts, posted, settled, commandId, writes: write } = await begunAlone();
    expect(posts.takes(endOf("earlier"))).toBeTrue();
    await quiet();
    expect(await write()).toMatchObject({ written: true });
    expect([posted, settled]).toEqual([["It opens at nine."], ["told"]]);
    expect(posts.takes(endOf(commandId))).toBeTrue();
    await until(() => !posts.takes(endOf(commandId)));
  });

  test("posts nothing if she may no longer write as it is recorded", async () => {
    const { posts, posted, settled, commandId, forbid, writes: write } = await begunAlone();
    forbid();
    expect(await write()).toMatchObject({ written: false });
    posts.takes(endOf(commandId));
    await until(() => settled.length > 0);
    expect([posted, settled]).toEqual([[], ["alert"]]);
  });
});
