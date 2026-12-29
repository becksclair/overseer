/** What ended while a call was up, as the call may be reminded of it. */
import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { Sources } from "@overseer/protocol";
import type { OpenWork } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import type { UnansweredCard, WorkerCard } from "./brain-subagent-store.ts";
import { reset } from "./main-conversation-fixture.ts";
import { BRIEF } from "./requests-fixture.ts";
import { workOfTask } from "./request-work.ts";
import { noteReceipt, noteWork } from "./requests.ts";
import {
  cleanUpRuntimeDatabases,
  FakeOperator,
  operatorFail,
  operatorFinish,
  operatorReply,
  voiceTask,
} from "./runtime-fixture.ts";
import { helperSource, recordSources } from "./source-labels.ts";
import { WorkerResultStore } from "./worker-results.ts";

cleanUpRuntimeDatabases();
afterEach(() => void setSystemTime());

const REQUEST = "Count the files and name the branch";
const SESSION = "voice-1";
const LEG = "rtc_voice_1";
const MAIL = { kind: "mail", ref: "gmail" } as const;
const LONG_AGO = "2026-03-01T09:00:00.000Z";
const DONE: OpenWork = {
  what: REQUEST,
  state: "done",
  at: expect.any(Number),
  result: "Three files",
  sources: [],
};

/** What ended after the last that the call was told, which so does not say how it went. */
const MOVED = { state: "over", hasMoved: true } as const;

/** A call that asked for something, before that has ended. */
async function called(sources: Sources = []) {
  const operator = new FakeOperator();
  const call = await voiceTask(operator);
  const { ledger } = call.runtime;
  const [{ taskId }] = ledger.database
    .query<{ taskId: string }, []>("SELECT task_id AS taskId FROM delegations")
    .all() as [{ taskId: string }];
  recordSources(ledger.database, SESSION, taskId, sources);
  const isGiven = () =>
    ledger.database.query("SELECT 1 FROM delegations WHERE callback_state = 'sent'").get() !== null;
  return {
    ...call,
    operator,
    ledger,
    taskId,
    isGiven,
    finished: (leg = LEG) => call.runtime.finishedWork(SESSION, leg),
    async answers() {
      operatorReply(operator, "result", "Three files");
      operatorFinish(operator, "finished");
      await until(isGiven);
      // Whatever a test does next is later than the answer, on a machine of any speed.
      setSystemTime(new Date(Date.now() + 1000));
    },
  };
}
const running = async (check: (c: Awaited<ReturnType<typeof called>>) => Promise<void>) => {
  const c = await called();
  try {
    await check(c);
  } finally {
    await c.close();
  }
};

test("what a call asked for is on it once it has ended, on each connection of that call", () =>
  running(async (c) => {
    expect(c.finished()).toEqual([]);
    await c.answers();
    expect(c.finished()).toEqual([DONE]);
    expect(c.runtime.openWork(SESSION)).toEqual([]);

    expect(c.finished("rtc_voice_2")).toEqual([]);
    for (const leg of [LEG, "rtc_voice_2"])
      c.ledger.database.run(
        `INSERT INTO voice_call_usage (voice_session_id, provider_session_id, logical_call_id,
           pricing_version, first_seen_at, updated_at) VALUES (?1, ?2, ?3, '', ?4, ?4)
         ON CONFLICT DO UPDATE SET logical_call_id = ?3`,
        [SESSION, leg, LEG, LONG_AGO],
      );
    expect(c.finished("rtc_voice_2")).toEqual([DONE]);
  }));

test("what the call was not given yet is still open for it, and not finished", () =>
  running(async (c) => {
    await c.answers();
    c.ledger.database.run("UPDATE delegations SET callback_state = 'eligible'");
    expect(c.finished()).toEqual([]);
    expect(c.runtime.openWork(SESSION)).toMatchObject([{ what: REQUEST, state: "ended" }]);
  }));

test("nothing from before the call or from before a Reset is on it", () =>
  running(async (c) => {
    await c.answers();
    const { database } = c.ledger;
    const [{ beganAt }] = database
      .query<{ beganAt: string }, []>("SELECT started_at AS beganAt FROM call_records")
      .all() as [{ beganAt: string }];
    database.run("UPDATE call_records SET started_at = '2099-01-01T00:00:00.000Z'");
    expect(c.finished()).toEqual([]);
    database.run("UPDATE call_records SET started_at = ?", [beganAt]);
    expect(c.finished()).toEqual([DONE]);
    reset(c.ledger, SESSION);
    expect(c.finished()).toEqual([]);
  }));

test("one that failed or was cancelled says so", () =>
  running(async (c) => {
    // The first failure is retried quietly.
    operatorFail(c.operator, "failed");
    await until(() => c.operator.actions.length === 2);
    operatorFail(c.operator, "failed-again");
    await until(c.isGiven);
    const { result: _, ...failed } = DONE;
    expect(c.finished()).toEqual([{ ...failed, state: "failed" }]);

    const { taskId, ledger } = c;
    ledger.database.run(
      `INSERT INTO request_events (request_id, type, ref_kind, ref_id, ref_session, turn, created_at)
       SELECT request_id, 'stop', 'task', ?1, ?2, 'a-turn', '2099-01-01T00:00:00.000Z'
       FROM request_events WHERE type = 'work' AND ref_id = ?1`,
      [taskId, SESSION],
    );
    expect(c.finished()).toEqual([{ ...failed, state: "cancelled" }]);
  }));

test("one that a helper is still at work for is not over, and its later answer is not repeated", () =>
  running(async (c) => {
    await c.answers();
    const { subagents, database } = c.ledger;
    subagents.create({
      agentId: "rest",
      voiceSessionId: SESSION,
      threadGeneration: c.ledger.operatorGeneration(SESSION)!.threadGeneration,
      taskName: "Count the rest",
      agentType: "general",
      plugins: [],
      model: { instanceId: "test", model: "test-model", options: [] },
    });
    subagents.updateStatus("rest", "running");
    noteWork(
      database,
      { kind: "helper", id: "rest" },
      workOfTask({ sessionId: SESSION, taskId: c.taskId }),
    );
    expect(c.finished()).toEqual([]);

    database.run(
      "INSERT INTO work_sources (session_id, kind, ref_id, source) VALUES (?, 'subagent', 'rest', ?)",
      [SESSION, c.taskId],
    );
    recordSources(database, SESSION, helperSource("rest"), []);
    const results = new WorkerResultStore(database);
    const run = results.begin(subagents.get("rest")!, { taskId: c.taskId });
    results.file(run, { outcome: "answered", decision: "Nine more" }, []);
    subagents.updateStatus("rest", "completed");
    expect(c.finished()).toEqual([{ ...DONE, ...MOVED }]);
  }));

test.each([
  ["from their mail, with that said", [MAIL], "Three files", [{ ...MAIL, isCarried: true }]],
  ["that may not be named, without the words or a word on how it went", "kept-out", undefined, []],
] satisfies [string, Sources, string | undefined, Sources][])(
  "the call is reminded of what came %s",
  async (_, sources, result, named) => {
    const c = await called(sources);
    try {
      await c.answers();
      const { result: __, ...done } = DONE;
      const { state } = result ? DONE : MOVED;
      expect(c.finished()).toEqual([{ ...done, state, ...(result && { result }), sources: named }]);
      // The request can be of the screen, and then has no words of the owner's.
      c.ledger.database.run(
        `UPDATE command_receipts SET envelope_json =
           json_set(envelope_json, '$.requiresDesktopDispatch', json('true'))
         WHERE command_id = (SELECT command_id FROM delegations)`,
      );
      expect(c.finished()).toEqual([{ state: "over", at: expect.any(Number), sources: [] }]);
    } finally {
      await c.close();
    }
  },
);

test("a request that another task went on with is one line, with the last that the call was given", () =>
  running(async (c) => {
    await c.answers();
    const { database } = c.ledger;
    await c.runtime.handleOpenAiFunctionCall({
      voiceSessionId: SESSION,
      providerSessionId: LEG,
      providerCallId: "more",
      name: "delegate_to_operator",
      instruction: "Count the folders too",
    });
    operatorReply(c.operator, "more", "Three files, nine folders");
    operatorFinish(c.operator, "more-finished");
    await until(() => c.finished().length === 2);
    const { at } = c.finished()[1]!;
    database.run(
      `UPDATE request_events SET request_id = (SELECT request_id FROM request_events WHERE ref_id = ?1)
       WHERE type = 'work'`,
      [c.taskId],
    );
    expect(c.finished()).toEqual([{ ...DONE, at, result: "Three files, nine folders" }]);

    database.run("DELETE FROM call_told WHERE pointer_id NOT LIKE ?", [`%${c.taskId}`]);
    expect(c.finished()).toEqual([{ ...DONE, ...MOVED, at }]);
  }));

test.each([
  ["confirmed", "over"],
  ["declined", "over"],
  ["unanswered", "failed"],
  ["cancelled", "cancelled"],
] as const)(
  "a phone call that ended as %s after the answer is not done by that answer",
  (ended, state) =>
    running(async (c) => {
      c.ledger.phoneErrands.createErrand({
        errandId: "vet",
        originatingSessionId: SESSION,
        venueName: "Vet",
        normalizedPhone: "+34900111222",
        goal: "Book a visit",
        state: "active",
        brief: { ...BRIEF, originatingTaskId: c.taskId },
      });
      await c.answers();
      expect(c.finished()).toEqual([]);
      c.ledger.phoneErrands.updateErrand("vet", { state: ended });
      expect(c.finished()).toEqual([{ ...DONE, state, hasMoved: true }]);
    }),
);

/** A helper at work for what the call asked for, which can put up cards. */
function writes({ ledger, taskId }: Awaited<ReturnType<typeof called>>, session = SESSION) {
  const { subagents, database } = ledger;
  database.run(
    `INSERT OR IGNORE INTO sessions (session_id, provider, history_generation, created_at, updated_at)
     VALUES (?1, 'openai', 0, ?2, ?2)`,
    [session, LONG_AGO],
  );
  subagents.create({
    agentId: "writes",
    voiceSessionId: session,
    threadGeneration: ledger.operatorGeneration(SESSION)!.threadGeneration,
    taskName: "Write to Nora",
    agentType: "general",
    plugins: [],
    model: { instanceId: "test", model: "test-model", options: [] },
  });
  subagents.updateStatus("writes", "running");
  noteWork(database, { kind: "helper", id: "writes" }, workOfTask({ sessionId: SESSION, taskId }));
  database.run(
    "INSERT INTO work_sources (session_id, kind, ref_id, source) VALUES (?, 'subagent', 'writes', ?)",
    [session, session === SESSION ? taskId : "goes-on"],
  );
  for (const work of ["goes-on", helperSource("writes")])
    recordSources(database, session, work, []);
  const results = new WorkerResultStore(database);
  const run = results.begin(subagents.get("writes")!, { taskId });
  return {
    /** What becomes of a card, a second after whatever was before it. */
    card(state: (WorkerCard | UnansweredCard)["state"], more: Partial<WorkerCard> = {}) {
      setSystemTime(new Date(Date.now() + 1000));
      subagents.noteOwnerCard("writes", session, {
        id: "to-nora",
        plugin: "mail",
        tool: "send",
        sendsMessage: true,
        to: "Nora",
        at: new Date().toISOString(),
        ...more,
        state,
      } as WorkerCard);
    },
    /** Tells the helper something else, for which it leaves what it was at. */
    tells: () => subagents.appendEvent("writes", session, "input", { interrupt: true }),
    files() {
      results.file(run, { outcome: "answered", decision: "I asked for it" }, []);
      subagents.updateStatus("writes", "completed");
    },
  };
}
const SENT = "The message to Nora was accepted for sending.";
const DECLINED = "The message to Nora was not sent, because you declined it.";
const click = (tool: string) => ({
  id: tool,
  plugin: "home-assistant",
  tool,
  sendsMessage: false,
  to: undefined,
});
type Came = [state: WorkerCard["state"], more?: Partial<WorkerCard>];
/** With cards, how it went is what came of each of them, and no one state says that. */
const CARDS = { ...DONE, state: "settled" } as const;

test.each<[string, Came[], string]>([
  ["one that was sent", [["done"]], SENT],
  ["one that they declined", [["declined"]], DECLINED],
  [
    "one sent and one declined",
    [["done"], ["declined", { id: "to-tom", to: "Tom" }]],
    `${SENT}\n${DECLINED.replace("Nora", "Tom")}`,
  ],
  [
    "one declined and then one to somebody else",
    [["declined"], ["done", { id: "to-tom", to: "Tom" }]],
    `${DECLINED}\n${SENT.replace("Nora", "Tom")}`,
  ],
  [
    "several for the same person",
    [["done"], ["declined", { id: "again" }], ["done", { id: "once-more" }]],
    `${SENT}\n${DECLINED}\n${SENT}`,
  ],
  [
    "what an app was to do",
    [
      ["done", click("Join")],
      ["declined", click("Leave")],
    ],
    'The "home assistant" action "Join" was carried out.\nThe "home assistant" action "Leave" was not carried out, because you declined it.',
  ],
])(
  "what came of each card is told in turn, whether before the answer or after it: %s",
  (_, cards, saved) =>
    running(async (c) => {
      const { card, files } = writes(c);
      for (const [, more] of cards) card("waiting", more);
      const [first, ...rest] = cards;
      card(...first!);
      if (!rest.length) files();
      await c.answers();
      for (const one of rest) card(...one);
      if (rest.length) files();
      expect(c.finished()).toEqual([{ ...CARDS, ...(rest.length && { hasMoved: true }), saved }]);
    }),
);

test("beside what came of its cards it says if the work itself failed or was stopped", () =>
  running(async (c) => {
    const { card } = writes(c);
    card("waiting");
    card("done");
    await c.answers();
    const { subagents, database } = c.ledger;
    subagents.updateStatus("writes", "failed");
    const failed = { ...CARDS, hasMoved: true, saved: `${SENT}\nThe work on it failed.` };
    expect(c.finished()).toEqual([failed]);
    database.run(
      `INSERT INTO request_events (request_id, type, ref_kind, ref_id, ref_session, turn, created_at)
       SELECT request_id, 'stop', 'task', ?1, ?2, 'a-turn', '2099-01-01T00:00:00.000Z'
       FROM request_events WHERE type = 'work' AND ref_id = ?1`,
      [c.taskId, SESSION],
    );
    expect(c.finished()).toEqual([{ ...failed, saved: `${SENT}\nThe work on it was stopped.` }]);
  }));

test("a request that may not be named says nothing of its cards, and not that all is known", () =>
  running(async (c) => {
    const { card, files } = writes(c);
    card("waiting");
    await c.answers();
    card("declined");
    files();
    c.ledger.database.run(
      `UPDATE command_receipts SET envelope_json =
         json_set(envelope_json, '$.requiresDesktopDispatch', json('true'))
       WHERE command_id = (SELECT command_id FROM delegations)`,
    );
    expect(c.finished()).toEqual([{ state: "over", at: expect.any(Number), sources: [] }]);
  }));

test("a card that its helper put up for another request is not told with this one", () =>
  running(async (c) => {
    const { card, files } = writes(c);
    card("waiting");
    card("done");
    files();
    await c.answers();
    const { subagents, database } = c.ledger;
    new WorkerResultStore(database).begin(subagents.get("writes")!, { taskId: "another" });
    card("waiting", { id: "to-tom", to: "Tom" });
    card("declined", { id: "to-tom", to: "Tom" });
    expect(c.finished()).toEqual([{ ...CARDS, saved: SENT }]);
  }));

test("of a message whose sender was gone before it had an answer, nobody knows whether it went out", () =>
  running(async (c) => {
    const { card, files } = writes(c);
    card("waiting");
    await c.answers();
    card("approved");
    files();
    expect(c.finished()).toEqual([
      {
        ...CARDS,
        hasMoved: true,
        saved: "Nobody knows whether the message to Nora was sent.",
      },
    ]);
  }));

test("a message that was on its way as they stopped the request is not left out", () =>
  running(async (c) => {
    const { card } = writes(c);
    card("waiting");
    await c.answers();
    card("approved");
    const { database, requests } = c.ledger;
    const task = workOfTask({ sessionId: SESSION, taskId: c.taskId });
    noteReceipt(database, requests.of(task)[0]!.id, "stop", { to: task, turn: "said" });
    // Its helper still waits for the app.
    expect(c.finished()).toMatchObject([
      {
        state: "settled",
        saved: "Nobody knows whether the message to Nora was sent.\nThe work on it was stopped.",
      },
    ]);
  }));

test("a message that they changed is told as the one that went out", () =>
  running(async (c) => {
    const { card, tells, files } = writes(c);
    card("waiting");
    await c.answers();
    card("withdrawn");
    tells();
    card("done", { id: "changed" });
    files();
    expect(c.finished()).toEqual([{ ...CARDS, hasMoved: true, saved: SENT }]);
  }));

test("who a message was to is not said if the one who wrote it drew on what may not be named", () =>
  running(async (c) => {
    const { card, files } = writes(c);
    card("waiting");
    await c.answers();
    card("done");
    files();
    expect(c.finished()).toEqual([{ ...CARDS, hasMoved: true, saved: SENT }]);
    recordSources(c.ledger.database, SESSION, helperSource("writes"), "kept-out");
    expect(c.finished()).toEqual([
      { ...CARDS, hasMoved: true, saved: SENT.replace(" to Nora", "") },
    ]);
  }));

test("who a message was to is also said if the request went on in another session, which wrote it", () =>
  running(async (c) => {
    const { card, files } = writes(c, "voice-2");
    card("waiting");
    await c.answers();
    card("done");
    files();
    expect(c.finished()).toEqual([{ ...CARDS, hasMoved: true, saved: SENT }]);
  }));

test("what somebody else asked for on the call is not on it", () =>
  running(async (c) => {
    await c.answers();
    expect(c.finished()).toEqual([DONE]);
    c.ledger.database.run(
      `UPDATE command_receipts
       SET envelope_json = json_set(envelope_json, '$.payload.includeTranscriptTail', 0)`,
    );
    expect(c.finished()).toEqual([]);
  }));
