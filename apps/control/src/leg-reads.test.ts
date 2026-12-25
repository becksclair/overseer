import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAIN_PROVIDER, BrainOperatorManager } from "@overseer/brain-operator";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import type {
  OperatorContract,
  OperatorEvent,
  OperatorToolBinding,
} from "@overseer/operator-contract";
import { z } from "zod";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { parseThreadId } from "./brain-transcript-store.ts";
import {
  createContextPointerToolBinding,
  createSqliteContextPointerResolvers,
} from "./context-pointer-peek.ts";
import { brainPointerIndex, refreshScopedPointers } from "./context-pointer-sources.ts";
import { Ledger } from "./ledger.ts";
import {
  beginDeletion,
  excludeTask,
  exchange,
  reset,
  saveCall,
  startSession,
} from "./main-conversation-fixture.ts";
import { linkWork } from "./main-conversation.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";

const SECRET = "marzipan submarine";
const NOTE = "It came from another session";

const MODEL = { instanceId: BRAIN_PROVIDER, model: "gpt-6.1-terra", options: [] };

let ledger: Ledger;
let fixture: ReturnType<typeof startCodexSseFixture>;
let credentialsFile: string;
let brain: BrainOperatorManager;
let operator: OperatorContract;
let prompts = 0;
let coordinator: BrainSubagentCoordinator | undefined;
const cleanups: (() => unknown)[] = [];
/** What a slow tool of the session waits for before it answers. */
let slow: () => unknown = () => "nothing";

const open = async (
  options: Partial<ConstructorParameters<typeof BrainOperatorManager>[0]> = {},
) => {
  brain = new BrainOperatorManager({
    credentialsFile,
    systemPrompt: "Be brief.",
    baseUrl: fixture.baseUrl,
    transcripts: ledger.brainTranscripts.transcripts,
    foregroundPointerIndex: (thread) => brainPointerIndex(ledger, thread, () => true),
    ...options,
  });
  operator = await brain.create("reader", 1, MODEL, "full-access");
};

beforeEach(async () => {
  ledger = new Ledger(":memory:");
  fixture = startCodexSseFixture();
  credentialsFile = await fixtureCredentials();
  slow = () => "nothing";
  startSession(ledger, "source");
  startSession(ledger, "reader");
  await open();
});
afterEach(async () => {
  await coordinator?.close();
  coordinator = undefined;
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await brain.close();
  fixture.stop();
  ledger.close();
});

const tools = (): OperatorToolBinding => {
  const sessionId = parseThreadId(operator.target.threadId).voiceSessionId;
  const pointers = createContextPointerToolBinding({
    store: ledger.contextPointers,
    currentSessionId: sessionId,
    trustTier: "owner",
    resolvers: createSqliteContextPointerResolvers({
      database: ledger.database,
      subagents: ledger.subagents,
      routineTranscripts: ledger.routineTranscripts,
    }),
  });
  const note = {
    name: "note",
    description: "Notes something",
    inputSchema: z.object({ text: z.string() }),
  };
  const helpers = coordinator?.bind({ sessionId, threadGeneration: 1, isCurrent: () => true });
  return {
    tools: [...pointers.tools, note, ...(helpers?.tools ?? [])],
    async invoke(name, args, call) {
      if (name === "note") return { kind: "noted", args, answer: await slow() };
      const owner = helpers?.tools.some((tool) => tool.name === name) ? helpers : pointers;
      return owner.invoke(name, args, call);
    },
  };
};
/** Sends a prompt and waits for the end of its run. */
async function ask(text: string, isPlain = false): Promise<OperatorEvent[]> {
  const controller = new AbortController();
  const events = await operator.events(controller.signal);
  const sent = await operator.dispatch(
    { kind: "prompt", text, commandId: `prompt-${++prompts}`, ingestionPolicy: "eligible" },
    isPlain ? undefined : { tools: tools() },
  );
  expect(sent.kind).toBe("accepted");
  const seen: OperatorEvent[] = [];
  for await (const event of events) {
    seen.push(event);
    if (event.kind === "completed" || event.kind === "failed" || event.kind === "cancelled")
      controller.abort();
  }
  return seen;
}
const said = (events: OperatorEvent[]) =>
  events.flatMap((event) => (event.kind === "assistant-text" ? [event.text] : []));
/** Has the model make a tool call that the owner's words do not spell out. */
const call = (name: string, args: Record<string, unknown>) => {
  const prompt = `Please go on (${prompts})`;
  fixture.callToolFor(prompt, name, args);
  return ask(prompt);
};

const records = (sessionId = "reader") =>
  ledger.database
    .query<{ kind: string; payload: string }, [string]>(
      "SELECT kind, payload FROM brain_transcript_entries WHERE voice_session_id = ? ORDER BY sequence",
    )
    .all(sessionId)
    .map(({ kind, payload }) => Object.assign(JSON.parse(payload), { kind }));
/** What the thread keeps of the source, apart from what the assistant said about it. */
const kept = () =>
  JSON.stringify(
    records()
      .filter(({ kind }) => kind !== "event")
      .map((record) =>
        record.message?.role === "assistant"
          ? record.message.content.filter(({ type }: { type: string }) => type !== "text")
          : record,
      ),
  );

const share = (summary = `They planned the ${SECRET}.`) => {
  const pointer = saveCall(ledger, "source", "a surprise", { summary });
  const taskId = exchange(ledger, "source", "Plan the surprise", "Done.");
  linkWork(ledger.database, { sessionId: "source", kind: "episode", refId: pointer.refId }, [
    taskId,
  ]);
  return { pointer, taskId };
};
type Shared = ReturnType<typeof share>;
const waysToHide: [string, (shared: Shared) => unknown][] = [
  ["is cleared", () => reset(ledger, "source")],
  ["is being deleted", () => beginDeletion(ledger, "reader", "source")],
  ["is deleted", () => beginDeletion(ledger, "reader", "source")()],
  ["leaves memory", () => ledger.conversation.withhold("source")],
  ["turns out to be the phone line", () => ledger.conversation.leave("source")],
  ["keeps a task out of it", ({ taskId }) => excludeTask(ledger, "source", taskId)],
];
const waysToRead: [string, (shared: Shared) => Promise<unknown>][] = [
  ["opened", ({ pointer }) => call("peek_context", { pointerId: pointer.pointerId })],
  ["found", () => call("search_pointers", { query: "surprise" })],
  ["listed", () => ask("Hello")],
];

describe.each(waysToRead)("what was %s from another session", (_way, read) => {
  test.each(waysToHide)("is gone once that session %s", async (_, hide) => {
    const shared = share();
    await read(shared);
    expect(fixture.requests.at(-1)!.unspoken).toContain(SECRET);
    expect(kept()).toContain(SECRET);

    hide(shared);
    expect(kept()).not.toContain(SECRET);
    expect(kept()).toContain(NOTE);
    await ask("And now?");
    const next = fixture.requests.at(-1)!;
    expect(next.unspoken).not.toContain(SECRET);
    expect(next.unspoken).toContain(NOTE);

    await brain.close();
    await open();
    await ask("And after a restart?");
    expect(fixture.requests.at(-1)!.unspoken).not.toContain(SECRET);
    expect(fixture.requests.at(-1)!.inputItems).toBeGreaterThan(next.inputItems);
  });
});

test("the call keeps its answer, and what she said stays", async () => {
  const { pointer } = share();
  const spoken = said(await call("peek_context", { pointerId: pointer.pointerId }));
  expect(spoken.join()).toContain(SECRET);
  reset(ledger, "source");

  const messages = records().flatMap(({ message }) => (message ? [message] : []));
  const calls = messages.flatMap(({ role, content }) =>
    role === "assistant" ? content.filter(({ type }: { type: string }) => type === "toolCall") : [],
  );
  const results = messages.filter(({ role }) => role === "toolResult");
  expect(results.map(({ toolCallId }) => toolCallId)).toEqual(calls.map(({ id }) => id));
  expect(calls[0].arguments).toEqual({});
  const answers = records().filter(({ kind }) => kind === "event");
  expect(JSON.stringify(answers)).toContain(SECRET);
  expect(JSON.stringify(messages.at(-1))).toContain(SECRET);
});

test("what later calls and reasoning may repeat goes with it, and nothing from before", async () => {
  fixture.sign();
  await call("note", { text: "Water the ferns" });
  await ask("Morning");
  const { pointer } = share();
  await call("peek_context", { pointerId: pointer.pointerId });
  await call("note", { text: `Remember the ${SECRET}` });
  await ask("Fine");
  await ask("Good");
  const before = fixture.requests.at(-1)!;
  expect(before.signedReasoning).toHaveLength(2);

  reset(ledger, "source");
  expect(kept()).not.toContain(SECRET);
  expect(kept()).toContain("Water the ferns");
  await ask("Anything else?");
  const after = fixture.requests.at(-1)!;
  expect(after.unspoken).not.toContain(SECRET);
  expect(after.unspoken).toContain("Water the ferns");
  expect(after.signedReasoning).toEqual(before.signedReasoning.slice(0, 1));
});

test("what a session read of itself, or of a third one, stays", async () => {
  startSession(ledger, "third");
  const own = saveCall(ledger, "reader", "greenhouse");
  const third = saveCall(ledger, "third", "orchard");
  await call("peek_context", { pointerId: own.pointerId });
  await call("peek_context", { pointerId: third.pointerId });
  const { pointer } = share();
  await call("peek_context", { pointerId: pointer.pointerId });
  reset(ledger, "source");
  expect(kept()).toContain("They talked about the greenhouse.");
  expect(kept()).toContain("They talked about the orchard.");
  expect(kept()).not.toContain(SECRET);
});

test("a request in flight is sent again without it, and only the second answer counts", async () => {
  const { pointer } = share();
  fixture.pause({ after: 1 });
  const asked = call("peek_context", { pointerId: pointer.pointerId });
  await fixture.paused();
  expect(fixture.requests.at(-1)!.unspoken).toContain(SECRET);
  reset(ledger, "source");
  fixture.resume();

  const events = await asked;
  expect(events.at(-1)!.kind).toBe("completed");
  expect(fixture.requests).toHaveLength(3);
  expect(fixture.requests.at(-1)!.unspoken).not.toContain(SECRET);
  expect(said(events)).toHaveLength(1);
  expect(JSON.stringify([events, records()])).not.toContain(SECRET);
});

test("an answer that was still to come does not bring it back", async () => {
  const { pointer } = share();
  await call("peek_context", { pointerId: pointer.pointerId });
  const calling = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<string>();
  slow = () => {
    calling.resolve();
    return answer.promise;
  };
  const asked = call("note", { text: `Remember the ${SECRET}` });
  await calling.promise;
  reset(ledger, "source");
  answer.resolve(`Noted the ${SECRET}`);
  await asked;
  expect(fixture.requests.at(-1)!.toolOutputs.at(-1)).toContain(NOTE);
  expect(fixture.requests.at(-1)!.unspoken).not.toContain(`Noted the ${SECRET}`);
  expect(kept()).not.toContain(`Noted the ${SECRET}`);
});

test("a prompt that waits for its turn loses what it listed", async () => {
  fixture.pause({ count: 1 });
  const first = ask("First", true);
  await fixture.paused();
  share();
  const second = ask("Second");
  while (!kept().includes(SECRET)) await Bun.sleep(1);
  reset(ledger, "source");
  fixture.resume();
  await Promise.all([first, second]);
  await ask("Third");
  for (const request of fixture.requests) expect(request.unspoken).not.toContain(SECRET);
});

const compacting = (summarize: () => Promise<string>) => ({
  compaction: {
    compactAtTokens: 1_000,
    backgroundTriggerTokens: 900,
    keepRecentTokens: 60,
    summarize,
  },
});

const summaries = () => JSON.stringify(records().filter(({ kind }) => kind === "compaction"));

describe("a summary of the conversation", () => {
  test("is written again from what remains", async () => {
    await brain.close();
    await open(compacting(async () => `She planned the ${SECRET}.`));
    const { pointer } = share();
    fixture.answerTools("I looked it up.");
    await ask("Remind me about the ferns");
    await call("peek_context", { pointerId: pointer.pointerId });
    fixture.answer(() => "Sure.");
    await ask("a ".repeat(2_000));
    await ask("b ".repeat(2_000));
    expect(summaries()).toContain(SECRET);
    expect(fixture.requests.at(-1)!.unspoken).toContain(SECRET);

    reset(ledger, "source");
    expect(kept()).not.toContain(SECRET);
    expect(summaries()).toContain("the ferns");
    expect(summaries()).toContain("I looked it up.");
    await ask("And now?");
    const next = fixture.requests.at(-1)!;
    expect(next.unspoken).toContain("the ferns");
    expect(next.unspoken).not.toContain(SECRET);
  });

  test("that is being written meanwhile is written again", async () => {
    await brain.close();
    let written = 0;
    await open(
      compacting(async () => {
        if (written++ > 0) return "She talked about ferns.";
        reset(ledger, "source");
        return `She planned the ${SECRET}.`;
      }),
    );
    const { pointer } = share();
    fixture.answerTools("I looked it up.");
    await call("peek_context", { pointerId: pointer.pointerId });
    fixture.answer(() => "Sure.");
    await ask("a ".repeat(2_000));
    await ask("b ".repeat(2_000));
    expect(written).toBeGreaterThan(1);
    expect(kept()).not.toContain(SECRET);
    expect(fixture.requests.at(-1)!.unspoken).not.toContain(SECRET);
  });
});

const withHelpers = (unavailable?: () => Promise<undefined>) => {
  const stateDirectory = mkdtempSync(join(tmpdir(), "leg-reads-"));
  const pool = new PortableMcpPool({
    grants: new PortableMcpGrants(ledger.database),
    stateStore: ledger.plugins,
    stateDirectory,
    roots: [],
  });
  cleanups.push(
    () => pool.close(),
    () => rmSync(stateDirectory, { recursive: true, force: true }),
  );
  coordinator = new BrainSubagentCoordinator({
    brain,
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory,
    pluginsRoots: [],
    resolveModel: () => MODEL,
    allowResults: () => true,
    unavailable,
  });
};
const spawn = (about: string) =>
  call("spawn_agent", { task_name: `About the ${about}`, message: `Look into the ${about}` });
const helpers = () => ledger.subagents.listForSession("reader");
/** Everything that is kept of the helpers of this session, and their pointers. */
const traces = () =>
  JSON.stringify(
    ["brain_subagents", "brain_subagent_entries", "brain_subagent_events", "brain_worker_runs"]
      .map((table) => ledger.database.query(`SELECT * FROM ${table}`).all())
      .concat(ledger.contextPointers.listPointers("reader")),
  );

describe("a helper", () => {
  test("that was told about it goes with it, also for those who read what it found", async () => {
    withHelpers();
    await spawn("ferns");
    const { pointer } = share();
    await call("peek_context", { pointerId: pointer.pointerId });
    await spawn(SECRET);
    refreshScopedPointers(ledger, "reader", 1);
    expect(helpers()).toHaveLength(2);
    const told = helpers().find(({ taskName }) => taskName.includes(SECRET))!;
    const found = ledger.contextPointers.getByRef("reader", "subagent", told.agentId)!;

    startSession(ledger, "other");
    const reader = operator;
    operator = await brain.create("other", 1, MODEL, "full-access");
    fixture.answerTools("I looked it up.");
    await call("peek_context", { pointerId: found.pointerId });
    expect(JSON.stringify(records("other"))).toContain(SECRET);

    reset(ledger, "source");
    expect(traces()).not.toContain(SECRET);
    expect(helpers().map(({ taskName }) => taskName)).toEqual(["About the ferns"]);
    expect(kept()).not.toContain(SECRET);
    expect(kept()).toContain("Look into the ferns");
    expect(JSON.stringify(records("other"))).not.toContain(SECRET);
    await ask("And now?");
    expect(fixture.requests.at(-1)!.unspoken).not.toContain(SECRET);
    operator = reader;
    await ask("And now?");
    expect(fixture.requests.at(-1)!.unspoken).not.toContain(SECRET);
  });

  test("that is told about it later goes as well", async () => {
    withHelpers();
    await spawn("ferns");
    const { agentId } = helpers()[0]!;
    const { pointer } = share();
    await call("peek_context", { pointerId: pointer.pointerId });
    await call("send_input", { target: agentId, message: `Now the ${SECRET}` });
    expect(traces()).toContain(SECRET);
    reset(ledger, "source");
    expect(helpers()).toEqual([]);
    expect(traces()).not.toContain(SECRET);
  });

  test("that is still working stops", async () => {
    withHelpers();
    const { pointer } = share();
    await call("peek_context", { pointerId: pointer.pointerId });
    fixture.pause({ after: 1 });
    const asked = spawn(SECRET);
    await fixture.paused();
    expect(fixture.requests.at(-1)!.unspoken).toContain(`Look into the ${SECRET}`);
    const { length } = fixture.requests;
    reset(ledger, "source");
    fixture.resume();
    expect((await asked).at(-1)!.kind).toBe("completed");
    expect(helpers()).toEqual([]);
    expect(traces()).not.toContain(SECRET);
    expect(kept()).not.toContain(SECRET);
    for (const request of fixture.requests.slice(length))
      expect(request.unspoken).not.toContain(SECRET);
  });

  test("does not start once it was taken back", async () => {
    let isAsked = false;
    withHelpers(async () => {
      isAsked = true;
      reset(ledger, "source");
      return undefined;
    });
    const { pointer } = share();
    await call("peek_context", { pointerId: pointer.pointerId });
    await spawn(SECRET);
    expect(isAsked).toBe(true);
    expect(helpers()).toEqual([]);
    expect(traces()).not.toContain(SECRET);
    expect(kept()).not.toContain(SECRET);
  });
});
