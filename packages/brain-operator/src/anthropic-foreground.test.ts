import { afterEach, expect, test } from "bun:test";
import {
  operatorModelSelectionSchema,
  type OperatorToolBinding,
} from "@overseer/operator-contract";
import { claudeBrainRoute } from "./anthropic-foreground.ts";
import { BrainOperatorManager } from "./index.ts";
import { requestedModel } from "./requested-model.ts";
import {
  FIXTURE_ANTHROPIC_KEY,
  fixtureAnthropicCredentials,
  startAnthropicFixture,
} from "./testing/anthropic-fixture.ts";
import { run, untilTerminal } from "./testing/operator-fixture.ts";

const selection = (model = "claude-sonnet-5-6", effort = "high") => ({
  instanceId: "anthropic",
  model,
  options: [{ id: "reasoningEffort", value: effort }],
});

let cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.toReversed()) await fn();
  cleanup = [];
});

async function setup() {
  const fixture = startAnthropicFixture();
  const diagnostics: Record<string, unknown>[] = [];
  const manager = new BrainOperatorManager({
    systemPrompt: "Synthetic Claude Brain",
    anthropicKeyFile: await fixtureAnthropicCredentials(),
    anthropicTestBaseUrl: fixture.baseUrl,
    onDiagnostic: (event) => void diagnostics.push(event),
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

test("a Claude Brain runs its tools and sends only the pinned request", async () => {
  const { fixture, manager, diagnostics } = await setup();
  const operator = await manager.create("voice", 1, selection("claude-opus-5-6", "xhigh"));
  const calls: unknown[] = [];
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
      "mid-conversation-output-config-2026-07-01",
      "thinking-binding-controls-2026-08-01",
    ]);
  }
  expect(diagnostics.filter((e) => e.type === "model.first_token")).toHaveLength(2);
});

test("an answer from another model fails before any of it is delivered", async () => {
  const { fixture, manager } = await setup();
  fixture.serveAs("claude-opus-4-8");
  const seen = await run(await manager.create("voice", 1, selection()), "Question");
  expect(seen.at(-1)?.kind).toBe("failed");
  expect(seen.some((event) => event.kind === "assistant-text")).toBe(false);
  expect(fixture.requests).toHaveLength(1);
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
  const body = {
    model: "claude-sonnet-5-6",
    stream: true,
    max_tokens: 32_000,
    messages: [
      { role: "user", content: "Hi" },
      { role: "system", content: [], output_config: { effort: "high" } },
    ],
  };
  const send = (changed: object, headers = {}) =>
    route.fetch(`${fixture.baseUrl}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...body, ...changed }),
    });
  await expect(send({ fallbacks: "default" })).rejects.toThrow("Unexpected Anthropic");
  await expect(send({ model: "claude-opus-5-6" })).rejects.toThrow("Unexpected Anthropic");
  await expect(send({ messages: body.messages.slice(0, 1) })).rejects.toThrow("Unexpected");
  await expect(send({}, { "anthropic-beta": "files-api-2025-04-14" })).rejects.toThrow("beta");
  await expect(send({})).rejects.toThrow("no usable Anthropic key");
  expect(fixture.requests).toHaveLength(0);

  expect(requestedModel(body, "claude-sonnet-5-6")).toEqual({
    model: "claude-sonnet-5-6",
    effort: "high",
  });
  expect(requestedModel(body, "claude-opus-5-6")).toBeUndefined();
});

test("an ambient Anthropic setting stops a Claude Brain before it sends", async () => {
  const { fixture, manager } = await setup();
  process.env.ANTHROPIC_BASE_URL = "https://example.invalid";
  cleanup.push(() => delete process.env.ANTHROPIC_BASE_URL);
  await expect(manager.probe(undefined, "anthropic")).rejects.toThrow();
  expect(fixture.requests).toHaveLength(0);
});
