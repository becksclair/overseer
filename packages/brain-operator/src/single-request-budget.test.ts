import { expect, test } from "bun:test";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { SingleRequestBudget } from "./single-request-budget.ts";

function answer(usage: Partial<Usage>, calls = 0): AssistantMessage {
  return {
    role: "assistant",
    api: "openai-codex-responses",
    provider: "openai-codex",
    model: "fixture",
    timestamp: 0,
    stopReason: calls ? "toolUse" : "stop",
    content: Array.from({ length: calls }, () => ({
      type: "toolCall",
      id: "same",
      name: "unknown",
      arguments: {},
    })),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      ...usage,
    },
  };
}

const failed = (message: AssistantMessage) => () => new SingleRequestBudget().response(message);

test("allows one request, capped and never retried", () => {
  const budget = new SingleRequestBudget();
  expect(budget.request(100_000, 256)).toEqual({ maxTokens: 256, maxRetries: 0 });
  budget.response(answer({ totalTokens: 16_000 }));
  expect(() => budget.request(100_000)).toThrow("request budget");
  expect(new SingleRequestBudget().request(100_000).maxTokens).toBe(16_000);
});

test("a tool call, too many tokens, truncation and unusable usage fail it", () => {
  expect(failed(answer({ output: 1 }, 1))).toThrow("tool budget");
  expect(failed(answer({ totalTokens: 16_001 }))).toThrow("token budget");
  // Both cache classes count, and reasoning is part of the output.
  expect(failed(answer({ cacheRead: 15_000, cacheWrite: 901, output: 100 }))).toThrow("token");
  new SingleRequestBudget().response(answer({ cacheRead: 15_900, output: 100, reasoning: 90 }));
  expect(failed({ ...answer({ input: 1 }), stopReason: "length" })).toThrow("truncated");
  for (const usage of [
    {},
    { input: -1, output: 4 },
    { output: 1.2 },
    { output: 5, reasoning: -1 },
    { output: 5, reasoning: 6 },
    { cacheRead: Infinity },
  ])
    expect(failed(answer(usage))).toThrow("usage unavailable");
});
