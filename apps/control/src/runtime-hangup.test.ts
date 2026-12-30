import { expect, jest, spyOn, test } from "bun:test";
import { CONTROL_CALL_ELSEWHERE, CONTROL_TAKEN_OVER } from "@overseer/protocol";
import { HeldByWork, type ReplyJudge } from "@overseer/provider-openai";
import { arrival, roundTrip, until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import type {
  OperatorAction,
  OperatorDispatchContext,
  OperatorToolBinding,
} from "@overseer/operator-contract";
import { Ledger } from "./ledger.ts";
import { BRAIN_PROJECT_ID } from "./operator-drivers.ts";
import type { ScheduledReminder } from "./reminders.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { CALL_OVER } from "./source-facts.ts";
import { NOTHING_TO_ADD } from "./voice-note.ts";
import {
  cancelTask,
  FakeOpenAiRealtime,
  FakeOperator,
  Inbox,
  managerFor,
  openAiCall,
  operatorFinish,
  operatorReply,
  resetCommand,
} from "./runtime-fixture.ts";

/** A job the owner delegated by voice, with the tools it was given and the call still up. */
async function delegatedJob(
  options: {
    opened?: Promise<void>;
    lastWordsWaitMs?: number;
    /** What the app that starts the call says about itself. */
    start?: Record<string, unknown>;
    /** The client ID of that app. */
    app?: string;
    judgeReply?: ReplyJudge;
  } = {},
) {
  let tools: OperatorToolBinding | undefined;
  /** Of the request that was started last. */
  let latest: OperatorToolBinding | undefined;
  const operator = new (class extends FakeOperator {
    override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
      latest = context?.tools ?? latest;
      tools ??= latest;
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
    ...(options.judgeReply && { judgeReply: options.judgeReply }),
    jobAlertTiming: { seenWaitMs: 20 },
  });
  const inboxes: Inbox[] = [];
  const finished: string[] = [];
  const ask = async (start: Record<string, unknown> = {}, app?: string) => {
    const inbox = await Inbox.open(
      `ws://127.0.0.1:${runtime.port}/v1/control`,
      app ? { "x-client-id": app } : undefined,
    );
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
    return inbox;
  };
  const connect = async (start?: Record<string, unknown>, app?: string) => {
    const inbox = await ask(start, app);
    const session = await inbox.type("session");
    return { inbox, connectionEpoch: session.connectionEpoch as number };
  };
  const { inbox, connectionEpoch } = await connect(options.start, options.app);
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
  const invoke = (name: string, args: unknown, signal?: AbortSignal) =>
    tools!.invoke(name, args, { toolCallId: crypto.randomUUID(), ...(signal && { signal }) });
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
    ask,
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
        asksFor: "new",
      }),
    invoke,
    change: (name: string, args: unknown = {}) =>
      latest!.invoke(name, args, { toolCallId: crypto.randomUUID() }),
    offered: () => tools!.tools.map(({ name }) => name),
    /** One request is worked on at a time. */
    async finish(text = "Done.") {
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
        text,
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
    /** The app goes away. Its end of the connection closes once the daemon has let go of it. */
    async leave() {
      inbox.socket.close();
      await until(() => inbox.socket.readyState === WebSocket.CLOSED, "the app to be gone");
    },
    dropMedia: () => openAiCall(runtime, "DELETE", { connectionEpoch, reason: "media-recovery" }),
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
  await job.leave();
  expect(await job.recall()).not.toMatchObject({ kind: "denied" });
  expect(await job.remind("Book the hotel")).toMatchObject({ saved: true });
  expect(job.reminders()).toEqual(["Book the hotel"]);
  const [{ id: reminderId, revision }] = job.ledger.reminders.scheduled() as [ScheduledReminder];
  expect(await job.invoke("delete_reminder", { reminderId, revision })).toMatchObject({
    deleted: true,
  });
  expect(job.reminders()).toEqual([]);
});

test("only what acts on the call itself ends with it", async () => {
  await using job = await delegatedJob();
  await job.hangUp();
  await job.leave();
  const ended: string[] = [];
  for (const name of job.offered()) {
    // A tool that is still bound rejects these arguments instead.
    const result = await job.invoke(name, {}).catch(() => "reached");
    if (/no longer active|call is over/u.test(JSON.stringify(result))) ended.push(name);
  }
  expect(ended).toEqual(["end_voice_call"]);
  expect(job.offered().length).toBeGreaterThan(30);
  // Their cards would be on no other device.
  for (const retired of ["pause_reminder", "move_reminder"])
    expect(job.offered()).not.toContain(retired);
});

test("news of a watched thread is kept for a call that waits for new media", async () => {
  await using job = await delegatedJob();
  job.runtime.watchRules.addRule({ name: "Synthetic watch", action: "silent" });

  expect((await job.dropMedia()).ok).toBeTrue();
  const told = job.realtime.watched.length;
  await job.runtime.watchRules.ingest({
    eventId: "synthetic-event",
    source: "t3",
    subjectId: "thread-1",
    kind: "completed",
    title: "Synthetic thread",
    summary: "The synthetic work is done",
    observedAt: new Date().toISOString(),
  });
  await until(() => job.realtime.watched.slice(told).some(({ key }) => key === "t3:thread-1"));
});

test("hanging up before the job has started leaves it the same tools", async () => {
  const { promise: opened, resolve: open } = Promise.withResolvers<void>();
  await using job = await delegatedJob({ opened });
  await job.hangUp();
  await job.leave();
  open();
  await job.given();
  expect(await job.remind("Book the hotel")).toMatchObject({ saved: true });
  expect(await job.invoke("end_voice_call", {})).toMatchObject({ kind: "denied" });
});

test("work that ends the call after the owner did learns that it is over, and ends no other", async () => {
  await using job = await delegatedJob();
  await job.dropMedia();
  // The call can still go on, so nobody may say that it is over.
  expect(await job.invoke("end_voice_call", {})).toMatchObject({ kind: "denied" });
  await job.hangUp();
  expect(await job.invoke("end_voice_call", {})).toMatchObject({ ok: true, ended: true });
  const next = await job.connect({ type: "resume", lastEventSequence: 0 });
  job.realtime.providerSessionId = "rtc_voice_2";
  expect(
    (await openAiCall(job.runtime, "POST", { connectionEpoch: next.connectionEpoch })).ok,
  ).toBeTrue();
  const ended = spyOn(job.realtime, "closeCall");
  expect(await job.invoke("end_voice_call", {})).toMatchObject({ ok: true, ended: true });
  expect(ended).not.toHaveBeenCalled();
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

test("another desktop goes on with the job and the dropped call of the one it displaced", async () => {
  await using job = await delegatedJob();
  const displaced = Promise.withResolvers<{ code: number; reason: string }>();
  job.inbox.socket.addEventListener("close", ({ code, reason }) =>
    displaced.resolve({ code, reason }),
  );
  await openAiCall(job.runtime, "DELETE", {
    connectionEpoch: job.connectionEpoch,
    reason: "media-recovery",
  });

  const { inbox, connectionEpoch } = await job.connect({ type: "resume", lastEventSequence: 0 });
  const recovered = await openAiCall(job.runtime, "POST", { connectionEpoch });
  expect(recovered.ok).toBeTrue();
  expect(await arrival(displaced.promise, "the close")).toEqual(CONTROL_TAKEN_OVER);
  await roundTrip(inbox.socket);

  expect(job.ledger.currentSessionConnection("voice-1")).toMatchObject({
    connectionEpoch,
    owner: "desktop",
  });
  expect(job.ledger.liveCallId("voice-1")).toBeDefined();
  expect(await job.remind("Book the hotel")).toMatchObject({ saved: true });
  await job.finish();
  await until(() => job.ledger.replay("voice-1", 0).events.some((e) => e.type === "TaskCompleted"));
});

test("a call keeps another desktop out until it ended or can no longer recover", async () => {
  await using job = await delegatedJob({ app: "study" });
  const refused = async () => {
    const other = await job.ask({ type: "resume", lastEventSequence: 0 }, "kitchen");
    expect((await other.type("error")).error).toEqual(CONTROL_CALL_ELSEWHERE);
    expect(job.ledger.currentSessionConnection("voice-1")).toMatchObject({ connectionEpoch });
  };
  let { connectionEpoch } = job;
  await refused();
  // It reads the chat all the same.
  const url = `http://127.0.0.1:${job.runtime.port}/v1/conversation`;
  const { events, through } = await (await fetch(url)).json();
  expect(events).not.toEqual([]);
  expect(await (await fetch(`${url}/updates?after=${through}`)).json()).toMatchObject({
    state: "current",
  });

  const drop = () =>
    openAiCall(job.runtime, "DELETE", { connectionEpoch, reason: "media-recovery" });
  expect((await drop()).ok).toBeTrue();
  await refused();
  ({ connectionEpoch } = await job.connect({ type: "resume", lastEventSequence: 0 }, "study"));
  expect((await openAiCall(job.runtime, "POST", { connectionEpoch })).ok).toBeTrue();
  await refused();

  const timers = spyOn(globalThis, "setTimeout");
  expect((await drop()).ok).toBeTrue();
  const giveUp = timers.mock.calls.find(([, delay]) => delay === 60_000);
  timers.mockRestore();
  await refused();
  // The desktop that was in the call never came back.
  (giveUp![0] as () => void)();
  await job.connect({ type: "resume", lastEventSequence: 0 }, "kitchen");
});

test("a refused desktop costs the one in the call nothing, and gets in once it hangs up", async () => {
  await using job = await delegatedJob({ app: "study" });
  const other = await job.ask({ type: "resume", lastEventSequence: 0 }, "kitchen");
  expect((await other.type("error")).error).toEqual(CONTROL_CALL_ELSEWHERE);
  await job.hangUp();
  expect(job.ledger.liveCallId("voice-1")).toBeUndefined();

  // The next call counts from when it starts to connect.
  const started = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const createCall = job.realtime.createCall.bind(job.realtime);
  job.realtime.createCall = async (call) => {
    started.resolve();
    await answered.promise;
    return createCall(call);
  };
  const { connectionEpoch } = job;
  const calling = openAiCall(job.runtime, "POST", { connectionEpoch });
  await arrival(started.promise, "the call");
  const early = await job.ask({ type: "resume", lastEventSequence: 0 }, "kitchen");
  expect((await early.type("error")).error).toEqual(CONTROL_CALL_ELSEWHERE);
  answered.resolve();
  expect((await calling).ok).toBeTrue();
  await job.hangUp();
  await job.connect({ type: "resume", lastEventSequence: 0 }, "kitchen");
});

test("what she asked for as she hung up reaches her phone if it cannot start", async () => {
  await using job = await delegatedJob({ lastWordsWaitMs: 20 });
  await job.hangUp();
  const asked = job.lastWords("Look up the museum's hours");
  await expect(asked).rejects.toBeInstanceOf(HeldByWork);
  expect(job.alerts()).toMatchObject([
    { title: "Look up the museum's hours", job: { status: "failed" }, state: "unread" },
  ]);
});

test("what she asked for as she hung up does not look for its call once the daemon has stopped", async () => {
  await using job = await delegatedJob();
  await job.hangUp();
  using clock = stoppedClock();
  // The job is still at work, so this waits for it.
  const asked = job.lastWords("Look up the museum's hours");
  await clock.through(job.runtime.close());
  const read = spyOn(job.ledger.database, "query");
  await clock.through(asked);
  expect(read).not.toHaveBeenCalled();
  read.mockRestore();
});

test("what she asked for just before hanging up starts afterwards, for the same owner only", async () => {
  await using job = await delegatedJob();
  const { accepted, lastWords } = job;
  await job.hangUp();
  await job.finish();
  await job.leave();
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

test("work that gets their last words knows that the call is over, and no other does", async () => {
  await using job = await delegatedJob();
  const told = () => JSON.stringify(job.operator.actions.at(-1));
  expect(told()).not.toContain(CALL_OVER);
  await job.hangUp();
  await job.lastWords("Add the ticket price, and hang up", "steer_operator");
  expect(told()).toContain("Add the ticket price");
  expect(told()).toContain(CALL_OVER);

  await job.finish();
  await job.lastWords("Hang up, and look up the museum's hours");
  await until(() => told().includes("museum"));
  expect(told()).toContain(CALL_OVER);
});

test("work that has nothing to tell after the call ends without a word, and is not tried again", async () => {
  await using job = await delegatedJob();
  await job.finish();
  await job.hangUp();
  await until(() => job.alerts().length === 1);
  await job.lastWords("Hang up now");
  await job.finish(NOTHING_TO_ADD);
  const { events } = job.ledger.replay("voice-1", 0);
  const ended = events.findLast(({ type }) => type === "TaskCompleted")!;
  expect(ended.payload).toEqual({ isSilent: true });
  expect(events.filter(({ type }) => type === "AssistantTurnFinal")).toHaveLength(1);
  expect(job.operator.actions).toHaveLength(2);
  const awaited = job.ledger.database.query("SELECT 1 FROM job_alerts WHERE task_id = ?");
  await until(() => awaited.get(ended.taskId!) === null);
  expect(job.alerts()).toHaveLength(1);
  // Left open, it would count as work of the conversation for good.
  expect(job.ledger.delegationForTask("voice-1", ended.taskId!)?.callbackState).toBe("sent");
});

test.each([true, false])(
  "work that ends the call has the line wait for its result only if they want to hear it: %p",
  async (hearResultFirst) => {
    await using job = await delegatedJob();
    const requestCallEnd = jest.fn((_call: object, _how: object) => true);
    Object.assign(job.realtime, { requestCallEnd });
    expect(await job.invoke("end_voice_call", { hearResultFirst })).toMatchObject({ ending: true });
    expect(requestCallEnd.mock.calls[0]![1]).toMatchObject({ waitForResult: hearResultFirst });
    await job.finish(NOTHING_TO_ADD);
    await until(() => job.realtime.outputs.length > 0);
    expect(job.realtime.outputs.map(({ output }) => output)).toEqual([
      { status: "completed", isSilent: true },
    ]);
  },
);

test("work that is asked whether it left something out can still end without a word", async () => {
  await using job = await delegatedJob({
    judgeReply: async ({ reply }) => (reply ? "complete" : "partial"),
  });
  await job.finish();
  await job.hangUp();
  await job.lastWords("Hang up now");
  operatorReply(job.operator, "nothing", NOTHING_TO_ADD);
  operatorFinish(job.operator, "nothing-done");
  await until(() => job.operator.actions.length === 3);
  await job.finish(NOTHING_TO_ADD);
  const { events } = job.ledger.replay("voice-1", 0);
  const ended = events.findLast(({ type }) => type === "TaskCompleted")!;
  expect(ended.payload).toEqual({ isSilent: true });
});

/** The gateway keeps what she promised, and hands it over with the hang-up or once nobody came back. */
test.each([true, false])("what a dropped call left to do starts, hung up: %p", async (hangsUp) => {
  await using job = await delegatedJob();
  await job.finish();
  expect((await job.dropMedia()).ok).toBeTrue();
  const closed = spyOn(job.realtime, "closeCall");
  if (hangsUp) await job.hangUp();
  expect(closed.mock.calls as unknown[]).toEqual(hangsUp ? [["voice-1", { hungUp: true }]] : []);
  await job.lastWords("The Marlin, not the Heron.");
  expect(job.accepted()).toHaveLength(2);
});

/** What she promised as the call ended is done by work that begins once it is over. */
test.each(["nothing", "a Reset", "a withdrawal of the access", "another owner"])(
  "a rule corrected as the owner hung up is saved afterwards, unless ended by %s",
  async (ending) => {
    await using job = await delegatedJob();
    const store = job.ledger.standingInstructions;
    const { id, revision } = store.change({ action: "add", text: "Order the Heron." }, "assistant")
      .instructions[0]!;
    await job.hangUp();
    await job.finish();
    await job.leave();
    await job.lastWords("The Marlin, not the Heron.");
    expect(job.accepted()).toHaveLength(2);
    expect(await job.change("list_standing_instructions")).toMatchObject({
      instructions: [{ id, text: "Order the Heron." }],
    });

    if (ending === "a withdrawal of the access")
      job.ledger.database.run("UPDATE sessions SET status = 'revoked'");
    if (ending === "another owner")
      await job.connect({ type: "resume", lastEventSequence: 0, owner: "android" });
    if (ending === "a Reset") {
      // Work under way refuses one until it is over or stopped.
      await job.finish();
      const { inbox, connectionEpoch } = await job.connect({
        type: "resume",
        lastEventSequence: 0,
      });
      inbox.socket.send(JSON.stringify(resetCommand("voice-1", connectionEpoch)));
      await until(() => job.ledger.operatorGeneration("voice-1")?.threadGeneration === 2);
    }
    const text = "Order the Marlin.";
    const isSaved = ending === "nothing";
    expect(await job.change("update_standing_instruction", { id, revision, text })).toMatchObject(
      isSaved ? { saved: true } : { kind: "denied" },
    );
    expect(store.list()).toMatchObject([{ text: isSaved ? text : "Order the Heron." }]);
  },
);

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

test("what she asked for before a Reset does not start after it", async () => {
  await using job = await delegatedJob();
  await job.hangUp();
  await job.finish();
  job.inbox.socket.send(JSON.stringify(resetCommand("voice-1", job.connectionEpoch)));
  await until(() => job.ledger.operatorGeneration("voice-1")?.threadGeneration === 2);
  await job.lastWords("Look up the museum's hours");
  expect(job.accepted()).toHaveLength(1);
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
