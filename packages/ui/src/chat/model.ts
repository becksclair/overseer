import type { OperatorSubagent, SessionCall } from "@overseer/protocol";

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
  /** The leg that carried these words, for a turn spoken on a call. */
  voiceLeg?: string;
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
  /** Shows what was said without a way to change it or to send it again. */
  readOnly?: boolean;
  assistantName?: string;
  /** Asks for the missing brief of a call. The changed call arrives through `setCall`. */
  onRetryBrief?: (callId: string) => Promise<void>;
}

export type IdentifiedRow = ChatTimelineRow & {
  id: string;
  /** `createdAt` when the row first appeared. Later updates to a work row keep its place. */
  firstCreatedAt?: string;
  /** Orders a row without `createdAt` against calls. Never shown. */
  seenAt?: number;
};
export interface TimeDivider {
  kind: "time";
  id: string;
  at: number;
  newDay: boolean;
}
export interface CallCard {
  kind: "call";
  id: string;
  call: SessionCall;
}
export type FeedEntry = IdentifiedRow | TimeDivider | CallCard;
type AgentGroup = { kind: "agents"; rows: (IdentifiedRow & { subagent: OperatorSubagent })[] };
export type FeedItem =
  | AgentGroup
  | TimeDivider
  | CallCard
  | { kind: "row"; row: IdentifiedRow }
  | { kind: "work"; rows: IdentifiedRow[]; taskId?: string };

const DIVIDER_GAP_MS = 3 * 60 * 60 * 1000;

export function calendarDayIndex(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

const rowTime = (row: IdentifiedRow): number | undefined => {
  const at = Date.parse(row.firstCreatedAt ?? row.createdAt ?? "");
  return Number.isFinite(at) ? at : undefined;
};

/**
 * Puts one card where each call began, in place of what was spoken on it. Everything else that
 * happened during the call keeps its own place. Without the call, its turns stay as they were.
 */
export function withCallCards(
  rows: readonly IdentifiedRow[],
  calls: readonly SessionCall[],
): (IdentifiedRow | CallCard)[] {
  const spoken = new Set(calls.flatMap((call) => call.legs));
  const waiting = calls.toSorted((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  const result: (IdentifiedRow | CallCard)[] = [];
  const cardsThrough = (time: number) => {
    while (waiting.length && Date.parse(waiting[0]!.startedAt) <= time) {
      const call = waiting.shift()!;
      result.push({ kind: "call", id: `call:${call.callId}`, call });
    }
  };
  for (const row of rows) {
    if (row.voiceLeg !== undefined && spoken.has(row.voiceLeg)) continue;
    const at = rowTime(row) ?? row.seenAt;
    if (at !== undefined) cardsThrough(at);
    result.push(row);
  }
  cardsThrough(Number.POSITIVE_INFINITY);
  return result;
}

/** What was said on a call, with everything that reached the chat while it lasted. */
export function callTranscript(
  rows: readonly IdentifiedRow[],
  call: SessionCall,
): readonly IdentifiedRow[] {
  const from = Date.parse(call.startedAt);
  const to = call.endedAt === null ? Number.POSITIVE_INFINITY : Date.parse(call.endedAt);
  return rows.filter((row) => {
    if (row.voiceLeg !== undefined) return call.legs.includes(row.voiceLeg);
    const at = rowTime(row) ?? row.seenAt;
    return at !== undefined && at >= from && at <= to;
  });
}

/**
 * Places a divider at each new local day and each silence of three hours or more. A first message
 * from an earlier day than `today` also shows its day.
 */
export function withTimeDividers(
  entries: readonly (IdentifiedRow | CallCard)[],
  today: Date = new Date(),
): FeedEntry[] {
  const result: FeedEntry[] = [];
  let previous: number | undefined;
  for (const entry of entries) {
    const at = "role" in entry ? rowTime(entry) : Date.parse(entry.call.startedAt);
    if (at !== undefined) {
      const later = previous === undefined || at > previous;
      const newDay =
        later && calendarDayIndex(new Date(at)) !== calendarDayIndex(new Date(previous ?? today));
      const silence = previous !== undefined && at - previous >= DIVIDER_GAP_MS;
      if (newDay || silence) result.push({ kind: "time", id: `time:${entry.id}`, at, newDay });
      if (later) previous = at;
      // The silence that counts is the one after they hung up.
      if (!("role" in entry) && entry.call.endedAt)
        previous = Math.max(previous ?? at, Date.parse(entry.call.endedAt));
    }
    result.push(entry);
  }
  return result;
}

export function groupRows(
  rows: readonly IdentifiedRow[],
): Exclude<FeedItem, TimeDivider | CallCard>[];
export function groupRows(entries: readonly FeedEntry[]): FeedItem[];
export function groupRows(entries: readonly FeedEntry[]): FeedItem[] {
  const result: FeedItem[] = [];
  const agentsByTask = new Map<string, AgentGroup>();
  let dividers: TimeDivider[] = [];
  function push(item: FeedItem) {
    result.push(...dividers, item);
    dividers = [];
  }
  for (const entry of entries) {
    if (!("role" in entry)) {
      if (entry.kind === "call") push(entry);
      else dividers.push(entry);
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
