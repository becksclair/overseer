import { PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS } from "@overseer/protocol";
import { newestOwnerSession } from "./caller-messages.ts";
import { type JobStatus, saveJobItem } from "./job-items.ts";
import type { Ledger } from "./ledger.ts";
import type { WatchEventRecord, WatchRulesBroker } from "./watch-rules.ts";
import { codingEnd } from "./worker-jobs.ts";

const REQUESTS: ReadonlySet<string> = new Set(["waiting_approval", "waiting_question"]);
/** Nothing was finished when a watch ends because its thread is elsewhere or gone. */
const STATUSES: Readonly<Record<string, JobStatus>> = {
  waiting_approval: "needs_decision",
  waiting_question: "needs_decision",
  completed: "finished",
  failed: "failed",
  stopped: "failed",
};
const KEY = "t3:";
/** The ID of an event holds that of its thread, which can be longer than a key may be. */
const keyOf = (eventId: string) =>
  KEY + new Bun.CryptoHasher("sha256").update(eventId).digest("hex");

/** An admin client can report a request too. Nobody here sees when that one is answered. */
const isFromWatch = ({ eventId, kind }: WatchEventRecord) => eventId.includes(`:${kind}:`);

type T3WatchNewsOptions = {
  ledger: Ledger;
  rules: Pick<WatchRulesBroker, "unheardOfThreads" | "acknowledgeUnread">;
  /** The events that told of the requests that are still open in T3. */
  openRequests: () => string[];
  /** Whether a call that the owner is on was given this event, and can still tell them. */
  isOnCall: (eventId: string) => boolean;
  /** Decides which devices a saved update alerts. */
  onSaved: (sessionId: string, dedupeKey: string) => void;
};

/**
 * Puts what a watched T3 thread had to tell into the owner's inbox, from where it alerts their
 * devices, unless they heard it on a call. Until a call that was given it is over, it can still be
 * told there.
 */
export class T3WatchNews {
  /** The items that ask for something in T3, by their keys. */
  readonly #asking: Map<string, string>;

  constructor(private readonly options: T3WatchNewsOptions) {
    this.#asking = new Map(
      options.ledger.phoneErrands
        .listInboxItems({ kind: "job_result", limit: 200 })
        .filter(
          ({ dedupeKey, job, state }) =>
            dedupeKey.startsWith(KEY) && job?.status === "needs_decision" && state !== "acted",
        )
        .map(({ dedupeKey, itemId }) => [dedupeKey, itemId]),
    );
  }

  /** Called after each look at the watched threads. */
  update(): void {
    const { ledger, rules, isOnCall } = this.options;
    const open = new Set(this.options.openRequests().map(keyOf));
    for (const [key, itemId] of this.#asking) {
      if (open.has(key)) continue;
      ledger.phoneErrands.markInboxItemReviewed(itemId, "acted");
      this.#asking.delete(key);
    }
    const sessionId = newestOwnerSession(ledger.database);
    if (!sessionId) return;
    const subjects = new Set<string>();
    // What has been unread for longer is no news. The inbox would have dropped it by now.
    const since = Date.now() - PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS;
    for (const event of rules.unheardOfThreads(since)) {
      const isRequest = REQUESTS.has(event.kind);
      // As on a call, the newest of what a thread did stands for the rest.
      const isNews = isRequest
        ? open.has(keyOf(event.eventId)) || !isFromWatch(event)
        : !event.subjectId || !subjects.has(event.subjectId);
      if (!isRequest && event.subjectId) subjects.add(event.subjectId);
      // The owner hears of their own job with what came of it. Until then it stays unread here, so
      // that nothing takes it for told.
      const end = codingEnd(ledger.database, event);
      if (end === "awaited") continue;
      if (isNews && isOnCall(event.eventId)) continue;
      if (isNews && !end) this.#save(sessionId, event, isRequest);
      rules.acknowledgeUnread(event.eventId);
    }
  }

  #save(sessionId: string, event: WatchEventRecord, isRequest: boolean) {
    const dedupeKey = keyOf(event.eventId);
    const { itemId } = saveJobItem(this.options.ledger.phoneErrands, {
      sessionId,
      dedupeKey,
      title: event.title || "A thread in T3 Code",
      text: event.summary,
      status: STATUSES[event.kind],
    });
    if (isRequest && isFromWatch(event)) this.#asking.set(dedupeKey, itemId);
    this.options.onSaved(sessionId, dedupeKey);
  }
}
