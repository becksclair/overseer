/**
 * A voice task on a real daemon and Brain, over the loopback model, that a test adds to and then
 * interrupts. Shared by the tests of what a restart does with such a task.
 */
import { join } from "node:path";
import type {
  OperatorAction,
  OperatorDispatchContext,
  OperatorManagerContract,
} from "@overseer/operator-contract";
import type { FunctionCall } from "@overseer/provider-openai";
import { connect, daemonParts } from "./brain-driver-daemon.ts";
import { command } from "./brain-driver-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { saveCall, startSession } from "./main-conversation-fixture.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";

export const FIRST = "Look at the surprise";
export const ADDITION = "Also water the ferns";
export const SESSION = "voice-1";
/** What the first request reads, of another session. */
export const SURPRISE = "A marzipan boat.";

export const endings = (ledger: Ledger) =>
  ledger
    .replay(SESSION, 0)
    .events.filter(({ type }) => ["TaskCompleted", "TaskFailed", "TaskCancelled"].includes(type));
export const states = (ledger: Ledger) =>
  ledger.database
    .query<{ state: string }, []>("SELECT state FROM task_dispatches ORDER BY rowid")
    .all()
    .map(({ state }) => state);
/** The Brain has recorded that the run stopped because of the withdrawal. */
export const isWithdrawn = (ledger: Ledger) =>
  ledger.database
    .query("SELECT 1 FROM brain_transcript_entries WHERE kind = 'event' AND payload LIKE ?")
    .get("%source-withdrawn%") !== null;
export const taskIdOf = (ledger: Ledger) =>
  ledger.database.query<{ task_id: string }, []>("SELECT task_id FROM task_dispatches").get()!
    .task_id;
export const cancel = (epoch: number, taskId: string) => ({
  ...command(SESSION, epoch, "cancel"),
  taskId,
  type: "TaskCancel" as const,
  payload: {},
});

/**
 * A voice task that is still running, whose additions `sendAddition` lets through to the Brain.
 * `answered` can hold back, or lose, what the Brain answered.
 */
export async function runningTask({
  first = FIRST,
  says = "Looked at it.",
  sendAddition,
  refuses,
  answered,
  beforeFirst,
  losesTools,
  options,
}: {
  first?: string;
  /** What the Brain says once it has read the surprise. */
  says?: string;
  sendAddition?: (text: string, context?: OperatorDispatchContext) => unknown;
  /** The additions that the Brain turns down. */
  refuses?: (text: string) => boolean;
  answered?: () => unknown;
  beforeFirst?: (ledger: Ledger) => unknown;
  /** A follow-up gets no tools, as after a restart of the daemon. */
  losesTools?: boolean;
  options?: Partial<OperatorRuntimeOptions>;
} = {}) {
  const parts = await daemonParts(() => ({ kind: "admin" }));
  const { fixture } = parts;
  const ledger = parts.openLedger("brain");
  const holdAdditions = (manager: OperatorManagerContract) => {
    const create = manager.create.bind(manager);
    manager.create = async (...args) => {
      const operator = await create(...args);
      const dispatch = operator.dispatch.bind(operator);
      operator.dispatch = async (action: OperatorAction, context) => {
        const isAddition = action.kind === "prompt" && action.delivery === "steer";
        if (isAddition) await sendAddition?.(action.text, context);
        if (isAddition && refuses?.(action.text))
          return { kind: "rejected", commandId: action.commandId, reason: "not now" };
        const isFollowUp = action.kind === "prompt" && action.delivery === "queue";
        const result = await dispatch(
          action,
          losesTools && isFollowUp ? { ...context, tools: undefined } : context,
        );
        if (isAddition) await answered?.();
        return result;
      };
      return operator;
    };
  };
  const realtime = new FakePhoneRealtime();
  const { runtime } = await parts.start(ledger, undefined, true, undefined, holdAdditions, {
    openAiRealtime: realtime,
    ...options,
  });
  const owner = await connect(runtime.port!, SESSION, { type: "start", owner: "desktop" });
  await openCall(runtime, SESSION, owner.epoch, { sessionChannel: "standard" });
  startSession(ledger, "source");
  const { pointerId } = saveCall(ledger, "source", "a surprise", {
    summary: SURPRISE,
    trusted: false,
    sources: [{ kind: "calendar" }],
  });
  const call = (
    providerCallId: string,
    name: "delegate_to_operator" | "steer_operator" | "cancel_operator_task",
    instruction?: string,
    of: Pick<FunctionCall, "afterHiddenQuestion"> = {},
  ) =>
    runtime.handleOpenAiFunctionCall({
      voiceSessionId: SESSION,
      providerSessionId: `rtc_${SESSION}`,
      providerCallId,
      name,
      ...(instruction && { instruction }),
      ...of,
    } as Parameters<typeof runtime.handleOpenAiFunctionCall>[0]);

  fixture.answerTools(says);
  fixture.callToolFor(FIRST, "peek_context", { pointerId });
  fixture.pause({ after: 1 });
  beforeFirst?.(ledger);
  await call("first", "delegate_to_operator", first);
  await fixture.paused();
  return {
    ...parts,
    ledger,
    runtime,
    owner,
    realtime,
    add: (text = ADDITION, of?: Parameters<typeof call>[3]) =>
      call(text, "steer_operator", text, of),
    cancelByVoice: () => call("cancel-call", "cancel_operator_task"),
    /** Copies the ledger as a daemon that ends now would leave it. */
    crash() {
      const path = join(parts.directory, `${crypto.randomUUID()}.sqlite`);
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
