import { afterEach, expect, onTestFinished, test } from "bun:test";
import { until } from "@overseer/test-support";
import {
  binding,
  cleanUpRuntimeDatabases,
  createT3OperatorRuntime,
  FakeOperator,
  GatedCreateManager,
  managerFor,
  startSession,
  taskCommand,
} from "./runtime-fixture.ts";
import { refuseCancels, startBoundSession, t3Ledger } from "./test-support.ts";

afterEach(cleanUpRuntimeDatabases);

async function conversation(isGated = false) {
  const operator = new FakeOperator();
  const ledger = t3Ledger(":memory:");
  const errors: unknown[] = [];
  const manager = isGated ? new GatedCreateManager(operator) : managerFor(operator);
  const gate = Promise.withResolvers<void>();
  if (manager instanceof GatedCreateManager) manager.gate = gate;
  const runtime = await createT3OperatorRuntime({
    operators: manager,
    ledger,
    onError: (error) => void errors.push(error),
  });
  onTestFinished(async () => {
    gate.resolve();
    await runtime.close();
    ledger.close();
  });
  const { inbox, session } = await startSession(runtime);
  const send = (commandId: string, extra: object = {}) =>
    inbox.socket.send(
      JSON.stringify({
        ...taskCommand("voice-1", session.connectionEpoch, commandId),
        taskId: commandId,
        ...extra,
      }),
    );
  return {
    ledger,
    operator,
    errors,
    gate,
    inbox,
    ask: (commandId: string, payload: object = {}) =>
      send(commandId, { payload: { instruction: "Report readiness", ...payload } }),
    cancel: (taskId: string) =>
      send(`cancel-${taskId}`, { type: "TaskCancel", taskId, payload: {} }),
    state: (commandId: string) => ledger.taskDispatchForCommand(commandId)?.state,
    sent: () => operator.actions.map(({ kind }) => kind),
  };
}

const notSaved = {
  code: "cancel_not_saved",
  message: "The work was stopped, but Overseer could not save that. It can still show as running.",
};

test("work that runs is stopped, the owner is told, and its cancel is saved as it ends", async () => {
  const { ledger, operator, inbox, errors, ask, cancel, state, sent } = await conversation();
  ask("first");
  await until(() => state("first") === "active");
  const saveAgain = refuseCancels(ledger);
  cancel("first");
  expect(await inbox.type("error")).toEqual({
    type: "error",
    commandId: "cancel-first",
    error: notSaved,
  });
  expect(sent()).toEqual(["prompt", "abort"]);
  expect(state("first")).toBe("active");
  expect(errors.map(String)).toEqual([expect.stringContaining("The disk is full")]);

  saveAgain();
  operator.emit({ kind: "cancelled", eventId: "run-1", threadId: "operator-session" });
  await until(() => state("first") === "cancelled");
});

test("work that was not sent yet never is, and the owner is told once", async () => {
  const { ledger, inbox, gate, errors, ask, cancel, state, sent } = await conversation(true);
  const saveAgain = refuseCancels(ledger);
  ask("first");
  await until(() => state("first") === "dispatching");
  cancel("first");
  expect((await inbox.type("error")).error).toEqual(notSaved);
  gate.resolve();
  // It is tried again where the work would have been sent.
  await until(() => errors.length === 2);
  expect(sent()).toEqual([]);
  expect(inbox.drain().filter(({ type }) => type === "error")).toEqual([]);
  saveAgain();
});

test("a request that was waiting at a restart is not sent after it", async () => {
  const ledger = t3Ledger(":memory:");
  const epoch = startBoundSession(ledger, "voice-1", "openai", "desktop", binding("voice-1"));
  ledger.commitCommand(taskCommand("voice-1", epoch, "first"), () => [
    {
      eventId: "first-accepted",
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-1",
      type: "TaskAccepted",
      payload: {},
    },
  ]);
  // The daemon took up the Cancel, and stopped before it could save what came of it.
  ledger.commitCommand({
    ...taskCommand("voice-1", epoch, "cancel"),
    type: "TaskCancel",
    payload: {},
  });
  ledger.claimOperatorAction("cancel");
  const operator = new FakeOperator();
  const runtime = await createT3OperatorRuntime({ operators: managerFor(operator), ledger });
  onTestFinished(async () => {
    await runtime.close();
    ledger.close();
  });
  await until(() => ledger.taskDispatchForCommand("first")?.state === "cancelled");
  expect(operator.actions).toEqual([]);
});
