import { codingQuestion } from "./coding-starts.ts";
import { codingJobOf } from "./coding-ends.ts";
import type { Database } from "bun:sqlite";
import {
  assistantMessageSequence,
  type EventEnvelope,
  joinSources,
  PHONE_INBOX_SUMMARY_MAX,
  type PhoneErrandRecord,
  type PhoneInboxItem,
  type Sources,
  type VoiceLocale,
  voiceTurnLeg,
} from "@overseer/protocol";
import {
  type Arrival,
  type EntryJudges,
  type JobJudge,
  type LiveTurn,
  partsOf,
  sentencesOf,
} from "@overseer/provider-openai";
import { readCleared, type Cleared } from "./call-limits.ts";
import type { CallFinding } from "./call-summary.ts";
import { isCallToOthers, isInCallersReport, isPassedOn, whyStopped } from "./caller-messages.ts";
import { cardLanguage, ownerLanguage } from "./card-language.ts";
import { inSpokenOrder, startOf } from "./spoken-order.ts";
import { readRepliesSince } from "./said-elsewhere.ts";
import { idOf, type SavedThing } from "./done-so-far.ts";
import {
  askWhile,
  isToldBy,
  type Heard,
  type Late,
  readHeard,
  type Standing,
  type Turn,
} from "./heard-on-call.ts";
import {
  type Aside,
  type JobStatus,
  saveJobItem,
  saveJobPages,
  shownRequest,
} from "./job-items.ts";
import {
  callOf,
  eventSources,
  isHiddenReply,
  isHiddenTask,
  lentSources,
  recordedSources,
  recordSources,
  REPLY_NOT_SHOWN,
} from "./source-labels.ts";
import { isAfterCall, type Ledger } from "./ledger.ts";
import type { EndedWork } from "./own-posts.ts";
import { EVENT_TASK } from "./main-conversation.ts";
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

/** A request of a call with somebody else, and what of it the owner may still have to be told. */
type CallRequest = {
  taskId: string;
  commandId: string;
  /** How it ended, once it has. */
  terminal: EventEnvelope | undefined;
  workers: ReturnType<JobAlertsOptions["workers"]>;
  isUnheard: boolean;
  /** The last turn of the call's work, for the calendar. */
  isLastLook: true | undefined;
  /** Its answer, if nobody was given it. */
  answer: string;
  /** Why a caller has none, if nobody was told. */
  stopped: string | undefined;
  toldThrough: string | null;
};

type Writing = {
  /** What it is written from. Whatever came since needs another one. */
  of: string;
  done: Promise<void>;
  isDone: boolean;
  report?: string | undefined;
};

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
  JSON.parse(rules ?? "{}") as Record<string, Saved>;

/** What the background workers of a job have done. */
export type JobWorkers = {
  running: boolean;
  /** All that still run wait for the owner to answer a card, which can take them long. */
  onCard: boolean;
  /** Only delayed reads remain, including checks on purchases. */
  onlyLooks: boolean;
  /** Oldest first. Workers that were stopped on purpose are left out, but for those that are owed. */
  finished: ReadonlyArray<{
    /** Its `answerId`. */
    id: string;
    /** The task of the message that changed the request, if the worker did this for that. */
    message?: string;
    at: string;
    /** The parent can finish successfully even when this worker failed. */
    failed?: boolean;
    /** What is on record of how it ended. */
    outcome?: CallFinding["outcome"];
    /** The job was to do something here and did not. Its answer can fail to say so. */
    isUndone?: boolean;
    /** The job went on after this one, which had not done what it was for, and got something done. */
    wentOn?: boolean;
    /** They are told of it although they called the job off, as something is still open for them. */
    isOwed?: boolean;
    /** A later request went on with its card. What that settles, for whoever reads the result now. */
    takenOver?: string | undefined;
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

/** What came of the requests on one call with somebody else, for the owner to read. */
export type CallWork = {
  sessionId: string;
  /** The requests that it is from, by their commands. */
  commandIds: readonly string[];
  at: string;
  status: JobStatus;
  text: string;
  /** The same one by one. */
  findings: readonly CallFinding[];
  sources: Sources;
};

/** What came of a call that came in, for the report of it. */
export type IncomingCallWork = {
  work: CallWork | undefined;
  isOpen: boolean;
  settle: (save: () => void) => void;
};

/** A message that she wrote to the owner unasked, which they may not have seen yet. */
const POST = "post:";
/** The event in the conversation that an item shows. */
const sequenceOf = (item: PhoneInboxItem) =>
  item.job?.eventSequence ?? assistantMessageSequence(item);
/** Whether an item has what the workers of a job found, which no one event shows. */
const isWithWorkers = (key: string) => /^job:.+:workers(?::|$)/s.test(key);
/** An outcome that waits in the inbox, by its key there, until she has written to them about it. */
const ITEM = "item:";
export const itemAlert = (dedupeKey: string) => `${ITEM}${dedupeKey}`;
/** The key of the item that an alert is about. */
export const itemOfAlert = (id: string): string | undefined =>
  id.startsWith(ITEM) ? id.slice(ITEM.length) : undefined;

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
  /** The worker's result is older than the answer, which can have left it behind. */
  isEarlier?: boolean;
  /** It is from the records of their rules and reminders, whatever the answer says. */
  saved?: SavedThing;
  /** They have perhaps heard this record. */
  isUnsure?: boolean;
};
/** A call by its connections, and the sequence that it starts from. */
type OneCall = { legs: ReadonlySet<string | undefined>; from: number };
/** What a job saved. The call can have found that they heard it. */
type Saved = SavedThing & { isHeard?: true };
const isAnswer = ({ of, saved }: Part) => !of && !saved;
/** What the owner wrote since to change a request or add to it, and the task of that message. */
type Message = {
  task: string;
  words: string;
  /** The same for a model, which some words are kept from. */
  told: string;
};
/** As they came: what a worker brings after the answer is news to it, which was written without it. */
const inOrder = (parts: readonly Part[]) => [
  ...parts.filter(({ isEarlier }) => isEarlier),
  ...parts.filter(isAnswer),
  ...parts.filter(({ of, isEarlier }) => of && !isEarlier),
];
const isHeardOnCall = ({ said }: JobWorkers["finished"][number]) => said === "yes";
const afterGoodbye = ({ turns, place }: Goodbye) =>
  typeof place === "number" ? turns.slice(place + 1) : [];
/** What was said after they took their leave. All of a call is late if nobody can say when they did. */
const lateOf = (goodbyes: readonly Goodbye[]): Late =>
  new Set(
    goodbyes.flatMap((goodbye) => {
      const after = goodbye.place === "unknown" ? goodbye.turns : afterGoodbye(goodbye);
      return after.some(({ role }) => role === "assistant")
        ? after.map(({ eventId }) => eventId)
        : [];
    }),
  );
const textsOf = (turns: readonly Turn[]) => turns.map(({ text }) => text);
type TurnTimes = Pick<LiveTurn, "beganAt" | "heardFrom">;
type CallTurn = Turn & { role: "assistant" | "user" };
/** One call, and the place of the turn in which they took their leave. */
type Goodbye = { turns: readonly CallTurn[]; place: Awaited<ReturnType<EntryJudges["farewell"]>> };
/**
 * The words of a call, for whether they told some news. `isTheirsToo` if what the owner said can settle
 * it by itself. That they asked for something does not show that they know it is there.
 */
const talkOf = (
  call: readonly CallTurn[],
  { read = "", isTheirsToo = false }: { read?: string; isTheirsToo?: boolean },
) => {
  const of = (role: CallTurn["role"]) => call.filter((turn) => turn.role === role);
  const said = of("assistant");
  const heard = textsOf(said.filter(({ isTalkedOver }) => !isTalkedOver));
  return {
    said: read ? [...heard, read] : heard,
    asked: isTheirsToo ? textsOf(of("user")) : [],
    call,
    // Only the order shows whether they took in what they talked over.
    ...((isTheirsToo ? heard.length < said.length : said.length > 0) && { needsOrder: true }),
  };
};
/**
 * The turns in which they asked for a job on a call, all connections of that call in their order, and
 * where the record has that the job was taken.
 */
type SpokenRequest = { turns: readonly string[]; legs: readonly string[]; sequence: number };
/** Whether this was said on that call after they had asked. Each connection has a clock of its own. */
const isSaidAfter = (eventId: string, { turns, legs }: SpokenRequest) => {
  const legOf = (turn: string) => legs.indexOf(voiceTurnLeg(turn) ?? "");
  const leg = legOf(eventId);
  const isAfter = (turn: string) => {
    const askedOn = legOf(turn);
    return askedOn === leg ? startOf(turn) < startOf(eventId) : askedOn >= 0 && askedOn < leg;
  };
  return leg >= 0 && turns.every(isAfter);
};
const joined = (texts: readonly (string | false | undefined)[]) =>
  texts.filter(Boolean).join("\n\n");
const latest = (times: readonly string[]) => times.toSorted().at(-1);

/**
 * What came of a request, and then what came of each message that changed it, below the words of that
 * message. An answer from before can be out of date by them.
 */
function byMessage(
  parts: readonly Part[],
  messages: readonly Message[],
  textOf: (part: Part) => string,
  above: (message: Message) => string,
): string {
  const known = new Set<string | undefined>(messages.map(({ task }) => task));
  return joined([
    ...parts.filter(({ of }) => !known.has(of?.message)).map(textOf),
    ...messages.flatMap((message) => {
      const own = parts.filter(({ of }) => of?.message === message.task);
      return own.length ? [above(message), ...own.map(textOf)] : [];
    }),
  ]);
}
/** The same words for whoever writes to the owner. */
const afterTheyWrote = ({ told }: Message) => `After they wrote ${JSON.stringify(told)}:`;
const afterwards = ({ told }: Message) =>
  `Afterwards they wrote about this, to change it or to add to it: ${JSON.stringify(told)}`;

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
  /** A time by the owner's clock, for the judge to understand "this evening". */
  localTime: (at: string) => string;
  /** Whether a call of this conversation is up, starting or reconnecting, or a caller has it. */
  callActive: (sessionId: string) => boolean;
  /** Whether the call with somebody else that had this connection is still up. */
  isOtherCallUp?: (sessionId: string, providerSessionId: string) => boolean;
  /**
   * Whether the line waits for the owner's phrase. Until then nobody reads what the workers of an
   * earlier call found.
   */
  isLineLocked?: (sessionId: string) => boolean;
  /** Whether an open app shows this conversation, so that it can still report it as seen. */
  mayBeSeen: (sessionId: string) => boolean;
  /** `ofCall`: the job is of a call with somebody else, whose thread the next call replaces. */
  workers: (sessionId: string, taskId: string, ofCall?: true) => JobWorkers;
  /** Since when it was known what came of what the owner approved for this task, if anything. */
  outcomeKnownAt: (sessionId: string, taskId: string) => number | undefined;
  /** What a call was not given of work that ended without a result, from the event of its end. */
  partsBefore?: (end: EventEnvelope) => string;
  /** Shows the owner what was left for the voice, which may not have come to it. */
  leftForCall: (sessionId: string, note: string) => string;
  /** Shows the owner how something is that she told them wrong on a call. */
  toldWrong: (sessionId: string, text: string) => string;
  /** Shows the owner what was not done before the job went on, beside its answer. */
  earlierInWork: (sessionId: string, text: string) => string;
  /** Stands above what came of a message with which the owner changed the request. */
  afterMessage: (sessionId: string, words: string) => string;
  /** Says of something that she was still at that the work on it has ended. */
  nothingMoreComes: (sessionId: string) => string;
  /** Follows what was saved while a card or a look of the job was open, once the work has ended. */
  endedSince: (sessionId: string) => string;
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
  /**
   * The call of another session on which the owner answered what this job had asked them. It tells
   * them what came of it. The job is back here once it can no longer do so.
   */
  answeringCall?: (taskId: string) =>
    | {
        canTell: boolean;
        readHeard: (at: string, news: { request: string; result: string }) => Promise<Heard>;
      }
    | undefined;
  /** Where the owner's chat gets how this job ended, if the session of the job is no part of it. */
  chatFor?: (sessionId: string, taskId: string) => string | undefined;
  /** Puts what no call took in any more into words for the owner, if somebody can. */
  writeOfCall?: (work: CallWork) => Promise<string | undefined>;
  /** Saves it. The returned function tells the devices, once it is committed. */
  tellOfCall?: (work: CallWork, report: string | undefined) => () => void;
  /** Whether this call is still to be reported, which then has what came of its requests. */
  isReportDue?: (sessionId: string, call: string) => boolean;
  /** What the owner reads if the look at their calendar after a call came to nothing. */
  lookUnfinished?: (sessionId: string) => string;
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
  /** The owner had this message of hers sent to them in another app, which shows it to them. */
  isSentElsewhere?: (sessionId: string, sequence: number) => boolean;
  onError?: (error: unknown) => void;
  seenWaitMs?: number;
  reconnectWaitMs?: number;
  startDelayMs?: number;
};

/** One that waits for the owner's card can take long, so nothing waits for it. */
const isBusy = ({ running, onCard, onlyLooks }: JobWorkers) => running && !onCard && !onlyLooks;
/** What the look at the calendar left to a helper is part of its answer. */
const isAnswered = ({ terminal, isLastLook, workers }: CallRequest) =>
  !!terminal && !(isLastLook && isBusy(workers));
const isAllDone = ({ terminal, workers }: CallRequest) => !!terminal && !isBusy(workers);

/** What the owner reads of a job where nobody wrote anything. */
const TEXTS = {
  en: {
    call: "Your phone call",
    request: "Your request",
    lastRequest: "Your last phone request",
    wrote: (name: string) => `${name} wrote to you.`,
    assistant: "Your assistant",
    locked:
      "I couldn't act on words spoken with the passphrase. If you asked for something, please say it again or send it in chat.",
    notStarted:
      "You said this as you hung up, but it may not have gone through. Ask again if you still want it.",
    noResult: "The job finished without a written result.",
  },
  "es-ES": {
    call: "Tu llamada",
    request: "Tu solicitud",
    lastRequest: "Lo último que pediste por teléfono",
    wrote: (name: string) => `${name} te ha escrito.`,
    assistant: "Tu asistente",
    locked:
      "No he podido hacer nada con lo que dijiste junto con la contraseña. Si pedías algo, dilo otra vez o escríbelo en el chat.",
    notStarted:
      "Lo dijiste al colgar, pero puede que no haya llegado. Pídelo otra vez si todavía lo quieres.",
    noResult: "El trabajo ha terminado sin un resultado escrito.",
  },
  "it-IT": {
    call: "La tua chiamata",
    request: "La tua richiesta",
    lastRequest: "L’ultima cosa che hai chiesto al telefono",
    wrote: (name: string) => `${name} ti ha scritto.`,
    assistant: "La tua assistente",
    locked:
      "Non ho potuto usare quello che hai detto insieme alla password. Se volevi chiedermi qualcosa, ripetilo o scrivilo in chat.",
    notStarted:
      "L’hai detto mentre riagganciavi e potrebbe non essere arrivato. Se ti serve ancora, chiedimelo di nuovo.",
    noResult: "Il lavoro è finito senza un risultato scritto.",
  },
} satisfies Record<VoiceLocale, unknown>;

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
  /** Jobs with a worker that is being given something new, and by how many messages. */
  readonly #held = new Map<string, number>();
  /** Reports of calls that wait for an answer, with the session of the call. */
  readonly #reportWaits = new Set<{ sessionId: string; goOn: () => void }>();
  /** What came of a call, as it is being put into words, by the call. All its requests wait for it. */
  readonly #writings = new Map<string, Writing>();
  /**
   * When each turn of a call began, by its event, while any job is open. The ledger
   * has only when it was recorded. After a restart nobody knows that any more.
   */
  readonly #turnTimes = new Map<string, Map<string, TurnTimes>>();
  /**
   * Where answers and results of workers first reached a call, by the event of the one and the
   * `answerId` of the other. It is kept like those times.
   */
  readonly #arrivals = new Map<string, Arrival>();
  /** When an app was last closed or lost its connection. */
  #leftAt = Number.NEGATIVE_INFINITY;
  #start: ReturnType<typeof setTimeout> | undefined;
  #isStarting = false;
  #closed = false;

  constructor(private readonly options: JobAlertsOptions) {
    this.#database = options.ledger.database;
  }

  /** Checks what an earlier run of the daemon left open. */
  start(): void {
    const sessions = this.#database.query<{ session_id: string }, []>(
      "SELECT DISTINCT session_id FROM job_alerts",
    );
    if (!sessions.get()) return;
    this.#isStarting = true;
    this.#start = setTimeout(() => {
      this.#isStarting = false;
      for (const { session_id } of sessions.all()) this.changed(session_id);
    }, this.options.startDelayMs ?? START_DELAY_MS);
  }

  /** The owner delegated a job on their own voice call, or typed it on any device. */
  track(sessionId: string, taskId: string): void {
    this.#database.run(
      "INSERT OR IGNORE INTO job_alerts (task_id, session_id, created_at) VALUES (?, ?, ?)",
      [taskId, sessionId, new Date().toISOString()],
    );
  }

  /**
   * A worker of the job is given something new for it, which cuts it short first. The job is not
   * checked until the returned function is called, as nobody seems to be at work for it by then.
   */
  goesOn(sessionId: string, taskId: string): () => void {
    const now = new Date().toISOString();
    // What came of it until now was told if it is not open any more.
    this.#database.run(
      "INSERT OR IGNORE INTO job_alerts (task_id, session_id, created_at, told_at) VALUES (?, ?, ?, ?)",
      [taskId, sessionId, now, now],
    );
    this.#held.set(taskId, (this.#held.get(taskId) ?? 0) + 1);
    return () => {
      const left = this.#held.get(taskId)! - 1;
      if (left) this.#held.set(taskId, left);
      else this.#held.delete(taskId);
      this.changed(sessionId, taskId);
    };
  }

  /** The job did this, which the owner is told even if its answer leaves it out. */
  saved(taskId: string, what: SavedThing): void {
    this.#updateSaved(taskId, (saved) => ({ ...saved, [idOf(what)]: what }));
  }

  /** The call found that they have heard it. It can have been after their goodbye. */
  savedHeard(taskId: string, what: SavedThing): void {
    const id = idOf(what);
    this.#updateSaved(taskId, (saved) =>
      // It can have been changed once more since.
      Bun.deepEquals(saved[id], what) ? { ...saved, [id]: { ...what, isHeard: true } } : saved,
    );
  }

  #updateSaved(taskId: string, update: (saved: Record<string, Saved>) => Record<string, Saved>) {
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

  #texts(sessionId: string) {
    return TEXTS[cardLanguage(this.options.ledger, sessionId)];
  }

  /** Only the notice goes to the owner. Nothing from a locked turn belongs in the inbox. */
  spokeWhileUnlocking(sessionId: string, turnId: string): void {
    this.#save(
      { sessionId, key: turnId, title: this.#texts(sessionId).call },
      "failed",
      this.#texts(sessionId).locked,
    );
  }

  /** What the owner asked for as they hung up is not known to have worked, and nobody could say so. */
  notStarted(sessionId: string, request: string | undefined, requestId: string): void {
    const text = this.#texts(sessionId);
    this.#save(
      { sessionId, key: requestId, title: request ?? text.lastRequest },
      "failed",
      text.notStarted,
    );
  }

  /** A call ended, or a job or a worker finished. */
  changed(sessionId: string, taskId?: string): void {
    if (this.#closed) return;
    for (const { task_id: key } of this.#rowsOf(sessionId))
      if ((!taskId || this.#isOf(sessionId, key, taskId)) && !this.#held.has(key))
        void this.#run(key);
    for (const wait of this.#reportWaits) if (wait.sessionId === sessionId) wait.goOn();
  }

  /** Whether this task is the job, or a message that was passed on to it. */
  #isOf = (sessionId: string, key: string, taskId: string) =>
    key === taskId || this.options.ledger.requests.jobOf(sessionId, key).tasks.includes(taskId);

  #rowsOf(sessionId: string): JobRow[] {
    return this.#database
      .query<JobRow, [string]>("SELECT * FROM job_alerts WHERE session_id = ?")
      .all(sessionId);
  }

  /** Whether how this job ended is still to be told, also while it is at work. */
  isOpen(taskId: string): boolean {
    return this.#database.query("SELECT 1 FROM job_alerts WHERE task_id = ?").get(taskId) !== null;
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
    saveJobItem(this.options.ledger, {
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

  /**
   * A later request goes on with what this one had left on a card. Its answer is told no further, as
   * it speaks of that card. It can say more than that, so it waits in the inbox until they read it or
   * a message of hers replaces it.
   */
  takenOver(sessionId: string, taskId: string): void {
    const row = this.#rowsOf(sessionId).find(({ task_id: key }) => key === taskId);
    const { sequence, payload, createdAt } = this.#answerOf(sessionId, taskId) ?? {};
    if (row && payload && sequence && row.told_at === null && row.seen_sequence < sequence) {
      const { summary, forVoice } = payload;
      const text = joined([summary, forVoice && this.options.leftForCall(sessionId, forVoice)]);
      const about = { as: "normal", eventSequence: sequence, happenedAt: createdAt } as const;
      if (text) this.#save(this.#subject(row), "finished", text, about);
      this.#answerIsKnown(taskId, sequence);
    }
    this.changed(sessionId, taskId);
  }

  /**
   * What she wrote here that they have not read, by the event that shows it in the chat. An answer
   * that they can still be reading is among them before the inbox has it. `saved` is what only the
   * inbox shows whole: an answer together with what its workers found.
   */
  unreadMessages(sessionId: string): {
    inChat: Map<number, { id: string; createdAt: string }>;
    saved: { id: string; createdAt: string; text: string; sources: Sources }[];
  } {
    const cleared = readCleared(this.#database, sessionId);
    return {
      inChat: new Map(
        this.#unreadHere(sessionId).map(({ sequence, ...message }) => [
          this.#shownAs(sessionId, sequence),
          message,
        ]),
      ),
      saved: this.#unread(sessionId).flatMap(({ itemId: id, dedupeKey, createdAt, summary }) => {
        if (!isWithWorkers(dedupeKey) || createdAt <= cleared.at) return [];
        const sources = recordedSources(this.#database, sessionId, dedupeKey);
        return Array.isArray(sources) ? [{ id, createdAt, text: summary, sources }] : [];
      }),
    };
  }

  /** A later message of hers says what still holds of these. They stay in the chat or the inbox. */
  replaceMessages(sessionId: string, ids: readonly string[]): void {
    this.#settleAnswers(
      sessionId,
      this.#unreadHere(sessionId).flatMap(({ id, sequence }) =>
        ids.includes(id) ? [sequence] : [],
      ),
      ids,
    );
  }

  /** By the event that ended the request, or that is the message itself. */
  #unreadHere(sessionId: string): { id: string; sequence: number; createdAt: string }[] {
    const items = this.#unread(sessionId).flatMap((item) => {
      const sequence = sequenceOf(item);
      return sequence ? [{ id: item.itemId, sequence, createdAt: item.createdAt }] : [];
    });
    const pending = this.#rowsOf(sessionId).flatMap(({ task_id: id, seen_sequence, told_at }) => {
      const { sequence, createdAt } = this.#answerOf(sessionId, id) ?? { sequence: 0 };
      const isNew = told_at === null && sequence > seen_sequence;
      return isNew && createdAt && !items.some((item) => item.sequence === sequence)
        ? [{ id, sequence, createdAt }]
        : [];
    });
    return [...items, ...pending];
  }

  /** The chat has the words of an answer in an event before the one that ends its request. */
  #shownAs(sessionId: string, sequence: number): number {
    const answer = this.#database
      .query<{ sequence: number | null }, [string, number]>(`
        SELECT max(said.sequence) AS sequence FROM session_events said JOIN session_events ended
          ON ended.session_id = said.session_id AND ${EVENT_TASK("ended")} = ${EVENT_TASK("said")}
        WHERE ended.session_id = ? AND ended.sequence = ? AND ended.event_type = 'TaskCompleted'
          AND said.event_type = 'AssistantTurnFinal' AND said.sequence < ended.sequence
      `)
      .get(sessionId, sequence);
    return answer?.sequence ?? sequence;
  }

  /** The owner need not read these any more. What else came of the same work is still told. */
  #settleAnswers(sessionId: string, sequences: readonly number[], itemIds: readonly string[] = []) {
    for (const item of this.#unread(sessionId))
      if (
        itemIds.includes(item.itemId) ||
        sequences.some((sequence) => sequence === sequenceOf(item))
      )
        this.options.ledger.phoneErrands.markInboxItemReviewed(item.itemId, "read");
    for (const { task_id: key } of this.#rowsOf(sessionId)) {
      const { sequence } = this.#answerOf(sessionId, key) ?? {};
      if (sequence && sequences.includes(sequence)) this.#answerIsKnown(key, sequence);
    }
    this.#wake();
  }

  /** The answer of a job needs no more word to them. */
  #answerIsKnown(key: string, sequence: number) {
    this.#database.run(
      "UPDATE job_alerts SET seen_sequence = MAX(seen_sequence, ?) WHERE task_id = ?",
      [sequence, key],
    );
  }

  #endOf(sessionId: string, taskId: string) {
    const { ledger } = this.options;
    return ledger.delegationForTask(sessionId, taskId) ?? ledger.taskOutcome(sessionId, taskId);
  }

  /** The answer that a request of theirs ended with, or that she gave after an event. */
  #answerOf(sessionId: string, taskId: string) {
    const sequence = this.#endOf(sessionId, taskId)?.terminalEventSequence;
    const event = sequence ? this.#event(sessionId, sequence) : undefined;
    if (event?.type !== "TaskCompleted") return;
    const isAfterEvent = this.options.ledger.commandOfEvent(taskId) !== undefined;
    return isAfterEvent ? { ...event, sequence: this.#messageOf(sessionId, taskId, event) } : event;
  }

  /**
   * The event with her words that the chat shows, which is how a device opens this message and says
   * that it was seen. As in the chat, the end is that itself only if it says something new.
   */
  #messageOf(
    sessionId: string,
    taskId: string,
    { sequence: end, payload: { summary } }: Extract<EventEnvelope, { type: "TaskCompleted" }>,
  ): number {
    const said = this.#database
      .query<
        { sequence: number; reply: string | null; isShown: number },
        [string, string, number]
      >(`
        SELECT sequence, iif(event_type = 'AssistantTurnFinal', envelope_json ->> '$.payload.text', NULL) AS reply,
          envelope_json ->> '$.payload.displayed' IS NOT 1 AS isShown
        FROM session_events e
        WHERE session_id = ? AND ${EVENT_TASK("e")} = ? AND sequence < ?
          AND event_type IN ('AssistantTurnFinal', 'TaskDisplay')
        ORDER BY sequence
      `)
      .all(sessionId, taskId, end);
    const replies = said.flatMap(({ reply }) => reply || []);
    if (summary && !replies.includes(summary) && summary !== replies.join("\n\n")) return end;
    return said.findLast(({ reply, isShown }) => reply !== "" && isShown)?.sequence ?? end;
  }

  #messageTitle(sessionId: string) {
    const { wrote, assistant } = this.#texts(sessionId);
    try {
      const persona = this.options.ledger.personaSnapshot(sessionId);
      const name = persona.displayName;
      if (name.trim() && name.length <= 145 && !/\p{Cc}/u.test(name)) return wrote(name);
    } catch {
      // A conversation can predate persona snapshots.
      return wrote(this.options.ledger.defaultPersona().displayName);
    }
    return wrote(assistant);
  }

  /** The owner had this conversation open in front of them, up to this event. */
  seen(sessionId: string, throughSequence: number): void {
    this.#database.run(
      "UPDATE job_alerts SET seen_sequence = MAX(seen_sequence, ?) WHERE session_id = ?",
      [throughSequence, sessionId],
    );
    this.#wake();
    for (const item of this.#unread(sessionId)) {
      const sequence = sequenceOf(item);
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

  /** An answer has just gone to the owner in another app, as with `isSentElsewhere`. */
  sentElsewhere(): void {
    this.#wake();
  }

  #isSentElsewhere = (sessionId: string, sequence: number) =>
    this.options.isSentElsewhere?.(sessionId, this.#shownAs(sessionId, sequence)) === true;

  /**
   * Somebody spoke on a call. Without `heardFrom` it can have told nobody what came of a card, and
   * without `beganAt` nothing that a worker found.
   */
  spoke(sessionId: string, eventId: string, { beganAt, heardFrom }: TurnTimes): void {
    // A call can be told of a job of another device.
    if (!this.#database.query("SELECT 1 FROM job_alerts LIMIT 1").get()) {
      this.#turnTimes.clear();
      return this.#arrivals.clear();
    }
    const turns = this.#turnTimes.get(sessionId) ?? new Map<string, TurnTimes>();
    this.#turnTimes.set(sessionId, turns);
    turns.set(eventId, { beganAt, heardFrom });
  }

  /** A call was given an answer or what a worker found, and may only learn later where that came. */
  cameIn(id: string, arrival: Arrival): void {
    const first = this.#arrivals.get(id);
    if (!first || (first.startMs === undefined && first.leg === arrival.leg))
      this.#arrivals.set(id, arrival);
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#start);
    this.#wake();
    for (const { goOn } of this.#reportWaits) goOn();
  }

  /** One check at a time for each job, and one more if something changed meanwhile. */
  async #run(taskId: string): Promise<void> {
    const running = this.#checks.get(taskId);
    if (running) {
      running.again = true;
      // It can be waiting for them to read an answer that is not all any more.
      return this.#wake();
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

    const job = this.#endOf(sessionId, key);
    if (!job) return;
    const { terminalEventSequence: terminalSequence, commandId } = job;
    if (ledger.isAskedByCaller(commandId)) return this.#checkCall(row);
    if (!terminalSequence || callActive(sessionId)) return;
    const terminal = this.#event(sessionId, terminalSequence);
    /** Where the chat has what they are to read. */
    const answeredAt = this.#answerOf(sessionId, key)?.sequence ?? terminalSequence;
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
    // So does the end of a message to this job that has what a worker found, and may tell it itself.
    const isAtWork = (message: string) =>
      this.#endOf(sessionId, message)?.terminalEventSequence === null;
    if (workers.finished.some(({ message, toldAt }) => message && toldAt && isAtWork(message)))
      return;
    // What finished in this very millisecond could not be told from what follows it.
    if (workers.running && workers.finished.some(({ at }) => at === checkedAt)) {
      await Bun.sleep(1);
      return this.#check(key);
    }
    // What the owner has not answered must not hold back what is there. The rest comes on its own.
    const settle = (item?: () => void) =>
      this.#database.transaction(() => {
        // One can have been given more to do for it since.
        if (workers.running || this.#held.has(key) || readWorkers().running)
          this.#database.run("UPDATE job_alerts SET told_at = ?, rules = NULL WHERE task_id = ?", [
            checkedAt,
            key,
          ]);
        else {
          this.#noteWorkEnded(row);
          drop();
        }
        item?.();
      })();

    /** One can have finished, or have been corrected, since this began. */
    const hasMore = () =>
      readWorkers().finished.some(
        ({ id, at }) => !workers.finished.some((known) => known.id === id && known.at === at),
      );

    const isSilent = terminal.type === "TaskCompleted" && terminal.payload.isSilent;
    /** Nobody asked for it, so her silence is what she made of it. */
    const isAfterEvent = ledger.commandOfEvent(key) !== undefined;
    const isAnswerTold =
      isCalledOff || isSilent || (toldThrough !== null && terminal.createdAt <= toldThrough);
    const cleared = readCleared(this.#database, sessionId);
    const knownAt = this.options.outcomeKnownAt(sessionId, key);
    const isOutcome = knownAt !== undefined;
    const isSilenceMeant = isAfterEvent && !isOutcome;
    const spokenRequest = this.#spokenRequest(row, commandId);
    /**
     * The words that can have told them something. What came of an approval counts from when that was
     * known. What a worker found counts from when it came in at `cameAt`, also if that was earlier.
     */
    const readWords = (cameAt?: number) => {
      const isBefore = cameAt !== undefined && knownAt !== undefined && cameAt < knownAt;
      const from = { cameAt, knownAt: isBefore ? undefined : knownAt, spokenRequest };
      return {
        said: this.#saidSince(sessionId, since, "AssistantTurnFinal", cleared, from),
        asked: this.#saidSince(sessionId, since, "UserTurnFinal", cleared, from),
      };
    };
    const { said, asked } = readWords();
    // After a Reset no model reads the job or the words around it. The owner is rather told twice.
    const isTaskReadable = () =>
      !this.#isCleared(row) && !isHiddenTask(this.#database, sessionId, key);
    const wasReadable = isTaskReadable();
    /** What was found out before a Reset no longer counts, so this starts over after one. */
    const isOutdated = () => wasReadable && !isTaskReadable();
    let goodbyes: Promise<Goodbye[]> | undefined;
    const readGoodbyes = () =>
      (goodbyes ??= this.#goodbyes(sessionId, since, commandId, spokenRequest));
    const reading = {
      readLate: async () => lateOf(await readGoodbyes()),
      onError: this.options.onError,
    };
    const messages = this.#messagesTo(row);
    /** What the words of these messages draw on, which stand with what came of them. */
    const sourcesOfMessages = (results: readonly JobWorkers["finished"][number][]) =>
      messages
        .filter((message) => results.some((result) => result.message === message.task))
        .map((message) => recordedSources(this.#database, sessionId, message.task));
    const callPlaced = ledger.phoneErrands
      .listErrands({ sessionId })
      .some(({ createdAt }) => createdAt >= since);
    /** Which of these have reached them, by the words of a call. */
    const judge =
      (texts: readonly string[], isReadable: () => boolean) =>
      (hers: readonly Turn[], theirs: readonly Turn[]) =>
        this.#judgeTalk(
          {
            ...this.#requested(row),
            isSpoken: isFromCall,
            result: joined(texts),
            ...(texts.length > 1 && { parts: texts }),
            callPlaced,
            ...(isOutcome && { isOutcome }),
          },
          this.#inOrder(sessionId, hers, theirs),
          { isTheirsToo: true, owner: commandId, isReadable },
        );

    /** Which of these they have heard. What the same words can have told is read together. */
    const readEach = async <Item>(
      items: readonly Item[],
      worker: (item: Item) => JobWorkers["finished"][number] | undefined,
      textOf: (item: Item) => string,
      { isFound, isReadable }: { isFound: () => boolean; isReadable: () => boolean },
    ) => {
      const read = items.map((item) => {
        const of = worker(item);
        const words = readWords(of && Date.parse(of.at));
        const turns = [...words.said, ...words.asked].map(({ eventId }) => eventId).join();
        return { item, of, words, turns };
      });
      const standings = new Map<Item, Standing>();
      const judged = new Set<Item>();
      let asksThem = false;
      await Promise.all(
        [...new Set(read.map(({ turns }) => turns))].map(async (same) => {
          const group = read.filter(({ turns }) => turns === same);
          const isKeptOut = group.some(({ of }) => of?.sources === "kept-out");
          const found = await readHeard({
            ...reading,
            count: group.length,
            isFound,
            ...group[0]!.words,
            read: isKeptOut
              ? () => undefined
              : judge(
                  group.map(({ item }) => textOf(item)),
                  isReadable,
                ),
            isReadable,
          });
          asksThem ||= found.asksThem;
          for (const [index, { item }] of group.entries()) {
            standings.set(item, found.standings[index]!);
            if (found.verdict) judged.add(item);
          }
        }),
      );
      return { standings, judged, asksThem };
    };

    // The answer can only cover what the job had received by then, and a silent end covers nothing.
    // That something was not done is read beside it all the same: the answer can be about what was
    // done, and leave this out. A message that was passed on to this job has an answer of its own,
    // for what it was given.
    const answersWith = ({ toldAt, message }: JobWorkers["finished"][number]) =>
      toldAt === undefined
        ? []
        : [terminal, message ? this.#answerOf(sessionId, message) : undefined].filter(
            (end) =>
              end !== undefined &&
              (isSilenceMeant || !(end.type === "TaskCompleted" && end.payload.isSilent)) &&
              toldAt <= end.createdAt,
          );
    const wasAtHand = (result: JobWorkers["finished"][number]) => answersWith(result).length > 0;
    /** Whether an answer that stays in the chat says itself that this was not done. */
    const isInAnswer = async (result: JobWorkers["finished"][number]) => {
      const { isUndone, text, message, sources } = result;
      const answers = answersWith(result).flatMap((end) =>
        end?.type === "TaskCompleted" && !end.payload.isSilent ? (end.payload.summary ?? []) : [],
      );
      if (!this.options.judge || isFromCall || !isUndone || !answers.length) return false;
      const verdict = await askWhile(
        () =>
          isTaskReadable() &&
          sources !== "kept-out" &&
          !(message && isHiddenTask(this.#database, sessionId, message)),
        () =>
          this.options.judge!(
            {
              ...this.#requested(row),
              result: text,
              said: answers,
              asked: [],
              isWritten: true,
              callPlaced: false,
            },
            commandId,
          ),
        this.options.onError,
      );
      return verdict?.told === true;
    };
    const unanswered = workers.finished.filter(
      (result) =>
        (!isCalledOff || result.isOwed) &&
        ((result.isUndone && !(isSilent && isSilenceMeant)) || !wasAtHand(result)) &&
        (!toldThrough || result.at >= toldThrough),
    );
    const inAnswer = await Promise.all(unanswered.map(isInAnswer));
    if (inAnswer.includes(true) && (isOutdated() || hasMore())) return this.#check(key);
    const received = unanswered.filter((_, index) => !inAnswer[index]);
    // The chat shows nothing of what a worker found, so what the call found told is looked at again.
    const ofFound = await readEach(
      received.filter(isHeardOnCall),
      (result) => result,
      ({ text }) => text,
      { isFound: () => true, isReadable: isTaskReadable },
    );
    const later = received.filter((result) => ofFound.standings.get(result) !== "heard");
    const savedParts = Object.values(savedOf(row)).flatMap((saved): Part[] => {
      const news = this.options.savedNews?.(sessionId, saved);
      return news ? [{ ...news, saved }] : [];
    });
    if (isAnswerTold && !later.length && !savedParts.length)
      return workers.running ? undefined : settle();
    const hasFailed = !isAnswerTold && (!!stopped || terminal.type === "TaskFailed");
    const answer = isAnswerTold
      ? undefined
      : stopped ||
        (terminal.type === "TaskFailed" ? terminal.payload.message : undefined) ||
        (terminal.type === "TaskCompleted" ? terminal.payload.summary : undefined);
    // The owner reads what was typed in the chat.
    const finished =
      hasFailed && ledger.delegationForTask(sessionId, key)
        ? this.options.partsBefore?.(terminal)
        : undefined;
    const forVoice =
      !isAnswerTold && "forVoice" in terminal.payload ? terminal.payload.forVoice : undefined;
    // One job can hold several answers, and they can have heard one and not the next. What came in
    // since the reply goes first, because they may have read that already.
    const parts: Part[] = [
      ...later.flatMap((of) => {
        const isEarlier = of.wentOn || wasAtHand(of);
        return partsOf(of.text).map((text) => ({ text, of, isEarlier }));
      }),
      ...partsOf(joined([finished, answer])).map((text) => ({ text })),
      ...(forVoice
        ? [{ text: forVoice, shown: this.options.leftForCall(sessionId, forVoice) }]
        : []),
    ];
    if (!parts.length && (later.length || !isAnswerTold))
      parts.push({ text: "", shown: this.#texts(sessionId).noResult });

    const isFound = ({ of }: Part) => of !== undefined && isHeardOnCall(of);
    const fresh = parts.filter((part) => !isFound(part));
    const elsewhere = fresh.length && !later.length ? this.options.answeringCall?.(key) : undefined;
    if (elsewhere?.canTell) return;
    /** Whether they have heard this on that call, of what was known by then. */
    const hasHeardElsewhere = async (texts: readonly string[], at: string) =>
      elsewhere !== undefined &&
      isTaskReadable() &&
      (await elsewhere.readHeard(at, { request: this.#request(row), result: joined(texts) }))
        .standing === "heard";
    const [isHeardElsewhere, ...savedHeard] = await Promise.all([
      hasHeardElsewhere(
        fresh.map(({ text }) => text),
        terminal.createdAt,
      ),
      // She can tell of these as soon as they are saved.
      ...savedParts.map(({ text }) => hasHeardElsewhere([text], since)),
    ]);
    if (isOutdated()) return this.#check(key);
    const savedOpen = savedParts.filter((_, index) => !savedHeard[index]);
    // The chat shows her answer, and not what became of a rule or a reminder.
    const isSettled =
      !fresh.length ||
      isHeardElsewhere ||
      (fresh.every(({ of }) => !of) && (await this.#wasSeen(row, answeredAt, hasMore)));
    if (isOutdated() || hasMore()) return this.#check(key);
    if (isSettled && !later.length && !savedOpen.length) return settle();
    // Whether something was said about the outcome, or whether it asks the owner something, only a
    // model can tell. Without words on a call, a failure leaves nothing to decide.
    const isOpen = said.length > 0 || asked.length > 0 || later.length > 0 || !hasFailed;
    const workerSources = joinSources(later.map(({ sources }) => sources));
    const isReadable = () => isTaskReadable() && workerSources !== "kept-out";
    const isJudged = !isSettled && isOpen && isReadable();
    const { standings, judged, asksThem } = await readEach(
      isJudged ? fresh : [],
      ({ of }) => of,
      ({ text }) => text,
      { isFound: () => false, isReadable },
    );
    // A new call can tell them, so the job is checked again when that one ends.
    const isTooEarly = () => this.#closed || callActive(sessionId);
    if (isTooEarly()) return;
    // That it did not work out is no news to them then, but why is.
    const isReasonOwed = hasFailed && ledger.wasToldWithoutReason(terminal);
    const wasRead = () =>
      isHeardElsewhere ||
      this.#seenThrough(key) >= answeredAt ||
      this.#isSentElsewhere(sessionId, answeredAt);
    const standingOf = (part: Part): Standing =>
      isFound(part) ? "unsure" : (standings.get(part) ?? "open");
    /**
     * The one record of what they still need word of. It goes to the phone, to her as she writes, to
     * another call and to the check of the chat, which can take from it.
     */
    let open = parts.filter((part) => {
      const isNews = standingOf(part) !== "heard";
      // The chat shows only what she answered.
      if (!part.of) return !wasRead() && (isReasonOwed || isNews);
      // On the call it was found that they have perhaps heard it, which is not enough for an outcome.
      return (isOutcome && part.of.said === "partly") || isNews;
    });
    /** Something speaks for it that they have heard it. */
    const isUnsure = (part: Part) => part.isUnsure ?? standingOf(part) === "unsure";
    // What came of an approval can be that it failed, which only its words say.
    const isDoubtful = () =>
      !isOutcome && open.every((part) => !part.of?.failed && !wrong.has(part) && isUnsure(part));
    /** They can remove it, or the reminder can come up, until they are told. */
    const holds = (part: Part) =>
      !part.saved || this.options.savedNews?.(sessionId, part.saved) !== undefined;

    const call = this.#inOrder(sessionId, said, asked);
    const [standing, wrong] = await Promise.all([
      isJudged && terminal.type === "TaskCompleted" && isReadable()
        ? this.#stillStanding(
            row,
            { parts, open, messages, saved: savedOpen, isRunning: workers.running },
            call,
            commandId,
          )
        : undefined,
      // What she said before anything was known can be wrong as well.
      !isSettled && isReadable()
        ? this.#toldWrong(
            row,
            open,
            this.#inOrder(
              sessionId,
              this.#saidSince(sessionId, since, "AssistantTurnFinal", cleared, { spokenRequest }),
              this.#saidSince(sessionId, since, "UserTurnFinal", cleared, { spokenRequest }),
            ),
            { readGoodbyes, answerId: terminal.eventId, commandId },
          )
        : new Set<Part>(),
    ]);
    if (isTooEarly()) return;
    const afterMessage = ({ words }: Message) => this.options.afterMessage(sessionId, words);
    // The chat does not show these, so they stay in the inbox, among what was read.
    const setAside = open.filter((part) => part.of && standing?.has(part));
    open = open.filter((part) => standing?.get(part) !== "");
    const wordsOf = (part: Part) => standing?.get(part) ?? part.text;

    const openSaved = await this.#openSaved(
      row,
      savedOpen,
      // What they have read of the answer, or are about to be told, can say it as well. What only
      // waits in the inbox tells them nothing yet, and neither does a sentence that is left out.
      joined([wasRead() && answer, ...(isDoubtful() ? [] : open.map(wordsOf))]),
      { ...reading, cleared, spokenRequest, isReadable },
      commandId,
    );
    if (isTooEarly()) return;
    // From here on nothing is waited for until all of it is saved.
    if (isOutdated()) return this.#check(key);
    if (setAside.length) {
      const found = setAside.map(({ of }) => of!);
      this.#save(
        this.#subject(row),
        "finished",
        byMessage(setAside, messages, ({ text }) => text, afterMessage),
        {
          as: "aside",
          after: toldThrough,
          sources: joinSources([
            ...found.map(({ sources: of }) => of),
            ...sourcesOfMessages(found),
          ]),
          happenedAt: latest(found.map(({ at }) => at)),
        },
      );
    }
    const saved = openSaved.filter(holds);
    open = [
      ...open.filter((part) => !isAnswer(part)),
      ...saved,
      // They can have read it in the meantime.
      ...(wasRead() ? [] : open.filter(isAnswer)),
    ];
    if (!open.length) return settle();
    const hasSaved = saved.length > 0;
    // What is saved leaves nothing to decide, and did not fail.
    const isJobOpen = open.length > saved.length;
    const isUndecided = isJobOpen && (asksThem || (ofFound.asksThem && open.some(isFound)));
    const status = isUndecided ? "needs_decision" : isJobOpen && hasFailed ? "failed" : "finished";
    const news = later.filter((result) => open.some(({ of }) => of === result));
    const isAnswerOpen = open.some(isAnswer);
    // Their chat shows neither.
    const isMore = news.length > 0 || hasSaved;
    const sources = joinSources([
      ...news.map((result) => result.sources),
      ...(isAnswerOpen || hasSaved ? [recordedSources(this.#database, sessionId, key)] : []),
      ...sourcesOfMessages(news),
    ]);
    /** They can read her answer in the chat meanwhile, which leaves the rest as it is. */
    const unread = () => (wasRead() ? open.filter((part) => !isAnswer(part)) : open);
    // It was written while a worker was still at it, and no model has left out what no longer holds.
    const isOutOfDate =
      !standing &&
      !workers.running &&
      news.some(({ at, message }) => !message && at > terminal.createdAt);
    // What they believe by mistake comes first.
    const textOf = () => {
      const shown = open.filter(holds);
      const outOfDate = isOutOfDate ? shown.findLast(isAnswer) : undefined;
      return joined([
        ...shown
          .filter((part) => wrong.has(part))
          .map((part) => this.options.toldWrong(sessionId, wordsOf(part))),
        byMessage(
          shown.filter((part) => !wrong.has(part)),
          messages,
          (part) =>
            part.isEarlier
              ? this.options.earlierInWork(sessionId, wordsOf(part))
              : joined([
                  part.shown ?? wordsOf(part),
                  part === outOfDate && this.options.endedSince(sessionId),
                ]),
          afterMessage,
        ),
      ]);
    };
    const save = (as?: "normal" | "off") => {
      if (!open.some(holds)) return;
      this.#save(this.#subject(row), status, textOf(), {
        as: open.some((part) => wrong.has(part)) ? "critical" : as,
        after: toldThrough,
        ...(isMore ? { sources } : { eventSequence: answeredAt }),
        happenedAt: latest([
          ...news.map(({ at }) => at),
          ...(isAnswerOpen ? [terminal.createdAt] : []),
        ]),
      });
    };
    // They have probably heard it, so it is there to read, and no device alerts them. She keeps what
    // she has of it for the chat and the next call.
    if (isDoubtful() && status === "finished") return settle(() => save("normal"));
    // They dropped it, so what still came of it is only there to look up. They have to hear of a
    // payment, of what is set for them, and of what they believe by mistake.
    const isOwed = open.some((part) => part.of?.isOwed || part.saved || wrong.has(part));
    if (!isOwed && ledger.requests.isCalledOff({ kind: "task", id: key, sessionId }))
      return settle(() => save("off"));
    // The chat does not show what came in after her answer. After a Reset no model may read it.
    const last = news.at(-1);
    const chat = this.options.chatFor?.(sessionId, key);
    if (!(last || chat) || !this.options.tell || this.#isCleared(row)) return settle(save);
    const endedAt = last?.at ?? terminal.createdAt;
    const about = this.#request(row);
    const stillOpen = workers.onCard
      ? "Something in it still waits for the owner to answer a card. That card exists already."
      : workers.running
        ? "A worker is still checking, and tells what it finds by itself."
        : undefined;
    const isDone = status === "finished" && !news.some(({ failed }) => failed);
    // She gets each result whole, to understand what is open of it.
    const offeredParts = parts.filter((part) => (part.of ? news.includes(part.of) : isAnswerOpen));
    const readHeardBefore = () => {
      const isInPart =
        news.some(({ said: onCall }) => onCall === "partly") ||
        offeredParts.some((part) => !unread().includes(part));
      const left = unread()
        .filter((part) => wrong.has(part))
        .map(wordsOf);
      const known = [
        left.length > 0 &&
          `On the call you told them something else about this, and it ended before you could put that right. They still believe it, so take it back first: ${JSON.stringify(left)}`,
        isInPart &&
          `They may know some of this already, from a call or the chat. Nothing clearly shows that they know this: ${JSON.stringify(unread().map(wordsOf))}`,
      ];
      return known.filter(Boolean).join(" ") || undefined;
    };
    // Only for what is done does a judge read the answers that they were given in the chat since.
    const mayHaveRead = () =>
      !(isDone && this.options.judge) &&
      this.#repliesSince(sessionId, endedAt, terminalSequence).length > 0;
    const readable = isReadable();
    const offered = stateOf(workers.finished);
    this.options.tell({
      // What follows once the card is answered is told as work of its own.
      id: toldThrough ? `${key}:${toldThrough}` : key,
      sessionId: chat ?? sessionId,
      ...(chat && { endedIn: sessionId }),
      taskId: key,
      about,
      status,
      outcome: joined([
        byMessage(
          news.map((of) => ({ text: of.report?.text ?? of.text, of })),
          messages,
          ({ text }) => text,
          afterTheyWrote,
        ),
        ...open.flatMap((part) => (part.saved ? [part.text] : [])),
        isAnswerOpen && wholeReply(joined([finished, answer]), forVoice),
      ]),
      endedAt,
      ...(isOutcome && { approved: { isDone, mayHaveRead } }),
      ...(isSilenceMeant && { isAfterEvent: true }),
      // Read when it is told, because an answer in the chat can have settled some of it by then.
      get forCall() {
        const found = byMessage(unread(), messages, wordsOf, afterTheyWrote);
        return joined([`${about}: ${found}`, stillOpen]);
      },
      ...(stillOpen && { stillOpen }),
      get heardBefore() {
        return readHeardBefore();
      },
      get ownAnswer() {
        if (unread().some(isAnswer) && !chat)
          return "What stands last is your own answer, which the chat shows them. Nothing shows that they have read it.";
      },
      ...(readable && { sources: chat ? lentSources(sources) : sources }),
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
          readWords().said.length === said.length &&
          unread().length > 0 &&
          open.every(holds) &&
          this.#isOpen(row)
        );
      },
      // She can leave ordinary news to the inbox, but not what both readings of a call found untold.
      // It was asked for on one, or she spoke on one since. Of typed work there was no call to read.
      alertsAnyway: () =>
        isOutcome ||
        (!isDone && !isAfterEvent) ||
        unread().some((part) => wrong.has(part)) ||
        saved.some((part) => !isUnsure(part)) ||
        ((isFromCall || (said.length > 0 && !isAfterEvent)) &&
          unread().some((part) => judged.has(part) && !isUnsure(part))),
      // Hearing a result leaves open a decision or the reason for a failure.
      ...(isDone && {
        toldInChat: this.#chatCheck(
          row,
          this.#requested(row).request,
          unread,
          endedAt,
          terminalSequence,
          commandId,
          {
            isOutcome,
            onRead: (left) => {
              open = open.filter((part) => left.includes(part));
            },
          },
        ),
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
      settle: (as) => {
        // Nobody knows any more what they have read once the job is settled.
        open = unread();
        const isLeft = as === "told" || (as === "inbox" && isSilenceMeant);
        settle(isLeft ? undefined : () => save(as === "inbox" ? "normal" : undefined));
      },
    });
  }

  /** Whether requests of a call with somebody else are open here, or what their workers find. */
  hasCallWork(sessionId: string): boolean {
    return this.#database
      .query<{ commandId: string }, [string]>(`
        SELECT command_id AS commandId FROM job_alerts JOIN task_dispatches USING (task_id, session_id)
        WHERE session_id = ?
      `)
      .all(sessionId)
      .some(({ commandId }) => this.options.ledger.isAskedByCaller(commandId));
  }

  /** Whether something that this call asked for is still at work and can change things. */
  isCallAtWork(sessionId: string, providerSessionId: string): boolean {
    const call = callOf(this.#database, sessionId, providerSessionId);
    return this.#requestsOf(sessionId, call).some(
      ({ terminal, workers }) => !terminal || (workers.running && !workers.onlyLooks),
    );
  }

  /**
   * Whether nobody can read what the workers of calls found here, also while the daemon is starting.
   * A request of a call then looks as if nothing had come of it, and must not be dropped for that.
   */
  #isUnreadable(sessionId: string): boolean {
    return this.#isStarting || this.options.isLineLocked?.(sessionId) === true;
  }

  /** The requests of one call with somebody else that may still have something to tell. */
  #jobsOf(sessionId: string, call: string) {
    return this.#database
      .query<{ taskId: string; toldAt: string | null }, [string]>(`
        SELECT task_id AS taskId, told_at AS toldAt
        FROM job_alerts JOIN delegations USING (task_id, session_id)
        WHERE session_id = ? ORDER BY delegations.created_at, delegations.rowid
      `)
      .all(sessionId)
      .map(({ taskId, toldAt }) => {
        const job = this.options.ledger.delegationForTask(sessionId, taskId)!;
        return { taskId, toldAt, job };
      })
      .filter(({ job }) => callOf(this.#database, sessionId, job.providerSessionId) === call);
  }

  /** What they came to. Those of which nothing is left to tell are dropped. */
  #requestsOf(sessionId: string, call: string): CallRequest[] {
    const { ledger } = this.options;
    return this.#jobsOf(sessionId, call).flatMap(({ taskId, toldAt, job }) => {
      const { commandId, callbackState, terminalEventSequence: end } = job;
      const terminal = end === undefined ? undefined : this.#event(sessionId, end);
      const workers = this.options.workers(sessionId, taskId, true);
      // Nobody was given the answer, and no message of its own has it.
      const isIncoming = isInCallersReport(this.#database, commandId);
      const isUnheard =
        callbackState !== "sent" &&
        !toldAt &&
        (isIncoming ? !isPassedOn(ledger, commandId) : isCallToOthers(this.#database, commandId));
      const answer =
        isUnheard && terminal?.type === "TaskCompleted"
          ? wholeReply(terminal.payload.summary, terminal.payload.forVoice)
          : "";
      const stopped =
        isUnheard && isIncoming ? whyStopped(terminal, ownerLanguage(ledger)) : undefined;
      const isLastLook = isAfterCall(job) || undefined;
      // Without a worker its answer was all. The owner may wait to hear of the calendar.
      const isOwed = stopped || (isLastLook && terminal?.type === "TaskFailed");
      if (terminal && !workers.running && !workers.finished.length && !answer && !isOwed) {
        this.#dropJob(taskId);
        return [];
      }
      return {
        taskId,
        commandId,
        terminal,
        workers,
        isUnheard,
        isLastLook,
        answer,
        stopped,
        toldThrough: toldAt,
      };
    });
  }

  #dropJob(taskId: string) {
    this.#database.run("DELETE FROM job_alerts WHERE task_id = ?", [taskId]);
  }

  /**
   * All in these requests that no answer on the call had. What was not done is told also if an answer
   * had it, as that one went to the call.
   */
  #workOf(
    sessionId: string,
    requests: readonly CallRequest[],
    checkedAt: string,
    isForReport = false,
  ): CallWork | undefined {
    const news = requests.flatMap(({ terminal, workers, isLastLook, toldThrough }) => {
      const isCalledOff = terminal?.type === "TaskCancelled" && !terminal.payload.reason;
      const answeredAt = terminal?.type === "TaskCompleted" ? terminal.createdAt : "";
      return workers.finished
        .filter(
          ({ at, toldAt, isOwed, isUndone, wentOn }) =>
            (!isCalledOff || isOwed) &&
            (!toldThrough || at >= toldThrough) &&
            (!toldAt || toldAt > answeredAt || (isUndone && !wentOn)),
        )
        .map((found) => Object.assign({ isLastLook }, found));
    });
    const ends = requests.flatMap(({ terminal, isUnheard, isLastLook, answer, stopped }) => {
      if (stopped && !isLastLook) return { text: stopped, failed: true, isLastLook };
      // The report itself says that of the look at the calendar.
      if (isUnheard && terminal?.type === "TaskFailed")
        return isLastLook && isForReport
          ? []
          : {
              text:
                (isLastLook && this.options.lookUnfinished?.(sessionId)) ||
                terminal.payload.message,
              failed: true,
              isLastLook,
            };
      return answer ? { text: answer, failed: false, isLastLook } : [];
    });
    const told: readonly (Pick<JobWorkers["finished"][number], "text" | "failed" | "outcome"> &
      Pick<CallFinding, "isLastLook">)[] = [
      ...[...ends, ...news].filter(({ isLastLook }) => !isLastLook),
      ...[...ends, ...news].filter(({ isLastLook }) => isLastLook),
    ];
    if (!told.length) return undefined;
    const noWords = this.#texts(sessionId).noResult;
    return {
      sessionId,
      commandIds: requests.map(({ commandId }) => commandId),
      at: checkedAt,
      status: told.some(({ failed }) => failed) ? "failed" : "finished",
      text: joined(told.map(({ text }) => text)) || noWords,
      findings: told.map(
        ({ text, failed, outcome = failed ? "failed" : "unrecorded", isLastLook }) => ({
          outcome,
          text: text || noWords,
          isLastLook,
        }),
      ),
      sources: joinSources([
        ...news.map(({ sources }) => sources),
        ...(ends.length
          ? requests.map(({ taskId }) => recordedSources(this.#database, sessionId, taskId))
          : []),
      ]),
    };
  }

  /** Settles requests that have ended, in one step with `give`. `mayGoOn`: they were read long before. */
  #settleCall<T>(
    requests: readonly CallRequest[],
    checkedAt: string,
    give: () => T,
    mayGoOn = false,
  ): T {
    return this.#database.transaction(() => {
      for (const { taskId, workers } of requests)
        if (workers.running || mayGoOn)
          this.#database.run("UPDATE job_alerts SET told_at = ? WHERE task_id = ?", [
            checkedAt,
            taskId,
          ]);
        else this.#dropJob(taskId);
      return give();
    })();
  }

  /** Has this put into words, once for all requests of the call. */
  #writingOf(call: string, work: CallWork): Writing {
    const of = JSON.stringify(work.findings);
    const known = this.#writings.get(call);
    if (known?.of === of) return known;
    const writing: Writing = { of, isDone: false, done: Promise.resolve() };
    writing.done = (async () => {
      try {
        writing.report = await this.options.writeOfCall?.(work);
      } catch (error) {
        // They get it as it is.
        if (!this.#closed) this.options.onError?.(error);
      }
      writing.isDone = true;
    })();
    this.#writings.set(call, writing);
    return writing;
  }

  /**
   * What came of a call with somebody else and no answer on it had. It goes to the owner once the
   * call is over and nothing of it is at work any more, all in one. That something was said on the
   * call would not show that they know it. The report of a call that they had made has it instead,
   * and this only tells what came later.
   */
  async #checkCall({ session_id: sessionId, task_id: key }: JobRow): Promise<void> {
    const { ledger, tellOfCall, writeOfCall, isReportDue } = this.options;
    const leg = ledger.delegationForTask(sessionId, key)!.providerSessionId;
    if (this.#isUnreadable(sessionId)) return;

    const call = callOf(this.#database, sessionId, leg);
    const requests = this.#requestsOf(sessionId, call);
    const isAtWork = requests.some(({ terminal, workers }) => !terminal || isBusy(workers));
    const isUp = this.options.isOtherCallUp?.(sessionId, leg);
    if (!requests.length || isAtWork || isUp || isReportDue?.(sessionId, call)) return;
    const checkedAt = this.#settleTime(requests);
    if (!checkedAt) {
      await Bun.sleep(1);
      return this.#check(key);
    }
    const work = this.#workOf(sessionId, requests, checkedAt);
    const writing = work && writeOfCall && this.#writingOf(call, work);
    if (writing && !writing.isDone) {
      await writing.done;
      // More can have come of the call meanwhile, or another request of it has told this.
      return this.#closed ? undefined : this.#check(key);
    }
    this.#writings.delete(call);
    // Without a wait since they were read, or another request of the call could tell the same.
    this.#settleCall(requests, checkedAt, () => work && tellOfCall?.(work, writing?.report))?.();
  }

  /**
   * The time up to which these are settled. Undefined if something finished in this very millisecond,
   * as that could not be told from what follows it. `mayGoOn`: something can also follow what is done.
   */
  #settleTime(requests: readonly CallRequest[], mayGoOn = false): string | undefined {
    const now = new Date().toISOString();
    const all = requests.map(({ workers }) => workers);
    const isMixed =
      (mayGoOn || all.some(({ running }) => running)) &&
      all.some(({ finished }) => finished.some(({ at }) => at === now));
    return isMixed ? undefined : now;
  }

  /**
   * Gives the report of an errand's call that is over what came of its requests and no answer on it had.
   * `save` runs in the step that settles that here, so it is told once. Waits this long for a request
   * that is still being answered. What comes after that is a message of its own. `isLooking` says that
   * the last turn of its work is still at the calendar.
   */
  async intoReport(
    sessionId: string,
    waitMs: number,
    save: (work: CallWork | undefined, isLooking: boolean) => void,
  ): Promise<void> {
    const call = this.options.ledger.phoneErrands.errandCall(sessionId)?.callId;
    if (call === undefined) return save(undefined, false);
    const found = await this.#onceDone({ sessionId, call, waitMs }, isAnswered);
    if (!found) return;
    const { requests, checkedAt, unread } = found;
    const answered = requests.filter(isAnswered);
    const work = this.#workOf(sessionId, answered, checkedAt, true);
    const isLooking =
      unread.some(({ job }) => isAfterCall(job)) ||
      requests.some((request) => request.isLastLook && !answered.includes(request));
    this.#settleCall(answered, checkedAt, () => save(work, isLooking));
  }

  /**
   * The same for a call that came in. Its report also waits for the helpers, and is written before it
   * is saved: `settle` runs what saves it. `isOpen` says that something is still at work. Undefined
   * once this is closed.
   */
  async ofIncomingCall(
    sessionId: string,
    call: string,
    waitMs: number,
  ): Promise<IncomingCallWork | undefined> {
    const found = await this.#onceDone({ sessionId, call, waitMs }, isAllDone, true);
    if (!found) return undefined;
    const { requests, checkedAt, unread } = found;
    const answered = requests.filter(({ terminal }) => terminal);
    return {
      work: this.#workOf(sessionId, answered, checkedAt),
      // Nothing waits for the owner's card, but it is not done.
      isOpen:
        unread.length > 0 ||
        requests.some(({ terminal, workers }) => !terminal || isBusy(workers) || workers.onCard),
      settle: (save) => this.#settleCall(answered, checkedAt, save, true),
    };
  }

  /**
   * The requests of a call once all are done, or as they are after this wait. `unread` are those that
   * nobody can read by then.
   */
  async #onceDone(
    { sessionId, call, waitMs }: { sessionId: string; call: string; waitMs: number },
    isDone: (request: CallRequest) => boolean,
    mayGoOn = false,
  ) {
    let isLate = false;
    const wait = { sessionId, goOn: () => {} };
    this.#reportWaits.add(wait);
    const timer = setTimeout(() => {
      isLate = true;
      wait.goOn();
    }, waitMs);
    try {
      while (!this.#closed) {
        const unread = this.#isUnreadable(sessionId) ? this.#jobsOf(sessionId, call) : [];
        const requests = unread.length ? [] : this.#requestsOf(sessionId, call);
        if (!isLate && (unread.length || !requests.every(isDone))) {
          await new Promise<void>((resolve) => (wait.goOn = resolve));
          continue;
        }
        const checkedAt = this.#settleTime(requests, mayGoOn);
        if (checkedAt) return { requests, checkedAt, unread };
        await Bun.sleep(1);
      }
      return undefined;
    } finally {
      clearTimeout(timer);
      this.#reportWaits.delete(wait);
    }
  }

  /** Each call since then on which she said something, and where they took their leave on it. */
  async #goodbyes(
    sessionId: string,
    at: string,
    commandId: string,
    spokenRequest?: SpokenRequest,
  ): Promise<Goodbye[]> {
    const cleared = readCleared(this.#database, sessionId);
    const calls: OneCall[] = [];
    for (const { eventId, sequence } of this.#saidSince(
      sessionId,
      at,
      "AssistantTurnFinal",
      cleared,
      { spokenRequest },
    ))
      if (!calls.some(({ legs }) => legs.has(voiceTurnLeg(eventId))))
        calls.push(this.#callOf(sessionId, eventId, sequence));
    const readCall = async ({ legs, from }: OneCall): Promise<Goodbye> => {
      // They can have said goodbye before this was news.
      const of = (turn: "AssistantTurnFinal" | "UserTurnFinal") =>
        this.#saidSince(sessionId, at, turn, cleared, { from }).filter(({ eventId }) =>
          legs.has(voiceTurnLeg(eventId)),
        );
      const turns = this.#inOrder(sessionId, of("AssistantTurnFinal"), of("UserTurnFinal"));
      if (!turns.some(({ role }) => role === "user")) return { turns, place: "none" };
      const place = await this.options.entry?.farewell(
        turns.map(({ role, text }) => ({ role, text })),
        commandId,
      );
      return { turns, place: place ?? "unknown" };
    };
    return Promise.all(calls.map(readCall));
  }

  /** Both sides as they spoke. A goodbye can be on record only after what she said to it. */
  #inOrder(sessionId: string, said: readonly Turn[], asked: readonly Turn[]): CallTurn[] {
    const recorded = [
      ...said.map((turn) => ({ ...turn, role: "assistant" as const })),
      ...asked.map((turn) => ({ ...turn, role: "user" as const })),
    ].toSorted((a, b) => b.sequence - a.sequence);
    return [...inSpokenOrder(this.#database, sessionId, recorded)].toReversed();
  }

  /** The call that this turn belongs to: all its connections in their order, and its first turn. */
  #callOf(sessionId: string, eventId: string, sequence: number): OneCall {
    const leg = voiceTurnLeg(eventId);
    if (leg === undefined) return { legs: new Set([leg]), from: sequence };
    const legs = this.#database
      .query<{ leg: string; start: number | null }, [string, string]>(
        `WITH legs (leg) AS (
           SELECT ?2 UNION
           SELECT other.provider_session_id FROM voice_call_usage u JOIN voice_call_usage other
             ON other.voice_session_id = u.voice_session_id
             AND COALESCE(other.logical_call_id, other.provider_session_id)
               = COALESCE(u.logical_call_id, u.provider_session_id)
           WHERE u.voice_session_id = ?1 AND u.provider_session_id = ?2)
         SELECT leg, (SELECT min(sequence) FROM session_events e WHERE e.session_id = ?1
           AND e.event_id > 'voice:' || leg || ':' AND e.event_id < 'voice:' || leg || ';') AS start
         FROM legs ORDER BY (SELECT first_seen_at FROM voice_call_usage
           WHERE voice_session_id = ?1 AND provider_session_id = leg)`,
      )
      .all(sessionId, leg);
    return {
      legs: new Set(legs.map((each) => each.leg)),
      from: Math.min(sequence, ...legs.map(({ start }) => start ?? sequence)),
    };
  }

  /**
   * What is left of each open part without the sentences that no longer hold. A job answers each
   * thing as soon as it has it, and its result keeps all of these answers: "still looking" stands
   * there next to what was found, and what they took back stands there too. The chat shows each of
   * them whole. It shows nothing of what a worker found, so that is only ever left out as a whole.
   * Undefined if nobody could tell.
   */
  async #stillStanding(
    row: JobRow,
    {
      parts,
      open,
      messages,
      saved,
      isRunning,
    }: {
      parts: readonly Part[];
      open: readonly Part[];
      messages: readonly Message[];
      /** What the job did to their rules and reminders. */
      saved: readonly Part[];
      isRunning: boolean;
    },
    call: readonly CallTurn[],
    commandId: string,
  ): Promise<Map<Part, string> | undefined> {
    const left = new Map<Part, string>();
    // What was left for the voice is shown whole.
    const written = inOrder(parts).filter(({ text, shown }) => text && !shown);
    const lines = written.flatMap((part) => sentencesOf(part.text).map((text) => ({ part, text })));
    // Work that they asked for later can have changed what this job saved.
    const others = this.options
      .remindersNow?.(row.session_id, row.created_at, Object.keys(savedOf(row)))
      .filter(({ id }) => !saved.some((part) => part.saved && idOf(part.saved) === id));
    const records = [
      ...[...saved, ...(others ?? [])].map(({ text }) => text),
      ...new Set(parts.flatMap(({ of }) => of?.takenOver ?? [])),
    ];
    // Where nothing came of any of them, no answer from before is out of date yet.
    const changes = lines.some(({ part }) => part.of?.message !== undefined)
      ? messages.map(({ task, told }) => ({
          words: told,
          lines: [...lines.keys()].filter((index) => lines[index]!.part.of?.message === task),
        }))
      : [];
    const isAnyOpen = lines.some(({ part }) => open.includes(part));
    if (!isAnyOpen || lines.length + records.length + call.length < 2) return left;
    const request = this.#request(row);
    const read = await askWhile(
      () => !this.#isCleared(row),
      () =>
        this.options.entry?.lines(
          {
            request,
            lines: lines.map(({ text }) => text.trim()),
            ...(changes.length > 0 && { changes }),
            records,
            call,
          },
          commandId,
        ),
      this.options.onError,
    );
    if (!read) return undefined;
    const { gone, unfinished, polite } = read;
    for (const part of open) {
      const own = [...lines.keys()].filter((index) => lines[index]!.part === part);
      if (!own.length) continue;
      const holding = own.filter((index) => !gone.includes(index));
      const kept = holding.every((index) => polite.includes(index)) ? [] : holding;
      // What a worker found stays whole, but for what it says of a card that another request has now.
      if (part.of && kept.length && !part.of.takenOver) continue;
      const text = kept
        .map((index) => lines[index]!.text)
        .join("")
        .trim();
      // The job is over, so what she was still at when she wrote it comes to nothing by itself.
      const isStuck = !part.of && !isRunning && kept.some((index) => unfinished.includes(index));
      if (isStuck) left.set(part, `${text} ${this.options.nothingMoreComes(row.session_id)}`);
      else if (kept.length < own.length) left.set(part, text);
    }
    return left;
  }

  /**
   * The open parts that prove wrong what she told them on the call, where it ended before she could put
   * it right. They believe that now, so it is no ordinary news. The judge gets the whole call as it
   * went, and with it where each part came in and where they said goodbye. No clock decides anything.
   */
  async #toldWrong(
    row: JobRow,
    open: readonly Part[],
    call: readonly CallTurn[],
    {
      readGoodbyes,
      answerId,
      commandId,
    }: { readGoodbyes: () => Promise<readonly Goodbye[]>; answerId: string; commandId: string },
  ): Promise<ReadonlySet<Part>> {
    const written = inOrder(open).filter(({ text }) => text);
    if (!written.length || !call.some(({ role }) => role === "assistant")) return new Set();
    const ids = written.map(({ of }) => of?.id ?? answerId);
    const found = await askWhile(
      () => !this.#isCleared(row),
      async () =>
        this.options.entry?.toldWrong(
          {
            request: this.#requested(row).request,
            parts: written.map(({ text }) => text),
            ...this.#courseOf(row, call, ids, await readGoodbyes()),
          },
          commandId,
        ),
      this.options.onError,
    );
    return new Set(found?.map((index) => written[index]!));
  }

  /** The turns with their goodbye, and between them where each of these came in. */
  #courseOf(
    { session_id: sessionId }: JobRow,
    turns: readonly CallTurn[],
    ids: readonly string[],
    goodbyes: readonly Goodbye[],
  ): Pick<Parameters<EntryJudges["toldWrong"]>[0], "call" | "neverCameIn" | "orderUnknown"> {
    const known = this.#turnTimes.get(sessionId);
    // This was not running all that time, and nobody else kept what came in. Before the work began
    // nothing of it could.
    const isLost = turns.some(({ eventId, isBefore }) => !isBefore && !known?.has(eventId));
    const placeOf = (id: string): number | "never" | "unknown" => {
      const came = this.#arrivals.get(id);
      if (!came) return isLost ? "unknown" : "never";
      const { leg, startMs } = came;
      const isOnLeg = ({ eventId }: CallTurn) => voiceTurnLeg(eventId) === leg;
      const last = turns.findLastIndex(isOnLeg);
      if (startMs === undefined || last < 0) return "unknown";
      const next = turns.findIndex((turn) => isOnLeg(turn) && startOf(turn.eventId) >= startMs);
      return next < 0 ? last + 1 : next;
    };
    const places = ids.map(placeOf);
    const partsAt = (place: ReturnType<typeof placeOf>) =>
      places.flatMap((at, part) => (at === place ? [part] : []));

    const goodbyeTurns = new Set(
      goodbyes.flatMap(({ turns: said, place }) =>
        typeof place === "number" ? said[place]!.eventId : [],
      ),
    );
    const late = new Set(goodbyes.flatMap(afterGoodbye).map(({ eventId }) => eventId));
    const cameInAt = (place: number) => {
      const cameIn = partsAt(place);
      return cameIn.length ? [{ cameIn }] : [];
    };
    return {
      call: [
        ...turns.flatMap((turn, place) => [
          ...cameInAt(place),
          Object.assign(
            {},
            turn,
            goodbyeTurns.has(turn.eventId) && { isGoodbye: true as const },
            late.has(turn.eventId) && { isAfterGoodbye: true as const },
          ),
        ]),
        ...cameInAt(turns.length),
      ],
      neverCameIn: partsAt("never"),
      orderUnknown: partsAt("unknown"),
    };
  }

  /**
   * What was saved while a card waited, or a look was still to come, can say so. Once the workers have
   * ended, each such item says that too. No model reads any of it and nothing is taken out: what came
   * of it is told by itself. This is saved together with that and before it, so it only finds what is
   * older.
   */
  #noteWorkEnded({ session_id: sessionId, task_id: key, told_at: savedAt }: JobRow) {
    if (!savedAt) return;
    const note = this.options.endedSince(sessionId);
    for (const item of this.#unread(sessionId)) {
      const { dedupeKey, summary } = item;
      const isOfJob = dedupeKey.startsWith(`job:${key}:`);
      // The card has an item of its own, which goes with it.
      if (!isOfJob || dedupeKey.startsWith(`job:${key}:card:`) || summary.endsWith(note)) continue;
      const noted = `${summary}\n\n${note}`;
      if (noted.length <= PHONE_INBOX_SUMMARY_MAX)
        // It keeps its time, so that it does not stand above what came of it.
        this.options.ledger.phoneErrands.upsertInboxItem({ ...item, summary: noted });
    }
  }

  /**
   * What the job did to their standing rules and reminders and nothing shows them to know: not what
   * she said on a call, and not `read`, which they have from the job in any case.
   */
  async #openSaved(
    row: JobRow,
    parts: readonly Part[],
    read: string,
    {
      cleared,
      spokenRequest,
      ...reading
    }: { cleared: Cleared; spokenRequest: SpokenRequest | undefined } & Pick<
      Parameters<typeof readHeard>[0],
      "isReadable" | "readLate" | "onError"
    >,
    commandId: string,
  ): Promise<Part[]> {
    const { session_id: sessionId, created_at: since } = row;
    const texts = parts.map(({ text }) => text);
    const { standings } = await readHeard({
      ...reading,
      count: parts.length,
      isFound: (index) => (parts[index]!.saved as Saved).isHeard === true,
      // No approval was needed for them, so she can have told them at any time.
      said: this.#saidSince(sessionId, since, "AssistantTurnFinal", cleared, { spokenRequest }),
      asked: this.#saidSince(sessionId, since, "UserTurnFinal", cleared, { spokenRequest }),
      read: (hers, theirs) =>
        hers.length || read
          ? this.#judgeTalk(
              {
                ...this.#requested(row),
                result: joined(texts),
                ...(texts.length > 1 && { parts: texts }),
                callPlaced: false,
              },
              this.#inOrder(sessionId, hers, theirs),
              { read, owner: commandId, isReadable: reading.isReadable },
            )
          : undefined,
    });
    return parts.flatMap((part, index) =>
      standings[index] === "heard" ? [] : [{ ...part, isUnsure: standings[index] === "unsure" }],
    );
  }

  /**
   * Whether the words of a call told news. Whatever asks the judge about a call goes through here. What
   * the owner talked over did not tell them, unless they went on to show that they had heard it. If it
   * takes those words to tell it, they have perhaps heard it.
   */
  async #judgeTalk(
    about: Omit<Parameters<JobJudge>[0], "said" | "asked" | "call" | "isReadable">,
    call: readonly CallTurn[],
    {
      owner,
      isReadable,
      ...how
    }: Parameters<typeof talkOf>[1] & { owner: string; isReadable: () => boolean },
  ): Promise<Awaited<ReturnType<JobJudge>> | undefined> {
    const { judge, onError } = this.options;
    const news = { ...about, isReadable };
    const verdict = await judge?.({ ...news, ...talkOf(call, how) }, owner);
    if (!verdict || verdict.told || !call.some(({ isTalkedOver }) => isTalkedOver)) return verdict;

    const all = talkOf(
      call.map((turn) => Object.assign({}, turn, { isTalkedOver: false })),
      how,
    );
    const whole = await askWhile(isReadable, () => judge!({ ...news, ...all }, owner), onError);
    const perhaps = [...(news.parts ?? [news.result]).keys()].filter(
      (index) => whole && isToldBy(whole, index),
    );
    return { ...verdict, doubtful: [...(verdict.doubtful ?? []), ...perhaps] };
  }

  /**
   * Whether they heard news on the calls of this conversation that no job of theirs brought there.
   * `isFound` if the call has found that they did. `knownAt` is for what came of something that they
   * approved: since when that was known. It is read for as long as `isStillNews`.
   */
  async heardSince(
    sessionId: string,
    at: string,
    news: Pick<Parameters<JobJudge>[0], "request" | "result">,
    {
      isFound = false,
      knownAt,
      isStillNews = () => true,
    }: { isFound?: boolean; knownAt?: number | undefined; isStillNews?: () => boolean } = {},
  ): Promise<Heard> {
    const cleared = readCleared(this.#database, sessionId);
    const owner = `${sessionId}:${at}`;
    const isReadable = () => readCleared(this.#database, sessionId).at < at && isStillNews();
    const { standings, asksThem } = await readHeard({
      count: 1,
      isFound: () => isFound,
      said: this.#saidSince(sessionId, at, "AssistantTurnFinal", cleared, { knownAt }),
      asked: this.#saidSince(sessionId, at, "UserTurnFinal", cleared, { knownAt }),
      read: (hers, theirs) =>
        hers.length
          ? this.#judgeTalk(
              {
                ...news,
                askedAt: this.options.localTime(at),
                callPlaced: false,
                ...(knownAt !== undefined && { isOutcome: true }),
              },
              this.#inOrder(sessionId, hers, theirs),
              { owner, isReadable },
            )
          : undefined,
      readLate: async () => lateOf(await this.#goodbyes(sessionId, at, owner)),
      isReadable,
      onError: this.options.onError,
    });
    return { standing: standings[0]!, asksThem };
  }

  /** What either of them said since then, oldest first, for a reader who was no part of it. */
  saidSince(sessionId: string, at: string) {
    const cleared = readCleared(this.#database, sessionId);
    const [hers, theirs] = (["AssistantTurnFinal", "UserTurnFinal"] as const).map((turn) =>
      this.#saidSince(sessionId, at, turn, cleared),
    );
    const turns = this.#inOrder(sessionId, hers!, theirs!);
    return {
      turns: turns.map(({ role, text }) => ({ role, text })),
      sources: eventSources(this.#database, sessionId, turns),
    };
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
    const codingJob = codingJobOf(dedupeKey);
    // They dropped what it was for, so it is only there to look up.
    if (codingJob && ledger.requests.isCalledOff({ kind: "coding", id: codingJob }))
      return settle("told");
    const isTold = () => this.options.isToldByWatch?.(dedupeKey) === true;
    // That told them only how it ended, so what came of it stays for them to read.
    if (isTold()) return settle("inbox");
    if (!tell || this.#isCleared(row)) return settle("alert");

    const { summary, title, openItems = [] } = item;
    const errandOf = ({ errandId }: PhoneInboxItem) =>
      errandId ? store.getErrand(errandId) : undefined;
    const errand = errandOf(item);
    const question = codingQuestion(this.#database, dedupeKey);
    const about = question?.task ?? errand?.goal ?? title;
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
      outcome: question?.content ?? outcome,
      ...(question && { codingQuestion: dedupeKey, alertsAnyway: () => true }),
      endedAt: item.updatedAt,
      // Nobody recorded what the goal of an errand was written from.
      forCall: question
        ? `Coding job ${question.jobId} asks about ${about}: ${question.content}`
        : errand
          ? outcome
          : `${title}: ${outcome}`,
      // The end of a call can correct its start.
      onlyWhole: errand !== undefined,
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
    const sequence = post && sequenceOf(post);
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
    const { session_id: sessionId, task_id: key } = row;
    const { ledger } = this.options;
    const dispatch = this.#dispatch(sessionId, key);
    const title =
      (dispatch && shownRequest(dispatch, cardLanguage(ledger, sessionId))) ||
      this.#texts(sessionId).request;
    return { sessionId, key, title };
  }

  #save(
    { sessionId, key, title }: { sessionId: string; key: string; title: string },
    status: NonNullable<PhoneInboxItem["job"]>["status"],
    text: string,
    {
      eventSequence,
      as,
      after,
      sources,
      happenedAt,
    }: {
      eventSequence?: number;
      /** A device alerts them without it or with a critical one. What is put aside is only to look up. */
      as?: "critical" | "normal" | Aside | undefined;
      after?: string | null;
      sources?: Sources | undefined;
      happenedAt?: string | undefined;
    } = {},
  ) {
    const part = eventSequence ?? (after ? `workers:${after}` : "workers");
    const isPutAside = as === "aside" || as === "off";
    const dedupeKey = `job:${key}:${part}${isPutAside ? `:${as}` : ""}`;
    const store = this.options.ledger.phoneErrands;
    const priority = isPutAside ? ("normal" as const) : as;
    // After an event her answer is a message to the owner, as one that she writes by herself is.
    const isMessage = status !== "failed" && this.options.ledger.commandOfEvent(key) !== undefined;
    const item = {
      sessionId,
      dedupeKey,
      title,
      text,
      status,
      happenedAt,
      ...(priority && { priority }),
    };
    this.#database.transaction(() => {
      // The conversation shows the rest of an answer that is too long for an item, and of nothing else.
      const items = eventSequence
        ? [
            saveJobItem(this.options.ledger, {
              ...item,
              eventSequence,
              ...(isMessage && {
                title: this.#messageTitle(sessionId),
                message: { sequence: eventSequence },
              }),
            }),
          ]
        : saveJobPages(this.options.ledger, item);
      for (const saved of items) {
        if (sources) recordSources(this.#database, sessionId, saved.dedupeKey, sources);
        if (isPutAside)
          store.upsertInboxItem({ ...saved, state: "read", reviewedAt: saved.updatedAt });
      }
    })();
    if (!priority || priority === "critical") this.options.onSaved?.(sessionId, dedupeKey);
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
    return this.#instruction(session_id, task_id) || this.#texts(session_id).request;
  }

  #dispatch(sessionId: string, taskId: string) {
    const { ledger } = this.options;
    const job =
      ledger.delegationForTask(sessionId, taskId) ?? ledger.taskOutcome(sessionId, taskId);
    return job && ledger.taskDispatchForCommand(job.commandId);
  }

  #instruction = (sessionId: string, taskId: string) =>
    this.#dispatch(sessionId, taskId)?.instruction.trim();

  /** What they wrote about it since, oldest first. */
  #messagesTo({ session_id: sessionId, task_id: key }: JobRow): Message[] {
    return this.options.ledger.requests.jobOf(sessionId, key).tasks.flatMap((task) => {
      const words = task !== key && this.#instruction(sessionId, task);
      if (!words) return [];
      const isHidden = isHiddenTask(this.#database, sessionId, task);
      return [{ task, words, told: isHidden ? "(words that are kept from you)" : words }];
    });
  }

  /** The same with these messages and the time when they asked, for a judge. */
  #requested(row: JobRow) {
    return {
      request: joined([this.#request(row), ...this.#messagesTo(row).map(afterwards)]),
      askedAt: this.options.localTime(row.created_at),
    };
  }

  /**
   * How they asked for it on a call, where she can answer from what she knows before the work begins.
   * Once something of it was told, only what came later is left to tell, and nothing from before the
   * work can tell that.
   */
  #spokenRequest(
    { session_id: sessionId, told_at }: JobRow,
    commandId: string,
  ): SpokenRequest | undefined {
    const { ledger } = this.options;
    if (told_at !== null) return;
    const turns = ledger.heardOnCall(commandId)?.turns;
    const sequence = ledger.findSessionEventById(`accepted:${commandId}`)?.sequence;
    // A request that names none of their turns has an empty one.
    if (!turns?.[0] || sequence === undefined) return;
    const { legs } = this.#callOf(sessionId, turns[0], sequence);
    return { turns, legs: [...legs].filter((leg) => leg !== undefined), sequence };
  }

  /**
   * What either of them said on calls of this conversation since then, for a judge to read. With
   * `knownAt`, only what began once that was known. With `from`, also what stands on record from
   * there on. With `spokenRequest`, also what was said between that and the start of
   * the work.
   */
  #saidSince(
    sessionId: string,
    at: string,
    turn: "AssistantTurnFinal" | "UserTurnFinal",
    cleared: Cleared,
    {
      knownAt,
      cameAt,
      from,
      spokenRequest,
    }: {
      knownAt?: number | undefined;
      cameAt?: number | undefined;
      from?: number;
      spokenRequest?: SpokenRequest | undefined;
    } = {},
  ): Turn[] {
    const times = this.#turnTimes.get(sessionId);
    return this.#database
      .query<
        Omit<Turn, "isTalkedOver"> & { isTalkedOver: 0 | 1 },
        [string, string, string, number | null, string]
      >(
        `SELECT event_id AS eventId, sequence, created_at AS createdAt,
           envelope_json->>'$.payload.text' AS text,
           envelope_json->>'$.payload.spokenOver' IS TRUE AS isTalkedOver
         FROM session_events
         WHERE session_id = ?1 AND event_type = ?2 AND (created_at >= ?3 OR sequence >= ?4
             OR EXISTS (SELECT 1 FROM json_each(?5) leg
               WHERE event_id > 'voice:' || leg.value || ':' AND event_id < 'voice:' || leg.value || ';'))
           AND envelope_json->>'$.source' = 'openai'
           AND envelope_json->>'$.ingestionPolicy' IS NOT 'exclude'
         ORDER BY sequence`,
      )
      .all(sessionId, turn, at, from ?? null, JSON.stringify(spokenRequest?.legs ?? []))
      .flatMap((said) => {
        const isBefore = said.sequence < (spokenRequest?.sequence ?? 0);
        const isSince = said.createdAt >= at || said.sequence >= (from ?? Infinity);
        const isAfterAsking =
          spokenRequest !== undefined && isSaidAfter(said.eventId, spokenRequest);
        if ((isBefore || !isSince) && !isAfterAsking) return [];
        if (cleared.hides(said)) return [];
        const { beganAt = -Infinity, heardFrom = -Infinity } = times?.get(said.eventId) ?? {};
        if (knownAt !== undefined && heardFrom < knownAt) return [];
        if (cameAt !== undefined && beganAt < cameAt) return [];
        const isHidden = isHiddenReply(this.#database, sessionId, said.eventId);
        return {
          eventId: said.eventId,
          sequence: said.sequence,
          createdAt: said.createdAt,
          text: isHidden ? REPLY_NOT_SHOWN : said.text,
          isTalkedOver: said.isTalkedOver === 1,
          isBefore,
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

  /**
   * Whether the owner had this event in front of them. An open app gets a moment to say so, unless
   * `isOver` says that it no longer matters.
   */
  async #wasSeen(
    { task_id, session_id }: JobRow,
    sequence: number,
    isOver = () => false,
  ): Promise<boolean> {
    const seen = () =>
      this.#seenThrough(task_id) >= sequence || this.#isSentElsewhere(session_id, sequence);
    const deadline = Date.now() + (this.options.seenWaitMs ?? SEEN_WAIT_MS);
    while (!seen() && !this.#closed && !isOver()) {
      const until = this.options.mayBeSeen(session_id)
        ? deadline
        : Math.min(deadline, this.#leftAt + (this.options.reconnectWaitMs ?? RECONNECT_WAIT_MS));
      const left = until - Date.now();
      if (left <= 0) break;
      await this.#pause(left);
    }
    return seen();
  }

  /** Ends early when the owner sees something, an app is closed, more came of a job or this closes. */
  async #pause(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, ms);
    this.#seenWaiters.add(resolve);
    await promise;
    clearTimeout(timer);
    this.#seenWaiters.delete(resolve);
  }
}
