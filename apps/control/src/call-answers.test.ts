import { describe, expect, spyOn, test } from "bun:test";
import type { SessionCall } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { CallRecords } from "./call-records.ts";
import { toldOn } from "./conversation-fixture.ts";
import { addDiagnosticSink, type DiagnosticFields } from "./diagnostic-note.ts";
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
const OVER = { writing: () => false, canWrite: true };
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
    card &&
    toldOn(card)?.map(({ request, eventIds }) =>
      [request].concat(
        eventIds.map((id) => {
          const event = ledger.replay("voice-1", 0).events.find(({ eventId }) => eventId === id);
          return event?.type === "AssistantTurnFinal" ? event.payload.text : event?.type;
        }),
      ),
    );
  let last: SessionCall | undefined;
  const records = new CallRecords(ledger.database);
  const given = () =>
    records.list("voice-1", OVER).flatMap(({ legs }) => records.given("voice-1", legs));
  return {
    ...host,
    ledger,
    operator,
    outputs: host.openAiRealtime.outputs,
    inCard,
    /** The card as an open client has it. */
    card() {
      for (const message of host.inbox.drain())
        if (message.type === "session.call") last = message.call as SessionCall;
      return inCard(last);
    },
    given,
    /** She told everything that the call was given, as the requests after a call would find. */
    toldAll() {
      const told = given().map(({ id }) => [id, true]);
      const [{ callId }] = records.list("voice-1", OVER) as [SessionCall];
      records.saveBrief("voice-1", callId, "Settled.", Object.fromEntries(told));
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

test("an answer belongs to the card once she told it, and to the chat until then", async () => {
  const live = await call();
  try {
    operatorReply(live.operator, "hours", HOURS);
    await live.ended("AssistantTurnFinal");
    expect(live.card()).toBeUndefined();

    operatorFinish(live.operator, "run-1:completed");
    await until(() => live.outputs.length === 1);
    expect(live.card()).toBeUndefined();
    expect(await live.reopened()).toBeUndefined();
    live.toldAll();
    expect(await live.reopened()).toEqual([[ASKED, HOURS, "TaskCompleted"]]);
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
    await until(() => live.outputs.length === 1);
    live.toldAll();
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
    live.toldAll();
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
    live.toldAll();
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
    live.toldAll();
    expect(await live.reopened()).toBeUndefined();
  } finally {
    await live.stop();
  }
});

/** What the log says of the parts of a result. */
function partsLogged() {
  const parts: [string, DiagnosticFields][] = [];
  const stop = addDiagnosticSink({
    record: (type, fields) => void (type.startsWith("part.") && parts.push([type, fields])),
    protect() {},
  });
  return { parts, [Symbol.dispose]: stop };
}
/** What it has of the one that was due first, second and so on. */
const logged = (nth: number, outcome: string): [string, DiagnosticFields][] => {
  const part = { session: "voice-1", task: expect.any(String), part: nth };
  return [
    ["part.due", part],
    ["part.outcome", { ...part, outcome }],
  ];
};

describe("the log has each time that a part was due and what became of it, without its words:", () => {
  test("told", async () => {
    using log = partsLogged();
    const live = await call({ partialReplyDelayMs: 0 });
    try {
      operatorReply(live.operator, "one", "It opens at nine.");
      await until(() => log.parts.length === 2);
      operatorReply(live.operator, "two", "It closes at five.");
      await until(() => log.parts.length === 4);
      expect(log.parts).toEqual([...logged(1, "told"), ...logged(2, "told")]);
    } finally {
      await live.stop();
    }
  });

  test("left to the end, as the work was over by then", async () => {
    using log = partsLogged();
    const isWhole = Promise.withResolvers<"complete">();
    const live = await call({ partialReplyDelayMs: 0, judgeReply: () => isWhole.promise });
    try {
      operatorReply(live.operator, "one", "It opens at nine.");
      operatorFinish(live.operator, "run-1:completed");
      await until(() => log.parts.length === 2);
      expect(live.outputs).toEqual([]);
      isWhole.resolve("complete");
      await until(() => live.outputs.length === 1);
      expect(log.parts).toEqual(logged(1, "work_over"));
    } finally {
      await live.stop();
    }
  });
});

test.each(["its check finds more to do", "they add something"])(
  "a part that was left to the end is told at once if the work goes on, as %s",
  async (why) => {
    using log = partsLogged();
    const verdict = Promise.withResolvers<"complete" | "partial">();
    const live = await call({ partialReplyDelayMs: 0, judgeReply: () => verdict.promise });
    const parts = () =>
      live.outputs.flatMap(({ output }) => {
        const { status, summary } = output as { status: string; summary?: string };
        return status === "partial" ? [summary] : [];
      });
    try {
      operatorReply(live.operator, "one", "It opens at nine.");
      operatorFinish(live.operator, "run-1:completed");
      await until(() => log.parts.length === 2);
      expect(parts()).toEqual([]);
      if (why === "they add something")
        await live.runtime.handleOpenAiFunctionCall({
          ...live.voiceCall,
          providerCallId: "more",
          name: "steer_operator",
          instruction: "And when does it close?",
        });
      else verdict.resolve("partial");
      await until(() => log.parts.length === 4);
      expect(parts()).toEqual(["It opens at nine."]);
      expect(log.parts).toEqual([...logged(1, "work_over"), ...logged(2, "told")]);
      expect(live.types()).not.toContain("TaskCompleted");
    } finally {
      verdict.resolve("complete");
      await live.stop();
    }
  },
);

test.each(["the narration", "the whole reply"])(
  "a finished answer is told at once if they add something while %s is still judged",
  async (what) => {
    const judging = Promise.withResolvers<void>();
    const verdict = Promise.withResolvers<void>();
    const judged = async () => {
      judging.resolve();
      await verdict.promise;
    };
    const live = await call({
      partialReplyDelayMs: 2 ** 30,
      ...(what === "the narration"
        ? { judgeNarration: () => judged().then(() => false) }
        : { judgeReply: () => judged().then(() => "complete" as const) }),
    });
    try {
      operatorReply(live.operator, "one", "It opens at nine.");
      // As the operator says it: the run took up the first request and nothing that came later.
      const { commandId: lastPromptId } = live.operator.actions[0]!;
      const { threadId } = live.operator.target;
      live.operator.emit({ kind: "completed", eventId: "run-1:completed", threadId, lastPromptId });
      await judging.promise;
      await live.runtime.handleOpenAiFunctionCall({
        ...live.voiceCall,
        providerCallId: "more",
        name: "steer_operator",
        instruction: "And when does it close?",
      });
      // Only the narration has to be known first.
      if (what === "the narration") verdict.resolve();
      const parts = () =>
        live.outputs.filter(({ output }) => (output as { status: string }).status === "partial");
      await until(() => parts().length > 0);
      expect(parts()).toMatchObject([{ output: { summary: "It opens at nine." } }]);
      expect(live.types()).not.toContain("TaskCompleted");
    } finally {
      verdict.resolve();
      await live.stop();
    }
  },
);

test("a result given in parts is one answer, once all of it was given", async () => {
  const live = await call({ partialReplyDelayMs: 30, judgeNarration: async () => false });
  try {
    operatorReply(live.operator, "one", "It opens at nine.");
    await until(() => live.outputs.length === 1);
    live.toldAll();
    expect(await live.reopened()).toBeUndefined();
    operatorReply(live.operator, "two", "It closes at five.");
    operatorFinish(live.operator, "run-1:completed");
    await until(() => live.outputs.length === 2);
    // It is judged as a whole, so one part she never told keeps all of it in the chat.
    expect(live.given().map(({ text }) => text)).toEqual([
      "It opens at nine.\n\nIt closes at five.",
    ]);
    expect(await live.reopened()).toBeUndefined();
    live.toldAll();
    expect(await live.reopened()).toEqual([
      [ASKED, "It opens at nine.", "It closes at five.", "TaskCompleted"],
    ]);
  } finally {
    await live.stop();
  }
});

test.each([
  ["while the work goes on", false],
  ["once the work is over", true],
])(
  "a reply that is still judged as the daemon stops is not told afterwards, %s",
  async (_, isOver) => {
    const judging = Promise.withResolvers<void>();
    const isNarration = Promise.withResolvers<boolean>();
    const live = await call({
      partialReplyDelayMs: 30,
      judgeNarration() {
        judging.resolve();
        return isNarration.promise;
      },
    });
    operatorReply(live.operator, "one", "It opens at nine.");
    if (isOver) operatorFinish(live.operator, "run-1:completed");
    await judging.promise;
    using clock = stoppedClock();
    await clock.through(live.close());
    const read = spyOn(live.ledger.database, "query");
    isNarration.resolve(false);
    await clock.pass(31);
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    live.ledger.close();
  },
);

test("a reply that is no part of what the voice was given stays in the chat", async () => {
  const live = await call();
  try {
    operatorReply(live.operator, "first", "The site is slow.");
    operatorReply(live.operator, "second", "It opens at nine.");
    operatorFinish(live.operator, "run-1:completed");
    await until(() => live.outputs.length === 1);
    expect(live.outputs[0]!.output).toMatchObject({ summary: "It opens at nine." });
    live.toldAll();
    expect(await live.reopened()).toEqual([[ASKED, "It opens at nine.", "TaskCompleted"]]);
  } finally {
    await live.stop();
  }
});

test.each(["t3", "brain"])(
  "a table from %s has to be seen, so no words can have told it",
  async (driver) => {
    const live = await call({}, driver);
    try {
      const table = "Two rooms.\n\n| Room | Opens |\n| --- | --- |\n| A | 9 |";
      operatorReply(live.operator, "table", table);
      operatorFinish(live.operator, "run-1:completed");
      await until(() => live.outputs.length === 1);
      live.toldAll();
      expect(await live.reopened()).toBeUndefined();
    } finally {
      await live.stop();
    }
  },
);

test.each([
  ["a short reply", "Yes.", "Yes. It opens at nine."],
  ["a reply that is a paragraph of the final one", "Yes.", "Yes.\n\nIt opens at nine."],
  ["a first draft", "It opens at nine.", "It opens at nine. It closes at five."],
])("%s that was replaced stays in the chat, though the result has its words", async (...given) => {
  const [, first, final] = given;
  const live = await call();
  try {
    operatorReply(live.operator, "first", first);
    operatorReply(live.operator, "final", final);
    operatorFinish(live.operator, "run-1:completed");
    await until(() => live.outputs.length === 1);
    expect(live.outputs[0]!.output).toMatchObject({ summary: final });
    live.toldAll();
    expect(await live.reopened()).toEqual([[ASKED, final, "TaskCompleted"]]);
  } finally {
    await live.stop();
  }
});

test("a remark after the result stays in the chat, though it repeats the end of it", async () => {
  const given = "The site is slow.\n\nIt opens at nine.";
  const live = await call({ judgeNarration: async (text) => text !== given });
  try {
    operatorReply(live.operator, "result", given);
    operatorReply(live.operator, "remark", "It opens at nine.");
    operatorFinish(live.operator, "run-1:completed");
    await until(() => live.outputs.length === 1);
    expect(live.outputs[0]!.output).toMatchObject({ summary: given });
    live.toldAll();
    expect(await live.reopened()).toEqual([[ASKED, given, "TaskCompleted"]]);
  } finally {
    await live.stop();
  }
});

test("every part of a result goes into the card when the daemon added a sentence of its own", async () => {
  const live = await call({ partialReplyDelayMs: 30 });
  try {
    operatorReply(live.operator, "one", "It opens at nine.");
    await until(() => live.outputs.length === 1);
    operatorReply(live.operator, "two", "It closes at five.");
    operatorFinish(live.operator, "run-1:completed");
    await until(() => live.outputs.length === 2);
    live.ledger.database.exec(`
      UPDATE session_events SET envelope_json = json_set(envelope_json, '$.payload.summary',
        'It opens at nine.' || char(10, 10) || 'The addition may be lost.' || char(10, 10) || 'It closes at five.')
      WHERE event_type = 'TaskCompleted'
    `);
    live.toldAll();
    const [card] = new CallRecords(live.ledger.database).list("voice-1", OVER);
    expect(live.inCard(card)).toEqual([
      [ASKED, "It opens at nine.", "It closes at five.", "TaskCompleted"],
    ]);
  } finally {
    await live.stop();
  }
});

const ROOMS = "Two rooms are free, take room A.";
const TABLE = "| Room | Opens |\n| --- | --- |\n| A | 9 |";
test("a remark that repeats a paragraph stays in the chat when the daemon added a sentence", async () => {
  const given = "The site is slow.\n\nIt opens at nine.\n\nTickets are free.";
  const live = await call({ judgeNarration: async (text) => text !== given });
  try {
    operatorReply(live.operator, "result", given);
    operatorReply(live.operator, "remark", "It opens at nine.");
    operatorFinish(live.operator, "run-1:completed");
    await until(() => live.outputs.length === 1);
    live.ledger.database.exec(`
      UPDATE session_events SET envelope_json = json_set(envelope_json, '$.payload.summary',
        envelope_json ->> '$.payload.summary' || char(10, 10) || 'The addition may be lost.')
      WHERE event_type = 'TaskCompleted'
    `);
    live.toldAll();
    const [card] = new CallRecords(live.ledger.database).list("voice-1", OVER);
    expect(live.inCard(card)).toEqual([[ASKED, given, "TaskCompleted"]]);
  } finally {
    await live.stop();
  }
});

/** The whole answer would resolve both links with the first definition, and find no recording. */
const PLAN = "Here is [the plan][1].\n\n[1]: https://example.org/plan";
const CHIME = "Here is [the chime][1].\n\n[1]: chime.wav";
test.each([
  ["a table at the end", [ROOMS, TABLE]],
  ["a table at the start", [TABLE, ROOMS]],
  ["a table, and a remark before the result", ["Let me look.", ROOMS, TABLE]],
  ["a recording that only its own message leads to", [PLAN, CHIME]],
])("no words can have told an answer in several messages with %s", async (_, texts) => {
  const live = await call({
    partialReplyDelayMs: 30,
    judgeNarration: async (text) => text === "Let me look.",
  });
  try {
    const parts = texts.filter((text) => text !== "Let me look.");
    if (parts.length < texts.length) operatorReply(live.operator, "remark", "Let me look.");
    for (const [i, text] of parts.entries()) {
      operatorReply(live.operator, `part-${i}`, text);
      if (i === 0) await until(() => live.outputs.length === 1);
    }
    operatorFinish(live.operator, "run-1:completed");
    await until(() => live.outputs.length === 2);
    const { events } = live.ledger.replay("voice-1", 0);
    expect(events.find(({ type }) => type === "TaskCompleted")?.payload).toMatchObject({
      summary: parts.join("\n\n"),
    });
    live.toldAll();
    expect(await live.reopened()).toBeUndefined();
  } finally {
    await live.stop();
  }
});

test("what the daemon wrote for the operator of a phone call is not shown as the request", async () => {
  const live = await call({ isPhoneCallSession: () => true }, "brain");
  try {
    operatorReply(live.operator, "hours", HOURS);
    operatorFinish(live.operator, "run-1:completed");
    await until(() => live.outputs.length === 1);
    // No model reads such a call, so only one from before that request has its answers in the card.
    live.toldAll();
    expect(await live.reopened()).toBeUndefined();
    live.ledger.database.exec("UPDATE call_records SET told = NULL");
    expect(await live.reopened()).toEqual([[undefined, HOURS, "TaskCompleted"]]);
  } finally {
    await live.stop();
  }
});
