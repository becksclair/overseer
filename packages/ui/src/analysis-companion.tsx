import { TurnActions, type CompanionControls } from "./analysis-actions.tsx";
import type {
  AnalysisActionClientMessage,
  AnalysisCompanionControlMessage,
  AnalysisCompanionView,
  AnalysisContextAtTurnRecord,
  AnalysisDecisionRecord,
  AnalysisOmission,
  AnalysisPinView,
  AnalysisSelectResultControlMessage,
  AnalysisSelfQueryTiming,
  AnalysisSimulationView,
  AnalysisToolExecutionRecord,
  AnalysisTurnRecord,
  AnalysisTurnSummary,
} from "@overseer/protocol";
import { ChevronDown, LoaderCircle, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef } from "react";
import { createRoot } from "react-dom/client";

export type AnalysisCompanionSurface = "desktop" | "mobile";

export type AnalysisCompanionProps = {
  controls?: CompanionControls;
  snapshot: AnalysisCompanionControlMessage | null;
  expanded: boolean;
  activeView: AnalysisCompanionView;
  surface?: AnalysisCompanionSurface;
  pendingTurnId?: string | null;
  selectionError?: string | null;
  onSelectTurn: (turnId: string | null, view?: AnalysisCompanionView) => void;
  onSelectView: (view: AnalysisCompanionView) => void;
  onCollapse: () => void;
};

export type AnalysisCompanionActions = {
  onAction?: (request: AnalysisActionClientMessage) => Promise<void>;
  surface?: AnalysisCompanionSurface;
  createRequestId?: () => string;
  onSelect: (input: {
    requestId: string;
    analysisEpoch: number;
    turnId: string | null;
    view?: AnalysisCompanionView;
  }) => void | Promise<void>;
  onExpandedChange?: (expanded: boolean) => void;
  createRoot?: (container: Element | DocumentFragment) => {
    render(children: React.ReactNode): void;
    unmount(): void;
  };
};

export type AnalysisCompanionController = {
  applyMessage(message: AnalysisCompanionControlMessage): void;
  handleSelectResult(result: AnalysisSelectResultControlMessage): void;
  setExpanded(expanded: boolean): void;
  toggleExpanded(): void;
  isExpanded(): boolean;
  getSnapshot(): AnalysisCompanionControlMessage | null;
  clear(options?: { resetConnection?: boolean }): void;
  dispose(): void;
};

function formatPercent(ratio: number | null | undefined): string {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return "Unknown";
  return `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
}

function clampPercent(ratio: number | null | undefined): number {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return 0;
  return Math.round(Math.max(0, Math.min(1, ratio)) * 1000) / 10;
}

function formatDurationMs(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  return `${(ms / 1_000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

function formatFrameAge(ageMs: number | null | undefined): string {
  if (typeof ageMs !== "number" || !Number.isFinite(ageMs)) return "No frame";
  if (ageMs < 1_000) return `${Math.round(ageMs)}ms`;
  return `${(ageMs / 1_000).toFixed(1)}s`;
}

function collectOmissions(snapshot: AnalysisCompanionControlMessage): AnalysisOmission[] {
  const combined: AnalysisOmission[] = [
    ...(snapshot.omissions ?? []),
    ...(snapshot.inspectedTurn?.omissions ?? []),
    ...(snapshot.inspectedContext?.omissions ?? []),
  ];
  const seen = new Set<string>();
  const deduped: AnalysisOmission[] = [];
  for (const item of combined) {
    const key = `${item.field}::${item.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped;
}

function SelfTimingCard({ timing }: { timing: AnalysisSelfQueryTiming | null | undefined }) {
  if (!timing) {
    return (
      <section className="ac-card ac-card--wide" aria-label="Analysis self-timing">
        <div className="ac-card__header">
          <h3 className="ac-card__title">Analysis Self-Timing</h3>
          <span className="ac-pill ac-pill--muted">Idle</span>
        </div>
        <p className="ac-empty-inline">No Analysis Mode query timed yet in this epoch.</p>
      </section>
    );
  }

  const total = Math.max(1, timing.totalMs);
  return (
    <section className="ac-card ac-card--wide" aria-label="Analysis self-timing">
      <div className="ac-card__header">
        <h3 className="ac-card__title">Analysis Self-Timing</h3>
        <span className="ac-mono ac-pill ac-pill--accent">
          Q{timing.querySeq} · {formatDurationMs(timing.totalMs)}
        </span>
      </div>
      {timing.stages.length > 0 && (
        <>
          <div className="ac-stage-bar" role="presentation" aria-hidden="true">
            {timing.stages.map((stage, index) => (
              <span
                key={`${stage.stage}-${index}`}
                className="ac-stage-bar__seg"
                data-stage-index={index % 4}
                style={{ width: `${Math.max(4, Math.round((stage.durationMs / total) * 100))}%` }}
              />
            ))}
          </div>
          <dl className="ac-stage-list">
            {timing.stages.map((stage, index) => (
              <div className="ac-stage-list__row" key={`${stage.stage}-${index}`}>
                <dt>
                  <span className="ac-stage-dot" data-stage-index={index % 4} aria-hidden="true" />
                  {stage.stage}
                </dt>
                <dd className="ac-mono">{formatDurationMs(stage.durationMs)}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </section>
  );
}

function LiveView({
  snapshot,
  onSelectTurn,
  controls,
}: {
  controls?: CompanionControls;
  snapshot: AnalysisCompanionControlMessage;
  onSelectTurn: (turnId: string | null, view?: AnalysisCompanionView) => void;
}) {
  const { live, pins } = snapshot;
  const usagePct = clampPercent(live.liveContextUsageRatio);
  const usageTone =
    live.liveContextUsageRatio === null
      ? "unknown"
      : live.liveContextUsageRatio >= 0.85
        ? "danger"
        : live.liveContextUsageRatio >= 0.7
          ? "warn"
          : "ok";
  const frameStale = live.latestFrameAgeMs !== null && live.latestFrameAgeMs > 3_000;

  return (
    <div className="ac-live-grid" data-view="live">
      <section className="ac-card" aria-label="Register and standby">
        <div className="ac-card__header">
          <h3 className="ac-card__title">Voice State</h3>
          <span className={`ac-pill ${live.standby ? "ac-pill--warn" : "ac-pill--ok"}`}>
            {live.standby ? "Standby" : "Live"}
          </span>
        </div>
        <p className="ac-metric-value">{live.register ?? "Unset"}</p>
        <p className="ac-metric-sub">Current register</p>
      </section>

      <section className="ac-card" aria-label="Context usage">
        <div className="ac-card__header">
          <h3 className="ac-card__title">Context Usage</h3>
          <span className="ac-mono ac-card__value-tag">
            {formatPercent(live.liveContextUsageRatio)}
          </span>
        </div>
        <div
          className="ac-meter"
          role="progressbar"
          aria-label="Live context usage"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(usagePct)}
          data-tone={usageTone}
        >
          <span className="ac-meter__fill" style={{ width: `${usagePct}%` }} />
        </div>
        <p className="ac-metric-sub">
          {live.liveContextUsageRatio === null
            ? "Usage ratio unavailable"
            : "Active context window"}
        </p>
      </section>

      <section className="ac-card" aria-label="Desktop access">
        <div className="ac-card__header">
          <h3 className="ac-card__title">Desktop Access</h3>
          <span
            className={`ac-pill ${
              live.desktopAccessMode === "on"
                ? "ac-pill--accent"
                : live.desktopAccessMode === "read"
                  ? "ac-pill--warn"
                  : "ac-pill--muted"
            }`}
          >
            {live.desktopAccessMode}
          </span>
        </div>
        <p className="ac-metric-value ac-mono">
          {live.boundToolCount} <span className="ac-metric-unit">tools</span>
        </p>
        <p className="ac-metric-sub">
          {live.activeTaskCount} active {live.activeTaskCount === 1 ? "task" : "tasks"}
        </p>
      </section>

      <section className="ac-card" aria-label="Video pipeline">
        <div className="ac-card__header">
          <h3 className="ac-card__title">Visual Input</h3>
          <span className={`ac-pill ${frameStale ? "ac-pill--warn" : "ac-pill--muted"}`}>
            {live.videoSource}
          </span>
        </div>
        <p className="ac-metric-value ac-mono">{formatFrameAge(live.latestFrameAgeMs)}</p>
        <p className="ac-metric-sub">
          {live.cameraActive
            ? frameStale
              ? "Camera active · stale"
              : "Camera active"
            : "Camera off"}
        </p>
      </section>

      <section className="ac-card" aria-label="Call duration and cost">
        <div className="ac-card__header">
          <h3 className="ac-card__title">Call Metering</h3>
          <span className="ac-pill ac-pill--muted">Session</span>
        </div>
        <p className="ac-metric-value">{live.callCostFormatted ?? "—"}</p>
        <p className="ac-metric-sub">{live.callDurationFormatted ?? "Duration unavailable"}</p>
      </section>

      <SelfTimingCard timing={live.latestQueryTiming} />

      {pins && pins.length > 0 && (
        <section className="ac-card ac-card--wide" aria-label="Pinned findings summary">
          <div className="ac-card__header">
            <h3 className="ac-card__title">Pinned Findings</h3>
            <span className="ac-pill ac-pill--accent">{pins.length}</span>
          </div>
          <ul className="ac-pin-list">
            {pins.map((pin) => (
              <PinItem
                controls={controls}
                key={pin.findingId}
                pin={pin}
                onJump={(turnId) => onSelectTurn(turnId, "inspector")}
              />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function TimelineList({
  turns,
  selectedTurnId,
  selectionSource,
  onSelectTurn,
}: {
  turns: readonly AnalysisTurnSummary[];
  selectedTurnId: string | null;
  selectionSource?: AnalysisCompanionControlMessage["selectionSource"];
  onSelectTurn: (turnId: string | null, view?: AnalysisCompanionView) => void;
}) {
  if (turns.length === 0) {
    return (
      <div className="ac-empty" data-view="timeline">
        <p className="ac-empty__title">No recorded turns yet</p>
        <p className="ac-empty__body">
          Turns appear here as conversation events are captured in this session.
        </p>
      </div>
    );
  }

  return (
    <div className="ac-timeline" role="listbox" aria-label="Session turns" data-view="timeline">
      {turns.map((turn) => {
        const selected = turn.turnId === selectedTurnId;
        const assistantHighlighted = selected && selectionSource === "assistant";
        return (
          <button
            key={turn.turnId}
            type="button"
            role="option"
            aria-selected={selected}
            className="ac-turn-row"
            data-selected={selected ? "true" : "false"}
            data-assistant-highlighted={assistantHighlighted ? "true" : "false"}
            onClick={() => onSelectTurn(turn.turnId, "inspector")}
          >
            <div className="ac-turn-row__top">
              <span className="ac-mono ac-turn-row__seq">#{turn.turnSeq}</span>
              <span className="ac-turn-row__time">{turn.localTime}</span>
              {turn.route && <span className="ac-pill ac-pill--route">{turn.route}</span>}
              {turn.interrupted || turn.status === "interrupted" ? (
                <span className="ac-pill ac-pill--warn">Interrupted</span>
              ) : (
                <span className={`ac-pill ac-pill--status-${turn.status}`}>{turn.status}</span>
              )}
              {turn.hasDeniedTool && (
                <span className="ac-pill ac-pill--danger" title="Contains denied or failed tool">
                  Gate denied
                </span>
              )}
            </div>
            <p className="ac-turn-row__excerpt" dir="auto">
              {turn.heardExcerpt || "(Empty transcript)"}
            </p>
            <div className="ac-turn-row__meta">
              <span className="ac-mono">
                {turn.decisionConfidence !== null && turn.decisionConfidence !== undefined
                  ? `${formatPercent(turn.decisionConfidence)} conf`
                  : "No score"}
              </span>
              {turn.durationMs !== null && turn.durationMs !== undefined && (
                <span className="ac-mono">{formatDurationMs(turn.durationMs)}</span>
              )}
              {typeof turn.toolCount === "number" && turn.toolCount > 0 && (
                <span>
                  {turn.toolCount} {turn.toolCount === 1 ? "tool" : "tools"}
                </span>
              )}
              {assistantHighlighted && (
                <span className="ac-turn-row__assistant-tag">Highlighted by voice</span>
              )}
            </div>
          </button>
        );
      })}
    </div>
  );
}

function DecisionCard({ decision }: { decision: AnalysisDecisionRecord }) {
  const thresholdPct =
    typeof decision.threshold === "number" && Number.isFinite(decision.threshold)
      ? clampPercent(decision.threshold)
      : null;
  const rows =
    decision.alternatives.length > 0
      ? decision.alternatives
      : [
          {
            choice: decision.chosen,
            probability: decision.confidence ?? null,
            selected: true,
          },
        ];

  return (
    <article className="ac-decision">
      <div className="ac-decision__header">
        <div>
          <h4 className="ac-decision__title">{decision.label ?? decision.kind}</h4>
          <span className="ac-mono ac-decision__chosen">Chosen: {decision.chosen}</span>
        </div>
        <div className="ac-badge-row">
          {thresholdPct !== null && (
            <span className="ac-mono ac-pill ac-pill--muted">
              Threshold {Math.round(thresholdPct)}%
            </span>
          )}
          <span className={`ac-pill ac-pill--prov-${decision.provenance}`}>
            {decision.provenance}
          </span>
        </div>
      </div>

      <div className="ac-prob-list">
        {rows.map((alt, index) => {
          const isChosen = alt.selected === true || alt.choice === decision.chosen;
          const pct = clampPercent(alt.probability);
          return (
            <div
              className="ac-prob-row"
              key={`${alt.choice}-${index}`}
              data-chosen={isChosen ? "true" : "false"}
            >
              <div className="ac-prob-row__labels">
                <span className="ac-mono">{alt.choice}</span>
                <span className="ac-mono">{formatPercent(alt.probability)}</span>
              </div>
              <div className="ac-prob-track" aria-hidden="true">
                <span className="ac-prob-fill" style={{ width: `${pct}%` }} />
                {thresholdPct !== null && (
                  <span
                    className="ac-prob-threshold"
                    style={{ left: `${thresholdPct}%` }}
                    title={`Threshold ${Math.round(thresholdPct)}%`}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>

      {decision.summary && <p className="ac-decision__summary">{decision.summary}</p>}
    </article>
  );
}

function ToolExecutionRow({ execution }: { execution: AnalysisToolExecutionRecord }) {
  return (
    <li className="ac-tool-row" data-gate={execution.gateStatus}>
      <div className="ac-tool-row__top">
        <span className="ac-mono ac-tool-row__name">{execution.toolName}</span>
        <div className="ac-badge-row">
          <span className={`ac-pill ac-pill--gate-${execution.gateStatus}`}>
            {execution.gateStatus}
          </span>
          {execution.durationMs !== null && execution.durationMs !== undefined && (
            <span className="ac-mono ac-tool-row__dur">
              {formatDurationMs(execution.durationMs)}
            </span>
          )}
        </div>
      </div>
      {(execution.code || execution.reason) && (
        <p className="ac-tool-row__reason">
          {execution.code && <span className="ac-mono ac-tool-row__code">{execution.code}</span>}
          {execution.reason}
        </p>
      )}
      {execution.summary && <p className="ac-tool-row__summary">{execution.summary}</p>}
    </li>
  );
}

function ContextProvenanceCard({ context }: { context: AnalysisContextAtTurnRecord | null }) {
  if (!context) {
    return (
      <section className="ac-section" aria-label="Context provenance">
        <div className="ac-section__header">
          <h3 className="ac-section__title">Context at Turn</h3>
          <span className="ac-pill ac-pill--prov-unknown">unknown</span>
        </div>
        <p className="ac-empty-inline">Context provenance was not recorded for this turn.</p>
      </section>
    );
  }

  return (
    <section className="ac-section" aria-label="Context provenance">
      <div className="ac-section__header">
        <h3 className="ac-section__title">Context at Turn</h3>
        <div className="ac-badge-row">
          <span className={`ac-pill ac-pill--grounding-${context.grounding}`}>
            {context.grounding}
          </span>
          <span className={`ac-pill ac-pill--prov-${context.provenance}`}>
            {context.provenance}
          </span>
        </div>
      </div>
      {context.groundingNote && <p className="ac-note">{context.groundingNote}</p>}

      <div className="ac-context-grid">
        <div className="ac-subcard">
          <div className="ac-subcard__head">
            <span>Memory</span>
            {context.memory ? (
              <span className="ac-mono">
                {context.memory.injectedCount}/{context.memory.hitCount} injected
              </span>
            ) : (
              <span className="ac-pill ac-pill--prov-unknown">unavailable</span>
            )}
          </div>
          {context.memory?.refs.length ? (
            <ul className="ac-ref-list">
              {context.memory.refs.map((ref) => (
                <li
                  key={ref.refId}
                  className="ac-ref-chip"
                  data-injected={ref.injected ? "true" : "false"}
                >
                  <span className="ac-ref-chip__label">{ref.label ?? ref.refId}</span>
                  <span className="ac-mono ac-ref-chip__meta">
                    {ref.source ? `${ref.source} · ` : ""}
                    {ref.score !== null && ref.score !== undefined
                      ? formatPercent(ref.score)
                      : "ref"}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="ac-empty-inline">
              {context.memory?.note ?? "No memory refs injected for this turn."}
            </p>
          )}
        </div>

        <div className="ac-subcard">
          <div className="ac-subcard__head">
            <span>Visual Freshness</span>
            {context.visual ? (
              <span className={`ac-pill ${context.visual.stale ? "ac-pill--warn" : "ac-pill--ok"}`}>
                {context.visual.stale ? "Stale" : context.visual.active ? "Fresh" : "Off"}
              </span>
            ) : (
              <span className="ac-pill ac-pill--prov-unknown">unavailable</span>
            )}
          </div>
          {context.visual ? (
            <p className="ac-metric-sub">
              Source: <strong className="ac-mono">{context.visual.source}</strong> ·{" "}
              {context.visual.freshnessLabel ?? formatFrameAge(context.visual.frameAgeMs)}
            </p>
          ) : (
            <p className="ac-empty-inline">No visual context recorded.</p>
          )}

          <div className="ac-subcard__divider" />
          <div className="ac-subcard__head">
            <span>Compaction before turn</span>
            <span className="ac-mono">
              {context.compactionBeforeTurn === true
                ? "Yes"
                : context.compactionBeforeTurn === false
                  ? "No"
                  : "Unknown"}
            </span>
          </div>
          {context.compactionNote && <p className="ac-metric-sub">{context.compactionNote}</p>}
        </div>
      </div>

      {context.instructionCategories.length > 0 && (
        <div className="ac-tag-group" aria-label="Instruction categories">
          <span className="ac-tag-group__label">Instructions</span>
          <div className="ac-tag-cloud">
            {context.instructionCategories.map((cat) => (
              <span key={cat} className="ac-mono ac-tag">
                {cat}
              </span>
            ))}
          </div>
        </div>
      )}

      {context.taskTimings.length > 0 && (
        <div className="ac-task-timings">
          <span className="ac-tag-group__label">Task Timing</span>
          <ul className="ac-task-list">
            {context.taskTimings.map((task, idx) => (
              <li key={task.taskId ?? `task-${idx}`} className="ac-task-row">
                <span>{task.label ?? task.taskId ?? "Background task"}</span>
                <div className="ac-badge-row">
                  <span className="ac-pill ac-pill--muted">{task.state}</span>
                  {task.durationMs !== null && task.durationMs !== undefined && (
                    <span className="ac-mono">{formatDurationMs(task.durationMs)}</span>
                  )}
                  {task.arrivedAfterTurn && (
                    <span className="ac-pill ac-pill--warn">Arrived after turn</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function SimulationCard({ simulation }: { simulation: AnalysisSimulationView }) {
  const pct = clampPercent(simulation.simulatedConfidence);
  const thresholdPct =
    typeof simulation.threshold === "number" ? clampPercent(simulation.threshold) : null;
  return (
    <li className="ac-sim-card">
      <div className="ac-sim-card__top">
        <span className="ac-sim-card__label">{simulation.label}</span>
        <span className="ac-pill ac-pill--prov-simulated">{simulation.provenance}</span>
      </div>
      <div className="ac-sim-diff ac-mono">
        <span>{simulation.originalChoice}</span>
        <span aria-hidden="true">→</span>
        <strong>{simulation.simulatedChoice}</strong>
        {simulation.simulatedConfidence !== undefined && (
          <span className="ac-sim-diff__conf">{formatPercent(simulation.simulatedConfidence)}</span>
        )}
      </div>
      {simulation.simulatedConfidence !== undefined && (
        <div className="ac-prob-track ac-prob-track--sim" aria-hidden="true">
          <span className="ac-prob-fill" style={{ width: `${pct}%` }} />
          {thresholdPct !== null && (
            <span className="ac-prob-threshold" style={{ left: `${thresholdPct}%` }} />
          )}
        </div>
      )}
      <p className="ac-sim-card__summary">{simulation.summary}</p>
    </li>
  );
}

function PinItem({
  pin,
  onJump,
  controls,
}: {
  pin: AnalysisPinView;
  controls?: CompanionControls;
  onJump?: (turnId: string) => void;
}) {
  return (
    <li className="ac-pin-item">
      <div className="ac-pin-item__top">
        <span className="ac-pin-item__label">{pin.label}</span>
        <div className="ac-badge-row">
          <span
            className={`ac-pill ${pin.certainty === "confirmed" ? "ac-pill--ok" : "ac-pill--warn"}`}
          >
            {pin.certainty}
          </span>
          {pin.turnId && onJump && (
            <button type="button" className="ac-pin-jump" onClick={() => onJump(pin.turnId!)}>
              Inspect {pin.turnId}
            </button>
          )}
        </div>
      </div>
      <p className="ac-pin-item__summary">{pin.summary}</p>
      {controls && (
        <button
          type="button"
          className="ac-pin-jump"
          disabled={controls.pending}
          onClick={() => controls.run({ kind: "discard", findingId: pin.findingId })}
        >
          Discard finding
        </button>
      )}
    </li>
  );
}

function InspectorView({
  snapshot,
  turn,
  context,
  omissions,
  pendingTurnId,
  onSelectTurn,
  controls,
}: {
  controls?: CompanionControls;
  snapshot: AnalysisCompanionControlMessage;
  turn: AnalysisTurnRecord | null;
  context: AnalysisContextAtTurnRecord | null;
  omissions: readonly AnalysisOmission[];
  pendingTurnId?: string | null;
  onSelectTurn: (turnId: string | null, view?: AnalysisCompanionView) => void;
}) {
  const simulations = snapshot.simulations ?? [];
  const pins = snapshot.pins ?? [];

  if (pendingTurnId && turn?.turnId !== pendingTurnId) {
    return (
      <div className="ac-inspector" data-view="inspector" data-pending="true">
        <div className="ac-empty ac-empty--loading" role="status" aria-live="polite">
          <LoaderCircle className="ac-spinner" size={18} aria-hidden="true" />
          <p className="ac-empty__title">Loading turn details…</p>
          <p className="ac-empty__body">Syncing inspected evidence with the daemon.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="ac-inspector" data-view="inspector">
      {turn ? (
        <>
          <section className="ac-section ac-section--transcript" aria-label="Heard transcript">
            <div className="ac-section__header">
              <div className="ac-badge-row">
                <span className="ac-mono ac-turn-row__seq">#{turn.turnSeq}</span>
                <span className="ac-turn-row__time">{turn.localTime}</span>
                {turn.route && <span className="ac-pill ac-pill--route">{turn.route}</span>}
              </div>
              <div className="ac-badge-row">
                {turn.interrupted || turn.status === "interrupted" ? (
                  <span className="ac-pill ac-pill--warn">Interrupted</span>
                ) : (
                  <span className={`ac-pill ac-pill--status-${turn.status}`}>{turn.status}</span>
                )}
                {turn.durationMs !== null && turn.durationMs !== undefined && (
                  <span className="ac-mono ac-card__value-tag">
                    {formatDurationMs(turn.durationMs)}
                  </span>
                )}
              </div>
            </div>
            <blockquote className="ac-transcript" dir="auto">
              {turn.heardTranscript || "(No transcript recorded)"}
            </blockquote>
            {turn.interruptionReason && (
              <p className="ac-interrupt-note">Interrupted: {turn.interruptionReason}</p>
            )}
            {turn.responseExcerpt && (
              <p className="ac-response-excerpt" dir="auto">
                <span className="ac-response-excerpt__label">Response: </span>
                {turn.responseExcerpt}
              </p>
            )}
          </section>

          {controls && (snapshot.pins || snapshot.simulations) && (
            <TurnActions
              key={JSON.stringify([
                snapshot.sessionId,
                snapshot.connectionEpoch,
                snapshot.analysisEpoch,
                turn.turnId,
              ])}
              turn={turn}
              controls={controls}
              pins={!!snapshot.pins}
              simulations={!!snapshot.simulations}
            />
          )}
          <section className="ac-section" aria-label="Decision interpretation">
            <div className="ac-section__header">
              <h3 className="ac-section__title">Decisions</h3>
              <span className="ac-mono ac-card__value-tag">{turn.decisions.length}</span>
            </div>
            {turn.decisions.length > 0 ? (
              <div className="ac-decision-stack">
                {turn.decisions.map((decision, idx) => (
                  <DecisionCard
                    key={decision.decisionId ?? `${decision.kind}-${idx}`}
                    decision={decision}
                  />
                ))}
              </div>
            ) : (
              <p className="ac-empty-inline">
                No decision scores were recorded for this turn (unknown).
              </p>
            )}
          </section>

          <section className="ac-section" aria-label="Tool executions">
            <div className="ac-section__header">
              <h3 className="ac-section__title">Tool Executions</h3>
              <span className="ac-mono ac-card__value-tag">{turn.toolExecutions.length}</span>
            </div>
            {turn.toolExecutions.length > 0 ? (
              <ul className="ac-tool-list">
                {turn.toolExecutions.map((exec, idx) => (
                  <ToolExecutionRow
                    key={exec.executionId ?? `${exec.toolName}-${idx}`}
                    execution={exec}
                  />
                ))}
              </ul>
            ) : (
              <p className="ac-empty-inline">No tools executed during this turn.</p>
            )}
          </section>
        </>
      ) : (
        <div className="ac-empty">
          <p className="ac-empty__title">Select a turn to inspect</p>
          <p className="ac-empty__body">
            Choose a turn from the Timeline or ask Kate to highlight a decision.
          </p>
        </div>
      )}

      <ContextProvenanceCard context={context} />

      {omissions.length > 0 && (
        <section className="ac-section ac-section--omissions" aria-label="Unknowns and omissions">
          <div className="ac-section__header">
            <h3 className="ac-section__title">Unknowns &amp; Omissions</h3>
            <span className="ac-pill ac-pill--warn">{omissions.length}</span>
          </div>
          <ul className="ac-omission-list">
            {omissions.map((item) => (
              <li key={`${item.field}-${item.reason}`} className="ac-omission-row">
                <div className="ac-omission-row__head">
                  <span className="ac-mono ac-omission-row__field">{item.field}</span>
                  <span className="ac-pill ac-pill--muted">{item.reason}</span>
                </div>
                <p className="ac-omission-row__detail">
                  {typeof item.omittedCount === "number" && typeof item.totalCount === "number"
                    ? `${item.omittedCount} of ${item.totalCount} omitted`
                    : item.reason === "unavailable"
                      ? "Not recorded by runtime"
                      : `Omitted (${item.reason})`}
                  {item.retrieveWith ? ` · Retrieve via ${item.retrieveWith}` : ""}
                </p>
              </li>
            ))}
          </ul>
        </section>
      )}

      {simulations.length > 0 && (
        <section
          className="ac-section ac-section--slot"
          data-slot="simulations"
          aria-label="Counterfactual simulations"
        >
          <div className="ac-section__header">
            <h3 className="ac-section__title">Counterfactual Simulations</h3>
            <span className="ac-pill ac-pill--prov-simulated">{simulations.length}</span>
          </div>
          <ul className="ac-sim-list">
            {simulations.map((sim) => (
              <SimulationCard key={sim.simId} simulation={sim} />
            ))}
          </ul>
        </section>
      )}

      {pins.length > 0 && (
        <section
          className="ac-section ac-section--slot"
          data-slot="pins"
          aria-label="Pinned findings"
        >
          <div className="ac-section__header">
            <h3 className="ac-section__title">Pinned Findings</h3>
            <span className="ac-pill ac-pill--accent">{pins.length}</span>
          </div>
          <ul className="ac-pin-list">
            {pins.map((pin) => (
              <PinItem
                controls={controls}
                key={pin.findingId}
                pin={pin}
                onJump={(turnId) => onSelectTurn(turnId, "inspector")}
              />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

export function AnalysisCompanion({
  snapshot,
  expanded,
  activeView,
  surface = "desktop",
  pendingTurnId = null,
  selectionError = null,
  controls,
  onSelectTurn,
  onSelectView,
  onCollapse,
}: AnalysisCompanionProps) {
  const headingId = useId();
  const sheetRef = useRef<HTMLElement | null>(null);

  const omissions = useMemo(() => (snapshot ? collectOmissions(snapshot) : []), [snapshot]);

  useEffect(() => {
    if (!expanded || !snapshot?.active) return;
    const handleKeydown = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLElement && event.target.matches("input,textarea,select"))
        return;
      if (event.key === "Escape") {
        event.preventDefault();
        onCollapse();
        return;
      }
      if (
        (event.key === "ArrowUp" || event.key === "ArrowDown") &&
        snapshot.timeline.length > 0 &&
        sheetRef.current?.contains(document.activeElement)
      ) {
        const tag = (document.activeElement?.tagName ?? "").toUpperCase();
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        event.preventDefault();
        const currentIndex = snapshot.timeline.findIndex(
          (item) => item.turnId === snapshot.selectedTurnId,
        );
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const nextIndex =
          currentIndex === -1
            ? delta > 0
              ? 0
              : snapshot.timeline.length - 1
            : Math.max(0, Math.min(snapshot.timeline.length - 1, currentIndex + delta));
        const nextTurn = snapshot.timeline[nextIndex];
        if (nextTurn && nextTurn.turnId !== snapshot.selectedTurnId) {
          onSelectTurn(nextTurn.turnId, activeView === "live" ? "inspector" : activeView);
        }
      }
    };
    window.addEventListener("keydown", handleKeydown);
    return () => window.removeEventListener("keydown", handleKeydown);
  }, [activeView, expanded, onCollapse, onSelectTurn, snapshot]);

  if (!snapshot || !snapshot.active || !expanded) return null;

  const tabs: ReadonlyArray<{ id: AnalysisCompanionView; label: string; count?: number }> = [
    { id: "live", label: "Live" },
    { id: "timeline", label: "Timeline", count: snapshot.timeline.length },
    { id: "inspector", label: "Inspector" },
  ];

  return (
    <aside
      ref={sheetRef}
      className="ac-shell"
      role="region"
      aria-labelledby={headingId}
      data-surface={surface}
      data-active-view={activeView}
      data-selection-source={snapshot.selectionSource ?? "auto"}
    >
      <header className="ac-header">
        <div className="ac-header__title-group">
          <span className="ac-header__dot" aria-hidden="true" />
          <h2 id={headingId} className="ac-header__title">
            Analysis Console
          </h2>
          <span className="ac-mono ac-header__meta">
            E{snapshot.analysisEpoch} · r{snapshot.revision}
          </span>
          {snapshot.selectionSource === "assistant" && (
            <span className="ac-pill ac-pill--accent">Voice synced</span>
          )}
        </div>

        <button
          type="button"
          className="ac-icon-btn"
          aria-label="Collapse diagnostic console"
          title="Collapse (Esc)"
          onClick={onCollapse}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </header>

      <div className="ac-tabs" role="tablist" aria-label="Diagnostic views">
        {tabs.map((tab) => {
          const selected = activeView === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              className="ac-tab"
              data-selected={selected ? "true" : "false"}
              onClick={() => onSelectView(tab.id)}
            >
              <span>{tab.label}</span>
              {typeof tab.count === "number" && (
                <span className="ac-mono ac-tab__count">{tab.count}</span>
              )}
            </button>
          );
        })}
      </div>

      {selectionError && (
        <div className="ac-selection-error" role="status" aria-live="polite">
          {selectionError}
        </div>
      )}

      <div className="ac-body" data-split={activeView !== "live" ? "true" : "false"}>
        {activeView === "live" ? (
          <div className="ac-pane ac-pane--live" role="tabpanel" aria-label="Live telemetry">
            <LiveView controls={controls} snapshot={snapshot} onSelectTurn={onSelectTurn} />
          </div>
        ) : (
          <>
            <div
              className="ac-pane ac-pane--timeline"
              data-mobile-visible={activeView === "timeline" ? "true" : "false"}
              role="tabpanel"
              aria-label="Session timeline"
            >
              <TimelineList
                turns={snapshot.timeline}
                selectedTurnId={pendingTurnId ?? snapshot.selectedTurnId}
                selectionSource={pendingTurnId ? "user" : snapshot.selectionSource}
                onSelectTurn={onSelectTurn}
              />
            </div>
            <div
              className="ac-pane ac-pane--inspector"
              data-mobile-visible={activeView === "inspector" ? "true" : "false"}
              role="tabpanel"
              aria-label="Turn inspector"
            >
              <InspectorView
                snapshot={snapshot}
                turn={
                  pendingTurnId && snapshot.inspectedTurn?.turnId !== pendingTurnId
                    ? null
                    : snapshot.inspectedTurn
                }
                context={
                  pendingTurnId && snapshot.inspectedContext?.turnId !== pendingTurnId
                    ? null
                    : snapshot.inspectedContext
                }
                omissions={omissions}
                pendingTurnId={pendingTurnId}
                controls={controls}
                onSelectTurn={onSelectTurn}
              />
            </div>
          </>
        )}
      </div>

      <footer className="ac-footer">
        <span className="ac-footer__hint">RAM only · forget to clear handoff</span>
        <button type="button" className="ac-footer__collapse" onClick={onCollapse}>
          <ChevronDown size={14} aria-hidden="true" />
          <span>Hide</span>
        </button>
      </footer>
    </aside>
  );
}

/**
 * Imperatively mounts the Analysis Mode visual diagnostic companion for vanilla Desktop and
 * Android/iPadOS renderers.
 *
 * Teardown invariant: calling `clear()` or receiving `active: false` immediately wipes all
 * in-memory state, collapses the console, hides the host, and renders `null` so zero diagnostic
 * text remains in DOM.
 */
export function mountAnalysisCompanion(
  host: HTMLElement,
  actions: AnalysisCompanionActions,
): AnalysisCompanionController {
  const root = (actions.createRoot ?? createRoot)(host);
  const createRequestId = actions.createRequestId ?? (() => crypto.randomUUID());
  let snapshot: AnalysisCompanionControlMessage | null = null;
  let expanded = false;
  let activeView: AnalysisCompanionView = "live";
  let lastNotifiedExpanded = false;
  let watermark: { analysisEpoch: number; revision: number } | null = null;
  let lastAssistantHighlightKey: string | null = null;
  let pendingSelection: {
    requestId: string;
    turnId: string | null;
    view: AnalysisCompanionView;
    previousView: AnalysisCompanionView;
    confirmedRevision: number | null;
  } | null = null;
  let selectionError: string | null = null;
  let pendingAction: { id: string; timer: ReturnType<typeof setTimeout> } | undefined;
  const clearAction = () => {
    if (pendingAction) clearTimeout(pendingAction.timer);
    pendingAction = undefined;
  };
  const finishAction = (id: string, error?: string) => {
    if (pendingAction?.id !== id) return;
    clearAction();
    selectionError = error ?? null;
    render();
  };
  const runAction = (
    source: AnalysisCompanionControlMessage,
    action: AnalysisActionClientMessage["action"],
  ) => {
    if (
      !actions.onAction ||
      !source.connectionEpoch ||
      source !== snapshot ||
      pendingSelection ||
      pendingAction ||
      !expanded
    )
      return;
    const id = createRequestId();
    pendingAction = {
      id,
      timer: setTimeout(
        () =>
          finishAction(id, "No confirmation received. Check the current findings before retrying."),
        30000,
      ),
    };
    selectionError = null;
    render();
    void actions
      .onAction({
        type: "analysis-mode.action",
        requestId: id,
        sessionId: source.sessionId,
        connectionEpoch: source.connectionEpoch,
        analysisEpoch: source.analysisEpoch,
        turnId: source.selectedTurnId,
        revision: source.revision,
        action,
      })
      .catch(() => finishAction(id, "Could not send analysis action."));
  };

  const isStaleFrame = (message: AnalysisCompanionControlMessage): boolean => {
    if (!watermark) return false;
    if (message.analysisEpoch < watermark.analysisEpoch) return true;
    if (
      message.analysisEpoch === watermark.analysisEpoch &&
      message.revision <= watermark.revision
    ) {
      return true;
    }
    return false;
  };

  const notifyExpanded = () => {
    const visible = expanded && snapshot?.active === true;
    if (visible !== lastNotifiedExpanded) {
      lastNotifiedExpanded = visible;
      actions.onExpandedChange?.(visible);
    }
  };

  const rollbackSelection = (requestId: string, reason: string) => {
    if (!pendingSelection || pendingSelection.requestId !== requestId) return;
    activeView = snapshot?.selectedView ?? pendingSelection.previousView;
    pendingSelection = null;
    selectionError = reason;
    render();
  };

  const dispatchSelect = (
    turnId: string | null,
    view: AnalysisCompanionView,
    previousView: AnalysisCompanionView,
  ) => {
    if (!snapshot || snapshot.analysisEpoch <= 0) return;
    const requestId = createRequestId();
    const epoch = snapshot.analysisEpoch;
    pendingSelection = {
      requestId,
      turnId,
      view,
      previousView: pendingSelection?.previousView ?? previousView,
      confirmedRevision: null,
    };
    selectionError = null;
    render();
    const handleFailure = (error: unknown) => {
      rollbackSelection(
        requestId,
        error instanceof Error && error.message
          ? error.message
          : "Selection could not be synchronized.",
      );
    };
    try {
      void Promise.resolve(
        actions.onSelect({
          requestId,
          analysisEpoch: epoch,
          turnId,
          view,
        }),
      ).catch(handleFailure);
    } catch (error: unknown) {
      handleFailure(error);
    }
  };

  const render = () => {
    const source = snapshot;
    const visible = expanded && snapshot?.active === true;
    host.hidden = !visible;
    notifyExpanded();
    root.render(
      visible && snapshot ? (
        <AnalysisCompanion
          snapshot={snapshot}
          expanded={visible}
          activeView={activeView}
          surface={actions.surface ?? "desktop"}
          pendingTurnId={pendingSelection?.turnId ?? null}
          selectionError={selectionError}
          controls={
            source?.connectionEpoch && actions.onAction
              ? {
                  pending: !!pendingAction || !!pendingSelection,
                  run: (action) => runAction(source, action),
                }
              : undefined
          }
          onSelectTurn={(turnId, view) => {
            const previousView = activeView;
            const nextView = view ?? activeView;
            activeView = nextView;
            dispatchSelect(turnId, nextView, previousView);
          }}
          onSelectView={(view) => {
            const previousView = activeView;
            activeView = view;
            if (snapshot) {
              dispatchSelect(
                pendingSelection?.turnId ?? snapshot.selectedTurnId,
                view,
                previousView,
              );
            } else {
              render();
            }
          }}
          onCollapse={() => {
            expanded = false;
            render();
          }}
        />
      ) : null,
    );
  };

  const clear = (options?: { resetConnection?: boolean }) => {
    clearAction();
    snapshot = null;
    expanded = false;
    activeView = "live";
    pendingSelection = null;
    selectionError = null;
    lastAssistantHighlightKey = null;
    if (options?.resetConnection) {
      watermark = null;
    }
    render();
  };

  render();

  return {
    applyMessage(message) {
      if (isStaleFrame(message)) return;
      watermark = {
        analysisEpoch: message.analysisEpoch,
        revision: message.revision,
      };
      if (!message.active) {
        clear();
        return;
      }

      const prevEpoch = snapshot?.analysisEpoch ?? -1;
      if (prevEpoch !== message.analysisEpoch) clearAction();
      snapshot = message;

      if (pendingSelection) {
        const epochChanged = prevEpoch !== -1 && message.analysisEpoch !== prevEpoch;
        const confirmedRevisionSatisfied =
          pendingSelection.confirmedRevision !== null &&
          message.revision >= pendingSelection.confirmedRevision;
        const matchesPendingUserSelection =
          pendingSelection.confirmedRevision === null &&
          message.selectionSource === "user" &&
          message.selectedTurnId === pendingSelection.turnId &&
          (message.selectedView ?? pendingSelection.view) === pendingSelection.view;
        const supersededByAssistant = message.selectionSource === "assistant";
        if (
          epochChanged ||
          confirmedRevisionSatisfied ||
          matchesPendingUserSelection ||
          supersededByAssistant
        ) {
          pendingSelection = null;
          selectionError = null;
          if (message.selectedView) {
            activeView = message.selectedView;
          }
        }
      } else {
        selectionError = null;
        if (message.selectedView) {
          activeView = message.selectedView;
        }
      }

      if (message.selectionSource === "assistant") {
        const highlightKey = `${message.analysisEpoch}:${message.selectedTurnId ?? ""}:${message.selectedView ?? ""}`;
        if (highlightKey !== lastAssistantHighlightKey || message.analysisEpoch !== prevEpoch) {
          lastAssistantHighlightKey = highlightKey;
          expanded = true;
        }
      } else {
        lastAssistantHighlightKey = null;
      }
      render();
    },
    handleSelectResult(result) {
      if (result.type === "analysis-mode.action.result") {
        finishAction(
          result.requestId,
          result.ok ? undefined : (result.reason ?? "Analysis action rejected."),
        );
        return;
      }
      if (!pendingSelection || pendingSelection.requestId !== result.requestId) return;
      if (!result.ok) {
        rollbackSelection(result.requestId, result.reason || "Selection was rejected.");
        return;
      }
      const targetRev = result.revision ?? null;
      if (targetRev !== null && snapshot && snapshot.revision >= targetRev) {
        pendingSelection = null;
        selectionError = null;
        if (snapshot.selectedView) activeView = snapshot.selectedView;
        render();
        return;
      }
      pendingSelection = {
        ...pendingSelection,
        confirmedRevision: targetRev ?? (snapshot ? snapshot.revision + 1 : 1),
      };
    },
    setExpanded(next) {
      expanded = next && snapshot?.active === true;
      render();
    },
    toggleExpanded() {
      if (!snapshot?.active) return;
      expanded = !expanded;
      render();
    },
    isExpanded() {
      return expanded && snapshot?.active === true;
    },
    getSnapshot() {
      return snapshot;
    },
    clear,
    dispose() {
      clearAction();
      snapshot = null;
      expanded = false;
      pendingSelection = null;
      selectionError = null;
      watermark = null;
      lastAssistantHighlightKey = null;
      root.unmount();
      host.hidden = true;
    },
  };
}
