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
  type ReactNode,
} from "react";
import type { SessionCall } from "@overseer/protocol";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { ArrowDown, ChevronRight, Minimize2 } from "lucide-react";
import { CallBar, CallCard, OutsideCallCard } from "./call.tsx";
import { CopyButton } from "./copy-button.tsx";
import {
  calendarDayIndex,
  callTranscript,
  cardId,
  foldText,
  groupRows,
  withCallCards,
  withTimeDividers,
  type ChatTimelineOptions,
  type ChatTimelineRow,
  type Found,
  type IdentifiedRow,
  type OutsideCall,
} from "./model.ts";
import { TimeDividerRow, WorkStatus } from "./parts.tsx";
import { useChatPreferences } from "./preferences.tsx";
import { SubagentRow } from "./subagent.tsx";
import type { Findable } from "./search.tsx";
import "./timeline.css";

export { readOnlyReason, showReadOnlyHistory } from "./read-only-history.ts";
export { libraryRowText, resumeCandidate, sessionRow } from "./session-rows.ts";
export { mountChatPreferences, readChatPreferences } from "./preferences.tsx";

export type { ChatAsset, ChatTimelineOptions, ChatTimelineRow, GithubPreview } from "./model.ts";

const FRESH_ENTRY_WINDOW_MS = 15_000;
// Just past the longest entrance animation (300ms), so expiry never cuts one short.
const ENTERING_MARK_MS = 400;
const UPDATING_MARK_MS = 260;
/** Matches the slide of `.chat-call-view` in timeline.css. */
const CALL_VIEW_LEAVE_MS = 260;
const LONG_PRESS_MS = 350;
const LONG_PRESS_MOVE_LIMIT_PX = 10;
const LONG_PRESS_CLICK_SUPPRESS_MS = 400;

const ChatSearch = lazy(async () => ({ default: (await import("./search.tsx")).ChatSearch }));
const RichText = lazy(async () => ({ default: (await import("./markdown.tsx")).ChatMarkdown }));

export class ChatMarkdown extends Component<ComponentProps<typeof RichText>, { failed: boolean }> {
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
  entering,
  updating,
  actionsVisible,
  found,
  onRevealActions,
  onDismissActions,
}: {
  copy: boolean;
  row: IdentifiedRow;
  options: ChatTimelineOptions;
  entering: boolean;
  updating?: "a" | "b";
  actionsVisible: boolean;
  /** A search led here. */
  found?: boolean;
  onRevealActions: (rowId: string) => void;
  onDismissActions: () => void;
}) {
  const author =
    row.speaker ??
    (row.role === "user"
      ? "You"
      : row.role === "error"
        ? "Error"
        : options.assistantName?.trim() || "Kate");
  const copyMessage = copy && Boolean(row.text);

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
    if (!copyMessage || event.pointerType === "mouse") return;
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
    if (!copyMessage || pressState.current.lastPointerType === "mouse") return;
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
    <div className="chat-prose" dir="auto" data-verbatim={row.verbatim}>
      {row.verbatim ? row.text : <ChatMarkdown row={row} options={options} />}
    </div>
  );

  return (
    <article
      className={`chat-row chat-row--${row.role}`}
      aria-label={author}
      data-row-id={row.id}
      data-entering={entering || undefined}
      data-updating={updating}
      data-actions-visible={actionsVisible || undefined}
      data-copyable={copyMessage || undefined}
      data-found={found || undefined}
      tabIndex={found ? -1 : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={cancelLongPress}
      onPointerLeave={cancelLongPress}
      onContextMenu={handleContextMenu}
      onClick={handleClick}
    >
      {row.speaker && <div className="chat-speaker">{row.speaker}</div>}
      {row.role === "user" ? <div className="chat-bubble">{prose}</div> : prose}
      {copyMessage && (
        <div className="chat-message-meta">
          <CopyButton
            label="Copy message"
            value={() => (row.speaker ? `${row.speaker}: ${row.text}` : row.text)}
          />
        </div>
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
  calls,
  outsideCalls,
  enteringIds,
  updatingIds,
  empty,
  options,
  follower: { follow, jump, settle, shift, show },
  pinned,
  thinking,
  onStage,
  found,
  onOpenCall,
  children,
}: {
  rows: readonly IdentifiedRow[];
  calls: readonly SessionCall[];
  outsideCalls?: readonly OutsideCall[];
  enteringIds: ReadonlySet<string>;
  updatingIds: ReadonlyMap<string, "a" | "b">;
  empty?: string;
  options: ChatTimelineOptions;
  follower: ReturnType<typeof createFollower>;
  pinned: boolean;
  thinking?: string;
  onStage?: boolean;
  found?: Found;
  onOpenCall?: (callId: string) => void;
  children?: ReactNode;
}) {
  const preferences = useChatPreferences();
  const list = useRef<HTMLDivElement>(null);
  const [revealedRowId, setRevealedRowId] = useState<string | null>(null);
  const [, setDayKey] = useState(() => calendarDayIndex(new Date()));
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

  useLayoutEffect(follow, [rows, calls, outsideCalls, empty, follow]);
  useLayoutEffect(() => {
    const row = found && list.current!.querySelector<HTMLElement>("[data-found]");
    if (!row) return;
    show(row, found.terms);
    row.focus({ preventScroll: true });
  }, [found, show]);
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
  const entries = withCallCards(rows, calls, outsideCalls);
  const items = groupRows(preferences.timestamps ? withTimeDividers(entries) : entries);
  const message = (row: IdentifiedRow) => (
    <Message
      key={row.id}
      row={row}
      options={options}
      copy={preferences.copy}
      entering={enteringIds.has(row.id)}
      updating={updatingIds.get(row.id)}
      actionsVisible={revealedRowId === row.id}
      found={found?.id === row.id}
      onRevealActions={setRevealedRowId}
      onDismissActions={dismissActions}
    />
  );
  return (
    <>
      <div className="chat-feed" ref={list}>
        {items.length === 0 && empty && <div className="chat-empty">{empty}</div>}
        {items.map((item) =>
          item.kind === "time" ? (
            <TimeDividerRow key={item.id} divider={item} entering={enteringIds.has(item.id)} />
          ) : item.kind === "call" ? (
            <CallCard
              key={item.id}
              call={item.call}
              answers={item.answers}
              entering={enteringIds.has(item.id)}
              found={found}
              onOpen={(callId) => onOpenCall?.(callId)}
              onRetry={options.onRetryBrief}
              renderRow={message}
              onResized={settle}
              onShifted={shift}
            />
          ) : item.kind === "outside-call" ? (
            <OutsideCallCard
              key={item.id}
              call={item.call}
              told={item.told}
              found={found}
              onOpen={(callId) => onOpenCall?.(callId)}
            />
          ) : item.kind === "agents" ? (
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
            message(item.row)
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
        {thinking && !onStage && <WorkStatus label={thinking} animate={preferences.thinking} />}
      </div>
      {!options.onPinnedChange && !pinned && (
        <button type="button" className="chat-jump" aria-label="Jump to latest" onClick={jump}>
          <ArrowDown />
        </button>
      )}
      {children}
    </>
  );
}

/** Where the first of the words begins in a long message, or the message itself. */
function placeOfWords(row: HTMLElement, terms: readonly string[]): DOMRect {
  const texts = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  while (texts.nextNode())
    if (terms.some((term) => foldText(texts.currentNode.nodeValue!).includes(term)))
      return texts.currentNode.parentElement!.getBoundingClientRect();
  return row.getBoundingClientRect();
}

/** Keeps a scrolled view at its end until the reader leaves it, and again once they return. */
function createFollower(view: HTMLElement, onPinned: () => void, pinned = true) {
  let lastFollowTop = 0;
  /** The place the reader keeps, for as long as the end of the content is the one it was then. */
  let held: { top: number; bottom: number } | undefined;
  function setPinned(next: boolean) {
    if (pinned === next) return;
    pinned = next;
    onPinned();
  }
  function follow() {
    if (!view.clientHeight) return;
    const bottom = view.scrollHeight - view.clientHeight;
    if (!pinned) {
      // Everything fits, so there is no end to go back to.
      if (bottom <= 0) setPinned(true);
      return;
    }
    // The reader can move before the browser delivers a scroll event, even after React
    // queues a reply. Compare with the last followed position before writing scrollTop.
    if (Math.min(lastFollowTop, bottom) - view.scrollTop > 32) {
      setPinned(false);
      return;
    }
    if (bottom === held?.bottom) return;
    held = undefined;
    view.scrollTop = bottom;
    lastFollowTop = view.scrollTop;
  }
  /** Where the reader is now decides, after they scrolled or opened something. */
  function settle() {
    if (!view.clientHeight) return;
    const bottom = view.scrollHeight - view.clientHeight;
    // It was moved to the kept place by itself, so they did not leave the end.
    if (pinned && view.scrollTop === held?.top && bottom === held.bottom) return;
    const atEnd = bottom - view.scrollTop <= 32;
    if (atEnd) lastFollowTop = view.scrollTop;
    setPinned(atEnd);
  }
  function reset() {
    lastFollowTop = 0;
    held = undefined;
    setPinned(true);
  }
  view.addEventListener("scroll", settle, { passive: true });
  return {
    follow,
    settle,
    reset,
    /**
     * Goes with what they read when it moved. Near the end it stays there, too, instead of going on
     * to the end, until the content changes again.
     */
    shift(by: number) {
      view.scrollTop += by;
      lastFollowTop = view.scrollTop;
      held = { top: view.scrollTop, bottom: view.scrollHeight - view.clientHeight };
    },
    /** Brings what a search found to the middle, or the place in it if it is too long for that. */
    show(row: HTMLElement, terms: readonly string[]) {
      const covered = Number.parseFloat(getComputedStyle(view).scrollPaddingBottom) || 0;
      const room = view.clientHeight - covered;
      let place = row.getBoundingClientRect();
      if (place.height > room) place = placeOfWords(row, terms);
      const above = Math.max(16, (room - place.height) / 2);
      view.scrollTop += place.top - view.getBoundingClientRect().top - above;
      held = undefined;
      settle();
    },
    pinned: () => pinned,
    jump() {
      reset();
      follow();
    },
    dispose: () => view.removeEventListener("scroll", settle),
  };
}

function isFreshRow(createdAt?: string): boolean {
  if (!createdAt) return true;
  const parsed = Date.parse(createdAt);
  return !Number.isFinite(parsed) || Math.abs(Date.now() - parsed) < FRESH_ENTRY_WINDOW_MS;
}

export function mountChatTimeline(container: HTMLElement, options: ChatTimelineOptions = {}) {
  const root = createRoot(container);
  const records = new Map<string, IdentifiedRow>();
  const calls = new Map<string, SessionCall>();
  let outsideCalls: readonly OutsideCall[] = [];
  const findCall = (id: string) =>
    calls.get(id) ?? outsideCalls.find(({ callId }) => callId === id);
  /** The call whose transcript covers the chat. The chat stays laid out, so it keeps its place. */
  let opened:
    | {
        callId: string;
        host: HTMLElement;
        bar: HTMLElement;
        scroller: HTMLElement;
        follower: ReturnType<typeof createFollower>;
        /** Set while it slides away. */
        leaving?: ReturnType<typeof setTimeout>;
      }
    | undefined;
  /** Covers the chat with the search. What was searched for stays for the next time. */
  let searching: HTMLElement | undefined;
  let query = "";
  let found: Found | undefined;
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
  let reportedPinned = true;
  let reportedLatest = true;
  let thinking: string | undefined;
  let onStage = false;
  let hydrated = false;
  let disposed = false;
  let scheduled = false;
  container.classList.add("chat-timeline");

  const chat = createFollower(container, reportPinned);
  const reading = () => (opened && !opened.leaving ? opened : undefined);
  const shown = () => reading()?.follower ?? chat;
  /** Whether the newest row is in view. An open transcript shows it only during its call. */
  function atLatest() {
    const reader = reading();
    return !searching && shown().pinned() && !(reader && findCall(reader.callId)?.endedAt);
  }
  /** Also reports going back to the chat from the end of a transcript, which was pinned as well. */
  function reportPinned() {
    const next = shown().pinned();
    const latest = atLatest();
    if (next === reportedPinned && latest === reportedLatest) return;
    reportedPinned = next;
    reportedLatest = latest;
    options.onPinnedChange?.(next);
    if (!options.onPinnedChange) render();
  }
  /** A view in place of the chat, which stays laid out beneath it. */
  function cover(name: string, label: string, close: () => void) {
    const host = document.createElement("section");
    host.className = `chat-timeline chat-call-view ${name}`;
    host.setAttribute("aria-label", label);
    host.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    });
    container.after(host);
    container.inert = true;
    container.dataset.behind = "true";
    return host;
  }
  function uncover() {
    container.inert = false;
    delete container.dataset.behind;
  }
  function openSearch() {
    if (searching) return searching.querySelector("input")?.focus();
    removeCallView();
    found = undefined;
    searching = cover("chat-search", "Search", closeSearch);
    reportPinned();
    render();
  }
  function closeSearch() {
    if (!searching) return;
    if (searching.contains(document.activeElement)) options.searchButton?.focus();
    searching.remove();
    searching = undefined;
    uncover();
    reportPinned();
    render();
  }
  function goTo({ id, call, inTranscript }: Findable, terms: readonly string[]) {
    closeSearch();
    found = { id, terms };
    if (inTranscript) openCall(call!.callId);
    render();
  }
  function openCall(callId: string) {
    const call = findCall(callId);
    if (!call || reading()) return;
    removeCallView();
    const host = cover("", "Call transcript", closeCall);
    const bar = document.createElement("header");
    bar.className = "chat-call-bar";
    const scroller = document.createElement("div");
    scroller.className = "chat-call-scroll";
    scroller.tabIndex = 0;
    host.append(bar, scroller);
    // A call in progress opens at its latest words, a finished one at its beginning.
    const follower = createFollower(scroller, reportPinned, call.endedAt === null);
    opened = { callId, host, bar, scroller, follower };
    reportPinned();
    render();
  }
  function closeCall() {
    const view = reading();
    if (!view) return;
    const hadFocus = view.host.contains(document.activeElement);
    view.host.inert = true;
    view.host.dataset.leaving = "true";
    view.leaving = setTimeout(() => {
      removeCallView();
      render();
    }, CALL_VIEW_LEAVE_MS);
    found = undefined;
    uncover();
    if (hadFocus)
      container
        .querySelector<HTMLElement>(`[data-call-id="${CSS.escape(view.callId)}"] .chat-call-open`)
        ?.focus({ preventScroll: true });
    reportPinned();
  }
  const canSearch = () => Boolean(records.size || calls.size || outsideCalls.length);
  /** For when the call that had the focus is gone. */
  function focusChat() {
    if (options.searchButton && canSearch()) return options.searchButton.focus();
    container.tabIndex = -1;
    container.focus({ preventScroll: true });
  }
  function removeCallView() {
    if (!opened) return;
    clearTimeout(opened.leaving);
    opened.follower.dispose();
    opened.host.remove();
    opened = undefined;
  }
  function render() {
    if (scheduled || disposed) return;
    scheduled = true;
    if (options.searchButton) options.searchButton.hidden = !canSearch();
    queueMicrotask(() => {
      scheduled = false;
      if (disposed) return;
      hydrated = true;
      const rows = Array.from(records.values());
      const cards = Array.from(calls.values());
      const marks = {
        enteringIds: new Set(enteringIds.keys()),
        updatingIds: new Map(Array.from(updatingIds, ([id, entry]) => [id, entry.phase] as const)),
      };
      const call = opened && findCall(opened.callId);
      root.render(
        <Feed
          {...marks}
          rows={rows}
          calls={cards}
          outsideCalls={outsideCalls}
          empty={empty}
          options={effectiveOptions}
          follower={chat}
          pinned={chat.pinned()}
          thinking={thinking}
          onStage={onStage}
          found={reading() ? undefined : found}
          onOpenCall={(callId) => {
            found = undefined;
            openCall(callId);
          }}
        >
          {searching &&
            createPortal(
              <Suspense>
                <ChatSearch
                  rows={rows}
                  calls={cards}
                  outsideCalls={outsideCalls}
                  assistantName={assistantName}
                  lastQuery={query}
                  onQuery={(next) => (query = next)}
                  onChoose={goTo}
                  onClose={closeSearch}
                />
              </Suspense>,
              searching,
            )}
          {opened && call && (
            <>
              {createPortal(
                <CallBar key={opened.callId} call={call} autoFocus={!found} onBack={closeCall} />,
                opened.bar,
              )}
              {createPortal(
                <Feed
                  key={opened.callId}
                  {...marks}
                  rows={"turns" in call ? call.turns : callTranscript(rows, call)}
                  calls={[]}
                  empty={call.endedAt ? "Nothing was said on this call." : "Nothing said yet."}
                  options={{ ...effectiveOptions, composer: undefined, readOnly: true }}
                  follower={opened.follower}
                  pinned={opened.follower.pinned()}
                  found={found}
                />,
                opened.scroller,
              )}
            </>
          )}
        </Feed>,
      );
    });
  }
  function markEntering(id: string) {
    enteringIds.set(
      id,
      setTimeout(() => {
        enteringIds.delete(id);
        render();
      }, ENTERING_MARK_MS),
    );
  }
  options.searchButton?.addEventListener("click", openSearch);
  render();
  return {
    append(row: ChatTimelineRow) {
      const id = row.id ?? `local:${++serial}`;
      const previous = records.get(id);
      if (hydrated && !previous && isFreshRow(row.createdAt)) {
        markEntering(id);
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
      records.set(id, {
        ...row,
        id,
        firstCreatedAt: previous?.firstCreatedAt ?? row.createdAt,
        seenAt: previous?.seenAt ?? Date.now(),
      });
      // What the owner types belongs to the chat, and also to a call that is still going on.
      const typed = row.role === "user" && row.voiceLeg === undefined && !previous;
      const reader = reading();
      if (typed && isFreshRow(row.createdAt)) {
        closeSearch();
        if (reader && findCall(reader.callId)?.endedAt) closeCall();
      }
      if (row.forceScroll) {
        chat.jump();
        shown().jump();
      }
      render();
    },
    /**
     * Shows a voice call as one card in place of its spoken turns, or updates that card. Call it
     * after any `clear()` for that conversation, which forgets its calls.
     */
    setCall(call: SessionCall) {
      if (hydrated && !calls.has(call.callId) && isFreshRow(call.startedAt))
        markEntering(cardId(call));
      calls.set(call.callId, call);
      render();
    },
    /**
     * Shows exactly these calls with other people, which only this screen gets. One that is not
     * among them any more goes at once, also from an open transcript.
     */
    setOutsideCalls(next: readonly OutsideCall[]) {
      const focused = document.activeElement;
      const callId = opened?.host.contains(focused)
        ? opened.callId
        : focused?.closest<HTMLElement>("[data-call-id]")?.dataset.callId;
      outsideCalls = next;
      if (opened && !findCall(opened.callId)) {
        closeCall();
        removeCallView();
      }
      if (callId && !findCall(callId)) focusChat();
      render();
    },
    /** Whether a card still waits for the daemon: for its call to end, or for its brief. */
    awaitingCall: () =>
      Array.from(calls.values()).some((call) => !call.endedAt || call.brief.state === "writing"),
    /**
     * Their voice stopped here. The daemon's own account replaces this once it is reachable, and
     * `briefDue` says that it will be asked for.
     */
    endLiveCalls({ briefDue = false } = {}) {
      for (const call of calls.values())
        if (!call.endedAt)
          calls.set(call.callId, {
            ...call,
            endedAt: new Date().toISOString(),
            ...(briefDue && { brief: { state: "writing" } }),
          });
      render();
    },
    /** The daemon is out of reach, so a brief it still writes has to be asked for again. */
    stopAwaitingBriefs() {
      for (const call of calls.values())
        if (call.brief.state === "writing")
          calls.set(call.callId, { ...call, brief: { state: "missing" } });
      render();
    },
    /** `onStage`: the call stage shows this status, so the transcript does not repeat it. */
    setThinking(label: string | undefined, status: { onStage?: boolean } = {}) {
      const stage = status.onStage ?? false;
      if (thinking === label && onStage === stage) return;
      thinking = label;
      onStage = stage;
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
      onStage = false;
      hydrated = false;
      records.clear();
      calls.clear();
      outsideCalls = [];
      query = "";
      found = undefined;
      closeSearch();
      closeCall();
      removeCallView();
      clearMotionMarks();
      empty = message;
      chat.reset();
      render();
    },
    atLatest,
    search: openSearch,
    jumpToLatest: () => shown().jump(),
    destroy() {
      disposed = true;
      clearMotionMarks();
      chat.dispose();
      removeCallView();
      searching?.remove();
      options.searchButton?.removeEventListener("click", openSearch);
      root.unmount();
      container.classList.remove("chat-timeline");
    },
  };
}
