import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("prices gpt-live-1.2 voice audio, video surcharge, and standby minutes", () => {
  // Default voice model is gpt-live-1.2: $0.05/min active, $0.02/min standby, +$0.02/min active video.
  const priced = priceVoiceUsage({ activeSeconds: 60, pausedSeconds: 24 });
  expect(priced.activeCostUsd).toBe(0.05);
  expect(priced.standbyCostUsd).toBe(0.02);
  expect(priced.videoCostUsd).toBe(0);
  expect(priceVoiceUsage({ activeSeconds: 1, pausedSeconds: 1 }).costUsd).toBe(0.00166667);
  expect(priced.costUsd).toBe(0.07);
  expect(priced.pricingVersion).toBe(PRICING_VERSION);

  // Per-second precision without floating-point noise.
  expect(priceVoiceUsage({ activeSeconds: 30, pausedSeconds: 6 }).costUsd).toBe(0.03);

  // Active video adds $0.02/min on top of active audio ($0.05 + $0.02 = $0.07/min combined).
  const video = priceVoiceUsage({
    provider: "openai",
    model: "gpt-live-1.2",
    activeSeconds: 60,
    pausedSeconds: 24,
    videoActiveSeconds: 60,
  });
  expect(video.activeCostUsd).toBe(0.05);
  expect(video.standbyCostUsd).toBe(0.02);
  expect(video.videoCostUsd).toBe(0.02);
  expect(video.costUsd).toBe(0.09);

  const audioAndVideoOnly = priceVoiceUsage({
    provider: "openai",
    model: "gpt-live-1.2",
    activeSeconds: 60,
    pausedSeconds: 0,
    videoActiveSeconds: 60,
  });
  expect(audioAndVideoOnly.costUsd).toBe(0.07);

  // Standby-only call charges only standby rate.
  const standbyOnly = priceVoiceUsage({
    model: "gpt-live-1.2",
    activeSeconds: 0,
    pausedSeconds: 24,
    videoActiveSeconds: 0,
  });
  expect(standbyOnly.costUsd).toBe(0.02);
  expect(standbyOnly.standbyCostUsd).toBe(0.02);

  // Per-second video precision.
  expect(
    priceVoiceUsage({
      model: "gpt-live-1.2",
      activeSeconds: 30,
      pausedSeconds: 6,
      videoActiveSeconds: 30,
    }).costUsd,
  ).toBe(0.04);
});

test("keeps historical gpt-live-1.1 active/standby pricing and ignores video surcharge", () => {
  const legacy = priceVoiceUsage({
    provider: "openai",
    model: "gpt-live-1.1",
    activeSeconds: 60,
    pausedSeconds: 24,
    videoActiveSeconds: 60,
  });
  expect(legacy.activeCostUsd).toBe(0.05);
  expect(legacy.standbyCostUsd).toBe(0.02);
  expect(legacy.videoCostUsd).toBe(0);
  expect(legacy.costUsd).toBe(0.07);
});

test("GPT-Live standby is already weighted in cumulative usage and expands only for display", () => {
  using ctx = withStore();
  const leg = {
    voiceSessionId: "standby",
    providerSessionId: "live",
    firstSeenAt: "2026-12-10T10:00:00.000Z",
  };
  ctx.store.upsertVoiceUsage({ ...leg, seconds: 830 });
  const tick = { ...leg, seconds: 830, activeSeconds: 791, pausedSeconds: 39 };
  const record = ctx.store.upsertVoiceUsage(tick);
  expect(record.pausedSeconds).toBe(39);
  expect(record.costUsd).toBe(0.69166667);
  ctx.store.upsertVoiceUsage(tick);
  const call = ctx.store.callRollup(leg.voiceSessionId);
  expect(call.voice).toMatchObject({
    activeSeconds: 791,
    pausedSeconds: 97.5,
    totalSeconds: 888.5,
    costUsd: record.costUsd,
  });
  expect(call.costBasis.missing).toBe(0);
  expect(ctx.store.monthlyRollup("2026-12").voicePausedSeconds).toBe(97.5);
  const later = ctx.store.upsertVoiceUsage({ ...leg, seconds: 845 });
  expect(later.costUsd).toBe(0.70416667);
  expect(later.activeSeconds).toBe(791);
  expect(later.pausedSeconds).toBe(39);
  ctx.store.upsertVoiceUsage({ ...tick, reportedCostUsd: 0.68 });
  expect(ctx.store.upsertVoiceUsage(tick).costUsd).toBe(0.68);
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
    seconds: 70,
    activeSeconds: 60,
    pausedSeconds: 10,
    updatedAt: "2026-12-10T10:01:00.000Z",
  });
  expect(second.activeSeconds).toBe(60);
  expect(second.pausedSeconds).toBe(10);
  expect(second.costUsd).toBe(0.05833333);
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
  expect(stale.costUsd).toBe(0.05833333);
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
  expect(rollup.voice.pausedSeconds).toBe(25);
  expect(rollup.voice.videoActiveSeconds).toBe(0);
  expect(rollup.voice.totalSeconds).toBe(145);
  expect(rollup.voiceCostUsd).toBe(0.10833333);
  expect(rollup.bySurface.voice.calls).toBe(2);
  expect(rollup.bySurface.voice.costUsd).toBe(0.10833333);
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
  expect(priced.costUsd).toBe(0.1545);
  expect(priced.billingMode).toBe("api");
  expect(priced.pricingVersion).toBe(PRICING_VERSION);
  expect(priced.unknownModel).toBe(false);

  for (const [model, input, cached, output] of [
    ["accounts/fireworks/models/deepseek-v4p1-flash-1017", 0.3, 0.006, 1.2],
    ["accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast", 1.2, 0.024, 4.8],
  ] as const) {
    const base = { provider: "fireworks", model, inputTokens: 0, outputTokens: 0 };
    expect(priceLlmUsage({ ...base, inputTokens: 1_000_000 }).costUsd).toBe(input);
    expect(priceLlmUsage({ ...base, cachedInputTokens: 1_000_000 }).costUsd).toBe(cached);
    expect(priceLlmUsage({ ...base, outputTokens: 1_000_000 }).costUsd).toBe(output);
  }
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
  expect(aborted.costUsd).toBe(0.03015);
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
    pausedSeconds: 12,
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

  expect(rollup.bySurface.subagent.costUsd).toBe(0.021);
  expect(rollup.bySurface.subagent.calls).toBe(1);
  expect(rollup.bySurface.subagent.totalTokens).toBe(110_000);

  // Compaction: 50k * 3 + 5k * 15 = 0.15 + 0.075 = 0.225.
  expect(rollup.bySurface.compaction.costUsd).toBe(0.225);
  expect(rollup.bySurface.brain.costUsd).toBe(0);
  expect(rollup.bySurface.brain.totalTokens).toBe(15_000);
  expect(rollup.bySurface.brain.subscriptionTokens).toBe(15_000);

  expect(rollup.llmCostUsd).toBe(0.246);
  expect(rollup.totalCostUsd).toBe(0.356);
  expect(rollup.totalTokens).toBe(180_000);
  expect(rollup.cachedInputTokens).toBe(2_000);
  expect(rollup.subscriptionTokens).toBe(15_000);
  expect(rollup.updatedAt).toBe("2026-12-13T09:02:00.000Z");

  expect(rollup.byProviderModel.map((entry) => [entry.provider, entry.model])).toEqual([
    ["anthropic", "claude-sonnet-5-5"],
    ["openai", "gpt-live-1.2"],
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
    pausedSeconds: 24,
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

  expect(december.llmCostUsd).toBe(1.35);
  expect(december.apiCostUsd).toBe(1.35);
  expect(december.totalCostUsd).toBe(1.445);

  expect(december.surfaces.voice.costUsd).toBe(0.095);
  expect(december.surfaces.voice.calls).toBe(2);

  expect(december.surfaces.brain.costUsd).toBe(0.4);
  expect(december.surfaces.brain.calls).toBe(3);
  expect(december.surfaces.brain.compactionCostUsd).toBe(0.4);
  expect(december.surfaces.brain.totalTokens).toBe(421_000);
  expect(december.surfaces.brain.subscriptionTokens).toBe(20_000);

  expect(december.surfaces.subagents.costUsd).toBe(0.15);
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
  expect(december.byProviderModel[2]).toMatchObject({
    provider: "fireworks",
    model: "deepseek-v4p1-flash-1214",
    calls: 1,
    totalTokens: 1_000_000,
    costUsd: 0.15,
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

  // Unknown voice provider/model prices at $0 instead of inheriting gpt-live-1.2 rates.
  const unknownVoice = priceVoiceUsage({
    provider: "acme",
    model: "acme-live-future",
    activeSeconds: 120,
    pausedSeconds: 60,
    videoActiveSeconds: 60,
  });
  expect(unknownVoice.costUsd).toBe(0);
  expect(unknownVoice.activeCostUsd).toBe(0);
  expect(unknownVoice.standbyCostUsd).toBe(0);
  expect(unknownVoice.videoCostUsd).toBe(0);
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

  const leg = { voiceSessionId: row.voiceSessionId, providerSessionId: row.providerSessionId };
  const corrected = ctx.store.upsertVoiceUsage({
    ...leg,
    seconds: 70,
    activeSeconds: 30,
    pausedSeconds: 40,
  });
  expect(corrected.activeSeconds).toBe(30);
  expect(corrected.costUsd).toBe(0.05833333);
  ctx.store.upsertVoiceUsage({ ...leg, seconds: 60 });
  expect(ctx.store.callRollup(leg.voiceSessionId).voice.activeSeconds).toBe(30);

  expect(resolveUsageVoiceSessionId("sess-123/2")).toBe("sess-123");
  expect(
    resolveUsageVoiceSessionId("subagent:ag_42", (id) => (id === "ag_42" ? "sess-sub" : null)),
  ).toBe("sess-sub");
  expect(resolveUsageVoiceSessionId("ephemeral:analysis-sess-abc-3")).toBe("sess-abc");
  expect(resolveUsageVoiceSessionId("ephemeral:quiet-prep-uuid")).toBeNull();
  expect(resolveUsageVoiceSessionId("routine:learning/1")).toBeNull();
});

test("tracks cumulative video active seconds with monotonic MAX and prices the video surcharge", () => {
  using ctx = withStore();
  const sessionId = "voice-video-1";

  const first = ctx.store.upsertVoiceUsage({
    voiceSessionId: sessionId,
    providerSessionId: "engine-1",
    activeSeconds: 60,
    pausedSeconds: 0,
    videoActiveSeconds: 30,
    firstSeenAt: "2026-12-18T10:00:00.000Z",
    updatedAt: "2026-12-18T10:01:00.000Z",
  });
  expect(first.model).toBe("gpt-live-1.2");
  expect(first.videoActiveSeconds).toBe(30);
  // 60s active * $0.05/min + 30s video * $0.02/min = 0.05 + 0.01 = $0.06.
  expect(first.costUsd).toBe(0.06);

  const advanced = ctx.store.upsertVoiceUsage({
    voiceSessionId: sessionId,
    providerSessionId: "engine-1",
    activeSeconds: 90,
    pausedSeconds: 0,
    videoActiveSeconds: 45,
    updatedAt: "2026-12-18T10:01:30.000Z",
  });
  expect(advanced.videoActiveSeconds).toBe(45);
  // 90s active = $0.075; 45s video = $0.015; total $0.09.
  expect(advanced.costUsd).toBe(0.09);

  // Lower / negative video ticks never reduce accumulated video seconds.
  const stale = ctx.store.upsertVoiceUsage({
    voiceSessionId: sessionId,
    providerSessionId: "engine-1",
    activeSeconds: 90,
    pausedSeconds: 0,
    videoActiveSeconds: 10,
    updatedAt: "2026-12-18T10:01:20.000Z",
  });
  expect(stale.videoActiveSeconds).toBe(45);
  expect(stale.costUsd).toBe(0.09);

  const clamped = ctx.store.upsertVoiceUsage({
    voiceSessionId: sessionId,
    providerSessionId: "engine-1",
    videoActiveSeconds: -5,
    updatedAt: "2026-12-18T10:01:10.000Z",
  });
  expect(clamped.videoActiveSeconds).toBe(45);
  expect(clamped.activeSeconds).toBe(90);

  // Helper records video seconds while preserving existing active/standby/seconds totals.
  const helper = ctx.store.recordVoiceVideoSeconds({
    voiceSessionId: sessionId,
    providerSessionId: "engine-1",
    videoActiveSeconds: 60,
    updatedAt: "2026-12-18T10:02:00.000Z",
  });
  expect(helper.videoActiveSeconds).toBe(60);
  expect(helper.activeSeconds).toBe(90);
  expect(helper.pausedSeconds).toBe(0);
  // 90s active = $0.075; 60s video = $0.02; total $0.095.
  expect(helper.costUsd).toBe(0.095);

  const rollup = ctx.store.callRollup(sessionId);
  expect(rollup.voice.videoActiveSeconds).toBe(60);
  expect(rollup.voiceCostUsd).toBe(0.095);
  expect(ctx.store.monthlyRollup("2026-12").voiceVideoActiveSeconds).toBe(60);
});

test("migrates pre-video_active_seconds voice_call_usage tables without losing rows", () => {
  const database = new Database(":memory:");
  try {
    database.exec(`
      CREATE TABLE voice_call_usage (
        voice_session_id TEXT NOT NULL,
        provider_session_id TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'openai',
        model TEXT NOT NULL DEFAULT 'gpt-live-1.1',
        pricing_version TEXT NOT NULL,
        seconds REAL NOT NULL DEFAULT 0 CHECK (seconds >= 0),
        active_seconds REAL NOT NULL DEFAULT 0 CHECK (active_seconds >= 0),
        paused_seconds REAL NOT NULL DEFAULT 0 CHECK (paused_seconds >= 0),
        cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
        first_seen_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (voice_session_id, provider_session_id)
      ) STRICT;
      INSERT INTO voice_call_usage (
        voice_session_id, provider_session_id, provider, model, pricing_version, seconds,
        active_seconds, paused_seconds, cost_usd, first_seen_at, updated_at
      ) VALUES (
        'legacy-session', 'legacy-engine', 'openai', 'gpt-live-1.1', '2026-12-v2', 60,
        60, 0, 0.05, '2026-12-01T10:00:00.000Z', '2026-12-01T10:01:00.000Z'
      );
    `);

    // Migration is idempotent and adds the missing column.
    migrateUsageLedger(database);
    migrateUsageLedger(database);

    const columns = database
      .query<{ name: string }, []>("PRAGMA table_info(voice_call_usage)")
      .all()
      .map((column) => column.name);
    expect(columns).toContain("video_active_seconds");

    const store = new UsageStore(database);
    const legacy = database
      .query<
        { model: string; active_seconds: number; video_active_seconds: number; cost_usd: number },
        []
      >(
        "SELECT model, active_seconds, video_active_seconds, cost_usd FROM voice_call_usage WHERE voice_session_id = 'legacy-session'",
      )
      .get();
    expect(legacy).toEqual({
      model: "gpt-live-1.1",
      active_seconds: 60,
      video_active_seconds: 0,
      cost_usd: 0.05,
    });

    // Existing legacy row preserves its gpt-live-1.1 model & $0 video surcharge when model is omitted.
    const preserved = store.upsertVoiceUsage({
      voiceSessionId: "legacy-session",
      providerSessionId: "legacy-engine",
      activeSeconds: 60,
      videoActiveSeconds: 30,
      updatedAt: "2026-12-01T10:01:30.000Z",
    });
    expect(preserved.model).toBe("gpt-live-1.1");
    expect(preserved.videoActiveSeconds).toBe(30);
    expect(preserved.activeSeconds).toBe(60);
    expect(preserved.costUsd).toBe(0.05);

    // Explicitly upgrading a row to gpt-live-1.2 prices its active video surcharge.
    const updated = store.upsertVoiceUsage({
      voiceSessionId: "legacy-session",
      providerSessionId: "legacy-engine",
      model: "gpt-live-1.2",
      activeSeconds: 60,
      videoActiveSeconds: 30,
      updatedAt: "2026-12-01T10:01:45.000Z",
    });
    expect(updated.model).toBe("gpt-live-1.2");
    expect(updated.videoActiveSeconds).toBe(30);
    expect(updated.activeSeconds).toBe(60);
    expect(updated.costUsd).toBe(0.06);
    expect(store.callRollup("legacy-session").voice.videoActiveSeconds).toBe(30);

    // Calling recordVoiceVideoSeconds before upsertVoiceUsage works and clamps non-finite values.
    const preVideo = store.recordVoiceVideoSeconds({
      voiceSessionId: "pre-video-session",
      providerSessionId: "pre-video-engine",
      videoActiveSeconds: 30,
      updatedAt: "2026-12-01T10:02:00.000Z",
    });
    expect(preVideo.model).toBe("gpt-live-1.2");
    expect(preVideo.videoActiveSeconds).toBe(30);
    expect(preVideo.costUsd).toBe(0.01);

    const afterUpsert = store.upsertVoiceUsage({
      voiceSessionId: "pre-video-session",
      providerSessionId: "pre-video-engine",
      activeSeconds: 60,
      updatedAt: "2026-12-01T10:03:00.000Z",
    });
    expect(afterUpsert.videoActiveSeconds).toBe(30);
    expect(afterUpsert.costUsd).toBe(0.06);

    const clamped = store.recordVoiceVideoSeconds({
      voiceSessionId: "pre-video-session",
      providerSessionId: "pre-video-engine",
      videoActiveSeconds: Number.NaN,
      updatedAt: "2026-12-01T10:03:05.000Z",
    });
    expect(clamped.videoActiveSeconds).toBe(30);
    expect(
      priceVoiceUsage({
        provider: "openai",
        model: "gpt-live-1.2",
        activeSeconds: Number.POSITIVE_INFINITY,
        pausedSeconds: Number.NEGATIVE_INFINITY,
        videoActiveSeconds: Number.NaN,
      }).costUsd,
    ).toBe(0);
  } finally {
    database.close();
  }
});

test("Ledger migrates existing v10.25.0 (v64) DB lacking video_active_seconds to current schema", () => {
  const path = `/tmp/overseer-v64-upgrade-${crypto.randomUUID()}.sqlite`;
  try {
    const seeded = new Ledger(path);
    seeded.database.exec(`
      DROP TABLE voice_call_usage;
      CREATE TABLE voice_call_usage (
        voice_session_id TEXT NOT NULL,
        provider_session_id TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'openai',
        model TEXT NOT NULL DEFAULT 'gpt-live-1.1',
        pricing_version TEXT NOT NULL,
        seconds REAL NOT NULL DEFAULT 0 CHECK (seconds >= 0),
        active_seconds REAL NOT NULL DEFAULT 0 CHECK (active_seconds >= 0),
        paused_seconds REAL NOT NULL DEFAULT 0 CHECK (paused_seconds >= 0),
        cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
        first_seen_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (voice_session_id, provider_session_id)
      ) STRICT;
      INSERT INTO voice_call_usage (
        voice_session_id, provider_session_id, provider, model, pricing_version, seconds,
        active_seconds, paused_seconds, cost_usd, first_seen_at, updated_at
      ) VALUES (
        'v64-session', 'v64-engine', 'openai', 'gpt-live-1.1', '2026-12-v2', 60,
        60, 0, 0.05, '2026-12-18T10:00:00.000Z', '2026-12-18T10:01:00.000Z'
      );
      PRAGMA user_version = 64;
    `);
    seeded.close();

    const upgraded = new Ledger(path);
    try {
      const version = upgraded.database
        .query<{ user_version: number }, []>("PRAGMA user_version")
        .get()?.user_version;
      expect(version).toBe(SCHEMA_VERSION);
      const record = upgraded.usage.recordVoiceVideoSeconds({
        voiceSessionId: "v64-session",
        providerSessionId: "v64-engine",
        videoActiveSeconds: 30,
        updatedAt: "2026-12-18T10:01:30.000Z",
      });
      expect(record.model).toBe("gpt-live-1.1");
      expect(record.videoActiveSeconds).toBe(30);
      expect(record.costUsd).toBe(0.05);
    } finally {
      upgraded.close();
    }
  } finally {
    Bun.file(path)
      .delete()
      .catch(() => {});
  }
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
    expect(event.costUsd).toBe(0.052875);
    expect(ledger.usage.callRollup("sess-1").llmCostUsd).toBe(0.052875);
  } finally {
    ledger.close();
  }
});

test("logical calls isolate reused conversations, retain each leg's UTC month and reconcile late fees", () => {
  using ctx = withStore();
  const voiceSessionId = "shared";
  const firstSeenAt = "2026-12-31T23:59:58.000Z";
  const january = "2027-01-01T00:00:02.000Z";
  const first = { voiceSessionId, logicalCallId: "a", providerSessionId: "first", firstSeenAt };
  const leg = { ...first, providerSessionId: "second", firstSeenAt: january };
  ctx.store.upsertVoiceUsage({ ...first, activeSeconds: 2 });
  ctx.store.upsertVoiceUsage(leg);
  ctx.store.upsertVoiceUsage({
    ...leg,
    logicalCallId: "b",
    providerSessionId: "third",
    activeSeconds: 60,
  });
  const request = {
    voiceSessionId,
    surface: "brain" as const,
    model: "deepseek-v4p1-flash-1214-ultrafast",
    provider: "fireworks",
    providerSessionId: "brain-thread",
    inputTokens: 50,
    cachedInputTokens: 70,
    outputTokens: 25,
    reasoningTokens: 9,
    createdAt: january,
  };
  ctx.store.recordLlmUsage({ ...request, requestId: "typed", reportedCostUsd: 2 });
  const tool = { ...request, logicalCallId: "a", requestId: "tool" };
  ctx.store.recordLlmUsage(tool);
  ctx.store.recordLlmUsage(tool);
  const partial = ctx.store.callRollup(voiceSessionId, "a");
  expect(partial.totalCostUsd).toBe(0.001723445);
  expect(partial.costBasis).toEqual({ estimated: 2, reported: 0, missing: 1 });
  expect(ctx.store.monthlyRollup("2027-01").callCount).toBe(2);

  ctx.store.upsertVoiceUsage({ ...leg, activeSeconds: 3, pausedSeconds: 1 });
  ctx.store.upsertVoiceUsage({ ...leg, activeSeconds: 1 });
  ctx.store.recordLlmUsage({ ...tool, reportedCostUsd: 0.003 });
  ctx.store.recordLlmUsage({ ...tool, reportedCostUsd: 0.002 });
  ctx.store.recordLlmUsage(tool);
  ctx.store.recordLlmUsage({ ...tool, requestId: "result", reportedCostUsd: 0 });
  migrateUsageLedger(ctx.database);
  const reopened = new UsageStore(ctx.database);
  const final = reopened.callRollup(voiceSessionId, "a");
  expect(final.voice.providerSessionCount).toBe(2);
  expect(final.bySurface.brain.calls).toBe(2);
  expect(final.totalCostUsd).toBe(0.007);
  expect(final.costBasis).toEqual({ estimated: 2, reported: 2, missing: 0 });
  expect(reopened.monthlyRollup("2026-12").totalCostUsd).toBe(0.00166667);
  expect(reopened.monthlyRollup("2027-01").totalCostUsd).toBe(2.05533333);
});

test("schema 68 upgrade preserves legacy attribution, then reconciles explicit call fees across restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "usage-upgrade-"));
  const file = join(dir, "ledger.sqlite");
  const voiceSessionId = "shared";
  const firstSeenAt = "2026-11-30T23:59:58.000Z";
  const leg = { voiceSessionId, providerSessionId: "new", logicalCallId: "a", activeSeconds: 15 };
  const request = {
    voiceSessionId,
    surface: "ephemeral" as const,
    model: "deepseek-v4p1-flash-1214",
    provider: "fireworks",
    outputTokens: 0,
    inputTokens: 1000,
    createdAt: firstSeenAt,
  };
  let ledger = new Ledger(file);
  try {
    ledger.usage.upsertVoiceUsage({
      voiceSessionId,
      providerSessionId: "legacy",
      firstSeenAt,
      activeSeconds: 60,
    });
    ledger.usage.recordLlmUsage(request);
    const before = ledger.usage.monthlyRollup("2026-11");
    ledger.database.exec(`
      DROP INDEX usage_events_request;
      DROP INDEX usage_events_logical_call;
      DROP INDEX voice_call_usage_logical_call;
      DROP INDEX voice_call_usage_call;
      ALTER TABLE usage_events DROP COLUMN request_id;
      ALTER TABLE usage_events DROP COLUMN logical_call_id;
      ALTER TABLE usage_events DROP COLUMN reported_cost_usd;
      ALTER TABLE voice_call_usage DROP COLUMN logical_call_id;
      ALTER TABLE voice_call_usage DROP COLUMN reported_cost_usd;
      PRAGMA user_version=68;
    `);
    ledger.close();
    ledger = new Ledger(file);
    expect(ledger.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(ledger.usage.monthlyRollup("2026-11")).toEqual(before);
    expect(ledger.usage.logicalCallForLeg(voiceSessionId, "legacy")).toBeUndefined();
    ledger.usage.upsertVoiceUsage({ ...leg, firstSeenAt: "2026-12-01T00:00:00.000Z" });
    ledger.close();
    ledger = new Ledger(file);
    expect(ledger.usage.callRollup(voiceSessionId, "a").totalCostUsd).toBe(0.0125);
    const child = {
      ...request,
      logicalCallId: "a",
      requestId: "child",
      createdAt: "2026-12-01T00:00:15.000Z",
      reportedCostUsd: 0.0004295,
    };
    ledger.usage.recordLlmUsage(child);
    ledger.usage.recordLlmUsage({ ...child, createdAt: "2027-01-03T00:00:00.000Z" });
    expect(ledger.usage.callRollup(voiceSessionId, "a").totalCostUsd).toBe(0.0129295);
    ledger.usage.upsertVoiceUsage({ ...leg, reportedCostUsd: 0.01 });
    ledger.usage.upsertVoiceUsage({ ...leg, reportedCostUsd: 0.009 });
    ledger.usage.upsertVoiceUsage(leg);
    ledger.close();
    ledger = new Ledger(file);
    expect(ledger.usage.monthlyRollup("2026-11")).toEqual({
      ...before,
      availableMonths: ["2026-12", "2026-11"],
    });
    expect(ledger.usage.monthlyRollup("2026-12").totalCostUsd).toBe(0.0094295);
    expect(ledger.usage.monthlyRollup("2027-01").totalCostUsd).toBe(0);
    expect(ledger.usage.callRollup(voiceSessionId, "a").costBasis).toEqual({
      reported: 2,
      estimated: 0,
      missing: 0,
    });
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true });
  }
});

test("standalone /btw and typed requests remain monthly-only without an explicit call owner", () => {
  using ctx = withStore();
  const voiceSessionId = "shared";
  const createdAt = "2026-12-01T10:00:00.000Z";
  ctx.store.upsertVoiceUsage({
    voiceSessionId,
    providerSessionId: "leg",
    logicalCallId: "active",
    firstSeenAt: createdAt,
    activeSeconds: 15,
  });
  for (const [threadId, surface] of [
    ["ephemeral:btw-shared-1", "ephemeral"],
    ["shared/1", "brain"],
  ] as const) {
    ctx.store.recordLlmUsage({
      voiceSessionId: resolveUsageVoiceSessionId(threadId),
      threadId,
      surface,
      createdAt,
      provider: "fireworks",
      model: "fixture",
      inputTokens: 1,
      outputTokens: 1,
      reportedCostUsd: 0.003,
    });
  }
  expect(ctx.store.callRollup(voiceSessionId, "active").totalCostUsd).toBe(0.0125);
  expect(ctx.store.monthlyRollup("2026-12").totalCostUsd).toBe(0.0185);
});
