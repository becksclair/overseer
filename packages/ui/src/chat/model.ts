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

export type IdentifiedRow = ChatTimelineRow & { id: string };
type AgentGroup = { kind: "agents"; rows: (IdentifiedRow & { subagent: OperatorSubagent })[] };
export type FeedItem =
  | AgentGroup
  | { kind: "row"; row: IdentifiedRow }
  | { kind: "work"; rows: IdentifiedRow[]; taskId?: string };

export function groupRows(rows: readonly IdentifiedRow[]): FeedItem[] {
  const result: FeedItem[] = [];
  const agentsByTask = new Map<string, AgentGroup>();
  for (const row of rows) {
    if (row.subagent) {
      const group = row.taskId && agentsByTask.get(row.taskId);
      const child = { ...row, subagent: row.subagent };
      if (group) group.rows.push(child);
      else {
        const widget: AgentGroup = { kind: "agents", rows: [child] };
        result.push(widget);
        if (row.taskId) agentsByTask.set(row.taskId, widget);
      }
      continue;
    }
    if (row.role !== "activity" || row.assets?.length) {
      result.push({ kind: "row", row });
      continue;
    }
    const previous = result.at(-1);
    if (previous?.kind === "work" && previous.taskId === row.taskId) previous.rows.push(row);
    else result.push({ kind: "work", rows: [row], taskId: row.taskId });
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
