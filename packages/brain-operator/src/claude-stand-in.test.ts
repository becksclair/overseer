import { until } from "@overseer/test-support";
import { onOwnClock } from "@overseer/test-support/clock";
import { afterEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import {
  operatorModelSelectionSchema,
  type OperatorContract,
  type OperatorDispatchContext,
  type OperatorEvent,
  type OperatorModelSelection,
  type OperatorToolBinding,
} from "@overseer/operator-contract";
import { CLAUDE_FAILURES, waitForClaude } from "./anthropic-foreground.ts";
import { type CompactionConfig } from "./index.ts";
import { OwnersManager } from "./testing/owners-manager.ts";
import {
  fixtureAnthropicCredentials,
  startAnthropicFixture,
  type SseEvent,
} from "./testing/anthropic-fixture.ts";
import { fixtureCredentials, startCodexSseFixture } from "./testing/codex-sse-fixture.ts";
import { untilTerminal } from "./testing/operator-fixture.ts";

const CLAUDE = {
  instanceId: "anthropic",
  model: "claude-sonnet-5-6",
  options: [{ id: "reasoningEffort", value: "medium" }],
};
const USUAL = {
  instanceId: "openai-codex",
  model: "gpt-6.1-terra",
  options: [{ id: "reasoningEffort", value: "low" }],
};

/** What Anthropic answers when it will not serve the account. */
const answering = (type: string, code?: string) =>
  JSON.stringify({
    type: "error",
    error: { type, message: "private echo", ...(code && { details: { error_code: code } }) },
  });
const BAD_KEY = [401, answering("authentication_error")] as const;

let cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.toReversed()) await fn();
  cleanup = [];
});

type Codex = ReturnType<typeof startCodexSseFixture>;

async function setup(usual: OperatorModelSelection = USUAL, compaction?: CompactionConfig) {
  const claude = startAnthropicFixture();
  const codex = startCodexSseFixture();
  const keyFile = await fixtureAnthropicCredentials();
  const manager = new OwnersManager({
    systemPrompt: "Synthetic chat",
    credentialsFile: await fixtureCredentials(),
    baseUrl: codex.baseUrl,
    anthropicKeyFile: keyFile,
    anthropicTestBaseUrl: claude.baseUrl,
    ...(compaction && { compaction }),
  });
  manager.standInForClaude(() => usual);
  // The key in the test environment, if any, would stop the route.
  const ambient = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  cleanup.push(
    () => claude.stop(),
    () => codex.stop(),
    () => manager.close(),
    () => {
      if (ambient !== undefined) process.env.ANTHROPIC_API_KEY = ambient;
    },
  );
  const operator = await manager.create("voice", 1, CLAUDE);
  /** A thread of the usual model, for work beside the chat. */
  const work = () => manager.create("work", 1, usual);
  return { claude, codex, keyFile, manager, operator, work };
}

let prompts = 0;
/** Runs one prompt to its end, by default one that the owner typed. */
async function send(
  operator: OperatorContract,
  text: string,
  context: Pick<OperatorDispatchContext, "isChat" | "model" | "tools" | "uploads"> = {
    isChat: true,
  },
  attachments?: Extract<
    Parameters<OperatorContract["dispatch"]>[0],
    { kind: "prompt" }
  >["attachments"],
) {
  const controller = new AbortController();
  cleanup.push(() => controller.abort());
  const events = (await operator.events(controller.signal))[Symbol.asyncIterator]();
  const result = await operator.dispatch(
    { kind: "prompt", text, commandId: `c${++prompts}`, ...(attachments && { attachments }) },
    context,
  );
  const seen = result.kind === "accepted" ? await untilTerminal(events) : [];
  controller.abort();
  return { result, seen };
}

const troubles = (events: OperatorEvent[]) =>
  events.flatMap((event) =>
    event.kind === "progress" && event.trouble ? [[event.text, event.trouble.news]] : [],
  );
const waits = (events: OperatorEvent[]) =>
  events.flatMap((event) =>
    event.kind === "progress" && event.text.includes("Trying again") ? [event.text] : [],
  );
const replies = (events: OperatorEvent[]) =>
  events.flatMap((event) => (event.kind === "assistant-text" ? [event.text] : []));
const ended = (events: OperatorEvent[]) => {
  const last = events.at(-1);
  return last?.kind === "failed" ? last.message : last?.kind;
};
const tryAgainIn = (events: OperatorEvent[]) => {
  const last = events.at(-1);
  return last?.kind === "failed" ? last.tryAgainInSeconds : undefined;
};

test("a refused account is answered by the usual model, and the owner hears of it once", async () => {
  const { claude, codex, operator } = await setup();
  const { claudeKey } = CLAUDE_FAILURES;

  claude.refuseOnce(...BAD_KEY);
  const first = await send(operator, "first");
  expect(troubles(first.seen)).toEqual([[claudeKey, true]]);
  expect(replies(first.seen)).toEqual(["Echo: first"]);
  expect(ended(first.seen)).toBe("completed");
  expect(codex.requests).toHaveLength(1);

  claude.refuseOnce(...BAD_KEY);
  const second = await send(operator, "second");
  expect(troubles(second.seen)).toEqual([[claudeKey, false]]);
  expect(replies(second.seen)).toEqual(["Echo: second"]);

  // Claude is asked anew each time, so it takes over as soon as the account works again.
  const third = await send(operator, "third");
  expect(troubles(third.seen)).toEqual([]);
  expect(replies(third.seen)).toEqual(["Echo: third"]);
  expect([claude.requests.length, codex.requests.length]).toEqual([3, 2]);

  claude.refuseOnce(...BAD_KEY);
  expect(troubles((await send(operator, "fourth")).seen)).toEqual([[claudeKey, true]]);
});

test("billing, spend limits and an unknown model hand over", async () => {
  const { claude, codex, operator } = await setup();
  const handedOver = [
    [402, answering("billing_error"), CLAUDE_FAILURES.claudeBilling],
    [
      429,
      answering("rate_limit_error", "enforced_spend_limit_reached"),
      CLAUDE_FAILURES.claudeSpendLimit,
    ],
    [404, answering("not_found_error"), CLAUDE_FAILURES.claudeModel],
    [400, answering("invalid_request_error"), CLAUDE_FAILURES.claudeRejected],
  ] as const;
  for (const [status, body, reason] of handedOver) {
    claude.refuseOnce(status, body);
    const { seen } = await send(operator, reason);
    expect(troubles(seen)).toEqual([[reason, true]]);
    expect(ended(seen)).toBe("completed");
  }
  expect(codex.requests).toHaveLength(handedOver.length);
});

const LIMITED = [429, answering("rate_limit_error")] as const;
const BUSY = [529, answering("overloaded_error")] as const;

test("a short wait that Anthropic asks for is waited out, and said", async () => {
  const { claude, codex, operator } = await setup();
  claude.refuseOnce(...LIMITED, { "retry-after": "7" });
  const { seen } = await onOwnClock(() => send(operator, "wait for it"));
  expect(waits(seen)).toEqual(["Anthropic's rate limit is reached. Trying again in 7 s"]);
  expect(troubles(seen)).toEqual([]);
  expect(replies(seen)).toEqual(["Echo: wait for it"]);
  expect([claude.requests.length, codex.requests.length]).toEqual([2, 0]);
});

test("a long wait is not the owner's: the usual model answers, and only the log hears of it", async () => {
  const { claude, codex, operator } = await setup();
  claude.refuseOnce(...LIMITED, { "retry-after": "11" });
  const first = await send(operator, "now");
  expect(waits(first.seen)).toEqual([]);
  expect(troubles(first.seen)).toEqual([[CLAUDE_FAILURES.claudeRateLimit, false]]);
  expect(replies(first.seen)).toEqual(["Echo: now"]);

  // Only that request: the next one goes to Claude.
  const second = await send(operator, "next");
  expect(troubles(second.seen)).toEqual([]);
  expect([claude.requests.length, codex.requests.length]).toEqual([2, 1]);
});

test("a service that stays busy is waited for ten seconds at most", async () => {
  const { claude, codex, operator } = await setup();
  claude.fail(...BUSY);
  const { seen } = await onOwnClock(() => send(operator, "busy"));
  expect(waits(seen)).toEqual(
    [2, 2, 4].map((seconds) => `Anthropic is overloaded. Trying again in ${seconds} s`),
  );
  expect(troubles(seen)).toEqual([[CLAUDE_FAILURES.claudeBusy, false]]);
  expect(replies(seen)).toEqual(["Echo: busy"]);
  expect(codex.requests).toHaveLength(1);
});

test("without another model, a wait of up to a minute that Anthropic asks for is kept", async () => {
  const { claude, operator } = await setup(CLAUDE);
  claude.refuseOnce(...LIMITED, { "retry-after": "40" });
  const { seen } = await onOwnClock(() => send(operator, "patience"));
  expect(waits(seen)).toEqual(["Anthropic's rate limit is reached. Trying again in 40 s"]);
  expect(replies(seen)).toEqual(["Echo: patience"]);

  claude.fail(...BUSY);
  const second = await onOwnClock(() => send(operator, "no end"));
  expect(ended(second.seen)).toBe(CLAUDE_FAILURES.claudeBusy);
  expect(waits(second.seen)).toHaveLength(3);
});

test("without another model, a longer wait ends the request at once and says when to try", async () => {
  const { claude, operator } = await setup(CLAUDE);
  const { claudeRateLimit } = CLAUDE_FAILURES;
  claude.refuseOnce(...LIMITED, { "retry-after": "3600" });
  const { seen } = await onOwnClock(() => send(operator, "an hour"));
  expect(waits(seen)).toEqual([]);
  expect([ended(seen), tryAgainIn(seen)]).toEqual([claudeRateLimit, 3600]);

  // The minute is for all the waits of a request together.
  claude.refuseOnce(...LIMITED, { "retry-after": "40" });
  claude.refuseOnce(...LIMITED, { "retry-after": "40" });
  const second = await onOwnClock(() => send(operator, "again and again"));
  expect(waits(second.seen)).toHaveLength(1);
  expect([ended(second.seen), tryAgainIn(second.seen)]).toEqual([claudeRateLimit, 40]);
  expect(claude.requests).toHaveLength(3);
});

test("a wait that is asked for after the cancel ends at once", async () => {
  const cameTo = await Promise.race([
    waitForClaude(60_000, AbortSignal.abort()).then(
      () => "waited",
      () => "cancelled",
    ),
    new Promise((resolve) => setImmediate(() => resolve("still waiting"))),
  ]);
  expect(cameTo).toBe("cancelled");
});

test("a request cancelled while it waits ends there, and Claude is not asked again", async () => {
  const { claude, codex, operator } = await setup();
  claude.refuseOnce(...LIMITED, { "retry-after": "9" });
  await onOwnClock(async () => {
    const controller = new AbortController();
    cleanup.push(() => controller.abort());
    const events = (await operator.events(controller.signal))[Symbol.asyncIterator]();
    await operator.dispatch(
      { kind: "prompt", text: "never mind", commandId: "asked" },
      { isChat: true },
    );
    let event: OperatorEvent | undefined;
    do event = (await events.next()).value;
    while (waits([event!]).length === 0);
    await operator.dispatch({ kind: "abort", commandId: "stop" });
    expect((await untilTerminal(events)).at(-1)?.kind).toBe("cancelled");
    // Past the time it would have tried again.
    await Bun.sleep(20_000);
  });
  expect([claude.requests.length, codex.requests.length]).toEqual([1, 0]);
});

test("only what the owner typed is handed over", async () => {
  const { claude, codex, operator } = await setup();
  claude.fail(...BAD_KEY);
  const { seen } = await send(operator, "work for the call", {});
  expect(ended(seen)).toBe(CLAUDE_FAILURES.claudeKey);
  expect(troubles(seen)).toEqual([]);
  expect(codex.requests).toHaveLength(0);
});

test.each([false, true])(
  "a final tool request is forced only on the provider that supports it (stand-in %s)",
  async (instead) => {
    const { claude, codex, operator } = await setup();
    const line = "One lookup remains.";
    const tools: OperatorToolBinding = {
      tools: [
        {
          name: "lookup",
          description: "Looks up",
          inputSchema: operatorModelSelectionSchema.partial(),
        },
      ],
      invoke: async () => "found",
      finalToolRequest: () => line,
    };
    if (instead) claude.fail(...BAD_KEY);
    const { seen } = await send(operator, "look it up", { isChat: true, tools });
    expect(ended(seen)).toBe("completed");
    const requests = instead ? codex.requests : claude.requests;
    expect(requests).toHaveLength(2);
    expect(requests[1]!.lastUserText).toBe(line);
    for (const request of claude.requests) expect(request.fields).not.toContain("tool_choice");
    if (instead) {
      expect(codex.requests[0]!.toolChoice).not.toBe("required");
      expect(codex.requests[1]!.toolChoice).toBe("required");
    }
  },
);

test("a tool that ran before the refusal is not run again", async () => {
  const { claude, codex, operator } = await setup();
  const calls: string[] = [];
  const tools: OperatorToolBinding = {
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
  claude.callToolOnce();
  const asked = claude.nextRequest();
  const sent = send(operator, "look it up", { isChat: true, tools });
  await asked;
  // The next request is the one that carries the tool's result.
  claude.refuseOnce(...BAD_KEY);
  const { seen } = await sent;
  expect(ended(seen)).toBe("completed");
  expect(calls).toEqual(["lookup"]);
  expect(codex.requests).toHaveLength(1);
  expect(codex.requests[0]!.unspoken).toContain("found");
});

test("once handed over, the rest of the run stays with the usual model", async () => {
  const { claude, codex, operator } = await setup();
  claude.fail(...BAD_KEY);
  codex.callToolFor("look it up", "lookup");
  const tools: OperatorToolBinding = {
    tools: [
      {
        name: "lookup",
        description: "Looks up",
        inputSchema: operatorModelSelectionSchema.partial(),
      },
    ],
    invoke: async () => "found",
  };
  const { seen } = await send(operator, "look it up", { isChat: true, tools });
  expect(ended(seen)).toBe("completed");
  expect(troubles(seen)).toHaveLength(1);
  expect([claude.requests.length, codex.requests.length]).toEqual([1, 2]);
});

test("a key that went missing is answered for too", async () => {
  const { claude, codex, keyFile, operator } = await setup();
  await rm(keyFile);
  const { seen } = await send(operator, "hello");
  expect(troubles(seen)).toEqual([[CLAUDE_FAILURES.claudeNoKey, true]]);
  expect(replies(seen)).toEqual(["Echo: hello"]);
  expect([claude.requests.length, codex.requests.length]).toEqual([0, 1]);
});

test("a missing key stays the reason when the usual model fails too", async () => {
  const { codex, keyFile, operator } = await setup();
  await rm(keyFile);
  codex.fail(400, "{}");
  const { seen } = await send(operator, "hello");
  expect(ended(seen)).toBe(CLAUDE_FAILURES.claudeNoKey);
});

test("without another model to use, the reason stands", async () => {
  const { claude, codex, operator } = await setup(CLAUDE);
  claude.fail(...BAD_KEY);
  const { seen } = await send(operator, "hello");
  expect(ended(seen)).toBe(CLAUDE_FAILURES.claudeKey);
  expect(troubles(seen)).toEqual([]);
  expect(codex.requests).toHaveLength(0);
});

test("the chat does not say that the usual model answers if that fails too", async () => {
  const { claude, codex, operator } = await setup();
  claude.fail(...BAD_KEY);
  codex.fail(400, "{}", (text) => text === "first");
  const first = await send(operator, "first");
  expect(troubles(first.seen)).toEqual([]);
  // Claude's reason stands: it is the one that the owner can do something about.
  expect(ended(first.seen)).toBe(CLAUDE_FAILURES.claudeKey);

  const second = await send(operator, "second");
  expect(troubles(second.seen)).toEqual([[CLAUDE_FAILURES.claudeKey, true]]);
});

test("a reason that passes, and stands after all, says when to try again", async () => {
  const { claude, codex, operator } = await setup();
  claude.refuseOnce(...LIMITED, { "retry-after": "3600" });
  codex.fail(400, "{}");
  const { seen } = await send(operator, "now");
  expect([ended(seen), tryAgainIn(seen)]).toEqual([CLAUDE_FAILURES.claudeRateLimit, 3600]);
});

test("a usual model that finds the chat too long gets it condensed, and then answers", async () => {
  const { claude, codex, operator } = await setup();
  await send(operator, "before");
  claude.fail(...BAD_KEY);
  const tooLong = JSON.stringify({ error: { message: "context_length_exceeded" } });
  let refused = 0;
  codex.fail(400, tooLong, (text) => text === "after" && refused++ === 0);
  const { seen } = await send(operator, "after");
  expect(ended(seen)).toBe("completed");
  expect(troubles(seen)).toEqual([[CLAUDE_FAILURES.claudeKey, true]]);
});

const isSummary = (text: string) => text.includes("Conversation turns to summarize:");

test.each([
  ["the chat cannot be condensed", () => true],
  ["the condensed chat is still too long", (text: string) => !isSummary(text)],
])("Claude's reason and its wait stand if %s", async (_, isTooLong) => {
  const { claude, codex, operator } = await setup();
  await send(operator, "before");
  claude.fail(...LIMITED, { "retry-after": "3600" });
  codex.fail(400, JSON.stringify({ error: { message: "context_length_exceeded" } }), isTooLong);
  const { seen } = await send(operator, "after");
  expect([ended(seen), tryAgainIn(seen)]).toEqual([CLAUDE_FAILURES.claudeRateLimit, 3600]);
});
type Asked = { lastUserText: string; dialogue: string[] };
/** The history that the last request which was not for a summary was given. */
const givenLast = (requests: Asked[]) =>
  requests.findLast((request) => !isSummary(request.lastUserText))!.dialogue.join("\n");

const textFile = (text: string) => ({
  filename: "note.txt",
  mime: "text/plain",
  sizeBytes: text.length,
  dataBase64: Buffer.from(text).toString("base64"),
  sha256: createHash("sha256").update(text).digest("hex"),
});

/** Claude reports a context of this many tokens from now on. */
const reportLong = (claude: ReturnType<typeof startAnthropicFixture>, input_tokens = 40_000) =>
  claude.editStream((events) =>
    events.map(([type, data]): SseEvent => {
      if (type !== "message_start") return [type, data];
      const message = data.message as object;
      return [type, { message: { ...message, usage: { input_tokens, output_tokens: 1 } } }];
    }),
  );

/**
 * Two turns. In the second, Claude calls a tool and reports a context too long to go on with as it
 * is, and from then on it answers nothing but `refusal`.
 */
async function longChat(
  usual?: OperatorModelSelection,
  before: (codex: Codex) => void = () => {},
  refusal: Parameters<ReturnType<typeof startAnthropicFixture>["fail"]> = [...BAD_KEY],
) {
  const fixtures = await setup(usual, { compactAtTokens: 30_000, keepRecentTokens: 10 });
  const { claude, codex, operator } = fixtures;
  await send(operator, "first");
  before(codex);
  reportLong(claude);
  claude.callToolOnce();
  const asked = claude.nextRequest();
  const sent = send(operator, "second", {
    isChat: true,
    tools: {
      tools: [
        {
          name: "lookup",
          description: "Looks up",
          inputSchema: operatorModelSelectionSchema.partial(),
        },
      ],
      invoke: async () => "found",
    },
  });
  await asked;
  claude.fail(...refusal);
  return { ...fixtures, ...(await sent) };
}

test.each([
  ["a refused account", [...BAD_KEY]],
  ["a long rate limit", [...LIMITED, { "retry-after": "3600" }]],
] as const)(
  "%s does not cost a long chat its history: the usual model condenses it",
  async (...of) => {
    const [status, body, headers] = of[1];
    const { codex, seen } = await longChat(
      undefined,
      (usual) => usual.answer((text) => (isSummary(text) ? "The garden, condensed." : undefined)),
      [status, body, headers],
    );
    expect(ended(seen)).toBe("completed");
    const summary = codex.requests.find((request) => isSummary(request.lastUserText))!;
    expect(summary.lastUserText).toContain("first");
    expect(givenLast(codex.requests)).toContain("The garden, condensed.");
  },
);

test("a long chat stays whole while no model can condense it", async () => {
  const alone = await longChat(CLAUDE);
  expect(ended(alone.seen)).toBe(CLAUDE_FAILURES.claudeKey);
  expect(givenLast(alone.claude.requests)).toContain("user: first");
  expect(givenLast(alone.claude.requests)).not.toContain("Compacted conversation summary");

  // The same if the usual model cannot condense it either. It answers from the whole history.
  const both = await longChat(undefined, (usual) => usual.fail(400, "{}", isSummary));
  expect(ended(both.seen)).toBe("completed");
  expect(givenLast(both.codex.requests)).toContain("user: first");
  expect(givenLast(both.codex.requests)).not.toContain("Compacted conversation summary");
});

test.each([
  ["condensed first", undefined, true, false],
  ["condensed first, with the file that came with the request", undefined, true, true],
  [
    "whole if no model can condense it",
    (usual: Codex) => usual.fail(400, "{}", isSummary),
    false,
    false,
  ],
] as const)(
  "a chat above the limit of the model in Claude's place is sent to it %s",
  async (_, before, isCondensed, hasFile) => {
    const { claude, codex, operator } = await setup(undefined, {
      modelOverrides: { [USUAL.model]: { compactAtTokens: 30_000, keepRecentTokens: 10 } },
    });
    codex.answer((text) => (isSummary(text) ? "The garden, condensed." : undefined));
    before?.(codex);
    reportLong(claude);
    await send(operator, "The garden was quiet.");
    // Claude itself has room for much more.
    expect(claude.requests).toHaveLength(1);
    expect(codex.requests).toEqual([]);

    claude.fail(...BAD_KEY);
    const file = textFile("The spare key is with Mira.");
    const { seen } = await send(operator, "second", undefined, hasFile ? [file] : undefined);
    expect(ended(seen)).toBe("completed");
    const [given, ...others] = codex.requests.filter(
      ({ lastUserText }) => !isSummary(lastUserText),
    );
    expect(others).toEqual([]);
    expect(given!.lastUserText).toContain("second");
    expect(given!.userBlocks.join("\n").includes("The spare key is with Mira.")).toBe(hasFile);
    const dialogue = given!.dialogue.join("\n");
    expect(dialogue.includes("The garden, condensed.")).toBe(isCondensed);
    expect(dialogue.includes("user: The garden was quiet.")).toBe(!isCondensed);
  },
);

test("the model in Claude's place opens a file only if it has room for it", async () => {
  const { claude, codex, operator } = await setup(undefined, {
    modelOverrides: { [USUAL.model]: { compactAtTokens: 30_000 } },
  });
  claude.fail(...BAD_KEY);
  for (const [prompt, length, isOpened] of [
    ["the short one", 1_000, true],
    ["the long one", 40_000, false],
  ] as const) {
    codex.callToolFor(prompt, "open_attachments");
    const file = textFile("The spare key is with Mira.".padEnd(length, "."));
    const { seen } = await send(operator, prompt, {
      isChat: true,
      tools: { tools: [], invoke: async () => undefined },
      uploads: { files: [{ ...file, reference: "upload:1" }], open: async () => [file] },
    });
    expect(ended(seen)).toBe("completed");
    const output = codex.requests.at(-1)!.toolOutputs.at(-1);
    expect(output?.includes("follow in the next message")).toBe(isOpened);
  }
});

test("a chat longer than the window of the model in Claude's place is condensed by it in parts", async () => {
  const { claude, codex, operator } = await setup(undefined, { compactAtTokens: 800_000 });
  codex.answer((text) => (isSummary(text) ? "The garden, condensed." : undefined));
  // Claude takes a million tokens, and the other model half of that.
  reportLong(claude, 600_000);
  await send(operator, "The garden was quiet. ".repeat(110_000));
  claude.fail(...BAD_KEY);
  expect(ended((await send(operator, "second")).seen)).toBe("completed");

  const parts = codex.requests.filter(({ lastUserText }) => isSummary(lastUserText));
  expect(parts.length).toBeGreaterThan(1);
  for (const { lastUserText } of parts) expect(lastUserText.length / 4).toBeLessThan(500_000);
  expect(codex.requests).toHaveLength(parts.length + 1);
  expect(givenLast(codex.requests)).toContain("The garden, condensed.");
});

test.each([
  ["Claude goes on with every word at 600,000 tokens", 600_000, "whole", CLAUDE],
  ["Claude has a summary ready at 650,000", 650_000, "prepared", CLAUDE],
  ["Claude goes on from a summary at 700,000", 700_000, "condensed", CLAUDE],
  ["the usual model goes on from one at 400,000", 400_000, "condensed", USUAL],
] as const)("%s", async (_, tokens, expected, model) => {
  const summarize = mock(async () => "The garden, condensed.");
  const { claude, codex, manager } = await setup(undefined, { summarize });
  reportLong(claude, tokens);
  // This one reports a token for each character.
  codex.countTokens(1);
  const operator = await manager.create("long", 1, { ...model, options: [...model.options] });
  // More than what always stays as it is.
  await send(operator, "The garden was quiet.".padEnd(tokens, " It rained."));
  await send(operator, "second");

  const given = givenLast((model === CLAUDE ? claude : codex).requests);
  expect(given.includes("The garden, condensed.")).toBe(expected === "condensed");
  expect(given.includes("The garden was quiet.")).toBe(expected !== "condensed");
  expect(summarize.mock.calls.length > 0).toBe(expected !== "whole");
});

test("a run that brings a model has its answer and effort, and the thread keeps its own", async () => {
  const { claude, codex, work } = await setup();
  const operator = await work();
  const terra = { model: USUAL.model, reasoningEffort: "low" };
  await send(operator, "before", {});
  expect(codex.requests.at(-1)).toMatchObject(terra);

  const { seen } = await send(operator, "an event", { model: CLAUDE });
  expect(replies(seen)).toEqual(["Echo: an event"]);
  expect(claude.requests).toHaveLength(1);
  expect(claude.requests[0]).toMatchObject({ model: CLAUDE.model, effort: "medium" });
  expect(claude.requests[0]!.dialogue.join()).toContain("Echo: before");

  await send(operator, "after", {});
  expect(claude.requests).toHaveLength(1);
  expect(codex.requests).toHaveLength(2);
  expect(codex.requests.at(-1)).toMatchObject(terra);
  expect(codex.requests.at(-1)!.dialogue.join()).toContain("Echo: an event");
});

test("a run that waits for another keeps the model it brought", async () => {
  const { claude, codex, work } = await setup();
  const operator = await work();
  codex.pause();
  const asked = codex.nextRequest();
  const first = send(operator, "first", {});
  await asked;
  const second = send(operator, "an event", { model: CLAUDE });
  codex.resume();
  await Promise.all([first, second]);
  await until(() => claude.requests.length === 1);
  expect(claude.requests[0]!.lastUserText).toBe("an event");
  expect(codex.requests.map(({ lastUserText }) => lastUserText)).toEqual(["first"]);
});

test.each(["has no key", "refuses the account"])(
  "the thread's own model answers when that of the run %s",
  async (why) => {
    const { claude, codex, keyFile, work } = await setup();
    const operator = await work();
    if (why === "has no key") await rm(keyFile);
    else claude.fail(...BAD_KEY);
    const { seen } = await send(operator, "an event", { model: CLAUDE });
    expect(ended(seen)).toBe("completed");
    expect(replies(seen)).toEqual(["Echo: an event"]);
    expect(codex.requests).toHaveLength(1);
    expect(codex.requests[0]).toMatchObject({ model: USUAL.model, reasoningEffort: "low" });
  },
);
