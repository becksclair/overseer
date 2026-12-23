import type { OperatorSubagent } from "@overseer/protocol";

export function activeSubagent(agent: OperatorSubagent) {
  return agent.status === "pending" || agent.status === "running" || agent.status === "waiting";
}

export interface ChatAsset {
  id: string;
  kind: "image" | "audio" | "video" | "html" | "file";
  title: string;
  mime?: string;
  height?: number;
}

export interface ChatTimelineRow {
  id?: string;
  /** `compaction` is a divider: the voice call's context was compacted at this point. */
  role: "user" | "assistant" | "activity" | "error" | "compaction";
  text: string;
  taskId?: string;
  createdAt?: string;
  subagent?: OperatorSubagent;
  parentEnded?: boolean;
  forceScroll?: boolean;
  detail?: { kind: "command" | "diff" | "plan"; text: string };
  assets?: readonly ChatAsset[];
}

/** A voice call the app saw connect. The timeline draws one divider for it and never infers one. */
export interface ChatCallStart {
  id: string;
  startedAt: string;
}

export interface GithubPreview {
  kind: "issue" | "pull";
  title: string;
  state: "open" | "closed" | "merged" | "draft";
  author: string;
  authorName?: string;
  avatarUrl?: string;
  createdAt: string;
}

export interface ChatTimelineOptions {
  apparition?: (
    input: import("@overseer/protocol").ApparitionRequest,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  githubPreview?: (href: string) => Promise<GithubPreview | null>;
  resolveAssetUrl?: (id: string) => string;
  downloadAsset?: (asset: ChatAsset) => void;
  openLink?: (url: string) => void;
  composer?: HTMLElement;
  onPinnedChange?: (pinned: boolean) => void;
  /** Submit an edited `editable-table` card back into the conversation. */
  onSubmitEditableTable?: (markdown: string) => void | Promise<void>;
  assistantName?: string;
}

export type IdentifiedRow = ChatTimelineRow & {
  id: string;
  /** `createdAt` when the row first appeared. Later updates to a work row keep its place. */
  firstCreatedAt?: string;
  /** Orders a row without `createdAt` against call starts. Never shown. */
  seenAt?: number;
};
export interface TimeDivider {
  kind: "time";
  id: string;
  at: number;
  callStarted: boolean;
  newDay: boolean;
}
export type FeedEntry = IdentifiedRow | TimeDivider;
type AgentGroup = { kind: "agents"; rows: (IdentifiedRow & { subagent: OperatorSubagent })[] };
export type FeedItem =
  | AgentGroup
  | TimeDivider
  | { kind: "row"; row: IdentifiedRow }
  | { kind: "work"; rows: IdentifiedRow[]; taskId?: string };

const DIVIDER_GAP_MS = 3 * 60 * 60 * 1000;

export function calendarDayIndex(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

/**
 * Places a divider at each recorded call start, each new local day and each silence of three hours
 * or more. A first message from an earlier day than `today` also shows its day.
 */
export function withTimeDividers(
  rows: readonly IdentifiedRow[],
  calls: readonly ChatCallStart[],
  today: Date = new Date(),
): FeedEntry[] {
  const starts = calls
    .map((call) => ({ id: call.id, at: Date.parse(call.startedAt) }))
    .filter((call) => Number.isFinite(call.at))
    .toSorted((a, b) => a.at - b.at);
  const result: FeedEntry[] = [];
  let previous: number | undefined;
  let next = 0;

  function mark(id: string, at: number, callStarted: boolean) {
    const later = previous === undefined || at > previous;
    const newDay =
      later && calendarDayIndex(new Date(at)) !== calendarDayIndex(new Date(previous ?? today));
    const silence = previous !== undefined && at - previous >= DIVIDER_GAP_MS;
    if (callStarted || newDay || silence)
      result.push({ kind: "time", id, at, callStarted, newDay });
    if (later) previous = at;
  }
  function markCallsThrough(time: number) {
    while (next < starts.length && starts[next]!.at <= time) {
      mark(`call:${starts[next]!.id}`, starts[next]!.at, true);
      next += 1;
    }
  }

  for (const row of rows) {
    const parsed = Date.parse(row.firstCreatedAt ?? row.createdAt ?? "");
    const at = Number.isFinite(parsed) ? parsed : undefined;
    const placed = at ?? row.seenAt;
    if (placed !== undefined) markCallsThrough(placed);
    if (at !== undefined) mark(`time:${row.id}`, at, false);
    result.push(row);
  }
  markCallsThrough(Number.POSITIVE_INFINITY);
  return result;
}

export function groupRows(rows: readonly IdentifiedRow[]): Exclude<FeedItem, TimeDivider>[];
export function groupRows(entries: readonly FeedEntry[]): FeedItem[];
export function groupRows(entries: readonly FeedEntry[]): FeedItem[] {
  const result: FeedItem[] = [];
  const agentsByTask = new Map<string, AgentGroup>();
  // A divider waits for the next item that takes a new place in the feed.
  let dividers: TimeDivider[] = [];
  function push(item: FeedItem) {
    result.push(...dividers, item);
    dividers = [];
  }
  for (const entry of entries) {
    if (!("role" in entry)) {
      dividers.push(entry);
      continue;
    }
    const row = entry;
    if (row.subagent) {
      const group = row.taskId && agentsByTask.get(row.taskId);
      const child = { ...row, subagent: row.subagent };
      if (group) group.rows.push(child);
      else {
        const widget: AgentGroup = { kind: "agents", rows: [child] };
        push(widget);
        if (row.taskId) agentsByTask.set(row.taskId, widget);
      }
      continue;
    }
    if (row.role !== "activity" || row.assets?.length) {
      push({ kind: "row", row });
      continue;
    }
    const previous = result.at(-1);
    if (!dividers.length && previous?.kind === "work" && previous.taskId === row.taskId)
      previous.rows.push(row);
    else push({ kind: "work", rows: [row], taskId: row.taskId });
  }
  // A call with nothing said yet still shows that it started.
  result.push(...dividers.filter((divider) => divider.callStarted));
  return result;
}

export function mediaKind(source: string): ChatAsset["kind"] | undefined {
  if (!/^https:\/\//i.test(source)) return;
  const path = source.split(/[?#]/, 1)[0] ?? "";
  if (/\.(avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i.test(path)) return "image";
  if (/\.(aac|aiff?|flac|m4a|midi?|mp3|oga|ogg|opus|wav)$/i.test(path)) return "audio";
  if (/\.(m4v|mov|mp4|ogv|webm)$/i.test(path)) return "video";
}

export function assetId(source: string) {
  return source.startsWith("overseer-asset:") ? source.slice("overseer-asset:".length) : undefined;
}
