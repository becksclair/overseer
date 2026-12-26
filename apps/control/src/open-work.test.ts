/** All that the owner asked for in a session and that is not over for them, as a call may read it. */
import { afterEach, describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import {
  cleanUpRuntimeDatabases,
  FakeOperator,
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

describe("what is open for the owner", () => {
  test("the running request, its step and since when", async () => {
    const c = await open();
    try {
      expect(c.works()).toEqual([
        { what: REQUEST, state: "running", at: c.askedAt, step: undefined, sources: [] },
      ]);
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
    const errand = (state: "active" | "awaiting_owner_input" | "scheduled_retry" | "confirmed") => {
      ledger.phoneErrands.createErrand({
        errandId: state,
        originatingSessionId: SESSION,
        venueName: "Vet",
        normalizedPhone: "+34900111222",
        goal: `Book a visit (${state})`,
        state,
      });
      ledger.database.run(
        `UPDATE phone_errands SET brief_json = json_object('originatingGeneration', ?)
         WHERE errand_id = ?`,
        [generation, state],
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
      job("starts", "launching", Date.parse(LONG_AGO) + 1);
      job("ends", "cancelling", Date.parse(LONG_AGO) + 2);
      job("over", "stopped");
      for (const state of [
        "active",
        "awaiting_owner_input",
        "scheduled_retry",
        "confirmed",
      ] as const)
        errand(state);

      const [first, ...others] = c.works();
      expect(first).toMatchObject({ what: REQUEST });
      expect(others.map(({ what, by, state }) => [by, what, state])).toEqual([
        ["helper", "Read the guide", "running"],
        ["coding_agent", "project-open", "unconfirmed"],
        ["coding_agent", "project-starts", "starting"],
        ["coding_agent", "project-ends", "stopping"],
        ["phone", "Book a visit (active)", "running"],
        ["phone", "Book a visit (awaiting_owner_input)", "waits_for_answer"],
        ["phone", "Book a visit (scheduled_retry)", "waits"],
      ]);
      // The helper counts from its last job, and not from when it was first asked.
      expect(others.slice(0, 2).map(({ at }) => at)).toEqual([
        Date.parse(LONG_AGO),
        Date.parse(LONG_AGO),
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
