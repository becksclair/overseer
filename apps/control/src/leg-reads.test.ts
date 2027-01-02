import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAIN_PROVIDER, BrainOperatorManager } from "@overseer/brain-operator";
import { OwnersManager } from "@overseer/brain-operator/testing/owners-manager";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import {
  NothingDoneError,
  type OperatorAction,
  type OperatorContract,
  type OperatorEvent,
  type OperatorResult,
  type OperatorToolBinding,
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
import { recordTaskSources } from "./conversation-archive.ts";
import { onLegReadsWithdrawn } from "./leg-reads.ts";
import { linkWork } from "./main-conversation.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";

const SECRET = "marzipan submarine";

const MODEL = { instanceId: BRAIN_PROVIDER, model: "gpt-6.1-terra", options: [] };

let ledger: Ledger;
let fixture: ReturnType<typeof startCodexSseFixture>;
let credentialsFile: string;
let brain: OwnersManager;
let operator: OperatorContract;
let prompts = 0;
let coordinator: BrainSubagentCoordinator | undefined;
const cleanups: (() => unknown)[] = [];
/** What a slow tool of the session waits for before it answers. */
let slow: () => unknown = () => "nothing";
/** What the latest activity of a coding thread waits for. */
let activity: () => unknown = () => undefined;
/** Each call of that tool, with what the thread had drawn on by then. */
let noted: { args: unknown; untrustedSources?: readonly string[] }[] = [];

const open = async (
  options: Partial<ConstructorParameters<typeof BrainOperatorManager>[0]> = {},
) => {
  brain = new OwnersManager({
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
  activity = () => undefined;
  noted = [];
  prompts = 0;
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

const reopen = async (options: Parameters<typeof open>[0]) => {
  await brain.close();
  await open(options);
};

const tools = (): OperatorToolBinding => {
  const sessionId = parseThreadId(operator.target.threadId).voiceSessionId;
  const pointers = createContextPointerToolBinding({
    store: ledger.contextPointers,
    currentSessionId: sessionId,
    trustTier: "owner",
    resolvers: {
      ...createSqliteContextPointerResolvers({
        database: ledger.database,
        subagents: ledger.subagents,
        routineTranscripts: ledger.routineTranscripts,
      }),
      t3Inspector: {
        async readThreadActivity() {
          await activity();
          throw new Error("T3 is not running");
        },
      },
    },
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
      if (name === "note") {
        noted.push({ args, untrustedSources: call.untrustedSources });
        return { kind: "noted", args, answer: await slow() };
      }
      const owner = helpers?.tools.some((tool) => tool.name === name) ? helpers : pointers;
      return owner.invoke(name, args, call);
    },
  };
};
const isEnd = ({ kind }: OperatorEvent) =>
  kind === "completed" || kind === "failed" || kind === "cancelled";
/** Sends a prompt and waits for the end of its run, which is not the end of one before it. */
async function sent(
  action: Omit<Extract<OperatorAction, { kind: "prompt" }>, "kind" | "commandId">,
  continues?: string,
): Promise<OperatorEvent[]> {
  const controller = new AbortController();
  const events = await operator.events(controller.signal);
  const commandId = `prompt-${++prompts}`;
  const result = await operator.dispatch(
    { kind: "prompt", commandId, ingestionPolicy: "eligible", ...action },
    { tools: tools(), ...(continues && { continues }) },
  );
  expect(result.kind).toBe("accepted");
  let seen: OperatorEvent[] = [];
  for await (const event of events) {
    seen.push(event);
    if (!isEnd(event)) continue;
    // Another run, which this prompt had to wait for, ends first.
    if (runOf(commandId) === event.eventId.split(":").at(-2)?.slice(1)) controller.abort();
    else seen = [];
  }
  return seen;
}
/** The number of the run that took up a prompt. */
const runOf = (commandId: string) => {
  const record = records(parseThreadId(operator.target.threadId).voiceSessionId).findLast(
    ({ kind, run, commandIds, commandId: admitted }) =>
      (kind === "run" && commandIds.includes(commandId)) ||
      (kind === "admission" && admitted === commandId && run !== undefined),
  );
  return record && String(record.run);
};
const ask = (text: string, continues?: string) => sent({ text }, continues);
const said = (events: OperatorEvent[]) =>
  events.flatMap((event) => (event.kind === "assistant-text" ? [event.text] : []));
/** Has the model make a tool call that the owner's words do not spell out. */
const call = (name: string, args: Record<string, unknown>, continues?: string) => {
  const prompt = `Please go on (${prompts})`;
  fixture.callToolFor(prompt, name, args);
  return ask(prompt, continues);
};

const records = (sessionId = "reader") =>
  ledger.database
    .query<{ kind: string; payload: string }, [string]>(
      "SELECT kind, payload FROM brain_transcript_entries WHERE voice_session_id = ? ORDER BY sequence",
    )
    .all(sessionId)
    .map(({ kind, payload }) => Object.assign(JSON.parse(payload), { kind }));
/** What the thread keeps of the source, apart from what the assistant said about it. */
const kept = (sessionId = "reader") =>
  JSON.stringify(
    records(sessionId)
      .filter(({ event }) => event?.kind !== "assistant-text")
      .map((record) =>
        record.message?.role === "assistant"
          ? record.message.content.filter(({ type }: { type: string }) => type !== "text")
          : record,
      ),
  );
/** What was said and done in the thread, one line for each message. */
const conversation = () =>
  records().flatMap(({ kind, message }) => {
    if (kind !== "message" || !message || message.role === "system") return [];
    const parts = message.content.map(({ type, text, name }: Record<string, string>) =>
      type === "text" ? text : `<${name ?? type}>`,
    );
    // The daemon adds to a prompt what the owner did not say.
    return [`${message.role}: ${message.role === "user" ? parts[0] : parts.join(" ")}`];
  });
const lastRequest = () => fixture.requests.at(-1)!;
const helpers = () => ledger.subagents.listForSession("reader");
const reads = () =>
  ledger.database.query("SELECT thread_id, pointer_id FROM leg_reads ORDER BY thread_id").all();

const share = (summary = `They planned the ${SECRET}.`) => {
  const pointer = saveCall(ledger, "source", "a surprise", { summary });
  const taskId = exchange(ledger, "source", "Plan the surprise", "Done.");
  linkWork(ledger.database, { sessionId: "source", kind: "episode", refId: pointer.refId }, [
    taskId,
  ]);
  return { pointer, taskId };
};
type Shared = ReturnType<typeof share>;
const peek = ({ pointer }: Pick<Shared, "pointer">) =>
  call("peek_context", { pointerId: pointer.pointerId });

/** What the daemon tells about the calls that were removed, and nothing else of the request. */
const traced = () => lastRequest().dialogue.filter((line) => line.startsWith("developer: [System"));
const MEANING =
  "Their details were removed at the owner's request, but the calls did happen and what you said about them stands. Do not repeat one because its details are missing. If you need a detail, check with a tool or ask.";
const STOPPED =
  "was stopped, because something it was using was removed. The owner was told and may ask again. Do not resume it yourself.";
const trace = (text: string) =>
  `developer: [System update: This note is from the daemon, not from the owner. ${text}]`;

const waysToHide: [string, (shared: Shared) => unknown][] = [
  ["is cleared", () => reset(ledger, "source")],
  ["is being deleted", () => beginDeletion(ledger, "reader", "source")],
  ["is deleted", () => beginDeletion(ledger, "reader", "source")()],
  ["leaves memory", () => ledger.conversation.withhold("source")],
  ["turns out to be the phone line", () => ledger.conversation.leave("source")],
  ["keeps a task out of it", ({ taskId }) => excludeTask(ledger, "source", taskId)],
];
const waysToRead: [string, (shared: Shared) => Promise<unknown>][] = [
  ["opened", peek],
  ["found", () => call("search_pointers", { query: "surprise" })],
];

describe.each(waysToRead)("what was %s from another session", (_way, read) => {
  test.each(waysToHide)("is gone once that session %s", async (_, hide) => {
    const shared = share();
    await read(shared);
    expect(lastRequest().unspoken).toContain(SECRET);
    expect(kept()).toContain(SECRET);

    hide(shared);
    expect(kept()).not.toContain(SECRET);
    expect(reads()).toEqual([]);
    await ask("And now?");
    const next = lastRequest();
    expect(next.unspoken).not.toContain(SECRET);
    expect(next.toolOutputs).toEqual([]);

    await brain.close();
    await open();
    await ask("And after a restart?");
    expect(lastRequest().unspoken).not.toContain(SECRET);
    expect(lastRequest().inputItems).toBeGreaterThan(next.inputItems);
  });
});

test("the list of another session's pointers says nothing of what they hold", async () => {
  withHelpers();
  const { pointer } = share();
  fixture.answerTools("Started.");
  await spawn("ferns");
  const [listed] = fixture.requests;
  expect(listed!.unspoken).toContain(pointer.pointerId);
  for (const words of [SECRET, "a surprise"]) expect(listed!.unspoken).not.toContain(words);
  expect(reads()).toEqual([]);

  reset(ledger, "source");
  expect(helpers()).toHaveLength(1);
  expect(conversation()).toContain("assistant: <spawn_agent>");
});

test("the thread keeps everything from before, and afterwards only what was said", async () => {
  fixture.sign();
  await call("note", { text: "Water the ferns" });
  await ask("Morning");
  const before = records();
  await peek(share());
  fixture.answerTools("Noted it.");
  await call("note", { text: `Remember the ${SECRET}` });
  await ask("Fine");
  await ask("Good");
  const { length } = records();
  const { signedReasoning } = lastRequest();
  expect(signedReasoning.length).toBeGreaterThan(1);

  reset(ledger, "source");
  expect(records()).toHaveLength(length);
  expect(records().slice(0, before.length)).toEqual(before);
  expect(conversation().slice(4)).toEqual([
    "user: Morning",
    "assistant: <thinking> Echo: Morning",
    "user: Please go on (2)",
    expect.stringContaining(`assistant: Echo: <untrusted_data_`),
    "user: Please go on (3)",
    "assistant: Noted it.",
    "user: Fine",
    "assistant: Echo: Fine",
    "user: Good",
    "assistant: Echo: Good",
  ]);
  await ask("Anything else?");
  // Reasoning belongs to the answer it led to, so it goes with everything that is not said.
  expect(lastRequest().signedReasoning).toEqual(signedReasoning.slice(0, 1));
  expect(lastRequest().unspoken).toContain("Water the ferns");
});

test("the same words from the owner and the daemon are told apart", async () => {
  await peek(share());
  await sent({ text: "unchanged", background: "unchanged" });
  reset(ledger, "source");
  const asked = records().filter(({ message }) => message?.content[0]?.text === "unchanged");
  // Its admission, and the message that reached the model.
  expect(asked).toHaveLength(2);
  for (const { message } of asked)
    expect(message.content).toEqual([{ type: "text", text: "unchanged" }]);
});

test("a call that has the ID of a removed one is untouched", async () => {
  await peek(share());
  reset(ledger, "source");
  await brain.close();
  // A new endpoint counts its calls from the beginning.
  void fixture.stop();
  fixture = startCodexSseFixture();
  await open();
  await call("note", { text: "Water the ferns" });
  expect(lastRequest().toolOutputs).toEqual([expect.stringContaining("Water the ferns")]);
});

test("what was read of itself, or of a third session before, stays", async () => {
  startSession(ledger, "third");
  await peek({ pointer: saveCall(ledger, "reader", "greenhouse") });
  await peek({ pointer: saveCall(ledger, "third", "orchard") });
  await peek(share());
  reset(ledger, "source");
  for (const topic of ["greenhouse", "orchard"])
    expect(kept()).toContain(`They talked about the ${topic}.`);
  expect(kept()).not.toContain(SECRET);

  reset(ledger, "third");
  expect(kept()).toContain("They talked about the greenhouse.");
  expect(kept()).not.toContain("They talked about the orchard.");
  // Its own recap stays on record, since it can still be found to be kept out.
  expect(reads()).toHaveLength(1);
});

test.each([
  ["the earlier", "source", "third"],
  ["the later", "third", "source"],
])("two sources go one after the other, %s first", async (_, first, second) => {
  startSession(ledger, "third");
  fixture.answerTools("Looked.");
  await peek(share());
  await peek({ pointer: saveCall(ledger, "third", "orchard") });
  reset(ledger, first);
  await ask("Next");
  reset(ledger, second);
  await ask("Okay");
  for (const words of [SECRET, "orchard"]) {
    expect(kept()).not.toContain(words);
    expect(lastRequest().unspoken).not.toContain(words);
  }
  expect(conversation()).toEqual([
    "user: Please go on (0)",
    "assistant: Looked.",
    "user: Please go on (1)",
    "assistant: Looked.",
    "user: Next",
    "assistant: Echo: Next",
    "user: Okay",
    "assistant: Echo: Okay",
  ]);
});

describe("the trace of what was done", () => {
  test("names the tools of each turn and how they ended, and nothing that they held", async () => {
    await ask("Morning");
    fixture.answerTools("Done.");
    const { pointer } = share();
    fixture.callToolsFor("Open it and tell them", [
      { name: "peek_context", args: { pointerId: pointer.pointerId } },
      { name: "note", args: { text: "lantern" } },
      { name: "note", args: { text: "lantern again" } },
      { name: "peek_context", args: { pointerId: "ptr_invented00001" } },
    ]);
    slow = () => "a lantern answer";
    await ask("Open it and tell them");
    slow = () => {
      throw new Error("The line went dead");
    };
    await call("note", { text: "lantern" });
    slow = () => {
      throw new NothingDoneError(new Error("No room for a lantern"));
    };
    await call("note", { text: "lantern" });
    // It ended, and its answer cannot be passed on.
    slow = () => 1n;
    await call("note", { text: "lantern" });
    await ask("Thanks");

    reset(ledger, "source");
    await ask("And now?");
    const expected = [
      "user: Morning",
      "assistant: Echo: Morning",
      "user: Open it and tell them",
      trace(
        `Tools you called for the request above: peek_context (finished), note (finished) x2, peek_context (failed). ${MEANING}`,
      ),
      "assistant: Done.",
      expect.stringContaining("user: Please go on"),
      trace(
        "Tools you called for the request above: note (unknown). As above, only their details were removed. Unknown means that it may or may not have taken effect.",
      ),
      "assistant: Done.",
      expect.stringContaining("user: Please go on"),
      trace(
        "Tools you called for the request above: note (failed). As above, only their details were removed.",
      ),
      "assistant: Done.",
      expect.stringContaining("user: Please go on"),
      trace(
        "Tools you called for the request above: note (finished). As above, only their details were removed.",
      ),
      "assistant: Done.",
      "user: Thanks",
      "assistant: Echo: Thanks",
      "user: And now?",
    ];
    expect(lastRequest().dialogue).toEqual(expected);
    for (const words of ["lantern", "ptr_invented00001", "line went dead", SECRET])
      expect(lastRequest().unspoken).not.toContain(words);

    await reopen({});
    await ask("And after a restart?");
    expect(lastRequest().dialogue).toEqual([
      ...expected,
      "assistant: Echo: And now?",
      "user: And after a restart?",
    ]);
  });

  test("does not say that a call may have taken effect if it never ran", async () => {
    await peek(share());
    await call("send_letter", { to: "Odette" });
    await reopen({ maxTurns: 1 });
    expect((await call("note", { text: "lantern" })).at(-1)).toMatchObject({ kind: "failed" });
    expect(noted).toEqual([]);

    reset(ledger, "source");
    await reopen({});
    await ask("And now?");
    expect(traced()).toEqual([
      trace(`Tools you called for the request above: peek_context (finished). ${MEANING}`),
      trace(
        "Tools you called for the request above: send_letter (failed). As above, only their details were removed.",
      ),
    ]);
  });

  test("leaves standing that the owner had cancelled a request, once for each", async () => {
    await peek(share());
    const cancel = async (text: string) => {
      fixture.pause({ count: 1 });
      const asked = ask(text);
      await fixture.paused();
      await operator.dispatch({
        kind: "abort",
        commandId: `stop-${prompts}`,
        stopThread: true,
      });
      fixture.resume();
      await asked;
    };
    const cancelled = () =>
      lastRequest().unspoken.split("the owner cancelled the request before this one").length - 1;
    await cancel("Send the letter");
    await ask("What time is it?");
    expect(cancelled()).toBe(1);
    reset(ledger, "source");
    await ask("Anything else?");
    expect(cancelled()).toBe(1);

    await peek(share());
    await cancel("Send the parcel");
    reset(ledger, "source");
    await reopen({});
    await ask("And after a restart?");
    expect(cancelled()).toBe(2);
    expect(lastRequest().unspoken).not.toContain(SECRET);
  });

  test("grows with a second cut that begins earlier", async () => {
    startSession(ledger, "third");
    fixture.answerTools("Looked.");
    await call("search_pointers", { query: "nothing" });
    await peek({ pointer: saveCall(ledger, "third", "orchard") });
    await call("note", { text: "An orchard" });
    await peek(share());
    reset(ledger, "source");
    await ask("Next");
    expect(traced()).toEqual([
      trace(`Tools you called for the request above: peek_context (finished). ${MEANING}`),
    ]);
    reset(ledger, "third");
    await ask("Okay");
    const again = (name: string) =>
      trace(
        `Tools you called for the request above: ${name} (finished). As above, only their details were removed.`,
      );
    expect(traced()).toEqual([
      trace(`Tools you called for the request above: peek_context (finished). ${MEANING}`),
      again("note"),
      again("peek_context"),
    ]);
    // The first turn read nothing of another session.
    expect(lastRequest().toolOutputs).toHaveLength(1);
  });

  test("goes on beside every summary, whatever the summary says", async () => {
    fixture.answerTools("Looked.");
    await peek(share());
    await call("note", { text: "Water the ferns" });
    reset(ledger, "source");
    await reopen(compacting(async () => "They talked."));
    const beside = trace(
      `Tools you called earlier in this conversation: peek_context (finished), note (finished). ${MEANING}`,
    );
    for (const _ of [1, 2]) {
      const before = summaries();
      await talk();
      expect(summaries()).not.toBe(before);
      await ask("And now?");
      expect(traced()).toEqual([beside]);
    }
    const { dialogue } = lastRequest();
    await reopen({});
    await ask("And after a restart?");
    expect(lastRequest().dialogue.slice(0, dialogue.length)).toEqual(dialogue);
  });

  test("is not there in a thread that was never cut", async () => {
    await call("note", { text: "Water the ferns" });
    share();
    reset(ledger, "source");
    await ask("And now?");
    expect(JSON.stringify([lastRequest(), records()])).not.toContain("[System update");
  });
});

test("what it learned stays out of memory, and its request still asks for the owner's consent", async () => {
  startSession(ledger, "third");
  const outside = saveCall(ledger, "third", "orchard", { trusted: false, sources: null });
  await peek(share());
  await peek({ pointer: outside });
  const request = `prompt-${prompts}`;
  const captured = () =>
    ledger.database
      .query("SELECT count(*) AS n FROM brain_transcript_entries WHERE capture_role = 'assistant'")
      .get();
  const memories = captured();
  reset(ledger, "source");
  for (const isRestarted of [false, true]) {
    if (isRestarted) {
      await brain.close();
      await open();
    }
    await call("note", { text: "Water the ferns" }, request);
    expect(noted.at(-1)!.untrustedSources).toContain("context_pointer_untrusted");
    expect(captured()).toEqual(memories);
  }
});

describe("a run in progress", () => {
  const stopped = { kind: "cancelled", reason: "source-withdrawn" };
  const phases = ["before a tool call", "during a tool call", "after a tool call"] as const;

  test.each(phases)("stops %s and is not sent again", async (phase) => {
    await peek(share());
    fixture.answerTools("Noted it.");
    const calling = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<string>();
    slow = () => {
      calling.resolve();
      return phase === "during a tool call" ? finish.promise : "nothing";
    };
    if (phase !== "during a tool call")
      fixture.pause({ after: phase === "after a tool call" ? 1 : 0, count: 1 });
    const asked = call("note", { text: "Water the ferns" });
    await (phase === "during a tool call" ? calling.promise : fixture.paused());
    const { length } = fixture.requests;
    reset(ledger, "source");
    finish.resolve(`Noted the ${SECRET}`);
    fixture.resume();

    const events = await asked;
    expect(events.at(-1)).toMatchObject(stopped);
    expect(said(events)).toEqual([]);
    expect(fixture.requests).toHaveLength(length);
    expect(noted).toHaveLength(phase === "before a tool call" ? 0 : 1);
    expect(kept()).not.toContain(SECRET);
    expect(conversation().at(-1)).toBe("user: Please go on (1)");

    // The same command is answered from its record, also after a restart.
    await brain.close();
    await open();
    const again = { kind: "prompt", text: "Again", ingestionPolicy: "eligible" } as const;
    const receipt = await operator.dispatch({ ...again, commandId: `prompt-${prompts}` });
    expect(receipt.kind).toBe("accepted");
    expect(fixture.requests).toHaveLength(length);
    await ask("And now?");
    expect(lastRequest().unspoken).not.toContain(SECRET);
    expect(lastRequest().toolOutputs).toEqual([]);
    const { name, outcome } = {
      "before a tool call": { name: "", outcome: "" },
      "during a tool call": { name: "note", outcome: "unknown" },
      "after a tool call": { name: "note", outcome: "finished" },
    }[phase];
    const [, note] = traced();
    expect(note).toEndWith(`That request ${STOPPED}]`);
    if (name) expect(note).toContain(`for the request above: ${name} (${outcome}).`);
    else expect(note).toBe(trace(`That request ${STOPPED}`));
    // It stands after the request that it is about, and before the next one.
    expect(lastRequest().dialogue.slice(-3)).toEqual([
      "user: Please go on (1)",
      note!,
      "user: And now?",
    ]);
    expect(new Set(fixture.requests.map(({ promptCacheKey }) => promptCacheKey)).size).toBe(1);
  });

  test("that is opening the source stops as well", async () => {
    const shared = share();
    fixture.pause({ after: 1, count: 1 });
    const asked = peek(shared);
    await fixture.paused();
    expect(lastRequest().unspoken).toContain(SECRET);
    reset(ledger, "source");
    fixture.resume();
    const events = await asked;
    expect(events.at(-1)).toMatchObject(stopped);
    expect(fixture.requests).toHaveLength(2);
    expect(JSON.stringify([events, records()])).not.toContain(SECRET);
    expect(conversation()).toEqual(["user: Please go on (0)"]);
  });

  test("goes on if it has opened nothing of that session", async () => {
    share();
    fixture.pause({ count: 1 });
    const asked = ask("Morning");
    await fixture.paused();
    reset(ledger, "source");
    fixture.resume();
    expect(said(await asked)).toEqual(["Echo: Morning"]);
  });

  test.each(["steer", "queue"] as const)(
    "is followed by what came in meanwhile (%s)",
    async (delivery) => {
      await peek(share());
      fixture.pause({ count: 1 });
      const asked = ask("First");
      await fixture.paused();
      const next = sent({
        text: "And the ferns?",
        ...(delivery === "steer" && { delivery }),
      });
      while (!kept().includes("And the ferns?")) await Bun.sleep(1);
      reset(ledger, "source");
      fixture.resume();
      // Whoever waits for the answer to what came in must not take this for it.
      const first = { ...stopped, lastPromptId: "prompt-2" };
      expect((await asked).at(-1)).toMatchObject(first);
      const events = await next;
      expect(events.at(-1)).toMatchObject({ kind: "completed", lastPromptId: "prompt-3" });
      expect(said(events)).toEqual(["Echo: And the ferns?"]);
      expect(lastRequest().userTexts).toEqual(["Please go on (0)", "First", "And the ferns?"]);
      expect(lastRequest().unspoken).not.toContain(SECRET);
    },
  );

  test("that the owner stops at the same time ends once", async () => {
    await peek(share());
    fixture.pause({ count: 1 });
    const asked = ask("First");
    await fixture.paused();
    reset(ledger, "source");
    await operator.dispatch({ kind: "abort", commandId: "stop", stopThread: true });
    fixture.resume();
    expect((await asked).filter(({ kind }) => kind === "cancelled")).toHaveLength(1);
    await ask("And now?");
    expect(lastRequest().unspoken).not.toContain(SECRET);
    expect(lastRequest().userTexts).toEqual(["Please go on (0)", "First", "And now?"]);
  });

  test.each([
    ["alone", []],
    ["with a prompt that waited", ["Second"]],
  ])(
    "that was cut when the daemon stopped does not go on after the restart, %s",
    async (_, waiting) => {
      await peek(share());
      fixture.pause({ count: 1 });
      void ask("First").catch(() => undefined);
      await fixture.paused();
      for (const text of waiting)
        await operator.dispatch(
          { kind: "prompt", commandId: text, text, ingestionPolicy: "eligible" },
          { tools: tools() },
        );
      // A second daemon on the same ledger is what is left after a crash: nobody told the first.
      const crashed = brain;
      reset(ledger, "source");
      const { length } = fixture.requests;
      await open();
      fixture.resume();
      await crashed.close();
      expect(fixture.requests).toHaveLength(length);
      expect(records().findLast(({ kind }) => kind === "interrupted").event).toMatchObject(stopped);
      await ask("And now?");
      expect(lastRequest().unspoken).not.toContain(SECRET);
      expect(lastRequest().dialogue.slice(-3 - waiting.length)).toEqual([
        "user: First",
        trace(`That request ${STOPPED}`),
        ...waiting.map((text) => `user: ${text}`),
        "user: And now?",
      ]);
    },
  );

  test("keeps how the tools ended that were under way", async () => {
    await peek(share());
    const calling = Promise.withResolvers<void>();
    let calls = 0;
    slow = () => {
      if (++calls === 1) return "sent";
      calling.resolve();
      return Promise.withResolvers<string>().promise;
    };
    fixture.callToolsFor("Tell them both", [
      { name: "note", args: { text: "one" } },
      { name: "note", args: { text: "two" } },
    ]);
    const asked = ask("Tell them both");
    await calling.promise;
    // The first has ended, but its result waits for the second one.
    await Bun.sleep(0);
    reset(ledger, "source");
    expect((await asked).at(-1)).toMatchObject(stopped);
    await ask("And now?");
    expect(traced().at(-1)).toContain("note (finished), note (unknown).");
  });
});

test("a part of an answer that was never shown does not come back", async () => {
  fixture.answerTools("Looked.");
  await peek(share());
  await brain.close();
  const { message } = records().findLast((record) => record.message?.role === "assistant")!;
  ledger.brainTranscripts.transcripts.commit("reader/1", {
    kind: "message",
    payload: JSON.stringify({
      message: { ...message, content: [{ type: "text", text: SECRET }], stopReason: "aborted" },
    }),
  });
  reset(ledger, "source");
  expect(JSON.stringify(records())).not.toContain(SECRET);

  await open(compacting(async () => ""));
  fixture.answer(() => "Sure.");
  await ask("a ".repeat(2_000));
  await ask("b ".repeat(2_000));
  expect(summaries()).toContain("Looked.");
  expect(summaries()).not.toContain(SECRET);
});

const summaries = () => JSON.stringify(records().filter(({ kind }) => kind === "compaction"));
const compacting = (summarize: () => Promise<string>) => ({
  compaction: {
    compactAtTokens: 1_000,
    backgroundTriggerTokens: 900,
    keepRecentTokens: 60,
    summarize,
  },
});

const talk = async () => {
  fixture.answer(() => "Sure.");
  await ask("a ".repeat(2_000));
  await ask("b ".repeat(2_000));
};

describe("a summary of the conversation", () => {
  test("goes if it covers what was opened, and the words come back", async () => {
    await reopen(compacting(async () => `She planned the ${SECRET}.`));
    fixture.answerTools("I looked it up.");
    await ask("Remind me about the ferns");
    await peek(share());
    await talk();
    expect(summaries()).toContain(SECRET);
    await reopen({});

    reset(ledger, "source");
    expect(JSON.stringify(records())).not.toContain(SECRET);
    expect(conversation().slice(0, 4)).toEqual([
      "user: Remind me about the ferns",
      "assistant: Echo: Remind me about the ferns",
      "user: Please go on (1)",
      "assistant: I looked it up.",
    ]);
    await ask("And now?");
    expect(lastRequest().unspoken).toContain("the ferns");
    expect(lastRequest().unspoken).not.toContain(SECRET);
  });

  test("stays if it covers only what came before", async () => {
    await reopen(compacting(async () => "She likes ferns."));
    await talk();
    expect(summaries()).toContain("She likes ferns.");
    const before = summaries();
    await reopen({});
    await peek(share());
    reset(ledger, "source");
    expect(summaries()).toBe(before);
    await ask("And now?");
    expect(lastRequest().unspoken).toContain("She likes ferns.");
    expect(lastRequest().unspoken).not.toContain(SECRET);
  });

  test("that is being written stops the run that waits for it", async () => {
    let written = 0;
    await reopen(
      compacting(async () => {
        if (written++ > 0) return "She talked about ferns.";
        reset(ledger, "source");
        return `She planned the ${SECRET}.`;
      }),
    );
    fixture.answerTools("I looked it up.");
    await peek(share());
    fixture.answer(() => "Sure.");
    await ask("a ".repeat(2_000));
    await ask("b ".repeat(2_000));
    expect(written).toBeGreaterThan(0);
    const { length } = fixture.requests;
    await ask("And now?");
    expect(fixture.requests.length).toBeGreaterThan(length);
    expect(lastRequest().toolOutputs).toEqual([]);
    expect(kept()).not.toContain(SECRET);
    expect(lastRequest().unspoken).not.toContain(SECRET);
  });

  test("that an overlong request forces is not sent once the source is gone", async () => {
    let written = 0;
    await reopen({
      compaction: {
        compactAtTokens: 100_000,
        keepRecentTokens: 1,
        async summarize() {
          written++;
          reset(ledger, "source");
          return `She planned the ${SECRET}.`;
        },
      },
    });
    fixture.answerTools("I looked it up.");
    await peek(share());
    await ask("Keep going");
    const { length } = fixture.requests;
    fixture.fail(400, JSON.stringify({ error: { code: "context_length_exceeded" } }));
    const events = await ask("Last");
    expect(written).toBe(1);
    expect(fixture.requests).toHaveLength(length + 1);
    expect(events.at(-1)).toMatchObject({ kind: "cancelled", reason: "source-withdrawn" });
    expect(JSON.stringify(records())).not.toContain(SECRET);
  });
});

/** Opens a coding thread of the other session, and is over before T3 has answered. */
const lookUp = async (end: (stop: () => void) => unknown) => {
  const { pointerId } = ledger.contextPointers.upsertPointer({
    parentSessionId: "source",
    kind: "t3_thread",
    refId: "worker-thread",
    title: "A surprise",
    summary: `They planned the ${SECRET}.`,
    state: "active",
    trust: "owner_memory",
    now: "2026-12-14T09:00:00.000Z",
  });
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  activity = () => {
    asked.resolve();
    return answer.promise;
  };
  const stopping = new AbortController();
  const looking = tools().invoke(
    "peek_context",
    { pointerId },
    { toolCallId: "lookup", signal: stopping.signal },
  );
  await asked.promise;
  await end(() => stopping.abort());
  answer.resolve();
  return looking;
};
test.each([
  ["was stopped", (stop: () => void) => stop(), 1],
  [
    "belongs to a thread before a Reset",
    async () => {
      reset(ledger, "reader");
      operator = await brain.create("reader", 2, MODEL, "full-access");
    },
    2,
  ],
] as const)(
  "a lookup that nobody waits for any more is not a read if it %s",
  async (_, end, threadGeneration) => {
    withHelpers();
    expect(await lookUp(end)).toEqual({ kind: "denied", reason: "This request is over." });
    expect(reads()).toEqual([]);

    fixture.answerTools("Started.");
    const helper = coordinator!.bind({
      sessionId: "reader",
      threadGeneration,
      isCurrent: () => true,
    })!;
    await call("note", { text: "Water the ferns" });
    await helper.invoke(
      "spawn_agent",
      { task_name: "About the ferns", message: "Look into the ferns" },
      { toolCallId: "spawn" },
    );
    reset(ledger, "source");
    expect(kept()).toContain("Water the ferns");
    expect(helpers()).toHaveLength(1);
  },
);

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
/** Does something once a helper is about to be instructed, which may be to refuse. */
const beforeInstructing = (act: (commandId: string) => OperatorResult | undefined) => {
  const createSubagent = brain.createSubagent.bind(brain);
  brain.createSubagent = async (...options) => {
    const helper = await createSubagent(...options);
    const dispatch = helper.dispatch.bind(helper);
    helper.dispatch = async (action, context) =>
      (action.kind === "prompt" ? act(action.commandId) : undefined) ?? dispatch(action, context);
    return helper;
  };
};
const spawn = (about: string) =>
  call("spawn_agent", { task_name: `About the ${about}`, message: `Look into the ${about}` });
/** Everything that is kept of the helpers of this session, and their pointers. */
const traces = () =>
  JSON.stringify(
    ["brain_subagents", "brain_subagent_entries", "brain_subagent_events", "brain_worker_runs"]
      .map((table) => ledger.database.query(`SELECT * FROM ${table}`).all())
      .concat(
        ledger.contextPointers
          .listPointers("reader")
          .filter(({ parentSessionId }) => parentSessionId === "reader"),
      ),
  );
const helperPointer = (agentId: string) => {
  refreshScopedPointers(ledger, "reader");
  return ledger.contextPointers.getByRef("reader", "subagent", agentId)!;
};

describe("a helper", () => {
  test("that was told about it goes with it, also for those who read what it found", async () => {
    withHelpers();
    await spawn("ferns");
    await peek(share());
    await spawn(SECRET);
    expect(helpers()).toHaveLength(2);
    const told = helpers().find(({ taskName }) => taskName.includes(SECRET))!;

    startSession(ledger, "other");
    const reader = operator;
    operator = await brain.create("other", 1, MODEL, "full-access");
    fixture.answerTools("I looked it up.");
    await peek({ pointer: helperPointer(told.agentId) });
    expect(JSON.stringify(records("other"))).toContain(SECRET);

    reset(ledger, "source");
    expect(traces()).not.toContain(SECRET);
    expect(helpers().map(({ taskName }) => taskName)).toEqual(["About the ferns"]);
    expect(kept()).not.toContain(SECRET);
    expect(kept()).toContain("Look into the ferns");
    expect(JSON.stringify(records("other"))).not.toContain(SECRET);
    for (const thread of [operator, reader]) {
      operator = thread;
      await ask("And now?");
      expect(lastRequest().unspoken).not.toContain(SECRET);
    }
  });

  test("is closed to a later generation of its own session", async () => {
    withHelpers();
    fixture.answerTools("Started.");
    await peek(share());
    await spawn(SECRET);
    const pointer = helperPointer(helpers()[0]!.agentId);
    reset(ledger, "reader");
    await coordinator!.closeForSession("reader");
    operator = await brain.create("reader", 2, MODEL, "full-access");
    await peek({ pointer });
    expect(lastRequest().unspoken).not.toContain(SECRET);

    reset(ledger, "source");
    expect(helpers()).toEqual([]);
    expect(kept()).not.toContain(SECRET);
    await ask("Any news?");
    expect(lastRequest().unspoken).not.toContain(SECRET);
  });

  test("that is told about it later goes as well", async () => {
    withHelpers();
    await spawn("ferns");
    const { agentId } = helpers()[0]!;
    await peek(share());
    await call("send_input", { target: agentId, message: `Now the ${SECRET}` });
    expect(traces()).toContain(SECRET);
    reset(ledger, "source");
    expect(helpers()).toEqual([]);
    expect(traces()).not.toContain(SECRET);
  });

  test("that certainly never got the instruction keeps its work and no trace of it", async () => {
    let refuses = false;
    beforeInstructing((commandId) =>
      refuses ? { kind: "rejected", commandId, reason: "no usable credential" } : undefined,
    );
    withHelpers();
    await spawn("ferns");
    const { agentId } = helpers()[0]!;
    const pointer = helperPointer(agentId);
    startSession(ledger, "other");
    const reader = operator;
    operator = await brain.create("other", 1, MODEL, "full-access");
    await peek({ pointer });
    operator = reader;
    await peek(share());

    refuses = true;
    const taskId = exchange(ledger, "reader", "Ask the helper", "Fine");
    excludeTask(ledger, "reader", taskId);
    await coordinator!
      .bind({ sessionId: "reader", threadGeneration: 1, taskId, isCurrent: () => true })!
      .invoke("send_input", { target: agentId, message: `Now the ${SECRET}` }, { toolCallId: "x" });
    expect(traces()).not.toContain(SECRET);
    expect(kept("other")).toContain("ferns");
    expect(ledger.contextPointers.getVisiblePointer("other", pointer.pointerId)).toBeDefined();
    reset(ledger, "source");
    expect(helpers().map(({ taskName }) => taskName)).toEqual(["About the ferns"]);
    expect(traces()).toContain("Look into the ferns");
  });

  test("has the revision to look at only once it accepts the instruction", async () => {
    let refuses = false;
    beforeInstructing((commandId) =>
      refuses ? { kind: "rejected", commandId, reason: "no usable credential" } : undefined,
    );
    withHelpers();
    await call("spawn_agent", {
      task_name: "About the ferns",
      message: "Look into the ferns",
      source: { project: "greenhouse", revision: "first" },
    });
    const revisions = () =>
      ledger.database
        .query<{ asked_revision: string | null }, []>(
          "SELECT asked_revision FROM brain_worker_runs ORDER BY seq",
        )
        .all()
        .map((run) => run.asked_revision);
    expect(revisions()).toEqual(["first"]);
    const instruct = (source_revision: string) =>
      call("send_input", { target: helpers()[0]!.agentId, message: "Look again", source_revision });
    await instruct("second");
    expect(revisions()).toEqual(["first", "second"]);

    await peek(share());
    refuses = true;
    await instruct(SECRET);
    expect(traces()).not.toContain(SECRET);
    reset(ledger, "source");
    expect(helpers()).toHaveLength(1);
  });

  test("that is still working stops, and so does the run that waits for it", async () => {
    withHelpers();
    await peek(share());
    fixture.pause({ after: 1, count: 1 });
    const asked = spawn(SECRET);
    await fixture.paused();
    expect(lastRequest().unspoken).toContain(`Look into the ${SECRET}`);
    const { length } = fixture.requests;
    reset(ledger, "source");
    fixture.resume();
    expect((await asked).at(-1)).toMatchObject({ kind: "cancelled", reason: "source-withdrawn" });
    expect(fixture.requests).toHaveLength(length);
    expect(helpers()).toEqual([]);
    expect(traces()).not.toContain(SECRET);
    expect(kept()).not.toContain(SECRET);
  });

  test("does not start once it was taken back", async () => {
    let isAsked = false;
    withHelpers(async () => {
      isAsked = true;
      reset(ledger, "source");
      return undefined;
    });
    await peek(share());
    await spawn(SECRET);
    expect(isAsked).toBe(true);
    expect(helpers()).toEqual([]);
    expect(traces()).not.toContain(SECRET);
    expect(kept()).not.toContain(SECRET);
  });

  test("does not get an instruction that was taken back on its way", async () => {
    let isTaken = false;
    let isReady = false;
    beforeInstructing(() => {
      if (isReady) reset(ledger, "source");
      isTaken = isReady;
      return undefined;
    });
    withHelpers();
    await spawn("ferns");
    const { agentId } = helpers()[0]!;
    await peek(share());
    isReady = true;
    await call("send_input", { target: agentId, message: `Now the ${SECRET}` });
    expect(isTaken).toBe(true);
    expect(helpers()).toHaveLength(1);
    expect(traces()).toContain("Look into the ferns");
    expect(traces()).not.toContain(SECRET);
    expect(reads()).toEqual([]);
  });
});

describe("a withdrawal", () => {
  test("is complete or did not happen", async () => {
    const shared = share();
    await peek(shared);
    const before = records();
    const told: boolean[] = [];
    cleanups.push(
      onLegReadsWithdrawn(ledger.database, () => told.push(ledger.database.inTransaction)),
    );
    ledger.database.run(`
      CREATE TEMP TRIGGER fails BEFORE UPDATE ON main.brain_transcript_entries
      BEGIN SELECT RAISE(ABORT, 'disk full'); END
    `);
    for (const hide of [
      () => ledger.conversation.withhold("source"),
      () => ledger.conversation.leave("source"),
      () => reset(ledger, "source"),
      () => excludeTask(ledger, "source", shared.taskId),
    ]) {
      expect(hide).toThrow("disk full");
      expect(records()).toEqual(before);
      expect(
        ledger.contextPointers.getVisiblePointer("reader", shared.pointer.pointerId),
      ).toBeDefined();
    }
    expect(told).toEqual([]);

    ledger.database.run("DROP TRIGGER fails");
    ledger.conversation.withhold("source");
    // Running threads hear of it once, when it can no longer be undone.
    expect(told).toEqual([false]);
    expect(kept()).not.toContain(SECRET);
  });
});

test("a thread that cannot be told does not keep the others from hearing of it", async () => {
  await reopen({
    foregroundPointerIndex: (thread) => ({
      ...brainPointerIndex(ledger, thread, () => true),
      reset() {
        throw new Error("disk full");
      },
    }),
  });
  cleanups.push(
    onLegReadsWithdrawn(ledger.database, () => {
      throw new Error("not listening");
    }),
  );
  startSession(ledger, "other");
  const readers = [operator, await brain.create("other", 1, MODEL, "full-access")];
  const shared = share();
  for (operator of readers) {
    await peek(shared);
    expect(lastRequest().unspoken).toContain(SECRET);
  }

  expect(() => reset(ledger, "source")).toThrow("could not be told");
  expect(kept() + kept("other")).not.toContain(SECRET);
  for (operator of readers) {
    await ask("And now?");
    expect(lastRequest().unspoken).not.toContain(SECRET);
  }
});

test("a thread that read nothing of others is sent as it always was", async () => {
  fixture.sign();
  for (const text of ["One", "Two", "Three"]) await ask(text);
  expect(lastRequest().signedReasoning).toHaveLength(2);
  expect(new Set(fixture.requests.map(({ promptCacheKey }) => promptCacheKey)).size).toBe(1);
  expect(reads()).toEqual([]);
});

/** A recap of the reader's own, written from one of its tasks. */
const ownRecap = () => {
  const summary = `They planned the ${SECRET}.`;
  const pointer = saveCall(ledger, "reader", "a surprise", { summary });
  const taskId = exchange(ledger, "reader", "Plan the surprise", "Done.");
  linkWork(ledger.database, { sessionId: "reader", kind: "episode", refId: pointer.refId }, [
    taskId,
  ]);
  return { pointer, taskId };
};

const waysToReadItsOwn: [string, (recap: Shared) => Promise<unknown>][] = [
  [
    "which it opened",
    async (recap) => {
      await reopen({ foregroundPointerIndex: undefined });
      fixture.answerTools("Looked.");
      await peek(recap);
    },
  ],
  ["which its prompt listed", () => ask("Morning")],
];

/** Has the ledger be a file, so that it can be opened again. */
async function onDisk() {
  const directory = mkdtempSync(join(tmpdir(), "leg-reads-upgrade-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "ledger.sqlite");
  await brain.close();
  ledger.close();
  ledger = new Ledger(path);
  startSession(ledger, "source");
  startSession(ledger, "reader");
  await open();
  return path;
}

/**
 * As the version before left it: nothing on record of what a session read itself, and the recap
 * labelled as kept out, if one is given.
 */
async function upgrade(path: string, keptOut?: Pick<Shared, "pointer">) {
  if (keptOut)
    ledger.database
      .query(`UPDATE context_pointers SET sources = '"kept-out"' WHERE pointer_id = ?`)
      .run(keptOut.pointer.pointerId);
  ledger.database.exec(`
    DELETE FROM leg_reads;
    ALTER TABLE conversation_legs DROP COLUMN archived_held_back;
    PRAGMA user_version = 87;
  `);
  await coordinator?.close();
  coordinator = undefined;
  await brain.close();
  ledger.close();
  ledger = new Ledger(path);
  await open();
}

test.each(waysToReadItsOwn)(
  "a late verdict takes a recap of the session's own out of its thread, %s",
  async (_, read) => {
    const recap = ownRecap();
    await read(recap);
    expect(kept()).toContain(SECRET);

    recordTaskSources(ledger.database, "reader", recap.taskId, "kept-out");

    expect(kept()).not.toContain(SECRET);
    await ask("Next");
    expect(JSON.stringify(lastRequest())).not.toContain(SECRET);
  },
);

test.each(waysToReadItsOwn)(
  "the upgrade takes a kept-out recap of the session's own out of its thread, %s",
  async (_, read) => {
    const path = await onDisk();
    const recap = ownRecap();
    await read(recap);
    const replies = conversation().filter((line) => line.startsWith("assistant: Echo"));

    await upgrade(path, recap);

    expect(kept()).not.toContain(SECRET);
    for (const reply of replies) expect(conversation()).toContain(reply);
    await ask("Next");
    expect(JSON.stringify(lastRequest())).not.toContain(SECRET);
  },
);

test.each(waysToReadItsOwn)(
  "a verdict after the upgrade still takes a recap of the session's own out of its thread, %s",
  async (_, read) => {
    const path = await onDisk();
    const recap = ownRecap();
    await read(recap);

    await upgrade(path);
    expect(kept()).toContain(SECRET);
    recordTaskSources(ledger.database, "reader", recap.taskId, "kept-out");

    expect(kept()).not.toContain(SECRET);
    await ask("Next");
    expect(JSON.stringify(lastRequest())).not.toContain(SECRET);
  },
);

test("the upgrade takes nothing from a thread whose prompt only named a recap by its handle", async () => {
  const path = await onDisk();
  // Written from a call that heard others, so the prompt never has its words.
  const recap = { pointer: saveCall(ledger, "reader", "a surprise", { trusted: false }) };
  await ask("Morning");
  withHelpers();
  await call("spawn_agent", { task_name: "About the ferns", message: "Look into the ferns" });
  ledger.database
    .query(`
      INSERT INTO coding_worker_jobs (job_id, session_id, thread_generation, namespace, project_id,
        instance_id, model, thread_id, state, created_at)
      VALUES ('later', 'reader', 1, 'name', 'project', 'instance', 'model', 'later', 'open', ?)
    `)
    .run(Date.now() + 60_000);
  expect(JSON.stringify(lastRequest())).toContain(recap.pointer.pointerId);

  await upgrade(path, recap);

  expect(helpers().map(({ taskName }) => taskName)).toEqual(["About the ferns"]);
  expect(
    ledger.database.query("SELECT 1 FROM work_sources WHERE kind = 't3_thread'").all(),
  ).toEqual([]);
});

test("the upgrade removes the helper that was instructed after such a recap was read", async () => {
  const path = await onDisk();
  await reopen({ foregroundPointerIndex: undefined });
  withHelpers();
  await call("spawn_agent", { task_name: "About the ferns", message: "Look into the ferns" });
  const [ferns] = helpers();
  const recap = ownRecap();
  await peek(recap);
  await call("spawn_agent", { task_name: "About the suits", message: "Look into the suits" });
  expect(helpers()).toHaveLength(2);
  // However fast the machine is, the first one was instructed before the recap was read.
  for (const table of ["brain_subagents SET created_at", "brain_subagent_entries SET committed_at"])
    ledger.database
      .query(`UPDATE ${table} = '2000-01-01T00:00:00.000Z' WHERE agent_id = ?`)
      .run(ferns!.agentId);

  await upgrade(path, recap);

  expect(helpers().map(({ taskName }) => taskName)).toEqual(["About the ferns"]);
});

test("the upgrade hides the coding jobs that may have been told such a recap", async () => {
  const path = await onDisk();
  await reopen({ foregroundPointerIndex: undefined });
  const job = ledger.database.query(`
    INSERT INTO coding_worker_jobs (job_id, session_id, thread_generation, namespace, project_id,
      instance_id, model, thread_id, state, created_at)
    VALUES (?1, 'reader', 1, 'name', 'project', 'instance', 'model', ?1, 'open', ?2)
  `);
  const [before, after] = [0, Date.now() + 60_000];
  job.run("untouched", before);
  job.run("sent-more", before);
  const recap = ownRecap();
  await peek(recap);
  job.run("begun-since", after);
  await call("note", { text: "Tell sent-more to go on" });

  await upgrade(path, recap);

  expect(
    ledger.database
      .query("SELECT ref_id AS id FROM work_sources WHERE kind = 't3_thread' AND source = ''")
      .all(),
  ).toEqual([{ id: "begun-since" }, { id: "sent-more" }]);
});

test("what keeps a recap from the others leaves its own session what it read of it", async () => {
  const recap = ownRecap();
  await ask("Morning");

  excludeTask(ledger, "reader", recap.taskId);

  expect(kept()).toContain(SECRET);
});
