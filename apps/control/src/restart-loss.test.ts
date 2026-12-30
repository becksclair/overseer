/**
 * What the update of the app that hosts the daemon has to wait for. That app rests while the owner
 * works on another computer, so only the daemon knows. Real sockets against the real daemon.
 */
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { until } from "@overseer/test-support";
import { connect, onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import { command, task } from "./brain-driver-fixture.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { send, startTypedWork, waitsAgain } from "./typed-work-fixture.ts";

useBrainDaemon();
afterEach(() => void setSystemTime());

const HOUR = 60 * 60_000;

async function onTheMac(options: Partial<OperatorRuntimeOptions> = {}) {
  const work = await startTypedWork(options);
  const mac = await work.owner("mac");
  return {
    work,
    mac,
    ask: (id: string) => mac.socket.send(task("mac", mac.socket.epoch, id, "Look at the menu.")),
    /** Another computer takes the conversation over, and the app on the Mac rests. */
    async takeOver() {
      const cards = { actionApprovalCards: 1, pluginApprovalCards: 1, messageApprovalCards: 1 };
      const init = { type: "resume", owner: "desktop", ...cards };
      const other = await connect(work.runtime.port!, "mac", init, "other-computer");
      onCleanup(() => other.close());
      return other;
    },
    async losesWork() {
      const url = `http://127.0.0.1:${work.runtime.port}/v1/android/devices/activity`;
      return ((await (await fetch(url)).json()) as { losesWork: boolean }).losesWork;
    },
    /** Moves signs of life of the work two hours back. */
    silence(what: "all" | "start" = "all") {
      const before = new Date(Date.now() - 2 * HOUR).toISOString();
      const { database } = work.ledger;
      database.run("UPDATE task_dispatches SET updated_at = ?", [before]);
      database.run("UPDATE brain_subagents SET updated_at = ?", [before]);
      if (what === "start") return;
      database.run("UPDATE session_events SET created_at = ?", [before]);
      database.run("UPDATE brain_subagent_entries SET committed_at = ?", [before]);
    },
  };
}

test("a restart would end a request that runs, until it is silent for an hour", async () => {
  const { work, ask, takeOver, losesWork } = await onTheMac();
  expect(await losesWork()).toBe(false);
  const release = work.keepBusy();
  ask("first");
  await until(() => work.requests.length > 0);
  await takeOver();
  expect(await losesWork()).toBe(true);

  const start = Date.now();
  setSystemTime(new Date(start + 0.9 * HOUR));
  expect(await losesWork()).toBe(true);
  setSystemTime(new Date(start + 1.1 * HOUR));
  expect(await losesWork()).toBe(false);

  setSystemTime();
  release();
  await until(() => work.state("first") === "completed");
  expect(await losesWork()).toBe(false);
});

test.each([
  ["a request", true],
  ["a helper that outlives its request", false],
])("a restart would end %s that waits for a card, however long it is silent", async (_, wait) => {
  const { work, mac, takeOver, losesWork, silence } = await onTheMac();
  const id = await mac.upload("menu.txt", "Menu");
  const [name, args] = send("Ana", `overseer-file:${id}`);
  work.follow([[name, { ...args, wait }], ...(wait ? [waitsAgain] : [])]);
  const input = task("mac", mac.socket.epoch, "send", "Send the menu to Ana");
  input.payload.attachmentIds.push(id);
  mac.socket.send({ ...input, source: "desktop" });
  const card = (await mac.card())!;
  if (wait) await until(() => work.requests.at(-1)?.got.startsWith("wait_agent "));
  else await until(() => work.state("send") === "completed");
  const other = await takeOver();
  expect(await losesWork()).toBe(true);
  silence();
  expect(await losesWork()).toBe(true);

  other.send({
    ...command("mac", other.epoch, "answer"),
    type: "ApprovalRespond",
    taskId: card.taskId,
    payload: { approvalId: card.approvalId, decision: "deny" },
  });
  const helpers = work.ledger.database.query<{ status: string }, []>(
    "SELECT status FROM brain_subagents",
  );
  await until(() => helpers.all().every(({ status }) => status !== "running"));
  await until(() => work.state("send") === "completed");
  expect(await losesWork()).toBe(false);
});

test("a request holds the update by its progress, and not by a question that nobody answers", async () => {
  const { work, ask, losesWork, silence } = await onTheMac();
  const release = work.keepBusy();
  ask("first");
  await until(() => work.requests.length > 0);
  work.ledger.appendTaskEvent("first", {
    type: "TaskQuestion",
    eventId: "question",
    source: "operator",
    ingestionPolicy: "eligible",
    payload: {
      questionId: "when",
      prompt: "Which time?",
      questions: [{ header: "Time", question: "Which time?", options: [] }],
    },
  });
  silence("start");
  expect(await losesWork()).toBe(true);
  silence();
  expect(await losesWork()).toBe(false);
  release();
});

test("a helper holds the update by its progress", async () => {
  const { work, losesWork, silence } = await onTheMac();
  const { subagents } = work.ledger;
  subagents.create({
    agentId: "helper",
    voiceSessionId: "mac",
    threadGeneration: work.ledger.operatorGeneration("mac")!.threadGeneration,
    agentType: "general",
    taskName: "Look",
    plugins: [],
    model: { instanceId: "fixture", model: "fixture", options: [] },
  });
  subagents.updateStatus("helper", "running");
  silence("start");
  expect(await losesWork()).toBe(false);
  subagents.transcripts.commit("subagent:helper", { kind: "admission", payload: "{}" });
  expect(await losesWork()).toBe(true);
});

test("a request in the queue goes on after a restart", async () => {
  const { work, ask, losesWork, silence } = await onTheMac();
  const release = work.keepBusy();
  ask("first");
  await until(() => work.requests.length > 0);
  ask("second");
  await until(() => work.state("second") === "queued");
  silence();
  const fresh = new Date().toISOString();
  work.ledger.database.run("UPDATE task_dispatches SET updated_at = ? WHERE state = 'queued'", [
    fresh,
  ]);
  expect(await losesWork()).toBe(false);
  release();
});

test("a restart would end a call on another computer, until it is silent for an hour", async () => {
  const { work, takeOver, losesWork, silence } = await onTheMac({
    openAiRealtime: new FakePhoneRealtime(),
  });
  const other = await takeOver();
  await openCall(work.runtime, "mac", other.epoch);
  const start = Date.now();
  silence();
  expect(await losesWork()).toBe(true);
  // The daemon was never told that it ended.
  setSystemTime(new Date(start + 1.1 * HOUR));
  expect(await losesWork()).toBe(false);

  // One of two hours, in which they talk.
  setSystemTime(new Date(start + 1.5 * HOUR));
  work.ledger.appendEvent("mac", other.epoch, {
    type: "UserTurnFinal",
    eventId: "turn",
    source: "openai",
    ingestionPolicy: "eligible",
    payload: { turnId: "turn", text: "Is it open?" },
  });
  setSystemTime(new Date(start + 2 * HOUR));
  expect(await losesWork()).toBe(true);
});

test("a restart would end a call in Analysis Mode while they talk, though nothing of it is stored", async () => {
  const { work, takeOver, losesWork, silence } = await onTheMac({
    openAiRealtime: new FakePhoneRealtime(),
  });
  const other = await takeOver();
  await openCall(work.runtime, "mac", other.epoch);
  const start = Date.now();
  setSystemTime(new Date(start + 1.4 * HOUR));
  silence();
  expect(await losesWork()).toBe(false);
  const events = work.ledger.replay("mac", 0).events.length;
  work.runtime.recordVoiceTurn({
    voiceSessionId: "mac",
    providerSessionId: "rtc_mac",
    role: "user",
    text: "What did you hear?",
    startMs: 0,
    analysis: true,
  });
  expect(work.ledger.replay("mac", 0).events).toHaveLength(events);
  setSystemTime(new Date(start + 1.5 * HOUR));
  expect(await losesWork()).toBe(true);

  // Its media is replaced, which goes on with the same call.
  const recover = await fetch(`http://127.0.0.1:${work.runtime.port}/v1/openai/calls`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: "mac",
      connectionEpoch: other.epoch,
      reason: "media-recovery",
    }),
  });
  expect(recover.ok).toBe(true);
  await openCall(work.runtime, "mac", other.epoch);
  silence();
  expect(await losesWork()).toBe(true);
  setSystemTime(new Date(start + 2.5 * HOUR));
  expect(await losesWork()).toBe(false);
});

test("a restart would end a phone call, until nobody has spoken for an hour", async () => {
  const { work, losesWork } = await onTheMac({ openAiRealtime: new FakePhoneRealtime() });
  const init = { type: "start", owner: "desktop", sessionChannel: "phone_call" };
  const bridge = await connect(work.runtime.port!, "phone-line-1", init, "bridge");
  await work.phoneCall("phone-line-1", bridge.epoch);
  // The daemon was never told that it ended, and goes on showing it.
  bridge.close();
  const start = Date.now();
  setSystemTime(new Date(start + 0.9 * HOUR));
  expect(await losesWork()).toBe(true);
  setSystemTime(new Date(start + 1.1 * HOUR));
  expect(await losesWork()).toBe(false);
});

test("a call that did not start holds no update while its hang-up is unconfirmed", async () => {
  const starting = Promise.withResolvers<never>();
  const entered = Promise.withResolvers<void>();
  const realtime = new FakePhoneRealtime();
  realtime.createCall = () => {
    entered.resolve();
    return starting.promise;
  };
  const { work, takeOver, losesWork } = await onTheMac({ openAiRealtime: realtime });
  const other = await takeOver();
  const call = openCall(work.runtime, "mac", other.epoch).then(
    () => "up",
    () => "failed",
  );
  await entered.promise;
  expect(await losesWork()).toBe(true);
  starting.reject(
    Object.assign(new Error("The hang-up was not confirmed"), {
      code: "provider-hangup-unconfirmed",
      retryHangup: async () => {},
    }),
  );
  expect(await call).toBe("failed");
  expect(await losesWork()).toBe(false);
});

test("a clock that is set back does not extend the hour, and what goes on still counts", async () => {
  const { work, ask, losesWork } = await onTheMac();
  const start = Date.now();
  setSystemTime(new Date(start + 3 * HOUR));
  const release = work.keepBusy();
  ask("first");
  await until(() => work.requests.length > 0);
  expect(await losesWork()).toBe(true);
  setSystemTime(new Date(start + 3 * HOUR - 60_000));
  expect(await losesWork()).toBe(true);
  setSystemTime(new Date(start));
  expect(await losesWork()).toBe(false);

  work.ledger.appendTaskEvent("first", {
    type: "TaskProgress",
    eventId: "progress",
    source: "operator",
    ingestionPolicy: "eligible",
    payload: { message: "Still looking" },
  });
  expect(await losesWork()).toBe(true);
  release();
});

test("a restart would end the answer to a side question", async () => {
  const answer = Promise.withResolvers<never>();
  const { takeOver, losesWork } = await onTheMac({
    btwMode: {
      model: { instanceId: "fixture", model: "fixture", options: [] },
      brain: { createEphemeral: () => answer.promise, discard: async () => {} },
    },
  });
  const other = await takeOver();
  other.send({ type: "btw.ask", sessionId: "mac", requestId: "aside", question: "Is it open?" });
  await until(losesWork);
  answer.reject(new Error("The model is away"));
  await until(async () => !(await losesWork()));
});

test("a restart would end a routine that runs, until it is silent for an hour", async () => {
  const { work, losesWork } = await onTheMac();
  const { reminders, database } = work.ledger;
  const now = Date.now();
  const action = { executor: "learning", input: null };
  reminders.createRoutine(
    { title: "Review", cron: "0 8 * * *", timezone: "UTC", action },
    now - 48 * HOUR,
  );
  reminders.fireDue(now, now - 48 * HOUR);
  expect(await losesWork()).toBe(false);
  const start = (at: number) =>
    database.run("UPDATE routine_executions SET state = 'running', started_at = ?", [at]);
  start(now);
  expect(await losesWork()).toBe(true);
  start(now - 1.1 * HOUR);
  expect(await losesWork()).toBe(false);

  const { runId } = database
    .query<{ runId: string }, []>("SELECT run_id AS runId FROM routine_executions")
    .get()!;
  work.ledger.routineTranscripts.transcripts.commit(`routine:${runId}`, {
    kind: "admission",
    payload: "{}",
  });
  expect(await losesWork()).toBe(true);
});
