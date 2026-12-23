import {
  actOnCall,
  readAnalysisCall,
  watchAnalysisCall,
  type AnalysisCallControls,
} from "./analysis-call-controls.ts";
import type {
  AnalysisActionClientMessage,
  AnalysisCompanionControlMessage,
  AnalysisCompanionView,
  AnalysisContextAtTurnRecord,
  AnalysisOmission,
  AnalysisSelectResultControlMessage,
  AnalysisTurnRecord,
} from "@overseer/protocol";
import {
  Activity,
  ChevronDown,
  Database,
  LoaderCircle,
  Pin,
  Rows3,
  Waypoints,
  type LucideIcon,
} from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createRoot } from "react-dom/client";
import { TurnActions, type CompanionControls, type PinDraft } from "./analysis-actions.tsx";
import {
  ContextStrip,
  MemoryGraph,
  TraceGraph,
  defaultTraceKey,
  formatDurationMs,
  memoryRecord,
  traceRecord,
  turnLabel,
  type EvidenceRecord,
} from "./analysis-evidence.tsx";
import {
  EventList,
  EvidenceDetail,
  TurnRecords,
  useInspectorSheet,
} from "./analysis-inspector.tsx";
import {
  Dial,
  Dock,
  LiveView,
  ReviewDialog,
  Telemetry,
  TopBar,
  TurnList,
  type AnalysisCallAction,
  type AnalysisCallIdentity,
  type AnalysisCallState,
  type AnalysisLayout,
} from "./analysis-instruments.tsx";
import { followAnalysisSelection, playAnalysisEnter, playAnalysisExit } from "./analysis-motion.ts";

export type { AnalysisCallAction, AnalysisCallIdentity, AnalysisCallState };

export type AnalysisCompanionSurface = "desktop" | "mobile";

export type AnalysisCompanionProps = {
  controls?: CompanionControls;
  snapshot: AnalysisCompanionControlMessage | null;
  expanded: boolean;
  activeView: AnalysisCompanionView;
  surface?: AnalysisCompanionSurface;
  pendingTurnId?: string | null;
  selectionError?: string | null;
  /** How far into its entrance the console starts, when it reopens during its exit. */
  enterFrom?: number;
  call?: AnalysisCallState;
  onCallAction?: (action: AnalysisCallAction) => void;
  onExit?: (options: { forget: boolean }) => void | Promise<void>;
  onSelectTurn: (turnId: string | null, view?: AnalysisCompanionView) => void;
  onSelectView: (view: AnalysisCompanionView) => void;
  onCollapse: () => void;
};

export type AnalysisCompanionActions = {
  onAction?: (request: AnalysisActionClientMessage) => Promise<void>;
  surface?: AnalysisCompanionSurface;
  /** Open the console when Analysis Mode starts, once for each time it starts. */
  autoExpand?: boolean;
  /** Share the active call’s existing controls and its clock. */
  callControls?: AnalysisCallControls;
  /** Leave Analysis Mode. Without it the console can only be hidden. */
  onExit?: (options: { forget: boolean }) => void | Promise<void>;
  /** Use a call control from the console. Offered for the controls passed to `setCall`. */
  onCallAction?: (action: AnalysisCallAction) => void;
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
  /** Mirror the running call into the console. Each call replaces the previous state. */
  setCall(call: AnalysisCallState): void;
  setExpanded(expanded: boolean): void;
  toggleExpanded(): void;
  isExpanded(): boolean;
  getSnapshot(): AnalysisCompanionControlMessage | null;
  clear(options?: { resetConnection?: boolean }): void;
  dispose(): void;
};

function collectOmissions(snapshot: AnalysisCompanionControlMessage): AnalysisOmission[] {
  const seen = new Map<string, AnalysisOmission>();
  for (const item of [
    ...(snapshot.omissions ?? []),
    ...(snapshot.inspectedTurn?.omissions ?? []),
    ...(snapshot.inspectedContext?.omissions ?? []),
  ]) {
    const key = `${item.field}::${item.reason}`;
    if (!seen.has(key)) seen.set(key, item);
  }
  return [...seen.values()];
}

const EDITABLE = "input, textarea, select";
const isEditable = (target: EventTarget | null) =>
  target instanceof HTMLElement && target.matches(EDITABLE);

export function analysisLayout(width: number, height: number): AnalysisLayout {
  if (width < 680 || (height < 490 && width < 1_000)) return "phone";
  if (height > width && height >= 900) return "portrait";
  return width >= 900 ? "wide" : "phone";
}

function useAnalysisLayout(surface: AnalysisCompanionSurface) {
  const measure = () => {
    if (typeof window === "undefined")
      return { layout: surface === "mobile" ? "phone" : "wide", short: false } as const;
    const { innerWidth: width, innerHeight: height } = window;
    return { layout: analysisLayout(width, height), short: height < 585 };
  };
  const [state, setState] = useState<{ layout: AnalysisLayout; short: boolean }>(measure);
  useEffect(() => {
    let width = window.innerWidth;
    const update = () => {
      // An on-screen keyboard takes height away. Rearranging the page would drop the field.
      if (window.innerWidth === width && isEditable(document.activeElement)) return;
      width = window.innerWidth;
      setState((previous) => {
        const next = measure();
        return next.layout === previous.layout && next.short === previous.short ? previous : next;
      });
    };
    window.addEventListener("resize", update);
    document.addEventListener("focusout", update);
    return () => {
      window.removeEventListener("resize", update);
      document.removeEventListener("focusout", update);
    };
  }, []);
  return state;
}

function Spoken({ turn, name }: { turn: AnalysisTurnRecord; name: string }) {
  return (
    <div className="ac-spoken">
      <span className="ac-eyebrow">You</span>
      <blockquote className="ac-spoken__words" aria-label="Heard transcript" dir="auto">
        {turn.heardTranscript || "No transcript was recorded."}
      </blockquote>
      <span className="ac-eyebrow">{name}</span>
      <p className="ac-spoken__reply" dir="auto" data-missing={!turn.responseExcerpt || undefined}>
        {turn.responseExcerpt ?? "No reply was recorded for this turn."}
      </p>
      {turn.interruptionReason && (
        <p className="ac-caution ac-spoken__note">Interrupted: {turn.interruptionReason}</p>
      )}
    </div>
  );
}

type Lens = "trace" | "memory" | "live" | "timeline";

function Lenses({
  active,
  memory,
  turnCount,
  phone,
  panelId,
  note,
  onSelect,
}: {
  active: Lens;
  memory?: AnalysisContextAtTurnRecord["memory"];
  turnCount: number;
  phone: boolean;
  panelId: string;
  note: string;
  onSelect: (lens: Lens) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const tabs: Array<{ id: Lens; label: string; count?: string; icon: LucideIcon }> = [
    { id: "trace", label: "Trace", icon: Waypoints },
    {
      id: "memory",
      label: "Memory",
      icon: Database,
      count: memory ? `${memory.injectedCount}/${memory.hitCount}` : undefined,
    },
    { id: "live", label: "Live", icon: Activity },
    ...(phone
      ? [{ id: "timeline" as const, label: "Timeline", icon: Rows3, count: String(turnCount) }]
      : []),
  ];
  const move = (event: ReactKeyboardEvent) => {
    const current = tabs.findIndex((tab) => tab.id === active);
    const next = {
      ArrowRight: (current + 1) % tabs.length,
      ArrowLeft: (current - 1 + tabs.length) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    onSelect(tabs[next]!.id);
    list.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  };
  return (
    <div className="ac-lenses">
      <div
        ref={list}
        className="ac-tabs"
        role="tablist"
        aria-label="Diagnostic views"
        onKeyDown={move}
      >
        {tabs.map(({ id, label, count, icon: Icon }) => (
          <button
            key={id}
            type="button"
            role="tab"
            className="ac-tab"
            aria-selected={id === active}
            aria-controls={panelId}
            tabIndex={id === active ? 0 : -1}
            onClick={() => onSelect(id)}
          >
            <Icon size={19} strokeWidth={1.75} aria-hidden="true" />
            <span>
              {label}
              {count && ` · ${count}`}
            </span>
          </button>
        ))}
      </div>
      {note && <span className="ac-eyebrow ac-lenses__note">{note}</span>}
    </div>
  );
}

const PANELS: Record<Lens, string> = {
  trace: "Turn inspector",
  memory: "Memory at this turn",
  live: "Live telemetry",
  timeline: "Session timeline",
};

const VIEW: Record<Lens, AnalysisCompanionView> = {
  trace: "inspector",
  memory: "inspector",
  live: "live",
  timeline: "timeline",
};

type ConsoleProps = Omit<AnalysisCompanionProps, "snapshot" | "expanded"> & {
  snapshot: AnalysisCompanionControlMessage;
};

function AnalysisConsole({
  snapshot,
  activeView,
  surface = "desktop",
  pendingTurnId = null,
  selectionError = null,
  enterFrom = 0,
  controls,
  call = {},
  onCallAction,
  onExit,
  onSelectTurn,
  onSelectView,
  onCollapse,
}: ConsoleProps) {
  const headingId = useId();
  const panelId = useId();
  const shell = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const { layout, short } = useAnalysisLayout(surface);
  const phone = layout === "phone";
  const sheet = useInspectorSheet(phone);

  const [memoryLens, setMemoryLens] = useState(false);
  const [picked, setPicked] = useState<{ turnId: string; lens: Lens; key: string } | null>(null);
  const [draft, setDraft] = useState<PinDraft | null>(null);
  const [reviewing, setReviewing] = useState(false);

  const { timeline, live, pins, simulations } = snapshot;
  const identity = call.identity ?? { personaId: "", name: "Voice" };
  const omissions = useMemo(() => collectOmissions(snapshot), [snapshot]);
  const loading = !!pendingTurnId && snapshot.inspectedTurn?.turnId !== pendingTurnId;
  const turn = loading ? null : snapshot.inspectedTurn;
  const context =
    loading || (pendingTurnId && snapshot.inspectedContext?.turnId !== pendingTurnId)
      ? null
      : snapshot.inspectedContext;
  const selectedTurnId = pendingTurnId ?? snapshot.selectedTurnId;
  const selectedTurn = timeline.find(({ turnId }) => turnId === selectedTurnId);
  const turnName = (turnId: string | undefined) => {
    const match = timeline.find((item) => item.turnId === turnId);
    return match && turnLabel(match.turnSeq);
  };

  const lens: Lens =
    activeView === "live"
      ? "live"
      : activeView === "timeline" && phone
        ? "timeline"
        : memoryLens
          ? "memory"
          : "trace";
  const evidenceLens: Lens = memoryLens ? "memory" : "trace";
  const pickedKey =
    turn && picked?.turnId === turn.turnId && picked.lens === evidenceLens ? picked.key : null;
  const traceKey =
    turn && !memoryLens
      ? pickedKey && traceRecord(turn, pickedKey)
        ? pickedKey
        : defaultTraceKey(turn)
      : null;
  const memoryKey = pickedKey ?? "m0";
  const record: EvidenceRecord | null = !turn
    ? null
    : memoryLens
      ? memoryRecord(context, memoryKey)
      : traceRecord(turn, traceKey!);

  const pinnedHere = turn ? (pins ?? []).filter(({ turnId }) => turnId === turn.turnId) : [];
  const total = snapshot.omissions?.find(({ field }) => field === "timeline")?.totalCount;

  const { level, setLevel } = sheet;
  const pick = (key: string) => {
    if (!turn) return;
    setPicked({ turnId: turn.turnId, lens: evidenceLens, key });
    if (phone && !level) setLevel(1);
  };
  const jump = (turnId: string) => {
    setReviewing(false);
    onSelectTurn(turnId, "inspector");
  };
  const togglePin = () => {
    if (!turn || !record || !controls) return;
    if (pinnedHere.length === 1) {
      controls.run({ kind: "discard", findingId: pinnedHere[0]!.findingId });
    } else if (pinnedHere.length) {
      setReviewing(true);
    } else {
      setDraft({
        turnId: turn.turnId,
        label: record.title.replace(/\.$/, ""),
        summary: [...record.body, record.code].filter(Boolean).join(" "),
      });
      if (phone) setLevel(sheet.top);
    }
  };

  useLayoutEffect(() => {
    const before = document.activeElement;
    shell.current?.focus({ preventScroll: true });
    const stop = shell.current ? playAnalysisEnter(shell.current, enterFrom) : undefined;
    return () => {
      stop?.();
      if (before instanceof HTMLElement)
        queueMicrotask(() => {
          if (before.isConnected && document.activeElement === document.body)
            before.focus({ preventScroll: true });
        });
    };
    // The entrance plays once. Later renders must not restart it or take focus back.
  }, []);

  const selection = useRef<ReturnType<typeof followAnalysisSelection>>(null);
  useLayoutEffect(() => {
    if (!shell.current) return;
    const motion = followAnalysisSelection(shell.current);
    selection.current = motion;
    return () => motion.stop();
  }, []);
  useLayoutEffect(() =>
    selection.current?.update({
      turn: turn?.turnId ?? null,
      lens,
      record:
        turn && JSON.stringify([turn.turnId, evidenceLens, memoryLens ? memoryKey : traceKey]),
    }),
  );

  useLayoutEffect(() => {
    const box = scroller.current;
    const node = box?.querySelector<HTMLElement>('.ac-node[aria-pressed="true"]');
    if (!phone || !level || !box || !node) return;
    const outer = box.getBoundingClientRect();
    const inner = node.getBoundingClientRect();
    const room = box.clientHeight - sheet.height;
    if (inner.top >= outer.top + 30 && inner.bottom <= outer.top + room - 12) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    box.scrollTo({
      top: box.scrollTop + inner.top - outer.top - Math.max(30, (room - inner.height) / 2),
      behavior: still ? "auto" : "smooth",
    });
  }, [phone, level, sheet.height, traceKey, memoryKey, lens]);

  useEffect(() => {
    const step = (delta: number) => {
      if (!timeline.length) return;
      const current = timeline.findIndex(({ turnId }) => turnId === selectedTurnId);
      const next =
        current < 0
          ? delta > 0
            ? 0
            : timeline.length - 1
          : Math.max(0, Math.min(timeline.length - 1, current + delta));
      if (next !== current)
        onSelectTurn(timeline[next]!.turnId, activeView === "live" ? "inspector" : activeView);
    };
    const handleKeydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        if (reviewing) setReviewing(false);
        else if (isEditable(event.target)) return;
        else if (level) {
          if (sheet.sheetRef.current?.contains(document.activeElement))
            sheet.gripProps.ref.current?.focus({ preventScroll: true });
          setLevel(0);
        } else onCollapse();
        event.preventDefault();
        return;
      }
      if (reviewing || event.metaKey || event.ctrlKey || event.altKey) return;
      const focused = document.activeElement;
      if (focused !== shell.current && !focused?.closest(".ac-turns")) return;
      const delta = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
      if (!delta) return;
      event.preventDefault();
      step(delta);
    };
    window.addEventListener("keydown", handleKeydown);
    return () => window.removeEventListener("keydown", handleKeydown);
  }, [activeView, level, onCollapse, onSelectTurn, reviewing, selectedTurnId, setLevel, timeline]);

  const RecordIcon = record?.icon;
  const recordTitle = loading
    ? "Loading turn details…"
    : (record?.title ?? "No evidence selected.");
  const review = onExit || pins ? () => setReviewing(true) : undefined;
  const turns = (detailed: boolean) => (
    <TurnList
      turns={timeline}
      selectedTurnId={selectedTurnId}
      selectionSource={pendingTurnId ? "user" : snapshot.selectionSource}
      detailed={detailed}
      onSelect={(turnId) => onSelectTurn(turnId, "inspector")}
    />
  );

  return (
    <aside
      ref={shell}
      className="ac-shell"
      role="region"
      aria-labelledby={headingId}
      tabIndex={-1}
      data-surface={surface}
      data-layout={layout}
      data-short={short || undefined}
      data-active-view={activeView}
      data-selection-source={snapshot.selectionSource ?? "auto"}
    >
      <div className="ac-veil" />
      <div className="ac-frame" inert={reviewing}>
        <TopBar
          phone={phone}
          headingId={headingId}
          epoch={snapshot.analysisEpoch}
          revision={snapshot.revision}
          voiceSynced={snapshot.selectionSource === "assistant"}
          onCollapse={onCollapse}
          onReview={review}
          attention={onCallAction && call.attention}
          onAttention={() => {
            onCollapse();
            onCallAction?.("attention");
          }}
        />
        <Telemetry live={live} identity={identity} epoch={snapshot.analysisEpoch} call={call} />
        {selectionError && (
          <p className="ac-notice" role="status" aria-live="polite">
            {selectionError}
          </p>
        )}

        <div className="ac-body" data-level={phone ? level : undefined}>
          <div ref={scroller} className="ac-main">
            {lens !== "timeline" && (
              <nav className="ac-rail" aria-label="Dialogue">
                <div className="ac-split ac-rail__head">
                  <h3>Dialogue</h3>
                  <span className="ac-eyebrow">
                    {total ? `${timeline.length} of ${total}` : timeline.length}
                  </span>
                </div>
                {turns(false)}
                {!!pins?.length && (
                  <div className="ac-rail__pins">
                    <p className="ac-eyebrow">Pinned · {pins.length}</p>
                    {pins.map((pin) => (
                      <button
                        key={pin.findingId}
                        type="button"
                        title={pin.label}
                        onClick={() => (pin.turnId ? jump(pin.turnId) : setReviewing(true))}
                      >
                        <Pin size={16} strokeWidth={1.75} aria-hidden="true" />
                        <span>{pin.label}</span>
                        <span className="ac-mono">{turnName(pin.turnId)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </nav>
            )}

            <section
              className="ac-canvas"
              aria-label="Evidence"
              data-pending={loading || undefined}
            >
              {lens !== "timeline" &&
                (turn ? (
                  <Spoken turn={turn} name={identity.name} />
                ) : (
                  loading && <div className="ac-spoken" data-loading="" />
                ))}
              <Lenses
                active={lens}
                memory={context?.memory}
                turnCount={timeline.length}
                phone={phone}
                panelId={panelId}
                note={
                  turn && lens !== "live" && lens !== "timeline" && turn.durationMs != null
                    ? formatDurationMs(turn.durationMs)
                    : ""
                }
                onSelect={(next) => {
                  if (next === "trace" || next === "memory") setMemoryLens(next === "memory");
                  if (VIEW[next] !== activeView) onSelectView(VIEW[next]);
                }}
              />
              <div
                id={panelId}
                className="ac-panel"
                role="tabpanel"
                aria-label={PANELS[lens]}
                data-view={VIEW[lens]}
              >
                {lens === "live" ? (
                  <LiveView live={live} />
                ) : lens === "timeline" ? (
                  turns(true)
                ) : loading ? (
                  <div className="ac-empty" role="status" aria-live="polite">
                    <LoaderCircle className="ac-spinner" size={22} aria-hidden="true" />
                    <p className="ac-empty__title">Loading turn details…</p>
                    <p>Fetching the recorded evidence.</p>
                  </div>
                ) : !turn ? (
                  <div className="ac-empty">
                    <p className="ac-empty__title">Select a turn to inspect</p>
                    <p>Choose one from the dialogue, or ask {identity.name} about a decision.</p>
                  </div>
                ) : lens === "memory" ? (
                  <MemoryGraph
                    context={context}
                    selectedKey={memoryKey}
                    onPick={pick}
                    dial={<Dial identity={identity} epoch={snapshot.analysisEpoch} bare />}
                  />
                ) : (
                  <TraceGraph turn={turn} selectedKey={traceKey!} onPick={pick} />
                )}
              </div>
              {turn && (lens === "trace" || lens === "memory") && (
                <ContextStrip turn={turn} context={context} />
              )}
            </section>
          </div>

          <aside
            ref={sheet.sheetRef}
            className="ac-inspector"
            aria-label="Inspector"
            data-tone={record?.tone}
          >
            {phone ? (
              <button
                type="button"
                className="ac-grip"
                aria-expanded={level > 0}
                aria-label={`Inspector: ${recordTitle}`}
                {...sheet.gripProps}
              >
                <span className="ac-grip__bar" aria-hidden="true" />
                <span className="ac-grip__icon">
                  {RecordIcon && <RecordIcon size={22} strokeWidth={1.75} aria-hidden="true" />}
                </span>
                <span className="ac-grip__text">
                  <span className="ac-eyebrow">
                    {record && <b>{record.stamp}</b>}
                    {record && selectedTurn && " · "}
                    {selectedTurn && turnLabel(selectedTurn.turnSeq)}
                  </span>
                  <span className="ac-grip__title">{recordTitle}</span>
                </span>
                <ChevronDown
                  className="ac-grip__chevron"
                  size={20}
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
              </button>
            ) : (
              <div className="ac-split ac-inspector__head">
                <h3>Inspector</h3>
                <span className="ac-eyebrow">
                  {selectedTurn && turnLabel(selectedTurn.turnSeq)}
                </span>
              </div>
            )}
            <div
              className="ac-inspector__content"
              inert={phone && !level}
              onFocus={(event) => {
                if (phone && isEditable(event.target)) setLevel(sheet.top);
              }}
            >
              {record ? (
                <EvidenceDetail record={record} headed={!phone} />
              ) : (
                <p className="ac-quiet ac-inspector__none">{recordTitle}</p>
              )}
              {turn && (
                <EventList
                  turn={turn}
                  selectedKey={traceKey}
                  onPick={(key) => {
                    setMemoryLens(false);
                    setPicked({ turnId: turn.turnId, lens: "trace", key });
                    if (activeView === "live") onSelectView("inspector");
                  }}
                />
              )}
              {turn && controls && (pins || simulations) && (
                <TurnActions
                  key={JSON.stringify([
                    snapshot.sessionId,
                    snapshot.connectionEpoch,
                    snapshot.analysisEpoch,
                    turn.turnId,
                  ])}
                  turn={turn}
                  controls={controls}
                  pins={!!pins}
                  simulations={!!simulations}
                  pinnedHere={pinnedHere.length}
                  draft={draft?.turnId === turn.turnId ? draft : null}
                />
              )}
              {!loading && (
                <TurnRecords
                  turn={turn}
                  context={context}
                  omissions={omissions}
                  simulations={simulations ?? []}
                  pins={pins ?? []}
                  controls={controls}
                  turnName={turnName}
                  onJump={jump}
                />
              )}
            </div>
          </aside>
        </div>

        <Dock
          pins={pins}
          turnName={turn ? turnLabel(turn.turnSeq) : undefined}
          pinnedHere={pinnedHere.length}
          pending={!!controls?.pending}
          call={call}
          onCallAction={onCallAction}
          onReview={() => setReviewing(true)}
          onPin={controls && record ? togglePin : undefined}
        />
      </div>
      {reviewing && (
        <ReviewDialog
          name={identity.name}
          pins={pins ?? []}
          controls={controls}
          turnName={turnName}
          onJump={jump}
          onExit={onExit}
          error={selectionError}
          onClose={() => setReviewing(false)}
        />
      )}
    </aside>
  );
}

export function AnalysisCompanion({ snapshot, expanded, ...rest }: AnalysisCompanionProps) {
  if (!snapshot?.active || !expanded) return null;
  return <AnalysisConsole key={snapshot.sessionId} snapshot={snapshot} {...rest} />;
}

function pageIdentity(): AnalysisCallIdentity | undefined {
  if (typeof document === "undefined") return undefined;
  const stage = document.querySelector<HTMLElement>(".voice-stage[data-persona]");
  const personaId = stage?.dataset.persona ?? document.documentElement.dataset.persona;
  const name = document.querySelector(".voice-stage .halo-name")?.textContent?.trim();
  return personaId || name ? { personaId: personaId ?? "", name: name || "Voice" } : undefined;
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
  let activeView: AnalysisCompanionView = "inspector";
  let viewChosen = false;
  let call: AnalysisCallState = {};
  let openedFor: string | null = null;
  let cancelExitMotion: (() => number) | undefined;
  let enterFrom = 0;
  let lastNotifiedExpanded = false;
  let stopWatchingCall: (() => void) | undefined;
  const { callControls } = actions;
  const onCallAction = callControls
    ? (action: AnalysisCallAction) => actOnCall(callControls, action)
    : actions.onCallAction;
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

  const viewOf = (message: AnalysisCompanionControlMessage): AnalysisCompanionView | undefined => {
    if ((message.selectionSource ?? "auto") !== "auto") viewChosen = true;
    return message.selectedView === "live" && !viewChosen ? "inspector" : message.selectedView;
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
      stopWatchingCall?.();
      stopWatchingCall = undefined;
      if (visible && callControls) {
        call = readAnalysisCall(callControls);
        stopWatchingCall = watchAnalysisCall(callControls, () => {
          call = readAnalysisCall(callControls);
          render();
        });
      }
      actions.onExpandedChange?.(visible);
    }
  };

  const rollbackSelection = (requestId: string, reason: string) => {
    if (!pendingSelection || pendingSelection.requestId !== requestId) return;
    activeView = (snapshot && viewOf(snapshot)) ?? pendingSelection.previousView;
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
    const leaving = !visible && lastNotifiedExpanded;
    // Let the call reclaim its space (including the collapsed banner) before
    // measuring where the portrait and controls will land.
    notifyExpanded();
    if (visible) {
      if (cancelExitMotion) enterFrom = cancelExitMotion();
      cancelExitMotion = undefined;
    } else if (leaving) {
      enterFrom = 0;
      const shell = host.querySelector?.<HTMLElement>(".ac-shell");
      try {
        if (shell) cancelExitMotion = playAnalysisExit(shell);
      } catch (error) {
        // The private record still has to leave the page.
        console.error("Analysis exit motion failed", error);
      }
    }
    host.hidden = !visible;
    root.render(
      visible && snapshot ? (
        <AnalysisCompanion
          snapshot={snapshot}
          expanded={visible}
          activeView={activeView}
          surface={actions.surface ?? "desktop"}
          pendingTurnId={pendingSelection?.turnId ?? null}
          selectionError={selectionError}
          enterFrom={enterFrom}
          controls={
            source?.connectionEpoch && actions.onAction
              ? {
                  pending: !!pendingAction || !!pendingSelection,
                  run: (action) => runAction(source, action),
                }
              : undefined
          }
          call={{ ...call, identity: call.identity ?? pageIdentity() }}
          onCallAction={onCallAction}
          onExit={actions.onExit}
          onSelectTurn={(turnId, view) => {
            const previousView = activeView;
            viewChosen = true;
            const nextView = view ?? activeView;
            activeView = nextView;
            dispatchSelect(turnId, nextView, previousView);
          }}
          onSelectView={(view) => {
            const previousView = activeView;
            viewChosen = true;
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
    if (options?.resetConnection && (expanded || !snapshot)) openedFor = null;
    snapshot = null;
    expanded = false;
    activeView = "inspector";
    viewChosen = false;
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
      if (prevEpoch !== message.analysisEpoch) {
        clearAction();
        if (prevEpoch !== -1) viewChosen = false;
      }
      snapshot = message;
      const nextView = viewOf(message);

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
          if (nextView) activeView = nextView;
        }
      } else {
        selectionError = null;
        if (nextView) activeView = nextView;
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
      const opening = `${message.sessionId}:${message.analysisEpoch}`;
      if (actions.autoExpand && opening !== openedFor) expanded = true;
      openedFor = opening;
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
        activeView = viewOf(snapshot) ?? activeView;
        render();
        return;
      }
      pendingSelection = {
        ...pendingSelection,
        confirmedRevision: targetRev ?? (snapshot ? snapshot.revision + 1 : 1),
      };
    },
    setCall(next) {
      call = next;
      if (expanded && snapshot?.active) render();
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
      cancelExitMotion?.();
      snapshot = null;
      expanded = false;
      pendingSelection = null;
      selectionError = null;
      watermark = null;
      lastAssistantHighlightKey = null;
      notifyExpanded();
      root.unmount();
      host.hidden = true;
    },
  };
}
