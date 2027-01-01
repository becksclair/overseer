import type { Database } from "bun:sqlite";
import { areNamed, type EventEnvelope } from "@overseer/protocol";
import { legChanged } from "./leg-changes.ts";
import {
  createLegReads,
  inOneTransaction,
  settleLentReads,
  withdrawDeletedLegs,
  withdrawLeg,
  withdrawPointer,
} from "./leg-reads.ts";
import { IS_LEFT_OUT } from "./own-post-events.ts";
import { withdrawSaid } from "./said-reads.ts";
import {
  hasSourceLabels,
  labelPointer,
  recordedSources,
  TITLE_ONLY,
  titleOnly,
} from "./source-labels.ts";

/**
 * The owner's one main conversation. Its sessions are its legs. A leg lends the others its pointers
 * and history, and nothing else: approvals, dispatch and device ownership stay with each session.
 */
export type LegKind = "session" | "archived_session" | "objective";

/** Which events can become a message of the shared history. Must match the index below. */
export const HISTORY_EVENT_TYPES =
  "'UserTurnFinal', 'AssistantTurnFinal', 'TaskAccepted', 'TaskDisplay', 'TaskQuestion', 'TaskApprovalRequired', 'TaskCompleted'";

export const EVENT_TASK = (event: string) => `json_extract(${event}.envelope_json, '$.taskId')`;
export const EXCLUDED = (event: string) =>
  `json_extract(${event}.envelope_json, '$.ingestionPolicy') = 'exclude'`;

/** What a task shows is always marked, for itself alone: the display, or the note in its place. */
const IS_DISPLAY = (event: string) => `(${event}.event_type = 'TaskDisplay'
  OR (${event}.event_type = 'TaskProgress' AND ${event}.event_id GLOB '*:display'))`;

/** Whether an outside caller sent this command. Only theirs say that no transcript goes along. */
export const ASKED_BY_CALLER = (receipt: string) =>
  `(${receipt}.envelope_json ->> '$.source' = 'openai'
    AND ${receipt}.envelope_json ->> '$.payload.includeTranscriptTail' = 0)`;

/** Whether events of connected apps started this command, and not the owner. */
export const STARTED_BY_EVENT = (receipt: string) =>
  `${receipt}.envelope_json -> '$.wake' IS NOT NULL`;

/**
 * Whether no app sent this request, so that any of the owner's can come and go: events of connected
 * apps started it, or the owner wrote it on WhatsApp.
 */
export const CAME_FROM_NO_APP = (receipt: string) =>
  `${receipt}.envelope_json ->> '$.source' = 'system'`;

/** The app and the names of the events that started the task of this event, as JSON, if any did. */
export const EVENT_BEHIND = (event: string) => `(SELECT receipt.envelope_json -> '$.wake.shown'
  FROM task_dispatches begun JOIN command_receipts receipt ON receipt.command_id = begun.command_id
  WHERE begun.session_id = ${event}.session_id AND begun.task_id = ${EVENT_TASK(event)}
    AND ${STARTED_BY_EVENT("receipt")})`;

/** Whether an event is a request that the owner typed. */
export const IS_TYPED = (event: string) => `(${event}.event_type = 'TaskAccepted'
  AND ${event}.envelope_json ->> '$.payload.submission' IS NOT NULL)`;

/**
 * Whether an event keeps its whole task out of the owner's own history, and of memory. A display
 * hides only itself there: what a camera or a screen showed, the labels of each message keep out of
 * memory.
 */
export const KEEPS_TASK_OUT = (event: string) => `${EXCLUDED(event)} AND NOT ${IS_DISPLAY(event)}`;

/**
 * The same for what a later call is told or opens: recaps, pointers, archives, snapshots and start
 * context. A display hides only itself there if every source of the task is named. A task that is
 * `kept-out`, as after a camera or a screen, or `unknown` goes along with it. So does every task of a
 * ledger that has no labels yet.
 */
export const KEEPS_TASK_OUT_OF_RECAPS = (database: Database, event: string) =>
  hasSourceLabels(database)
    ? `${EXCLUDED(event)} AND NOT (${IS_DISPLAY(event)} AND EXISTS (
        SELECT 1 FROM source_labels named
        WHERE named.session_id = ${event}.session_id AND named.source = ${EVENT_TASK(event)}
          AND json_type(named.labels) = 'array'))`
    : EXCLUDED(event);

/** `KEEPS_TASK_OUT_OF_RECAPS` for an event that was read. */
export const keepsTaskOutOfRecaps = (database: Database, event: EventEnvelope) =>
  event.ingestionPolicy === "exclude" &&
  !(
    (event.type === "TaskDisplay" ||
      (event.type === "TaskProgress" && event.eventId.endsWith(":display"))) &&
    event.taskId &&
    areNamed(recordedSources(database, event.sessionId, event.taskId))
  );

/**
 * Whether an event may be read outside its own session: not if it is left out itself, or something
 * of its task keeps the task out, by the rule of whoever reads. Expects the event and its
 * leg under these names. The index is named because SQLite would otherwise read the whole session
 * again for every event.
 */
export const isSharedEvent = (event: string, leg: string, keepsOut: (hidden: string) => string) => `
  ${leg}.withheld = 0 AND ${event}.sequence > ${leg}.cleared_through_sequence
  AND NOT ${IS_LEFT_OUT(event)}
  AND NOT EXISTS (SELECT 1
    FROM session_events private_event INDEXED BY session_events_kept_out
    WHERE private_event.session_id = ${event}.session_id AND ${keepsOut("private_event")}
      AND ${EVENT_TASK("private_event")} = ${EVENT_TASK(event)})`;

/**
 * What the owner reads of their own conversation, on any of their devices. `isSharedEvent` keeps
 * things from memory and later models: what a Reset cleared, what was seen on a camera or a screen,
 * and what the owner took out of memory. None of that is a secret from the owner, so nothing here
 * asks for it. Only the legs that are being deleted are gone for them too, and what an objective
 * works out stays in its own place. The phone line and public personas have no leg.
 */
export const isShownLeg = (leg: string) => `${leg}.kind <> 'objective' AND ${isKeptLeg(leg)}`;
/** Of an objective too. */
export const isKeptLeg = (leg: string) => `NOT EXISTS (
  SELECT 1 FROM deletion_operation_sessions frozen
  JOIN deletion_operations o ON o.deletion_operation_id = frozen.deletion_operation_id
  WHERE frozen.session_id = ${leg}.session_id AND o.state <> 'finalized')`;

/**
 * The one exception: in a leg where a secret was opened, another device of the owner shows only
 * what is known to be free of it. The device that holds the leg shows all of it. Nobody recorded
 * what an `unknown` text drew on, so it may repeat the secret.
 */
export const isFreeOfSecrets = (
  database: Database,
  sessionId: string,
  { eventId, taskId }: { eventId: string; taskId?: string | null | undefined },
): boolean =>
  areNamed(recordedSources(database, sessionId, taskId ?? eventId)) &&
  !(taskId && recordedSources(database, sessionId, eventId) === "kept-out");

/**
 * What a piece of work drew on, by the names its pointer has: a helper, a coding thread, a routine
 * run or the recap of a call. A recap is an `episode`, also when its pointer can be forked.
 */
export type WorkKind = "subagent" | "t3_thread" | "routine_run" | "episode";

const WORK_KIND = (kind: string) => `CASE ${kind} WHEN 'live_fork' THEN 'episode' ELSE ${kind} END`;

/**
 * Whether a task or turn that is kept out of memory contributed to a piece of work, or something
 * that another leg has taken back, which an empty source stands for.
 */
export const isPrivateWork = (
  database: Database,
  sessionId: string,
  kind: string,
  refId: string,
  among = "1",
) => `(EXISTS (
  SELECT 1 FROM work_sources w
  WHERE w.session_id = ${sessionId} AND w.kind = ${kind} AND w.ref_id = ${refId} AND ${among} AND (
    w.source = '' OR EXISTS (SELECT 1 FROM session_events turn WHERE turn.event_id = w.source AND ${EXCLUDED("turn")})
    OR EXISTS (SELECT 1 FROM session_events hidden INDEXED BY session_events_kept_out
      WHERE hidden.session_id = w.session_id AND ${KEEPS_TASK_OUT_OF_RECAPS(database, "hidden")}
        AND ${EVENT_TASK("hidden")} =
          CASE WHEN w.source GLOB '${TITLE_ONLY}*' THEN substr(w.source, ${TITLE_ONLY.length + 1})
          ELSE w.source END)
    ${hasSourceLabels(database) ? RECAPPED_WORDS_KEPT_OUT : ""}))${
      hasSourceLabels(database) ? labelledKeptOut(sessionId, kind, refId) : ""
    })`;

/**
 * A recap holds words of every task and turn that it names as a source. One that turns out to be
 * kept out after the recap was written takes the recap with it. A title link brought no words, and
 * has no labels of its own.
 */
const RECAPPED_WORDS_KEPT_OUT = `OR (w.kind = 'episode' AND EXISTS (SELECT 1 FROM source_labels label
      WHERE label.session_id = w.session_id AND label.source = w.source
        AND label.labels = '"kept-out"'))`;

/**
 * What a recap itself is labelled counts as well. A limit of its call can keep it out, which the
 * labels of the single turns that it was written from do not show.
 */
const labelledKeptOut = (sessionId: string, kind: string, refId: string) => `
  OR (${kind} = 'episode' AND EXISTS (SELECT 1 FROM context_pointers recap
    WHERE recap.parent_session_id = ${sessionId} AND recap.ref_id = ${refId}
      AND recap.kind IN ('episode', 'live_fork') AND recap.sources IS '"kept-out"'))`;

/** The same for a pointer, given its own columns. */
export const isPrivatePointer = (
  database: Database,
  sessionId: string,
  kind: string,
  refId: string,
) => isPrivateWork(database, sessionId, WORK_KIND(kind), refId);

/** Whether another leg may see a pointer. Expects the pointer and its own leg under these names. */
export const isSharedPointer = (pointer: string, leg: string) =>
  `${leg}.withheld = 0 AND ${pointer}.kept_out = 0 AND ${pointer}.created_at > ${leg}.cleared_at`;

export function tableExists(database: Database, name: string): boolean {
  return (
    database
      .query("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?")
      .get(name) !== null
  );
}

/** The tables, without the conversation itself: its row says that the move is complete. */
export function createConversationTables(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      conversation_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS conversations_one_main
      ON conversations (kind) WHERE kind = 'main';
    CREATE TRIGGER IF NOT EXISTS conversations_main_stays BEFORE DELETE ON conversations
      WHEN OLD.kind = 'main'
      BEGIN SELECT RAISE(ABORT, 'The main conversation cannot be deleted'); END;
    CREATE TRIGGER IF NOT EXISTS conversations_main_keeps_identity
      BEFORE UPDATE OF conversation_id, kind ON conversations
      WHEN OLD.kind = 'main'
        AND (NEW.kind <> OLD.kind OR NEW.conversation_id <> OLD.conversation_id)
      BEGIN SELECT RAISE(ABORT, 'The main conversation cannot be replaced'); END;

    -- What was cleared is closed to every model. What was withheld stays readable in its own
    -- session, never from another leg. The owner finds both in the session itself.
    CREATE TABLE IF NOT EXISTS conversation_legs (
      session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL REFERENCES conversations(conversation_id),
      kind TEXT NOT NULL,
      joined_at TEXT NOT NULL,
      cleared_at TEXT NOT NULL DEFAULT '',
      cleared_through_sequence INTEGER NOT NULL DEFAULT 0 CHECK (cleared_through_sequence >= 0),
      withheld INTEGER NOT NULL DEFAULT 0 CHECK (withheld IN (0, 1)),
      -- The last event that the pointer of an archived session was written from.
      archived_through_sequence INTEGER NOT NULL DEFAULT 0,
      -- A hash of the replies that the archive holds back from its readers, if it holds any back.
      archived_held_back TEXT NOT NULL DEFAULT ''
    ) STRICT;
    CREATE INDEX IF NOT EXISTS conversation_legs_conversation
      ON conversation_legs (conversation_id, session_id);

    -- The tasks and voice turns that contributed to a piece of work, each by its ID.
    CREATE TABLE IF NOT EXISTS work_sources (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      source TEXT NOT NULL,
      -- 1 while it is not known whether the work received the instruction of that task.
      uncertain INTEGER NOT NULL DEFAULT 0 CHECK (uncertain IN (0, 1)),
      PRIMARY KEY (session_id, kind, ref_id, source)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS work_sources_source ON work_sources (session_id, source);

    CREATE INDEX IF NOT EXISTS session_events_history
      ON session_events (created_at, session_id, sequence)
      WHERE event_type IN (${HISTORY_EVENT_TYPES});
    CREATE INDEX IF NOT EXISTS session_events_kept_out
      ON session_events (session_id, json_extract(envelope_json, '$.taskId'))
      WHERE json_extract(envelope_json, '$.ingestionPolicy') = 'exclude';

    CREATE INDEX IF NOT EXISTS idx_context_pointers_touched
      ON context_pointers (last_touched_at DESC);
    CREATE INDEX IF NOT EXISTS idx_context_pointers_open
      ON context_pointers (last_touched_at DESC) WHERE state IN ('active', 'waiting');
    CREATE INDEX IF NOT EXISTS idx_context_pointers_folded_id
      ON context_pointers (LOWER(pointer_id));
    CREATE INDEX IF NOT EXISTS idx_context_pointers_folded_ref
      ON context_pointers (LOWER(ref_id));
    CREATE INDEX IF NOT EXISTS idx_context_pointers_child
      ON context_pointers (parent_pointer_id) WHERE parent_pointer_id IS NOT NULL;
  `);
  createLegReads(database);
  if (
    !database
      .query(
        "SELECT 1 FROM pragma_table_info('conversation_legs') WHERE name = 'archived_held_back'",
      )
      .get()
  )
    database.exec(
      "ALTER TABLE conversation_legs ADD COLUMN archived_held_back TEXT NOT NULL DEFAULT ''",
    );
  if (tableExists(database, "archived_transcripts")) return;
  // Only a deliberate search reads this. The automatic peek of a call never does.
  database.exec(`
    CREATE VIRTUAL TABLE archived_transcripts USING fts5(
      session_id UNINDEXED, text, tokenize = 'unicode61 remove_diacritics 2'
    );
    INSERT INTO archived_transcripts (archived_transcripts, rank) VALUES ('secure-delete', 1);
  `);
}

export function createMainConversation(database: Database, now: string): string {
  const id = crypto.randomUUID();
  database
    .query("INSERT INTO conversations (conversation_id, kind, created_at) VALUES (?, 'main', ?)")
    .run(id, now);
  return id;
}

/** Whether the move is complete. */
export const hasMainConversation = (database: Database): boolean =>
  tableExists(database, "conversations") &&
  database.query("SELECT 1 FROM conversations WHERE kind = 'main'").get() !== null;

/** Databases known to have the tables, which are never removed. A call asks many times. */
const withLegs = new WeakSet<Database>();
export function hasLegs(database: Database): boolean {
  if (withLegs.has(database)) return true;
  const isThere = tableExists(database, "conversation_legs");
  if (isThere) withLegs.add(database);
  return isThere;
}

export const isLeg = (database: Database, sessionId: string): boolean =>
  hasLegs(database) &&
  database.query("SELECT 1 FROM conversation_legs WHERE session_id = ?").get(sessionId) !== null;

/**
 * The conversation whose other legs this session may read, if any. A phone revoked a moment ago
 * loses them at once, so the answer is never kept.
 */
export function readableConversation(database: Database, sessionId: string): string | undefined {
  if (!hasLegs(database)) return undefined;
  return database
    .query<{ conversation_id: string }, [string]>(`
      SELECT leg.conversation_id FROM conversation_legs leg
      JOIN sessions s ON s.session_id = leg.session_id
      LEFT JOIN android_devices d ON d.device_id = s.android_device_id
      WHERE leg.session_id = ? AND (s.android_device_id IS NULL OR d.status = 'active')
    `)
    .get(sessionId)?.conversation_id;
}

/** Removes what the archive kept for search in one pass. Safe before the table exists. */
export function purgeArchivedTranscripts(database: Database, sessionIds: readonly string[]): void {
  if (tableExists(database, "archived_transcripts"))
    database
      .query(
        "DELETE FROM archived_transcripts WHERE session_id IN (SELECT value FROM json_each(?))",
      )
      .run(JSON.stringify(sessionIds));
}

type Work = { sessionId: string; kind: WorkKind; refId: string };

/**
 * Hides the pointer of a piece of work from the other legs while one of its sources is kept out of
 * memory, and labels it with what the work drew on. The answer is stored with the pointer, because a
 * call reads many of them. What the others have read of it goes as well, unless it is uncertain
 * whether the source reached the work.
 */
export function settleWork(database: Database, { sessionId, kind, refId }: Work): void {
  if (!tableExists(database, "work_sources")) return;
  inOneTransaction(database, () => {
    const pointers = database
      .query<{ pointer_id: string; reached: number }, [string, string, string]>(`
        UPDATE context_pointers AS p SET kept_out = ${isPrivateWork(database, "?1", "?2", "?3")}
        WHERE p.parent_session_id = ?1 AND ${WORK_KIND("p.kind")} = ?2 AND p.ref_id = ?3
        RETURNING pointer_id, ${isPrivateWork(database, "?1", "?2", "?3", "w.uncertain = 0 AND w.source <> ''")} AS reached
      `)
      .all(sessionId, kind, refId);
    for (const { pointer_id, reached } of pointers)
      // Its own session can still open it. A recap that closes to that one too says so by its label.
      if (reached) withdrawPointer(database, pointer_id, { keepsOwn: true });
    labelPointer(database, sessionId, kind, refId);
  });
}

/**
 * Records that tasks or voice turns contribute to a piece of work. Belongs before the work can use
 * them. When it is uncertain whether they reach it, `settleDelivery` has to follow. Does nothing
 * until the main conversation exists: the move then infers what came before.
 */
export function linkWork(
  database: Database,
  work: Work,
  sources: Iterable<string>,
  uncertain = false,
): void {
  if (!tableExists(database, "work_sources")) return;
  const link = database.query(`
    INSERT INTO work_sources (session_id, kind, ref_id, source, uncertain) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET uncertain = min(uncertain, excluded.uncertain)
  `);
  inOneTransaction(database, () => {
    for (const source of sources)
      link.run(work.sessionId, work.kind, work.refId, source, Number(uncertain));
    settleWork(database, work);
  });
}

/** Forgets what a recap was written from. Belongs in the transaction that writes it again. */
export function unlinkWork(database: Database, { sessionId, kind, refId }: Work): void {
  if (tableExists(database, "work_sources"))
    database
      .query("DELETE FROM work_sources WHERE session_id = ? AND kind = ? AND ref_id = ?")
      .run(sessionId, kind, refId);
}

/**
 * Settles what a coding job was linked to while it was uncertain whether it received an instruction.
 * One that certainly never arrived leaves nothing behind. One that may have arrived counts.
 */
export function settleDelivery(
  database: Database,
  work: Work & { kind: "t3_thread" },
  arrived: boolean,
): void {
  if (!tableExists(database, "work_sources")) return;
  inOneTransaction(database, () => {
    database
      .query(
        arrived
          ? "UPDATE work_sources SET uncertain = 0 WHERE session_id = ? AND kind = ? AND ref_id = ? AND uncertain = 1"
          : "DELETE FROM work_sources WHERE session_id = ? AND kind = ? AND ref_id = ? AND uncertain = 1",
      )
      .run(work.sessionId, work.kind, work.refId);
    settleLentReads(database, work, arrived);
    settleWork(database, work);
  });
}

/**
 * Settles all work that a task or turn contributed to, after its ingestion policy changed, and takes
 * back its words from the threads of other legs that were told of them.
 */
export function settleSource(database: Database, sessionId: string, source: string): void {
  withdrawSaid(database, sessionId, source);
  for (const work of database
    .query<{ kind: WorkKind; refId: string }, [string, string, string]>(
      "SELECT kind, ref_id AS refId FROM work_sources WHERE session_id = ? AND source IN (?, ?)",
    )
    .all(sessionId, source, titleOnly(source)))
    settleWork(database, { sessionId, ...work });
}

/** The phone line names its own sessions: the bridge `phone-line-<uuid>`, a phone `phone-line-native-<uuid>`. */
export const isPhoneLineSessionId = (sessionId: string) => sessionId.startsWith("phone-line-");

/** Membership and what each leg withholds. Before the move is complete, every method does nothing. */
export class MainConversation {
  readonly #database: Database;
  #id: string | undefined;
  constructor(database: Database) {
    this.#database = database;
  }

  /** Undefined while the move could not be made. Every session then works alone, as before it. */
  get id(): string | undefined {
    if (this.#id === undefined && hasMainConversation(this.#database))
      this.#id = this.#database
        .query<{ conversation_id: string }, []>(
          "SELECT conversation_id FROM conversations WHERE kind = 'main'",
        )
        .get()?.conversation_id;
    return this.#id;
  }

  /** Belongs in the transaction that creates the session. The phone line never joins. */
  join(sessionId: string, kind: LegKind, now: string, archivedThrough = 0): void {
    if (this.id && !isPhoneLineSessionId(sessionId))
      this.#database
        .query(`
          INSERT INTO conversation_legs (
            session_id, conversation_id, kind, joined_at, archived_through_sequence
          ) VALUES (?, ?, ?, ?, ?)
        `)
        .run(sessionId, this.id, kind, now, archivedThrough);
  }

  /** For a session that turns out to be the phone line. It does not come back. */
  leave(sessionId: string): void {
    if (!this.id || !this.has(sessionId)) return;
    inOneTransaction(this.#database, () => {
      this.#database.query("DELETE FROM conversation_legs WHERE session_id = ?").run(sessionId);
      purgeArchivedTranscripts(this.#database, [sessionId]);
      withdrawLeg(this.#database, sessionId);
      legChanged(this.#database, sessionId, "removed");
    });
  }

  has(sessionId: string): boolean {
    return (
      this.id !== undefined &&
      this.#database
        .query("SELECT 1 FROM conversation_legs WHERE session_id = ?")
        .get(sessionId) !== null
    );
  }

  /**
   * Whether a session may hear the recap of a call. Before the move every call is told, as it always
   * was. After it, only a leg hears of the others, and only what they share. What a Reset cleared is
   * told to nobody.
   */
  showsRecap(
    viewerSessionId: string | undefined,
    recap: { episodeId: string; voiceSessionId: string; startedAt: string },
  ): boolean {
    if (!this.id) return true;
    const isOwn = recap.voiceSessionId === viewerSessionId;
    if (!isOwn && !(viewerSessionId && readableConversation(this.#database, viewerSessionId)))
      return false;
    return (
      this.#database
        .query(`
          SELECT 1 WHERE NOT ${isPrivateWork(this.#database, "?1", "'episode'", "?2")} AND NOT EXISTS (
            SELECT 1 FROM conversation_legs WHERE session_id = ?1 AND cleared_at >= ?4
          ) AND (?3 OR EXISTS (
            SELECT 1 FROM conversation_legs WHERE session_id = ?1 AND withheld = 0
          ))
        `)
        .get(recap.voiceSessionId, recap.episodeId, isOwn ? 1 : 0, recap.startedAt) !== null
    );
  }

  /** Whether a leg is kept out of memory and from the others. Undefined for any other session. */
  isWithheld(sessionId: string): boolean | undefined {
    if (!this.id) return undefined;
    const leg = this.#database
      .query<{ withheld: number }, [string]>(
        "SELECT withheld FROM conversation_legs WHERE session_id = ?",
      )
      .get(sessionId);
    return leg ? leg.withheld === 1 : undefined;
  }

  /** The last event before the latest Reset, or 0. */
  clearedThrough(sessionId: string): number {
    return (
      this.#database
        .query<{ sequence: number }, [string]>(
          "SELECT cleared_through_sequence AS sequence FROM conversation_legs WHERE session_id = ?",
        )
        .get(sessionId)?.sequence ?? 0
    );
  }

  /** Belongs in the transaction that commits Reset. */
  clear(sessionId: string, throughSequence: number, now: string): void {
    if (!this.has(sessionId)) return;
    this.#database
      .query(`
        UPDATE conversation_legs
        SET cleared_at = ?, cleared_through_sequence = ?, withheld = 0 WHERE session_id = ?
      `)
      .run(now, throughSequence, sessionId);
    purgeArchivedTranscripts(this.#database, [sessionId]);
    withdrawLeg(this.#database, sessionId);
    legChanged(this.#database, sessionId, "rules");
  }

  /** The session left memory. Only Reset ends that. */
  withhold(sessionId: string): void {
    if (!this.id) return;
    inOneTransaction(this.#database, () => {
      const isNew = this.#withhold(sessionId);
      withdrawLeg(this.#database, sessionId);
      if (isNew) legChanged(this.#database, sessionId, "withheld");
    });
  }

  /** Deletion of these sessions begins. Nothing ends that. */
  withholdForDeletion(sessionIds: readonly string[]): void {
    if (!this.id) return;
    for (const sessionId of sessionIds) this.#withhold(sessionId);
    withdrawDeletedLegs(this.#database, sessionIds);
    for (const sessionId of sessionIds) legChanged(this.#database, sessionId, "removed");
  }

  #withhold(sessionId: string): boolean {
    return (
      this.#database
        .query("UPDATE conversation_legs SET withheld = 1 WHERE session_id = ? AND withheld = 0")
        .run(sessionId).changes > 0
    );
  }
}
