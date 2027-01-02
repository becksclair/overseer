import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { spokenRichReply } from "@overseer/operator-contract/display";
import {
  voiceTurnLeg,
  type SessionCall,
  type SessionRequest,
  type VoiceLocale,
} from "@overseer/protocol";
import type { HeardState, LookKind } from "@overseer/provider-openai";
import { readCleared } from "./call-limits.ts";
import { isEligibleEpisodeText, migrateCallEpisodeStore } from "./call-episodes.ts";
import type { UnsettledCall } from "./conversation-snapshot.ts";
import { withoutPasswordsAndKeys } from "./looked-up-passwords.ts";
import { cameOfCard, settledCards } from "./made-now.ts";
import { tableExists } from "./main-conversation.ts";
import { questionOf } from "./request-work.ts";
import { type AppNames, type Live, type MadeNow, RequestStore, shownApp } from "./requests.ts";
import { canBeRolledBack } from "./settled-reads.ts";

type RecordRow = {
  call_id: string;
  started_at: string;
  ended_at: string | null;
  private: number;
  brief: string | null;
  told: string | null;
};
type LegRow = { leg: string; call_id: string; first_seen_at: string; seconds: number };
type EpisodeRow = {
  leg: string;
  started_at: string;
  ended_at: string;
  summary: string;
  source: string;
};
type TurnRow = {
  sequence: number;
  event_id: string;
  event_type: string;
  created_at: string;
  text: string;
  policy: string;
};
type HandoverRow = {
  id: string;
  leg: string;
  task: string;
  end: number;
  instruction: string | null;
};
type AnswerRow = {
  sequence: number;
  event_id: string;
  event_type: string;
  policy: string;
  text: string | null;
};
/** An answer that the call was given to tell, and all of it as the chat has it. */
export type GivenAnswer = {
  id: string;
  leg: string;
  taskId: string;
  text: string;
  /** Its events: each message, then the end of the task. */
  eventIds: string[];
  /** What the owner asked for, unless it is kept out of memory. */
  request?: string;
};
/** By answer, whether she told all of it that matters. One without a verdict is not in here. */
export type Told = Readonly<Record<string, boolean>>;
/**
 * What is known of whether the owner has heard what a call was given, for when the daemon stops
 * before the call ends. It holds IDs and states, and no words. An answer that is not in here may not
 * have been heard: the ledger says that it was given, and nothing says more.
 */
export type Unheard = {
  /** By delegation, about its result. */
  answers: Readonly<Record<string, readonly HeardState[]>>;
  /** By reply, about a part that was told while the rest still ran. */
  parts: Readonly<Record<string, readonly HeardState[]>>;
  /** By worker and number, about a result that came too late for the answer to its request. */
  results?: Readonly<Record<string, readonly HeardState[]>>;
  /** Looks and Mac work of which something is open. Nothing says what. */
  looks: readonly LookKind[];
};
export type UnheardChange = {
  [Kind in keyof Unheard]?: Unheard[Kind] | Readonly<Record<string, null>>;
};
type Call = {
  callId: string;
  legs: string[];
  times: string[];
  episode?: EpisodeRow;
  userTurns: number;
  turns: number;
  requests: string[];
};
/** Selects the requests that began on the calls of a session, each with the leg that it began on. */
const BEGUN = (where: string) => `
  SELECT event.request_id AS id, given.provider_session_id AS leg, min(event.seq) AS first
  FROM delegations given JOIN request_events event ON event.ref_kind = 'task'
    AND event.ref_id = given.task_id AND event.type = 'work' AND event.ref_session = given.session_id
  WHERE given.session_id = ?1 ${where} GROUP BY event.request_id`;
const ON_LEGS = "AND given.provider_session_id IN (SELECT value FROM json_each(?2))";
const RESULT_OF = {
  task: "answer",
  helper: "helper",
  coding: "coding",
  errand: "call",
  objective: "goal",
  watch: "watch",
  watch_rule: "watch",
} as const;
/**
 * The answer of each delegated task that was handed over, or null if the chat keeps it, by session.
 * The calls are listed often, and once a result was handed over nothing about it changes.
 */
const handedOver = new WeakMap<Database, Map<string, Map<string, GivenAnswer | null>>>();
/** So many starts of the daemon may write a brief that a stop cut short. */
const BRIEF_STARTS = 2;
/** What is known of whether the owner has heard the answers of a call, by the task of each. */
type Heard = {
  wasTold: (task: string) => boolean;
  /** Until the call was read, nobody knows it of the rest. */
  wasRead: boolean;
};
/** What the ledger does not hold about the calls of a session. */
type Now = Live & {
  liveCallId?: string;
  writing: (callId: string) => boolean;
  canWrite: boolean;
};

/** Forgets the calls of a deleted session. Safe before the table exists. */
export function purgeCallRecords(database: Database, sessionId: string): void {
  handedOver.get(database)?.delete(sessionId);
  for (const table of ["call_records", "call_cards"])
    if (tableExists(database, table))
      database.query(`DELETE FROM ${table} WHERE voice_session_id = ?`).run(sessionId);
}

/**
 * The condition on a call that it was finished: its brief was tried, or is not to come. What it
 * said is settled then, unless the call goes on after all, which makes it due again. An upgrade can
 * ask before the column exists, and until then no call was finished.
 */
export const IS_FINISHED = (database: Database, sessionId: string, callId: string): string =>
  database.query("SELECT 1 FROM pragma_table_info('call_records') WHERE name = 'brief_due'").get()
    ? `EXISTS (SELECT 1 FROM call_records WHERE voice_session_id = ${sessionId}
        AND call_id = ${callId} AND brief_due < ${BRIEF_STARTS})`
    : "FALSE";

/**
 * The calls of a session that is no longer kept out of memory. They can get a brief when the owner
 * asks for one, and none is written, and paid, by itself. Safe before the table or the column exists.
 */
export function releaseCalls(database: Database, sessionId: string): void {
  const columns = new Set(
    database.query("SELECT name FROM pragma_table_info('call_records')").values().flat(),
  );
  if (!columns.has("private")) return;
  database
    .query(`
      UPDATE call_records SET private = 0 ${columns.has("brief_due") ? ", brief_due = 0" : ""}
      WHERE voice_session_id = ? AND private = 1
    `)
    .run(sessionId);
}

/** After a Reset nothing from before it is told. Safe before the table exists. */
export function clearUnheard(database: Database, sessionId: string): void {
  const exists = database
    .query("SELECT 1 FROM pragma_table_info('call_records') WHERE name = 'unheard'")
    .get();
  if (exists)
    database
      .query(
        "UPDATE call_records SET unheard = '{}' WHERE voice_session_id = ? AND unheard IS NOT NULL",
      )
      .run(sessionId);
}

/** A call that recovered has a leg for each connection. One from before logical calls has only itself. */
const CALL_ID = (leg: string) => `COALESCE(${leg}.logical_call_id, ${leg}.provider_session_id)`;

/** Limits a query to the values of a JSON list, if there is one. */
const among = (column: string, list: string | undefined) =>
  list ? `AND ${column} IN (SELECT value FROM json_each(?))` : "";

/** Every leg of the call that one of them belongs to. Each kept its own turns and tasks. */
export const callLegs = (database: Database, sessionId: string, leg: string): string[] => [
  ...new Set([
    leg,
    ...database
      .query<{ leg: string }, [string, string]>(`
        SELECT other.provider_session_id AS leg FROM voice_call_usage this
        JOIN voice_call_usage other ON other.voice_session_id = this.voice_session_id
          AND ${CALL_ID("other")} = ${CALL_ID("this")}
        WHERE this.voice_session_id = ? AND this.provider_session_id = ?
      `)
      .all(sessionId, leg)
      .map((row) => row.leg),
  ]),
];

/** The same from the ID of the call. */
export const legsOfCall = (database: Database, sessionId: string, callId: string): string[] =>
  database
    .query<{ leg: string }, [string, string]>(`
      SELECT provider_session_id AS leg FROM voice_call_usage
      WHERE voice_session_id = ? AND ${CALL_ID("voice_call_usage")} = ?
    `)
    .all(sessionId, callId)
    .map(({ leg }) => leg);

/** Whether nothing in the text has to be seen, like a table, code or media. */
function isPlain(text: string): boolean {
  try {
    return spokenRichReply(text) === undefined;
  } catch {
    // The chat can show what the Markdown parser cannot handle.
    return false;
  }
}

const GAP = "\n\n";

/**
 * The messages a result was built from. The ledger does not name them, but a result is its parts in
 * order with an empty line between, and a later reply replaces one that was no part. So they are the
 * latest messages that make up all of it. A result that also holds a sentence of the daemon, like
 * the one about an addition it could not confirm, has those that stand in it as whole paragraphs.
 */
function partsOf(messages: readonly AnswerRow[], result: string): AnswerRow[] {
  const failed = new Set<string>();
  /** The parts of the first `length` characters among the first `count` messages. */
  function exactly(count: number, length: number): AnswerRow[] | undefined {
    const key = `${count}:${length}`;
    if (failed.has(key)) return;
    const rest = result.slice(0, length);
    for (let at = count - 1; at >= 0; at--) {
      const message = messages[at]!;
      if (message.text === rest) return [message];
      if (!rest.endsWith(GAP + message.text)) continue;
      const before = exactly(at, length - GAP.length - message.text!.length);
      if (before) return [...before, message];
    }
    failed.add(key);
  }

  const all = exactly(messages.length, result.length);
  if (all) return all;
  // A longer message first, because a short remark may repeat a paragraph of it.
  let rest = GAP + result + GAP;
  const found = new Set<AnswerRow>();
  for (const message of messages.toReversed().toSorted((a, b) => b.text!.length - a.text!.length)) {
    const paragraphs = GAP + message.text + GAP;
    const at = rest.lastIndexOf(paragraphs);
    if (at < 0) continue;
    found.add(message);
    // Nothing else matches across the place that this one takes.
    rest = `${rest.slice(0, at)}${GAP}\0${GAP}${rest.slice(at + paragraphs.length)}`;
  }
  return messages.filter((message) => found.has(message));
}

/** Something that a request has left, as the apps show it. The app that has a draft knows its ID. */
function shownMade(made: MadeNow, appName: AppNames | undefined): SessionRequest["made"][number] {
  const { stands } = made;
  switch (made.kind) {
    case "draft":
      return {
        kind: "draft",
        stands,
        plugin: shownApp(made.plugin, appName),
        ...(made.message && { message: made.message }),
      };
    case "reminder":
      return {
        kind: "reminder",
        stands,
        ...(made.title && { text: made.title }),
        ...(made.dueAt && { dueAt: made.dueAt }),
        ...(made.wentOffAt && { wentOffAt: made.wentOffAt }),
      };
    case "rule":
      return { kind: "rule", stands, ...(made.text && { text: made.text }) };
  }
}

/**
 * What the chat shows about each voice call. It lives beside the session events, not among them, so
 * nothing here can reach a prompt, a transcript tail, a context snapshot or memory.
 */
export class CallRecords {
  readonly #database: Database;
  readonly #requests: RequestStore;

  constructor(
    database: Database,
    private readonly appName?: AppNames,
    /** What the session speaks. */
    private readonly language?: (sessionId: string) => VoiceLocale,
  ) {
    this.#database = database;
    this.#requests = new RequestStore(database);
    migrateCallEpisodeStore(database);
    database.exec(`
      CREATE TABLE IF NOT EXISTS call_records (
        voice_session_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        private INTEGER NOT NULL DEFAULT 0 CHECK (private IN (0, 1)),
        brief TEXT,
        PRIMARY KEY (voice_session_id, call_id)
      ) STRICT;
      -- A digest of the requests of a call as the apps were last told of them. An app that was away
      -- reads again once it is another one. The oldest calls have one too, and no record.
      CREATE TABLE IF NOT EXISTS call_cards (
        voice_session_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        requests TEXT NOT NULL,
        PRIMARY KEY (voice_session_id, call_id)
      ) STRICT;
    `);
    // A call from before this column has none, and its card keeps every answer it was given.
    const columns = database.query<{ name: string }, []>("PRAGMA table_info(call_records)").all();
    if (!columns.some(({ name }) => name === "told"))
      database.exec("ALTER TABLE call_records ADD COLUMN told TEXT");
    // How many more starts of the daemon may write the brief. Every call of the owner's gets them as
    // it opens, so a kill leaves them too. Null or zero once there is a brief, or none to come.
    if (!columns.some(({ name }) => name === "brief_due"))
      database.exec("ALTER TABLE call_records ADD COLUMN brief_due INTEGER");
    // A call from before this one has none, and neither has one that ended.
    if (!columns.some(({ name }) => name === "unheard"))
      database.exec("ALTER TABLE call_records ADD COLUMN unheard TEXT");
    // The replies of work without a result yet that nobody has to be given any more, by ID. Unlike
    // `unheard` it stays once the call has ended.
    if (!columns.some(({ name }) => name === "given"))
      database.exec("ALTER TABLE call_records ADD COLUMN given TEXT");
  }

  /**
   * A leg connected. A call that recovers goes on, so what was written about it no longer holds. What
   * she told stays told, and what she did not she can still tell.
   */
  open(sessionId: string, callId: string, startedAt: string, isPrivate: boolean) {
    this.#database
      .query(`
        INSERT INTO call_records (voice_session_id, call_id, started_at, private, told, brief_due, unheard)
        VALUES (?, ?, ?, ?, '{}', ${BRIEF_STARTS}, '{}')
        ON CONFLICT DO UPDATE SET
          ended_at = NULL, brief = NULL, private = max(private, excluded.private),
          brief_due = excluded.brief_due,
          told = (SELECT json_group_object(key, json('true')) FROM json_each(call_records.told)
                  WHERE value)
      `)
      .run(sessionId, callId, startedAt, Number(isPrivate));
  }

  end(sessionId: string, callId: string, endedAt: string, isPrivate: boolean) {
    this.#database
      .query(`
        UPDATE call_records SET ended_at = ?, private = max(private, ?)
        WHERE voice_session_id = ? AND call_id = ?
      `)
      .run(endedAt, Number(isPrivate), sessionId, callId);
  }

  /** The calls that were up at this time and are over, the last first. Private ones are left out. */
  endedAround(at: string): { sessionId: string; startedAt: string; endedAt: string }[] {
    return this.#database
      .query<{ sessionId: string; startedAt: string; endedAt: string }, [string, string]>(`
        SELECT voice_session_id AS sessionId, started_at AS startedAt, ended_at AS endedAt
        FROM call_records WHERE started_at <= ? AND ended_at >= ? AND private = 0
        ORDER BY started_at DESC
      `)
      .all(at, at);
  }

  /** The call was given these replies, or they are not to be told. */
  saveGiven(sessionId: string, callId: string, replies: readonly string[]) {
    this.#database
      .query(`
        UPDATE call_records SET given = json_patch(coalesce(given, '{}'), ?)
        WHERE voice_session_id = ? AND call_id = ?
      `)
      .run(JSON.stringify(Object.fromEntries(replies.map((id) => [id, true]))), sessionId, callId);
  }

  /**
   * Adds to what is known of a call that goes on. Later states of the same answer replace earlier,
   * and null takes back that it was given.
   */
  saveUnheard(sessionId: string, callId: string, change: UnheardChange) {
    this.#database
      .query(`
        UPDATE call_records SET unheard = json_patch(unheard, ?)
        WHERE voice_session_id = ? AND call_id = ? AND unheard IS NOT NULL
      `)
      .run(JSON.stringify(change), sessionId, callId);
  }

  /** Nothing for a call that ended, or that is from before this was kept. */
  unheard(sessionId: string, callId: string): Unheard | undefined {
    const saved = this.#database
      .query<{ unheard: string | null }, [string, string]>(
        "SELECT unheard FROM call_records WHERE voice_session_id = ? AND call_id = ?",
      )
      .get(sessionId, callId)?.unheard;
    if (saved) return { answers: {}, parts: {}, looks: [], ...(JSON.parse(saved) as object) };
  }

  /** The call ended. From here on its brief and the chat say what was not told. */
  forgetUnheard(sessionId: string, callId: string) {
    this.#database
      .query("UPDATE call_records SET unheard = NULL WHERE voice_session_id = ? AND call_id = ?")
      .run(sessionId, callId);
  }

  /**
   * The calls whose recap or brief a stop of the daemon cut short, oldest first. One can have a brief
   * already: the owner may ask for it while the call can still come back, before there is a recap.
   */
  briefsDue(): { sessionId: string; callId: string }[] {
    return this.#database
      .query<{ sessionId: string; callId: string }, []>(`
        SELECT voice_session_id AS sessionId, call_id AS callId FROM call_records
        WHERE brief_due > 0 AND private = 0 ORDER BY started_at
      `)
      .all();
  }

  /** This start tries to write it. */
  briefTried(sessionId: string, callId: string) {
    this.#database
      .query(`
        UPDATE call_records SET brief_due = brief_due - 1
        WHERE voice_session_id = ? AND call_id = ?
      `)
      .run(sessionId, callId);
  }

  /** It was written, or it will not be unless the owner asks for it. */
  briefSettled(sessionId: string, callId: string) {
    this.#database
      .query("UPDATE call_records SET brief_due = 0 WHERE voice_session_id = ? AND call_id = ?")
      .run(sessionId, callId);
  }

  /** The calls whose cards have these requests. */
  callsOf(requests: readonly string[]): UnsettledCall[] {
    if (!requests.length || !tableExists(this.#database, "request_events")) return [];
    return this.#database
      .query(`
        SELECT DISTINCT began.session, coalesce(leg.logical_call_id, began.leg) FROM (
          SELECT given.session_id AS session, given.provider_session_id AS leg, min(event.seq)
          FROM json_each(?) request
          -- Or SQLite reads all the work of the list first.
          CROSS JOIN request_events event ON event.request_id = request.value
            AND event.ref_kind = 'task' AND event.type = 'work'
          JOIN delegations given ON given.session_id = event.ref_session
            AND given.task_id = event.ref_id
          GROUP BY event.request_id) began
        LEFT JOIN voice_call_usage leg ON leg.voice_session_id = began.session
          AND leg.provider_session_id = began.leg
      `)
      .values(JSON.stringify(requests)) as [string, string][];
  }

  /** Notes how the apps are told of the requests of a call. Returns whether that is news to them. */
  noteShown(sessionId: string, { callId, requests = [] }: SessionCall): boolean {
    const digest = createHash("sha256").update(JSON.stringify(requests)).digest("base64url");
    const { changes } = this.#database
      .query(`
        INSERT INTO call_cards (voice_session_id, call_id, requests) VALUES (?, ?, ?)
        ON CONFLICT DO UPDATE SET requests = excluded.requests WHERE requests <> excluded.requests
      `)
      .run(sessionId, callId, digest);
    return changes > 0;
  }

  /** When a call began, whatever its connection now. */
  beganAt(sessionId: string, callId: string): string | undefined {
    return this.#database
      .query<{ at: string }, [string, string]>(
        "SELECT started_at AS at FROM call_records WHERE voice_session_id = ? AND call_id = ?",
      )
      .get(sessionId, callId)?.at;
  }

  /** Whether a call was kept out of memory. A daemon that restarted knows it only from here. */
  isPrivate(sessionId: string, callId: string): boolean {
    return (
      this.#database
        .query(
          "SELECT 1 FROM call_records WHERE voice_session_id = ? AND call_id = ? AND private = 1",
        )
        .get(sessionId, callId) !== null
    );
  }

  /** Gives a call from before this table a record, so that its brief can be saved. */
  adopt(sessionId: string, call: SessionCall) {
    this.#database
      .query(`
        INSERT OR IGNORE INTO call_records (voice_session_id, call_id, started_at, ended_at)
        VALUES (?, ?, ?, ?)
      `)
      .run(sessionId, call.callId, call.startedAt, call.endedAt);
  }

  /** These verdicts as the card will have them: an earlier one on the same answer stands. */
  withEarlier(sessionId: string, callId: string, told: Told): Told {
    const saved = this.#database
      .query<{ told: string | null }, [string, string]>(
        "SELECT told FROM call_records WHERE voice_session_id = ? AND call_id = ?",
      )
      .get(sessionId, callId)?.told;
    return saved ? { ...told, ...(JSON.parse(saved) as Told) } : told;
  }

  /**
   * Does nothing for a private call, or once the session was deleted. The first verdict on an answer
   * stands, so that asking for a brief again moves nothing.
   */
  saveBrief(sessionId: string, callId: string, brief: string, told: Told = {}) {
    this.#database
      .query(`
        UPDATE call_records SET brief = ?, told = json_patch(?, told)
        WHERE voice_session_id = ? AND call_id = ? AND private = 0
      `)
      .run(withoutPasswordsAndKeys(brief), JSON.stringify(told), sessionId, callId);
  }

  /** The answers that these legs of a call were given to tell, said or not. */
  given(sessionId: string, legs: readonly string[]): GivenAnswer[] {
    return this.#answers(sessionId, JSON.stringify(legs));
  }

  /**
   * The answers that reached a voice while its leg was up. The ledger marks a result "sent" only
   * once the provider connection took it. One that came after the hangup, that failed on the way or
   * whose delivery is uncertain has another state.
   */
  #answers(sessionId: string, legs?: string): GivenAnswer[] {
    const sessions = handedOver.get(this.#database) ?? new Map<string, never>();
    handedOver.set(this.#database, sessions);
    const isSettled = !canBeRolledBack(this.#database);
    const known: Map<string, GivenAnswer | null> = sessions.get(sessionId) ?? new Map();
    const rows = this.#database
      .query<HandoverRow, string[]>(`
        SELECT d.delegation_id AS id, d.provider_session_id AS leg, d.task_id AS task,
               d.terminal_event_sequence AS end, dispatch.instruction
        FROM delegations d LEFT JOIN task_dispatches dispatch ON dispatch.command_id = d.command_id
        WHERE d.session_id = ? AND d.callback_state = 'sent' ${among("d.provider_session_id", legs)}
        ORDER BY d.terminal_event_sequence
      `)
      .all(sessionId, ...(legs ? [legs] : []));
    if (rows.length && isSettled) sessions.set(sessionId, known);
    return rows.flatMap((row) => {
      let answer = known.get(row.id);
      if (answer === undefined) {
        answer = this.#answer(sessionId, row);
        if (isSettled) known.set(row.id, answer);
      }
      return answer ?? [];
    });
  }

  /** The messages of the chat that make up what a task answered, and whether its request is shown. */
  #messages(sessionId: string, task: string, end: number) {
    const events = this.#database
      .query<AnswerRow, [string, string, number]>(`
        SELECT sequence, event_id, event_type, envelope_json ->> '$.ingestionPolicy' AS policy,
               COALESCE(envelope_json ->> '$.payload.text', envelope_json ->> '$.payload.summary') AS text
        FROM session_events INDEXED BY session_events_task_projection
        WHERE session_id = ? AND event_type IN ('TaskAccepted', 'AssistantTurnFinal', 'TaskCompleted')
          AND json_extract(envelope_json, '$.taskId') = ? AND sequence <= ?
          AND envelope_json ->> '$.payload.displayed' IS NULL
        ORDER BY sequence
      `)
      .all(sessionId, task, end);
    const ended = events.at(-1);
    if (ended?.sequence !== end || ended.event_type !== "TaskCompleted" || !ended.text) return;
    const parts = partsOf(
      events.filter(({ event_type, text }) => event_type === "AssistantTurnFinal" && text),
      ended.text,
    );
    const accepted = events.find(({ event_type }) => event_type === "TaskAccepted");
    return {
      messages: [...parts, ended],
      text: ended.text,
      // Kept out of memory, a request is what the daemon wrote for the operator of a phone call, with
      // all that was said there, or one that a passphrase was taken out of. The chat shows neither.
      isRequestShown: accepted?.policy === "eligible",
    };
  }

  /** With anything to see in it, whichever of its messages has it, no words can have told it. */
  #answer(sessionId: string, { id, leg, task, end, instruction }: HandoverRow): GivenAnswer | null {
    const answer = this.#messages(sessionId, task, end);
    if (!answer) return null;
    const { messages, text, isRequestShown } = answer;
    if (![...new Set(messages.map((message) => message.text!))].every(isPlain)) return null;
    return {
      id,
      leg,
      taskId: task,
      text,
      eventIds: messages.map(({ event_id }) => event_id),
      ...(instruction && isRequestShown && { request: instruction }),
    };
  }

  /**
   * The requests that began on these legs, by the leg, in the order in which they began. One that
   * goes on in a later call stays with the first.
   */
  #requestsOf(sessionId: string, legs?: string): { id: string; leg: string }[] {
    if (!tableExists(this.#database, "request_events")) return [];
    return this.#database
      .query<{ id: string; leg: string }, string[]>(`
        SELECT id, leg
        FROM (${BEGUN(legs ? `AND event.request_id IN (SELECT id FROM (${BEGUN(ON_LEGS)}))` : "")})
        ORDER BY first
      `)
      .all(sessionId, ...(legs ? [legs] : []));
  }

  /** One request as the card has it. The words of its answers stay with the messages of the chat. */
  #request(sessionId: string, id: string, now: Now, { wasTold, wasRead }: Heard): SessionRequest {
    const { state, work, goingOn, made } = this.#requests.get(id, now)!;
    const first = work.find((one) => one.kind === "task");
    const isShown =
      first &&
      this.#database
        .query(`
          SELECT 1 FROM session_events INDEXED BY session_events_task_projection
          WHERE session_id = ? AND event_type = 'TaskAccepted'
            AND json_extract(envelope_json, '$.taskId') = ?
            AND envelope_json ->> '$.ingestionPolicy' = 'eligible'
        `)
        .get(first.sessionId, first.id) !== null;
    const words = isShown ? this.#requests.wordsOf({ id }) : undefined;
    const results = this.#requests
      .results(id)
      .flatMap(({ by, at, text, uncertain, eventId }): SessionRequest["results"] => {
        if (by.kind === "card" || by.kind === "reminder") return [];
        const isTold = by.kind === "task" && wasTold(by.id);
        return [
          {
            at,
            by: RESULT_OF[by.kind],
            ...(by.kind === "task" && (isTold || wasRead) && { isTold }),
            ...(eventId && by.kind === "task"
              ? { eventIds: this.#eventsOf(by.sessionId, by.id, eventId) }
              : { text }),
            ...(uncertain && { uncertain }),
          },
        ];
      });
    const cards = settledCards(this.#requests.cards([id]), state);
    if (cards.length > 0) {
      const locale = this.language?.(sessionId);
      results.push({
        at: cards.at(-1)!.settledAt,
        // An app from before `isRecord` shows it as something that a helper found.
        by: "helper",
        isRecord: true,
        text: cards.map((card) => cameOfCard(card, { locale, appName: this.appName })).join("\n\n"),
      });
      results.sort((one, other) => one.at.localeCompare(other.at));
    }
    const lookedAt = this.#requests.lookedAt(id).map(({ place, state: how }) => ({
      place: typeof place === "string" ? place : shownApp(place.plugin, this.appName),
      state: how,
    }));
    const questions =
      state === "waiting" ? goingOn.flatMap((one) => questionOf(this.#database, one) || []) : [];
    // What came in after her last answer is in none of them.
    const isTold =
      results.at(-1)?.by === "answer" && results.every((one) => one.by !== "answer" || one.isTold);
    return {
      id,
      ...(words && { words }),
      state,
      ...(questions.length > 0 && { asks: questions.join("\n\n") }),
      ...(results.length > 0 && (isTold || wasRead) && { isTold }),
      results,
      made: made.map((one) => shownMade(one, this.appName)),
      lookedAt,
    };
  }

  #eventsOf(sessionId: string, task: string, eventId: string): string[] {
    const { sequence } = this.#database
      .query<{ sequence: number }, [string, string]>(
        "SELECT sequence FROM session_events WHERE session_id = ? AND event_id = ?",
      )
      .get(sessionId, eventId)!;
    const messages = this.#messages(sessionId, task, sequence)?.messages;
    return messages?.map(({ event_id }) => event_id) ?? [eventId];
  }

  /** Every call of the session, oldest first, including those from before this table. */
  list(sessionId: string, now: Now): SessionCall[] {
    return this.#calls(sessionId, now);
  }

  /** One call as the list has it, without reading the others. */
  get(sessionId: string, callId: string, now: Now): SessionCall | undefined {
    return this.named(sessionId, [callId], now)[0];
  }

  /** These calls as the list has them, without reading the others. */
  named(sessionId: string, callIds: readonly string[], now: Now): SessionCall[] {
    if (!callIds.length) return [];
    const legs = this.#database
      .query<{ leg: string }, [string, string]>(`
        SELECT provider_session_id AS leg FROM voice_call_usage
        WHERE voice_session_id = ?1
          AND ${CALL_ID("voice_call_usage")} IN (SELECT value FROM json_each(?2))
        UNION ALL
        SELECT value FROM json_each(?2) WHERE NOT EXISTS (
          SELECT 1 FROM voice_call_usage
          WHERE voice_session_id = ?1 AND provider_session_id = value)
      `)
      .all(sessionId, JSON.stringify(callIds))
      .map(({ leg }) => leg);
    return this.#calls(sessionId, now, legs);
  }

  /** Every call, or only the one that has these legs. */
  #calls(sessionId: string, now: Now, only?: readonly string[]): SessionCall[] {
    const legsJson = only && JSON.stringify(only);
    const params = [sessionId, ...(legsJson ? [legsJson] : [])];
    const calls = new Map<string, Call>();
    const byLeg = new Map<string, Call>();
    const addLeg = (leg: string, callId: string) => {
      let call = calls.get(callId);
      if (!call) {
        call = { callId, legs: [], times: [], userTurns: 0, turns: 0, requests: [] };
        calls.set(callId, call);
      }
      call.legs.push(leg);
      byLeg.set(leg, call);
      return call;
    };

    const legs = this.#database
      .query<LegRow, string[]>(`
        SELECT provider_session_id AS leg, first_seen_at, seconds,
               ${CALL_ID("voice_call_usage")} AS call_id
        FROM voice_call_usage
        WHERE voice_session_id = ? ${among("provider_session_id", legsJson)} ORDER BY first_seen_at
      `)
      .all(...params);
    for (const { leg, call_id, first_seen_at, seconds } of legs)
      addLeg(leg, call_id).times.push(
        first_seen_at,
        new Date(Date.parse(first_seen_at) + seconds * 1_000).toISOString(),
      );

    const turns = (only ?? [undefined]).flatMap((leg) => this.#turns(sessionId, leg));
    const cleared = readCleared(this.#database, sessionId);
    for (const turn of turns) {
      const leg = voiceTurnLeg(turn.event_id);
      if (!leg || (only && !only.includes(leg))) continue;
      // Turns older than the usage table name no logical call, so each leg is one.
      const call = byLeg.get(leg) ?? addLeg(leg, leg);
      call.times.push(turn.created_at);
      if (turn.policy === "exclude" || !isEligibleEpisodeText(turn.text)) continue;
      // No model reads it any more, so no brief can be written from it. One there is stays.
      if (cleared.hides({ eventId: turn.event_id, sequence: turn.sequence })) continue;
      call.turns++;
      if (turn.event_type === "UserTurnFinal") call.userTurns++;
    }

    const episodes = this.#database
      .query<EpisodeRow, string[]>(`
        SELECT provider_session_id AS leg, started_at, ended_at, summary, source
        FROM call_episode_summaries
        WHERE voice_session_id = ? ${among("provider_session_id", legsJson)} ORDER BY ended_at
      `)
      .all(...params);
    for (const episode of episodes) {
      const call = byLeg.get(episode.leg);
      if (!call) continue;
      call.episode = episode;
      call.times.push(episode.started_at, episode.ended_at);
    }

    for (const { id, leg } of this.#requestsOf(sessionId, legsJson))
      byLeg.get(leg)?.requests.push(id);
    const given = new Map(
      this.#answers(sessionId, legsJson).map(({ taskId, id }) => [taskId, id] as const),
    );

    const records = new Map(
      this.#database
        .query<RecordRow, string[]>(`
          SELECT call_id, started_at, ended_at, private, brief, told FROM call_records
          WHERE voice_session_id = ? ${among("call_id", legsJson)}
        `)
        .all(sessionId, ...(only ? [JSON.stringify([...calls.keys()])] : []))
        .map((record) => [record.call_id, record]),
    );
    return Array.from(calls.values(), (call): SessionCall => {
      const record = records.get(call.callId);
      const live = now.liveCallId === call.callId;
      const times = call.times.toSorted();
      const told = typeof record?.told === "string" ? (JSON.parse(record.told) as Told) : undefined;
      const wasTold = (task: string) =>
        given.has(task) && (!told || told[given.get(task)!] === true);
      const wasRead = !live && !now.writing(call.callId);
      const asked = call.requests.map((id) =>
        this.#request(sessionId, id, now, { wasTold, wasRead }),
      );
      return {
        callId: call.callId,
        legs: call.legs,
        startedAt: record?.started_at ?? times[0]!,
        // A daemon that stopped mid-call recorded no end, so the last sign of the call stands in.
        endedAt: live ? null : (record?.ended_at ?? times.at(-1)!),
        brief: briefOf(call, record, now),
        ...(asked.length > 0 && { requests: asked }),
      };
    }).toSorted((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  /** What was said on every call, or on one leg. The IDs of its events lead to them directly. */
  #turns(sessionId: string, leg?: string): TurnRow[] {
    return this.#database
      .query<TurnRow, [string, string, string]>(`
        SELECT sequence, event_id, event_type, created_at, envelope_json ->> '$.payload.text' AS text,
               envelope_json ->> '$.ingestionPolicy' AS policy
        FROM session_events ${leg ? "" : "INDEXED BY session_events_type"}
        WHERE ${leg ? "+" : ""}session_id = ? AND event_type IN ('UserTurnFinal', 'AssistantTurnFinal')
          AND event_id >= ? AND event_id < ?
        ORDER BY sequence
      `)
      .all(sessionId, leg ? `voice:${leg}:` : "voice:", leg ? `voice:${leg};` : "voice;");
  }
}

function briefOf(
  { callId, episode, userTurns, turns }: Call,
  record: RecordRow | undefined,
  now: Now,
): SessionCall["brief"] {
  // The baseline recap quotes lines, so only one the Brain wrote can stand in for a brief.
  const saved = record ? record.brief : episode?.source === "synthesized" ? episode.summary : null;
  if (saved) return { state: "ready", text: saved };
  if (!now.canWrite || record?.private) return { state: "none" };
  // Before the count: the last words of the call may still be on their way.
  if (now.writing(callId)) return { state: "writing" };
  // An older call without a recap may have been kept out of memory. Nothing recorded why.
  const possible = (record ?? episode) !== undefined && userTurns > 0 && turns > 1;
  return { state: possible ? "missing" : "none" };
}
