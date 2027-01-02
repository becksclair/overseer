/** What a restart does with a task whose additions, withdrawal or Cancel were not settled yet. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { holdCredentialRead } from "@overseer/brain-operator/testing/credential-reads";
import { ASKED_IN_APP, type OperatorToolBinding } from "@overseer/operator-contract";
import { until } from "@overseer/test-support";
import { connect, daemonParts, reset, useBrainDaemon } from "./brain-driver-daemon.ts";
import { developmentCollective, task } from "./brain-driver-fixture.ts";
import { readStatement } from "./hindsight-collective.ts";
import { configureHindsight, startLedgerCapture } from "./hindsight-daemon.ts";
import { HindsightReceipts } from "./hindsight-receipts.ts";
import {
  ADDITION,
  cancel,
  endings,
  FIRST,
  isWithdrawn,
  runningTask,
  SESSION,
  states,
  taskIdOf,
} from "./interrupted-task-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { excludeTask, reset as resetSource } from "./main-conversation-fixture.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { controlPrompts } from "./prompts/index.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { AFTER_HIDDEN_QUESTION } from "./source-facts.ts";
import { recordedSources } from "./source-labels.ts";
import { everyCommit } from "./test-support.ts";

const { additionUnconfirmed, firstPartWithdrawn, sourceWithdrawnUntouched } = controlPrompts("en");
const SECOND = "And feed the cat";
const NEXT = "What is the capital of Peru";
type Running = Awaited<ReturnType<typeof runningTask>>;
type Commit = Parameters<Ledger["brainTranscripts"]["transcripts"]["commit"]>[1];

useBrainDaemon();

/** Holds back what waits for it, and says when something does. */
function gate() {
  const reached = Promise.withResolvers<void>();
  const open = Promise.withResolvers<void>();
  return {
    reached: reached.promise,
    open: open.resolve,
    fail: open.reject,
    wait() {
      reached.resolve();
      return open.promise;
    },
  };
}

/** Runs `then` once the Brain has saved the first record that `matches`. */
function afterRecord(
  { brainTranscripts: { transcripts } }: Ledger,
  matches: (record: Commit) => boolean,
  then: () => void,
) {
  const commit = transcripts.commit.bind(transcripts);
  let isDone = false;
  transcripts.commit = (thread, record) => {
    const saved = commit(thread, record);
    if (!isDone && matches(record)) {
      isDone = true;
      then();
    }
    return saved;
  };
}
/** Another process holds the database while the Brain saves the first record that `matches`. */
function busyFor(ledger: Ledger, directory: string, matches: (record: Commit) => boolean) {
  ledger.database.run("PRAGMA busy_timeout = 1");
  const { transcripts } = ledger.brainTranscripts;
  const commit = transcripts.commit.bind(transcripts);
  let isDone = false;
  transcripts.commit = (thread, record) => {
    if (isDone || !matches(record)) return commit(thread, record);
    isDone = true;
    const other = new Database(`${directory}/ledger.sqlite`);
    other.run("BEGIN IMMEDIATE");
    try {
      return commit(thread, record);
    } finally {
      other.close();
    }
  };
}
const isAdmissionOf = (text: string) => (record: Commit) =>
  record.kind === "admission" && record.payload.includes(text);

/** Starts another daemon on the ledger that an ended one left. */
async function restarted(
  { openLedger, start, fixture }: Pick<Running, "openLedger" | "start" | "fixture">,
  path: string,
  options?: Partial<OperatorRuntimeOptions>,
  prepare?: Parameters<Running["start"]>[4],
) {
  const sent = fixture.requests.length;
  const ledger = openLedger("brain", path);
  const { runtime } = await start(ledger, undefined, true, undefined, prepare, options);
  const owner = await connect(runtime.port!, SESSION);
  return {
    ledger,
    owner,
    additions: () => ledger.delegationSteers().map(({ state }) => state),
    /** The result, reason or failure that the first task ended with. */
    async ending() {
      await until(() => endings(ledger).length > 0);
      const { type, payload } = endings(ledger)[0]! as {
        type: string;
        payload: { summary?: string; reason?: string; message?: string };
      };
      return { type, text: payload.summary ?? payload.reason ?? payload.message };
    },
    /** What the model was asked since the restart. */
    asked: () => fixture.requests.slice(sent).map(({ lastUserText }) => lastUserText),
    /** Something new is asked, and gets its own answer. */
    async goesOn(id = "next") {
      const { length } = endings(ledger);
      owner.send(task(SESSION, owner.epoch, id, NEXT));
      await until(() => endings(ledger).length === length + 1);
      expect(endings(ledger).at(-1)).toMatchObject({
        type: "TaskCompleted",
        payload: { summary: `Echo: ${NEXT}` },
      });
      expect(owner.errors).toEqual([]);
    },
    async close() {
      owner.close();
      await runtime.close();
      ledger.close();
    },
  };
}

/** A daemon that ended while its additions were on their way to the Brain. */
async function endedWhileAdding(additions = [ADDITION], prepare?: (running: Running) => unknown) {
  const sending = gate();
  let sends = 0;
  const running = await runningTask({
    sendAddition() {
      sends += 1;
      return sending.wait();
    },
  });
  const adding = additions.map((text) => running.add(text));
  await until(() => sends === additions.length);
  await prepare?.(running);
  const path = running.crash();
  sending.open();
  await Promise.all(adding);
  await running.close();
  return { running, path };
}

const withdraw = async ({ ledger }: Running) => {
  resetSource(ledger, "source");
  await until(() => isWithdrawn(ledger));
};

describe("a daemon that ends before the Brain has taken up", () => {
  test.each([
    ["an addition", [ADDITION], false],
    ["an addition to a withdrawn part", [ADDITION], true],
    ["two additions", [ADDITION, SECOND], false],
  ])("%s ends the task, says so once and goes on", async (_name, texts, isStopped) => {
    const { running, path } = await endedWhileAdding(texts, (one) => isStopped && withdraw(one));
    const next = await restarted(running, path);
    try {
      const { type, text } = await next.ending();
      expect(text!.split(additionUnconfirmed)).toHaveLength(2);
      // The part had only been thought about.
      if (isStopped) expect(text).toBe(`${sourceWithdrawnUntouched}\n\n${additionUnconfirmed}`);
      expect(type).toBe(isStopped ? "TaskCancelled" : "TaskCompleted");
      await next.goesOn();
      for (const lost of [FIRST, ...texts]) expect(next.asked()).not.toContain(lost);
      expect(next.additions()).toEqual(texts.map(() => "failed"));
    } finally {
      await next.close();
    }
  });

  test("an addition, and left a Cancel open, ends the task at the next start", async () => {
    const { running, path } = await endedWhileAdding();
    const stuck = running.openLedger("brain", path);
    // What earlier versions left behind: they asked for a receipt that nobody can ever give.
    expect(stuck.recoverTaskDispatches()[0]?.state).toBe("indeterminate");
    stuck.recoverDelegationSteers();
    const { connection_epoch: epoch } = stuck.database
      .query<{ connection_epoch: number }, [string]>(
        "SELECT connection_epoch FROM sessions WHERE session_id = ?",
      )
      .get(SESSION)!;
    stuck.commitCommand(cancel(epoch, taskIdOf(stuck)));
    stuck.claimOperatorAction("cancel");
    stuck.transitionOperatorAction("cancel", "dispatching", "indeterminate");
    stuck.close();

    const next = await restarted(running, path);
    try {
      expect((await next.ending()).type).toBe("TaskCancelled");
      expect(next.asked()).toEqual([]);
      // The addition no longer counts as outstanding either.
      const { threadGeneration } = next.ledger.operatorGeneration(SESSION)!;
      next.owner.send(reset(SESSION, next.owner.epoch, "reset", threadGeneration));
      await until(
        () => next.ledger.operatorGeneration(SESSION)!.threadGeneration > threadGeneration,
      );
    } finally {
      await next.close();
    }
  });
});

/** A claimed task that the Brain never admitted, on a thread that has worked before. */
async function unsent() {
  const parts = await daemonParts();
  const ledger = parts.openLedger("brain");
  const { runtime } = await parts.start(ledger);
  const owner = await connect(runtime.port!, SESSION, { type: "start", owner: "desktop" });
  owner.send(task(SESSION, owner.epoch, "previous", "A previous question"));
  await until(() => states(ledger)[0] === "completed");
  owner.close();
  await runtime.close();
  ledger.commitCommand(task(SESSION, owner.epoch, "unsent", "This is cancelled"));
  expect(ledger.claimTaskDispatch("unsent")?.state).toBe("dispatching");
  ledger.commitCommand(cancel(owner.epoch, "task-unsent"));
  return { ...parts, ledger };
}

describe("a Cancel left open by a restart", () => {
  test("is carried out although the daemon ends again before its interrupt", async () => {
    const parts = await unsent();
    const { ledger, directory, start } = parts;
    const path = `${directory}/again.sqlite`;
    const record = ledger.recordInterrupt.bind(ledger);
    ledger.recordInterrupt = (...args) => {
      record(...args);
      ledger.database.run("VACUUM INTO ?", [path]);
    };
    const { runtime } = await start(ledger);
    await until(() => states(ledger)[1] === "cancelled");
    await runtime.close();
    ledger.close();

    const next = await restarted(parts, path);
    try {
      await until(() => states(next.ledger)[1] === "cancelled");
      await next.goesOn();
    } finally {
      await next.close();
    }
  });

  test("is carried out although the Brain cannot record its interrupt", async () => {
    const { ledger, start } = await unsent();
    const { transcripts } = ledger.brainTranscripts;
    const commit = transcripts.commit.bind(transcripts);
    let isRefused = false;
    transcripts.commit = (thread, record) => {
      if (record.kind !== "abort" || isRefused) return commit(thread, record);
      isRefused = true;
      throw new Error("The disk is busy");
    };
    const { runtime } = await start(ledger);
    try {
      await until(() => states(ledger)[1] === "cancelled");
      expect(isRefused).toBe(true);
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("does not call an addition lost that the Brain had answered", async () => {
    const answer = gate();
    const running = await runningTask({ answered: answer.wait });
    const { ledger, fixture, owner } = running;
    const adding = running.add();
    await answer.reached;
    fixture.resume();
    await until(() => fixture.requests.some(({ lastUserText }) => lastUserText === ADDITION));
    owner.send(cancel(owner.epoch, taskIdOf(ledger)));
    await until(() => ledger.taskCancelRequested(SESSION, taskIdOf(ledger)));
    const path = running.crash();
    answer.open();
    await adding;
    await running.close();

    const next = await restarted(running, path);
    try {
      expect((await next.ending()).type).toBe("TaskCancelled");
      expect(next.additions()).toEqual(["completed"]);
    } finally {
      await next.close();
    }
  });
});

test.each([false, true])(
  "a part that was withdrawn is not started again when the daemon ends as its addition is taken up (and again once the Brain has closed the addition: %p)",
  async (isAgain) => {
    const sending = gate();
    const running = await runningTask({ sendAddition: sending.wait });
    const copy = (ledger: Ledger) => {
      const at = `${running.directory}/${crypto.randomUUID()}.sqlite`;
      ledger.database.run("VACUUM INTO ?", [at]);
      return at;
    };
    let path: string;
    afterRecord(running.ledger, isAdmissionOf(ADDITION), () => (path = copy(running.ledger)));
    const adding = running.add();
    await sending.reached;
    await withdraw(running);
    sending.open();
    await adding;
    await running.close();

    if (isAgain) {
      const ledger = running.openLedger("brain", path!);
      let closed: unknown;
      const closing = ({ kind, payload }: Commit) => {
        if (kind === "interrupted") closed = JSON.parse(payload).event;
        return closed !== undefined;
      };
      afterRecord(ledger, closing, () => (path = copy(ledger)));
      const { runtime } = await running.start(ledger);
      await until(() => endings(ledger).length > 0);
      await runtime.close();
      ledger.close();
      // Earlier versions left just this, which does not say that a part was withdrawn before.
      expect(closed).toEqual({
        kind: "failed",
        eventId: expect.any(String),
        threadId: expect.any(String),
        message: "The brain run was interrupted before it answered",
      });
    }

    const next = await restarted(running, path!);
    try {
      const { type, text } = await next.ending();
      expect(type).toBe("TaskFailed");
      expect(text).toContain(firstPartWithdrawn);
      expect(next.asked()).toEqual([]);
    } finally {
      await next.close();
    }
  },
);

/** The Brain has saved that the run is complete. */
const isEnd = ({ kind, payload }: Commit) =>
  kind === "event" && JSON.parse(payload).event?.kind === "completed";

test.each([false, true])(
  "a restart just before the end keeps every reply (a second addition was on its way: %p)",
  async (isMore) => {
    const sending = gate();
    const bank = developmentCollective();
    const errors: unknown[] = [];
    const openMemory = ({ database }: Ledger) =>
      configureHindsight(
        database,
        bank.environment,
        (error) => void errors.push(error),
        "development",
        bank.transport.bind(bank),
      )!;
    const running = await runningTask({
      sendAddition: (text) => (text === SECOND ? sending.wait() : undefined),
      beforeFirst: (ledger) => openMemory(ledger).close(),
    });
    await running.add();
    const more = isMore ? running.add(SECOND) : undefined;
    if (isMore) await sending.reached;
    const crashed = Promise.withResolvers<string>();
    afterRecord(running.ledger, isEnd, () => crashed.resolve(running.crash()));
    running.fixture.resume();
    const path = await crashed.promise;
    sending.open();
    await more;
    await running.close();

    // Memory runs in both daemons that follow, and the second one starts like the first.
    const copies = [path, `${running.directory}/second.sqlite`];
    for (const [index, copy] of copies.entries()) {
      const next = await restarted(running, copy);
      const { ledger } = next;
      const memory = openMemory(ledger);
      const stop = startLedgerCapture(ledger, memory, () => void errors.push("not started"));
      try {
        const { text } = await next.ending();
        expect(text).toBe(
          ["Looked at it.", `Echo: ${ADDITION}`, ...(isMore ? [additionUnconfirmed] : [])].join(
            "\n\n",
          ),
        );
        // The replies come back with what they drew on, and the daemon's own notice has no label.
        const sources = recordedSources(ledger.database, SESSION, taskIdOf(ledger));
        expect(sources).toMatchObject([{ kind: "calendar" }, { kind: "session" }]);

        const last = ledger.brainTranscripts.transcripts.load(`${SESSION}/1`).length;
        const receipts = new HindsightReceipts(ledger.database);
        const cursor = () => receipts.cursor({ sessionId: SESSION, threadGeneration: 1 });
        await until(() => cursor() >= last || errors.length > 0);
        expect(errors).toEqual([]);
        const saved = bank.records.filter((record) => record.text.startsWith("OVERSEER SOURCES"));
        expect(saved.map((r) => readStatement(r.text, r).text)).toEqual([
          "Looked at it.",
          `Echo: ${ADDITION}`,
        ]);
        for (const record of saved) expect(record.text).toContain('{"kind":"calendar"}');
      } finally {
        await stop();
        await memory.close();
        if (index === 0) ledger.database.run("VACUUM INTO ?", [copies[1]!]);
        await next.close();
      }
    }
  },
);

test.each(["in time", "too late for its run"])(
  "what a task has read is on record once it uses a tool, also for an addition (%s)",
  async (arrival) => {
    const sending = gate();
    // Nothing is said about what was read, so only the tool can tell.
    const running = await runningTask({ says: "", sendAddition: () => sending.wait() });
    const { fixture, ledger, owner } = running;
    /** What the newest task has on record after its next tool. The answer to that waits. */
    const onRecord = async (send: () => unknown) => {
      const { length } = fixture.requests;
      fixture.pause({ after: 1 });
      await send();
      await fixture.paused();
      expect(fixture.requests).toHaveLength(length + 2);
      const newest = ledger.database
        .query<{ task_id: string }, []>(
          "SELECT task_id FROM task_dispatches ORDER BY rowid DESC LIMIT 1",
        )
        .get()!;
      return recordedSources(ledger.database, SESSION, newest.task_id);
    };
    const read = [{ kind: "calendar" }, { kind: "session" }];
    const isRunOver = () =>
      ledger.brainTranscripts.transcripts
        .load(`${SESSION}/1`)
        .some(({ payload }) => payload.includes('"kind":"failed"'));
    try {
      for (const text of [ADDITION, NEXT]) fixture.callToolFor(text, "list_watch_rules");
      const added = running.add();
      const add = async () => {
        sending.open();
        await added;
      };
      await sending.reached;
      if (arrival === "in time") await add();
      fixture.resume();
      if (arrival !== "in time") await until(isRunOver);
      expect(await onRecord(add)).toMatchObject(read);

      fixture.answerTools("Done.");
      fixture.resume();
      await until(() => endings(ledger).length === 1);
      // A new request can pass on what an earlier one read.
      const next = () => owner.send(task(SESSION, owner.epoch, "next", NEXT));
      expect(await onRecord(next)).toMatchObject(read);
    } finally {
      await running.close();
    }
  },
);

test.each([false, true])(
  "a restart in the middle of an answer keeps what the owner said, once (excluded: %p)",
  async (isExcluded) => {
    const bank = developmentCollective();
    const errors: unknown[] = [];
    const openMemory = ({ database }: Ledger) =>
      configureHindsight(
        database,
        bank.environment,
        (error) => void errors.push(error),
        "development",
        bank.transport.bind(bank),
      )!;
    const running = await runningTask({ beforeFirst: (ledger) => openMemory(ledger).close() });
    // The Brain has taken the addition, and the run ends before it reaches the model.
    await running.add();
    const path = running.crash();
    await running.close();

    for (const [index, copy] of [path, `${running.directory}/second.sqlite`].entries()) {
      const next = await restarted(running, copy);
      const { ledger } = next;
      try {
        expect((await next.ending()).type).toBe("TaskCompleted");
        if (isExcluded && index === 0) excludeTask(ledger, SESSION, taskIdOf(ledger));
        const memory = openMemory(ledger);
        const stop = startLedgerCapture(ledger, memory, () => void errors.push("not started"));
        const last = ledger.brainTranscripts.transcripts.load(`${SESSION}/1`).length;
        const receipts = new HindsightReceipts(ledger.database);
        const cursor = () => receipts.cursor({ sessionId: SESSION, threadGeneration: 1 });
        await until(() => cursor() >= last || errors.length > 0);
        await stop();
        expect(errors).toEqual([]);

        const by = (role: string) => bank.records.filter((r) => r.author === role);
        expect(by("bex").map((r) => readStatement(r.text, r).text)).toEqual(
          isExcluded ? [] : [FIRST, ADDITION],
        );
        // The daemon asked for this answer. It is still hers, with what it drew on.
        const answers = by("kate-dev");
        expect(answers).toHaveLength(isExcluded ? 0 : 1);
        for (const answer of answers) expect(answer.text).toContain('{"kind":"calendar"}');
      } finally {
        if (index === 0)
          ledger.database.run("VACUUM INTO ?", [`${running.directory}/second.sqlite`]);
        await next.close();
      }
    }
  },
);

test("the stop of a first part is told when one addition was answered and another was lost", async () => {
  const sending = gate();
  const running = await runningTask({
    sendAddition: (text) => (text === SECOND ? sending.wait() : undefined),
  });
  const { ledger, fixture } = running;
  await running.add();
  const more = running.add(SECOND);
  await sending.reached;
  await withdraw(running);
  fixture.resume();
  await until(() =>
    ledger.replay(SESSION, 0).events.some(({ type }) => type === "AssistantTurnFinal"),
  );
  const path = running.crash();
  sending.open();
  await more;
  await running.close();

  const next = await restarted(running, path);
  try {
    expect((await next.ending()).text).toBe(
      [firstPartWithdrawn, `Echo: ${ADDITION}`, additionUnconfirmed].join("\n\n"),
    );
  } finally {
    await next.close();
  }
});

/** The daemon ends as the addition is saved. */
const crashWhenSaved = (running: Pick<Running, "ledger" | "crash">, before?: () => void) => {
  const crashed = Promise.withResolvers<string>();
  const commit = running.ledger.commitDelegationSteer.bind(running.ledger);
  running.ledger.commitDelegationSteer = (input) => {
    const saved = commit(input);
    before?.();
    crashed.resolve(running.crash());
    return saved;
  };
  return crashed.promise;
};

describe("an addition that was saved, but not sent", () => {
  test("still says that it may answer a question which is not shown", async () => {
    const running = await runningTask();
    const crashed = crashWhenSaved(running);
    await running.add(ADDITION, { afterHiddenQuestion: true });
    const path = await crashed;
    await running.close();
    const { length } = running.fixture.requests;
    const next = await restarted(running, path);
    try {
      await next.ending();
      const sent = running.fixture.requests
        .slice(length)
        .find(({ lastUserText }) => lastUserText === ADDITION);
      expect(sent!.deviceContext).toContain(AFTER_HIDDEN_QUESTION);
    } finally {
      await next.close();
    }
  });

  test("is still answered when the first part was withdrawn", async () => {
    const running = await runningTask();
    const crashed = crashWhenSaved(running, () => resetSource(running.ledger, "source"));
    await running.add();
    const path = await crashed;
    await running.close();
    const next = await restarted(running, path);
    try {
      expect((await next.ending()).text).toBe(`${firstPartWithdrawn}\n\nEcho: ${ADDITION}`);
      await next.goesOn();
    } finally {
      await next.close();
    }
  });

  test("keeps the task until it is answered, although the first answer was complete", async () => {
    const parts = await daemonParts(() => ({ kind: "admin" }));
    const ledger = parts.openLedger("brain");
    const verdict = gate();
    const { runtime } = await parts.start(
      ledger,
      undefined,
      true,
      async () => (await verdict.wait(), "complete"),
      undefined,
      { openAiRealtime: new FakePhoneRealtime() },
    );
    const owner = await connect(runtime.port!, SESSION, { type: "start", owner: "desktop" });
    await openCall(runtime, SESSION, owner.epoch, { sessionChannel: "standard" });
    const say = (name: "delegate_to_operator" | "steer_operator", instruction: string) =>
      runtime.handleOpenAiFunctionCall({
        voiceSessionId: SESSION,
        providerSessionId: `rtc_${SESSION}`,
        providerCallId: name,
        name,
        instruction,
      });
    const path = `${parts.directory}/crashed.sqlite`;
    const crash = () => (ledger.database.run("VACUUM INTO ?", [path]), path);
    await say("delegate_to_operator", FIRST);
    await verdict.reached;
    const crashed = crashWhenSaved({ ledger, crash });
    await say("steer_operator", ADDITION);
    await crashed;
    verdict.open();
    await until(() => endings(ledger).length > 0);
    owner.close();
    await runtime.close();
    ledger.close();

    parts.fixture.pause();
    const next = await restarted(parts, path);
    try {
      await parts.fixture.paused();
      // The operator is not free yet, so the next request waits instead of getting this answer.
      expect(endings(next.ledger)).toEqual([]);
      parts.fixture.resume();
      expect((await next.ending()).text).toBe(`Echo: ${FIRST}\n\nEcho: ${ADDITION}`);
      await next.goesOn();
    } finally {
      await next.close();
    }
  });
});

/** A running task whose addition gets lost on its way to the Brain. */
const lost = () =>
  runningTask({
    sendAddition() {
      throw new Error("lost");
    },
  });

describe("a task whose addition the Brain never answered for", () => {
  test.each(["Cancel", "Reset"] as const)("is freed by %s", async (way) => {
    const running = await lost();
    const { ledger, owner, fixture } = running;
    try {
      await running.add();
      expect(states(ledger)).toEqual(["indeterminate"]);
      const { threadGeneration } = ledger.operatorGeneration(SESSION)!;
      owner.send(
        way === "Cancel"
          ? cancel(owner.epoch, taskIdOf(ledger))
          : reset(SESSION, owner.epoch, "reset", threadGeneration),
      );
      await until(() => states(ledger)[0] === "cancelled" && !ledger.operatorSettling());
      if (way === "Reset")
        await until(() => ledger.operatorGeneration(SESSION)!.threadGeneration > threadGeneration);
      expect(owner.errors).toEqual([]);
      fixture.resume();
      owner.send(task(SESSION, owner.epoch, "next", NEXT));
      await until(() => states(ledger)[1] === "completed");
      expect(fixture.requests.map(({ lastUserText }) => lastUserText)).not.toContain(ADDITION);
    } finally {
      await running.close();
    }
  });

  test.each(["its context is stale", "another request waits"])(
    "goes on if the Reset is refused because %s",
    async (why) => {
      const running = await lost();
      const { ledger, owner } = running;
      try {
        await running.add();
        const { threadGeneration } = ledger.operatorGeneration(SESSION)!;
        const command = reset(SESSION, owner.epoch, "reset", threadGeneration);
        if (why === "another request waits") {
          owner.send(task(SESSION, owner.epoch, "next", NEXT));
          await until(() => states(ledger)[1] === "queued");
        }
        const { payload } = command;
        const expectedContextEpoch =
          payload.expectedContextEpoch + (why === "its context is stale" ? 1 : 0);
        owner.send({ ...command, payload: { ...payload, expectedContextEpoch } });
        await until(() => owner.errors.length > 0);
        expect(states(ledger)[0]).toBe("indeterminate");
        expect(ledger.taskCancelRequested(SESSION, taskIdOf(ledger))).toBe(false);
      } finally {
        await running.close();
      }
    },
  );
});

test("an addition that fails after a voice Cancel is not announced", async () => {
  const sending = gate();
  const running = await runningTask({ sendAddition: sending.wait });
  const { ledger, realtime } = running;
  try {
    const adding = running.add();
    await sending.reached;
    await running.cancelByVoice();
    sending.fail(new Error("lost"));
    await adding;
    await until(() => states(ledger)[0] === "cancelled");
    const told = realtime.outputs.map(({ output }) => (output as { status?: string }).status);
    expect(told).not.toContain("steer_unconfirmed");
  } finally {
    await running.close();
  }
});

test("an addition joins a retry, which has the tools of the request, and gets its answer there", async () => {
  const running = await runningTask({ first: "(no reply)" });
  const { ledger, fixture } = running;
  try {
    await running.add();
    await running.add(SECOND);
    fixture.resume();
    await until(() => endings(ledger).length > 0);
    const [retry, joined] = fixture.requests.slice(1);
    expect(JSON.stringify(retry)).not.toContain(ADDITION);
    expect(JSON.stringify(joined)).toContain(ADDITION);
    expect(joined!.lastUserText).toBe(SECOND);
    const { summary } = endings(ledger)[0]!.payload as { summary: string };
    expect(summary).toEndWith(`Echo: ${SECOND}`);
    expect(ledger.delegationSteers().map(({ state }) => state)).toEqual(["completed", "completed"]);
  } finally {
    await running.close();
  }
});

describe("an addition that the Brain cannot save", () => {
  test("leaves the finished task to end, although its reply was not judged yet", async () => {
    const asked: string[][] = [];
    const running = await runningTask({
      options: {
        judgeNarration: async () => false,
        judgeReply: async (reply) => {
          asked.push([...reply.asked]);
          return "complete";
        },
      },
    });
    const { ledger, directory, fixture } = running;
    const credentials = holdCredentialRead("openai-codex", 1);
    try {
      busyFor(ledger, directory, isAdmissionOf(ADDITION));
      const finished = Promise.withResolvers<void>();
      afterRecord(ledger, isEnd, finished.resolve);
      const adding = running.add();
      await credentials.reached;
      fixture.resume();
      await finished.promise;
      credentials.release();
      await adding;
      await until(() => endings(ledger).length > 0);
      expect(endings(ledger)).toMatchObject([
        { type: "TaskCompleted", payload: { summary: "Looked at it." } },
      ]);
      // What was refused is not held against the reply.
      expect(asked).toEqual([[FIRST]]);
    } finally {
      credentials.restore();
      await running.close();
    }
  });

  test.each([false, true])(
    "after it was accepted is reported with the answer to the next one (after a restart: %p)",
    async (isRestarted) => {
      const running = await runningTask({ first: "(no reply)", losesTools: true });
      const { ledger, directory, fixture, owner } = running;
      let path: string;
      try {
        // Additions wait behind a retry that has no tools, and then start one by one.
        await running.add();
        await running.add(SECOND);
        busyFor(ledger, directory, ({ kind }) => kind === "run");
        afterRecord(
          ledger,
          ({ kind, payload }) => kind === "event" && JSON.parse(payload).commandIds,
          () => (path = running.crash()),
        );
        fixture.resume();
        fixture.pause();
        await fixture.paused();
        // The second addition still runs, so the next request waits for its own answer.
        owner.send(task(SESSION, owner.epoch, "next", NEXT));
        await until(() => states(ledger).length === 2);
        fixture.resume();
        await until(() => endings(ledger).length === 2);
        const [first, second] = endings(ledger).map(({ payload }) => payload);
        expect(first).toEqual({
          summary: expect.stringMatching(`Echo: ${SECOND}\n\n${additionUnconfirmed}$`),
        });
        expect(second).toEqual({ summary: `Echo: ${NEXT}` });
      } finally {
        await running.close();
      }
      if (!isRestarted) return;
      const next = await restarted(running, path!);
      try {
        const { text } = await next.ending();
        expect(text?.split(additionUnconfirmed)).toHaveLength(2);
        await next.goesOn();
      } finally {
        await next.close();
      }
    },
  );
});

test("a task does not get the replies of an earlier one that had the same ID", async () => {
  const parts = await daemonParts();
  const ledger = parts.openLedger("brain");
  // Replies that are judged add up.
  const options = { judgeNarration: async () => false };
  const { runtime } = await parts.start(ledger, undefined, true, undefined, undefined, options);
  const owner = await connect(runtime.port!, SESSION, { type: "start", owner: "desktop" });
  const path = `${parts.directory}/crashed.sqlite`;
  owner.send(task(SESSION, owner.epoch, "earlier", "An earlier question"));
  await until(() => endings(ledger).length === 1);
  owner.send(reset(SESSION, owner.epoch, "reset", 1));
  await until(() => ledger.operatorGeneration(SESSION)?.threadGeneration === 2);
  afterRecord(ledger, isEnd, () => ledger.database.run("VACUUM INTO ?", [path]));
  const { taskId } = task(SESSION, owner.epoch, "earlier", "");
  owner.send({ ...task(SESSION, owner.epoch, "later", "A later question"), taskId });
  await until(() => endings(ledger).length === 2);
  owner.close();
  await runtime.close();
  ledger.close();

  const next = await restarted(parts, path, options);
  try {
    await until(() => endings(next.ledger).length === 2);
    expect(endings(next.ledger)[1]).toMatchObject({
      type: "TaskCompleted",
      payload: { summary: "Echo: A later question" },
    });
  } finally {
    await next.close();
  }
});

test("she hears once of a refused addition, wherever the daemon stops", async () => {
  let commits: ReturnType<typeof everyCommit>;
  const running = await runningTask({
    refuses: () => true,
    beforeFirst: (ledger) => (commits = everyCommit(ledger.database)),
  });
  const { ledger, fixture, realtime } = running;
  /** How many copies were made before the call heard of the refusal. */
  let unheard = Number.POSITIVE_INFINITY;
  const send = realtime.sendFunctionOutput.bind(realtime);
  realtime.sendFunctionOutput = async (input) => {
    await send(input);
    if ((input.output as { status?: string }).status === "steer_refused")
      unheard = commits.copies.length;
  };
  await running.add();
  fixture.resume();
  await until(() => endings(ledger).length === 1);
  commits!.stop();
  expect(unheard).toBeLessThan(commits!.copies.length);
  expect(JSON.stringify(endings(ledger))).not.toContain(additionUnconfirmed);
  await running.close();

  let stopped = 0;
  for (const [index, copy] of commits!.copies.entries()) {
    const path = `${running.directory}/copy-${index}.sqlite`;
    await Bun.write(path, copy);
    const next = await restarted(running, path);
    try {
      // Nothing was added yet.
      if (next.additions().length === 0) continue;
      const { text } = await next.ending();
      const heard = Number(index >= unheard);
      const isTaken = next.asked().includes(ADDITION);
      const told = heard + (text!.split(additionUnconfirmed).length - 1);
      expect({ index, times: told + Number(isTaken) }).toEqual({ index, times: 1 });
      stopped += Number(!heard && !isTaken);
    } finally {
      await next.close();
    }
  }
  expect(stopped).toBeGreaterThan(0);
});

/** Runs `then` once an addition is saved, before anything is done with it. */
const onceAdded = ({ ledger }: Running, then: () => void) => {
  const claim = ledger.claimDelegationSteer.bind(ledger);
  ledger.claimDelegationSteer = (steerId) => {
    then();
    return claim(steerId);
  };
};

describe("an addition while somebody else's phone call has the session", () => {
  test("stays out of the thread, and the owner is told so", async () => {
    let isTaken = false;
    const sent: string[] = [];
    const running = await runningTask({
      sendAddition: (text) => sent.push(text),
      options: { isPhoneCallSession: () => isTaken },
    });
    const { ledger, fixture, realtime } = running;
    try {
      onceAdded(running, () => (isTaken = true));
      await running.add();
      expect(sent).toEqual([]);
      expect(realtime.outputs.map(({ output }) => output)).toContainEqual({
        status: "steer_refused",
      });
      fixture.resume();
      await until(() => endings(ledger).length === 1);
      expect(endings(ledger)).toMatchObject([{ type: "TaskCompleted" }]);
    } finally {
      await running.close();
    }
  });

  test("stays out of it after a restart too, and the result says so", async () => {
    const running = await runningTask();
    let path = "";
    onceAdded(running, () => (path ||= running.crash()));
    await running.add();
    await running.close();
    const sent: string[] = [];
    const next = await restarted(running, path, { isPhoneCallSession: () => true }, (manager) => {
      const bind = manager.bind.bind(manager);
      manager.bind = async (target) => {
        const operator = await bind(target, ASKED_IN_APP);
        const dispatch = operator.dispatch.bind(operator);
        operator.dispatch = (action, context) => {
          if (action.kind === "prompt") sent.push(action.text);
          return dispatch(action, context);
        };
        return operator;
      };
    });
    try {
      expect((await next.ending()).text).toContain(additionUnconfirmed);
      expect(sent).toEqual([]);
    } finally {
      await next.close();
    }
  });
});

test("a refused addition does not hide from a follow-up that the owner added something after it", async () => {
  let tools: OperatorToolBinding | undefined;
  let saves = 0;
  const reminder = {
    title: "Water the tulips",
    dueAt: "2099-01-03T18:00:00+01:00",
    timezone: "Europe/Madrid",
    settledBy: "at six in the evening",
    asksFor: "new",
  };
  const save = (title: string) =>
    tools!.invoke(
      "save_reminder",
      { ...reminder, title },
      { toolCallId: `save-${++saves}`, sources: [] },
    );
  const judged = Promise.withResolvers<void>();
  let isSentBack = false;
  const running: Running = await runningTask({
    options: {
      async judgeReply() {
        if (isSentBack) return "complete";
        isSentBack = true;
        // Keeps the follow-up under way.
        running.fixture.pause();
        judged.resolve();
        return "partial";
      },
    },
    refuses: (text) => text === ADDITION,
    async sendAddition(text, context) {
      tools ??= context?.voiceSteerTools;
      // It is saved while the addition that is then refused is on its way.
      if (text === ADDITION) expect(await save(reminder.title)).toMatchObject({ saved: true });
    },
  });
  const { ledger, fixture } = running;
  try {
    await running.add();
    await running.add(SECOND);
    fixture.resume();
    await judged.promise;
    await fixture.paused();
    expect(await save("Water the roses")).toMatchObject({ saved: true });
    expect(ledger.reminders.scheduled()).toHaveLength(2);
  } finally {
    await running.close();
  }
});

test("the Brain's answer to a prompt changes nothing once the daemon has closed", async () => {
  const answer = gate();
  const parts = await daemonParts();
  const ledger = parts.openLedger("brain");
  const { runtime } = await parts.start(ledger, undefined, true, undefined, (manager) => {
    const create = manager.create.bind(manager);
    manager.create = async (...args) => {
      const operator = await create(...args);
      operator.dispatch = async ({ commandId }) => {
        await answer.wait();
        return { kind: "rejected", commandId, reason: "not now" };
      };
      return operator;
    };
  });
  const owner = await connect(runtime.port!, SESSION, { type: "start", owner: "desktop" });
  owner.send(task(SESSION, owner.epoch, "unanswered", FIRST));
  await answer.reached;
  owner.close();
  await runtime.close();
  answer.open();
  await Bun.sleep(0);
  expect(states(ledger)).toEqual(["dispatching"]);
  ledger.close();

  const next = await restarted(parts, `${parts.directory}/ledger.sqlite`);
  try {
    await next.goesOn();
  } finally {
    await next.close();
  }
});
