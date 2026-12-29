/** A comparison is worth as much as the errors that it finds, so each kind of error is made here. */
import { describe, expect, spyOn, test } from "bun:test";
import { awaitCodingEnd } from "../apps/control/src/coding-ends.ts";
import { itemAlert } from "../apps/control/src/job-alerts.ts";
import { saveJobItem } from "../apps/control/src/job-items.ts";
import type { Ledger } from "../apps/control/src/ledger.ts";
import { linkWork } from "../apps/control/src/main-conversation.ts";
import { epochOf } from "../apps/control/src/main-conversation-fixture.ts";
import type { RequestState, Work } from "../apps/control/src/request-work.ts";
import { notePassing, noteWork, settlePassing } from "../apps/control/src/requests.ts";
import {
  clock,
  commandOf,
  SESSION,
  useRequests,
  world,
} from "../apps/control/src/requests-fixture.ts";
import { compareRecorded } from "./compare-requests.ts";

useRequests();

type World = ReturnType<typeof world>;

/** Puts what `saveCodingEnd` and the alerts of jobs leave in the inbox, and its alert. */
function shows(
  { ledger, database }: World,
  dedupeKey: string,
  status?: "finished" | "failed" | "needs_decision",
) {
  saveJobItem(ledger.phoneErrands, {
    sessionId: SESSION,
    dedupeKey,
    title: "A job",
    text: "How it went",
    status,
  });
  database.run("INSERT INTO job_alerts (task_id, session_id, created_at) VALUES (?, ?, ?)", [
    itemAlert(dedupeKey),
    SESSION,
    new Date().toISOString(),
  ]);
}

/** Has the list say that the request of this work stands otherwise. */
function claim({ requests }: Ledger, work: Work, state: RequestState) {
  const wrong = requests.of(work)[0]!.id;
  const get = requests.get.bind(requests);
  spyOn(requests, "get").mockImplementation((id, live) => {
    const entry = get(id, live);
    return entry && id === wrong ? { ...entry, state } : entry;
  });
}

const answered = (here: World, minutes = 2) => {
  clock(0);
  const task = here.ask();
  return (summary = "I am on it") => {
    clock(minutes);
    here.finish(task, summary);
    return task;
  };
};

function asksInCode(here: World): Work {
  const task = answered(here)();
  here.code("codes", task);
  const key = "coding:codes:question";
  shows(here, key, "needs_decision");
  here.database.run("INSERT INTO coding_questions VALUES (?, 'codes', 'color', 'Which?')", [key]);
  return task;
}

/** Work that is shown in some way, how its request stands, and how it does not. */
const SHOWN: Record<string, [(here: World) => Work, RequestState, RequestState[]]> = {
  "a request that waits its turn": [({ ask }) => ask(), "asked", ["working", "done", "stopped"]],
  "an answer": [(here) => answered(here)("It is blue"), "done", ["failed", "stopped", "working"]],
  "a request that failed": [
    ({ ask, finish }) => {
      const task = ask();
      finish(task, undefined);
      return task;
    },
    "failed",
    ["done", "stopped", "asked"],
  ],
  "a request that was cancelled": [
    ({ ask, ledger, database }) => {
      const task = ask();
      database.run("UPDATE task_dispatches SET state = 'active'");
      ledger.appendTaskEvent(
        commandOf(task),
        {
          eventId: "cancelled",
          source: "operator",
          ingestionPolicy: "eligible",
          type: "TaskCancelled",
          payload: {},
        },
        "cancelled",
      );
      return task;
    },
    "stopped",
    ["done", "failed", "working"],
  ],
  "a request whose Cancel is on its way": [
    ({ ask, ledger, database }) => {
      const task = ask();
      database.run("UPDATE task_dispatches SET state = 'active'");
      ledger.commitCommand({
        protocolVersion: 1,
        sessionId: SESSION,
        provider: "openai",
        connectionEpoch: epochOf(ledger, SESSION),
        eventId: "stop",
        commandId: "stop",
        taskId: task.id,
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "TaskCancel",
        payload: {},
      });
      return task;
    },
    "stopped",
    ["done", "failed", "asked"],
  ],
  "a request that asks them something": [
    ({ ask, ledger, database }) => {
      const task = ask();
      database.run("UPDATE task_dispatches SET state = 'active'");
      ledger.appendEvent(SESSION, epochOf(ledger, SESSION), {
        eventId: "question",
        source: "operator",
        ingestionPolicy: "eligible",
        taskId: task.id,
        type: "TaskQuestion",
        payload: {
          questionId: "size",
          prompt: "Which size?",
          questions: [{ header: "Size", question: "Which size?", options: [] }],
        },
      });
      return task;
    },
    "waiting",
    ["working", "done"],
  ],
  "a helper whose card is up": [
    (here) => {
      const finish = answered(here);
      const [task] = here.all().flatMap(({ work }) => work) as [Work];
      here.help("writes", task);
      here.ledger.subagents.noteOwnerCard("writes", SESSION, {
        id: "card",
        plugin: "mail",
        tool: "send",
        sendsMessage: true,
        at: new Date().toISOString(),
        state: "waiting",
      });
      return finish();
    },
    "waiting",
    ["working", "done"],
  ],
  "a helper that failed after the answer": [
    (here) => {
      const finish = answered(here);
      const [task] = here.all().flatMap(({ work }) => work) as [Work];
      here.help("breaks", task);
      finish();
      clock(9);
      here.ledger.subagents.updateStatus("breaks", "failed");
      return task;
    },
    "failed",
    ["done", "stopped", "working"],
  ],
  "a coding job without the request that wrote to it, while its end is awaited": [
    (here) => {
      const task = answered(here)();
      here.code("codes", task);
      awaitCodingEnd(here.database, { job_id: "codes", session_id: SESSION });
      return task;
    },
    "working",
    ["done", "asked", "stopped"],
  ],
  "a coding job with a question": [
    (here) => {
      awaitCodingEnd(here.database, { job_id: "codes", session_id: SESSION });
      return asksInCode(here);
    },
    "waiting",
    ["working", "done"],
  ],
  "a coding job with a question that outlasts its run": [
    asksInCode,
    "waiting",
    ["working", "done"],
  ],
  "a coding job that is done": [
    (here) => {
      const task = answered(here)();
      const job = here.code("codes", task);
      clock(20);
      here.endCoding(job, { state: "done", text: "It is built" });
      shows(here, "coding:codes:run", "finished");
      return task;
    },
    "done",
    ["failed", "stopped", "working"],
  ],
  "a coding job that broke": [
    (here) => {
      const task = answered(here)();
      const job = here.code("codes", task);
      clock(20);
      here.endCoding(job, { state: "failed", text: "It broke" });
      shows(here, "coding:codes:run", "failed");
      return task;
    },
    "failed",
    ["done", "working"],
  ],
  "a coding job that was stopped after the answer": [
    (here) => {
      const task = answered(here)();
      here.code("codes", task);
      clock(20);
      here.database.run("UPDATE coding_worker_jobs SET state = 'stopped'");
      shows(here, "coding:codes:stopped");
      return task;
    },
    "stopped",
    ["done", "failed", "working"],
  ],
  "a coding job that was closed after it had finished": [
    (here) => {
      const task = answered(here)();
      const job = here.code("codes", task);
      clock(20);
      here.endCoding(job, { state: "done", text: "It is built" });
      shows(here, "coding:codes:run", "finished");
      here.database.run("UPDATE coding_worker_jobs SET state = 'stopped'");
      return task;
    },
    "done",
    ["failed", "working"],
  ],
  "a helper that waits with one card and has another ready": [
    (here) => {
      const task = answered(here)();
      const helper = here.help("reads", task);
      for (const [id, state] of [
        ["first", "waiting"],
        ["next", "queued"],
      ] as const)
        here.ledger.subagents.noteOwnerCard(helper.id, SESSION, {
          id,
          plugin: "mail",
          tool: "send",
          sendsMessage: true,
          at: new Date().toISOString(),
          state,
        });
      return task;
    },
    "waiting",
    ["working", "done"],
  ],
  "a call for a goal that asks them something": [
    (here) => {
      const goal = here.pursue();
      here.database.run(
        `INSERT INTO objective_bookings (attempt, objective, grant_id, contact, destination, booking, state)
         VALUES ('calls', ?, 'grant', 1, '+34900111222', 1, 'open')`,
        [goal.id],
      );
      here.phone("calls", "awaiting_owner_input");
      return goal;
    },
    "waiting",
    ["working", "done"],
  ],
  "a phone call that nobody answered": [
    (here) => {
      const task = answered(here)();
      here.phone("calls", "active", task);
      clock(20);
      here.ledger.phoneErrands.updateErrand("calls", { state: "unanswered" });
      return task;
    },
    "failed",
    ["done", "stopped", "working"],
  ],
  "a phone call that settled a part": [
    (here) => {
      const task = answered(here)();
      here.phone("calls", "partial", task);
      return task;
    },
    "waiting",
    ["done", "failed", "working"],
  ],
  "a goal that goes on": [(here) => here.pursue(), "working", ["waiting", "done", "failed"]],
  "a goal that goes on in another one": [
    ({ ledger, pursue }) => {
      const [from, into] = [pursue(), pursue()].map(({ id }) => ({
        id,
        expectedRevision: ledger.objectives.read(id)!.revision,
      })) as [{ id: string; expectedRevision: number }, { id: string; expectedRevision: number }];
      expect(ledger.objectives.merge({ from, into }, { by: "user" })).toMatchObject({ ok: true });
      return { kind: "objective", id: from.id };
    },
    "working",
    ["waiting", "done", "stopped"],
  ],
  "a goal that is over": [
    ({ ledger, pursue }) => {
      const goal = pursue();
      const { revision } = ledger.objectives.read(goal.id)!;
      const result = { text: "Bought" };
      ledger.objectives.end(
        goal.id,
        { expectedRevision: revision, state: "done", result },
        { by: "user" },
      );
      return goal;
    },
    "done",
    ["failed", "stopped", "working"],
  ],
};

for (const [name, [prepare, right, wrong]] of Object.entries(SHOWN))
  describe(name, () => {
    test(`is ${right}`, () => {
      const here = world();
      const work = prepare(here);
      expect(here.stateOf(work)).toEqual([right]);
      expect(compareRecorded(here.ledger)).toMatchObject({ differences: [], toRead: [] });
    });
    for (const state of wrong)
      test(`is not ${state}`, () => {
        const here = world();
        claim(here.ledger, prepare(here), state);
        const { differences } = compareRecorded(here.ledger);
        expect(differences).toContainEqual(expect.stringContaining(` is ${state}, with `));
      });
  });

/** One request with a piece of work of each kind, and a second one. */
function full() {
  const here = world();
  const [one, two] = [here.ask(), here.ask({ heard: ["voice:two"] })];
  here.answer(here.turnOf(here.help("reads", one), one));
  here.code("codes", one);
  awaitCodingEnd(here.database, { job_id: "codes", session_id: SESSION });
  here.remind(one);
  here.pursue(one);
  here.phone("calls", "active", one);
  shows(here, "coding:codes:run", "finished");
  shows(here, `job:${one.id}:7`, "finished");
  here.ledger.phoneErrands.upsertInboxItem({
    ...here.ledger.phoneErrands.unreadInboxItem(`job:${one.id}:7`)!,
    itemId: crypto.randomUUID(),
    dedupeKey: "phone-inbox:calls",
    kind: "errand_update",
    errandId: "calls",
  });
  const idOf = (work: Work) => here.requests.of(work)[0]!.id;
  return { ...here, ids: [idOf(one), idOf(two)] as const, one, two };
}

/** Two requests that had the same coding job, the first of which has its end. */
function sharesJob(here: World) {
  const { ask, finish, code, endCoding, database } = here;
  clock(0);
  const [first, later] = [ask(), ask()];
  const job = code("codes", first);
  finish(first, "I handed it over");
  clock(5);
  endCoding(job, { state: "done", text: "It is built" });
  shows(here, "coding:codes:one", "finished");
  clock(10);
  // This one was only written then.
  database.run("UPDATE task_dispatches SET created_at = ? WHERE task_id = ?", [
    new Date().toISOString(),
    later.id,
  ]);
  linkWork(database, { sessionId: SESSION, kind: "t3_thread", refId: "thread-codes" }, [later.id]);
  noteWork(database, job);
  database.run("UPDATE coding_worker_jobs SET send_task = ?", [commandOf(later)]);
  finish(later, "I passed it on");
  clock(20);
  return { first, later, job };
}

test("a coding job that was stopped for a later request only", () => {
  const here = world();
  const { first, later, job } = sharesJob(here);
  here.endCoding(job, { state: "stopped" });
  here.database.run("UPDATE coding_worker_jobs SET state = 'stopped'");
  expect([first, later].map(here.stateOf)).toEqual([["done"], ["stopped"]]);
  expect(compareRecorded(here.ledger)).toMatchObject({ differences: [], toRead: [] });
  claim(here.ledger, first, "stopped");
  expect(compareRecorded(here.ledger).differences).toHaveLength(1);
});

test("a coding job whose second end is only that of a later request", () => {
  const here = world();
  const { first, later, job } = sharesJob(here);
  here.endCoding(job, { state: "failed", text: "It broke" });
  shows(here, "coding:codes:two", "failed");
  expect([first, later].map(here.stateOf)).toEqual([["done"], ["failed"]]);
  expect(compareRecorded(here.ledger)).toMatchObject({ differences: [], toRead: [] });
  claim(here.ledger, first, "failed");
  expect(compareRecorded(here.ledger).differences).toHaveLength(1);
});

test("a helper that was stopped for one request, and cut off at the next", () => {
  const { ask, finish, help, turnOf, ledger, database, stateOf } = world();
  clock(0);
  const [one, two] = [ask(), ask()];
  const helper = help("reads", one);
  for (const [index, task] of [one, two].entries()) {
    const run = turnOf(helper, task);
    clock(index * 10 + 1);
    finish(task, "I am on it");
    // Both are filed like that, and only the state of the helper tells them apart.
    database.run(
      "UPDATE brain_worker_runs SET state = 'cancelled', finished_at = ? WHERE seq = ?",
      [clock(index * 10 + 5), run],
    );
  }
  ledger.subagents.updateStatus("reads", "interrupted");
  expect([one, two].map(stateOf)).toEqual([["stopped"], ["failed"]]);
  expect(compareRecorded(ledger).differences).toEqual([]);
});

test("a helper at work next to one of the same name that has finished", () => {
  const { ask, finish, help, turnOf, answer, ledger, stateOf } = world();
  clock(0);
  const [one, two] = [ask(), ask()];
  const [first, second] = [help("first", one), help("second", two)];
  answer(turnOf(first, one));
  ledger.subagents.updateStatus("first", "idle");
  turnOf(second, two);
  for (const task of [one, two]) finish(task, "I am on it");
  expect([one, two].map(stateOf)).toEqual([["done"], ["working"]]);
  expect(compareRecorded(ledger).differences).toEqual([]);
});

test("a request that was answered while the stop of its coding job is on its way", () => {
  const here = world();
  const finish = answered(here);
  const task = here.requests.open()[0]!.work[0]!;
  const job = here.code("codes", task);
  here.endCoding(job, { state: "stopped", text: "It was not needed" });
  here.database.run("UPDATE coding_worker_jobs SET state = 'cancelling'");
  finish("It works already");
  expect(here.stateOf(task)).toEqual(["done"]);
  expect(compareRecorded(here.ledger).differences).toEqual([]);
});

test("a coding job that has no thread yet is shown on its own, and is on the list with its request", () => {
  const { ask, code, ledger, database } = world();
  code("codes", ask(), "launching");
  database.run("DELETE FROM request_events WHERE ref_kind = 'coding'");
  const missing = compareRecorded(ledger).differences;
  expect(missing).toContainEqual(expect.stringContaining("on 0 entries"));
  database.run("UPDATE coding_worker_jobs SET thread_id = NULL");
  expect(compareRecorded(ledger).differences).toEqual([]);
});

/** What the daemon notes of the words of `message`, which a worker has for these requests. */
function passOn(
  { database, requests }: World,
  message: Work,
  to: Work,
  type: "change" | "stop",
  ...tasks: [Work, ...Work[]]
) {
  const [id, ...others] = tasks.map((task) => requests.of(task)[0]!.id);
  const about = { to, turn: `accepted:${commandOf(message)}` };
  settlePassing(database, notePassing(database, [id!, ...others], about), { id: id!, type });
}

describe("a message that was only passed on", () => {
  test("to a helper, which is at work for the request that it changes", () => {
    const here = world();
    const { ask, finish, help, turnOf, answer, ledger, stateOf } = here;
    clock(0);
    const [task, message] = [ask(), ask()];
    const helper = help("reads", task);
    answer(turnOf(helper, task));
    clock(1);
    const run = turnOf(helper, message);
    passOn(here, message, helper, "change", task);
    for (const each of [task, message]) finish(each, "I am on it");
    expect([task, message].map(stateOf)).toEqual([["working"], ["done"]]);
    expect(compareRecorded(ledger).differences).toEqual([]);

    clock(2);
    answer(run, "It is red");
    ledger.subagents.updateStatus("reads", "idle");
    expect([task, message].map(stateOf)).toEqual([["done"], ["done"]]);
    expect(compareRecorded(ledger)).toMatchObject({ differences: [], toRead: [] });
  });

  test("to a helper that goes on for one request and not for the other", () => {
    const here = world();
    const { ask, finish, help, turnOf, answer, ledger, stateOf } = here;
    clock(0);
    const [off, on, message] = [ask(), ask(), ask()];
    const helper = help("reads", off, on);
    for (const task of [off, on]) answer(turnOf(helper, task));
    clock(1);
    const run = turnOf(helper, message);
    passOn(here, message, helper, "stop", off, on);
    for (const each of [off, on, message]) finish(each, "I am on it");
    expect([off, on, message].map(stateOf)).toEqual([["stopped"], ["working"], ["done"]]);
    expect(compareRecorded(ledger).differences).toEqual([]);

    clock(2);
    answer(run, "It is red");
    ledger.subagents.updateStatus("reads", "idle");
    expect([off, on].map(stateOf)).toEqual([["stopped"], ["done"]]);
    expect(compareRecorded(ledger).differences).toEqual([]);
    claim(ledger, on, "stopped");
    expect(compareRecorded(ledger).differences).toHaveLength(1);
  });

  test("to a coding job", () => {
    const here = world();
    const { ask, finish, code, ledger, database, stateOf } = here;
    clock(0);
    const [task, message] = [ask(), ask()];
    const job = code("codes", task);
    clock(1);
    linkWork(database, { sessionId: SESSION, kind: "t3_thread", refId: "thread-codes" }, [
      message.id,
    ]);
    noteWork(database, job);
    database.run("UPDATE coding_worker_jobs SET send_task = ?", [commandOf(message)]);
    awaitCodingEnd(database, { job_id: job.id, session_id: SESSION });
    passOn(here, message, job, "change", task);
    for (const each of [task, message]) finish(each, "I am on it");
    expect([task, message].map(stateOf)).toEqual([["working"], ["done"]]);
    expect(compareRecorded(ledger).differences).toEqual([]);
  });
});

describe("work that is missing or in two places", () => {
  test("nothing is, as the daemon writes it", () => {
    const { ledger, database } = full();
    for (const key of ["post:hello", "wa-1"])
      database.run(
        `INSERT INTO phone_inbox_items (item_id, dedupe_key, kind, priority, state, session_id,
           payload_json, created_at, updated_at, expires_at)
         SELECT ?1, ?1, kind, priority, state, session_id, payload_json, created_at, updated_at,
           expires_at FROM phone_inbox_items LIMIT 1`,
        [key],
      );
    const { counts, differences } = compareRecorded(ledger);
    expect(differences).toEqual([]);
    // What belongs to no request is counted, so that a new kind of row does not go by unseen.
    expect(counts).toContain(
      "3 coding; 1 errand; 1 post, of no request; 2 task; 1 wa, of no request",
    );
  });

  test.each(["task", "helper", "coding", "reminder", "objective", "errand"])(
    "a %s that is on no entry",
    (kind) => {
      const { ledger, database } = full();
      database.run("DELETE FROM request_events WHERE type = 'work' AND ref_kind = ?", [kind]);
      const { differences } = compareRecorded(ledger);
      expect(differences).toContainEqual(expect.stringMatching(`^${kind} .* is on no entry$`));
      const rows = differences.filter((one) => /^(?:alert|inbox) .* is on 0 entries$/u.test(one));
      const expected: Record<string, number> = { coding: 3, task: 2, errand: 1 };
      expect({ kind, rows: rows.length }).toEqual({ kind, rows: expected[kind] ?? 0 });
    },
  );

  test.each(["task", "helper", "coding", "reminder", "objective", "errand"])(
    "a %s that is on the entry of another request too",
    (kind) => {
      const { ledger, database, ids } = full();
      database.run(
        `INSERT INTO request_events (request_id, type, ref_kind, ref_id, ref_session, created_at)
         SELECT ?, 'work', ref_kind, ref_id, ref_session, created_at FROM request_events
         WHERE type = 'work' AND ref_kind = ? AND request_id = ?`,
        [ids[1], kind, ids[0]],
      );
      expect(compareRecorded(ledger).differences).toContainEqual(
        expect.stringMatching(`^${kind} .* is on 2 entries`),
      );
    },
  );

  test("a helper that a second request instructed, and that is only on the first", () => {
    const here = full();
    const { ledger, database, ids, two, turnOf } = here;
    turnOf({ kind: "helper", id: "reads" }, two);
    expect(compareRecorded(ledger).differences).toEqual([]);
    database.run("DELETE FROM request_events WHERE ref_kind = 'helper' AND request_id = ?", [
      ids[1],
    ]);
    expect(compareRecorded(ledger).differences).toContain(
      "helper reads is on 1 entries, and was instructed for 2",
    );
  });

  test("two entries of the same words", () => {
    const { ledger, database, ids } = full();
    const [typed, spoken] = ids;
    database.run("DELETE FROM request_events WHERE request_id = ? AND type = 'asked'", [typed]);
    database.run(
      `INSERT INTO request_events (request_id, type, ref_kind, ref_id, ref_session, created_at)
       SELECT ?, type, ref_kind, ref_id, ref_session, created_at FROM request_events
       WHERE request_id = ? AND type = 'asked'`,
      [typed, spoken],
    );
    expect(compareRecorded(ledger).differences).toContain(
      `entries ${typed} and ${spoken} are of the same words`,
    );
  });
});

describe("what only a reader can tell is shown to one", () => {
  test("a request that is done although a part of it had failed", () => {
    const here = world();
    const finish = answered(here, 9);
    const [task] = here.all().flatMap(({ work }) => work) as [Work];
    here.help("breaks", task);
    clock(3);
    here.ledger.subagents.updateStatus("breaks", "failed");
    finish("It is blue all the same");
    const { differences, toRead } = compareRecorded(here.ledger);
    expect(differences).toEqual([]);
    expect(toRead).toEqual([expect.stringContaining("helper breaks failed")]);
  });

  test("an answer that the inbox takes for a question", () => {
    const here = world();
    const task = answered(here)("Which one do you mean?");
    shows(here, `job:${task.id}:7`, "needs_decision");
    expect(compareRecorded(here.ledger)).toMatchObject({
      differences: [],
      toRead: [expect.stringContaining(`job:${task.id}:7 says needs_decision`)],
    });
  });

  test("a coding job whose end is on no record any more", () => {
    const here = world();
    const task = answered(here)();
    here.code("codes", task);
    noteWork(here.database, { kind: "coding", id: "codes" });
    const { differences, toRead } = compareRecorded(here.ledger);
    expect(differences).toEqual([]);
    expect(toRead).toEqual([expect.stringContaining("nothing shows how coding codes ended")]);
  });
});
