import type {
  AnalysisContextAtTurnRecord,
  AnalysisDecisionRecord,
  AnalysisProvenance,
  AnalysisToolExecutionRecord,
  AnalysisToolGateStatus,
  AnalysisTurnRecord,
  AnalysisTurnStatus,
} from "@overseer/protocol";
import {
  Camera,
  Check,
  CircleCheck,
  CircleDashed,
  CirclePause,
  CircleQuestionMark,
  Database,
  Ellipsis,
  GitFork,
  Layers,
  MessageSquare,
  MousePointerClick,
  OctagonX,
  ScanSearch,
  TriangleAlert,
  Workflow,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** `ok` happened, `warn` needs care, `stop` was refused or failed, `skip` never ran or is unknown. */
type EvidenceTone = "ok" | "warn" | "stop" | "skip";

export const UNKNOWN = "Unknown";

export function formatPercent(ratio: number | null | undefined): string {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return UNKNOWN;
  return `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
}

export function clampPercent(ratio: number | null | undefined): number {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return 0;
  return Math.round(Math.max(0, Math.min(1, ratio)) * 1000) / 10;
}

/** Number and unit apart, so a metric can set the unit smaller. */
export function splitDuration(ms: number | null | undefined): [value: string, unit: string] | null {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  if (ms < 1_000) return [String(Math.round(ms)), "ms"];
  return [(ms / 1_000).toFixed(ms < 10_000 ? 2 : 1), "s"];
}

export function formatDurationMs(ms: number | null | undefined): string {
  return splitDuration(ms)?.join(" ") ?? UNKNOWN;
}

export function splitFrameAge(ms: number | null | undefined): [value: string, unit: string] | null {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  return ms < 1_000 ? [String(Math.round(ms)), "ms"] : [(ms / 1_000).toFixed(1), "s"];
}

export function formatFrameAge(ms: number | null | undefined): string {
  return splitFrameAge(ms)?.join("") ?? "No frame";
}

export const turnLabel = (seq: number) => `T${String(seq).padStart(2, "0")}`;

const SHORT_NAMES: Record<string, string> = {
  delegate_operator: "Operator",
  direct_reply: "Reply",
  ask_clarification: "Clarify",
  memory_lookup: "Memory",
  desktop_observe: "Inspect",
  desktop_click: "Click",
  hindsight_recall: "Recall",
  inspect_live_video: "Video check",
  inspect_work_graph: "Work graph",
};

/** Readable form of a recorded identifier. The inspector always shows the original. */
export function plainName(id: string): string {
  const known = SHORT_NAMES[id];
  if (known) return known;
  const words = id.replace(/[_\s]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : id;
}

const TOOL_ICONS: Record<string, LucideIcon> = {
  desktop_observe: ScanSearch,
  desktop_click: MousePointerClick,
  hindsight_recall: Database,
  inspect_live_video: Camera,
  inspect_work_graph: Workflow,
};
export const toolIcon = (name: string): LucideIcon => TOOL_ICONS[name] ?? Wrench;

type Outcome = { tone: EvidenceTone; label: string; icon: LucideIcon; phrase: string };

const GATES: Record<AnalysisToolGateStatus, Outcome & { ran: boolean }> = {
  allowed: {
    tone: "ok",
    label: "Allowed",
    icon: CircleCheck,
    phrase: "was allowed",
    ran: true,
  },
  denied: { tone: "stop", label: "Denied", icon: OctagonX, phrase: "was denied", ran: true },
  failed: { tone: "stop", label: "Failed", icon: OctagonX, phrase: "failed", ran: true },
  approval: {
    tone: "warn",
    label: "Approval",
    icon: TriangleAlert,
    phrase: "needed approval",
    ran: false,
  },
  withheld: {
    tone: "skip",
    label: "Withheld",
    icon: CircleDashed,
    phrase: "was withheld",
    ran: false,
  },
  cancelled: {
    tone: "skip",
    label: "Cancelled",
    icon: CircleDashed,
    phrase: "was cancelled",
    ran: false,
  },
  unknown: {
    tone: "skip",
    label: UNKNOWN,
    icon: CircleQuestionMark,
    phrase: "has no recorded outcome",
    ran: false,
  },
};
export const gateOutcome = (status: AnalysisToolGateStatus) => GATES[status];

const TURN_OUTCOMES: Record<AnalysisTurnStatus, Outcome> = {
  completed: { tone: "ok", label: "Completed", icon: CircleCheck, phrase: "completed" },
  interrupted: {
    tone: "warn",
    label: "Interrupted",
    icon: CirclePause,
    phrase: "was interrupted",
  },
  superseded: { tone: "skip", label: "Superseded", icon: CircleDashed, phrase: "was superseded" },
  swapped: { tone: "skip", label: "Swapped", icon: CircleDashed, phrase: "ended in a voice swap" },
  failed: { tone: "stop", label: "Failed", icon: OctagonX, phrase: "failed" },
  in_progress: { tone: "ok", label: "In progress", icon: CircleDashed, phrase: "is in progress" },
  cancelled: { tone: "skip", label: "Cancelled", icon: CircleDashed, phrase: "was cancelled" },
  unknown: {
    tone: "skip",
    label: UNKNOWN,
    icon: CircleQuestionMark,
    phrase: "has no recorded outcome",
  },
};
export const turnOutcome = (turn: { status: AnalysisTurnStatus; interrupted?: boolean }) =>
  TURN_OUTCOMES[turn.interrupted ? "interrupted" : turn.status];

type Choice = { choice: string; probability: number | null; chosen: boolean; rationale?: string };

export function decisionChoices(decision: AnalysisDecisionRecord): Choice[] {
  const choices = decision.alternatives.map((alternative) => ({
    choice: alternative.choice,
    probability: alternative.probability ?? null,
    chosen: alternative.selected === true || alternative.choice === decision.chosen,
    ...(alternative.rationale ? { rationale: alternative.rationale } : {}),
  }));
  if (choices.some((choice) => choice.chosen)) return choices;
  return [
    { choice: decision.chosen, probability: decision.confidence ?? null, chosen: true },
    ...choices,
  ];
}

const scored = (decision: AnalysisDecisionRecord) => typeof decision.confidence === "number";

/** The scored decision that opens the trace, chosen the same way the daemon scores a turn. */
function primaryDecisionIndex(decisions: readonly AnalysisDecisionRecord[]): number {
  const intent = decisions.findIndex((d) => d.kind === "intent" && scored(d));
  if (intent >= 0) return intent;
  const first = decisions.findIndex(scored);
  return first >= 0 ? first : decisions.length ? 0 : -1;
}

const decisionTitle = (decision: AnalysisDecisionRecord) =>
  decision.label ?? plainName(decision.kind);
const provenanceLabel = (provenance: AnalysisProvenance | undefined) =>
  plainName(provenance ?? "unknown");

type GraphNode = {
  key: string;
  /** What selecting this node inspects. An outcome inspects its tool. */
  inspects: string;
  label: string;
  value?: string;
  icon?: LucideIcon;
  tone: EvidenceTone;
  accessibleLabel: string;
  slim?: boolean;
};
type GraphEdge = { from: string; to: string; tone: EvidenceTone; dashed: boolean; lit: boolean };

export type EvidenceTrace = {
  heading: string;
  route: GraphNode[];
  calls: GraphNode[];
  outcomes: GraphNode[];
  edges: GraphEdge[];
};

/** Lay out only what was recorded. A gap in the record stays a gap in the trace. */
export function buildTrace(turn: AnalysisTurnRecord, selectedKey: string): EvidenceTrace {
  const primaryIndex = primaryDecisionIndex(turn.decisions);
  const primary = turn.decisions[primaryIndex];
  const choices = primary ? decisionChoices(primary) : [];
  const route: GraphNode[] = choices.map((choice, index) => {
    const label = plainName(choice.choice);
    const value = choice.probability === null ? "No score" : formatPercent(choice.probability);
    return {
      key: `d${primaryIndex}:${index}`,
      inspects: `d${primaryIndex}:${index}`,
      label,
      value,
      tone: choice.chosen ? "ok" : "skip",
      accessibleLabel: `${label}, ${value}, ${choice.chosen ? "chosen" : "not chosen"}`,
    };
  });
  if (!primary && turn.route) {
    route.push({
      key: "route",
      inspects: "turn",
      label: plainName(turn.route),
      value: "No score",
      tone: "ok",
      accessibleLabel: `${plainName(turn.route)}, no score recorded`,
    });
  }
  const source = primary
    ? `d${primaryIndex}:${choices.findIndex((choice) => choice.chosen)}`
    : route[0]?.key;

  turn.decisions.forEach((decision, index) => {
    if (index === primaryIndex) return;
    const value = typeof decision.confidence === "number" ? formatPercent(decision.confidence) : "";
    route.push({
      key: `d${index}`,
      inspects: `d${index}:${decisionChoices(decision).findIndex((choice) => choice.chosen)}`,
      label: `${decisionTitle(decision)}: ${plainName(decision.chosen)}`,
      ...(value ? { value } : {}),
      tone: "ok",
      accessibleLabel: `${decisionTitle(decision)}, ${plainName(decision.chosen)} chosen${value ? `, ${value}` : ""}`,
      slim: true,
    });
  });

  const heading = primary
    ? `${plainName(primary.kind)} · ${primary.provenance === "observed" ? "score" : primary.provenance === "estimated" ? "est." : primary.provenance}`
    : "Route";

  if (turn.toolExecutions.length === 0) {
    const outcome = turnOutcome(turn);
    return {
      heading,
      route,
      calls: [],
      outcomes: [
        {
          key: "turn",
          inspects: "turn",
          label: outcome.label,
          icon: outcome.icon,
          tone: outcome.tone,
          accessibleLabel: `Turn outcome: ${outcome.label}`,
        },
      ],
      edges: source
        ? [
            {
              from: source,
              to: "turn",
              tone: outcome.tone,
              dashed: outcome.tone === "skip",
              lit: true,
            },
          ]
        : [],
    };
  }

  const calls: GraphNode[] = [];
  const outcomes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  turn.toolExecutions.forEach((execution, index) => {
    const key = `t${index}`;
    const gate = gateOutcome(execution.gateStatus);
    const label = plainName(execution.toolName);
    const measured = splitDuration(execution.durationMs);
    calls.push({
      key,
      inspects: key,
      label,
      ...(measured ? { value: measured.join(" ") } : {}),
      icon: toolIcon(execution.toolName),
      tone: gate.tone,
      accessibleLabel: `${label}, ${measured ? measured.join(" ") : "no duration recorded"}`,
    });
    outcomes.push({
      key: `o${index}`,
      inspects: key,
      label: gate.label,
      icon: gate.icon,
      tone: gate.tone,
      accessibleLabel: `${label} outcome: ${gate.label}`,
    });
    if (source)
      edges.push({
        from: source,
        to: key,
        tone: gate.tone,
        dashed: !gate.ran,
        lit: selectedKey === key && gate.ran,
      });
    edges.push({
      from: key,
      to: `o${index}`,
      tone: gate.tone,
      dashed: !gate.ran,
      lit: gate.tone !== "skip",
    });
  });
  return { heading, route, calls, outcomes, edges };
}

/** Open on the evidence most likely to matter: a refusal, then the first call, then the route. */
export function defaultTraceKey(turn: AnalysisTurnRecord): string {
  const refused = turn.toolExecutions.findIndex(
    ({ gateStatus }) => gateOutcome(gateStatus).tone === "stop",
  );
  if (refused >= 0) return `t${refused}`;
  if (turn.toolExecutions.length) return "t0";
  const primary = primaryDecisionIndex(turn.decisions);
  if (primary < 0) return "turn";
  return `d${primary}:${decisionChoices(turn.decisions[primary]!).findIndex((c) => c.chosen)}`;
}

export type EvidenceRecord = {
  tone: EvidenceTone;
  icon: LucideIcon;
  stamp: string;
  title: string;
  body: string[];
  code?: string;
  facts: Array<[label: string, value: string]>;
};

function toolRecord(execution: AnalysisToolExecutionRecord): EvidenceRecord {
  const gate = gateOutcome(execution.gateStatus);
  const body = [execution.reason, execution.summary].filter((text): text is string => !!text);
  return {
    tone: gate.tone,
    icon: toolIcon(execution.toolName),
    stamp: gate.label,
    title: `${plainName(execution.toolName)} ${gate.phrase}.`,
    body: body.length ? body : ["No result detail was recorded for this call."],
    ...(execution.code ? { code: execution.code } : {}),
    facts: [
      ["Duration", formatDurationMs(execution.durationMs)],
      ["Tool", execution.toolName],
      ["Evidence", provenanceLabel(execution.provenance)],
    ],
  };
}

export function traceRecord(turn: AnalysisTurnRecord, key: string): EvidenceRecord | null {
  if (key === "turn") {
    const outcome = turnOutcome(turn);
    return {
      tone: outcome.tone,
      icon: MessageSquare,
      stamp: outcome.label,
      title: `This turn ${outcome.phrase}.`,
      body: [
        ...(turn.interruptionReason ? [turn.interruptionReason] : []),
        turn.toolExecutions.length
          ? `${turn.toolExecutions.length} tool calls were recorded.`
          : "No tool calls were recorded for this turn.",
      ],
      facts: [
        ["Duration", formatDurationMs(turn.durationMs)],
        ["Route", turn.route ?? UNKNOWN],
        ["Evidence", provenanceLabel(turn.provenance)],
      ],
    };
  }
  if (key.startsWith("t")) {
    const execution = turn.toolExecutions[Number(key.slice(1))];
    return execution ? toolRecord(execution) : null;
  }
  const [decisionIndex, choiceIndex] = key.slice(1).split(":").map(Number);
  const decision = turn.decisions[decisionIndex!];
  const choice = decision && decisionChoices(decision)[choiceIndex!];
  if (!decision || !choice) return null;
  const body = [choice.rationale, choice.chosen ? decision.summary : undefined].filter(
    (text): text is string => !!text,
  );
  return {
    tone: choice.chosen ? "ok" : "skip",
    icon: GitFork,
    stamp: choice.chosen ? "Chosen" : "Alternative",
    title: `${plainName(choice.choice)}.`,
    body: body.length
      ? body
      : [
          choice.chosen
            ? "No explanation was recorded for this decision."
            : "This choice was not taken. What would have followed is unknown.",
        ],
    facts: [
      ["Score", formatPercent(choice.probability)],
      ["Threshold", formatPercent(decision.threshold)],
      ["Decision", decisionTitle(decision)],
      ["Recorded as", choice.choice],
      ["Evidence", provenanceLabel(decision.provenance)],
    ],
  };
}

export function memoryRecord(
  context: AnalysisContextAtTurnRecord | null,
  key: string,
): EvidenceRecord {
  const memory = context?.memory;
  if (!memory)
    return {
      tone: "skip",
      icon: Database,
      stamp: UNKNOWN,
      title: "Memory was not recorded.",
      body: ["There is no memory provenance for this turn."],
      facts: [["Evidence", UNKNOWN]],
    };
  const included: [string, string] = [
    "In context",
    `${memory.injectedCount} of ${memory.hitCount} matches`,
  ];
  const ref = memory.refs[Number(key.slice(1))];
  if (!ref) {
    const hidden = Math.max(0, memory.hitCount - memory.refs.length);
    return {
      tone: "skip",
      icon: Database,
      stamp: hidden ? "Not shown" : "Empty",
      title: hidden ? "Some matches have no detail." : "No memory was added.",
      body: [
        hidden
          ? `${hidden} of ${memory.hitCount} matches reached this view without a title or score.`
          : "Recall returned nothing for this turn.",
        ...(memory.note ? [memory.note] : []),
      ],
      facts: [included, ["Evidence", provenanceLabel(memory.provenance)]],
    };
  }
  return {
    tone: ref.injected ? "ok" : "skip",
    icon: Database,
    stamp: ref.injected
      ? "Included"
      : ref.injected === false
        ? "Left out"
        : "Inclusion not recorded",
    title: ref.label ?? ref.refId,
    body: [
      ref.injected
        ? "This reference was in the context for the reply. How much it shaped the reply was not recorded."
        : ref.injected === false
          ? "Recall found this reference. It was left out of the context for the reply."
          : "Recall found this reference. Whether it reached the context was not recorded.",
    ],
    facts: [
      ["Match score", formatPercent(ref.score)],
      ["Source", ref.source ?? UNKNOWN],
      ["Reference", ref.refId],
      included,
      ["Evidence", provenanceLabel(memory.provenance)],
    ],
  };
}

type Geometry = { width: number; height: number; paths: Record<string, string> };
const edgeKey = (edge: GraphEdge) => `${edge.from}>${edge.to}`;

/**
 * Connect the nodes where they actually landed, so wrapped labels and larger text keep their paths.
 * Offsets ignore transforms, which keeps the measurement right while the console is still arriving.
 */
function measureEdges(container: HTMLElement, edges: readonly GraphEdge[]): Geometry {
  const boxes = new Map<string, { left: number; right: number; middle: number }>();
  for (const node of container.querySelectorAll<HTMLElement>("[data-node]")) {
    let left = 0;
    let top = 0;
    let current: HTMLElement | null = node;
    while (current && current !== container) {
      left += current.offsetLeft;
      top += current.offsetTop;
      current = current.offsetParent as HTMLElement | null;
    }
    boxes.set(node.dataset.node!, {
      left,
      right: left + node.offsetWidth,
      middle: top + node.offsetHeight / 2,
    });
  }
  const paths: Record<string, string> = {};
  for (const edge of edges) {
    const from = boxes.get(edge.from);
    const to = boxes.get(edge.to);
    if (!from || !to) continue;
    const x = from.right + 3;
    const bend = (x + to.left) / 2;
    paths[edgeKey(edge)] =
      `M${x} ${from.middle}C${bend} ${from.middle} ${bend} ${to.middle} ${to.left} ${to.middle}`;
  }
  return { width: container.offsetWidth, height: container.offsetHeight, paths };
}

const ends = (path: string) => {
  const [x, y] = path.slice(1).split("C")[0]!.split(" ").map(Number);
  const [toX, toY] = path.split(" ").slice(-2).map(Number);
  return { x: x!, y: y!, toX: toX!, toY: toY! };
};

function GraphLinks({ edges, drawKey }: { edges: readonly GraphEdge[]; drawKey: string }) {
  const svg = useRef<SVGSVGElement>(null);
  const [geometry, setGeometry] = useState<Geometry | null>(null);
  const latest = useRef(edges);
  latest.current = edges;

  const measure = () => {
    const container = svg.current?.parentElement;
    if (!container) return;
    const next = measureEdges(container, latest.current);
    setGeometry((previous) =>
      JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
    );
  };
  useLayoutEffect(measure);
  useLayoutEffect(() => {
    const container = svg.current?.parentElement;
    if (!container) return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  // The lit path paints last, over any path it shares a start with.
  const ordered = edges.toSorted((a, b) => Number(a.lit) - Number(b.lit));
  return (
    <svg
      ref={svg}
      className="ac-links"
      key={drawKey}
      aria-hidden="true"
      {...(geometry ? { viewBox: `0 0 ${geometry.width} ${geometry.height}` } : {})}
    >
      {ordered.map((edge) => {
        const path = geometry?.paths[edgeKey(edge)];
        const end = path ? ends(path) : null;
        return (
          <g
            key={edgeKey(edge)}
            data-edge={edgeKey(edge)}
            data-tone={edge.lit ? edge.tone : "idle"}
            data-dashed={edge.dashed || undefined}
          >
            {path && end && (
              <>
                <path d={path} />
                <circle cx={end.x} cy={end.y} r="3" />
                <path className="ac-links__tip" d={`M${end.toX} ${end.toY}l-7 -4v8z`} />
              </>
            )}
          </g>
        );
      })}
    </svg>
  );
}

function GraphColumn({
  nodes,
  name,
  selectedKey,
  onPick,
  children,
}: {
  nodes: readonly GraphNode[];
  name: string;
  selectedKey: string;
  onPick: (key: string) => void;
  children?: ReactNode;
}) {
  return (
    <div className="ac-col" data-col={name}>
      {nodes.map((node) => {
        const Icon = node.icon;
        return (
          <button
            key={node.key}
            type="button"
            className="ac-node"
            data-node={node.key}
            data-tone={node.tone}
            data-slim={node.slim || undefined}
            aria-pressed={node.inspects === selectedKey}
            aria-label={node.accessibleLabel}
            title={node.label}
            onClick={() => onPick(node.inspects)}
          >
            <span className="ac-node__name">
              {Icon && <Icon size={19} strokeWidth={1.75} aria-hidden="true" />}
              <span>{node.label}</span>
            </span>
            {node.value && <span className="ac-mono ac-node__value">{node.value}</span>}
          </button>
        );
      })}
      {children}
    </div>
  );
}

export function TraceGraph({
  turn,
  selectedKey,
  onPick,
}: {
  turn: AnalysisTurnRecord;
  selectedKey: string;
  onPick: (key: string) => void;
}) {
  const trace = buildTrace(turn, selectedKey);
  const column = { selectedKey, onPick };
  return (
    <div className="ac-plot" data-plot="trace">
      <div className="ac-plot__heads ac-eyebrow">
        <span>{trace.heading}</span>
        <span>Tool calls</span>
        <span>Outcome</span>
      </div>
      <div className="ac-graph">
        <GraphLinks edges={trace.edges} drawKey={turn.turnId} />
        <GraphColumn nodes={trace.route} name="route" {...column}>
          {trace.route.length === 0 && (
            <p className="ac-col__note">
              No decision scores were recorded for this turn (unknown).
            </p>
          )}
        </GraphColumn>
        <GraphColumn nodes={trace.calls} name="calls" {...column}>
          {trace.calls.length === 0 && (
            <p className="ac-col__note" data-below="true">
              No tool calls recorded
            </p>
          )}
        </GraphColumn>
        <GraphColumn nodes={trace.outcomes} name="outcomes" {...column} />
      </div>
    </div>
  );
}

export function MemoryGraph({
  context,
  selectedKey,
  onPick,
  dial,
}: {
  context: AnalysisContextAtTurnRecord | null;
  selectedKey: string;
  onPick: (key: string) => void;
  dial: ReactNode;
}) {
  const memory = context?.memory;
  if (!memory)
    return (
      <div className="ac-plot ac-plot--empty" data-plot="memory">
        <Database size={22} strokeWidth={1.6} aria-hidden="true" />
        <p className="ac-plot__title">Memory was not recorded</p>
        <p>There is no memory provenance for this turn.</p>
      </div>
    );
  const hidden = Math.max(0, memory.hitCount - memory.refs.length);
  const nodes: GraphNode[] = memory.refs.map((ref, index) => {
    const label = ref.label ?? ref.refId;
    const state = ref.injected
      ? "included"
      : ref.injected === false
        ? "left out"
        : "inclusion not recorded";
    return {
      key: `m${index}`,
      inspects: `m${index}`,
      label,
      ...(typeof ref.score === "number" ? { value: formatPercent(ref.score) } : {}),
      icon: ref.injected ? Check : ref.injected === false ? X : CircleQuestionMark,
      tone: ref.injected ? "ok" : "skip",
      accessibleLabel: `${label}, ${state}`,
    };
  });
  if (hidden)
    nodes.push({
      key: `m${memory.refs.length}`,
      inspects: `m${memory.refs.length}`,
      label: `${hidden} ${hidden === 1 ? "match" : "matches"} not shown`,
      icon: Ellipsis,
      tone: "skip",
      accessibleLabel: `${hidden} ${hidden === 1 ? "match" : "matches"} not shown`,
    });
  if (!nodes.length)
    return (
      <div className="ac-plot ac-plot--empty" data-plot="memory">
        <Database size={22} strokeWidth={1.6} aria-hidden="true" />
        <p className="ac-plot__title">No memory matches</p>
        <p>{memory.note ?? "Recall returned nothing for this turn."}</p>
      </div>
    );
  const edges: GraphEdge[] = memory.refs.flatMap((ref, index) =>
    ref.injected
      ? [
          {
            from: `m${index}`,
            to: "context",
            tone: "ok" as const,
            dashed: false,
            lit: selectedKey === `m${index}`,
          },
        ]
      : [],
  );
  return (
    <div className="ac-plot" data-plot="memory">
      <p className="ac-eyebrow ac-plot__recall">
        Recall · {memory.hitCount} {memory.hitCount === 1 ? "match" : "matches"}
        {memory.note ? ` · ${memory.note}` : ""}
      </p>
      <div className="ac-graph">
        <GraphLinks edges={edges} drawKey={`${context.turnId}:memory`} />
        <GraphColumn nodes={nodes} name="memory" selectedKey={selectedKey} onPick={onPick} />
        <div className="ac-col ac-col--context">
          <span data-node="context">{dial}</span>
          <span className="ac-eyebrow">{memory.injectedCount} included</span>
        </div>
      </div>
    </div>
  );
}

const GROUNDING = {
  grounded: "Grounded",
  partial: "Partial",
  ungrounded: "Ungrounded",
  unknown: UNKNOWN,
} as const;

export function visualSummary(visual: AnalysisContextAtTurnRecord["visual"]): {
  label: string;
  stale: boolean;
} {
  if (!visual) return { label: "Not recorded", stale: false };
  if (!visual.active) return { label: "No video", stale: false };
  const age = formatFrameAge(visual.frameAgeMs);
  const state =
    visual.stale === true ? "Stale" : visual.stale === false ? "Fresh" : "Freshness unknown";
  return { label: visual.freshnessLabel ?? `${state} · ${age}`, stale: visual.stale === true };
}

export function ContextStrip({
  turn,
  context,
}: {
  turn: AnalysisTurnRecord;
  context: AnalysisContextAtTurnRecord | null;
}) {
  const visual = visualSummary(context?.visual);
  const memory = context?.memory;
  return (
    <dl className="ac-strip">
      <div>
        <dt className="ac-eyebrow">Memory at {turnLabel(turn.turnSeq)}</dt>
        <dd>
          <Database size={18} strokeWidth={1.75} aria-hidden="true" />
          {memory ? `${memory.injectedCount} included` : "Not recorded"}
        </dd>
      </div>
      <div data-tone={visual.stale ? "warn" : undefined}>
        <dt className="ac-eyebrow">Visual input</dt>
        <dd>
          <Camera size={18} strokeWidth={1.75} aria-hidden="true" />
          {visual.label}
        </dd>
      </div>
      <div>
        <dt className="ac-eyebrow">Grounding</dt>
        <dd>
          <Layers size={18} strokeWidth={1.75} aria-hidden="true" />
          {context ? GROUNDING[context.grounding] : "Not recorded"}
        </dd>
      </div>
    </dl>
  );
}
