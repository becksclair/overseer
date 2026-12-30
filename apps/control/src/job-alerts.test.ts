import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stoppedClock } from "@overseer/test-support/clock";
import { until } from "@overseer/test-support";
import { DEFAULT_VOICE_SETTINGS, type PhoneInboxItem, voiceTurnId } from "@overseer/protocol";
import { createJobJudge, type EntryJudges, type JobJudge } from "@overseer/provider-openai";
import { JobAlerts, type JobWorkers } from "./job-alerts.ts";
import { JOB_TEXT_MAX, saveJobItem } from "./job-items.ts";
import { noteReceipt } from "./requests.ts";
import type { SavedThing } from "./done-so-far.ts";
import { Ledger } from "./ledger.ts";
import { clockIn } from "./owner-clock.ts";
import { recordedSources, recordSources } from "./source-labels.ts";
import type {
  OperatorAction,
  OperatorContract,
  OperatorDispatchContext,
} from "@overseer/operator-contract";
import { type EndedWork, OwnPosts } from "./own-posts.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import type { ResultItem, SaidOnCall } from "./worker-results.ts";
import { reset } from "./main-conversation-fixture.ts";
import { on } from "./requests-fixture.ts";
import { NO_GOODBYE } from "./spoken-conversation-fixture.ts";
import { T3WatchNews } from "./t3-watch-news.ts";
import type { WatchEventRecord } from "./watch-rules.ts";
import { saveCodingEnd } from "./worker-jobs.ts";
import {
  cancelTask,
  createT3OperatorRuntime,
  FakeOpenAiRealtime,
  FakeOperator,
  managerFor,
  openAiCall,
  operatorFail,
  operatorFinish,
  operatorReply,
  resetCommand,
  runtimeDatabasePath,
  type SpokenBefore,
  taskCommand,
  voiceTask,
} from "./runtime-fixture.ts";
import { NOTHING_TO_ADD, voiceNoteTag } from "./voice-note.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const RESULT = "Hotel Sol is the best: 90 euros and close to the station.";
type Judged = Parameters<JobJudge>[0];
type Verdict = Awaited<ReturnType<JobJudge>>;

const jobs = (ledger: Ledger) =>
  ledger.phoneErrands.listInboxItems({ kind: "job_result" }).toReversed();
const open = (ledger: Ledger) =>
  ledger.database.query<{ n: number }, []>("SELECT count(*) AS n FROM job_alerts").get()!.n;
/** Makes these the connections of one call, in this order. */
function onOneCall({ database }: Ledger, legs: readonly string[]) {
  for (const [index, leg] of legs.entries())
    database.run(
      `INSERT INTO voice_call_usage (voice_session_id, provider_session_id, logical_call_id,
         pricing_version, first_seen_at, updated_at) VALUES ('voice-1', ?1, 'call', '', ?2, ?2)
       ON CONFLICT DO UPDATE SET logical_call_id = 'call', first_seen_at = ?2`,
      [leg, `2026-01-01T00:00:0${index}.000Z`],
    );
}

/** A job delegated on a live call. */
async function delegated(
  verdict: (input: Judged) => Partial<Verdict> = () => ({}),
  options: Partial<OperatorRuntimeOptions> = {},
  before?: readonly SpokenBefore[],
) {
  const operator = new FakeOperator();
  const operators = managerFor(operator);
  const judged: Judged[] = [];
  const job = await voiceTask(
    operator,
    {
      operators,
      judgeJob: async (input) => {
        judged.push(input);
        return { told: false, stands: "done", ...verdict(input) };
      },
      judgeEntry: NO_GOODBYE,
      jobAlertTiming: { seenWaitMs: 60, startDelayMs: 0 },
      ...options,
    },
    undefined,
    {},
    undefined,
    before,
  );
  cleanups.push(job.close);
  const { runtime, session, inbox } = job;
  const taskId = runtime.ledger
    .replay("voice-1", 0)
    .events.find(({ type }) => type === "TaskAccepted")!.taskId!;
  return {
    ...job,
    operator,
    operators,
    judged,
    taskId,
    hangUp: () => openAiCall(runtime, "DELETE", { connectionEpoch: session.connectionEpoch }),
    says: (
      text: string,
      startMs = 1_000,
      role: "assistant" | "user" = "assistant",
      more: {
        sources?: "kept-out";
        visual?: boolean;
        spokenOver?: true;
      } = {},
    ) =>
      runtime.recordVoiceTurn({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        role,
        text,
        startMs,
        // As the provider records them: each turn says what it drew on, here nothing.
        sources: [],
        ...more,
      }),
    finish: async () => {
      operatorReply(operator, "reply", RESULT);
      operatorFinish(operator, "done");
      await until(() => job.types().includes("TaskCompleted"));
    },
    ack: (
      seen?: true,
      throughSequence = runtime.ledger.replay("voice-1", 0).events.at(-1)!.sequence,
    ) =>
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, crypto.randomUUID()),
          taskId: undefined,
          type: "ClientAck",
          payload: {
            throughSequence,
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
    job.says("Lovely, thanks.", 3_000, "user");
    await Bun.sleep(100);
    expect(job.judged).toEqual([]);
    await job.hangUp();
    await job.settled();
    expect(job.judged).toMatchObject([
      { said: ["Take Hotel Sol, it costs 90 euros."], asked: ["Lovely, thanks."] },
    ]);
    expect(jobs(job.runtime.ledger)).toEqual([]);
  });

  test("the judge reads no reply that is kept out of memory or excluded from it", async () => {
    const job = await delegated(() => ({ told: true }));
    await job.finish();
    await until(() => job.openAiRealtime.outputs.length > 0);
    job.says("A marzipan submarine.", 1_000, "assistant", { sources: "kept-out" });
    job.says("The password is on your screen.", 3_000, "assistant", { visual: true });
    await job.hangUp();
    await job.settled();
    expect(job.judged).toMatchObject([{ said: ["(This reply is not shown here.)"] }]);
  });

  test("asks no judge after a Reset, who would read what was cleared", async () => {
    using timers = stoppedClock();
    const job = await delegated(() => ({ told: true }));
    await job.finish();
    await until(() => job.openAiRealtime.outputs.length > 0);
    job.says("Take Hotel Sol, it costs 90 euros.");
    await timers.pass(1);
    reset(job.runtime.ledger, "voice-1");
    await job.hangUp();
    await timers.until(() => open(job.runtime.ledger) === 0);
    expect(job.judged).toEqual([]);
    expect(jobs(job.runtime.ledger)).toMatchObject([{ summary: RESULT }]);
  });

  test.each(["typed", "delegated"])(
    "the judge of a later %s job gets no words of a call that had a Reset",
    async (kind) => {
      using timers = stoppedClock();
      const job = await delegated();
      await job.finish();
      await until(() => job.openAiRealtime.outputs.length > 0);
      await timers.pass(1);
      job.inbox.socket.send(JSON.stringify(resetCommand("voice-1", job.session.connectionEpoch)));
      await until(() => job.runtime.ledger.operatorGeneration("voice-1")?.threadGeneration === 2);
      await timers.pass(1);
      if (kind === "typed")
        job.inbox.socket.send(
          JSON.stringify({
            ...taskCommand("voice-1", job.session.connectionEpoch, "flowers"),
            taskId: "task-flowers",
            payload: { instruction: "Order tulips" },
          }),
        );
      else
        await job.runtime.handleOpenAiFunctionCall({
          voiceSessionId: "voice-1",
          providerSessionId: "rtc_voice_1",
          providerCallId: "after-the-reset",
          name: "delegate_to_operator",
          instruction: "Order tulips",
        });
      // A Reset closes the thread of the session, which then gets a new one.
      const thread = () => [...job.operators.operators.values()].at(-1)!;
      await until(() => job.operators.operators.size > 0 && thread() !== job.operator);
      await until(() => thread().actions.length === 1);
      // The call still knows what was cleared, and repeats it.
      job.says("I will order them. Hotel Sol costs 90 euros, by the way.");
      // A look in that call leaves no placeholder either: all of the call is left out first.
      job.says("On your screen it says 90.", 2_000, "assistant", { sources: "kept-out" });
      job.says("Hotel Sol it is.", 3_000, "user");
      operatorReply(thread(), "tulips", "The tulips are ordered.");
      operatorFinish(thread(), "tulips-done");
      await until(() => job.types().filter((type) => type === "TaskCompleted").length === 2);
      await job.hangUp();
      await timers.until(() => open(job.runtime.ledger) === 0);
      // The ongoing call can also repeat the cleared words in the request it delegates.
      if (kind === "delegated") expect(job.judged).toEqual([]);
      else expect(job.judged).toMatchObject([{ request: "Order tulips", said: [], asked: [] }]);
    },
  );

  test("alerts if the call ended before she got to the result", async () => {
    const job = await delegated();
    await job.finish();
    await until(() => job.openAiRealtime.outputs.length > 0);
    await job.hangUp();
    await job.settled();
    expect(jobs(job.runtime.ledger)).toMatchObject([{ job: { status: "finished" } }]);
  });

  test("stays quiet if it was open in front of them, but not if an app only received it", async () => {
    using timers = stoppedClock();
    const shown = await delegated();
    await shown.hangUp();
    await shown.finish();
    shown.ack(true);
    await timers.pass(60, shown.inbox.socket);
    await shown.settled();
    expect(jobs(shown.runtime.ledger)).toEqual([]);

    const received = await delegated();
    await received.hangUp();
    await received.finish();
    received.ack();
    await timers.pass(60, received.inbox.socket);
    await received.settled();
    expect(jobs(received.runtime.ledger)).toHaveLength(1);
    // Opening the conversation later settles the alert.
    received.ack(true);
    await until(() => jobs(received.runtime.ledger)[0]!.state === "read");
  });

  test("alerts when the app has received the result but still shows an earlier part", async () => {
    const job = await delegated();
    await job.hangUp();
    await job.finish();
    job.ack();
    job.ack(true, 2);
    await job.settled();
    expect(jobs(job.runtime.ledger)).toMatchObject([{ state: "unread" }]);
  });

  test("stays quiet if they read it while it was still being judged", async () => {
    const judging = Promise.withResolvers<void>();
    const verdict = Promise.withResolvers<Verdict>();
    const operator = new FakeOperator();
    const job = await voiceTask(operator, {
      judgeJob: () => {
        judging.resolve();
        return verdict.promise;
      },
      jobAlertTiming: { seenWaitMs: 0, startDelayMs: 0 },
    });
    cleanups.push(job.close);
    const { ledger } = job.runtime;
    await openAiCall(job.runtime, "DELETE", { connectionEpoch: job.session.connectionEpoch });
    operatorReply(operator, "reply", RESULT);
    operatorFinish(operator, "done");
    await judging.promise;
    job.inbox.socket.send(
      JSON.stringify({
        ...taskCommand("voice-1", job.session.connectionEpoch, "ack"),
        taskId: undefined,
        type: "ClientAck",
        payload: {
          throughSequence: ledger.replay("voice-1", 0).events.at(-1)!.sequence,
          seen: true,
        },
      }),
    );
    await job.inbox.type("ack");
    verdict.resolve({ told: false, stands: "done" });
    await until(() => open(ledger) === 0);
    expect(jobs(ledger)).toEqual([]);
  });

  test("the judge also gets what she already told them before the job ended", async () => {
    const job = await delegated(({ said }) => ({ told: said.includes(RESULT) }));
    job.says(RESULT);
    await job.finish();
    await job.hangUp();
    await job.settled();
    expect(job.judged).toMatchObject([{ said: [RESULT] }]);
    expect(jobs(job.runtime.ledger)).toEqual([]);
  });

  test.each([
    ["the message", "finished"],
    ["what waits for them", "needs_decision"],
  ] as const)("brings only what they did not hear: %s", async (what, status) => {
    const letter = "Ilse wrote: “The spare key is with Mrs Pellworm at the kiosk.”";
    const missing = what === "the message" ? letter : RESULT;
    const job = await delegated(({ parts }) => ({
      open: [parts!.indexOf(missing)],
      stands: status === "finished" ? "done" : status,
    }));
    operatorReply(job.operator, "reply", `${RESULT}\n\n${letter}`);
    operatorFinish(job.operator, "done");
    await until(() => job.types().includes("TaskCompleted"));
    job.says("Take Hotel Sol, it costs 90 euros.");
    await job.hangUp();
    await job.settled();
    expect(job.judged).toMatchObject([{ parts: [RESULT, letter] }]);
    expect(jobs(job.runtime.ledger)).toMatchObject([
      { priority: "high", summary: missing, job: { status } },
    ]);
  });

  test("is not taken apart when it says one thing", async () => {
    const job = await delegated();
    await job.finish();
    await job.hangUp();
    await job.settled();
    expect(job.judged[0]).not.toHaveProperty("parts");
  });

  test("keeps the tables and code that she cannot say aloud", async () => {
    const job = await delegated();
    // Only a Brain reply is rewritten for speech.
    job.runtime.ledger.database.run("UPDATE operator_thread_bindings SET driver = 'brain'");
    const table = "Here are the options.\n\n| Hotel | Price |\n| --- | --- |\n| Sol | 90 |";
    await job.hangUp();
    operatorReply(job.operator, "reply", table);
    operatorFinish(job.operator, "done");
    await job.settled();
    expect(jobs(job.runtime.ledger)[0]!.summary).toBe(table);
  });

  describe("gives the owner what was left for the voice", () => {
    const tag = voiceNoteTag("voice-1");
    const noon = "Whether noon works for lunch.";
    const leftForCall = "This was left for your call, and you may not have heard it:";

    test.each([
      ["the work is done", "before the reply"],
      ["the work is done", "after the reply"],
      ["the work fails", "before the reply"],
      ["the work fails", "after the reply"],
    ])("when %s and the call ended %s", async (end, hangUp) => {
      const job = await delegated();
      const fail = (eventId: string) => operatorFail(job.operator, eventId, "No answer.");
      const hasFailed = end === "the work fails";
      if (hasFailed) {
        // The first failure is retried quietly.
        fail("broken");
        await until(() => job.operator.actions.length === 2);
      }
      if (hangUp === "before the reply") await job.hangUp();
      // Alone it would be no result.
      const said = hasFailed ? "" : "The table is booked.";
      operatorReply(job.operator, "reply", `${said}<${tag}>${noon}</${tag}>`);
      if (hangUp === "after the reply") await job.hangUp();
      if (hasFailed) fail("broken-again");
      else operatorFinish(job.operator, "done");
      await job.settled();

      const [item] = jobs(job.runtime.ledger);
      expect(item!.summary).toEndWith(`${leftForCall}\n\n${noon}`);
      expect(item!.summary.includes("No answer.")).toBe(hasFailed);
      // The check for whether they still have to hear of it reads the note as it was written.
      expect(job.judged.map(({ result }) => result)).toEqual(
        hasFailed ? [] : [`${said}\n\n${noon}`],
      );
    });

    test("with one introduction for all of it, also if the work never gives a result", async () => {
      const job = await delegated();
      const reply = (id: string, note: string) =>
        operatorReply(job.operator, id, `<${tag}>${note}</${tag}>`);
      reply("first", noon);
      await job.hangUp();
      operatorFinish(job.operator, "done");
      // It is asked once more for something that the owner can read.
      await until(() => job.operator.actions.length === 2);
      reply("second", "The table is outside.");
      operatorFinish(job.operator, "done-again");
      await job.settled();
      expect(jobs(job.runtime.ledger)).toMatchObject([
        {
          summary: expect.stringContaining(`${leftForCall}\n\n${noon}\n\nThe table is outside.`),
          job: { status: "failed" },
        },
      ]);
    });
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

    const reason = "The booking site did not answer.";
    const doubted = await delegated(() => ({ open: [0], doubtful: [0] }));
    doubted.says("The booking site does not answer.");
    await doubted.hangUp();
    operatorFail(doubted.operator, "broken", reason);
    await until(() => doubted.operator.actions.length === 2);
    operatorFail(doubted.operator, "broken-again", reason);
    await doubted.settled();
    expect(jobs(doubted.runtime.ledger)).toMatchObject([
      { priority: "high", job: { status: "failed" } },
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

  test("a retry that succeeds after the hang-up is one finished job", async () => {
    const job = await delegated();
    await job.hangUp();
    operatorFail(job.operator, "broken", "The booking site did not answer.");
    await until(() => job.operator.actions.length === 2);
    expect(jobs(job.runtime.ledger)).toEqual([]);
    await job.finish();
    await job.settled();
    expect(jobs(job.runtime.ledger)).toMatchObject([
      { summary: RESULT, job: { status: "finished" } },
    ]);
  });

  test("leaves a call it placed to the errand's own report", async () => {
    const job = await delegated(({ callPlaced }) => ({ told: callPlaced }));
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
    job.inbox.socket.send(
      JSON.stringify({
        ...taskCommand("voice-1", job.session.connectionEpoch, "answer"),
        taskId: job.taskId,
        type: "QuestionRespond",
        payload: { questionId: "request-1", answers: [["Next weekend"]] },
      }),
    );
    await until(() => job.operator.actions.at(-1)?.kind === "question");
    await until(() => jobs(job.runtime.ledger)[0]!.state === "acted");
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
    const ledger = new Ledger(":memory:");
    ledger.operatorDriver = "t3";
    ledger.startSessionConnection("voice-1", "openai", "desktop", {
      ...DEFAULT_VOICE_SETTINGS,
      persona_id: "kate-public",
    });
    const job = await voiceTask(new FakeOperator(), { ledger }, undefined, { type: "resume" });
    cleanups.push(job.close);
    expect(open(job.runtime.ledger)).toBe(0);
  });
});

const WORK_ENDED = "(The work has ended.)";

/** A finished job in the ledger, without a call, and workers the test controls. */
async function handedOn(mayBeSeen = () => false, tell?: (work: EndedWork) => void) {
  const job = await delegated();
  await job.hangUp();
  await job.finish();
  await job.settled();
  return withWorkers(job, mayBeSeen, tell);
}

/** The same for work that was typed after the call. */
async function typedOn(mayBeSeen = () => false, tell?: (work: EndedWork) => void) {
  const job = await delegated();
  await job.hangUp();
  await job.finish();
  await job.settled();
  const taskId = "task-flowers";
  job.inbox.socket.send(
    JSON.stringify({
      ...taskCommand("voice-1", job.session.connectionEpoch, "flowers"),
      taskId,
      payload: { instruction: "Order tulips" },
    }),
  );
  await until(() => job.operator.actions.length === 2);
  operatorReply(job.operator, "tulips", RESULT);
  operatorFinish(job.operator, "tulips-done");
  await until(() => job.types().filter((type) => type === "TaskCompleted").length === 2);
  await job.settled();
  return withWorkers({ ...job, taskId }, mayBeSeen, tell);
}

type Workers = { -readonly [K in Exclude<keyof JobWorkers, "finished">]: JobWorkers[K] } & {
  /** They get an id by their place, as few tests are about that. */
  finished: readonly Omit<JobWorkers["finished"][number], "id">[];
};

function withWorkers(
  { runtime, taskId }: Awaited<ReturnType<typeof delegated>>,
  mayBeSeen: () => boolean,
  tell?: (work: EndedWork) => void,
  judges?: {
    judge: JobJudge;
    entry: EntryJudges;
    remindersNow: () => { id: string; text: string }[];
    onError?: (error: unknown) => void;
    /** The other session on whose call they answered what the job had asked. */
    answeredOn?: string | undefined;
  },
) {
  const { ledger } = runtime;
  for (const { itemId } of jobs(ledger)) ledger.phoneErrands.removeInboxItem(itemId);
  const workers: Workers = {
    running: true,
    onCard: false,
    onlyLooks: false,
    finished: [],
  };
  const said: string[][] = [];
  const received: string[] = [];
  const call = { isUp: false };
  const known = new Map<string, ResultItem>();
  /** What no longer is as it was saved. */
  const gone = new Set<string>();
  /** What the judge finds, and since when it was known what came of what they approved. */
  const about: {
    knownAt?: number;
    whileRead?: (result: string, said: readonly string[]) => void;
  } & Omit<Verdict, "open" | "doubtful"> & {
      open?: number[];
      doubtful?: number[];
    } = { told: false, stands: "done" };
  const answeredOn = judges?.answeredOn;
  const alerts: JobAlerts = new JobAlerts({
    ledger,
    localTime: clockIn("Europe/Madrid").full,
    ...(answeredOn && {
      answeringCall: () => ({
        canTell: false,
        readHeard: (at, news) => alerts.heardSince(answeredOn, at, news),
      }),
    }),
    judge: async (input) => {
      said.push([input.result]);
      about.whileRead?.(input.result, input.said.map(String));
      const { knownAt: _knownAt, whileRead: _whileRead, ...verdict } = about;
      return judges ? judges.judge(input) : verdict;
    },
    ...(judges && {
      entry: {
        lines: (input) => judges.entry.lines(input),
        farewell: (turns) => judges.entry.farewell(turns),
        toldWrong: (input) => judges.entry.toldWrong(input),
      },
      remindersNow: judges.remindersNow,
    }),
    callActive: () => call.isUp,
    mayBeSeen,
    workers: () => ({
      ...workers,
      finished: workers.finished.map((one, index) => ({ id: `found-${index}`, ...one })),
    }),
    leftForCall: (_sessionId, note) => note,
    toldWrong: (_sessionId, text) => `Put right: ${text}`,
    earlierInWork: (_sessionId, text) => `Earlier: ${text}`,
    afterMessage: (_sessionId, words) => `After ${words}:`,
    nothingMoreComes: () => "(Nothing more comes.)",
    endedSince: () => WORK_ENDED,
    savedNews: (_sessionId, saved) => {
      const text = saved.kind === "rule" ? saved.text : saved.reminder.title;
      return gone.has(text) ? undefined : { text: `Kept: ${text}`, shown: `You have: ${text}` };
    },
    outcomeKnownAt: () => about.knownAt,
    ...(tell && { tell }),
    knownReports: () => known,
    given: (report) => {
      known.set(report.key, report);
      received.push(report.key);
    },
    onError:
      judges?.onError ??
      ((error) => {
        throw error;
      }),
  });
  cleanups.push(() => alerts.close());
  alerts.track("voice-1", taskId);
  return { ledger, taskId, workers, alerts, said, received, call, known, gone, about };
}
const RULE = { kind: "rule", did: "saved", id: "coffee", text: "Order the Marlin" } as const;
type OnCall = "AssistantTurnFinal" | "UserTurnFinal";
type LeftCase = Partial<Verdict> & {
  knownAt?: number;
  isTyped?: true;
  onCall?: OnCall;
  isRule?: true;
};

const saysOnCall = (ledger: Ledger, text: string, type: OnCall = "AssistantTurnFinal") =>
  ledger.appendEvent("voice-1", ledger.currentSessionConnection("voice-1")!.connectionEpoch, {
    eventId: "told",
    source: "openai",
    ingestionPolicy: "eligible",
    type,
    payload: { turnId: "told", text },
  });

/** She writes by herself of what is offered here, and finds none of it worth a message. */
function leavesAll() {
  const offered = new Set<string>();
  let writing = 0;
  const operator = {
    async dispatch({ kind, commandId }: OperatorAction, context: OperatorDispatchContext = {}) {
      const { background, tools } = context;
      if (kind !== "abort" && typeof background === "function") {
        background([]);
        const args = { not_worth_a_message: [...offered] };
        const leave = () => tools!.invoke("write_to_owner", args, { toolCallId: "write" });
        // Of what they approved she is asked once more.
        void leave().then(leave);
      }
      return { kind: "accepted", commandId };
    },
  } as unknown as OperatorContract;
  const posts: OwnPosts = new OwnPosts({
    mayWrite: () => "yes",
    hold() {
      writing += 1;
      return () => void (writing -= 1);
    },
    open: async () => operator,
    context: () => ({}),
    language: () => "en",
    answersSince: () => ({ texts: [], sources: [] }),
    transaction: (work) => work(),
    post: () => () => {},
    recheck() {},
    tellCall: () => [],
    reachedAt: () => Date.now(),
    readHeard: () => undefined,
    whenFree: () => (writing ? posts.heldUp() : posts.next()),
    onAbort() {},
    stopWaitMs: 0,
  });
  cleanups.push(() => posts.close());
  const offer = (work: EndedWork) => {
    offered.add(work.id);
    posts.offer(work);
  };
  return { offered, offer };
}
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

test.each([
  ["neither column", ["told_at", "rules"], null],
  // One that was mended by hand, or created since.
  ["the first of them", ["rules"], "2026-12-28"],
  ["both", [], "2026-12-28"],
])(
  "a ledger from before that has %s keeps its open jobs, and can hold what is recorded now",
  (_, missing, toldAt) => {
    const path = join(mkdtempSync(join(tmpdir(), "overseer-job-alerts-")), "ledger.db");
    cleanups.push(() => rmSync(dirname(path), { recursive: true }));
    const before = new Ledger(path);
    before.startSessionConnection("voice-1", "openai", "desktop");
    before.database.exec(`
    INSERT INTO job_alerts (task_id, session_id, created_at, told_at)
      VALUES ('job', 'voice-1', '2026', '2026-12-28');
    ${missing.map((column) => `ALTER TABLE job_alerts DROP COLUMN ${column};`).join("\n")}
    PRAGMA user_version = 97;
  `);
    before.close();
    const now = new Ledger(path);
    cleanups.push(() => now.close());
    expect(now.database.query("SELECT task_id, told_at, rules FROM job_alerts").all()).toEqual([
      { task_id: "job", told_at: toldAt, rules: null },
    ]);
  },
);

test("an open app has half a minute to report the result as seen", async () => {
  const { ledger, workers, alerts } = await handedOn(() => true);
  workers.running = false;
  using clock = stoppedClock();
  alerts.changed("voice-1");
  await clock.over(Bun.sleep(29_000));
  expect(jobs(ledger)).toEqual([]);
  await clock.over(Bun.sleep(1_000));
  await clock.until(() => open(ledger) === 0);
  expect(jobs(ledger)).toMatchObject([{ summary: RESULT, state: "unread" }]);
});

/** An answer that waits for an open app, from a job whose last worker has just ended. */
async function waitingForCard(tell?: (work: EndedWork) => void) {
  const all = await handedOn(() => true, tell);
  // The answer is out while a worker still waits for a card.
  Object.assign(all.workers, { running: true, onCard: true });
  const clock = stoppedClock();
  cleanups.push(() => clock[Symbol.dispose]());
  all.alerts.changed("voice-1");
  await clock.over(Bun.sleep(1_000));
  expect([all.said, jobs(all.ledger)]).toEqual([[], []]);
  Object.assign(all.workers, { running: false, onCard: false });
  return { ...all, clock };
}

describe("an open app that has not reported the answer as seen", () => {
  test("does not hold up what a worker found meanwhile, and that is told once", async () => {
    const { ledger, workers, alerts, said, clock } = await waitingForCard();
    const found = {
      at: later(1),
      text: "Hotel Luna has no rooms.",
      said: "no",
      sources: [],
    } as const;
    workers.finished = [found];
    alerts.changed("voice-1");
    alerts.changed("voice-1");
    await clock.pass(100);
    const told = `${found.text}\n\n${RESULT}`;
    // The answer is from before that, and nobody has read it for what no longer holds.
    expect(jobs(ledger)).toMatchObject([{ summary: `${told}\n\n${WORK_ENDED}` }]);
    alerts.changed("voice-1");
    await clock.over(Bun.sleep(60_000));
    expect([said.flat(), jobs(ledger).length, open(ledger)]).toEqual([[told], 1, 0]);
  });

  test("leaves the result to be told once the answer is read", async () => {
    const offered: EndedWork[] = [];
    const { ledger, workers, alerts, clock } = await waitingForCard((work) => offered.push(work));
    workers.finished = [
      { at: later(1), text: "Hotel Luna has no rooms.", said: "no", sources: [] },
    ];
    alerts.changed("voice-1");
    await clock.pass(100);
    const [work] = offered;
    expect(work!.forCall).toContain(RESULT);
    alerts.seen("voice-1", 10_000);
    // A call that has it would drop it otherwise.
    expect(work!.isUntold()).toBeTrue();
    expect(work!.forCall).toEndWith(": Hotel Luna has no rooms.");
    expect(work!.ownAnswer).toBeUndefined();
    work!.settle("alert");
    expect(jobs(ledger)).toMatchObject([{ summary: "Hotel Luna has no rooms." }]);
  });

  test("still has the rest of its time after a change that brings nothing new", async () => {
    const { ledger, alerts, clock } = await waitingForCard();
    alerts.changed("voice-1");
    await clock.over(Bun.sleep(28_000));
    expect([jobs(ledger), open(ledger)]).toEqual([[], 1]);
    alerts.seen("voice-1", 10_000);
    await clock.until(() => open(ledger) === 0);
    expect(jobs(ledger)).toEqual([]);
  });
});

/** A result that waits for an open app, which can lose its connection. */
async function waiting() {
  let isOpen = true;
  const all = await handedOn(() => isOpen);
  all.workers.running = false;
  const clock = stoppedClock();
  cleanups.push(() => clock[Symbol.dispose]());
  return {
    ...all,
    clock,
    leaves() {
      isOpen = false;
      all.alerts.appLeft();
    },
    comesBack: () => void (isOpen = true),
  };
}

describe("an app that loses its connection while the result waits", () => {
  test.each(["then", "just before"])("can still report it as seen, lost %s", async (when) => {
    const { ledger, alerts, clock, leaves, comesBack } = await waiting();
    if (when === "just before") leaves();
    alerts.changed("voice-1");
    await clock.over(Bun.sleep(100));
    if (when === "then") leaves();
    await clock.over(Bun.sleep(250));
    comesBack();
    await clock.over(Bun.sleep(5_000));
    expect(open(ledger)).toBe(1);
    alerts.seen("voice-1", 10_000);
    await clock.until(() => open(ledger) === 0);
    expect(jobs(ledger)).toEqual([]);
  });

  test("gets three seconds to come back", async () => {
    const { ledger, alerts, clock, leaves } = await waiting();
    alerts.changed("voice-1");
    await clock.over(Bun.sleep(1_000));
    leaves();
    await clock.over(Bun.sleep(2_900));
    expect(open(ledger)).toBe(1);
    await clock.over(Bun.sleep(100));
    await clock.until(() => open(ledger) === 0);
    expect(jobs(ledger)).toHaveLength(1);
  });
});

describe("a job that left work to background workers", () => {
  test("a typed answer cannot silence a failure whose reason is still owed", async () => {
    const job = await delegated();
    await job.hangUp();
    const reason = "The booking site did not answer.";
    recordSources(job.runtime.ledger.database, "voice-1", job.taskId, "unrecorded");
    operatorFail(job.operator, "broken", reason);
    await until(() => job.operator.actions.length === 2);
    operatorFail(job.operator, "broken-again", reason);
    await job.settled();
    const offered: EndedWork[] = [];
    const { ledger, workers, alerts } = withWorkers(
      job,
      () => false,
      (work) => offered.push(work),
    );
    const failed = ledger.replay("voice-1", 0).events.find(({ type }) => type === "TaskFailed")!;
    expect(ledger.wasToldWithoutReason(failed)).toBeTrue();
    workers.running = false;
    workers.finished = [
      { at: later(1), text: "Hotel Luna has no rooms.", said: "no", sources: [] },
    ];
    alerts.changed("voice-1");
    await until(() => offered.length > 0);
    expect(offered[0]!.toldInChat).toBeUndefined();
    offered[0]!.settle("alert");
    expect(jobs(ledger)).toMatchObject([
      { priority: "high", summary: expect.stringContaining(reason) },
    ]);
  });

  test("alerts once with the new result first, keeping the whole answer for the judge", async () => {
    const { ledger, workers, alerts, said } = await handedOn();
    alerts.changed("voice-1");
    await Bun.sleep(20);
    expect(said).toEqual([]);
    expect(jobs(ledger)).toEqual([]);

    workers.running = false;
    workers.finished = [
      { at: later(-9), toldAt: later(-9), text: "Already in her answer.", said: "no", sources: [] },
      // Done before the job ended, but too late for its answer.
      { at: later(-8), text: "Hotel Luna has no rooms.", said: "no", sources: [] },
    ];
    alerts.changed("voice-1");
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(said.flat()).toEqual([`Hotel Luna has no rooms.\n\n${RESULT}`]);
    const items: PhoneInboxItem[] = jobs(ledger);
    expect(items.map(({ summary }) => summary)).toEqual([`Hotel Luna has no rooms.\n\n${RESULT}`]);
    // The conversation does not show what the workers found, so having it open settles nothing.
    alerts.seen("voice-1", 10_000);
    expect(jobs(ledger)[0]!.state).toBe("unread");
  });

  test.each([
    ["perhaps heard on the call is still told to them", "partly", 1, 1],
    ["not heard there counts as told once the check finds that it was", "no", 1, 0],
    ["perhaps heard there is left to the check if nothing was approved", "partly", undefined, 0],
  ] as const)("what came of an approval, %s", async (_name, onCall, knownAt, alerted) => {
    const { ledger, workers, alerts, about } = await handedOn();
    Object.assign(about, { told: true, knownAt });
    workers.running = false;
    workers.finished = [
      { at: later(-8), text: "Nora did not get the message.", said: onCall, sources: [] },
    ];
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(jobs(ledger)).toHaveLength(alerted);
  });

  test("what they heard of it is not told once more in the inbox, and she knows of it", async () => {
    const offered: EndedWork[] = [];
    const { ledger, workers, alerts, about } = await handedOn(
      () => false,
      (work) => offered.push(work),
    );
    const letter = "Ilse wrote that the key is under the pot.";
    workers.running = false;
    workers.finished = [
      { at: later(-8), text: `Luna is full.\n\n${letter}`, said: "no", sources: [] },
    ];
    about.open = [1];
    alerts.changed("voice-1");
    await until(() => offered.length > 0);
    // She gets it whole, to understand what is open. Another call is given that alone.
    expect(offered[0]).toMatchObject({
      outcome: `Luna is full.\n\n${letter}`,
      heardBefore: expect.stringContaining(JSON.stringify([letter])),
      forCall: `Count the files and name the branch: ${letter}`,
    });
    offered[0]!.settle("alert");
    expect(jobs(ledger).map(({ summary }) => summary)).toEqual([letter]);
  });

  test("an owner who reads Spanish is told in it what did not go through", async () => {
    const { ledger, alerts } = await handedOn();
    ledger.database.run(
      "UPDATE session_persona_snapshots SET snapshot_json=json_set(snapshot_json,'$.language','es-ES')",
    );
    alerts.spokeWhileUnlocking("voice-1", "locked-turn");
    alerts.notStarted("voice-1", "Pide limones", "lemons");
    const told = new Map(jobs(ledger).map((item) => [item.title, item]));
    expect([...told.keys()].toSorted()).toEqual(["Pide limones", "Tu llamada"]);
    expect(told.get("Tu llamada")).toMatchObject({
      summary: expect.stringContaining("junto con la contraseña"),
      lockScreenSummary: "Un trabajo no se ha podido terminar.",
    });
    expect(told.get("Pide limones")!.summary).toStartWith("Lo dijiste al colgar");

    alerts.notStarted("voice-1", undefined, "unreadable");
    expect(jobs(ledger).map(({ title }) => title)).toContain("Lo último que pediste por teléfono");

    alerts.posted("voice-1", { eventId: "post", sequence: 1 }, "Ya hay limones.");
    const title = `${ledger.personaSnapshot("voice-1").displayName} te ha escrito.`;
    expect(jobs(ledger)).toContainEqual(
      expect.objectContaining({ title, lockScreenSummary: title, summary: "Ya hay limones." }),
    );
  });

  test("a call is told of an errand only whole", async () => {
    const offered: EndedWork[] = [];
    const { ledger, alerts } = await handedOn(
      () => false,
      (work) => offered.push(work),
    );
    const call = {
      goal: "Ask for the door code",
      venueName: "Locanda del Girasole Blu",
      personaId: "renata-public" as const,
    };
    ledger.phoneErrands.createErrand({
      ...call,
      errandId: "errand-door",
      originatingSessionId: "voice-1",
      normalizedPhone: "+390550000000",
      state: "confirmed",
      brief: {
        ...call,
        phoneNumber: "+390550000000",
        targetLanguage: "es-ES",
        personaDisplayName: "Renata",
        orderOrDetails: "The code of the front door",
        officialBusiness: false,
        clientNameForExternalParty: "Mia",
        originatingGeneration: 1,
      },
    });
    const now = new Date();
    ledger.phoneErrands.upsertInboxItem({
      itemId: "inbox-door",
      kind: "call_summary",
      priority: "normal",
      state: "unread",
      errandId: "errand-door",
      sessionId: "voice-1",
      title: "Locanda del Girasole Blu",
      summary: "Venue: “4720. No, 4702.”",
      lockScreenSummary: "Phone errand confirmed",
      actions: [],
      deepLink: "overseer://phone-inbox/inbox-door",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
      dedupeKey: "door",
    });
    alerts.tellItem("voice-1", "door");
    await until(() => offered.length > 0);
    expect(offered[0]).toMatchObject({
      forCall: "Locanda del Girasole Blu\nVenue: “4720. No, 4702.”",
      onlyWhole: true,
    });
  });

  test("only her answer is left to tell, and nobody closes it with what they heard", async () => {
    const offered: EndedWork[] = [];
    const { ledger, workers, alerts, about } = await handedOn(
      () => false,
      (work) => offered.push(work),
    );
    workers.running = false;
    workers.finished = ["Luna is full.", "Mar is closed."].map((text, index) => ({
      at: later(index - 9),
      text,
      said: "no" as const,
      sources: [],
    }));
    about.open = [2];
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    // The chat shows it, so it needs no message of hers but an alert.
    expect(offered).toEqual([]);
    expect(jobs(ledger)).toMatchObject([
      { priority: "high", summary: RESULT, job: { eventSequence: expect.any(Number) } },
    ]);
  });

  test("she gets her own answer beside what came in later, until they have read it", async () => {
    const offered: EndedWork[] = [];
    const { workers, alerts, about } = await handedOn(
      () => false,
      (work) => offered.push(work),
    );
    workers.running = false;
    workers.finished = ["Luna is full.", "Mar is closed."].map((text, index) => ({
      at: later(index - 9),
      text,
      said: "no" as const,
      sources: [],
    }));
    about.open = [1, 2];
    alerts.changed("voice-1");
    await until(() => offered.length === 1);
    expect(offered[0]).toMatchObject({
      outcome: `Mar is closed.\n\n${RESULT}`,
      heardBefore: undefined,
      ownAnswer: expect.stringContaining("your own answer"),
    });
    alerts.seen("voice-1", 10_000);
    // What a worker found is news all the same, and she hears that the rest was read.
    expect(offered[0]!.isUntold()).toBeTrue();
    expect(offered[0]!.heardBefore).toEndWith('they know this: ["Mar is closed."]');
    expect(offered[0]!.ownAnswer).toBeUndefined();
    alerts.changed("voice-1");
    await until(() => offered.length === 2);
    expect(offered[1]!.outcome).toBe("Mar is closed.");
    expect(offered[1]!.heardBefore).toBeUndefined();
    expect(offered[1]!.ownAnswer).toBeUndefined();
  });

  test("she gets what became of a rule beside what came in later, and the chat settles none of it", async () => {
    const offered: EndedWork[] = [];
    const { ledger, workers, alerts, about, taskId } = await handedOn(
      () => false,
      (work) => offered.push(work),
    );
    alerts.saved(taskId, RULE);
    workers.running = false;
    workers.finished = [{ at: later(-8), text: "Luna is full.", said: "no", sources: [] }];
    about.open = [0];
    alerts.seen("voice-1", 10_000);
    alerts.changed("voice-1");
    await until(() => offered.length === 1);
    expect(offered[0]!.outcome).toBe("Luna is full.\n\nKept: Order the Marlin");
    expect(offered[0]!.heardBefore).toBeUndefined();
    expect(offered[0]!.isUntold()).toBeTrue();
    offered[0]!.settle("inbox");
    alerts.seen("voice-1", 10_000);
    expect(jobs(ledger)).toMatchObject([
      { state: "unread", summary: "Luna is full.\n\nYou have: Order the Marlin" },
    ]);
  });

  test("what no longer is as it was saved is told neither by her nor by the inbox", async () => {
    const offered: EndedWork[] = [];
    const { ledger, workers, alerts, about, taskId, gone } = await handedOn(
      () => false,
      (work) => offered.push(work),
    );
    alerts.saved(taskId, RULE);
    workers.running = false;
    workers.finished = [{ at: later(-8), text: "Luna is full.", said: "no", sources: [] }];
    about.open = [0];
    alerts.seen("voice-1", 10_000);
    alerts.changed("voice-1");
    await until(() => offered.length === 1);
    gone.add(RULE.text);
    expect(offered[0]!.isUntold()).toBeFalse();
    offered[0]!.settle("alert");
    expect(jobs(ledger).map(({ summary }) => summary)).toEqual(["Luna is full."]);
  });

  test.each<[string, number[], object[]]>([
    ["alone leaves nothing to tell", [], []],
    [
      "leaves an answer that they have probably heard as it is",
      [0],
      [{ priority: "normal", summary: RESULT, job: { eventSequence: expect.any(Number) } }],
    ],
  ])("what is undone while it is checked whether they know of it %s", async (_, left, items) => {
    const { ledger, workers, alerts, about, taskId, gone, said } = await handedOn();
    alerts.saved(taskId, RULE);
    saysOnCall(ledger, "Well, bye.");
    Object.assign(about, {
      open: left,
      doubtful: left,
      told: !left.length,
      whileRead: (result: string) => {
        if (!result.startsWith("Kept: ")) return;
        gone.add(RULE.text);
        Object.assign(about, { told: false, open: [0] });
      },
    });
    workers.running = false;
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(said).toEqual([[RESULT], [`Kept: ${RULE.text}`]]);
    expect(jobs(ledger)).toMatchObject(items);
  });

  test("nothing is put in the inbox if the chat told the rest and the rule was undone since", async () => {
    const job = await delegated();
    await job.hangUp();
    await job.finish();
    await job.settled();
    const offered: EndedWork[] = [];
    const { ledger, workers, alerts, about, taskId, gone } = withWorkers(
      job,
      () => false,
      (work) => offered.push(work),
    );
    alerts.saved(taskId, RULE);
    workers.running = false;
    workers.finished = [{ at: later(-8), text: "Luna is full.", said: "no", sources: [] }];
    about.open = [0];
    alerts.seen("voice-1", 10_000);
    alerts.changed("voice-1");
    await until(() => offered.length === 1);

    // Something that they typed since had it in its answer.
    job.inbox.socket.send(
      JSON.stringify({
        ...taskCommand("voice-1", job.session.connectionEpoch, "flowers"),
        taskId: "task-flowers",
        payload: { instruction: "Order tulips" },
      }),
    );
    await until(() => job.operator.actions.length === 2);
    operatorReply(job.operator, "tulips", "Ordered. And Luna is full.");
    operatorFinish(job.operator, "tulips-done");
    await until(() => job.types().filter((type) => type === "TaskCompleted").length === 2);
    about.open = [1];
    expect(await offered[0]!.toldInChat!()).toBeFalse();
    gone.add(RULE.text);
    offered[0]!.settle("alert");
    expect(jobs(ledger).filter(({ summary }) => !summary.includes("Ordered"))).toEqual([]);
  });

  test("a rule that an earlier version of Overseer noted is told", async () => {
    const { ledger, workers, alerts, taskId } = await handedOn();
    ledger.database.run("UPDATE job_alerts SET rules = ? WHERE task_id = ?", [
      `{"${RULE.id}":{"kind":"rule","did":"saved","id":"${RULE.id}","text":"${RULE.text}"}}`,
      taskId,
    ]);
    workers.running = false;
    alerts.seen("voice-1", 10_000);
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(jobs(ledger).map(({ summary }) => summary)).toEqual(["You have: Order the Marlin"]);
  });

  test("a rule is still theirs to hear once they have read the answer", async () => {
    const { ledger, workers, alerts, taskId, said } = await handedOn();
    alerts.saved(taskId, { ...RULE, text: "Order the Heron" });
    alerts.saved(taskId, RULE);
    // What they heard of it before does not tell them of the change.
    alerts.savedHeard(taskId, { ...RULE, text: "Order the Heron" });
    workers.running = false;
    alerts.seen("voice-1", 10_000);
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(said).toEqual([["Kept: Order the Marlin"]]);
    // The chat does not show it, so having that open again settles nothing.
    alerts.seen("voice-1", 10_000);
    expect(jobs(ledger)).toMatchObject([
      { state: "unread", summary: "You have: Order the Marlin", job: { status: "finished" } },
    ]);
  });

  test("a rule that was saved before they called the job off is told", async () => {
    const job = await delegated();
    await job.hangUp();
    job.inbox.socket.send(
      JSON.stringify({ ...cancelTask(job.session.connectionEpoch), taskId: job.taskId }),
    );
    await job.settled();
    const { ledger, workers, alerts, taskId } = withWorkers(job, () => false);
    alerts.saved(taskId, RULE);
    workers.running = false;
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(jobs(ledger).map(({ summary }) => summary)).toEqual(["You have: Order the Marlin"]);
  });

  const FULL = { at: later(-8), text: "Luna is full.", said: "no", sources: [] } as const;
  test.each([
    ["alerts no device, and waits in the inbox", {}, [FULL], "normal", "Luna is full."],
    [
      "alerts if the rest is surely open",
      { open: [0, 1] },
      [FULL],
      "high",
      `Luna is full.\n\n${RESULT}`,
    ],
    [
      "alerts if it asks them something",
      { stands: "needs_decision" },
      [FULL],
      "high",
      "Luna is full.",
    ],
    [
      "alerts if they approved it, as it can have failed",
      { knownAt: 1 },
      [FULL],
      "high",
      "Luna is full.",
    ],
    ["alerts if a worker failed", {}, [{ ...FULL, failed: true }], "high", "Luna is full."],
  ] as const)(
    "what they have probably heard %s",
    async (_, verdict, finished, priority, summary) => {
      const { ledger, workers, alerts, about } = await handedOn();
      Object.assign(about, { open: [0], doubtful: [0], ...verdict });
      workers.running = false;
      workers.finished = finished;
      alerts.changed("voice-1");
      await until(() => open(ledger) === 0);
      expect(jobs(ledger)).toMatchObject([{ state: "unread", priority, summary }]);
    },
  );

  test("she writes nothing of her own about what they have probably heard", async () => {
    const offered: EndedWork[] = [];
    const { ledger, workers, alerts, about } = await handedOn(
      () => false,
      (work) => offered.push(work),
    );
    Object.assign(about, { open: [0], doubtful: [0] });
    workers.running = false;
    workers.finished = [FULL];
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(offered).toEqual([]);
    expect(jobs(ledger)).toMatchObject([{ priority: "normal", summary: "Luna is full." }]);
  });

  test.each([
    ["ordinary news of typed work", { isTyped: true }, FULL, "normal"],
    [
      "news of typed work that two readings of a call since then found open",
      { isTyped: true, onCall: "AssistantTurnFinal" },
      FULL,
      "high",
    ],
    [
      "the same of work from a call on which she spoke",
      { onCall: "AssistantTurnFinal" },
      FULL,
      "high",
    ],
    ["and on which only the owner said goodbye", { onCall: "UserTurnFinal" }, FULL, "high"],
    ["and on which nobody spoke", {}, FULL, "high"],
    ["a failure", { doubtful: [0] }, { ...FULL, failed: true }, "high"],
    ["a decision", { doubtful: [0], stands: "needs_decision" }, FULL, "high"],
    ["what came of an approval", { doubtful: [0], knownAt: 1 }, FULL, "high"],
    ["a saved rule", { doubtful: [0], isRule: true }, FULL, "high"],
  ] as const)(
    "she finds it not worth a message: %s",
    async (_, { isTyped, onCall, isRule, ...verdict }: LeftCase, result, priority) => {
      const { offered, offer } = leavesAll();
      const start = isTyped ? typedOn : handedOn;
      const { ledger, workers, alerts, about, taskId } = await start(() => false, offer);
      if (isRule) alerts.saved(taskId, RULE);
      if (onCall) saysOnCall(ledger, "Well, bye.", onCall);
      Object.assign(about, { open: [0], ...verdict });
      workers.running = false;
      workers.finished = [result];
      alerts.changed("voice-1");
      await until(() => open(ledger) === 0);
      expect(offered.size).toBe(1);
      expect(jobs(ledger)).toMatchObject([{ state: "unread", priority }]);
      expect(jobs(ledger)[0]!.summary).toContain("Luna is full.");
    },
  );

  test("what they have probably heard is there whole and alerts nobody, however long it is", async () => {
    const { ledger, workers, alerts, about, said } = await handedOn();
    Object.assign(about, { open: [0], doubtful: [0] });
    workers.running = false;
    const text = `${"Luna is full. ".repeat(3_000)}Sol has a room.`;
    workers.finished = [{ ...FULL, text }];
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    const items = jobs(ledger).toSorted((a, b) => a.title.localeCompare(b.title));
    expect(items).toHaveLength(2);
    expect(items.every(({ priority }) => priority === "normal")).toBeTrue();
    expect(items.map(({ summary }) => summary).join(" ")).toBe(text);
    expect(said).toHaveLength(1);
  });

  test("a rule alerts, though an answer that they have probably heard names it", async () => {
    const { ledger, workers, alerts, about, taskId, said } = await handedOn();
    alerts.saved(taskId, RULE);
    Object.assign(about, { open: [0], doubtful: [0] });
    workers.running = false;
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    // She said nothing, and what waits in the inbox has told them nothing yet.
    expect(said).toEqual([[RESULT]]);
    expect(jobs(ledger)).toMatchObject([
      { priority: "high", summary: `You have: Order the Marlin\n\n${RESULT}` },
    ]);
  });

  test("what came of an approval is told whole while it may have been missed, and nothing else that they heard", async () => {
    const { ledger, workers, alerts, about } = await handedOn();
    const text = "Nora did not get it.\n\nHer number is not on WhatsApp.";
    Object.assign(about, { open: [1], knownAt: 1 });
    workers.running = false;
    workers.finished = [{ at: later(-8), text, said: "partly", sources: [] }];
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(jobs(ledger).map(({ summary }) => summary)).toEqual([text]);
  });

  test("tells the result while the last worker waits for a card, and only what follows after it", async () => {
    const { ledger, workers, alerts, said } = await handedOn();
    workers.onCard = true;
    alerts.changed("voice-1");
    await until(() => jobs(ledger).length > 0);
    expect(jobs(ledger).map(({ summary }) => summary)).toEqual([RESULT]);
    // The card can wait for long, and much can change meanwhile.
    alerts.changed("voice-1");
    alerts.changed("voice-1");
    await Bun.sleep(20);
    expect(said).toEqual([[RESULT]]);

    workers.running = workers.onCard = false;
    workers.finished = [
      { at: later(1), text: "The message to Nora is sent.", said: "no", sources: [] },
    ];
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    // The first can say that the message still waits, which it no longer does.
    expect(jobs(ledger).map(({ summary, state }) => [summary, state])).toEqual([
      [`${RESULT}\n\n${WORK_ENDED}`, "unread"],
      ["The message to Nora is sent.", "unread"],
    ]);
  });

  test("says of what was saved while a card waited that the work has ended, and asks no model", async () => {
    const SENT = "The message to Nora is sent.";
    const { ledger, workers, alerts, said, taskId } = await handedOn();
    const card = saveJobItem(ledger, {
      sessionId: "voice-1",
      dedupeKey: `job:${taskId}:card:nora`,
      title: "Nora",
      text: "A message to Nora is ready to be sent.",
    });
    const secret = "The clinic wrote back.";
    workers.onCard = true;
    workers.finished = [{ at: later(-8), text: secret, said: "no", sources: "kept-out" }];
    alerts.changed("voice-1");
    await until(() => jobs(ledger).length > 1);
    const first = () => jobs(ledger).find(({ summary }) => summary.includes(RESULT))!;
    const { summary } = first();
    /** What the list of requests has noted of each, as how it ended. */
    const noted = () => ledger.database.query("SELECT * FROM request_events").all();
    const before = noted();
    expect(before).not.toBeEmpty();
    // Another worker is done while the card still waits.
    const at = new Date().toISOString();
    workers.finished = [...workers.finished, { at, text: SENT, said: "no", sources: [] }];
    alerts.changed("voice-1");
    await until(() => jobs(ledger).length > 2);
    expect(first().summary).toBe(summary);

    workers.running = workers.onCard = false;
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(first()).toMatchObject({ summary: `${summary}\n\n${WORK_ENDED}`, state: "unread" });
    // Only how long it stays goes by the rest of its request.
    expect(jobs(ledger).find(({ itemId }) => itemId === card.itemId)).toEqual({
      ...card,
      expiresAt: first().expiresAt,
    });
    expect(said.flat().join()).not.toContain(secret);
    expect(jobs(ledger).filter(({ state }) => state === "unread")).toHaveLength(3);
    // The sentence is no new end of the request.
    expect(noted()).toEqual(before);
  });

  test("says it only as what came of the work is saved, and not if a call can tell that", async () => {
    const { ledger, workers, alerts, about, call } = await handedOn();
    const SENT = "The message to Nora is sent.";
    saysOnCall(ledger, "Let me see.");
    workers.onCard = true;
    alerts.changed("voice-1");
    await until(() => jobs(ledger).length > 0);

    workers.running = workers.onCard = false;
    workers.finished = [{ at: later(1), text: SENT, said: "no", sources: [] }];
    const isRead = Promise.withResolvers<void>();
    about.whileRead = () => {
      call.isUp = true;
      isRead.resolve();
    };
    alerts.changed("voice-1");
    await isRead.promise;
    await Bun.sleep(0);
    expect(jobs(ledger).map(({ summary }) => summary)).toEqual([RESULT]);
    expect(open(ledger)).toBe(1);

    about.whileRead = undefined;
    call.isUp = false;
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(jobs(ledger).map(({ summary }) => summary)).toEqual([
      `${RESULT}\n\n${WORK_ENDED}`,
      SENT,
    ]);
  });

  test("leaves an item as it is that they had read before the work ended", async () => {
    const { ledger, workers, alerts } = await handedOn();
    workers.onCard = true;
    alerts.changed("voice-1");
    await until(() => jobs(ledger).length > 0);
    ledger.phoneErrands.markInboxItemReviewed(jobs(ledger)[0]!.itemId, "read");
    workers.running = workers.onCard = false;
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(jobs(ledger)).toMatchObject([{ summary: RESULT, state: "read" }]);
  });

  test("tells no result again if the worker had nothing to add once the card was gone", async () => {
    const { ledger, workers, alerts } = await handedOn();
    workers.onCard = true;
    alerts.changed("voice-1");
    await until(() => jobs(ledger).length > 0);
    workers.running = workers.onCard = false;
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(jobs(ledger).map(({ summary }) => summary)).toEqual([`${RESULT}\n\n${WORK_ENDED}`]);
  });

  test("tells once what another worker had found while the card waits", async () => {
    const { ledger, workers, alerts } = await handedOn();
    const luna = {
      at: later(-8),
      text: "Hotel Luna has no rooms.",
      said: "no" as const,
      sources: [],
    };
    workers.onCard = true;
    workers.finished = [luna];
    alerts.changed("voice-1");
    await until(() => jobs(ledger).length > 0);
    workers.running = workers.onCard = false;
    workers.finished = [
      luna,
      { at: later(1), text: "The message to Nora is sent.", said: "no", sources: [] },
    ];
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(jobs(ledger).map(({ summary }) => summary)).toEqual([
      `Hotel Luna has no rooms.\n\n${RESULT}\n\n${WORK_ENDED}`,
      "The message to Nora is sent.",
    ]);
  });

  test("tells once what was found in the very millisecond of the check", async () => {
    const { ledger, workers, alerts } = await handedOn();
    const [now, next] = [later(60), later(61)];
    setSystemTime(new Date(now));
    try {
      const luna = { at: now, text: "Hotel Luna has no rooms.", said: "no" as const, sources: [] };
      workers.onCard = true;
      workers.finished = [luna];
      alerts.changed("voice-1");
      await Bun.sleep(20);
      expect(jobs(ledger)).toEqual([]);
      setSystemTime(new Date(next));
      await until(() => jobs(ledger).length > 0);
      workers.running = workers.onCard = false;
      alerts.changed("voice-1");
      await until(() => open(ledger) === 0);
      expect(jobs(ledger)).toHaveLength(1);
    } finally {
      setSystemTime();
    }
  });

  test("offers her what follows a card as work of its own", async () => {
    const offered: EndedWork[] = [];
    const { ledger, workers, alerts } = await handedOn(undefined, (work) => offered.push(work));
    const luna = {
      at: later(-8),
      text: "Hotel Luna has no rooms.",
      said: "no" as const,
      sources: [],
    };
    workers.onCard = true;
    workers.finished = [luna];
    alerts.changed("voice-1");
    await until(() => offered.length === 1);
    const [first] = offered;
    expect(first!.stillOpen).toContain("waits for the owner to answer a card");
    expect(first!.isUntold()).toBeTrue();
    first!.settle("told");
    expect(first!.isUntold()).toBeFalse();
    expect([open(ledger), jobs(ledger)]).toEqual([1, []]);

    workers.running = workers.onCard = false;
    workers.finished = [
      luna,
      { at: later(1), text: "The message to Nora is sent.", said: "no", sources: [] },
    ];
    alerts.changed("voice-1");
    await until(() => offered.length === 2);
    const second = offered[1]!;
    expect([second.outcome, second.stillOpen]).toEqual(["The message to Nora is sent.", undefined]);
    // A call that was told the first goes by its ID.
    expect(second.id).not.toBe(first!.id);
    second.settle("told");
    expect([open(ledger), jobs(ledger)]).toEqual([0, []]);
  });

  test("tells no result that they read while the card waited", async () => {
    const { ledger, workers, alerts, said } = await handedOn();
    workers.onCard = true;
    alerts.seen("voice-1", 10_000);
    alerts.changed("voice-1");
    await Bun.sleep(20);
    workers.running = workers.onCard = false;
    workers.finished = [
      { at: later(1), text: "The message to Nora is sent.", said: "no", sources: [] },
    ];
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(jobs(ledger).map(({ summary }) => summary)).toEqual(["The message to Nora is sent."]);
    expect(said).toEqual([["The message to Nora is sent."]]);
  });

  test("a result that is too long for one item goes on in the next, and only the first alerts", async () => {
    const { ledger, workers, alerts } = await handedOn();
    workers.running = false;
    workers.finished = [{ at: later(1), text: "🏨".repeat(30_000), said: "no", sources: [] }];
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    const items = jobs(ledger).toSorted((a, b) => a.title.localeCompare(b.title));
    expect(items).toMatchObject([
      { title: expect.stringMatching(/^\(1\/2\) /), priority: "high" },
      { title: expect.stringMatching(/^\(2\/2\) /), priority: "normal" },
    ]);
    // The conversation has none of it.
    expect(items.map(({ summary }) => summary).join("")).toBe(
      `${"🏨".repeat(30_000)}\n\n${RESULT}\n\n${WORK_ENDED}`,
    );
  });

  test("open work keeps the full reports, recording only new details and corrections", async () => {
    const offered: EndedWork[] = [];
    const { workers, alerts, known, received } = await handedOn(undefined, (work) =>
      offered.push(work),
    );
    workers.running = false;
    workers.finished = ["As before.", "Her last words.", "A correction."].map((text, index) => ({
      at: later(index),
      text,
      said: "no",
      sources: [],
      report: { key: String(index), number: 1, text: index === 1 ? "Finished.\n" + text : text },
    }));
    alerts.changed("voice-1");
    await until(() => offered.length === 1);
    // These arrived on another turn before she could start writing.
    for (const [index, text] of ["As before.", "Finished.", "Superseded."].entries())
      known.set(String(index), { key: String(index), number: 1, text });
    const work = offered[0]!;
    const turn = work.forThread!();
    expect(work.outcome).toBe(
      `As before.\n\nFinished.\nHer last words.\n\nA correction.\n\n${RESULT}`,
    );
    expect(received).toEqual([]);
    turn.given();
    expect(received).toEqual(["1", "2"]);
    work.forThread!().given();
    expect(received).toEqual(["1", "2"]);
    known.clear();
    work.forThread!().given();
    expect(received).toEqual(["1", "2", "0", "1", "2"]);
  });

  test("leaves out what the owner has heard on a call, and says what they may have heard", async () => {
    const offered: EndedWork[] = [];
    const { ledger, workers, alerts, about, received } = await handedOn(undefined, (work) =>
      offered.push(work),
    );
    workers.running = false;
    const replies = ["Hotel Luna has no rooms.", "Hotel Sol has two.", "Hotel Mar is closed."];
    const hear = (...heard: SaidOnCall[]) => {
      // The reading after the call finds the same as the call.
      about.whileRead = (result) =>
        (about.told = replies.some((text, at) => heard[at] === "yes" && result.includes(text)));
      workers.finished = heard.map((of, index) => ({
        at: later(index),
        text: replies[index]!,
        said: of,
        report: { key: String(index), text: replies[index]!, number: 1 },
        sources: [],
      }));
    };
    hear("yes", "partly", "no");
    const offer = async (count: number) => {
      alerts.changed("voice-1");
      await until(() => offered.length === count);
      return offered.at(-1)!;
    };
    const first = await offer(1);
    first.forThread!().given();
    expect(received).toEqual(["1", "2"]);
    expect(first.outcome).toBe(`Hotel Sol has two.\n\nHotel Mar is closed.\n\n${RESULT}`);
    expect(first.heardBefore).toContain("may know some of this already");

    // A verdict on her last words comes in after the call.
    hear("yes", "yes", "no");
    expect(first.isUntold()).toBeFalse();
    const second = await offer(2);
    expect(second.outcome).toBe(`Hotel Mar is closed.\n\n${RESULT}`);
    expect(second.heardBefore).toBeUndefined();

    // Nothing is left but her answer, which she does not write once more.
    hear("yes", "yes", "yes");
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(offered).toHaveLength(2);
    expect(jobs(ledger).map(({ summary }) => summary)).toEqual([RESULT]);
  });

  test.each(["something is said on a call", "a Reset"])(
    "is offered to her as it stood, which ends with %s",
    async (what) => {
      const offered: EndedWork[] = [];
      const { ledger, workers, alerts } = await handedOn(undefined, (work) => offered.push(work));
      workers.running = false;
      workers.finished = [
        { at: later(1), text: "Hotel Luna has no rooms.", said: "no", sources: [] },
      ];
      alerts.changed("voice-1");
      await until(() => offered.length === 1);
      const [work] = offered;
      expect(work).toMatchObject({
        outcome: `Hotel Luna has no rooms.\n\n${RESULT}`,
        status: "finished",
      });
      expect(work!.isUntold()).toBeTrue();

      if (what === "a Reset") reset(ledger, "voice-1");
      else {
        saysOnCall(ledger, "Luna is full, by the way.");
      }
      expect(work!.isUntold()).toBeFalse();
      // Nothing is lost by it: the next check offers it again, or alerts the owner as it is.
      expect(open(ledger)).toBe(1);
      alerts.changed("voice-1");
      await until(() => offered.length === 2 || jobs(ledger).length === 1);
      expect(offered).toHaveLength(what === "a Reset" ? 1 : 2);
    },
  );
});

const FRAMER = {
  kind: "reminder",
  did: "changed",
  reminder: { title: "Ring the framer at 17:30" },
} as unknown as SavedThing;
const NORA = "Nora wrote: “The hang is on Friday, at six. Could you bring your long ladder?”";

const placed = (lines: readonly string[], these: string[]) =>
  [...lines.keys()].filter((index) => these.includes(lines[index]!));
/** The words are the judge's to read. Here it is given what it finds of them. */
async function afterCall({
  replies,
  turns,
  legs = ["rtc_voice_1"],
  isLeaveFiledLate = false,
  asks,
  saved,
  gone = [],
  unfinished = [],
  polite = [],
  wrong = [],
  tell,
  reminders = [],
  leave,
  heard = () => false,
  isSavedHeard = false,
  during,
  onError,
  watched,
  isWatchedLate = false,
  isAnsweredElsewhere = false,
  isRunning = false,
  found = [],
  knownAfter,
  answeredAfter,
  isRestarted = false,
  over,
  isCalledOff = false,
  written = [],
  isPrivate = false,
}: {
  replies: string[];
  /** Said in this order, on the first call unless they name another connection. */
  turns: ["assistant" | "user", string, string?][];
  /** What she said while they spoke as well. */
  over?: string;
  /** The connections of the first call, if it has more than one. */
  legs?: string[];
  /** The goodbye is only written down after what she said to it. */
  isLeaveFiledLate?: boolean;
  /** What asks them something. */
  asks?: string;
  saved?: SavedThing;
  gone?: string[];
  unfinished?: string[];
  polite?: string[];
  /** What proves wrong something that she said on the call and never put right. */
  wrong?: string[];
  /** What she can write to them about by herself. Without it all goes to the inbox. */
  tell?: (work: EndedWork, alerts: JobAlerts) => void;
  /** How the reminders stand once the call is over. */
  reminders?: { id: string; text: string }[];
  /** What the user took their leave with, or that nobody could read that. */
  leave?: string | "unknown";
  /** Whether what she said tells this part. */
  heard?: (part: string, said: string) => boolean;
  /** Whether the call found that they heard of what was saved. */
  isSavedHeard?: boolean;
  /** What happens while a model reads. It can throw. */
  during?: (what: "judge" | "lines" | "farewell", ledger: Ledger) => void;
  onError?: (error: unknown) => void;
  /** What a thread that they watched came to, which she was given on the call. */
  watched?: string;
  /** It came to that only once they had said the last of theirs. */
  isWatchedLate?: boolean;
  /** All of it was said on a call of another session, where they answered what the job had asked. */
  isAnsweredElsewhere?: boolean;
  isRunning?: boolean;
  /**
   * What a worker brought, and whether the call found that they heard it. It came in before anything
   * was said, or after so many turns, and the answer was written without it, or with it at hand.
   * She was given it after `givenAfter` turns, or never.
   */
  found?: {
    text: string;
    said: SaidOnCall;
    cameAfter?: number;
    givenAfter?: number;
    isUndone?: boolean;
    wentOn?: boolean;
    wasAtHand?: boolean;
    isOwed?: boolean;
    /** Which of the messages that they wrote since it was found for. */
    for?: number;
  }[];
  /** After how many turns it was known what came of something that they had approved. */
  knownAfter?: number;
  /** After how many turns she was given the answer, if she was. */
  answeredAfter?: number;
  /** Nobody knows any more when what was said, and where anything came in. */
  isRestarted?: boolean;
  /** They dropped what they had asked for before all of it was there. */
  isCalledOff?: boolean;
  /** What they typed since, which was passed on to a worker as a change. */
  written?: string[];
  /** The first of these messages drew on something that no model may read later. */
  isPrivate?: boolean;
}) {
  // None of the replies is only narration, so the result holds all of them.
  const job = await delegated(undefined, { judgeNarration: async () => false });
  for (const [index, reply] of replies.entries())
    operatorReply(job.operator, `reply-${index}`, reply);
  operatorFinish(job.operator, "done");
  await until(() => job.types().includes("TaskCompleted"));
  onOneCall(job.runtime.ledger, legs);
  const spoken = turns.map(([role, text, leg], index) => ({
    role,
    text,
    leg,
    at: 1_000 * (index + 1),
  }));
  if (isLeaveFiledLate)
    spoken.push(
      ...spoken.splice(
        spoken.findIndex(({ text }) => text === leave),
        1,
      ),
    );
  const start = Date.now();
  for (const { role, text, at } of spoken)
    job.says(text, at, role, { ...(text === over && { spokenOver: true }) });
  await job.hangUp();
  await job.settled();
  // The runtime takes words only of the connection that is up.
  for (const { role, leg, at } of spoken)
    if (leg)
      job.runtime.ledger.database.run("UPDATE session_events SET event_id = ? WHERE event_id = ?", [
        voiceTurnId(leg, role, at),
        voiceTurnId("rtc_voice_1", role, at),
      ]);
  const callSession = isAnsweredElsewhere ? "voice-2" : "voice-1";
  if (isAnsweredElsewhere) {
    const { database } = job.runtime.ledger;
    job.runtime.ledger.startSessionConnection(callSession, "openai", "desktop");
    // Behind what that session already has.
    database.run(
      `UPDATE session_events SET session_id = ?, sequence = sequence + 1000
       WHERE event_type IN ('UserTurnFinal', 'AssistantTurnFinal') AND event_id GLOB 'voice:*'`,
      [callSession],
    );
    database.run("UPDATE voice_call_usage SET voice_session_id = ?", [callSession]);
  }
  const read: Parameters<EntryJudges["lines"]>[0][] = [];
  const judged: Parameters<EntryJudges["toldWrong"]>[0][] = [];
  /** Which models read something, in that order. */
  const asked: string[] = [];
  // Of a watched thread it is only read once the job is settled, and that is what this is about then.
  const happens = (what: Parameters<NonNullable<typeof during>>[0]) => {
    if (!watched || open(job.runtime.ledger) === 0) during?.(what, job.runtime.ledger);
  };
  const tells = tell && ((work: EndedWork) => tell(work, alerts));
  const { ledger, workers, alerts, taskId, about } = withWorkers(job, () => false, tells, {
    remindersNow: () => reminders,
    ...(onError && { onError }),
    ...(isAnsweredElsewhere && { answeredOn: callSession }),
    judge: async ({ result, parts = [result], said }) => {
      asked.push("judge");
      happens("judge");
      const untold = [...parts.keys()].filter((index) => !heard(parts[index]!, said.join(" ")));
      return {
        told: !untold.length,
        open: untold,
        stands: asks && result.includes(asks) ? "needs_decision" : "done",
      };
    },
    entry: {
      lines: async (input) => {
        read.push(input);
        asked.push("lines");
        happens("lines");
        return {
          gone: placed(input.lines, gone),
          unfinished: placed(input.lines, unfinished),
          polite: placed(input.lines, polite),
        };
      },
      farewell: async (said) => {
        asked.push("farewell");
        happens("farewell");
        if (leave === "unknown") return leave;
        // Only the end of what it is given can be a goodbye.
        const at = said.findLastIndex(({ role }) => role === "user");
        return at >= 0 && said[at]!.text === leave ? at : "none";
      },
      toldWrong: async (input) => {
        judged.push(input);
        return placed(input.parts, wrong);
      },
    },
  });
  // Everything was said after the job was handed over.
  ledger.database.run("UPDATE job_alerts SET created_at = '2026'");
  if (saved) alerts.saved(taskId, saved);
  if (saved && isSavedHeard) alerts.savedHeard(taskId, saved);
  if (!isRestarted)
    for (const { role, leg = "rtc_voice_1", at } of spoken)
      alerts.spoke(callSession, voiceTurnId(leg, role, at), {
        beganAt: start + at,
        heardFrom: start + at,
      });
  if (knownAfter !== undefined) about.knownAt = start + knownAfter * 1_000 + 400;
  /** The ones that spoke have their times on the clock of the connection. */
  const cameIn = (id: string, after: number | undefined) => {
    if (after !== undefined && !isRestarted)
      alerts.cameIn(id, { leg: "rtc_voice_1", startMs: after * 1_000 + 500 });
  };
  const answer = ledger.database
    .query<{ event_id: string }, []>(
      "SELECT event_id FROM session_events WHERE event_type = 'TaskCompleted'",
    )
    .get()!;
  cameIn(answer.event_id, answeredAfter);
  for (const [index, { givenAfter }] of found.entries()) cameIn(`found-${index}`, givenAfter);
  const to = { kind: "task", id: taskId, sessionId: "voice-1" } as const;
  const [request] = ledger.requests.of(to);
  const messages = written.map((instruction, index) => {
    const { ask, finish } = on(ledger, "voice-1");
    const message = ask({ id: `message-${index}`, instruction });
    finish(message, "Noted.");
    const turn = `accepted:message-${index}`;
    noteReceipt(ledger.database, request!.id, "change", { to: { kind: "helper", id: "h" }, turn });
    return message.id;
  });
  if (isPrivate) recordSources(ledger.database, "voice-1", messages[0]!, "kept-out");
  const finished = found.map(({ cameAfter = 0, wasAtHand, for: place, ...one }) => ({
    ...one,
    ...(wasAtHand && { toldAt: "2026" }),
    ...(place !== undefined && { message: messages[place] ?? "task-gone" }),
    at: new Date(start + cameAfter * 1_000 + 500).toISOString(),
    sources: [],
  }));
  Object.assign(workers, { running: isRunning, onCard: isRunning, finished });
  if (isCalledOff) noteReceipt(ledger.database, request!.id, "stop", { to, turn: "" });
  alerts.changed("voice-1");
  await until(() => (isRunning ? jobs(ledger).length > 0 : open(ledger) === 0));
  if (isWatchedLate)
    ledger.database.run(
      "UPDATE session_events SET created_at = '2025' WHERE event_type = 'UserTurnFinal'",
    );
  if (watched) await watchEnds(ledger, alerts, watched);
  return { items: jobs(ledger), read, judged, asked, ledger };
}

/** The news of a watched thread that she was given on the call which is over. */
async function watchEnds(ledger: Ledger, alerts: JobAlerts, outcome: string) {
  let unread: WatchEventRecord[] = [
    {
      eventId: "thread:run:completed:1",
      source: "t3",
      kind: "completed",
      title: "Harbour map",
      summary: "Harbour map finished.",
      outcome,
      observedAt: "2026",
      delivery: "nudge",
    },
  ];
  const news = new T3WatchNews({
    ledger,
    rules: { unheardOfThreads: () => unread, acknowledgeUnread: () => void (unread = []) },
    openRequests: () => [],
    isOnCall: () => false,
    readHeard: (event, sessionId) =>
      alerts.heardSince(sessionId, event.observedAt, { request: "Watch it", result: outcome }),
    onSaved() {},
  });
  news.given(unread[0]!.eventId, "voice-1");
  news.update();
  await until(() => !unread.length);
}

/** They typed something that changes the request, and a worker was given that. */
describe("what came of a request that they changed in writing", () => {
  const LOOKING = "I am still looking.";
  const [THIS_WEEK, NEXT_WEEK] = ["Wednesday this week is free.", "Tuesday next week is free."];
  const CHANGE = "Only look at next week";
  const ADDED = "And who else comes?";
  const changed = {
    replies: [LOOKING],
    turns: [],
    written: [CHANGE, ADDED],
    found: [
      { text: THIS_WEEK, said: "no", cameAfter: 1 },
      { text: "Nora comes.", said: "no", cameAfter: 2, for: 1 },
      { text: NEXT_WEEK, said: "no", cameAfter: 3, for: 0 },
    ],
  } satisfies Parameters<typeof afterCall>[0];

  test("stands below the words of each message, and what was there before comes first", async () => {
    const { items, read } = await afterCall(changed);
    expect(items).toMatchObject([
      {
        state: "unread",
        summary: [
          THIS_WEEK,
          LOOKING,
          `After ${CHANGE}:`,
          NEXT_WEEK,
          `After ${ADDED}:`,
          "Nora comes.",
        ].join("\n\n"),
      },
    ]);
    // Whoever finds out what no longer holds is given these words, and what was written for them.
    const { request, lines, changes } = read[0]!;
    expect(request).not.toContain(CHANGE);
    expect(
      changes!.map(({ words, lines: places }) => [words, places.map((at) => lines[at])]),
    ).toEqual([
      [CHANGE, [NEXT_WEEK]],
      [ADDED, ["Nora comes."]],
    ]);
  });

  test("an answer that no longer holds is there to look up, and the new one alerts them", async () => {
    const { items } = await afterCall({ ...changed, gone: [THIS_WEEK, LOOKING] });
    expect(items).toHaveLength(2);
    expect(items.find(({ state }) => state === "read")).toMatchObject({ summary: THIS_WEEK });
    const left = items.find(({ state }) => state === "unread")!;
    expect(left.summary).toStartWith(`After ${CHANGE}:\n\n${NEXT_WEEK}`);
    expect(left.priority).toBe("high");

    // One that a later message replaced keeps the words that it was the answer to.
    const replaced = await afterCall({ ...changed, gone: [NEXT_WEEK] });
    expect(replaced.items.find(({ state }) => state === "read")).toMatchObject({
      summary: `After ${CHANGE}:\n\n${NEXT_WEEK}`,
    });
  });

  test("no answer is measured by a message that nothing came of", async () => {
    const { items, read } = await afterCall({ ...changed, found: changed.found.slice(0, 1) });
    expect(items).toMatchObject([{ summary: `${THIS_WEEK}\n\n${LOOKING}` }]);
    expect(read[0]).not.toHaveProperty("changes");
  });

  test("what came of a message whose words are gone is still there", async () => {
    const { items } = await afterCall({
      ...changed,
      found: [{ text: NEXT_WEEK, said: "no", cameAfter: 1, for: 2 }],
    });
    expect(items).toMatchObject([{ summary: `${NEXT_WEEK}\n\n${LOOKING}` }]);
  });

  test("she is told which of it came of which message, and so is whoever reads the call", async () => {
    const told: EndedWork[] = [];
    const { judged } = await afterCall({
      ...changed,
      turns: [["assistant", "Wednesday is free."]],
      tell: (work) => {
        told.push(work);
        work.settle("told");
      },
    });
    const said = [
      THIS_WEEK,
      `After they wrote "${CHANGE}":`,
      NEXT_WEEK,
      `After they wrote "${ADDED}":`,
      "Nora comes.",
    ];
    expect(told[0]!.outcome).toStartWith(said.join("\n\n"));
    expect(told[0]!.forCall).toContain(said.slice(1).join("\n\n"));
    expect(judged[0]!.request).toEndWith(
      [CHANGE, ADDED]
        .map(
          (words) => `Afterwards they wrote about this, to change it or to add to it: "${words}"`,
        )
        .join("\n\n"),
    );
  });

  test("they see their own words above it, also those that are kept from her", async () => {
    const told: EndedWork[] = [];
    const { items, read, ledger } = await afterCall({
      ...changed,
      isPrivate: true,
      tell: (work) => {
        told.push(work);
        work.settle("alert");
      },
    });
    expect(items[0]!.summary).toContain(`After ${CHANGE}:\n\n${NEXT_WEEK}`);
    // So no device gets it that may not have them.
    expect(recordedSources(ledger.database, "voice-1", items[0]!.dedupeKey)).toBe("kept-out");
    expect(told[0]!.outcome).toContain(
      `After they wrote "(words that are kept from you)":\n\n${NEXT_WEEK}`,
    );
    expect(JSON.stringify([read, told[0]!.outcome, told[0]!.forCall])).not.toContain(CHANGE);
  });
});

/** Each is saved after the call, and says when it was found or written. */
test("what they dropped after a change keeps the earlier answer beside the later one", async () => {
  const [earlier, current] = ["Wednesday is free.", "Tuesday is free."];
  const { items } = await afterCall({
    replies: ["On it."],
    turns: [],
    heard: (part) => part === "On it.",
    written: ["Only look at next week"],
    isCalledOff: true,
    gone: [earlier],
    found: [
      { text: earlier, said: "no", cameAfter: 1 },
      { text: current, said: "no", cameAfter: 3, for: 0 },
    ],
  });
  const byTime = items.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  expect(byTime).toMatchObject([
    { summary: earlier, state: "read" },
    { summary: expect.stringContaining(current), state: "read" },
  ]);
  const [first, second] = byTime.map(({ createdAt }) => Date.parse(createdAt));
  expect(second! - first!).toBe(2_000);
});

const isNoraHeard = (part: string, said: string) => part === NORA && said.includes("Nora says");

/** The real judge, for whom a model quotes these words. `isChecked` if they had her check them. */
const quotes = (evidence: string, heard = "yes", isChecked = false) =>
  createJobJudge({
    apiKey: "fixture",
    fetch: (async (url: string) => {
      if (url.endsWith("/decisions")) {
        const answers = [Number(isChecked), 0].map((probability) => ({
          choice: "yes",
          confidence: probability,
          probabilities: [{ value: "yes", probability }],
        }));
        return Response.json({ answers });
      }
      const part = { evidence, lacks: "", heard, asks: "no", alone: "yes" };
      const text = JSON.stringify({ part_1: part });
      const output = [{ content: [{ type: "output_text", text }] }];
      return Response.json({ status: "completed", output });
    }) as unknown as typeof fetch,
  });

/** She can know the answer herself, and gives it before the work on it has begun. */
describe("what she told them right as they asked", () => {
  const LEFT = "It finishes at two in the afternoon";
  const DONE = "Yes, it’s in your calendar until two this afternoon. Go on, he tends to stop at…?";
  type Said = readonly [who: "they" | "she" | "over", text: string];
  const REQUEST = [
    "they",
    "Perfect. And once you have dealt with that draft, um .what time is the pottery market outing uh down to finish in my calendar I just remembered Dev tends to stop",
  ] as const;
  const THANKS = [
    "they",
    "Oh okay, two o'clock Okay, thank you, that's really good to know. I just um I just know Dev tends to stop at every table on the way out, so we might be a bit late Okay, I— just Mhmh",
  ] as const;

  const LEGS = ["rtc_voice_1", "rtc_again"] as const;
  const turnOf = ([who, text]: Said, index: number) => ({
    role: who === "they" ? ("user" as const) : ("assistant" as const),
    text,
    startMs: 1_000 * (index + 1),
    ...(who === "over" && { spokenOver: true as const }),
  });
  /**
   * What is left of it in the inbox. `requests` are the places of the turns in which they asked. From
   * `reconnectedAt` on, they spoke over another connection of the call, whose clock starts anew.
   */
  async function after({
    before,
    requests = [0],
    reconnectedAt,
    since = [],
    result = DONE,
    judge = () => ({}),
    entry,
  }: {
    before: readonly Said[];
    requests?: readonly number[];
    reconnectedAt?: number;
    since?: readonly Said[];
    result?: string;
    judge?: JobJudge | ((input: Judged) => Partial<Verdict>);
    entry?: Partial<EntryJudges>;
  }) {
    const judged: Judged[] = [];
    const job = await delegated(
      undefined,
      {
        judgeJob: async (input) => {
          judged.push(input);
          return { told: false, stands: "done", ...(await judge(input)) };
        },
        judgeEntry: { ...NO_GOODBYE, ...entry },
      },
      before.map((said, index) => ({
        ...turnOf(said, index),
        ...(requests.includes(index) && { isRequest: true }),
      })),
    );
    const { ledger } = job.runtime;
    if (reconnectedAt !== undefined) onOneCall(ledger, LEGS);
    // The runtime takes words only of the connection that is up.
    for (const [index, said] of before.entries())
      if (index >= (reconnectedAt ?? Infinity)) {
        const { role, startMs } = turnOf(said, index);
        ledger.database.run(
          `UPDATE session_events SET event_id = replace(event_id, ?1, ?2),
             envelope_json = replace(envelope_json, ?1, ?2)`,
          [voiceTurnId(LEGS[0], role, startMs), voiceTurnId(LEGS[1], role, index)],
        );
      }
    for (const { text, startMs, role, ...more } of since.map((said, index) =>
      turnOf(said, before.length + index),
    ))
      job.says(text, startMs, role, more);
    operatorReply(job.operator, "reply", result);
    operatorFinish(job.operator, "done");
    await until(() => job.types().includes("TaskCompleted"));
    await job.hangUp();
    await job.settled();
    return { items: jobs(ledger), judged };
  }

  test("is no news, though she only said it again while they spoke as well", async () => {
    const { items, judged } = await after({
      before: [REQUEST, ["she", LEFT]],
      since: [
        ["they", "Oh, sorry. He just tends to stop at"],
        ["over", "Two o’clock, yeah."],
        THANKS,
      ],
      judge: quotes(`${LEFT}…Oh okay, two o'clock`),
    });
    expect(items).toEqual([]);
    expect(judged).toMatchObject([
      {
        said: [LEFT],
        call: [
          { role: "assistant", text: LEFT, isTalkedOver: false },
          { role: "user" },
          { role: "assistant", isTalkedOver: true },
          { role: "user", text: THANKS[1] },
        ],
        needsOrder: true,
      },
    ]);
  });

  test("is no news either if they were connected anew before she said it", async () => {
    const { items } = await after({
      before: [REQUEST, ["she", LEFT]],
      reconnectedAt: 1,
      judge: quotes(LEFT),
    });
    expect(items).toEqual([]);
  });

  test("does not count if she said it on the connection before that of the request", async () => {
    const { items, judged } = await after({
      before: [["she", LEFT], REQUEST],
      requests: [1],
      reconnectedAt: 1,
      judge: quotes(LEFT),
    });
    expect(items).toMatchObject([{ summary: DONE, state: "unread" }]);
    expect(judged[0]).toMatchObject({ said: [] });
  });

  test("leaves what it did not say", async () => {
    const result = `${DONE}\n\nThe hall itself closes at a quarter past.`;
    const { items } = await after({
      before: [REQUEST, ["she", LEFT]],
      since: [THANKS],
      result,
      judge: quotes(LEFT, "partly"),
    });
    expect(items).toMatchObject([{ summary: result, state: "unread", priority: "high" }]);
  });

  test("does not count if they talked over it and never took it up", async () => {
    const { items, judged } = await after({
      before: [REQUEST, ["over", LEFT]],
      since: [["they", "Hang on, the box is slipping. I have to go."]],
      judge: quotes(LEFT),
    });
    expect(items).toMatchObject([{ summary: DONE, state: "unread" }]);
    expect(judged[0]).toMatchObject({ said: [] });
  });

  test("does not count after their goodbye", async () => {
    const { items } = await after({
      before: [REQUEST, ["they", "Bye!"], ["she", LEFT]],
      judge: quotes(LEFT),
      entry: { farewell: async (turns) => turns.findIndex(({ text }) => text === "Bye!") },
    });
    expect(items).toMatchObject([{ summary: DONE, state: "unread" }]);
  });

  test("is put right if it was wrong", async () => {
    const wrong = "It finishes at three";
    const compared: Parameters<EntryJudges["toldWrong"]>[0][] = [];
    const { items } = await after({
      before: [REQUEST, ["she", wrong]],
      since: [["they", "Three, lovely, thank you"]],
      judge: quotes("", "no"),
      entry: {
        toldWrong: async (input) => {
          compared.push(input);
          return [0];
        },
      },
    });
    expect(items).toMatchObject([{ summary: expect.stringContaining(DONE), priority: "critical" }]);
    expect(compared).toMatchObject([
      { call: [{ text: wrong }, { role: "user" }], neverCameIn: [0], orderUnknown: [] },
    ]);
  });

  /** They want to know what comes of the check, also if it finds the same. */
  describe("and then they had her check it", () => {
    const CHECK = ["they", "Can you check that again?"] as const;
    test.each([
      ["of its own", [2]],
      ["with the one before", [0, 2]],
    ])("as a request %s", async (_, requests) => {
      const { items, judged } = await after({
        before: [REQUEST, ["she", LEFT], CHECK],
        requests,
        judge: ({ said }: Judged) => ({ told: said.includes(LEFT) }),
      });
      expect(judged).toMatchObject([{ said: [] }]);
      expect(items).toMatchObject([{ summary: DONE, state: "unread", priority: "high" }]);
    });

    test.each([
      ["what she had said before it", 1],
      ["what she said while it went on", 0],
    ])("while the work went on, of %s", async (_, early) => {
      const talk = [["she", LEFT], CHECK, ["she", "Sure."]] as const;
      const { items, judged } = await after({
        before: [REQUEST, ...talk.slice(0, early)],
        since: talk.slice(early),
        judge: quotes(LEFT, "yes", true),
      });
      expect(judged).toMatchObject([{ call: talk.map(([, text]) => ({ text })) }]);
      expect(items).toMatchObject([{ summary: DONE, state: "unread", priority: "high" }]);
    });

    test("over another connection, before the work began", async () => {
      const talk = [["she", LEFT], CHECK, ["she", "Sure."]] as const;
      const { items, judged } = await after({
        before: [REQUEST, ...talk],
        reconnectedAt: 2,
        judge: quotes(LEFT, "yes", true),
      });
      expect(judged).toMatchObject([{ call: talk.map(([, text]) => ({ text })) }]);
      expect(items).toMatchObject([{ summary: DONE, state: "unread", priority: "high" }]);
    });
  });

  test("still counts from the start of the job if the request names no turn", async () => {
    // All in one millisecond, so that by the clock she said it once the job had begun.
    setSystemTime(new Date());
    const before = [turnOf(REQUEST, 0), turnOf(["she", LEFT], 1)];
    const job = await delegated(undefined, {}, before).finally(() => setSystemTime());
    await job.hangUp();
    await job.finish();
    await job.settled();
    expect(job.judged).toMatchObject([{ said: [LEFT] }]);
  });

  test("tells nothing of what came once the job had been told", async () => {
    const job = await delegated(undefined, {}, [
      { ...turnOf(REQUEST, 0), isRequest: true },
      turnOf(["she", LEFT], 1),
    ]);
    await job.hangUp();
    await job.finish();
    await job.settled();
    expect(job.judged).toMatchObject([{ said: [LEFT] }]);
    const { ledger, taskId, workers, alerts, about } = withWorkers(job, () => false);
    // One of its workers is given more to do.
    ledger.database.run("DELETE FROM job_alerts");
    const goOn = alerts.goesOn("voice-1", taskId);
    alerts.saved(taskId, RULE);
    Object.assign(about, { told: true });
    workers.running = false;
    goOn();
    await until(() => open(ledger) === 0);
    // Perhaps heard would be there too, but alert nobody.
    expect(jobs(ledger)).toMatchObject([{ summary: `You have: ${RULE.text}`, priority: "high" }]);
  });
});

/** They told her on the call to leave it, and something came of it all the same. */
/** The answer to typed work was told, and then they change it. */
async function changedOn() {
  const job = await typedOn();
  const { ledger, taskId, workers, alerts, about } = job;
  workers.running = false;
  alerts.changed("voice-1");
  await until(() => open(ledger) === 0);
  const { ask, finish } = on(ledger, "voice-1");
  const [request] = ledger.requests.of({ kind: "task", id: taskId, sessionId: "voice-1" });
  /** A worker found this for a change, before she answered that. */
  const change = (id: string, result: { text: string; isUndone?: boolean }) => {
    const goOn = alerts.goesOn("voice-1", taskId);
    const message = ask({ id, instruction: `About ${id}` });
    const to = { kind: "helper", id: "worker" } as const;
    noteReceipt(ledger.database, request!.id, "change", { to, turn: `accepted:${id}` });
    const at = new Date().toISOString();
    finish(message, `She answers ${id}.`);
    const toldAt = result.isUndone ? { toldAt: at } : {};
    const found = { said: "no", at, message: message.id, sources: [], ...toldAt } as const;
    workers.finished = [...workers.finished, { ...result, ...found }];
    return { message, goOn };
  };
  // Her words tell all of it, and without any nothing is told.
  const read: { result: string; said: readonly string[] }[] = [];
  const during: { read?: () => void } = {};
  about.whileRead = (result, said) => {
    about.told = said.length > 0;
    if (!about.told) return;
    read.push({ result, said });
    during.read?.();
  };
  const summaries = () =>
    jobs(ledger)
      .map(({ summary }) => summary)
      .join();
  return { ...job, change, read, during, summaries };
}

describe("something left undone that her answer to a change tells", () => {
  const UNDONE = { text: "Book the museum", isUndone: true };

  test("is no news", async () => {
    const { ledger, change, read, summaries } = await changedOn();
    change("tickets", UNDONE).goOn();
    await until(() => open(ledger) === 0);
    expect(read).toEqual([{ result: UNDONE.text, said: ["She answers tickets."] }]);
    expect(summaries()).not.toContain(UNDONE.text);
  });

  test("loses nothing that comes in while a model reads that", async () => {
    const { ledger, during, change, summaries } = await changedOn();
    const text = "The tickets were cancelled.";
    during.read = () => {
      delete during.read;
      change("trains", { text }).goOn();
    };
    change("tickets", UNDONE).goOn();
    await until(() => open(ledger) === 0);
    expect(summaries()).toContain(text);
    expect(summaries()).not.toContain(UNDONE.text);
  });

  test("is read once for each of them, however often the job is looked at", async () => {
    const { ledger, workers, alerts, change, read } = await changedOn();
    Object.assign(workers, { running: true, onCard: true });
    const others = change("tickets", UNDONE);
    const last = change("trains", { text: "Find a train", isUndone: true });
    others.goOn();
    last.goOn();
    await until(() => read.length === 2);
    workers.running = false;
    alerts.changed("voice-1");
    await until(() => open(ledger) === 0);
    expect(read).toHaveLength(2);
  });

  test("is told if no model may read that answer", async () => {
    const { ledger, change, read, summaries } = await changedOn();
    const { message, goOn } = change("tickets", UNDONE);
    recordSources(ledger.database, "voice-1", message.id, "kept-out");
    goOn();
    await until(() => open(ledger) === 0);
    expect(read).toEqual([]);
    expect(summaries()).toContain(UNDONE.text);
  });
});

describe("what came of a request that they dropped", () => {
  const FOUND = "The charger is in the red bag.";
  const dropped = {
    replies: [FOUND],
    turns: [["user", "Leave the charger, I have another one"]],
    isCalledOff: true,
  } satisfies Parameters<typeof afterCall>[0];
  const silent = { priority: "normal", state: "read" } as const;

  test("is there to look up and alerts nobody, whether she or a worker found it", async () => {
    const { items, ledger } = await afterCall(dropped);
    expect(items).toMatchObject([{ summary: FOUND, ...silent }]);
    // It has the time of the answer, and not the later one at which it was saved.
    const { events } = ledger.replay("voice-1", 0);
    expect(items[0]!.createdAt).toBe(
      events.find(({ type }) => type === "TaskCompleted")!.createdAt,
    );
    const shed = "It is in the shed after all.";
    const withWorker = await afterCall({
      ...dropped,
      found: [{ text: shed, said: "no", cameAfter: 1 }],
    });
    expect(withWorker.items).toMatchObject([{ summary: `${shed}\n\n${FOUND}`, ...silent }]);
  });

  test("still alerts them if it is about a payment or about what they believe by mistake", async () => {
    const paid = "The charger is paid, 14.90 euros.";
    const { items } = await afterCall({
      ...dropped,
      found: [{ text: paid, said: "no", cameAfter: 1, isOwed: true }],
    });
    expect(items).toMatchObject([{ priority: "high", state: "unread" }]);
    expect(items[0]!.summary).toContain(paid);

    const mistaken = {
      ...dropped,
      turns: [["assistant", "There is no charger."], ...dropped.turns],
      wrong: [FOUND],
    } satisfies Parameters<typeof afterCall>[0];
    const wrong = await afterCall(mistaken);
    expect(wrong.items).toMatchObject([{ priority: "critical", state: "unread" }]);
    // She can also write to them about what a worker found, as if they still wanted it.
    const found = [{ text: paid, said: "no" as const, cameAfter: 1 }];
    const told: EndedWork[] = [];
    const tell = (work: EndedWork) => {
      told.push(work);
      work.settle("told");
    };
    await afterCall({ ...mistaken, wrong: [paid], found, tell });
    expect(told).toHaveLength(1);
    await afterCall({ ...dropped, found, tell });
    expect(told).toHaveLength(1);
  });

  test.each([
    ["alerts nobody", true],
    ["is news to them if they still want it", false],
  ] as const)("the end of a coding job for it %s", async (_, isCalledOff) => {
    const told: EndedWork[] = [];
    const { ledger, alerts } = await handedOn(undefined, (work) => told.push(work));
    const { ask, code } = on(ledger, "voice-1");
    const job = code("codes", ask());
    const [request] = ledger.requests.of(job);
    if (isCalledOff) noteReceipt(ledger.database, request!.id, "stop", { to: job, turn: "" });
    const row = ledger.database
      .query<Parameters<typeof saveCodingEnd>[1], []>("SELECT * FROM coding_worker_jobs")
      .get()!;
    saveCodingEnd(ledger, row, { status: "completed", latest: "The lamp page is done." });
    const [item] = jobs(ledger) as [PhoneInboxItem];
    alerts.tellItem("voice-1", item.dedupeKey);
    await until(() => told.length > 0 || jobs(ledger)[0]!.state !== "unread");
    expect(told).toHaveLength(isCalledOff ? 0 : 1);
    expect(jobs(ledger)).toMatchObject([
      { priority: "normal", state: isCalledOff ? "read" : "unread" },
    ]);
  });

  test("still tells them of what is set for them now", async () => {
    const { items } = await afterCall({ ...dropped, saved: FRAMER });
    expect(items).toMatchObject([{ priority: "high", state: "unread" }]);
  });
});

/** As five recorded calls ended, on which the inbox contradicted itself or lacked something. */
describe("what the inbox keeps of a job after the call", () => {
  test("not that she still looked for what a later reply brought", async () => {
    const set = "I’ve set a reminder to order the basil for six this evening.";
    const looking = "I’m still looking for Nora’s message.";
    const { items, read } = await afterCall({
      replies: [`${set} ${looking}`, NORA],
      turns: [["user", "Sorry, I’ve got to go. See you later"]],
      gone: [looking],
    });
    expect(items).toMatchObject([{ summary: `${set}\n\n${NORA}` }]);
    expect(read).toMatchObject([
      { lines: [set, looking, expect.any(String), expect.any(String)], records: [] },
    ]);
  });

  test("not that there was no reminder yet, once there is one", async () => {
    const day = "Hoy te queda la comida con Lucía a las dos.";
    const none = "No tienes recordatorios guardados.";
    const set = "Y ya tienes el recordatorio para regar la albahaca a las seis de la tarde.";
    const { items } = await afterCall({
      replies: [`${day} ${none}`, set],
      turns: [["user", "¿Me recuerdas a las seis regar la albahaca?"]],
      gone: [none],
    });
    expect(items).toMatchObject([{ summary: `${day}\n\n${set}` }]);
  });

  test("not what they took back, and what the records say only once", async () => {
    const set = "The framer reminder is now set for 5:30 this afternoon.";
    const looking = "I found the chat, but I’m still checking when the water is off.";
    const { items, read } = await afterCall({
      replies: [`${set} ${looking}`],
      turns: [["user", "Leave the water question, the note is on the front door"]],
      saved: FRAMER,
      gone: [set, looking],
    });
    expect(items).toMatchObject([{ summary: "You have: Ring the framer at 17:30" }]);
    expect(read).toMatchObject([
      {
        records: ["Kept: Ring the framer at 17:30"],
        call: [{ role: "user", text: "Leave the water question, the note is on the front door" }],
      },
    ]);
  });

  /** The answer goes because the record says the same, so nothing but the record can tell them. */
  test("a record whose only confirmation is left out", async () => {
    const set = "The framer reminder is now set for 5:30 this afternoon.";
    const after = (gone: string[]) =>
      afterCall({
        replies: [set],
        turns: [["user", "Bye"]],
        saved: FRAMER,
        gone,
        heard: (part, said) => part.startsWith("Kept:") && said.includes(set),
      });
    expect((await after([set])).items).toMatchObject([
      { summary: "You have: Ring the framer at 17:30", state: "unread", priority: "high" },
    ]);
    expect((await after([])).items).toMatchObject([{ summary: set }]);
  });

  describe("where she had said something wrong and the call ended before she took it back", () => {
    const DRAFT = "The draft for Nora is saved.";
    const WRONG = "I couldn’t save the draft.";

    test("first how it really is, on top and with an alert, also if they have perhaps heard it", async () => {
      const after = (wrong: string[]) =>
        afterCall({
          replies: [NORA, DRAFT],
          turns: [
            ["assistant", WRONG],
            ["user", "Bye"],
            ["assistant", `${NORA} ${DRAFT}`],
          ],
          leave: "Bye",
          heard: (part, said) => said.includes(part),
          wrong,
        });
      expect((await after([])).items).toMatchObject([
        { summary: `${NORA}\n\n${DRAFT}`, priority: "normal" },
      ]);
      expect((await after([DRAFT])).items).toMatchObject([
        { summary: `Put right: ${DRAFT}\n\n${NORA}`, priority: "critical" },
      ]);
    });

    describe("and who judges that is given all of the call as it went", () => {
      const LOOKED = "Nora has no draft yet.";
      type Said = Exclude<
        Parameters<EntryJudges["toldWrong"]>[0]["call"][number],
        { cameIn: unknown }
      >;
      const looking: Said = { role: "assistant", text: "I’m still saving it." };
      const wrong: Said = { role: "assistant", text: WRONG };
      const bye: Said = { role: "user", text: "Bye", isGoodbye: true };
      const late: Said = {
        role: "assistant",
        text: "Bye! It’s saved after all.",
        isAfterGoodbye: true,
      };
      const judged = async (more: Partial<Parameters<typeof afterCall>[0]>) => {
        const { judged: read } = await afterCall({
          replies: [DRAFT],
          turns: [looking, wrong, bye, late].map(({ role, text }) => [role, text]),
          leave: bye.text,
          ...more,
        });
        expect(read).toHaveLength(1);
        const { call, ...rest } = read[0]!;
        return {
          ...rest,
          // `toEqual` takes no notice of what is undefined.
          call: call.map((step): unknown => {
            if ("cameIn" in step) return step;
            const { role, text, isGoodbye, isAfterGoodbye } = step;
            return { role, text, isGoodbye, isAfterGoodbye };
          }),
        };
      };

      test("with the places where each part came in", async () => {
        const after = (givenAfter: number, answeredAfter: number) =>
          judged({ found: [{ text: LOOKED, said: "no", givenAfter }], answeredAfter });
        expect(await after(1, 3)).toEqual({
          request: expect.any(String),
          parts: [DRAFT, LOOKED],
          call: [looking, { cameIn: [1] }, wrong, bye, { cameIn: [0] }, late],
          neverCameIn: [],
          orderUnknown: [],
        });
        expect((await after(4, 4)).call).toEqual([looking, wrong, bye, late, { cameIn: [0, 1] }]);
      });

      test("with what never reached her there", async () => {
        expect(await judged({})).toMatchObject({
          call: [looking, wrong, bye, late],
          neverCameIn: [0],
          orderUnknown: [],
        });
      });

      test("and that nobody knows the order any more after a restart", async () => {
        expect(await judged({ answeredAfter: 3, isRestarted: true })).toMatchObject({
          call: [looking, wrong, bye, late],
          neverCameIn: [],
          orderUnknown: [0],
        });
      });

      test("by the clock of the connection on which it came in", async () => {
        const legs = ["rtc_voice_1", "rtc_voice_2"];
        const turns = [looking, wrong, bye, late].map(
          ({ role, text }, index): [Said["role"], string, string] => [
            role,
            text,
            legs[Number(index > 0)]!,
          ],
        );
        // The other one is past that time already.
        expect((await judged({ legs, turns, answeredAfter: 4 })).call).toEqual([
          looking,
          { cameIn: [0] },
          wrong,
          bye,
          late,
        ]);
      });

      test("also with what she said before they approved of something", async () => {
        expect((await judged({ knownAfter: 3, answeredAfter: 3 })).call).toEqual([
          looking,
          wrong,
          bye,
          { cameIn: [0] },
          late,
        ]);
      });
    });

    test("but nothing by an attempt that a later one put right", async () => {
      const FAILED = "No draft was saved.";
      const after = async (gone: string[]) => {
        const { items } = await afterCall({
          replies: [NORA],
          turns: [
            ["assistant", DRAFT],
            ["user", "Bye"],
          ],
          found: [{ text: FAILED, said: "no", cameAfter: 1, isUndone: true, wentOn: true }],
          gone,
          wrong: [FAILED],
        });
        return items.filter(({ summary }) => summary.includes(`Put right: ${FAILED}`)).length;
      };
      expect([await after([]), await after([FAILED])]).toEqual([1, 0]);
    });

    test("and she takes it back first if she writes to them herself", async () => {
      const told: EndedWork[] = [];
      const { items } = await afterCall({
        replies: ["I’ll see to the draft."],
        turns: [
          ["assistant", WRONG],
          ["user", "Bye"],
        ],
        found: [{ text: DRAFT, said: "no", cameAfter: 1 }],
        wrong: [DRAFT],
        tell(work) {
          told.push(work);
          expect(work.heardBefore).toContain(`take it back first: ["${DRAFT}"]`);
          expect(work.alertsAnyway!()).toBe(true);
          // Even where she leaves it to the inbox.
          work.settle("inbox");
        },
      });
      expect(told).toHaveLength(1);
      expect(items).toMatchObject([
        { summary: expect.stringContaining(`Put right: ${DRAFT}`), priority: "critical" },
      ]);
    });
  });

  test.each([
    ["not said", false],
    ["said wrong", true],
  ])(
    "an answer that was %s there is nothing for her to write once they have read it",
    async (_how, isWrong) => {
      const BOOKED = "The table is booked for nine.";
      const LUNA = "Luna has a terrace.";
      const told: unknown[] = [];
      const { items } = await afterCall({
        replies: [BOOKED],
        turns: [
          ["assistant", "There is no table."],
          ["user", "Bye"],
        ],
        // The call took this for heard, and nothing else shows that they did.
        found: [{ text: LUNA, said: "yes", cameAfter: 1 }],
        wrong: isWrong ? [BOOKED] : [],
        tell(work, alerts) {
          const now = () => [work.heardBefore?.includes("take it back"), work.alertsAnyway!()];
          told.push(now());
          alerts.seen("voice-1", 10_000);
          told.push(now(), work.isUntold());
          work.settle("inbox");
        },
      });
      expect(told).toEqual([[isWrong || undefined, true], [false, false], true]);
      expect(items).toMatchObject([{ summary: LUNA, priority: "normal" }]);
    },
  );

  test("an attempt that did not work only as older than what came of the next one", async () => {
    const failed = "No draft was saved.";
    const saved = "The draft is saved.";
    const lines = async (wentOn: boolean) => {
      const { items, read } = await afterCall({
        replies: [saved],
        turns: [["user", "Bye"]],
        found: [{ text: failed, said: "no", isUndone: true, wentOn }],
        gone: [failed],
      });
      expect(items.find(({ state }) => state === "unread")).toMatchObject({ summary: saved });
      return read[0]!.lines;
    };
    expect(await lines(true)).toEqual([failed, saved]);
    expect(await lines(false)).toEqual([saved, failed]);
  });

  // The job had received it, but its end told them nothing.
  test.each([true, false])(
    "what a worker found if the job then ended without a word, paid for: %p",
    async (isOwed) => {
      const text = "The deposit was paid.";
      const after = async (said: SaidOnCall) => {
        const { items } = await afterCall({
          replies: [NOTHING_TO_ADD],
          turns: said === "yes" ? [["assistant", text]] : [],
          found: [{ text, said, isOwed, wasAtHand: true }],
          heard: (part, words) => words.includes(part),
        });
        return items;
      };
      expect(await after("no")).toMatchObject([{ summary: text, state: "unread" }]);
      expect(await after("yes")).toEqual([]);
    },
  );

  // The job knew that one of two things had failed, and its answer speaks only of the other.
  test("the one of two things that was not done, also if the answer leaves it out", async () => {
    const failed = "The dinner is not in the calendar: it refused the entry.";
    const saved = "The draft to Nora is saved.";
    const after = async (isUndone: boolean, gone: string[] = []) => {
      const { items, read } = await afterCall({
        replies: [saved],
        turns: [["user", "Bye"]],
        found: [{ text: failed, said: "no", isUndone, wentOn: true, wasAtHand: true }],
        gone,
      });
      return { read, unread: items.filter(({ state }) => state === "unread") };
    };
    const { read, unread } = await after(true);
    expect(read[0]!.lines).toEqual([failed, saved]);
    expect(unread).toMatchObject([{ summary: `Earlier: ${failed}\n\n${saved}` }]);
    // It goes only where a later line deals with it.
    expect((await after(true, [failed])).unread).toMatchObject([{ summary: saved }]);
    // What a lookup did not find is left to the answer, as before.
    expect((await after(false)).unread).toMatchObject([{ summary: saved }]);
  });

  test("everything, and no other model reads it, if they reset the conversation meanwhile", async () => {
    const looking = "I’m still looking for Nora’s message.";
    const { items, asked } = await afterCall({
      replies: [`${looking} ${NORA}`],
      turns: [["user", "Bye"]],
      saved: FRAMER,
      leave: "Bye",
      gone: [looking],
      during: (_, ledger) => reset(ledger, "voice-1"),
    });
    expect(asked).toEqual(["judge"]);
    expect(items).toMatchObject([
      { summary: `You have: Ring the framer at 17:30\n\n${looking} ${NORA}` },
    ]);
  });

  test("not where a reminder stood before work that came later moved it", async () => {
    const set = "I’ll remind you at five to ring the framer.";
    const { items, read } = await afterCall({
      replies: [`${set} ${NORA}`],
      turns: [["user", "Half past five, sorry"]],
      reminders: [{ id: "framer", text: "The framer is due at 17:30" }],
      gone: [set],
    });
    expect(items).toMatchObject([{ summary: NORA }]);
    expect(read).toMatchObject([{ records: ["The framer is due at 17:30"] }]);
  });

  test("not a courtesy by itself, and one that stands beside something else", async () => {
    const lead = "Of course, Bex.";
    const set = "The framer is at five.";
    const after = (replies: string[], gone: string[]) =>
      afterCall({ replies, turns: [["user", "Thanks"]], polite: [lead], gone });
    expect((await after([`${lead} ${set}`], [set])).items).toEqual([]);
    expect((await after([`${lead} ${set}`], [])).items).toMatchObject([
      { summary: `${lead} ${set}` },
    ]);
  });

  describe("what a worker brought and they no longer want", () => {
    const notice = "The water is off from nine to one.";
    const loading = "The chat is still loading.";
    const after = (gone: string[]) =>
      afterCall({
        replies: ["On it."],
        turns: [["user", "Leave the water question"]],
        heard: (part) => part === "On it.",
        gone,
        found: [{ text: `${loading} ${notice}`, said: "no" }],
      });

    // The chat has none of it, so the inbox is where they can still look it up.
    test("is there as read, and alerts nobody", async () => {
      const { items } = await after([loading, notice]);
      expect(items).toMatchObject([
        { summary: `${loading} ${notice}`, state: "read", priority: "normal" },
      ]);
    });

    test("is left whole if they still want some of it", async () => {
      const { items } = await after([loading]);
      expect(items).toMatchObject([{ summary: `${loading} ${notice}`, state: "unread" }]);
    });
  });

  test.each([
    ["that nothing more comes of what she was still at", false, " (Nothing more comes.)"],
    ["only what she was still at while a worker goes on with it", true, ""],
  ])("%s", async (_, isRunning, note) => {
    const day = "Hoy te queda la comida con Lucía a las dos.";
    const looking = "Estoy revisando qué respuestas esperas.";
    const { items } = await afterCall({
      replies: [day, looking],
      turns: [["user", "Vale"]],
      unfinished: [looking],
      isRunning,
    });
    expect(items).toMatchObject([{ summary: `${day}\n\n${looking}${note}` }]);
  });

  describe("a result that she told", () => {
    const told: ["assistant", string] = ["assistant", "Nora says Friday at six, with your ladder."];
    const leave: ["user", string] = ["user", "There’s the bell. I’ve got to go. Bye"];

    test("only after their goodbye stays there, and alerts nobody", async () => {
      const { items } = await afterCall({
        replies: [NORA],
        turns: [leave, told],
        leave: leave[1],
        heard: isNoraHeard,
      });
      expect(items).toMatchObject([{ summary: NORA, state: "unread", priority: "normal" }]);
    });

    // The chat shows her replies, and nothing of what a worker brings after them.
    test.each([
      ["only after their goodbye stays there as well", [leave, told], [NORA]],
      ["before it does not", [told, leave], []],
    ] as const)("and that a worker brought %s", async (_, turns, summaries) => {
      const { items } = await afterCall({
        replies: ["On it."],
        turns: turns.map(([role, text]) => [role, text]),
        leave: leave[1],
        heard: (part, said) => part === "On it." || isNoraHeard(part, said),
        found: [{ text: NORA, said: "yes" }],
      });
      expect(items.map(({ summary }) => summary)).toEqual([...summaries]);
      for (const item of items) expect(item).toMatchObject({ priority: "normal" });
    });

    test.each([
      ["she was cut off in it", ["assistant", "Nora says Fri—"], leave[1]],
      ["nobody can say whether they had gone", ["assistant", "Nora says Fri—"], "unknown"],
    ] as const)(
      "and that a worker brought stays there, and alerts nobody, if %s",
      async (_, [role, text], farewell) => {
        const { items } = await afterCall({
          replies: ["On it."],
          turns: [leave, [role, text]],
          leave: farewell,
          heard: (part) => part === "On it.",
          found: [{ text: NORA, said: "yes" }],
        });
        expect(items).toMatchObject([{ state: "unread", priority: "normal" }]);
        expect(items[0]!.summary).toStartWith(NORA);
      },
    );

    const confirmed: ["assistant", string] = ["assistant", "The framer is set for half past five."];
    test.each([
      ["only after their goodbye stays there, and alerts nobody", [leave, confirmed], 1],
      ["before it is not there", [confirmed, leave], 0],
    ] as const)("of a reminder %s, whatever the call found", async (_, turns, times) => {
      for (const isSavedHeard of [true, false]) {
        const { items } = await afterCall({
          replies: ["On it."],
          turns: turns.map(([role, text]) => [role, text]),
          leave: leave[1],
          saved: FRAMER,
          isSavedHeard,
          heard: (part, said) => part === "On it." || said.includes("The framer is set"),
        });
        expect(items).toHaveLength(times);
        for (const item of items)
          expect(item).toMatchObject({
            summary: "You have: Ring the framer at 17:30",
            state: "unread",
            priority: "normal",
          });
      }
    });

    test.each([
      ["before it is not there", [told, leave], leave[1]],
      ["on a call without one is not there", [["user", "Go on"], told], undefined],
    ] as const)("%s", async (_, turns, said) => {
      const { items } = await afterCall({
        replies: [NORA],
        turns: turns.map(([role, text]) => [role, text]),
        ...(said && { leave: said }),
        heard: isNoraHeard,
      });
      expect(items).toEqual([]);
    });
  });
});

const fails = (which: string) => (what: string) => {
  if (what === which) throw new Error("No whole answer (max_output_tokens)");
};
const resetsAt = (which: string) => {
  let isDone = false;
  return (what: string, ledger: Ledger) => {
    if (what !== which || isDone) return;
    isDone = true;
    reset(ledger, "voice-1");
  };
};
/**
 * She says all of it in every case, so the judge finds it told whenever it is asked. Only a whole
 * reading of what she said before their goodbye may let it go.
 */
describe("news from any source", () => {
  const TOLD = "Here it comes: Friday at six, with the ladder.";
  const ANNOUNCED = "Right, the ladder. One sec.";
  const BYE = "I’ve got to go. Bye";
  const NEWS = "Friday at six, with the long ladder.";
  const VOICE = voiceNoteTag("voice-1");
  const RULE_NEWS = { kind: "rule", did: "saved", id: "ladder", text: NEWS } as const;
  const REMINDER_NEWS = {
    kind: "reminder",
    did: "saved",
    reminder: { title: NEWS },
  } as unknown as SavedThing;
  type Call = Parameters<typeof afterCall>[0];
  const sources: [string, Partial<Call>][] = [
    ["an answer", { replies: ["On it.", NEWS] }],
    [
      "an answer, told on the call where they answered",
      { replies: ["On it.", NEWS], isAnsweredElsewhere: true },
    ],
    ["what was left for the voice", { replies: [`On it.<${VOICE}>${NEWS}</${VOICE}>`] }],
    ["what a worker found", { found: [{ text: NEWS, said: "no" }] }],
    ["what a worker found, perhaps told", { found: [{ text: NEWS, said: "partly" }] }],
    ["what a worker found, told by the call", { found: [{ text: NEWS, said: "yes" }] }],
    ["a rule", { saved: RULE_NEWS }],
    ["a rule, told by the call", { saved: RULE_NEWS, isSavedHeard: true }],
    ["a reminder", { saved: REMINDER_NEWS }],
    ["a reminder, told by the call", { saved: REMINDER_NEWS, isSavedHeard: true }],
    ["a watched thread", { watched: NEWS }],
  ];

  const toldLate: Call["turns"] = [
    ["user", BYE],
    ["assistant", TOLD],
  ];
  const toldInTime = toldLate.toReversed();
  /** Another call without a goodbye, on which she says nothing of it. */
  const another: Call["turns"] = [
    ["user", "What day is it?", "rtc_later"],
    ["assistant", "It is Tuesday.", "rtc_later"],
  ];
  /** Which call has a goodbye, what is said of it, and what happens to the models. */
  const endings: [string, () => Partial<Call>][] = [
    ["she told it only after their goodbye", () => ({ turns: toldLate, leave: BYE })],
    // The call can take this for told, and it can end right there.
    ["she only announced it", () => ({ turns: [["assistant", ANNOUNCED]] })],
    [
      "she only announced it, and they said goodbye",
      () => ({
        turns: [
          ["assistant", ANNOUNCED],
          ["user", BYE],
        ],
        leave: BYE,
      }),
    ],
    [
      "she told it after the goodbye of one call and there was another one since",
      () => ({ turns: [...toldLate, ...another], leave: BYE }),
    ],
    [
      "she told it after their goodbye on a new connection of the same call",
      () => ({
        turns: [
          ["user", BYE],
          ["assistant", TOLD, "rtc_again"],
        ],
        legs: ["rtc_voice_1", "rtc_again"],
        leave: BYE,
      }),
    ],
    [
      "their goodbye is written down only after what she said to it",
      () => ({ turns: toldLate, isLeaveFiledLate: true, leave: BYE }),
    ],
    ["they spoke over her as she told it", () => ({ turns: toldInTime, leave: BYE, over: TOLD })],
    ["nobody can say when they left", () => ({ turns: toldLate, leave: "unknown" })],
    ["the goodbye cannot be read", () => ({ turns: toldInTime, during: fails("farewell") })],
    ["the judge breaks off", () => ({ turns: toldLate, leave: BYE, during: fails("judge") })],
    ["the judge has no answer", () => ({ turns: toldLate, leave: BYE, heard: () => false })],
    [
      "she was cut off in it",
      () => ({
        turns: [
          ["user", BYE],
          ["assistant", "Here it comes: Fri—"],
        ],
        leave: BYE,
      }),
    ],
    [
      "a Reset comes while the judge reads",
      () => ({ turns: toldLate, leave: BYE, during: resetsAt("judge") }),
    ],
    [
      "a Reset comes while the goodbye is read",
      () => ({ turns: toldInTime, during: resetsAt("farewell") }),
    ],
    [
      "a Reset comes while the sentences are read",
      () => ({ turns: toldLate, leave: BYE, gone: [NEWS], during: resetsAt("lines") }),
    ],
    [
      "the sentences cannot be read",
      () => ({ turns: toldLate, leave: BYE, gone: [NEWS], during: fails("lines") }),
    ],
  ];
  /** Of a job, more can still be read once this was found told. Of what another call told nothing is. */
  const ofJobs: typeof endings = [
    ...endings,
    [
      "a Reset comes once it was found told",
      () => ({
        turns: toldInTime,
        leave: BYE,
        // Something else is still open, so the sentences are read.
        heard: (part, said) => part !== "On it." && said.includes(TOLD),
        during: resetsAt("lines"),
      }),
    ],
  ];
  const left = async (source: Partial<Call>, ending: Partial<Call>) => {
    const { items } = await afterCall({
      replies: ["On it."],
      turns: [],
      heard: (part, said) => part === "On it." || said.includes(TOLD),
      onError() {},
      ...source,
      ...ending,
    });
    return items.filter(({ state, summary }) => state === "unread" && summary.includes(NEWS));
  };

  test.each([
    ["what a worker found", { found: [{ text: NEWS, said: "no" }] }],
    ["what a worker found, told by the call", { found: [{ text: NEWS, said: "yes" }] }],
    ["a watched thread", { watched: NEWS }],
  ] as [string, Partial<Call>][])("%s alerts them if it asks something", async (_, source) => {
    const ending = { turns: toldLate, leave: BYE, asks: NEWS };
    expect(await left(source, ending)).toMatchObject([
      { priority: "high", job: { status: "needs_decision" } },
    ]);
  });

  test("a watched thread that ends after their goodbye stays, though she told it", async () => {
    const source = { watched: NEWS, isWatchedLate: true };
    expect(await left(source, { turns: toldLate, leave: BYE })).toHaveLength(1);
  });

  test("a text of two whole items with a line between them leaves no item empty", async () => {
    const whole = "x".repeat(JOB_TEXT_MAX);
    const text = `${whole}\n${whole}`;
    const { items } = await afterCall({
      replies: ["On it."],
      turns: [],
      heard: (part) => part === "On it.",
      found: [{ text, said: "no" }],
      watched: text,
    });
    // Two pages of the worker, and those of the thread, which starts with how it ended.
    const pages = items.map(({ title }) => title.slice(0, 5)).toSorted();
    expect(pages).toEqual(["(1/2)", "(1/3)", "(2/2)", "(2/3)", "(3/3)"]);
  });

  // What she said of one worker's result can be word for word what the next one brings.
  describe.each([
    ["without an approval", undefined],
    ["with an approval that was settled first", 0],
    ["with an approval that was settled last", 3],
  ])("of a worker, %s,", (_, knownAfter) => {
    const turns: Call["turns"] = [
      ["user", "Any luck?"],
      ["assistant", TOLD],
    ];
    // That they perhaps heard it is never enough for what came of an approval.
    const found =
      knownAfter === undefined ? (["no", "partly", "yes"] as const) : (["no", "yes"] as const);
    test.each(found)(
      "is told only by words from after it came in (the call found: %s)",
      async (said) => {
        const after = (...times: number[]) =>
          left(
            { found: times.map((cameAfter) => ({ text: NEWS, said, cameAfter })) },
            { turns, knownAfter },
          );
        expect(await after(0)).toEqual([]);
        expect(await after(1)).toEqual([]);
        expect(await after(2)).toMatchObject([{ summary: NEWS }]);
        // One of the two was told, so it is there once.
        expect(await after(0, 2)).toMatchObject([{ summary: NEWS }]);
      },
    );

    test.each(found)(
      "is not told by words that they spoke over (the call found: %s)",
      async (said) => {
        const source = { found: [{ text: NEWS, said }] };
        expect(await left(source, { turns, knownAfter, over: TOLD })).toMatchObject([
          // What came of an approval alerts them if they have only perhaps heard it.
          { summary: NEWS, priority: knownAfter === undefined ? "normal" : "high" },
        ]);
      },
    );
  });

  for (const [what, source] of sources) {
    test.each(source.watched || source.isAnsweredElsewhere ? endings : ofJobs)(
      `${what} stays if %s`,
      async (_, ending) => {
        expect(await left(source, ending())).toHaveLength(1);
      },
    );

    test.each([
      ["before their goodbye", toldInTime],
      ["on a call after one with a goodbye", [...toldLate, ["assistant", TOLD, "rtc_later"]]],
    ] as [string, Call["turns"]][])(`${what} is let go if she told it %s`, async (_, turns) => {
      expect(await left(source, { turns, leave: BYE })).toEqual([]);
    });
  }
});
