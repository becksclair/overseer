import type { Database } from "bun:sqlite";

/**
 * The owner's one main conversation. Its sessions are its legs. A leg lends the others its pointers
 * and history, and nothing else: approvals, dispatch and device ownership stay with each session.
 */
export type LegKind = "session" | "archived_session";

const TASK_POINTER_KINDS = "'subagent', 't3_thread', 'routine_run'";

/** Which events can become a message of the shared history. Must match the index below. */
export const HISTORY_EVENT_TYPES =
  "'UserTurnFinal', 'AssistantTurnFinal', 'TaskAccepted', 'TaskDisplay', 'TaskQuestion', 'TaskApprovalRequired', 'TaskCompleted'";

export const EVENT_TASK = (event: string) => `json_extract(${event}.envelope_json, '$.taskId')`;
const EXCLUDED = (event: string) =>
  `json_extract(${event}.envelope_json, '$.ingestionPolicy') = 'exclude'`;

/**
 * Whether an event may be read outside its own session. One event kept out of memory keeps out its
 * whole task. Expects the event and its leg under these names. The index is named because SQLite
 * would otherwise read the whole session again for every event.
 */
export const isSharedEvent = (event: string, leg: string) => `
  ${leg}.withheld = 0 AND ${event}.sequence > ${leg}.cleared_through_sequence
  AND json_extract(${event}.envelope_json, '$.ingestionPolicy') IS NOT 'exclude'
  AND NOT EXISTS (SELECT 1
    FROM session_events private_event INDEXED BY session_events_kept_out
    WHERE private_event.session_id = ${event}.session_id AND ${EXCLUDED("private_event")}
      AND ${EVENT_TASK("private_event")} = ${EVENT_TASK(event)})`;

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

    -- What was cleared or withheld stays readable in its own session, never from another leg.
    CREATE TABLE IF NOT EXISTS conversation_legs (
      session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL REFERENCES conversations(conversation_id),
      kind TEXT NOT NULL,
      joined_at TEXT NOT NULL,
      cleared_at TEXT NOT NULL DEFAULT '',
      cleared_through_sequence INTEGER NOT NULL DEFAULT 0 CHECK (cleared_through_sequence >= 0),
      withheld INTEGER NOT NULL DEFAULT 0 CHECK (withheld IN (0, 1))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS conversation_legs_conversation
      ON conversation_legs (conversation_id, session_id);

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

/**
 * The conversation whose other legs this session may read, if any. A phone revoked a moment ago
 * loses them at once, so the answer is never kept.
 */
export function readableConversation(database: Database, sessionId: string): string | undefined {
  if (!withLegs.has(database)) {
    if (!tableExists(database, "conversation_legs")) return undefined;
    withLegs.add(database);
  }
  return database
    .query<{ conversation_id: string }, [string]>(`
      SELECT leg.conversation_id FROM conversation_legs leg
      JOIN sessions s ON s.session_id = leg.session_id
      LEFT JOIN android_devices d ON d.device_id = s.android_device_id
      WHERE leg.session_id = ? AND (s.android_device_id IS NULL OR d.status = 'active')
    `)
    .get(sessionId)?.conversation_id;
}

/** Removes what the archive kept for search. Safe before the table exists. */
export function purgeArchivedTranscript(database: Database, sessionId: string): void {
  if (tableExists(database, "archived_transcripts"))
    database.query("DELETE FROM archived_transcripts WHERE session_id = ?").run(sessionId);
}

/** A reminder runs long after the task that asked for it. */
const WORK_BEGAN = `CASE p.kind WHEN 'routine_run' THEN COALESCE((
    SELECT strftime('%Y-%m-%dT%H:%M:%fZ', c.created_at / 1000.0, 'unixepoch')
    FROM routine_runs r JOIN daemon_reminder_creates c ON c.reminder_id = r.routine_id
    WHERE r.run_id = p.ref_id AND c.session_id = p.parent_session_id
  ), p.created_at) ELSE p.created_at END`;

/**
 * Keeps a pointer in its own session if the work it stands for began during a task that is kept out
 * of memory. No table links the two, so the time of the work decides. The indexes are named because
 * SQLite would otherwise read the whole session for every pointer.
 */
export function keepOutPrivateWork(database: Database, sessionId: string, since = ""): void {
  database
    .query(`
      UPDATE context_pointers AS p SET kept_out = 1
      WHERE p.parent_session_id = ?1 AND p.kept_out = 0 AND p.created_at >= ?2
        AND p.kind IN (${TASK_POINTER_KINDS})
        AND EXISTS (
          SELECT 1 FROM session_events hidden INDEXED BY session_events_kept_out
          JOIN session_events begun INDEXED BY session_events_task_projection
            ON begun.session_id = hidden.session_id
            AND begun.event_type = 'TaskAccepted'
            AND ${EVENT_TASK("begun")} = ${EVENT_TASK("hidden")}
          WHERE hidden.session_id = ?1 AND ${EXCLUDED("hidden")}
            AND ${EVENT_TASK("hidden")} IS NOT NULL
            AND begun.created_at <= ${WORK_BEGAN}
            AND NOT EXISTS (
              SELECT 1 FROM session_events ended INDEXED BY session_events_task_projection
              WHERE ended.session_id = ?1 AND ended.sequence > begun.sequence
                AND ended.event_type IN ('TaskCompleted', 'TaskFailed', 'TaskCancelled')
                AND ${EVENT_TASK("ended")} = ${EVENT_TASK("begun")}
                AND ended.created_at < ${WORK_BEGAN}
            )
        )
    `)
    .run(sessionId, since);
}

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

  /** Belongs in the transaction that creates the session. */
  join(sessionId: string, kind: LegKind, now: string): void {
    if (this.id)
      this.#database
        .query(`
          INSERT INTO conversation_legs (session_id, conversation_id, kind, joined_at)
          VALUES (?, ?, ?, ?)
        `)
        .run(sessionId, this.id, kind, now);
  }

  /** For a session that turns out to be the phone line. It does not come back. */
  leave(sessionId: string): void {
    if (!this.id || !this.has(sessionId)) return;
    this.#database.query("DELETE FROM conversation_legs WHERE session_id = ?").run(sessionId);
    purgeArchivedTranscript(this.#database, sessionId);
  }

  has(sessionId: string): boolean {
    return (
      this.id !== undefined &&
      this.#database
        .query("SELECT 1 FROM conversation_legs WHERE session_id = ?")
        .get(sessionId) !== null
    );
  }

  /** Whether what a leg said at that time stays in it: it was cleared, or kept out of memory. */
  hides(sessionId: string, at: string): boolean {
    return (
      this.id !== undefined &&
      this.#database
        .query(`
          SELECT 1 FROM conversation_legs
          WHERE session_id = ? AND (withheld = 1 OR cleared_at >= ?)
        `)
        .get(sessionId, at) !== null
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
    purgeArchivedTranscript(this.#database, sessionId);
  }

  /** The session left memory, or is being deleted. Reset ends the first, nothing ends the second. */
  withhold(sessionId: string): void {
    if (this.id)
      this.#database
        .query("UPDATE conversation_legs SET withheld = 1 WHERE session_id = ? AND withheld = 0")
        .run(sessionId);
  }

  /** Belongs in the transaction that records or changes the excluded event of a task. */
  keepOutTask(sessionId: string, taskId: string): void {
    if (!this.id) return;
    const begun = this.#database
      .query<{ created_at: string }, [string, string]>(`
        SELECT created_at FROM session_events e
        WHERE session_id = ? AND event_type = 'TaskAccepted' AND ${EVENT_TASK("e")} = ?
        ORDER BY sequence LIMIT 1
      `)
      .get(sessionId, taskId);
    if (begun) keepOutPrivateWork(this.#database, sessionId, begun.created_at);
  }

  /** Legs whose pointers still say that work is open. */
  legsWithOpenWork(): string[] {
    if (!this.id) return [];
    return this.#database
      .query<{ session_id: string }, []>(`
        SELECT DISTINCT leg.session_id FROM context_pointers p
        JOIN conversation_legs leg ON leg.session_id = p.parent_session_id
        WHERE p.state IN ('active', 'waiting')
      `)
      .all()
      .map((row) => row.session_id);
  }
}
