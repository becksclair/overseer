/**
 * Turns a monthly or per-call usage rollup into what the usage panel shows. Every figure comes
 * from a rollup field. A charge the ledger does not split is shown whole, never apportioned.
 */
import type {
  CallUsageRollup,
  MonthlyUsageRollup,
  ProviderModelUsageSummary,
  SurfaceUsageSummary,
} from "@overseer/protocol";
import { backendCostBasis, costSource, formatCost } from "./call-cost.ts";

type Basis = CallUsageRollup["costBasis"];

export type UsageRowId = "voice" | "brain" | "subagents" | "routines";

export type UsageAmount = {
  value: string;
  /** Some usage or rates are missing, so the value is incomplete. */
  partial: boolean;
  unavailable: boolean;
};

export type UsageLines = { title: string; lines: [label: string, value: string][] };

export type UsageRow = {
  id: UsageRowId;
  label: string;
  costUsd: number;
  amount: UsageAmount;
  meta: string;
  note?: string;
  source: string;
  detail: UsageLines[];
};

export type UsageSubtotal = { label: string; amount: UsageAmount; meta: string };

export type UsageStatement = {
  eyebrow: string;
  period?: string;
  total: UsageAmount;
  source: string;
  coverage?: string;
  voice: UsageSubtotal;
  models: UsageSubtotal;
  rowsHeading: string;
  rows: UsageRow[];
  subscriptionTokens: number;
  providerModels: ProviderModelUsageSummary[];
  footer?: string;
};

const PARTIAL_SUFFIX = " · partial";
const numberFormatter = new Intl.NumberFormat("en-US");

export function formatCount(value: number): string {
  return numberFormatter.format(Number.isFinite(value) ? value : 0);
}

export function formatTokens(value: number): string {
  return `${formatCount(value)} tokens`;
}

export function usageAmount(costUsd: number, basis?: Basis): UsageAmount {
  const text = formatCost(costUsd, basis);
  const partial = text.endsWith(PARTIAL_SUFFIX);
  const value = partial ? text.slice(0, -PARTIAL_SUFFIX.length) : text;
  return { value, partial, unavailable: value === "Unavailable" };
}

export function formatDuration(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  if (safe > 0 && safe < 60) return `${Math.ceil(safe)} sec`;
  const minutes = Math.round(safe / 60);
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

export function currentMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

/** Newest first: every month with usage, plus the current and chosen ones. */
export function monthOptions(available: string[], selected: string): string[] {
  if (!available.length) return [selected];
  return Array.from(new Set([currentMonth(), selected, ...available])).toSorted((a, b) =>
    b.localeCompare(a),
  );
}

/** A receipt is shown only for the call it names, never under another one. */
export function receiptForCall(
  rollup: CallUsageRollup | undefined,
  call: { voiceSessionId: string; logicalCallId: string },
): CallUsageRollup | undefined {
  return rollup?.voiceSessionId === call.voiceSessionId &&
    rollup.logicalCallId === call.logicalCallId
    ? rollup
    : undefined;
}

function monthStart(month: string): Date {
  return new Date(`${month}-01T00:00:00Z`);
}

export function monthLabel(month: string, options: { year: boolean }): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    ...(options.year && { year: "numeric" }),
    timeZone: "UTC",
  }).format(monthStart(month));
}

function monthRange(month: string): string {
  const start = monthStart(month);
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0));
  const range = new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeZone: "UTC",
  }).formatRange(start, end);
  return `${range} UTC`;
}

function cacheHitRate(uncached: number, cached: number): number | undefined {
  const read = Number.isFinite(cached) && cached > 0 ? cached : 0;
  const total = (Number.isFinite(uncached) && uncached > 0 ? uncached : 0) + read;
  return total > 0 ? Math.round((read / total) * 100) : undefined;
}

function tokenMeta(totalTokens: number, uncached: number, cached: number): string {
  return `${formatTokens(totalTokens)} · ${cacheHitRate(uncached, cached) ?? 0}% cache`;
}

function coverageNote(basis: Basis): string | undefined {
  return basis?.missing
    ? "Some usage or rates are missing, so these charges are incomplete."
    : undefined;
}

function combine(summaries: SurfaceUsageSummary[]): SurfaceUsageSummary {
  const bases = summaries.map((summary) => summary.costBasis);
  const sum = (pick: (summary: SurfaceUsageSummary) => number) =>
    summaries.reduce((total, summary) => total + pick(summary), 0);
  return {
    // A surface without a basis says nothing about coverage, so neither does the sum.
    ...(bases.every((basis) => basis !== undefined) && {
      costBasis: {
        reported: bases.reduce((total, basis) => total + basis.reported, 0),
        estimated: bases.reduce((total, basis) => total + basis.estimated, 0),
        missing: bases.reduce((total, basis) => total + basis.missing, 0),
      },
    }),
    costUsd: sum((summary) => summary.costUsd),
    calls: sum((summary) => summary.calls),
    inputTokens: sum((summary) => summary.inputTokens),
    cachedInputTokens: sum((summary) => summary.cachedInputTokens),
    outputTokens: sum((summary) => summary.outputTokens),
    reasoningTokens: sum((summary) => summary.reasoningTokens),
    totalTokens: sum((summary) => summary.totalTokens),
    subscriptionTokens: sum((summary) => summary.subscriptionTokens),
  };
}

function counted(count: number, noun: string): string {
  return `${formatCount(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function tokenLines(summary: SurfaceUsageSummary): UsageLines {
  const hit = cacheHitRate(summary.inputTokens, summary.cachedInputTokens);
  const lines: UsageLines["lines"] = [
    ["Model calls", formatCount(summary.calls)],
    ["Uncached input", formatTokens(summary.inputTokens)],
    ["Cached input", formatTokens(summary.cachedInputTokens)],
    ["Output", formatTokens(summary.outputTokens)],
  ];
  if (summary.reasoningTokens > 0)
    lines.push(["Reasoning, within output", formatTokens(summary.reasoningTokens)]);
  lines.push(["Total", formatTokens(summary.totalTokens)]);
  if (hit !== undefined) lines.push(["Cache hit rate", `${hit}%`]);
  if (summary.subscriptionTokens > 0)
    lines.push(["Subscription", formatTokens(summary.subscriptionTokens)]);
  return { title: "Tokens", lines };
}

function modelRow(id: UsageRowId, label: string, summary: SurfaceUsageSummary): UsageRow {
  const subscription =
    summary.subscriptionTokens > 0
      ? ` · ${formatTokens(summary.subscriptionTokens)} subscription`
      : "";
  return {
    id,
    label,
    costUsd: summary.costUsd,
    amount: usageAmount(summary.costUsd, summary.costBasis),
    meta: `${counted(summary.calls, "model call")} · ${formatTokens(summary.totalTokens)}${subscription}`,
    source: costSource(summary.costBasis),
    detail: [tokenLines(summary)],
  };
}

type Surfaces = CallUsageRollup["bySurface"];

/** Brain charges include compaction and auxiliary requests, which the ledger prices separately. */
function brainRow(summary: SurfaceUsageSummary, surfaces: Surfaces) {
  const split: UsageLines = { title: "Charges", lines: [] };
  for (const [label, part] of [
    ["Conversation and tools", surfaces.brain],
    ["Compaction", surfaces.compaction],
    ["Auxiliary requests", surfaces.ephemeral],
  ] as const) {
    if (part.calls > 0 || part.costUsd > 0)
      split.lines.push([label, formatCost(part.costUsd, part.costBasis)]);
  }
  const row = modelRow("brain", "Brain", summary);
  return {
    ...row,
    ...(surfaces.compaction.costUsd > 0 && {
      note: `Includes ${formatCost(surfaces.compaction.costUsd)} compaction`,
    }),
    detail: split.lines.length ? [split, ...row.detail] : row.detail,
  };
}

/** Standby is estimated from pauses, so any amount of it is marked approximate. */
function standbyDuration(seconds: number): string {
  return `${seconds > 0 ? "~" : ""}${formatDuration(seconds)}`;
}

function voiceTime(activeSeconds: number, pausedSeconds: number, videoSeconds: number): string {
  const video = videoSeconds > 0 ? ` · ${formatDuration(videoSeconds)} video` : "";
  return `${formatDuration(activeSeconds)} active · ${standbyDuration(pausedSeconds)} standby${video}`;
}

function voiceRow(input: {
  costUsd: number;
  basis: Basis;
  meta: string;
  lines: UsageLines["lines"];
  activeSeconds: number;
  pausedSeconds: number;
  videoSeconds: number;
}): UsageRow {
  const lines: UsageLines["lines"] = [
    ...input.lines,
    ["Active", formatDuration(input.activeSeconds)],
    ["Standby", standbyDuration(input.pausedSeconds)],
  ];
  if (input.videoSeconds > 0) lines.push(["Camera or screen", formatDuration(input.videoSeconds)]);
  return {
    id: "voice",
    label: input.videoSeconds > 0 ? "Voice + video" : "Voice",
    costUsd: input.costUsd,
    amount: usageAmount(input.costUsd, input.basis),
    meta: input.meta,
    source: costSource(input.basis),
    detail: [{ title: "Time", lines }],
  };
}

export function monthStatement(rollup: MonthlyUsageRollup): UsageStatement {
  const { surfaces } = rollup;
  const video = rollup.voiceVideoActiveSeconds ?? 0;
  const voice = voiceRow({
    costUsd: surfaces.voice.costUsd,
    basis: surfaces.voice.costBasis,
    meta: `${counted(rollup.callCount, "call")} · ${voiceTime(rollup.voiceActiveSeconds, rollup.voicePausedSeconds, video)}`,
    lines: [
      ["Calls", formatCount(rollup.callCount)],
      ["Provider sessions", formatCount(surfaces.voice.calls)],
    ],
    activeSeconds: rollup.voiceActiveSeconds,
    pausedSeconds: rollup.voicePausedSeconds,
    videoSeconds: video,
  });
  const thisMonth = rollup.month === currentMonth();
  return {
    eyebrow: thisMonth
      ? `${monthLabel(rollup.month, { year: false })} to date`
      : monthLabel(rollup.month, { year: true }),
    period: monthRange(rollup.month),
    total: usageAmount(rollup.totalCostUsd, rollup.costBasis),
    source: costSource(rollup.costBasis),
    coverage: coverageNote(rollup.costBasis),
    voice: {
      label: voice.label,
      amount: usageAmount(rollup.voiceCostUsd, surfaces.voice.costBasis),
      meta: counted(rollup.callCount, "call"),
    },
    models: {
      label: "API models",
      amount: usageAmount(
        rollup.llmCostUsd,
        backendCostBasis(rollup.costBasis, surfaces.voice.costBasis),
      ),
      meta: tokenMeta(
        rollup.totalTokens,
        surfaces.brain.inputTokens + surfaces.subagents.inputTokens + surfaces.routines.inputTokens,
        rollup.cachedInputTokens,
      ),
    },
    rowsHeading: "Spend by surface",
    rows: [
      voice,
      brainRow(surfaces.brain, rollup.detailedSurfaces),
      modelRow("subagents", "Subagents", surfaces.subagents),
      modelRow("routines", "Routines", surfaces.routines),
    ],
    subscriptionTokens: rollup.subscriptionTokens,
    providerModels: rollup.byProviderModel,
    footer: `Pricing version: ${rollup.pricingVersion}`,
  };
}

export function callStatement(rollup: CallUsageRollup): UsageStatement {
  const { bySurface, voice: time } = rollup;
  const video = time.videoActiveSeconds ?? 0;
  const brain = combine([bySurface.brain, bySurface.compaction, bySurface.ephemeral]);
  const voice = voiceRow({
    costUsd: rollup.voiceCostUsd,
    basis: bySurface.voice.costBasis,
    meta: `${formatDuration(time.totalSeconds)} voice time`,
    lines: [["Provider sessions", formatCount(time.providerSessionCount)]],
    activeSeconds: time.activeSeconds,
    pausedSeconds: time.pausedSeconds,
    videoSeconds: video,
  });
  const rows = [voice, brainRow(brain, bySurface)];
  // A call rarely starts subagents or routines. Their rows appear once they record anything.
  for (const [id, label, summary] of [
    ["subagents", "Subagents", bySurface.subagent],
    ["routines", "Routines", bySurface.routine],
  ] as const) {
    if (summary.calls > 0 || summary.costUsd > 0) rows.push(modelRow(id, label, summary));
  }
  const recorded = time.providerSessionCount > 0 || rollup.byProviderModel.length > 0;
  return {
    eyebrow: "Current call",
    total: usageAmount(rollup.totalCostUsd, rollup.costBasis),
    source: costSource(rollup.costBasis),
    coverage: coverageNote(rollup.costBasis),
    voice: {
      label: voice.label,
      amount: voice.amount,
      meta: voiceTime(time.activeSeconds, time.pausedSeconds, video),
    },
    models: {
      label: "Brain & tools",
      amount: usageAmount(
        rollup.llmCostUsd,
        backendCostBasis(rollup.costBasis, bySurface.voice.costBasis),
      ),
      meta: tokenMeta(
        rollup.totalTokens,
        brain.inputTokens + bySurface.subagent.inputTokens + bySurface.routine.inputTokens,
        rollup.cachedInputTokens,
      ),
    },
    rowsHeading: "Call receipt",
    rows,
    subscriptionTokens: rollup.subscriptionTokens,
    providerModels: rollup.byProviderModel,
    // With nothing recorded, `updatedAt` is only the time the rollup was built.
    ...(recorded && {
      footer: `Last usage record: ${new Date(rollup.updatedAt).toLocaleString("en-US", {
        dateStyle: "medium",
        timeStyle: "medium",
      })}`,
    }),
  };
}
