/** A question of the operator, which the owner answers on whichever of their devices they are at. */
import { afterEach, expect, test } from "bun:test";
import type { OperatorAction, OperatorResult } from "@overseer/operator-contract";
import { until } from "@overseer/test-support";
import { connect, enrollPhone } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import {
  cleanUpRuntimeDatabases,
  createT3OperatorRuntime,
  DeferredPromptOperator,
  FakeOperator,
  managerFor,
  operatorFinish,
  operatorReply,
  runtimeDatabasePath,
} from "./runtime-fixture.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  await cleanUpRuntimeDatabases();
});

/** The Mac asked the operator for something, and the owner has a phone and a tablet as well. */
async function asked(
  operator: FakeOperator = new FakeOperator(),
  mac: object = {},
  jobAlertTiming: { seenWaitMs?: number } = {},
) {
  const ledgerPath = runtimeDatabasePath();
  const start = async (through: FakeOperator) => {
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(through),
      ledgerPath,
      jobAlertTiming,
      authenticate(request) {
        const client = request.headers.get("x-client-id") ?? "";
        return client.startsWith("android:")
          ? { kind: "device", deviceId: client.slice("android:".length) }
          : { kind: "admin" };
      },
    });
    cleanups.push(() => runtime.close());
    return runtime;
  };
  let runtime = await start(operator);
  const { ledger } = runtime;
  enrollPhone(ledger, "phone");
  enrollPhone(ledger, "tablet", "b".repeat(43));
  const device = async (sessionId: string, deviceId?: string, more: object = {}) => {
    const owner = deviceId ? "android" : "desktop";
    if (!runtime.ledger.operatorGeneration(sessionId))
      runtime.ledger.startSessionConnection(sessionId, "openai", owner, undefined, deviceId);
    const init = { type: "resume", owner, conversationCards: 1, ...more };
    const client = deviceId ? `android:${deviceId}` : `client-${sessionId}`;
    const socket = await connect(runtime.port!, sessionId, init, client);
    cleanups.push(() => socket.close());
    const screen = cardScreen(socket, sessionId, owner);
    return {
      ...screen,
      socket,
      answer: (card: Parameters<typeof screen.respond>[0], label: string) =>
        screen.respond(
          card,
          "QuestionRespond",
          { questionId: card.cardId, answers: [[label]] },
          `answer-${label}`,
        ),
    };
  };
  const desk = await device("mac", undefined, mac);
  const pocket = await device("pocket", "phone");
  const table = await device("table", "tablet");
  desk.socket.send(task("mac", desk.socket.epoch, "trip", "Book a table for Saturday"));
  await until(() => operator.actions.length === 1);
  return {
    operator,
    desk,
    pocket,
    table,
    ledger,
    device,
    ask(through = operator, requestId = "when") {
      through.emit({
        kind: "question",
        eventId: `${requestId}:question`,
        threadId: "operator-session",
        requestId,
        prompt: "Which time?",
        verbatim: {},
        questions: [
          {
            header: "Time",
            question: "Which time?",
            options: ["Six", "Eight"].map((label) => ({ label, description: "" })),
          },
        ],
      });
    },
    answers: () =>
      operator.actions.flatMap((action) => (action.kind === "question" ? action.answers : [])),
    state: () => ledger.taskDispatchForCommand("trip")?.state,
    questions: () =>
      ledger.replay("mac", 0).events.filter(({ type }) => type === "TaskQuestion").length,
    /** The notifications of the Mac's app, or what it answers to its receipt for `keys`. */
    async alerts(keys?: string[]) {
      const url = `http://127.0.0.1:${runtime.port}/v1/alerts${keys ? "/ack" : ""}?desktop=0b0f6f0e-5a55-4d0c-9d0f-2f7a5f4f1c11&cards=1&idle=1`;
      const response = await fetch(url, {
        ...(keys && {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ keys }),
        }),
      });
      return keys ? response.status : ((await response.json()) as { current: string[] }).current;
    },
    async restart() {
      const next = new FakeOperator();
      next.reconciliations.set("trip", { kind: "accepted", commandId: "trip" });
      await runtime.close();
      runtime = await start(next);
      return next;
    },
  };
}

test("is answered on the phone, and the others say so", async () => {
  const { operator, desk, pocket, table, ask, answers, state } = await asked();
  ask();
  const card = await pocket.sees("when");
  expect(card).toMatchObject({
    sessionId: "mac",
    taskId: "task-trip",
    kind: "question",
    device: { kind: "desktop" },
    card: { prompt: "Which time?", questions: [{ question: "Which time?" }] },
  });
  await table.sees("when");
  const answer = pocket.answer(card, "Eight");
  pocket.elsewhere(answer);
  expect(await pocket.reply(answer)).toMatchObject({ type: "command", duplicate: false });
  await until(() => answers().length === 1);
  expect(answers()).toEqual([["Eight"]]);
  const decided = [{ cardId: "when", outcome: "answered", device: { name: "Fixture" } }];
  for (const screen of [table, desk]) {
    await until(() => screen.shown().decided.length === 1);
    expect(screen.shown()).toMatchObject({ open: [], decided });
  }
  operatorReply(operator, "reply", "Booked for eight.");
  operatorFinish(operator, "done");
  await until(() => state() === "completed");
});

test("has one answer when the device that asked and another one answer together", async () => {
  const { desk, pocket, ask, answers } = await asked();
  ask();
  const card = await pocket.sees("when");
  const [six, eight] = [pocket.answer(card, "Six"), desk.answer(card, "Eight")];
  pocket.elsewhere(six);
  desk.socket.send(eight);
  const replies = [await pocket.reply(six), await desk.reply(eight)];
  expect(replies.map(({ type }) => type).toSorted()).toEqual(["command", "conversation.decided"]);
  expect(replies.find(({ decision }) => decision)?.decision).toMatchObject({
    cardId: "when",
    outcome: "answered",
  });
  await until(() => answers().length > 0);
  expect(answers()).toEqual([[replies[0]!.type === "command" ? "Six" : "Eight"]]);
});

test("is not answered a second time by an older app that asked it", async () => {
  const { desk, pocket, ask, answers } = await asked(new FakeOperator(), {
    conversationCards: undefined,
  });
  ask();
  const card = await pocket.sees("when");
  pocket.elsewhere(pocket.answer(card, "Six"));
  await until(() => answers().length === 1);
  const late = desk.answer(card, "Eight");
  desk.socket.send(late);
  expect(await desk.reply(late)).toMatchObject({
    type: "error",
    error: { message: "This request was already answered" },
  });
  expect(answers()).toEqual([["Six"]]);
});

test("waits again on every device when the operator refuses the answer", async () => {
  class Refusing extends FakeOperator {
    refuses = true;
    override async dispatch(action: OperatorAction): Promise<OperatorResult> {
      const result = await super.dispatch(action);
      if (action.kind !== "question" || !this.refuses) return result;
      return { kind: "rejected", commandId: action.commandId, reason: "Not now" };
    }
  }
  const operator = new Refusing();
  const { desk, pocket, table, ask, answers, questions } = await asked(operator);
  ask();
  const card = await pocket.sees("when");
  pocket.elsewhere(pocket.answer(card, "Six"));
  // The device that asked gets it a second time, because its app took it down as well.
  await until(() => questions() === 2);
  for (const screen of [pocket, table]) {
    await until(() => screen.shown().open.length === 1 && screen.shown().decided.length === 0);
    expect(screen.shown().open).toMatchObject([{ cardId: "when", kind: "question" }]);
  }
  await until(() => desk.shown().decided.length === 0);

  operator.refuses = false;
  const second = table.answer(await table.sees("when"), "Eight");
  table.elsewhere(second);
  expect(await table.reply(second)).toMatchObject({ type: "command" });
  await until(() => answers().length === 2);
  await until(() => pocket.shown().decided.length === 1);
  // The answer that counted is the tablet's.
  const [decided] = pocket.shown().decided;
  expect(decided).toMatchObject({ outcome: "answered", device: { sessionId: "table" } });
  expect(pocket.shown().open).toEqual([]);
});

test("comes to the others although the operator asks before it confirms the request", async () => {
  const operator = new DeferredPromptOperator();
  const { pocket, ask, answers, questions } = await asked(operator);
  ask();
  await until(() => questions() === 1);
  expect(pocket.shown().open).toEqual([]);
  operator.resolvePrompt({ kind: "accepted", commandId: "trip" });
  pocket.elsewhere(pocket.answer(await pocket.sees("when"), "Six"));
  await until(() => answers().length === 1);
});

test("still waits on the phone after the daemon restarted", async () => {
  const { ask, pocket, device, restart } = await asked();
  ask();
  await pocket.sees("when");
  const operator = await restart();
  const back = await device("pocket", "phone");
  back.elsewhere(back.answer(await back.sees("when"), "Six"));
  await until(() => operator.actions.some(({ kind }) => kind === "question"));
});

test("stays on the Mac that showed it while the daemon restarted", async () => {
  const { ask, alerts, restart } = await asked(undefined, {}, { seenWaitMs: 60 });
  await alerts();
  ask();
  let shown: string[] = [];
  await until(async () => (shown = (await alerts()) as string[]).length === 1);
  expect(await alerts(shown)).toBe(204);
  await restart();
  expect(await alerts()).toEqual(shown);
});
