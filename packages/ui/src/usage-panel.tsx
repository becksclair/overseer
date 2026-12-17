import { ChevronLeft, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "./button.tsx";

type BillingMode = "api" | "subscription";

type SurfaceUsageSummary = {
  costUsd: number;
  calls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  subscriptionTokens: number;
};

type MonthlyBrainSurfaceSummary = SurfaceUsageSummary & {
  compactionCostUsd: number;
};

type ProviderModelUsageSummary = {
  provider: string;
  model: string;
  billingMode: BillingMode;
  calls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
};

type MonthlyUsageRollup = {
  month: string;
  pricingVersion: string;
  totalCostUsd: number;
  apiCostUsd: number;
  voiceCostUsd: number;
  llmCostUsd: number;
  totalTokens: number;
  cachedInputTokens: number;
  subscriptionTokens: number;
  voiceActiveSeconds: number;
  voicePausedSeconds: number;
  callCount: number;
  surfaces: {
    voice: SurfaceUsageSummary;
    brain: MonthlyBrainSurfaceSummary;
    subagents: SurfaceUsageSummary;
    routines: SurfaceUsageSummary;
  };
  detailedSurfaces: Record<string, SurfaceUsageSummary>;
  byProviderModel: ProviderModelUsageSummary[];
  availableMonths: string[];
};

export type UsagePanelApi = {
  getMonthly(month?: string): Promise<MonthlyUsageRollup>;
  subscribeUpdated?: (listener: () => void) => () => void;
};

export type UsagePanelProps = {
  active: boolean;
  onBack: () => void;
  api: UsagePanelApi;
  initialSnapshot?: MonthlyUsageRollup;
  className?: string;
};

const usdFormatter = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});
const tokenFormatter = new Intl.NumberFormat("en-US");

function formatUsd(value: number): string {
  return usdFormatter.format(Number.isFinite(value) ? value : 0);
}

function formatTokens(value: number): string {
  return `${tokenFormatter.format(Number.isFinite(value) ? value : 0)} tokens`;
}

function formatMinutes(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  return `${Math.round(safe / 60)} min`;
}

function currentMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

function cacheHitRate(summary: SurfaceUsageSummary): string {
  if (summary.inputTokens <= 0) return "0% cache";
  const rate = Math.min(1, Math.max(0, summary.cachedInputTokens / summary.inputTokens));
  return `${Math.round(rate * 100)}% cache`;
}

export function UsagePanel({ active, onBack, api, initialSnapshot, className }: UsagePanelProps) {
  const [snapshot, setSnapshot] = useState<MonthlyUsageRollup | undefined>(initialSnapshot);
  const [selectedMonth, setSelectedMonth] = useState<string>(
    initialSnapshot?.month ?? currentMonth(),
  );
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const loadSequence = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;

  const refreshUsage = useCallback(
    async (month?: string) => {
      const seq = ++loadSequence.current;
      setLoading(true);
      try {
        const next = await api.getMonthly(month);
        if (!activeRef.current || seq !== loadSequence.current) return;
        setSnapshot(next);
        setSelectedMonth(next.month);
        setLoadError(undefined);
      } catch (cause) {
        if (!activeRef.current || seq !== loadSequence.current) return;
        setLoadError(cause instanceof Error ? cause.message : "Could not load usage and cost.");
      } finally {
        if (activeRef.current && seq === loadSequence.current) setLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    if (!active) {
      loadSequence.current += 1;
      setLoading(false);
      setLoadError(undefined);
      return;
    }
    void refreshUsage();
  }, [active, refreshUsage]);

  useEffect(() => {
    if (!active || !api.subscribeUpdated) return;
    return api.subscribeUpdated(() => {
      void refreshUsage(selectedMonth || undefined);
    });
  }, [active, api, refreshUsage, selectedMonth]);

  const availableMonths = snapshot?.availableMonths ?? [];
  const months =
    availableMonths.length > 0
      ? Array.from(new Set([selectedMonth, ...availableMonths])).toSorted((a, b) =>
          b.localeCompare(a),
        )
      : [selectedMonth];

  return (
    <aside
      className={className ? `${className} usage-panel` : "usage-panel"}
      aria-labelledby="usage-panel-title"
      hidden={!active}
    >
      <div className="usage-panel__heading">
        <Button variant="ghost" size="icon" aria-label="Back to settings" onClick={onBack}>
          <ChevronLeft aria-hidden="true" />
        </Button>
        <div>
          <span className="eyebrow">App settings</span>
          <h2 id="usage-panel-title">Usage &amp; Cost</h2>
        </div>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Refresh usage"
          disabled={loading}
          onClick={() => {
            setLoadError(undefined);
            void refreshUsage(selectedMonth || undefined);
          }}
        >
          <RefreshCw aria-hidden="true" />
        </Button>
        <button className="panel-close" data-close-panel type="button" aria-label="Close">
          ×
        </button>
      </div>

      <div className="usage-panel__controls">
        <label className="usage-month">
          <span>Month</span>
          <select
            aria-label="Usage month"
            value={selectedMonth}
            disabled={loading && !snapshot}
            onChange={(event) => {
              const month = event.target.value;
              setSelectedMonth(month);
              setLoadError(undefined);
              void refreshUsage(month);
            }}
          >
            {months.map((month) => (
              <option key={month} value={month}>
                {month}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="usage-panel__body">
        {loadError ? (
          <p className="usage-panel__error" role="alert">
            {loadError}
          </p>
        ) : null}

        {!snapshot ? (
          <p className="usage-empty">
            {loading
              ? "Loading usage and cost…"
              : "No usage data yet. Refresh to load your monthly usage and cost."}
          </p>
        ) : (
          <>
            <section className="usage-section" aria-labelledby="usage-summary-heading">
              <div className="usage-section__header">
                <div>
                  <h3 id="usage-summary-heading">Summary</h3>
                  <p className="usage-section__sub">{snapshot.month}</p>
                </div>
              </div>

              <div className="usage-summary-grid">
                <article className="usage-summary-card" data-summary="total">
                  <span className="usage-summary-card__label">Total Monthly Spend</span>
                  <strong className="usage-summary-card__value">
                    {formatUsd(snapshot.totalCostUsd)}
                  </strong>
                  <span className="usage-summary-card__sub">
                    {formatUsd(snapshot.apiCostUsd)} API · {formatUsd(snapshot.voiceCostUsd)} voice
                  </span>
                </article>

                <article className="usage-summary-card" data-summary="voice">
                  <span className="usage-summary-card__label">Voice</span>
                  <strong className="usage-summary-card__value">
                    {formatUsd(snapshot.voiceCostUsd)}
                  </strong>
                  <span className="usage-summary-card__sub">
                    {formatMinutes(snapshot.voiceActiveSeconds)} active ·{" "}
                    {formatMinutes(snapshot.voicePausedSeconds)} standby · {snapshot.callCount}{" "}
                    {snapshot.callCount === 1 ? "call" : "calls"}
                  </span>
                </article>

                <article className="usage-summary-card" data-summary="llm">
                  <span className="usage-summary-card__label">API LLM</span>
                  <strong className="usage-summary-card__value">
                    {formatUsd(snapshot.llmCostUsd)}
                  </strong>
                  <span className="usage-summary-card__sub">
                    {formatTokens(snapshot.surfaces.brain.totalTokens)} ·{" "}
                    {cacheHitRate(snapshot.surfaces.brain)}
                  </span>
                </article>

                <article className="usage-summary-card" data-summary="subscription">
                  <span className="usage-summary-card__label">Subscription Tokens</span>
                  <strong className="usage-summary-card__value">
                    {formatTokens(snapshot.subscriptionTokens)}
                  </strong>
                  <span className="usage-summary-card__sub">$0.00 cash</span>
                </article>
              </div>
            </section>

            <section className="usage-section" aria-labelledby="usage-surfaces-heading">
              <div className="usage-section__header">
                <div>
                  <h3 id="usage-surfaces-heading">Surface Breakdown</h3>
                  <p className="usage-section__sub">Spend by execution surface</p>
                </div>
              </div>

              <ul className="usage-surface-list">
                {(
                  [
                    { id: "voice", label: "Voice", summary: snapshot.surfaces.voice },
                    {
                      id: "brain",
                      label: "Brain",
                      summary: snapshot.surfaces.brain,
                      note:
                        snapshot.surfaces.brain.compactionCostUsd > 0
                          ? `Includes ${formatUsd(snapshot.surfaces.brain.compactionCostUsd)} compaction`
                          : undefined,
                    },
                    { id: "subagents", label: "Subagents", summary: snapshot.surfaces.subagents },
                    { id: "routines", label: "Routines", summary: snapshot.surfaces.routines },
                  ] as const
                ).map((row) => {
                  const maxCost = Math.max(
                    snapshot.surfaces.voice.costUsd,
                    snapshot.surfaces.brain.costUsd,
                    snapshot.surfaces.subagents.costUsd,
                    snapshot.surfaces.routines.costUsd,
                    0,
                  );
                  const width =
                    maxCost > 0
                      ? Math.min(100, Math.max(0, (row.summary.costUsd / maxCost) * 100))
                      : 0;
                  return (
                    <li className="usage-surface" data-surface={row.id} key={row.id}>
                      <div className="usage-surface__top">
                        <div className="usage-surface__title">
                          <strong>{row.label}</strong>
                          {"note" in row && row.note ? (
                            <span className="usage-surface__note">{row.note}</span>
                          ) : null}
                        </div>
                        <strong className="usage-surface__cost">
                          {formatUsd(row.summary.costUsd)}
                        </strong>
                      </div>
                      <div className="usage-surface__meta">
                        {row.summary.calls} {row.summary.calls === 1 ? "call" : "calls"} ·{" "}
                        {formatTokens(row.summary.totalTokens)}
                        {row.summary.subscriptionTokens > 0
                          ? ` · ${formatTokens(row.summary.subscriptionTokens)} subscription`
                          : ""}
                      </div>
                      <div
                        className="usage-meter"
                        role="progressbar"
                        aria-label={`${row.label} share of monthly cost`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.round(width)}
                      >
                        <span className="usage-meter__fill" style={{ width: `${width}%` }} />
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>

            <section className="usage-section" aria-labelledby="usage-providers-heading">
              <div className="usage-section__header">
                <div>
                  <h3 id="usage-providers-heading">Provider &amp; Model Breakdown</h3>
                  <p className="usage-section__sub">Tokens and spend by provider model</p>
                </div>
              </div>

              {snapshot.byProviderModel.length === 0 ? (
                <p className="usage-empty">No provider or model usage recorded for this month.</p>
              ) : (
                <div className="usage-table-wrap">
                  <table className="usage-table">
                    <thead>
                      <tr>
                        <th scope="col">Provider</th>
                        <th scope="col">Model</th>
                        <th scope="col">Billing</th>
                        <th scope="col">Calls</th>
                        <th scope="col">Input</th>
                        <th scope="col">Cached</th>
                        <th scope="col">Output</th>
                        <th scope="col">Cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snapshot.byProviderModel.map((row) => (
                        <tr
                          key={`${row.provider}:${row.model}:${row.billingMode}`}
                          data-provider={row.provider}
                          data-model={row.model}
                        >
                          <td>{row.provider}</td>
                          <td>{row.model}</td>
                          <td>
                            <span className={`usage-pill usage-pill--${row.billingMode}`}>
                              {row.billingMode === "subscription" ? "Subscription" : "API"}
                            </span>
                          </td>
                          <td className="usage-table__num">{tokenFormatter.format(row.calls)}</td>
                          <td className="usage-table__num">
                            {tokenFormatter.format(row.inputTokens)}
                          </td>
                          <td className="usage-table__num">
                            {tokenFormatter.format(row.cachedInputTokens)}
                          </td>
                          <td className="usage-table__num">
                            {tokenFormatter.format(row.outputTokens)}
                          </td>
                          <td className="usage-table__num">
                            {row.billingMode === "subscription"
                              ? "$0.00 (Sub)"
                              : formatUsd(row.costUsd)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <footer className="usage-panel__footer">
              Pricing version: {snapshot.pricingVersion}
            </footer>
          </>
        )}
      </div>
    </aside>
  );
}
