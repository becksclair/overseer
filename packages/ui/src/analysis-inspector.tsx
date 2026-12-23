import type {
  AnalysisContextAtTurnRecord,
  AnalysisDecisionRecord,
  AnalysisOmission,
  AnalysisPinView,
  AnalysisSimulationView,
  AnalysisTurnRecord,
} from "@overseer/protocol";
import { ChevronDown } from "lucide-react";
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type { CompanionControls } from "./analysis-actions.tsx";
import {
  clampPercent,
  decisionChoices,
  formatDurationMs,
  formatPercent,
  gateOutcome,
  plainName,
  toolIcon,
  turnLabel,
  visualSummary,
  type EvidenceRecord,
} from "./analysis-evidence.tsx";

function DecisionCard({ decision }: { decision: AnalysisDecisionRecord }) {
  const threshold =
    typeof decision.threshold === "number" && Number.isFinite(decision.threshold)
      ? clampPercent(decision.threshold)
      : null;
  return (
    <article className="ac-decision">
      <div className="ac-split">
        <h4>{decision.label ?? plainName(decision.kind)}</h4>
        <span className="ac-tag" data-provenance={decision.provenance}>
          {decision.provenance}
        </span>
      </div>
      <p className="ac-quiet">
        Chosen: <span className="ac-mono">{decision.chosen}</span>
        {threshold !== null && ` · Threshold ${Math.round(threshold)}%`}
      </p>
      <ul className="ac-scores">
        {decisionChoices(decision).map((choice, index) => (
          <li key={`${choice.choice}-${index}`} data-chosen={choice.chosen}>
            <div className="ac-split ac-mono">
              <span>{choice.choice}</span>
              <span>{formatPercent(choice.probability)}</span>
            </div>
            <ScoreBar score={choice.probability} threshold={decision.threshold} />
          </li>
        ))}
      </ul>
      {decision.summary && <p>{decision.summary}</p>}
    </article>
  );
}

function ScoreBar({
  score,
  threshold,
  simulated = false,
}: {
  score: number | null | undefined;
  threshold: number | null | undefined;
  simulated?: boolean;
}) {
  return (
    <div className="ac-score" data-simulated={simulated || undefined} aria-hidden="true">
      <span className="ac-score__fill" style={{ width: `${clampPercent(score)}%` }} />
      {typeof threshold === "number" && (
        <span className="ac-score__threshold" style={{ left: `${clampPercent(threshold)}%` }} />
      )}
    </div>
  );
}

function Section({
  title,
  count,
  slot,
  label,
  tone,
  open,
  children,
}: {
  title: string;
  count?: number;
  slot?: string;
  label?: string;
  tone?: "warn" | "sim";
  open?: boolean;
  children: ReactNode;
}) {
  return (
    <details
      className="ac-section"
      data-slot={slot}
      data-tone={tone}
      aria-label={label ?? title}
      open={open}
    >
      <summary>
        <span>{title}</span>
        {typeof count === "number" && <span className="ac-mono ac-section__count">{count}</span>}
        <ChevronDown size={17} aria-hidden="true" />
      </summary>
      <div className="ac-section__body">{children}</div>
    </details>
  );
}

function ContextProvenance({ context }: { context: AnalysisContextAtTurnRecord | null }) {
  if (!context) return <p>Context provenance was not recorded for this turn.</p>;
  const { memory, visual } = context;
  return (
    <>
      <dl className="ac-facts">
        <div>
          <dt>Grounding</dt>
          <dd>{context.grounding}</dd>
        </div>
        <div>
          <dt>Evidence</dt>
          <dd>{context.provenance}</dd>
        </div>
        <div>
          <dt>Memory</dt>
          <dd>{memory ? `${memory.injectedCount}/${memory.hitCount} injected` : "Not recorded"}</dd>
        </div>
        <div>
          <dt>Visual source</dt>
          <dd>{visual ? `${visual.source} · ${visualSummary(visual).label}` : "Not recorded"}</dd>
        </div>
        <div>
          <dt>Compaction before turn</dt>
          <dd>
            {context.compactionBeforeTurn === true
              ? "Yes"
              : context.compactionBeforeTurn === false
                ? "No"
                : "Unknown"}
          </dd>
        </div>
      </dl>
      {context.groundingNote && <p>{context.groundingNote}</p>}
      {context.compactionNote && <p>{context.compactionNote}</p>}
      {context.instructionCategories.length > 0 && (
        <div className="ac-list">
          <span className="ac-eyebrow">Instructions</span>
          <ul className="ac-cloud" aria-label="Instruction categories">
            {context.instructionCategories.map((category) => (
              <li key={category} className="ac-tag">
                {category}
              </li>
            ))}
          </ul>
        </div>
      )}
      {context.taskTimings.length > 0 && (
        <div className="ac-list">
          <span className="ac-eyebrow">Task timing</span>
          <ul>
            {context.taskTimings.map((task, index) => (
              <li key={task.taskId ?? `task-${index}`}>
                <div className="ac-split">
                  <span>{task.label ?? task.taskId ?? "Background task"}</span>
                  <span className="ac-mono ac-quiet">
                    {task.state}
                    {typeof task.durationMs === "number" &&
                      ` · ${formatDurationMs(task.durationMs)}`}
                  </span>
                </div>
                {task.arrivedAfterTurn && <p className="ac-caution">Arrived after this turn</p>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function SimulationCard({ simulation }: { simulation: AnalysisSimulationView }) {
  return (
    <li className="ac-simulation">
      <div className="ac-split">
        <strong>{simulation.label}</strong>
        <span className="ac-tag" data-provenance="simulated">
          {simulation.provenance}
        </span>
      </div>
      <p className="ac-mono">
        {simulation.originalChoice} <span aria-label="becomes">→</span>{" "}
        <strong>{simulation.simulatedChoice}</strong>
        {simulation.simulatedConfidence !== undefined &&
          ` · ${formatPercent(simulation.simulatedConfidence)}`}
      </p>
      {simulation.simulatedConfidence !== undefined && (
        <ScoreBar
          score={simulation.simulatedConfidence}
          threshold={simulation.threshold}
          simulated
        />
      )}
      <p>{simulation.summary}</p>
    </li>
  );
}

export function PinItem({
  pin,
  turnName,
  onJump,
  controls,
}: {
  pin: AnalysisPinView;
  turnName?: string;
  controls?: CompanionControls;
  onJump?: (turnId: string) => void;
}) {
  const { turnId } = pin;
  return (
    <li className="ac-pin">
      <div className="ac-split">
        <strong>{pin.label}</strong>
        <span className="ac-tag" data-certainty={pin.certainty}>
          {pin.certainty}
        </span>
      </div>
      <p>{pin.summary}</p>
      <div className="ac-row">
        {turnId && onJump && (
          <button type="button" className="ac-button" onClick={() => onJump(turnId)}>
            Inspect {turnName ?? "turn"}
          </button>
        )}
        {controls && (
          <button
            type="button"
            className="ac-button"
            disabled={controls.pending}
            aria-label={`Discard finding: ${pin.label}`}
            onClick={() => controls.run({ kind: "discard", findingId: pin.findingId })}
          >
            Discard finding
          </button>
        )}
      </div>
    </li>
  );
}

function Omissions({ omissions }: { omissions: readonly AnalysisOmission[] }) {
  return (
    <ul>
      {omissions.map((item) => (
        <li key={`${item.field}-${item.reason}`}>
          <div className="ac-split">
            <span className="ac-mono">{item.field}</span>
            <span className="ac-tag">{item.reason}</span>
          </div>
          <p className="ac-quiet">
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
  );
}

export function EvidenceDetail({
  record,
  headed = true,
}: {
  record: EvidenceRecord;
  headed?: boolean;
}) {
  const Icon = record.icon;
  return (
    <section className="ac-record" data-tone={record.tone} aria-label="Selected evidence">
      {headed && (
        <>
          <p className="ac-stamp ac-eyebrow">
            <Icon size={21} strokeWidth={1.75} aria-hidden="true" />
            {record.stamp}
          </p>
          <h3 className="ac-record__title">{record.title}</h3>
        </>
      )}
      <div className="ac-record__copy">
        {record.body.map((text) => (
          <p key={text}>{text}</p>
        ))}
        {record.code && <p className="ac-mono ac-record__code">{record.code}</p>}
      </div>
      <dl className="ac-facts">
        {record.facts.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function EventList({
  turn,
  selectedKey,
  onPick,
}: {
  turn: AnalysisTurnRecord;
  selectedKey: string | null;
  onPick: (key: string) => void;
}) {
  if (!turn.toolExecutions.length) return null;
  return (
    <section className="ac-events" aria-label="Tool executions">
      <p className="ac-eyebrow">
        Events · {turnLabel(turn.turnSeq)} · {turn.toolExecutions.length}
      </p>
      <ul>
        {turn.toolExecutions.map((execution, index) => {
          const gate = gateOutcome(execution.gateStatus);
          const Icon = toolIcon(execution.toolName);
          const key = `t${index}`;
          return (
            <li key={execution.executionId ?? `${execution.toolName}-${index}`}>
              <button
                type="button"
                data-tone={gate.tone}
                aria-pressed={selectedKey === key}
                title={execution.toolName}
                onClick={() => onPick(key)}
              >
                <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                <span>{plainName(execution.toolName)}</span>
                <span className="ac-mono">{gate.label}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Everything recorded about the turn beyond the selected piece of evidence. */
export function TurnRecords({
  turn,
  context,
  omissions,
  simulations,
  pins,
  controls,
  turnName,
  onJump,
}: {
  turn: AnalysisTurnRecord | null;
  context: AnalysisContextAtTurnRecord | null;
  omissions: readonly AnalysisOmission[];
  simulations: readonly AnalysisSimulationView[];
  pins: readonly AnalysisPinView[];
  controls?: CompanionControls;
  turnName: (turnId: string | undefined) => string | undefined;
  onJump: (turnId: string) => void;
}) {
  return (
    <>
      {simulations.length > 0 && (
        <Section
          title="Simulations"
          label="Counterfactual simulations"
          slot="simulations"
          tone="sim"
          count={simulations.length}
          open
        >
          <ul>
            {simulations.map((simulation) => (
              <SimulationCard key={simulation.simId} simulation={simulation} />
            ))}
          </ul>
        </Section>
      )}
      {turn && (
        <Section title="Decisions" label="Decision interpretation" count={turn.decisions.length}>
          {turn.decisions.length ? (
            turn.decisions.map((decision, index) => (
              <DecisionCard
                key={decision.decisionId ?? `${decision.kind}-${index}`}
                decision={decision}
              />
            ))
          ) : (
            <p>No decision scores were recorded for this turn (unknown).</p>
          )}
        </Section>
      )}
      <Section title="Context at turn" label="Context provenance">
        <ContextProvenance context={context} />
      </Section>
      {omissions.length > 0 && (
        <Section
          title="Unknowns &amp; omissions"
          label="Unknowns and omissions"
          tone="warn"
          count={omissions.length}
        >
          <Omissions omissions={omissions} />
        </Section>
      )}
      {pins.length > 0 && (
        <Section title="Pinned findings" slot="pins" count={pins.length}>
          <ul>
            {pins.map((pin) => (
              <PinItem
                key={pin.findingId}
                pin={pin}
                turnName={turnName(pin.turnId)}
                controls={controls}
                onJump={onJump}
              />
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

const MIDDLE = 270;
const FULL = 466;

/** Summary, intermediate and full heights that fit the space the phone actually has. */
export function sheetHeights(available: number, summary: number): number[] {
  const full = Math.max(summary, Math.min(available, FULL));
  return full > MIDDLE + 60
    ? [summary, MIDDLE, full]
    : full > summary + 24
      ? [summary, full]
      : [summary];
}

/** Where a released drag settles: the nearest height, or one step along for a short flick. */
export function settleSheet(heights: readonly number[], from: number, released: number): number {
  let nearest = 0;
  heights.forEach((height, index) => {
    if (Math.abs(released - height) < Math.abs(released - heights[nearest]!)) nearest = index;
  });
  const travel = released - heights[from]!;
  if (nearest === from && Math.abs(travel) > 30) nearest += Math.sign(travel);
  return Math.max(0, Math.min(heights.length - 1, nearest));
}

type InspectorSheet = {
  level: number;
  top: number;
  height: number;
  setLevel: (level: number) => void;
  sheetRef: RefObject<HTMLElement | null>;
  gripProps: {
    ref: RefObject<HTMLButtonElement | null>;
    onClick: () => void;
    onKeyDown: (event: KeyboardEvent) => void;
    onPointerDown: (event: PointerEvent<HTMLElement>) => void;
    onPointerMove: (event: PointerEvent<HTMLElement>) => void;
    onPointerUp: (event: PointerEvent<HTMLElement>) => void;
    onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
    onLostPointerCapture: (event: PointerEvent<HTMLElement>) => void;
  };
};

/** Drag, tap and keyboard control for the phone inspector. Tablets leave it at rest. */
export function useInspectorSheet(enabled: boolean): InspectorSheet {
  const sheetRef = useRef<HTMLElement>(null);
  const grip = useRef<HTMLButtonElement>(null);
  const [level, setLevelState] = useState(0);
  const [heights, setHeights] = useState<number[]>([76, MIDDLE, FULL]);
  const drag = useRef<{
    id: number;
    y: number;
    start: number;
    from: number;
    moved: boolean;
  } | null>(null);
  const suppressTap = useRef(false);

  const top = heights.length - 1;
  const current = Math.min(level, top);
  const setLevel = useCallback((next: number) => setLevelState(Math.max(0, Math.min(2, next))), []);

  useLayoutEffect(() => {
    const body = sheetRef.current?.parentElement;
    const handle = grip.current;
    if (!enabled || !body || !handle) return;
    const measure = () => {
      const next = sheetHeights(body.clientHeight, handle.offsetHeight + 1);
      setHeights((previous) => (previous.join() === next.join() ? previous : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    observer.observe(handle);
    return () => observer.disconnect();
  }, [enabled]);

  // Set through the CSSOM so the height can follow a finger without a render per move.
  useLayoutEffect(() => {
    const body = sheetRef.current?.parentElement;
    if (!body) return;
    if (!enabled) {
      body.style.removeProperty("--ac-sheet");
      return;
    }
    if (!drag.current) body.style.setProperty("--ac-sheet", `${heights[current]}px`);
  }, [enabled, heights, current]);

  const release = (event: PointerEvent<HTMLElement>, cancelled: boolean) => {
    const active = drag.current;
    const sheet = sheetRef.current;
    if (!active || active.id !== event.pointerId || !sheet) return;
    drag.current = null;
    delete sheet.dataset.dragging;
    if (!active.moved) return;
    suppressTap.current = true;
    const next = cancelled
      ? active.from
      : settleSheet(heights, active.from, active.start + active.y - event.clientY);
    sheet.parentElement?.style.setProperty("--ac-sheet", `${heights[next]}px`);
    setLevel(next);
  };

  return {
    level: enabled ? current : 0,
    top,
    height: enabled ? heights[current]! : 0,
    setLevel,
    sheetRef,
    gripProps: {
      ref: grip,
      onClick() {
        if (suppressTap.current) {
          suppressTap.current = false;
          return;
        }
        setLevel(current ? 0 : 1);
      },
      onKeyDown(event) {
        suppressTap.current = false;
        const next = { ArrowUp: current + 1, ArrowDown: current - 1, Home: 0, End: top }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        setLevel(Math.min(top, next));
      },
      onPointerDown(event) {
        const sheet = sheetRef.current;
        if (!sheet || drag.current || event.button !== 0) return;
        suppressTap.current = false;
        drag.current = {
          id: event.pointerId,
          y: event.clientY,
          start: sheet.getBoundingClientRect().height,
          from: current,
          moved: false,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
      },
      onPointerMove(event) {
        const active = drag.current;
        const sheet = sheetRef.current;
        if (!active || active.id !== event.pointerId || !sheet) return;
        const travel = active.y - event.clientY;
        if (!active.moved && Math.abs(travel) < 4) return;
        active.moved = true;
        sheet.dataset.dragging = "true";
        const height = Math.max(heights[0]!, Math.min(heights[top]!, active.start + travel));
        sheet.parentElement?.style.setProperty("--ac-sheet", `${height}px`);
      },
      onPointerUp: (event) => release(event, false),
      onPointerCancel: (event) => release(event, true),
      onLostPointerCapture: (event) => release(event, true),
    },
  };
}
