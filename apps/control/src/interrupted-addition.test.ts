import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { OperatorAction, OperatorManagerContract } from "@overseer/operator-contract";
import { until } from "@overseer/test-support";
import { connect, daemonParts, reset, useBrainDaemon } from "./brain-driver-daemon.ts";
import { command, task } from "./brain-driver-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { reset as resetSource, saveCall, startSession } from "./main-conversation-fixture.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { controlPrompts } from "./prompts/index.ts";

const { additionUnconfirmed, firstPartWithdrawn, sourceWithdrawn } = controlPrompts("en");
const FIRST = "Look at the surprise";
const ADDITION = "Also water the ferns";
const SESSION = "voice-1";

useBrainDaemon();

const endings = (ledger: Ledger) =>
  ledger
    .replay(SESSION, 0)
    .events.filter(({ type }) => ["TaskCompleted", "TaskFailed", "TaskCancelled"].includes(type));
const states = (ledger: Ledger) =>
  ledger.database
    .query<{ state: string }, []>("SELECT state FROM task_dispatches ORDER BY rowid")
    .all()
    .map(({ state }) => state);

/** A voice task that is still running, whose additions `sendAddition` lets through to the Brain. */
async function runningTask(sendAddition: () => Promise<unknown>) {
  const parts = await daemonParts(() => ({ kind: "admin" }));
  const { fixture } = parts;
  const ledger = parts.openLedger("brain");
  const holdAdditions = (manager: OperatorManagerContract) => {
    const create = manager.create.bind(manager);
    manager.create = async (...args) => {
      const operator = await create(...args);
      const dispatch = operator.dispatch.bind(operator);
      operator.dispatch = async (action: OperatorAction, context) => {
        if (action.kind === "prompt" && action.delivery === "steer") await sendAddition();
        return dispatch(action, context);
      };
      return operator;
    };
  };
  const { runtime } = await parts.start(ledger, undefined, true, undefined, holdAdditions, {
    openAiRealtime: new FakePhoneRealtime(),
  });
  const owner = await connect(runtime.port!, SESSION, { type: "start", owner: "desktop" });
  await openCall(runtime, SESSION, owner.epoch, { sessionChannel: "standard" });
  startSession(ledger, "source");
  const { pointerId } = saveCall(ledger, "source", "a surprise", { summary: "A marzipan boat." });
  const say = (
    providerCallId: string,
    name: "delegate_to_operator" | "steer_operator",
    instruction: string,
  ) =>
    runtime.handleOpenAiFunctionCall({
      voiceSessionId: SESSION,
      providerSessionId: `rtc_${SESSION}`,
      providerCallId,
      name,
      instruction,
    });

  fixture.answerTools("Looked at it.");
  fixture.callToolFor(FIRST, "peek_context", { pointerId });
  fixture.pause({ after: 1 });
  await say("first", "delegate_to_operator", FIRST);
  await fixture.paused();
  return {
    ...parts,
    ledger,
    owner,
    add: () => say("addition", "steer_operator", ADDITION),
    /** Copies the ledger as a daemon that ends now would leave it. */
    crash() {
      const path = join(parts.directory, "crashed.sqlite");
      ledger.database.run("VACUUM INTO ?", [path]);
      return path;
    },
    async close() {
      fixture.resume();
      owner.close();
      await runtime.close();
      ledger.close();
    },
  };
}

/** The ledger of a daemon that ended while an addition was on its way to the Brain. */
async function endedWhileAdding(
  prepare?: (running: Awaited<ReturnType<typeof runningTask>>) => unknown,
) {
  const sending = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const running = await runningTask(() => {
    sending.resolve();
    return held.promise;
  });
  const adding = running.add();
  await sending.promise;
  await prepare?.(running);
  const path = running.crash();
  held.resolve();
  await adding;
  await running.close();
  return { ...running, path, sent: running.fixture.requests.length };
}

/** The Brain has recorded that the run stopped because of the withdrawal. */
const isWithdrawn = ({ ledger }: { ledger: Ledger }) =>
  ledger.database
    .query("SELECT 1 FROM brain_transcript_entries WHERE kind = 'event' AND payload LIKE ?")
    .get("%source-withdrawn%") !== null;

const cancel = (epoch: number, taskId: string) => ({
  ...command(SESSION, epoch, "cancel"),
  taskId,
  type: "TaskCancel" as const,
  payload: {},
});
const taskIdOf = (ledger: Ledger) =>
  ledger.database.query<{ task_id: string }, []>("SELECT task_id FROM task_dispatches").get()!
    .task_id;

describe("a daemon that ends before the Brain has taken up an addition", () => {
  test.each([false, true])(
    "ends the task, says so and goes on (its first part was withdrawn: %p)",
    async (withdrawn) => {
      const { path, sent, fixture, openLedger, start } = await endedWhileAdding(async (running) => {
        if (!withdrawn) return;
        resetSource(running.ledger, "source");
        await until(() => isWithdrawn(running));
      });
      const ledger = openLedger("brain", path);
      const { runtime } = await start(ledger);
      const owner = await connect(runtime.port!, SESSION);
      try {
        await until(() => endings(ledger).length === 1);
        const [ended] = endings(ledger);
        expect(JSON.stringify(ended!.payload)).toContain(additionUnconfirmed);
        expect(ended).toMatchObject(
          withdrawn
            ? {
                type: "TaskCancelled",
                payload: { reason: `${sourceWithdrawn}\n\n${additionUnconfirmed}` },
              }
            : { type: "TaskCompleted" },
        );
        owner.send(task(SESSION, owner.epoch, "next", "What is the capital of Peru"));
        await until(() => endings(ledger).length === 2);
        expect(endings(ledger)[1]).toMatchObject({
          type: "TaskCompleted",
          payload: { summary: "Echo: What is the capital of Peru" },
        });
        const texts = fixture.requests.slice(sent).map(({ lastUserText }) => lastUserText);
        expect(texts).not.toContain(ADDITION);
        expect(texts).not.toContain(FIRST);
      } finally {
        owner.close();
        await runtime.close();
        ledger.close();
      }
    },
  );

  test("leaves a ledger whose earlier Cancel changed nothing, and the next start ends it", async () => {
    const { path, sent, fixture, openLedger, start } = await endedWhileAdding();
    const stuck = openLedger("brain", path);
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

    const ledger = openLedger("brain", path);
    const { runtime } = await start(ledger);
    const owner = await connect(runtime.port!, SESSION);
    try {
      await until(() => states(ledger)[0] === "cancelled" && !ledger.operatorSettling());
      expect(endings(ledger).map(({ type }) => type)).toEqual(["TaskCancelled"]);
      expect(fixture.requests).toHaveLength(sent);
      // The addition no longer counts as outstanding either.
      const { threadGeneration } = ledger.operatorGeneration(SESSION)!;
      owner.send(reset(SESSION, owner.epoch, "reset", threadGeneration));
      await until(() => ledger.operatorGeneration(SESSION)!.threadGeneration > threadGeneration);
    } finally {
      owner.close();
      await runtime.close();
      ledger.close();
    }
  });
});

test("a part that was withdrawn is not started again when the daemon ends as its addition is taken up", async () => {
  const sending = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const running = await runningTask(() => {
    sending.resolve();
    return held.promise;
  });
  const { ledger: first, fixture, openLedger, start } = running;
  let path: string | undefined;
  const store = first.brainTranscripts.transcripts;
  const commit = store.commit.bind(store);
  store.commit = (thread, record) => {
    const saved = commit(thread, record);
    if (record.kind === "admission" && record.payload.includes(ADDITION)) path ??= running.crash();
    return saved;
  };
  const adding = running.add();
  await sending.promise;
  resetSource(first, "source");
  await until(() => isWithdrawn(running));
  held.resolve();
  await adding;
  await running.close();
  const sent = fixture.requests.length;

  const ledger = openLedger("brain", path!);
  const { runtime } = await start(ledger);
  try {
    await until(() => endings(ledger).length === 1);
    expect(endings(ledger)[0]).toMatchObject({
      type: "TaskFailed",
      payload: { message: expect.stringContaining(firstPartWithdrawn) },
    });
    expect(fixture.requests).toHaveLength(sent);
  } finally {
    await runtime.close();
    ledger.close();
  }
});

test.each(["Cancel", "Reset"] as const)(
  "%s frees a task when the Brain never answered for an addition",
  async (way) => {
    const running = await runningTask(async () => {
      throw new Error("lost");
    });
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
      owner.send(task(SESSION, owner.epoch, "next", "What is the capital of Peru"));
      await until(() => states(ledger)[1] === "completed");
      expect(fixture.requests.map(({ lastUserText }) => lastUserText)).not.toContain(ADDITION);
    } finally {
      await running.close();
    }
  },
);
