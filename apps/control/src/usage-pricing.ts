export const PRICING_VERSION = "2026-12-v1";

export type BillingMode = "api" | "subscription";

export type UsageSurface = "voice" | "brain" | "subagent" | "compaction" | "routine" | "ephemeral";

export type TokenPriceEntry = {
  version: string;
  provider: string;
  modelMatch: string;
  billingMode: BillingMode;
  inputPerMillionUsd: number;
  cachedInputPerMillionUsd: number;
  cacheWritePerMillionUsd: number;
  outputPerMillionUsd: number;
  effectiveFrom: string;
  notes?: string;
};

export type VoicePriceEntry = {
  version: string;
  provider: string;
  modelMatch: string;
  activePerMinuteUsd: number;
  standbyPerMinuteUsd: number;
  effectiveFrom: string;
};

const EFFECTIVE_FROM = "2026-12-01";

function tokenEntry(entry: Omit<TokenPriceEntry, "version" | "effectiveFrom">): TokenPriceEntry {
  return { version: PRICING_VERSION, effectiveFrom: EFFECTIVE_FROM, ...entry };
}

function voiceEntry(entry: Omit<VoicePriceEntry, "version" | "effectiveFrom">): VoicePriceEntry {
  return { version: PRICING_VERSION, effectiveFrom: EFFECTIVE_FROM, ...entry };
}

/**
 * Versioned token pricing table. Rates are USD per million tokens.
 *
 * Token semantics match `@earendil-works/pi-ai` `Usage`:
 * - `inputTokens` is uncached input only (already excludes cached and cache-write tokens).
 * - `cachedInputTokens` is cached prompt tokens read.
 * - `cacheWriteTokens` is prompt-cache write tokens.
 * - `outputTokens` includes reasoning tokens.
 *
 * More specific entries appear before wildcard fallbacks.
 */
export const TOKEN_PRICES: readonly TokenPriceEntry[] = [
  tokenEntry({
    provider: "fireworks",
    modelMatch: "deepseek-v4p1-flash",
    billingMode: "api",
    inputPerMillionUsd: 0.56,
    cachedInputPerMillionUsd: 0.07,
    cacheWritePerMillionUsd: 0.56,
    outputPerMillionUsd: 1.68,
    notes: "DeepSeek V4.1 Flash routers (1214/1017) and served models",
  }),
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
    modelMatch: "gpt-6.1-terra",
    billingMode: "api",
    inputPerMillionUsd: 1,
    cachedInputPerMillionUsd: 0.05,
    cacheWritePerMillionUsd: 1.25,
    outputPerMillionUsd: 5,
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
    modelMatch: "gpt-live-1.1",
    activePerMinuteUsd: 0.05,
    standbyPerMinuteUsd: 0.02,
  }),
];

function matchesModel(model: string, pattern: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) {
    return model.startsWith(pattern.slice(0, -1));
  }
  return model.includes(pattern);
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
      matchesModel(normalizedModel, entry.modelMatch),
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

export function priceLlmUsage(input: {
  provider: string;
  model: string;
  billingMode?: BillingMode;
  inputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  outputTokens: number;
}): { costUsd: number; billingMode: BillingMode; pricingVersion: string; unknownModel: boolean } {
  const entry = resolveTokenPrice(input.provider, input.model, input.billingMode);
  const billingMode = entry.billingMode ?? input.billingMode ?? "api";
  if (billingMode === "subscription") {
    return {
      costUsd: 0,
      billingMode: "subscription",
      pricingVersion: entry.version,
      unknownModel: false,
    };
  }

  const inputTokens = clampTokenCount(input.inputTokens);
  const cachedInputTokens = clampTokenCount(input.cachedInputTokens);
  const cacheWriteTokens = clampTokenCount(input.cacheWriteTokens);
  const outputTokens = clampTokenCount(input.outputTokens);

  const costUsd = roundUsd(
    (inputTokens * entry.inputPerMillionUsd +
      cachedInputTokens * entry.cachedInputPerMillionUsd +
      cacheWriteTokens * entry.cacheWritePerMillionUsd +
      outputTokens * entry.outputPerMillionUsd) /
      1_000_000,
  );

  return {
    costUsd,
    billingMode: "api",
    pricingVersion: entry.version,
    unknownModel: entry.notes?.startsWith("Unknown model") ?? false,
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
  });
}

export function priceVoiceUsage(input: {
  provider?: string;
  model?: string;
  activeSeconds: number;
  pausedSeconds: number;
}): {
  costUsd: number;
  activeCostUsd: number;
  standbyCostUsd: number;
  pricingVersion: string;
} {
  const entry = resolveVoicePrice(input.provider ?? "openai", input.model ?? "gpt-live-1.1");
  const activeSeconds = Number.isFinite(input.activeSeconds) ? Math.max(0, input.activeSeconds) : 0;
  const pausedSeconds = Number.isFinite(input.pausedSeconds) ? Math.max(0, input.pausedSeconds) : 0;

  const activeCostUsd = roundUsd((activeSeconds * entry.activePerMinuteUsd) / 60);
  const standbyCostUsd = roundUsd((pausedSeconds * entry.standbyPerMinuteUsd) / 60);

  return {
    costUsd: roundUsd(activeCostUsd + standbyCostUsd),
    activeCostUsd,
    standbyCostUsd,
    pricingVersion: entry.version,
  };
}
