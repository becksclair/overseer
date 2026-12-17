import type { VisionUsage } from "./contract.ts";

/** USD per million tokens, standard tier, short context, global region. */
export interface VisionPrice {
  input: number;
  cachedInput: number;
  /** Price of input written to the prompt cache. The same as `input` where writes are free. */
  cacheWrite: number;
  output: number;
  source: string;
  checked: string;
}

const openai = {
  source: "https://developers.openai.com/api/docs/pricing",
  checked: "2026-12-17",
};
const fireworks = {
  source: "https://docs.fireworks.ai/serverless/pricing",
  checked: "2026-12-17",
};
const google = { source: "https://ai.google.dev/gemini-api/docs/pricing", checked: "2026-12-17" };

/** Only models whose price was read from the source. Anything else costs `null`, never zero. */
export const VISION_PRICES: Readonly<Record<string, VisionPrice>> = {
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5, ...openai },
  "gpt-6.1-terra": { input: 1, cachedInput: 0.05, cacheWrite: 1.25, output: 5, ...openai },
  // The same model through `/v1/decisions`, which does not charge for output.
  "gpt-6-luna:decisions": {
    input: 0.1,
    cachedInput: 0.01,
    cacheWrite: 0.125,
    output: 0,
    source: "https://developers.openai.com/api/docs/guides/decisions#pricing-and-availability",
    checked: "2026-12-17",
  },
  "accounts/fireworks/models/deepseek-v4p1-flash-1214": {
    input: 0.15,
    cachedInput: 0.003,
    cacheWrite: 0.15,
    output: 0.6,
    ...fireworks,
  },
  "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast": {
    input: 0.375,
    cachedInput: 0.0075,
    cacheWrite: 0.375,
    output: 1.5,
    ...fireworks,
  },
  "accounts/fireworks/models/deepseek-v4p1-flash-1214@priority": {
    input: 0.1875,
    cachedInput: 0.00375,
    cacheWrite: 0.1875,
    output: 0.75,
    ...fireworks,
  },
  "accounts/fireworks/models/inkling-2-mini@priority": {
    input: 0.1875,
    cachedInput: 0.01875,
    cacheWrite: 0.1875,
    output: 0.625,
    ...fireworks,
  },
  "accounts/fireworks/models/glm-5p3-flash@priority": {
    input: 0.1875,
    cachedInput: 0.0375,
    cacheWrite: 0.1875,
    output: 0.625,
    ...fireworks,
  },
  "accounts/fireworks/models/hy4-flash@priority": {
    input: 0.0875,
    cachedInput: 0.00375,
    cacheWrite: 0.0875,
    output: 0.35125,
    ...fireworks,
  },
  "accounts/fireworks/models/inkling-2-mini": {
    input: 0.15,
    cachedInput: 0.015,
    cacheWrite: 0.15,
    output: 0.5,
    ...fireworks,
  },
  "accounts/fireworks/models/minimax-m3p1-flash": {
    input: 0.15,
    cachedInput: 0.015,
    cacheWrite: 0.15,
    output: 0.6,
    source: "https://app.fireworks.ai/models/fireworks/minimax-m3p1-flash",
    checked: "2026-12-17",
  },
  // Google announced higher prices for this model from 2027-01-01.
  "gemini-3.8-flash": {
    input: 0.75,
    cachedInput: 0.075,
    cacheWrite: 0.75,
    output: 3.75,
    ...google,
  },
  "gemini-4-hydrogen": {
    input: 1.5,
    cachedInput: 0.075,
    cacheWrite: 1.5,
    output: 7.5,
    ...google,
  },
  "gemini-3.5-flash-lite": {
    input: 0.3,
    cachedInput: 0.03,
    cacheWrite: 0.3,
    output: 2.5,
    ...google,
  },
};

export interface TokenCounts {
  /** All input tokens, including cached and cache-written ones. */
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  /** All billed output tokens, including reasoning. */
  outputTokens: number;
}

export function pricedUsage(model: string, counts: TokenCounts): VisionUsage {
  const price = Object.hasOwn(VISION_PRICES, model) ? VISION_PRICES[model] : undefined;
  const { inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens } = counts;
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    costUsd: price
      ? (Math.max(0, inputTokens - cachedInputTokens - cacheWriteTokens) * price.input +
          cachedInputTokens * price.cachedInput +
          cacheWriteTokens * price.cacheWrite +
          outputTokens * price.output) /
        1_000_000
      : null,
  };
}
