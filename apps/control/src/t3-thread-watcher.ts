import { SQLiteError } from "bun:sqlite";
import { threadIsBusy, type T3ReadOnlyInspector } from "@overseer/t3-operator";

export type T3WatchEventKind =
  | "waiting_approval"
  | "waiting_question"
  | "completed"
  | "failed"
  | "stopped"
  | "moved";

export interface T3WatchEntry {
  threadId: string;
  label?: string;
  addedAt: string;
  lastStatus?: string;
  lastBusy?: boolean;
  lastRunId?: string | null;
  lastCheckedAt?: string;
}

export interface T3WatchEvent {
  eventId: string;
  threadId: string;
  /** On a call, a newer update about one subject takes the place of one that was not heard yet. */
  subjectId: string;
  title: string;
  runId: string;
  kind: T3WatchEventKind;
  summary: string;
  observedAt: string;
}

export interface T3ThreadWatcherOptions {
  inspector: T3ReadOnlyInspector;
  /** Return the ingestion promise so the watcher can observe a failed write. */
  onEvent?: (event: T3WatchEvent) => unknown;
  onError?: (error: unknown) => void;
  now?: () => number;
  maxEvents?: number;
}

const TERMINAL_ITEM_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);
const TERMINAL_FAILURE_STATUSES = new Set([
  "failed",
  "error",
  "rolled_back",
  "cancelled",
  "interrupted",
]);

/** The approvals that a thread waits for, as far as the looks at it can tell. */
type PendingApprovals = {
  /** Those with an item. It can drop out of the latest items while its approval is still open. */
  items: Set<string>;
  /** How many requests the last look counted that had no item and were not listed as a question. */
  unlisted: number;
  /** How many of these were told. */
  told: number;
};

/**
 * Read-only opt-in watcher for user-selected T3 Code threads.
 * Detects blocked approvals (an open `approval_request`, or a request that is counted and is no
 * listed question), pending structured questions, terminal run outcomes, and moves to another
 * machine without ever approving or mutating threads.
 */
export class T3ThreadWatcher {
  private readonly watches = new Map<string, T3WatchEntry>();
  private readonly emittedKeys = new Set<string>();
  private readonly events: T3WatchEvent[] = [];
  /** Events whose delivery met a busy ledger, by event ID. */
  private readonly retries = new Map<string, T3WatchEvent>();
  private readonly pending = new WeakMap<T3WatchEntry, PendingApprovals>();
  private readonly inspector: T3ReadOnlyInspector;
  private readonly onEvent?: T3ThreadWatcherOptions["onEvent"];
  private readonly onError?: (error: unknown) => void;
  private readonly now: () => number;
  private readonly maxEvents: number;
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;
  private stopGeneration = 0;

  constructor(options: T3ThreadWatcherOptions) {
    this.inspector = options.inspector;
    this.onEvent = options.onEvent;
    this.onError = options.onError;
    this.now = options.now ?? Date.now;
    this.maxEvents = Math.max(10, options.maxEvents ?? 50);
  }

  watch(threadId: string, label?: string): T3WatchEntry {
    const cleanId = threadId.trim();
    if (!cleanId || cleanId.length > 256) throw new Error("A valid threadId is required");
    const cleanLabel = label?.trim().slice(0, 160) || undefined;
    const existing = this.watches.get(cleanId);
    if (existing) {
      if (cleanLabel) existing.label = cleanLabel;
      return { ...existing };
    }
    const entry: T3WatchEntry = {
      threadId: cleanId,
      ...(cleanLabel ? { label: cleanLabel } : {}),
      addedAt: new Date(this.now()).toISOString(),
    };
    this.watches.set(cleanId, entry);
    return { ...entry };
  }

  unwatch(threadId: string): boolean {
    const id = threadId.trim();
    for (const [key, event] of this.retries) if (event.threadId === id) this.retries.delete(key);
    return this.watches.delete(id);
  }

  listWatches(): T3WatchEntry[] {
    const out: T3WatchEntry[] = [];
    for (const entry of this.watches.values()) out.push({ ...entry });
    return out;
  }

  recentEvents(limit = 20): T3WatchEvent[] {
    return this.events.slice(-Math.max(1, limit));
  }

  async listAvailableThreads(limit = 20) {
    const result = await this.inspector.listThreads({ limit });
    return (result.threads ?? []).filter((t) => !t.archived && !t.movedTo);
  }

  start(intervalMs = 5_000): void {
    if (this.timer) return;
    this.timer = setInterval(
      () => {
        void this.pollOnce().catch((error) => this.onError?.(error));
      },
      Math.max(1_000, intervalMs),
    );
    this.timer.unref();
  }

  stop(): void {
    this.stopGeneration += 1;
    this.retries.clear();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async pollOnce(): Promise<T3WatchEvent[]> {
    if (this.polling || this.watches.size === 0) return [];
    this.polling = true;
    const pollStopGen = this.stopGeneration;
    const isEntryActive = (entry: T3WatchEntry) =>
      this.stopGeneration === pollStopGen && this.watches.get(entry.threadId) === entry;
    const newlyEmitted: T3WatchEvent[] = [];
    try {
      const entries = Array.from(this.watches.values());
      for (const entry of entries) {
        if (!isEntryActive(entry)) continue;
        try {
          // A terminal transition may never be observed again. Retry the original
          // delivery once, without re-emitting it to recentEvents or pollOnce.
          for (const [key, retry] of this.retries) {
            if (retry.threadId !== entry.threadId) continue;
            this.retries.delete(key);
            await this.deliver(entry, retry, true);
            if (!isEntryActive(entry)) break;
          }
          if (!isEntryActive(entry)) continue;
          const read = await this.inspector.readThreadActivity(entry.threadId, 20);
          if (!isEntryActive(entry)) continue;
          const thread = read.thread;
          const runId = thread.latestRunId ?? "none";
          const displayTitle = entry.label || thread.title || entry.threadId;
          const observedAt = new Date(this.now()).toISOString();
          const prevStatus = entry.lastStatus;
          const prevBusy = entry.lastBusy;
          const busy = !TERMINAL_FAILURE_STATUSES.has(thread.status) && threadIsBusy(thread);
          const prevRunId = entry.lastRunId;
          entry.lastStatus = thread.status;
          entry.lastBusy = busy;
          entry.lastRunId = runId;
          entry.lastCheckedAt = observedAt;

          const { movedTo } = thread;
          if (movedTo) {
            // Nothing in the copy left here can say how the thread is doing now.
            const ev = await this.recordIfNew(
              entry,
              `${entry.threadId}:moved:${movedTo.environmentId}:${movedTo.threadId}`,
              {
                title: displayTitle,
                runId,
                kind: "moved",
                summary: `${displayTitle} moved to ${movedTo.label} in T3 Code and continues there. This watch can no longer follow it.`,
                observedAt,
              },
            );
            if (ev) newlyEmitted.push(ev);
            continue;
          }

          const pendingCount = thread.pendingRequestCount ?? 0;
          if (!pendingCount || prevRunId !== runId) this.pending.delete(entry);
          if (pendingCount > 0) {
            const items = read.items ?? [];
            const approvals = this.pending.get(entry) ?? { items: new Set(), unlisted: 0, told: 0 };
            this.pending.set(entry, approvals);
            const opened: string[] = [];
            for (const { itemId, type, status, runId: itemRun } of items) {
              if (type !== "approval_request") continue;
              const isOpen =
                !TERMINAL_ITEM_STATUSES.has(status ?? "") &&
                (itemRun == null || runId === "none" || itemRun === runId);
              if (!isOpen) approvals.items.delete(itemId);
              else if (!approvals.items.has(itemId)) opened.push(itemId);
            }
            // A failed lookup must not be reported as a permission approval; retry next poll.
            const { requestIds } = await this.inspector.listPendingQuestions(entry.threadId);
            if (!isEntryActive(entry)) continue;
            for (const requestId of requestIds) {
              const key = `${entry.threadId}:${runId}:waiting_question:${requestId}`;
              if (this.emittedKeys.has(key)) continue;
              // Let transient detail-lookup failures retry on the next poll instead of burning
              // the dedupe key with a generic placeholder.
              const detail = await this.inspector.readPendingQuestion(entry.threadId, requestId);
              if (!isEntryActive(entry)) break;
              const prompt =
                detail.prompt?.trim() ||
                detail.questions?.[0]?.question?.trim() ||
                "a structured question";
              const ev = await this.recordIfNew(entry, key, {
                title: displayTitle,
                runId,
                kind: "waiting_question",
                summary: `${displayTitle} is waiting on your answer in T3 Code: ${prompt.slice(0, 180)}`,
                observedAt,
              });
              if (ev) newlyEmitted.push(ev);
            }
            if (!isEntryActive(entry)) continue;
            for (const itemId of opened) approvals.items.add(itemId);
            // T3 never lists an approval. A question can be counted a moment before it is listed,
            // so what is neither is taken for an approval only at the second look.
            const unlisted = Math.max(0, pendingCount - requestIds.length - approvals.items.size);
            const seenTwice = Math.min(approvals.unlisted, unlisted);
            // The run waits, so its last item tells this approval from a later one, also to a
            // watch that starts again after a restart.
            if (seenTwice > approvals.told)
              opened.push(`pending:${items.at(-1)?.itemId ?? observedAt}:${seenTwice}`);
            approvals.unlisted = unlisted;
            approvals.told = seenTwice;
            for (const approval of opened) {
              const ev = await this.recordIfNew(
                entry,
                `${entry.threadId}:${runId}:waiting_approval:${approval}`,
                {
                  title: displayTitle,
                  runId,
                  kind: "waiting_approval",
                  summary: `${displayTitle} is waiting on your permission approval in T3 Code.`,
                  observedAt,
                },
              );
              if (ev) newlyEmitted.push(ev);
              if (!isEntryActive(entry)) break;
            }
            continue;
          }

          const runChanged = prevRunId !== undefined && runId !== "none" && prevRunId !== runId;
          const terminalChanged =
            prevStatus !== undefined && (prevStatus !== thread.status || runChanged);
          const finished =
            !busy &&
            ((thread.status === "completed" && (terminalChanged || prevBusy === true)) ||
              (thread.status === "idle" && (runChanged || prevBusy === true)));
          if (finished) {
            const ev = await this.recordIfNew(entry, `${entry.threadId}:${runId}:completed`, {
              title: displayTitle,
              runId,
              kind: "completed",
              summary: `${displayTitle} finished its run in T3 Code.`,
              observedAt,
            });
            if (ev) newlyEmitted.push(ev);
          } else if (
            terminalChanged &&
            (thread.status === "interrupted" || thread.status === "cancelled")
          ) {
            const ev = await this.recordIfNew(entry, `${entry.threadId}:${runId}:stopped`, {
              title: displayTitle,
              runId,
              kind: "stopped",
              summary: `${displayTitle} was ${thread.status} in T3 Code before it finished.`,
              observedAt,
            });
            if (ev) newlyEmitted.push(ev);
          } else if (
            terminalChanged &&
            (thread.status === "failed" ||
              thread.status === "error" ||
              thread.status === "rolled_back")
          ) {
            // Items are chronological, so the last error is the one that ended the run.
            const errorItem = (read.items ?? []).findLast(
              (item) =>
                item.type === "error" &&
                (item.runId == null || runId === "none" || item.runId === runId),
            );
            const detail = errorItem?.text?.trim().slice(0, 160);
            const ev = await this.recordIfNew(entry, `${entry.threadId}:${runId}:failed`, {
              title: displayTitle,
              runId,
              kind: "failed",
              summary: detail
                ? `${displayTitle} failed in T3 Code: ${detail}`
                : `${displayTitle} failed in T3 Code.`,
              observedAt,
            });
            if (ev) newlyEmitted.push(ev);
          }
        } catch (error) {
          this.onError?.(error);
        }
      }
      return newlyEmitted;
    } finally {
      this.polling = false;
    }
  }

  private async recordIfNew(
    entry: T3WatchEntry,
    key: string,
    draft: Omit<T3WatchEvent, "eventId" | "threadId" | "subjectId">,
  ): Promise<T3WatchEvent | undefined> {
    if (this.emittedKeys.has(key)) return undefined;
    this.emittedKeys.add(key);
    if (this.emittedKeys.size > 500) {
      const oldest = this.emittedKeys.values().next().value;
      if (oldest) this.emittedKeys.delete(oldest);
    }
    const event: T3WatchEvent = {
      eventId: key,
      threadId: entry.threadId,
      // A move often follows the end of a run and is never reported again, so it stands alone.
      subjectId: draft.kind === "moved" ? `moved:${entry.threadId}` : entry.threadId,
      ...draft,
    };
    this.events.push(event);
    while (this.events.length > this.maxEvents) this.events.shift();
    await this.deliver(entry, event, false);
    return event;
  }

  private async deliver(entry: T3WatchEntry, event: T3WatchEvent, retry: boolean) {
    const generation = this.stopGeneration;
    try {
      await this.onEvent?.(event);
    } catch (error) {
      // Same cross-connection contention as the watch-events HTTP 503 path.
      if (
        !(error instanceof SQLiteError) ||
        !/^SQLITE_(?:BUSY(?:_[A-Z]+)?|LOCKED_SHAREDCACHE)$/.test(error.code ?? "")
      ) {
        this.onError?.(error);
        return;
      }
      if (generation !== this.stopGeneration || this.watches.get(entry.threadId) !== entry) return;
      if (retry || this.retries.size >= this.maxEvents) {
        this.onError?.(
          new Error(retry ? "T3 watch event retry exhausted" : "T3 watch event retry queue full", {
            cause: error,
          }),
        );
        return;
      }
      this.retries.set(event.eventId, { ...event });
      this.onError?.(error);
    }
  }
}
