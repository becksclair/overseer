import { cardTexts } from "../card-texts.ts";
import {
  Component,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type { SessionCall } from "@overseer/protocol";
import { createPortal, flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ArrowDown, ChevronRight, Minimize2 } from "lucide-react";
import { ObjectiveLinks } from "../objectives.tsx";
import { CallRecording } from "../call-recording.tsx";
import { CallBar, CallCard, OutsideCallCard } from "./call.tsx";
import { CopyButton } from "./copy-button.tsx";
import {
  calendarDayIndex,
  callTranscript,
  cardId,
  entriesSince,
  foldText,
  groupRows,
  itemKey,
  readable,
  rowTime,
  sendableAgain,
  shownIn,
  showsRow,
  withCallCards,
  withTimeDividers,
  type ChatTimelineOptions,
  type ChatTimelineRow,
  type FeedItem,
  type Found,
  type IdentifiedRow,
  type OutsideCall,
  type SendableAgain,
  type WorkElsewhere,
} from "./model.ts";
import {
  MessageMenu,
  MessageMenuButton,
  messageText,
  type MenuRequest,
  type ReadingVoice,
} from "./message-menu.tsx";
import { MessageTime, OpenElsewhere, TimeDividerRow, WorkStatus } from "./parts.tsx";
import { followDay } from "./day.ts";
import { createPlace } from "./place.ts";
import { useChatPreferences } from "./preferences.tsx";
import { createRange } from "./range.ts";
import { MessageReader, ReadAloudProblem } from "./read-aloud.ts";
import { ReadingPill } from "./reading-pill.tsx";
import { createRecords } from "./records.ts";
import { SubagentRow } from "./subagent.tsx";
import type { Findable } from "./search.tsx";
import { leavesNoFocus } from "../leaving-focus.ts";
import { createTableEdits } from "../table-edits.ts";
import { MessageTranslation, type Reveal } from "./translation.tsx";
import "./timeline.css";

export { mountChatPreferences, readChatPreferences } from "./preferences.tsx";

export { ReadAloudProblem, readAloudProblem, translatorsFor } from "./read-aloud.ts";
export type { ChatAsset, ChatTimelineOptions, ChatTimelineRow, GithubPreview } from "./model.ts";

const FRESH_ENTRY_WINDOW_MS = 15_000;
// Just past the longest entrance animation (300ms), so expiry never cuts one short.
const ENTERING_MARK_MS = 400;
const UPDATING_MARK_MS = 260;
/** Matches the slide of `.chat-call-view` in timeline.css. */
const CALL_VIEW_LEAVE_MS = 260;
/** How many views of messages are laid out beyond what the reader sees, in both directions. */
const VIEWS_AHEAD = 3;
/** Beyond this many items, those far away from the reader are taken out again. */
const MOST_ITEMS = 120;
/** So few items that are not laid out yet are left when older ones are asked for. */
const ITEMS_AHEAD = 40;
/** A view that has not moved for this long is still, also after a flick. */
const STILL_MS = 120;
/** About a line of text. With less of a message in view nobody has seen it. */
const LINE_PX = 24;
const LONG_PRESS_MS = 350;
const LONG_PRESS_MOVE_LIMIT_PX = 10;
/** These have something of their own to do when they are pressed. */
const PRESSED_ITSELF =
  ".chat-message-meta, .chat-translation, button, a, input, textarea, summary, audio, video";
/** React also tells a message of what happens in an opened picture, which covers the whole page. */
const isElsewhere = ({ currentTarget, target }: React.SyntheticEvent) =>
  !currentTarget.contains(target as Node);
const NOTHING_SENDING: ReadonlySet<string> = new Set();
const CHAT_MEDIA = ".chat-timeline :is(audio, video)";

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

function ignore(event: Event) {
  event.preventDefault();
  event.stopPropagation();
}
/** Lifting the finger can still click on what is under it, also in a menu that opened meanwhile. */
function ignoreClickOfThisPress() {
  document.addEventListener("click", ignore, { capture: true, once: true });
  document.addEventListener(
    "pointerdown",
    () => document.removeEventListener("click", ignore, { capture: true }),
    { capture: true, once: true },
  );
}

export const Message = memo(function Message({
  row,
  options,
  copy,
  timed,
  entering,
  updating,
  selecting,
  found,
  again,
  reader,
  reveal,
  onMenu,
}: {
  copy: boolean;
  /** Has the translation of a message. */
  reader?: MessageReader;
  reveal?: Reveal;
  /** This says why a typed request failed, and the request can be sent again. */
  again?: SendableAgain;
  /** Offers the time of the message. */
  timed?: boolean;
  row: IdentifiedRow;
  options: ChatTimelineOptions;
  entering: boolean;
  updating?: "a" | "b";
  /** A finger selects some of the text now, and does not ask for the menu. */
  selecting?: boolean;
  /** A search led here. */
  found?: boolean;
  onMenu: (request: MenuRequest) => void;
}) {
  const author =
    row.speaker ??
    (row.role === "user"
      ? cardTexts(options.language?.()).chat.you
      : row.role === "error"
        ? "Error"
        : options.assistantName?.trim() || "Kate");
  const copyMessage = copy && Boolean(row.text);
  const at = timed ? rowTime(row) : undefined;
  const hasMenu = Boolean(row.text) || rowTime(row) !== undefined;
  const press = useRef<{
    timer?: ReturnType<typeof setTimeout>;
    pointerId?: number;
    x: number;
    y: number;
    type: string;
    /** What was selected before this press, which can select something itself. */
    selected?: string;
  }>({ x: 0, y: 0, type: "mouse" });

  const cancelLongPress = useCallback(() => {
    clearTimeout(press.current.timer);
    press.current.timer = undefined;
    press.current.pointerId = undefined;
  }, []);

  useEffect(() => cancelLongPress, [cancelLongPress]);

  function openByTouch() {
    cancelLongPress();
    const { x, y } = press.current;
    ignoreClickOfThisPress();
    navigator.vibrate?.(10);
    onMenu({ rowId: row.id, x, y, by: "touch" });
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLElement>) {
    cancelLongPress();
    if (isElsewhere(event)) return;
    const { pointerType: type, pointerId, clientX: x, clientY: y, currentTarget } = event;
    const selection = window.getSelection();
    const selected = selection?.containsNode(currentTarget, true) ? selection.toString() : "";
    press.current = { type, x, y, selected };
    const byTouch =
      type !== "mouse" &&
      hasMenu &&
      !selecting &&
      !(event.target as Element).closest(PRESSED_ITSELF);
    // The system would select a word under the menu.
    currentTarget.toggleAttribute("data-touched", byTouch);
    if (!byTouch) return;
    press.current.pointerId = pointerId;
    press.current.timer = setTimeout(openByTouch, LONG_PRESS_MS);
  }

  function handlePointerMove({ pointerId, clientX, clientY }: ReactPointerEvent<HTMLElement>) {
    const { timer, x, y } = press.current;
    if (timer === undefined || press.current.pointerId !== pointerId) return;
    if (Math.hypot(clientX - x, clientY - y) > LONG_PRESS_MOVE_LIMIT_PX) cancelLongPress();
  }

  function handleContextMenu(event: React.MouseEvent<HTMLElement>) {
    if (!hasMenu || selecting || isElsewhere(event)) return;
    // A keyboard has no pointer type, and WebKit does not tell.
    const { pointerType = press.current.type } = event.nativeEvent as PointerEvent;
    if (pointerType && (event.target as Element).closest(PRESSED_ITSELF)) return;
    event.preventDefault();
    if (pointerType && pointerType !== "mouse") {
      if (press.current.pointerId !== undefined) openByTouch();
      return;
    }
    // On a Mac a right click selects the word under it. Only what the owner selected stays.
    const selection = window.getSelection();
    const selected = selection?.toString();
    const isKept = Boolean(selected) && (!pointerType || selected === press.current.selected);
    if (!isKept) selection?.removeAllRanges();
    onMenu({
      rowId: row.id,
      x: event.clientX,
      y: event.clientY,
      by: pointerType ? "mouse" : "button",
      selected: isKept ? selected : undefined,
    });
  }

  const proseOf = (shown: IdentifiedRow) => (
    <div className="chat-prose" dir="auto" data-verbatim={row.verbatim}>
      {row.verbatim ? shown.text : <ChatMarkdown row={shown} options={options} />}
    </div>
  );
  const prose = proseOf(row);

  return (
    <article
      className={`chat-row chat-row--${row.role}`}
      aria-label={author}
      data-row-id={row.id}
      data-entering={entering || undefined}
      data-updating={updating}
      data-selecting={selecting || undefined}
      data-meta={copyMessage || at !== undefined || undefined}
      data-found={found || undefined}
      tabIndex={found ? -1 : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={cancelLongPress}
      onPointerCancel={cancelLongPress}
      onPointerLeave={cancelLongPress}
      onContextMenu={handleContextMenu}
    >
      {row.speaker && <div className="chat-speaker">{row.speaker}</div>}
      {row.role === "user" ? <div className="chat-bubble">{prose}</div> : prose}
      {row.objectives && options.objectives && (
        <ObjectiveLinks source={options.objectives} references={row.objectives} />
      )}
      {again && (
        <div className="chat-send-again">
          {again.checkFirst && <p>{cardTexts(options.language?.()).chat.check}</p>}
          <button type="button" onClick={() => options.onSendAgain?.(again)}>
            {again.checkFirst
              ? cardTexts(options.language?.()).chat.anyway
              : cardTexts(options.language?.()).chat.again}
          </button>
        </div>
      )}
      {hasMenu && (
        <div className="chat-message-meta">
          {copyMessage && (
            <CopyButton
              label={cardTexts(options.language?.()).chat.copyMessage}
              value={() => messageText(row)}
            />
          )}
          {at !== undefined && <MessageTime language={options.language?.()} at={at} />}
          <MessageMenuButton
            language={options.language?.()}
            onOpen={(place) => onMenu({ rowId: row.id, ...place })}
          />
        </div>
      )}
      {reader && reveal && (
        <MessageTranslation rowId={row.id} reader={reader} reveal={reveal}>
          {(text) =>
            // Files that the text does not show stay with the original.
            proseOf({ ...row, text, assets: row.assets?.filter(({ id }) => text.includes(id)) })
          }
        </MessageTranslation>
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
  found,
  enteringIds,
  updatingIds,
}: {
  rows: IdentifiedRow[];
  options: ChatTimelineOptions;
  found: boolean;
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
      data-found={found || undefined}
      tabIndex={found ? -1 : undefined}
      data-entering={groupEntering || undefined}
      open={single || expanded}
      onToggle={(event) => {
        if (!single && event.target === event.currentTarget) setExpanded(event.currentTarget.open);
      }}
    >
      <summary hidden={single}>
        <ChevronRight />
        {cardTexts(options.language?.()).workUpdates(rows.length)}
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
  since = Number.NEGATIVE_INFINITY,
  range,
  older,
  notice,
  elsewhere = [],
  enteringIds,
  updatingIds,
  empty,
  options,
  voice,
  follower: { follow, settle, shift, show, reveal },
  pinned,
  thinking,
  onStage,
  found,
  sending = NOTHING_SENDING,
  onOpenCall,
  onShow,
  onJump,
  onOlder,
  onLaidOut,
  children,
}: {
  rows: readonly IdentifiedRow[];
  calls: readonly SessionCall[];
  outsideCalls?: readonly OutsideCall[];
  since?: number;
  /** Which of the items are laid out. Without it, all of them. */
  range?: ReturnType<typeof createRange<FeedItem>>;
  older?: Older;
  notice?: string;
  elsewhere?: readonly WorkElsewhere[];
  enteringIds: ReadonlySet<string>;
  updatingIds: ReadonlyMap<string, "a" | "b">;
  empty?: string;
  options: ChatTimelineOptions;
  /** Reads messages aloud. */
  voice?: ReadingVoice;
  follower: ReturnType<typeof createFollower>;
  pinned: boolean;
  thinking?: string;
  onStage?: boolean;
  found?: Found;
  /** The failed requests that are on their way from this device to be sent again. */
  sending?: ReadonlySet<string>;
  onOpenCall?: (callId: string) => void;
  /** Goes to a message in the chat. */
  onShow?: (id: string) => void;
  onJump: () => void;
  /** Tries again to read what is older. */
  onOlder?: () => void;
  onLaidOut?: () => void;
  children?: ReactNode;
}) {
  const preferences = useChatPreferences();
  const list = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<MenuRequest & { key: number }>();
  /** Another menu, also when the last one is still closing. */
  const openMenu = useCallback(
    (request: MenuRequest) => setMenu((last) => ({ ...request, key: (last?.key ?? 0) + 1 })),
    [],
  );
  const menuRow = menu && rows.find(({ id }) => id === menu.rowId);
  // Its message is gone.
  if (menu && !menuRow) setMenu(undefined);
  const [selectingId, setSelectingId] = useState<string>();
  const [dayKey, setDayKey] = useState(() => calendarDayIndex(new Date()));

  useEffect(() => followDay(setDayKey), []);

  useEffect(() => {
    if (selectingId === undefined) return;
    const row = list.current!.querySelector(`[data-row-id="${CSS.escape(selectingId)}"]`);
    const prose = row?.querySelector(".chat-prose");
    if (!prose) return setSelectingId(undefined);
    const selection = window.getSelection();
    selection?.selectAllChildren(prose);
    const done = (event: Event) => {
      const stays =
        event instanceof KeyboardEvent
          ? event.key !== "Escape"
          : // The click that chose this in the menu arrives here as well.
            row!.contains(event.target as Node) || (event.target as Element).closest(".chat-menu");
      if (stays) return;
      selection?.removeAllRanges();
      setSelectingId(undefined);
    };
    document.addEventListener("click", done);
    document.addEventListener("keydown", done);
    return () => {
      document.removeEventListener("click", done);
      document.removeEventListener("keydown", done);
    };
  }, [selectingId]);

  // The range changes without any of the rows, so this looks after every render.
  useLayoutEffect(() => {
    follow();
    onLaidOut?.();
  });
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
    const layout = viewport.closest<HTMLElement>(".chat-drawer") ?? viewport.parentElement!;
    const composer = options.composer;
    const observer = new ResizeObserver((entries) => {
      const composerBox = entries.find((entry) => entry.target === composer)?.borderBoxSize[0];
      if (composerBox)
        layout.style.setProperty("--chat-composer-height", `${composerBox.blockSize}px`);
      follow();
      onLaidOut?.();
    });
    if (composer) observer.observe(composer, { box: "border-box" });
    observer.observe(list.current, { box: "border-box" });
    observer.observe(viewport);
    return () => {
      observer.disconnect();
      if (composer) layout.style.removeProperty("--chat-composer-height");
    };
  }, [follow, onLaidOut, options.composer]);
  // A long conversation takes a while to put in order, and scrolling through it changes nothing.
  const all = useMemo(() => {
    const entries = entriesSince(withCallCards(rows, calls, outsideCalls), since);
    return groupRows(preferences.timestamps ? withTimeDividers(entries) : entries);
  }, [rows, calls, outsideCalls, since, preferences.timestamps, dayKey]);
  const items = range ? range.apply(all, !pinned, MOST_ITEMS) : all;
  const atEnd = !range || range.reachesEnd();
  const isEmpty = items.length === 0 && elsewhere.length === 0;
  const offered =
    options.readOnly || !options.onSendAgain ? undefined : sendableAgain(rows, sending);
  const message = (row: IdentifiedRow) => (
    <Message
      key={row.id}
      row={row}
      options={options}
      copy={preferences.copy}
      timed={preferences.timestamps}
      entering={enteringIds.has(row.id)}
      updating={updatingIds.get(row.id)}
      selecting={selectingId === row.id}
      found={found?.id === row.id}
      again={offered?.get(row.id)}
      reader={voice?.reader}
      reveal={reveal}
      onMenu={openMenu}
    />
  );
  return (
    <>
      <div className="chat-feed" ref={list}>
        {range && (
          <div className="chat-older" hidden={!older || isEmpty}>
            {older === "failed" ? (
              <>
                <span role="status">{cardTexts(options.language?.()).chat.noOlder}</span>
                <button type="button" onClick={onOlder}>
                  {cardTexts(options.language?.()).chat.retry}
                </button>
              </>
            ) : (
              cardTexts(options.language?.()).chat.older
            )}
          </div>
        )}
        {isEmpty && (notice || empty) && (
          <div className="chat-empty" role={notice ? "status" : undefined}>
            {notice || empty}
          </div>
        )}
        {items.map((item) =>
          item.kind === "time" ? (
            <TimeDividerRow
              language={options.language?.()}
              key={item.id}
              divider={item}
              entering={enteringIds.has(item.id)}
            />
          ) : item.kind === "call" ? (
            <CallCard
              key={item.id}
              call={item.call}
              requests={item.requests}
              entering={enteringIds.has(item.id)}
              found={found}
              onOpen={(callId) => onOpenCall?.(callId)}
              onRetry={options.onRetryBrief}
              renderRow={message}
              onShow={(id) => onShow?.(id)}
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
              found={item.rows.some(({ id }) => id === found?.id)}
              enteringIds={enteringIds}
              updatingIds={updatingIds}
            />
          ),
        )}
        {atEnd && elsewhere.length > 0 && (
          <OpenElsewhere language={options.language?.()} work={elsewhere} />
        )}
        {atEnd && thinking && !onStage && (
          <WorkStatus label={thinking} animate={preferences.thinking} />
        )}
        {atEnd && !isEmpty && notice && (
          <p className="chat-notice" role="status">
            {notice}
          </p>
        )}
      </div>
      {!options.onPinnedChange && !pinned && (
        <button
          type="button"
          className="chat-jump"
          aria-label={cardTexts(options.language?.()).chat.jump}
          onClick={onJump}
        >
          <ArrowDown />
        </button>
      )}
      {menu && menuRow && (
        <MessageMenu
          language={options.language?.()}
          key={menu.key}
          request={menu}
          row={menuRow}
          voice={voice}
          onOpenChange={options.onMenuOpen}
          onSelectText={setSelectingId}
          onClosed={() => setMenu((current) => (current === menu ? undefined : current))}
        />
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
function createFollower(
  view: HTMLElement,
  onPinned: () => void,
  pinned = true,
  {
    place: kept,
    reachesEnd = () => true,
  }: {
    /** Keeps what the reader sees while they are not at the end. */
    place?: ReturnType<typeof createPlace>;
    /** Whether the newest items are laid out. */
    reachesEnd?: () => boolean;
  } = {},
) {
  let lastFollowTop = 0;
  /** The place the reader keeps, for as long as the end of the content is the one it was then. */
  let held: { top: number; bottom: number } | undefined;
  /** It goes along with a panel that grows, for as long as the reader stays where that put them. */
  let revealing: { panel: HTMLElement; top: number } | undefined;
  let revealed: string | undefined;
  function setPinned(next: boolean) {
    if (next) kept?.forget();
    else kept?.remember();
    if (pinned === next) return;
    pinned = next;
    onPinned();
  }
  function follow() {
    if (!view.clientHeight || goAlong()) return;
    const bottom = view.scrollHeight - view.clientHeight;
    if (!pinned) {
      // Everything fits, so there is no end to go back to.
      if (bottom <= 0 && reachesEnd()) setPinned(true);
      else if (kept?.restore()) lastFollowTop = view.scrollTop;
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
  /** Shows all of the panel, or what fits from its beginning. Says whether it still grows. */
  function goAlong() {
    if (!revealing) return false;
    const { panel, top } = revealing;
    if (!panel.isConnected || Math.abs(view.scrollTop - top) > 2) {
      revealing = undefined;
      settle();
      return false;
    }
    const area = view.getBoundingClientRect();
    const place = panel.getBoundingClientRect();
    // The pill is over the top of the chat, and the composer over its end.
    const over = Number.parseFloat(getComputedStyle(panel).scrollMarginTop) || 0;
    const under = Number.parseFloat(getComputedStyle(view).scrollPaddingBottom) || 0;
    const above = place.top - area.top - over;
    const below = place.bottom - area.bottom + under;
    view.scrollTop += above < 0 ? above : Math.max(0, Math.min(above, below));
    revealing.top = view.scrollTop;
    settle();
    if (panel.ariaBusy !== "true") revealing = undefined;
    return true;
  }
  /** Where the reader is now decides, after they scrolled or opened something. */
  function settle() {
    if (!view.clientHeight) return;
    const bottom = view.scrollHeight - view.clientHeight;
    // It was moved to the kept place by itself, so they did not leave the end.
    if (pinned && view.scrollTop === held?.top && bottom === held.bottom) return;
    const atEnd = bottom - view.scrollTop <= 32 && reachesEnd();
    if (atEnd) lastFollowTop = view.scrollTop;
    setPinned(atEnd);
  }
  /** The end moves away by itself while the window gets smaller. Only going up leaves it. */
  function onScroll() {
    if (!pinned || view.scrollTop < lastFollowTop) settle();
  }
  function reset() {
    lastFollowTop = 0;
    held = undefined;
    setPinned(true);
  }
  view.addEventListener("scroll", onScroll, { passive: true });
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
      if (!pinned) kept?.remember();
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
    reveal(panel: HTMLElement, id: string) {
      if (revealed !== id) revealing = { panel, top: view.scrollTop };
      revealed = id;
      follow();
    },
    pinned: () => pinned,
    jump() {
      reset();
      follow();
    },
    dispose: () => view.removeEventListener("scroll", onScroll),
  };
}

/** What is older than the rows that are here: more to ask for, being read, or out of reach. */
type Older = "more" | "reading" | "failed";

function isFreshRow(createdAt?: string): boolean {
  if (!createdAt) return true;
  const parsed = Date.parse(createdAt);
  return !Number.isFinite(parsed) || Math.abs(Date.now() - parsed) < FRESH_ENTRY_WINDOW_MS;
}

/** Closing a view by hand also returns a focus that is nowhere, as after a tap in WebKit. */
function returnsFocus(view: Element, byHand: boolean) {
  return byHand ? leavesNoFocus(view) : view.contains(document.activeElement);
}

export function mountChatTimeline(container: HTMLElement, options: ChatTimelineOptions = {}) {
  const root = createRoot(container);
  const records = createRecords();
  const calls = new Map<string, SessionCall>();
  /** The same array until a call changes. */
  let cards: readonly SessionCall[] | undefined;
  function putCall(call: SessionCall) {
    calls.set(call.callId, call);
    cards = undefined;
  }
  /** The leg of each call, where it is known. */
  const callLegs = new Map<string, string | undefined>();
  /** The leg this device writes to. Without one, all that is shown is its own. */
  let ownLeg: string | undefined;
  const isOwn = (sessionId: string | undefined) =>
    ownLeg === undefined || sessionId === undefined || sessionId === ownLeg;
  /** Everything later than this is here. */
  let since = Number.NEGATIVE_INFINITY;
  let older: Older | undefined;
  let notice: string | undefined;
  let elsewhere: readonly WorkElsewhere[] = [];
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
  const tableEdits = createTableEdits({ onLost: options.onLostTable });
  const baseOptions: ChatTimelineOptions = {
    ...options,
    tableEdits,
    writesTo: isOwn,
    onRetryBrief:
      options.onRetryBrief && ((callId) => options.onRetryBrief!(callId, callLegs.get(callId))),
  };
  let effectiveOptions = baseOptions;
  const { readAloud } = options;
  const messageReader =
    readAloud &&
    new MessageReader(
      async (request) => {
        // A call can begin after the menu was opened.
        const why = request.stop ? undefined : readAloud.blocked?.();
        if (why) throw new ReadAloudProblem(why, true);
        return readAloud.request(request);
      },
      undefined,
      options.language,
    );
  const voice: ReadingVoice | undefined = messageReader && {
    reader: messageReader,
    blocked: (row) =>
      (row.sessionId ?? ownLeg) === undefined
        ? cardTexts(options.language?.()).chat.offline
        : readAloud.blocked?.(),
    translators: (row) => readAloud.translators?.(row.sessionId ?? ownLeg) ?? [],
    start({ id: rowId, sessionId = ownLeg!, text, verbatim, assets }, translator) {
      for (const media of document.querySelectorAll<HTMLMediaElement>(CHAT_MEDIA)) media.pause();
      const hasFiles = Boolean(assets?.length);
      messageReader.start({ rowId, sessionId, text, verbatim, hasFiles, translator });
    },
  };
  const readingHost = messageReader && document.createElement("div");
  const onMediaPlay = ({ target }: Event) => {
    if (target instanceof HTMLMediaElement && target.matches(CHAT_MEDIA) && !target.muted)
      messageReader?.stop();
  };
  if (readingHost) {
    // Over the chat and over a transcript, because the message can be out of view by now.
    readingHost.className = "chat-reading-host";
    container.after(readingHost);
    document.addEventListener("play", onMediaPlay, { capture: true });
  }
  let serial = 0;
  let reportedPinned = true;
  let reportedLatest = true;
  let thinking: string | undefined;
  let repeating = NOTHING_SENDING;
  let onStage = false;
  let hydrated = false;
  let disposed = false;
  let scheduled = false;
  container.classList.add("chat-timeline");

  const range = createRange<FeedItem>(itemKey);
  /** The items that are laid out, after the line about what is older. */
  const laidOut = () =>
    Array.from(container.querySelector(".chat-feed")?.children ?? []).slice(
      1,
      1 + range.shown().length,
    );
  const place = createPlace(container, () => ({
    elements: laidOut(),
    keys: range.shown().map(itemKey),
  }));
  const chat = createFollower(container, reportPinned, true, {
    place,
    reachesEnd: range.reachesEnd,
  });
  let movedAt = Number.NEGATIVE_INFINITY;
  let filling: ReturnType<typeof setTimeout> | undefined;
  const onScroll = () => {
    movedAt = performance.now();
    fill();
    options.onMoved?.();
  };
  container.addEventListener("scroll", onScroll, { passive: true });
  /**
   * Moving the view stops a flick in WebKit, so older items wait until it is still. They cannot
   * wait once the reader is about to reach the top.
   */
  function untilStill(): number {
    if (CSS.supports("overflow-anchor", "none") || container.scrollTop < container.clientHeight)
      return 0;
    return movedAt + STILL_MS - performance.now();
  }
  /** Lays out more items before the reader gets to them, and takes far ones out again. */
  function fill() {
    if (disposed || filling !== undefined || !hydrated || !container.clientHeight) return;
    if (!searching && older === "more" && range.above() < ITEMS_AHEAD) options.onOlder?.(false);
    const ahead = VIEWS_AHEAD * container.clientHeight;
    const above = container.scrollTop;
    const below = container.scrollHeight - container.clientHeight - above;
    const { top, bottom } = container.getBoundingClientRect();
    const elements = laidOut();
    const spare = elements.length - MOST_ITEMS;
    if (spare > 0 && chat.pinned()) {
      range.reset();
      return paint();
    }
    /** Too many of these are laid out, counted from the end that is far away. */
    const far = (isFar: (element: Element) => boolean, from: readonly Element[]) =>
      Math.max(
        0,
        Math.min(
          spare,
          from.findIndex((element) => !isFar(element)),
        ),
      );
    if (above < ahead && range.above()) {
      const wait = untilStill();
      if (wait > 0) {
        filling = setTimeout(() => {
          filling = undefined;
          fill();
        }, wait);
        return;
      }
      const under = bottom + 2 * ahead;
      range.older(
        far((element) => element.getBoundingClientRect().top > under, elements.toReversed()),
      );
      paint();
    } else if (below < ahead && !range.reachesEnd()) {
      const over = top - 2 * ahead;
      range.newer(far((element) => element.getBoundingClientRect().bottom < over, elements));
      paint();
    }
  }
  /** Shows the newest items again, wherever the reader is. */
  function jump() {
    range.reset();
    paint();
    chat.jump();
  }
  const reading = () => (opened && !opened.leaving ? opened : undefined);
  const shown = () => reading()?.follower ?? chat;
  /** Whether the newest row is in view. An open transcript shows it only during its call. */
  function atLatest() {
    const reader = reading();
    return !searching && shown().pinned() && !(reader && findCall(reader.callId)?.endedAt);
  }
  /** Whether they can read some of the newest message, such as the beginning of a long one. */
  function showsNewest() {
    const newest = range.reachesEnd() && laidOut().at(-1)?.getBoundingClientRect();
    if (!newest) return false;
    const view = container.getBoundingClientRect();
    const covered = Number.parseFloat(getComputedStyle(container).scrollPaddingBottom) || 0;
    const visible = Math.min(newest.bottom, view.bottom - covered) - Math.max(newest.top, view.top);
    return visible >= Math.min(LINE_PX, newest.height);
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
    searching = cover("chat-search", "Search", leaveSearch);
    reportPinned();
    render();
  }
  const leaveSearch = () => closeSearch(true);
  function closeSearch(byHand = false) {
    if (!searching) return;
    if (returnsFocus(searching, byHand)) options.searchButton?.focus();
    searching.remove();
    searching = undefined;
    uncover();
    reportPinned();
    render();
  }
  function visiblePlace(row: IdentifiedRow) {
    cards ??= Array.from(calls.values());
    return shownIn(entriesSince(withCallCards(records.rows(), cards, outsideCalls), since), row);
  }
  function goTo({ id, call, inTranscript }: Findable, terms: readonly string[]) {
    leaveSearch();
    found = { id, terms };
    if (inTranscript) openCall(call!.callId);
    else range.around((item) => showsRow(item, id));
    render();
  }
  /** Goes to a row, or to the call it was part of. Returns whether the chat shows it. */
  function show(id: string, { openTranscript = false } = {}): boolean {
    const row = records.get(id);
    if (!row) return false;
    const at = visiblePlace(row);
    if (at === undefined) return false;
    closeSearch();
    closeCall();
    if (openTranscript && at !== id) {
      const call = cards?.find((candidate) => cardId(candidate) === at);
      if (call) {
        goTo({ id, source: row, call, inTranscript: true }, []);
        return true;
      }
    }
    range.around((item) => showsRow(item, at));
    found = { id: at, terms: [] };
    render();
    return true;
  }
  /** A search reads the whole conversation, one page after the other. */
  function readForSearch() {
    if (searching && query.trim() && older === "more") options.onOlder?.(true);
  }
  function openCall(callId: string) {
    const call = findCall(callId);
    if (!call || reading()) return;
    removeCallView();
    const host = cover("", "Call transcript", leaveCall);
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
  const leaveCall = () => closeCall(true);
  function closeCall(byHand = false) {
    const view = reading();
    if (!view) return;
    const isLost = returnsFocus(view.host, byHand);
    view.host.inert = true;
    view.host.dataset.leaving = "true";
    view.leaving = setTimeout(() => {
      removeCallView();
      render();
    }, CALL_VIEW_LEAVE_MS);
    found = undefined;
    uncover();
    if (isLost)
      container
        .querySelector<HTMLElement>(`[data-call-id="${CSS.escape(view.callId)}"] .chat-call-open`)
        ?.focus({ preventScroll: true });
    reportPinned();
  }
  const canSearch = () => Boolean(records.size() || calls.size || outsideCalls.length);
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
  /** Nothing can be read in a transcript whose call was deleted, so the chat is back at once. */
  function leaveGoneCall() {
    if (!opened || findCall(opened.callId)) return;
    const hadFocus = opened.host.contains(document.activeElement);
    closeCall();
    removeCallView();
    if (hadFocus) focusChat();
  }
  function render() {
    if (scheduled || disposed) return;
    scheduled = true;
    queueMicrotask(() => {
      if (scheduled) draw();
    });
  }
  /** Shows at once what a scrolling reader needs next. */
  function paint() {
    flushSync(draw);
  }
  function draw() {
    scheduled = false;
    if (disposed) return;
    hydrated = true;
    if (options.searchButton) options.searchButton.hidden = !canSearch();
    leaveGoneCall();
    tableEdits.release(
      ({ rowId, sessionId, at = since }) =>
        !isOwn(sessionId) || (at > since && records.get(rowId!) === undefined),
    );
    const rows = records.rows();
    cards ??= Array.from(calls.values());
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
        since={since}
        range={range}
        older={older}
        notice={notice}
        elsewhere={elsewhere}
        empty={empty}
        options={effectiveOptions}
        voice={voice}
        follower={chat}
        pinned={chat.pinned()}
        onJump={jump}
        onOlder={() => options.onOlder?.(false)}
        onLaidOut={onLaidOut}
        thinking={thinking}
        sending={repeating}
        onStage={onStage}
        found={reading() ? undefined : found}
        onOpenCall={(callId) => {
          found = undefined;
          openCall(callId);
        }}
        onShow={show}
      >
        {readingHost && createPortal(<ReadingPill reader={messageReader!} />, readingHost)}
        {searching &&
          createPortal(
            <Suspense>
              <ChatSearch
                rows={rows}
                calls={cards}
                outsideCalls={outsideCalls}
                since={since}
                earlier={older === "failed" ? "failed" : older && "reading"}
                assistantName={assistantName}
                lastQuery={query}
                onQuery={(next) => {
                  query = next;
                  readForSearch();
                }}
                onChoose={goTo}
                onRetry={() => options.onOlder?.(true)}
                onClose={leaveSearch}
              />
            </Suspense>,
            searching,
          )}
        {opened && call && (
          <>
            {createPortal(
              <>
                <CallBar key={opened.callId} call={call} autoFocus={!found} onBack={leaveCall} />
                {"turns" in call && call.callSessionId && options.recording && (
                  <CallRecording
                    key={call.callSessionId}
                    session={call.callSessionId}
                    api={options.recording}
                  />
                )}
              </>,
              opened.bar,
            )}
            {createPortal(
              <Feed
                key={opened.callId}
                {...marks}
                rows={
                  "turns" in call
                    ? call.turns
                    : callTranscript(rows, call, callLegs.get(call.callId))
                }
                calls={[]}
                empty={
                  call.endedAt
                    ? cardTexts(options.language?.()).chat.empty
                    : cardTexts(options.language?.()).chat.yet
                }
                options={{ ...effectiveOptions, composer: undefined, readOnly: true }}
                voice={voice}
                follower={opened.follower}
                pinned={opened.follower.pinned()}
                onJump={opened.follower.jump}
                found={found}
              />,
              opened.scroller,
            )}
          </>
        )}
      </Feed>,
    );
  }
  let nextFill: number | undefined;
  /** Goes on with the next frame, unless the reader is about to see the end of what is laid out. */
  function onLaidOut() {
    if (container.scrollTop < container.clientHeight && range.above()) return queueMicrotask(fill);
    nextFill ??= requestAnimationFrame(() => {
      nextFill = undefined;
      fill();
    });
  }
  /** Every row looks at the options again, for example whether its table can be edited now. */
  function applyOptions() {
    effectiveOptions =
      assistantName === (options.assistantName?.trim() || "Kate")
        ? { ...baseOptions }
        : { ...baseOptions, assistantName };
    render();
  }
  /** When the first row that the reader sees in the chat was said, unless they are at its end. */
  function topSince(): number | undefined {
    const key = chat.pinned() ? undefined : place.first();
    const item = range.shown().find((candidate) => itemKey(candidate) === key);
    if (!item) return;
    if (item.kind === "time") return item.at;
    if ("call" in item) return Date.parse(item.call.startedAt);
    const row = item.kind === "row" ? item.row : item.rows[0]!;
    return Date.parse(row.firstCreatedAt ?? "") || row.seenAt;
  }
  const ownCalls = () =>
    Array.from(calls.values()).filter(({ callId }) => isOwn(callLegs.get(callId)));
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
    snapshot: records.snapshot,
    restoreRows: records.restore,
    append(row: ChatTimelineRow) {
      const id = row.id ?? `local:${++serial}`;
      const previous = records.add({ ...row, id });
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
      // What the owner types here belongs to the chat, and also to a call that is still going on.
      const typed =
        row.role === "user" && row.voiceLeg === undefined && !previous && isOwn(row.sessionId);
      const reader = reading();
      if (typed && isFreshRow(row.createdAt)) {
        closeSearch();
        if (reader && findCall(reader.callId)?.endedAt) closeCall();
      }
      if (row.forceScroll) {
        range.reset();
        chat.jump();
        shown().jump();
      }
      render();
    },
    /**
     * Adds a part of the history, in any order and also if some of it is here already. What is not
     * later than `through` waits until older parts have come, because they can go in between.
     */
    addHistory(
      rows: readonly (ChatTimelineRow & { id: string })[],
      added: readonly { sessionId: string; call: SessionCall }[],
      through: number,
    ) {
      for (const row of rows) records.add(row);
      for (const { sessionId, call } of added) {
        callLegs.set(call.callId, sessionId);
        putCall(call);
      }
      since = through;
      render();
    },
    /**
     * Whether there is something older than what is here. `onOlder` asks for it, and is not called
     * again before this says `more` once more.
     */
    setOlder(next: Older | undefined) {
      older = next;
      render();
      readForSearch();
    },
    /** Forgets what was shown, for the same conversation read anew. The reader stays in place. */
    forget() {
      messageReader?.stop();
      messageReader?.hideTranslation();
      records.clear();
      calls.clear();
      cards = undefined;
      callLegs.clear();
      since = Number.NEGATIVE_INFINITY;
      clearMotionMarks();
      render();
    },
    /** The leg this device writes to, or a new account of where the others are. */
    setLegs(own: string | undefined) {
      ownLeg = own;
      applyOptions();
    },
    /** What the chat says about itself, like that it is loading or out of reach. */
    setNotice(text: string | undefined, offline = false) {
      if (notice === text) return;
      notice = text;
      baseOptions.offline = offline;
      applyOptions();
    },
    /** What runs or waits on legs that other devices hold. */
    setElsewhere(work: readonly WorkElsewhere[]) {
      if (!elsewhere.length && !work.length) return;
      elsewhere = work;
      render();
    },
    hasCall: (callId: string) => calls.has(callId),
    /**
     * When the row at the top of the view was said, unless the reader is at the end. A transcript
     * they read can be of a call that is further back than the chat behind it.
     */
    readingSince(): number | undefined {
      const reader = reading();
      const call = reader && findCall(reader.callId);
      return call ? Math.min(Date.parse(call.startedAt), topSince() ?? Infinity) : topSince();
    },
    show,
    objectiveMessage(id: string, eventId?: string) {
      // A newer update can mention the same objective while the original question still waits.
      const question = readable(records.rows()).findLast(
        (row) =>
          row.role === "assistant" &&
          (eventId ? row.id === eventId : row.objectives?.some((ref) => ref.id === id)),
      );
      // Open requests arrive with the newest page, even when their messages are still further back.
      return question && visiblePlace(question) !== undefined ? question.id : undefined;
    },
    /** The row that an event of a leg made, or else the one closest to that time. */
    rowAt(said: Parameters<typeof records.at>[0]) {
      const ids = new Set(readable(records.rows()).map(({ id }) => id));
      return records.at(said, (id) => ids.has(id));
    },
    /**
     * Shows a voice call as one card in place of its spoken turns, or updates that card. Call it
     * after any `clear()` for that conversation, which forgets its calls.
     */
    setCall(call: SessionCall, sessionId?: string) {
      if (hydrated && !calls.has(call.callId) && isFreshRow(call.startedAt))
        markEntering(cardId(call));
      putCall(call);
      callLegs.set(call.callId, sessionId ?? callLegs.get(call.callId));
      render();
    },
    /**
     * Shows exactly these calls with other people, which only this screen gets. One that is not
     * among them any more goes at once, also from an open transcript.
     */
    setOutsideCalls(next: readonly OutsideCall[]) {
      const callId = document.activeElement?.closest<HTMLElement>("[data-call-id]")?.dataset.callId;
      outsideCalls = next;
      leaveGoneCall();
      if (callId && !findCall(callId)) focusChat();
      render();
    },
    /** Whether a card of this device still waits for its call to end or for its brief. */
    awaitingCall: () => ownCalls().some((call) => !call.endedAt || call.brief.state === "writing"),
    /**
     * Their voice stopped here. The daemon's own account replaces this once it is reachable, and
     * `briefDue` says that it will be asked for.
     */
    endLiveCalls({ briefDue = false } = {}) {
      for (const call of ownCalls())
        if (!call.endedAt)
          putCall({
            ...call,
            endedAt: new Date().toISOString(),
            ...(briefDue && { brief: { state: "writing" } }),
          });
      render();
    },
    /** The daemon is out of reach, so a brief it still writes has to be asked for again. */
    stopAwaitingBriefs() {
      for (const call of ownCalls())
        if (call.brief.state === "writing") putCall({ ...call, brief: { state: "missing" } });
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
    /** The failed requests that are on their way from this device to be sent again. */
    sendingAgain(taskIds: ReadonlySet<string>) {
      if (!taskIds.size && !repeating.size) return;
      repeating = taskIds;
      render();
    },
    setAssistantName(name: string) {
      const next = name.trim() || "Kate";
      if (next === assistantName) return;
      assistantName = next;
      applyOptions();
    },
    /** Ends reading aloud, for example because a call begins. */
    stopReading: () => messageReader?.stop(),
    /** Puts a translation away, because the owner left the chat. */
    hideTranslation: () => messageReader?.hideTranslation(),
    clear(message?: string) {
      messageReader?.stop();
      messageReader?.hideTranslation();
      thinking = undefined;
      onStage = false;
      hydrated = false;
      records.clear();
      calls.clear();
      cards = undefined;
      callLegs.clear();
      range.reset();
      since = Number.NEGATIVE_INFINITY;
      older = undefined;
      notice = undefined;
      elsewhere = [];
      outsideCalls = [];
      query = "";
      found = undefined;
      closeSearch();
      closeCall();
      removeCallView();
      clearMotionMarks();
      tableEdits.clear();
      empty = message;
      chat.reset();
      render();
    },
    /**
     * Whether the newest message is in view. Of a long one that is also its beginning, away from
     * the end of the chat.
     */
    isRead: () => atLatest() || (!searching && !reading() && showsNewest()),
    search: openSearch,
    jumpToLatest: () => (reading() ? shown().jump() : jump()),
    destroy() {
      disposed = true;
      messageReader?.stop();
      if (readingHost) {
        readingHost.remove();
        document.removeEventListener("play", onMediaPlay, { capture: true });
      }
      clearMotionMarks();
      clearTimeout(filling);
      if (nextFill !== undefined) cancelAnimationFrame(nextFill);
      container.removeEventListener("scroll", onScroll);
      chat.dispose();
      removeCallView();
      searching?.remove();
      options.searchButton?.removeEventListener("click", openSearch);
      root.unmount();
      container.classList.remove("chat-timeline");
    },
  };
}
