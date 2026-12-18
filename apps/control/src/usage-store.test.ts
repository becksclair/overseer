import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Ledger, SCHEMA_VERSION } from "./ledger.ts";
import { priceLlmUsage, priceVoiceUsage, PRICING_VERSION } from "./usage-pricing.ts";
import { migrateUsageLedger, resolveUsageVoiceSessionId, UsageStore } from "./usage-store.ts";

function withStore() {
  const database = new Database(":memory:");
  migrateUsageLedger(database);
  const store = new UsageStore(database);
  return {
    database,
    store,
    [Symbol.dispose]() {
      database.close();
    },
  };
}

test("prices gpt-live-1.1 voice audio by active and standby minutes", () => {
  const priced = priceVoiceUsage({ activeSeconds: 60, pausedSeconds: 60 });
  expect(priced.activeCostUsd).toBe(0.05);
  expect(priced.standbyCostUsd).toBe(0.02);
  expect(priced.costUsd).toBe(0.07);
  expect(priced.pricingVersion).toBe(PRICING_VERSION);

  // Per-second precision without floating-point noise.
  expect(priceVoiceUsage({ activeSeconds: 30, pausedSeconds: 15 }).costUsd).toBe(0.03);
});

test("tracks cumulative voice ticks with MAX and sums replacement engine sessions", () => {
  using ctx = withStore();
  const sessionId = "voice-session-1";

  const first = ctx.store.upsertVoiceUsage({
    voiceSessionId: sessionId,
    providerSessionId: "realtime-engine-1",
    seconds: 30,
    activeSeconds: 30,
    pausedSeconds: 0,
    firstSeenAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:00:30.000Z",
  });
  expect(first.costUsd).toBe(0.025);
  expect(first.seconds).toBe(30);

  // Higher cumulative tick advances usage.
  const second = ctx.store.upsertVoiceUsage({
    voiceSessionId: sessionId,
    providerSessionId: "realtime-engine-1",
    seconds: 60,
    activeSeconds: 60,
    pausedSeconds: 10,
    updatedAt: "2026-12-10T10:01:00.000Z",
  });
  expect(second.activeSeconds).toBe(60);
  expect(second.pausedSeconds).toBe(10);
  expect(second.costUsd).toBe(0.05333333);
  expect(second.firstSeenAt).toBe("2026-12-10T10:00:00.000Z");

  // Out-of-order lower tick is ignored.
  const stale = ctx.store.upsertVoiceUsage({
    voiceSessionId: sessionId,
    providerSessionId: "realtime-engine-1",
    seconds: 45,
    activeSeconds: 45,
    pausedSeconds: 5,
    updatedAt: "2026-12-10T10:00:45.000Z",
  });
  expect(stale.activeSeconds).toBe(60);
  expect(stale.pausedSeconds).toBe(10);
  expect(stale.costUsd).toBe(0.05333333);
  expect(stale.updatedAt).toBe("2026-12-10T10:01:00.000Z");

  // Replacement engine with a new providerSessionId sums cleanly with the prior engine.
  const replacement = ctx.store.upsertVoiceUsage({
    voiceSessionId: sessionId,
    providerSessionId: "realtime-engine-2",
    activeSeconds: 60,
    pausedSeconds: 0,
    firstSeenAt: "2026-12-10T10:05:00.000Z",
    updatedAt: "2026-12-10T10:06:00.000Z",
  });
  expect(replacement.costUsd).toBe(0.05);

  const rollup = ctx.store.callRollup(sessionId);
  expect(rollup.voice.providerSessionCount).toBe(2);
  expect(rollup.voice.activeSeconds).toBe(120);
  expect(rollup.voice.pausedSeconds).toBe(10);
  expect(rollup.voice.totalSeconds).toBe(120);
  expect(rollup.voiceCostUsd).toBe(0.10333333);
  expect(rollup.bySurface.voice.calls).toBe(2);
  expect(rollup.bySurface.voice.costUsd).toBe(0.10333333);
});

test("prices Fireworks DeepSeek V4.1 Flash cached vs uncached input and output accurately", () => {
  const priced = priceLlmUsage({
    provider: "fireworks",
    model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
    inputTokens: 200_000,
    cachedInputTokens: 100_000,
    cacheWriteTokens: 10_000,
    outputTokens: 50_000,
  });
  // 200k * $0.56 + 100k * $0.07 + 10k * $0.56 + 50k * $1.68 per million = $0.2086
  expect(priced.costUsd).toBe(0.2086);
  expect(priced.billingMode).toBe("api");
  expect(priced.pricingVersion).toBe(PRICING_VERSION);
  expect(priced.unknownModel).toBe(false);

  const served = priceLlmUsage({
    provider: "fireworks",
    model: "accounts/fireworks/models/deepseek-v4p1-flash-1017",
    inputTokens: 1_000_000,
    outputTokens: 0,
  });
  expect(served.costUsd).toBe(0.56);

  // inputTokens is uncached input only; cached tokens are billed separately.
  const router1017 = priceLlmUsage({
    provider: "fireworks",
    model: "accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast",
    inputTokens: 0,
    cachedInputTokens: 1_000_000,
    outputTokens: 0,
  });
  expect(router1017.costUsd).toBe(0.07);
});

test("prices Anthropic and Ollama Cloud models", () => {
  expect(
    priceLlmUsage({
      provider: "anthropic",
      model: "claude-haiku-5-5",
      inputTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
      outputTokens: 1_000_000,
    }).costUsd,
  ).toBe(7.35);

  expect(
    priceLlmUsage({
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      inputTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
      outputTokens: 1_000_000,
    }).costUsd,
  ).toBe(22.05);

  expect(
    priceLlmUsage({
      provider: "anthropic",
      model: "claude-opus-4-5",
      inputTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
      outputTokens: 1_000_000,
    }).costUsd,
  ).toBe(110.25);

  expect(
    priceLlmUsage({
      provider: "anthropic",
      model: "claude-fable-5",
      inputTokens: 1_000_000,
      outputTokens: 0,
    }).costUsd,
  ).toBe(15);

  expect(
    priceLlmUsage({
      provider: "ollama-cloud",
      model: "deepseek-v4.1-flash",
      inputTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
      outputTokens: 1_000_000,
    }).costUsd,
  ).toBe(1.05);
});

test("subscription billing records zero cash cost while tracking full token counts", () => {
  const priced = priceLlmUsage({
    provider: "openai-codex",
    model: "gpt-6.1-terra",
    inputTokens: 500_000,
    cachedInputTokens: 250_000,
    cacheWriteTokens: 0,
    outputTokens: 100_000,
  });
  expect(priced.costUsd).toBe(0);
  expect(priced.billingMode).toBe("subscription");
  expect(priced.pricingVersion).toBe(PRICING_VERSION);

  using ctx = withStore();
  const event = ctx.store.recordLlmUsage({
    voiceSessionId: "voice-sub",
    surface: "brain",
    provider: "openai-codex",
    model: "gpt-6.1-terra",
    inputTokens: 500_000,
    cachedInputTokens: 250_000,
    outputTokens: 100_000,
    reasoningTokens: 20_000,
    createdAt: "2026-12-12T12:00:00.000Z",
  });
  expect(event.costUsd).toBe(0);
  expect(event.billingMode).toBe("subscription");
  expect(event.inputTokens).toBe(500_000);
  expect(event.cachedInputTokens).toBe(250_000);
  expect(event.outputTokens).toBe(100_000);
  expect(event.reasoningTokens).toBe(20_000);
  expect(event.totalTokens).toBe(850_000);

  const rollup = ctx.store.callRollup("voice-sub");
  expect(rollup.llmCostUsd).toBe(0);
  expect(rollup.totalTokens).toBe(850_000);
  expect(rollup.cachedInputTokens).toBe(250_000);
  expect(rollup.subscriptionTokens).toBe(850_000);
  expect(rollup.bySurface.brain.subscriptionTokens).toBe(850_000);
});

test("records aborted and failed LLM calls with exact tokens and cost", () => {
  using ctx = withStore();
  const aborted = ctx.store.recordLlmUsage({
    voiceSessionId: "voice-err",
    surface: "brain",
    provider: "fireworks",
    model: "deepseek-v4p1-flash-1214",
    inputTokens: 100_000,
    cachedInputTokens: 50_000,
    outputTokens: 25_000,
    stopReason: "aborted",
    aborted: true,
    createdAt: "2026-12-11T10:00:00.000Z",
  });
  expect(aborted.aborted).toBe(true);
  expect(aborted.failed).toBe(false);
  expect(aborted.stopReason).toBe("aborted");
  // 100k * 0.56 + 50k * 0.07 + 25k * 1.68 = 0.056 + 0.0035 + 0.042 = 0.1015
  expect(aborted.costUsd).toBe(0.1015);
  expect(aborted.totalTokens).toBe(175_000);

  const failed = ctx.store.recordLlmUsage({
    voiceSessionId: "voice-err",
    surface: "subagent",
    provider: "anthropic",
    model: "claude-haiku-5-5",
    inputTokens: 1_000,
    outputTokens: 500,
    failed: true,
    createdAt: "2026-12-11T10:01:00.000Z",
  });
  expect(failed.failed).toBe(true);
  expect(failed.costUsd).toBe(0.0035);
  expect(failed.totalTokens).toBe(1_500);
});

test("callRollup combines voice, main brain, subagents, and compaction", () => {
  using ctx = withStore();
  const sessionId = "voice-combined";

  ctx.store.upsertVoiceUsage({
    voiceSessionId: sessionId,
    providerSessionId: "engine-1",
    activeSeconds: 120,
    pausedSeconds: 30,
    firstSeenAt: "2026-12-13T09:00:00.000Z",
    updatedAt: "2026-12-13T09:02:00.000Z",
  });
  ctx.store.recordLlmUsage({
    voiceSessionId: sessionId,
    surface: "brain",
    provider: "openai-codex",
    model: "gpt-6.1-terra",
    inputTokens: 10_000,
    cachedInputTokens: 2_000,
    outputTokens: 3_000,
    createdAt: "2026-12-13T09:00:10.000Z",
  });
  ctx.store.recordLlmUsage({
    voiceSessionId: sessionId,
    surface: "subagent",
    provider: "fireworks",
    model: "deepseek-v4p1-flash-1214",
    inputTokens: 100_000,
    outputTokens: 10_000,
    createdAt: "2026-12-13T09:00:20.000Z",
  });
  ctx.store.recordLlmUsage({
    voiceSessionId: sessionId,
    surface: "compaction",
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    inputTokens: 50_000,
    outputTokens: 5_000,
    createdAt: "2026-12-13T09:01:30.000Z",
  });

  const rollup = ctx.store.callRollup(sessionId);
  // Voice: 120s active = $0.10, 30s standby = $0.01, total $0.11.
  expect(rollup.voiceCostUsd).toBe(0.11);
  expect(rollup.voice.activeSeconds).toBe(120);
  expect(rollup.voice.pausedSeconds).toBe(30);
  expect(rollup.voice.totalSeconds).toBe(150);

  // Subagent: 100k * 0.56 + 10k * 1.68 = 0.056 + 0.0168 = 0.0728.
  expect(rollup.bySurface.subagent.costUsd).toBe(0.0728);
  expect(rollup.bySurface.subagent.calls).toBe(1);
  expect(rollup.bySurface.subagent.totalTokens).toBe(110_000);

  // Compaction: 50k * 3 + 5k * 15 = 0.15 + 0.075 = 0.225.
  expect(rollup.bySurface.compaction.costUsd).toBe(0.225);
  expect(rollup.bySurface.brain.costUsd).toBe(0);
  expect(rollup.bySurface.brain.totalTokens).toBe(15_000);
  expect(rollup.bySurface.brain.subscriptionTokens).toBe(15_000);

  expect(rollup.llmCostUsd).toBe(0.2978);
  expect(rollup.totalCostUsd).toBe(0.4078);
  expect(rollup.totalTokens).toBe(180_000);
  expect(rollup.cachedInputTokens).toBe(2_000);
  expect(rollup.subscriptionTokens).toBe(15_000);
  expect(rollup.updatedAt).toBe("2026-12-13T09:02:00.000Z");

  expect(rollup.byProviderModel.map((entry) => [entry.provider, entry.model])).toEqual([
    ["anthropic", "claude-sonnet-5-5"],
    ["openai", "gpt-live-1.1"],
    ["fireworks", "deepseek-v4p1-flash-1214"],
    ["openai-codex", "gpt-6.1-terra"],
  ]);
});

test("monthlyRollup isolates month boundaries, rolls up surfaces, and survives session delete", () => {
  using ctx = withStore();
  ctx.database.exec(`
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY);
    INSERT INTO sessions (session_id) VALUES ('voice-nov'), ('voice-dec'), ('voice-jan');
  `);

  ctx.store.upsertVoiceUsage({
    voiceSessionId: "voice-nov",
    providerSessionId: "engine-1",
    activeSeconds: 60,
    pausedSeconds: 0,
    firstSeenAt: "2026-11-30T23:59:59.999Z",
    updatedAt: "2026-11-30T23:59:59.999Z",
  });
  ctx.store.upsertVoiceUsage({
    voiceSessionId: "voice-dec",
    providerSessionId: "engine-1",
    activeSeconds: 60,
    pausedSeconds: 60,
    firstSeenAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:01:00.000Z",
  });
  ctx.store.upsertVoiceUsage({
    voiceSessionId: "voice-dec",
    providerSessionId: "engine-2",
    activeSeconds: 30,
    pausedSeconds: 0,
    firstSeenAt: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:30.000Z",
  });
  ctx.store.upsertVoiceUsage({
    voiceSessionId: "voice-jan",
    providerSessionId: "engine-1",
    activeSeconds: 60,
    pausedSeconds: 0,
    firstSeenAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:01:00.000Z",
  });

  // November main brain usage.
  ctx.store.recordLlmUsage({
    voiceSessionId: "voice-nov",
    surface: "brain",
    provider: "openai-codex",
    model: "gpt-6.1-terra",
    inputTokens: 1_000,
    outputTokens: 1_000,
    createdAt: "2026-11-30T23:59:59.999Z",
  });

  // December surfaces.
  ctx.store.recordLlmUsage({
    voiceSessionId: "voice-dec",
    surface: "brain",
    provider: "openai-codex",
    model: "gpt-6.1-terra",
    inputTokens: 10_000,
    outputTokens: 10_000,
    createdAt: "2026-12-01T00:00:00.000Z",
  });
  ctx.store.recordLlmUsage({
    voiceSessionId: "voice-dec",
    surface: "subagent",
    provider: "fireworks",
    model: "deepseek-v4p1-flash-1214",
    inputTokens: 1_000_000,
    outputTokens: 0,
    createdAt: "2026-12-05T12:00:00.000Z",
  });
  ctx.store.recordLlmUsage({
    voiceSessionId: "voice-dec",
    surface: "compaction",
    provider: "anthropic",
    model: "claude-haiku-5-5",
    inputTokens: 400_000,
    outputTokens: 0,
    createdAt: "2026-12-06T12:00:00.000Z",
  });
  ctx.store.recordLlmUsage({
    voiceSessionId: "voice-dec",
    surface: "ephemeral",
    provider: "debug",
    model: "unknown-model",
    inputTokens: 500,
    outputTokens: 500,
    createdAt: "2026-12-07T12:00:00.000Z",
  });
  ctx.store.recordLlmUsage({
    voiceSessionId: "voice-dec",
    surface: "routine",
    provider: "ollama-cloud",
    model: "deepseek-v4.1-flash",
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    createdAt: "2026-12-08T12:00:00.000Z",
  });

  // January boundary event must not leak into December.
  ctx.store.recordLlmUsage({
    voiceSessionId: "voice-jan",
    surface: "brain",
    provider: "openai-codex",
    model: "gpt-6.1-terra",
    inputTokens: 99_999,
    outputTokens: 1,
    createdAt: "2027-01-01T00:00:00.000Z",
  });

  // Deleting voice sessions must not erase historical billing ledger rows.
  ctx.database.run("DELETE FROM sessions WHERE session_id IN (?, ?, ?)", [
    "voice-nov",
    "voice-dec",
    "voice-jan",
  ]);

  expect(() => ctx.store.monthlyRollup("2026-13")).toThrow('Invalid month "2026-13"');
  expect(() => ctx.store.monthlyRollup("2026-1")).toThrow('Invalid month "2026-1"');

  const december = ctx.store.monthlyRollup("2026-12");
  expect(december.month).toBe("2026-12");
  expect(december.pricingVersion).toBe(PRICING_VERSION);

  // Voice: call 1 = $0.05 active + $0.02 standby = $0.07; call 2 = $0.025 active; total $0.095.
  expect(december.voiceCostUsd).toBe(0.095);
  expect(december.voiceActiveSeconds).toBe(90);
  expect(december.voicePausedSeconds).toBe(60);
  expect(december.callCount).toBe(1);

  // LLM: fireworks $0.56 + anthropic haiku $0.40 + ollama $0.80; subscription/unknown $0.
  expect(december.llmCostUsd).toBe(1.76);
  expect(december.apiCostUsd).toBe(1.76);
  expect(december.totalCostUsd).toBe(1.855);

  expect(december.surfaces.voice.costUsd).toBe(0.095);
  expect(december.surfaces.voice.calls).toBe(2);

  expect(december.surfaces.brain.costUsd).toBe(0.4);
  expect(december.surfaces.brain.calls).toBe(3);
  expect(december.surfaces.brain.compactionCostUsd).toBe(0.4);
  expect(december.surfaces.brain.totalTokens).toBe(421_000);
  expect(december.surfaces.brain.subscriptionTokens).toBe(20_000);

  expect(december.surfaces.subagents.costUsd).toBe(0.56);
  expect(december.surfaces.subagents.calls).toBe(1);

  expect(december.surfaces.routines.costUsd).toBe(0.8);
  expect(december.surfaces.routines.calls).toBe(1);

  expect(december.detailedSurfaces.brain.costUsd).toBe(0);
  expect(december.detailedSurfaces.compaction.costUsd).toBe(0.4);
  expect(december.detailedSurfaces.ephemeral.calls).toBe(1);

  expect(december.totalTokens).toBe(20_000 + 1_000_000 + 400_000 + 1_000 + 2_000_000);
  expect(december.cachedInputTokens).toBe(0);
  expect(december.subscriptionTokens).toBe(20_000);
  expect(december.availableMonths).toEqual(["2027-01", "2026-12", "2026-11"]);

  expect(december.byProviderModel[0]).toMatchObject({
    provider: "ollama-cloud",
    model: "deepseek-v4.1-flash",
    billingMode: "api",
    calls: 1,
    totalTokens: 2_000_000,
    costUsd: 0.8,
  });
  expect(december.byProviderModel[1]).toMatchObject({
    provider: "fireworks",
    model: "deepseek-v4p1-flash-1214",
    calls: 1,
    totalTokens: 1_000_000,
    costUsd: 0.56,
  });

  const november = ctx.store.monthlyRollup("2026-11");
  expect(november.voiceCostUsd).toBe(0.05);
  expect(november.llmCostUsd).toBe(0);
  expect(november.totalCostUsd).toBe(0.05);
  expect(november.surfaces.brain.totalTokens).toBe(2_000);
  expect(november.subscriptionTokens).toBe(2_000);
  expect(november.callCount).toBe(1);

  const january = ctx.store.monthlyRollup("2027-01");
  expect(january.voiceCostUsd).toBe(0.05);
  expect(january.llmCostUsd).toBe(0);
  expect(january.subscriptionTokens).toBe(100_000);

  const empty = ctx.store.monthlyRollup("2026-10");
  expect(empty.totalCostUsd).toBe(0);
  expect(empty.availableMonths).toContain("2026-10");
  expect(ctx.store.listMonths()).toEqual(["2027-01", "2026-12", "2026-11"]);
});

test("clamps negative and NaN token counts to zero", () => {
  const priced = priceLlmUsage({
    provider: "fireworks",
    model: "deepseek-v4p1-flash-1214",
    inputTokens: -100,
    cachedInputTokens: Number.NaN,
    cacheWriteTokens: -5,
    outputTokens: Number.NaN,
  });
  expect(priced.costUsd).toBe(0);

  // Unknown voice provider/model prices at $0 instead of inheriting gpt-live-1.1 rates.
  const unknownVoice = priceVoiceUsage({
    provider: "gemini",
    model: "gemini-live-future",
    activeSeconds: 120,
    pausedSeconds: 60,
  });
  expect(unknownVoice.costUsd).toBe(0);
  expect(unknownVoice.activeCostUsd).toBe(0);
  expect(unknownVoice.standbyCostUsd).toBe(0);
});

test("recordLlmUsage never undercounts totalTokens when caller passes 0 alongside component tokens", () => {
  using ctx = withStore();
  const recorded = ctx.store.recordLlmUsage({
    voiceSessionId: "vs-partial",
    surface: "brain",
    provider: "openai-codex",
    model: "gpt-6.1-terra",
    inputTokens: 1_200,
    cachedInputTokens: 800,
    outputTokens: 300,
    totalTokens: 0,
    aborted: true,
    createdAt: "2026-12-17T10:00:00.000Z",
  });
  expect(recorded.totalTokens).toBe(2_300);
  const rollup = ctx.store.callRollup("vs-partial");
  expect(rollup.totalTokens).toBe(2_300);
  expect(rollup.subscriptionTokens).toBe(2_300);
});

test("prices seconds-only voice ticks as active seconds and resolves Brain thread session IDs", () => {
  using ctx = withStore();
  const row = ctx.store.upsertVoiceUsage({
    voiceSessionId: "vs-seconds-only",
    providerSessionId: "eng-1",
    seconds: 60,
    firstSeenAt: "2026-12-15T10:00:00.000Z",
    updatedAt: "2026-12-15T10:01:00.000Z",
  });
  expect(row.activeSeconds).toBe(60);
  expect(row.pausedSeconds).toBe(0);
  expect(row.costUsd).toBe(0.05);

  expect(resolveUsageVoiceSessionId("sess-123/2")).toBe("sess-123");
  expect(
    resolveUsageVoiceSessionId("subagent:ag_42", (id) => (id === "ag_42" ? "sess-sub" : null)),
  ).toBe("sess-sub");
  expect(resolveUsageVoiceSessionId("ephemeral:analysis-sess-abc-3")).toBe("sess-abc");
  expect(resolveUsageVoiceSessionId("ephemeral:quiet-prep-uuid")).toBeNull();
  expect(resolveUsageVoiceSessionId("routine:learning/1")).toBeNull();
});

test("Ledger migrates to Schema v62 and exposes usage store", () => {
  const ledger = new Ledger(":memory:");
  try {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(62);
    const version = ledger.database
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get()?.user_version;
    expect(version).toBe(SCHEMA_VERSION);
    const event = ledger.usage.recordLlmUsage({
      voiceSessionId: "sess-1",
      surface: "brain",
      provider: "fireworks",
      model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
      inputTokens: 100_000,
      cachedInputTokens: 50_000,
      outputTokens: 10_000,
      createdAt: "2026-12-16T12:00:00.000Z",
    });
    expect(event.costUsd).toBe(0.0763);
    expect(ledger.usage.callRollup("sess-1").llmCostUsd).toBe(0.0763);
  } finally {
    ledger.close();
  }
});
