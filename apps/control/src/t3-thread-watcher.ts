import { SQLiteError } from "bun:sqlite";
import { T3McpError, threadIsBusy, type T3ReadOnlyInspector } from "@overseer/t3-operator";
import type { Work } from "./request-work.ts";
import { t3WatchStateSchema, type T3WatchStore } from "./t3-watch-store.ts";

export type T3WatchEventKind =
  | "waiting_approval"
  | "waiting_question"
  | "completed"
  | "failed"
  | "stopped"
  | "moved"
  | "archived"
  | "deleted";

export interface T3WatchEntry {
  threadId: string;
  label?: string;
  /** The title that T3 last gave. */
  title?: string;
  /** The watch ends with the next run that ends. */
  once: boolean;
  addedAt: string;
  lastStatus?: string;
  lastBusy?: boolean;
  lastRunId?: string | null;
  lastCheckedAt?: string;
  /** Since when T3 has not let anyone look at the thread. The watch goes on. */
  unreachableSince?: string;
}

export interface T3WatchEvent {
  eventId: string;
  threadId: string;
  /**
   * On a call, a newer update about one subject takes the place of one that was not heard yet. Open
   * requests keep a place each.
   */
  subjectId: string;
  title: string;
  runId: string;
  kind: T3WatchEventKind;
  /** How the thread stands, in one line. */
  summary: string;
  /** What came of it or what it asks, whole, unless the summary has that already. */
  outcome?: string;
  observedAt: string;
}

/** What a look at a thread found when the owner asked to have it watched. */
export type T3WatchStart = {
  /** Missing if there is no watch: nothing is left to wait for, or nobody could look. */
  watch?: T3WatchEntry;
  /** What the thread was like. Missing if T3 did not say. */
  seen?: T3WatchEntry;
  /** Tells that it has moved, was archived or is gone. */
  end?: T3WatchEvent;
  /** What it waits for the owner for by now. That is not told again. */
  requests: T3WatchEvent[];
};

export interface T3ThreadWatcherOptions {
  inspector: T3ReadOnlyInspector;
  /** Keeps the watches over a restart. */
  store?: T3WatchStore;
  /** Called after each look, also without any watch. */
  onLook?: () => void;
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

/** After this many looks, a question that cannot be read is told without its text. */
const UNREADABLE_LOOKS = 3;

const REQUESTS: ReadonlySet<T3WatchEventKind> = new Set(["waiting_approval", "waiting_question"]);
const RUN_ENDS: ReadonlySet<T3WatchEventKind> = new Set(["completed", "failed", "stopped"]);
/** After these there is nothing left here to watch. */
const WATCH_ENDS: ReadonlySet<T3WatchEventKind> = new Set(["moved", "archived", "deleted"]);

/**
 * The requests that a thread waits for, as far as the looks at it can tell, with the ID of the
 * event that tells of each.
 */
type PendingRequests = {
  /** The run that waits. */
  runId: string;
  /** The listed questions, by request ID, and how many looks failed to read each. */
  questions: Map<string, { eventId: string; failedLooks: number }>;
  /**
   * Approvals by item ID. An item can drop out of the latest ones while its approval is open. T3
   * gives one of a background helper no run, and it stays open when the thread starts another.
   */
  approvals: Map<string, { eventId: string; hasRun: boolean }>;
  /** How many requests the last look counted that had no item and were not listed as a question. */
  unlisted: number;
  /** One for each of these that was seen twice. */
  confirmed: string[];
  /** The last change to the thread that the last look saw, by the clock of T3. */
  seenThrough?: string;
};

/** The events that tell of the requests that are open. */
const openRequests = (pending?: PendingRequests): string[] =>
  pending
    ? [
        ...[...pending.questions.values(), ...pending.approvals.values()].map(
          ({ eventId }) => eventId,
        ),
        ...pending.confirmed,
      ]
    : [];

type EventDraft = Omit<T3WatchEvent, "eventId" | "threadId" | "subjectId">;

/** What fits into the line that says how the thread stands goes there. */
const withDetail = (line: string, detail = ""): Pick<T3WatchEvent, "summary" | "outcome"> =>
  detail && detail.length <= 160 && !detail.includes("\n")
    ? { summary: `${line}: ${detail}` }
    : { summary: `${line}.`, ...(detail && { outcome: detail }) };

type Question = Awaited<ReturnType<T3ReadOnlyInspector["readPendingQuestion"]>>;
/** All that it asks, with what there is to choose from. */
function asksOf({ prompt, questions = [] }: Question): string {
  const asked = questions.flatMap(({ question, options = [] }) => {
    const choices = options.flatMap(({ label }) => label?.trim() || []);
    return question?.trim()
      ? [question.trim() + (choices.length ? ` (${choices.join(" / ")})` : "")]
      : [];
  });
  return asked.join("\n") || prompt?.trim() || "a structured question";
}

/**
 * Read-only opt-in watcher for user-selected T3 Code threads.
 * Detects blocked approvals (an open `approval_request`, or a request that is counted and is no
 * listed question), pending structured questions, terminal run outcomes, and threads that moved to
 * another machine, were archived or are gone, without ever approving or mutating threads.
 */
export class T3ThreadWatcher {
  private readonly watches = new Map<string, T3WatchEntry>();
  private readonly emittedKeys = new Set<string>();
  private readonly events: T3WatchEvent[] = [];
  /** Events whose delivery met a busy ledger, by event ID. */
  private readonly retries = new Map<string, T3WatchEvent>();
  private readonly pending = new WeakMap<T3WatchEntry, PendingRequests>();
  /** Watches that told of the end they were waiting for. */
  private readonly over = new WeakSet<T3WatchEntry>();
  /** Watches with an event that was lost here. Their stored state stays, so a restart tells it. */
  private readonly incomplete = new WeakSet<T3WatchEntry>();
  /** The state that is stored for each watch. */
  private readonly stored = new WeakMap<T3WatchEntry, string>();
  private readonly inspector: T3ReadOnlyInspector;
  private readonly store?: T3WatchStore;
  private readonly onLook?: () => void;
  private readonly onEvent?: T3ThreadWatcherOptions["onEvent"];
  private readonly onError?: (error: unknown) => void;
  private readonly now: () => number;
  private readonly maxEvents: number;
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;
  private stopGeneration = 0;

  constructor(options: T3ThreadWatcherOptions) {
    this.inspector = options.inspector;
    this.store = options.store;
    this.onLook = options.onLook;
    this.onEvent = options.onEvent;
    this.onError = options.onError;
    this.now = options.now ?? Date.now;
    this.maxEvents = Math.max(10, options.maxEvents ?? 50);
    for (const { state, ...watch } of this.store?.list() ?? []) {
      const entry: T3WatchEntry = watch;
      this.watches.set(entry.threadId, entry);
      if (state) this.restore(entry, state);
    }
  }

  watch(threadId: string, label?: string, { once }: { once?: boolean } = {}): T3WatchEntry {
    const cleanId = threadId.trim();
    if (!cleanId || cleanId.length > 256) throw new Error("A valid threadId is required");
    const cleanLabel = label?.trim().slice(0, 160) || undefined;
    const existing = this.watches.get(cleanId);
    if (existing) {
      const changed = { label: cleanLabel ?? existing.label, once: once ?? existing.once };
      this.store?.save({ ...existing, ...changed });
      return { ...Object.assign(existing, changed) };
    }
    const entry: T3WatchEntry = {
      threadId: cleanId,
      ...(cleanLabel ? { label: cleanLabel } : {}),
      once: once ?? false,
      addedAt: new Date(this.now()).toISOString(),
    };
    this.store?.save(entry);
    this.watches.set(cleanId, entry);
    return { ...entry };
  }

  /**
   * Looks at a thread and starts to watch it, unless nothing is left there to wait for. A new watch
   * ends with the next run that ends, unless `once` is false. `startedBy`: the task that asks for it.
   */
  async begin(
    threadId: string,
    {
      once,
      isWanted = () => true,
      startedBy,
    }: { once?: boolean; isWanted?: () => boolean; startedBy?: Work } = {},
  ): Promise<T3WatchStart> {
    // On its own, a look tells nobody and finds all that is open.
    const { inspector, onError, now } = this;
    const probe = new T3ThreadWatcher({ inspector, now, ...(onError && { onError }) });
    const { threadId: id } = probe.watch(threadId);
    const entry = probe.watches.get(id)!;
    const before = this.watches.get(id);
    if (before) {
      // So it also finds an end that the watch would tell at its next look, under the same ID.
      const { addedAt, lastStatus, lastBusy, lastRunId } = before;
      Object.assign(entry, { addedAt, lastStatus, lastBusy, lastRunId });
      const known = this.pending.get(before);
      if (known) probe.pending.set(entry, structuredClone(known));
    }
    const found = await probe.pollOnce();
    // What T3 only counts is told at the second look.
    if (probe.pending.get(entry)?.unlisted) found.push(...(await probe.pollOnce()));

    const existing = this.watches.get(id);
    const requests = found.filter(({ kind }) => REQUESTS.has(kind));
    const end = found.find(({ kind }) => WATCH_ENDS.has(kind));
    if (!isWanted()) return { requests: [] };
    // Whoever asks is told all of this now. A watch that is there does not tell it again.
    for (const { eventId } of found) this.emittedKeys.add(eventId);
    if (end) return { seen: { ...entry }, end, requests };
    if (entry.unreachableSince || !entry.lastCheckedAt)
      return { ...(existing && { watch: { ...existing } }), requests };
    const seen = { ...entry };
    entry.once = once ?? existing?.once ?? true;
    if (entry.once && !entry.lastBusy) {
      // One that is there has just told its end. The next run can start before it would look again.
      if (existing) {
        this.over.add(existing);
        try {
          this.settle(existing);
        } catch (error) {
          // The next look ends it.
          this.onError?.(error);
        }
      }
      return { seen, requests };
    }

    const pending = probe.pending.get(entry);
    if (pending) this.pending.set(existing ?? entry, pending);
    if (existing) {
      // An end that still waits to be told would end the watch that is wanted again now.
      this.over.delete(existing);
      return { watch: this.watch(id, undefined, entry), seen, requests };
    }
    const state = this.stateOf(entry);
    this.store?.save({ ...entry, state }, startedBy);
    this.stored.set(entry, state);
    this.watches.set(id, entry);
    return { watch: { ...entry }, seen, requests };
  }

  unwatch(threadId: string): boolean {
    return this.end(threadId.trim(), "stopped");
  }

  private end(id: string, how: "done" | "stopped"): boolean {
    this.store?.remove(id, how);
    for (const [key, event] of this.retries) if (event.threadId === id) this.retries.delete(key);
    return this.watches.delete(id);
  }

  /** The events that told of the requests that were still open at the last look. */
  openRequests(): string[] {
    return [...this.watches.values()].flatMap((entry) => openRequests(this.pending.get(entry)));
  }

  /** Whether the request that an event told of was still open at the last look. */
  isOpen(eventId: string): boolean {
    return this.openRequests().includes(eventId);
  }

  listWatches(): T3WatchEntry[] {
    const out: T3WatchEntry[] = [];
    for (const entry of this.watches.values()) out.push({ ...entry });
    return out;
  }

  recentEvents(limit = 20): T3WatchEvent[] {
    return this.events.slice(-Math.max(1, limit));
  }

  async listAvailableThreads(limit = 20, titleContains?: string) {
    const { threads = [], nextCursor } = await this.inspector.listThreads({
      limit,
      ...(titleContains && { titleContains }),
    });
    return {
      threads: threads.filter((t) => !t.archived && !t.movedTo),
      hasMore: nextCursor != null,
    };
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
    if (this.polling) return [];
    this.polling = true;
    const pollStopGen = this.stopGeneration;
    const newlyEmitted: T3WatchEvent[] = [];
    try {
      for (const entry of Array.from(this.watches.values())) {
        const isActive = () =>
          this.stopGeneration === pollStopGen && this.watches.get(entry.threadId) === entry;
        if (!isActive()) continue;
        try {
          // A terminal transition may never be observed again. Retry the original
          // delivery once, without re-emitting it to recentEvents or pollOnce.
          for (const [key, retry] of this.retries) {
            if (retry.threadId !== entry.threadId) continue;
            this.retries.delete(key);
            await this.deliver(entry, retry, true);
            if (!isActive()) break;
          }
          if (!isActive()) continue;
          newlyEmitted.push(...(await this.look(entry, isActive)));
          if (isActive()) this.settle(entry);
        } catch (error) {
          this.onError?.(error);
        }
      }
      if (this.stopGeneration === pollStopGen) this.onLook?.();
      return newlyEmitted;
    } finally {
      this.polling = false;
    }
  }

  /** Looks at a thread once and tells what is new. */
  private async look(entry: T3WatchEntry, isActive: () => boolean): Promise<T3WatchEvent[]> {
    const told: T3WatchEvent[] = [];
    const tell = async (eventId: string, draft: EventDraft) => {
      // They can have stopped the watch while something was still being read.
      if (!isActive()) return;
      const event = await this.recordIfNew(entry, eventId, draft);
      if (event) told.push(event);
      if (WATCH_ENDS.has(draft.kind) || (entry.once && RUN_ENDS.has(draft.kind)))
        this.over.add(entry);
    };
    const read = await this.inspector
      .readThreadActivity(entry.threadId, 20)
      .catch((error: unknown) => {
        if (error instanceof T3McpError && error.code === "thread_not_found") return "deleted";
        // T3 or the machine of the thread is away or asleep, which says nothing about the thread.
        if (!entry.unreachableSince) this.onError?.(error);
        entry.unreachableSince ??= new Date(this.now()).toISOString();
      });
    if (!isActive() || !read) return [];
    delete entry.unreachableSince;
    const observedAt = new Date(this.now()).toISOString();
    if (read === "deleted") {
      const title = entry.label || entry.title || entry.threadId;
      await tell(`${entry.threadId}:deleted:${entry.addedAt}`, {
        title,
        runId: entry.lastRunId ?? "none",
        kind: "deleted",
        summary: `${title} is no longer in T3 Code, and is no longer watched.`,
        observedAt,
      });
      return told;
    }
    const thread = read.thread;
    const runId = thread.latestRunId ?? "none";
    const displayTitle = entry.label || thread.title || entry.threadId;
    const prevStatus = entry.lastStatus;
    const prevBusy = entry.lastBusy;
    const busy = !TERMINAL_FAILURE_STATUSES.has(thread.status) && threadIsBusy(thread);
    const prevRunId = entry.lastRunId;
    entry.title = thread.title || entry.title;
    entry.lastStatus = thread.status;
    entry.lastBusy = busy;
    entry.lastRunId = runId;
    entry.lastCheckedAt = observedAt;

    const { movedTo } = thread;
    if (movedTo) {
      this.pending.delete(entry);
      // Nothing in the copy left here can say how the thread is doing now.
      await tell(
        `${entry.threadId}:moved:${movedTo.environmentId}:${movedTo.threadId}:${entry.addedAt}`,
        {
          title: displayTitle,
          runId,
          kind: "moved",
          summary: `${displayTitle} moved to ${movedTo.label} in T3 Code and continues there. This watch can no longer follow it.`,
          observedAt,
        },
      );
      return told;
    }

    const pendingCount = thread.pendingRequestCount ?? 0;
    if (!pendingCount) this.pending.delete(entry);
    // A failed lookup must not be reported as a permission approval, and the next poll looks
    // again. An end is seen only now, so it is told all the same.
    const listed = pendingCount
      ? await this.inspector
          .listPendingQuestions(entry.threadId)
          .catch((error: unknown) => void this.onError?.(error))
      : undefined;
    if (!isActive()) return told;
    if (listed) {
      const { requestIds } = listed;
      const items = read.items ?? [];
      // A message that queues up behind the run that waits is the latest run.
      const waitingRunId = thread.activeRunId ?? runId;
      const eventIdOf = (kind: T3WatchEventKind, id: string) =>
        `${entry.threadId}:${waitingRunId}:${kind}:${id}`;
      const pending: PendingRequests = this.pending.get(entry) ?? {
        runId: waitingRunId,
        questions: new Map(),
        approvals: new Map(),
        unlisted: 0,
        confirmed: [],
      };
      this.pending.set(entry, pending);
      // T3 counted before it listed, so a question that is new here may not be counted yet.
      const uncounted = requestIds.filter((id) => !pending.questions.has(id)).length;
      pending.questions = new Map(
        requestIds.map((id) => [
          id,
          pending.questions.get(id) ?? {
            eventId: eventIdOf("waiting_question", id),
            failedLooks: 0,
          },
        ]),
      );

      const { approvals } = pending;
      const shown = new Set<string>();
      const { seenThrough } = pending;
      for (const { itemId, type, status, runId: itemRun, updatedAt } of items) {
        if (type !== "approval_request") continue;
        if (TERMINAL_ITEM_STATUSES.has(status ?? "")) approvals.delete(itemId);
        else if (itemRun == null || waitingRunId === "none" || itemRun === waitingRunId) {
          shown.add(itemId);
          if (approvals.has(itemId)) continue;
          // T3 can count an approval before its item is there. One that waited by the last look is
          // among those that were told without an item.
          const wasCounted = updatedAt && seenThrough && updatedAt <= seenThrough;
          approvals.set(itemId, {
            eventId:
              (wasCounted && pending.confirmed.shift()) || eventIdOf("waiting_approval", itemId),
            hasRun: itemRun != null,
          });
        }
      }
      pending.seenThrough = thread.updatedAt;
      const isNewRun = pending.runId !== waitingRunId;
      pending.runId = waitingRunId;
      if (isNewRun) {
        // Without an item, nothing tells one of this run from one of the run before.
        pending.unlisted = 0;
        pending.confirmed = [];
      }
      // One whose item is no longer shown ended with its run, or as the count says.
      if (isNewRun)
        for (const [itemId, { hasRun }] of approvals)
          if (hasRun && !shown.has(itemId)) approvals.delete(itemId);
      const counted = pendingCount - requestIds.length;
      const known = approvals.size + pending.confirmed.length;
      const waiting = Math.max(counted, Math.min(counted + uncounted, known));
      for (const itemId of approvals.keys())
        if (!shown.has(itemId) && approvals.size > waiting) approvals.delete(itemId);
      // T3 never lists an approval. A question can be counted a moment before it is listed,
      // so what is neither is taken for an approval only at the second look.
      const unlisted = Math.max(0, waiting - approvals.size);
      const seenTwice = Math.min(pending.unlisted, unlisted);
      pending.unlisted = unlisted;
      pending.confirmed = pending.confirmed.slice(0, seenTwice);
      // The run waits, so its last item tells these approvals from later ones, also to a
      // watch that starts again after a restart.
      const lastItem = items.at(-1)?.itemId ?? observedAt;
      for (let n = pending.confirmed.length + 1; n <= seenTwice; n++)
        pending.confirmed.push(eventIdOf("waiting_approval", `pending:${lastItem}:${n}`));

      for (const [requestId, question] of pending.questions) {
        const { eventId } = question;
        if (this.emittedKeys.has(eventId)) continue;
        // Let transient detail-lookup failures retry on the next poll instead of burning
        // the dedupe key with a generic placeholder. Other requests do not wait for it.
        const detail = await this.inspector
          .readPendingQuestion(entry.threadId, requestId)
          .catch((error: unknown) => {
            if (++question.failedLooks === 1) this.onError?.(error);
          });
        if (!isActive()) break;
        if (!detail && question.failedLooks < UNREADABLE_LOOKS) continue;
        await tell(eventId, {
          title: displayTitle,
          runId,
          kind: "waiting_question",
          ...withDetail(
            `${displayTitle} is waiting on your answer in T3 Code`,
            asksOf(detail ?? {}),
          ),
          observedAt,
        });
      }
      const openApprovals = [...approvals.values()].map(({ eventId }) => eventId);
      for (const eventId of [...openApprovals, ...pending.confirmed]) {
        if (!isActive()) break;
        await tell(eventId, {
          title: displayTitle,
          runId,
          kind: "waiting_approval",
          summary: `${displayTitle} is waiting on your permission approval in T3 Code.`,
          observedAt,
        });
      }
      // A run can end with its question open, and is told below.
      if (!isActive()) return told;
    }

    const runChanged = prevRunId !== undefined && runId !== "none" && prevRunId !== runId;
    const terminalChanged =
      prevStatus !== undefined && (prevStatus !== thread.status || runChanged);
    const finished =
      !busy &&
      ((thread.status === "completed" && (terminalChanged || prevBusy === true)) ||
        (thread.status === "idle" && (runChanged || prevBusy === true)));
    /** What the run wrote last, which is what came of it if it finished. */
    const lastWords = async () => {
      const last = (read.items ?? []).findLast(
        ({ type, runId: itemRun, text }) =>
          type === "assistant_message" &&
          !!text?.trim() &&
          (itemRun == null || runId === "none" || itemRun === runId),
      );
      if (!last?.textTruncated) return last?.text?.trim();
      const whole = await this.inspector
        .readItemText?.(entry.threadId, last.itemId)
        .catch((error: unknown) => void this.onError?.(error));
      return (
        whole?.trim() || `${last.text}…\n\nThis is only the beginning. The rest is in T3 Code.`
      );
    };
    const before = async () => {
      const words = await lastWords();
      return words && `Before that, it wrote:\n\n${words}`;
    };
    if (finished) {
      const outcome = await lastWords();
      await tell(`${entry.threadId}:${runId}:completed:${entry.addedAt}`, {
        title: displayTitle,
        runId,
        kind: "completed",
        summary: `${displayTitle} finished its run in T3 Code${outcome ? "" : ", but nobody knows whether it worked: it left no word of what came of it"}.`,
        ...(outcome && { outcome }),
        observedAt,
      });
    } else if (
      terminalChanged &&
      (thread.status === "interrupted" || thread.status === "cancelled")
    ) {
      const outcome = await before();
      await tell(`${entry.threadId}:${runId}:stopped:${entry.addedAt}`, {
        title: displayTitle,
        runId,
        kind: "stopped",
        summary: `${displayTitle} was ${thread.status} in T3 Code before it finished.`,
        ...(outcome && { outcome }),
        observedAt,
      });
    } else if (
      terminalChanged &&
      (thread.status === "failed" || thread.status === "error" || thread.status === "rolled_back")
    ) {
      // Items are chronological, so the last error is the one that ended the run.
      const errorItem = (read.items ?? []).findLast(
        (item) =>
          item.type === "error" && (item.runId == null || runId === "none" || item.runId === runId),
      );
      const failed = withDetail(`${displayTitle} failed in T3 Code`, errorItem?.text?.trim());
      const outcome = [failed.outcome, await before()].filter(Boolean).join("\n\n");
      await tell(`${entry.threadId}:${runId}:failed:${entry.addedAt}`, {
        title: displayTitle,
        runId,
        kind: "failed",
        summary: failed.summary,
        ...(outcome && { outcome }),
        observedAt,
      });
    }
    // A watch that ended with this run has said so.
    if (thread.archived && !this.over.has(entry))
      await tell(`${entry.threadId}:archived:${entry.addedAt}`, {
        title: displayTitle,
        runId,
        kind: "archived",
        summary: `${displayTitle} was archived in T3 Code, and is no longer watched.`,
        observedAt,
      });
    return told;
  }

  /**
   * After a look, once all that it had to tell was delivered: ends a watch that is over, and stores
   * what the next look goes on from, also after a restart.
   */
  private settle(entry: T3WatchEntry): void {
    if (this.incomplete.has(entry)) return;
    for (const { threadId } of this.retries.values()) if (threadId === entry.threadId) return;
    if (this.over.has(entry)) {
      this.end(entry.threadId, "done");
      return;
    }
    if (!this.store) return;
    const state = this.stateOf(entry);
    if (this.stored.get(entry) === state) return;
    this.store.saveState(entry.threadId, state);
    this.stored.set(entry, state);
  }

  private stateOf(entry: T3WatchEntry): string {
    const { title, lastStatus, lastBusy, lastRunId } = entry;
    const pending = this.pending.get(entry);
    return JSON.stringify({
      title,
      lastStatus,
      lastBusy,
      lastRunId,
      ...(pending && {
        pending: {
          ...pending,
          questions: [...pending.questions],
          approvals: [...pending.approvals],
        },
      }),
      told: openRequests(pending).filter((eventId) => this.emittedKeys.has(eventId)),
    });
  }

  private restore(entry: T3WatchEntry, stored: string): void {
    try {
      const { pending, told, ...state } = t3WatchStateSchema.parse(JSON.parse(stored));
      Object.assign(entry, state);
      if (pending) this.pending.set(entry, pending);
      for (const eventId of told) this.emittedKeys.add(eventId);
      this.stored.set(entry, stored);
    } catch (error) {
      // The watch goes on from its next look, as a new one does.
      this.onError?.(error);
    }
  }

  private async recordIfNew(
    entry: T3WatchEntry,
    key: string,
    draft: EventDraft,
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
      // The end of a watch often follows the end of a run and is never reported again, so it stands
      // alone.
      subjectId: WATCH_ENDS.has(draft.kind) ? `${draft.kind}:${entry.threadId}` : entry.threadId,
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
        this.incomplete.add(entry);
        this.onError?.(error);
        return;
      }
      if (generation !== this.stopGeneration || this.watches.get(entry.threadId) !== entry) return;
      if (retry || this.retries.size >= this.maxEvents) {
        this.incomplete.add(entry);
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
