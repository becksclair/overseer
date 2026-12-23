import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  CONTEXT_TIER_272K,
  PRICING_VERSION,
  priceLlmUsage,
  resolveEffectiveTokenRates,
  resolveTokenPrice,
  type TokenPriceEntry,
} from "./usage-pricing.ts";
import { migrateUsageLedger, UsageStore } from "./usage-store.ts";

test("applies base rates up to and including 272,000 total input tokens (strict > cliff)", () => {
  // Below cliff: gpt-6.3-astra base = $8 in / $0.40 cacheRead / $10 cacheWrite / $40 out.
  const below = priceLlmUsage({
    provider: "openai",
    model: "gpt-6.3-astra",
    inputTokens: 100_000,
    cachedInputTokens: 100_000,
    cacheWriteTokens: 0,
    outputTokens: 10_000,
  });
  // 100k * 8 + 100k * 0.4 + 10k * 40 = 0.80 + 0.04 + 0.40 = $1.24
  expect(below.costUsd).toBe(1.24);
  expect(below.appliedTierAbove).toBeNull();
  expect(below.pricingVersion).toBe(PRICING_VERSION);
  expect(below.unknownModel).toBe(false);

  // Exact 272,000 total input across all three input buckets, plus large output pushing
  // totalTokens well above 272k: output tokens must NOT trip the input context threshold.
  const exact = priceLlmUsage({
    provider: "openai",
    model: "gpt-6.3-astra",
    inputTokens: 100_000,
    cachedInputTokens: 150_000,
    cacheWriteTokens: 22_000,
    outputTokens: 50_000,
  });
  // 100k * 8 + 150k * 0.4 + 22k * 10 + 50k * 40 = 0.80 + 0.06 + 0.22 + 2.00 = $3.08
  expect(exact.costUsd).toBe(3.08);
  expect(exact.appliedTierAbove).toBeNull();
});

test("steps up all four token buckets for the entire request once total input exceeds 272,000", () => {
  // Uncached input alone (100k) is below 272k, but input + cachedInput + cacheWrite = 272,001.
  // gpt-6.3-astra >272k tier = $16 in / $0.80 cacheRead / $20 cacheWrite / $60 out.
  const crossed = priceLlmUsage({
    provider: "openai",
    model: "gpt-6.3-astra",
    inputTokens: 100_000,
    cachedInputTokens: 150_000,
    cacheWriteTokens: 22_001,
    outputTokens: 50_000,
  });
  // 100k * 16 + 150k * 0.8 + 22,001 * 20 + 50k * 60
  // = 1.60 + 0.12 + 0.44002 + 3.00 = $5.16002
  expect(crossed.costUsd).toBe(5.16002);
  expect(crossed.appliedTierAbove).toBe(CONTEXT_TIER_272K);

  // Verify uncached-only crossing on gpt-6.1-terra ($1/$5 base -> $2/$7.50 >272k).
  const terraAt = priceLlmUsage({
    provider: "openai",
    model: "gpt-6.1-terra",
    inputTokens: 272_000,
    outputTokens: 10_000,
  });
  // 272k * 1 + 10k * 5 = 0.272 + 0.05 = $0.322
  expect(terraAt.costUsd).toBe(0.322);
  expect(terraAt.appliedTierAbove).toBeNull();

  const terraAbove = priceLlmUsage({
    provider: "openai",
    model: "gpt-6.1-terra",
    inputTokens: 272_001,
    outputTokens: 10_000,
  });
  // 272,001 * 2 + 10k * 7.5 = 0.544002 + 0.075 = $0.619002
  expect(terraAbove.costUsd).toBe(0.619002);
  expect(terraAbove.appliedTierAbove).toBe(CONTEXT_TIER_272K);

  // Verify gpt-6.2-sol ($2/$0.1/$2.5/$10 -> $4/$0.2/$5/$15 >272k).
  const solAbove = priceLlmUsage({
    provider: "openai",
    model: "gpt-6.2-sol",
    inputTokens: 200_000,
    cachedInputTokens: 100_000,
    cacheWriteTokens: 0,
    outputTokens: 20_000,
  });
  // 200k * 4 + 100k * 0.2 + 20k * 15 = 0.80 + 0.02 + 0.30 = $1.12
  expect(solAbove.costUsd).toBe(1.12);
  expect(solAbove.appliedTierAbove).toBe(CONTEXT_TIER_272K);
});

test("matches specific OpenAI models before shorter prefixes and preserves flat models", () => {
  // Specific models with longer prefixes must not be shadowed by gpt-5.4 / gpt-5.5 / gpt-6-*.
  expect(resolveTokenPrice("openai", "gpt-5.5-pro").modelMatch).toBe("gpt-5.5-pro");
  expect(resolveTokenPrice("openai", "gpt-5.5").modelMatch).toBe("gpt-5.5");
  expect(resolveTokenPrice("openai", "gpt-5.4-pro").modelMatch).toBe("gpt-5.4-pro");
  expect(resolveTokenPrice("openai", "gpt-5.4-mini").modelMatch).toBe("gpt-5.4-mini");
  expect(resolveTokenPrice("openai", "gpt-5.4-nano").modelMatch).toBe("gpt-5.4-nano");
  expect(resolveTokenPrice("openai", "gpt-5.4").modelMatch).toBe("gpt-5.4");
  expect(resolveTokenPrice("openai", "gpt-6-astra-healthcare").modelMatch).toBe(
    "gpt-6-astra-healthcare",
  );
  expect(resolveTokenPrice("openai", "gpt-6.1-sol-healthcare").modelMatch).toBe(
    "gpt-6.1-sol-healthcare",
  );
  expect(resolveTokenPrice("openai", "gpt-6.2-astra-healthcare").modelMatch).toBe(
    "gpt-6.2-astra-healthcare",
  );
  expect(resolveTokenPrice("openai", "gpt-6.2-sol-healthcare").modelMatch).toBe(
    "gpt-6.2-sol-healthcare",
  );
  expect(resolveTokenPrice("openai", "gpt-daybreak-blue-latest").modelMatch).toBe(
    "gpt-daybreak-blue-latest",
  );
  expect(resolveTokenPrice("openai", "gpt-daybreak-red-latest").modelMatch).toBe(
    "gpt-daybreak-red-latest",
  );

  // Dated snapshots still match, while distinct version numbers do not accidentally substring-match.
  expect(resolveTokenPrice("openai", "gpt-5.4-2026-03-01").modelMatch).toBe("gpt-5.4");
  expect(resolveTokenPrice("openai", "gpt-5.40").modelMatch).toBe("gpt-*");
  expect(resolveTokenPrice("openai", "gpt-5.50").modelMatch).toBe("gpt-*");
  expect(resolveTokenPrice("openai", "gpt-60").modelMatch).toBe("gpt-*");

  // Non-tiered OpenAI models stay flat above 272k.
  for (const [model, expectedInRate] of [
    ["gpt-5.4-mini", 0.75],
    ["gpt-5.4-nano", 0.2],
    ["gpt-5.6-cyber", 12.5],
    ["gpt-daybreak-red-latest", 12.5],
    ["gpt-5.2", 1], // hits flat gpt-* fallback
    ["openai/gpt-5.2", 1],
    ["chat:gpt-5.2", 1],
  ] as const) {
    const priced = priceLlmUsage({
      provider: "openai",
      model,
      inputTokens: 400_000,
      outputTokens: 0,
    });
    expect(priced.unknownModel).toBe(false);
    expect(priced.appliedTierAbove).toBeNull();
    expect(priced.costUsd).toBe(Math.round(((400_000 * expectedInRate) / 1_000_000) * 1e8) / 1e8);
  }

  // gpt-daybreak-blue-latest applies the >272k context tier ($5/$0.5/$6.25/$30 -> $10/$1/$12.5/$45).
  const daybreakBlueBase = priceLlmUsage({
    provider: "openai",
    model: "gpt-daybreak-blue-latest",
    inputTokens: 200_000,
    cachedInputTokens: 50_000,
    cacheWriteTokens: 22_000,
    outputTokens: 10_000,
  });
  // 200k * 5 + 50k * 0.5 + 22k * 6.25 + 10k * 30 = 1.00 + 0.025 + 0.1375 + 0.30 = $1.4625
  expect(daybreakBlueBase.appliedTierAbove).toBeNull();
  expect(daybreakBlueBase.costUsd).toBe(1.4625);

  const daybreakBlueAbove = priceLlmUsage({
    provider: "openai",
    model: "gpt-daybreak-blue-latest",
    inputTokens: 200_000,
    cachedInputTokens: 50_000,
    cacheWriteTokens: 22_001,
    outputTokens: 10_000,
  });
  // 200k * 10 + 50k * 1 + 22,001 * 12.5 + 10k * 45 = 2.00 + 0.05 + 0.2750125 + 0.45 = $2.7750125
  expect(daybreakBlueAbove.appliedTierAbove).toBe(CONTEXT_TIER_272K);
  expect(daybreakBlueAbove.costUsd).toBe(2.7750125);

  // Future gpt-6.* / gpt-6-* API models (plain or namespace-prefixed) hit tiered gpt-6 fallbacks.
  for (const model of [
    "gpt-6.9-preview",
    "openai/gpt-6.9-preview",
    "chat:gpt-6.9-preview",
    "gpt-6-future",
    "openai/gpt-6-future",
    "chat:gpt-6-future",
  ]) {
    const priced = priceLlmUsage({
      provider: "openai",
      model,
      inputTokens: 300_000,
      outputTokens: 100_000,
    });
    // >272k gpt-6 fallback: 300k * 2 + 100k * 7.5 = 0.60 + 0.75 = $1.35
    expect(priced.unknownModel).toBe(false);
    expect(priced.appliedTierAbove).toBe(CONTEXT_TIER_272K);
    expect(priced.costUsd).toBe(1.35);
  }

  // Non-namespace prefix must not falsely match gpt-* wildcard.
  const nonNamespace = priceLlmUsage({
    provider: "openai",
    model: "not-gpt-5.2",
    inputTokens: 100_000,
    outputTokens: 0,
  });
  expect(nonNamespace.unknownModel).toBe(true);
  expect(nonNamespace.costUsd).toBe(0);
});

test("keeps subscription billing at $0 above 272k and applies tiers on explicit API billing", () => {
  const subscription = priceLlmUsage({
    provider: "openai-codex",
    model: "gpt-6.3-astra",
    inputTokens: 400_000,
    cachedInputTokens: 50_000,
    outputTokens: 20_000,
  });
  expect(subscription.billingMode).toBe("subscription");
  expect(subscription.costUsd).toBe(0);
  expect(subscription.appliedTierAbove).toBeNull();

  const codexAsApi = priceLlmUsage({
    provider: "openai-codex",
    model: "gpt-6.3-astra",
    billingMode: "api",
    inputTokens: 400_000,
    cachedInputTokens: 50_000,
    outputTokens: 20_000,
  });
  // 400k * 16 + 50k * 0.8 + 20k * 60 = 6.40 + 0.04 + 1.20 = $7.64
  expect(codexAsApi.billingMode).toBe("api");
  expect(codexAsApi.appliedTierAbove).toBe(CONTEXT_TIER_272K);
  expect(codexAsApi.costUsd).toBe(7.64);
});

test("keeps non-tiered providers flat above 272k tokens", () => {
  const fireworks = priceLlmUsage({
    provider: "fireworks",
    model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
    inputTokens: 500_000,
    outputTokens: 100_000,
  });
  expect(fireworks.appliedTierAbove).toBeNull();
  expect(fireworks.costUsd).toBe(0.3375);

  const anthropic = priceLlmUsage({
    provider: "anthropic",
    model: "claude-opus-5-5",
    inputTokens: 500_000,
    outputTokens: 100_000,
  });
  // 500k * 15 + 100k * 75 = 7.50 + 7.50 = $15.00
  expect(anthropic.appliedTierAbove).toBeNull();
  expect(anthropic.costUsd).toBe(15);

  for (const [model, costUsd] of [
    ["claude-sonnet-5-6", 2 + 0.1 + 2.5 + 10],
    ["claude-opus-5-6", 4 + 0.2 + 5 + 20],
  ] as const) {
    const priced = priceLlmUsage({
      provider: "anthropic",
      model,
      inputTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    expect(priced.costUsd).toBeCloseTo(costUsd);
  }
});

test("resolveEffectiveTokenRates picks highest matching tier regardless of order and ignores invalid thresholds", () => {
  const customEntry: TokenPriceEntry = {
    version: PRICING_VERSION,
    provider: "openai",
    modelMatch: "custom-tiered",
    billingMode: "api",
    inputPerMillionUsd: 1,
    cachedInputPerMillionUsd: 0.1,
    cacheWritePerMillionUsd: 1,
    outputPerMillionUsd: 5,
    effectiveFrom: "2026-12-01",
    tiers: [
      {
        inputTokensAbove: Number.NaN,
        inputPerMillionUsd: 999,
        cachedInputPerMillionUsd: 999,
        cacheWritePerMillionUsd: 999,
        outputPerMillionUsd: 999,
      },
      {
        inputTokensAbove: -10,
        inputPerMillionUsd: 888,
        cachedInputPerMillionUsd: 888,
        cacheWritePerMillionUsd: 888,
        outputPerMillionUsd: 888,
      },
      {
        inputTokensAbove: 500_000,
        inputPerMillionUsd: 4,
        cachedInputPerMillionUsd: 0.4,
        cacheWritePerMillionUsd: 4,
        outputPerMillionUsd: 15,
      },
      {
        inputTokensAbove: 272_000,
        inputPerMillionUsd: 2,
        cachedInputPerMillionUsd: 0.2,
        cacheWritePerMillionUsd: 2,
        outputPerMillionUsd: 7.5,
      },
    ],
  };

  expect(resolveEffectiveTokenRates(customEntry, 272_000)).toEqual({
    rates: customEntry,
    appliedTierAbove: null,
  });
  expect(resolveEffectiveTokenRates(customEntry, 300_000).appliedTierAbove).toBe(272_000);
  expect(resolveEffectiveTokenRates(customEntry, 300_000).rates.inputPerMillionUsd).toBe(2);
  expect(resolveEffectiveTokenRates(customEntry, 500_000).appliedTierAbove).toBe(272_000);
  expect(resolveEffectiveTokenRates(customEntry, 500_001).appliedTierAbove).toBe(500_000);
  expect(resolveEffectiveTokenRates(customEntry, 500_001).rates.outputPerMillionUsd).toBe(15);

  // Negative/NaN sibling buckets must be clamped before summing so they cannot suppress a tier.
  const clamped = priceLlmUsage({
    provider: "openai",
    model: "gpt-6.3-astra",
    inputTokens: 272_001,
    cachedInputTokens: -50_000,
    cacheWriteTokens: Number.NaN,
    outputTokens: 0,
  });
  expect(clamped.appliedTierAbove).toBe(CONTEXT_TIER_272K);
  expect(clamped.costUsd).toBe(4.352016);
});

test("UsageStore persists stepped-up >272k API cost and pricing version in call and monthly rollups", () => {
  const database = new Database(":memory:");
  try {
    migrateUsageLedger(database);
    const store = new UsageStore(database);

    const record = store.recordLlmUsage({
      voiceSessionId: "sess-cliff",
      threadId: "sess-cliff/1",
      surface: "brain",
      provider: "openai",
      model: "gpt-6.3-astra",
      inputTokens: 150_000,
      cachedInputTokens: 150_000,
      cacheWriteTokens: 0,
      outputTokens: 10_000,
      createdAt: "2026-12-18T01:00:00.000Z",
    });

    // Total input = 300k > 272k -> 150k * 16 + 150k * 0.8 + 10k * 60 = 2.40 + 0.12 + 0.60 = $3.12
    expect(record.costUsd).toBe(3.12);
    expect(record.pricingVersion).toBe(PRICING_VERSION);
    expect(store.callRollup("sess-cliff").llmCostUsd).toBe(3.12);
    expect(store.monthlyRollup("2026-12").llmCostUsd).toBe(3.12);
  } finally {
    database.close();
  }
});

test("does not apply the Ultrafast rate to an unpriced Fireworks router", () => {
  expect(
    priceLlmUsage({
      provider: "fireworks",
      model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-fast",
      inputTokens: 1000,
      outputTokens: 1000,
    }).unknownModel,
  ).toBe(true);
});

test("prices cached, uncached and generated tokens on the 1214 Ultra-fast route", () => {
  const receipt = priceLlmUsage({
    provider: "fireworks",
    model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
    inputTokens: 280_517,
    cachedInputTokens: 1_898_994,
    outputTokens: 43_655,
  });
  expect(receipt.costUsd).toBeCloseTo(0.18491883, 8);
});

test("cheaper Fireworks tiers keep their own price under either model name", () => {
  const usage = { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 1_000_000 };
  const price = (model: string, serviceTier?: string) =>
    priceLlmUsage({ provider: "fireworks", model, ...usage, ...(serviceTier && { serviceTier }) });
  const router = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
  for (const model of [router, "accounts/fireworks/models/deepseek-v4p1-flash-1214"]) {
    expect(price(model, "priority").costUsd).toBeCloseTo(0.1875 + 0.00375 + 0.75, 8);
    expect(price(model, "standard").costUsd).toBeCloseTo(0.15 + 0.003 + 0.6, 8);
  }
  expect(price(router).costUsd).toBeCloseTo(2 * price(router, "priority").costUsd, 8);
  expect(price(router, "flex").unknownModel).toBe(true);

  const glm = "accounts/fireworks/routers/glm-5p3-flash-ultrafast";
  expect(price(glm).costUsd).toBeCloseTo(0.375 + 0.075 + 1.25, 8);
  for (const model of [glm, "accounts/fireworks/models/glm-5p3-flash"]) {
    expect(price(model, "priority").costUsd).toBeCloseTo(0.1875 + 0.0375 + 0.625, 8);
    expect(price(model, "standard").costUsd).toBeCloseTo(0.15 + 0.03 + 0.5, 8);
  }
});
