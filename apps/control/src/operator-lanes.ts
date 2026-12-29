import type { Database } from "bun:sqlite";
import type { OperatorLane } from "@overseer/operator-contract";
import { brainThreadId } from "./brain-transcript-store.ts";
import { EVENT_TASK } from "./main-conversation.ts";

export const LANES = ["work", "chat"] as const satisfies readonly OperatorLane[];

/** One of the two current threads of a session. */
export type ThreadOf = { sessionId: string; lane: OperatorLane };

export const threadKey = ({ sessionId, lane }: ThreadOf) => `${lane}:${sessionId}`;
export const otherLane = (lane: OperatorLane): OperatorLane => (lane === "chat" ? "work" : "chat");

/** The Brain thread that a session has now in one of its lanes. */
export function currentThread(
  database: Database,
  { sessionId, lane }: ThreadOf,
): string | undefined {
  const thread = database
    .query<{ generation: number }, [string, OperatorLane]>(`
      SELECT thread_generation AS generation FROM operator_thread_bindings
      WHERE voice_session_id = ? AND lane = ? AND status = 'active'
    `)
    .get(sessionId, lane);
  return thread ? brainThreadId(sessionId, thread.generation) : undefined;
}

/** The lane of a thread, current or not. One that nobody bound belongs to the work. */
export const laneOfThread = (
  database: Database,
  sessionId: string,
  generation: number,
): OperatorLane =>
  database
    .query<{ lane: OperatorLane }, [string, number]>(`
      SELECT lane FROM operator_thread_bindings
      WHERE voice_session_id = ? AND thread_generation = ?
    `)
    .get(sessionId, generation)?.lane ?? "work";

/** Whether an event belongs to a request of this lane. One without a request belongs to the work. */
export const IS_IN_LANE = (event: string, lane: OperatorLane) =>
  `${lane === "chat" ? "" : "NOT "}EXISTS (SELECT 1 FROM task_dispatches request
    WHERE request.lane = 'chat' AND request.session_id = ${event}.session_id
      AND request.task_id = ${EVENT_TASK(event)})`;

/**
 * Why a thread of a session began:
 * - `session`: with the session itself, or with a later phone call on it, which knows nothing of the
 *   one before.
 * - `reset`: the owner reset the conversation.
 * - `unlock`: the owner proved on a phone call who they are, so nothing said before counts as theirs.
 * - `move`: from T3 Code to the Brain. The conversation goes on.
 * - `model`: the lane changed its model. The conversation goes on.
 * - `chat`: the first thread of the chat, from the history of the session. It goes on as well.
 *
 * Some from before this was recorded have none. They count as a Reset.
 */
export type ThreadOrigin = "session" | "reset" | "unlock" | "move" | "model" | "chat";

/** Whether a thread continues the conversation of another one. A move had no record to continue. */
export const GOES_ON = (thread: string) => `(${thread}.origin IN ('model', 'chat') IS 1)`;

/**
 * The generations of one conversation, from one Reset up to the next. A Reset ends the threads of
 * both lanes, so they follow each other without a gap.
 */
export function generationsSinceReset(
  database: Database,
  sessionId: string,
  generation: number,
): { from: number; through: number } {
  const row = database
    .query<{ start: number | null; next: number | null }, [string, number]>(`
      SELECT max(thread_generation) FILTER (WHERE thread_generation <= ?2) AS start,
        min(thread_generation) FILTER (WHERE thread_generation > ?2) AS next
      FROM operator_thread_bindings b WHERE voice_session_id = ?1 AND NOT ${GOES_ON("b")}
    `)
    .get(sessionId, generation);
  return {
    from: row?.start ?? generation,
    through: row?.next ? row.next - 1 : Number.MAX_SAFE_INTEGER,
  };
}

/** Whether a conversation still goes on: no thread of the session has started over since. */
export const goesOnStill = (database: Database, sessionId: string, generation: number): boolean =>
  generationsSinceReset(database, sessionId, generation).through === Number.MAX_SAFE_INTEGER;

const hasColumn = (database: Database, table: string, column: string) =>
  database
    .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
    .all()
    .some(({ name }) => name === column);

/** Whether the ledger has the lanes, also one that keeps an older version after a failed move. */
export const hasOperatorLanes = (database: Database): boolean =>
  hasColumn(database, "operator_runtime_state", "lane");

/**
 * Schema 90: what the owner types and all other work each get a thread and one unfinished task.
 * Everything from before is `work`. It can run again on a ledger that already has it.
 */
export function addOperatorLanes(database: Database): void {
  const lane = "lane TEXT NOT NULL DEFAULT 'work' CHECK (lane IN ('chat', 'work'))";
  if (!hasColumn(database, "task_dispatches", "lane"))
    database.exec(`ALTER TABLE task_dispatches ADD COLUMN ${lane}`);
  if (!hasColumn(database, "operator_thread_bindings", "lane"))
    database.exec(`
      ALTER TABLE operator_thread_bindings ADD COLUMN ${lane};
      ALTER TABLE operator_thread_bindings ADD COLUMN origin TEXT
        CHECK (origin IN ('session', 'reset', 'unlock', 'move', 'model', 'chat'));
      -- The thread that it took the place of. The first thread of the chat has the one it began from.
      ALTER TABLE operator_thread_bindings ADD COLUMN predecessor INTEGER
        CHECK (predecessor < thread_generation);
      UPDATE operator_thread_bindings AS b SET predecessor = (
        SELECT max(p.thread_generation) FROM operator_thread_bindings p
        WHERE p.voice_session_id = b.voice_session_id
          AND p.thread_generation < b.thread_generation);
      UPDATE operator_thread_bindings AS b SET origin = CASE
        WHEN thread_generation = 1 THEN 'session'
        WHEN EXISTS (SELECT 1 FROM command_receipts r
          WHERE r.session_id = b.voice_session_id AND r.command_type = 'SessionReset'
            AND r.state = 'succeeded'
            AND json_extract(r.outcome_json, '$.reset.threadGeneration') = b.thread_generation)
          THEN 'reset'
        WHEN driver = 'brain' AND (SELECT p.driver FROM operator_thread_bindings p
          WHERE p.voice_session_id = b.voice_session_id
            AND p.thread_generation = b.predecessor) = 't3' THEN 'move' END;
    `);
  if (!hasOperatorLanes(database))
    database.exec(`
      CREATE TABLE operator_runtime_state_v90 (
        lane TEXT PRIMARY KEY CHECK (lane IN ('chat', 'work')),
        settling INTEGER NOT NULL CHECK (settling IN (0, 1)),
        settling_session_id TEXT
      ) STRICT;
      INSERT INTO operator_runtime_state_v90
        SELECT 'work', settling, settling_session_id FROM operator_runtime_state;
      DROP TABLE operator_runtime_state;
      ALTER TABLE operator_runtime_state_v90 RENAME TO operator_runtime_state;
    `);
  database.exec(`
    DROP INDEX IF EXISTS task_dispatches_one_nonterminal;
    CREATE UNIQUE INDEX task_dispatches_one_nonterminal ON task_dispatches (lane)
      WHERE quarantined_session_id IS NULL
        AND state IN ('pending', 'dispatching', 'active', 'indeterminate');
    CREATE INDEX IF NOT EXISTS task_dispatches_chat ON task_dispatches (session_id, task_id)
      WHERE lane = 'chat';
    DROP INDEX IF EXISTS operator_thread_bindings_one_active;
    CREATE UNIQUE INDEX operator_thread_bindings_one_active
      ON operator_thread_bindings (voice_session_id, lane) WHERE status = 'active';
  `);
}

/** Where a session's next thread begins. Its lanes share one count, and no number is used twice. */
export type NextThread = {
  sessionId: string;
  lane: OperatorLane;
  origin: ThreadOrigin;
  /** The generation it takes the place of, or began from. */
  predecessor?: number;
  /**
   * What the session recorded up to here is not part of its conversation. All its threads have the
   * same, since only a Reset or an unlock moves it. Unknown for one from before it was recorded.
   */
  contextStartSequence: number | null;
};
