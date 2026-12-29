/**
 * The one list of what the owner asked for (ADR 0007). Each request has one entry, with the turn that
 * started it and pointers to what does it. The work keeps its own records, and how an entry stands is
 * read from those each time. Nothing here is a copy that could fall behind them.
 */
import type { Database } from "bun:sqlite";
import type { OutgoingMessage, PhoneInboxItem } from "@overseer/protocol";
import { codingJobOf } from "./coding-ends.ts";
import { taskOfItem } from "./job-items.ts";
import { inOneTransaction } from "./leg-reads.ts";
import { ASKED_BY_CALLER, tableExists } from "./main-conversation.ts";
import type { ThreadOf } from "./operator-lanes.ts";
import {
  allWork,
  cardEnd,
  cardsOfHelper,
  comesFrom,
  GOING_ON,
  type HelperCard,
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
import { requestsChanged } from "./request-changes.ts";
import { readResults, type RequestResult } from "./request-results.ts";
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
};

/** Something that outlives the work that made it. */
export type Made =
  /** The app that has it keeps no record here, so its words are noted each time it is saved. */
  | { kind: "draft"; plugin: string; id: string; message?: OutgoingMessage }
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

/** What people call the app of a plugin, if that is known. */
export type AppNames = (plugin: string) => string | undefined;
export const shownApp = (plugin: string, appName?: AppNames) =>
  appName?.(plugin) ?? plugin.replaceAll("-", " ");

/** Whether a place that was searched was read. An answer such as "that is all" depends on it. */
export type LookedAt = { place: WorkerPlace; state: "reading" | "read" | "unread" };

/** What the records do not know, as only the running daemon does. */
export type Live = {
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
      -- These four are empty and nothing reads them. They can go with the next change of the schema.
      request TEXT,
      kind TEXT CHECK (kind IN ('errand', 'question', 'preference')),
      after TEXT CHECK (json_valid(after)),
      to_make TEXT CHECK (to_make IN ('draft', 'reminder', 'rule')),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS requests_session ON requests (session_id);

    -- Only ever added to: "asked", a turn that asked for it; "work" that began, and the "end" of work
    -- whose own record does not keep it; "made" and "gone", what that left somewhere; "change", "stop",
    -- "told", "passing" and "late", their receipts; "news" of what is watched, and what was "heard" of it on a call.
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
      -- The owner's turn that asked for a change or a stop.
      turn TEXT,
      -- The words of a draft as it was saved, or how work ended and what it said then.
      content TEXT CHECK (json_valid(content)),
      -- Empty, and nothing reads it. It can go with the next change of the schema.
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

/** A request with a note that was changed or deleted. */
type Touched = { id: string };

/**
 * Writes a note on the list, in the transaction of what it is about if there is one. That happened
 * whether or not the list knows of it, so a failure here must not undo it, and only costs the note.
 * `write` returns the requests that it did more with than to add a note.
 */
function add(database: Database, about: string, write: () => readonly Touched[] | void): void {
  const wasInside = database.inTransaction;
  try {
    if (!hasList(database)) return;
    const { last } = database
      .query<{ last: number }, []>("SELECT coalesce(max(seq), 0) AS last FROM request_events")
      .get()!;
    const touched = inOneTransaction(database, write) ?? [];
    const added = database
      .query<Touched, [number]>("SELECT request_id AS id FROM request_events WHERE seq > ?")
      .all(last);
    requestsChanged(
      database,
      [...touched, ...added].map(({ id }) => id),
    );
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
    // 19.2.0 also saved the calls that take drafts back. They are keys, and nothing uses them.
    database.run("UPDATE request_events SET withdrawal = NULL WHERE withdrawal IS NOT NULL");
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
    const askedFor = stillWanted(database, from);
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
        OR NOT EXISTS (SELECT 1 FROM request_events before
          WHERE before.request_id = begun.id AND before.type = 'end'
            AND before.ref_kind = 'coding' AND before.ref_id = ?1)
    `)
    .run(jobId, JSON.stringify(end), at ?? new Date().toISOString(), at ?? null);
}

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

/** Notes what some work has left somewhere, for the requests that it is for. */
export function noteMade(database: Database, by: Work, made: Made): void {
  add(database, nameOf(made), () => {
    const save = database.query(`
      INSERT INTO request_events
        (request_id, type, ref_kind, ref_id, place, content, created_at)
      VALUES (?, 'made', ?, ?, ?, ?, ?)
    `);
    const words = wordsOf(made);
    const now = new Date().toISOString();
    for (const id of stillWanted(database, entriesOf(database, by)))
      save.run(id, made.kind, made.id, placeOf(made), words, now);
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
  });
}

/**
 * Notes that a draft that still stands says something else now, or that nobody could read what. This
 * goes to the request that it was last saved for, since only that one keeps what it says.
 */
export function noteChanged(database: Database, draft: Made & { kind: "draft" }): void {
  add(database, nameOf(draft), () => {
    database
      .query(`
        INSERT INTO request_events
          (request_id, type, ref_kind, ref_id, place, content, created_at)
        SELECT request_id, type, ref_kind, ref_id, place, ?3, ?4 FROM (
          SELECT * FROM request_events WHERE ref_kind = 'draft' AND ref_id = ?1 AND place = ?2
          ORDER BY seq DESC LIMIT 1
        ) WHERE type = 'made'
      `)
      .run(draft.id, draft.plugin, wordsOf(draft), new Date().toISOString());
  });
}

const wordsOf = (made: Made) =>
  made.kind === "draft" && made.message ? JSON.stringify(made.message) : null;

/** The owner's words of a turn, and what they went to: a change to a request, or its end. */
type PassedOn = {
  /** What was told or ended. Words that were passed on to a task have a delivery record to go by. */
  to: Work | { kind: "steer"; id: string };
  turn: string;
};
const RECEIPT = `
  INSERT INTO request_events (request_id, type, ref_kind, ref_id, ref_session, turn, created_at)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7`;
const receiptRow = (id: string, type: string, { to, turn }: PassedOn) => [
  id,
  type,
  to.kind,
  to.id,
  "sessionId" in to ? to.sessionId : null,
  turn,
  new Date().toISOString(),
];

/**
 * Writes the receipt of a stop, or of a change whose delivery has a record of its own. "late": the
 * words were to answer a question that was settled before them, so they went to nobody.
 */
export function noteReceipt(
  database: Database,
  id: string,
  type: "change" | "stop" | "late",
  about: PassedOn,
): void {
  add(database, `the ${type} of a request`, () => {
    database.run(
      `${RECEIPT} WHERE NOT EXISTS (
        SELECT 1 FROM request_events WHERE request_id = ?1 AND type = ?2 AND ref_kind = ?3
          AND ref_id = ?4 AND ref_session IS ?5 AND turn = ?6)`,
      receiptRow(id, type, about),
    );
  });
}

/**
 * Notes that words are about to go to some work, for all the requests that it is for: each of them
 * has to find the turn that comes of the words. They stay "passing" if nobody ever hears what became
 * of them. Returns what `settlePassing` needs.
 */
export function notePassing(database: Database, ids: string[], about: PassedOn): number[] {
  let passing: number[] = [];
  add(database, "words on their way for a request", () => {
    passing = ids.map((id) =>
      Number(database.run(RECEIPT, receiptRow(id, "passing", about)).lastInsertRowid),
    );
  });
  return passing;
}

/**
 * Settles all receipts of words that were sent. They were a change or a stop for one request, and the
 * others were "told" with it. Without `became` the work did not take them, and nobody was told.
 */
export function settlePassing(
  database: Database,
  passing: readonly number[],
  became?: { id: string; type: "change" | "stop" },
): void {
  add(database, "what became of words for a request", () => {
    const sent = "WHERE seq IN (SELECT value FROM json_each(?)) RETURNING request_id AS id";
    const which = JSON.stringify(passing);
    return became
      ? database
          .query<Touched, string[]>(
            `UPDATE request_events SET type = iif(request_id = ?, ?, 'told') ${sent}`,
          )
          .all(became.id, became.type, which)
      : database.query<Touched, [string]>(`DELETE FROM request_events ${sent}`).all(which);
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
    AND receipt.type IN ('change', 'stop', 'passing') AND receipt.turn GLOB 'accepted:*'
    AND receipt.request_id <> event.request_id
    AND own.request_id = event.request_id)`;

/** A receipt of a message that a worker of a request was given, and the task that message began. */
const GAVE_MESSAGE = "type IN ('change', 'told', 'passing') AND turn GLOB 'accepted:*'";
const TASK_OF_MESSAGE = "command_id = substr(turn, 10)";
/** Selects the tasks of those messages. */
const MESSAGES_OF = (request: string) => `
  SELECT task_id AS id FROM request_events CROSS JOIN task_dispatches ON ${TASK_OF_MESSAGE}
    WHERE request_id = ${request} AND ${GAVE_MESSAGE}`;
/** Selects the tasks of a request, and those of these messages. */
const TASKS_OF = (request: string) => `
  SELECT ref_id AS id FROM request_events
    WHERE request_id = ${request} AND type = 'work' AND ref_kind = 'task'
  UNION ALL ${MESSAGES_OF(request)}`;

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
 * heard of the stop, and does not bring it back. Only a change of theirs does.
 */
const isCalledOff = (database: Database, id: string): boolean =>
  database
    .query<{ type: "stop" | "change" }, [string]>(`
      SELECT type FROM request_events WHERE request_id = ? AND type IN ('stop', 'change')
      ORDER BY seq DESC LIMIT 1
    `)
    .get(id)?.type === "stop";
/**
 * Of the requests that some work is for, those that something new from it is for. It goes on for the
 * others once one of them is called off. If all are, it is still what they have left behind.
 */
function stillWanted(database: Database, ids: string[]): string[] {
  const wanted = ids.filter((id) => !isCalledOff(database, id));
  return wanted.length > 0 ? wanted : ids;
}

function workOf(database: Database, id: string): Work[] {
  return database
    .query<{ kind: Work["kind"]; id: string; sessionId: string | null }, [string]>(`
      SELECT ref_kind AS kind, ref_id AS id, ref_session AS sessionId FROM request_events event
      WHERE request_id = ? AND type = 'work' AND NOT ${IS_ANOTHERS} ORDER BY seq
    `)
    .all(id)
    .map(({ kind, id: ref, sessionId }) => asWork(kind, ref, sessionId));
}
const asWork = (kind: Work["kind"], id: string, sessionId: string | null): Work =>
  kind === "task" ? { kind, id, sessionId: sessionId! } : { kind, id };
const tasksOf = (database: Database, id: string): string[] =>
  database
    .query<{ id: string }, [string]>(TASKS_OF("?1"))
    .all(id)
    .map((task) => task.id);

/** Something that was started for a request, or a card that one of its helpers put up. */
type Piece = WorkRecord & { work: Work; card?: HelperCard };

/** Whether a card asks for the same as another one: a message to them, or that action of an app. */
const asksForSame = (one: HelperCard, other: HelperCard) =>
  one.plugin === other.plugin &&
  one.sendsMessage === other.sendsMessage &&
  (one.sendsMessage ? one.to !== undefined && one.to === other.to : one.tool === other.tool);

/**
 * Whether the request went on after this piece of its work had failed or was stopped, so that it does
 * not say how the request ended. That is known in two ways. Other work began for the request after
 * the piece was over. Or the task or the goal that had started the piece ended after it, and so knew
 * of it. If nobody wrote down when the piece was over, nothing is known to have come after it. Of one
 * that says what it did not do, the task can have told the owner just that. And a task only starts a
 * coding job. Nobody tells it how that ended, so its answer can still say that the job is under way.
 * After a card, another one for the same also does. That is no sign for anything but a card.
 */
function wasReplaced(database: Database, piece: Piece, pieces: readonly Piece[]): boolean {
  const { work, endedAt, isUndone, card } = piece;
  if (!endedAt) return false;
  return pieces.some(
    (other) =>
      other !== piece &&
      (!other.card || (card && asksForSame(card, other.card))) &&
      (other.at >= endedAt ||
        (!isUndone &&
          !(work.kind === "coding" && other.work.kind === "task") &&
          (other.endedAt ?? "") >= endedAt &&
          comesFrom(database, work, other.work))),
  );
}

/** All that was started for a request, as far as there is a record of it, and how each of it stands. */
function piecesOf(
  database: Database,
  id: string,
  all: readonly Work[],
  { isWaiting }: Live = {},
): Piece[] {
  const tasks = tasksOf(database, id);
  const pieces: Piece[] = [];
  for (const work of all) {
    const record = readWork(database, work, { tasks, entry: id });
    if (!record) continue;
    const isAsking =
      record.state === "working" && work.kind === "task" && isWaiting?.(work.sessionId, work.id);
    pieces.push({ work, ...record, ...(isAsking && { state: "waiting" }) });
    if (work.kind !== "helper") continue;
    for (const card of cardsOfHelper(database, work.id, tasks))
      pieces.push({
        work,
        card,
        at: card.shownAt,
        endedAt: card.settledAt,
        state: cardEnd(card),
      });
  }
  return pieces;
}

/** How a request stands now, by all that was started for it. */
function standingOf(
  database: Database,
  id: string,
  live?: Live,
): Pick<RequestEntry, "state" | "work" | "goingOn"> {
  const work = workOf(database, id);
  const pieces = piecesOf(database, id, work, live);
  const goingOn = pieces.filter((piece) => piece.state && isOpenRequest(piece.state));
  const state = (): RequestState => {
    // What does it can go on for another request. Nothing that stops the rest ends a goal or a phone
    // call.
    const isAlone = goingOn.some(({ work: { kind } }) => kind === "objective" || kind === "errand");
    if (!isAlone && isCalledOff(database, id)) return "stopped";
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
    return "done";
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

  /** The request that an item of the inbox is about, unless its work was for several. */
  ofItem({
    kind,
    sessionId,
    dedupeKey,
  }: Pick<PhoneInboxItem, "kind" | "sessionId" | "dedupeKey">): string | undefined {
    if (kind !== "job_result" || !sessionId || !hasList(this.database)) return;
    const task = taskOfItem(dedupeKey);
    const job = codingJobOf(dedupeKey);
    const work: Work | undefined =
      task !== undefined
        ? { kind: "task", id: task, sessionId }
        : job
          ? { kind: "coding", id: job }
          : undefined;
    const ids = work ? entriesOf(this.database, work) : [];
    return ids.length === 1 ? ids[0] : undefined;
  }

  /** Whether the owner changed or stopped a request after that, or something new began for it. */
  wentOnAfter(id: string, at: string): boolean {
    return (
      this.database
        .query(`
          SELECT 1 FROM request_events
          WHERE request_id = ? AND type IN ('change', 'stop', 'work') AND created_at > ?
        `)
        .get(id, at) !== null
    );
  }

  /** Whether the owner has called off all that this work was for. */
  isCalledOff(work: Work): boolean {
    const ids = hasList(this.database) ? entriesOf(this.database, work) : [];
    return ids.length > 0 && ids.every((id) => isCalledOff(this.database, id));
  }

  /** What is not over, oldest first. That can also be what was asked for on a call with somebody else. */
  open(live?: Live): RequestEntry[] {
    if (!hasList(this.database)) return [];
    return this.database
      .query<RequestRow, []>(`
        SELECT ${ROW} FROM requests WHERE request_id IN (
          SELECT event.request_id FROM (${GOING_ON}) work CROSS JOIN request_events event
            ON event.ref_kind = work.kind AND event.ref_id = work.id AND event.type = 'work'
        ) ORDER BY created_at, rowid
      `)
      .all()
      .map((row) => this.#entry(row, live))
      .filter(({ state }) => isOpenRequest(state));
  }

  /** Those that can change without a word on the list: by their work, or by a reminder they set. */
  moving(): string[] {
    if (!hasList(this.database)) return [];
    const reminding = this.database
      .query<{ id: string }, []>(`
        SELECT DISTINCT request_id AS id FROM request_events JOIN routines ON routine_id = ref_id
        WHERE ref_kind = 'reminder' AND (next_due_at IS NOT NULL OR paused_at IS NOT NULL)
      `)
      .all();
    return [...new Set([...this.open(), ...reminding].map(({ id }) => id))];
  }

  /** The sessions in which something was done for one of these. */
  sessionsOf(ids: readonly string[]): string[] {
    return this.database
      .query<{ id: string }, [string]>(`
        SELECT DISTINCT ref_session AS id FROM request_events
        WHERE request_id IN (SELECT value FROM json_each(?)) AND ref_session IS NOT NULL
      `)
      .all(JSON.stringify(ids))
      .map((session) => session.id);
  }

  /**
   * For each of these requests, the work whose words can be in what is shown of it: its own, and that
   * of each request that wrote to what it left somewhere, as a draft is shown as it was last saved.
   */
  drawnOn(requests: readonly string[]): Map<string, Work[]> {
    const drawn = new Map(requests.map((id): [string, Work[]] => [id, []]));
    if (!requests.length || !hasList(this.database)) return drawn;
    const rows = this.database
      .query(`
        WITH writer AS (
          SELECT value AS shown, value AS id FROM json_each(?)
          UNION SELECT made.request_id, other.request_id
          FROM json_each(?1) CROSS JOIN request_events made ON made.request_id = value
            AND made.ref_kind IN ('draft', 'rule', 'reminder')
          CROSS JOIN request_events other ON other.ref_kind = made.ref_kind
            AND other.ref_id = made.ref_id AND other.place IS made.place
            AND other.type IN ('made', 'work')
        )
        SELECT shown, ref_kind, ref_id, ref_session
        FROM writer CROSS JOIN request_events event ON request_id = writer.id AND type = 'work'
        WHERE ref_kind = 'task' OR NOT ${IS_ANOTHERS}
        UNION SELECT shown, 'task', task_id, session_id
        FROM writer CROSS JOIN request_events ON request_id = writer.id AND ${GAVE_MESSAGE}
          CROSS JOIN task_dispatches ON ${TASK_OF_MESSAGE}
      `)
      .values(JSON.stringify(requests)) as [string, Work["kind"], string, string | null][];
    for (const [shown, kind, id, sessionId] of rows)
      drawn.get(shown)!.push(asWork(kind, id, sessionId));
    return drawn;
  }

  /** The tasks that something was done for it in, also those of messages that its workers were given. */
  tasks(id: string): (Extract<Work, { kind: "task" }> & ThreadOf)[] {
    if (!hasList(this.database)) return [];
    return this.database
      .query<{ id: string } & ThreadOf, [string]>(`
        SELECT task_id AS id, session_id AS sessionId, lane FROM task_dispatches
        WHERE rowid IN (SELECT max(rowid) FROM task_dispatches
          WHERE task_id IN (${TASKS_OF("?1")}) GROUP BY task_id, session_id)
        ORDER BY rowid
      `)
      .all(id)
      .map((task) => Object.assign(task, { kind: "task" as const }));
  }

  /**
   * What the workers of a task did for it: in its own `tasks`, which are itself and then each message
   * that was passed on to one of them since, in that order. What a worker in `lent` finds is told
   * with the request that this task passed a message on to.
   */
  jobOf(sessionId: string, taskId: string): { tasks: string[]; lent: string[] } {
    if (!hasList(this.database)) return { tasks: [taskId], lent: [] };
    const ids = entriesOf(this.database, { kind: "task", id: taskId, sessionId });
    const messages = this.database.query<{ id: string }, [string]>(
      `${MESSAGES_OF("?1")} ORDER BY request_events.seq`,
    );
    const lent = this.database.query<{ id: string }, [string]>(`
      SELECT DISTINCT ref_id AS id FROM request_events event
      WHERE request_id = ? AND type = 'work' AND ref_kind = 'helper' AND ${IS_ANOTHERS}
    `);
    // A message can have several receipts: it steered the task as well, or went to two workers.
    const given = ids.flatMap((id) => messages.all(id).map((message) => message.id));
    return {
      tasks: [...new Set([taskId, ...given])],
      lent: ids.flatMap((id) => lent.all(id).map((worker) => worker.id)),
    };
  }

  /** What came of it, oldest first. A later answer replaces none. */
  results(id: string): RequestResult[] {
    if (!hasList(this.database)) return [];
    const work = workOf(this.database, id);
    return readResults(this.database, { entry: id, work, tasks: tasksOf(this.database, id) });
  }

  /** When each piece of it was over, as far as that is known, also each card of its helpers. */
  ends(id: string): { by: Work; at: string; card: HelperCard | undefined }[] {
    if (!hasList(this.database)) return [];
    return piecesOf(this.database, id, workOf(this.database, id)).flatMap(
      ({ work: by, state, endedAt: at, card }) =>
        at && state && !isOpenRequest(state) ? { by, at, card } : [],
    );
  }

  /** The request that the owner changed with words that were passed on to its task. */
  passedOnFor(steerId: string): RequestEntry | undefined {
    if (!hasList(this.database)) return;
    const row = this.database
      .query<{ id: string }, [string]>(
        "SELECT request_id AS id FROM request_events WHERE ref_kind = 'steer' AND ref_id = ?",
      )
      .get(steerId);
    return row ? this.get(row.id) : undefined;
  }

  /** Whether a worker or a question of this request has the words of this turn, or may have them. */
  receiptOf(id: string, turn: string): "change" | "passing" | "late" | undefined {
    return this.database
      .query<{ type: "change" | "passing" | "late" }, [string, string]>(`
        SELECT type FROM request_events
        WHERE request_id = ? AND type IN ('change', 'passing', 'late') AND turn = ? AND ref_kind <> 'steer'
        ORDER BY seq DESC LIMIT 1
      `)
      .get(id, turn)?.type;
  }

  /** The words of the task that began for a request, or else the name of what is watched for it. */
  wordsOf({ id }: Pick<RequestEntry, "id">): string | undefined {
    const row = this.database
      .query<{ words: string | null }, [string]>(`
        SELECT coalesce((
          SELECT task.instruction FROM request_events work JOIN task_dispatches task
            ON task.task_id = work.ref_id AND task.session_id = work.ref_session
          WHERE work.request_id = requests.request_id AND work.type = 'work'
            AND work.ref_kind = 'task'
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

  /** What it has left somewhere, oldest first, as it is now. */
  made(id: string): MadeNow[] {
    return this.database
      .query<{ kind: Made["kind"]; id: string; plugin: string | null }, [string]>(`
        SELECT ref_kind AS kind, ref_id AS id, place AS plugin FROM request_events
        WHERE request_id = ? AND (type = 'made' OR (type = 'work' AND ref_kind = 'reminder'))
        GROUP BY ref_kind, ref_id, place ORDER BY min(seq)
      `)
      .all(id)
      .map((one) =>
        one.kind === "draft"
          ? this.#draft(one.id, one.plugin!)
          : one.kind === "rule"
            ? this.#rule(one.id)
            : this.#reminder(one.id),
      );
  }

  #entry({ sessionId, isVerified, ...row }: RequestRow, live?: Live): RequestEntry {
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
      ...standingOf(this.database, row.id, live),
      made: this.made(row.id),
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
