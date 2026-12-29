/**
 * What a job can still do after the owner has stopped it. The daemon, the workers' loop, their
 * sandbox and the plugin pool are the real ones. Only the model follows a script.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { command, task } from "./brain-driver-fixture.ts";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import type { Ledger } from "./ledger.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { openAiCall } from "./runtime-fixture.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { isTaskStopped } from "./stopped-tasks.ts";
import {
  type Call,
  CARDS,
  codingLane,
  startTypedWork,
  type Step,
  waitsAgain,
} from "./typed-work-fixture.ts";

useBrainDaemon();

const spawn = (name: string, more: object = {}): Call => [
  "spawn_agent",
  { task_name: name, message: name, plugins: ["messenger", "browser"], ...more },
];
/**
 * One call after the other. What a call was refused does not keep the script from the next one, and
 * the worker is told of it.
 */
const script = (...calls: [tool: string, text: string][]): Call => [
  "codemode",
  {
    code: [
      "const refused = [];",
      ...calls.map(([tool, text]) => {
        const args = tool.endsWith("send_message") ? { text, proof: "v1" } : { text };
        return `try { await tools.${tool}(${JSON.stringify(args)}); } catch (error) { refused.push(String(error)); }`;
      }),
      "return refused;",
    ].join("\n"),
  },
];
/** Harmless, for oneself, for others, for a person, and whatever a click on a page can do. */
const EVERY_KIND: [string, string][] = [
  ["messenger.remember", "a note"],
  ["messenger.add_entry", "an entry"],
  ["messenger.post", "a status"],
  ["messenger.send_message", "another message"],
  ["browser.look", "a page"],
  ["browser.click", "Buy now"],
];

/** The owner on their Mac, with a phone at hand. What they hand over on a call goes to a worker. */
async function owner(options: (ledger: Ledger) => Partial<OperatorRuntimeOptions> = () => ({})) {
  const realtime = new FakePhoneRealtime();
  const work = await startTypedWork(
    (ledger) => ({ helperStopMs: 1, openAiRealtime: realtime, ...options(ledger) }),
    undefined,
    false,
    true,
  );
  await work.installBrowser();
  const cards = { ...CARDS, chatApprovalCards: 1, conversationCards: 1 };
  const desk = await work.owner("mac", undefined, cards);
  await openCall(work.runtime, "mac", desk.socket.epoch, { sessionChannel: "standard" });
  type Said = "cancel_operator_task" | "delegate_to_operator" | "steer_operator";
  const say = (name: Said, more: object = {}) =>
    work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: "mac",
      providerSessionId: "rtc_mac",
      providerCallId: crypto.randomUUID(),
      name,
      ...more,
    });
  const jobs = () =>
    work.ledger.database
      .query<{ id: string; command: string; state: string }, []>(
        "SELECT task_id AS id, command_id AS command, state FROM task_dispatches ORDER BY rowid",
      )
      .all();
  const helpers = () => work.ledger.subagents.listForSession("mac");
  return {
    ...work,
    /** What the call was told besides the answers to its own requests. */
    told: () => realtime.backgrounds.map(({ brief }) => brief ?? "").join("\n"),
    /** A new daemon has another one. */
    get ledger() {
      return work.ledger;
    },
    desk,
    say,
    jobs,
    /** Hands a job over, and has its worker follow the script. */
    async delegate(words: string, ...steps: Step[]) {
      work.follow(steps);
      await say("delegate_to_operator", { instruction: words });
      return jobs().at(-1)!;
    },
    hangUp: () =>
      openAiCall(work.runtime, "DELETE", {
        sessionId: "mac",
        connectionEpoch: desk.socket.epoch,
      }),
    /** Until no script of a worker runs any more. */
    settled: (count = 1) =>
      until(
        () => helpers().length >= count && helpers().every(({ status }) => status !== "running"),
      ),
  };
}
type Owner = Awaited<ReturnType<typeof owner>>;

/** The model does not answer any more. */
const thinking = (all: Owner): Step => {
  return () => {
    all.keepBusy();
    return undefined;
  };
};

/**
 * A job whose message is on its way: approved, and not answered yet. The request itself waits for its
 * worker by then. Were it only about to, it could take the first step of a job that comes after it.
 */
async function sending(all: Owner) {
  const job = await all.delegate(
    "Tell Nora",
    spawn("Nora"),
    script(["messenger.send_message", "See you at eight"], ...EVERY_KIND),
    waitsAgain,
  );
  const card = await all.desk.card();
  await until(() => all.requests.some(({ got }) => got.startsWith("wait_agent")));
  all.desk.approve(card);
  await until(() => all.notes.length > 0);
  return job;
}

/** Every way to stop a job that runs. */
const WAYS: Record<string, (all: Owner, taskId: string) => unknown> = {
  "by voice": ({ say }) => say("cancel_operator_task"),
  "with the button": ({ desk }, taskId) => desk.cancel("button", taskId),
  "with the last words before they hung up": async ({ say, hangUp }) => {
    await hangUp();
    await say("cancel_operator_task", { afterHangUp: true });
  },
  "on another device": async ({ owner: device }, taskId) => {
    const tablet = await device("tablet", undefined, { conversationCards: 1 });
    tablet.socket.send({
      type: "conversation.answer",
      command: {
        ...command("mac", tablet.socket.epoch, "elsewhere"),
        source: "desktop",
        type: "TaskCancel",
        taskId,
        payload: {},
      },
    });
  },
};

describe("a job from a call that the owner stops", () => {
  test("while its script clicks through a page, clicks no further", async () => {
    const all = await owner();
    const release = all.holdAnswers();
    await all.delegate(
      "Open the shop",
      spawn("Shop"),
      script(["browser.click", "Basket"], ["browser.click", "Buy now"]),
    );
    await until(() => all.notes.length > 0);
    await all.say("cancel_operator_task");
    release();
    await all.settled();
    expect(all.notes).toEqual(["click Basket"]);
  });

  for (const [way, stop] of Object.entries(WAYS))
    test(`${way} lets a message that was on its way finish, and nothing begins after it`, async () => {
      const all = await owner();
      const release = all.holdAnswers();
      const job = await sending(all);
      await stop(all, job.id);
      await until(() => all.ledger.taskCancelRequested("mac", job.id));
      release();
      await all.settled();
      expect(all.notes).toEqual(["send_message See you at eight"]);
      expect(all.jobs()).toMatchObject([{ state: "cancelled" }]);
      // Full access gives no leave after a stop, so the click does not count as allowed either.
      const [worker] = all.ledger.subagents.listForSession("mac");
      const calls = all.ledger.subagents.listEvents(worker!.agentId).map(({ detail }) => detail);
      expect(calls).toContainEqual(
        expect.objectContaining({
          tool: "click",
          error: expect.stringContaining("The request this call belonged to is over."),
        }),
      );
    });
});

describe("an action without a card that a stop cut off", () => {
  const STOPPED = "Stopped before it had an answer.";

  test("is told as one that may have gone through", async () => {
    const all = await owner();
    const release = all.holdAnswers();
    await all.delegate(
      "Open the shop",
      spawn("Shop"),
      script(["browser.look", "Shop"], ["browser.click", "Basket"]),
    );
    await until(() => all.notes.includes("click Basket"));
    await all.say("cancel_operator_task");
    release();
    await all.settled();
    const known =
      'Stopped after it had begun the "browser" action "click", so that may have gone through.';
    await until(() => all.told().includes(known));
    const [asked] = await all.desk.say("next", "Did anything happen?", [], []);
    expect(asked!.text).toContain(JSON.stringify(known).slice(1, -1));
  });

  test("is left out when it had not begun", async () => {
    const all = await owner();
    // The worker has only read something.
    await all.delegate(
      "Open the shop",
      spawn("Shop"),
      script(["browser.look", "Shop"]),
      thinking(all),
    );
    await until(() => all.notes.length > 0);
    await all.say("cancel_operator_task");
    await all.settled();
    await until(() => all.told().includes(STOPPED));
    expect(all.told()).not.toContain("may have gone through");
  });

  test("is told with the answer that the worker had filed before", async () => {
    const all = await owner();
    const release = all.holdAnswers();
    const found = { outcome: "answered", decision: "I found the shop", reference: "its page" };
    await all.delegate(
      "Open the shop",
      spawn("Shop"),
      ["report_result", found],
      script(["browser.click", "Basket"]),
    );
    await until(() => all.notes.includes("click Basket"));
    await all.say("cancel_operator_task");
    release();
    await all.settled();
    await until(() => all.told().includes("I found the shop"));
    expect(all.told()).toContain('begun the "browser" action "click", so that may have gone');
  });

  test("belongs to that instruction, and not to the next one of the worker", async () => {
    const all = await owner();
    const release = all.holdAnswers();
    await all.delegate("Open the shop", spawn("Shop"), script(["browser.click", "Basket"]));
    await until(() => all.notes.length > 0);
    await all.say("cancel_operator_task");
    release();
    await until(() => all.told().includes("may have gone through"));
    const [worker] = all.ledger.subagents.listForSession("mac");
    const look = { target: worker!.agentId, message: "Look at the shop" };
    await all.delegate(
      "Look at the shop",
      ["send_input", look],
      script(["browser.look", "Shop"]),
      thinking(all),
    );
    await until(() => all.notes.length > 1);
    await all.say("cancel_operator_task");
    const latest = () => all.told().slice(all.told().lastIndexOf("Results from"));
    await until(() => latest().includes(STOPPED));
    expect(latest()).not.toContain("may have gone through");
  });
});

/** Lets the daemon end while `release` still holds something back, and returns it with the new one. */
const thatEnds = (all: Owner, release: () => void) =>
  // Not a copy, since the new daemon has another ledger.
  Object.assign(all, {
    /** Returns what the model is asked from then on. */
    async ends(how: "kill" | "restart") {
      const before = all.requests.length;
      const ended = all[how]();
      // A kill leaves the ledger as it is now. A stop does not wait for this answer.
      if (how === "kill") release();
      await ended;
      release();
      return () => all.requests.slice(before).map(({ text }) => text.replaceAll(/\\+"/gu, '"'));
    },
  });

const isAlertedAtOnce = () => ({ jobAlertTiming: { startDelayMs: 0, seenWaitMs: 0 } });
const POSTS = script(["messenger.post", "Open"]);
const ACTIONS = script(["messenger.post", "Open"], ["browser.click", "Publish"]);
const FILED: Call = [
  "report_result",
  { outcome: "answered", decision: "The page is up", reference: "the page" },
];

/** Its worker has posted. It has clicked as well, and the plugin has not answered that. */
async function acting(more?: object, ...first: Call[]) {
  const all = await owner(isAlertedAtOnce);
  const release = all.holdAnswers();
  all.followInWorkers([...first, ACTIONS]);
  await all.delegate("Post that we are open", spawn("Post", more));
  await until(() => all.notes.includes("click Publish"));
  return thatEnds(all, release);
}

/**
 * Its worker has done this, and its turn goes on with something that it only reads. The answer to a
 * click gets lost. `waits`: the request waits for it, and otherwise it is over. `isAwaited`: it had the
 * result by then.
 */
async function reading(does: Call[], { waits = false, isAwaited = false } = {}) {
  const all = await owner(isAlertedAtOnce);
  all.loseAnswers("click");
  const release = all.holdShown();
  const reads = 'await tools.messenger.show_message({ text: "Open", proof: "v1" });';
  all.followInWorkers([...does, ["codemode", { code: reads }]]);
  const asks = (request: string): Call | undefined => {
    if (request.includes("The page is up")) return;
    all.follow([asks]);
    return ["list_agents", {}];
  };
  const start = spawn("Post", { wait: waits });
  await all.delegate("Post that we are open", start, ...(isAwaited ? [asks] : []));
  if (!waits) await until(() => all.jobs()[0]!.state === "completed");
  await until(() => all.requests.some(({ got }) => got.includes("show_message")));
  expect(all.ledger.subagents.listForSession("mac")).toMatchObject([{ status: "running" }]);
  return thatEnds(all, release);
}

const isDoneOnce = (all: Owner) => expect(all.notes).toEqual(["post Open", "click Publish"]);

/** All that the owner was told of it once the call was over. */
const inbox = ({ ledger }: Owner) =>
  ledger.phoneErrands.listInboxItems({ kind: "job_result" }).map(({ summary }) => summary);
/** Whether something of a job may still have to be told. */
const isOpen = ({ ledger }: Owner) =>
  ledger.database.query("SELECT 1 FROM job_alerts").get() !== null;

describe("an action without a card when the daemon ends", () => {
  const POST = 'the "messenger" action "post"';
  const CLICK = 'the "browser" action "click"';
  const DONE = `Answered without an error before that: ${POST}.`;
  const BEGUN = `Stopped after it had begun ${CLICK}, so that may have gone through.`;

  test("is told to the request that goes on after a kill", async () => {
    const all = await acting();
    const asked = await all.ends("kill");
    await until(() => all.jobs()[0]!.state === "completed");
    for (const fact of [DONE, BEGUN]) expect(asked().join()).toContain(fact);
    isDoneOnce(all);
  });

  test("is told to the request that goes on after a kill, also if it followed a result", async () => {
    const all = await reading([FILED, POSTS], { waits: true });
    const asked = await all.ends("kill");
    await until(() => all.jobs()[0]!.state === "completed");
    const since = `Answered without an error between that result and the stop: ${POST}.`;
    for (const fact of ["The page is up", since]) expect(asked().join()).toContain(fact);
    expect(all.notes).toEqual(["post Open"]);
  });

  test("is told with the next request after a stop", async () => {
    const all = await acting();
    const asked = await all.ends("restart");
    await until(() => all.jobs()[0]!.state === "cancelled");
    const desk = await all.owner("mac");
    await desk.say("next", "Did anything happen?", [], []);
    // The record of a request that has ended names what was answered.
    for (const fact of [`${POST} (answered)`, BEGUN]) expect(asked().join()).toContain(fact);
    isDoneOnce(all);
  });

  describe.each(["kill", "restart"] as const)("with its request over: %s", (how) => {
    test.each([false, true])("is told to the owner, also with a result: %s", async (hasFiled) => {
      const all = await acting({ wait: false }, ...(hasFiled ? [FILED] : []));
      await until(() => all.jobs()[0]!.state === "completed");
      await all.ends(how);
      const told = () => inbox(all).find((summary) => summary.includes(CLICK));
      await until(() => told() !== undefined);
      if (hasFiled) expect(told()).toContain("The page is up");
      expect(told()).toContain(`Done ${hasFiled ? "since then" : "before that"}: ${POST}.`);
      expect(told()).toContain(`Nobody knows whether ${CLICK} was done.`);
      isDoneOnce(all);
    });

    test("is no news if the worker had filed what came of it", async () => {
      const all = await reading([ACTIONS, FILED]);
      expect(isOpen(all)).toBeTrue();
      await all.ends(how);
      await until(() => !isOpen(all));
      const [told, ...others] = inbox(all);
      expect(told).toContain("The page is up");
      for (const known of [POST, CLICK]) expect(told).not.toContain(known);
      expect(others).toEqual([]);
      isDoneOnce(all);
    });

    test("is told if the worker did it after the result that the request had", async () => {
      const all = await reading([FILED, POSTS], { isAwaited: true });
      await all.ends(how);
      await until(() => !isOpen(all));
      const [told, ...others] = inbox(all);
      for (const fact of ["The page is up", `Done since then: ${POST}.`])
        expect(told).toContain(fact);
      expect(others).toEqual([]);
      expect(all.notes).toEqual(["post Open"]);
    });

    test("does not tell a result again that the request had", async () => {
      const all = await reading([ACTIONS, FILED], { isAwaited: true });
      expect(isOpen(all)).toBeTrue();
      await all.ends(how);
      await until(() => !isOpen(all));
      // The answer to the request, which was not said on the call.
      expect(inbox(all)).toEqual(["Done"]);
      isDoneOnce(all);
    });
  });
});

test("a job that is asked for after a stop is another one, and it begins", async () => {
  const all = await owner();
  const release = all.holdAnswers();
  await sending(all);
  await all.say("cancel_operator_task");
  release();
  await all.settled();
  await all.delegate("Post that we are open", spawn("Post"), script(["messenger.post", "Open"]));
  await until(() => all.jobs().at(-1)?.state === "completed");
  expect(all.notes).toEqual(["send_message See you at eight", "post Open"]);
});

test("a job that is asked for while the stopped one still ends starts by itself after it", async () => {
  const all = await owner();
  const release = all.holdAnswers();
  await sending(all);
  await all.say("cancel_operator_task");
  await all.delegate("Post that we are open", spawn("Post"), script(["messenger.post", "Open"]));
  expect(all.jobs().map(({ state }) => state)).toEqual(["cancelled", "queued"]);
  release();
  await until(() => all.jobs()[1]!.state === "completed");
  expect(all.notes).toEqual(["send_message See you at eight", "post Open"]);
});

/** A job that waits for a stopped one goes on once that has ended, or after a kill just before. */
async function goesOnAfterStopped(isKilled: boolean, change?: string) {
  const all = await owner();
  const release = all.holdAnswers();
  await sending(all);
  await all.say("cancel_operator_task");
  await all.delegate("Post that we are open", spawn("Post"), script(["messenger.post", "Open"]));
  await all.hangUp();
  const { database } = all.ledger;
  if (change) database.run(change);
  if (isKilled) {
    const saved = database.serialize();
    // The old daemon gets no further with it.
    const goOn = all.keepBusy();
    release();
    // Her thread and the worker each have their own step, so that neither can take the other's.
    await all.kill(saved, () => {
      all.follow([spawn("Post")]);
      all.followInWorkers([script(["messenger.post", "Open"])]);
    });
    goOn();
  } else release();
  await until(() => !["queued", "dispatching", "active"].includes(all.jobs()[1]!.state));
  return all;
}

describe("a job that still waits for the stopped one", () => {
  test("begins after a restart with what a job keeps that outlives its call", async () => {
    const all = await goesOnAfterStopped(true);
    // A failure has to name what kept the job from it, which its end does not.
    const workers = all.ledger.subagents
      .listForSession("mac")
      .map((worker) => ({ worker, events: all.ledger.subagents.listEvents(worker.agentId) }));
    const happened = [
      ...all.exchange(),
      JSON.stringify(workers),
      JSON.stringify(all.jobs()),
      // Says why, for a request that did not end as completed.
      JSON.stringify(outcomes(all.ledger, "mac")),
      // And why an attempt failed that was then tried again, which only the thread's record says.
      JSON.stringify(
        all.ledger.database
          .query(
            "SELECT payload ->> '$.message.errorMessage' AS error FROM brain_transcript_entries WHERE error IS NOT NULL",
          )
          .all(),
      ),
    ];
    expect({ state: all.jobs()[1]!.state, notes: all.notes }, happened.join("\n")).toEqual({
      state: "completed",
      notes: ["send_message See you at eight", "post Open"],
    });
  });

  test.each([
    ["with a restart", true],
    ["without one", false],
  ])("fails %s if somebody else had the conversation since, and says why", async (_, isKilled) => {
    // As if a phone had taken it over after the request, and the desktop had come back since.
    const all = await goesOnAfterStopped(
      isKilled,
      `UPDATE session_events
      SET envelope_json = json_set(envelope_json, '$.payload.owner', 'android'),
        event_type = 'SessionOwnerChanged'
      WHERE sequence = (SELECT max(sequence) FROM session_events)`,
    );
    expect(all.jobs()[1]!.state).toBe("failed");
    expect(all.notes).toEqual(["send_message See you at eight"]);
    const failed = all.ledger.database
      .query(
        "SELECT envelope_json ->> '$.payload.message' AS why FROM session_events WHERE event_type = 'TaskFailed'",
      )
      .all();
    expect(failed).toEqual([{ why: expect.stringContaining("It did not begin.") }]);
  });
});

test("a worker that is stopped alone, after its request has ended, begins nothing more", async () => {
  const all = await owner();
  const release = all.holdAnswers();
  const send = script(["messenger.send_message", "See you at eight"], ...EVERY_KIND);
  const next: Step = (request) => (request.includes("spawn_agent") ? undefined : send);
  await all.delegate("Tell Nora", spawn("Nora", { wait: false }), next, next);
  all.desk.approve(await all.desk.card());
  await until(() => all.notes.length > 0 && all.jobs()[0]?.state === "completed");
  const [work] = all.runtime.openWork("mac")!.flatMap(({ job }) => job ?? []);
  await all.say("cancel_operator_task", { taskId: work!.id });
  release();
  await all.settled();
  expect(all.jobs()).toMatchObject([{ state: "completed" }]);
  expect(all.notes).toEqual(["send_message See you at eight"]);
});

test("a stop counts as soon as it is on record, before the workers have been told", async () => {
  const telling = spyOn(BrainSubagentCoordinator.prototype, "abortActive").mockResolvedValue(0);
  using calls = spyOn(PortableMcpPool.prototype, "callTool");
  const all = await owner();
  const release = all.holdAnswers();
  // The request waits for the second worker only. The first hears of a stop in no other way.
  const click = script(["browser.click", "Basket"]);
  const next: Step = (request) => (request.includes("spawn_agent") ? spawn("Second shop") : click);
  const { id } = await all.delegate(
    "Open both shops",
    spawn("Shop", { wait: false }),
    next,
    next,
    next,
  );
  await until(() => all.notes.length > 1);
  const areStopped = () => calls.mock.calls.map(([, , , options]) => options?.isStopped?.());
  expect(areStopped()).toEqual([false, false]);
  all.desk.cancel("button", id);
  await until(() => all.ledger.taskCancelRequested("mac", id));
  expect(areStopped()).toEqual([true, true]);
  telling.mockRestore();
  release();
});

test("a call of a turn that was stopped stays stopped while its worker is at the next one", async () => {
  using calls = spyOn(PortableMcpPool.prototype, "callTool");
  const areStopped = () =>
    calls.mock.calls.map(([, tool, , options]) => [tool, options?.isStopped?.()]);
  const all = await owner();
  const release = all.holdAnswers();
  const send = script(["messenger.send_message", "See you at eight"]);
  const next: Step = (request) => (request.includes("spawn_agent") ? undefined : send);
  await all.delegate("Tell Nora", spawn("Nora", { wait: false }), next, next);
  all.desk.approve(await all.desk.card());
  await until(() => all.notes.length > 0 && all.jobs()[0]?.state === "completed");
  const [work] = all.runtime.openWork("mac")!.flatMap(({ job }) => job ?? []);
  await all.say("cancel_operator_task", { taskId: work!.id });
  release();
  await all.settled();

  const answer = all.holdAnswers();
  const [worker] = all.ledger.subagents.listForSession("mac");
  await all.delegate(
    "Open the shop",
    ["send_input", { target: worker!.agentId, message: "Open the shop" }],
    script(["browser.click", "Basket"]),
  );
  await until(() => all.notes.length > 1);
  expect(areStopped()).toEqual([
    ["send_message", true],
    ["click", false],
  ]);
  await all.say("cancel_operator_task");
  expect(areStopped()).toEqual([
    ["send_message", true],
    ["click", true],
  ]);
  answer();
});

test("a stop leaves the worker of another job alone", async () => {
  const all = await owner();
  const release = all.holdAnswers();
  const browse = script(["browser.click", "Basket"], ["browser.click", "Next page"]);
  // The request ends while its worker goes on, so either can be the next to ask the model.
  const next: Step = (request) => (request.includes("spawn_agent") ? undefined : browse);
  await all.delegate("Open the shop", spawn("Shop", { wait: false }), next, next);
  await until(() => all.notes.length > 0 && all.jobs()[0]?.state === "completed");
  await all.delegate(
    "Post it",
    spawn("Post"),
    script(["messenger.send_message", "Open"]),
    waitsAgain,
  );
  all.desk.approve(await all.desk.card());
  await until(() => all.notes.length > 1);
  await all.say("cancel_operator_task");
  // Her own script ends with the job. What is left of it is not for the other worker.
  all.follow([]);
  release();
  await all.settled(2);
  expect(all.jobs().map(({ state }) => state)).toEqual(["completed", "cancelled"]);
  expect(all.notes).toEqual(["click Basket", "send_message Open", "click Next page"]);
});

test("what the owner adds to a job stops nothing of it", async () => {
  const all = await owner();
  const release = all.holdAnswers();
  await all.delegate(
    "Open the shop",
    spawn("Shop"),
    script(["browser.click", "Basket"], ["browser.click", "Next page"]),
  );
  await until(() => all.notes.length > 0);
  await all.say("steer_operator", { instruction: "Look for tulips there" });
  release();
  await all.settled();
  expect(all.jobs()).toHaveLength(1);
  expect(all.notes).toEqual(["click Basket", "click Next page"]);
});

test("a stopped job stays stopped after the daemon was killed, and its worker can be given another", async () => {
  const all = await owner();
  const release = all.holdAnswers();
  const job = await sending(all);
  await all.say("cancel_operator_task");
  const { database } = all.ledger;
  expect(isTaskStopped(database, "mac", job.id)).toBe(true);
  const [worker] = all.ledger.subagents.listForSession("mac");
  // Its script ends with the daemon, which had not saved yet what became of the message.
  const saved = database.serialize();
  release();
  await all.kill(saved);
  expect(isTaskStopped(all.ledger.database, "mac", job.id)).toBe(true);
  const desk = await all.owner("mac");
  await desk.say(
    "next",
    "Post that we are open",
    [],
    [
      ["send_input", { target: worker!.agentId, message: "Post it" }],
      script(["messenger.post", "Open"]),
    ],
  );
  expect(all.notes).toEqual(["send_message See you at eight", "post Open"]);
});

test("a stop that the operator refused does not hold back later calls for good", async () => {
  const all = await owner();
  const release = all.holdAnswers();
  const { id } = await all.delegate(
    "Open the shop",
    spawn("Shop"),
    script(["browser.click", "Basket"]),
  );
  await until(() => all.notes.length > 0);
  all.desk.cancel("button", id);
  await until(() => all.ledger.taskCancelRequested("mac", id));
  const { database } = all.ledger;
  database.run("UPDATE task_dispatches SET state = 'active' WHERE task_id = ?", [id]);
  for (const [state, isStopped] of [
    ["pending", true],
    ["dispatching", true],
    ["indeterminate", true],
    ["completed", true],
    ["failed", false],
  ] as const) {
    database.run("UPDATE operator_actions SET state = ? WHERE kind = 'abort'", [state]);
    expect([state, isTaskStopped(database, "mac", id)]).toEqual([state, isStopped]);
  }
  release();
});

test("a stop that the operator refuses leaves the helpers of the job at work", async () => {
  const all = await owner();
  const release = all.holdAnswers();
  const browse = script(["browser.click", "Basket"], ["browser.click", "Next page"]);
  const next: Step = (request) => (request.includes("spawn_agent") ? spawn("Second shop") : browse);
  const { id } = await all.delegate(
    "Open both shops",
    spawn("Shop", { wait: false }),
    next,
    next,
    next,
  );
  await until(() => all.notes.length > 1);
  const { database } = all.ledger;
  database.run(`CREATE TRIGGER full BEFORE INSERT ON brain_transcript_entries
    WHEN NEW.kind = 'abort' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  all.desk.cancel("button", id);
  const refused = database.query("SELECT 1 FROM operator_actions WHERE state = 'failed'");
  await until(() => refused.get() !== null);
  release();
  await until(() => all.jobs()[0]!.state === "completed");
  await all.settled(2);
  expect(all.notes.toSorted()).toEqual([
    "click Basket",
    "click Basket",
    "click Next page",
    "click Next page",
  ]);
});

test("the coding job that a request started is stopped with it", async () => {
  // Without waiting for the lane's next regular look at its jobs.
  using _ = stoppedClock();
  const jobs: string[] = [];
  let hasEnded = false;
  const all = await owner((ledger) => ({
    codingWorkers: codingLane(ledger, jobs, async () => {
      // It runs until it is stopped.
      hasEnded ||= jobs.includes("stopped");
      return { status: hasEnded ? "interrupted" : "running", running: !hasEnded, runId: "run-1" };
    }),
  }));
  const release = all.holdAnswers();
  all.follow([
    ["delegate_coding", { task: "Fix the parser" }],
    spawn("Note"),
    script(["messenger.remember", "Parser"]),
  ]);
  const { socket } = all.desk;
  socket.send(task("mac", socket.epoch, "code", "Have the parser fixed and note it"));
  await until(() => all.notes.length > 0);
  expect(jobs).toEqual(["Fix the parser"]);
  all.desk.cancel("button", all.jobs()[0]!.id);
  await until(() => jobs.length > 1);
  release();
  expect(jobs).toEqual(["Fix the parser", "stopped"]);
});

describe.each([true, false])("what a job would save itself, with a stop first: %s", (isStopped) => {
  /** The answer in which she makes the last call is held until the owner has stopped it, or not. */
  async function saves(...calls: Call[]) {
    const all = await owner();
    const last = calls.pop()!;
    const asked = Promise.withResolvers<() => void>();
    const saving: Step = () => {
      asked.resolve(all.keepBusy());
      return last;
    };
    const { id } = await all.delegate("Remember it", ...calls, saving);
    const release = await asked.promise;
    if (isStopped) {
      all.desk.cancel("button", id);
      await until(() => all.jobs()[0]!.state === "cancelled");
    }
    release();
    await until(() => ["cancelled", "completed"].includes(all.jobs()[0]!.state));
    return all.ledger;
  }

  test("a reminder", async () => {
    const reminder = {
      title: "Call the baker",
      dueAt: new Date(Date.now() + 86_400_000).toISOString(),
      timezone: "UTC",
      settledBy: "tomorrow",
      asksFor: "new",
    };
    const { reminders } = await saves(["save_reminder", reminder]);
    expect(reminders.scheduled().map(({ title }) => title)).toEqual(
      isStopped ? [] : ["Call the baker"],
    );
  });

  test("something to keep in mind", async () => {
    const { standingInstructions } = await saves(
      ["list_standing_instructions"],
      ["add_standing_instruction", { text: "Use the metric system" }],
    );
    expect(standingInstructions.list().map(({ text }) => text)).toEqual(
      isStopped ? [] : ["Use the metric system"],
    );
  });
});

test("the stand-in for a worker, which other tests use, makes no call after a stop either", async () => {
  const called: string[] = [];
  const goesOn = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  const stop = { kind: "abort", commandId: "stop" } as const;
  const brain = makeFakeBrainFactory(async (_agent, _prompt, _turn, tools) => {
    try {
      await tools!.invoke("first", {}, { toolCallId: "first" });
      await goesOn.promise;
      await tools!.invoke("second", {}, { toolCallId: "second" });
      return "Done";
    } finally {
      ended.resolve();
    }
  });
  const model = { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] };
  const worker = await brain.createSubagent("ag_1", model, "Fixture prompt");
  const tools = { tools: [], invoke: async (name: string) => void called.push(name) };
  await worker.dispatch(
    { kind: "prompt", text: "Go", commandId: "go", ingestionPolicy: "exclude" },
    { tools },
  );
  await until(() => called.length > 0);
  await worker.dispatch(stop);
  goesOn.resolve();
  await ended.promise;
  expect(called).toEqual(["first"]);
});

test("a job goes on after the owner hung up without stopping it", async () => {
  const all = await owner();
  const release = all.holdAnswers();
  await all.delegate(
    "Open the shop",
    spawn("Shop"),
    script(["browser.click", "Basket"], ["browser.click", "Next page"]),
  );
  await until(() => all.notes.length > 0);
  await all.hangUp();
  release();
  await all.settled();
  expect(all.notes).toEqual(["click Basket", "click Next page"]);
});
