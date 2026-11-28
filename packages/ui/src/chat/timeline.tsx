import {
  Component,
  lazy,
  memo,
  Suspense,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { createRoot } from "react-dom/client";
import { ArrowDown, Brain, ChevronRight, Minimize2 } from "lucide-react";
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

export { mountChatPreferences } from "./preferences.tsx";

export type { ChatAsset, ChatTimelineOptions, ChatTimelineRow, GithubPreview } from "./model.ts";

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

/** The same divider T3 Code draws where a thread's context was compacted. */
export function CompactionDivider({ row }: { row: IdentifiedRow }) {
  return (
    <div className="chat-compaction" role="separator" aria-label={row.text} data-row-id={row.id}>
      <span className="chat-compaction-rule" />
      <span className="chat-compaction-label">
        <Minimize2 aria-hidden="true" size={12} />
        {row.text}
      </span>
      <span className="chat-compaction-rule" />
    </div>
  );
}

const Message = memo(function Message({
  row,
  options,
  copy,
  timestamps,
}: {
  copy: boolean;
  timestamps: boolean;
  row: IdentifiedRow;
  options: ChatTimelineOptions;
}) {
  const author =
    row.role === "user" ? "You" : row.role === "error" ? "Error" : options.assistantName || "Kate";
  const date = row.createdAt && timestamps ? new Date(row.createdAt) : undefined;
  const copyMessage = copy && Boolean(row.text);
  return (
    <article className={`chat-row chat-row--${row.role}`} aria-label={author} data-row-id={row.id}>
      <div className="chat-prose" dir="auto">
        <ChatMarkdown row={row} options={options} />
      </div>
      {(date || copyMessage) && (
        <footer className="chat-message-meta">
          {copyMessage && <CopyButton label="Copy message" value={() => row.text} />}
          {date && (
            <time dateTime={row.createdAt} title={date.toLocaleString()}>
              {date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
            </time>
          )}
        </footer>
      )}
    </article>
  );
});

function WorkEntry({
  row,
  options,
  onToggle,
}: {
  row: IdentifiedRow;
  options: ChatTimelineOptions;
  onToggle?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  if (!row.detail) return row.text;
  return (
    <details
      className="chat-work-detail"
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
          <div className="chat-prose">
            <ChatMarkdown row={{ ...row, text: row.detail.text }} options={options} />
          </div>
        ) : (
          <pre>
            <code>{row.detail.text}</code>
          </pre>
        ))}
    </details>
  );
}

function WorkGroup({ rows, options }: { rows: IdentifiedRow[]; options: ChatTimelineOptions }) {
  const [expanded, setExpanded] = useState(false);
  const single = rows.length === 1;
  return (
    <details
      className="chat-work"
      data-single={single || undefined}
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
        {rows.map((row) => (
          <li key={row.id}>
            <WorkEntry row={row} options={options} onToggle={single ? setExpanded : undefined} />
          </li>
        ))}
      </ul>
    </details>
  );
}

function Feed({
  rows,
  empty,
  options,
  follow,
  jump,
  pinned,
  thinking,
}: {
  rows: readonly IdentifiedRow[];
  empty?: string;
  options: ChatTimelineOptions;
  follow: () => void;
  jump: () => void;
  pinned: boolean;
  thinking: boolean;
}) {
  const preferences = useChatPreferences();
  const list = useRef<HTMLDivElement>(null);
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
            <ul className="chat-agent-card" aria-label="Subagent activity" key={item.rows[0]!.id}>
              {item.rows.map((row) => (
                <SubagentRow
                  key={row.id}
                  agent={row.subagent}
                  parentEnded={row.parentEnded}
                  tracking={thinking}
                />
              ))}
            </ul>
          ) : item.kind === "row" && item.row.role === "compaction" ? (
            <CompactionDivider key={item.row.id} row={item.row} />
          ) : item.kind === "row" ? (
            <Message
              key={item.row.id}
              row={item.row}
              options={options}
              copy={preferences.copy}
              timestamps={preferences.timestamps}
            />
          ) : (
            <WorkGroup key={item.rows[0]!.id} rows={item.rows} options={options} />
          ),
        )}
        {thinking && preferences.thinking && (
          <div className="chat-thinking" role="status">
            <Brain aria-hidden="true" />
            Thinking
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

export function mountChatTimeline(container: HTMLElement, options: ChatTimelineOptions = {}) {
  const root = createRoot(container);
  const records = new Map<string, IdentifiedRow>();
  let empty: string | undefined = container.textContent.trim();
  let serial = 0;
  let pinned = true;
  let thinking = false;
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
      const rows = Array.from(records.values());
      root.render(
        <Feed
          rows={rows}
          empty={empty}
          options={options}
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
      records.set(id, { ...row, id });
      if (row.forceScroll) jump();
      render();
    },
    setThinking(active: boolean) {
      if (thinking === active) return;
      thinking = active;
      render();
    },
    clear(message?: string) {
      thinking = false;
      records.clear();
      empty = message;
      lastFollowTop = 0;
      setPinned(true);
      render();
    },
    jumpToLatest: jump,
    destroy() {
      disposed = true;
      container.removeEventListener("scroll", onScroll);
      root.unmount();
      container.classList.remove("chat-timeline");
    },
  };
}
