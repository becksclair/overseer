import { expect, spyOn, test } from "bun:test";
import { until } from "@overseer/test-support";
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
} from "./runtime-fixture.ts";

/** A job the owner delegated by voice, with the tools it was given and the call still up. */
async function delegatedJob(
  options: {
    opened?: Promise<void>;
    lastWordsWaitMs?: number;
    /** What the app that starts the call says about itself. */
    start?: Record<string, unknown>;
  } = {},
) {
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
  const realtime = new FakeOpenAiRealtime();
  const runtime = await createOperatorRuntime({
    ledger,
    operators,
    openAiRealtime: realtime,
    authenticate: () => ({ kind: "admin" }),
    lastWordsWaitMs: options.lastWordsWaitMs,
    jobAlertTiming: { seenWaitMs: 20 },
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
  const { inbox, connectionEpoch } = await connect(options.start);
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
    realtime,
    operator,
    /** What the owner said just before hanging up, once the gateway has judged it. */
    lastWords: (
      instruction: string,
      name: "delegate_to_operator" | "steer_operator" = "delegate_to_operator",
    ) =>
      runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: crypto.randomUUID(),
        name,
        instruction,
        afterHangUp: true,
      }),
    accepted: () =>
      ledger.replay("voice-1", 0).events.filter(({ type }) => type === "TaskAccepted"),
    alerts: () => ledger.phoneErrands.listInboxItems({ kind: "job_result" }),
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
        settledBy: "tomorrow at six in the evening",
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

/** The next pause card that the app is asked to show. */
async function pendingPause(inbox: Inbox) {
  for (;;) {
    const { pause } = await inbox.type("reminder.pause");
    if (pause?.state === "pending") return pause;
  }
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
  expect(usable.toSorted()).toEqual([
    "list_reminders",
    "peek_context",
    "save_reminder",
    "search_pointers",
  ]);
  expect(job.offered()).toContain("end_voice_call");
  expect(job.offered()).toContain("add_standing_instruction");
});

test("a reminder is paused from a call only once its card is pressed", async () => {
  await using job = await delegatedJob({
    start: { reminderPauseCards: 1, reminderCreateCards: 1, reminderMoveCards: 1 },
  });
  const weekly = (title: string) =>
    job.ledger.reminders.create(
      { title, cron: "0 20 * * 1", timezone: "Europe/Madrid" },
      Date.now(),
    ).reminder.id;
  const scheduled = () => job.reminders().toSorted();
  const bins = weekly("Put the bins out");
  const plants = weekly("Water the plants");
  /** The card that `asked` waits on. A tool that answers without one fails here. */
  const card = async (asked: Promise<unknown>) => {
    const first = await Promise.race([pendingPause(job.inbox), asked]);
    expect(first).toMatchObject({ state: "pending" });
    return first as { approvalId: string; taskId: string };
  };

  const paused = job.invoke("pause_reminder", { reminderId: bins });
  const { approvalId, taskId } = await card(paused);
  expect(scheduled()).toEqual(["Put the bins out", "Water the plants"]);
  job.inbox.socket.send(
    JSON.stringify({
      protocolVersion: 1,
      sessionId: "voice-1",
      provider: "openai",
      connectionEpoch: job.connectionEpoch,
      eventId: "press",
      commandId: "press",
      taskId,
      source: "desktop",
      ingestionPolicy: "eligible",
      createdAt: new Date().toISOString(),
      type: "ApprovalRespond",
      payload: { approvalId, decision: "approve" },
    }),
  );
  expect(await paused).toMatchObject({ kind: "approval", outcome: "paused" });
  expect(scheduled()).toEqual(["Water the plants"]);

  // Nobody can press a card for a call that has ended.
  const unpressed = job.invoke("pause_reminder", { reminderId: plants });
  await card(unpressed);
  await job.hangUp();
  expect(await unpressed).not.toMatchObject({ outcome: "paused" });
  expect(scheduled()).toEqual(["Water the plants"]);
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

test("a result reaches the owner once a dropped call can no longer recover", async () => {
  await using job = await delegatedJob();
  const timers = spyOn(globalThis, "setTimeout");
  const dropped = await openAiCall(job.runtime, "DELETE", {
    connectionEpoch: job.connectionEpoch,
    reason: "media-recovery",
  });
  expect(dropped.ok).toBeTrue();
  const [giveUp, ...others] = timers.mock.calls.filter(([, delay]) => delay === 60_000);
  timers.mockRestore();
  expect(others).toEqual([]);

  await job.finish();
  await Bun.sleep(50);
  expect(job.alerts()).toEqual([]);
  // Nobody came back within the minute.
  (giveUp![0] as () => void)();
  await until(() => job.alerts().length === 1);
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
  const asked = job.lastWords("Look up the museum's hours");
  await expect(asked).rejects.toThrow("already handling");
  expect(job.alerts()).toMatchObject([
    { title: "Look up the museum's hours", job: { status: "failed" }, state: "unread" },
  ]);
});

test("what she asked for just before hanging up starts afterwards, for the same owner only", async () => {
  await using job = await delegatedJob();
  const { accepted, lastWords } = job;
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

test("calling straight back does not lose what she asked for as she hung up", async () => {
  await using job = await delegatedJob();
  await job.hangUp();
  await job.finish();
  job.realtime.activeSessions.clear();
  job.realtime.providerSessionId = "rtc_voice_2";
  expect(
    (await openAiCall(job.runtime, "POST", { connectionEpoch: job.connectionEpoch })).ok,
  ).toBeTrue();
  await job.lastWords("Look up the museum's hours");
  expect(job.accepted()).toHaveLength(2);
});

test.each([
  ["arrives", "accepted", []],
  ["is refused", "rejected", [{ title: "Add the ticket price", state: "unread" }]],
  ["may not arrive", "indeterminate", [{ title: "Add the ticket price", state: "unread" }]],
] as const)("an addition she made as she hung up that %s", async (_case, kind, alerts) => {
  await using job = await delegatedJob();
  await job.hangUp();
  job.operator.dispatch = async ({ commandId }) =>
    kind === "accepted"
      ? { kind, commandId, evidence: "projection_correlated" }
      : { kind, commandId, reason: "fixture" };
  await job.lastWords("Add the ticket price", "steer_operator").catch(() => undefined);
  expect(job.alerts()).toMatchObject(alerts as never);
  expect(job.alerts()).toHaveLength(alerts.length);
});

test("a last request for her screen reaches her phone", async () => {
  await using job = await delegatedJob();
  await job.hangUp();
  const request = {
    voiceSessionId: "voice-1",
    providerSessionId: "rtc_voice_1",
    providerCallId: "last-words",
    text: "Close that window",
  };
  job.runtime.handleLastWordsDropped({ ...request, providerSessionId: "another-call" });
  expect(job.alerts()).toEqual([]);
  job.runtime.handleLastWordsDropped(request);
  expect(job.alerts()).toMatchObject([{ title: "Close that window", state: "unread" }]);
});

test("her last words start nothing once her access was withdrawn", async () => {
  await using job = await delegatedJob();
  await job.hangUp();
  await job.finish();
  job.ledger.database.run("UPDATE sessions SET status = 'revoked' WHERE session_id = 'voice-1'");
  await job.lastWords("Look up the museum's hours");
  expect(job.accepted()).toHaveLength(1);
  expect(job.alerts().filter(({ title }) => title.includes("museum"))).toEqual([]);
});
