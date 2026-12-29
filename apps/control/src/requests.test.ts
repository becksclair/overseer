import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync, rmSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  callOutcomeTurnId,
  ownerMessageEventId,
  type OutgoingMessage,
  type PhoneErrandState,
} from "@overseer/protocol";
import { ApprovedCardStore } from "./approved-cards.ts";
import type { UnansweredCard, WorkerCard } from "./brain-subagent-store.ts";
import { awaitCodingEnd } from "./coding-ends.ts";
import { saveJobItem } from "./job-items.ts";
import { followQuestions, forgetCodingEnd } from "./worker-jobs.ts";
import { Ledger } from "./ledger.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { linkWork } from "./main-conversation.ts";
import { beginDeletion, epochOf, reset, startSession } from "./main-conversation-fixture.ts";
import { onRequestsChanged } from "./request-changes.ts";
import { HAS_STOPPED, stopOutcome } from "./request-tools.ts";
import { questionOf, type RequestState, type Work } from "./request-work.ts";
import {
  listMissing,
  migrateRequests,
  noteEnd,
  noteChanged,
  noteGone,
  noteMade,
  notePassing,
  noteReceipt,
  noteWork,
  RequestStore,
  settlePassing,
} from "./requests.ts";
import {
  BRIEF,
  clock,
  commandOf,
  on,
  onCleanup,
  SESSION,
  useRequests,
  world,
} from "./requests-fixture.ts";
import { WorkerResultStore } from "./worker-results.ts";

useRequests();

const sorted = (works: Work[]) => works.map((work) => JSON.stringify(work)).toSorted();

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
        goingOn: [task],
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
    // Both take an answer of the owner's.
    partial: "waiting",
    uncertain: "waiting",
    declined: "done",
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
      const { ask, finish, code, stateOf } = world();
      const task = ask();
      const job = code("codes", task, state);
      finish(task, "I handed it over");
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

    // It can still ask once its run is over, and T3 does not always say whether it does.
    forgetCodingEnd(database, job.id);
    noteEnd(database, job, { state: "done", text: "Which color?" });
    followQuestions(database, job.id);
    expect(stateOf(job)).toEqual(["done"]);
    database.run("UPDATE coding_questions SET content = 'Which color?' WHERE request_id <> ''");
    expect(stateOf(job)).toEqual(["waiting"]);
    database.run("UPDATE coding_worker_jobs SET thread_generation = thread_generation + 1");
    expect(stateOf(job)).toEqual(["done"]);
    database.run("UPDATE coding_worker_jobs SET thread_generation = thread_generation - 1");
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
    // It is called off once nobody wants it any more.
    const isCalledOff = [first, second].map((task) => {
      noteReceipt(database, requests.of(task)[0]!.id, "stop", { to: job, turn: "" });
      return requests.isCalledOff(job);
    });
    expect(isCalledOff).toEqual([false, true]);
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

  test("a goal that was merged into another waits for the owner with the question of that one", () => {
    const { pursue, ledger, database, stateOf } = world();
    const { objectives } = ledger;
    const [from, into] = [pursue(), pursue()];
    const of = ({ id }: Work) => ({ id, expectedRevision: objectives.read(id)!.revision });
    const by = { by: "user" } as const;
    const next = { kind: "waiting", for: "owner", text: "Which size?" } as const;
    const { expectedRevision } = of(into);
    expect(objectives.update(into.id, { expectedRevision, next }, by)).toMatchObject({ ok: true });
    expect(questionOf(database, from)).toBeUndefined();
    expect(objectives.merge({ from: of(from), into: of(into) }, by)).toMatchObject({
      ok: true,
    });
    expect([stateOf(from), questionOf(database, from)]).toEqual([["waiting"], "Which size?"]);
  });

  test("a reminder is done once it is set, and does not say how its request ended", () => {
    const { ask, finish, remind, stateOf, requests } = world();
    const alone = remind();
    expect(stateOf(alone)).toEqual(["done"]);
    const task = ask();
    remind(task);
    finish(task, undefined);
    expect(stateOf(task)).toEqual(["failed"]);
    expect(requests.open()).toEqual([]);
  });
});

/** A request whose own task was answered while something that it started went on. */
function handedOver() {
  const now = world();
  clock(0);
  const task = now.ask();
  clock(1);
  return { ...now, task };
}

/** A helper that has put up a card for the request, which got its answer meanwhile. */
function cardIsUp({ sendsMessage = true } = {}) {
  const at = handedOver();
  const { task, help, turnOf, finish, ledger } = at;
  const helper = help("writes", task);
  const run = turnOf(helper, task);
  const card = (id: string, state: (WorkerCard | UnansweredCard)["state"], more = {}) =>
    ledger.subagents.noteOwnerCard(helper.id, SESSION, {
      id,
      plugin: "mail",
      tool: sendsMessage ? "send" : "archive",
      sendsMessage,
      ...(sendsMessage && { to: "Nora" }),
      at: new Date().toISOString(),
      ...more,
      state,
    } as WorkerCard);
  clock(2);
  card("first", "waiting");
  clock(3);
  finish(task, "It waits for you");
  clock(4);
  /** The helper is through, whatever came of its cards. */
  const files = () => {
    at.answer(run, "I asked for it");
    ledger.subagents.updateStatus(helper.id, "idle");
  };
  return { ...at, helper, card, files };
}

describe("an entry is done only if nothing that was tried for it was left undone", () => {
  test("a phone call that nobody answered, after the chat had said that it calls", () => {
    const { ledger, task, phone, finish, stateOf } = handedOver();
    const errand = phone("calls", "active", task);
    clock(2);
    finish(task, "I am calling them");
    expect(stateOf(task)).toEqual(["working"]);
    clock(10);
    ledger.phoneErrands.updateErrand(errand.id, { state: "unanswered" });
    expect(stateOf(task)).toEqual(["failed"]);
  });

  test.each([
    ["was stopped", "stopped", "stopped"],
    ["can no longer be followed", "manual", "failed"],
  ] as const)("a coding job that %s", (_, state, ended) => {
    const { database, task, code, finish, stateOf } = handedOver();
    const job = code("codes", task);
    clock(2);
    finish(task, "I handed it over");
    clock(20);
    database.run("UPDATE coding_worker_jobs SET state = ?", [state]);
    // Without a note of when it ended, too.
    expect(stateOf(task)).toEqual([ended]);
    noteEnd(database, job, { state: ended });
    expect(stateOf(task)).toEqual([ended]);
  });

  test.each([
    ["was stopped", "stopped", "stopped"],
    ["can no longer be followed", "manual", "failed"],
  ] as const)("a later request, and not the first, if its coding job %s", (_, state, ended) => {
    const { database, task, ask, code, finish, stateOf, requests } = handedOver();
    const job = code("codes", task);
    const sends = (by: Work) =>
      database.run("UPDATE coding_worker_jobs SET send_task = ?", [commandOf(by)]);
    sends(task);
    clock(2);
    finish(task, "I handed it over");
    clock(20);
    noteEnd(database, job, { state: "done", text: "It is built" });
    clock(30);
    const later = ask();
    linkWork(database, { sessionId: SESSION, kind: "t3_thread", refId: "thread-codes" }, [
      later.id,
    ]);
    noteWork(database, job);
    sends(later);
    awaitCodingEnd(database, { job_id: job.id, session_id: SESSION });
    finish(later, "I passed it on");
    expect([task, later].map(stateOf)).toEqual([["done"], ["working"]]);
    clock(40);
    database.run("UPDATE coding_worker_jobs SET state = ?", [state]);
    noteEnd(database, job, { state: ended });
    forgetCodingEnd(database, job.id);
    expect([task, later].map(stateOf)).toEqual([["done"], [ended]]);
    expect(requests.results(requests.of(task)[0]!.id).at(-1)).toMatchObject({
      text: "It is built",
    });
  });

  test("a coding job that ended badly by the account of its own thread", () => {
    const { database, task, code, finish, stateOf } = handedOver();
    const job = code("codes", task);
    clock(2);
    finish(task, "I handed it over");
    clock(20);
    noteEnd(database, job, { state: "failed", text: "The build broke" });
    expect(stateOf(task)).toEqual(["failed"]);
    clock(30);
    // Whoever wrote to it last can be missing from the list.
    database.run("UPDATE coding_worker_jobs SET send_task = 'unknown'");
    noteEnd(database, job, { state: "done", text: "It is fixed" });
    expect(stateOf(task)).toEqual(["done"]);
  });

  test("a coding job that ended badly while its task was still writing", () => {
    const { database, task, code, finish, stateOf, requests } = handedOver();
    const job = code("codes", task);
    clock(20);
    noteEnd(database, job, { state: "failed", text: "The build broke" });
    clock(21);
    // Nobody tells a task how its coding job ends.
    finish(task, "The coding job is under way");
    expect(stateOf(task)).toEqual(["failed"]);
    const { id } = requests.of(task)[0]!;
    expect([20, 21].map((at) => requests.wentOnAfter(id, clock(at)))).toEqual([false, false]);
    code("again", task);
    expect(requests.wentOnAfter(id, clock(20))).toBe(true);
    expect(stateOf(task)).not.toEqual(["failed"]);
  });

  test("work that was all stopped in the same instant that it began", () => {
    const { ledger, database, task, help, code, stateOf } = handedOver();
    const now = new Date().toISOString();
    code("codes", task, "stopped");
    noteEnd(database, { kind: "coding", id: "codes" }, { state: "stopped" });
    help("reads", task);
    ledger.subagents.updateStatus("reads", "cancelled");
    database.run("UPDATE task_dispatches SET state = 'cancelled', completed_at = ?", [now]);
    expect(stateOf(task)).toEqual(["stopped"]);
  });

  test("a helper that failed, whatever another one found", () => {
    const { task, help, turnOf, answer, finish, ledger, stateOf } = handedOver();
    const [broken, other] = [help("breaks", task), help("reads", task)];
    turnOf(broken, task);
    const run = turnOf(other, task);
    clock(2);
    finish(task, "Two of them are looking");
    clock(5);
    ledger.subagents.updateStatus("breaks", "failed");
    ledger.database.run(
      "UPDATE brain_worker_runs SET state = 'failed', finished_at = ? WHERE agent_id = 'breaks'",
      [new Date().toISOString()],
    );
    clock(9);
    answer(run);
    ledger.subagents.updateStatus("reads", "idle");
    expect(stateOf(task)).toEqual(["failed"]);
  });

  test("a helper that did not do its job, unless the request went on after it", () => {
    const { ledger, task, help, turnOf, answer, finish, stateOf, requests } = handedOver();
    const run = turnOf(help("saves", task), task);
    clock(2);
    answer(run, "The mailbox is locked", "Save the draft");
    ledger.subagents.updateStatus("saves", "idle");
    clock(3);
    // It knew of that, and can have told them just that.
    finish(task, "The draft is not saved");
    expect(stateOf(task)).toEqual(["failed"]);
    expect(requests.results(requests.of(task)[0]!.id)[0]).toMatchObject({
      text: "The mailbox is locked",
      undone: "Save the draft",
    });

    clock(4);
    const again = turnOf(help("again", task), task);
    expect(stateOf(task)).toEqual(["working"]);
    clock(5);
    answer(again, "The draft is saved");
    ledger.subagents.updateStatus("again", "idle");
    expect(stateOf(task)).toEqual(["done"]);

    // The list can be read before the column is there.
    ledger.database.run("ALTER TABLE brain_worker_runs DROP COLUMN undone");
    expect(stateOf(task)).toEqual(["done"]);
    expect(requests.results(requests.of(task)[0]!.id)[0]).not.toHaveProperty("undone");
  });

  test.each<[WorkerCard["state"], RequestState]>([
    ["done", "done"],
    ["declined", "stopped"],
    ["unanswered", "failed"],
    ["away", "failed"],
    ["refused", "failed"],
    ["not_run", "failed"],
    ["unknown", "failed"],
  ])("a card that is %s says so, though its helper has answered", (state, expected) => {
    for (const sendsMessage of [true, false]) {
      const { card, files, task, stateOf } = cardIsUp({ sendsMessage });
      expect(stateOf(task)).toEqual(["waiting"]);
      card("first", state);
      files();
      expect(stateOf(task)).toEqual([expected]);
    }
  });

  test("a yes is not enough if whoever made the call is gone without its answer", () => {
    const { card, files, task, stateOf } = cardIsUp();
    card("first", "approved");
    expect(stateOf(task)).toEqual(["working"]);
    files();
    expect(stateOf(task)).toEqual(["failed"]);
  });

  test("a card counts no more once another one for the same came after it", () => {
    const { card, files, task, stateOf } = cardIsUp();
    card("first", "unanswered");
    clock(5);
    // One to somebody else does not take its place.
    card("second", "done", { to: "Tom" });
    files();
    expect(stateOf(task)).toEqual(["failed"]);
    card("third", "done");
    expect(stateOf(task)).toEqual(["done"]);
  });

  test("one that does not say who it is to can be for somebody else than the next such card", () => {
    const { card, files, task, stateOf } = cardIsUp();
    card("first", "unanswered", { to: undefined });
    clock(5);
    card("second", "done", { to: undefined });
    files();
    expect(stateOf(task)).toEqual(["failed"]);
  });

  test("a card that the task knew of, or that was for another request, does not say how it ended", () => {
    const { ledger, task, help, turnOf, answer, finish, ask, stateOf } = handedOver();
    const helper = help("writes", task);
    const note = (id: string, state: "waiting" | "declined") =>
      ledger.subagents.noteOwnerCard(helper.id, SESSION, {
        id,
        plugin: "mail",
        tool: "send",
        sendsMessage: true,
        at: new Date().toISOString(),
        state,
      } as WorkerCard);
    const run = turnOf(helper, task);
    note("first", "waiting");
    clock(2);
    note("first", "declined");
    answer(run, "They said no");
    ledger.subagents.updateStatus(helper.id, "idle");
    clock(3);
    finish(task, "You declined it, so I left it");
    expect(stateOf(task)).toEqual(["done"]);

    const other = ask();
    clock(4);
    const next = turnOf(helper, other);
    ledger.subagents.updateStatus(helper.id, "running");
    note("second", "waiting");
    clock(5);
    finish(other, "It waits for you");
    clock(6);
    note("second", "declined");
    answer(next, "They said no");
    ledger.subagents.updateStatus(helper.id, "idle");
    expect([stateOf(task), stateOf(other)]).toEqual([["done"], ["stopped"]]);
  });

  test("what came after it says how it ended", () => {
    const { ledger, task, phone, finish, ask, stateOf } = handedOver();
    const call = phone("calls", "active", task);
    clock(3);
    ledger.phoneErrands.updateErrand(call.id, { state: "failed" });
    // The task knew of that when it gave its answer.
    clock(4);
    finish(task, "They are closed, so I wrote to them");
    expect(stateOf(task)).toEqual(["done"]);

    const other = ask();
    const first = phone("first", "active", other);
    clock(5);
    finish(other, "I am calling them");
    clock(6);
    ledger.phoneErrands.updateErrand(first.id, { state: "unanswered" });
    expect(stateOf(other)).toEqual(["failed"]);
    clock(7);
    phone("second", "confirmed", other);
    expect(stateOf(other)).toEqual(["done"]);
  });

  test("a call that settled only a part waits for the owner, also after a restart", () => {
    const { ledger, task, phone, finish, stateOf, requests } = handedOver();
    phone("calls", "active", task);
    clock(2);
    finish(task, "I am calling them");
    clock(3);
    ledger.phoneErrands.recoverOnStartup(new Date().toISOString());
    expect(ledger.phoneErrands.getErrand("calls")!.state).toBe("uncertain");
    expect(stateOf(task)).toEqual(["waiting"]);
    expect(requests.open()).toMatchObject([{ state: "waiting" }]);
  });

  test("a goal decides what to do about a call of its own that left something open", () => {
    const { ledger, database, pursue, phone, stateOf, all } = handedOver();
    const goal = pursue();
    database.run(
      `INSERT INTO objective_bookings (attempt, objective, grant_id, contact, destination, booking, state)
       VALUES ('calls', ?, 'grant', 1, '+34900111222', 1, 'open')`,
      [goal.id],
    );
    const call = phone("calls", "active");
    ledger.phoneErrands.updateErrand(call.id, { state: "partial" });
    expect(all().filter(({ work }) => work.length > 1)).toMatchObject([{ work: [goal, call] }]);
    expect(stateOf(call)).toEqual(["working"]);
    const { revision } = ledger.objectives.read(goal.id)!;
    const result = { text: "The other one had one" };
    ledger.objectives.end(
      goal.id,
      { expectedRevision: revision, state: "done", result },
      { by: "user" },
    );
    expect(stateOf(call)).toEqual(["done"]);
  });

  test("a helper that was closed was stopped, unless it had finished", () => {
    const { ledger, ask, help, turnOf, answer, finish, stateOf } = handedOver();
    const { subagents } = ledger;
    const closed = (name: string, before: (task: Work, helper: Work) => void) => {
      clock(1);
      const task = ask();
      const helper = help(name, task);
      clock(2);
      finish(task, "I am looking");
      clock(3);
      before(task, helper);
      clock(4);
      subagents.updateStatus(name, "closed");
      return stateOf(task);
    };
    const ended = (name: string, type: "completed" | "failed" | "cancelled") =>
      subagents.appendEvent(name, SESSION, type, {});
    expect({
      atWork: closed("at-work", () => {}),
      inTurn: closed("in-turn", (task, helper) => void turnOf(helper, task)),
      completed: closed("completed", () => ended("completed", "completed")),
      failed: closed("failed", () => ended("failed", "failed")),
      cancelled: closed("cancelled", () => ended("cancelled", "cancelled")),
      filed: closed("filed", (task, helper) => void answer(turnOf(helper, task))),
    }).toEqual({
      atWork: ["stopped"],
      inTurn: ["stopped"],
      completed: ["done"],
      failed: ["failed"],
      cancelled: ["stopped"],
      filed: ["done"],
    });
  });

  test("a helper that the end of the daemon cut off has failed, as nobody had stopped it", () => {
    const { ledger, database, task, help, turnOf, finish, stateOf } = handedOver();
    turnOf(help("reads", task), task);
    clock(2);
    finish(task, "I am looking");
    clock(3);
    // As the daemon files each when it ends.
    const file = "UPDATE brain_worker_runs SET state = 'cancelled', finished_at = ?";
    database.run(file, [new Date().toISOString()]);
    ledger.subagents.updateStatus("reads", "interrupted");
    expect(stateOf(task)).toEqual(["failed"]);
    ledger.subagents.updateStatus("reads", "cancelled");
    expect(stateOf(task)).toEqual(["stopped"]);
  });

  test("a Reset stops what goes on for it, and leaves how the rest ended", () => {
    const { ledger, database, ask, help, turnOf, answer, code, finish, stateOf } = world();
    const tasks = [ask(), ask(), ask()] as const;
    const [reads, codes, ready] = tasks;
    help("reads", reads);
    code("codes", codes);
    awaitCodingEnd(database, { job_id: "codes", session_id: SESSION });
    answer(turnOf(help("ready", ready), ready));
    ledger.subagents.updateStatus("ready", "idle");
    clock(2);
    for (const task of tasks) finish(task, "I am on it");
    const states = () => tasks.flatMap(stateOf);
    expect(states()).toEqual(["working", "working", "done"]);
    clock(3);
    reset(ledger, SESSION);
    expect(states()).toEqual(["stopped", "stopped", "done"]);
  });
});

test("work that comes late brings back nothing that was called off, and a change does", () => {
  const { ask, finish, help, turnOf, answer, database, requests } = world();
  clock(0);
  const task = ask();
  const { id } = requests.of(task)[0]!;
  const say = (type: "stop" | "change") =>
    noteReceipt(database, id, type, { to: task, turn: "voice:nine" });
  clock(1);
  say("stop");
  clock(2);
  // Whoever started it had not heard of the stop.
  const helper = help("late", task);
  const run = turnOf(helper, task);
  expect(requests.get(id)).toMatchObject({ state: "stopped", work: [task, helper] });
  answer(run);
  finish(task, "It is blue");
  expect(requests.get(id)!.state).toBe("stopped");
  expect(requests.open()).toEqual([]);

  clock(3);
  say("change");
  expect(requests.get(id)!.state).toBe("working");
  expect(requests.open()).toMatchObject([{ id }]);
});

test("the same task ID in two sessions is two requests, and each repeat joins its own", () => {
  const { ask, finish, ledger, all } = world();
  startSession(ledger, "kitchen");
  const lost = (id: string, sessionId: string) => {
    const task = ask({ id, sessionId, taskId: "task-lost" });
    finish(task, undefined, id);
    return task;
  };
  const here = lost("here", SESSION);
  const there = lost("there", "kitchen");
  const again = ask({ sessionId: "kitchen", repeats: "task-lost" });
  expect(all().map(({ work }) => work)).toEqual([[here], [there, again]]);
});

const texts = ({ requests }: ReturnType<typeof world>, task: Work) =>
  requests.results(requests.of(task)[0]!.id).map(({ text }) => text);

describe("what came of a request", () => {
  test("a second report of a helper leaves the first one", () => {
    const here = world();
    const { ask, help, turnOf, answer, requests } = here;
    const [task, other] = [ask(), ask()];
    const helper = help("reads", task);
    const run = turnOf(helper, task);
    const first = clock(1);
    answer(run, "It is blue");
    const second = clock(2);
    answer(run, "It is green, and was painted over");
    // The same report once more is no other answer.
    answer(run, "It is green, and was painted over");
    clock(3);
    answer(turnOf(helper, task), "It is red now");
    clock(4);
    answer(turnOf(helper, other), "It has two doors");

    expect(requests.results(requests.of(task)[0]!.id)).toEqual([
      { by: helper, at: first, text: "It is blue", reference: "the shed" },
      { by: helper, at: second, text: "It is green, and was painted over", reference: "the shed" },
      { by: helper, at: expect.any(String), text: "It is red now", reference: "the shed" },
    ]);
    expect(texts(here, other)).toEqual(["It has two doors"]);
  });

  test("two answers under one task ID", () => {
    const here = world();
    const { ask, finish, requests } = here;
    const task = ask({ id: "one", taskId: "task-same" });
    finish(task, "It is blue", "one");
    finish(ask({ id: "two", taskId: "task-same" }), "It is green", "two");
    expect(texts(here, task)).toEqual(["It is blue", "It is green"]);
    expect(requests.results(requests.of(task)[0]!.id)[0]).toMatchObject({
      by: task,
      eventId: "ended:one",
    });
  });

  test("two runs of a coding job, in full", () => {
    const here = world();
    const { ask, finish, code, database } = here;
    clock(0);
    const task = ask();
    const job = code("codes", task);
    clock(1);
    finish(task, "I handed it over");
    // The inbox keeps only the beginning of this.
    const long = "The whole account. ".repeat(2_000);
    clock(2);
    noteEnd(database, job, { state: "done", text: long });
    clock(3);
    noteEnd(database, job, { state: "done", text: "And the tests" });
    expect(texts(here, task)).toEqual(["I handed it over", long, "And the tests"]);
  });

  test("every call of an errand, in the words of the chat if it has some", () => {
    const here = world();
    const { ask, phone, ledger } = here;
    const task = ask();
    const { id: errandId } = phone("calls", "active", task);
    const call = (minutes: number, direction: "outbound" | "inbound", scrubbedSummary: string) =>
      ledger.phoneErrands.recordAttempt({
        errandId,
        direction,
        phoneSessionId: `call-${minutes}`,
        startedAt: clock(minutes),
        endedAt: clock(minutes + 1),
        connected: true,
        scrubbedSummary,
      });
    call(1, "outbound", "They will call back");
    call(5, "inbound", "Tuesday at nine");
    expect(texts(here, task)).toEqual(["They will call back", "Tuesday at nine"]);
    ledger.appendEvent(SESSION, epochOf(ledger, SESSION), {
      eventId: ownerMessageEventId(callOutcomeTurnId("callback", errandId, "call-5")),
      source: "operator",
      ingestionPolicy: "eligible",
      type: "AssistantTurnFinal",
      payload: { turnId: "told", text: "The vet has you on Tuesday at nine." },
    });
    expect(texts(here, task)).toEqual([
      "They will call back",
      "The vet has you on Tuesday at nine.",
    ]);
  });
});

test("no key to a draft that 19.2.0 has saved is left after the next start", () => {
  const { ask, database } = world();
  noteMade(database, ask(), { kind: "draft", plugin: "chat", id: "1" });
  database.run("UPDATE request_events SET withdrawal = ? WHERE type = 'made'", [
    JSON.stringify({ arguments: { proof: "first-key" } }),
  ]);
  listMissing(database);
  const rows = JSON.stringify(database.query("SELECT * FROM request_events").all());
  expect(rows).toContain('"made"');
  expect(rows).not.toContain("first-key");
});

test("a reminder from a call before v16.5.2 is on the request that saved it", () => {
  const { ask, remind, ledger, requests } = world();
  const task = ask();
  const reminder = remind(task, "voice");
  expect(requests.of(reminder)).toMatchObject([{ work: [task, reminder] }]);
  ledger.reminders.cancel(reminder.id, Date.now());
  expect(requests.of(reminder)).toMatchObject([{ work: [task, reminder] }]);
});

test("the open ones are listed oldest first until they are over, and whose they are is known", () => {
  const { ask, database, requests } = world();
  const [first, callers, second] = [ask(), ask({ heard: [], isCallers: true }), ask()];
  const open = () => requests.open().flatMap(({ work }) => work);
  expect(open()).toEqual([first, callers, second]);
  expect(requests.of(callers)).toMatchObject([{ isVerified: false }]);
  database.run("UPDATE task_dispatches SET state = 'completed' WHERE task_id = ?", [first.id]);
  expect(open()).toEqual([callers, second]);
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

    // It was changed in its app.
    noteChanged(database, { ...draft, message: says("At noon") });
    const changed = { ...now, message: says("At noon") };
    expect(made()).toEqual([[changed], [changed]]);
    noteChanged(database, draft);
    expect(made()[0]).toEqual([{ ...draft, stands: true }]);
    noteChanged(database, { ...draft, message: says("At ten") });

    // Once it is sent, those are the words that went out.
    noteGone(database, draft);
    const sent = { ...now, stands: false };
    expect(made()).toEqual([[sent], [sent]]);
    noteChanged(database, { ...draft, message: says("At noon") });
    expect(made()).toEqual([[sent], [sent]]);
    // Only the request that they were written for has them, so they go with its conversation.
    const holders = database
      .query(
        "SELECT count(DISTINCT request_id) AS n FROM request_events WHERE content LIKE '%At ten%'",
      )
      .get();
    expect(holders).toEqual({ n: 1 });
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

  test("what a shared helper makes is not for the request that was called off by then", () => {
    const { ask, help, turnOf, database, requests } = world();
    const [ferns, ferry] = [ask(), ask()];
    const helper = help("shared", ferns);
    turnOf(helper, ferry);
    const save = (id: string) => noteMade(database, helper, { kind: "draft", plugin: "mail", id });
    const made = () => [ferns, ferry].map((task) => requests.of(task)[0]!.made.map(({ id }) => id));
    save("before");
    const callOff = (task: Work) =>
      noteReceipt(database, requests.of(task)[0]!.id, "stop", { to: helper, turn: "voice:9" });
    callOff(ferry);
    save("after");
    expect(made()).toEqual([["before", "after"], ["before"]]);

    // With nobody left who wants it, it is still what these requests have left behind.
    callOff(ferns);
    save("late");
    expect(made()).toEqual([
      ["before", "after", "late"],
      ["before", "late"],
    ]);
  });

  test("is named by a stop with what became of it, also what is no longer there", () => {
    const { ask, remind, ledger, database, requests } = world();
    const task = ask();
    const [rang, dropped] = [remind(task), remind(task, "voice")];
    const drafts = ["sent", "saved"].map((id) => ({ kind: "draft", plugin: "mail", id }) as const);
    for (const draft of drafts) noteMade(database, task, draft);
    noteGone(database, drafts[0]!);
    ledger.reminders.cancel(dropped!.id, Date.now());
    const due = Date.parse("2099-01-03T18:00:00.000Z");
    ledger.reminders.fireDue(due, due - 1);

    const { note } = stopOutcome([HAS_STOPPED], requests.of(task)[0]!.made, "") as { note: string };
    const lines = [...note.matchAll(/\{[^}]*\}/gu)].map(([line]) => JSON.parse(line) as object);
    expect(lines).toEqual([
      { made: "draft", id: "saved", in: "mail", state: "saved, not sent" },
      { made: "reminder", id: rang!.id, went_off: "2099-01-03T18:00:00.000Z" },
      { made: "reminder", id: dropped!.id, state: "cancelled" },
      { made: "draft", id: "sent", in: "mail", state: "sent or cancelled" },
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
  onCleanup(() => rmSync(path, { recursive: true }));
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

/** Everything that puts something on the list, in a ledger of its own. */
function doAll({ ledger, database, ...now }: ReturnType<typeof world>) {
  const [task, second] = [now.ask({ id: "one" }), now.ask({ id: "two", heard: ["voice:two"] })];
  const helper = now.help("reads", task);
  now.answer(now.turnOf(helper, task));
  now.turnOf(helper, second);
  now.code("codes", task);
  const reminder = now.remind(task);
  now.pursue(task);
  now.phone("calls", "active", second);
  new ApprovedCardStore(database).add({
    approvalId: "card",
    sessionId: SESSION,
    threadGeneration: ledger.operatorGeneration(SESSION)!.threadGeneration,
    taskId: task.id,
    plugin: "mail",
    tool: "send",
    sendsMessage: true,
    at: Date.now(),
    state: "approved",
    since: Date.now(),
    matches: [],
  });
  noteMade(database, task, { kind: "draft", plugin: "mail", id: "1" });
  noteGone(database, { kind: "draft", plugin: "mail", id: "1" });
  noteEnd(database, { kind: "coding", id: "codes" }, { state: "done", text: "Done" });
  ledger.reminders.update(reminder.id, { revision: 1, title: "Water both" }, Date.now());
}
/** What the records of the work hold, and which work each entry has. IDs are new in each. */
const TABLES = [
  "command_receipts",
  "task_dispatches",
  "work_sources",
  "brain_subagents",
  "brain_worker_runs",
  "coding_worker_jobs",
  "routines",
  "objectives",
  "phone_errands",
  "approved_cards",
];
const saved = (database: Database, tables = TABLES) =>
  tables.map((table) => [
    table,
    database.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n,
  ]);
const listed = ({ all }: ReturnType<typeof world>) =>
  all().map(({ turns, line, work }) => ({
    turns,
    line,
    work: work
      .map(({ kind, id }) => (kind === "reminder" || kind === "objective" ? kind : id))
      .toSorted(),
  }));
const refuse = (database: Database, how: "ABORT" | "ROLLBACK", table = "request_events") =>
  database.run(`CREATE TRIGGER refuses BEFORE INSERT ON ${table}
    BEGIN SELECT RAISE(${how}, 'the disk is full'); END`);

test("whoever follows the list hears of all that words were sent to, also once that is settled", () => {
  const { database, ask, requests } = world();
  const [stopped, other] = [ask(), ask()].map((task) => requests.of(task)[0]!.id) as [
    string,
    string,
  ];
  const heard: string[][] = [];
  onCleanup(onRequestsChanged(database, (ids) => void heard.push([...new Set(ids)].toSorted())));
  const both = [stopped, other].toSorted();
  const about = { to: { kind: "helper", id: "reader" }, turn: "1" } as const;

  const refused = notePassing(database, both, about);
  settlePassing(database, refused);
  expect(heard.splice(0)).toEqual([both, both]);
  settlePassing(database, notePassing(database, both, about), { id: stopped, type: "stop" });
  expect(heard).toEqual([both, both]);
  expect([stopped, other].map((id) => requests.get(id)!.state)).toEqual(["stopped", "asked"]);
});

describe("a note that fails", () => {
  test("costs only the note, and the next start makes up for it", () => {
    const [good, bad] = [world(), world()];
    doAll(good);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    refuse(bad.database, "ABORT");
    doAll(bad);
    // One for each piece of work, and nothing of what was in it.
    expect(errors.mock.calls.length).toBeGreaterThan(8);
    expect(errors.mock.calls.map(([text]) => text as string)).toEqual(
      errors.mock.calls.map(() => expect.stringMatching(/^The list of requests could not note /)),
    );
    errors.mockRestore();
    expect(saved(bad.database)).toEqual(saved(good.database));
    expect(bad.all()).toEqual([]);

    bad.database.run("DROP TRIGGER refuses");
    listMissing(bad.database);
    expect(listed(bad)).toEqual(listed(good));
    const before = bad.all();
    listMissing(bad.database);
    expect(bad.all()).toEqual(before);
  });

  test("is made up for with the entry of the request that instructed a helper second", () => {
    const here = world();
    const { ask, help, turnOf, answer, code, database, ledger } = here;
    const [one, two] = [ask(), ask()];
    const helper = help("reads", one);
    answer(turnOf(helper, one));
    turnOf(helper, two);
    code("codes", one);
    linkWork(database, { sessionId: SESSION, kind: "t3_thread", refId: "thread-codes" }, [two.id]);
    noteWork(database, { kind: "coding", id: "codes" });
    const whole = listed(here);
    expect(whole.map(({ work }) => work)).toEqual([
      ["codes", "reads", one.id],
      ["codes", "reads", two.id],
    ]);
    database.run(
      `DELETE FROM request_events WHERE ref_kind IN ('helper', 'coding')
         AND request_id = (SELECT request_id FROM request_events WHERE ref_id = ?)`,
      [two.id],
    );
    expect(listed(here)).not.toEqual(whole);
    listMissing(ledger.database);
    expect(listed(here)).toEqual(whole);
  });

  test("makes no second entry for a request whose own note is missing", () => {
    const { ask, help, database, all } = world();
    const errors = spyOn(console, "error").mockImplementation(() => {});
    refuse(database, "ABORT", "requests");
    const task = ask();
    database.run("DROP TRIGGER refuses");
    errors.mockRestore();
    expect(all()).toEqual([]);
    const helper = help("reads", task);
    expect(all().map(({ work }) => work)).toEqual([[task, helper]]);
  });

  test("leaves nothing in pieces if it ends the transaction that it is in", () => {
    const { ask, database } = world();
    refuse(database, "ROLLBACK");
    const records = () =>
      saved(database, ["command_receipts", "session_events", "task_dispatches"]);
    const before = records();
    expect(() => ask()).toThrow("the disk is full");
    expect(records()).toEqual(before);
    database.run("DROP TRIGGER refuses");
    ask();
    expect(records()).not.toEqual(before);
  });
});

const formOf = ({ database }: Ledger) => ({
  version: database.query("PRAGMA user_version").get(),
  // A column that was added later comes last.
  tables: database
    .query(`
      SELECT held.name, (SELECT group_concat(name, ' ') FROM (
        SELECT name FROM pragma_table_info(held.name) ORDER BY name)) AS columns
      FROM sqlite_schema held WHERE type = 'table' ORDER BY held.name
    `)
    .all(),
  others: database
    .query("SELECT name, sql FROM sqlite_schema WHERE type <> 'table' ORDER BY name")
    .all(),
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
    onCleanup(() => after.ledger.close());
    // Its thread was never made, so it cannot have been sent.
    after.ledger.recoverTaskDispatches();
    expect(after.all().map(({ id, work }) => ({ id, work }))).toEqual(
      entries.map(({ id, work }) => ({ id, work })),
    );
    expect(after.stateOf(sent)).toEqual(["failed"]);
    expect(after.stateOf(waits)).toEqual(["asked"]);
  });

  test("a Reset takes none of it", () => {
    const { ledger, ask, finish, help, all } = world();
    const task = ask();
    help("reads", task);
    finish(task, "I am looking");
    const [before] = all();
    expect(before!.state).toBe("working");
    reset(ledger, SESSION);
    // What the helper finds would reach nobody.
    expect(all()).toEqual([{ ...before!, state: "stopped", goingOn: [] }]);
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
    onCleanup(() => ledger.close());

    const count = (table: string) =>
      database.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n;
    const onList = (kind: Work["kind"]) =>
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
      expect({ kind, n: onList(kind as Work["kind"]) }).toEqual({ kind, n });
  });

  /** Takes away what each version brought, back to that version. */
  const back = {
    100: "DROP TABLE phone_file_access; PRAGMA user_version = 100;",
    99: `DROP TABLE request_events; DROP TABLE requests; DROP INDEX task_dispatches_task;
      DROP INDEX reminder_request_tombstones_routine;
      ALTER TABLE brain_worker_runs DROP COLUMN earlier; PRAGMA user_version = 99;`,
    98: `DROP TABLE phone_texts; DROP TABLE phone_text_access; DROP TABLE phone_contacts;
      PRAGMA user_version = 98;`,
  };
  for (const version of [99, 98] as const)
    test(`a ledger at ${version} gets the list, and all that lies between`, () => {
      const path = join(directory(), "ledger.sqlite");
      const before = world(path);
      const { ask, help, turnOf, answer, remind, pursue, phone, database } = before;
      const [one, two] = [ask(), ask({ heard: ["voice:one"] })];
      answer(turnOf(help("reads", one), one));
      pursue(one);
      remind(two);
      phone("calls", "active", two);
      const isHere = (table: string) =>
        database.query("SELECT 1 FROM sqlite_schema WHERE name = ?").get(table) !== null;
      const [entries, whole] = [listed(before), formOf(before.ledger)];
      expect(whole.version).toEqual({ user_version: SCHEMA_VERSION });
      database.exec(back[100] + back[99]);
      if (version === 98) database.exec(back[98]);
      expect(["phone_file_access", "requests", "phone_texts"].map(isHere)).toEqual([
        false,
        false,
        version === 99,
      ]);
      before.ledger.close();

      const reopened = () => {
        const after = on(new Ledger(path));
        onCleanup(() => after.ledger.close());
        return after;
      };
      const after = reopened();
      expect(formOf(after.ledger)).toEqual(whole);
      expect(listed(after)).toEqual(entries);
      const { requests } = after.ledger;
      expect(requests.results(requests.of(one)[0]!.id)).toMatchObject([{ text: "It is blue" }]);
      const ids = after.all().map(({ id }) => id);
      after.ledger.close();
      expect(
        reopened()
          .all()
          .map(({ id }) => id),
      ).toEqual(ids);
    });

  test.each(["with", "without"])(
    "an update gives each end of a coding job to the request of that time (%s questions)",
    (questions) => {
      const { ledger, database, ask, code, finish, stateOf, requests } = world();
      const tasks = ([[5, "finished"], [25, "failed"], [45]] as const).map(([at, status]) => {
        clock(at);
        const task = ask();
        const job = at === 5 ? code("codes", task) : ({ kind: "coding", id: "codes" } as const);
        linkWork(database, { sessionId: SESSION, kind: "t3_thread", refId: "thread-codes" }, [
          task.id,
        ]);
        database.run("UPDATE coding_worker_jobs SET send_task = ?", [commandOf(task)]);
        finish(task, "I passed it on");
        clock(at + 10);
        if (status)
          saveJobItem(ledger.phoneErrands, {
            sessionId: SESSION,
            dedupeKey: `coding:${job.id}:${at}`,
            title: "A job",
            text: status,
            status,
          });
        else database.run("UPDATE coding_worker_jobs SET state = 'stopped'");
        return task;
      });
      database.run("DELETE FROM requests");
      if (questions === "without") database.run("DROP TABLE coding_questions");
      migrateRequests(database);
      expect(tasks.map(stateOf)).toEqual([["done"], ["failed"], ["stopped"]]);
      const resultsOf = (task: Work) =>
        requests.results(requests.of(task)[0]!.id).map(({ text }) => text);
      expect(tasks.map(resultsOf)).toEqual([
        ["I passed it on", "finished"],
        ["I passed it on", "failed"],
        ["I passed it on"],
      ]);
    },
  );

  test("a job has each message once, in the order in which they were written", () => {
    const { ask, help, requests, database } = world();
    const task = ask({ id: "first" });
    const { id } = requests.of(task)[0]!;
    const [one, two] = [help("one", task), help("two", task)];
    for (const message of ["zinnia", "aster"]) {
      ask({ id: message });
      // It steered the task, which still ran, and went to both of its helpers.
      for (const to of [task, one, two])
        noteReceipt(database, id, "change", { to, turn: `accepted:${message}` });
    }
    expect(requests.jobOf(SESSION, "task-first")).toEqual({
      tasks: ["task-first", "task-zinnia", "task-aster"],
      lent: [],
    });
  });

  test("a ledger that has no list yet still says which task a helper worked for", () => {
    const database = new Database(":memory:");
    const requests = new RequestStore(database);
    expect(requests.jobOf(SESSION, "task-1")).toEqual({ tasks: ["task-1"], lent: [] });
    database.close();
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
            const [work, goingOn] = [sorted(entry.work), sorted(entry.goingOn)];
            return JSON.stringify({ ...entry, id: undefined, work, goingOn });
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
