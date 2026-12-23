import { expect, test } from "bun:test";
import type {
  OperatorAction,
  OperatorDispatchContext,
  OperatorToolBinding,
} from "@overseer/operator-contract";
import { Ledger } from "./ledger.ts";
import { BRAIN_PROJECT_ID } from "./operator-drivers.ts";
import { createOperatorRuntime } from "./runtime.ts";
import {
  cancelTask,
  FakeOpenAiRealtime,
  FakeOperator,
  Inbox,
  managerFor,
  openAiCall,
  until,
} from "./runtime-fixture.ts";

/** A job the owner delegated by voice, with the tools it was given and the call still up. */
async function delegatedJob(options: { opened?: Promise<void>; lastWordsWaitMs?: number } = {}) {
  let tools: OperatorToolBinding | undefined;
  const operator = new (class extends FakeOperator {
    override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
      tools ??= context?.tools;
      return super.dispatch(action);
    }
  })();
  operator.target.projectId = BRAIN_PROJECT_ID;
  const operators = managerFor(operator);
  const create = operators.create.bind(operators);
  operators.create = async (...args) => {
    await options.opened;
    return create(...args);
  };
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  const runtime = await createOperatorRuntime({
    ledger,
    operators,
    openAiRealtime: new FakeOpenAiRealtime(),
    authenticate: () => ({ kind: "admin" }),
    lastWordsWaitMs: options.lastWordsWaitMs,
  });
  const inboxes: Inbox[] = [];
  const finished: string[] = [];
  const connect = async (start: Record<string, unknown> = {}) => {
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    inboxes.push(inbox);
    inbox.socket.send(
      JSON.stringify({
        type: "start",
        sessionId: "voice-1",
        provider: "openai",
        owner: "desktop",
        ...start,
      }),
    );
    const session = await inbox.type("session");
    return { inbox, connectionEpoch: session.connectionEpoch as number };
  };
  const { inbox, connectionEpoch } = await connect();
  expect((await openAiCall(runtime, "POST", { connectionEpoch })).ok).toBeTrue();
  const delegation = runtime.handleOpenAiFunctionCall({
    voiceSessionId: "voice-1",
    providerSessionId: "rtc_voice_1",
    providerCallId: "delegation",
    name: "delegate_to_operator",
    instruction: "Compare three hotels, then remind me tomorrow to book one",
  });
  const given = async () => {
    await delegation;
    await until(() => tools !== undefined);
  };
  if (options.opened)
    await until(() => ledger.replay("voice-1", 0).events.some((e) => e.type === "TaskAccepted"));
  else await given();
  const invoke = (name: string, args: unknown) =>
    tools!.invoke(name, args, { toolCallId: crypto.randomUUID() });
  return {
    ledger,
    runtime,
    inbox,
    connect,
    connectionEpoch,
    given,
    recall: () => invoke("search_pointers", { query: "hotel" }),
    remind: (title: string) =>
      invoke("save_reminder", {
        title,
        dueAt: "2099-01-03T18:00:00+01:00",
        timezone: "Europe/Madrid",
      }),
    invoke,
    offered: () => tools!.tools.map(({ name }) => name),
    /** One request is worked on at a time. */
    async finish() {
      await until(() => operator.actions.length > finished.length);
      const { threadId } = operator.target;
      const lastPromptId = operator.actions.at(-1)!.commandId;
      const messageID = `answer-${lastPromptId}`;
      finished.push(lastPromptId);
      operator.emit({
        kind: "assistant-text",
        eventId: crypto.randomUUID(),
        threadId,
        messageID,
        text: "Done.",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: crypto.randomUUID(),
        threadId,
        messageID,
        lastPromptId,
      });
      await until(
        () =>
          ledger.replay("voice-1", 0).events.filter((e) => e.type === "TaskCompleted").length ===
          finished.length,
      );
    },
    hangUp: () => openAiCall(runtime, "DELETE", { connectionEpoch }),
    reminders: () => ledger.reminders.scheduled().map(({ title }) => title),
    async [Symbol.asyncDispose]() {
      for (const { socket } of inboxes) socket.close();
      await runtime.close();
      ledger.close();
    },
  };
}

test("a delegated job keeps the tools it needs after the owner hangs up and leaves", async () => {
  await using job = await delegatedJob();
  expect(await job.recall()).not.toMatchObject({ kind: "denied" });
  await job.hangUp();
  expect(await job.recall()).not.toMatchObject({ kind: "denied" });
  job.inbox.socket.close();
  await Bun.sleep(20);
  expect(await job.recall()).not.toMatchObject({ kind: "denied" });
  expect(await job.remind("Book the hotel")).toMatchObject({ saved: true });
  expect(job.reminders()).toEqual(["Book the hotel"]);
});

test("what needs a card, a screen or the call itself ends with the call", async () => {
  await using job = await delegatedJob();
  await job.hangUp();
  job.inbox.socket.close();
  await Bun.sleep(20);
  const usable: string[] = [];
  for (const name of job.offered()) {
    // A tool that is still bound rejects these arguments instead.
    const result = await job.invoke(name, {}).catch(() => "reached");
    if (!JSON.stringify(result).includes("no longer active")) usable.push(name);
  }
  expect(usable.toSorted()).toEqual(["peek_context", "save_reminder", "search_pointers"]);
  expect(job.offered()).toContain("end_voice_call");
  expect(job.offered()).toContain("add_standing_instruction");
});

test("hanging up before the job has started leaves it the same tools", async () => {
  const { promise: opened, resolve: open } = Promise.withResolvers<void>();
  await using job = await delegatedJob({ opened });
  await job.hangUp();
  job.inbox.socket.close();
  await Bun.sleep(20);
  open();
  await job.given();
  expect(await job.remind("Book the hotel")).toMatchObject({ saved: true });
  expect(await job.invoke("end_voice_call", {})).toMatchObject({ kind: "denied" });
});

test("cancelling the job ends its tools", async () => {
  await using job = await delegatedJob();
  await job.hangUp();
  const { taskId } = job.ledger
    .replay("voice-1", 0)
    .events.find(({ type }) => type === "TaskAccepted")!;
  job.inbox.socket.send(JSON.stringify({ ...cancelTask(job.connectionEpoch), taskId }));
  await job.inbox.type("command");
  expect(await job.remind("Book the hotel")).toMatchObject({ kind: "denied" });
  expect(job.reminders()).toEqual([]);
});

test("reconnecting keeps them, and handing the conversation to another owner ends them", async () => {
  await using job = await delegatedJob();
  await job.hangUp();
  job.inbox.socket.close();
  await job.connect({ type: "resume", lastEventSequence: 0 });
  expect(await job.remind("Book the hotel")).toMatchObject({ saved: true });

  await job.connect({ type: "resume", lastEventSequence: 0, owner: "android" });
  expect(await job.remind("Cancel the hotel")).toMatchObject({ kind: "denied" });
  expect(job.reminders()).toEqual(["Book the hotel"]);
});

test("what she asked for as she hung up reaches her phone if it cannot start", async () => {
  await using job = await delegatedJob({ lastWordsWaitMs: 20 });
  await job.hangUp();
  const asked = job.runtime.handleOpenAiFunctionCall({
    voiceSessionId: "voice-1",
    providerSessionId: "rtc_voice_1",
    providerCallId: "last-words",
    name: "delegate_to_operator",
    instruction: "Look up the museum's hours",
    afterHangUp: true,
  });
  await expect(asked).rejects.toThrow("already handling");
  expect(job.ledger.phoneErrands.listInboxItems({ kind: "job_result" })).toMatchObject([
    { title: "Look up the museum's hours", job: { status: "failed" }, state: "unread" },
  ]);
});

test("what she asked for just before hanging up starts afterwards, for the same owner only", async () => {
  await using job = await delegatedJob();
  const accepted = () =>
    job.ledger.replay("voice-1", 0).events.filter(({ type }) => type === "TaskAccepted");
  const lastWords = (instruction: string) =>
    job.runtime.handleOpenAiFunctionCall({
      voiceSessionId: "voice-1",
      providerSessionId: "rtc_voice_1",
      providerCallId: crypto.randomUUID(),
      name: "delegate_to_operator",
      instruction,
      afterHangUp: true,
    });
  await job.hangUp();
  await job.finish();
  job.inbox.socket.close();
  await Bun.sleep(20);
  await lastWords("Look up the museum's hours");
  expect(accepted()).toHaveLength(2);
  expect(
    job.ledger.database
      .query("SELECT task_id FROM job_alerts WHERE task_id = ?")
      .get(accepted().at(-1)!.taskId!),
  ).not.toBeNull();

  await job.finish();
  await job.connect({ type: "resume", lastEventSequence: 0 });
  await lastWords("Look up the ticket price");
  expect(accepted()).toHaveLength(3);

  await job.finish();
  const { connectionEpoch } = await job.connect({ type: "resume", lastEventSequence: 0 });
  job.ledger.appendEvent("voice-1", connectionEpoch, {
    eventId: crypto.randomUUID(),
    source: "system",
    ingestionPolicy: "eligible",
    type: "SessionOwnerChanged",
    payload: { owner: "none" },
  });
  await lastWords("Look up the way there");
  expect(accepted()).toHaveLength(3);
});
