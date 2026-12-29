import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync, rmSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OutgoingMessage, PhoneErrandState } from "@overseer/protocol";
import { awaitCodingEnd } from "./coding-ends.ts";
import { type HeardOnCall, Ledger } from "./ledger.ts";
import { linkWork } from "./main-conversation.ts";
import {
  beginDeletion,
  epochOf,
  exchange,
  reset,
  startSession,
} from "./main-conversation-fixture.ts";
import type { RequestState, Work } from "./request-work.ts";
import { migrateRequests, noteGone, noteMade, noteWork } from "./requests.ts";
import { WorkerResultStore } from "./worker-results.ts";

const SESSION = "monday";
const BRIEF = {
  goal: "Book a visit",
  venueName: "Vet",
  phoneNumber: "+34900111222",
  targetLanguage: "en",
  personaId: "kate-public",
  personaDisplayName: "Kate",
  orderOrDetails: "Any morning",
  officialBusiness: false,
  clientNameForExternalParty: "Alex",
} as const;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

function world(path = ":memory:") {
  const ledger = new Ledger(path);
  cleanups.push(() => ledger.close());
  startSession(ledger, SESSION);
  return on(ledger);
}

const commandOf = ({ id }: Work) => id.slice("task-".length);

/** What the daemon does for a request, through the functions with which it does it. */
function on(ledger: Ledger) {
  const { database, requests } = ledger;
  let count = 0;

  /** Commits a request and returns its task. A typed one has no `heard`. */
  function ask({
    id = `ask-${++count}`,
    heard,
    isCallers = false,
    repeats,
    queued = true,
    sessionId = SESSION,
  }: {
    id?: string;
    heard?: string[];
    isCallers?: boolean;
    repeats?: string;
    queued?: boolean;
    sessionId?: string;
  } = {}): Work {
    const taskId = `task-${id}`;
    const isSpoken = heard !== undefined;
    ledger.commitCommand(
      {
        protocolVersion: 1,
        sessionId,
        provider: "openai",
        connectionEpoch: epochOf(ledger, sessionId),
        eventId: `event-${id}`,
        commandId: id,
        taskId,
        source: isSpoken ? "openai" : "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "TaskSteer",
        payload: {
          instruction: "Look it up",
          ...(isCallers && { includeTranscriptTail: false }),
          ...(repeats && { repeats }),
        },
      },
      () => [
        {
          eventId: `accepted:${id}`,
          source: "operator",
          ingestionPolicy: "eligible",
          taskId,
          type: "TaskAccepted",
          payload: { title: id },
        },
      ],
      undefined,
      undefined,
      undefined,
      { queued, ...(heard && { heard: { turns: heard } as HeardOnCall }) },
    );
    return { kind: "task", id: taskId, sessionId };
  }
  const generation = () => ledger.operatorGeneration(SESSION)!.threadGeneration;

  const helpers = new WorkerResultStore(database);
  function help(agentId: string, ...tasks: Work[]): Work {
    ledger.subagents.create({
      agentId,
      voiceSessionId: SESSION,
      threadGeneration: generation(),
      taskName: agentId,
      agentType: "general",
      plugins: [],
      model: { instanceId: "test", model: "test-model", options: [] },
      ...(tasks[0] && { taskId: tasks[0].id }),
    });
    ledger.subagents.updateStatus(agentId, "running");
    return { kind: "helper", id: agentId };
  }
  const turnOf = ({ id: agentId }: Work, task: Work) => {
    ledger.subagents.contribute(
      { voiceSessionId: SESSION, threadGeneration: generation(), agentId },
      task.id,
    );
    return helpers.begin(
      { agentId, voiceSessionId: SESSION, threadGeneration: generation() },
      { taskId: task.id },
    );
  };
  const answer = (seq: number, outcome: "answered" | "empty" = "answered") =>
    helpers.file(seq, { outcome, decision: "It is blue", reference: "the shed" }, []);

  function code(id: string, task: Work, state = "open"): Work {
    database.run(
      `INSERT INTO coding_worker_jobs (job_id, session_id, thread_generation, namespace, project_id,
         instance_id, model, thread_id, state, created_at)
       VALUES (?, ?, ?, 'local', 'project', 'test', 'test-model', ?, ?, ?)`,
      [id, SESSION, generation(), `thread-${id}`, state, Date.now()],
    );
    linkWork(database, { sessionId: SESSION, kind: "t3_thread", refId: `thread-${id}` }, [task.id]);
    noteWork(database, { kind: "coding", id });
    return { kind: "coding", id };
  }

  /** `by` names the command of the request that saves it. Calls had another prefix for that. */
  function remind(by?: Work, prefix = "request"): Work {
    const { reminder } = ledger.reminders.create(
      {
        title: "Water the basil",
        dueAt: "2099-01-03T18:00:00Z",
        ...(by && { clientRequestId: `${prefix}:${commandOf(by)}:call-1` }),
      },
      Date.now(),
    );
    return { kind: "reminder", id: reminder.id };
  }

  /** Without a request, one that is from before the tasks of this ledger. */
  function pursue(by?: Work): Work {
    const goal = "Find a used bike";
    const id = by?.id ?? exchange(ledger, SESSION, goal, "I will keep looking.");
    const made = ledger.objectives.create(
      { title: "Bike", goal, seenOpen: [], next: { kind: "wake" } },
      { by: "kate", turn: { sessionId: SESSION, id }, sources: [] },
    );
    if (!made.ok) throw new Error(made.reason);
    return { kind: "objective", id: made.objective.id };
  }

  function phone(errandId: string, state: PhoneErrandState, by?: Work, session = SESSION): Work {
    ledger.phoneErrands.createErrand({
      errandId,
      originatingSessionId: session,
      venueName: "Vet",
      normalizedPhone: "+34900111222",
      goal: "Book a visit",
      state,
      ...(by && { brief: { ...BRIEF, originatingTaskId: by.id } }),
    });
    return { kind: "errand", id: errandId };
  }

  const all = () =>
    database
      .query<{ id: string }, []>("SELECT request_id AS id FROM requests ORDER BY rowid")
      .all()
      .map(({ id }) => requests.get(id)!);
  const stateOf = (work: Work) => requests.of(work).map(({ state }) => state);
  return {
    ledger,
    database,
    requests,
    ask,
    help,
    turnOf,
    answer,
    code,
    remind,
    pursue,
    phone,
    all,
    stateOf,
  };
}

describe("each kind of work makes one entry", () => {
  test("a request that was typed", () => {
    const { ask, all } = world();
    const task = ask({ id: "typed" });
    expect(all()).toEqual([
      {
        id: expect.any(String),
        sessionId: SESSION,
        turns: ["accepted:typed"],
        line: "chat",
        isVerified: true,
        createdAt: expect.any(String),
        state: "asked",
        work: [task],
        made: [],
      },
    ]);
  });

  test("a request from a call, with the turns it was heard in", () => {
    const { ask, all } = world();
    ask({ heard: ["voice:one", "voice:two"] });
    expect(all()).toMatchObject([{ turns: ["voice:one", "voice:two"], line: "call" }]);
  });

  test("what is started for a request joins its entry", () => {
    const { ask, help, code, remind, pursue, phone, all } = world();
    const task = ask();
    const work = [
      help("reads", task),
      code("codes", task),
      remind(task),
      pursue(task),
      phone("calls", "active", task),
    ];
    expect(all().map((entry) => entry.work)).toEqual([[task, ...work]]);
  });

  test("what nobody asked for in a conversation makes its own", () => {
    const { remind, phone, all } = world();
    const work = [remind(), phone("calls", "active", undefined, "long-gone")];
    expect(all().map((entry) => entry.work)).toEqual(work.map((one) => [one]));
    for (const entry of all()) expect(entry).toMatchObject({ line: "app", turns: [] });
  });

  test("a rehearsed phone call is no request", () => {
    const { ledger, all } = world();
    ledger.phoneErrands.createErrand({
      errandId: "rehearsal",
      originatingSessionId: SESSION,
      venueName: "Vet",
      normalizedPhone: "+34900111222",
      goal: "Book a visit",
      state: "active",
      brief: { ...BRIEF, rehearsal: true },
    });
    expect(all()).toEqual([]);
  });
});

describe("two tasks for one request", () => {
  test("the same words of a call handed over twice", () => {
    const { ask, all } = world();
    const first = ask({ heard: ["voice:one", "voice:two"] });
    const again = ask({ heard: ["voice:two"] });
    expect(all().map((entry) => entry.work)).toEqual([[first, again]]);
  });

  test("new words make another one, although some were heard before", () => {
    const { ask, all } = world();
    const first = ask({ heard: ["voice:one"] });
    const other = ask({ heard: ["voice:one", "voice:two"] });
    expect(all().map((entry) => entry.work)).toEqual([[first], [other]]);
  });

  test("the same message sent once more", () => {
    const { ask, ledger, all } = world();
    const first = ask({ queued: false });
    ledger.claimTaskDispatch(commandOf(first));
    ledger.appendTaskEvent(
      commandOf(first),
      {
        eventId: "lost",
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskFailed",
        payload: {
          code: "provider_unavailable",
          message: "The provider was not there",
          retryable: true,
          sendAgain: "safe",
        },
      },
      "failed",
    );
    const again = ask({ repeats: first.id });
    expect(all().map((entry) => entry.work)).toEqual([[first, again]]);
  });

  test("a helper that goes on for a second request is on both, and stands on each for itself", () => {
    const { ask, help, turnOf, answer, requests, database } = world();
    const [one, two] = [ask(), ask()];
    const helper = help("reads", one);
    answer(turnOf(helper, one));
    turnOf(helper, two);
    database.run("UPDATE task_dispatches SET state = 'completed'");

    expect(requests.of(helper).map(({ work }) => work)).toEqual([
      [one, helper],
      [two, helper],
    ]);
    expect(requests.of(helper).map(({ state }) => state)).toEqual(["done", "working"]);
  });
});

describe("an entry stands as its work does", () => {
  const TASKS = {
    pending: "asked",
    dispatching: "working",
    active: "working",
    indeterminate: "working",
    completed: "done",
    failed: "failed",
    cancelled: "stopped",
  } as const;
  for (const [state, expected] of Object.entries(TASKS))
    test(`a task that is ${state}`, () => {
      const { ask, database, stateOf } = world();
      const task = ask();
      database.run("UPDATE task_dispatches SET state = ?", [state]);
      expect(stateOf(task)).toEqual([expected]);
    });

  const ERRANDS: Record<PhoneErrandState, RequestState> = {
    pending_dial: "working",
    dialing: "working",
    active: "working",
    awaiting_venue_callback: "working",
    scheduled_retry: "working",
    awaiting_owner_input: "waiting",
    confirmed: "done",
    partial: "done",
    declined: "done",
    uncertain: "done",
    unanswered: "failed",
    failed: "failed",
    cancelled: "stopped",
  };
  for (const [state, expected] of Object.entries(ERRANDS))
    test(`a phone call that is ${state}`, () => {
      const { phone, stateOf } = world();
      expect(stateOf(phone("calls", state as PhoneErrandState))).toEqual([expected]);
    });

  const JOBS = {
    launching: "working",
    open: "done",
    cancelling: "stopped",
    stopped: "stopped",
    manual: "failed",
  } as const;
  for (const [state, expected] of Object.entries(JOBS))
    test(`a coding job that is ${state}, once its request is answered`, () => {
      const { ask, code, database, stateOf } = world();
      const job = code("codes", ask(), state);
      database.run("UPDATE task_dispatches SET state = 'completed', completed_at = '2026-01-01'");
      expect(stateOf(job)).toEqual([expected]);
    });

  test("a coding job works for as long as its end has not come", () => {
    const { ask, code, database, stateOf } = world();
    const job = code("codes", ask());
    database.run("UPDATE task_dispatches SET state = 'completed'");
    awaitCodingEnd(database, { job_id: job.id, session_id: SESSION });
    expect(stateOf(job)).toEqual(["working"]);
  });

  test("a coding job that asks them something waits, until it is answered or its goal ends", () => {
    const { ask, code, database, stateOf } = world();
    const job = code("codes", ask());
    database.run("UPDATE task_dispatches SET state = 'completed'");
    awaitCodingEnd(database, { job_id: job.id, session_id: SESSION });
    database.run("INSERT INTO coding_questions VALUES ('key', ?, 'request', 'Which color?')", [
      job.id,
    ]);
    expect(stateOf(job)).toEqual(["waiting"]);
    database.run("UPDATE coding_questions SET content = ''");
    expect(stateOf(job)).toEqual(["working"]);
    database.run(
      "INSERT INTO coding_job_starts (job_id, task, started_from, stopping) VALUES (?, '', 'goal', 1)",
      [job.id],
    );
    expect(stateOf(job)).toEqual(["stopped"]);
  });

  test("a coding job that a request on another device writes to is on that one too", () => {
    const { ask, code, ledger, database, requests } = world();
    const first = ask();
    const job = code("codes", first);
    startSession(ledger, "kitchen");
    const second = ask({ sessionId: "kitchen" });
    database.run("UPDATE coding_worker_jobs SET send_task = ?", [commandOf(second)]);
    noteWork(database, job);
    expect(requests.of(job)).toMatchObject([
      { sessionId: SESSION, work: [first, job] },
      { sessionId: "kitchen", work: [second, job] },
    ]);
  });

  test("a helper that is still at work keeps it open after the answer", () => {
    const { ask, help, database, ledger, stateOf } = world();
    const helper = help("reads", ask());
    database.run("UPDATE task_dispatches SET state = 'completed'");
    expect(stateOf(helper)).toEqual(["working"]);
    // Until its card is up, that of another request comes first.
    const states = (["queued", "waiting"] as const).map((state) => {
      ledger.subagents.noteOwnerCard("reads", SESSION, {
        id: "card",
        plugin: "mail",
        tool: "send",
        sendsMessage: true,
        at: new Date().toISOString(),
        state,
      });
      return stateOf(helper);
    });
    expect(states).toEqual([["working"], ["waiting"]]);
  });

  test("a card that only the running daemon knows of", () => {
    const { ask, database, requests } = world();
    const task = ask();
    database.run("UPDATE task_dispatches SET state = 'active'");
    const isWaiting = (sessionId: string, taskId: string) =>
      sessionId === SESSION && taskId === task.id;
    expect(requests.of(task, { isWaiting })).toMatchObject([{ state: "waiting" }]);
  });

  test("an objective from its first wake to its end", () => {
    const { pursue, ledger, stateOf } = world();
    const objective = pursue();
    const { objectives } = ledger;
    const revision = () => ({ expectedRevision: objectives.read(objective.id)!.revision });
    const stands = [stateOf(objective)];
    const next = { kind: "waiting", for: "owner", text: "Which size?" } as const;
    expect(objectives.update(objective.id, { ...revision(), next }, { by: "user" })).toMatchObject({
      ok: true,
    });
    stands.push(stateOf(objective));
    const result = { text: "Bought" };
    expect(
      objectives.end(objective.id, { ...revision(), state: "done", result }, { by: "user" }),
    ).toMatchObject({ ok: true });
    stands.push(stateOf(objective));
    expect(stands).toEqual([["working"], ["waiting"], ["done"]]);
  });

  test("a reminder is done once it is set, and does not say how its request ended", () => {
    const { ask, remind, database, stateOf, requests } = world();
    const alone = remind();
    expect(stateOf(alone)).toEqual(["done"]);
    const task = ask();
    remind(task);
    database.run("UPDATE task_dispatches SET state = 'failed', completed_at = '2026-01-01'");
    expect(stateOf(task)).toEqual(["failed"]);
    expect(requests.open()).toEqual([]);
  });
});

test("a reminder from a call before v16.5.2 is on the request that saved it", () => {
  const { ask, remind, ledger, requests } = world();
  const task = ask();
  const reminder = remind(task, "voice");
  expect(requests.of(reminder)).toMatchObject([{ work: [task, reminder] }]);
  ledger.reminders.cancel(reminder.id, Date.now());
  expect(requests.of(reminder)).toMatchObject([{ work: [task, reminder] }]);
});

test("the open ones are the owner's, oldest first, until they are over", () => {
  const { ask, database, requests } = world();
  const [first, callers, second] = [ask(), ask({ heard: [], isCallers: true }), ask()];
  const open = () => requests.open().flatMap(({ work }) => work);
  expect(open()).toEqual([first, second]);
  expect(requests.of(callers)).toMatchObject([{ isVerified: false }]);
  database.run("UPDATE task_dispatches SET state = 'completed' WHERE task_id = ?", [first.id]);
  expect(open()).toEqual([second]);
});

const says = (text: string): OutgoingMessage => ({
  kind: "chat",
  service: "Messenger",
  recipient: { kind: "person", name: "Nora" },
  text,
  attachments: [],
  hiddenCharacters: false,
});

describe("made", () => {
  test("a reminder, a rule and a draft stand until each is gone", () => {
    const { ask, remind, ledger, database, requests } = world();
    const task = ask();
    const reminder = remind(task);
    const { instructions } = ledger.standingInstructions.change(
      { action: "add", text: "Use metric." },
      "owner",
    );
    const { id, revision } = instructions[0]!;
    const rule = { kind: "rule", id } as const;
    const draft = { kind: "draft", plugin: "mail", id: "draft-1" } as const;
    noteMade(database, task, rule);
    noteMade(database, task, draft);
    const made = () => requests.of(task)[0]!.made;
    expect(made()).toEqual([
      {
        kind: "reminder",
        id: reminder.id,
        stands: true,
        title: "Water the basil",
        dueAt: "2099-01-03T18:00:00.000Z",
      },
      { ...rule, stands: true, text: "Use metric." },
      { ...draft, stands: true },
    ]);

    ledger.reminders.cancel(reminder.id, Date.now());
    ledger.standingInstructions.change({ action: "delete", id, revision }, "owner");
    noteGone(database, draft);
    expect(made().map(({ stands }) => stands)).toEqual([false, false, false]);
    noteMade(database, task, draft);
    expect(made().at(-1)).toEqual({ ...draft, stands: true });
  });

  test("a draft that was changed more than once has its last words, whoever changed it", () => {
    const { ask, database, requests } = world();
    const [first, second] = [ask(), ask()];
    const draft = { kind: "draft", plugin: "chat", id: "1" } as const;
    const save = (task: Work, text: string) =>
      noteMade(database, task, { ...draft, message: says(text) });
    const made = () => [first, second].map((task) => requests.of(task)[0]!.made);
    save(first, "At eight");
    save(first, "At nine");
    expect(made()).toEqual([[{ ...draft, stands: true, message: says("At nine") }], []]);
    save(second, "At ten");
    const now = { ...draft, stands: true, message: says("At ten") };
    expect(made()).toEqual([[now], [now]]);

    // Once it is sent, those are the words that went out.
    noteGone(database, draft);
    const sent = { ...now, stands: false };
    expect(made()).toEqual([[sent], [sent]]);
    // It was saved again, and what it says now could not be read. The old words are not those.
    noteMade(database, first, draft);
    expect(made()[0]).toEqual([{ ...draft, stands: true }]);
  });

  test("a reminder has its present time, or when it went off, and is called off only by them", () => {
    const { ask, remind, ledger, requests } = world();
    const [task, other] = [ask(), ask()];
    const [reminder, dropped] = [remind(task), remind(other)];
    const made = (of: Work) => requests.of(of)[0]!.made;
    const dueAt = "2099-01-03T19:30:00.000Z";
    const due = Date.parse(dueAt);
    ledger.reminders.update(reminder.id, { revision: 1, dueAt: due }, Date.now());
    expect(made(task)).toMatchObject([{ stands: true, dueAt }]);
    expect(made(task)[0]).not.toHaveProperty("wentOffAt");

    ledger.reminders.cancel(dropped.id, Date.now());
    expect(made(other)).toEqual([
      { kind: "reminder", id: dropped.id, stands: false, title: "Water the basil" },
    ]);
    expect(ledger.reminders.fireDue(due, due - 1)).toHaveLength(1);
    expect(made(task)).toEqual([
      {
        kind: "reminder",
        id: reminder.id,
        stands: false,
        title: "Water the basil",
        wentOffAt: dueAt,
      },
    ]);
  });

  test("a draft of another plugin by the same ID is another one", () => {
    const { ask, database, requests } = world();
    const task = ask();
    for (const plugin of ["mail", "chat"])
      noteMade(database, task, { kind: "draft", plugin, id: "1" });
    noteGone(database, { kind: "draft", plugin: "chat", id: "1" });
    expect(requests.of(task)[0]!.made).toMatchObject([
      { plugin: "mail", stands: true },
      { plugin: "chat", stands: false },
    ]);
  });
});

test("a reading that they have the answer is kept as a reading, and moves nothing", () => {
  const { ask, database, requests } = world();
  const [task, other] = [ask(), ask()];
  const { id, ...before } = requests.of(task)[0]!;
  expect(before).not.toHaveProperty("gotIt");
  const at = new Date().toISOString();
  // Nothing writes one yet.
  database.run(
    `INSERT INTO request_events (request_id, type, ref_kind, ref_id, turn, created_at)
     VALUES (?, 'got_it', 'reading', 'reading-1', 'voice:one', ?)`,
    [id, at],
  );
  const gotIt = { reading: "reading-1", turn: "voice:one", at };
  expect(requests.get(id)).toEqual({ id, ...before, gotIt });
  expect(requests.of(other)[0]).not.toHaveProperty("gotIt");
});

test("where it was looked for, and what could not be read", () => {
  const { ask, help, turnOf, answer, requests, database } = world();
  const [one, two] = [ask(), ask()];
  const helper = help("reads", one);
  const uses = new WorkerResultStore(database);
  const first = turnOf(helper, one);
  uses.noteUse(first, { plugin: "mail" }, "failed");
  uses.noteUse(first, "notes", "worked");
  answer(first);
  const second = turnOf(helper, two);
  uses.noteUse(second, { plugin: "mail" }, "worked");

  const looked = (task: Work) => requests.lookedAt(requests.of(task)[0]!.id);
  expect(looked(one)).toEqual([
    { place: { plugin: "mail" }, state: "unread" },
    { place: "notes", state: "read" },
  ]);
  expect(looked(two)).toEqual([{ place: { plugin: "mail" }, state: "reading" }]);
});

const directory = () => {
  const path = mkdtempSync(join(tmpdir(), "overseer-requests-"));
  cleanups.push(() => rmSync(path, { recursive: true }));
  return path;
};

test("work finds its request without a look through all there is", () => {
  const { database, ask, help, turnOf, code, remind, pursue, phone, requests } = world();
  const query = database.query.bind(database);
  const asked = new Set<string>();
  const spy = spyOn(database, "query").mockImplementation(((sql: string) => {
    asked.add(sql);
    return query(sql);
  }) as typeof database.query);
  ask({ heard: ["voice:one"] });
  const task = ask();
  turnOf(help("reads", task), task);
  code("codes", task);
  remind(task);
  pursue(task);
  phone("calls", "active", task);
  requests.of(task);
  spy.mockRestore();

  const own = [...asked].filter((sql) =>
    /request_events|FROM work_sources|link|again|saved/.test(sql),
  );
  expect(own.length).toBeGreaterThan(5);
  for (const sql of own) {
    const steps = query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all();
    // Nor through all that one conversation asked for.
    const looks = steps.filter(({ detail }) =>
      /^SCAN (task_dispatches|task|request_events|requests|link|work_sources)\b|\(session_id=\?\)/.test(
        detail,
      ),
    );
    expect({ sql, looks }).toEqual({ sql, looks: [] });
  }
});

describe("the list lasts", () => {
  test("a restart in the middle settles it from the receipts of the work", () => {
    const path = join(directory(), "ledger.sqlite");
    const before = world(path);
    const [sent, waits] = [before.ask({ queued: false }), before.ask()];
    before.ledger.claimTaskDispatch(commandOf(sent));
    const entries = before.all();
    expect(entries.map(({ state }) => state)).toEqual(["working", "asked"]);
    before.ledger.close();

    const after = on(new Ledger(path));
    cleanups.push(() => after.ledger.close());
    // Its thread was never made, so it cannot have been sent.
    after.ledger.recoverTaskDispatches();
    expect(after.all().map(({ id, work }) => ({ id, work }))).toEqual(
      entries.map(({ id, work }) => ({ id, work })),
    );
    expect(after.stateOf(sent)).toEqual(["failed"]);
    expect(after.stateOf(waits)).toEqual(["asked"]);
  });

  test("a Reset takes none of it", () => {
    const { ledger, ask, help, database, all } = world();
    const task = ask();
    help("reads", task);
    database.run("UPDATE task_dispatches SET state = 'completed', completed_at = '2026-01-01'");
    const [before] = all();
    expect(before!.state).toBe("working");
    reset(ledger, SESSION);
    // What the helper finds would reach nobody.
    expect(all()).toEqual([{ ...before!, state: "stopped" }]);
  });

  test("a deleted session takes its requests, but not what goes on without it", () => {
    const { ledger, ask, remind, pursue, all } = world();
    startSession(ledger, "tuesday");
    const other = ask({ sessionId: "tuesday" });
    const task = ask();
    ledger.database.run("UPDATE task_dispatches SET state = 'completed'");
    const [reminder, objective] = [remind(task), pursue(task)];
    beginDeletion(ledger, "tuesday", SESSION)();

    const entries = all();
    expect(entries.map(({ work }) => work)).toEqual([[other], [objective], [reminder]]);
    for (const { turns, sessionId, line } of entries.slice(1))
      expect({ turns, sessionId, line }).toEqual({ turns: [], sessionId: undefined, line: "app" });
  });

  test("an old ledger gets an entry for everything that is in it", () => {
    const path = join(directory(), "ledger.sqlite");
    const old = readFileSync(new URL("./ledger-v15.25.1.sqlite.gz", import.meta.url));
    writeFileSync(path, Bun.gunzipSync(old));
    const { ledger, all, database } = on(new Ledger(path));
    cleanups.push(() => ledger.close());

    const count = (table: string) =>
      database.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n;
    const listed = (kind: Work["kind"]) =>
      new Set(
        all().flatMap(({ work }) => work.filter((one) => one.kind === kind).map(({ id }) => id)),
      ).size;
    // It has no request from the time before they were dispatched from here.
    const kinds = { helper: 5, coding: 1, reminder: 2, errand: 1 } as const;
    expect({
      helper: count("brain_subagents"),
      coding: count("coding_worker_jobs"),
      reminder: count("routines"),
      errand: count("phone_errands"),
    }).toEqual(kinds);
    for (const [kind, n] of Object.entries(kinds))
      expect({ kind, n: listed(kind as Work["kind"]) }).toEqual({ kind, n });
  });

  test("an update writes the entries that would have been written along the way", () => {
    const path = join(directory(), "ledger.sqlite");
    const before = world(path);
    const { ask, help, turnOf, answer, code, remind, pursue, phone, database } = before;
    const [one, two] = [ask(), ask({ heard: ["voice:one"] })];
    const helper = help("reads", one);
    answer(turnOf(helper, one));
    turnOf(helper, two);
    code("codes", one);
    remind(two);
    pursue(one);
    phone("calls", "awaiting_owner_input", two);
    ask({ heard: ["voice:one"] });
    ask({ heard: [], isCallers: true });
    remind();

    // All but the IDs, which are new, and the order in which work was found.
    const entries = () =>
      new Set(
        on(before.ledger)
          .all()
          .map((entry) => {
            const work = entry.work.map((each) => JSON.stringify(each)).toSorted();
            return JSON.stringify({ ...entry, id: undefined, work });
          }),
      );
    const written = entries();
    database.run("DELETE FROM requests");
    expect(entries().size).toBe(0);
    migrateRequests(database);
    expect(entries()).toEqual(written);
    // Doing it once more finds nothing left to add.
    migrateRequests(database);
    expect(entries()).toEqual(written);
  });
});
