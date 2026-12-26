import { afterEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import {
  operatorModelSelectionSchema,
  type OperatorContract,
  type OperatorEvent,
  type OperatorModelSelection,
  type OperatorToolBinding,
} from "@overseer/operator-contract";
import { CLAUDE_FAILURES } from "./anthropic-foreground.ts";
import { BrainOperatorManager } from "./index.ts";
import { fixtureAnthropicCredentials, startAnthropicFixture } from "./testing/anthropic-fixture.ts";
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

async function setup(usual: OperatorModelSelection = USUAL) {
  const claude = startAnthropicFixture();
  const codex = startCodexSseFixture();
  const keyFile = await fixtureAnthropicCredentials();
  const manager = new BrainOperatorManager({
    systemPrompt: "Synthetic chat",
    credentialsFile: await fixtureCredentials(),
    baseUrl: codex.baseUrl,
    anthropicKeyFile: keyFile,
    anthropicTestBaseUrl: claude.baseUrl,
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
  return { claude, codex, keyFile, manager, operator };
}

let prompts = 0;
/** Runs one prompt to its end, by default one that the owner typed. */
async function send(
  operator: OperatorContract,
  text: string,
  context: { isChat?: true; tools?: OperatorToolBinding } = { isChat: true },
) {
  const controller = new AbortController();
  cleanup.push(() => controller.abort());
  const events = (await operator.events(controller.signal))[Symbol.asyncIterator]();
  const result = await operator.dispatch(
    { kind: "prompt", text, commandId: `c${++prompts}` },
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
const replies = (events: OperatorEvent[]) =>
  events.flatMap((event) => (event.kind === "assistant-text" ? [event.text] : []));
const ended = (events: OperatorEvent[]) => {
  const last = events.at(-1);
  return last?.kind === "failed" ? last.message : last?.kind;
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

test("billing, spend limits and an unknown model hand over; a busy or limited service does not", async () => {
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

  for (const [status, type, reason] of [
    [429, "rate_limit_error", CLAUDE_FAILURES.claudeRateLimit],
    [529, "overloaded_error", CLAUDE_FAILURES.claudeBusy],
  ] as const) {
    claude.fail(status, answering(type));
    const { seen } = await send(operator, type);
    expect(troubles(seen)).toEqual([]);
    expect(ended(seen)).toBe(reason);
  }
  expect(codex.requests).toHaveLength(handedOver.length);
});

test("only what the owner typed is handed over", async () => {
  const { claude, codex, operator } = await setup();
  claude.fail(...BAD_KEY);
  const { seen } = await send(operator, "work for the call", {});
  expect(ended(seen)).toBe(CLAUDE_FAILURES.claudeKey);
  expect(troubles(seen)).toEqual([]);
  expect(codex.requests).toHaveLength(0);
});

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

test("without another model to use, the reason stands", async () => {
  const { claude, codex, operator } = await setup(CLAUDE);
  claude.fail(...BAD_KEY);
  const { seen } = await send(operator, "hello");
  expect(ended(seen)).toBe(CLAUDE_FAILURES.claudeKey);
  expect(troubles(seen)).toEqual([]);
  expect(codex.requests).toHaveLength(0);
});
