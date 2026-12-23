import { afterEach, describe, expect, test } from "bun:test";
import type { PhoneInboxItem } from "@overseer/protocol";
import type { JobJudge } from "@overseer/provider-openai";
import { JobAlerts, type JobWorkers } from "./job-alerts.ts";
import { Ledger } from "./ledger.ts";
import {
  cancelTask,
  cleanUpRuntimeDatabases,
  createT3OperatorRuntime,
  FakeOpenAiRealtime,
  FakeOperator,
  managerFor,
  openAiCall,
  operatorFail,
  operatorFinish,
  operatorReply,
  runtimeDatabasePath,
  taskCommand,
  until,
  voiceTask,
} from "./runtime-fixture.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  await cleanUpRuntimeDatabases();
});

const RESULT = "Hotel Sol is the best: 90 euros and close to the station.";
type Judged = Parameters<JobJudge>[0];
type Verdict = Awaited<ReturnType<JobJudge>>;

const jobs = (ledger: Ledger) =>
  ledger.phoneErrands.listInboxItems({ kind: "job_result" }).toReversed();
const open = (ledger: Ledger) =>
  ledger.database.query<{ n: number }, []>("SELECT count(*) AS n FROM job_alerts").get()!.n;

/** A job delegated on a live call. */
async function delegated(verdict: (input: Judged) => Partial<Verdict> = () => ({})) {
  const operator = new FakeOperator();
  const judged: Judged[] = [];
  const job = await voiceTask(operator, {
    judgeJob: async (input) => {
      judged.push(input);
      return { told: false, stands: "done", ...verdict(input) };
    },
    jobAlertTiming: { seenWaitMs: 60, startDelayMs: 0 },
  });
  cleanups.push(job.close);
  const { runtime, session, inbox } = job;
  const taskId = runtime.ledger
    .replay("voice-1", 0)
    .events.find(({ type }) => type === "TaskAccepted")!.taskId!;
  return {
    ...job,
    operator,
    judged,
    taskId,
    hangUp: () => openAiCall(runtime, "DELETE", { connectionEpoch: session.connectionEpoch }),
    says: (text: string, startMs = 1_000) =>
      runtime.recordVoiceTurn({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        role: "assistant",
        text,
        startMs,
      }),
    finish: async () => {
      operatorReply(operator, "reply", RESULT);
      operatorFinish(operator, "done");
      await until(() => job.types().includes("TaskCompleted"));
    },
    ack: (seen?: true) =>
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, crypto.randomUUID()),
          taskId: undefined,
          type: "ClientAck",
          payload: {
            throughSequence: runtime.ledger.replay("voice-1", 0).events.at(-1)!.sequence,
            ...(seen && { seen }),
          },
        }),
      ),
    settled: () => until(() => open(runtime.ledger) === 0),
  };
}

describe("a delegated job", () => {
  test("alerts once when it finishes after the owner hung up", async () => {
    const job = await delegated();
    await job.hangUp();
    job.inbox.socket.close();
    await job.finish();
    await job.settled();
    expect(jobs(job.runtime.ledger)).toMatchObject([
      {
        state: "unread",
        priority: "high",
        sessionId: "voice-1",
        title: "Count the files and name the branch",
        summary: RESULT,
        lockScreenSummary: "A job is finished.",
        job: { status: "finished", eventSequence: expect.any(Number) },
      },
    ]);
    expect(job.judged).toMatchObject([{ result: RESULT, said: [], callPlaced: false }]);
  });

  test("waits for the call to end, then stays quiet if she told them", async () => {
    const job = await delegated(({ said }) => ({ told: said.length > 0 }));
    await job.finish();
    await until(() => job.openAiRealtime.outputs.length > 0);
    job.says("Take Hotel Sol, it costs 90 euros.");
    await Bun.sleep(100);
    expect(job.judged).toEqual([]);
    await job.hangUp();
    await job.settled();
    expect(job.judged).toMatchObject([{ said: ["Take Hotel Sol, it costs 90 euros."] }]);
    expect(jobs(job.runtime.ledger)).toEqual([]);
  });

  test("alerts if the call ended before she got to the result", async () => {
    const job = await delegated();
    await job.finish();
    await until(() => job.openAiRealtime.outputs.length > 0);
    await job.hangUp();
    await job.settled();
    expect(jobs(job.runtime.ledger)).toMatchObject([{ job: { status: "finished" } }]);
  });

  test("stays quiet if it was open in front of them, but not if an app only received it", async () => {
    const shown = await delegated();
    await shown.hangUp();
    await shown.finish();
    shown.ack(true);
    await shown.settled();
    expect(jobs(shown.runtime.ledger)).toEqual([]);

    const received = await delegated();
    await received.hangUp();
    await received.finish();
    received.ack();
    await received.settled();
    expect(jobs(received.runtime.ledger)).toHaveLength(1);
    // Opening the conversation later settles the alert.
    received.ack(true);
    await until(() => jobs(received.runtime.ledger)[0]!.state === "read");
  });

  test("tells a failure and a result that needs the owner apart, and drops a cancelled job", async () => {
    const failed = await delegated();
    await failed.hangUp();
    // The first failure is retried quietly.
    operatorFail(failed.operator, "broken", "The booking site did not answer.");
    await until(() => failed.operator.actions.length === 2);
    operatorFail(failed.operator, "broken-again", "The booking site did not answer.");
    await failed.settled();
    expect(jobs(failed.runtime.ledger)).toMatchObject([
      {
        summary: expect.stringContaining("The booking site did not answer."),
        lockScreenSummary: "A job could not be finished.",
        job: { status: "failed" },
      },
    ]);

    const asking = await delegated(() => ({ stands: "needs_decision" }));
    await asking.hangUp();
    await asking.finish();
    await asking.settled();
    expect(jobs(asking.runtime.ledger)).toMatchObject([
      { lockScreenSummary: "A job needs your decision.", job: { status: "needs_decision" } },
    ]);

    const cancelled = await delegated();
    await cancelled.hangUp();
    cancelled.inbox.socket.send(
      JSON.stringify({
        ...cancelTask(cancelled.session.connectionEpoch),
        taskId: cancelled.taskId,
      }),
    );
    await cancelled.settled();
    expect(jobs(cancelled.runtime.ledger)).toEqual([]);
  });

  test("leaves a call it placed to the errand's own report", async () => {
    const job = await delegated(({ callPlaced }) => ({ stands: callPlaced ? "calling" : "done" }));
    job.runtime.ledger.phoneErrands.createErrand({
      errandId: "errand-1",
      originatingSessionId: "voice-1",
      venueName: "Vet",
      normalizedPhone: "+34900111222",
      goal: "Book a visit",
      state: "active",
    });
    await job.hangUp();
    await job.finish();
    await job.settled();
    expect(jobs(job.runtime.ledger)).toEqual([]);
  });

  test("alerts about a question once, and again when the answered job finishes", async () => {
    const job = await delegated();
    job.operator.emit({
      kind: "question",
      eventId: "question",
      threadId: "operator-session",
      requestId: "request-1",
      prompt: "Which dates?",
      verbatim: {},
      questions: [
        {
          header: "Dates",
          question: "Which dates?",
          options: [
            { label: "This weekend", description: "" },
            { label: "Next weekend", description: "" },
          ],
        },
      ],
    });
    await until(() => job.types().includes("TaskQuestion"));
    await Bun.sleep(20);
    // On the call she can still ask it.
    expect(jobs(job.runtime.ledger)).toEqual([]);
    await job.hangUp();
    await until(() => jobs(job.runtime.ledger).length === 1);
    expect(jobs(job.runtime.ledger)).toMatchObject([
      {
        state: "unread",
        summary: "Which dates?\n• This weekend\n• Next weekend",
        job: { status: "needs_decision" },
      },
    ]);
    await job.finish();
    await job.settled();
    expect(
      jobs(job.runtime.ledger).map(({ state, job: { status } = {} }) => [state, status]),
    ).toEqual([
      ["acted", "needs_decision"],
      ["unread", "finished"],
    ]);
  });

  test("still alerts once after the daemon restarted in between", async () => {
    const path = runtimeDatabasePath();
    const operator = new FakeOperator();
    // The daemon goes down while the alert is still being decided.
    const first = await voiceTask(operator, {
      ledgerPath: path,
      judgeJob: () => Promise.withResolvers<Verdict>().promise,
    });
    await openAiCall(first.runtime, "DELETE", { connectionEpoch: first.session.connectionEpoch });
    operatorReply(operator, "reply", RESULT);
    operatorFinish(operator, "done");
    await until(() => first.types().includes("TaskCompleted"));
    expect(jobs(first.runtime.ledger)).toEqual([]);
    await first.close();

    const start = async () => {
      const runtime = await createT3OperatorRuntime({
        ledgerPath: path,
        operators: managerFor(new FakeOperator()),
        openAiRealtime: new FakeOpenAiRealtime(),
        jobAlertTiming: { startDelayMs: 0 },
      });
      await until(() => open(runtime.ledger) === 0);
      await Bun.sleep(20);
      const found = jobs(runtime.ledger);
      await runtime.close();
      return found;
    };
    expect(await start()).toHaveLength(1);
    expect(await start()).toHaveLength(1);
  });

  test("is not followed while someone else may be using a public persona", async () => {
    const job = await voiceTask(new FakeOperator(), {}, ({ ledger }) => {
      const snapshot = ledger.personaSnapshot.bind(ledger);
      ledger.personaSnapshot = (sessionId) => ({ ...snapshot(sessionId), audience: "public" });
    });
    cleanups.push(job.close);
    expect(open(job.runtime.ledger)).toBe(0);
  });
});

/** A finished job in the ledger, without a call, and workers the test controls. */
async function handedOn() {
  const { runtime, hangUp, finish, taskId, settled } = await delegated();
  await hangUp();
  await finish();
  await settled();
  const { ledger } = runtime;
  const [item] = jobs(ledger);
  ledger.phoneErrands.removeInboxItem(item!.itemId);
  const workers: { -readonly [K in keyof JobWorkers]: JobWorkers[K] } = {
    running: true,
    finished: [],
  };
  const said: string[][] = [];
  const alerts = new JobAlerts({
    ledger,
    judge: async (input) => {
      said.push([input.result]);
      return { told: false, stands: "done" };
    },
    callActive: () => false,
    appConnected: () => false,
    workers: () => workers,
    onError: (error) => {
      throw error;
    },
  });
  cleanups.push(() => alerts.close());
  alerts.track("voice-1", taskId);
  return { ledger, workers, alerts, said };
}
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

describe("a job that left work to background workers", () => {
  test("alerts once, with everything, when the last worker is done", async () => {
    const { ledger, workers, alerts, said } = await handedOn();
    alerts.changed("voice-1");
    await Bun.sleep(20);
    expect(said).toEqual([]);
    expect(jobs(ledger)).toEqual([]);

    workers.running = false;
    workers.finished = [
      { at: "2020-01-01T00:00:00.000Z", text: "Already in her answer." },
      { at: later(1), text: "Hotel Luna has no rooms." },
    ];
    alerts.changed("voice-1");
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    const items: PhoneInboxItem[] = jobs(ledger);
    expect(items.map(({ summary }) => summary)).toEqual([`${RESULT}\n\nHotel Luna has no rooms.`]);
    // The conversation does not show what the workers found, so having it open settles nothing.
    alerts.seen("voice-1", 10_000);
    expect(jobs(ledger)[0]!.state).toBe("unread");
  });

  test("says so when a long result had to be cut", async () => {
    const { ledger, workers, alerts } = await handedOn();
    workers.running = false;
    workers.finished = [{ at: later(1), text: "🏨".repeat(6_000) }];
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    const [item] = jobs(ledger);
    expect(item!.summary.length).toBeLessThanOrEqual(10_000);
    expect(item!.summary).toEndWith("Open the conversation for the rest.");
  });
});
