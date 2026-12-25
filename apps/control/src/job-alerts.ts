import type { Database } from "bun:sqlite";
import {
  PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  PHONE_INBOX_SUMMARY_MAX,
  type EventEnvelope,
  type PhoneInboxItem,
} from "@overseer/protocol";
import type { JobJudge } from "@overseer/provider-openai";
import { readCleared, type Cleared } from "./call-limits.ts";
import { isHiddenReply, REPLY_NOT_SHOWN } from "./source-labels.ts";
import type { Ledger } from "./ledger.ts";
import { wholeReply } from "./voice-note.ts";

/** How long an open app gets to report that the owner has the result in front of them. */
const SEEN_WAIT_MS = 3_000;
/** After a restart a phone that was on a call reconnects first, and hears the result there. */
const START_DELAY_MS = 10_000;

/** One row for each delegated or typed job whose outcome the owner may not have been given yet. */
export function migrateJobAlerts(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS job_alerts (
      task_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      asked_sequence INTEGER NOT NULL DEFAULT 0,
      seen_sequence INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    ) STRICT;
  `);
}

type JobRow = {
  task_id: string;
  session_id: string;
  asked_sequence: number;
  /** The last event that the owner had in front of them. */
  seen_sequence: number;
  created_at: string;
};

/** What the background workers of a job have done. */
export type JobWorkers = {
  running: boolean;
  /** Oldest first. Workers that were stopped on purpose are left out. */
  finished: ReadonlyArray<{
    at: string;
    /** When the job itself received this result, if it did. */
    toldAt?: string;
    text: string;
  }>;
};

type JobAlertsOptions = {
  ledger: Ledger;
  judge?: (input: Parameters<JobJudge>[0], commandId: string) => ReturnType<JobJudge>;
  /** Whether a call of this conversation is up, starting or reconnecting. */
  callActive: (sessionId: string) => boolean;
  /** Whether an app has this conversation open now. */
  appConnected: (sessionId: string) => boolean;
  workers: (sessionId: string, taskId: string) => JobWorkers;
  /** The card of a typed request that waits for the owner's answer now, and whether they left. */
  approval?: (
    sessionId: string,
    taskId: string,
    commandId: string,
  ) => { approvalId: string; reason: string; away: boolean } | undefined;
  onError?: (error: unknown) => void;
  seenWaitMs?: number;
  startDelayMs?: number;
};

/**
 * Puts the outcome of a job that the owner delegated by voice, or typed on their phone or tablet,
 * into the phone inbox, from where it alerts a locked phone, unless they were given it on the call
 * or on a screen. What the job asks them goes the same way. A job is checked only once no call is up, because until then it can still
 * be told there.
 */
export class JobAlerts {
  readonly #database: Database;
  readonly #seenWaiters = new Set<() => void>();
  readonly #checks = new Map<string, { again: boolean }>();
  /** Approvals live no longer than the daemon, so neither does the note that one was announced. */
  readonly #announced = new Set<string>();
  #start: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(private readonly options: JobAlertsOptions) {
    this.#database = options.ledger.database;
  }

  /** Checks what an earlier run of the daemon left open. */
  start(): void {
    const sessions = this.#database
      .query<{ session_id: string }, []>("SELECT DISTINCT session_id FROM job_alerts")
      .all();
    if (!sessions.length) return;
    this.#start = setTimeout(() => {
      for (const { session_id } of sessions) this.changed(session_id);
    }, this.options.startDelayMs ?? START_DELAY_MS);
  }

  /** The owner delegated a job on their own voice call, or typed it on their phone or tablet. */
  track(sessionId: string, taskId: string): void {
    this.#database.run(
      "INSERT OR IGNORE INTO job_alerts (task_id, session_id, created_at) VALUES (?, ?, ?)",
      [taskId, sessionId, new Date().toISOString()],
    );
  }

  /** What the owner asked for as they hung up is not known to have worked, and nobody could say so. */
  notStarted(sessionId: string, request: string, requestId: string): void {
    this.#save(
      { sessionId, key: requestId, title: request },
      "failed",
      "You said this as you hung up, but it may not have gone through. Ask again if you still want it.",
    );
  }

  /** A call ended, a job or a worker finished, or a job asked something. */
  changed(sessionId: string, taskId?: string): void {
    if (this.#closed) return;
    const rows = this.#database
      .query<JobRow, [string]>("SELECT * FROM job_alerts WHERE session_id = ?")
      .all(sessionId);
    for (const row of rows) if (!taskId || row.task_id === taskId) void this.#run(row.task_id);
  }

  /** The owner had this conversation open in front of them, up to this event. */
  seen(sessionId: string, throughSequence: number): void {
    this.#database.run(
      "UPDATE job_alerts SET seen_sequence = MAX(seen_sequence, ?) WHERE session_id = ?",
      [throughSequence, sessionId],
    );
    for (const wake of this.#seenWaiters) wake();
    for (const item of this.#unread(sessionId))
      if (item.job?.eventSequence && item.job.eventSequence <= throughSequence)
        this.options.ledger.phoneErrands.markInboxItemReviewed(item.itemId, "read");
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#start);
    for (const wake of this.#seenWaiters) wake();
  }

  /** One check at a time for each job, and one more if something changed meanwhile. */
  async #run(taskId: string): Promise<void> {
    const running = this.#checks.get(taskId);
    if (running) {
      running.again = true;
      return;
    }
    const check = { again: true };
    this.#checks.set(taskId, check);
    try {
      while (check.again && !this.#closed) {
        check.again = false;
        await this.#check(taskId);
      }
    } catch (error) {
      if (!this.#closed) this.options.onError?.(error);
    } finally {
      this.#checks.delete(taskId);
    }
  }

  async #check(taskId: string): Promise<void> {
    const { ledger, callActive } = this.options;
    const row = this.#database
      .query<JobRow, [string]>("SELECT * FROM job_alerts WHERE task_id = ?")
      .get(taskId);
    if (!row) return;
    const { session_id: sessionId, created_at: since } = row;

    const job =
      ledger.delegationForTask(sessionId, taskId) ?? ledger.taskOutcome(sessionId, taskId);
    if (!job) return;
    const { terminalEventSequence: terminalSequence, commandId } = job;
    const waitingCard = () => this.options.approval?.(sessionId, taskId, commandId);
    const card = waitingCard();
    const request = terminalSequence ? null : ledger.projectedTaskRequest(sessionId, taskId);
    // A question that was answered, or that the job went past, is no longer open.
    const asked = request?.event.sequence;
    for (const item of this.#unread(sessionId)) {
      if (!item.dedupeKey.startsWith(`job:${taskId}:`)) continue;
      const open = item.dedupeKey.startsWith(`job:${taskId}:card:`)
        ? item.dedupeKey === `job:${taskId}:card:${card?.approvalId}`
        : item.job?.eventSequence === asked;
      if (!open) ledger.phoneErrands.markInboxItemReviewed(item.itemId, "acted");
    }
    if (callActive(sessionId)) return;

    if (card) {
      if (this.#announced.has(card.approvalId) || !card.away) return;
      // A connection that drops for a moment comes back by itself.
      await this.#pause(this.options.seenWaitMs ?? SEEN_WAIT_MS);
      if (this.#closed || callActive(sessionId)) return;
      const still = waitingCard();
      if (still?.approvalId !== card.approvalId || !still.away) return;
      this.#announced.add(card.approvalId);
      this.#save(
        this.#subject(row),
        "needs_decision",
        `${card.reason}\n\nOpen the conversation to approve or deny it. Nothing is done until you answer.`,
        undefined,
        `card:${card.approvalId}`,
      );
      return;
    }

    if (!terminalSequence) {
      if (!request || request.event.sequence <= row.asked_sequence) return;
      // The question may have been heard on the call, but the job still waits for the answer.
      const seen = await this.#wasSeen(row, request.event.sequence);
      if (this.#closed || callActive(sessionId)) return;
      const still = ledger.projectedTaskRequest(sessionId, taskId);
      if (still?.event.sequence !== request.event.sequence) return;
      this.#database.transaction(() => {
        this.#database.run("UPDATE job_alerts SET asked_sequence = ? WHERE task_id = ?", [
          request.event.sequence,
          taskId,
        ]);
        if (!seen)
          this.#save(
            this.#subject(row),
            "needs_decision",
            questionText(request.event),
            request.event.sequence,
          );
      })();
      return;
    }

    const terminal = this.#event(sessionId, terminalSequence);
    const settle = (item?: () => void) =>
      this.#database.transaction(() => {
        this.#database.run("DELETE FROM job_alerts WHERE task_id = ?", [taskId]);
        item?.();
      })();
    // What the owner cancelled is no news to them. Work that stopped by itself says why.
    const stopped = terminal?.type === "TaskCancelled" && terminal.payload.reason;
    if (!terminal || (terminal.type === "TaskCancelled" && !stopped)) return settle();

    const workers = this.options.workers(sessionId, taskId);
    // The answer is not complete while they work, and their end brings this back here.
    if (workers.running) return;
    // The answer can only cover what the job had received by then.
    const later = workers.finished.filter(({ toldAt }) => !toldAt || toldAt > terminal.createdAt);
    const answer = wholeReply(
      stopped ||
        (terminal.type === "TaskFailed" ? terminal.payload.message : undefined) ||
        (terminal.type === "TaskCompleted" ? terminal.payload.summary : undefined),
      "forVoice" in terminal.payload ? terminal.payload.forVoice : undefined,
    );
    const result = [answer, ...later.map(({ text }) => text)].filter(Boolean).join("\n\n");

    if (!later.length && (await this.#wasSeen(row, terminalSequence))) return settle();
    // After a Reset no model reads the job or the words around it. The owner is rather told twice.
    const cleared = readCleared(this.#database, sessionId);
    const verdict =
      cleared.at >= since
        ? undefined
        : await this.options.judge?.(
            {
              request: this.#request(row),
              result,
              said: this.#saidSince(sessionId, since, "AssistantTurnFinal", cleared),
              asked: this.#saidSince(sessionId, since, "UserTurnFinal", cleared),
              callPlaced: ledger.phoneErrands
                .listErrands({ sessionId })
                .some(({ createdAt }) => createdAt >= since),
            },
            commandId,
          );
    // A new call can tell them, so the job is checked again when that one ends.
    if (this.#closed || callActive(sessionId)) return;
    // An errand reports its own outcome.
    if (verdict?.told || verdict?.stands === "calling") return settle();
    // They may have read it meanwhile.
    if (!later.length && this.#seenThrough(taskId) >= terminalSequence) return settle();
    const status =
      verdict?.stands === "needs_decision"
        ? "needs_decision"
        : stopped || terminal.type === "TaskFailed"
          ? "failed"
          : "finished";
    settle(() =>
      this.#save(
        this.#subject(row),
        status,
        result || "The job finished without a written result.",
        later.length ? undefined : terminalSequence,
      ),
    );
  }

  #subject(row: JobRow) {
    return { sessionId: row.session_id, key: row.task_id, title: this.#request(row) };
  }

  #save(
    { sessionId, key, title }: { sessionId: string; key: string; title: string },
    status: NonNullable<PhoneInboxItem["job"]>["status"],
    text: string,
    eventSequence?: number,
    about = String(eventSequence ?? "workers"),
  ) {
    const itemId = crypto.randomUUID();
    const now = Date.now();
    const at = new Date(now).toISOString();
    this.options.ledger.phoneErrands.upsertInboxItem({
      itemId,
      kind: "job_result",
      priority: "high",
      state: "unread",
      sessionId,
      title: shorten(title, 160, "…"),
      summary: shorten(
        text,
        PHONE_INBOX_SUMMARY_MAX,
        "…\n\nThis is only the beginning. The rest is in the conversation.",
      ),
      job: { status, ...(eventSequence && { eventSequence }) },
      lockScreenSummary:
        status === "needs_decision"
          ? "A job needs your decision."
          : status === "failed"
            ? "A job could not be finished."
            : "A job is finished.",
      actions: [],
      deepLink: `overseer://phone-inbox/${itemId}`,
      createdAt: at,
      updatedAt: at,
      expiresAt: new Date(now + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS).toISOString(),
      dedupeKey: `job:${key}:${about}`,
    });
  }

  #unread(sessionId: string) {
    return this.options.ledger.phoneErrands
      .listInboxItems({ kind: "job_result", limit: 200 })
      .filter((item) => item.sessionId === sessionId && item.state === "unread");
  }

  #event(sessionId: string, sequence: number): EventEnvelope | undefined {
    return this.options.ledger
      .replay(sessionId, sequence - 1)
      .events.find((event) => event.sequence === sequence);
  }

  /** The job in the owner's own words. */
  #request({ session_id, task_id }: JobRow): string {
    const { ledger } = this.options;
    const job =
      ledger.delegationForTask(session_id, task_id) ?? ledger.taskOutcome(session_id, task_id);
    const dispatch = job && ledger.taskDispatchForCommand(job.commandId);
    return dispatch?.instruction.trim() || "Your request";
  }

  /** What either of them said on calls of this conversation since then, for a judge to read. */
  #saidSince(
    sessionId: string,
    at: string,
    turn: "AssistantTurnFinal" | "UserTurnFinal",
    cleared: Cleared,
  ): string[] {
    return this.#database
      .query<{ eventId: string; sequence: number; text: string }, [string, string, string]>(
        `SELECT event_id AS eventId, sequence, envelope_json->>'$.payload.text' AS text
         FROM session_events
         WHERE session_id = ? AND event_type = ? AND created_at >= ?
           AND envelope_json->>'$.source' = 'openai'
           AND envelope_json->>'$.ingestionPolicy' IS NOT 'exclude'
         ORDER BY sequence`,
      )
      .all(sessionId, turn, at)
      .flatMap((said) => {
        if (cleared.hides(said)) return [];
        return isHiddenReply(this.#database, sessionId, said.eventId) ? REPLY_NOT_SHOWN : said.text;
      });
  }

  #seenThrough(taskId: string): number {
    return (
      this.#database
        .query<{ seen_sequence: number }, [string]>(
          "SELECT seen_sequence FROM job_alerts WHERE task_id = ?",
        )
        .get(taskId)?.seen_sequence ?? 0
    );
  }

  /** Whether the owner had this event in front of them. An open app gets a moment to say so. */
  async #wasSeen({ task_id, session_id }: JobRow, sequence: number): Promise<boolean> {
    const seen = () => this.#seenThrough(task_id) >= sequence;
    const deadline = Date.now() + (this.options.seenWaitMs ?? SEEN_WAIT_MS);
    while (!seen() && !this.#closed && this.options.appConnected(session_id)) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      await this.#pause(left);
    }
    return seen();
  }

  /** Ends early when the owner sees something or this closes. */
  async #pause(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, ms);
    this.#seenWaiters.add(resolve);
    await promise;
    clearTimeout(timer);
    this.#seenWaiters.delete(resolve);
  }
}

function questionText(event: EventEnvelope): string {
  if (event.type === "TaskQuestion")
    return event.payload.questions
      .map(({ question, options }) =>
        [question, ...options.map(({ label }) => `• ${label}`)].join("\n"),
      )
      .join("\n\n");
  return event.type === "TaskApprovalRequired" ? event.payload.prompt : "";
}

/** Cuts at a whole character and says that it did. */
function shorten(text: string, max: number, note: string): string {
  if (text.length <= max) return text;
  return text.slice(0, max - note.length).replace(/\p{Surrogate}$/u, "") + note;
}
