import { afterEach, expect, test } from "bun:test";
import type { OperatorContract, OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import {
  type BrainOperatorOptions,
  type BrainTranscriptRecord,
  type BrainTranscripts,
} from "./index.ts";
import { OwnersManager } from "./testing/owners-manager.ts";
import { fixtureAnthropicCredentials, startAnthropicFixture } from "./testing/anthropic-fixture.ts";
import { fixtureCredentials, startCodexSseFixture } from "./testing/codex-sse-fixture.ts";
import { untilTerminal } from "./testing/operator-fixture.ts";

const cleanup: Array<() => unknown> = [];
afterEach(() => {
  for (const undo of cleanup.splice(0).toReversed()) undo();
});

/** Tools with a definition each that shows in what is sent, and a record of the calls to them. */
const toolbox = (definitions: Record<string, string>, calls: string[] = []) =>
  ({
    tools: Object.entries(definitions).map(([name, description]) => ({
      name,
      description,
      inputSchema: z.object({ about: z.string() }),
    })),
    invoke: async (name) => {
      calls.push(name);
      return "done";
    },
  }) satisfies OperatorToolBinding;

const CHAT = { search: "Looks it up on the web", remind: "Saves a reminder" };
const REPORT = { write_to_owner: "Writes one message to the owner" };

const memory = () => {
  const threads = new Map<string, BrainTranscriptRecord[]>();
  return {
    load: (id) => threads.get(id) ?? [],
    commit: (id, record) => void threads.set(id, [...(threads.get(id) ?? []), record]),
  } satisfies BrainTranscripts;
};

const ask = async (operator: OperatorContract, text: string, tools: OperatorToolBinding) => {
  const events = (await operator.events())[Symbol.asyncIterator]();
  await operator.dispatch({ kind: "prompt", text, commandId: text }, { tools });
  expect((await untilTerminal(events)).at(-1)?.kind).toBe("completed");
};

const times = (sent: string, text: string) => sent.split(text).length - 1;

const manage = (options: Partial<BrainOperatorOptions>) => {
  const manager = new OwnersManager({
    systemPrompt: "You are a test brain.",
    ...options,
  });
  cleanup.push(() => manager.close());
  return manager;
};

async function terra(options: Partial<BrainOperatorOptions> = {}) {
  const fixture = startCodexSseFixture();
  cleanup.push(() => fixture.stop());
  const credentialsFile = await fixtureCredentials(true);
  const transcripts = memory();
  const start = () =>
    manage({ credentialsFile, transcripts, baseUrl: fixture.baseUrl, ...options }).create(
      "voice",
      1,
      { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] },
    );
  return { fixture, start, last: () => fixture.requests.at(-1)! };
}

async function claude(options: Partial<BrainOperatorOptions> = {}) {
  const fixture = startAnthropicFixture();
  // The key in the test environment, if any, would stop the route.
  const ambient = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  cleanup.push(
    () => fixture.stop(),
    () => ambient !== undefined && (process.env.ANTHROPIC_API_KEY = ambient),
  );
  const anthropicKeyFile = await fixtureAnthropicCredentials();
  const transcripts = memory();
  const start = () =>
    manage({
      anthropicKeyFile,
      transcripts,
      anthropicTestBaseUrl: fixture.baseUrl,
      ...options,
    }).create("voice", 1, {
      instanceId: "anthropic",
      model: "claude-opus-5-6",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
  /** Each message without its mark for the cache, which moves on, and without the effort after it. */
  const messages = (request = fixture.requests.at(-1)!) =>
    request.messages
      .slice(0, -1)
      .map((message) => JSON.stringify(message).replace(/,"cache_control":\{[^}]*\}/gu, ""));
  return {
    fixture,
    start,
    messages,
    last: () => JSON.stringify(fixture.requests.at(-1)!.tools) + messages().join("\n"),
  };
}

test("Terra is given each definition once, however many reports come between", async () => {
  const { fixture, start, last } = await terra();
  const operator = await start();
  await ask(operator, "one", toolbox(CHAT));
  for (const text of ["two", "three"]) {
    await ask(operator, `report ${text}`, toolbox(REPORT));
    expect(last().tools).toEqual(["write_to_owner"]);
    await ask(operator, text, toolbox(CHAT));
    expect(last().tools.toSorted()).toEqual(["remind", "search"]);
  }
  for (const definition of Object.values({ ...CHAT, ...REPORT }))
    expect(times(last().unspoken, definition)).toBe(1);
  // What was sent stays as it was, so the provider can go on from it.
  for (const [index, { dialogue }] of fixture.requests.entries())
    if (index) {
      const before = fixture.requests[index - 1]!.dialogue;
      expect(dialogue.slice(0, before.length)).toEqual(before);
    }
});

test("a tool that is new, gone or changed reaches Terra with the next request", async () => {
  const { start, last } = await terra();
  const operator = await start();
  await ask(operator, "one", toolbox(CHAT));
  await ask(operator, "report", toolbox(REPORT));
  await ask(operator, "two", toolbox({ search: "Looks it up in the library", mail: "Reads mail" }));
  expect(last().tools.toSorted()).toEqual(["mail", "search"]);
  expect(times(last().unspoken, "Looks it up in the library")).toBe(1);
  expect(times(last().unspoken, "Reads mail")).toBe(1);

  // The first definition is not the one that holds, so it is sent as a whole again.
  await ask(operator, "three", toolbox(CHAT));
  expect(last().tools.toSorted()).toEqual(["remind", "search"]);
  expect(times(last().unspoken, CHAT.search)).toBe(2);
  expect(times(last().unspoken, CHAT.remind)).toBe(1);
});

test("a call reaches only the tools of its own request, whatever Terra was told of", async () => {
  const { fixture, start } = await terra();
  const operator = await start();
  const calls: string[] = [];
  await ask(operator, "one", toolbox(CHAT, calls));
  const search = (text: string) => fixture.callToolFor(text, "search", { about: "tides" });
  search("report");
  await ask(operator, "report", toolbox(REPORT, calls));
  expect(calls).toEqual([]);
  search("two");
  await ask(operator, "two", toolbox(CHAT, calls));
  expect(calls).toEqual(["search"]);
});

test("Terra is given each definition once after a restart, and after a summary", async () => {
  let isDue = false;
  const { start, last } = await terra({
    compaction: {
      get compactAtTokens() {
        return isDue ? 1 : 400_000;
      },
      keepRecentTokens: 10,
      summarize: async () => "They spoke about the tides.",
    },
  });
  const first = await start();
  await ask(first, "one", toolbox(CHAT));
  await ask(first, "report", toolbox(REPORT));
  const second = await start();
  await ask(second, "two", toolbox(CHAT));
  expect(last().tools.toSorted()).toEqual(["remind", "search"]);
  expect(times(last().unspoken, CHAT.search)).toBe(1);

  await ask(second, "report again", toolbox(REPORT));
  isDue = true;
  await ask(second, "three", toolbox(CHAT));
  isDue = false;
  expect(last().unspoken).toContain("They spoke about the tides.");
  expect(last().tools.toSorted()).toEqual(["remind", "search"]);
  await ask(second, "a third report", toolbox(REPORT));
  await ask(second, "four", toolbox(CHAT));
  expect(last().tools.toSorted()).toEqual(["remind", "search"]);
  expect(times(last().unspoken, CHAT.search)).toBe(1);
});

test("Claude is given each definition once, however many reports come between", async () => {
  const { fixture, start, messages, last } = await claude();
  let operator = await start();
  await ask(operator, "one", toolbox(CHAT));
  await ask(operator, "report", toolbox(REPORT));
  await ask(operator, "two", toolbox(CHAT));
  operator = await start();
  await ask(operator, "another report", toolbox(REPORT));
  await ask(operator, "three", toolbox(CHAT));
  for (const definition of Object.values(CHAT)) expect(times(last(), definition)).toBe(1);
  expect(messages().at(-1)).toBe(
    JSON.stringify({
      role: "system",
      content: [
        { type: "tool_removal", tool: { type: "tool_reference", name: "write_to_owner" } },
        { type: "tool_addition", tool: { type: "tool_reference", name: "search" } },
        { type: "tool_addition", tool: { type: "tool_reference", name: "remind" } },
      ],
    }),
  );
  for (const [index, request] of fixture.requests.entries()) {
    expect(request.tools).toEqual(fixture.requests[0]!.tools);
    if (index) {
      const before = messages(fixture.requests[index - 1]);
      expect(messages(request).slice(0, before.length)).toEqual(before);
    }
  }
});

test("Claude is given a definition that changed, and no reference to one it replaced", async () => {
  const { start, last } = await claude();
  const operator = await start();
  await ask(operator, "one", toolbox(CHAT));
  await ask(operator, "two", toolbox({ ...CHAT, search: "Looks it up in the library" }));
  expect(times(last(), "Looks it up in the library")).toBe(1);
  await ask(operator, "report", toolbox(REPORT));
  await ask(operator, "three", toolbox(CHAT));
  expect(times(last(), CHAT.search)).toBe(2);
  expect(times(last(), CHAT.remind)).toBe(1);
});

test("Claude is given in full what its own list lacks, each time", async () => {
  const { start, last } = await claude();
  const operator = await start();
  await ask(operator, "report", toolbox(REPORT));
  await ask(operator, "one", toolbox(CHAT));
  await ask(operator, "another report", toolbox(REPORT));
  await ask(operator, "two", toolbox(CHAT));
  expect(times(last(), CHAT.search)).toBe(2);
  expect(times(last(), REPORT.write_to_owner)).toBe(1);
});
