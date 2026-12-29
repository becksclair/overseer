import type { Database } from "bun:sqlite";
import {
  assistantMessageSequence,
  type EventEnvelope,
  joinSources,
  PHONE_INBOX_SUMMARY_MAX,
  type PhoneErrandRecord,
  type PhoneInboxItem,
  type Sources,
} from "@overseer/protocol";
import { type EntryJudges, type JobJudge, partsOf, sentencesOf } from "@overseer/provider-openai";
import { readCleared, type Cleared } from "./call-limits.ts";
import { readRepliesSince } from "./said-elsewhere.ts";
import { idOf, type SavedThing } from "./done-so-far.ts";
import { saveJobItem } from "./job-items.ts";
import {
  isHiddenReply,
  isHiddenTask,
  recordedSources,
  recordSources,
  REPLY_NOT_SHOWN,
} from "./source-labels.ts";
import type { Ledger } from "./ledger.ts";
import type { EndedWork } from "./own-posts.ts";
import { wholeReply } from "./voice-note.ts";
import type { ResultItem, SaidOnCall } from "./worker-results.ts";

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
  if (!columns.some(({ name }) => name === "rules"))
    database.exec("ALTER TABLE job_alerts ADD COLUMN rules TEXT");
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
  /**
   * What it did to their standing rules and reminders and nobody is known to have told them, by ID.
   * The column is from when it held only rules.
   */
  rules: string | null;
};

const savedOf = ({ rules }: Pick<JobRow, "rules">) =>
  JSON.parse(rules ?? "{}") as Record<string, SavedThing>;

/** What the background workers of a job have done. */
export type JobWorkers = {
  running: boolean;
  /** All that still run wait for the owner to answer a card, which can take them long. */
  onCard: boolean;
  /** Only delayed reads remain, including checks on purchases. */
  onlyLooks: boolean;
  /** Oldest first. Workers that were stopped on purpose are left out, but for those that are owed. */
  finished: ReadonlyArray<{
    at: string;
    /** The parent can finish successfully even when this worker failed. */
    failed?: boolean;
    /** They are told of it although they called the job off, as something is still open for them. */
    isOwed?: boolean;
    /** When the job itself received this result, if it did. */
    toldAt?: string;
    /** Whether the owner has heard it on a call. */
    said: SaidOnCall;
    text: string;
    /** The complete report for the Brain, including references and later corrections. */
    report?: ResultItem;
    sources: Sources;
  }>;
};

/** A message that she wrote to the owner unasked, which they may not have seen yet. */
const POST = "post:";
/** An outcome that waits in the inbox, by its key there, until she has written to them about it. */
const ITEM = "item:";
export const itemAlert = (dedupeKey: string) => `${ITEM}${dedupeKey}`;

const statusOf = (errand: PhoneErrandRecord | undefined): EndedWork["status"] =>
  errand?.pendingQuestion
    ? "needs_decision"
    : errand?.state === "failed" || errand?.state === "unanswered"
      ? "failed"
      : "finished";

/** One thing that came of a job, which they can know without the rest. */
type Part = {
  text: string;
  /** What the owner reads for it, if that is not the same. */
  shown?: string;
  /** The worker's result that it is from. Without one she answered it herself. */
  of?: JobWorkers["finished"][number];
  /** It is from the records of their rules and reminders, whatever the answer says. */
  saved?: SavedThing;
};
const isAnswer = ({ of, saved }: Part) => !of && !saved;
const isHeardOnCall = ({ said }: JobWorkers["finished"][number]) => said === "yes";
/** What somebody said on a call, and where the record has it. */
type Turn = { sequence: number; text: string; isTalkedOver: boolean };
const textsOf = (turns: readonly Turn[]) => turns.map(({ text }) => text);
const inOrder = (said: readonly Turn[], asked: readonly Turn[]) =>
  [
    ...said.map((turn) => ({ ...turn, role: "assistant" as const })),
    ...asked.map((turn) => ({ ...turn, role: "user" as const })),
  ].toSorted((a, b) => a.sequence - b.sequence);
const joined = (texts: readonly (string | false | undefined)[]) =>
  texts.filter(Boolean).join("\n\n");

/** The words, their sources and what the owner heard can change before delivery.
 * Accepting the report changes toldAt without changing any of those facts. */
const stateOf = (finished: JobWorkers["finished"]) =>
  JSON.stringify(
    finished.map(({ at, failed, text, said, report, sources }) => [
      at,
      failed,
      text,
      said,
      report,
      sources,
    ]),
  );

type JobAlertsOptions = {
  ledger: Ledger;
  judge?: (input: Parameters<JobJudge>[0], commandId: string) => ReturnType<JobJudge>;
  entry?: {
    [Judge in keyof EntryJudges]: (
      input: Parameters<EntryJudges[Judge]>[0],
      commandId: string,
    ) => ReturnType<EntryJudges[Judge]>;
  };
  /** Whether a call of this conversation is up, starting or reconnecting, or a caller has it. */
  callActive: (sessionId: string) => boolean;
  /** Whether an open app shows this conversation, so that it can still report it as seen. */
  mayBeSeen: (sessionId: string) => boolean;
  workers: (sessionId: string, taskId: string) => JobWorkers;
  /** Since when it was known what came of what the owner approved for this task, if anything. */
  outcomeKnownAt: (sessionId: string, taskId: string) => number | undefined;
  /** Shows the owner what was left for the voice, which may not have come to it. */
  leftForCall: (sessionId: string, note: string) => string;
  /** Says of something that she was still at that the work on it has ended. */
  nothingMoreComes: (sessionId: string) => string;
  /**
   * What became of a rule or a reminder, for the judge and for the owner. Nothing if it is no longer
   * so, as when they removed it since or the reminder has come up.
   */
  savedNews?: (sessionId: string, saved: SavedThing) => { text: string; shown: string } | undefined;
  /** How the reminders with these IDs, and those that were set since then, stand now. */
  remindersNow?: (
    sessionId: string,
    since: string,
    ids: readonly string[],
  ) => ReadonlyArray<{ id: string; text: string }>;
  /** What her answer cannot have told, for her to write to the owner. Without it they get it raw. */
  tell?: (work: EndedWork) => void;
  /** Whether the owner is on a call that cannot be told of this. They are not written to then. */
  isOutOfReach?: (work: EndedWork) => boolean;
  /** Where an inbox item has its outcome from. Left out if no model may read it. */
  itemSources?: (item: PhoneInboxItem) => Sources | undefined;
  /** Whether a watch has told the owner that the work of an inbox item ended. */
  isToldByWatch?: (dedupeKey: string) => boolean;
  /** The chat can have been given a result while she was waiting to write. */
  givenToChatSince?: (sessionId: string, report: ResultItem, after: string) => boolean;
  /** The writing thread may have received these on an earlier turn, including one interrupted. */
  knownReports?: (sessionId: string) => ReadonlyMap<string, ResultItem>;
  /** The thread received this exact report, as it was when the offer was made. */
  given?: (report: ResultItem, at: string) => void;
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
  /**
   * When each turn of a call began, by its event, while a job of its session is open. The ledger
   * has only when it was recorded. After a restart nobody knows that any more.
   */
  readonly #heardFrom = new Map<string, Map<string, number>>();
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

  /** The job did this, which the owner is told even if its answer leaves it out. */
  saved(taskId: string, what: SavedThing): void {
    this.#updateSaved(taskId, (saved) => ({ ...saved, [idOf(what)]: what }));
  }

  /** They have heard it on the call. */
  savedHeard(taskId: string, what: SavedThing): void {
    const id = idOf(what);
    this.#updateSaved(taskId, ({ [id]: known, ...others }) =>
      // It can have been changed once more since.
      known && !Bun.deepEquals(known, what) ? { ...others, [id]: known } : others,
    );
  }

  #updateSaved(
    taskId: string,
    update: (saved: Record<string, SavedThing>) => Record<string, SavedThing>,
  ) {
    const row = this.#database
      .query<Pick<JobRow, "rules">, [string]>("SELECT rules FROM job_alerts WHERE task_id = ?")
      .get(taskId);
    if (!row) return;
    const saved = update(savedOf(row));
    this.#database.run("UPDATE job_alerts SET rules = ? WHERE task_id = ?", [
      Object.keys(saved).length ? JSON.stringify(saved) : null,
      taskId,
    ]);
  }

  /** She is to tell the owner of this inbox item, which alerts nobody until then. */
  tellItem(sessionId: string, dedupeKey: string): void {
    this.track(sessionId, itemAlert(dedupeKey));
    // Begin delivery only after the inbox transaction commits.
    queueMicrotask(() => this.changed(sessionId, itemAlert(dedupeKey)));
  }

  /**
   * The owner is on a call now, for as long as they like. What waits in the inbox is told there or
   * alerts them.
   */
  callStarted(): void {
    const sessions = this.#database
      .query<{ session_id: string }, [string]>(
        "SELECT DISTINCT session_id FROM job_alerts WHERE task_id GLOB ? || '*'",
      )
      .all(ITEM);
    for (const { session_id } of sessions) this.changed(session_id);
  }

  /** Only the notice goes to the owner. Nothing from a locked turn belongs in the inbox. */
  spokeWhileUnlocking(sessionId: string, turnId: string): void {
    this.#save(
      { sessionId, key: turnId, title: "Your phone call" },
      "failed",
      "I couldn't act on words spoken with the passphrase. If you asked for something, please say it again or send it in chat.",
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
    for (const { task_id: key } of rows) if (!taskId || key === taskId) void this.#run(key);
  }

  /**
   * She wrote this to the owner in the chat, as the event `sequence`. It is in their inbox from now
   * on. Call the returned function once that is committed: it alerts them if they do not see it.
   */
  posted(
    sessionId: string,
    { eventId, sequence, objectives }: Pick<EventEnvelope, "eventId" | "sequence" | "objectives">,
    text: string,
    works?: readonly Pick<EndedWork, "about" | "status">[],
  ): () => void {
    const key = `${POST}${eventId}`;
    const status = (["needs_decision", "failed"] as const).find((worst) =>
      works?.some((work) => work.status === worst),
    );
    saveJobItem(this.options.ledger.phoneErrands, {
      sessionId,
      dedupeKey: key,
      text,
      ...(works && { status: status ?? "finished", eventSequence: sequence }),
      ...(!works || objectives?.length
        ? { title: this.#messageTitle(sessionId), message: { sequence } }
        : { title: works.map(({ about }) => about).join("; ") }),
      priority: "normal",
    });
    this.track(sessionId, key);
    return () => this.changed(sessionId, key);
  }

  #messageTitle(sessionId: string) {
    try {
      const persona = this.options.ledger.personaSnapshot(sessionId);
      const name = persona.id === "base" ? "Overseer" : persona.displayName;
      if (name.trim() && name.length <= 145 && !/\p{Cc}/u.test(name))
        return name + " wrote to you.";
    } catch {
      // A conversation can predate persona snapshots.
    }
    return "Your assistant wrote to you.";
  }

  /** The owner had this conversation open in front of them, up to this event. */
  seen(sessionId: string, throughSequence: number): void {
    this.#database.run(
      "UPDATE job_alerts SET seen_sequence = MAX(seen_sequence, ?) WHERE session_id = ?",
      [throughSequence, sessionId],
    );
    this.#wake();
    for (const item of this.#unread(sessionId)) {
      const sequence = item.job?.eventSequence ?? assistantMessageSequence(item);
      if (sequence && sequence <= throughSequence)
        this.options.ledger.phoneErrands.markInboxItemReviewed(item.itemId, "read");
    }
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

  /** Somebody spoke on a call. Without `heardFrom` it can have told nobody what came of a card. */
  spoke(sessionId: string, eventId: string, heardFrom: number | undefined): void {
    const isAnyOpen = this.#database
      .query("SELECT 1 FROM job_alerts WHERE session_id = ? LIMIT 1")
      .get(sessionId);
    if (!isAnyOpen) return void this.#heardFrom.delete(sessionId);
    const turns = this.#heardFrom.get(sessionId) ?? new Map<string, number>();
    this.#heardFrom.set(sessionId, turns);
    if (heardFrom === undefined) turns.delete(eventId);
    else turns.set(eventId, heardFrom);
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

  async #check(key: string): Promise<void> {
    const { ledger, callActive } = this.options;
    const row = this.#database
      .query<JobRow, [string]>("SELECT * FROM job_alerts WHERE task_id = ?")
      .get(key);
    if (!row) return;
    if (key.startsWith(POST)) return this.#checkPost(row);
    if (key.startsWith(ITEM)) return this.#checkItem(row);
    const { session_id: sessionId, created_at: since, told_at: toldThrough } = row;

    const job = ledger.delegationForTask(sessionId, key) ?? ledger.taskOutcome(sessionId, key);
    if (!job) return;
    const { terminalEventSequence: terminalSequence, commandId } = job;
    if (!terminalSequence || callActive(sessionId)) return;
    const terminal = this.#event(sessionId, terminalSequence);
    const task = ledger.taskDispatchForCommand(commandId);
    const isFromCall = task !== null && ledger.isFromCall(task);
    const drop = () => this.#database.run("DELETE FROM job_alerts WHERE task_id = ?", [key]);
    if (!terminal) return void drop();
    // What the owner cancelled is no news to them. Work that stopped by itself says why.
    const stopped = terminal.type === "TaskCancelled" && terminal.payload.reason;
    const isCalledOff = terminal.type === "TaskCancelled" && !stopped;

    const checkedAt = new Date().toISOString();
    const readWorkers = () => this.options.workers(sessionId, key);
    const workers = readWorkers();
    // The answer is not complete while they work, and their end brings this back here.
    if (workers.running && (isCalledOff || (!workers.onCard && !workers.onlyLooks))) return;
    // What finished in this very millisecond could not be told from what follows it.
    if (workers.running && workers.finished.some(({ at }) => at === checkedAt)) {
      await Bun.sleep(1);
      return this.#check(key);
    }
    // What the owner has not answered must not hold back what is there. The rest comes on its own.
    const settle = (item?: () => void) =>
      this.#database.transaction(() => {
        if (workers.running)
          this.#database.run("UPDATE job_alerts SET told_at = ?, rules = NULL WHERE task_id = ?", [
            checkedAt,
            key,
          ]);
        else drop();
        item?.();
      })();

    const isAnswerTold = isCalledOff || (toldThrough !== null && terminal.createdAt <= toldThrough);
    const cleared = readCleared(this.#database, sessionId);
    const knownAt = this.options.outcomeKnownAt(sessionId, key);
    const isOutcome = knownAt !== undefined;
    const readSaid = () =>
      this.#saidSince(sessionId, since, "AssistantTurnFinal", cleared, { knownAt });
    const said = readSaid();
    const asked = this.#saidSince(sessionId, since, "UserTurnFinal", cleared, { knownAt });
    let farewell: Promise<Turn[] | undefined> | undefined;
    const readFarewell = () => (farewell ??= this.#beforeFarewell(said, asked, commandId));

    // The answer can only cover what the job had received by then.
    const received = workers.finished.filter(
      ({ at, toldAt, isOwed }) =>
        (!isCalledOff || isOwed) &&
        (!toldAt || toldAt > terminal.createdAt) &&
        (!toldThrough || at >= toldThrough),
    );
    // The chat shows none of these, so what they heard only after their goodbye is nowhere else.
    const mayBeLate =
      cleared.at < since &&
      !isHiddenTask(this.#database, sessionId, key) &&
      received.some(isHeardOnCall) &&
      (await readFarewell()) !== undefined;
    const later = received.filter(
      (result) => !isHeardOnCall(result) || (mayBeLate && result.sources !== "kept-out"),
    );
    if (isAnswerTold && !later.length && !row.rules) return workers.running ? undefined : settle();
    const hasFailed = !isAnswerTold && (!!stopped || terminal.type === "TaskFailed");
    const answer = isAnswerTold
      ? undefined
      : stopped ||
        (terminal.type === "TaskFailed" ? terminal.payload.message : undefined) ||
        (terminal.type === "TaskCompleted" ? terminal.payload.summary : undefined);
    const forVoice =
      !isAnswerTold && "forVoice" in terminal.payload ? terminal.payload.forVoice : undefined;
    // One job can hold several answers, and they can have heard one and not the next. What came in
    // since the reply goes first, because they may have read that already.
    const parts: Part[] = [
      ...later.flatMap((of) => partsOf(of.text).map((text) => ({ text, of }))),
      ...partsOf(answer ?? "").map((text) => ({ text })),
      ...(forVoice
        ? [{ text: forVoice, shown: this.options.leftForCall(sessionId, forVoice) }]
        : []),
    ];
    if (!parts.length && (later.length || !isAnswerTold))
      parts.push({ text: "", shown: "The job finished without a written result." });

    // The chat shows her answer, and not what became of a rule or a reminder.
    const isSettled =
      !parts.length || (!later.length && (await this.#wasSeen(row, terminalSequence)));
    if (isSettled && !row.rules) return settle();
    // Whether something was said about the outcome, or whether it asks the owner something, only a
    // model can tell. Without words on a call, a failure leaves nothing to decide.
    const isOpen = said.length > 0 || asked.length > 0 || later.length > 0 || !hasFailed;
    // After a Reset no model reads the job or the words around it. The owner is rather told twice.
    const workerSources = joinSources(later.map(({ sources }) => sources));
    const isReadable = () =>
      !isHiddenTask(this.#database, sessionId, key) && workerSources !== "kept-out";
    const judge = async (heard: readonly Turn[]) =>
      this.options.judge?.(
        {
          request: this.#request(row),
          result: joined(parts.map(({ text }) => text)),
          ...(parts.length > 1 && { parts: parts.map(({ text }) => text) }),
          said: textsOf(heard),
          asked: textsOf(asked),
          callPlaced: ledger.phoneErrands
            .listErrands({ sessionId })
            .some(({ createdAt }) => createdAt >= since),
          ...(isOutcome && { isOutcome }),
        },
        commandId,
      );
    const isJudged = !isSettled && cleared.at < since && isOpen && isReadable();
    let verdict = isJudged ? await judge(said) : undefined;
    // What she told only once they had taken their leave stays in the inbox, where it alerts nobody:
    // they may have been gone, or not have listened any more.
    const openNow = verdict?.told ? [] : (verdict?.open ?? [...parts.keys()]);
    const before = verdict && openNow.length < parts.length ? await readFarewell() : undefined;
    const earlier = before && (await judge(before));
    const untold = earlier?.told ? [] : (earlier?.open ?? [...parts.keys()]);
    const late = before ? untold.filter((index) => !openNow.includes(index)) : [];
    if (verdict && late.length)
      verdict = {
        ...verdict,
        told: false,
        open: [...openNow, ...late].toSorted((a, b) => a - b),
        doubtful: [...(verdict.doubtful ?? []), ...late],
      };
    // A new call can tell them, so the job is checked again when that one ends.
    const isTooEarly = () => this.#closed || callActive(sessionId);
    if (isTooEarly()) return;
    // That it did not work out is no news to them then, but why is.
    const isReasonOwed = hasFailed && ledger.wasToldWithoutReason(terminal);
    const wasRead = () => this.#seenThrough(key) >= terminalSequence;
    const isJudgedOpen = (part: Part) =>
      !verdict?.told && (verdict?.open?.includes(parts.indexOf(part)) ?? true);
    /**
     * The one record of what they still need word of. It goes to the phone, to her as she writes, to
     * another call and to the check of the chat, which can take from it.
     */
    let open = parts.filter((part) => {
      // The call found that they have heard it, and only their goodbye can speak against that.
      if (part.of && isHeardOnCall(part.of)) return late.includes(parts.indexOf(part));
      // The chat shows only what she answered.
      if (!part.of) return !wasRead() && (isReasonOwed || isJudgedOpen(part));
      // On the call it was found that they have perhaps heard it, which is not enough for an outcome.
      return (isOutcome && part.of.said === "partly") || isJudgedOpen(part);
    });
    // One of two readings took it for told. What came of an approval can be that it failed, which
    // only its words say.
    const isDoubtful =
      !isOutcome &&
      open.every(
        (part) => !part.of?.failed && verdict?.doubtful?.includes(parts.indexOf(part)) === true,
      );
    /** They can remove it, or the reminder can come up, until they are told. */
    const holds = (part: Part) =>
      !part.saved || this.options.savedNews?.(sessionId, part.saved) !== undefined;
    const openSaved = await this.#openSaved(
      row,
      // What they have read of the answer, or are about to be told, can say it as well. What only
      // waits in the inbox tells them nothing yet.
      joined([wasRead() && answer, ...(isDoubtful ? [] : open.map(({ text }) => text))]),
      cleared,
      isReadable(),
      commandId,
    );
    if (isTooEarly()) return;
    const saved = openSaved.filter(holds);
    open = [
      ...open.filter((part) => !isAnswer(part)),
      ...saved,
      // They can have read it in the meantime.
      ...(wasRead() ? [] : open.filter(isAnswer)),
    ];
    const standing =
      isJudged && terminal.type === "TaskCompleted"
        ? await this.#stillStanding(
            row,
            { parts, open, isRunning: workers.running },
            textsOf(asked),
            commandId,
          )
        : new Map<Part, string>();
    if (isTooEarly()) return;
    // The chat does not show these, so they stay in the inbox, among what was read.
    const setAside = open.filter((part) => part.of && standing.get(part) === "");
    if (setAside.length)
      this.#save(
        this.#subject(row),
        "finished",
        joined(setAside.map(({ text }) => text)),
        undefined,
        "read",
        toldThrough,
        joinSources(setAside.map(({ of }) => of!.sources)),
      );
    open = open.filter((part) => standing.get(part) !== "");
    if (!open.length) return settle();
    const wordsOf = (part: Part) => standing.get(part) ?? part.text;
    const hasSaved = saved.length > 0;
    // What is saved leaves nothing to decide, and did not fail.
    const isJobOpen = open.length > saved.length;
    const isUndecided = isJobOpen && verdict?.stands === "needs_decision";
    const status = isUndecided ? "needs_decision" : isJobOpen && hasFailed ? "failed" : "finished";
    const news = later.filter((result) => open.some(({ of }) => of === result));
    const isAnswerOpen = open.some(isAnswer);
    // Their chat shows neither.
    const isMore = news.length > 0 || hasSaved;
    const sources = joinSources([
      ...news.map((result) => result.sources),
      ...(isAnswerOpen || hasSaved ? [recordedSources(this.#database, sessionId, key)] : []),
    ]);
    const textOf = () => joined(open.filter(holds).map((part) => part.shown ?? wordsOf(part)));
    const save = (priority?: "normal") => {
      if (!open.some(holds)) return;
      this.#save(
        this.#subject(row),
        status,
        textOf(),
        isMore ? undefined : terminalSequence,
        priority,
        toldThrough,
        isMore ? sources : undefined,
      );
    };
    // They have probably heard it, so it is there to read, and no device alerts them. She keeps what
    // she has of it for the chat and the next call. What an item has no room for only she can tell.
    const isCut = isMore && textOf().length > PHONE_INBOX_SUMMARY_MAX;
    if (isDoubtful && !hasSaved && status === "finished" && !isCut)
      return settle(() => save("normal"));
    // The chat does not show what came in after her answer. After a Reset no model may read it.
    const last = news.at(-1);
    if (!last || !this.options.tell || this.#isCleared(row)) return settle(save);
    const about = this.#request(row);
    const stillOpen = workers.onCard
      ? "Another part of it waits for the owner to answer a card."
      : workers.running
        ? "A worker is still checking, and tells what it finds by itself."
        : undefined;
    const isDone = status === "finished" && !news.some(({ failed }) => failed);
    // She gets each result whole, to understand what is open of it.
    const offeredParts = parts.filter((part) => (part.of ? news.includes(part.of) : isAnswerOpen));
    const readHeardBefore = () => {
      const isInPart =
        news.some(({ said: onCall }) => onCall === "partly") ||
        offeredParts.some((part) => !open.includes(part));
      if (isInPart)
        return `They may know some of this already, from a call or the chat. Nothing clearly shows that they know this: ${JSON.stringify(open.map(wordsOf))}`;
    };
    // Only for what is done does a judge read the answers that they were given in the chat since.
    const mayHaveRead = () =>
      !(isDone && this.options.judge) &&
      this.#repliesSince(sessionId, last.at, terminalSequence).length > 0;
    const readable = isReadable();
    const offered = stateOf(workers.finished);
    this.options.tell({
      // What follows once the card is answered is told as work of its own.
      id: toldThrough ? `${key}:${toldThrough}` : key,
      sessionId,
      taskId: key,
      about,
      status,
      outcome: joined([
        ...news.map(({ text, report }) => report?.text ?? text),
        ...open.flatMap((part) => (part.saved ? [part.text] : [])),
        isAnswerOpen && wholeReply(answer, forVoice),
      ]),
      endedAt: last.at,
      ...(isOutcome && { approved: { isDone, mayHaveRead } }),
      // Read when it is told, because an answer in the chat can have settled some of it by then.
      get forCall() {
        return joined([`${about}: ${joined(open.map(wordsOf))}`, stillOpen]);
      },
      ...(stillOpen && { stillOpen }),
      get heardBefore() {
        return readHeardBefore();
      },
      get ownAnswer() {
        if (open.some(isAnswer))
          return "What stands last is your own answer, which the chat shows them. Nothing shows that they have read it.";
      },
      ...(readable && { sources }),
      isUntold: () => {
        const now = readWorkers();
        return (
          readable === isReadable() &&
          now.running === workers.running &&
          now.onCard === workers.onCard &&
          now.onlyLooks === workers.onlyLooks &&
          !callActive(sessionId) &&
          stateOf(now.finished) === offered &&
          // What was said on a call since then may have told it, which the next check finds out.
          readSaid().length === said.length &&
          (!isAnswerOpen || !wasRead()) &&
          open.every(holds) &&
          this.#isOpen(row)
        );
      },
      // She can leave ordinary news to the inbox, but not what both readings of a call found untold.
      // It was asked for on one, or she spoke on one since. Of typed work there was no call to read.
      alertsAnyway: () =>
        isOutcome ||
        !isDone ||
        hasSaved ||
        ((isFromCall || said.length > 0) &&
          verdict !== undefined &&
          open.some((part) => !verdict.doubtful?.includes(parts.indexOf(part)))),
      // Hearing a result leaves open a decision or the reason for a failure.
      ...(isDone && {
        toldInChat: this.#chatCheck(row, about, () => open, last.at, terminalSequence, commandId, {
          isOutcome,
          onRead: (left) => {
            open = open.filter((part) => left.includes(part));
          },
        }),
      }),
      forThread: () => {
        const known = this.options.knownReports?.(sessionId);
        const given = news.flatMap(({ report }) =>
          report && known?.get(report.key)?.text !== report.text ? [report] : [],
        );
        const chatKnows = news.some(
          ({ report }) =>
            report && this.options.givenToChatSince?.(sessionId, report, terminal.createdAt),
        );
        return {
          ...(chatKnows && {
            heardBefore:
              "Your chat thread received a report on this after the job ended. You may already have told the owner there.",
          }),
          given: () => {
            for (const report of given) this.options.given?.(report, checkedAt);
          },
        };
      },
      settle: (as) =>
        settle(as === "told" ? undefined : () => save(as === "inbox" ? "normal" : undefined)),
    });
  }

  /** What she had said when they took their leave, if she said more after that. */
  async #beforeFarewell(
    said: readonly Turn[],
    asked: readonly Turn[],
    commandId: string,
  ): Promise<Turn[] | undefined> {
    const turns = inOrder(said, asked);
    const at = await this.options.entry?.farewell(
      turns.map(({ role, text }) => ({ role, text })),
      commandId,
    );
    const farewell = at === undefined ? undefined : turns[at];
    if (!farewell) return;
    const before = said.filter(({ sequence }) => sequence < farewell.sequence);
    return before.length < said.length ? before : undefined;
  }

  /**
   * What is left of each open part without the sentences that no longer hold. A job answers each
   * thing as soon as it has it, and its result keeps all of these answers: "still looking" stands
   * there next to what was found, and what they took back stands there too. The chat shows each of
   * them whole. It shows nothing of what a worker found, so that is only ever left out as a whole.
   */
  async #stillStanding(
    row: JobRow,
    {
      parts,
      open,
      isRunning,
    }: { parts: readonly Part[]; open: readonly Part[]; isRunning: boolean },
    asked: readonly string[],
    commandId: string,
  ): Promise<Map<Part, string>> {
    const left = new Map<Part, string>();
    // What a worker found came in after the answer. What was left for the voice is shown whole.
    const written = [...parts.filter(isAnswer), ...parts.filter(({ of }) => of)].filter(
      ({ text, shown }) => text && !shown,
    );
    const lines = written.flatMap((part) => sentencesOf(part.text).map((text) => ({ part, text })));
    // Work that they asked for later can have changed what this job saved.
    const told = open.flatMap(({ saved, text }) => (saved ? [{ id: idOf(saved), text }] : []));
    const others = this.options
      .remindersNow?.(row.session_id, row.created_at, Object.keys(savedOf(row)))
      .filter(({ id }) => !told.some((known) => known.id === id));
    const records = [...told, ...(others ?? [])].map(({ text }) => text);
    const isAnyOpen = lines.some(({ part }) => open.includes(part));
    if (!isAnyOpen || lines.length + records.length + asked.length < 2) return left;
    const read = await this.options.entry?.lines(
      { request: this.#request(row), lines: lines.map(({ text }) => text.trim()), records, asked },
      commandId,
    );
    if (!read) return left;
    const { gone, unfinished, polite } = read;
    for (const part of open) {
      const own = [...lines.keys()].filter((index) => lines[index]!.part === part);
      if (!own.length) continue;
      const holding = own.filter((index) => !gone.includes(index));
      const kept = holding.every((index) => polite.includes(index)) ? [] : holding;
      if (part.of) {
        if (!kept.length) left.set(part, "");
        continue;
      }
      const text = kept
        .map((index) => lines[index]!.text)
        .join("")
        .trim();
      // The job is over, so what she was still at when she wrote it comes to nothing by itself.
      const isStuck = !isRunning && kept.some((index) => unfinished.includes(index));
      if (isStuck) left.set(part, `${text} ${this.options.nothingMoreComes(row.session_id)}`);
      else if (kept.length < own.length) left.set(part, text);
    }
    return left;
  }

  /**
   * What the job did to their standing rules and reminders and nothing shows them to know: not what
   * she said on a call, and not `read`, which they have from the job in any case.
   */
  async #openSaved(
    row: JobRow,
    read: string,
    cleared: Cleared,
    isReadable: boolean,
    commandId: string,
  ): Promise<Part[]> {
    const { judge, savedNews } = this.options;
    const { session_id: sessionId, created_at: since } = row;
    const parts = Object.values(savedOf(row)).flatMap((saved) => {
      const news = savedNews?.(sessionId, saved);
      return news ? [{ ...news, saved }] : [];
    });
    // No approval was needed for them, so she can have told them at any time. What they talked over
    // did not tell them on the call either, unless they went on to show that they had heard it.
    const spoken = this.#saidSince(sessionId, since, "AssistantTurnFinal", cleared);
    const said = textsOf(spoken.filter(({ isTalkedOver }) => !isTalkedOver));
    if (read) said.push(read);
    const isAnySaid = spoken.length > 0 || read !== "";
    if (!judge || !parts.length || !isAnySaid || cleared.at >= since || !isReadable) return parts;
    const texts = parts.map(({ text }) => text);
    const { told, open } = await judge(
      {
        request: this.#request(row),
        result: joined(texts),
        ...(texts.length > 1 && { parts: texts }),
        said,
        // That they asked for it does not show that they know it is saved.
        asked: [],
        ...(spoken.length > 0 && {
          call: inOrder(spoken, this.#saidSince(sessionId, since, "UserTurnFinal", cleared)),
        }),
        callPlaced: false,
      },
      commandId,
    );
    return told ? [] : parts.filter((_, index) => open?.includes(index) ?? true);
  }

  /** An errand or a coding job is over, which the inbox has all of. */
  #checkItem(row: JobRow): void {
    const { task_id: key, session_id: sessionId } = row;
    const { ledger, tell, onSaved } = this.options;
    const store = ledger.phoneErrands;
    const dedupeKey = key.slice(ITEM.length);
    const settle: EndedWork["settle"] = (as) => {
      const item = store.unreadInboxItem(dedupeKey);
      this.#database.transaction(() => {
        this.#database.run("DELETE FROM job_alerts WHERE task_id = ?", [key]);
        if (!item || as === "inbox") return;
        // It keeps its time in the inbox, where a call has its transcript.
        const reviewedAt = new Date().toISOString();
        store.upsertInboxItem({
          ...item,
          ...(as === "told" ? { state: "read", reviewedAt } : { priority: "high" }),
        });
      })();
      if (item?.job && as === "alert") onSaved?.(sessionId, dedupeKey);
    };
    const item = store.unreadInboxItem(dedupeKey);
    // They have read it there, or it expired.
    if (!item) return settle("inbox");
    const isTold = () => this.options.isToldByWatch?.(dedupeKey) === true;
    // That told them only how it ended, so what came of it stays for them to read.
    if (isTold()) return settle("inbox");
    if (!tell || this.#isCleared(row)) return settle("alert");

    const { summary, title, openItems = [] } = item;
    const errandOf = ({ errandId }: PhoneInboxItem) =>
      errandId ? store.getErrand(errandId) : undefined;
    const errand = errandOf(item);
    const about = errand?.goal ?? title;
    const status = item.job?.status ?? statusOf(errand);
    const sources = this.options.itemSources?.(item);
    const outcome = [
      errand && title,
      summary,
      ...openItems.filter((open) => !summary.includes(open)).map((open) => `Still open: ${open}`),
    ]
      .filter(Boolean)
      .join("\n");
    const work: EndedWork = {
      id: key,
      sessionId,
      about,
      status,
      ...(status === "finished" && {
        toldInChat: this.#chatCheck(row, about, () => [{ text: outcome }], item.updatedAt, 0, key),
      }),
      outcome,
      endedAt: item.updatedAt,
      // Nobody recorded what the goal of an errand was written from.
      forCall: errand ? outcome : `${title}: ${outcome}`,
      ...(sources && sources !== "kept-out" && { sources }),
      isUntold: () => {
        const current = store.unreadInboxItem(dedupeKey);
        return (
          this.#isOpen(row) &&
          !!current &&
          current.summary === summary &&
          current.title === title &&
          (current.job?.status ?? statusOf(errandOf(current))) === status &&
          !isTold() &&
          JSON.stringify(this.options.itemSources?.(current)) === JSON.stringify(sources)
        );
      },
      settle,
    };
    if (this.options.isOutOfReach?.(work)) return settle("alert");
    tell(work);
  }

  /** The answers to what the owner typed that they were given since then. */
  #repliesSince = (sessionId: string, at: string, after: number) =>
    readRepliesSince(this.#database, sessionId, at, after).filter(
      (reply) => this.options.ledger.typedRequest(reply.taskId)?.sessionId === reply.sessionId,
    );

  /** Read the same visible answers as chat history, even after a restart. No call to the
   * judge for an ordinary turn or for an answer that came before the last result. */
  #chatCheck(
    row: JobRow,
    request: string,
    /** What of it is open now. */
    readOpen: () => readonly Part[],
    finishedAt: string,
    after: number,
    commandId: string,
    {
      isOutcome = false,
      onRead,
    }: { isOutcome?: boolean; onRead?: (left: readonly Part[]) => void } = {},
  ) {
    const { judge } = this.options;
    const { session_id: sessionId } = row;
    const checked = new Set<string>();
    return () => {
      const parts = readOpen();
      const texts = parts.map(({ text }) => text);
      if (!judge || texts.includes("") || !this.#isOpen(row)) return;
      const answers = this.#repliesSince(sessionId, finishedAt, after);
      if (!answers.some(({ eventId }) => !checked.has(eventId))) return;
      for (const { eventId } of answers) checked.add(eventId);
      return judge(
        {
          request,
          result: joined(texts),
          ...(texts.length > 1 && { parts: texts }),
          said: answers.map(({ text }) => text),
          asked: [],
          callPlaced: false,
          ...(isOutcome && { isOutcome }),
        },
        commandId,
      ).then(({ told, open }) => {
        if (!told && open) onRead?.(parts.filter((_, index) => open.includes(index)));
        return told;
      });
    };
  }

  /** The post is in the inbox. Unless the owner has it in front of them, it alerts them as well. */
  async #checkPost(row: JobRow): Promise<void> {
    const { task_id: key, session_id: sessionId } = row;
    if (this.options.callActive(sessionId)) return;
    const find = () => this.options.ledger.phoneErrands.unreadInboxItem(key);
    const post = find();
    const sequence = post && (post.job?.eventSequence ?? assistantMessageSequence(post));
    const wasSeen = !sequence || (await this.#wasSeen(row, sequence));
    if (this.#closed || this.options.callActive(sessionId)) return;
    const item = wasSeen ? undefined : find();
    this.#database.transaction(() => {
      this.#database.run("DELETE FROM job_alerts WHERE task_id = ?", [key]);
      if (item) this.options.ledger.phoneErrands.upsertInboxItem({ ...item, priority: "high" });
    })();
    if (item) this.options.onSaved?.(sessionId, key);
  }

  /** After a Reset no model reads the outcome of what came before it. */
  #isCleared = ({ session_id: sessionId, created_at: since }: JobRow) =>
    readCleared(this.#database, sessionId).at >= since;

  /** Whether she may still tell the owner of it. */
  #isOpen = (row: JobRow) =>
    !this.#isCleared(row) &&
    this.#database
      .query("SELECT 1 FROM job_alerts WHERE task_id = ? AND told_at IS ?")
      .get(row.task_id, row.told_at) !== null;

  #subject(row: JobRow) {
    return { sessionId: row.session_id, key: row.task_id, title: this.#request(row) };
  }

  #save(
    { sessionId, key, title }: { sessionId: string; key: string; title: string },
    status: NonNullable<PhoneInboxItem["job"]>["status"],
    text: string,
    eventSequence?: number,
    /** Only without it a device alerts them. What is saved as read is there to look up. */
    priority?: "normal" | "read",
    after?: string | null,
    sources?: Sources,
  ) {
    const part = eventSequence ?? (after ? `workers:${after}` : "workers");
    const dedupeKey = `job:${key}:${part}${priority === "read" ? ":aside" : ""}`;
    if (sources) recordSources(this.#database, sessionId, dedupeKey, sources);
    const store = this.options.ledger.phoneErrands;
    this.#database.transaction(() => {
      const item = saveJobItem(store, {
        sessionId,
        dedupeKey,
        title,
        text,
        status,
        ...(eventSequence && { eventSequence }),
        ...(priority && { priority: "normal" as const }),
      });
      if (priority === "read")
        store.upsertInboxItem({ ...item, state: "read", reviewedAt: item.createdAt });
    })();
    if (!priority) this.options.onSaved?.(sessionId, dedupeKey);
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
  #request({ session_id, task_id: taskId }: JobRow): string {
    const { ledger } = this.options;
    const job =
      ledger.delegationForTask(session_id, taskId) ?? ledger.taskOutcome(session_id, taskId);
    const dispatch = job && ledger.taskDispatchForCommand(job.commandId);
    return dispatch?.instruction.trim() || "Your request";
  }

  /**
   * What either of them said on calls of this conversation since then, for a judge to read. With
   * `knownAt`, only what began once that was known.
   */
  #saidSince(
    sessionId: string,
    at: string,
    turn: "AssistantTurnFinal" | "UserTurnFinal",
    cleared: Cleared,
    { knownAt }: { knownAt?: number | undefined } = {},
  ): Turn[] {
    const heardFrom = this.#heardFrom.get(sessionId);
    return this.#database
      .query<
        { eventId: string; sequence: number; text: string; isTalkedOver: 0 | 1 },
        [string, string, string]
      >(
        `SELECT event_id AS eventId, sequence, envelope_json->>'$.payload.text' AS text,
           envelope_json->>'$.payload.spokenOver' IS TRUE AS isTalkedOver
         FROM session_events
         WHERE session_id = ? AND event_type = ? AND created_at >= ?
           AND envelope_json->>'$.source' = 'openai'
           AND envelope_json->>'$.ingestionPolicy' IS NOT 'exclude'
         ORDER BY sequence`,
      )
      .all(sessionId, turn, at)
      .flatMap((said) => {
        if (cleared.hides(said)) return [];
        if (knownAt !== undefined && (heardFrom?.get(said.eventId) ?? -Infinity) < knownAt)
          return [];
        const isHidden = isHiddenReply(this.#database, sessionId, said.eventId);
        return {
          sequence: said.sequence,
          text: isHidden ? REPLY_NOT_SHOWN : said.text,
          isTalkedOver: said.isTalkedOver === 1,
        };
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
