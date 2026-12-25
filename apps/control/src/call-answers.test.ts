import { expect, test } from "bun:test";
import type { SessionCall } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { BRAIN_PROJECT_ID } from "./operator-drivers.ts";
import {
  createT3OperatorRuntime,
  FakeOperator,
  Inbox,
  managerFor,
  openAiCall,
  operatorFail,
  operatorFinish,
  operatorReply,
  voiceTask,
} from "./runtime-fixture.ts";
import { t3Ledger } from "./test-support.ts";

const ASKED = "Count the files and name the branch";
const HOURS = "It opens at nine, says [the museum](https://example.org/hours).";
type Host = Awaited<ReturnType<typeof createT3OperatorRuntime>>;

/** A call with one lookup running. */
async function call(options: Parameters<typeof voiceTask>[1] = {}, driver = "t3") {
  const ledger = t3Ledger();
  const operator = new FakeOperator();
  if (driver === "brain") {
    ledger.operatorDriver = driver;
    operator.target.projectId = BRAIN_PROJECT_ID;
  }
  const host = await voiceTask(operator, { ledger, partialReplyDelayMs: 600_000, ...options });
  /** The answers in the card, by what was asked and the text of their events. */
  const inCard = (card: SessionCall | undefined) =>
    card?.answers?.map(({ request, eventIds }) => [
      request,
      ...eventIds.map((id) => {
        const event = ledger.replay("voice-1", 0).events.find(({ eventId }) => eventId === id);
        return event?.type === "AssistantTurnFinal" ? event.payload.text : event?.type;
      }),
    ]);
  let last: SessionCall | undefined;
  return {
    ...host,
    ledger,
    operator,
    outputs: host.openAiRealtime.outputs,
    /** The card as an open client has it. */
    card() {
      for (const message of host.inbox.drain())
        if (message.type === "session.call") last = message.call as SessionCall;
      return inCard(last);
    },
    /** The card as a client gets it that opens the conversation now, which takes it over. */
    async reopened(runtime: Host = host.runtime) {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          afterSequence: 0,
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const card = inCard((await inbox.type("session.call")).call);
      inbox.socket.close();
      return card;
    },
    ended: (type: string) => until(() => host.types().includes(type as never)),
    async stop() {
      await host.close();
      ledger.close();
    },
  };
}

test("an answer belongs to the card once the voice was given it, live and after a reload", async () => {
  const live = await call();
  try {
    operatorReply(live.operator, "hours", HOURS);
    await live.ended("AssistantTurnFinal");
    expect(live.card()).toBeUndefined();

    operatorFinish(live.operator, "run-1:completed");
    const answer = [[ASKED, HOURS, "TaskCompleted"]];
    await until(() => live.card() !== undefined);
    expect(live.card()).toEqual(answer);
    expect(await live.reopened()).toEqual(answer);
  } finally {
    await live.stop();
  }
});

test("a restarted daemon still knows the answer, and not one it stopped in the middle of giving", async () => {
  const live = await call();
  let next: Host | undefined;
  try {
    operatorReply(live.operator, "hours", HOURS);
    operatorFinish(live.operator, "run-1:completed");
    await until(() => live.card() !== undefined);
    await live.close();

    const restart = async () => {
      next = await createT3OperatorRuntime({
        ledger: live.ledger,
        operators: managerFor(live.operator),
      });
      const card = await live.reopened(next);
      await next.close();
      return card;
    };
    expect(await restart()).toEqual([[ASKED, HOURS, "TaskCompleted"]]);
    live.ledger.database.exec("UPDATE delegations SET callback_state = 'sending'");
    expect(await restart()).toBeUndefined();
  } finally {
    await next?.close();
    live.ledger.close();
  }
});

test("a result that arrives after hanging up stays in the chat", async () => {
  const live = await call();
  try {
    await openAiCall(live.runtime, "DELETE", { connectionEpoch: live.session.connectionEpoch });
    operatorReply(live.operator, "late", HOURS);
    operatorFinish(live.operator, "run-1:completed");
    await live.ended("TaskCompleted");
    expect(live.outputs).toBeEmpty();
    expect(await live.reopened()).toBeUndefined();
  } finally {
    await live.stop();
  }
});

test("a result the voice did not take stays in the chat", async () => {
  const errors: unknown[] = [];
  const live = await call({ onError: (error) => errors.push(error) });
  try {
    live.openAiRealtime.sendFunctionOutput = async () => {
      throw new Error("the connection is gone");
    };
    operatorReply(live.operator, "hours", HOURS);
    operatorFinish(live.operator, "run-1:completed");
    await until(() => errors.length > 0);
    expect(await live.reopened()).toBeUndefined();
  } finally {
    await live.stop();
  }
});

test("a failure the voice was told about is no answer", async () => {
  const live = await call();
  try {
    operatorReply(live.operator, "start", "It opens at nine.");
    operatorFail(live.operator, "run-1:failed");
    await until(() => live.outputs.length === 1);
    expect(await live.reopened()).toBeUndefined();
  } finally {
    await live.stop();
  }
});

test("a result given in parts is one answer, once all of it was given", async () => {
  const live = await call({ partialReplyDelayMs: 30, judgeNarration: async () => false });
  try {
    operatorReply(live.operator, "one", "It opens at nine.");
    await until(() => live.outputs.length === 1);
    expect(await live.reopened()).toBeUndefined();
    operatorReply(live.operator, "two", "It closes at five.");
    operatorFinish(live.operator, "run-1:completed");
    await until(() => live.outputs.length === 2);
    expect(await live.reopened()).toEqual([
      [ASKED, "It opens at nine.", "It closes at five.", "TaskCompleted"],
    ]);
  } finally {
    await live.stop();
  }
});

test("a reply that is no part of what the voice was given stays in the chat", async () => {
  const live = await call();
  try {
    operatorReply(live.operator, "first", "The site is slow.");
    operatorReply(live.operator, "second", "It opens at nine.");
    operatorFinish(live.operator, "run-1:completed");
    await until(() => live.outputs.length === 1);
    expect(live.outputs[0]!.output).toMatchObject({ summary: "It opens at nine." });
    expect(await live.reopened()).toEqual([[ASKED, "It opens at nine.", "TaskCompleted"]]);
  } finally {
    await live.stop();
  }
});

test.each(["t3", "brain"])(
  "a table from %s has to be seen, so the chat keeps it",
  async (driver) => {
    const live = await call({}, driver);
    try {
      const table = "Two rooms.\n\n| Room | Opens |\n| --- | --- |\n| A | 9 |";
      operatorReply(live.operator, "table", table);
      operatorFinish(live.operator, "run-1:completed");
      await until(() => live.outputs.length === 1);
      expect(await live.reopened()).toBeUndefined();
    } finally {
      await live.stop();
    }
  },
);
