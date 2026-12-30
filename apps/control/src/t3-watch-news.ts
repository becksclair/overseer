import { PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS, type VoiceLocale } from "@overseer/protocol";
import { newestOwnerSession } from "./caller-messages.ts";
import { cardLanguage } from "./card-language.ts";
import type { Heard, Standing } from "./heard-on-call.ts";
import { type JobStatus, saveJobPages } from "./job-items.ts";
import type { Ledger } from "./ledger.ts";
import { recordSources } from "./source-labels.ts";
import { noteHeard } from "./requests.ts";
import { wholeUpdate } from "./t3-watch-store.ts";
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
const UNNAMED_THREAD: Record<VoiceLocale, string> = {
  en: "A thread in T3 Code",
  "es-ES": "Un hilo de T3 Code",
  "it-IT": "Una conversazione di T3 Code",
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
  /** Reads whether they heard it on the calls of this session. */
  readHeard: (event: WatchEventRecord, sessionId: string) => Promise<Heard>;
  /** Decides which devices a saved update alerts. */
  onSaved: (sessionId: string, dedupeKey: string) => void;
  onError?: ((error: unknown) => void) | undefined;
};

const UNHEARD: Heard = { standing: "open", asksThem: false };

/**
 * Puts what a watched T3 thread had to tell into the owner's inbox, from where it alerts their
 * devices, unless they heard it on a call. Until a call that was given it is over, it can still be
 * told there. After it, what she said is read for it: that a run has ended does not tell them what
 * came of it.
 */
export class T3WatchNews {
  /** The items that ask for something in T3, by their keys. */
  readonly #asking: Map<string, string>;
  /** The sessions whose calls gave her an event to say. */
  readonly #given = new Map<string, Set<string>>();
  /** What was read of it there. Missing while that is still being read. */
  readonly #heard = new Map<string, Heard | undefined>();
  #isClosed = false;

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

  /** She has it to say on the call of this session. */
  given(eventId: string, sessionId: string): void {
    this.#given.set(eventId, (this.#given.get(eventId) ?? new Set()).add(sessionId));
  }

  close(): void {
    this.#isClosed = true;
  }

  #heardOf(event: WatchEventRecord): Heard | undefined {
    const { eventId } = event;
    const sessions = this.#given.get(eventId);
    if (!sessions) return UNHEARD;
    if (this.#heard.has(eventId)) return this.#heard.get(eventId);
    this.#heard.set(eventId, undefined);
    const { readHeard, onError } = this.options;
    void Promise.all([...sessions].map((sessionId) => readHeard(event, sessionId)))
      .catch((error: unknown) => void onError?.(error))
      .then((all = []) => {
        const has = (standing: Standing) => all.some((heard) => heard.standing === standing);
        this.#heard.set(eventId, {
          standing: has("heard") ? "heard" : has("unsure") ? "unsure" : "open",
          asksThem: all.some(({ asksThem }) => asksThem),
        });
        if (!this.#isClosed) this.update();
      })
      .catch((error: unknown) => onError?.(error))
      // It holds for now. If a new call has the news, that one has to be read as well.
      .finally(() => this.#heard.delete(eventId));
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
    // What has been unread for longer is no news. The inbox would have dropped it by now.
    const since = Date.now() - PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS;
    const unheard = rules.unheardOfThreads(since);
    // This runs every few seconds, and finding that conversation takes a while in a long history.
    const sessionId = unheard.length ? newestOwnerSession(ledger.database) : undefined;
    if (!sessionId) return;
    const subjects = new Set<string>();
    for (const event of unheard) {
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
      const heard = isNews && !end ? this.#heardOf(event) : UNHEARD;
      if (!heard) continue;
      try {
        ledger.database.transaction(() => {
          if (isNews && !end && heard.standing !== "heard")
            this.#save(sessionId, event, isRequest, heard);
          // Without a call that was given it, nothing was read of that.
          if (isNews && !end && this.#given.has(event.eventId))
            noteHeard(ledger.database, event.eventId, heard.standing);
          rules.acknowledgeUnread(event.eventId);
        })();
      } catch (error) {
        // It stays unread, and keeps no other news from them.
        this.options.onError?.(error);
        continue;
      }
      this.#given.delete(event.eventId);
      this.#heard.delete(event.eventId);
    }
  }

  #save(
    sessionId: string,
    event: WatchEventRecord,
    isRequest: boolean,
    { standing, asksThem }: Heard,
  ) {
    const { ledger } = this.options;
    const dedupeKey = keyOf(event.eventId);
    const isQuestion = event.kind === "completed" && asksThem;
    // They have perhaps heard it, so it is there to read and alerts nobody.
    const isUnsure = standing === "unsure" && event.kind === "completed" && !isQuestion;
    const items = saveJobPages(ledger, {
      sessionId,
      dedupeKey,
      title: event.title || UNNAMED_THREAD[cardLanguage(ledger, sessionId)],
      text: wholeUpdate(event),
      status: isQuestion ? "needs_decision" : STATUSES[event.kind],
      ...(isUnsure && { priority: "normal" }),
    });
    for (const item of items)
      recordSources(ledger.database, sessionId, item.dedupeKey, [{ kind: "coding" }]);
    if (isRequest && isFromWatch(event)) this.#asking.set(dedupeKey, items[0]!.itemId);
    if (!isUnsure) this.options.onSaved(sessionId, dedupeKey);
  }
}
