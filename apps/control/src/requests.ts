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
  GOING_ON,
  isOpenRequest,
  type RequestState,
  readSetReminder,
  readWork,
  startedFrom,
  taskRow,
  type Work,
  type WorkRecord,
} from "./request-work.ts";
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
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS requests_session ON requests (session_id);

    -- Only ever added to. By code: "asked", a turn that asked for it; "work" that began; "made" and
    -- "gone", what that left somewhere; "change" and "stop", their receipts. By a reading of Kate's:
    -- "got_it", that the owner has the answer. No CHECK names the types: SQLite cannot change one,
    -- and those for what is known about telling a result are still to come.
    CREATE TABLE IF NOT EXISTS request_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id TEXT NOT NULL REFERENCES requests(request_id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      ref_kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      ref_session TEXT,
      -- The plugin that has it.
      place TEXT,
      -- The owner's turn that asked for a change or a stop, or that a reading rests on.
      turn TEXT,
      -- The words of a draft as it was saved.
      content TEXT CHECK (json_valid(content)),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS request_events_request ON request_events (request_id, seq);
    CREATE INDEX IF NOT EXISTS request_events_ref ON request_events (ref_kind, ref_id);
    -- Work names the task that it is for.
    CREATE INDEX IF NOT EXISTS task_dispatches_task ON task_dispatches (task_id, session_id);
  `);
  listMissing(database);
}

/** A ledger whose move to the main conversation failed works on without the list, until one succeeds. */
const hasList = (database: Database) => tableExists(database, "requests");

/**
 * Puts all work on the list that is on no entry. Deleting a session takes the requests made in it,
 * and an objective or a reminder goes on without the words that it came from.
 */
export function listMissing(database: Database): void {
  if (!hasList(database)) return;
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
}

/**
 * Puts work on the list, once its own record is written. It joins the request that it was started
 * for, and only work that nothing else was started for makes an entry. Belongs in the transaction
 * that starts the work.
 */
export function noteWork(database: Database, work: Work): void {
  if (!hasList(database)) return;
  inOneTransaction(database, () => {
    const known = entriesOf(database, work);
    const askedFor = startedFrom(database, work).flatMap((from) => entriesOf(database, from));
    if (askedFor.length === 0 && known.length > 0) return;
    const record = readWork(database, work);
    if (!record) return;

    const entries = askedFor.length > 0 ? new Set(askedFor) : [entryFor(database, work, record)];
    const add = database.query(`
      INSERT INTO request_events (request_id, type, ref_kind, ref_id, ref_session, created_at)
      SELECT request_id, 'work', ?2, ?3, ?4, max(created_at, ?5) FROM requests WHERE request_id = ?1
    `);
    for (const id of entries)
      if (!known.includes(id)) add.run(id, work.kind, work.id, sessionOf(work), record.at);
  });
}

/** Notes what some work has left somewhere, for the requests that it is for. */
export function noteMade(database: Database, by: Work, made: Made): void {
  if (!hasList(database)) return;
  const add = database.query(`
    INSERT INTO request_events (request_id, type, ref_kind, ref_id, place, content, created_at)
    VALUES (?, 'made', ?, ?, ?, ?, ?)
  `);
  const words = made.kind === "draft" && made.message ? JSON.stringify(made.message) : null;
  const now = new Date().toISOString();
  for (const id of entriesOf(database, by))
    add.run(id, made.kind, made.id, placeOf(made), words, now);
}

/** Notes that something is no longer there, whichever request saw to that: a draft that was sent. */
export function noteGone(database: Database, made: Made): void {
  if (!hasList(database)) return;
  database
    .query(`
      INSERT INTO request_events (request_id, type, ref_kind, ref_id, place, content, created_at)
      SELECT request_id, 'gone', ref_kind, ref_id, place, (
        SELECT content FROM request_events WHERE type = 'made' AND ref_kind = ?1 AND ref_id = ?2
          AND place IS ?3 ORDER BY seq DESC LIMIT 1), ?4 FROM request_events
      WHERE type = 'made' AND ref_kind = ?1 AND ref_id = ?2 AND place IS ?3 GROUP BY request_id
    `)
    .run(made.kind, made.id, placeOf(made), new Date().toISOString());
}

const placeOf = (made: Made) => ("plugin" in made ? made.plugin : null);

const sessionOf = (work: Work) => ("sessionId" in work ? work.sessionId : null);
const keyOf = (work: Work) => JSON.stringify([work.kind, work.id, sessionOf(work)]);

/** The entries that some work is for. A helper can have several requests one after the other. */
function entriesOf(database: Database, work: Work): string[] {
  return database
    .query<{ id: string }, [string, string, string | null]>(`
      SELECT DISTINCT request_id AS id FROM request_events
      WHERE type = 'work' AND ref_kind = ? AND ref_id = ? AND ref_session IS ?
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

/** How a request stands now, by all that was started for it. */
function standingOf(
  database: Database,
  id: string,
  { isWaiting }: Live = {},
): { state: RequestState; work: Work[] } {
  const events = database
    .query<EventRow, [string]>(`
      SELECT type, ref_kind AS kind, ref_id AS id, ref_session AS sessionId FROM request_events
      WHERE request_id = ? AND type IN ('work', 'stop') ORDER BY seq
    `)
    .all(id);
  const work = events.flatMap(({ type, kind, id: ref, sessionId }) =>
    type === "work" ? [{ kind, id: ref, ...(sessionId !== null && { sessionId }) } as Work] : [],
  );
  const tasks = work.flatMap((one) => (one.kind === "task" ? one.id : []));
  const records = work.flatMap((one) => {
    const record = readWork(database, one, tasks);
    if (!record) return [];
    const isAsking =
      record.state === "working" && one.kind === "task" && isWaiting?.(one.sessionId, one.id);
    return { kind: one.kind, ...record, ...(isAsking && { state: "waiting" as const }) };
  });

  const state = (): RequestState => {
    // They called it off, although what does it can go on for another request.
    if (events.at(-1)?.type === "stop") return "stopped";
    const states = new Set(records.map((record) => record.state));
    const open = (["waiting", "working", "asked"] as const).find((one) => states.has(one));
    if (open) return open;
    // What was saved on the way says how the request ended only if there was nothing else to it.
    const ended = records.filter((record) => record.state !== undefined);
    const others = ended.filter(({ kind }) => kind !== "reminder");
    const last = (others.length > 0 ? others : ended).toSorted((one, other) =>
      (one.endedAt ?? one.at).localeCompare(other.endedAt ?? other.at),
    );
    return last.at(-1)?.state ?? (work.length > 0 ? "done" : "asked");
  };
  return { state: state(), work };
}
type EventRow = {
  type: "work" | "stop";
  kind: Work["kind"];
  id: string;
  sessionId: string | null;
};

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
        SELECT ${ROW} FROM requests WHERE is_verified = 1 AND request_id IN (
          SELECT event.request_id FROM (${GOING_ON}) work CROSS JOIN request_events event
            ON event.ref_kind = work.kind AND event.ref_id = work.id AND event.type = 'work'
        ) ORDER BY created_at, rowid
      `)
      .all()
      .map((row) => this.#entry(row, live))
      .filter(({ state }) => isOpenRequest(state));
  }

  /** Where its helpers looked for it, in the order in which they first went there. */
  lookedAt(id: string): LookedAt[] {
    if (!tableExists(this.database, "brain_worker_runs")) return [];
    const runs = this.database
      .query<{ state: string; used: string | null }, [string]>(`
        SELECT run.state, run.used FROM request_events helper
        JOIN brain_worker_runs run ON run.agent_id = helper.ref_id
        WHERE helper.request_id = ?1 AND helper.type = 'work' AND helper.ref_kind = 'helper'
          AND run.task_id IN (SELECT ref_id FROM request_events
            WHERE request_id = ?1 AND type = 'work' AND ref_kind = 'task')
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
    const { state, work } = standingOf(this.database, row.id, live);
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
      state,
      work,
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
        SELECT type, content FROM request_events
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
