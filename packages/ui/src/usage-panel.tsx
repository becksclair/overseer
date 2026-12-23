import type { CallUsageRollup, MonthlyUsageRollup } from "@overseer/protocol";
import { ChevronLeft, ChevronRight, RefreshCw, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { costSource } from "./call-cost.ts";
import { Button } from "./button.tsx";
import { SelectField } from "./select-field.tsx";
import {
  callStatement,
  currentMonth,
  formatCount,
  formatTokens,
  monthLabel,
  monthOptions,
  monthStatement,
  receiptForCall,
  usageAmount,
  type UsageAmount,
  type UsageRow,
  type UsageRowId,
  type UsageStatement,
} from "./usage-statement.ts";

export type UsagePanelApi = {
  getMonthly(month?: string): Promise<MonthlyUsageRollup>;
  /** Resolves undefined when the control service has no receipt for the call. */
  getCall?: (voiceSessionId: string, logicalCallId: string) => Promise<CallUsageRollup | undefined>;
  subscribeUpdated?: (listener: () => void) => () => void;
};

export type UsageCurrentCall = { voiceSessionId: string; logicalCallId: string };

export type UsageScope = "call" | "month";

// The app and its chrome are separate renderer bundles on desktop. Keep the
// call identity in the mounted shell and out of storage and URL parameters.
const CALL_CHANGED = "overseer-usage-call";

export function publishUsageCall(call?: UsageCurrentCall) {
  document.dispatchEvent(new CustomEvent(CALL_CHANGED, { detail: call ?? null }));
}

export function useUsageCall() {
  const [currentCall, setCurrentCall] = useState<UsageCurrentCall>();
  const [initialScope, setInitialScope] = useState<UsageScope>("month");
  useEffect(() => {
    const changed = (event: Event) => {
      const call = (event as CustomEvent<UsageCurrentCall | null>).detail;
      setCurrentCall(call ?? undefined);
    };
    const opening = ({ target }: MouseEvent) => {
      const button = target instanceof Element && target.closest("[data-open-usage]");
      if (button) setInitialScope(button.id === "call-meter" ? "call" : "month");
    };
    document.addEventListener(CALL_CHANGED, changed);
    document.addEventListener("click", opening, true);
    return () => {
      document.removeEventListener(CALL_CHANGED, changed);
      document.removeEventListener("click", opening, true);
    };
  }, []);
  return { currentCall, initialScope };
}

export type UsagePanelProps = {
  active: boolean;
  onBack: () => void;
  api: UsagePanelApi;
  /** The call in progress. With `api.getCall`, it adds a "This call" view. */
  currentCall?: UsageCurrentCall;
  initialScope?: UsageScope;
  initialSnapshot?: MonthlyUsageRollup;
  initialCall?: CallUsageRollup;
  className?: string;
};

/** Long figures step down a size instead of breaking mid-number. */
const isLong = (amount: UsageAmount) => amount.value.length > 10 || undefined;

function Amount({ amount }: { amount: UsageAmount }) {
  return (
    <>
      {amount.value}
      {amount.partial ? <small className="usage-partial"> · partial</small> : null}
    </>
  );
}

function LoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="usage-panel__error" role="alert">
      <TriangleAlert aria-hidden="true" />
      <span>{message}</span>
      <button type="button" className="usage-link" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}

function ChargeDetail({
  row,
  total,
  note,
}: {
  row: UsageRow;
  total: number;
  note: string | undefined;
}) {
  const share = total > 0 ? (row.costUsd / total) * 100 : 0;
  return (
    <section
      // Remount on a new selection so the detail arrives with its short slide.
      key={row.id}
      id="usage-charge-detail"
      className="usage-detail"
      data-surface={row.id}
      aria-labelledby="usage-charge-detail-title"
    >
      <p className="usage-eyebrow">Charge detail</p>
      <h3 id="usage-charge-detail-title">{row.label}</h3>
      <p className="usage-detail__cost" data-long={isLong(row.amount)}>
        <Amount amount={row.amount} />
      </p>
      <p className="usage-muted">{row.source}</p>
      {share > 0 ? (
        <p className="usage-muted">
          {share < 1 ? "Under 1" : Math.round(share)}% of metered charges
        </p>
      ) : null}
      {row.detail.map((group) => (
        <div key={group.title}>
          <h4 className="usage-eyebrow">{group.title}</h4>
          <dl>
            {group.lines.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </div>
      ))}
      {note ? <p className="usage-muted usage-detail__note">{note}</p> : null}
    </section>
  );
}

function ShareStrip({ rows }: { rows: UsageRow[] }) {
  const charged = rows.filter((row) => row.costUsd > 0);
  const total = charged.reduce((sum, row) => sum + row.costUsd, 0);
  if (!total) return <p className="usage-muted">No metered charges to compare.</p>;
  const label = charged
    .map((row) => {
      const share = (row.costUsd / total) * 100;
      return `${row.label} ${share < 1 ? "under 1" : Math.round(share)}%`;
    })
    .join(", ");
  return (
    <div className="usage-strip" role="img" aria-label={`Share of metered charges: ${label}`}>
      {charged.map((row) => (
        <span key={row.id} data-surface={row.id} style={{ flexGrow: row.costUsd / total }} />
      ))}
    </div>
  );
}

function ModelList({ rows }: { rows: UsageStatement["providerModels"] }) {
  return (
    <section className="usage-models" aria-labelledby="usage-models-title">
      <h3 id="usage-models-title">Providers &amp; models</h3>
      {rows.length === 0 ? (
        <p className="usage-empty">No provider or model usage recorded.</p>
      ) : (
        <ul>
          {rows.map((row) => (
            <li
              key={`${row.provider}:${row.model}:${row.billingMode}`}
              data-provider={row.provider}
              data-model={row.model}
            >
              <div className="usage-model__name">
                <strong>{row.model}</strong>
                <span>{row.provider}</span>
                <span className="usage-pill" data-billing={row.billingMode}>
                  {row.billingMode === "subscription" ? "Subscription" : costSource(row.costBasis)}
                </span>
              </div>
              <strong className="usage-model__cost">
                <Amount
                  amount={
                    row.billingMode === "subscription"
                      ? usageAmount(0)
                      : usageAmount(row.costUsd, row.costBasis)
                  }
                />
              </strong>
              <dl>
                {(
                  [
                    ["Calls", row.calls],
                    ["Input", row.inputTokens],
                    ["Cached", row.cachedInputTokens],
                    ["Output", row.outputTokens],
                    ["Total", row.totalTokens],
                  ] as const
                ).map(([label, value]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{formatCount(value)}</dd>
                  </div>
                ))}
              </dl>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Statement({
  statement,
  selected,
  onSelect,
  note,
}: {
  statement: UsageStatement;
  selected: UsageRowId;
  onSelect: (id: UsageRowId) => void;
  note: string | undefined;
}) {
  const row = statement.rows.find((item) => item.id === selected) ?? statement.rows[0]!;
  const rowTotal = statement.rows.reduce((sum, item) => sum + item.costUsd, 0);
  return (
    <>
      <div className="usage-overview">
        <div className="usage-total">
          <p className="usage-eyebrow usage-eyebrow--accent">{statement.eyebrow}</p>
          <p className="usage-total__amount" data-long={isLong(statement.total)}>
            <span>{statement.total.value}</span>
            {statement.total.unavailable ? null : <small>USD</small>}
            {statement.total.partial ? <small className="usage-partial">· partial</small> : null}
          </p>
          <p className="usage-muted">{statement.source}</p>
          {statement.period ? <p className="usage-muted">{statement.period}</p> : null}
        </div>
        {[statement.voice, statement.models].map((subtotal) => (
          <div className="usage-subtotal" key={subtotal.label}>
            <p className="usage-eyebrow">{subtotal.label}</p>
            <p className="usage-subtotal__amount" data-long={isLong(subtotal.amount)}>
              <Amount amount={subtotal.amount} />
            </p>
            <p className="usage-muted">{subtotal.meta}</p>
          </div>
        ))}
      </div>

      {statement.coverage ? (
        <p className="usage-coverage">
          <TriangleAlert aria-hidden="true" />
          {statement.coverage}
        </p>
      ) : null}

      <ShareStrip rows={statement.rows} />

      <div className="usage-bill">
        <section aria-labelledby="usage-rows-title">
          <h3 id="usage-rows-title">{statement.rowsHeading}</h3>
          <ul>
            {statement.rows.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className="usage-row"
                  data-surface={item.id}
                  aria-pressed={item.id === row.id}
                  aria-controls="usage-charge-detail"
                  onClick={() => onSelect(item.id)}
                >
                  <i aria-hidden="true" />
                  <span className="usage-row__name">
                    <strong>{item.label}</strong>
                    <small>{item.meta}</small>
                    {item.note ? <small>{item.note}</small> : null}
                  </span>
                  <span className="usage-row__amount">
                    <Amount amount={item.amount} />
                  </span>
                  <ChevronRight aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
          <p className="usage-subscription">
            <span>Subscription · {formatTokens(statement.subscriptionTokens)}</span>
            <strong>$0.00 cash</strong>
          </p>
        </section>
        <ChargeDetail row={row} total={rowTotal} note={note} />
      </div>

      <ModelList rows={statement.providerModels} />

      {statement.footer ? (
        <footer className="usage-panel__footer">{statement.footer}</footer>
      ) : null}
    </>
  );
}

export function UsagePanel({
  active,
  onBack,
  api,
  currentCall,
  initialScope = "month",
  initialSnapshot,
  initialCall,
  className,
}: UsagePanelProps) {
  const [snapshot, setSnapshot] = useState<MonthlyUsageRollup | undefined>(initialSnapshot);
  const [selectedMonth, setSelectedMonth] = useState<string>(
    initialSnapshot?.month ?? currentMonth(),
  );
  const followCurrent = useRef(true);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const loadSequence = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;

  const [scope, setScope] = useState<UsageScope>(initialScope);
  const initialScopeRef = useRef(initialScope);
  initialScopeRef.current = initialScope;
  const [selected, setSelected] = useState<UsageRowId>("voice");

  const sessionId = currentCall?.voiceSessionId;
  const callId = currentCall?.logicalCallId;
  const callKey = api.getCall && sessionId && callId ? JSON.stringify([sessionId, callId]) : "";
  const viewingCall = scope === "call" && callKey !== "";
  const [call, setCall] = useState<{ key: string; rollup?: CallUsageRollup; error?: string }>(
    () => ({
      key: callKey,
      rollup: initialCall,
    }),
  );
  const [callLoading, setCallLoading] = useState(false);
  const callSequence = useRef(0);

  const refreshUsage = useCallback(
    async (month?: string, options?: { background?: boolean }) => {
      const seq = ++loadSequence.current;
      if (!options?.background) setLoading(true);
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

  const refreshCall = useCallback(async () => {
    if (!callKey || !sessionId || !callId) return;
    const seq = ++callSequence.current;
    setCallLoading(true);
    let next: CallUsageRollup | undefined;
    let error: string | undefined;
    try {
      const received = await api.getCall?.(sessionId, callId);
      next = receiptForCall(received, { voiceSessionId: sessionId, logicalCallId: callId });
      if (!next) error = "Cost for this call isn't available yet.";
    } catch (cause) {
      error = cause instanceof Error ? cause.message : "Could not load this call's cost.";
    }
    if (seq !== callSequence.current) return;
    setCallLoading(false);
    // A failed update keeps the last receipt for this call.
    setCall((previous) => ({
      key: callKey,
      rollup: next ?? (previous.key === callKey ? previous.rollup : undefined),
      error,
    }));
  }, [api, callKey, sessionId, callId]);

  useEffect(() => {
    if (!active) {
      loadSequence.current += 1;
      setLoading(false);
      setLoadError(undefined);
      return;
    }
    followCurrent.current = true;
    setScope(initialScopeRef.current);
    const month = currentMonth();
    setSelectedMonth(month);
    void refreshUsage(month);
  }, [active, refreshUsage]);

  useEffect(() => {
    if (!active || !viewingCall) return;
    void refreshCall();
    return () => {
      callSequence.current += 1;
      setCallLoading(false);
    };
  }, [active, viewingCall, refreshCall]);

  useEffect(() => {
    if (!active) return;
    // The control socket may be disconnected after hangup. Reconcile late usage
    // while Settings is visible, including for a leg in the previous UTC month.
    const refresh = () => {
      if (document.hidden) return;
      const month = followCurrent.current ? currentMonth() : selectedMonth;
      void refreshUsage(month, { background: true });
      if (viewingCall) void refreshCall();
    };
    const timer = setInterval(refresh, 15000);
    document.addEventListener("visibilitychange", refresh);
    let debounce: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = api.subscribeUpdated?.(() => {
      if (debounce) return;
      debounce = setTimeout(() => {
        debounce = undefined;
        refresh();
      }, 300);
    });
    return () => {
      clearInterval(timer);
      clearTimeout(debounce);
      document.removeEventListener("visibilitychange", refresh);
      unsubscribe?.();
    };
  }, [active, api, refreshUsage, refreshCall, selectedMonth, viewingCall]);

  const months = monthOptions(snapshot?.availableMonths ?? [], selectedMonth);
  const position = months.indexOf(selectedMonth);
  const chooseMonth = (month: string) => {
    followCurrent.current = month === currentMonth();
    setSelectedMonth(month);
    setLoadError(undefined);
    void refreshUsage(month);
  };

  // Another month's or call's figures never stand in while the chosen one loads.
  const monthRollup = snapshot?.month === selectedMonth ? snapshot : undefined;
  const callRollup = call.key === callKey ? call.rollup : undefined;
  const callError = call.key === callKey ? call.error : undefined;
  const statement = viewingCall
    ? callRollup && callStatement(callRollup)
    : monthRollup && monthStatement(monthRollup);
  const error = viewingCall ? callError : loadError;
  const busy = viewingCall ? callLoading : loading;
  const retry = () => {
    if (viewingCall) void refreshCall();
    else {
      setLoadError(undefined);
      void refreshUsage(selectedMonth || undefined);
    }
  };
  const note = viewingCall
    ? "This is an estimate so far, and the final receipt can change after hangup. Recorded call usage also counts toward its month, so don't add the two totals."
    : callKey
      ? "Recorded usage from the current call counts toward the month it happened in."
      : undefined;

  return (
    <aside
      className={className ? `${className} usage-panel` : "usage-panel"}
      aria-labelledby="usage-panel-title"
      hidden={!active}
    >
      <div className="usage-panel__frame">
        <div className="usage-panel__heading" id="usage-panel-heading">
          <Button variant="ghost" size="icon" aria-label="Back to settings" onClick={onBack}>
            <ChevronLeft aria-hidden="true" />
          </Button>
          <h2 id="usage-panel-title">Usage &amp; cost</h2>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Refresh usage"
            disabled={busy}
            onClick={retry}
          >
            <RefreshCw aria-hidden="true" />
          </Button>
          <button className="panel-close" data-close-panel type="button" aria-label="Close">
            ×
          </button>
        </div>

        <div className="usage-toolbar">
          {callKey ? (
            <div
              className="usage-scope"
              role="group"
              aria-label="Usage period"
              data-scope={viewingCall ? "call" : "month"}
            >
              <span className="usage-scope__mark" aria-hidden="true" />
              <button type="button" aria-pressed={viewingCall} onClick={() => setScope("call")}>
                This call
              </button>
              <button type="button" aria-pressed={!viewingCall} onClick={() => setScope("month")}>
                {monthLabel(selectedMonth, {
                  year: selectedMonth.slice(0, 4) !== currentMonth().slice(0, 4),
                })}
              </button>
            </div>
          ) : null}
          {viewingCall ? null : (
            <div className="usage-months">
              <button
                type="button"
                className="usage-months__step"
                aria-label="Previous month"
                disabled={position < 0 || position >= months.length - 1}
                onClick={() => chooseMonth(months[position + 1]!)}
              >
                <ChevronLeft aria-hidden="true" />
              </button>
              <span className="ui-select-mount">
                <SelectField
                  kind="list"
                  label="Usage month"
                  value={selectedMonth}
                  disabled={loading && !snapshot}
                  onSelect={chooseMonth}
                  options={months.map((month) => ({
                    value: month,
                    label: monthLabel(month, { year: true }),
                    disabled: false,
                  }))}
                />
              </span>
              <button
                type="button"
                className="usage-months__step"
                aria-label="Next month"
                disabled={position <= 0}
                onClick={() => chooseMonth(months[position - 1]!)}
              >
                <ChevronRight aria-hidden="true" />
              </button>
            </div>
          )}
        </div>

        <div
          className="usage-panel__body"
          // A new period or scope reveals again. Background updates leave it still.
          key={viewingCall ? callKey : selectedMonth}
          aria-busy={busy}
        >
          {error ? <LoadError message={error} onRetry={retry} /> : null}
          {statement ? (
            <Statement
              statement={statement}
              selected={selected}
              onSelect={setSelected}
              note={note}
            />
          ) : (
            <p className="usage-empty" role="status">
              {busy
                ? viewingCall
                  ? "Loading this call's cost…"
                  : "Loading usage and cost…"
                : viewingCall
                  ? "No cost recorded for this call yet. Refresh to check again."
                  : "No usage data yet. Refresh to load your monthly usage and cost."}
            </p>
          )}
        </div>
      </div>
    </aside>
  );
}
