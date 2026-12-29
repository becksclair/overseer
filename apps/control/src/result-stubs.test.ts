/** What the Brain read from outside stays in full only while the request or the call lasts. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { BRAIN_PROVIDER, BrainOperatorManager } from "@overseer/brain-operator";
import { OwnersManager } from "@overseer/brain-operator/testing/owners-manager";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import {
  fixtureAnthropicCredentials,
  startAnthropicFixture,
} from "@overseer/brain-operator/testing/anthropic";
import type {
  OperatorContract,
  OperatorModelSelection,
  OperatorToolBinding,
} from "@overseer/operator-contract";
import type { SourceLabel } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { z } from "zod";
import {
  createContextPointerToolBinding,
  createSqliteContextPointerResolvers,
} from "./context-pointer-peek.ts";
import { Ledger } from "./ledger.ts";
import { reset, saveCall, startSession } from "./main-conversation-fixture.ts";

const TEXT = "Dinner starts at 19:30. Bring the four blue folding chairs.";
const MIRA: SourceLabel = { kind: "whatsapp", ref: "chat-7", name: "Mira" };
const MODEL = { instanceId: BRAIN_PROVIDER, model: "gpt-6.1-terra", options: [] };

let ledger: Ledger;
let fixture: ReturnType<typeof startCodexSseFixture>;
let credentialsFile: string;
let brain: OwnersManager;
let operator: OperatorContract;
let prompts: number;
/** What the chat says after `TEXT`. */
let more: string;
/** The outside sources that each call of a tool was told of. */
let untrusted: (readonly string[] | undefined)[];

type Options = Partial<ConstructorParameters<typeof BrainOperatorManager>[0]>;
const open = async (options: Options = {}, model: OperatorModelSelection = MODEL) => {
  brain = new OwnersManager({
    credentialsFile,
    systemPrompt: "Be brief.",
    baseUrl: fixture.baseUrl,
    transcripts: ledger.brainTranscripts.transcripts,
    ...options,
  });
  operator = await brain.create("reader", 1, model, "full-access");
};
const restart = async (options?: Options, model?: OperatorModelSelection) => {
  await brain.close();
  await open(options, model);
};

beforeEach(async () => {
  ledger = new Ledger(":memory:");
  fixture = startCodexSseFixture();
  fixture.answerTools("It starts at half past seven.");
  credentialsFile = await fixtureCredentials();
  prompts = 0;
  more = "";
  untrusted = [];
  startSession(ledger, "source");
  startSession(ledger, "reader");
  await open();
});
afterEach(async () => {
  await brain.close();
  fixture.stop();
  ledger.close();
});

const tool = (name: string) => ({ name, description: name, inputSchema: z.object({}) });
function tools(canPeek = true): OperatorToolBinding {
  const { contextPointers, database, subagents, routineTranscripts } = ledger;
  const pointers = createContextPointerToolBinding({
    store: contextPointers,
    currentSessionId: "reader",
    trustTier: "owner",
    resolvers: createSqliteContextPointerResolvers({ database, subagents, routineTranscripts }),
  });
  return {
    tools: [tool("read_chat"), tool("own_plan"), ...(canPeek ? pointers.tools : [])],
    async invoke(name, args, call) {
      untrusted.push(call.untrustedSources);
      if (name === "own_plan") return { steps: ["Buy walnuts"] };
      if (name !== "read_chat") return pointers.invoke(name, args, call);
      return {
        kind: "untrusted",
        source: "whatsapp",
        sourceLabels: [MIRA],
        data: { text: TEXT + more },
      };
    },
  };
}

type Asked = { callId?: string; canPeek?: boolean; continues?: string };
/** Sends a prompt, with the tool it makes the model call, and waits for the end of its run. */
async function ask(
  text: string,
  use?: [name: string, args?: Record<string, unknown>],
  asked: Asked = {},
) {
  if (use) fixture.callToolFor(text, ...use);
  await completed(1, async () => {
    expect(await send(text, asked)).toMatchObject({ kind: "accepted" });
  });
  return fixture.requests.at(-1)!;
}
/** Waits for the end of this many runs. */
async function completed(runs: number, start: () => Promise<unknown>) {
  const controller = new AbortController();
  const events = await operator.events(controller.signal);
  await start();
  for await (const { kind } of events)
    if (["completed", "failed", "cancelled"].includes(kind)) {
      expect(kind).toBe("completed");
      if (--runs === 0) controller.abort();
    }
}
const send = (text: string, { canPeek, ...context }: Asked = {}) =>
  operator.dispatch(
    { kind: "prompt", commandId: `prompt-${++prompts}`, ingestionPolicy: "eligible", text },
    { tools: tools(canPeek), ...context },
  );
const read = (asked?: Asked) => ask(`Read it (${prompts})`, ["read_chat"], asked);

const pointerIn = (output: string) => /"pointerId":"(ptr_tool_[0-9a-f]+)"/.exec(output)?.[1];
const recorded = () =>
  ledger.database
    .query<{ payload: string }, []>(
      "SELECT payload FROM brain_transcript_entries WHERE voice_session_id = 'reader'",
    )
    .all()
    .map(({ payload }) => payload)
    .join("\n");
const captured = () =>
  ledger.brainTranscripts
    .readPage({ voiceSessionId: "reader", threadGeneration: 1 }, 0, 100)
    .flatMap(({ capture }) => (capture?.role === "assistant" ? [capture.sources ?? []] : []));

describe("a result from outside", () => {
  test("is there in full for its request, and as a stub for the next", async () => {
    const [full] = (await read()).toolOutputs;
    expect(full).toContain(TEXT);

    const [stub, ...others] = (await ask("And where?")).toolOutputs;
    expect(others).toEqual([]);
    expect(stub).not.toContain("folding chairs");
    const [note, pointer] = stub!.split("\n");
    expect(note).toContain("still holds");
    // Names are outside text, so they stay behind the same fence. The daemon's own note does not.
    const tag = full!.slice(0, full!.indexOf("{"));
    expect(tag).toContain('source="whatsapp"');
    expect(note).not.toContain("untrusted_data");
    expect(pointer).toStartWith(tag);
    expect(JSON.parse(pointer!.slice(tag.length, pointer!.lastIndexOf("</")))).toEqual({
      pointerId: pointerIn(stub!),
      readAt: expect.stringMatching(/^\d{4}-.*Z$/),
      sources: [{ kind: "whatsapp", name: "Mira" }],
    });

    // The thread's own record keeps it. What was said is the same, and memory still has the label.
    expect(recorded()).toContain("folding chairs");
    expect(fixture.requests.at(-1)!.dialogue).toContain("assistant: It starts at half past seven.");
    expect(captured()).toEqual([[MIRA], [{ ...MIRA, isCarried: true }]]);
  });

  test.each([
    ["the daemon goes on", false],
    ["it restarts", true],
  ])("stays in full after a run that was cut off until one answers (%s)", async (_, restarts) => {
    fixture.callToolFor("Read it", "read_chat");
    fixture.pause({ after: 1 });
    const controller = new AbortController();
    const events = await operator.events(controller.signal);
    await send("Read it");
    await until(() => fixture.requests.length === 2);
    await operator.dispatch({ kind: "abort", commandId: "stop", stopThread: true });
    for await (const { kind } of events) if (kind === "cancelled") controller.abort();
    fixture.resume();
    if (restarts) await restart();

    const [full] = (await ask("And where?")).toolOutputs;
    expect(full).toContain(TEXT);
    const [stub] = (await ask("And then?")).toolOutputs;
    expect(stub).not.toContain(TEXT);
    expect(pointerIn(stub!)).toBeDefined();
  });

  test.each([
    ["the daemon goes on", false],
    ["it restarts", true],
  ])("leaves Claude room to answer once it is a stub (%s)", async (_, restarts) => {
    const claude = startAnthropicFixture();
    // The key in the test environment, if any, would stop the route.
    const ambient = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const options = {
        anthropicKeyFile: await fixtureAnthropicCredentials(),
        anthropicTestBaseUrl: claude.baseUrl,
      };
      const model = {
        instanceId: "anthropic",
        model: "claude-sonnet-5-6",
        options: [{ id: "reasoningEffort", value: "medium" }],
      };
      await restart(options, model);
      // With the chat that is read, the window of a million tokens is nearly full.
      claude.editStream((events) =>
        events.map(([type, data]) => {
          const usage = { input_tokens: claude.requests.length > 1 ? 970_000 : 10 };
          return type === "message_start"
            ? [type, { message: { ...(data.message as object), usage } }]
            : [type, data];
        }),
      );
      more = " Bring a chair.".repeat(77_000);
      claude.callToolOnce("read_chat");
      await completed(1, () => send("Read it"));
      if (restarts) await restart(options, model);
      await completed(1, () => send("And where?"));

      // At this size a summary is prepared beside it.
      const next = claude.requests.find(({ lastUserText }) => lastUserText.includes("And where?"));
      expect(JSON.stringify(claude.requests[1])).toContain("Bring a chair.");
      expect(JSON.stringify(next)).not.toContain("Bring a chair.");
      expect(next?.maxTokens).toBe(32_000);
    } finally {
      await brain.close();
      claude.stop();
      if (ambient !== undefined) process.env.ANTHROPIC_API_KEY = ambient;
    }
  });

  test("stays in full for as long as the call does", async () => {
    const [full] = (await read({ callId: "call-1" })).toolOutputs;
    for (const isRestarted of [false, true]) {
      if (isRestarted) await restart();
      expect(
        (await ask(`Go on (${prompts})`, undefined, { callId: "call-1" })).toolOutputs,
      ).toEqual([full!]);
    }
    const [stub] = (await ask("Hello again", undefined, { callId: "call-2" })).toolOutputs;
    expect(pointerIn(stub!)).toBeDefined();

    // One that was read in the new call stays, and goes once somebody types after it.
    const during = (await read({ callId: "call-2" })).toolOutputs;
    expect(during).toEqual([stub!, full!]);
    const [first, second] = (await ask("After the call")).toolOutputs;
    expect(first).toBe(stub!);
    expect(second).not.toContain("folding chairs");
    expect(pointerIn(second!)).not.toBe(pointerIn(first!));
  });

  test("stays in full while its request goes on, although the call or the daemon has ended", async () => {
    const [full] = (await read({ callId: "call-1" })).toolOutputs;
    const request = `prompt-${prompts}`;
    // A retry and an addition have commands of their own, and may come in another call.
    for (const [text, callId] of [
      ["Do the rest", undefined],
      ["Also look at the plan", "call-2"],
    ] as const) {
      expect((await ask(text, undefined, { callId, continues: request })).toolOutputs).toEqual([
        full!,
      ]);
      await restart();
    }
    // What the addition reads belongs to the same request.
    const both = (await read({ continues: request })).toolOutputs;
    expect(both).toEqual([full!, full!]);
    await restart();
    expect((await ask("Go on", undefined, { continues: request })).toolOutputs).toEqual(both);

    const { toolOutputs } = await ask("Something else");
    expect(toolOutputs).toHaveLength(2);
    expect(toolOutputs.join()).not.toContain("folding chairs");
    await restart();
    // Its time is over. A late word about that request does not bring it back.
    expect((await ask("And that?", undefined, { continues: request })).toolOutputs).toEqual(
      toolOutputs,
    );
  });

  test("stays in full for a request that is sent again because the daemon stopped", async () => {
    fixture.callToolFor("Read it", "read_chat");
    fixture.pause({ after: 1 });
    await send("Read it");
    await fixture.paused();
    await restart();
    fixture.resume();
    const { toolOutputs } = await ask("Try it again", undefined, { continues: "prompt-1" });
    expect(toolOutputs).toEqual([expect.stringContaining(TEXT)]);
    const [stub] = (await ask("And where?")).toolOutputs;
    expect(pointerIn(stub!)).toBeDefined();
  });

  test("stays in full for its request when an addition read it after the run had failed", async () => {
    const asked = Promise.withResolvers<void>();
    const fail = Promise.withResolvers<never>();
    const spy = spyOn(globalThis, "fetch").mockImplementationOnce((async () => {
      asked.resolve();
      return fail.promise;
    }) as unknown as typeof fetch);
    const controller = new AbortController();
    const events = await operator.events(controller.signal);
    const prompt = { kind: "prompt", ingestionPolicy: "eligible" } as const;
    try {
      await operator.dispatch({ ...prompt, commandId: "first", text: "Look" }, { tools: tools() });
      await asked.promise;
      fixture.callToolFor("Read it too", "read_chat");
      await operator.dispatch(
        { ...prompt, commandId: "added", text: "Read it too", delivery: "steer" },
        { voiceSteerTools: tools(), continues: "first" },
      );
      fail.reject(new TypeError("fetch failed"));
      for await (const { kind } of events) if (kind === "completed") controller.abort();
    } finally {
      spy.mockRestore();
    }
    const [full] = fixture.requests.at(-1)!.toolOutputs;
    expect(full).toContain(TEXT);
    expect((await ask("Go on", undefined, { continues: "first" })).toolOutputs).toEqual([full!]);
    const [stub] = (await ask("And where?")).toolOutputs;
    expect(pointerIn(stub!)).toBeDefined();
  });

  test("has the same stub after a restart, also for a request that had to wait", async () => {
    fixture.pause();
    fixture.callToolFor("Read it", "read_chat");
    await completed(2, async () => {
      await send("Read it");
      await send("And where?");
      fixture.resume();
    });
    const { lastUserText, toolOutputs } = fixture.requests.at(-1)!;
    expect(lastUserText).toBe("And where?");
    expect(pointerIn(toolOutputs[0]!)).toBeDefined();
    await restart();
    expect((await ask("And who?")).toolOutputs).toEqual(toolOutputs);
  });

  test("opens again as it was, for that request", async () => {
    const [full] = (await read()).toolOutputs;
    const [stub] = (await ask("And where?")).toolOutputs;
    await restart();
    const pointerId = pointerIn(stub!)!;
    const again = await ask("How many chairs?", ["peek_context", { pointerId, maxChars: 500 }]);
    expect(again.toolOutputs).toEqual([stub!, full!]);
    // It was read for this answer, and not only carried along.
    expect(captured().at(-1)).toContainEqual(MIRA);

    const [, second] = (await ask("Thank you")).toolOutputs;
    expect(second).not.toContain("folding chairs");
    const reopened = await ask("Again?", ["peek_context", { pointerId: pointerIn(second!)! }]);
    expect(reopened.toolOutputs.at(-1)).toBe(full!);
  });

  test("counts as outside text for the request that read it, also when only its stub is left", async () => {
    await read();
    const continues = `prompt-${prompts}`;
    for (const isRestarted of [false, true]) {
      if (isRestarted) await restart();
      untrusted = [];
      await ask(`Plan something else (${prompts})`, ["own_plan"]);
      await ask(`Go on (${prompts})`, ["own_plan"], { continues });
      expect(untrusted.map((sources) => !!sources?.includes("whatsapp"))).toEqual([false, true]);
    }
  });

  test.each([
    ["the daemon goes on", false],
    ["it restarts", true],
  ])("no longer counts as part of the thread, which stays whole (%s)", async (_, restarts) => {
    const options = { compaction: { compactAtTokens: 30_000, keepRecentTokens: 10 } };
    await restart(options);
    fixture.countTokens();
    more = " The garden was quiet again today.".repeat(2_300);
    await read();
    if (restarts) await restart(options);

    // Either is short enough, and both together are not.
    await ask(`And where? ${"I looked in the garden. ".repeat(2_500)}`);
    expect(fixture.requests).toHaveLength(3);
    expect(fixture.requests.at(-1)!.dialogue).toContain("assistant: It starts at half past seven.");
  });

  test.each([
    ["the daemon goes on", false],
    ["it restarts", true],
  ])("that a summary covers is not taken off what came after it (%s)", async (_, restarts) => {
    const options = {
      compaction: {
        compactAtTokens: 32_000,
        keepRecentTokens: 10,
        summarize: async () => "The dinner, condensed.",
      },
    };
    await restart(options);
    fixture.countTokens(2);
    fixture.answer(() => "Noted.");
    more = " The garden was quiet again today.".repeat(2_100);
    const callId = "call-1";
    await read({ callId });
    // The result was still there in full, and the summary for this one covers it.
    const later = `And where? ${"I looked in the garden. ".repeat(2_100)}`;
    const { dialogue } = await ask(later, undefined, { callId });
    expect(dialogue.join("\n")).toContain("The dinner, condensed.");

    // This one takes the results out, and has no answer that counts what is left.
    fixture.refuseNext({ status: 400, error: { code: "invalid_prompt" } });
    const controller = new AbortController();
    const events = await operator.events(controller.signal);
    await send("Who else comes?");
    for await (const { kind } of events) if (kind === "failed") controller.abort();
    if (restarts) await restart(options);

    // With the last request there is no room for this one.
    const next = await ask(`And then? ${"I looked again. ".repeat(2_000)}`);
    expect(next.dialogue.join("\n")).not.toContain("And where?");
  });

  test("does not change what the thread says it answered", async () => {
    await read();
    const asked = `prompt-${prompts}`;
    const given = operator.history!(asked);
    expect(
      given.flatMap((event) => (event.kind === "assistant-text" ? [event] : [])),
    ).toMatchObject([{ text: "It starts at half past seven.", sources: [MIRA] }]);
    const [stub] = (await ask("And where?")).toolOutputs;
    const records = recorded();
    for (const isRestarted of [false, true]) {
      if (isRestarted) await restart();
      expect(operator.history!(asked).slice(0, given.length)).toEqual(given);
      expect(JSON.stringify(operator.history!(asked))).not.toMatch(/folding chairs|ptr_tool_/u);
    }
    // To look is not to change: the records keep the text and the next request has the same stub.
    expect(recorded()).toBe(records);
    expect((await ask("And who?")).toolOutputs).toEqual([stub!]);
    expect(recorded()).toContain("folding chairs");
    expect(recorded()).not.toContain('\\"pointerId\\":\\"ptr_tool_');
  });

  test("goes from the record behind its stub when the source is withdrawn", async () => {
    const summary = "They hide the violin in the greenhouse.";
    const pointer = saveCall(ledger, "source", "a surprise", { summary, trusted: false });
    await ask("Hello");
    const opened = await ask("Open it", ["peek_context", { pointerId: pointer.pointerId }]);
    expect(opened.toolOutputs[0]).toContain("greenhouse");
    const [stub] = (await ask("And then?")).toolOutputs;
    const pointerId = pointerIn(stub!)!;
    expect(stub).not.toContain("greenhouse");
    expect(recorded()).toContain("greenhouse");

    reset(ledger, "source");
    expect(recorded()).not.toContain("greenhouse");
    for (const isRestarted of [false, true]) {
      if (isRestarted) await restart();
      const { toolOutputs, unspoken, dialogue } = await ask(`What was it (${prompts})?`, [
        "peek_context",
        { pointerId },
      ]);
      expect(toolOutputs.at(-1)).toContain("no longer kept");
      expect(unspoken).not.toContain("greenhouse");
      expect(dialogue).toContain("user: And then?");
    }
  });

  test("is not in a summary, and can still be opened after one", async () => {
    const [full] = (await read()).toolOutputs;
    const [stub] = (await ask("And where?")).toolOutputs;
    const summarized: string[] = [];
    const compaction = {
      compactAtTokens: 300,
      backgroundTriggerTokens: 299,
      keepRecentTokens: 1,
      summarize: ({ messages }: { messages: readonly unknown[] }) => {
        summarized.push(JSON.stringify(messages));
        return Promise.resolve(`They spoke about dinner: ${pointerIn(stub!)}`);
      },
    };
    await restart({ compaction });
    await ask("x".repeat(3_000), ["own_plan"]);
    expect(summarized.length).toBeGreaterThan(0);
    expect(summarized.join()).not.toContain("folding chairs");

    await restart();
    const pointerId = pointerIn(stub!)!;
    const again = await ask("How many chairs?", ["peek_context", { pointerId }]);
    expect(again.toolOutputs.at(-1)).toBe(full!);
    expect(again.toolOutputs).not.toContain(stub!);
  });
});

describe("nothing changes", () => {
  test("for what the daemon itself said", async () => {
    const { toolOutputs } = await ask("Plan", ["own_plan"]);
    expect(toolOutputs[0]).toContain("Buy walnuts");
    expect((await ask("And then?")).toolOutputs).toEqual(toolOutputs);
  });

  test("while the Brain has no way to open a stub", async () => {
    const { toolOutputs } = await read({ canPeek: false });
    const without = { canPeek: false };
    expect((await ask("And where?", undefined, without)).toolOutputs).toEqual(toolOutputs);
    expect(pointerIn((await ask("And when?")).toolOutputs[0]!)).toBeDefined();
  });

  test("in a conversation without outside results, which only grows", async () => {
    let before = "[";
    for (const text of ["Hello", "Plan", "Thanks"]) {
      const { unspoken } = await ask(text, text === "Plan" ? ["own_plan"] : undefined);
      expect(unspoken).toStartWith(before);
      before = unspoken.slice(0, -1);
    }
  });
});
