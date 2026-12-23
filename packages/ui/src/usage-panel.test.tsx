import { expect, test } from "bun:test";
import {
  callCostUpdatedControlMessageSchema,
  monthlyUsageRollupSchema,
  type CallUsageRollup,
  type MonthlyUsageRollup,
} from "@overseer/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { formatCallCost, formatCost, receiptForCall } from "./call-cost.ts";
import { UsagePanel, type UsagePanelApi } from "./usage-panel.tsx";
import {
  callStatement,
  compactTokens,
  formatDuration,
  monthOptions,
  monthStatement,
} from "./usage-statement.ts";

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
  expect(html).toContain("Usage &amp; cost");
  expect(html).toContain('aria-label="Usage month"');
  expect(html).toContain('aria-label="Refresh usage"');
  expect(html).toContain('data-single="true"');
  expect(html).toContain('aria-label="Back to settings"');
  expect(html).toContain("No usage data yet.");
  expect(html).not.toContain("Spend by surface");
  expect(html).not.toContain("This call");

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
  expect(html).toContain("Estimated · Dec 1 – 31, 2026 UTC");
  expect(html).toMatch(/December (to date|2026)/);
  expect(html).toContain("$42.50");
  expect(html).toContain("$30.70");
  expect(html).toContain("$11.80");
  expect(html).toContain("~3 min");
  expect(html).toContain("API models");
  expect(html).toContain("$6.25");
  expect(html).toContain("Subscription · 78K tokens");
  expect(html).toContain("<strong>$0.00</strong>");
  expect(html).toContain("Spend by surface");
  expect(html).toContain("12 min active · 3 calls");
  expect(html).not.toContain("4 calls · 0 tokens");
  expect(html).toContain("Brain");
  expect(html).toContain("Subagents");
  expect(html).toContain("Routines");
  expect(html).toContain(
    'aria-label="Share of metered charges: Voice 69%, Brain 23%, Subagents 3%, Routines 5%"',
  );
  expect(html).toContain("Charge detail");
  expect(html).toContain("Provider sessions");
  expect(html).toContain("Estimated · 69% of metered charges");
  expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
  expect(html).toContain("Providers &amp; models");
  expect(html).toContain("openai");
  expect(html).toContain("gpt-5");
  expect(html).toContain("anthropic");
  expect(html).toContain("claude-sonnet");
  expect(html).toContain('data-billing="subscription">Subscription');
  expect(html).toContain("Pricing version: 2026.12-a");
});

test("usage-panel.css follows the root color scheme and names only its four surface colors", async () => {
  const css = await Bun.file(new URL("./usage-panel.css", import.meta.url)).text();
  expect(css).not.toContain("color-scheme:");
  expect(css).toContain("var(--halo-ink, var(--t3-foreground))");
  expect(css).toContain("var(--halo-panel, var(--t3-grouped-card))");
  expect(css).toContain("var(--halo-line, var(--t3-border))");
  expect(css).toContain("white-space: normal");
  expect(css).toContain("@container usage (min-width: 40rem)");
  expect(css).toContain("@media (prefers-reduced-motion: reduce)");
  const tones = Array.from(css.matchAll(/--usage-tone: (.+);/g), ([, tone]) => tone);
  expect(tones).toEqual([
    "light-dark(#b33a72, #f29abe)",
    "light-dark(#7d4fa6, #bc92d7)",
    "light-dark(#4762b3, #879bd8)",
    "light-dark(#2b7882, #74b1ba)",
  ]);
  expect(css.replace(/--usage-tone: .+;/g, "")).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  expect(css).not.toMatch(/\brgba?\(/);
  expect(css).not.toMatch(/var\(--(?!t3-|halo-|usage-)/);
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
  expect(html).toContain("1.2K tokens · 90% cached");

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
  expect(fullHtml).toContain("100% cached");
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

const currentCall = { voiceSessionId: "vs_1", logicalCallId: "call_1" };

const callRollup: CallUsageRollup = {
  ...currentCall,
  totalCostUsd: 0.18,
  costBasis: { estimated: 4, reported: 0, missing: 0 },
  voiceCostUsd: 0.14,
  llmCostUsd: 0.04,
  voice: {
    activeSeconds: 374,
    pausedSeconds: 0,
    totalSeconds: 374,
    costUsd: 0.14,
    providerSessionCount: 1,
  },
  bySurface: {
    ...emptySnapshot.detailedSurfaces,
    voice: surface({
      costUsd: 0.14,
      calls: 1,
      costBasis: { estimated: 1, reported: 0, missing: 0 },
    }),
    brain: surface({
      costUsd: 0.02,
      calls: 2,
      inputTokens: 1_000,
      cachedInputTokens: 3_000,
      outputTokens: 400,
      reasoningTokens: 100,
      totalTokens: 4_400,
      costBasis: { estimated: 2, reported: 0, missing: 0 },
    }),
    compaction: surface({
      costUsd: 0.015,
      calls: 1,
      totalTokens: 10,
      costBasis: { estimated: 1, reported: 0, missing: 0 },
    }),
    ephemeral: surface({
      costUsd: 0.005,
      calls: 1,
      totalTokens: 5,
      costBasis: { estimated: 0, reported: 1, missing: 0 },
    }),
  },
  byProviderModel: [],
  totalTokens: 4_415,
  cachedInputTokens: 3_000,
  subscriptionTokens: 0,
  updatedAt: "2026-12-17T12:00:00.000Z",
};

test("the open receipt changes its label but keeps its charges after hangup", () => {
  expect(callStatement(callRollup, "ended")).toEqual({
    ...callStatement(callRollup),
    eyebrow: "Call ended",
  });
});

test("the current call has its own scope, separate from the month", () => {
  const callApi: UsagePanelApi = { ...noopApi, getCall: async () => callRollup };
  const html = renderToStaticMarkup(
    <UsagePanel
      active
      onBack={() => {}}
      api={callApi}
      currentCall={currentCall}
      initialScope="call"
      initialCall={callRollup}
      initialSnapshot={populatedSnapshot}
    />,
  );
  expect(html).toContain("This call");
  expect(html).toContain("Current call");
  expect(html).toContain("Call receipt");
  expect(html).toContain("Brain &amp; tools");
  expect(html).toContain("$0.18");
  expect(html).toContain("add the two totals");
  expect(html).not.toContain('aria-label="Usage month"');
  expect(html).not.toContain("$42.50");

  const month = renderToStaticMarkup(
    <UsagePanel
      active
      onBack={() => {}}
      api={callApi}
      currentCall={currentCall}
      initialSnapshot={populatedSnapshot}
    />,
  );
  expect(month).toContain('aria-label="Usage period"');
  expect(month).toContain("This call");
  expect(month).toContain('aria-label="Usage month"');
  expect(month).not.toContain("data-single");
  expect(month).toContain("$42.50");
  expect(month).toContain("Recorded usage from the current call");

  const unsupported = renderToStaticMarkup(
    <UsagePanel
      active
      onBack={() => {}}
      api={noopApi}
      currentCall={currentCall}
      initialScope="call"
      initialSnapshot={populatedSnapshot}
    />,
  );
  expect(unsupported).not.toContain("This call");
  expect(unsupported).toContain("$42.50");
});

test("a receipt is accepted only for the call it names", () => {
  expect(receiptForCall(callRollup, currentCall)).toBe(callRollup);
  expect(receiptForCall(callRollup, { ...currentCall, logicalCallId: "call_2" })).toBeUndefined();
  expect(receiptForCall(callRollup, { ...currentCall, voiceSessionId: "vs_2" })).toBeUndefined();
  expect(receiptForCall({ ...callRollup, logicalCallId: undefined }, currentCall)).toBeUndefined();
  expect(receiptForCall(undefined, currentCall)).toBeUndefined();
});

test("the call receipt folds compaction and auxiliary requests into Brain and splits their cost", () => {
  const statement = callStatement(callRollup);
  expect(statement.rows.map((row) => row.id)).toEqual(["voice", "brain"]);
  expect(statement.rows.reduce((sum, row) => sum + row.costUsd, 0)).toBeCloseTo(0.18, 10);
  const brain = statement.rows[1]!;
  expect(brain.meta).toBe("4.42K tokens · 75% cached");
  expect(brain.detail).toEqual([
    {
      title: "Charges",
      lines: [
        ["Conversation and tools", "~$0.02"],
        ["Compaction", "~$0.02"],
        ["Auxiliary requests", "< $0.01"],
      ],
    },
    {
      title: "Tokens",
      lines: [
        ["Model calls", "4"],
        ["Uncached input", "1,000 tokens"],
        ["Cached input", "3,000 tokens"],
        ["Output", "400 tokens"],
        ["Reasoning, within output", "100 tokens"],
        ["Total", "4,415 tokens"],
        ["Cache hit rate", "75%"],
      ],
    },
  ]);
  expect(statement.models.meta).toBe("4.42K tokens · 75% cached");
  expect(statement.footer).toStartWith("Last usage record: ");

  const withRoutine = callStatement({
    ...callRollup,
    bySurface: { ...callRollup.bySurface, routine: surface({ calls: 1, totalTokens: 7 }) },
  });
  expect(withRoutine.rows.map((row) => row.id)).toEqual(["voice", "brain", "routines"]);
});

test("summaries shorten token counts while the detail keeps the exact ones", () => {
  const { rows } = monthStatement(populatedSnapshot);
  expect(rows.map((row) => row.meta)).toEqual([
    "12 min active · 3 calls",
    expect.stringMatching(/^60K tokens · \d+% cached · 78K tokens on subscription$/),
    "18K tokens · 5 model calls",
    "13K tokens · 2 model calls",
  ]);
  const [charges, tokens] = rows[1]!.detail;
  expect(charges!.lines).toContainEqual(["Compaction", "$2.10"]);
  expect(tokens!.lines).toContainEqual(["Total", "60,000 tokens"]);
  expect(tokens!.lines).toContainEqual(["Subscription", "78,000 tokens"]);
  expect(rows[0]!.detail[0]!.lines).toContainEqual(["Standby", "~3 min"]);
  expect([999, 340_000, 1_630_000].map(compactTokens)).toEqual([
    "999 tokens",
    "340K tokens",
    "1.63M tokens",
  ]);
  expect(monthStatement(emptySnapshot).models.meta).toBe("0 tokens");
});

test("unpriced and late usage stay visibly incomplete", () => {
  const pending = callStatement({
    ...callRollup,
    totalCostUsd: 0,
    voiceCostUsd: 0,
    llmCostUsd: 0,
    costBasis: { estimated: 0, reported: 0, missing: 2 },
    voice: { ...callRollup.voice, providerSessionCount: 0 },
  });
  expect(pending.total).toEqual({ value: "Unavailable", partial: false, unavailable: true });
  expect(pending.coverage).toContain("incomplete");
  expect(pending.footer).toBeUndefined();

  const partial = monthStatement({
    ...populatedSnapshot,
    costBasis: { estimated: 2, reported: 0, missing: 1 },
    voiceVideoActiveSeconds: 90,
  });
  expect(partial.total).toEqual({ value: "~$42.50", partial: true, unavailable: false });
  expect(partial.voice.label).toBe("Voice + video");
  expect(partial.rows[0]!.detail[0]!.lines).toContainEqual(["Camera or screen", "2 min"]);
  expect(monthStatement(emptySnapshot).rows.map((row) => row.amount.value)).toEqual([
    "$0.00",
    "$0.00",
    "$0.00",
    "$0.00",
  ]);
});

test("month navigation keeps every recorded month, newest first, and long durations in hours", () => {
  const current = new Date().toISOString().slice(0, 7);
  expect(monthOptions([], "2025-03")).toEqual(["2025-03"]);
  expect(monthOptions(["2025-01", "2025-05"], "2025-03")).toEqual([
    current,
    "2025-05",
    "2025-03",
    "2025-01",
  ]);
  expect(formatDuration(45)).toBe("45 sec");
  expect(formatDuration(15_120)).toBe("4 h 12 min");
  expect(formatDuration(7_200)).toBe("2 h");
});
