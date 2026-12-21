import { expect, test } from "bun:test";
import {
  callCostUpdatedControlMessageSchema,
  monthlyUsageRollupSchema,
  type MonthlyUsageRollup,
} from "@overseer/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { formatCallCost, formatCost } from "./call-cost.ts";
import { UsagePanel, type UsagePanelApi } from "./usage-panel.tsx";

type SurfaceSummary = MonthlyUsageRollup["surfaces"]["voice"];

function surface(overrides: Partial<SurfaceSummary> = {}): SurfaceSummary {
  return {
    costUsd: 0,
    calls: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    subscriptionTokens: 0,
    ...overrides,
  };
}

const emptySnapshot: MonthlyUsageRollup = {
  month: "2026-12",
  pricingVersion: "2026.12-a",
  totalCostUsd: 0,
  apiCostUsd: 0,
  voiceCostUsd: 0,
  llmCostUsd: 0,
  totalTokens: 0,
  cachedInputTokens: 0,
  subscriptionTokens: 0,
  voiceActiveSeconds: 0,
  voicePausedSeconds: 0,
  callCount: 0,
  surfaces: {
    voice: surface(),
    brain: { ...surface(), compactionCostUsd: 0 },
    subagents: surface(),
    routines: surface(),
  },
  detailedSurfaces: {
    voice: surface(),
    brain: surface(),
    subagent: surface(),
    compaction: surface(),
    routine: surface(),
    ephemeral: surface(),
  },
  byProviderModel: [],
  availableMonths: ["2026-12"],
};

const populatedSnapshot: MonthlyUsageRollup = {
  ...emptySnapshot,
  totalCostUsd: 42.5,
  apiCostUsd: 11.8,
  voiceCostUsd: 30.7,
  llmCostUsd: 6.25,
  totalTokens: 138000,
  cachedInputTokens: 45000,
  subscriptionTokens: 78000,
  voiceActiveSeconds: 720,
  voicePausedSeconds: 180,
  callCount: 3,
  surfaces: {
    voice: surface({
      costUsd: 30.7,
      calls: 4,
      inputTokens: 12000,
      cachedInputTokens: 4000,
      outputTokens: 3000,
      totalTokens: 15000,
    }),
    brain: {
      ...surface({
        costUsd: 10.3,
        calls: 22,
        inputTokens: 20000,
        cachedInputTokens: 12000,
        outputTokens: 8000,
        totalTokens: 60000,
        subscriptionTokens: 78000,
      }),
      compactionCostUsd: 2.1,
    },
    subagents: surface({
      costUsd: 1.5,
      calls: 5,
      inputTokens: 12000,
      cachedInputTokens: 3000,
      outputTokens: 6000,
      totalTokens: 18000,
    }),
    routines: surface({
      costUsd: 2.2,
      calls: 2,
      inputTokens: 9000,
      cachedInputTokens: 1000,
      outputTokens: 4000,
      totalTokens: 13000,
    }),
  },
  detailedSurfaces: {
    voice: surface({ costUsd: 30.7, calls: 4, totalTokens: 15000 }),
    brain: surface({ costUsd: 10.3, calls: 22, totalTokens: 60000, subscriptionTokens: 78000 }),
    subagent: surface({ costUsd: 1.5, calls: 5, totalTokens: 18000 }),
    compaction: surface({ costUsd: 2.1, calls: 3, totalTokens: 4000 }),
    routine: surface({ costUsd: 2.2, calls: 2, totalTokens: 13000 }),
    ephemeral: surface(),
  },
  byProviderModel: [
    {
      provider: "openai",
      model: "gpt-5",
      billingMode: "api",
      calls: 14,
      inputTokens: 50000,
      cachedInputTokens: 16000,
      outputTokens: 18000,
      totalTokens: 68000,
      costUsd: 11.8,
    },
    {
      provider: "anthropic",
      model: "claude-sonnet",
      billingMode: "subscription",
      calls: 19,
      inputTokens: 120000,
      cachedInputTokens: 29000,
      outputTokens: 40000,
      totalTokens: 78000,
      costUsd: 0,
    },
  ],
  availableMonths: ["2026-12", "2026-11"],
};

const noopApi: UsagePanelApi = {
  getMonthly: async () => emptySnapshot,
};

test("UsagePanel renders accessible empty/loading state and month picker", () => {
  const html = renderToStaticMarkup(
    <UsagePanel active={true} onBack={() => {}} api={noopApi} className="devices-panel" />,
  );
  expect(html).toContain('aria-labelledby="usage-panel-title"');
  expect(html).toContain("Usage &amp; Cost");
  expect(html).toContain('aria-label="Usage month"');
  expect(html).toContain("No usage data yet.");
  expect(html).not.toContain("Surface Breakdown");

  const hiddenHtml = renderToStaticMarkup(
    <UsagePanel active={false} onBack={() => {}} api={noopApi} />,
  );
  expect(hiddenHtml).toContain("hidden");
});

test("UsagePanel renders populated monthly snapshot with surfaces and provider breakdown", () => {
  const html = renderToStaticMarkup(
    <UsagePanel
      active={true}
      onBack={() => {}}
      api={noopApi}
      initialSnapshot={populatedSnapshot}
    />,
  );
  expect(html).toContain("2026-12");
  expect(html).toContain("2026-11");
  expect(html).toContain("Total Monthly Spend");
  expect(html).toContain("$42.50");
  expect(html).toContain("$30.70");
  expect(html).toContain("$11.80");
  expect(html).toContain("Voice");
  expect(html).toContain("12 min active");
  expect(html).toContain("~3 min standby");
  expect(html).toContain("API LLM");
  expect(html).toContain("$6.25");
  expect(html).toContain("Subscription Tokens");
  expect(html).toContain("78,000 tokens");
  expect(html).toContain("$0.00 cash");
  expect(html).toContain("Surface Breakdown");
  expect(html).toContain("3 calls · 12 min active · ~3 min standby");
  expect(html).not.toContain("4 calls · 0 tokens");
  expect(html).toContain("Brain");
  expect(html).toContain("Includes $2.10 compaction");
  expect(html).toContain("Subagents");
  expect(html).toContain("Routines");
  expect(html).toContain('role="progressbar"');
  expect(html).toContain("Provider &amp; Model Breakdown");
  expect(html).toContain("openai");
  expect(html).toContain("gpt-5");
  expect(html).toContain("anthropic");
  expect(html).toContain("claude-sonnet");
  expect(html).toContain("Subscription");
  expect(html).toContain("$0.00 (Sub)");
  expect(html).toContain("Pricing version: 2026.12-a");
});

test("usage-panel.css uses theme tokens with zero hardcoded colors across light and dark modes", async () => {
  const css = await Bun.file(new URL("./usage-panel.css", import.meta.url)).text();
  expect(css).toContain("color-scheme: light dark");
  expect(css).toContain("var(--t3-foreground)");
  expect(css).toContain("var(--t3-grouped-card)");
  expect(css).toContain("var(--t3-input)");
  expect(css).toContain("var(--t3-border)");
  expect(css).toContain("white-space: normal");
  expect(css).toContain(".usage-table .usage-table__num");
  expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  expect(css).not.toMatch(/\brgba?\(/);
  expect(css).not.toMatch(/var\(--(?!t3-)/);
  expect(css).not.toContain("oklch(");

  const stylesCss = await Bun.file(new URL("./styles.css", import.meta.url)).text();
  const glassCss = await Bun.file(new URL("./glass.css", import.meta.url)).text();
  const desktopHtml = await Bun.file(
    new URL("../../../apps/desktop/renderer.html", import.meta.url),
  ).text();
  const androidHtml = await Bun.file(
    new URL("../../../apps/android/index.html", import.meta.url),
  ).text();
  expect(stylesCss).toContain('@import "./usage-panel.css";');
  expect(glassCss).toContain(".usage-panel");
  expect(glassCss).toContain('[data-panel="usage"]');
  expect(desktopHtml).toContain("data-open-usage");
  expect(androidHtml).toContain("data-open-usage");
});

test("UsagePanel computes Pi prompt cache hit rate from cached / (uncached + cached)", () => {
  const highCacheSnapshot: MonthlyUsageRollup = {
    ...emptySnapshot,
    totalTokens: 1_200,
    cachedInputTokens: 900,
    surfaces: {
      ...emptySnapshot.surfaces,
      brain: {
        ...surface({
          inputTokens: 100,
          cachedInputTokens: 900,
          outputTokens: 200,
          totalTokens: 1200,
        }),
        compactionCostUsd: 0,
      },
    },
  };
  const html = renderToStaticMarkup(
    <UsagePanel
      active={true}
      onBack={() => {}}
      api={noopApi}
      initialSnapshot={highCacheSnapshot}
    />,
  );
  expect(html).toContain("1,200 tokens");
  expect(html).toContain("90% cache");

  const fullCacheSnapshot: MonthlyUsageRollup = {
    ...emptySnapshot,
    totalTokens: 500,
    cachedInputTokens: 500,
    surfaces: {
      ...emptySnapshot.surfaces,
      brain: {
        ...surface({ inputTokens: 0, cachedInputTokens: 500, totalTokens: 500 }),
        compactionCostUsd: 0,
      },
    },
  };
  const fullHtml = renderToStaticMarkup(
    <UsagePanel
      active={true}
      onBack={() => {}}
      api={noopApi}
      initialSnapshot={fullCacheSnapshot}
    />,
  );
  expect(fullHtml).toContain("100% cache");
});

test("protocol usage schemas parse valid and reject invalid monthly and call cost payloads", () => {
  const monthlyParsed = monthlyUsageRollupSchema.parse(populatedSnapshot);
  expect(monthlyParsed.month).toBe("2026-12");
  expect(monthlyParsed.surfaces.brain.compactionCostUsd).toBe(2.1);
  expect(monthlyParsed.byProviderModel).toHaveLength(2);

  expect(() =>
    monthlyUsageRollupSchema.parse({ ...populatedSnapshot, month: "2026-13" }),
  ).toThrow();
  expect(() =>
    monthlyUsageRollupSchema.parse({ ...populatedSnapshot, totalCostUsd: "free" }),
  ).toThrow();
  expect(() =>
    monthlyUsageRollupSchema.parse({
      ...populatedSnapshot,
      byProviderModel: [
        {
          provider: "openai",
          model: "gpt-5",
          billingMode: "prepaid",
          calls: 1,
          inputTokens: 1,
          cachedInputTokens: 0,
          outputTokens: 1,
          totalTokens: 2,
          costUsd: 0.01,
        },
      ],
    }),
  ).toThrow();

  const callRollup = {
    voiceSessionId: "vs_123",
    totalCostUsd: 1.25,
    voiceCostUsd: 0.5,
    llmCostUsd: 0.75,
    voice: {
      activeSeconds: 90,
      pausedSeconds: 30,
      totalSeconds: 120,
      costUsd: 0.5,
      providerSessionCount: 1,
    },
    bySurface: {
      voice: surface({ costUsd: 0.5 }),
      brain: surface({ costUsd: 0.75 }),
      subagent: surface(),
      compaction: surface(),
      routine: surface(),
      ephemeral: surface(),
    },
    byProviderModel: populatedSnapshot.byProviderModel,
    totalTokens: 2400,
    cachedInputTokens: 800,
    subscriptionTokens: 0,
    updatedAt: "2026-12-17T12:00:00.000Z",
  };

  const message = {
    type: "CallCostUpdated",
    voiceSessionId: "vs_123",
    rollup: callRollup,
  };

  const parsedMessage = callCostUpdatedControlMessageSchema.parse(message);
  expect(parsedMessage.type).toBe("CallCostUpdated");
  expect(parsedMessage.rollup.voice.totalSeconds).toBe(120);
  expect(formatCallCost(parsedMessage.rollup)).toEqual([
    "Call cost · $1.25",
    "Voice $0.50",
    "Brain & tools $0.75",
  ]);

  expect(() => callCostUpdatedControlMessageSchema.parse({ ...message, type: "Other" })).toThrow();
  expect(() =>
    callCostUpdatedControlMessageSchema.parse({
      ...message,
      rollup: { ...callRollup, llmCostUsd: null },
    }),
  ).toThrow();
});

test("distinguishes no price, provider zero, mixed partial and sub-cent usage on the UTC statement", () => {
  const unknown = { missing: 1, reported: 0, estimated: 0 };
  expect(formatCost(0, unknown)).toBe("Unavailable");
  expect(formatCost(0, { ...unknown, reported: 1, missing: 0 })).toBe("$0.00");
  expect(formatCost(0.0004295, { ...unknown, reported: 1, missing: 0 })).toBe("< $0.01");
  const costBasis = { estimated: 2, reported: 1, missing: 1 };
  const html = renderToStaticMarkup(
    <UsagePanel
      active
      onBack={() => {}}
      api={noopApi}
      initialSnapshot={{ ...populatedSnapshot, costBasis }}
    />,
  );
  expect(html).toContain("UTC");
  expect(html).toContain("Provider reported · Estimated · Missing usage or rate");
  expect(html).toContain("· partial");
});

test("the call receipt separates estimated media and missing or reported backend fees", () => {
  const voice = { estimated: 1, reported: 0, missing: 0 };
  const receipt = {
    totalCostUsd: 0.9,
    costBasis: { ...voice, missing: 1 },
    voiceCostUsd: 0.9,
    llmCostUsd: 0,
    voiceSessionId: "test",
    voice: {
      activeSeconds: 1036,
      pausedSeconds: 0,
      videoActiveSeconds: 100,
      totalSeconds: 1036,
      costUsd: 0.9,
      providerSessionCount: 1,
    },
    byProviderModel: [],
    totalTokens: 0,
    cachedInputTokens: 0,
    subscriptionTokens: 0,
    updatedAt: "2026-12-20T22:38:59Z",
    bySurface: { ...emptySnapshot.detailedSurfaces, voice: surface({ costBasis: voice }) },
  };
  expect(formatCallCost(receipt)).toEqual([
    "Call cost · ~$0.90 · partial",
    "Voice + video ~$0.90",
    "Brain & tools Unavailable",
  ]);
  expect(
    formatCallCost({
      ...receipt,
      totalCostUsd: 1.12,
      costBasis: { ...voice, reported: 1 },
      llmCostUsd: 0.22,
    }),
  ).toEqual(["Call cost · ~$1.12", "Voice + video ~$0.90", "Brain & tools $0.22"]);
});
