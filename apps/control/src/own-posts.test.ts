/**
 * What she writes to the owner by herself once work has ended. Real sockets against the real daemon
 * and Brain, with scripted models and a real worker of a made-up plugin.
 */
import { Database } from "bun:sqlite";
import { describe, expect, onTestFinished, test } from "bun:test";
import type {
  OperatorAction,
  OperatorContract,
  OperatorDispatchContext,
  OperatorEvent,
} from "@overseer/operator-contract";
import { T3McpError, type CodingAnswers, type CodingWorkerState } from "@overseer/t3-operator";
import { areNamed } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { connect, enrollPhone, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { controlPrompts } from "./prompts/index.ts";
import { addDiagnosticSink } from "./diagnostic-note.ts";
import type { Ledger } from "./ledger.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { openAiCall, resetCommand } from "./runtime-fixture.ts";
import type { Heard } from "./heard-on-call.ts";
import { type EndedWork, type MayWrite, OwnPosts } from "./own-posts.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { everyCommit } from "./test-support.ts";
import { WorkerResultStore } from "./worker-results.ts";
import { helperSource, recordedSources, recordSources } from "./source-labels.ts";
import {
  type Call,
  codingLane,
  given,
  lastBlock,
  send,
  startTypedWork,
  type Step,
  waitsAgain,
  write as writeToNora,
  writes,
} from "./typed-work-fixture.ts";

useBrainDaemon();

const NOTE = "Note the bakery opens at nine";
/** What the worker found and, below it, her answer from before that, marked as out of date. */
const OUTCOME = expect.stringMatching(
  new RegExp(`messenger.*\\n\\nDone\\n\\n${RegExp.escape(controlPrompts("en").endedSince)}$`, "su"),
);
/** An app that shows every card, those of chat messages as well. */
const CARDS = {
  actionApprovalCards: 1,
  pluginApprovalCards: 1,
  messageApprovalCards: 1,
  chatApprovalCards: 1,
};
const looksUp = (note = NOTE): Call => [
  "spawn_agent",
  { task_name: "Look it up", message: note, plugins: ["messenger"], wait: false },
];
/** What she says on a call that tells them what came of it, whatever the call itself makes of it. */
const TELLS = "So, there it is, and now you know all of it.";

/** The owner asked for something on the Mac, whose worker is still at it when they leave. */
async function asked(
  options:
    | Partial<OperatorRuntimeOptions>
    | ((ledger: Ledger) => Partial<OperatorRuntimeOptions>) = {},
  notes = [NOTE],
  chatLane = false,
) {
  const work = await startTypedWork(
    (ledger) => ({
      openAiRealtime: new FakePhoneRealtime(),
      judgeJob: async ({ said }) => ({ told: said.includes(TELLS), stands: "done" }),
      jobAlertTiming: { seenWaitMs: 60, startDelayMs: 0 },
      ...(typeof options === "function" ? options(ledger) : options),
    }),
    { isOn: chatLane },
  );
  enrollPhone(work.ledger, "phone");
  const desk = await work.owner("mac", undefined, CARDS);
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
    open: () =>
      work.ledger.database.query<{ task_id: string }, []>("SELECT task_id FROM job_alerts").all(),
    turns: () => work.requests.filter(({ tools }) => tools.includes("write_to_owner")),
  };
}

async function followUp(
  owner: Awaited<ReturnType<typeof asked>>["desk"],
  id: string,
  question: string,
) {
  const steps = await owner.say(id, question, [], []);
  const request = steps.find(({ text }) => text.includes(question));
  if (!request) throw new Error(`The model never received "${question}"`);
  return request;
}

const quiet = () => Bun.sleep(150);
/** The owner turns it off in the settings. */
const turnOff = async ({ runtime, ledger }: Awaited<ReturnType<typeof startTypedWork>>) => {
  const response = await fetch(`http://127.0.0.1:${runtime.port}/v1/settings/own-writing`, {
    method: "PUT",
    headers: { Authorization: "Bearer token", "Content-Type": "application/json" },
    body: JSON.stringify({ expectedRevision: ledger.ownWriting().revision, enabled: false }),
  });
  expect(response.status).toBe(200);
};
/** How many workers have finished. */
const ended = ({ ledger }: Awaited<ReturnType<typeof startTypedWork>>) =>
  ledger.database.query("SELECT 1 FROM brain_worker_runs WHERE finished_at IS NOT NULL").all()
    .length;

function fileReport(ledger: Ledger) {
  const store = new WorkerResultStore(ledger.database);
  const { seq } = ledger.database
    .query<{ seq: number }, []>("SELECT seq FROM brain_worker_runs")
    .get()!;
  expect(
    store.file(
      seq,
      { outcome: "answered", decision: "The bakery opens at nine.", reference: "Menu Q77K23" },
      [],
    ),
  ).toBeUndefined();
  return store;
}

async function bothReady() {
  const both = await asked({}, [NOTE, "Note the market is closed"]);
  const { work, leaves, finish } = both;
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
  return { ...both, goOn };
}

/** The messages of hers that this request shows as unread. */
const unreadIn = (request: string) =>
  [...lastBlock(request).matchAll(/\\"messageId\\":\\"([^\\]+)\\"/gu)].map(([, id]) => id!);

/** She did this with what had ended, they did not read it, and something else has ended since. */
async function hadBefore(first: Step, ...steps: Step[]) {
  const { work, finish, leaves, ...rest } = await asked();
  await leaves();
  work.follow([first]);
  finish();
  await until(() => rest.items().length > 0 && rest.open().length === 0);
  const goOn = work.holdWorkers();
  const desk = await work.owner("mac", undefined, CARDS);
  await desk.say("again", "Look again", [], [looksUp("Note it once more"), { says: "Yes." }]);
  desk.socket.close();
  await until(() => !work.runtime.appConnected("mac"));
  work.follow(steps);
  goOn();
  await until(() => rest.open().length === 0);
  const states = () =>
    Object.fromEntries(rest.items().map(({ summary, state }) => [summary, state]));
  return { ...rest, states };
}

describe("a worker that finishes while the owner is away", () => {
  test("reaches the chat once in her own words, with an alert", async () => {
    const { work, finish, leaves, posts, items, open, turns } = await asked();
    const rule = "Use metric units.";
    work.ledger.standingInstructions.change({ action: "add", text: rule }, "owner");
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
    // The owner reads what the worker filed if she does not write.
    expect(work.workers[0]!.prompt).toContain("The owner speaks English in the conversation");
    // She has that one tool, and reads what came of the work as data.
    const [first] = turns();
    expect(first!.tools).toEqual(["write_to_owner"]);
    expect(first!.text).toContain("BEGIN ENDED WORK");
    expect(first!.text).toContain("Nobody has written to you now.");
    expect(first!.text).toContain(rule);
    expect(first!.text).toContain("already_known");

    // Her thread has it now, so the next request does not bring it once more.
    const again = await work.owner("mac");
    const request = await followUp(again, "next", "And the market?");
    expect(request.text).toContain("BEGIN ENDED WORK");
    expect(request.text).not.toContain("BEGIN WORKER RESULTS");
    expect(request.text).toContain(rule);
    expect(request.text).not.toContain("already_known");
  });

  describe("while an earlier message of hers is unread", () => {
    const EARLIER = "I cannot tell yet when the bakery opens. It is in Rose Street.";
    const NEWS = "The bakery in Rose Street opens at nine.";
    const wroteBefore = (...steps: Step[]) => hadBefore(writes(EARLIER), ...steps);
    const replacing =
      (ids: (request: string) => string[]): Step =>
      (request) =>
        (writes(NEWS, { replaces: ids(request) }) as (request: string) => Call)(request);

    test("the one that hers makes out of date is unread no more, and stays in the chat", async () => {
      const { turns, posts, states } = await wroteBefore(replacing(unreadIn));
      expect(lastBlock(turns().at(-1)!.text)).toContain(EARLIER);
      expect(states()).toEqual({ [NEWS]: "unread", [EARLIER]: "read" });
      expect(posts()).toEqual([EARLIER, NEWS]);
    });

    test("so is an entry with what her workers found, which only the inbox shows", async () => {
      const { turns, states } = await hadBefore(
        (request) => ["write_to_owner", { not_worth_a_message: given(request) }],
        replacing(unreadIn),
      );
      expect(lastBlock(turns().at(-1)!.text)).toContain("YOUR UNREAD MESSAGES");
      expect(states()[NEWS]).toBe("unread");
      expect(Object.values(states()).toSorted()).toEqual(["read", "unread"]);
    });

    test("one that she does not name stays unread", async () => {
      const { states } = await wroteBefore(writes(NEWS));
      expect(states()).toEqual({ [NEWS]: "unread", [EARLIER]: "unread" });
    });

    test("she can replace nothing that she was not shown", async () => {
      const { posts, states } = await wroteBefore(
        replacing(() => ["another"]),
        replacing(unreadIn),
      );
      expect(posts()).toEqual([EARLIER, NEWS]);
      expect(states()).toEqual({ [NEWS]: "unread", [EARLIER]: "read" });
    });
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
    const request = await followUp(pocket, "later", "Which bakery was that?");
    expect(request.text).toContain("The bakery opens at nine tomorrow.");
    const desk = await work.owner("mac");
    await desk.say("thanks", "Thanks", [], []);
    expect(areNamed(recordedSources(work.ledger.database, "mac", "task-thanks"))).toBeTrue();
  });

  test("the Brain gets the full report that counts as told", async () => {
    const { work, leaves, finish, turns, open } = await asked();
    await leaves();
    const store = fileReport(work.ledger);
    work.follow([writes("The bakery opens at nine.")]);
    finish();
    await until(() => open().length === 0);
    expect(lastBlock(turns()[0]!.text)).toContain("Q77K23");
    expect(store.told("mac/1")[0]?.text).toContain("Q77K23");
  });

  test("a worker from the chat reaches the writing thread without marking the chat as told", async () => {
    const { work, leaves, finish, turns, open, posts } = await asked({}, [NOTE], true);
    expect(work.ledger.laneOf("ask-0")).toBe("chat");
    await leaves();
    const store = fileReport(work.ledger);
    work.follow([writes("The bakery opens at nine.")]);
    finish();
    await until(() => open().length === 0);
    expect(posts()).toEqual(["The bakery opens at nine."]);
    expect(lastBlock(turns()[0]!.text)).toContain("Q77K23");
    const id = "mac/" + work.ledger.operatorGeneration("mac", "chat")!.threadGeneration;
    expect(store.told(id)).toEqual([]);
    expect(store.forOtherThread.told(id)[0]?.text).toContain("Q77K23");
    const desk = await work.owner("mac");
    const next = await followUp(desk, "next", "Which menu?");
    expect(next.text).toContain("Q77K23");
    expect(store.told(id)[0]?.text).toContain("Q77K23");
  });

  test("a withheld message and its request stay off another device's inbox", async () => {
    const { work, desk, finish, leaves, posts, open } = await asked();
    const secret = task("mac", desk.socket.epoch, "secret", "Remember my marzipan submarine");
    desk.socket.send({ ...secret, ingestionPolicy: "exclude" });
    await until(() => work.state("secret") === "completed");
    work.ledger.conversation.withhold("mac");
    await leaves();
    work.follow([writes("The bakery opens at nine, marzipan submarine.")]);
    finish();
    await until(() => posts().length === 1 && open().length === 0);
    const root = "http://127.0.0.1:" + work.runtime.port;
    const path = root + "/v1/settings/phone-line";
    const {
      revision,
      hasOwnerPassphrase: _,
      updatedAt: __,
      ...rest
    } = await (await fetch(path)).json();
    const update = await fetch(path, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...rest,
        outboundCompanionDeviceId: "phone",
        expectedRevision: revision,
      }),
    });
    expect(update.status).toBe(200);
    expect(await (await fetch(root + "/v1/phone-inbox")).text()).toContain("marzipan submarine");
    const pocket = await work.owner("pocket", "phone");
    pocket.socket.send({ type: "phone_inbox.request", requestId: "probe", action: "get" });
    const found = () => pocket.socket.messages.find((m) => m.requestId === "probe");
    await until(() => !!found());
    expect(found()!.ok).toBe(true);
    expect(JSON.stringify(found())).not.toContain("marzipan submarine");
  });

  test("is known on their other devices if her thread holds something private, and stays out of memory", async () => {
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
    const request = await followUp(pocket, "later", "Which bakery was that?");
    expect(request.text).toContain("The bakery opens at nine tomorrow.");
    expect(request.text).not.toContain("marzipan submarine");
    const offered = work.ledger.database
      .query<{ text: string }, []>(
        "SELECT capture_text AS text FROM brain_transcript_entries WHERE capture_text IS NOT NULL",
      )
      .all();
    expect(JSON.stringify(offered)).toContain("Which bakery was that?");
    expect(JSON.stringify(offered)).not.toContain("opens at nine tomorrow");
  });

  test("shares one turn and one message with others that ended by then", async () => {
    const { work, posts, items, open, turns, goOn } = await bothReady();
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

  test("one final request settles the result in the same run without a narration request", async () => {
    const { work, finish, leaves, posts, items, open, turns } = await asked();
    await leaves();
    work.follow(["answers", writes("The bakery opens at nine.")]);
    finish();
    await until(() => open().length === 0);
    const again = await work.owner("mac");
    const next = await followUp(again, "next", "And the market?");
    expect(turns()).toHaveLength(2);
    expect(turns()[0]!.toolChoice).not.toBe("required");
    expect(turns()[1]!.toolChoice).toBe("required");
    expect(turns()[1]!.text).toContain("IDs still open for write_to_owner");
    expect(turns()[1]!.text).toContain("Text outside the tool reaches nobody.");
    expect(next.text).not.toContain("IDs still open for write_to_owner");
    expect(next.toolChoice).not.toBe("required");
    expect(posts()).toEqual(["The bakery opens at nine."]);
    expect(items()).toHaveLength(1);
  });

  test("only the unposted ID is open on the final request", async () => {
    const { work, posts, items, open, turns, goOn } = await bothReady();
    work.follow([
      ["write_to_owner", { message: "The bakery opens at nine.", covers: ["task-ask-0"] }],
      "answers",
      ["write_to_owner", { already_known: ["task-ask-1"] }],
    ]);
    goOn();
    await until(() => open().length === 0);
    expect(turns()).toHaveLength(3);
    const final = turns().at(-1)!;
    expect(final.toolChoice).toBe("required");
    expect(JSON.parse(final.text).at(-1).content).toContain('["task-ask-1"]');
    expect(posts()).toEqual(["The bakery opens at nine."]);
    expect(items()).toHaveLength(2);
    expect(items()).toContainEqual(
      expect.objectContaining({ priority: "normal", state: "unread" }),
    );
  });

  test("an owner interruption stops the final request and gets the next turn", async () => {
    const { work, desk, finish, posts, open, turns } = await asked();
    fileReport(work.ledger);
    const held = Promise.withResolvers<() => void>();
    work.follow([
      "answers",
      (request) => {
        held.resolve(work.keepBusy());
        return ["write_to_owner", { message: "Too late.", covers: given(request) }];
      },
    ]);
    finish();
    await until(() => turns().length === 2);
    const goOn = await held.promise;
    expect(turns()[1]!.toolChoice).toBe("required");
    work.follow(["answers", (request) => ["write_to_owner", { already_known: given(request) }]]);
    desk.socket.send(task("mac", desk.socket.epoch, "next", "What did the bakery say?"));
    await until(() => work.state("next") !== undefined);
    goOn();
    await until(() => work.state("next") === "completed" && open().length === 0);
    expect(posts()).toEqual([]);
    const reply = work.requests.find(({ text }) => text.includes("What did the bakery say?"))!;
    expect(reply.tools).not.toContain("write_to_owner");
    expect(reply.text).toContain("Q77K23");
    expect(reply.text).toContain(
      "The owner cannot see plain text you write on this background turn.",
    );
    expect(reply.text).not.toContain("write_to_owner");
    expect(reply.text).not.toContain("This turn is only for telling them");
    expect(turns()[2]!.toolChoice).not.toBe("required");
    expect(turns()[2]!.text).toContain("This turn is only for telling them");
  });

  test.each<[string, Step[]]>([
    ["the provider fails at once", ["fails"]],
    ["the final request fails", ["answers", "fails"]],
    ["she says nothing of it twice", ["answers", "answers"]],
    ["she writes outside of the tool", [{ says: "The bakery opens at nine." }, "answers"]],
    ["the final call is refused", ["answers", ["write_to_owner", { already_known: ["other"] }]]],
  ])("reaches the inbox once if %s, and no second turn is tried", async (_why, steps) => {
    const { work, finish, leaves, posts, items, open, turns } = await asked();
    await leaves();
    const count = steps.length;
    work.follow(steps);
    finish();
    await until(() => open().length === 0);
    expect(posts()).toEqual([]);
    expect(items()).toMatchObject([
      {
        priority: "high",
        state: "unread",
        summary: OUTCOME,
      },
    ]);
    work.runtime.workerResultsChanged("mac");
    await quiet();
    expect(turns()).toHaveLength(count);
    if (count === 2) expect(turns()[1]!.toolChoice).toBe("required");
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

  test("keeps the result unread without an alert if she thinks the owner has heard it", async () => {
    const { work, finish, leaves, posts, items, open } = await asked();
    await leaves();
    work.follow([(request) => ["write_to_owner", { already_known: given(request) }]]);
    finish();
    await until(() => open().length === 0);
    expect(posts()).toEqual([]);
    expect(items()).toMatchObject([
      {
        priority: "normal",
        state: "unread",
        summary: OUTCOME,
      },
    ]);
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
    work.follow([
      writes("The bakery opens at nine. The menu waits for you."),
      "answers",
      writes("Ana has the menu."),
    ]);
    finish();
    const card = await desk.card();
    await until(() => posts().length === 1);
    expect(turns()[0]!.text).toContain("waits for the owner to answer a card");
    await until(() => items().length === 1 && open().length === 1);

    desk.approve(card);
    await until(() => open().length === 0);
    expect(posts()).toEqual([
      "The bakery opens at nine. The menu waits for you.",
      "Ana has the menu.",
    ]);
    const last = turns().at(-1)!.text;
    expect(given(last)).toContainEqual(expect.stringMatching(/^task-both:/u));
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

  test("reaches the inbox as it is after three refused messages, and no further is asked for", async () => {
    const { work, finish, leaves, posts, items, open, turns } = await asked();
    await leaves();
    const wrong: Step = ["write_to_owner", { message: "It is done.", covers: ["task-other"] }];
    work.follow([
      wrong,
      ["write_to_owner", { message: "It is done.", covers: 7 }],
      ...Array.from({ length: 9 }, () => wrong),
    ]);
    finish();
    await until(() => open().length === 0);
    await quiet();
    expect([posts(), turns().length]).toEqual([[], 3]);
    expect(items()).toMatchObject([{ priority: "high", state: "unread" }]);
    // The operator is hers no longer.
    const desk = await work.owner("mac");
    await desk.say("next", "And the market?", [], []);
  });

  test("is left to the inbox if it may repeat what stays out of memory", async () => {
    const judged: string[] = [];
    const { work, finish, leaves, posts, items, open, turns } = await asked({
      judgeJob: async (input) => {
        judged.push(input.result);
        return { told: false, stands: "done" };
      },
    });
    await leaves();
    const [worker] = work.ledger.subagents.listForSession("mac");
    recordSources(work.ledger.database, "mac", helperSource(worker!.agentId), "kept-out");
    finish();
    await until(() => open().length === 0);
    expect(judged).toEqual([]);
    expect([posts(), turns()]).toEqual([[], []]);
    expect(items()).toMatchObject([{ priority: "high", state: "unread" }]);
  });
});

/** Hold her typed answer until the background result has arrived. */
async function answering(
  { work, desk, open, posts, items }: Awaited<ReturnType<typeof asked>>,
  answer: string,
) {
  const goOn = work.keepBusy();
  work.follow([{ says: answer }]);
  desk.socket.send(task("mac", desk.socket.epoch, "next", "Any news?"));
  await until(() => work.requests.at(-1)?.text.includes("Any news?"));
  return async (message: string) => {
    using clock = stoppedClock();
    await clock.pass(1);
    work.follow([writes(message)]);
    goOn();
    await clock.until(() => work.state("next") === "completed" && open().length === 0);
    expect(posts()).toEqual([message]);
    const post = items().find(({ dedupeKey }) => dedupeKey.startsWith("post:"));
    expect(post).toMatchObject({ priority: "high", state: "unread" });
    return post!.job!.status;
  };
}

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

  test.each(["needs_decision", "failed"] as const)(
    "a typed answer about a missed call cannot settle an errand that is %s",
    async (status) => {
      const judged: string[] = [];
      const job = await missed({
        judgeJob: async ({ said }) => {
          judged.push(...said);
          return { told: true, stands: "done" };
        },
      });
      const resume = await answering(job, "They didn't call back.");
      await job.ends();
      if (status === "failed") {
        const store = job.work.ledger.phoneErrands;
        store.updateErrand("errand-glasses", { state: "failed", pendingQuestion: null });
        store.upsertInboxItem({
          ...job.item()!,
          summary: "The shop closed before I could try again.",
        });
      }
      const posted = await resume(
        status === "failed" ? "The shop closed before I could try again." : "Should I try again?",
      );
      expect(judged).toEqual([]);
      expect(posted).toBe(status);
    },
  );

  test("every commit with a waiting errand also tracks it for restart", async () => {
    const { work, leaves, ends } = await missed();
    await leaves();
    const resume = work.keepBusy();
    const journal = everyCommit(work.ledger.database);
    await ends();
    journal.stop();
    resume();
    const tracked = journal.copies.flatMap((copy) => {
      using db = Database.deserialize(copy);
      return db
        .query<{ tracked: number }, []>(`
          SELECT EXISTS(SELECT 1 FROM job_alerts j WHERE j.task_id = 'item:' || i.dedupe_key) AS tracked
          FROM phone_inbox_items i
          WHERE i.errand_id = 'errand-glasses' AND priority = 'normal' AND state = 'unread'
        `)
        .all();
    });
    expect(tracked.length).toBeGreaterThan(0);
    expect(tracked.every((row) => row.tracked === 1)).toBeTrue();
  });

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
    expect(lastBlock(turns()[0]!.text)).toContain("could be confirmed");
    // The writing turn asks the model once more, to say that the message went out.
    await until(() => turns().length === 2);
    await ends();
    await quiet();
    expect(turns()).toHaveLength(2);
  });

  test("is told by her after the call that settled it", async () => {
    const { work, leaves, posts, items, open, turns } = await asked(
      {
        judgeErrand: async ({ turns: said, prices }) => ({
          verdict: "answered",
          price: prices?.at(-1),
          evidence: said.findLastIndex(({ speaker }) => speaker === "venue"),
        }),
        outboundResearchSources: {},
        phoneCallControl: { endCall: async () => {}, sendDtmf: async () => {} },
        phoneLineControl: {
          snapshot: () => ({ connected: true, deviceId: "line", callState: null, updatedAt: null }),
          isCellularCallInProgress: () => false,
          onCallStateChange: () => () => {},
          fullLineDeviceId: () => "line",
          bindSessionDevice: () => {},
          unbindSessionDevice: () => {},
          placeCall: async () => ({
            ok: true,
            commandId: "dial",
            timestamp: new Date().toISOString(),
          }),
        } as never,
      },
      [],
    );
    const { ledger, runtime } = work;
    const dialed = await runtime.outboundErrands.executeOutboundErrand("mac", {
      mandate: { action: "information", requested: ["price"] },
      goal: "Ask what the glasses cost",
      venueName: "Corner Optics",
      phoneNumber: "+34910000222",
    });
    expect(dialed).toMatchObject({ status: "dialing" });
    const { errandId } = dialed as { errandId: string };
    await leaves();
    const line = await work.owner("line", "phone");
    const { epoch } = line.socket;
    await openCall(runtime, "line", epoch, {
      sessionChannel: "phone_call",
      callerNumber: "+34910000222",
      callDirection: "outbound",
    });
    for (const [role, text] of [
      ["assistant", "Hello, what do the glasses cost?"],
      ["user", "The glasses cost 40 euros."],
    ] as const)
      runtime.recordVoiceTurn({
        voiceSessionId: "line",
        providerSessionId: "rtc_line",
        role,
        text,
        startMs: 1_000,
      });
    work.follow([writes("Your glasses cost 40 euros.")]);
    await openAiCall(runtime, "DELETE", { sessionId: "line", connectionEpoch: epoch });
    await until(() => posts().length > 0 && open().length === 0);
    expect(posts()).toEqual(["Your glasses cost 40 euros."]);
    expect(ledger.phoneErrands.getErrand(errandId)?.state).toBe("confirmed");
    expect(lastBlock(turns()[0]!.text)).toContain("40");
    expect(items()).toMatchObject([{ priority: "high", state: "unread" }]);
    const item = ledger.phoneErrands.listInboxItems().find((saved) => saved.errandId === errandId);
    expect(item).toMatchObject({ priority: "normal", state: "read" });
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
    expect(raw()).toEqual([expect.stringContaining("No confirmed answer — Corner Optics")]);
    expect(item()).toMatchObject({ priority: "high", state: "unread" });
    expect([posts(), open()]).toEqual([[], []]);
  });

  test("alerts them as it is while a card waits", async () => {
    const { work, desk, finish, ends, posts, item, raw, open, turns } = await missed();
    finish();
    work.follow([writeToNora("Hello Nora"), waitsAgain]);
    desk.socket.send(task("mac", desk.socket.epoch, "write", "Write to Nora"));
    await desk.card();
    await ends();
    expect(raw()).toEqual([expect.stringContaining("No confirmed answer — Corner Optics")]);
    expect(item()).toMatchObject({ priority: "high", state: "unread" });
    expect(open().filter(({ task_id: id }) => id.startsWith("item:"))).toEqual([]);
    expect([posts(), turns()]).toEqual([[], []]);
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
    await work.kill(undefined, () => work.follow([writes("The optician never called back.")]));
    stuck();
    await until(() => open().length === 0);
    expect([posts(), raw()]).toEqual([["The optician never called back."], []]);
  });
});

/** The owner had a parser fixed by a coding job, and has left before that ends. */
async function codingJob(
  options: Partial<OperatorRuntimeOptions> = {},
  duringRead?: () => Promise<void>,
  chatLane = false,
  loseReply = false,
) {
  const answers: CodingAnswers[] = [];
  let state: CodingWorkerState = { status: "running", running: true };
  let lane: ReturnType<typeof codingLane> | undefined;
  let runtime: { codingJobEnded(sessionId: string): void } | undefined;
  const all = await asked(
    (ledger) => ({
      ...options,
      codingWorkers: (lane = codingLane(
        ledger,
        [],
        async () => {
          if (state.status === "completed") await duringRead?.();
          return state;
        },
        (sessionId) => runtime?.codingJobEnded(sessionId),
        (reply) => {
          answers.push(reply);
          if (loseReply) {
            state = { status: "running", running: true, runId: "run", questions: [] };
            throw new T3McpError("Reply lost", "ambiguous");
          }
        },
      )),
    }),
    [],
    chatLane,
  );
  const { work, desk, leaves, open } = all;
  runtime = work.runtime;
  work.follow([["delegate_coding", { task: "Fix the parser" }]]);
  desk.socket.send(task("mac", desk.socket.epoch, "code", "Have the parser fixed"));
  await until(() => work.state("code") === "completed");
  await leaves();
  // The answer to the request itself, which nobody saw.
  await until(() => open().length === 1);
  return {
    ...all,
    item: () => all.items().find(({ dedupeKey }) => dedupeKey.startsWith("coding:")),
    answers,
    async asks() {
      state = {
        status: "waiting",
        running: true,
        runId: "run",
        questions: [
          {
            requestId: "req",
            questions: [
              {
                id: "format",
                question: "Which format?",
                options: [{ label: "CSV" }, { label: "JSON" }],
              },
            ],
          },
        ],
      };
      await lane!.start();
    },
    async ends() {
      state = {
        status: "completed",
        running: false,
        latest: "Two tests were wrong.",
        runId: "run:thread:ordinal:1",
      };
      await lane!.start();
    },
    /** A watch of that thread saw a run end, and the owner knows it unless it is unread. */
    watchSaw: (runId = "run:thread:ordinal:1", kind = "completed", unread = 0) =>
      work.ledger.database.run(
        `INSERT INTO watch_events (event_id, source, received_at, alert, coalesced, unread, event_json)
         VALUES (?, 't3', 0, 1, 0, ?, ?)`,
        [
          crypto.randomUUID(),
          unread,
          JSON.stringify({ kind, thread: { threadId: "thread", runId } }),
        ],
      ),
  };
}

test("Reset while reading a coding result keeps it out of the new thread", async () => {
  const reading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const { work, ends, open, turns, posts, item } = await codingJob({}, async () => {
    reading.resolve();
    await resume.promise;
  });
  const mac = await work.owner("mac");
  work.follow([writes("The parser was fixed before Reset.")]);
  const done = ends();
  await reading.promise;
  mac.socket.send(resetCommand("mac", mac.socket.epoch));
  await until(() => work.ledger.operatorGeneration("mac")?.threadGeneration === 2);
  const resetAt = Date.now();
  await until(() => Date.now() > resetAt);
  resume.resolve();
  await done;
  await until(() => open().length === 0);
  expect([turns(), posts(), item()]).toEqual([[], [], undefined]);
});

test("a coding job started in the chat is still current in that lane", async () => {
  const { work, ends, posts, open } = await codingJob({}, undefined, true);
  expect(work.ledger.laneOf("code")).toBe("chat");
  work.follow([writes("The parser is fixed.")]);
  await ends();
  await until(() => open().length === 0);
  expect(posts()).toEqual(["The parser is fixed."]);
});

test.each([false, true])(
  "she can answer a coding question herself once and the job stays open (lost reply: %s)",
  async (loseReply) => {
    const { work, posts, answers, asks, item, ends, turns } = await codingJob(
      {},
      undefined,
      false,
      loseReply,
    );
    work.follow([
      (request) => [
        "write_to_owner",
        { answerCodingQuestion: { id: given(request)[0], answers: { format: "CSV" } } },
      ],
    ]);
    await asks();
    expect(item()).toBeDefined();
    await until(() => item()?.state === "read" || item()?.priority === "high");
    expect(item()?.state).toBe("read");
    await asks();
    expect(answers).toEqual([{ format: "CSV" }]);
    expect(posts()).toEqual([]);
    await until(() => turns().at(-1)?.got === "Done");
    work.follow([writes("Finished.")]);
    await ends();
    await until(() => posts().length === 1 || item()?.priority === "high");
    expect(posts()).toEqual(["Finished."]);
  },
);

test("a waiting question reaches the conversation once with choices and an alert, then the end follows", async () => {
  const { work, posts, turns, item, asks, ends, items } = await codingJob();
  work.follow([writes("Which format, CSV or JSON?")]);
  await asks();
  expect(item()?.job?.status).toBe("needs_decision");
  await until(() => posts().length === 1 || item()?.priority === "high");

  await asks();
  expect(posts()).toHaveLength(1);
  expect(lastBlock(turns()[0]!.text)).toContain("Which format?");
  expect(lastBlock(turns()[0]!.text)).toContain("CSV");
  await until(() =>
    items().some((i) => i.priority === "high" && i.summary.includes("Which format")),
  );
  await until(() => turns().at(-1)?.got === "Done");
  work.follow([writes("Done.")]);
  await ends();
  await until(() => posts().length === 2);
  expect(posts()).toEqual(["Which format, CSV or JSON?", "Done."]);
});

test("a coding job that ends is told by her, once", async () => {
  const { work, posts, open, turns, item, ends, watchSaw } = await codingJob();
  // None of these tells the owner of this end.
  watchSaw("run:thread:ordinal:0");
  watchSaw("run:thread:ordinal:1", "waiting_question");
  watchSaw("run:thread:ordinal:1", "completed", 1);
  work.follow([writes("The parser is fixed.")]);
  await ends();
  await until(() => posts().length === 1 && open().length === 0);
  expect(posts()).toEqual(["The parser is fixed."]);
  expect(lastBlock(turns()[0]!.text)).toContain("Two tests were wrong.");
  expect(item()).toMatchObject({ title: "Have the parser fixed", state: "read" });
  const post = work.ledger
    .replay("mac", 0)
    .events.find(({ eventId }) => eventId.startsWith("own-post:"))!;
  expect(recordedSources(work.ledger.database, "mac", post.eventId)).toContainEqual(
    expect.objectContaining({ kind: "coding" }),
  );
});

test.each(["before", "while she writes"])(
  "a coding job is not posted if a watch told its end %s",
  async (when) => {
    const { work, posts, open, turns, item, ends, watchSaw } = await codingJob();
    if (when === "before") watchSaw();
    const goOn = work.keepBusy();
    work.follow([writes("The parser is fixed.")]);
    await ends();
    if (when !== "before") {
      await until(() => turns().length === 1);
      watchSaw();
    }
    goOn();
    await until(() => open().length === 0);
    expect(posts()).toEqual([]);
    // The watch told them only that it ended, so the rest is theirs to read.
    expect(item()).toMatchObject({
      state: "unread",
      priority: "normal",
      summary: expect.stringContaining("Two tests were wrong."),
    });
  },
);

/** She has begun and the model has not answered yet. */
async function writing(options: Partial<OperatorRuntimeOptions> = {}, chatLane = false) {
  const all = await asked(options, [NOTE], chatLane);
  const pocket = await all.work.owner("pocket", "phone");
  const goOn = all.work.keepBusy();
  all.work.follow([writes("The bakery opens at nine.")]);
  all.finish();
  await until(() => all.turns().length === 1);
  return { ...all, pocket, goOn };
}

type Line = NonNullable<OperatorRuntimeOptions["openAiRealtime"]>;
/** A line on which she can say something by herself, in a pause that the test decides on. */
class Speaking extends FakePhoneRealtime {
  readonly nudges: Parameters<NonNullable<Line["enqueueIdleNudge"]>>[0][] = [];
  readonly followed: Parameters<NonNullable<Line["followResult"]>>[1][] = [];
  isStandby = false;
  /** Like the gateway, it takes only what already has words. */
  enqueueIdleNudge(input: Speaking["nudges"][number]) {
    if (!(typeof input.content === "function" ? input.content() : input.content)) return false;
    this.nudges.push(input);
    return true;
  }
  followResult(_call: unknown, result: Speaking["followed"][number]) {
    this.followed.push(result);
  }
  callStateSnapshot() {
    return { standby: this.isStandby } as ReturnType<NonNullable<Line["callStateSnapshot"]>>;
  }
  /** What she says in this pause. */
  pause() {
    const nudge = this.nudges.at(-1)!;
    const words = typeof nudge.content === "function" ? nudge.content() : nudge.content;
    if (words) nudge.onSent?.();
    return words;
  }
}

/** Said on the call on the phone, one after the other. */
const saysOnPhone =
  ({ runtime }: Awaited<ReturnType<typeof asked>>["work"], startMs = 0) =>
  (text: string, role: "assistant" | "user" = "assistant") =>
    runtime.recordVoiceTurn({
      voiceSessionId: "pocket",
      providerSessionId: "rtc_pocket",
      role,
      text,
      startMs: (startMs += 1_000),
      sources: [],
    });

/** A worker of the Mac finishes while the owner is on a call on the phone. */
async function calling(patience = 60_000) {
  const line = new Speaking();
  const at = await asked({ openAiRealtime: line, ownPostPatienceMs: patience });
  const { work } = at;
  const pocket = await work.owner("pocket", "phone");
  const { epoch } = pocket.socket;
  await openCall(work.runtime, "pocket", epoch);
  await at.leaves();
  return {
    ...at,
    line,
    says: saysOnPhone(work),
    ends: () => at.finish(),
    isGiven: () => until(() => line.nudges.length > 0),
    hangUp: () =>
      openAiCall(work.runtime, "DELETE", { sessionId: "pocket", connectionEpoch: epoch }),
  };
}

/** A coding job of the Mac ends while the owner is on a call on the phone. */
async function codingEnds() {
  const line = new Speaking();
  const at = await codingJob({ openAiRealtime: line });
  const pocket = await at.work.owner("pocket", "phone");
  await openCall(at.work.runtime, "pocket", pocket.socket.epoch);
  // What the call started with is from the Mac as well.
  at.work.ledger.database.run("DELETE FROM call_told");
  await at.ends();
  await until(() => line.nudges.length > 0);
  return { ...at, line };
}

/** What a call on the phone was told of the Mac's conversation, as it is kept to be taken back. */
const toldOfMac = ({ ledger }: Awaited<ReturnType<typeof asked>>["work"]) =>
  ledger.database
    .query("SELECT 1 FROM call_told WHERE session_id = 'pocket' AND source_session_id = 'mac'")
    .all().length;

describe("during a call on another device", () => {
  test.each(["filed", "unfiled"])(
    "checks the %s worker's sources again at the pause",
    async (kind) => {
      const { work, line, ends, isGiven } = await calling();
      if (kind === "filed") fileReport(work.ledger);
      ends();
      await isGiven();
      const [worker] = work.ledger.subagents.listForSession("mac");
      recordSources(work.ledger.database, "mac", helperSource(worker!.agentId), "kept-out");
      work.ledger.conversation.withhold("mac");
      expect(line.pause()).toBe("");
    },
  );

  test("checks the coding thread's sources again at the pause", async () => {
    const line = new Speaking();
    const { work, ends } = await codingJob({ openAiRealtime: line });
    const pocket = await work.owner("pocket", "phone");
    await openCall(work.runtime, "pocket", pocket.socket.epoch);
    await ends();
    await until(() => line.nudges.length > 0);
    recordSources(work.ledger.database, "mac", "task-code", "kept-out");
    work.ledger.conversation.withhold("mac");
    expect(line.pause()).toBe("");
  });

  test("she tells them there, and nothing more comes once they have heard it", async () => {
    const { line, says, ends, isGiven, hangUp, posts, items, open, turns } = await calling();
    ends();
    await isGiven();
    expect(line.nudges).toMatchObject([
      { voiceSessionId: "pocket", providerSessionId: "rtc_pocket" },
    ]);
    // Nobody follows it until she has it to say.
    expect(line.followed).toEqual([]);
    expect(line.pause()).toMatch(/^When does the bakery open\?: .*messenger/su);
    expect(line.followed).toHaveLength(1);
    expect(line.followed[0]!.isPending!()).toBeTrue();
    // That she was given it does not say that they heard it.
    expect(open()).toHaveLength(1);
    says(TELLS);
    line.followed[0]!.onTold!();
    // She does not tell it again, and nothing is settled before the call is over.
    expect(line.followed[0]!.isPending!()).toBeFalse();
    await quiet();
    expect(open()).toHaveLength(1);
    await hangUp();
    await until(() => open().length === 0);
    await quiet();
    expect([posts(), items(), turns(), line.nudges.length]).toEqual([[], [], [], 1]);
  });

  test.each([
    ["hung up right after it", undefined],
    ["said goodbye after it", "I have to go. Bye"],
  ])("it is not let go if the call only took it for told, and they %s", async (_, goodbye) => {
    const { line, says, ends, isGiven, hangUp, items, open, turns } = await calling();
    ends();
    await isGiven();
    line.pause();
    says("The bakery, right. One sec.");
    line.followed[0]!.onTold!();
    if (goodbye) says(goodbye, "user");
    await hangUp();
    await until(() => open().length === 0);
    // The call can have been right, so it waits for them there and alerts nobody.
    expect(items()).toMatchObject([{ state: "unread", priority: "normal" }]);
    expect(turns()).toEqual([]);
  });

  test("she writes after it if they did not hear it, and knows that she had it to say", async () => {
    const { work, line, ends, isGiven, hangUp, posts, items, turns } = await calling();
    ends();
    await isGiven();
    line.pause();
    work.follow([writes("The bakery opens at nine.")]);
    await hangUp();
    await until(() => posts().length > 0);
    expect(posts()).toEqual(["The bakery opens at nine."]);
    expect(lastBlock(turns()[0]!.text)).toContain("Whether they heard it there is not known");
    expect(items()).toHaveLength(1);
  });

  test("it alerts them as it is if she cannot know it silently and there is no pause", async () => {
    const { line, ends, isGiven, items, open } = await calling(100);
    ends();
    await isGiven();
    await until(() => open().length === 0);
    expect(items()).toMatchObject([{ priority: "high", state: "unread" }]);
    expect(line.pause()).toBe("");
    expect(line.followed).toEqual([]);
  });

  test.each<[string, (at: Awaited<ReturnType<typeof calling>>) => void]>([
    ["she is in standby", ({ line }) => void (line.isStandby = true)],
    [
      "the request drew on something private",
      ({ work }) => recordSources(work.ledger.database, "mac", "task-ask-0", "kept-out"),
    ],
  ])("it is not said there if %s", async (_why, happens) => {
    const at = await calling(100);
    happens(at);
    at.ends();
    await until(() => at.open().length === 0);
    expect(at.line.nudges).toEqual([]);
    expect(at.items()).toMatchObject([{ priority: "high", state: "unread" }]);
  });

  test("it is not said if something private came in while it waited for a pause", async () => {
    const { work, line, ends, isGiven } = await calling();
    ends();
    await isGiven();
    recordSources(work.ledger.database, "mac", "task-ask-0", "kept-out");
    expect(line.pause()).toBe("");
  });

  test("what a worker's result drew on is known there by its kind alone", async () => {
    const { work, line, ends, isGiven } = await calling();
    const [worker] = work.ledger.subagents.listForSession("mac");
    recordSources(work.ledger.database, "mac", helperSource(worker!.agentId), [
      { kind: "connector", ref: "messenger" },
    ]);
    ends();
    await isGiven();
    line.pause();
    for (const { sources } of [line.nudges[0]!, line.followed[0]!]) {
      expect(sources).toContainEqual({ kind: "connector" });
      expect(JSON.stringify(sources)).not.toContain("ref");
    }
    expect(toldOfMac(work)).toBeGreaterThan(0);
  });

  test("how a coding job ended is taken back from the call with the conversation it is of", async () => {
    const { work, line } = await codingEnds();
    line.pause();
    expect(toldOfMac(work)).toBeGreaterThan(0);
    const limits = () =>
      work.ledger.database
        .query("SELECT 1 FROM hindsight_call_limits WHERE session_id = 'pocket'")
        .all().length;
    expect(limits()).toBe(0);
    work.ledger.conversation.withhold("mac");
    expect(limits()).toBeGreaterThan(0);
  });

  test("a later outcome that the call refuses leaves the one that waits there as it was", async () => {
    const { work, line, item } = await codingEnds();
    const { enqueueIdleNudge } = line;
    let refused = 0;
    line.enqueueIdleNudge = () => {
      refused++;
      return false;
    };
    work.ledger.phoneErrands.upsertInboxItem({ ...item()!, openItems: ["One test is slow."] });
    // What waits is looked at again as another call starts.
    const watch = await work.owner("watch", "phone");
    await openCall(work.runtime, "watch", watch.socket.epoch);
    await until(() => refused > 0);
    line.enqueueIdleNudge = enqueueIdleNudge;
    expect(line.pause()).toContain("Two tests were wrong.");
  });

  test("one of two calls is told, and the other if the first ends before she says it", async () => {
    const { work, line, ends, isGiven, hangUp, open } = await calling();
    ends();
    await isGiven();
    const watch = await work.owner("watch", "phone");
    await openCall(work.runtime, "watch", watch.socket.epoch);
    await quiet();
    expect(line.nudges.map(({ voiceSessionId: id }) => id)).toEqual(["pocket"]);
    await hangUp();
    await until(() => line.nudges.length > 1);
    expect(line.nudges.map(({ voiceSessionId: id }) => id)).toEqual(["pocket", "watch"]);
    expect(line.pause()).toContain("When does the bakery open?");
    expect(open()).toHaveLength(1);
  });

  test("a coding job that ends alerts them at once if she is in standby there", async () => {
    const line = new Speaking();
    const { work, ends, item, open } = await codingJob({ openAiRealtime: line });
    const pocket = await work.owner("pocket", "phone");
    await openCall(work.runtime, "pocket", pocket.socket.epoch);
    line.isStandby = true;
    await ends();
    // Her patience is two minutes here, so nothing waited for a pause.
    await until(() => open().every(({ task_id: id }) => !id.startsWith("item:")));
    expect(item()).toMatchObject({ priority: "high", state: "unread" });
    expect(line.nudges).toEqual([]);
  });

  test.each([true, false])(
    "a coding job that ends is said on the call with writing enabled: %s",
    async (enabled) => {
      const line = new Speaking();
      const { work, ends, item, open, turns, posts } = await codingJob({ openAiRealtime: line });
      if (!enabled) await turnOff(work);
      const pocket = await work.owner("pocket", "phone");
      const connectionEpoch = pocket.socket.epoch;
      await openCall(work.runtime, "pocket", connectionEpoch);
      await ends();
      await until(() => line.nudges.length > 0 || item()?.priority === "high");
      expect(line.nudges).toHaveLength(1);
      expect(line.pause()).toMatch(/^Have the parser fixed: .*Two tests were wrong\./su);
      expect(item()).toMatchObject({ state: "unread", priority: "normal" });
      saysOnPhone(work)(TELLS);
      line.followed[0]!.onTold!();
      expect(item()).toMatchObject({ state: "unread", priority: "normal" });
      await openAiCall(work.runtime, "DELETE", { sessionId: "pocket", connectionEpoch });
      await until(() => item()?.state === "read" || item()?.priority === "high");
      expect(item()).toMatchObject({ state: "read" });
      expect(open().filter(({ task_id: id }) => id.startsWith("item:"))).toEqual([]);
      expect([turns(), posts()]).toEqual([[], []]);
    },
  );

  test("if the owner hangs up before hearing it and writing is off, the coding result alerts them", async () => {
    const line = new Speaking();
    const { work, ends, item, turns, posts } = await codingJob({ openAiRealtime: line });
    await turnOff(work);
    const pocket = await work.owner("pocket", "phone");
    const connectionEpoch = pocket.socket.epoch;
    await openCall(work.runtime, "pocket", connectionEpoch);
    await ends();
    await until(() => line.nudges.length > 0 || item()?.priority === "high");
    expect(line.nudges).toHaveLength(1);
    await openAiCall(work.runtime, "DELETE", { sessionId: "pocket", connectionEpoch });
    await until(() => item()?.priority === "high" || turns().length > 0);
    expect(item()).toMatchObject({ state: "unread", priority: "high" });
    expect([turns(), posts()]).toEqual([[], []]);
  });

  test("what ended just before the call is said once the line is up", async () => {
    const line = new Speaking();
    const { work, leaves, finish, open } = await asked({ openAiRealtime: line });
    const pocket = await work.owner("pocket", "phone");
    const connected = Promise.withResolvers<void>();
    const createCall = line.createCall.bind(line);
    let isStarting = false;
    line.createCall = async (input) => {
      isStarting = true;
      await connected.promise;
      return createCall(input);
    };
    await leaves();
    const started = openCall(work.runtime, "pocket", pocket.socket.epoch);
    await until(() => isStarting);
    finish();
    await until(() => ended(work) === 1);
    await quiet();
    expect([line.nudges, open().length]).toEqual([[], 1]);
    connected.resolve();
    await started;
    await until(() => line.nudges.length > 0);
    expect(line.pause()).toContain("When does the bakery open?");
  });

  test.each([
    ["she writes what ended meanwhile", "pocket", true],
    ["she writes what ended meanwhile", "mac", true],
    ["what ended meanwhile alerts the owner", "mac", false],
  ])(
    "if the line does not come up, %s (call on %s, writing on: %s)",
    async (_, device, mayWrite) => {
      const line = new Speaking();
      const at = await asked({ openAiRealtime: line });
      const { work, desk, finish, posts, items, open } = at;
      if (!mayWrite) await turnOff(work);
      const pocket = await work.owner("pocket", "phone");
      const starts = Promise.withResolvers<void>();
      const fails = Promise.withResolvers<never>();
      line.createCall = () => {
        starts.resolve();
        return fails.promise;
      };
      const { epoch } = (device === "mac" ? desk : pocket).socket;
      const failed = expect(openCall(work.runtime, device, epoch)).rejects.toThrow();
      await starts.promise;
      finish();
      await until(() => ended(work) === 1);
      await quiet();
      expect([posts(), items(), open().length]).toEqual([[], [], 1]);

      work.follow([writes("The bakery opens at nine.")]);
      fails.reject(new Error("No line"));
      await failed;
      await until(() => open().length === 0);
      expect(posts()).toEqual(mayWrite ? ["The bakery opens at nine."] : []);
      expect(items()).toHaveLength(1);
    },
  );

  test("an outside caller is told nothing", async () => {
    const line = new Speaking();
    const { work, leaves, finish, open } = await asked({
      openAiRealtime: line,
      ownPostPatienceMs: 100,
    });
    const pocket = await work.owner("pocket", "phone");
    await work.phoneCall("pocket", pocket.socket.epoch);
    await leaves();
    finish();
    await until(() => open().length === 0 || work.requests.length > 1);
    expect(line.nudges).toEqual([]);
  });
});

describe("the owner comes first while she writes", () => {
  test("a typed answer that tells a part leaves the rest to her and to the phone", async () => {
    const { work, desk, finish, turns, posts, items, open } = await asked({
      judgeJob: async ({ said }) => ({
        told: false,
        stands: "done",
        // Her answer says "Done" once more, and nothing of the bakery.
        ...(said.length > 0 && { open: [0] }),
      }),
    });
    fileReport(work.ledger);
    const goOn = work.keepBusy();
    work.follow([writes("Too late.")]);
    finish();
    await until(() => turns().length === 1);
    expect(lastBlock(turns()[0]!.text)).toContain("your own answer");
    desk.socket.send(task("mac", desk.socket.epoch, "next", "Is it done?"));
    await until(() => work.state("next") !== undefined);
    work.follow([{ says: "Yes, done." }, { says: "I leave that out." }]);
    goOn();
    await until(() => work.state("next") === "completed" && open().length === 0);
    const block = lastBlock(turns()[1]!.text);
    expect(block).toMatch(/that they know this: \[\\+"The bakery opens at nine\.\\+"\]/u);
    expect(block).not.toContain("your own answer");
    expect(posts()).toEqual([]);
    expect(items().find(({ dedupeKey }) => dedupeKey === "job:task-ask-0:workers")).toMatchObject({
      priority: "high",
      summary: "The bakery opens at nine.",
    });
  });

  test.each(["told", "unsure", "error"] as const)(
    "a typed answer while the worker's result waits, judged %s",
    async (verdict) => {
      const judged: { result: string; said: readonly string[] }[] = [];
      const { work, desk, finish, turns, posts, items, open } = await asked({
        judgeJob: async (input) => {
          if (!input.said.length) return { told: false, stands: "done" };
          judged.push(input);
          if (verdict === "error") throw new Error("No decision");
          return { told: verdict === "told", stands: "done" };
        },
      });
      fileReport(work.ledger);
      const goOn = work.keepBusy();
      work.follow([writes("Too late.")]);
      finish();
      await until(() => turns().length === 1);
      expect(judged).toEqual([]);
      desk.socket.send(task("mac", desk.socket.epoch, "next", "What did the bakery say?"));
      await until(() => work.state("next") !== undefined);
      work.follow([{ says: "It opens at nine." }, writes("The bakery opens at nine.")]);
      goOn();
      await until(() => work.state("next") === "completed" && open().length === 0);
      expect(judged).toMatchObject([
        {
          parts: ["The bakery opens at nine.", "Done"],
          said: ["It opens at nine."],
          asked: [],
        },
      ]);
      if (verdict === "told") {
        expect(turns()).toHaveLength(1);
        expect(posts()).toEqual([]);
        expect(
          items().find(({ dedupeKey }) => dedupeKey === "job:task-ask-0:workers"),
        ).toMatchObject({
          priority: "normal",
          state: "unread",
          summary: expect.stringContaining("The bakery opens at nine."),
        });
      } else {
        expect(lastBlock(turns()[1]!.text)).toContain("It opens at nine.");
        expect(posts()).toEqual(["The bakery opens at nine."]);
      }
    },
  );

  test.each(["pending question", "failed worker"] as const)(
    "a typed answer about a late result cannot settle a job with a %s",
    async (kind) => {
      const judged: string[] = [];
      const question = "Shall I reserve a loaf?";
      const decision = kind === "pending question";
      const results: string[] = [];
      const job = await asked(
        {
          judgeJob: async ({ said, result }) => {
            judged.push(...said);
            if (said.length) return { told: true, stands: "done" };
            results.push(result);
            return { told: false, stands: decision ? "needs_decision" : "done" };
          },
        },
        [],
      );
      await job.desk.say(
        "ask",
        "Check the bakery",
        [],
        [looksUp(decision ? NOTE : "Break off"), { says: decision ? question : "Checking." }],
      );
      if (decision) fileReport(job.work.ledger);
      const resume = await answering(job, decision ? "It opens at nine." : "No luck.");
      job.finish();
      await until(() => ended(job.work) === 1);
      const posted = await resume(
        decision ? question : "The lookup failed because the worker broke off.",
      );
      expect(judged).toEqual([]);
      if (decision) expect(results).toContain("The bakery opens at nine.\n\n" + question);
      expect(posted).toBe(decision ? "needs_decision" : "finished");
    },
  );

  test.each([
    "related",
    "unrelated",
    "before the worker exits",
    "withheld",
    "hidden",
    "excluded",
    "reset",
    "phone line",
    "separate job",
  ] as const)("a Mac result and an answer on the phone: %s", async (kind) => {
    const judged: (readonly string[])[] = [];
    const news = "The bakery opens at nine.";
    const told = kind === "related" || kind === "before the worker exits";
    const answer = kind === "unrelated" ? "The market is closed." : news;
    const { work, finish, posts, items, open, turns } = await asked({
      judgeJob: async ({ said }) => {
        if (said.length) judged.push(said);
        return { told: said.length > 0 && kind !== "unrelated", stands: "done" };
      },
    });
    const pocket = await work.owner("pocket", "phone");
    const goOn = work.keepBusy();
    const before = work.requests.length;
    work.follow([{ says: answer }, writes(news)]);
    pocket.socket.send({
      ...task(
        "pocket",
        pocket.socket.epoch,
        "next",
        kind === "unrelated" ? "And the market?" : "When does the bakery open?",
      ),
      source: "android",
      ...(kind === "excluded" && { ingestionPolicy: "exclude" }),
    });
    await until(() => work.requests.length > before);
    using clock = stoppedClock();
    fileReport(work.ledger);
    await clock.pass(1);
    const during = kind === "related" || kind === "unrelated";
    if (during) finish();
    goOn();
    await clock.until(() => work.state("next") === "completed");
    expect(work.ledger.replay("pocket", 0).events).toContainEqual(
      expect.objectContaining({
        type: "AssistantTurnFinal",
        payload: expect.objectContaining({ text: answer }),
      }),
    );
    if (kind === "withheld") work.ledger.conversation.withhold("pocket");
    if (kind === "hidden") recordSources(work.ledger.database, "pocket", "task-next", "kept-out");
    if (kind === "phone line") work.ledger.conversation.leave("pocket");
    if (kind === "separate job") work.ledger.conversation.leave("mac");
    if (kind === "reset") {
      const generation = work.ledger.operatorGeneration("pocket")!.threadGeneration;
      pocket.socket.send({ ...resetCommand("pocket", pocket.socket.epoch), source: "android" });
      await clock.until(
        () => work.ledger.operatorGeneration("pocket")!.threadGeneration > generation,
      );
    }
    if (!during) finish();
    await clock.until(() => open().length === 0);
    expect(posts()).toEqual(told ? [] : [news]);
    expect(judged).toEqual(told || kind === "unrelated" ? [[answer]] : []);
    if (told) {
      expect(turns()).toHaveLength(0);
      expect(items().find(({ dedupeKey }) => dedupeKey === "job:task-ask-0:workers")).toMatchObject(
        { priority: "normal", state: "unread" },
      );
    }
  });

  test("an earlier typed answer cannot settle a result that has not arrived yet", async () => {
    const judged: string[] = [];
    const { work, desk, finish, posts, open } = await asked({
      judgeJob: async ({ said }) => {
        judged.push(...said);
        return { told: said.length > 0, stands: "done" };
      },
    });
    await desk.say("early", "Any news?", [], [{ says: "No news yet." }]);
    fileReport(work.ledger);
    work.follow([writes("The bakery opens at nine.")]);
    finish();
    await until(() => open().length === 0);
    expect(judged).toEqual([]);
    expect(posts()).toEqual(["The bakery opens at nine."]);
  });

  test("after the owner interrupts, the new writing request still gives the full report", async () => {
    const { work, desk, finish, turns, posts, open } = await asked();
    fileReport(work.ledger);
    const goOn = work.keepBusy();
    work.follow([writes("Too late.")]);
    finish();
    await until(() => turns().length === 1);
    expect(lastBlock(turns()[0]!.text)).not.toContain("answersSince");
    desk.socket.send(task("mac", desk.socket.epoch, "next", "What is 18 times 7?"));
    await until(() => work.state("next") !== undefined);
    work.follow([{ says: "126" }, writes("The bakery opens at nine.")]);
    goOn();
    await until(() => work.state("next") === "completed" && open().length === 0);
    expect(posts()).toEqual(["The bakery opens at nine."]);
    const request = turns()[1]!.text;
    expect(request.slice(0, request.indexOf("BEGIN ENDED WORK"))).toContain(
      "This comes from Overseer's background work. The owner did not write it and cannot see it. Only you received it.",
    );
    const resumed = lastBlock(request);
    expect(resumed).toContain(String.raw`\"answersSince\":[\"126\"]`);
    expect(resumed).toContain("They have seen your answers");
    expect(resumed).not.toContain("before you could tell them");
    expect(resumed).toContain("The bakery opens at nine.");
    expect(resumed).toContain("Menu Q77K23");
    expect(resumed).toContain("The owner cannot see these background blocks.");
  });

  test("when she resumes she knows that the chat was given the report meanwhile", async () => {
    const { work, desk, finish, turns, posts, open } = await asked({}, [NOTE], true);
    using clock = stoppedClock();
    await clock.pass(1);
    fileReport(work.ledger);
    const goOn = work.keepBusy();
    work.follow([writes("The bakery opens at nine.")]);
    finish();
    await clock.until(() => turns().length === 1);
    const known = "You may already have told the owner there";
    expect(lastBlock(turns()[0]!.text)).not.toContain(known);
    work.follow([
      { says: "The bakery opens at nine." },
      (request) => ["write_to_owner", { already_known: given(request) }],
    ]);
    desk.socket.send(task("mac", desk.socket.epoch, "next", "What did the bakery say?"));
    await clock.until(() =>
      work.requests.some(({ text }) => text.includes("What did the bakery say?")),
    );
    const chat = work.requests.find(({ text }) => text.includes("What did the bakery say?"))!;
    expect(chat.text).toContain("Q77K23");
    goOn();
    await clock.until(() => work.state("next") === "completed" && open().length === 0);
    expect(posts()).toEqual([]);
    const resumed = lastBlock(turns()[1]!.text);
    expect(resumed).toContain(known);
    expect(resumed).toContain(String.raw`\"answersSince\":[\"The bakery opens at nine.\"]`);
  });

  test("a private chat answer stays out of the resumed writing turn", async () => {
    const judged: string[] = [];
    const { work, desk, goOn, open, turns } = await writing(
      {
        judgeJob: async ({ said }) => {
          judged.push(...said);
          return { told: false, stands: "done" };
        },
      },
      true,
    );
    work.follow([{ says: "Marzipan submarine." }, writes("The bakery opens at nine.")]);
    desk.socket.send({
      ...task("mac", desk.socket.epoch, "next", "What did I ask you to remember?"),
      ingestionPolicy: "exclude",
    });
    await until(() => work.state("next") !== undefined);
    goOn();
    await until(() => work.state("next") === "completed" && open().length === 0);
    expect(work.ledger.replay("mac", 0).events).toContainEqual(
      expect.objectContaining({
        type: "AssistantTurnFinal",
        payload: expect.objectContaining({ text: "Marzipan submarine." }),
      }),
    );
    const resumed = lastBlock(turns()[1]!.text);
    expect(resumed).toContain("The owner cannot see these background blocks.");
    expect(resumed).not.toContain("answersSince");
    expect(resumed).not.toContain("They have seen your answers");
    expect(resumed).not.toContain("Marzipan submarine.");
    expect(judged).toEqual([]);
  });

  test("a typed request reaches its own lane while the writing thread is still waiting for a reply", async () => {
    const { work, desk, goOn, posts, open, turns } = await writing({}, true);
    work.follow(["answers", writes("The bakery opens at nine.")]);
    desk.socket.send(task("mac", desk.socket.epoch, "next", "And the market?"));
    // The first reply is still held. The chat must reach its model without that reply.
    await until(() => work.requests.some(({ text }) => text.includes("And the market?")));
    expect(work.ledger.laneOf("next")).toBe("chat");
    expect(posts()).toEqual([]);
    goOn();
    await until(() => work.state("next") === "completed" && open().length === 0);
    expect(posts()).toEqual(["The bakery opens at nine."]);
    const events = work.ledger.replay("mac", 0).events;
    const done = events.find(
      (event) => event.type === "TaskCompleted" && event.taskId === "task-next",
    )!;
    expect(events.find((event) => event.eventId.startsWith("own-post:"))!.sequence).toBeGreaterThan(
      done.sequence,
    );
    const latest = turns().at(-1)!.text;
    expect(lastBlock(latest)).toContain("] Look it up. Finished");
    const written = work.ledger.database
      .query(`
        SELECT DISTINCT thread_generation FROM brain_transcript_entries
        WHERE voice_session_id = 'mac' AND instr(payload, 'BEGIN ENDED WORK') > 0
      `)
      .all();
    expect(written).toEqual([
      { thread_generation: work.ledger.operatorGeneration("mac", "work")!.threadGeneration },
    ]);
  });

  test("she does not begin while the chat still answers", async () => {
    const { work, desk, finish, posts, turns } = await asked({}, [NOTE], true);
    const goOn = work.keepBusy();
    desk.socket.send(task("mac", desk.socket.epoch, "next", "And the market?"));
    await until(() => work.requests.some(({ text }) => text.includes("And the market?")));
    finish();
    await until(() => ended(work) === 1);
    await quiet();
    expect(work.state("next")).toBe("active");
    expect(turns()).toEqual([]);
    work.follow(["answers", writes("The bakery opens at nine.")]);
    goOn();
    await until(() => posts().length === 1);
    expect(work.state("next")).toBe("completed");
  });

  test.each([true, false])(
    "what the chat answers while a result waits is read once it is whole, and told is %p",
    async (told) => {
      const judged: (readonly string[])[] = [];
      const { work, desk, finish, posts, items, open, turns } = await asked(
        {
          judgeJob: async ({ said }) => {
            if (!said.length) return { told: false, stands: "done" };
            judged.push(said);
            return { told, stands: "done" };
          },
        },
        [NOTE],
        true,
      );
      fileReport(work.ledger);
      const goOn = work.keepBusy();
      work.follow([{ says: "It opens at nine." }, writes("The bakery opens at nine.")]);
      desk.socket.send(task("mac", desk.socket.epoch, "next", "What did the bakery say?"));
      await until(() =>
        work.requests.some(({ text }) => text.includes("What did the bakery say?")),
      );
      expect(work.ledger.laneOf("next")).toBe("chat");
      finish();
      await until(() => ended(work) === 1);
      await quiet();
      expect(judged).toEqual([]);
      goOn();
      await until(() => open().length === 0);
      expect(judged).toEqual([["It opens at nine."]]);
      expect(posts()).toEqual(told ? [] : ["The bakery opens at nine."]);
      expect(turns().length > 0).toBe(!told);
      const left = items().filter(({ dedupeKey }) => dedupeKey === "job:task-ask-0:workers");
      expect(left.map(({ priority }) => priority)).toEqual(told ? ["normal"] : []);
    },
  );

  test("a card in the chat holds up neither her nor, once it is answered, the chat", async () => {
    const { work, desk, finish, posts } = await asked({}, [NOTE], true);
    // The worker of the note is still held. The next one is not.
    work.holdWorkers()();
    work.follow([writeToNora("See you at eight")]);
    desk.socket.send(task("mac", desk.socket.epoch, "nora", "Tell Nora about eight"));
    const card = await desk.card();
    expect(work.ledger.laneOf("nora")).toBe("chat");
    let hasBegun = false;
    const stopListening = addDiagnosticSink({
      record: (type) => (hasBegun ||= type === "own_post.started"),
      protect: () => {},
    });
    const goOn = work.holdRequests();
    finish();
    await until(() => hasBegun);
    stopListening();
    // Only her turn is still held. What comes after it is not.
    work.holdRequests()();
    desk.approve(card);
    await until(() => work.state("nora") === "completed" && work.notes.length > 0);
    expect([work.notes.at(-1), posts()]).toEqual(["send_message See you at eight", []]);
    work.follow([writes("The bakery opens at nine.")]);
    goOn();
    await until(() => posts().length === 1);
  });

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
    // The turn that was ended, the one that wrote, and its end.
    await until(() => turns().length === 3);
  });

  test("so does somebody who calls, whose request is not refused", async () => {
    const { work, finish, leaves, posts, items, open, turns } = await asked();
    const line = await work.owner("line", "phone");
    await work.phoneCall("line", line.socket.epoch);
    await leaves();
    const goOn = work.keepBusy();
    work.follow([
      writes("The bakery opens at nine."),
      { says: "On Mondays." },
      writes("The bakery opens at nine."),
    ]);
    finish();
    await until(() => turns().length === 1);
    const asks = work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: "line",
      providerSessionId: "rtc_line",
      providerCallId: "ask-opening",
      name: "delegate_to_operator",
      instruction: "When is the owner at the shop?",
    });
    goOn();
    await asks;
    await until(() => open().length === 0);
    // Theirs is the next that the model gets, and she writes after it.
    const [hers, theirs, again] = work.requests.slice(work.requests.indexOf(turns()[0]!));
    expect(theirs!.text).toContain("When is the owner at the shop?");
    expect(again!.tools).toEqual(hers!.tools);
    expect(posts()).toEqual(["The bakery opens at nine."]);
    expect(items()).toHaveLength(1);
  });

  test("an outcome reaches them as it is during a call elsewhere that lasts", async () => {
    const { work, finish, leaves, posts, items, open, turns } = await asked({
      ownPostPatienceMs: 100,
    });
    const pocket = await work.owner("pocket", "phone");
    await openCall(work.runtime, "pocket", pocket.socket.epoch);
    await leaves();
    finish();
    await until(() => open().length === 0);
    expect(work.runtime.openCall("pocket")).toBeDefined();
    expect([posts(), turns()]).toEqual([[], []]);
    expect(items()).toMatchObject([
      {
        priority: "high",
        state: "unread",
        summary: OUTCOME,
      },
    ]);
    // It is not told again once they have hung up.
    await openAiCall(work.runtime, "DELETE", {
      sessionId: "pocket",
      connectionEpoch: pocket.socket.epoch,
    });
    await quiet();
    expect([posts(), turns(), items().length]).toEqual([[], [], 1]);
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

  test.each(["hangs up", "never got a line"])(
    "a phone caller who has the session ends it, and she writes once the caller %s",
    async (ending) => {
      const { work, desk, goOn, posts, items, open, turns } = await writing();
      const line = async (sessionChannel: "phone_call" | "standard") => {
        const { epoch, close } = await connect(
          work.runtime.port!,
          "mac",
          { type: "resume", owner: "desktop", sessionChannel },
          "client-mac",
        );
        onTestFinished(close);
        return epoch;
      };
      desk.socket.close();
      await until(() => !work.runtime.appConnected("mac"));
      const epoch = await line("phone_call");
      goOn();
      await quiet();
      // Her thread is asked nothing more meanwhile, and the outcome is not recorded without what
      // the worker found.
      expect([turns().length, posts(), items(), open().length]).toEqual([1, [], [], 1]);
      work.follow([writes("The bakery opens at nine.")]);
      if (ending === "hangs up") await (await work.phoneCall("mac", epoch))();
      else await line("standard");
      await until(() => open().length === 0);
      expect(posts()).toEqual(["The bakery opens at nine."]);
      expect(lastBlock(turns().at(-1)!.text)).toContain("Look it up. Finished");
    },
  );

  test("turning it off ends it, and the outcome alerts them as it is", async () => {
    const { work, pocket, goOn, posts, items, open, turns } = await writing();
    await turnOff(work);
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
  await work.kill(undefined, () => work.follow([writes("The bakery opens at nine.")]));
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
  expect(items()).toMatchObject([{ priority: "high", state: "unread", summary: OUTCOME }]);
});

/** She is at work on a request from the phone until `goOn`, and the worker is still at it. */
async function busy(steps: Step[] = [], options: Partial<OperatorRuntimeOptions> = {}) {
  const all = await asked(options);
  // Only the worker that is at it already waits for `finish`.
  all.work.holdWorkers()();
  const pocket = await all.work.owner("pocket", "phone", CARDS);
  const goOn = all.work.keepBusy();
  all.work.follow(steps);
  pocket.socket.send({
    ...task("pocket", pocket.socket.epoch, "busy", "Hello"),
    source: "android",
  });
  await until(() => all.work.state("busy") === "active");
  await all.leaves();
  const isUntold = () => all.open().some(({ task_id: id }) => id === "task-ask-0");
  return { ...all, pocket, goOn, isUntold };
}

describe("while something else has the operator", () => {
  const raw = [{ priority: "high", state: "unread", summary: OUTCOME }];

  test.each(["before", "after"])(
    "an outcome that is ready %s a card appears does not wait with it",
    async (when) => {
      const { work, pocket, goOn, finish, posts, items, isUntold, turns } = await busy([
        writeToNora("Hello Nora"),
        waitsAgain,
      ]);
      if (when === "before") {
        finish();
        await until(() => ended(work) === 1);
        await quiet();
        expect([items(), isUntold()]).toEqual([[], true]);
      }
      goOn();
      const card = await pocket.card();
      if (when === "after") finish();
      await until(() => !isUntold());
      expect([posts(), turns()]).toEqual([[], []]);
      expect(items()).toMatchObject(raw);
      // The card still waits, and the work goes on with the answer.
      expect(work.state("busy")).toBe("active");
      pocket.approve(card);
      await until(() => work.state("busy") === "completed");
      await quiet();
      expect([posts(), items().length]).toEqual([[], 1]);
    },
  );

  test("an outcome alerts them at once if they turn it off meanwhile", async () => {
    const { work, goOn, finish, posts, items, isUntold, turns } = await busy();
    finish();
    await until(() => ended(work) === 1);
    await quiet();
    expect([items(), isUntold()]).toEqual([[], true]);
    await turnOff(work);
    await until(() => !isUntold());
    expect(items()).toMatchObject(raw);
    expect(work.state("busy")).toBe("active");
    goOn();
    await until(() => work.state("busy") === "completed");
    expect([posts(), turns()]).toEqual([[], []]);
  });

  test("an outcome does not wait without end", async () => {
    const { work, goOn, finish, posts, items, isUntold, turns } = await busy([], {
      ownPostPatienceMs: 1,
    });
    finish();
    await until(() => !isUntold());
    expect(items()).toMatchObject(raw);
    expect(work.state("busy")).toBe("active");
    goOn();
    await until(() => work.state("busy") === "completed");
    expect([posts(), turns()]).toEqual([[], []]);
  });
});

/** Her posts without a daemon. Something else has the operator while `isHeld`. */
function alone(isHeld = false, opens = true) {
  let turns = 0;
  let isWriting = false;
  const whenFree = () => (isHeld || isWriting ? posts.heldUp() : posts.next());
  const settled: string[] = [];
  const posted: string[] = [];
  let may: MayWrite = "yes";
  /** Whether a call takes what it is asked to tell, and how it says that they heard it. */
  const onCall = {
    isGiven: false,
    heard: () => {},
    /** What is read of it once that call is over, and whether it still goes on. */
    read: { standing: "heard", asksThem: false } as Heard,
    isUp: false,
    /** Since when it can neither be told anything nor be followed. */
    downSince: undefined as number | undefined,
  };
  let turn: { commandId: string; context: OperatorDispatchContext } | undefined;
  const aborted: string[] = [];
  const operator = {
    async dispatch({ kind, commandId }: OperatorAction, context: OperatorDispatchContext = {}) {
      if (kind === "abort") {
        aborted.push(commandId);
        return { kind: "accepted", commandId };
      }
      turn = { commandId, context };
      const read = context.background;
      if (typeof read === "function") read([]);
      return { kind: "accepted", commandId };
    },
  } as unknown as OperatorContract;
  const posts: OwnPosts = new OwnPosts({
    mayWrite: () => may,
    hold() {
      isWriting = true;
      return () => {
        isWriting = false;
        whenFree();
      };
    },
    open: async () => {
      turns += 1;
      return opens ? operator : new Promise(() => {});
    },
    context: () => ({}),
    language: (sessionId) => (sessionId === "marta" ? "es-ES" : "en"),
    answersSince: () => ({ texts: [], sources: [] }),
    transaction: (work) => work(),
    post(_sessionId, text) {
      posted.push(text);
      return () => {};
    },
    recheck() {},
    tellCall(_work, hasIt, found) {
      onCall.heard = () => found("phone");
      if (onCall.isGiven) hasIt();
      return onCall.isGiven ? ["phone"] : [];
    },
    reachedAt: () => onCall.downSince ?? Date.now(),
    readHeard: (_work, _call, isLost) =>
      onCall.isUp && !isLost ? undefined : Promise.resolve(onCall.read),
    whenFree,
    onAbort() {},
    stopWaitMs: 0,
  });
  return {
    posts,
    posted,
    settled,
    aborted,
    turns: () => turns,
    onCall,
    /** Work ends, by default on the Mac. Another session has its own outcome in `settled`. */
    ends(
      sessionId = "mac",
      outcome = "At nine.",
      optional: Partial<Pick<EndedWork, "toldInChat" | "approved" | "alertsAnyway">> = {},
    ) {
      let isUntold = true;
      posts.offer({
        id: sessionId === "mac" ? "job" : sessionId,
        ...optional,
        sessionId,
        about: "When does the bakery open?",
        status: "finished",
        outcome,
        endedAt: new Date().toISOString(),
        forCall: "The bakery opens at nine.",
        sources: [],
        isUntold: () => isUntold,
        settle(as) {
          isUntold = false;
          settled.push(sessionId === "mac" ? as : `${sessionId}: ${as}`);
        },
      });
    },
    mayWrite: (now: MayWrite) => void (may = now),
    /** The operator is free now, or no longer. */
    hold: (now: boolean) => {
      isHeld = now;
      whenFree();
    },
    turn: () => turn,
    writes: (args: object = { message: "It opens at nine.", covers: ["job"] }) =>
      turn!.context.tools!.invoke("write_to_owner", args, { toolCallId: "write" }),
  };
}
/** She has been given a finished job and has not answered. */
async function begunAlone() {
  const all = alone();
  all.ends();
  await until(() => all.turn() !== undefined);
  return { ...all, commandId: all.turn()!.commandId };
}
const endOf = (lastPromptId: string): OperatorEvent => ({
  kind: "completed",
  eventId: `ended-${lastPromptId}`,
  threadId: "thread",
  lastPromptId,
});

describe("one turn, without a daemon", () => {
  test.each([
    ["mac", "English"],
    ["marta", "Spanish"],
  ])("she knows what she speaks with the owner in the chat of %s", async (sessionId, language) => {
    const { ends, turn } = alone();
    ends(sessionId, "Taller Lince: tres días, dieciocho euros. Lampade Corvino: una sola, blu.");
    await until(() => turn() !== undefined);
    const told = turn()!.context.standingInstructions!();
    expect(told).toContain(`You speak ${language} with the owner in this conversation`);
  });

  test("a turn that fails after her message changes nothing of it", async () => {
    const { posts, commandId, ends, posted, settled, turns, writes: calls } = await begunAlone();
    expect(await calls()).toEqual({ written: true, open: [] });
    posts.takes({
      kind: "failed",
      eventId: "ended",
      threadId: "thread",
      lastPromptId: commandId,
      message: "The brain finished without a reply",
    });
    // Other work gets its turn only once this one is over.
    ends("marta");
    await until(() => turns() === 2);
    expect([posted, settled]).toEqual([["It opens at nine."], ["told"]]);
  });

  test("a late verdict cannot settle a changed result or hold the operator", async () => {
    const { ends, turn, settled, posts, turns } = alone();
    const verdict = Promise.withResolvers<boolean>();
    ends("mac", "At nine.", { toldInChat: () => verdict.promise });
    expect(turns()).toBe(0);
    ends("mac", "At ten.");
    await until(() => turn() !== undefined);
    verdict.resolve(true);
    await verdict.promise;
    expect(settled).toEqual([]);
    expect(turns()).toBe(1);
    posts.takes(endOf(turn()!.commandId));
    await until(() => settled.length > 0);
    expect(settled).toEqual(["alert"]);
  });

  test.each([
    ["already_known", false, false, "alert"],
    ["already_known", true, false, "alert"],
    ["not_worth_a_message", false, false, "alert"],
    // That it was done, as they wanted, can wait for them in the inbox.
    ["not_worth_a_message", true, false, "inbox"],
    // She has answered them since, and may know that it was about this.
    ["already_known", false, true, "inbox"],
    ["not_worth_a_message", false, true, "inbox"],
  ] as const)(
    "work that they approved, left as %s (done: %s, answered since: %s), reaches them as: %s",
    async (as, isDone, isAnswered, settledAs) => {
      const { ends, turn, writes: calls, settled, posted } = alone();
      ends("mac", "Nobody knows.", { approved: { isDone, mayHaveRead: () => isAnswered } });
      await until(() => turn() !== undefined);
      const leaves = () => calls({ [as]: ["job"] });
      if (settledAs === "alert") {
        expect(await leaves()).toMatchObject({
          written: false,
          reason: expect.stringContaining("clearly shows that they know"),
          open: ["job"],
        });
        expect(settled).toEqual([]);
      }
      expect(await leaves()).toMatchObject({ written: false, open: [] });
      expect([settled, posted]).toEqual([[settledAs], []]);
    },
  );

  test.each([
    ["not_worth_a_message", "alert"],
    // That they know it already is for her to say.
    ["already_known", "inbox"],
  ] as const)("what alerts in any case, left as %s, reaches them as: %s", async (as, settledAs) => {
    const { ends, turn, writes: calls, settled, posted } = alone();
    ends("mac", "Luna is full.", { alertsAnyway: () => true });
    await until(() => turn() !== undefined);
    expect(await calls({ [as]: ["job"] })).toMatchObject({ written: false, open: [] });
    expect([settled, posted]).toEqual([[settledAs], []]);
  });

  test("she can still write of what they approved after she took it for known", async () => {
    const { ends, turn, writes: calls, settled, posted } = alone();
    ends("mac", "Refused.", { approved: { isDone: false, mayHaveRead: () => false } });
    await until(() => turn() !== undefined);
    await calls({ already_known: ["job"] });
    expect(await calls()).toMatchObject({ written: true, open: [] });
    expect([settled, posted]).toEqual([["told"], ["It opens at nine."]]);
  });

  test("being told that they may not know it takes none of her attempts", async () => {
    const { ends, turn, writes: calls, settled, posted } = alone();
    ends("mac", "Refused.", { approved: { isDone: false, mayHaveRead: () => false } });
    await until(() => turn() !== undefined);
    for (let slip = 0; slip < 2; slip++) await calls({ already_known: ["other"] });
    expect(await calls({ already_known: ["job"] })).toMatchObject({ open: ["job"] });
    expect(await calls()).toMatchObject({ written: true, open: [] });
    expect([settled, posted]).toEqual([["told"], ["It opens at nine."]]);
  });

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
    const { posts, posted, settled, commandId, mayWrite, writes: write } = await begunAlone();
    mayWrite({ no: "Not now" });
    expect(await write()).toMatchObject({ written: false });
    posts.takes(endOf(commandId));
    await until(() => settled.length > 0);
    expect([posted, settled]).toEqual([[], ["alert"]]);
  });

  test.each([
    [{ no: "It is not the owner's own conversation" }, ["alert"]],
    ["wait", []],
  ] as const)(
    "is not begun if she may no longer write once she has the thread: %j",
    async (now, outcome) => {
      const { ends, mayWrite, turn, turns, settled } = alone();
      ends();
      expect(turns()).toBe(1);
      mayWrite(now);
      await quiet();
      expect([turn(), settled]).toEqual([undefined, [...outcome]]);
      if (outcome.length) return;
      // Nothing is lost by it.
      mayWrite("yes");
      ends();
      await until(() => turn() !== undefined);
    },
  );

  const TWO_MINUTES = 2 * 60_000;

  test("is not waited for if the operator is not free within two minutes", async () => {
    using clock = stoppedClock();
    const { ends, settled, turn } = alone(true);
    ends();
    await clock.pass(TWO_MINUTES - 1);
    expect(settled).toEqual([]);
    await clock.pass(1);
    expect(settled).toEqual(["alert"]);
    expect(turn()).toBeUndefined();
  });

  test("is begun by an operator that is free in time", async () => {
    using clock = stoppedClock();
    const { posts, ends, hold, settled, turn } = alone(true);
    ends();
    await clock.pass(TWO_MINUTES - 1);
    hold(false);
    await clock.until(() => turn());
    // Her turn has as long again.
    await clock.pass(TWO_MINUTES - 1_000);
    expect(settled).toEqual([]);
    posts.close();
  });

  test("goes out as it is during a call that lasts, whether the operator is free or not", async () => {
    using clock = stoppedClock();
    const { ends, hold, mayWrite, settled, turn } = alone();
    mayWrite("wait");
    ends();
    await clock.pass(TWO_MINUTES / 2);
    hold(true);
    hold(false);
    await clock.pass(TWO_MINUTES / 2 - 1);
    expect(settled).toEqual([]);
    await clock.pass(1);
    expect([settled, turn()]).toEqual([["alert"], undefined]);
  });

  test("is not begun for what they heard on a call", async () => {
    using clock = stoppedClock();
    const { ends, mayWrite, hold, onCall, settled, turn } = alone();
    mayWrite("wait");
    onCall.isGiven = true;
    ends();
    // She has it to say there, however long that takes.
    await clock.pass(3 * TWO_MINUTES);
    expect(settled).toEqual([]);
    onCall.isUp = true;
    onCall.heard();
    // Their goodbye can have come before it, so it is read once the call is over.
    await clock.pass(3 * TWO_MINUTES);
    expect(settled).toEqual([]);
    onCall.isUp = false;
    mayWrite("yes");
    hold(false);
    await clock.pass(TWO_MINUTES);
    expect([settled, turn()]).toEqual([["told"], undefined]);
  });

  test("knows after a call that she was given it there, and has two minutes from then", async () => {
    using clock = stoppedClock();
    const { posts, ends, mayWrite, hold, onCall, settled, turn } = alone(true);
    mayWrite("wait");
    onCall.isGiven = true;
    ends();
    await clock.pass(3 * TWO_MINUTES);
    mayWrite("yes");
    hold(true);
    await clock.pass(TWO_MINUTES - 1);
    expect(settled).toEqual([]);
    hold(false);
    await clock.until(() => turn());
    const read = turn()!.context.background as (messages: []) => { text: string };
    expect(read([]).text).toContain("Whether they heard it there is not known");
    // The verdict on her last words can come this late, and then she is not to repeat it.
    onCall.heard();
    await clock.until(() => settled.length > 0);
    expect(settled).toEqual(["told"]);
    expect(read([])).toBeUndefined();
    posts.close();
  });

  test("is not told again if it was offered once more during the call that found it told", async () => {
    using clock = stoppedClock();
    const { ends, mayWrite, hold, onCall, settled, turn } = alone();
    mayWrite("wait");
    Object.assign(onCall, { isGiven: true, isUp: true });
    ends();
    onCall.heard();
    ends();
    onCall.isUp = false;
    mayWrite("yes");
    hold(false);
    await clock.until(() => settled.length > 0);
    expect([settled, turn()]).toEqual([["told"], undefined]);
  });

  test("stays untold if they heard on a call what has changed since", async () => {
    using clock = stoppedClock();
    const { ends, mayWrite, onCall, settled } = alone();
    mayWrite("wait");
    onCall.isGiven = true;
    ends();
    const { heard } = onCall;
    ends("mac", "At ten.");
    heard();
    await clock.pass(1);
    expect(settled).toEqual([]);
    onCall.heard();
    await clock.until(() => settled.length > 0);
    expect(settled).toEqual(["told"]);
  });

  test.each([
    ["is left quietly if they may have heard it", {}, {}, ["inbox"]],
    ["is hers to write if it asks them something", { asksThem: true }, {}, []],
    [
      "is hers to write if they had approved it",
      {},
      { approved: { isDone: true, mayHaveRead: () => false } },
      [],
    ],
    ["is hers to write if they have not heard it", { standing: "open" }, {}, []],
  ] as [string, Partial<Heard>, Partial<EndedWork>, string[]][])(
    "what a call found told %s",
    async (_, read, work, expected) => {
      using clock = stoppedClock();
      const { posts, ends, mayWrite, hold, onCall, settled, turn } = alone();
      mayWrite("wait");
      onCall.isGiven = true;
      onCall.read = { standing: "unsure", asksThem: false, ...read };
      ends("mac", "At nine.", work);
      onCall.heard();
      mayWrite("yes");
      await clock.pass(1);
      hold(false);
      await clock.pass(1);
      expect([settled, turn() !== undefined]).toEqual([expected, expected.length === 0]);
      posts.close();
    },
  );

  test("stays hers to say on a call while a card waits, but not without a call", async () => {
    const { posts, ends, mayWrite, onCall, settled } = alone();
    mayWrite("wait");
    onCall.isGiven = true;
    ends();
    posts.heldUp(() => true);
    expect(settled).toEqual([]);
    onCall.isGiven = false;
    posts.heldUp(() => true);
    expect(settled).toEqual(["alert"]);
  });

  test("a call out of reach has it for as long as any other work waits, also with a card", async () => {
    using clock = stoppedClock();
    const { posts, ends, mayWrite, onCall, settled } = alone();
    mayWrite("wait");
    onCall.isGiven = true;
    ends();
    // Right before it would be looked at again.
    await clock.pass(TWO_MINUTES - 1);
    onCall.downSince = Date.now();
    await clock.pass(TWO_MINUTES - 1);
    posts.heldUp(() => true);
    expect(settled).toEqual([]);
    await clock.pass(1);
    expect(settled).toEqual(["alert"]);
  });

  test("a call that is back in reach goes on having it", async () => {
    using clock = stoppedClock();
    const { posts, ends, mayWrite, onCall, settled } = alone();
    mayWrite("wait");
    onCall.isGiven = true;
    ends();
    onCall.downSince = Date.now();
    await clock.pass(TWO_MINUTES - 1);
    onCall.downSince = undefined;
    await clock.pass(3 * TWO_MINUTES);
    expect(settled).toEqual([]);
    posts.close();
  });

  test.each([
    ["heard", ["told"]],
    ["open", ["alert"]],
  ] as const)(
    "what a call found told is read once that call is out of reach for too long: %s",
    async (standing, expected) => {
      using clock = stoppedClock();
      const { ends, mayWrite, onCall, settled } = alone();
      mayWrite("wait");
      Object.assign(onCall, { isGiven: true, isUp: true, read: { standing, asksThem: false } });
      ends();
      onCall.heard();
      await clock.pass(2 * TWO_MINUTES);
      onCall.downSince = Date.now();
      await clock.pass(TWO_MINUTES - 1);
      expect(settled).toEqual([]);
      await clock.pass(2);
      expect(settled).toEqual([...expected]);
    },
  );

  test("goes out as it is if a call no longer has it to say", async () => {
    using clock = stoppedClock();
    const { ends, mayWrite, onCall, settled } = alone();
    mayWrite("wait");
    onCall.isGiven = true;
    ends();
    await clock.pass(TWO_MINUTES);
    onCall.isGiven = false;
    await clock.pass(TWO_MINUTES - 1);
    expect(settled).toEqual([]);
    await clock.pass(1);
    expect(settled).toEqual(["alert"]);
  });

  test("goes out as it is if somebody interrupts her once a minute", async () => {
    using clock = stoppedClock();
    const { posts, ends, settled, turn, turns } = alone();
    ends();
    for (let minute = 0; minute < 5; minute++) {
      await clock.pass(TWO_MINUTES / 2);
      const stopped = posts.stop();
      posts.takes(endOf(turn()!.commandId));
      await clock.through(stopped);
    }
    expect([settled, turns()]).toEqual([["alert"], 2]);
  });

  test("goes out as it is if an interrupted turn never ends", async () => {
    using clock = stoppedClock();
    const { posts, posted, settled, writes: write } = await begunAlone();
    await clock.pass(1_000);
    await clock.through(posts.stop());
    await clock.pass(TWO_MINUTES - 2_000);
    expect(settled).toEqual([]);
    await clock.pass(2_000);
    expect(settled).toEqual(["alert"]);
    expect(await write()).toMatchObject({ written: false });
    expect(posted).toEqual([]);
  });

  test("does not wait for a turn in another conversation that never begins", async () => {
    using clock = stoppedClock();
    const { ends, settled, turns } = alone(false, false);
    ends();
    ends("tablet");
    await clock.pass(TWO_MINUTES - 1);
    expect(settled).toEqual([]);
    await clock.pass(1);
    expect(settled.toSorted()).toEqual(["alert", "tablet: alert"]);
    expect(turns()).toBe(1);
  });

  test("ends after two minutes without a word, and posts nothing after that", async () => {
    using clock = stoppedClock();
    const { posts, posted, settled, aborted, commandId, writes: write } = await begunAlone();
    await clock.pass(TWO_MINUTES - 1);
    expect([settled, aborted]).toEqual([[], []]);
    await clock.pass(1);
    expect(settled).toEqual(["alert"]);
    expect(aborted).toHaveLength(1);
    expect(await write()).toMatchObject({ written: false });
    // The owner has it, so their next message has nothing more to stop.
    posts.takes(endOf(commandId));
    await clock.through(posts.stop());
    expect([posted, settled, aborted.length]).toEqual([[], ["alert"], 1]);
  });
});
