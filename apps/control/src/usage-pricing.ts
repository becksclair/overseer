import {
  FIREWORKS_BRAIN_MODEL,
  FIREWORKS_1017_MODEL,
  FIREWORKS_GLM_MODEL,
  FIREWORKS_GLM_SERVED_MODEL,
  FIREWORKS_SERVED_MODEL,
  FIREWORKS_1017_SERVED_MODEL,
} from "@overseer/operator-contract";

export const PRICING_VERSION = "2026-12-v8";

export const CONTEXT_TIER_272K = 272_000;

export type BillingMode = "api" | "subscription";

export type UsageSurface = "voice" | "brain" | "subagent" | "compaction" | "routine" | "ephemeral";

export type TokenPriceRates = {
  inputPerMillionUsd: number;
  cachedInputPerMillionUsd: number;
  cacheWritePerMillionUsd: number;
  outputPerMillionUsd: number;
};

export type TokenPriceTier = TokenPriceRates & {
  /**
   * Strictly-greater-than total prompt input token threshold
   * (`inputTokens + cachedInputTokens + cacheWriteTokens > inputTokensAbove`).
   * Matching `@earendil-works/pi-ai` `calculateCost`, crossing a tier steps up
   * all token rates (uncached input, cached input, cache write, and output)
   * for the entire request.
   */
  inputTokensAbove: number;
};

export type TokenPriceEntry = TokenPriceRates & {
  version: string;
  provider: string;
  modelMatch: string;
  /** Applies only to requests sent on this tier. */
  serviceTier?: string;
  billingMode: BillingMode;
  tiers?: readonly TokenPriceTier[];
  effectiveFrom: string;
  notes?: string;
};

export type VoicePriceEntry = {
  version: string;
  provider: string;
  modelMatch: string;
  activePerMinuteUsd: number;
  standbyPerMinuteUsd: number;
  videoPerMinuteUsd?: number;
  effectiveFrom: string;
};

const EFFECTIVE_FROM = "2026-12-01";

function tokenEntry(entry: Omit<TokenPriceEntry, "version" | "effectiveFrom">): TokenPriceEntry {
  return { version: PRICING_VERSION, effectiveFrom: EFFECTIVE_FROM, ...entry };
}

function tiered272k(
  inputPerMillionUsd: number,
  cachedInputPerMillionUsd: number,
  cacheWritePerMillionUsd: number,
  outputPerMillionUsd: number,
): readonly TokenPriceTier[] {
  return [
    {
      inputTokensAbove: CONTEXT_TIER_272K,
      inputPerMillionUsd,
      cachedInputPerMillionUsd,
      cacheWritePerMillionUsd,
      outputPerMillionUsd,
    },
  ];
}

function voiceEntry(
  entry: Omit<VoicePriceEntry, "version" | "effectiveFrom" | "videoPerMinuteUsd"> & {
    videoPerMinuteUsd?: number;
  },
): VoicePriceEntry {
  return {
    version: PRICING_VERSION,
    effectiveFrom: EFFECTIVE_FROM,
    videoPerMinuteUsd: 0,
    ...entry,
  };
}

function fireworksPrice(
  modelMatch: string,
  inputPerMillionUsd: number,
  cachedInputPerMillionUsd: number,
  outputPerMillionUsd: number,
  serviceTier?: string,
): TokenPriceEntry {
  return tokenEntry({
    provider: "fireworks",
    modelMatch,
    ...(serviceTier && { serviceTier }),
    billingMode: "api",
    inputPerMillionUsd,
    cachedInputPerMillionUsd,
    cacheWritePerMillionUsd: inputPerMillionUsd,
    outputPerMillionUsd,
  });
}

/**
 * Versioned token pricing table. Rates are USD per million tokens.
 *
 * Token semantics match `@earendil-works/pi-ai` `Usage`:
 * - `inputTokens` is uncached input only (already excludes cached and cache-write tokens).
 * - `cachedInputTokens` is cached prompt tokens read.
 * - `cacheWriteTokens` is prompt-cache write tokens.
 * - `outputTokens` includes reasoning tokens.
 * - Context tiers compare `inputTokens + cachedInputTokens + cacheWriteTokens > inputTokensAbove`
 *   (strictly greater; output tokens do not count toward the input context threshold). When
 *   crossed, the highest matching tier applies to all four token buckets for the entire request.
 *
 * More specific entries appear before shorter prefixes and wildcard fallbacks.
 */
export const TOKEN_PRICES: readonly TokenPriceEntry[] = [
  // https://docs.fireworks.ai/serverless/pricing — router IDs select Ultra-fast.
  fireworksPrice(FIREWORKS_BRAIN_MODEL, 0.375, 0.0075, 1.5),
  fireworksPrice(FIREWORKS_1017_MODEL, 1.2, 0.024, 4.8),
  fireworksPrice(FIREWORKS_SERVED_MODEL, 0.15, 0.003, 0.6),
  fireworksPrice(FIREWORKS_1017_SERVED_MODEL, 0.3, 0.006, 1.2),
  // https://app.fireworks.ai/models/fireworks/glm-5p3-flash — Ultra-fast is a preview price.
  fireworksPrice(FIREWORKS_GLM_MODEL, 0.375, 0.075, 1.25),
  fireworksPrice(FIREWORKS_GLM_SERVED_MODEL, 0.15, 0.03, 0.5),
  // Other tiers name the served model. Usage may still carry the router they stand in for.
  ...[FIREWORKS_BRAIN_MODEL, FIREWORKS_SERVED_MODEL].flatMap((model) => [
    fireworksPrice(model, 0.1875, 0.00375, 0.75, "priority"),
    fireworksPrice(model, 0.15, 0.003, 0.6, "standard"),
  ]),
  ...[FIREWORKS_1017_MODEL, FIREWORKS_1017_SERVED_MODEL].flatMap((model) => [
    fireworksPrice(model, 0.375, 0.0075, 1.5, "priority"),
    fireworksPrice(model, 0.3, 0.006, 1.2, "standard"),
  ]),
  ...[FIREWORKS_GLM_MODEL, FIREWORKS_GLM_SERVED_MODEL].flatMap((model) => [
    fireworksPrice(model, 0.1875, 0.0375, 0.625, "priority"),
    fireworksPrice(model, 0.15, 0.03, 0.5, "standard"),
  ]),
  tokenEntry({
    provider: "anthropic",
    modelMatch: "claude-haiku",
    billingMode: "api",
    inputPerMillionUsd: 1,
    cachedInputPerMillionUsd: 0.1,
    cacheWritePerMillionUsd: 1.25,
    outputPerMillionUsd: 5,
    notes: "Claude Haiku 4.5 / 5.5",
  }),
  tokenEntry({
    provider: "anthropic",
    modelMatch: "claude-sonnet-5-6",
    billingMode: "api",
    inputPerMillionUsd: 2,
    cachedInputPerMillionUsd: 0.1,
    cacheWritePerMillionUsd: 2.5,
    outputPerMillionUsd: 10,
  }),
  tokenEntry({
    provider: "anthropic",
    modelMatch: "claude-opus-5-6",
    billingMode: "api",
    inputPerMillionUsd: 4,
    cachedInputPerMillionUsd: 0.2,
    cacheWritePerMillionUsd: 5,
    outputPerMillionUsd: 20,
  }),
  tokenEntry({
    provider: "anthropic",
    modelMatch: "claude-sonnet",
    billingMode: "api",
    inputPerMillionUsd: 3,
    cachedInputPerMillionUsd: 0.3,
    cacheWritePerMillionUsd: 3.75,
    outputPerMillionUsd: 15,
  }),
  tokenEntry({
    provider: "anthropic",
    modelMatch: "claude-opus",
    billingMode: "api",
    inputPerMillionUsd: 15,
    cachedInputPerMillionUsd: 1.5,
    cacheWritePerMillionUsd: 18.75,
    outputPerMillionUsd: 75,
    notes: "Claude Opus / Fable",
  }),
  tokenEntry({
    provider: "anthropic",
    modelMatch: "claude-fable",
    billingMode: "api",
    inputPerMillionUsd: 15,
    cachedInputPerMillionUsd: 1.5,
    cacheWritePerMillionUsd: 18.75,
    outputPerMillionUsd: 75,
    notes: "Claude Opus / Fable",
  }),
  tokenEntry({
    provider: "ollama-cloud",
    modelMatch: "*",
    billingMode: "api",
    inputPerMillionUsd: 0.2,
    cachedInputPerMillionUsd: 0.05,
    cacheWritePerMillionUsd: 0.2,
    outputPerMillionUsd: 0.6,
    notes: "Ollama Cloud standard rates",
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-6.3-astra",
    billingMode: "api",
    inputPerMillionUsd: 8,
    cachedInputPerMillionUsd: 0.4,
    cacheWritePerMillionUsd: 10,
    outputPerMillionUsd: 40,
    tiers: tiered272k(16, 0.8, 20, 60),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-6.2-astra-healthcare",
    billingMode: "api",
    inputPerMillionUsd: 8,
    cachedInputPerMillionUsd: 0.4,
    cacheWritePerMillionUsd: 10,
    outputPerMillionUsd: 40,
    tiers: tiered272k(16, 0.8, 20, 60),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-6.2-astra",
    billingMode: "api",
    inputPerMillionUsd: 8,
    cachedInputPerMillionUsd: 0.4,
    cacheWritePerMillionUsd: 10,
    outputPerMillionUsd: 40,
    tiers: tiered272k(16, 0.8, 20, 60),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-6-astra-healthcare",
    billingMode: "api",
    inputPerMillionUsd: 10,
    cachedInputPerMillionUsd: 1,
    cacheWritePerMillionUsd: 0,
    outputPerMillionUsd: 50,
    tiers: tiered272k(20, 2, 0, 75),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-6-astra",
    billingMode: "api",
    inputPerMillionUsd: 10,
    cachedInputPerMillionUsd: 1,
    cacheWritePerMillionUsd: 12.5,
    outputPerMillionUsd: 50,
    tiers: tiered272k(20, 2, 25, 75),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-6.2-sol-healthcare",
    billingMode: "api",
    inputPerMillionUsd: 2,
    cachedInputPerMillionUsd: 0.1,
    cacheWritePerMillionUsd: 2.5,
    outputPerMillionUsd: 10,
    tiers: tiered272k(4, 0.2, 5, 15),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-6.2-sol",
    billingMode: "api",
    inputPerMillionUsd: 2,
    cachedInputPerMillionUsd: 0.1,
    cacheWritePerMillionUsd: 2.5,
    outputPerMillionUsd: 10,
    tiers: tiered272k(4, 0.2, 5, 15),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-6.1-sol-healthcare",
    billingMode: "api",
    inputPerMillionUsd: 2,
    cachedInputPerMillionUsd: 0.1,
    cacheWritePerMillionUsd: 0,
    outputPerMillionUsd: 10,
    tiers: tiered272k(4, 0.2, 0, 15),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-6.1-sol",
    billingMode: "api",
    inputPerMillionUsd: 2,
    cachedInputPerMillionUsd: 0.1,
    cacheWritePerMillionUsd: 2.5,
    outputPerMillionUsd: 10,
    tiers: tiered272k(4, 0.2, 5, 15),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-6-sol",
    billingMode: "api",
    inputPerMillionUsd: 2,
    cachedInputPerMillionUsd: 0.2,
    cacheWritePerMillionUsd: 2.5,
    outputPerMillionUsd: 10,
    tiers: tiered272k(4, 0.4, 5, 15),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-6.1-terra",
    billingMode: "api",
    inputPerMillionUsd: 1,
    cachedInputPerMillionUsd: 0.05,
    cacheWritePerMillionUsd: 1.25,
    outputPerMillionUsd: 5,
    tiers: tiered272k(2, 0.1, 2.5, 7.5),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-6-luna",
    billingMode: "api",
    inputPerMillionUsd: 0.1,
    cachedInputPerMillionUsd: 0.01,
    cacheWritePerMillionUsd: 0.125,
    outputPerMillionUsd: 0.5,
    tiers: tiered272k(0.2, 0.02, 0.25, 0.75),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-6-cyber",
    billingMode: "api",
    inputPerMillionUsd: 20,
    cachedInputPerMillionUsd: 2,
    cacheWritePerMillionUsd: 25,
    outputPerMillionUsd: 100,
    tiers: tiered272k(40, 4, 50, 150),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-5.6-terra",
    billingMode: "api",
    inputPerMillionUsd: 2,
    cachedInputPerMillionUsd: 0.2,
    cacheWritePerMillionUsd: 2.5,
    outputPerMillionUsd: 12,
    tiers: tiered272k(4, 0.4, 5, 18),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-5.6-sol",
    billingMode: "api",
    inputPerMillionUsd: 4,
    cachedInputPerMillionUsd: 0.4,
    cacheWritePerMillionUsd: 5,
    outputPerMillionUsd: 20,
    tiers: tiered272k(8, 0.8, 10, 30),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-5.6-luna",
    billingMode: "api",
    inputPerMillionUsd: 0.2,
    cachedInputPerMillionUsd: 0.02,
    cacheWritePerMillionUsd: 0.25,
    outputPerMillionUsd: 1.2,
    tiers: tiered272k(0.4, 0.04, 0.5, 1.8),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-5.6-cyber",
    billingMode: "api",
    inputPerMillionUsd: 12.5,
    cachedInputPerMillionUsd: 1.25,
    cacheWritePerMillionUsd: 15.625,
    outputPerMillionUsd: 75,
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-5.5-pro",
    billingMode: "api",
    inputPerMillionUsd: 30,
    cachedInputPerMillionUsd: 0,
    cacheWritePerMillionUsd: 0,
    outputPerMillionUsd: 180,
    tiers: tiered272k(60, 0, 0, 270),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-5.5",
    billingMode: "api",
    inputPerMillionUsd: 5,
    cachedInputPerMillionUsd: 0.5,
    cacheWritePerMillionUsd: 0,
    outputPerMillionUsd: 30,
    tiers: tiered272k(10, 1, 0, 45),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-5.4-pro",
    billingMode: "api",
    inputPerMillionUsd: 30,
    cachedInputPerMillionUsd: 0,
    cacheWritePerMillionUsd: 0,
    outputPerMillionUsd: 180,
    tiers: tiered272k(60, 0, 0, 270),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-5.4-mini",
    billingMode: "api",
    inputPerMillionUsd: 0.75,
    cachedInputPerMillionUsd: 0.075,
    cacheWritePerMillionUsd: 0,
    outputPerMillionUsd: 4.5,
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-5.4-nano",
    billingMode: "api",
    inputPerMillionUsd: 0.2,
    cachedInputPerMillionUsd: 0.02,
    cacheWritePerMillionUsd: 0,
    outputPerMillionUsd: 1.25,
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-5.4",
    billingMode: "api",
    inputPerMillionUsd: 2.5,
    cachedInputPerMillionUsd: 0.25,
    cacheWritePerMillionUsd: 0,
    outputPerMillionUsd: 15,
    tiers: tiered272k(5, 0.5, 0, 22.5),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-daybreak-blue-latest",
    billingMode: "api",
    inputPerMillionUsd: 5,
    cachedInputPerMillionUsd: 0.5,
    cacheWritePerMillionUsd: 6.25,
    outputPerMillionUsd: 30,
    tiers: tiered272k(10, 1, 12.5, 45),
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-daybreak-red-latest",
    billingMode: "api",
    inputPerMillionUsd: 12.5,
    cachedInputPerMillionUsd: 1.25,
    cacheWritePerMillionUsd: 15.625,
    outputPerMillionUsd: 75,
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-6.*",
    billingMode: "api",
    inputPerMillionUsd: 1,
    cachedInputPerMillionUsd: 0.05,
    cacheWritePerMillionUsd: 1.25,
    outputPerMillionUsd: 5,
    tiers: tiered272k(2, 0.1, 2.5, 7.5),
    notes: "OpenAI GPT-6.x API fallback rates with >272k context tier",
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-6",
    billingMode: "api",
    inputPerMillionUsd: 1,
    cachedInputPerMillionUsd: 0.05,
    cacheWritePerMillionUsd: 1.25,
    outputPerMillionUsd: 5,
    tiers: tiered272k(2, 0.1, 2.5, 7.5),
    notes: "OpenAI GPT-6 API fallback rates with >272k context tier",
  }),
  tokenEntry({
    provider: "openai",
    modelMatch: "gpt-*",
    billingMode: "api",
    inputPerMillionUsd: 1,
    cachedInputPerMillionUsd: 0.05,
    cacheWritePerMillionUsd: 1.25,
    outputPerMillionUsd: 5,
    notes: "OpenAI API fallback rates when billed as API",
  }),
  tokenEntry({
    provider: "openai-codex",
    modelMatch: "*",
    billingMode: "subscription",
    inputPerMillionUsd: 0,
    cachedInputPerMillionUsd: 0,
    cacheWritePerMillionUsd: 0,
    outputPerMillionUsd: 0,
    notes: "ChatGPT subscription: cash cost is zero, tokens are still recorded",
  }),
];

/**
 * Versioned voice pricing table. Rates are USD per minute.
 */
export const VOICE_PRICES: readonly VoicePriceEntry[] = [
  voiceEntry({
    provider: "openai",
    modelMatch: "gpt-live-1.2",
    activePerMinuteUsd: 0.05,
    standbyPerMinuteUsd: 0.02,
    videoPerMinuteUsd: 0.02,
  }),
  voiceEntry({
    provider: "openai",
    modelMatch: "gpt-live-1.1",
    activePerMinuteUsd: 0.05,
    standbyPerMinuteUsd: 0.02,
    videoPerMinuteUsd: 0,
  }),
];

function isStartBoundary(model: string, index: number): boolean {
  if (index === 0) return true;
  const prev = model[index - 1];
  return prev === "/" || prev === ":";
}

function isEndBoundary(model: string, endIndex: number): boolean {
  if (endIndex === model.length) return true;
  const next = model[endIndex];
  return next === "-" || next === ":" || next === "@";
}

function matchesModel(model: string, pattern: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) {
    const prefix = pattern.slice(0, -1);
    if (!prefix) return true;
    let index = model.indexOf(prefix);
    while (index !== -1) {
      if (isStartBoundary(model, index)) return true;
      index = model.indexOf(prefix, index + 1);
    }
    return false;
  }

  let index = model.indexOf(pattern);
  while (index !== -1) {
    if (isStartBoundary(model, index) && isEndBoundary(model, index + pattern.length)) {
      return true;
    }
    index = model.indexOf(pattern, index + 1);
  }
  return false;
}

function cleanModel(model: string): string {
  return model.trim().toLowerCase();
}

function zeroRateEntry(
  provider: string,
  modelMatch: string,
  billingMode: BillingMode,
  notes: string,
): TokenPriceEntry {
  return tokenEntry({
    provider,
    modelMatch,
    billingMode,
    inputPerMillionUsd: 0,
    cachedInputPerMillionUsd: 0,
    cacheWritePerMillionUsd: 0,
    outputPerMillionUsd: 0,
    notes,
  });
}

export function resolveTokenPrice(
  provider: string,
  model: string,
  billingModeOverride?: BillingMode,
  serviceTier?: string,
): TokenPriceEntry {
  const normalizedProvider = provider.trim().toLowerCase();
  const normalizedModel = cleanModel(model);
  const billingMode =
    billingModeOverride ?? (normalizedProvider === "openai-codex" ? "subscription" : "api");

  if (billingMode === "subscription") {
    return zeroRateEntry(
      normalizedProvider,
      normalizedModel || "*",
      "subscription",
      "Subscription billing: cash cost is zero, tokens are still recorded",
    );
  }

  // When an OpenAI Codex subscription route is explicitly billed as API, price it with OpenAI rates.
  const lookupProvider = normalizedProvider === "openai-codex" ? "openai" : normalizedProvider;

  const match = TOKEN_PRICES.find(
    (entry) =>
      entry.billingMode === "api" &&
      entry.provider === lookupProvider &&
      // A suffix can select a different speed tier. Accept only exact IDs or their short names.
      (lookupProvider === "fireworks"
        ? entry.serviceTier === serviceTier &&
          (entry.modelMatch === normalizedModel ||
            entry.modelMatch.split("/").at(-1) === normalizedModel)
        : matchesModel(normalizedModel, entry.modelMatch)),
  );
  if (match) return match;

  return zeroRateEntry(
    normalizedProvider,
    normalizedModel || "*",
    "api",
    "Unknown model: no pricing entry, cost recorded as zero",
  );
}

function clampTokenCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1e8) / 1e8;
}

export function resolveEffectiveTokenRates(
  entry: TokenPriceEntry,
  totalInputTokens: number,
): { rates: TokenPriceRates; appliedTierAbove: number | null } {
  const safeTotalInput = clampTokenCount(totalInputTokens);
  let rates: TokenPriceRates = entry;
  let appliedTierAbove: number | null = null;

  for (const tier of entry.tiers ?? []) {
    if (!Number.isFinite(tier.inputTokensAbove) || tier.inputTokensAbove < 0) continue;
    if (
      safeTotalInput > tier.inputTokensAbove &&
      (appliedTierAbove === null || tier.inputTokensAbove > appliedTierAbove)
    ) {
      rates = tier;
      appliedTierAbove = tier.inputTokensAbove;
    }
  }

  return { rates, appliedTierAbove };
}

export function priceLlmUsage(input: {
  webSearchCalls?: number;
  provider: string;
  model: string;
  serviceTier?: string | undefined;
  billingMode?: BillingMode;
  inputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  outputTokens: number;
}): {
  costUsd: number;
  billingMode: BillingMode;
  pricingVersion: string;
  unknownModel: boolean;
  appliedTierAbove: number | null;
} {
  const entry = resolveTokenPrice(
    input.provider,
    input.model,
    input.billingMode,
    input.serviceTier,
  );
  const billingMode = entry.billingMode ?? input.billingMode ?? "api";
  if (billingMode === "subscription") {
    return {
      costUsd: 0,
      billingMode: "subscription",
      pricingVersion: entry.version,
      unknownModel: false,
      appliedTierAbove: null,
    };
  }

  const inputTokens = clampTokenCount(input.inputTokens);
  const cachedInputTokens = clampTokenCount(input.cachedInputTokens);
  const cacheWriteTokens = clampTokenCount(input.cacheWriteTokens);
  const outputTokens = clampTokenCount(input.outputTokens);
  const totalInputTokens = inputTokens + cachedInputTokens + cacheWriteTokens;
  const { rates, appliedTierAbove } = resolveEffectiveTokenRates(entry, totalInputTokens);

  const searchFee = input.provider === "openai" ? clampTokenCount(input.webSearchCalls) * 0.01 : 0;
  const costUsd = Number(
    (
      (inputTokens * rates.inputPerMillionUsd +
        cachedInputTokens * rates.cachedInputPerMillionUsd +
        cacheWriteTokens * rates.cacheWritePerMillionUsd +
        outputTokens * rates.outputPerMillionUsd) /
        1_000_000 +
      searchFee
    ).toPrecision(15),
  );

  return {
    costUsd,
    billingMode: "api",
    pricingVersion: entry.version,
    unknownModel: entry.notes?.startsWith("Unknown model") ?? false,
    appliedTierAbove,
  };
}

function resolveVoicePrice(provider: string, model: string): VoicePriceEntry {
  const normalizedProvider = provider.trim().toLowerCase();
  const normalizedModel = cleanModel(model);
  const match = VOICE_PRICES.find(
    (entry) =>
      entry.provider === normalizedProvider && matchesModel(normalizedModel, entry.modelMatch),
  );
  if (match) return match;
  return voiceEntry({
    provider: normalizedProvider,
    modelMatch: normalizedModel || "*",
    activePerMinuteUsd: 0,
    standbyPerMinuteUsd: 0,
    videoPerMinuteUsd: 0,
  });
}

// GPT-Live reports standby in active-rate billable seconds (6 per 15 seconds paused).
// Only expand the counter when estimating elapsed time.
export function estimatedStandbySeconds(provider: string, model: string, pausedSeconds: number) {
  const entry = resolveVoicePrice(provider, model);
  return entry.standbyPerMinuteUsd > 0
    ? pausedSeconds * (entry.activePerMinuteUsd / entry.standbyPerMinuteUsd)
    : pausedSeconds;
}

export function priceVoiceUsage(input: {
  provider?: string;
  model?: string;
  activeSeconds: number;
  pausedSeconds: number;
  videoActiveSeconds?: number;
}): {
  costUsd: number;
  activeCostUsd: number;
  standbyCostUsd: number;
  videoCostUsd: number;
  pricingVersion: string;
} {
  const entry = resolveVoicePrice(input.provider ?? "openai", input.model ?? "gpt-live-1.2");
  const activeSeconds = Number.isFinite(input.activeSeconds) ? Math.max(0, input.activeSeconds) : 0;
  const pausedSeconds = Number.isFinite(input.pausedSeconds) ? Math.max(0, input.pausedSeconds) : 0;
  const videoActiveSeconds =
    input.videoActiveSeconds !== undefined && Number.isFinite(input.videoActiveSeconds)
      ? Math.max(0, input.videoActiveSeconds)
      : 0;

  const audioUsd = ((activeSeconds + pausedSeconds) * entry.activePerMinuteUsd) / 60;
  const videoUsd = (videoActiveSeconds * (entry.videoPerMinuteUsd ?? 0)) / 60;

  return {
    costUsd: roundUsd(audioUsd + videoUsd),
    activeCostUsd: roundUsd((activeSeconds * entry.activePerMinuteUsd) / 60),
    standbyCostUsd: roundUsd((pausedSeconds * entry.activePerMinuteUsd) / 60),
    videoCostUsd: roundUsd(videoUsd),
    pricingVersion: entry.version,
  };
}
