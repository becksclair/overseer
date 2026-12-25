import { expect, spyOn, test } from "bun:test";
import { CONTROL_CALL_ELSEWHERE, CONTROL_TAKEN_OVER } from "@overseer/protocol";
import { arrival, roundTrip, until } from "@overseer/test-support";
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
      }),
    invoke,
    /** The owner presses a button on a reminder's card. */
    press(card: { approvalId: string; taskId: string }, decision: "approve" | "deny") {
      inbox.socket.send(
        JSON.stringify({
          protocolVersion: 1,
          sessionId: "voice-1",
          provider: "openai",
          connectionEpoch,
          eventId: "press",
          commandId: "press",
          taskId: card.taskId,
          source: "desktop",
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          type: "ApprovalRespond",
          payload: { approvalId: card.approvalId, decision },
        }),
      );
    },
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
    dropMedia: () => openAiCall(runtime, "DELETE", { connectionEpoch, reason: "media-recovery" }),
    reminders: () => ledger.reminders.scheduled().map(({ title }) => title),
    async [Symbol.asyncDispose]() {
      for (const { socket } of inboxes) socket.close();
      await runtime.close();
      ledger.close();
    },
  };
}

/** The next card of that kind that the app is asked to show. */
async function pendingCard(inbox: Inbox, action: "pause" | "move") {
  for (;;) {
    const card = (await inbox.type(`reminder.${action}`))[action];
    if (card?.state === "pending") return card as { approvalId: string; taskId: string };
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
    const first = await Promise.race([pendingCard(job.inbox, "pause"), asked]);
    expect(first).toMatchObject({ state: "pending" });
    return first as { approvalId: string; taskId: string };
  };

  const paused = job.invoke("pause_reminder", { reminderId: bins });
  const shown = await card(paused);
  expect(scheduled()).toEqual(["Put the bins out", "Water the plants"]);
  job.press(shown, "approve");
  expect(await paused).toMatchObject({ kind: "approval", outcome: "paused" });
  expect(scheduled()).toEqual(["Water the plants"]);

  // Nobody can press a card for a call that has ended.
  const unpressed = job.invoke("pause_reminder", { reminderId: plants });
  await card(unpressed);
  const told = job.realtime.watched.length;
  await job.hangUp();
  expect(await unpressed).not.toMatchObject({ outcome: "paused" });
  expect(scheduled()).toEqual(["Water the plants"]);
  // There is no call left to tell.
  expect(job.realtime.watched).toHaveLength(told);
});

test("news of a card or a watched thread is kept for a call that waits for new media", async () => {
  await using job = await delegatedJob({ start: { reminderPauseCards: 1 } });
  await job.remind("Call Ilse");
  const [reminder] = job.ledger.reminders.scheduled();
  const answer = job.invoke("pause_reminder", { reminderId: reminder!.id });
  const card = await pendingCard(job.inbox, "pause");
  job.runtime.watchRules.addRule({ name: "Synthetic watch", action: "silent" });

  expect((await job.dropMedia()).ok).toBeTrue();
  const told = job.realtime.watched.length;
  job.press(card, "approve");
  await answer;
  await job.runtime.watchRules.ingest({
    eventId: "synthetic-event",
    source: "t3",
    subjectId: "thread-1",
    kind: "completed",
    title: "Synthetic thread",
    summary: "The synthetic work is done",
    observedAt: new Date().toISOString(),
  });
  const since = () => job.realtime.watched.slice(told).map(({ key }) => key);
  await until(() => since().includes("t3:thread-1"));
  expect(since().some((key) => key.startsWith("reminder-card:"))).toBeTrue();
});

const changes = {
  pause: { tool: "pause_reminder", asked: 'pause the reminder titled "Call Ilse"', done: "paused" },
  move: {
    tool: "move_reminder",
    asked:
      'move the reminder titled "Call Ilse" to Saturday, 3 January 2099 at 19:00 (Europe/Madrid)',
    done: "moved",
  },
} as const;
const endings = {
  approved: { heard: "The owner approved and it is done" },
  declined: { heard: "The owner declined, so nothing changed" },
  "approved too late": { heard: "Answered, and the change was not made" },
  // The database refuses to record the decline, so the card is settled as failed.
  "declined but not recorded": { heard: "Answered, and the change was not made" },
  // Nothing can be settled, so the card stays claimed by an answer nobody can name.
  "answered but never settled": { heard: "Answered, but it is not known whether" },
  "left unanswered": { heard: "Closed without an answer" },
} as const;

/** Makes the database refuse a card's step, as a full disk would. */
const refuseStatus = (ledger: Ledger, when: string) =>
  ledger.database.run(`CREATE TRIGGER refused BEFORE UPDATE OF status ON daemon_reminder_pauses
    WHEN ${when} BEGIN SELECT RAISE(ABORT, 'full'); END`);

for (const [action, { tool, asked, done }] of Object.entries(changes))
  for (const [ending, { heard }] of Object.entries(endings))
    test(`the call hears that a card to ${action} a reminder is waiting, then once that it was ${ending}`, async () => {
      await using job = await delegatedJob({
        start: { reminderPauseCards: 1, reminderCreateCards: 1, reminderMoveCards: 1 },
      });
      await job.remind("Call Ilse");
      const [reminder] = job.ledger.reminders.scheduled();
      const notes = () =>
        job.realtime.watched.filter(({ key }) => key.startsWith("reminder-card:"));

      const run = new AbortController();
      const args = {
        reminderId: reminder!.id,
        ...(action === "move" && { dueAt: "2099-01-03T19:00:00+01:00" }),
      };
      const answer = job.invoke(tool, args, run.signal);
      const card = await pendingCard(job.inbox, action as keyof typeof changes);
      // While the card is open she is told that it waits, and not that anything happened.
      expect(notes().map(({ brief }) => brief)).toEqual([
        `Waiting for an answer, nothing has changed yet: a card in the Overseer app asks to ${asked}. It is in the conversation there, and while that is closed the app shows "Your answer is needed" instead. Only the card's buttons can approve it, a spoken yes cannot.`,
      ]);

      if (ending === "approved too late")
        job.ledger.reminders.update(
          reminder!.id,
          { revision: reminder!.revision, title: "Call Ilse back" },
          Date.now(),
        );
      if (ending === "declined but not recorded") refuseStatus(job.ledger, "NEW.status = 'denied'");
      if (ending === "answered but never settled")
        refuseStatus(job.ledger, "OLD.status = 'claimed'");

      if (ending !== "left unanswered")
        job.press(card, ending.startsWith("declined") ? "deny" : "approve");
      if (ending === "answered but never settled")
        await until(
          () =>
            job.ledger.database
              .query<{ status: string }, []>("SELECT status FROM daemon_reminder_pauses")
              .get()?.status === "claimed",
        );
      // The job is stopped while the card is still open, or before it could be settled.
      if (ending === "left unanswered" || ending === "answered but never settled") run.abort();

      expect(await answer).toMatchObject(
        {
          approved: { outcome: done },
          declined: { outcome: "denied" },
          "approved too late": { outcome: "stale" },
          "declined but not recorded": { outcome: "failed" },
          "answered but never settled": { kind: "denied" },
          "left unanswered": { kind: "denied" },
        }[ending as keyof typeof endings],
      );
      expect(notes()).toHaveLength(2);
      expect(notes()[1]!.brief).toContain(heard);
      expect(notes()[1]!.brief).toContain(asked);
      // One card, so what came of it replaces that it was waiting.
      expect(notes()[1]!.key).toBe(notes()[0]!.key);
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
