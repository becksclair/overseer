/** All that the owner asked for in a session and that is not over for them, as a call may read it. */
import { afterEach, describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { linkWork } from "./main-conversation.ts";
import { reset, startSession } from "./main-conversation-fixture.ts";
import { workOfTask } from "./request-work.ts";
import { noteWork } from "./requests.ts";
import {
  cleanUpRuntimeDatabases,
  FakeOperator,
  operatorFail,
  operatorFinish,
  operatorReply,
  taskCommand,
  voiceTask,
} from "./runtime-fixture.ts";
import { recordSources } from "./source-labels.ts";

afterEach(cleanUpRuntimeDatabases);

const REQUEST = "Count the files and name the branch";
const SESSION = "voice-1";
const MAIL = [{ kind: "connector" as const, ref: "mail" }];
const LONG_AGO = "2026-03-01T09:00:00.000Z";

async function open() {
  const operator = new FakeOperator();
  const call = await voiceTask(operator);
  const { ledger } = call.runtime;
  const row = () =>
    ledger.database
      .query<{ task_id: string; created_at: string }, []>(
        "SELECT task_id, created_at FROM task_dispatches ORDER BY rowid LIMIT 1",
      )
      .get()!;
  return {
    ...call,
    operator,
    ledger,
    taskId: row().task_id,
    askedAt: Date.parse(row().created_at),
    generation: ledger.operatorGeneration(SESSION)!.threadGeneration,
    works: () => call.runtime.openWork(SESSION)!,
    /** Another request of the same session, which waits its turn. */
    hold(id: string, instruction: string, more: object = {}) {
      const command = taskCommand(SESSION, call.session.connectionEpoch, id);
      ledger.commitCommand(
        { ...command, ...more, taskId: `task-${id}`, payload: { instruction } },
        undefined,
        undefined,
        undefined,
        undefined,
        { queued: true },
      );
    },
    /** What is told of it on another device, which shares the conversation. */
    elsewhere() {
      startSession(ledger, "kitchen");
      return call.runtime.openWork("kitchen")!;
    },
    async asks() {
      operator.emit({
        kind: "question",
        eventId: "request-1:question",
        threadId: "operator-session",
        requestId: "request-1",
        prompt: "Which checkout?",
        questions: [{ header: "Checkout", question: "Which checkout?", options: [] }],
        verbatim: {},
      });
      await until(() => call.runtime.activeWork(SESSION)?.waitsFor === "answer");
    },
  };
}

/** Can be stopped from the call, as the work that it talks to. */
const asRunning = ({ taskId, askedAt }: { taskId: string; askedAt: number }) => ({
  what: REQUEST,
  state: "running" as const,
  at: askedAt,
  job: { id: taskId, request: REQUEST, isCalls: true as const },
  takesWordsOf: "rtc_voice_1",
  sources: [],
});

/** A session outside of the conversation has it, so this call may not know its words or stop it. */
const unnamed = (id: string) => ({
  job: { id, askedOn: {}, isOutOfReach: true as const },
  sources: [],
  askedOn: {},
});

describe("what is open for the owner", () => {
  test("the running request, its step and since when", async () => {
    const c = await open();
    try {
      expect(c.works()).toEqual([{ ...asRunning(c), step: undefined }]);
      recordSources(c.ledger.database, SESSION, c.taskId, MAIL);
      const before = Date.now();
      c.operator.emit({
        kind: "progress",
        eventId: "progress",
        threadId: "operator-session",
        text: "Reading.",
        activity: "Reading a mail",
      });
      await until(() => c.works()[0]?.step !== undefined);
      const [work] = c.works();
      expect(work).toMatchObject({ state: "running", at: c.askedAt, sources: MAIL });
      expect(work!.step!.text).toBe("Reading a mail");
      expect(work!.step!.at).toBeGreaterThanOrEqual(before);
    } finally {
      await c.close();
    }
  });

  test("a step that draws on something private is left out, and not the request", async () => {
    const c = await open();
    try {
      recordSources(c.ledger.database, SESSION, c.taskId, "kept-out");
      c.operator.emit({
        kind: "progress",
        eventId: "progress",
        threadId: "operator-session",
        text: "Reading.",
        activity: "Reading a password",
      });
      await until(() => c.runtime.activeWork(SESSION)?.step !== undefined);
      expect(c.works()).toEqual([asRunning(c)]);
    } finally {
      await c.close();
    }
  });

  test("work of another device, with where it was asked for", async () => {
    const c = await open();
    try {
      c.hold("second", "Find the ferry");
      const [running, held, ...rest] = c.elsewhere();
      expect(running).toMatchObject({
        what: REQUEST,
        state: "running",
        at: c.askedAt,
        askedOn: { kind: "desktop" },
      });
      // A call there can be told of it, and it is not what that call talks to.
      expect(running!.job).toEqual({
        id: c.taskId,
        request: REQUEST,
        askedOn: { kind: "desktop" },
      });
      expect(held).toMatchObject({ what: "Find the ferry", state: "held" });
      expect(rest).toEqual([]);
      await c.asks();
      expect(c.runtime.openWork("kitchen")![0]).toMatchObject({
        state: "waits_for_answer",
        question: "Which checkout?",
      });
      // On its own device nothing says so.
      expect(c.works()[0]!.askedOn).toBeUndefined();
    } finally {
      await c.close();
    }
  });

  test("work of another device without its words, if only that one may show them", async () => {
    const c = await open();
    try {
      // As when a secret was opened there.
      recordSources(c.ledger.database, SESSION, c.taskId, "kept-out");
      c.ledger.conversation.withhold(SESSION);
      expect(c.works()[0]!.what).toBeUndefined();
      expect(c.elsewhere()).toEqual([
        {
          state: "running",
          at: c.askedAt,
          askedOn: { kind: "desktop" },
          job: { id: c.taskId, askedOn: { kind: "desktop" } },
          sources: [],
        },
      ]);
    } finally {
      await c.close();
    }
  });

  test("work of a session outside of the conversation is still not called nothing", async () => {
    const c = await open();
    try {
      c.hold("second", "Find the ferry");
      const heldAt = c.works()[1]!.at;
      c.ledger.conversation.leave(SESSION);
      expect(c.elsewhere()).toEqual([
        { ...unnamed(c.taskId), state: "running", at: c.askedAt },
        { ...unnamed("task-second"), state: "held", at: heldAt },
      ]);
    } finally {
      await c.close();
    }
  });

  test("what is held in one that nobody works for now, on a call outside of the conversation", async () => {
    const c = await open();
    try {
      const { ledger } = c;
      const connectionEpoch = startSession(ledger, "garage");
      ledger.commitCommand(
        { ...taskCommand("garage", connectionEpoch, "later"), taskId: "task-later" },
        undefined,
        undefined,
        undefined,
        undefined,
        { queued: true },
      );
      startSession(ledger, "kitchen");
      expect(c.runtime.openWork("kitchen")![1]).toMatchObject({ what: "Report readiness" });
      ledger.conversation.leave("kitchen");
      expect(c.runtime.openWork("kitchen")).toEqual([
        { ...unnamed(c.taskId), state: "running", at: c.askedAt },
        { ...unnamed("task-later"), state: "held", at: expect.any(Number) },
      ]);
    } finally {
      await c.close();
    }
  });

  test("a question of it that they have not answered", async () => {
    const c = await open();
    try {
      await c.asks();
      expect(c.works()).toMatchObject([
        { what: REQUEST, state: "waits_for_answer", question: "Which checkout?" },
      ]);
      await c.runtime.handleOpenAiFunctionCall({
        ...c.voiceCall,
        providerCallId: "answer",
        name: "steer_operator",
        instruction: "The second one",
      });
      expect(c.works()).toMatchObject([{ state: "running" }]);
    } finally {
      await c.close();
    }
  });

  test("one that has ended, until the call is given its result", async () => {
    const c = await open();
    const given = Promise.withResolvers<void>();
    const { sendFunctionOutput } = c.openAiRealtime;
    c.openAiRealtime.sendFunctionOutput = async (input) => {
      await given.promise;
      return sendFunctionOutput.call(c.openAiRealtime, input);
    };
    try {
      const before = Date.now();
      operatorReply(c.operator, "result", "Three files");
      operatorFinish(c.operator, "finished");
      await until(() => c.works()[0]?.state === "ended");
      const [work, ...others] = c.works();
      expect(work).toMatchObject({ what: REQUEST, sources: [] });
      expect(work!.at).toBeGreaterThanOrEqual(before);
      expect(others).toEqual([]);
      const stand = (state: string) =>
        c.ledger.database.run("UPDATE delegations SET callback_state = ?", [state]);
      // As when they speak just then: it is given to the call later.
      stand("eligible");
      expect(c.works()).toEqual([work!]);
      stand("sending");
      given.resolve();
      await until(() => c.works().length === 0);
    } finally {
      given.resolve();
      await c.close();
    }
  });

  test("one that ended after a hang-up, until its result was presented", async () => {
    const c = await open();
    try {
      operatorReply(c.operator, "result", "Three files");
      operatorFinish(c.operator, "finished");
      await until(() => c.works().length === 0);
      const { database } = c.ledger;
      database.run("UPDATE delegations SET callback_state = 'eligible'");
      const { id, sequence } = database
        .query<{ id: string; sequence: number }, []>(
          "SELECT delegation_id AS id, terminal_event_sequence AS sequence FROM delegations",
        )
        .get()!;
      const { threadGeneration, contextEpoch } = c.ledger.operatorGeneration(SESSION)!;
      c.ledger.createLateOutcomeCandidate({
        candidateId: "late",
        voiceSessionId: SESSION,
        delegationId: id,
        taskId: c.taskId,
        terminalEventSequence: sequence,
        expectedThreadGeneration: threadGeneration,
        expectedContextEpoch: contextEpoch,
        outcomeKind: "research",
        originCallExpired: true,
      });
      expect(c.works()).toMatchObject([{ what: REQUEST, state: "ended" }]);
      database.run("UPDATE late_outcome_candidates SET context_epoch = context_epoch + 1");
      expect(c.works()).toEqual([]);
      database.run(
        `UPDATE late_outcome_candidates
         SET context_epoch = context_epoch - 1, state = 'presented', claimed_at = updated_at`,
      );
      expect(c.works()).toEqual([]);
    } finally {
      await c.close();
    }
  });

  test("each request that is held, and not only the newest", async () => {
    const c = await open();
    try {
      c.hold("second", "Find the ferry");
      c.hold("third", "Book the hotel");
      const [running, ...held] = c.works();
      expect(running).toMatchObject({ what: REQUEST, state: "running" });
      expect(held.map(({ what, state }) => [what, state])).toEqual([
        ["Find the ferry", "held"],
        ["Book the hotel", "held"],
      ]);
      for (const { at } of held) expect(at).toBeGreaterThanOrEqual(c.askedAt);
    } finally {
      await c.close();
    }
  });

  test("a cancel that is not confirmed is no work that goes on", async () => {
    const c = await open();
    const { promise, resolve } = Promise.withResolvers<void>();
    const { dispatch } = c.operator;
    c.operator.dispatch = async (action) => {
      if (action.kind === "abort") await promise;
      return dispatch.call(c.operator, action);
    };
    try {
      const cancelled = c.runtime.handleOpenAiFunctionCall({
        ...c.voiceCall,
        providerCallId: "cancel",
        name: "cancel_operator_task",
      });
      await until(() => c.works()[0]?.state !== "running");
      expect(c.works()).toMatchObject([{ what: REQUEST, state: "stopping" }]);
      resolve();
      await cancelled;
      // Until the call is told so, as no result of it will come.
      await until(() => c.works().length === 0);
      c.ledger.database.run("UPDATE delegations SET callback_state = 'eligible'");
      expect(c.works()).toMatchObject([{ what: REQUEST, state: "cancelled" }]);
      // Broken off by Overseer, it still gives a reason, and what was finished.
      c.ledger.database.run(
        `UPDATE session_events
         SET envelope_json = json_set(envelope_json, '$.payload.reason', 'The Brain went away.')
         WHERE event_type = 'TaskCancelled'`,
      );
      expect(c.works()).toMatchObject([{ what: REQUEST, state: "ended" }]);
    } finally {
      resolve();
      await c.close();
    }
  });

  test("helpers, coding jobs and calls that go on by themselves", async () => {
    const c = await open();
    const { ledger, generation } = c;
    const helper = (agentId: string, taskName: string, more: { generation?: number } = {}) =>
      ledger.subagents.create({
        agentId,
        voiceSessionId: SESSION,
        threadGeneration: more.generation ?? generation,
        taskName,
        agentType: "general",
        plugins: [],
        model: { instanceId: "test", model: "test-model", options: [] },
      });
    const job = (id: string, state: string, at = Date.parse(LONG_AGO)) =>
      ledger.database.run(
        `INSERT INTO coding_worker_jobs (job_id, session_id, thread_generation, namespace,
           project_id, instance_id, model, thread_id, state, created_at)
         VALUES (?, ?, ?, 'local', ?, 'test', 'test-model', ?, ?, ?)`,
        [id, SESSION, generation, `project-${id}`, `thread-${id}`, state, at],
      );
    const errand = (
      state: "active" | "awaiting_owner_input" | "scheduled_retry" | "confirmed",
      rehearsal?: object,
    ) => {
      const errandId = rehearsal ? "rehearsal" : state;
      ledger.phoneErrands.createErrand({
        errandId,
        originatingSessionId: SESSION,
        venueName: "Vet",
        normalizedPhone: "+34900111222",
        goal: `Book a visit (${state})`,
        state,
      });
      ledger.database.run(
        `UPDATE phone_errands
         SET brief_json = json_object('originatingGeneration', ?, 'rehearsal', json(?))
         WHERE errand_id = ?`,
        [generation, JSON.stringify(rehearsal ?? null), errandId],
      );
    };
    try {
      helper("reads", "Read the guide");
      helper("done", "Read the map");
      helper("old", "From before a reset", { generation: generation + 1 });
      for (const id of ["reads", "old"]) ledger.subagents.updateStatus(id, "running");
      ledger.subagents.updateStatus("done", "completed");
      ledger.subagents.appendEvent("reads", SESSION, "spawn", {}, "2026-02-01T09:00:00.000Z");
      ledger.subagents.appendEvent("reads", SESSION, "input", {}, LONG_AGO);
      job("open", "open");
      job("unnamed", "open", Date.now());
      for (const id of ["ended", "forgotten"]) job(id, "open");
      job("starts", "launching", Date.parse(LONG_AGO) + 1);
      job("ends", "cancelling", Date.parse(LONG_AGO) + 2);
      job("over", "stopped");
      linkWork(ledger.database, { sessionId: SESSION, kind: "subagent", refId: "reads" }, [
        c.taskId,
      ]);
      for (const id of ["reads", "unlinked"]) recordSources(ledger.database, SESSION, id, []);
      recordSources(ledger.database, SESSION, c.taskId, []);
      recordSources(ledger.database, SESSION, "subagent:reads", MAIL);
      c.hold("clock", "Fix the clock");
      const thread = { sessionId: SESSION, kind: "t3_thread", refId: "thread-open" } as const;
      linkWork(ledger.database, thread, [c.taskId, "task-clock"]);
      errand("active", {});
      for (const state of [
        "active",
        "awaiting_owner_input",
        "scheduled_retry",
        "confirmed",
      ] as const)
        errand(state);

      const [first, held, ...others] = c.works();
      expect(first).toMatchObject({ what: REQUEST });
      expect(held).toMatchObject({ what: "Fix the clock", state: "held" });
      expect(others.map(({ what, by, state }) => [by, what, state])).toEqual([
        ["helper", "Read the guide", "running"],
        // Named by the last request that instructed it, and as old as that.
        ["coding_agent", "Fix the clock", "unconfirmed"],
        ["coding_agent", undefined, "unconfirmed"],
        ["coding_agent", undefined, "stopping"],
        ["coding_agent", undefined, "starting"],
        // Only their number, since they can have ended long ago.
        ["coding_agent", undefined, "unconfirmed"],
        // Nobody recorded what its goal draws on. Without it, what she says next can be remembered.
        ["phone", undefined, "running"],
        ["phone", undefined, "waits_for_answer"],
        ["phone", undefined, "waits"],
      ]);
      expect(others.map(({ sources }) => sources)).toEqual([
        [{ kind: "connector", ref: "mail", isCarried: true }],
        ...Array.from({ length: 8 }, () => []),
      ]);
      // The helper counts from its last job, and not from when it was first asked.
      expect(others[0]!.at).toBe(Date.parse(LONG_AGO));
      expect(others[1]!.at).toBe(held!.at);
      expect(others.map(({ fromBeforeToday }) => fromBeforeToday)).toEqual(
        others.map((_, index) => (index === 5 ? 2 : undefined)),
      );

      const elsewhere = c.elsewhere().filter(({ by }) => by);
      expect(elsewhere.map(({ what }) => what)).toEqual(others.map(({ what }) => what));
      for (const { askedOn } of elsewhere) expect(askedOn).toEqual({ kind: "desktop" });
      // A helper without a record of what it draws on.
      ledger.database.run("DELETE FROM source_labels WHERE source = 'subagent:reads'");
      expect(c.works().find(({ by }) => by === "helper")).toMatchObject({ sources: [] });
      expect(c.works().find(({ by }) => by === "helper")!.what).toBeUndefined();
    } finally {
      await c.close();
    }
  });

  test("a request with what was read from their screen, without its words", async () => {
    const c = await open();
    try {
      // As when a snapshot is handed over with what it shows.
      c.hold("snapshot", "Fix this\n\nThe screen says: 4711", { ingestionPolicy: "exclude" });
      const { ledger, generation } = c;
      for (const [kind, refId] of [
        ["t3_thread", "thread-fix"],
        ["subagent", "fixes"],
      ] as const)
        linkWork(ledger.database, { sessionId: SESSION, kind, refId }, ["task-snapshot"]);
      ledger.database.run(
        `INSERT INTO coding_worker_jobs (job_id, session_id, thread_generation, namespace,
           project_id, instance_id, model, thread_id, state, created_at)
         VALUES ('fix', ?, ?, 'local', 'project', 'test', 'test-model', 'thread-fix', 'open', 0)`,
        [SESSION, generation],
      );
      ledger.subagents.create({
        agentId: "fixes",
        voiceSessionId: SESSION,
        threadGeneration: generation,
        taskName: "Fix 4711",
        agentType: "general",
        plugins: [],
        model: { instanceId: "test", model: "test-model", options: [] },
      });
      ledger.subagents.updateStatus("fixes", "running");
      for (const source of ["task-snapshot", "subagent:fixes"])
        recordSources(ledger.database, SESSION, source, []);
      for (const works of [c.works(), c.elsewhere()])
        expect(works.map(({ what, by, state }) => [what, by, state])).toEqual([
          [REQUEST, undefined, "running"],
          [undefined, undefined, "held"],
          [undefined, "helper", "running"],
          [undefined, "coding_agent", "unconfirmed"],
        ]);
    } finally {
      await c.close();
    }
  });

  test("a private request without its words", async () => {
    const c = await open();
    try {
      c.hold("second", "Read what is on my screen");
      c.ledger.database.run(
        `UPDATE command_receipts SET envelope_json =
           json_set(envelope_json, '$.requiresDesktopDispatch', json('true'))
         WHERE command_id = 'second'`,
      );
      const held = c.works().at(-1)!;
      expect(held.state).toBe("held");
      expect(held.what).toBeUndefined();
    } finally {
      await c.close();
    }
  });
});

describe("what is done of all that was asked for on a call", () => {
  const LEG = "rtc_voice_1";
  async function called(end: "answers" | "fails" = "answers") {
    const c = await open();
    const done = (leg = LEG) => c.runtime.doneWork(SESSION, leg);
    expect(done()).toEqual([]);
    if (end === "fails") {
      // The first failure is retried quietly.
      operatorFail(c.operator, "failed");
      await until(() => c.operator.actions.length === 2);
      operatorFail(c.operator, "failed-again");
      await until(() => c.types().includes("TaskFailed"));
    } else {
      operatorReply(c.operator, "result", "Three files");
      operatorFinish(c.operator, "finished");
      await until(() => c.types().includes("TaskCompleted"));
    }
    return { ...c, done };
  }

  test("the request that was answered, on each connection of that call and on no other", async () => {
    const c = await called();
    try {
      expect(c.done()).toEqual([REQUEST]);
      expect(c.done("rtc_voice_2")).toEqual([]);
      for (const leg of [LEG, "rtc_voice_2"])
        c.ledger.database.run(
          `INSERT INTO voice_call_usage (voice_session_id, provider_session_id, logical_call_id,
             pricing_version, first_seen_at, updated_at) VALUES (?1, ?2, 'call', '', ?3, ?3)
           ON CONFLICT DO UPDATE SET logical_call_id = 'call'`,
          [SESSION, leg, LONG_AGO],
        );
      expect(c.done("rtc_voice_2")).toEqual([REQUEST]);
    } finally {
      await c.close();
    }
  });

  test("not one from before a Reset, which the call can go on after", async () => {
    const c = await called();
    try {
      reset(c.ledger, SESSION);
      expect(c.done()).toEqual([]);
      const since = new Date(Date.now() + 1_000).toISOString();
      c.ledger.database.run("UPDATE delegations SET created_at = ?", [since]);
      expect(c.done()).toEqual([REQUEST]);
    } finally {
      await c.close();
    }
  });

  test("not one that failed", async () => {
    const c = await called("fails");
    try {
      expect(c.done()).toEqual([]);
    } finally {
      await c.close();
    }
  });

  test("not one that a helper is still at work for", async () => {
    const c = await called();
    try {
      const { subagents, database } = c.ledger;
      subagents.create({
        agentId: "rest",
        voiceSessionId: SESSION,
        threadGeneration: c.generation,
        taskName: "Count the rest",
        agentType: "general",
        plugins: [],
        model: { instanceId: "test", model: "test-model", options: [] },
      });
      subagents.updateStatus("rest", "running");
      const task = workOfTask({ sessionId: SESSION, taskId: c.taskId });
      noteWork(database, { kind: "helper", id: "rest" }, task);
      expect(c.done()).toEqual([]);
    } finally {
      await c.close();
    }
  });

  test("not one whose words the call may not have", async () => {
    const c = await called();
    try {
      c.ledger.database.run(
        `UPDATE command_receipts SET envelope_json =
           json_set(envelope_json, '$.requiresDesktopDispatch', json('true'))
         WHERE command_id = (SELECT command_id FROM delegations)`,
      );
      expect(c.done()).toEqual([]);
    } finally {
      await c.close();
    }
  });
});
