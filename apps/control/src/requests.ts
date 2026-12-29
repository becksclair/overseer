/**
 * The one list of what the owner asked for (ADR 0007). Each request has one entry, with the turn that
 * started it and pointers to what does it. The work keeps its own records, and how an entry stands is
 * read from those each time. Nothing here is a copy that could fall behind them.
 */
import type { Database } from "bun:sqlite";
import type { OutgoingMessage } from "@overseer/protocol";
import { inOneTransaction } from "./leg-reads.ts";
import { ASKED_BY_CALLER, tableExists } from "./main-conversation.ts";
import {
  allWork,
  comesFrom,
  GOING_ON,
  isListed,
  isOpenRequest,
  keyOf,
  type RequestState,
  readSetReminder,
  readWork,
  sessionOf,
  startedFrom,
  taskRow,
  WATCH_ID,
  type WatchKind,
  type Work,
  type WorkEnd,
  type WorkRecord,
} from "./request-work.ts";
import { readResults, type RequestResult } from "./request-results.ts";
import type { DraftWithdrawal } from "./portable-mcp-pool.ts";
import type { Standing } from "./heard-on-call.ts";
import { parseUses, type WorkerPlace } from "./worker-uses.ts";

/** Where they said it: typed in the chat, or on a call. "app": set there, outside the conversation. */
export type RequestLine = "chat" | "call" | "phone" | "app";

export type RequestEntry = {
  id: string;
  /** Undefined for what was set outside a conversation, as a reminder in the app can be. */
  sessionId?: string;
  /** The events of the owner's turns that started it, as far as they are known. */
  turns: string[];
  line: RequestLine;
  /** Whether it is the owner's. What another caller asked for is on record too. */
  isVerified: boolean;
  createdAt: string;
  state: RequestState;
  /** What was started for it, oldest first. */
  work: Work[];
  /** Of that, what is not over. */
  goingOn: Work[];
  /** What that has left somewhere, oldest first, as it is now. */
  made: MadeNow[];
  /**
   * When Kate read, in what the two have said since, that the owner has the answer. It is her
   * reading and no fact, and holds only for the answers from before it.
   */
  gotIt?: { reading: string; turn: string; at: string };
};

/** Something that outlives the work that made it. */
export type Made =
  /**
   * The app that has it keeps no record here, so its words are noted each time it is saved, and the
   * call that takes it back.
   */
  | {
      kind: "draft";
      plugin: string;
      id: string;
      message?: OutgoingMessage;
      withdrawal?: DraftWithdrawal;
    }
  /** A reminder, or a wish of the owner's that is kept as a rule. */
  | { kind: "reminder" | "rule"; id: string };

/**
 * `stands`: it is still there, as far as the records here say. A draft has no `message` if it could
 * not be read when it was last saved. A reminder that no longer stands was called off, unless it
 * went off.
 */
export type MadeNow = { id: string; stands: boolean } & (
  | { kind: "draft"; plugin: string; message?: OutgoingMessage }
  | { kind: "reminder"; title?: string; dueAt?: string; wentOffAt?: string }
  | { kind: "rule"; text?: string }
);

/** Whether a place that was searched was read. An answer such as "that is all" depends on it. */
export type LookedAt = { place: WorkerPlace; state: "reading" | "read" | "unread" };

/** What the records do not know, as only the running daemon does. */
type Live = {
  /** Whether a card of this task is up. None outlives the daemon that shows it. */
  isWaiting?: (sessionId: string, taskId: string) => boolean;
};

export function migrateRequests(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS requests (
      request_id TEXT PRIMARY KEY,
      session_id TEXT REFERENCES sessions(session_id) ON DELETE CASCADE,
      line TEXT NOT NULL CHECK (line IN ('chat', 'call', 'phone', 'app')),
      is_verified INTEGER NOT NULL CHECK (is_verified IN (0, 1)),
      -- Only whoever reads the owner's turn can tell: the request in one sentence that stands alone,
      -- what kind it is, and the entries that have to finish first.
      request TEXT,
      kind TEXT CHECK (kind IN ('errand', 'question', 'preference')),
      after TEXT CHECK (json_valid(after)),
      -- What has to stand somewhere before it is done. An answer with the words of it is not enough.
      to_make TEXT CHECK (to_make IN ('draft', 'reminder', 'rule')),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS requests_session ON requests (session_id);

    -- Only ever added to: "asked", a turn that asked for it; "work" that began, and the "end" of work
    -- whose own record does not keep it; "made" and "gone", what that left somewhere; "change", "stop"
    -- and "told", their receipts; "news" of what is watched, and what was "heard" of it on a call.
    -- No CHECK names them, as SQLite cannot change one.
    CREATE TABLE IF NOT EXISTS request_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id TEXT NOT NULL REFERENCES requests(request_id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      ref_kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      ref_session TEXT,
      -- The plugin that has a draft, or the watch that news is from.
      place TEXT,
      -- The owner's turn that asked for a change or a stop, or that a reading rests on.
      turn TEXT,
      -- The words of a draft as it was saved, or how work ended and what it said then.
      content TEXT CHECK (json_valid(content)),
      -- The call that takes a draft back, while it stands. It holds a key to that draft, so it never
      -- leaves this ledger: no entry has it, and neither a model, an app nor a log gets to see it.
      withdrawal TEXT CHECK (json_valid(withdrawal)),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS request_events_request ON request_events (request_id, seq);
    CREATE INDEX IF NOT EXISTS request_events_ref ON request_events (ref_kind, ref_id);
    -- Work names the task that it is for.
    CREATE INDEX IF NOT EXISTS task_dispatches_task ON task_dispatches (task_id, session_id);
  `);
  // `WorkerResultStore` creates this one on first use, and the list reads it from now on.
  if (tableExists(database, "brain_worker_runs")) {
    const has = database.query(
      "SELECT 1 FROM pragma_table_info('brain_worker_runs') WHERE name = ?",
    );
    for (const column of ["task_id", "used", "earlier"])
      if (!has.get(column))
        database.exec(`ALTER TABLE brain_worker_runs ADD COLUMN ${column} TEXT`);
  }
  if (tableExists(database, "reminder_request_tombstones"))
    database.exec(`
      CREATE INDEX IF NOT EXISTS reminder_request_tombstones_routine
        ON reminder_request_tombstones (routine_id);
    `);
  listMissing(database);
  listCodingEnds(database);
}

/** A ledger whose move to the main conversation failed works on without the list, until one succeeds. */
const hasList = (database: Database) => tableExists(database, "requests");

/**
 * Writes a note on the list, in the transaction of what it is about if there is one. That happened
 * whether or not the list knows of it, so a failure here must not undo it, and only costs the note.
 */
function add(database: Database, about: string, write: () => void): void {
  const wasInside = database.inTransaction;
  try {
    if (hasList(database)) inOneTransaction(database, write);
  } catch (error) {
    // Some errors end the whole transaction. Whatever goes on after that would be saved in pieces.
    if (wasInside && !database.inTransaction) throw error;
    console.error(`The list of requests could not note ${about}`, error);
  }
}

/**
 * Puts work on the list that should be there and is not. A note can fail, and the daemon can stop
 * before one, so each start does this. Deleting a session takes the requests made in it, and an
 * objective or a reminder goes on without the words that it came from.
 */
export function listMissing(database: Database): void {
  add(database, "the work that is missing", () => {
    const listed = new Set(
      database
        .query<{ key: string }, []>(`
          SELECT json_array(ref_kind, ref_id, ref_session) AS key FROM request_events
          WHERE type = 'work'
        `)
        .all()
        .map(({ key }) => key),
    );
    for (const work of allWork(database)) if (!listed.has(keyOf(work))) noteWork(database, work);
    if (!tableExists(database, "work_sources")) return;
    // It is on the entry of one request, and another one instructed it too.
    const unjoined = database
      .query<Work, []>(`
        SELECT DISTINCT work.kind, work.id FROM work_sources link
        JOIN (
          SELECT 'helper' AS kind, agent_id AS id, voice_session_id AS session, 'subagent' AS link,
            agent_id AS ref FROM brain_subagents
          UNION ALL SELECT 'coding', job_id, session_id, 't3_thread', thread_id FROM coding_worker_jobs
        ) work ON link.session_id = work.session AND link.kind = work.link AND link.ref_id = work.ref
        JOIN request_events task ON task.ref_kind = 'task' AND task.ref_id = link.source
          AND task.ref_session = link.session_id AND task.type = 'work'
        WHERE NOT EXISTS (SELECT 1 FROM request_events own
          WHERE own.request_id = task.request_id AND own.type = 'work'
            AND own.ref_kind = work.kind AND own.ref_id = work.id)
      `)
      .all();
    for (const work of unjoined) noteWork(database, work);
  });
}

/** The ends of coding jobs from before the list, as far as the inbox still has them. */
function listCodingEnds(database: Database): void {
  const questions = tableExists(database, "coding_questions")
    ? "AND dedupe_key NOT IN (SELECT dedupe_key FROM coding_questions)"
    : "";
  const ends = database
    .query<{ job: string; text: string; status: string | null; at: string }, []>(`
      SELECT substr(dedupe_key, 8, instr(substr(dedupe_key, 8), ':') - 1) AS job,
        payload_json ->> '$.summary' AS text, payload_json ->> '$.job.status' AS status,
        created_at AS at
      FROM phone_inbox_items item WHERE dedupe_key GLOB 'coding:*:*' ${questions}
      ORDER BY created_at
    `)
    .all();
  for (const { job: id, text, status, at } of ends) {
    // One that they had stopped has no status, and one that can no longer be followed needs them.
    const state = status === null ? "stopped" : status === "finished" ? "done" : "failed";
    add(database, `the end of coding ${id}`, () =>
      saveEnd(database, id, { state, text }, "past work", at),
    );
  }
}

/**
 * Puts work on the list, once its own record is written. It joins the request that it was started
 * for, and only work that nothing else was started for makes an entry. Belongs in the transaction
 * that starts the work. `startedBy`: what started it, if its own record does not say so.
 */
export function noteWork(database: Database, work: Work, startedBy?: Work): void {
  add(database, nameOf(work), () => {
    const known = entriesOf(database, work);
    const origins = [...startedFrom(database, work), ...(startedBy ? [startedBy] : [])];
    const from = origins.flatMap((one) => {
      const entries = entriesOf(database, one);
      // Its own note is missing. This one must not make another entry of the same request.
      if (entries.length > 0 || keyOf(one) === keyOf(work) || !isListed(database, one))
        return entries;
      noteWork(database, one);
      return entriesOf(database, one);
    });
    if (from.length === 0 && known.length > 0) return;
    // What goes on for another request is no longer for one that they called off.
    const wanted = from.filter((id) => !isCalledOff(database, id));
    const askedFor = wanted.length > 0 ? wanted : from;
    const record = readWork(database, work);
    if (!record) return;

    const entries = askedFor.length > 0 ? new Set(askedFor) : [entryFor(database, work, record)];
    const join = database.query(`
      INSERT INTO request_events (request_id, type, ref_kind, ref_id, ref_session, created_at)
      SELECT request_id, 'work', ?2, ?3, ?4, max(created_at, ?5) FROM requests WHERE request_id = ?1
    `);
    for (const id of entries)
      if (!known.includes(id)) join.run(id, work.kind, work.id, sessionOf(work), record.at);
  });
}

/**
 * Notes how a coding job ended, for the requests that this is the end of. Its row does not say how,
 * and the inbox forgets it. `after`: what the job was at until then.
 */
export function noteEnd(
  database: Database,
  job: { kind: "coding"; id: string },
  end: WorkEnd,
  after: Exclude<keyof typeof ENDS_FOR, "past work"> = "work",
): void {
  add(database, `the end of ${nameOf(job)}`, () => saveEnd(database, job.id, end, after));
}

/** Of the requests that had a job `begun`, those that it ends for. It also does for each without an end. */
const ENDS_FOR = {
  /** The one that wrote to it last, and all of them if nobody knows which that is. */
  work: "id IN sender OR NOT EXISTS (SELECT 1 FROM sender)",
  /** The one that was told that it is stopped, which can turn out otherwise. */
  "a stop": `id IN sender AND 'stopped' = (SELECT content ->> '$.state' FROM request_events told
    WHERE told.request_id = begun.id AND told.type = 'end' AND told.ref_kind = 'coding'
      AND told.ref_id = ?1 ORDER BY seq DESC LIMIT 1)`,
  /** Its work was over, and what becomes of the job then changes nothing of that. */
  nothing: "FALSE",
  /** Only the last message of all is on record. Before that, it was the last request that joined. */
  "past work": "since = (SELECT max(since) FROM begun)",
};
/** `at`: when that was, if it is long over. What began later did not end with it. */
function saveEnd(
  database: Database,
  jobId: string,
  end: WorkEnd,
  after: keyof typeof ENDS_FOR,
  at?: string,
): void {
  database
    .query(`
      WITH begun AS (
        SELECT request_id AS id, created_at AS since FROM request_events
        WHERE type = 'work' AND ref_kind = 'coding' AND ref_id = ?1
          AND (?4 IS NULL OR created_at <= ?4)
      ), sender AS (
        SELECT begun.id FROM coding_worker_jobs job
        JOIN task_dispatches sent ON sent.command_id = job.send_task
        JOIN begun ON sent.task_id IN (${TASKS_OF("begun.id")})
        WHERE job.job_id = ?1
      )
      INSERT INTO request_events (request_id, type, ref_kind, ref_id, content, created_at)
      SELECT DISTINCT id, 'end', 'coding', ?1, ?2, ?3 FROM begun
      WHERE (${ENDS_FOR[after]})
type Watch = { kind: WatchKind; id: string };
/** Notes that a watch is over. Belongs in the transaction that deletes its own record. */
export function noteWatchEnd(database: Database, watch: Watch, state: WorkEnd["state"]): void {
  add(database, `the end of ${nameOf(watch)}`, () => {
    database
      .query(`
        INSERT INTO request_events (request_id, type, ref_kind, ref_id, content, created_at)
        SELECT request_id, 'end', ref_kind, ref_id, ?3, ?4 FROM request_events
        WHERE type = 'work' AND ref_kind = ?1 AND ref_id = ?2
      `)
      .run(watch.kind, watch.id, JSON.stringify({ state }), new Date().toISOString());
  });
}

/** Something that happened where the owner has something watched, by the ID of that event. */
export type News = { id: string; kind: string; at: string; text: string };
/** Notes it for the request that the watch is for. The log of these events only keeps the newest. */
export function noteNews(database: Database, watch: Watch, { id, ...news }: News): void {
  add(database, `news of ${nameOf(watch)}`, () => {
    database
      .query(`
        INSERT INTO request_events
          (request_id, type, ref_kind, ref_id, place, content, created_at)
        SELECT request_id, 'news', 'news', ?1, ref_id, ?2, ?3 FROM request_events
        WHERE type = 'work' AND ref_kind = ?4 AND ref_id = ?5
      `)
      .run(id, JSON.stringify(news), new Date().toISOString(), watch.kind, watch.id);
  });
}

/** Notes what was read of whether the owner heard news on a call that was given it. */
export function noteHeard(database: Database, newsId: string, standing: Standing): void {
  add(database, `how news ${newsId} was heard`, () => {
    database
      .query(`
        INSERT INTO request_events
          (request_id, type, ref_kind, ref_id, place, content, created_at)
        SELECT request_id, 'heard', ref_kind, ref_id, place, ?2, ?3 FROM request_events
        WHERE type = 'news' AND ref_kind = 'news' AND ref_id = ?1
      `)
      .run(newsId, JSON.stringify({ standing }), new Date().toISOString());
  });
}

        OR NOT EXISTS (SELECT 1 FROM request_events before
          WHERE before.request_id = begun.id AND before.type = 'end'
            AND before.ref_kind = 'coding' AND before.ref_id = ?1)
    `)
    .run(jobId, JSON.stringify(end), at ?? new Date().toISOString(), at ?? null);
}

/** Notes what some work has left somewhere, for the requests that it is for. */
export function noteMade(database: Database, by: Work, made: Made): void {
  add(database, nameOf(made), () => {
    const save = database.query(`
      INSERT INTO request_events
        (request_id, type, ref_kind, ref_id, place, content, withdrawal, created_at)
      VALUES (?, 'made', ?, ?, ?, ?, ?, ?)
    `);
    const { message, withdrawal } = made.kind === "draft" ? made : {};
    const words = message ? JSON.stringify(message) : null;
    const back = withdrawal ? JSON.stringify(withdrawal) : null;
    const now = new Date().toISOString();
    for (const id of entriesOf(database, by))
      save.run(id, made.kind, made.id, placeOf(made), words, back, now);
  });
}

/** Notes that something is no longer there, whichever request saw to that: a draft that was sent. */
export function noteGone(database: Database, made: Made): void {
  add(database, nameOf(made), () => {
    database
      .query(`
        INSERT INTO request_events (request_id, type, ref_kind, ref_id, place, created_at)
        SELECT request_id, 'gone', ref_kind, ref_id, place, ?4 FROM request_events
        WHERE type = 'made' AND ref_kind = ?1 AND ref_id = ?2 AND place IS ?3 GROUP BY request_id
      `)
      .run(made.kind, made.id, placeOf(made), new Date().toISOString());
    database
      .query(`
        UPDATE request_events SET withdrawal = NULL
        WHERE type = 'made' AND ref_kind = ? AND ref_id = ? AND place IS ?
      `)
      .run(made.kind, made.id, placeOf(made));
  });
}

/**
 * The receipt of a change to a request, or of its end, that the owner asked for in a turn. "told":
 * the words were for another request, which the same worker is at.
 */
export type RequestReceipt = {
  type: "change" | "stop" | "told";
  /** What was told or ended. Words that were passed on to a task have a delivery record to go by. */
  to: Work | { kind: "steer"; id: string };
  turn: string;
};
export function noteReceipt(
  database: Database,
  id: string,
  { type, to, turn }: RequestReceipt,
): void {
  add(database, `the ${type} of a request`, () => {
    database
      .query(`
        INSERT INTO request_events (request_id, type, ref_kind, ref_id, ref_session, turn, created_at)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE NOT EXISTS (
          SELECT 1 FROM request_events WHERE request_id = ?1 AND type = ?2 AND ref_kind = ?3
            AND ref_id = ?4 AND ref_session IS ?5 AND turn = ?6)
      `)
      .run(
        id,
        type,
        to.kind,
        to.id,
        "sessionId" in to ? to.sessionId : null,
        turn,
        new Date().toISOString(),
      );
  });
}

/** For a log. What identifies a draft can be taken from it, so of that only its app is named. */
const nameOf = (about: Work | Made) =>
  about.kind === "draft" ? `a draft in ${about.plugin}` : `${about.kind} ${about.id}`;

const placeOf = (made: Made) => ("plugin" in made ? made.plugin : null);

/**
 * Of the `event` that some work began: a message of the owner's only passed this on, as a change to
 * another request, which the work is for.
 */
const IS_ANOTHERS = `EXISTS (
  SELECT 1 FROM request_events receipt
  CROSS JOIN task_dispatches message ON message.command_id = substr(receipt.turn, 10)
  CROSS JOIN request_events own ON own.ref_kind = 'task' AND own.ref_id = message.task_id
    AND own.ref_session = message.session_id AND own.type = 'work'
  WHERE receipt.ref_kind = event.ref_kind AND receipt.ref_id = event.ref_id
    AND receipt.type IN ('change', 'stop') AND receipt.turn GLOB 'accepted:*'
    AND receipt.request_id <> event.request_id
    AND own.request_id = event.request_id)`;

/** Selects the tasks of a request, and those of the messages that a worker of its was given since. */
const TASKS_OF = (request: string) => `
  SELECT ref_id AS id FROM request_events
    WHERE request_id = ${request} AND type = 'work' AND ref_kind = 'task'
  UNION SELECT task_id FROM request_events CROSS JOIN task_dispatches ON command_id = substr(turn, 10)
    WHERE request_id = ${request} AND type IN ('change', 'told') AND turn GLOB 'accepted:*'`;

/** The entries that some work is for. A helper can have several requests one after the other. */
function entriesOf(database: Database, work: Work): string[] {
  return database
    .query<{ id: string }, [string, string, string | null]>(`
      SELECT DISTINCT request_id AS id FROM request_events event
      WHERE type = 'work' AND ref_kind = ? AND ref_id = ? AND ref_session IS ? AND NOT ${IS_ANOTHERS}
    `)
    .all(work.kind, work.id, sessionOf(work))
    .map(({ id }) => id);
}

/** The entry of the words that this work comes from, or else a new one. */
function entryFor(database: Database, work: Work, { at, sessionId }: WorkRecord): string {
  const { turns, line, isVerified } = askedWith(database, work);
  // A call can hand over the same words twice. Words that are new in it make it another request.
  const same =
    sessionId !== undefined &&
    turns.length > 0 &&
    database
      .query<{ id: string }, [string, string, number]>(`
        SELECT request_id AS id FROM request_events
        WHERE type = 'asked' AND ref_kind = 'turn' AND ref_session = ?
          AND ref_id IN (SELECT value FROM json_each(?))
        GROUP BY request_id HAVING count(DISTINCT ref_id) = ? ORDER BY min(seq) LIMIT 1
      `)
      .get(sessionId, JSON.stringify(turns), turns.length);
  if (same) return same.id;

  const id = crypto.randomUUID();
  // A phone errand can outlive the session it was asked for in.
  database
    .query(`
      INSERT INTO requests (request_id, session_id, line, is_verified, created_at)
      VALUES (?, (SELECT session_id FROM sessions WHERE session_id = ?), ?, ?, ?)
    `)
    .run(id, sessionId ?? null, line, Number(isVerified), at);
  const ask = database.query(`
    INSERT INTO request_events (request_id, type, ref_kind, ref_id, ref_session, created_at)
    VALUES (?, 'asked', 'turn', ?, ?, ?)
  `);
  for (const turn of turns) ask.run(id, turn, sessionId ?? null, at);
  return id;
}

/** The phone line takes no part in the conversation of the owner's devices. */
const IS_LEG = (session: string) =>
  `EXISTS (SELECT 1 FROM conversation_legs leg WHERE leg.session_id = ${session})`;
const lineOf = (isLeg: number): RequestLine => (isLeg ? "call" : "phone");

/** The owner's words that some work comes from, and the line on which they said them. */
function askedWith(
  database: Database,
  work: Work,
): { turns: string[]; line: RequestLine; isVerified: boolean } {
  if (work.kind === "objective") {
    const origin = database
      .query<{ turn: string; isLeg: number }, [string]>(`
        SELECT body ->> '$.origin.id' AS turn, ${IS_LEG("body ->> '$.origin.sessionId'")} AS isLeg
        FROM objectives WHERE objective_id = ? AND body ->> '$.origin.id' IS NOT NULL
      `)
      .get(work.id);
    if (origin) return { turns: [origin.turn], line: lineOf(origin.isLeg), isVerified: true };
  }
  const task = work.kind === "task" && taskRow(database, work);
  if (!task) return { turns: [], line: "app", isVerified: true };

  const accepted = `accepted:${task.commandId}`;
  const asked = database
    .query<
      { heard: string | null; isTyped: number; isCallers: number | null; isLeg: number },
      [string, string]
    >(`
      SELECT accepted.envelope_json ->> '$.payload.heard.turns' AS heard,
        accepted.envelope_json ->> '$.payload.submission' IS NOT NULL AS isTyped,
        ${ASKED_BY_CALLER("receipt")} AS isCallers, ${IS_LEG("receipt.session_id")} AS isLeg
      FROM command_receipts receipt LEFT JOIN session_events accepted ON accepted.event_id = ?
      WHERE receipt.command_id = ?
    `)
    .get(accepted, task.commandId);
  // An empty one stands for a turn that is not known.
  const heard = (JSON.parse(asked?.heard ?? "[]") as string[]).filter(Boolean);
  return {
    turns: heard.length > 0 ? heard : [accepted],
    line: asked?.isTyped ? "chat" : lineOf(asked?.isLeg ?? 1),
    isVerified: asked?.isCallers !== 1,
  };
}

/**
 * Whether the owner called a request off. Work can still begin for it after that, by whoever had not
 * heard of the stop, and does not bring it back. Only a change of theirs does. Words that did not
 * reach the work changed and stopped nothing.
 */
const isCalledOff = (database: Database, id: string): boolean =>
  database
    .query<{ type: "stop" | "change" }, [string]>(`
      SELECT type FROM request_events WHERE request_id = ? AND type IN ('stop', 'change')
        AND NOT (ref_kind = 'steer' AND EXISTS (SELECT 1 FROM delegation_steers
          WHERE steer_id = ref_id AND state IN ('failed', 'indeterminate')))
      ORDER BY seq DESC LIMIT 1
    `)
    .get(id)?.type === "stop";

function workOf(database: Database, id: string): Work[] {
  return database
    .query<{ kind: Work["kind"]; id: string; sessionId: string | null }, [string]>(`
      SELECT ref_kind AS kind, ref_id AS id, ref_session AS sessionId FROM request_events event
      WHERE request_id = ? AND type = 'work' AND NOT ${IS_ANOTHERS} ORDER BY seq
    `)
    .all(id)
    .map(({ kind, id: ref, sessionId }) =>
      kind === "task" ? { kind, id: ref, sessionId: sessionId! } : { kind, id: ref },
    );
}
const tasksOf = (database: Database, id: string): string[] =>
  database
    .query<{ id: string }, [string]>(TASKS_OF("?1"))
    .all(id)
    .map((task) => task.id);

type Piece = WorkRecord & { work: Work };

/**
 * Whether the request went on after this piece of its work had failed or was stopped, so that it does
 * not say how the request ended. That is known in two ways. Other work began for the request after
 * the piece was over. Or the task or the goal that had started the piece ended after it, and so knew
 * of it. If nobody wrote down when the piece was over, nothing is known to have come after it.
 */
function wasReplaced(database: Database, piece: Piece, pieces: readonly Piece[]): boolean {
  const { work, endedAt } = piece;
  if (!endedAt) return false;
  return pieces.some(
    (other) =>
      other !== piece &&
      (other.at >= endedAt ||
        ((other.endedAt ?? "") >= endedAt && comesFrom(database, work, other.work))),
  );
}

/** Whether something of this kind was left somewhere for a request, also if it is gone by now. */
const HAS_MADE = (id: string, kind: string) => `EXISTS (
  SELECT 1 FROM request_events made WHERE made.request_id = ${id} AND made.ref_kind = ${kind}
    AND (made.type = 'made' OR (made.type = 'work' AND made.ref_kind = 'reminder')))`;

/** Whether a request is for something that has to stand somewhere, and does not. */
const lacksWhatItIsFor = (database: Database, id: string): boolean =>
  database
    .query(`
      SELECT 1 FROM requests WHERE request_id = ? AND to_make IS NOT NULL
        AND NOT ${HAS_MADE("request_id", "to_make")}
    `)
    .get(id) !== null;

/** How a request stands now, by all that was started for it. */
function standingOf(
  database: Database,
  id: string,
  { isWaiting }: Live = {},
): Pick<RequestEntry, "state" | "work" | "goingOn"> {
  const work = workOf(database, id);
  const tasks = tasksOf(database, id);
  const pieces = work.flatMap((one): Piece | [] => {
    const record = readWork(database, one, { tasks, entry: id });
    if (!record) return [];
    const isAsking =
      record.state === "working" && one.kind === "task" && isWaiting?.(one.sessionId, one.id);
    return { work: one, ...record, ...(isAsking && { state: "waiting" }) };
  });

  const goingOn = pieces.filter((piece) => piece.state && isOpenRequest(piece.state));
  const state = (): RequestState => {
    // What does it can go on for another request. Nothing that stops the rest ends a goal or a phone
    // call.
    const isAlone = goingOn.some(({ work: { kind } }) => kind === "objective" || kind === "errand");
    if (!isAlone && isCalledOff(database, id)) return "stopped";
    if (work.length === 0) return "asked";
    const states = new Set(pieces.map((piece) => piece.state));
    const open = (["waiting", "working", "asked"] as const).find((one) => states.has(one));
    if (open) return open;
    // What was saved on the way says how the request ended only if there was nothing else to it.
    const ended = pieces.filter((piece) => piece.state !== undefined);
    const others = ended.filter((piece) => piece.work.kind !== "reminder");
    const said = others.length > 0 ? others : ended;
    // It is done only if nothing that was tried for it ended otherwise and was left at that.
    // What ended in the same instant can replace each other, and none of that makes it done.
    const undone = said.filter((piece) => piece.state !== "done");
    const left = undone.filter((piece) => !wasReplaced(database, piece, said));
    const ends = left.length > 0 || undone.length < said.length ? left : undone;
    if (ends.length > 0)
      return ends.some((piece) => piece.state === "failed") ? "failed" : "stopped";
    return lacksWhatItIsFor(database, id) ? "asked" : "done";
  };
  return { state: state(), work, goingOn: goingOn.map((piece) => piece.work) };
}

type RequestRow = {
  id: string;
  sessionId: string | null;
  line: RequestLine;
  isVerified: number;
  createdAt: string;
};
const ROW =
  "request_id AS id, session_id AS sessionId, line, is_verified AS isVerified, created_at AS createdAt";

export class RequestStore {
  constructor(private readonly database: Database) {}

  get(id: string, live?: Live): RequestEntry | undefined {
    if (!hasList(this.database)) return;
    const row = this.database
      .query<RequestRow, [string]>(`SELECT ${ROW} FROM requests WHERE request_id = ?`)
      .get(id);
    return row ? this.#entry(row, live) : undefined;
  }

  /** The requests that this work is for. */
  of(work: Work, live?: Live): RequestEntry[] {
    if (!hasList(this.database)) return [];
    return entriesOf(this.database, work).map((id) => this.get(id, live)!);
  }

  /** What the owner asked for and that is not over, oldest first. */
  open(live?: Live): RequestEntry[] {
    if (!hasList(this.database)) return [];
    return this.database
      .query<RequestRow, []>(`
        SELECT ${ROW} FROM requests WHERE is_verified = 1 AND (request_id IN (
          SELECT event.request_id FROM (${GOING_ON}) work CROSS JOIN request_events event
            ON event.ref_kind = work.kind AND event.ref_id = work.id AND event.type = 'work'
        ) OR NOT EXISTS (
          -- Nothing has begun for it yet.
          SELECT 1 FROM request_events event
          WHERE event.request_id = requests.request_id AND event.type = 'work'
        ) OR (to_make IS NOT NULL AND NOT ${HAS_MADE("requests.request_id", "to_make")})) ORDER BY created_at, rowid
      `)
      .all()
      .map((row) => this.#entry(row, live))
      .filter(({ state }) => isOpenRequest(state));
  }

  /**
   * The call that takes a draft back, while it stands. Only for the code that makes that call: what is
   * in it is a key.
   */
  withdrawalOf({ plugin, id }: { plugin: string; id: string }): DraftWithdrawal | undefined {
    if (!hasList(this.database)) return;
    const last = this.database
      .query<{ withdrawal: string | null }, [string, string]>(`
        SELECT withdrawal FROM request_events
        WHERE ref_kind = 'draft' AND ref_id = ? AND place = ? ORDER BY seq DESC LIMIT 1
      `)
      .get(id, plugin);
    return last?.withdrawal ? (JSON.parse(last.withdrawal) as DraftWithdrawal) : undefined;
  }

  /** What came of it, oldest first. A later answer replaces none. */
  results(id: string): RequestResult[] {
    if (!hasList(this.database)) return [];
    const work = workOf(this.database, id);
    return readResults(this.database, { entry: id, work, tasks: tasksOf(this.database, id) });
  }

  /** The requests that the owner changed or called off with words that were passed on to a task. */
  passedOnFor(steerId: string): { type: RequestReceipt["type"]; entry: RequestEntry }[] {
    if (!hasList(this.database)) return [];
    return this.database
      .query<{ type: RequestReceipt["type"]; id: string }, [string]>(`
        SELECT type, request_id AS id FROM request_events
        WHERE ref_kind = 'steer' AND ref_id = ? ORDER BY seq
      `)
      .all(steerId)
      .map(({ type, id }) => ({ type, entry: this.get(id)! }));
  }

  /** Whether a worker or a question of this request has the words of this turn. */
  hasReceipt(id: string, turn: string): boolean {
    return (
      this.database
        .query(`
          SELECT 1 FROM request_events
          WHERE request_id = ? AND type = 'change' AND turn = ? AND ref_kind <> 'steer'
        `)
        .get(id, turn) !== null
    );
  }

  /** The words of the task that began for a request, or else the name of what is watched for it. */
  wordsOf({ id }: Pick<RequestEntry, "id">): string | undefined {
    const row = this.database
      .query<{ words: string | null }, [string]>(`
        SELECT coalesce(request, (
          SELECT task.instruction FROM request_events work JOIN task_dispatches task
            ON task.task_id = work.ref_id AND task.session_id = work.ref_session
          WHERE work.request_id = requests.request_id AND work.type = 'work'
          ORDER BY work.seq, task.rowid DESC LIMIT 1), (
          SELECT coalesce(label, state_json ->> '$.title') FROM request_events work
          JOIN t3_watches ON work.ref_kind = 'watch' AND work.ref_id = ${WATCH_ID}
          WHERE work.request_id = requests.request_id AND work.type = 'work'
          UNION ALL SELECT rule_json ->> '$.name' FROM request_events work
          JOIN watch_rules ON work.ref_kind = 'watch_rule' AND work.ref_id = watch_rules.id
          WHERE work.request_id = requests.request_id AND work.type = 'work')) AS words
        FROM requests WHERE request_id = ?
      `)
      .get(id);
    return row?.words ?? undefined;
  }

  /** Where its helpers looked for it, in the order in which they first went there. */
  lookedAt(id: string): LookedAt[] {
    if (!tableExists(this.database, "brain_worker_runs")) return [];
    const runs = this.database
      .query<{ state: string; used: string | null }, [string]>(`
        SELECT run.state, run.used FROM request_events helper
        JOIN brain_worker_runs run ON run.agent_id = helper.ref_id
        WHERE helper.request_id = ?1 AND helper.type = 'work' AND helper.ref_kind = 'helper'
          AND run.task_id IN (${TASKS_OF("?1")})
        ORDER BY run.seq
      `)
      .all(id);
    const looked = new Map<string, LookedAt>();
    for (const { state, used } of runs)
      for (const { place, worked } of parseUses(used) ?? []) {
        const key = JSON.stringify(place);
        const before = looked.get(key)?.state;
        const now = state === "running" ? "reading" : worked ? "read" : "unread";
        // A place that one of them read is read, whatever another one was refused there.
        const isKnown = before === "reading" || (before === "read" && now === "unread");
        if (!isKnown) looked.set(key, { place, state: now });
      }
    return [...looked.values()];
  }

  #entry({ sessionId, isVerified, ...row }: RequestRow, live?: Live): RequestEntry {
    const standing = standingOf(this.database, row.id, live);
    const made = this.database
      .query<{ kind: Made["kind"]; id: string; plugin: string | null }, [string]>(`
        SELECT ref_kind AS kind, ref_id AS id, place AS plugin FROM request_events
        WHERE request_id = ? AND (type = 'made' OR (type = 'work' AND ref_kind = 'reminder'))
        GROUP BY ref_kind, ref_id, place ORDER BY min(seq)
      `)
      .all(row.id);
    const gotIt = this.database
      .query<NonNullable<RequestEntry["gotIt"]>, [string]>(`
        SELECT ref_id AS reading, turn, created_at AS at FROM request_events
        WHERE request_id = ? AND type = 'got_it' ORDER BY seq DESC LIMIT 1
      `)
      .get(row.id);
    const turns = this.database
      .query<{ id: string }, [string]>(`
        SELECT ref_id AS id FROM request_events
        WHERE request_id = ? AND type = 'asked' AND ref_kind = 'turn' ORDER BY seq
      `)
      .all(row.id);
    return {
      ...row,
      ...(sessionId !== null && { sessionId }),
      isVerified: isVerified === 1,
      turns: turns.map((turn) => turn.id),
      ...standing,
      made: made.map(({ kind, id, plugin }) =>
        kind === "draft"
          ? this.#draft(id, plugin!)
          : kind === "rule"
            ? this.#rule(id)
            : this.#reminder(id),
      ),
      ...(gotIt && { gotIt }),
    };
  }

  /** As it was last saved, whichever request had it changed or sent since. */
  #draft(id: string, plugin: string): MadeNow {
    const { type, content } = this.database
      .query<{ type: "made" | "gone"; content: string | null }, [string, string]>(`
        SELECT type, (SELECT content FROM request_events saved
          WHERE saved.type = 'made' AND saved.ref_kind = last.ref_kind AND saved.ref_id = last.ref_id
            AND saved.place = last.place ORDER BY seq DESC LIMIT 1) AS content
        FROM request_events last
        WHERE ref_kind = 'draft' AND ref_id = ? AND place = ? ORDER BY seq DESC LIMIT 1
      `)
      .get(id, plugin)!;
    const message = content === null ? undefined : (JSON.parse(content) as OutgoingMessage);
    return { kind: "draft", id, plugin, stands: type === "made", ...(message && { message }) };
  }

  #rule(id: string): MadeNow {
    const rule = this.database
      .query<{ text: string }, [string]>("SELECT text FROM standing_instructions WHERE id = ?")
      .get(id);
    return { kind: "rule", id, stands: rule !== null, ...rule };
  }

  #reminder(id: string): MadeNow {
    const { createdAt: _, ...reminder } = readSetReminder(this.database, id) ?? { stands: false };
    return { kind: "reminder", id, ...reminder };
  }
}
