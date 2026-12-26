import type { Database } from "bun:sqlite";
import type { EventEnvelope, PhoneInboxItem } from "@overseer/protocol";
import type { JobJudge } from "@overseer/provider-openai";
import { readCleared, type Cleared } from "./call-limits.ts";
import { saveJobItem } from "./job-items.ts";
import { isHiddenReply, REPLY_NOT_SHOWN } from "./source-labels.ts";
import type { Ledger } from "./ledger.ts";
import { wholeReply } from "./voice-note.ts";

/**
 * How long an open app gets to report that the owner has the result in front of them. Somebody who
 * reads the beginning of a long answer, or was only thinking, touches the app within that time.
 */
const SEEN_WAIT_MS = 30_000;
/** How long an app that lost its connection gets to come back. It is not closed until then. */
const RECONNECT_WAIT_MS = 3_000;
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
  const columns = database.query<{ name: string }, []>("PRAGMA table_info(job_alerts)").all();
  if (!columns.some(({ name }) => name === "told_at"))
    database.exec("ALTER TABLE job_alerts ADD COLUMN told_at TEXT");
}

type JobRow = {
  task_id: string;
  session_id: string;
  asked_sequence: number;
  /** The last event that the owner had in front of them. */
  seen_sequence: number;
  created_at: string;
  /** Up to when the owner has what came of it, while a worker still waits for their answer. */
  told_at: string | null;
};

/** What the background workers of a job have done. */
export type JobWorkers = {
  running: boolean;
  /** All that still run wait for the owner to answer a card, which can take them long. */
  onCard: boolean;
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
  /** Whether an open app shows this conversation, so that it can still report it as seen. */
  mayBeSeen: (sessionId: string) => boolean;
  workers: (sessionId: string, taskId: string) => JobWorkers;
  /** Shows the owner what was left for the voice, which may not have come to it. */
  leftForCall: (sessionId: string, note: string) => string;
  /** Decides which devices the saved outcome alerts, before any of them is woken. */
  onSaved?: (sessionId: string, dedupeKey: string) => void;
  onError?: (error: unknown) => void;
  seenWaitMs?: number;
  reconnectWaitMs?: number;
  startDelayMs?: number;
};

/**
 * Puts the outcome of a job that the owner delegated by voice, or typed on any device, into the
 * phone inbox, from where `CardAlerts` brings it to the device they are at, unless they were given
 * it on the call or on a screen. A job is checked only once no call is up, because until then it
 * can still be told there. What it asks them meanwhile is left to `CardAlerts`.
 */
export class JobAlerts {
  readonly #database: Database;
  readonly #seenWaiters = new Set<() => void>();
  readonly #checks = new Map<string, { again: boolean }>();
  /** When an app was last closed or lost its connection. */
  #leftAt = Number.NEGATIVE_INFINITY;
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

  /** The owner delegated a job on their own voice call, or typed it on any device. */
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

  /** A call ended, or a job or a worker finished. */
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
    this.#wake();
    for (const item of this.#unread(sessionId))
      if (item.job?.eventSequence && item.job.eventSequence <= throughSequence)
        this.options.ledger.phoneErrands.markInboxItemReviewed(item.itemId, "read");
  }

  /**
   * An app was closed or lost its connection. It may have been the last that could still report
   * anything as seen.
   */
  appLeft(): void {
    this.#leftAt = Date.now();
    this.#wake();
  }

  #wake() {
    for (const wake of this.#seenWaiters) wake();
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#start);
    this.#wake();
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
    if (!terminalSequence || callActive(sessionId)) return;
    const terminal = this.#event(sessionId, terminalSequence);
    const drop = () => this.#database.run("DELETE FROM job_alerts WHERE task_id = ?", [taskId]);
    // What the owner cancelled is no news to them. Work that stopped by itself says why.
    const stopped = terminal?.type === "TaskCancelled" && terminal.payload.reason;
    if (!terminal || (terminal.type === "TaskCancelled" && !stopped)) return void drop();

    const checkedAt = new Date().toISOString();
    const workers = this.options.workers(sessionId, taskId);
    // The answer is not complete while they work, and their end brings this back here.
    if (workers.running && !workers.onCard) return;
    // What the owner has not answered must not hold back what is there. The rest comes on its own.
    const settle = (item?: () => void) =>
      this.#database.transaction(() => {
        if (workers.running)
          this.#database.run("UPDATE job_alerts SET told_at = ? WHERE task_id = ?", [
            checkedAt,
            taskId,
          ]);
        else drop();
        item?.();
      })();

    const { told_at: toldThrough } = row;
    const isAnswerTold = toldThrough !== null && terminal.createdAt <= toldThrough;
    // The answer can only cover what the job had received by then.
    const later = workers.finished.filter(
      ({ at, toldAt }) =>
        (!toldAt || toldAt > terminal.createdAt) && (!toldThrough || at >= toldThrough),
    );
    if (isAnswerTold && !later.length) return workers.running ? undefined : settle();
    const hasFailed = !isAnswerTold && (!!stopped || terminal.type === "TaskFailed");
    const answer = isAnswerTold
      ? undefined
      : stopped ||
        (terminal.type === "TaskFailed" ? terminal.payload.message : undefined) ||
        (terminal.type === "TaskCompleted" ? terminal.payload.summary : undefined);
    const forVoice =
      !isAnswerTold && "forVoice" in terminal.payload ? terminal.payload.forVoice : undefined;
    const withNote = (note: string | undefined) =>
      [wholeReply(answer, note), ...later.map(({ text }) => text)].filter(Boolean).join("\n\n");

    if (!later.length && (await this.#wasSeen(row, terminalSequence))) return settle();
    const cleared = readCleared(this.#database, sessionId);
    const said = this.#saidSince(sessionId, since, "AssistantTurnFinal", cleared);
    const asked = this.#saidSince(sessionId, since, "UserTurnFinal", cleared);
    // Whether something was said about the outcome, or whether it asks the owner something, only a
    // model can tell. Without words on a call, a failure leaves nothing to decide.
    const isOpen = said.length > 0 || asked.length > 0 || later.length > 0 || !hasFailed;
    // After a Reset no model reads the job or the words around it. The owner is rather told twice.
    const verdict =
      cleared.at >= since || !isOpen
        ? undefined
        : await this.options.judge?.(
            {
              request: this.#request(row),
              result: withNote(forVoice),
              said,
              asked,
              callPlaced: ledger.phoneErrands
                .listErrands({ sessionId })
                .some(({ createdAt }) => createdAt >= since),
            },
            commandId,
          );
    // A new call can tell them, so the job is checked again when that one ends.
    if (this.#closed || callActive(sessionId)) return;
    // That it did not work out is no news to them then, but why is.
    const isReasonOwed = hasFailed && ledger.wasToldWithoutReason(terminal);
    // An errand reports its own outcome.
    if ((verdict?.told && !isReasonOwed) || verdict?.stands === "calling") return settle();
    // They may have read it meanwhile.
    if (!later.length && this.#seenThrough(taskId) >= terminalSequence) return settle();
    const status =
      verdict?.stands === "needs_decision" ? "needs_decision" : hasFailed ? "failed" : "finished";
    settle(() =>
      this.#save(
        this.#subject(row),
        status,
        withNote(forVoice && this.options.leftForCall(sessionId, forVoice)) ||
          "The job finished without a written result.",
        later.length ? undefined : terminalSequence,
        toldThrough,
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
    after?: string | null,
  ) {
    const dedupeKey = `job:${key}:${eventSequence ?? (after ? `workers:${after}` : "workers")}`;
    saveJobItem(this.options.ledger.phoneErrands, {
      sessionId,
      dedupeKey,
      title,
      text,
      status,
      ...(eventSequence && { eventSequence }),
    });
    this.options.onSaved?.(sessionId, dedupeKey);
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
    while (!seen() && !this.#closed) {
      const until = this.options.mayBeSeen(session_id)
        ? deadline
        : Math.min(deadline, this.#leftAt + (this.options.reconnectWaitMs ?? RECONNECT_WAIT_MS));
      const left = until - Date.now();
      if (left <= 0) break;
      await this.#pause(left);
    }
    return seen();
  }

  /** Ends early when the owner sees something, an app is closed or this closes. */
  async #pause(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, ms);
    this.#seenWaiters.add(resolve);
    await promise;
    clearTimeout(timer);
    this.#seenWaiters.delete(resolve);
  }
}
