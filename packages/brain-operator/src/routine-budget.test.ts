import { expect, test } from "bun:test";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { RoutineBudget } from "./routine-budget.ts";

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

test("the default allows 64 attempts and one final report, with no replenishment", () => {
  const budget = new RoutineBudget();
  for (let i = 0; i < 64; i++) {
    expect(budget.request(100_000, 256)).toEqual({ maxTokens: 256, maxRetries: 0 });
    budget.response(answer({ totalTokens: 16_000 }, 1));
  }
  expect(budget.request(100_000).maxTokens).toBe(16_000);
  budget.response(answer({ totalTokens: 16_000 }));
  expect(() => budget.request(100_000)).toThrow("request budget");
  for (const limit of [0, 0.5, 65, Number.NaN, Infinity])
    expect(() => new RoutineBudget(limit)).toThrow("Invalid");
});

test("the cap applies to every block even with repeated IDs", () => {
  const budget = new RoutineBudget(1);
  budget.request(128_000);
  expect(() => budget.response(answer({ output: 1 }, 2))).toThrow("tool budget");
  expect(() => budget.request(128_000)).toThrow("tool budget");
});

test("use the larger reported count, including both cache classes but never adding reasoning twice", () => {
  const budget = new RoutineBudget(2);
  expect(budget.request(1000).maxTokens).toBe(1000);
  budget.response(
    answer({ totalTokens: 1, cacheRead: 15_000, cacheWrite: 900, output: 100, reasoning: 90 }, 1),
  );
  expect(budget.request(128_000).maxTokens).toBe(32_000);
  budget.response(answer({ input: 10, totalTokens: 31_984 }, 1));
  expect(budget.request(128_000).maxTokens).toBe(16);
  budget.response(answer({ input: 15 }));
});

test("unusable usage, truncation and insufficient room for a follow-up stop before tools", () => {
  for (const usage of [
    {},
    { input: -1, output: 4 },
    { output: 1.2 },
    { output: 5, reasoning: -1 },
    { output: 5, reasoning: 1.5 },
    { cacheRead: Infinity },
    { input: Number.MAX_SAFE_INTEGER, output: 1 },
  ]) {
    const budget = new RoutineBudget();
    expect(() => budget.response(answer(usage, 1))).toThrow("usage unavailable");
  }
  const cut = { ...answer({ input: 1 }, 1), stopReason: "length" as const };
  expect(() => new RoutineBudget().response(cut)).toThrow("truncated");
  for (const totalTokens of [31_985, 32_000, 32_001])
    expect(() => new RoutineBudget(1).response(answer({ totalTokens }, 1))).toThrow("token budget");
});
