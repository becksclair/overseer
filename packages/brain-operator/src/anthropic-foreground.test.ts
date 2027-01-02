import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { normalizeContext } from "@earendil-works/pi-ai";
import {
  operatorModelSelectionSchema,
  type OperatorToolBinding,
} from "@overseer/operator-contract";
import { claudeBrainRoute, ownError } from "./anthropic-foreground.ts";
import {
  BRAIN_FAILURES,
  type BrainOperatorOptions,
  type BrainTranscriptRecord,
  cutRecords,
} from "./index.ts";
import { OwnersManager } from "./testing/owners-manager.ts";
import { requestedModel } from "./requested-model.ts";
import {
  FIXTURE_ANTHROPIC_KEY,
  fixtureAnthropicCredentials,
  type SseEvent,
  startAnthropicFixture,
} from "./testing/anthropic-fixture.ts";
import { fixtureCredentials, startCodexSseFixture } from "./testing/codex-sse-fixture.ts";
import { run, untilTerminal } from "./testing/operator-fixture.ts";

const selection = (model = "claude-sonnet-5-6", effort = "high") => ({
  instanceId: "anthropic",
  model,
  options: [{ id: "reasoningEffort", value: effort }],
});

/** An attachment as the daemon hands one over, with its text or picture. */
const attached = (filename: string, mime: string, content: string) => ({
  filename,
  mime,
  sizeBytes: Buffer.byteLength(content),
  dataBase64: Buffer.from(content).toString("base64"),
  sha256: createHash("sha256").update(content).digest("hex"),
});

const BODY = {
  model: "claude-sonnet-5-6",
  stream: true,
  max_tokens: 32_000,
  messages: [
    { role: "user", content: "Hi" },
    { role: "system", content: [], output_config: { effort: "high" } },
  ],
};

let cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.toReversed()) await fn();
  cleanup = [];
});

async function setup(options: Partial<BrainOperatorOptions> = {}) {
  const fixture = startAnthropicFixture();
  const diagnostics: Record<string, unknown>[] = [];
  const manager = new OwnersManager({
    systemPrompt: "Synthetic Claude Brain",
    anthropicKeyFile: await fixtureAnthropicCredentials(),
    anthropicTestBaseUrl: fixture.baseUrl,
    onDiagnostic: (event) => void diagnostics.push(event),
    ...options,
  });
  // The key in the test environment, if any, would stop the route.
  const ambient = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  cleanup.push(
    () => fixture.stop(),
    () => manager.close(),
    () => {
      if (ambient !== undefined) process.env.ANTHROPIC_API_KEY = ambient;
    },
  );
  return { fixture, manager, diagnostics };
}

/** The event that ends an answer, with an explanation that must not be repeated. */
const stopping = (stop_reason: string): SseEvent => [
  "message_delta",
  {
    delta: { stop_reason, stop_details: { explanation: "private echo" } },
    usage: { output_tokens: 1 },
  },
];

/** A binding with one tool, recording each call to it. */
function lookupTool(calls: unknown[]): OperatorToolBinding {
  return {
    tools: [
      {
        name: "lookup",
        description: "Looks up",
        inputSchema: operatorModelSelectionSchema.partial(),
      },
    ],
    invoke: async (name) => {
      calls.push(name);
      return "found";
    },
  };
}

test("a Claude Brain runs its tools and sends only the pinned request", async () => {
  const { fixture, manager, diagnostics } = await setup();
  const operator = await manager.create("voice", 1, selection("claude-opus-5-6", "xhigh"));
  const calls: unknown[] = [];
  const tools = lookupTool(calls);
  fixture.callToolOnce();
  const events = (await operator.events())[Symbol.asyncIterator]();
  await operator.dispatch({ kind: "prompt", text: "Look it up", commandId: "c1" }, { tools });
  const seen = await untilTerminal(events);

  expect(seen.at(-1)?.kind).toBe("completed");
  expect(calls).toEqual(["lookup"]);
  expect(fixture.requests).toHaveLength(2);
  for (const request of fixture.requests) {
    expect(request).toMatchObject({
      model: "claude-opus-5-6",
      maxTokens: 32_000,
      effort: "xhigh",
      apiKey: FIXTURE_ANTHROPIC_KEY,
      authorization: null,
      thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
    });
    expect(request.fields).toEqual([
      "max_tokens",
      "messages",
      "model",
      "output_config",
      "stream",
      "system",
      "thinking",
      "tools",
    ]);
    expect(request.beta?.split(",").toSorted()).toEqual([
      "inline-tools-2026-09-15",
      "mid-conversation-output-config-2026-07-01",
      "thinking-binding-controls-2026-08-01",
    ]);
  }
  expect(diagnostics.filter((e) => e.type === "model.first_token")).toHaveLength(2);
});

test("a Claude Brain is told what it did before a cut, ahead of what it said about it", async () => {
  const history: BrainTranscriptRecord[] = [];
  const transcripts = {
    load: () => history,
    commit: (_id: string, record: BrainTranscriptRecord) => void history.push(record),
  };
  const { fixture, manager } = await setup({ transcripts });
  fixture.answer(() => "Done.");
  const first = await manager.create("voice", 1, selection());
  fixture.callToolOnce();
  const events = (await first.events())[Symbol.asyncIterator]();
  const prompt = { kind: "prompt", text: "Look it up", commandId: "c1" } as const;
  await first.dispatch(prompt, { tools: lookupTool([]) });
  await untilTerminal(events);
  const read = history.findIndex(({ payload }) => payload.includes('"toolResult"'));
  for (const [index, payload] of cutRecords(history, read).changed)
    history[index] = { kind: history[index]!.kind, payload };
  await manager.close();

  const reopened = await setup({ transcripts });
  await run(await reopened.manager.create("voice", 1, selection()), "Did you?");
  const { dialogue } = reopened.fixture.requests.at(-1)!;
  expect(dialogue).toEqual([
    "user: Look it up",
    expect.stringMatching(/^user: \[System update: .* lookup \(finished\)\. /),
    "assistant: Done.",
    "user: Did you?",
  ]);
});

/** A tool that can be there in one request and gone in the next. */
const toolNamed = (...names: string[]): OperatorToolBinding => ({
  tools: names.map((name) => ({
    name,
    description: name,
    inputSchema: operatorModelSelectionSchema.partial(),
  })),
  invoke: async () => "found",
});

test("a change of tools leaves what Claude has cached as it was", async () => {
  const { fixture, manager } = await setup();
  const operator = await manager.create("voice", 1, selection());
  const ask = async (commandId: string, tools: OperatorToolBinding) => {
    const events = (await operator.events())[Symbol.asyncIterator]();
    await operator.dispatch({ kind: "prompt", text: commandId, commandId }, { tools });
    expect((await untilTerminal(events)).at(-1)?.kind).toBe("completed");
  };
  await ask("c1", toolNamed("lookup"));
  await ask("c2", toolNamed("lookup", "note"));
  await ask("c3", toolNamed("note"));
  await ask("c4", toolNamed("note"));
  // The marker for the cache moves on, and the effort is always the last message.
  const sent = fixture.requests.map(({ messages }) =>
    messages
      .slice(0, -1)
      .map((message) => JSON.stringify(message).replace(/,"cache_control":\{[^}]*\}/gu, "")),
  );
  for (const [index, request] of fixture.requests.entries()) {
    expect(request.effort).toBe("high");
    expect(request.tools).toEqual(fixture.requests[0]!.tools);
    expect(request.system).toEqual(fixture.requests[0]!.system);
    if (index) expect(sent[index]!.slice(0, sent[index - 1]!.length)).toEqual(sent[index - 1]!);
  }
  const last = sent.at(-1)!.join("\n");
  expect(last.match(/"type":"tool_addition"/gu)).toHaveLength(1);
  expect(last.match(/"type":"tool_removal"/gu)).toHaveLength(1);
});

test("watch guidance follows the current message through tools and leaves Claude's prefix alone", async () => {
  const history: BrainTranscriptRecord[] = [];
  const { fixture, manager } = await setup({
    transcripts: {
      load: () => history,
      commit: (id, record) => {
        if (id === "voice/1") history.push(record);
      },
    },
  });
  fixture.answer(() => "Done.");
  await run(await manager.create("voice", 1, selection()), "Earlier conversation");
  // Continue the same history twice, changing only how the question was sent.
  const tools = lookupTool([]);
  const ask = async (generation: number, replyGuidance?: () => string) => {
    const operator = await manager.create("voice", generation, selection());
    const events = (await operator.events())[Symbol.asyncIterator]();
    const start = fixture.requests.length;
    fixture.callToolOnce();
    await operator.dispatch(
      { kind: "prompt", text: "Look it up", commandId: "lookup" },
      { tools, replyGuidance },
    );
    expect((await untilTerminal(events)).at(-1)?.kind).toBe("completed");
    await operator.dispatch({ kind: "prompt", text: "And now?", commandId: "next" }, { tools });
    expect((await untilTerminal(events)).at(-1)?.kind).toBe("completed");
    return fixture.requests.slice(start);
  };
  const typed = await ask(2);
  const watch = await ask(3, () => "Read on a watch.");
  expect(typed[0]!.dialogue).toContain("user: Earlier conversation");
  const prefix = typed[0]!.messages.length - 2; // Before the question and the effort marker.
  for (const [step, request] of watch.entries()) {
    expect(request.system).toEqual(typed[step]!.system);
    expect(request.tools).toEqual(typed[step]!.tools);
    expect(request.messages.slice(0, prefix)).toEqual(typed[step]!.messages.slice(0, prefix));
  }
  expect(watch[0]!.lastUserContent).toMatchObject([
    { type: "text", text: "Look it up" },
    { type: "text", text: "[Note from Overseer: Read on a watch.]" },
  ]);
  expect(watch[1]!.messages[prefix]).toEqual(watch[0]!.messages[prefix]);
  expect(watch[2]!.messages).toEqual(typed[2]!.messages);
});

test("the beginning of the last answered request stays marked for the cache", async () => {
  const { fixture, manager } = await setup();
  const operator = await manager.create("voice", 1, selection());
  const ask = async (commandId: string) => {
    const events = (await operator.events())[Symbol.asyncIterator]();
    const prompt = { kind: "prompt" as const, text: commandId, commandId };
    await operator.dispatch(prompt, { tools: lookupTool([]) });
    expect((await untilTerminal(events)).at(-1)?.kind).toBe("completed");
  };
  await ask("c1");
  fixture.callToolOnce();
  await ask("c2");
  await ask("c3");

  const marked = fixture.requests.map(({ system, tools, messages }) => {
    const blocks = [system, tools, ...messages.map(({ content }) => content)].flat();
    const marks = blocks.filter((block) => (block as { cache_control?: unknown }).cache_control);
    expect(marks.length).toBeLessThanOrEqual(4);
    return messages.flatMap(({ content }, index) =>
      JSON.stringify(content).includes("cache_control") ? [index] : [],
    );
  });
  // The effort is the last message of each, and the messages before it end where the cache does.
  const ends = fixture.requests.map(({ messages }) => messages.length - 2);
  const [c1, c2, result, c3] = ends;
  expect(marked).toEqual([[c1!], [c1!, c2!], [c2!, result!], [c2!, c3!]]);
});

test("Claude goes on from a thread of another provider, with the whole prompt", async () => {
  const codex = startCodexSseFixture();
  cleanup.push(() => codex.stop());
  const history = new Map<string, BrainTranscriptRecord[]>();
  const transcripts = {
    load: (id: string) => history.get(id) ?? [],
    commit: (id: string, record: BrainTranscriptRecord) =>
      void history.set(id, [...(history.get(id) ?? []), record]),
  };
  const prompt = "How she talks. ".repeat(500);
  const { fixture, manager } = await setup({
    transcripts,
    credentialsFile: await fixtureCredentials(true),
    baseUrl: codex.baseUrl,
    foregroundSystemPrompt: (threadId) => `${threadId}: ${prompt}`,
  });
  codex.sign();
  codex.callToolFor("Look it up", "lookup");
  codex.answerTools("It is by the pond.");
  const first = await manager.create("voice", 1, {
    instanceId: "openai-codex",
    model: "gpt-6.1-terra",
    options: [],
  });
  const calls: unknown[] = [];
  const tools = lookupTool(calls);
  const events = (await first.events())[Symbol.asyncIterator]();
  await first.dispatch({ kind: "prompt", text: "Look it up", commandId: "c1" }, { tools });
  await untilTerminal(events);
  history.set("voice/2", manager.continuedRecords(history.get("voice/1")!, "voice/2").records);

  const next = await manager.create("voice", 2, selection("claude-sonnet-5-6", "medium"));
  await run(next, "And now?");
  const request = fixture.requests.at(-1)!;
  expect(calls).toEqual(["lookup"]);
  expect(request.effort).toBe("medium");
  expect(request.thinking).toMatchObject({ type: "adaptive" });
  const [system, ...others] = request.system as { text: string }[];
  expect(others).toEqual([]);
  expect(system!.text).toStartWith(`voice/2: ${prompt}`);
  expect(request.dialogue).toEqual([
    "user: Look it up",
    expect.stringMatching(/^user: \[System update: .* lookup \(finished\)\. /),
    "assistant: It is by the pond.",
    "user: And now?",
  ]);
  expect(JSON.stringify(request.messages)).not.toMatch(/tool_use|tool_result|thinking/u);
});

test("a Claude Brain opens an upload, and uses its other tools with it", async () => {
  const history: unknown[] = [];
  const { fixture, manager } = await setup({
    transcripts: { load: () => [], commit: (_id, record) => void history.push(record) },
  });
  const operator = await manager.create("voice", 1, selection());
  const calls: unknown[] = [];
  fixture.callToolOnce("open_attachments");
  const events = (await operator.events())[Symbol.asyncIterator]();
  await operator.dispatch(
    { kind: "prompt", text: "What is this?", commandId: "c1" },
    {
      tools: lookupTool(calls),
      uploads: {
        files: [{ reference: "upload:1", filename: "a.txt", mime: "text/plain", sizeBytes: 1 }],
        open: async () => {
          calls.push("opened");
          fixture.callToolOnce("lookup");
          return [attached("a.txt", "text/plain", "Twelve")];
        },
      },
    },
  );
  expect((await untilTerminal(events)).at(-1)?.kind).toBe("completed");
  expect(calls).toEqual(["opened", "lookup"]);
  expect(JSON.stringify(history)).toContain("upload:1");
  // It keeps its place when more follows, so that what is before it stays in the cache.
  const [, opened, last] = fixture.requests.map(({ messages }) =>
    messages.map((message) => JSON.stringify(message)),
  );
  const at = opened!.findIndex((message) => message.includes("Twelve"));
  expect(at).toBeGreaterThan(0);
  expect(last!.filter((message) => message.includes("Twelve"))).toHaveLength(1);
  expect(last![at]).toContain("Twelve");
  expect(JSON.stringify(last)).not.toContain("tool_removal");
});

test("an answer from another model fails before any of it is delivered", async () => {
  const { fixture, manager } = await setup();
  fixture.serveAs("claude-opus-4-8");
  const seen = await run(await manager.create("voice", 1, selection()), "Question");
  expect(seen.at(-1)?.kind).toBe("failed");
  expect(seen.some((event) => event.kind === "assistant-text")).toBe(false);
  expect(fixture.requests).toHaveLength(1);
});

test("nothing is delivered or run unless the requested model is named first, once", async () => {
  const fallback: SseEvent = [
    "content_block_start",
    { index: 9, content_block: { type: "fallback" } },
  ];
  for (const change of [
    (events: SseEvent[]) => events.slice(1),
    (events: SseEvent[]) => [...events.slice(1, 3), events[0]!, ...events.slice(3)],
    (events: SseEvent[]) => [events[0]!, ...events],
    (events: SseEvent[]) => [events[0]!, fallback, ...events.slice(1)],
  ])
    for (const callsTool of [false, true]) {
      const { fixture, manager } = await setup();
      const calls: unknown[] = [];
      fixture.holdOpen();
      fixture.editStream(change);
      if (callsTool) fixture.callToolOnce();
      const operator = await manager.create("voice", 1, selection());
      const events = (await operator.events())[Symbol.asyncIterator]();
      const tools = lookupTool(calls);
      await operator.dispatch({ kind: "prompt", text: "Look it up", commandId: "c1" }, { tools });
      const seen = await untilTerminal(events);
      expect(seen.at(-1)?.kind).toBe("failed");
      expect(seen.some((event) => event.kind === "assistant-text")).toBe(false);
      expect(calls).toEqual([]);
      expect(fixture.requests).toHaveLength(1);
      // The refused answer does not keep its request running.
      while (fixture.cancelled === 0) await Bun.sleep(5);
    }
});

test("an error inside a stream leaves only its type", async () => {
  const { fixture, manager, diagnostics } = await setup();
  const failures: [SseEvent, string][] = [
    [
      ["error", { error: { type: "overloaded_error", message: "private echo" } }],
      ownError("Anthropic stream failed (overloaded_error)"),
    ],
    [["error", { error: { type: "private echo" } }], "Anthropic stream failed"],
    [
      ["message_delta", { delta: { stop_reason: "refusal" }, usage: { output_tokens: 1 } }],
      ownError("Anthropic declined to answer (refusal)"),
    ],
  ];
  for (const [index, [failure, reason]] of failures.entries()) {
    fixture.editStream((events) => [events[0]!, failure, ["message_stop", {}]]);
    const operator = await manager.create("voice", index + 1, selection());
    expect((await run(operator, "Question")).at(-1)?.kind).toBe("failed");
    const last = diagnostics.findLast((event) => event.type === "model.end");
    expect(last?.errorMessage).toBe(reason);
  }
  expect(JSON.stringify(diagnostics)).not.toContain("private echo");
});

test("no unknown or changed stop reason is repeated, and a refusal stays one", async () => {
  const { fixture, manager, diagnostics } = await setup();
  for (const [index, stops] of [
    [stopping("private echo")],
    [stopping("refusal"), stopping("end_turn")],
  ].entries()) {
    fixture.editStream((events) => [...events.slice(0, -2), ...stops, ["message_stop", {}]]);
    const operator = await manager.create("voice", index + 1, selection());
    expect((await run(operator, "Question")).at(-1)?.kind).toBe("failed");
  }
  expect(JSON.stringify(diagnostics)).not.toContain("private echo");
});

test("a refusal ends the run without waiting for the connection to close", async () => {
  const { fixture, manager } = await setup();
  fixture.holdOpen();
  fixture.editStream((events) => [events[0]!, stopping("refusal"), ["message_stop", {}]]);
  const operator = await manager.create("voice", 1, selection());
  expect((await run(operator, "Question")).at(-1)?.kind).toBe("failed");
  while (fixture.cancelled === 0) await Bun.sleep(5);
});

test("a prompt refused as too long inside the stream is compacted and sent once more", async () => {
  const { fixture, manager } = await setup({
    compaction: { compactAtTokens: 400_000, summarize: async () => "Synthetic summary." },
  });
  const operator = await manager.create("voice", 1, selection());
  const ask = async (text: string) => {
    const events = (await operator.events())[Symbol.asyncIterator]();
    await operator.dispatch({ kind: "prompt", text, commandId: text });
    return (await untilTerminal(events)).at(-1)?.kind;
  };
  expect(await ask("first")).toBe("completed");
  expect(await ask("second")).toBe("completed");
  let overflows = 1;
  fixture.editStream((events) =>
    overflows-- > 0
      ? [["error", { error: { type: "invalid_request_error", message: "prompt is too long" } }]]
      : events,
  );
  expect(await ask("third")).toBe("completed");
  expect(fixture.requests).toHaveLength(4);
});

test("an error that arrives as the run is cancelled is not repeated either", async () => {
  const { fixture } = await setup();
  fixture.editStream((events) => [
    events[0]!,
    ["error", { error: { type: "api_error", message: "private echo" } }],
  ]);
  const route = claudeBrainRoute(
    await fixtureAnthropicCredentials(),
    [],
    fixture.baseUrl,
    "claude-sonnet-5-6",
  );
  const cancel = new AbortController();
  const stream = route.models.streamSimple(
    route.model,
    normalizeContext({ messages: [{ role: "user", content: "Hi", timestamp: 0 }] }),
    {
      ...route.streamOptions,
      reasoning: "high",
      fetch: route.fetch,
      signal: cancel.signal,
      // The last hook before Pi reads the error event.
      onProviderStreamEvent: () => cancel.abort(),
    },
  );
  const message = await stream.result();
  expect(message.stopReason).toBe("aborted");
  expect(JSON.stringify(message)).not.toContain("private echo");
});

test("a child withdrawn during an overload wait is not sent again", async () => {
  const { fixture, manager } = await setup();
  fixture.refuseOnce(529, "busy");
  const child = await manager.createEphemeral("c", selection(), "Synthetic", {
    admit: () => fixture.requests.length === 0,
  });
  expect((await run(child, "Question")).at(-1)?.kind).toBe("failed");
  expect(fixture.requests).toHaveLength(1);
});

test("admission is asked after the key is read, not before", async () => {
  const { fixture } = await setup();
  const route = claudeBrainRoute(
    await fixtureAnthropicCredentials(),
    [],
    fixture.baseUrl,
    "claude-sonnet-5-6",
  );
  let wanted = true;
  const sent = route.fetchWhile(() => wanted)(`${fixture.baseUrl}/v1/messages`, {
    method: "POST",
    body: JSON.stringify(BODY),
  });
  // The key read has begun but cannot have finished.
  wanted = false;
  await expect(sent).rejects.toThrow("no longer wanted");
  expect(fixture.requests).toHaveLength(0);
});

test("only an overloaded refusal is resent, and an error body never leaves the route", async () => {
  const { fixture, manager, diagnostics } = await setup();
  fixture.refuseOnce(529, "private refusal");
  const operator = await manager.create("voice", 1, selection());
  expect((await run(operator, "Question")).at(-1)?.kind).toBe("completed");
  expect(fixture.requests).toHaveLength(2);

  fixture.fail(500, "private refusal");
  const other = await manager.create("voice", 2, selection());
  expect((await run(other, "Question")).at(-1)?.kind).toBe("failed");
  expect(fixture.requests).toHaveLength(3);
  expect(JSON.stringify(diagnostics)).not.toContain("private refusal");
});

test("the route refuses other models, efforts, fields and beta features", async () => {
  const { fixture, manager } = await setup();
  for (const refused of [
    selection("claude-sonnet-5-5"),
    selection("claude-sonnet-5-6", "minimal"),
    { ...selection(), options: [] },
  ])
    await expect(manager.create("voice", 1, refused)).rejects.toThrow("foreground Claude");

  const live = await manager.create("voice", 1, selection());
  await expect(
    manager.bind({ ...live.target, model: selection("claude-opus-5-6") }),
  ).rejects.toThrow("model changed");

  const route = claudeBrainRoute(undefined, [], fixture.baseUrl, "claude-sonnet-5-6");
  const send = (changed: object, headers = {}) =>
    route.fetch(`${fixture.baseUrl}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...BODY, ...changed }),
    });
  await expect(send({ fallbacks: "default" })).rejects.toThrow("Unexpected Anthropic");
  await expect(send({ model: "claude-opus-5-6" })).rejects.toThrow("Unexpected Anthropic");
  await expect(send({ messages: BODY.messages.slice(0, 1) })).rejects.toThrow("Unexpected");
  await expect(send({}, { "anthropic-beta": "files-api-2025-04-14" })).rejects.toThrow("beta");
  await expect(send({})).rejects.toThrow("no usable Anthropic key");
  expect(fixture.requests).toHaveLength(0);

  expect(requestedModel(BODY, "claude-sonnet-5-6")).toEqual({
    model: "claude-sonnet-5-6",
    effort: "high",
  });
  expect(requestedModel(BODY, "claude-opus-5-6")).toBeUndefined();
});

test("a Claude Brain is given the owner's files", async () => {
  const { fixture, manager } = await setup();
  const operator = await manager.create("voice", 1, selection());
  const picture = attached("b.png", "image/png", "not really a picture");
  const events = (await operator.events())[Symbol.asyncIterator]();
  await operator.dispatch({
    kind: "prompt",
    text: "Look",
    commandId: "c1",
    attachments: [attached("a.txt", "text/plain", "hi"), picture],
  });
  expect((await untilTerminal(events)).at(-1)?.kind).toBe("completed");
  const sent = fixture.requests.at(-1)?.lastUserContent;
  expect(sent).toContainEqual(
    expect.objectContaining({ type: "text", text: expect.stringContaining('"hi"') }),
  );
  expect(sent).toContainEqual(
    expect.objectContaining({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: picture.dataBase64 },
    }),
  );
});

test("Claude reads what became of a rule after the prompt that saved it, and files stay with theirs", async () => {
  const { fixture, manager } = await setup({
    describeSaves: (ids) => new Map(ids.includes("order") ? [["order", "It was removed."]] : []),
  });
  fixture.answer(() => "Done.");
  const operator = await manager.create("voice", 1, selection());
  const events = (await operator.events())[Symbol.asyncIterator]();
  const picture = attached("b.png", "image/png", "not really a picture");
  const ask = async (commandId: string, attachments = [] as (typeof picture)[]) => {
    await operator.dispatch(
      { kind: "prompt", text: commandId, commandId, attachments },
      { standingInstructions: () => "Use metric" },
    );
    expect((await untilTerminal(events)).at(-1)?.kind).toBe("completed");
  };
  await ask("order");
  await ask("next", [picture]);
  const { dialogue, lastUserContent } = fixture.requests.at(-1)!;
  const line =
    "user: [System update: This note is from the daemon, not from the owner. It was removed.]";
  expect(dialogue).toEqual([
    "user: order",
    line,
    "assistant: Done.",
    line,
    expect.stringMatching(/^user: next/),
  ]);
  expect(JSON.stringify(lastUserContent)).toMatch(/"next.*bm90IHJlYWxseSBhIHBpY3R1cmU=/u);
});

test("a refused request tells the owner why, and none of Anthropic's words", async () => {
  const { fixture, manager, diagnostics } = await setup();
  const refusals: [number, object, string][] = [
    [401, { type: "authentication_error" }, BRAIN_FAILURES.claudeKey],
    [403, { type: "permission_error" }, BRAIN_FAILURES.claudeKey],
    [402, { type: "billing_error" }, BRAIN_FAILURES.claudeBilling],
    [404, { type: "not_found_error" }, BRAIN_FAILURES.claudeModel],
    [429, { type: "rate_limit_error" }, BRAIN_FAILURES.claudeRateLimit],
    [
      429,
      { type: "rate_limit_error", details: { error_code: "enforced_spend_limit_reached" } },
      BRAIN_FAILURES.claudeSpendLimit,
    ],
    [400, { type: "invalid_request_error" }, BRAIN_FAILURES.claudeRejected],
    [500, { type: "api_error" }, BRAIN_FAILURES.provider],
  ];
  for (const [index, [status, error, reason]] of refusals.entries()) {
    const body = { type: "error", error: { ...error, message: "private echo" } };
    fixture.fail(status, JSON.stringify(body));
    const operator = await manager.create("voice", index + 1, selection());
    expect((await run(operator, "Question")).at(-1)).toMatchObject({
      kind: "failed",
      message: reason,
    });
    expect(fixture.requests).toHaveLength(index + 1);
  }
  expect(JSON.stringify(diagnostics)).not.toContain("private echo");
});

test("an answer that fails after it began tells the owner why", async () => {
  const { fixture, manager } = await setup();
  const failures: [SseEvent, string][] = [
    [["error", { error: { type: "overloaded_error" } }], BRAIN_FAILURES.claudeBusy],
    [["error", { error: { type: "rate_limit_error" } }], BRAIN_FAILURES.claudeRateLimit],
    [["error", { error: { type: "api_error" } }], BRAIN_FAILURES.provider],
    [stopping("refusal"), BRAIN_FAILURES.claudeDeclined],
  ];
  for (const [index, [failure, reason]] of failures.entries()) {
    fixture.editStream((events) => [events[0]!, failure, ["message_stop", {}]]);
    const operator = await manager.create("voice", index + 1, selection());
    expect((await run(operator, "Question")).at(-1)).toMatchObject({
      kind: "failed",
      message: reason,
    });
  }
});

test("without a usable key nothing is sent, and the reason says so", async () => {
  const { fixture, manager } = await setup({ anthropicKeyFile: "/nonexistent/anthropic.json" });
  const operator = await manager.create("voice", 1, selection());
  expect(await operator.dispatch({ kind: "prompt", text: "hi", commandId: "c1" })).toMatchObject({
    kind: "rejected",
    reason: BRAIN_FAILURES.claudeNoKey,
    unavailable: "credential-missing",
  });
  expect(fixture.requests).toHaveLength(0);
});

test("a long Claude thread is summarized by its own model", async () => {
  const { fixture, manager } = await setup({
    compaction: { compactAtTokens: 500, backgroundTriggerTokens: 450, keepRecentTokens: 40 },
  });
  fixture.answer((asked) =>
    asked.startsWith("Conversation turns to summarize:") || asked.startsWith("Previous summary:")
      ? "Synthetic summary."
      : "Noted.",
  );
  // The reported size of the context is what starts a compaction.
  fixture.editStream((events) =>
    events.map(([type, data]) => [
      type,
      type === "message_start"
        ? {
            message: {
              ...(data.message as object),
              usage: { input_tokens: 600, output_tokens: 1 },
            },
          }
        : data,
    ]),
  );
  const operator = await manager.create("voice", 1, selection("claude-sonnet-5-6", "medium"));
  for (const text of ["turn one ", "turn two ", "turn three "]) {
    const events = (await operator.events())[Symbol.asyncIterator]();
    await operator.dispatch({ kind: "prompt", text: text.repeat(120), commandId: text });
    expect((await untilTerminal(events)).at(-1)?.kind).toBe("completed");
  }
  const summary = fixture.requests.find((request) =>
    request.lastUserText.includes("Conversation turns to summarize:"),
  );
  expect(summary).toMatchObject({ model: "claude-sonnet-5-6", effort: "medium" });
  expect(fixture.requests.at(-1)?.dialogue.join()).toContain("Synthetic summary.");
});

test("an ambient Anthropic setting stops a Claude Brain before it sends", async () => {
  const { fixture, manager } = await setup();
  process.env.ANTHROPIC_BASE_URL = "https://example.invalid";
  cleanup.push(() => delete process.env.ANTHROPIC_BASE_URL);
  await expect(manager.probe(undefined, "anthropic")).rejects.toThrow();
  expect(fixture.requests).toHaveLength(0);
});
