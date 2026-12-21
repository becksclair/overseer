import {
  Component,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createRoot } from "react-dom/client";
import { ArrowDown, ChevronRight, Minimize2 } from "lucide-react";
import { CopyButton } from "./copy-button.tsx";
import {
  groupRows,
  type ChatTimelineOptions,
  type ChatTimelineRow,
  type IdentifiedRow,
} from "./model.ts";
import { useChatPreferences } from "./preferences.tsx";
import { SubagentRow } from "./subagent.tsx";
import "./timeline.css";

export { showQuarantinedHistory } from "./quarantined-history.ts";
export { mountChatPreferences } from "./preferences.tsx";

export type { ChatAsset, ChatTimelineOptions, ChatTimelineRow, GithubPreview } from "./model.ts";

const FRESH_ENTRY_WINDOW_MS = 15_000;
// Just past the longest entrance animation (300ms), so expiry never cuts one short.
const ENTERING_MARK_MS = 400;
const UPDATING_MARK_MS = 260;
const LONG_PRESS_MS = 350;
const LONG_PRESS_MOVE_LIMIT_PX = 10;
const LONG_PRESS_CLICK_SUPPRESS_MS = 400;

const RichText = lazy(async () => ({ default: (await import("./markdown.tsx")).ChatMarkdown }));

class ChatMarkdown extends Component<ComponentProps<typeof RichText>, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    const text = this.props.row.text;
    if (this.state.failed) return text;
    return (
      <Suspense fallback={text}>
        <RichText {...this.props} />
      </Suspense>
    );
  }
}

function calendarDayIndex(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

/** Matches T3 Code's day-aware message timestamps (`19:04`, `yesterday at 19:04`, or `11/25 19:04`). */
export function formatMessageTimestamp(date: Date, now: Date = new Date()): string {
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const dayDiff = calendarDayIndex(now) - calendarDayIndex(date);
  if (dayDiff <= 0) return time;
  if (dayDiff === 1) return `yesterday at ${time}`;
  const sameYear = date.getFullYear() === now.getFullYear();
  const day = date.toLocaleDateString(
    undefined,
    sameYear
      ? { month: "numeric", day: "numeric" }
      : { year: "numeric", month: "numeric", day: "numeric" },
  );
  return `${day} ${time}`;
}

export function splitCompactionText(text: string): { title: string; detail?: string } {
  const match = /^(Context compacted)(?:\s*[·•—–-]\s*|\s+)(.+)$/.exec(text.trim());
  if (!match) return { title: text };
  return { title: match[1]!, detail: match[2]!.trim() || undefined };
}

/** The same divider T3 Code draws where a thread's context was compacted. */
export function CompactionDivider({ row, entering }: { row: IdentifiedRow; entering?: boolean }) {
  const { title, detail } = splitCompactionText(row.text);
  return (
    <div
      className="chat-compaction"
      role="separator"
      aria-label={row.text}
      data-row-id={row.id}
      data-entering={entering || undefined}
    >
      <span className="chat-compaction-rule" aria-hidden="true" />
      <span className="chat-compaction-label">
        <span className="chat-compaction-title">
          <Minimize2 aria-hidden="true" size={12} />
          {title}
        </span>
        {detail && <span className="chat-compaction-detail">{detail}</span>}
      </span>
      <span className="chat-compaction-rule" aria-hidden="true" />
    </div>
  );
}

export const Message = memo(function Message({
  row,
  options,
  copy,
  timestamps,
  dayKey: _dayKey,
  entering,
  updating,
  actionsVisible,
  onRevealActions,
  onDismissActions,
}: {
  copy: boolean;
  timestamps: boolean;
  dayKey?: number;
  row: IdentifiedRow;
  options: ChatTimelineOptions;
  entering: boolean;
  updating?: "a" | "b";
  actionsVisible: boolean;
  onRevealActions: (rowId: string) => void;
  onDismissActions: () => void;
}) {
  const author =
    row.role === "user"
      ? "You"
      : row.role === "error"
        ? "Error"
        : options.assistantName?.trim() || "Kate";
  const date = row.createdAt && timestamps ? new Date(row.createdAt) : undefined;
  const validDate = date && !Number.isNaN(date.getTime()) ? date : undefined;
  const copyMessage = copy && Boolean(row.text);
  const hasMeta = Boolean(validDate || copyMessage);

  const pressState = useRef<{
    timer?: ReturnType<typeof setTimeout>;
    pointerId?: number;
    revealedPointerId?: number;
    startX: number;
    startY: number;
    triggeredAt: number;
    lastPointerType: string;
  }>({ startX: 0, startY: 0, triggeredAt: 0, lastPointerType: "mouse" });

  const cancelLongPress = useCallback(() => {
    const state = pressState.current;
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    state.pointerId = undefined;
  }, []);

  useEffect(() => cancelLongPress, [cancelLongPress]);

  function handlePointerDown(event: ReactPointerEvent<HTMLElement>) {
    pressState.current.lastPointerType = event.pointerType;
    pressState.current.triggeredAt = 0;
    pressState.current.revealedPointerId = undefined;
    if (!hasMeta || event.pointerType === "mouse") return;
    const target = event.target as Element | null;
    if (target?.closest(".chat-message-meta, button, a, input, summary, audio, video")) return;
    cancelLongPress();
    const pointerId = event.pointerId;
    pressState.current = {
      pointerId,
      revealedPointerId: undefined,
      startX: event.clientX,
      startY: event.clientY,
      triggeredAt: 0,
      lastPointerType: event.pointerType,
      timer: setTimeout(() => {
        pressState.current.timer = undefined;
        pressState.current.revealedPointerId = pointerId;
        pressState.current.triggeredAt = Date.now();
        onRevealActions(row.id);
        navigator.vibrate?.(10);
      }, LONG_PRESS_MS),
    };
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLElement>) {
    if (pressState.current.revealedPointerId === event.pointerId) {
      pressState.current.triggeredAt = Date.now();
      pressState.current.revealedPointerId = undefined;
    }
    cancelLongPress();
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLElement>) {
    const state = pressState.current;
    if (state.timer === undefined || state.pointerId !== event.pointerId) return;
    if (
      Math.hypot(event.clientX - state.startX, event.clientY - state.startY) >
      LONG_PRESS_MOVE_LIMIT_PX
    ) {
      cancelLongPress();
    }
  }

  function handleContextMenu(event: React.MouseEvent<HTMLElement>) {
    if (!hasMeta || pressState.current.lastPointerType === "mouse") return;
    const target = event.target as Element | null;
    if (target?.closest(".chat-message-meta, button, a, input, summary, audio, video")) return;
    const activePointerId = pressState.current.pointerId ?? pressState.current.revealedPointerId;
    cancelLongPress();
    pressState.current.revealedPointerId = activePointerId;
    pressState.current.triggeredAt = Date.now();
    onRevealActions(row.id);
  }

  function handleClick(event: React.MouseEvent<HTMLElement>) {
    if (
      pressState.current.triggeredAt > 0 &&
      Date.now() - pressState.current.triggeredAt < LONG_PRESS_CLICK_SUPPRESS_MS
    ) {
      pressState.current.triggeredAt = 0;
      return;
    }
    pressState.current.triggeredAt = 0;
    if (!actionsVisible) return;
    const target = event.target as Element | null;
    if (target?.closest(".chat-message-meta")) return;
    if (window.getSelection?.()?.toString()) return;
    onDismissActions();
  }

  const prose = (
    <div className="chat-prose" dir="auto">
      <ChatMarkdown row={row} options={options} />
    </div>
  );

  const timeElement = validDate && (
    <time
      dateTime={row.createdAt}
      title={validDate.toLocaleString()}
      tabIndex={copyMessage ? undefined : 0}
    >
      {formatMessageTimestamp(validDate)}
    </time>
  );
  const copyElement = copyMessage && <CopyButton label="Copy message" value={() => row.text} />;

  return (
    <article
      className={`chat-row chat-row--${row.role}`}
      aria-label={author}
      data-row-id={row.id}
      data-entering={entering || undefined}
      data-updating={updating}
      data-actions-visible={actionsVisible || undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={cancelLongPress}
      onPointerLeave={cancelLongPress}
      onContextMenu={handleContextMenu}
      onClick={handleClick}
    >
      {row.role === "user" ? <div className="chat-bubble">{prose}</div> : prose}
      {hasMeta && (
        <footer className="chat-message-meta">
          {row.role === "user" ? (
            <>
              {timeElement}
              {copyElement}
            </>
          ) : (
            <>
              {copyElement}
              {timeElement}
            </>
          )}
        </footer>
      )}
    </article>
  );
});

function WorkEntry({
  row,
  options,
  entering,
  updating,
  onToggle,
}: {
  row: IdentifiedRow;
  options: ChatTimelineOptions;
  entering?: boolean;
  updating?: "a" | "b";
  onToggle?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  if (!row.detail)
    return (
      <span
        className="chat-work-line"
        data-entering={entering || undefined}
        data-updating={updating}
      >
        {row.text}
      </span>
    );
  return (
    <details
      className="chat-work-detail"
      data-entering={entering || undefined}
      data-updating={updating}
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        onToggle?.(event.currentTarget.open);
      }}
    >
      <summary>
        <ChevronRight />
        {row.text}
      </summary>
      {open &&
        (row.detail.kind === "plan" ? (
          <div className="chat-prose chat-disclosure-body">
            <ChatMarkdown row={{ ...row, text: row.detail.text }} options={options} />
          </div>
        ) : (
          <pre className="chat-disclosure-body">
            <code>{row.detail.text}</code>
          </pre>
        ))}
    </details>
  );
}

function WorkGroup({
  rows,
  options,
  enteringIds,
  updatingIds,
}: {
  rows: IdentifiedRow[];
  options: ChatTimelineOptions;
  enteringIds: ReadonlySet<string>;
  updatingIds: ReadonlyMap<string, "a" | "b">;
}) {
  const [expanded, setExpanded] = useState(false);
  const single = rows.length === 1;
  const groupEntering = rows.length > 0 && enteringIds.has(rows[0]!.id);
  return (
    <details
      className="chat-work"
      data-single={single || undefined}
      data-entering={groupEntering || undefined}
      open={single || expanded}
      onToggle={(event) => {
        if (!single && event.target === event.currentTarget) setExpanded(event.currentTarget.open);
      }}
    >
      <summary hidden={single}>
        <ChevronRight />
        Work · {rows.length} updates
      </summary>
      <ul>
        {rows.map((row, index) => (
          <li key={row.id}>
            <WorkEntry
              row={row}
              options={options}
              entering={!(groupEntering && index === 0) && enteringIds.has(row.id)}
              updating={updatingIds.get(row.id)}
              onToggle={single ? setExpanded : undefined}
            />
          </li>
        ))}
      </ul>
    </details>
  );
}

function Feed({
  rows,
  enteringIds,
  updatingIds,
  empty,
  options,
  follow,
  jump,
  pinned,
  thinking,
}: {
  rows: readonly IdentifiedRow[];
  enteringIds: ReadonlySet<string>;
  updatingIds: ReadonlyMap<string, "a" | "b">;
  empty?: string;
  options: ChatTimelineOptions;
  follow: () => void;
  jump: () => void;
  pinned: boolean;
  thinking: string | undefined;
}) {
  const preferences = useChatPreferences();
  const list = useRef<HTMLDivElement>(null);
  const [revealedRowId, setRevealedRowId] = useState<string | null>(null);
  const [dayKey, setDayKey] = useState(() => calendarDayIndex(new Date()));
  const dismissActions = useCallback(() => setRevealedRowId(null), []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const now = new Date();
      setDayKey(calendarDayIndex(now));
      const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
      timer = setTimeout(schedule, Math.max(1_000, nextMidnight - now.getTime() + 50));
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    if (revealedRowId && !rows.some((row) => row.id === revealedRowId)) {
      setRevealedRowId(null);
    }
  }, [revealedRowId, rows]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (revealedRowId) setRevealedRowId(null);
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.closest(".chat-message-meta")) {
        active.blur();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [revealedRowId]);

  useEffect(() => {
    if (!revealedRowId) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      const rowElement = target?.closest("[data-row-id]");
      if (!rowElement || rowElement.getAttribute("data-row-id") !== revealedRowId) {
        setRevealedRowId(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [revealedRowId]);

  useLayoutEffect(follow, [rows, empty, follow]);
  useLayoutEffect(() => {
    if (!list.current) return;
    // Image decode, late diagram layout and reopening the drawer can all change the bottom edge.
    const viewport = list.current.parentElement!;
    const layout = viewport.parentElement!;
    const composer = options.composer;
    const observer = new ResizeObserver((entries) => {
      const composerBox = entries.find((entry) => entry.target === composer)?.borderBoxSize[0];
      if (composerBox)
        layout.style.setProperty("--chat-composer-height", `${composerBox.blockSize}px`);
      follow();
    });
    if (composer) observer.observe(composer, { box: "border-box" });
    observer.observe(list.current);
    observer.observe(viewport);
    return () => {
      observer.disconnect();
      if (composer) layout.style.removeProperty("--chat-composer-height");
    };
  }, [follow, options.composer]);
  return (
    <>
      <div className="chat-feed" ref={list}>
        {rows.length === 0 && empty && <div className="chat-empty">{empty}</div>}
        {groupRows(rows).map((item) =>
          item.kind === "agents" ? (
            <ul
              className="chat-agent-card"
              aria-label="Subagent activity"
              key={item.rows[0]!.id}
              data-entering={enteringIds.has(item.rows[0]!.id) || undefined}
            >
              {item.rows.map((row) => (
                <SubagentRow
                  key={row.id}
                  agent={row.subagent}
                  parentEnded={row.parentEnded}
                  tracking={!!thinking}
                />
              ))}
            </ul>
          ) : item.kind === "row" && item.row.role === "compaction" ? (
            <CompactionDivider
              key={item.row.id}
              row={item.row}
              entering={enteringIds.has(item.row.id)}
            />
          ) : item.kind === "row" ? (
            <Message
              key={item.row.id}
              row={item.row}
              options={options}
              copy={preferences.copy}
              timestamps={preferences.timestamps}
              dayKey={dayKey}
              entering={enteringIds.has(item.row.id)}
              updating={updatingIds.get(item.row.id)}
              actionsVisible={revealedRowId === item.row.id}
              onRevealActions={setRevealedRowId}
              onDismissActions={dismissActions}
            />
          ) : (
            <WorkGroup
              key={item.rows[0]!.id}
              rows={item.rows}
              options={options}
              enteringIds={enteringIds}
              updatingIds={updatingIds}
            />
          ),
        )}
        {thinking && preferences.thinking && (
          <div className="chat-thinking work-wave" role="status">
            <span className="work-bars" aria-hidden="true">
              <i />
              <i />
              <i />
              <i />
              <i />
            </span>
            <span className="chat-thinking-label work-label" key={thinking}>
              {thinking}
            </span>
          </div>
        )}
      </div>
      {!options.onPinnedChange && !pinned && (
        <button type="button" className="chat-jump" aria-label="Jump to latest" onClick={jump}>
          <ArrowDown />
        </button>
      )}
    </>
  );
}

function isFreshRow(createdAt?: string): boolean {
  if (!createdAt) return true;
  const parsed = Date.parse(createdAt);
  return !Number.isFinite(parsed) || Math.abs(Date.now() - parsed) < FRESH_ENTRY_WINDOW_MS;
}

export function mountChatTimeline(container: HTMLElement, options: ChatTimelineOptions = {}) {
  const root = createRoot(container);
  const records = new Map<string, IdentifiedRow>();
  // Rows keep data-entering only briefly, so a later remount (a work row gaining detail) does not
  // replay its entrance animation.
  const enteringIds = new Map<string, ReturnType<typeof setTimeout>>();
  // In-place text updates alternate data-updating ("a" / "b") so CSS restarts a subtle fade
  // without remounting disclosures.
  const updatingIds = new Map<string, { phase: "a" | "b"; timer: ReturnType<typeof setTimeout> }>();
  const lastUpdatePhase = new Map<string, "a" | "b">();
  function clearMotionMarks() {
    for (const timer of enteringIds.values()) clearTimeout(timer);
    enteringIds.clear();
    for (const entry of updatingIds.values()) clearTimeout(entry.timer);
    updatingIds.clear();
    lastUpdatePhase.clear();
  }
  let empty: string | undefined = container.textContent.trim();
  let assistantName = options.assistantName?.trim() || "Kate";
  let effectiveOptions: ChatTimelineOptions = options;
  let serial = 0;
  let pinned = true;
  let thinking: string | undefined;
  let hydrated = false;
  let lastFollowTop = 0;
  let disposed = false;
  let scheduled = false;
  container.classList.add("chat-timeline");

  function follow() {
    if (!pinned || !container.clientHeight) return;
    const bottom = container.scrollHeight - container.clientHeight;
    // The reader can move before the browser delivers a scroll event, even after React
    // queues a reply. Compare with the last followed position before writing scrollTop.
    if (Math.min(lastFollowTop, bottom) - container.scrollTop > 32) {
      setPinned(false);
      return;
    }
    container.scrollTop = bottom;
    lastFollowTop = container.scrollTop;
  }
  function setPinned(next: boolean) {
    if (pinned === next) return;
    pinned = next;
    options.onPinnedChange?.(next);
    if (!options.onPinnedChange) render();
  }
  function jump() {
    lastFollowTop = 0;
    setPinned(true);
    follow();
  }
  function onScroll() {
    if (!container.clientHeight) return;
    const atEnd = container.scrollHeight - container.scrollTop - container.clientHeight <= 32;
    if (atEnd) lastFollowTop = container.scrollTop;
    setPinned(atEnd);
  }
  function render() {
    if (scheduled || disposed) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (disposed) return;
      hydrated = true;
      const rows = Array.from(records.values());
      const enteringSnapshot = new Set(enteringIds.keys());
      const updatingSnapshot = new Map(
        Array.from(updatingIds, ([id, entry]) => [id, entry.phase] as const),
      );
      root.render(
        <Feed
          rows={rows}
          enteringIds={enteringSnapshot}
          updatingIds={updatingSnapshot}
          empty={empty}
          options={effectiveOptions}
          follow={follow}
          jump={jump}
          pinned={pinned}
          thinking={thinking}
        />,
      );
    });
  }
  container.addEventListener("scroll", onScroll, { passive: true });
  render();
  return {
    append(row: ChatTimelineRow) {
      const id = row.id ?? `local:${++serial}`;
      const previous = records.get(id);
      if (hydrated && !previous && isFreshRow(row.createdAt)) {
        enteringIds.set(
          id,
          setTimeout(() => {
            enteringIds.delete(id);
            render();
          }, ENTERING_MARK_MS),
        );
      } else if (hydrated && previous && previous.text !== row.text && !enteringIds.has(id)) {
        const current = updatingIds.get(id);
        if (current) clearTimeout(current.timer);
        const phase: "a" | "b" = lastUpdatePhase.get(id) === "a" ? "b" : "a";
        lastUpdatePhase.set(id, phase);
        updatingIds.set(id, {
          phase,
          timer: setTimeout(() => {
            updatingIds.delete(id);
            render();
          }, UPDATING_MARK_MS),
        });
      }
      records.set(id, { ...row, id });
      if (row.forceScroll) jump();
      render();
    },
    setThinking(label: string | undefined) {
      if (thinking === label) return;
      thinking = label;
      render();
    },
    setAssistantName(name: string) {
      const next = name.trim() || "Kate";
      if (next === assistantName) return;
      assistantName = next;
      effectiveOptions =
        next === (options.assistantName?.trim() || "Kate")
          ? options
          : { ...options, assistantName: next };
      render();
    },
    clear(message?: string) {
      thinking = undefined;
      hydrated = false;
      records.clear();
      clearMotionMarks();
      empty = message;
      lastFollowTop = 0;
      setPinned(true);
      render();
    },
    jumpToLatest: jump,
    destroy() {
      disposed = true;
      clearMotionMarks();
      container.removeEventListener("scroll", onScroll);
      root.unmount();
      container.classList.remove("chat-timeline");
    },
  };
}
