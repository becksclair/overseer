import { kateTextPrompt } from "@overseer/personas";
import { expect, jest, spyOn, test } from "bun:test";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { assistantMessageSequence, inboxForDisplay } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { z } from "zod";
import { task } from "./brain-driver-fixture.ts";
import { ownerLanguage } from "./card-language.ts";
import { addDiagnosticSink } from "./diagnostic-note.ts";
import { goalTexts } from "./goal-texts.ts";
import { Ledger } from "./ledger.ts";
import { exchange, startSession } from "./main-conversation-fixture.ts";
import { considerMessages } from "./message-runner.ts";
import { MessageWakes } from "./message-wakes.ts";
import { fakeSessions, PICTURE } from "./node-repl-fixture.ts";
import { OBJECTIVE_BROWSER_TOOLS } from "./objective-browser.ts";
import type { ObjectiveBrain } from "./objective-runner.ts";
import { OperatorSlot } from "./operator-slot.ts";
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
import { controlPrompts } from "./prompts/index.ts";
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

test("a restart during the burst preserves the whole text, a restart after a decision never replays it", async () => {
  using clock = stoppedClock();
  const path = runtimeDatabasePath();
  const runs: string[][] = [];
  const open = () => {
    const ledger = new Ledger(path);
    const wakes = new MessageWakes(ledger.database, {
      available: () => true,
      busy: () => false,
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
  const prompts: string[] = [];
  const messageBrain: ObjectiveBrain = {
    brain: {
      async createEphemeral(id, _model, prompt) {
        prompts.push(prompt);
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
    model: () => OPERATOR_MODEL,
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
    prompts,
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
      conversation: () => ({ lines: [], sources: [] }),
      rules: () => undefined,
      language: "en",
      reads: () => ({ tools: [], async invoke() {} }),
    });
    if (end === "owner interruption")
      await expect(result).rejects.toMatchObject({ name: "AbortError" });
    else expect(await result).toMatchObject({ message: text });
    expect(submission).toEqual({ submitted: true });
    expect(f.discarded).toEqual(["wake"]);
  });
}

test("a wake for messages has a JavaScript session of its own, which ends with it", async () => {
  const { sessions, ran, closed } = fakeSessions();
  const f = fixture();
  const result = considerMessages({
    brain: { ...f.options.messageBrain, nodeRepl: sessions },
    runId: "wake",
    signal: new AbortController().signal,
    messages: [{ key: "one", title: "Friend", summary: "Split the bill?", time: now() }],
    conversation: () => ({ lines: [], sources: [] }),
    rules: () => undefined,
    language: "es-ES",
    reads: () => ({ tools: [], async invoke() {} }),
  });
  await until(() => f.turns[0]);
  expect(f.prompts[0]).toContain("You speak Spanish with the owner in this conversation");
  expect(f.prompts[0]).toContain(kateTextPrompt("es-ES"));
  const { tools } = f.turns[0]!;
  const call = { toolCallId: "split", untrustedSources: ["whatsapp"] };
  expect(f.prompts[0]).toContain(controlPrompts("en").visitHours("browser"));
  expect(await tools.invoke("js", { code: "84 / 2" }, call)).toMatchObject({
    kind: "untrusted",
    data: { text: "42 from wake", images: [PICTURE] },
  });
  expect(closed).toEqual([]);
  await f.finish(0, "Your half is €42.");
  expect(await result).toMatchObject({ message: "Your half is €42." });
  expect(ran).toEqual(["wake"]);
  expect(closed).toEqual(["wake"]);
});

async function setup(path = ":memory:", driver: "brain" | "t3" = "brain") {
  const f = fixture();
  const ledger = new Ledger(path);
  const primary = new FakeOperator();
  const whatsapp = { enabled: true };
  ledger.operatorDriver = driver;
  if (!ledger.currentSessionConnection("owner")) startSession(ledger, "owner");
  const runtime = await createOperatorRuntime({
    ledger,
    operators: managerFor(primary),
    whatsappEnabled: () => whatsapp.enabled,
    ...f.options,
  });
  return {
    ...f,
    primary,
    whatsapp,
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

test.each([
  ["the one used last", { change: undefined, goesTo: "owner", language: "en" }],
  [
    "also one from the archive",
    { change: "kind = 'archived_session'", goesTo: "owner", language: "en" },
  ],
  [
    "the next one if that left memory",
    { change: "withheld = 1", goesTo: "opened later", language: "es-ES" },
  ],
] as const)(
  "her own post goes to the conversation whose language notices have: %s",
  async (_, { change, goesTo, language }) => {
    using clock = stoppedClock();
    const f = await setup();
    const { ledger } = f;
    try {
      startSession(ledger, "opened later", { persona: "marta" });
      exchange(ledger, "opened later", "¿Limones?", "Dos.");
      await clock.pass(1000);
      exchange(ledger, "owner", "Lemons?", "Two.");
      if (change)
        ledger.database.run(`UPDATE conversation_legs SET ${change} WHERE session_id = 'owner'`);
      expect(ownerLanguage(ledger)).toBe(language);

      await f.receive();
      await clock.pass(5000);
      await until(() => f.turns[0]);
      const text = "Try Tollan Market.";
      await f.finish(0, text);
      await until(() => f.posts().length);
      const holders = ["owner", "opened later"].filter((id) =>
        ledger
          .replay(id, 0)
          .events.some(
            (event) => event.type === "AssistantTurnFinal" && event.payload.text === text,
          ),
      );
      expect(holders).toEqual([goesTo]);
    } finally {
      await f.close();
    }
  },
);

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

test("a call cancels the active suggestion but keeps later messages that were waiting before the call", async () => {
  using clock = stoppedClock();
  const f = fixture();
  const call = await localCallFixture(f.options, "brain");
  try {
    const app = await call.begin();
    await call.runtime.whatsappActivity(dm, now());
    await clock.pass(5000);
    await until(() => f.turns[0]);
    f.next("waiting");
    await call.runtime.whatsappActivity(dm, now());
    expect((await app.signal("POST")).ok).toBeTrue();
    await until(() => f.discarded.length);
    expect(await f.finish(0, "Late")).toMatchObject({ kind: "denied" });
    f.next("during");
    await call.runtime.whatsappActivity(dm, now());
    await clock.pass(5000);
    expect(f.turns).toHaveLength(1);
    await app.signal("DELETE");
    const next = await clock.until(() => f.turns[1]);
    const prompt = JSON.stringify(next.operator.actions);
    expect(prompt).toContain("Lunch? waiting");
    expect(prompt).not.toContain("Lunch? during");
    expect(prompt).not.toContain("Lunch? first");
    await f.finish(1);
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

test("a message during a typed task waits for the lane, and a later disconnect cannot veto the post", async () => {
  using clock = stoppedClock();
  const f = await setup(":memory:", "t3");
  const app = await Inbox.open(`ws://127.0.0.1:${f.runtime.port}/v1/control`);
  try {
    app.socket.send(
      JSON.stringify({ type: "resume", owner: "desktop", sessionId: "owner", provider: "openai" }),
    );
    const { connectionEpoch } = await app.type("session");
    app.socket.send(JSON.stringify(task("owner", connectionEpoch, "owner-asks", "Hello")));
    await clock.until(() => f.primary.actions.length);
    await f.receive();
    await clock.pass(5000);
    expect(f.turns).toBeEmpty();
    f.primary.emit({
      kind: "assistant-text",
      threadId: f.primary.target.threadId,
      eventId: "reply",
      messageID: "final",
      text: "Hello.",
      finalized: true,
    });
    f.primary.emit({ kind: "completed", threadId: f.primary.target.threadId, eventId: "done" });
    await clock.until(() => f.turns.length);
    f.whatsapp.enabled = false;
    await f.finish(0, "Try Tollan Market.");
    await until(() => f.posts().length);
    expect(f.posts()).toHaveLength(1);
  } finally {
    app.socket.close();
    await f.close();
  }
});

test("a restart mid-turn rereads the conversation and time, and posts once across another restart", async () => {
  using clock = stoppedClock();
  const path = runtimeDatabasePath();
  const first = await setup(path);
  await first.receive();
  await clock.pass(5000);
  const original = await until(() => first.turns[0]);
  const prompt = (turn: typeof original) => {
    const action = turn.operator.actions[0]!;
    if (action.kind !== "prompt") throw Error("Expected a prompt");
    return JSON.parse(action.background!);
  };
  const time = prompt(original).now;
  await first.close();
  const next = await setup(path);
  try {
    const { connectionEpoch } = next.ledger.currentSessionConnection("owner")!;
    next.ledger.appendEvent("owner", connectionEpoch, {
      type: "AssistantTurnFinal",
      source: "system",
      ingestionPolicy: "eligible",
      eventId: "changed",
      payload: { turnId: "changed", text: "The café moved." },
    });
    jest.setSystemTime(Date.now() + 60_000);
    jest.advanceTimersByTime(30_000);
    await clock.pass(1);
    const retry = await until(() => next.turns[0]);
    expect(prompt(retry).now).not.toEqual(time);
    expect(JSON.stringify(prompt(retry).conversation)).toContain("The café moved.");
    await next.finish(0, "Try Tollan Market.");
    await until(() => next.posts().length);
  } finally {
    await next.close();
  }
  const last = await setup(path);
  try {
    await last.receive();
    jest.advanceTimersByTime(60_000);
    await clock.pass(1);
    expect(last.turns).toBeEmpty();
    expect(last.posts()).toHaveLength(1);
  } finally {
    await last.close();
  }
});

test("a failed provider gets one retry, then only diagnostics, and a later burst still runs", async () => {
  using clock = stoppedClock();
  const f = await setup();
  const seen: string[] = [];
  const stop = addDiagnosticSink({ record: (type) => seen.push(type), protect() {} });
  try {
    await f.receive();
    await clock.pass(5000);
    for (const index of [0, 1]) {
      const { operator } = await until(() => f.turns[index]);
      operator.emit({
        kind: "failed",
        threadId: operator.target.threadId,
        eventId: "failed",
        message: "provider down",
      });
      await until(() => seen.filter((type) => type === "message_wake.failed").length === index + 1);
      jest.advanceTimersByTime(29_999);
      expect(f.turns).toHaveLength(index + 1);
      await clock.pass(1);
    }
    expect(seen).toContain("message_wake.exhausted");
    expect(f.posts()).toBeEmpty();
    f.next("another");
    await f.receive();
    await clock.pass(5000);
    await until(() => f.turns[2]);
    expect(JSON.stringify(f.turns[2]!.operator.actions)).toContain("Lunch? another");
    await f.finish(2);
    expect(f.turns).toHaveLength(3);
  } finally {
    stop();
    await f.close();
  }
});

test("a stalled wake times out and releases a later burst after the single retry", async () => {
  using clock = stoppedClock();
  const f = await setup();
  try {
    await f.receive();
    await clock.pass(5000);
    await until(() => f.turns[0]);
    f.next("another");
    await f.receive();
    jest.advanceTimersByTime(180_000);
    await clock.pass(1);
    await until(() => f.discarded.length);
    jest.advanceTimersByTime(30_000);
    await clock.pass(1);
    await until(() => f.turns[1]);
    expect(JSON.stringify(f.turns[1]!.operator.actions)).not.toContain("Lunch? another");
    await f.finish(1);
    await clock.pass(1);
    await until(() => f.turns[2]);
    expect(JSON.stringify(f.turns[2]!.operator.actions)).toContain("Lunch? another");
    await f.finish(2);
  } finally {
    await f.close();
  }
});

test("if saving the notice fails the turn rolls back and the burst survives", async () => {
  using clock = stoppedClock();
  const f = await setup();
  const db = f.ledger.database;
  try {
    await f.receive();
    await clock.pass(5000);
    await until(() => f.turns[0]);
    db.exec(`CREATE TEMP TRIGGER reject_notice BEFORE INSERT ON phone_inbox_items
      WHEN NEW.kind = 'job_result' BEGIN SELECT RAISE(ABORT, 'no space'); END`);
    const text = "Try Tollan Market.";
    await f.finish(0, text);
    await clock.pass(1);
    expect(f.posts()).toBeEmpty();
    const turns = () =>
      readConversation(db, "owner").lines.filter(
        (line) => line.role === "assistant" && line.text === text,
      );
    expect(turns()).toBeEmpty();
    db.exec("DROP TRIGGER reject_notice");
    jest.advanceTimersByTime(30_000);
    await clock.pass(1);
    await until(() => f.turns[1]);
    await f.finish(1, text);
    await until(() => f.posts().length);
    expect(turns()).toHaveLength(1);
    expect(f.posts()).toHaveLength(1);
  } finally {
    await f.close();
  }
});

for (const stage of ["reading the calendar", "opening the thread"]) {
  test(`the time limit includes a stall while ${stage}`, async () => {
    using clock = stoppedClock();
    const started = Promise.withResolvers<void>();
    const stall = () => {
      started.resolve();
      return new Promise<never>(() => {});
    };
    const f = fixture();
    if (stage === "opening the thread") f.options.messageBrain.brain.createEphemeral = stall;
    const wake = considerMessages({
      brain: f.options.messageBrain,
      runId: "wake",
      signal: new AbortController().signal,
      messages: [{ key: "one", title: "Friend", summary: "Lunch?", time: now() }],
      conversation: () => ({ lines: [], sources: [] }),
      rules: () => undefined,
      language: "en",
      reads: () => ({
        tools:
          stage === "reading the calendar"
            ? [{ name: "read_phone_calendar", description: "Calendar", inputSchema: z.object({}) }]
            : [],
        invoke: stall,
      }),
    });
    await clock.through(started.promise);
    const rejected = expect(wake).rejects.toMatchObject({ name: "TimeoutError" });
    jest.advanceTimersByTime(180_000);
    await rejected;
    expect(f.turns).toBeEmpty();
  });
}

test("a worker taking the lane after dispatch cannot veto the accepted message", async () => {
  using clock = stoppedClock();
  const restore = spyOn(OperatorSlot.prototype, "restore");
  const f = await setup();
  const work = restore.mock.contexts[0] as typeof OperatorSlot.prototype;
  restore.mockRestore();
  try {
    await f.receive();
    await clock.pass(5000);
    await until(() => f.turns[0]);
    const release = work.beginWriting("owner");
    try {
      await f.finish(0, "Try Tollan Market.");
      await until(() => f.posts().length);
      expect(f.posts()).toHaveLength(1);
    } finally {
      release();
    }
  } finally {
    await f.close();
  }
});

test("she sees current checks and recent words even with conflicting installed tool names", async () => {
  using clock = stoppedClock();
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  startSession(ledger, "owner");
  const f = fixture();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const conflicts = ["public_web_search", "find_nearby_place", "write_to_owner", "finish_check"];
  let invoked = false;
  const runtime = await createOperatorRuntime({
    ledger,
    operators: managerFor(new FakeOperator()),
    ...f.options,
    objectiveRunner: {
      offers: () => [],
      async run() {
        started.resolve();
        await finish.promise;
        return { outcome: "completed", saw: "No news.", sources: [] };
      },
    },
    ownerConnections: () => [
      {
        tools: conflicts.map((name) => ({
          name,
          description: "Installed",
          inputSchema: z.object({}),
        })),
        async invoke() {
          invoked = true;
        },
      },
    ],
  });
  try {
    const turn = {
      sessionId: "owner",
      id: exchange(
        ledger,
        "owner",
        "Check for a new invitation.",
        "I told you about Tollan Market.",
      ),
    };
    const made = ledger.objectives.create(
      {
        title: "Lunch plans",
        goal: "Follow the invitations.",
        next: { kind: "wake" },
        seenOpen: [],
      },
      { by: "kate", sources: [], turn },
    );
    if (!made.ok) throw new Error(made.reason);
    await clock.through(started.promise);
    await runtime.whatsappActivity(dm, now());
    await clock.pass(5000);
    const { operator, tools } = await until(() => f.turns[0]);
    const action = operator.actions[0]!;
    if (action.kind !== "prompt") throw Error("Expected a prompt");
    const background = JSON.parse(action.background!);
    expect(background.objectivesBeingCheckedNow).toEqual([
      { title: "Lunch plans", goal: "Follow the invitations." },
    ]);
    expect(JSON.stringify(background.conversation)).toContain("I told you about Tollan Market.");
    expect(
      tools.tools.filter(({ name }) => conflicts.includes(name)).map(({ name }) => name),
    ).toEqual(["write_to_owner"]);
    expect(await f.finish(0)).toEqual({ submitted: true });
    expect(invoked).toBeFalse();
    finish.resolve();
    await clock.until(() => ledger.objectives.read(made.objective.id)?.lastCheck);
  } finally {
    finish.resolve();
    await runtime.close();
    ledger.close();
  }
});

test("a goal that cannot be checked says so in the language of its chat", async () => {
  using clock = stoppedClock();
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  startSession(ledger, "owner", { persona: "marta" });
  const f = fixture();
  const runtime = await createOperatorRuntime({
    ledger,
    operators: managerFor(new FakeOperator()),
    ...f.options,
    objectiveBrain: {
      ...f.options.messageBrain,
      brain: {
        createEphemeral: async () => {
          throw new Error("No provider");
        },
        discard: async () => {},
      },
    },
  });
  try {
    const turn = { sessionId: "owner", id: exchange(ledger, "owner", "Míralo.", "Lo miro.") };
    const often = { every: { minutes: 60 }, next: { kind: "wake" as const } };
    const made = ledger.objectives.create(
      { title: "Entradas", goal: "Dos entradas", ...often, seenOpen: [] },
      { by: "kate", sources: [], turn },
    );
    if (!made.ok) throw new Error(made.reason);
    const alerts = () => ledger.phoneErrands.listInboxItems({ kind: "job_result" });
    await clock.skip(2 * 60 * 60_000);
    expect(alerts()[0]!.summary).toContain(goalTexts("es-ES").checksFailed);
  } finally {
    await runtime.close();
    ledger.close();
  }
});

test("an owner question about checkout leaves incoming messages free to run but never to buy or settle", async () => {
  using clock = stoppedClock();
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  startSession(ledger, "owner");
  const f = fixture();
  let called = false;
  const runtime = await createOperatorRuntime({
    ledger,
    operators: managerFor(new FakeOperator()),
    ...f.options,
    objectiveBrain: {
      ...f.options.messageBrain,
      browse: {
        async session() {
          called = true;
          throw new Error("Message reached checkout");
        },
      },
    },
    ownerConnections: () => [
      {
        tools: OBJECTIVE_BROWSER_TOOLS.map((name) => ({
          name,
          description: "Installed",
          inputSchema: z.object({}),
        })),
        async invoke() {
          called = true;
        },
      },
    ],
  });
  try {
    const store = ledger.objectives;
    const author = {
      by: "kate" as const,
      sources: [],
      turn: {
        sessionId: "owner",
        id: exchange(ledger, "owner", "Buy two for the show.", "I will."),
      },
    };
    const next = { kind: "waiting" as const, for: "owner" as const, text: "Please sign in." };
    const made = store.create({ title: "Tickets", goal: "Two seats", next, seenOpen: [] }, author);
    if (!made.ok) throw new Error(made.reason);
    const { id, revision } = made.objective;
    const allowed = store.allowPurchase(
      id,
      {
        expectedRevision: revision,
        terms: {
          what: "Tickets",
          quantity: 2,
          sellers: ["Stage"],
          currency: "EUR",
          maxTotal: 90,
          expires: "2099-12-01T10:00:00Z",
        },
      },
      author,
    );
    if (!allowed.ok) throw new Error(allowed.reason);
    const order = {
      shop: "Stage",
      items: [{ name: "Tickets", quantity: 2 }],
      total: 88,
      currency: "EUR",
    };
    expect(store.purchases.permission(allowed.objective)).toBeDefined();
    for (const index of [0, 1]) {
      if (index === 1) {
        expect(
          store.purchases.claim(allowed.objective, order, new AbortController().signal).kind,
        ).toBe("claimed");
        f.next("second");
      }
      await runtime.whatsappActivity(dm, now());
      await clock.pass(5000);
      const { tools } = await until(() => f.turns[index]);
      for (const name of OBJECTIVE_BROWSER_TOOLS) {
        expect(tools.tools.some((tool) => tool.name === name)).toBeFalse();
        expect(
          await tools.invoke(
            name,
            { order, ref: "a1", matches: true, outcome: "bought" },
            { toolCallId: name },
          ),
        ).toMatchObject({ kind: "denied" });
      }
      expect(await f.finish(index)).toEqual({ submitted: true });
      expect(store.read(id)?.waitingFor?.text).toBe(next.text);
      expect(store.purchases.attempt(id)?.state).toBe(index === 0 ? undefined : "checking");
      expect(called).toBeFalse();
    }
  } finally {
    await runtime.close();
    ledger.close();
  }
});
