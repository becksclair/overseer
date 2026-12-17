import type { AffectDecisionMode } from "../../packages/camera-affect/src/index.ts";
import { AFFECT_SEQUENCE_CATEGORIES } from "./replay.ts";
import type { CategoryScore, ReplayScore } from "./score.ts";

export type AffectReportSetting = string | number | boolean;

export interface AffectReportRow {
  label: string;
  mode: AffectDecisionMode;
  settings: Readonly<Record<string, AffectReportSetting>>;
  score: ReplayScore;
}

export interface AffectReportInputRow extends Omit<AffectReportRow, "settings"> {
  settings?: Readonly<Record<string, AffectReportSetting>>;
}

export interface AffectReportSummary {
  version: 1;
  rows: AffectReportRow[];
}

function formatAccuracy(score: CategoryScore): string {
  if (score.total === 0) return "0/0";
  const percent = Math.round((score.correct / score.total) * 100);
  return `${score.correct}/${score.total} (${percent}%)`;
}

function formatRate(value: number | null, numerator: number, denominator: number): string {
  if (value === null || denominator === 0) return "n/a";
  return `${numerator}/${denominator} (${Math.round(value * 100)}%)`;
}

function formatNumber(value: number | null, digits = 1, missing = "n/a"): string {
  if (value === null) return missing;
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(digits).replace(/\.?0+$/u, "");
}

function formatBrier(value: number | null): string {
  if (value === null) return "n/a";
  return value.toFixed(3);
}

function formatUsd(value: number | null): string {
  if (value === null) return "unknown";
  const formatted = value.toFixed(6).replace(/\.?0+$/u, "");
  return `$${formatted}`;
}

function formatRecall(score: ReplayScore["onsetLatency"]): string {
  if (score.recall === null || score.total === 0) return "n/a";
  return `${score.matched}/${score.total} (${Math.round(score.recall * 100)}%)`;
}

function escapeCell(value: string): string {
  return value.replace(/\|/gu, "\\|").replace(/\r?\n/gu, " ");
}

function formatSettings(settings: Readonly<Record<string, AffectReportSetting>>): string {
  const entries = Object.entries(settings).toSorted(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return "(default)";
  return entries.map(([key, value]) => `${key}=${String(value)}`).join(", ");
}

export function summarizeAffectRuns(rows: readonly AffectReportInputRow[]): AffectReportSummary {
  return {
    version: 1,
    rows: rows.map((row) => ({
      label: row.label,
      mode: row.mode,
      settings: { ...row.settings },
      score: row.score,
    })),
  };
}

export function renderMarkdownReport(rows: readonly AffectReportInputRow[]): string {
  const summary = summarizeAffectRuns(rows);
  const lines: string[] = [
    "# Camera affect offline evaluation report",
    "",
    "## Ablation comparison",
    "",
    "| Config | Mode | Overall | Hard-neg false triggers | False direct_inquire | State Brier | Action Brier | Onset p50 (ms) | Onset p90 (ms) | Onset recall | $/min video | Triggers/min | Owner leaks |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const row of summary.rows) {
    const score = row.score;
    lines.push(
      `| ${[
        row.label,
        row.mode,
        formatAccuracy(score.overallAccuracy),
        formatRate(
          score.hardNegativeFalseTriggerRate,
          score.hardNegativeFalseTriggers,
          score.hardNegativeWindows,
        ),
        String(score.falseDirectInquireCount),
        formatBrier(score.stateBrierScore),
        formatBrier(score.actionBrierScore),
        formatNumber(score.onsetLatency.medianMs),
        formatNumber(score.onsetLatency.p90Ms),
        formatRecall(score.onsetLatency),
        formatUsd(score.costPerMinuteUsd),
        formatNumber(score.triggerRatePerMinute, 2),
        String(score.ownerGateLeakageCount),
      ]
        .map(escapeCell)
        .join(" | ")} |`,
    );
  }
  if (summary.rows.length === 0) lines.push("| (no runs) |");

  lines.push("", "## Per-category accuracy", "");
  const categoryHeaders = AFFECT_SEQUENCE_CATEGORIES.join(" | ");
  lines.push(
    `| Config | Mode | ${categoryHeaders} |`,
    `| --- | --- | ${AFFECT_SEQUENCE_CATEGORIES.map(() => "---").join(" | ")} |`,
  );
  for (const row of summary.rows) {
    const categoryCells = AFFECT_SEQUENCE_CATEGORIES.map((category) =>
      formatAccuracy(row.score.categoryAccuracy[category]),
    );
    lines.push(`| ${[row.label, row.mode, ...categoryCells].map(escapeCell).join(" | ")} |`);
  }
  if (summary.rows.length === 0)
    lines.push(`| (no runs) | | ${AFFECT_SEQUENCE_CATEGORIES.map(() => "").join(" | ")} |`);

  lines.push("", "## Configurations", "");
  lines.push("| Config | Mode | Settings |", "| --- | --- | --- |");
  for (const row of summary.rows) {
    lines.push(
      `| ${[row.label, row.mode, formatSettings(row.settings)].map(escapeCell).join(" | ")} |`,
    );
  }
  if (summary.rows.length === 0) lines.push("| (no runs) | | |");
  lines.push("");
  return lines.join("\n");
}

export function renderJsonSummary(rows: readonly AffectReportInputRow[]): string {
  return `${JSON.stringify(summarizeAffectRuns(rows), null, 2)}\n`;
}
