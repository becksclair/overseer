import { expect, jest, test } from "bun:test";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { assistantMessageSequence, inboxForDisplay } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { z } from "zod";
import { task } from "./brain-driver-fixture.ts";
import { Ledger } from "./ledger.ts";
import { startSession } from "./main-conversation-fixture.ts";
import { considerMessages } from "./message-runner.ts";
import { MessageWakes } from "./message-wakes.ts";
import type { ObjectiveBrain } from "./objective-runner.ts";
import { createOperatorRuntime } from "./runtime.ts";
import {
  FakeOperator,
  Inbox,
  localCallFixture,
  managerFor,
  OPERATOR_MODEL,
  runtimeDatabasePath,
} from "./runtime-fixture.ts";
import { readConversation } from "./said-elsewhere.ts";
import { recordWhatsApp } from "./whatsapp-awareness.ts";

const dm = { chat_id: "friend", chat_kind: "direct", kinds: ["message"] };
const now = () => new Date().toISOString();
const message = (id: string) => ({
  id,
  chat_id: "friend",
  from_me: false,
  kind: "text",
  text: "Lunch? " + id,
  time: now(),
});

test("a restart during the burst preserves the whole text, a restart after dispatch never replays it", async () => {
  using clock = stoppedClock();
  const path = runtimeDatabasePath();
  const runs: string[][] = [];
  const open = () => {
    const ledger = new Ledger(path);
    const wakes = new MessageWakes(ledger.database, {
      available: () => true,
      run: async (rows) => {
        runs.push(rows.map((row) => row.summary));
      },
      onError: (error) => {
        throw error;
      },
    });
    return {
      add: (id: string) =>
        recordWhatsApp(
          ledger,
          {
            key: id,
            chatKey: "friend",
            whatsappMessage: { chatId: "friend", messageId: id },
            time: now(),
            title: "Friend",
            summary: id + ".".repeat(1500),
          },
          false,
          wakes,
        ),
      close() {
        wakes.close();
        ledger.close();
      },
    };
  };
  const first = open();
  first.add("one");
  jest.advanceTimersByTime(4_000);
  first.add("two");
  first.close();
  const next = open();
  expect(next.add("one")).toBeFalse();
  jest.advanceTimersByTime(4_999);
  expect(runs).toBeEmpty();
  await clock.pass(1);
  expect(runs).toEqual([["one", "two"].map((key) => key + ".".repeat(1500))]);
  next.close();
  const last = open();
  expect(last.add("two")).toBeFalse();
  jest.advanceTimersByTime(10_000);
  last.close();
  expect(runs).toHaveLength(1);
});

function fixture(events?: FakeOperator["events"]) {
  const turns: { operator: FakeOperator; tools: OperatorToolBinding }[] = [];
  const discarded: string[] = [];
  const messageBrain: ObjectiveBrain = {
    brain: {
      async createEphemeral(id) {
        const operator = new FakeOperator(id);
        if (events) operator.events = events;
        const dispatch = operator.dispatch.bind(operator);
        operator.dispatch = async (action, context) => {
          turns.push({ operator, tools: context!.tools! });
          return dispatch(action, context);
        };
        return operator;
      },
      async discard(operator) {
        discarded.push(operator.target.threadId);
      },
    },
    model: OPERATOR_MODEL,
    web: () => ({
      tools: [{ name: "send", description: "A write", inputSchema: z.object({}) }],
      async invoke() {
        throw Error("A write reached dispatch");
      },
    }),
  };
  let id = "first";
  const whatsappRead = async (tool: string) => {
    const chat = { id: "friend", kind: "direct", name: "Ilo" };
    return tool === "search_messages" ? { chats: [chat], messages: [message(id)] } : { chats: [] };
  };
  const options = { messageBrain, whatsappRead };
  const finish = async (index: number, text?: string) => {
    const { operator, tools } = turns[index]!;
    const decided = await tools.invoke(
      "write_to_owner",
      { reason: "Observed", ...(text && { message: text }) },
      { toolCallId: "end" },
    );
    operator.emit({ kind: "completed", threadId: operator.target.threadId, eventId: "done" });
    await until(() => discarded.includes(operator.target.threadId));
    return decided;
  };
  return {
    options,
    turns,
    finish,
    discarded,
    next: (value: string) => {
      id = value;
    },
  };
}

for (const end of ["failed event", "stream error", "end of stream", "owner interruption"]) {
  test(`an accepted message survives all but an owner interruption: ${end}`, async () => {
    const wake = new AbortController();
    const text = "Try Tollan Market.";
    let submission: unknown;
    const f = fixture(async () => stream());
    async function* stream() {
      const { tools } = f.turns[0]!;
      submission = await tools.invoke(
        "write_to_owner",
        { message: text, reason: "Nearby" },
        { toolCallId: "end" },
      );
      if (end === "failed event")
        yield {
          kind: "failed" as const,
          threadId: "wake",
          eventId: "end",
          message: "lost connection",
        };
      if (end === "stream error") throw new Error("lost connection");
      if (end === "owner interruption") wake.abort();
    }
    const result = considerMessages({
      brain: f.options.messageBrain,
      runId: "wake",
      signal: wake.signal,
      messages: [{ key: "one", title: "Friend", summary: "Lunch?", time: now() }],
      conversation: { lines: [], sources: [] },
      rules: () => undefined,
      reads: { tools: [], async invoke() {} },
    });
    if (end === "owner interruption")
      await expect(result).rejects.toMatchObject({ name: "AbortError" });
    else expect(await result).toMatchObject({ message: text });
    expect(submission).toEqual({ submitted: true });
    expect(f.discarded).toEqual(["wake"]);
  });
}

async function setup() {
  const f = fixture();
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  startSession(ledger, "owner");
  const runtime = await createOperatorRuntime({
    ledger,
    operators: managerFor(new FakeOperator()),
    ...f.options,
  });
  return {
    ...f,
    runtime,
    ledger,
    receive: () => runtime.whatsappActivity(dm, now()),
    posts: () => ledger.phoneErrands.listInboxItems({ kind: "job_result" }),
    async close() {
      await runtime.close();
      ledger.close();
    },
  };
}

test("no app is needed, only reads are offered, and the next wake sees her own words", async () => {
  using clock = stoppedClock();
  const f = await setup();
  try {
    await f.receive();
    await clock.pass(5000);
    const { tools } = await until(() => f.turns[0]);
    expect(tools.tools.map((tool) => tool.name)).toContain("write_to_owner");
    for (const name of [
      "send",
      "memory_retain",
      "book",
      "buy",
      "prepare_draft",
      "spawn_agent",
      "finish_check",
    ]) {
      expect(tools.tools.some((tool) => tool.name === name)).toBeFalse();
      expect(await tools.invoke(name, {}, { toolCallId: name })).toMatchObject({ kind: "denied" });
    }
    const text = "Try Tollan Market.";
    expect(await f.finish(0, text)).toMatchObject({ submitted: true });
    await until(() => f.posts().length);
    const title = f.ledger.personaSnapshot("owner").displayName + " wrote to you.";
    expect(f.posts()).toMatchObject([{ title, lockScreenSummary: title, summary: text }]);
    const legacy = f.posts()[0]!;
    expect(legacy.job).toBeUndefined();
    const item = inboxForDisplay(f.ledger.phoneErrands.getInboxSnapshot()).items.find(
      (entry) => entry.itemId === legacy.itemId,
    )!;
    expect(item.kind).toBe("assistant_message");
    const post = f.ledger
      .replay("owner", 0)
      .events.find((event) => event.type === "AssistantTurnFinal")!;
    expect(assistantMessageSequence(item)).toBe(post.sequence);
    expect(
      await tools.invoke(
        "write_to_owner",
        { message: "Again", reason: "More" },
        { toolCallId: "again" },
      ),
    ).toMatchObject({ kind: "denied" });
    expect(readConversation(f.ledger.database, "owner").lines).toContainEqual({
      role: "assistant",
      text,
    });
    f.next("second");
    await f.receive();
    await clock.pass(5000);
    const next = await until(() => f.turns[1]);
    expect(JSON.stringify(next.operator.actions)).toContain(text);
    await f.finish(1);
    expect(f.posts()).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("switch off, own messages, self chats, excluded delivery and group mentions make no model request", async () => {
  using clock = stoppedClock();
  const f = fixture();
  const ledger = new Ledger(":memory:");
  startSession(ledger, "owner");
  let kind = "direct";
  const runtime = await createOperatorRuntime({
    ledger,
    operators: managerFor(new FakeOperator()),
    ...f.options,
    whatsappRead: async () => {
      const messages = [{ ...message(kind), from_me: kind === "mine" }];
      return {
        chats: [
          {
            id: "friend",
            name: "Ilo",
            kind: kind === "group" ? "group" : "direct",
            is_self_chat: kind === "self",
            messages,
            signals: [{ reason: "possible_mention", message_id: kind }],
          },
        ],
        messages,
      };
    },
  });
  try {
    ledger.setOwnWriting(1, false);
    await runtime.whatsappActivity(dm, now());
    ledger.setOwnWriting(2, true);
    for (kind of ["mine", "self", "group", "silent", "badge"]) {
      await runtime.whatsappActivity(
        { ...dm, chat_kind: kind === "group" ? "group" : "direct" },
        now(),
        kind === "silent" || kind === "badge" ? kind : "auto",
      );
    }
    jest.advanceTimersByTime(10_000);
    await clock.pass(1);
    expect(f.turns).toBeEmpty();
    expect(ledger.phoneErrands.listInboxItems({ kind: "whatsapp" }).length).toBe(4);
  } finally {
    await runtime.close();
    ledger.close();
  }
});

test("a typed owner turn takes priority while she is deciding", async () => {
  using clock = stoppedClock();
  const f = await setup();
  const app = await Inbox.open(`ws://127.0.0.1:${f.runtime.port}/v1/control`);
  try {
    app.socket.send(
      JSON.stringify({ type: "resume", owner: "desktop", sessionId: "owner", provider: "openai" }),
    );
    const { connectionEpoch } = await app.type("session");
    await f.receive();
    await clock.pass(5000);
    await until(() => f.turns[0]);
    app.socket.send(JSON.stringify(task("owner", connectionEpoch, "owner-asks", "Hello")));
    await until(() => f.discarded.length);
    expect(await f.finish(0, "Late")).toMatchObject({ kind: "denied" });
    expect(f.posts()).toBeEmpty();
  } finally {
    app.socket.close();
    await f.close();
  }
});

test("a call interrupts the wake, and a message during the call does not start another", async () => {
  using clock = stoppedClock();
  const f = fixture();
  const call = await localCallFixture(f.options, "brain");
  try {
    const app = await call.begin();
    await call.runtime.whatsappActivity(dm, now());
    await clock.pass(5000);
    await until(() => f.turns[0]);
    expect((await app.signal("POST")).ok).toBeTrue();
    await until(() => f.discarded.length);
    expect(await f.finish(0, "Late")).toMatchObject({ kind: "denied" });
    f.next("during");
    await call.runtime.whatsappActivity(dm, now());
    await app.signal("DELETE");
    jest.advanceTimersByTime(10_000);
    await clock.pass(1);
    expect(f.turns).toHaveLength(1);
    expect(call.ledger.phoneErrands.listInboxItems({ kind: "job_result" })).toBeEmpty();
  } finally {
    await call.close();
  }
});

test("the next call starts with the message she wrote while the owner was away", async () => {
  using clock = stoppedClock();
  const f = fixture();
  const call = await localCallFixture(f.options, "brain");
  try {
    const app = await call.begin();
    await call.runtime.whatsappActivity(dm, now());
    await clock.pass(5000);
    await until(() => f.turns[0]);
    const text = "Try Tollan Market after lunch.";
    await f.finish(0, text);
    await until(() => call.ledger.phoneErrands.listInboxItems({ kind: "job_result" }).length);
    expect((await clock.through(app.signal("POST"))).ok).toBeTrue();
    expect(JSON.stringify(call.gateway.created[0])).toContain(text);
    await clock.through(app.signal("DELETE"));
  } finally {
    await call.close();
  }
});
