import type { CallUsageRollup } from "./usage.ts";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
type Basis = CallUsageRollup["costBasis"];

export function formatCost(amount: number, basis?: Basis): string {
  if (!Number.isFinite(amount) || (basis?.missing && !basis.reported && !basis.estimated))
    return "Unavailable";
  const value = amount > 0 && amount < 0.01 ? "< $0.01" : usd.format(amount);
  const estimated = basis?.estimated && amount >= 0.01 ? "~" : "";
  return `${estimated}${value}${basis?.missing ? " · partial" : ""}`;
}

export function backendCostBasis(total: Basis, voice: Basis): Basis {
  if (!total || !voice) return undefined;
  return {
    estimated: total.estimated - voice.estimated,
    reported: total.reported - voice.reported,
    missing: total.missing - voice.missing,
  };
}

export function formatCallCost(rollup: CallUsageRollup) {
  const voice = rollup.bySurface.voice.costBasis;
  const backend = backendCostBasis(rollup.costBasis, voice);
  const media = rollup.voice.videoActiveSeconds ? "Voice + video" : "Voice";
  return [
    `Call cost · ${formatCost(rollup.totalCostUsd, rollup.costBasis)}`,
    `${media} ${formatCost(rollup.voiceCostUsd, voice)}`,
    `Brain & tools ${formatCost(rollup.llmCostUsd, backend)}`,
  ];
}
