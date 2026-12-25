import type { Database } from "bun:sqlite";
import { isPrivatePersona } from "@overseer/personas";
import { callLegs } from "./call-records.ts";
import { migrateContextPointers } from "./context-pointers.ts";
import { writeArchive } from "./conversation-archive.ts";
import {
  createConversationTables,
  createMainConversation,
  EVENT_TASK,
  EXCLUDED,
  isPrivatePointer,
  KEEPS_TASK_OUT_OF_RECAPS,
  hasMainConversation,
  isPhoneLineSessionId,
  linkWork,
  MainConversation,
  tableExists,
  type WorkKind,
} from "./main-conversation.ts";
import { OP_RESOLVE_SECRET_TOOL_NAME } from "./onepassword-secrets.ts";

/** A pointer table from before the conversation refuses the archive's kind, so it is replaced. */
function widenContextPointers(database: Database): void {
  const widened = database
    .query<{ name: string }, []>("PRAGMA table_info(context_pointers)")
    .all()
    .some(({ name }) => name === "kept_out");
  if (widened) return;
  const columns = `pointer_id, parent_session_id, kind, ref_id, provider_session_id,
    parent_pointer_id, title, summary, open_loops_json, topics_json, state, forkable, trust,
    created_at, updated_at, last_touched_at, completed_at`;
  database.exec("ALTER TABLE context_pointers RENAME TO context_pointers_before_conversation");
  for (const { type, name } of database
    .query<{ type: string; name: string }, []>(`
      SELECT type, name FROM sqlite_master
      WHERE tbl_name = 'context_pointers_before_conversation'
        AND type IN ('index', 'trigger') AND sql IS NOT NULL
    `)
    .all())
    database.exec(`DROP ${type} ${name}`);
  // The search index finds a pointer by its row number, so every row keeps its own. The triggers
  // would add each one to that index again, and are made only after the copy.
  migrateContextPointers(database, { onlyTable: true });
  database.exec(`
    INSERT INTO context_pointers (rowid, ${columns})
      SELECT rowid, ${columns} FROM context_pointers_before_conversation;
    DROP TABLE context_pointers_before_conversation;
  `);
  migrateContextPointers(database);
}

/** The phone line names its sessions. A call on it that has another ID left a record. */
export const isPhoneLineSession = (database: Database, sessionId: string): boolean =>
  isPhoneLineSessionId(sessionId) ||
  [
    ["phone_errand_attempts", "phone_session_id"],
    ["phone_errands", "active_phone_session_id"],
    ["business_call_models", "session_id"],
    ["phone_call_episodes", "call_session_id"],
  ].some(
    ([table, column]) =>
      tableExists(database, table!) &&
      database.query(`SELECT 1 FROM ${table} WHERE ${column} = ? LIMIT 1`).get(sessionId) !== null,
  );

type Boundary = { clearedAt: string; throughSequence: number; generation: number };

/**
 * What the owner last cleared. A new generation is a Reset unless it only moved the session to
 * another driver. One whose reason is unknown counts as a Reset.
 */
function lastCleared(database: Database, sessionId: string): Boundary {
  const cleared = database
    .query<{ thread_generation: number; created_at: string; through_sequence: number }, [string]>(`
      SELECT b.thread_generation, b.created_at, COALESCE(b.context_start_sequence, (
        SELECT COALESCE(max(sequence), 0) FROM session_events
        WHERE session_id = b.voice_session_id AND created_at <= b.created_at
      )) AS through_sequence
      FROM operator_thread_bindings b JOIN operator_thread_bindings previous
        ON previous.voice_session_id = b.voice_session_id
        AND previous.thread_generation = b.thread_generation - 1
      WHERE b.voice_session_id = ? AND (
        NOT (previous.driver = 't3' AND b.driver = 'brain')
        OR EXISTS (SELECT 1 FROM command_receipts r
          WHERE r.session_id = b.voice_session_id AND r.command_type = 'SessionReset'
            AND r.state = 'succeeded'
            AND json_extract(r.outcome_json, '$.reset.threadGeneration') = b.thread_generation)
      )
      ORDER BY b.thread_generation DESC LIMIT 1
    `)
    .get(sessionId);
  return cleared
    ? {
        clearedAt: cleared.created_at,
        throughSequence: cleared.through_sequence,
        generation: cleared.thread_generation,
      }
    : { clearedAt: "", throughSequence: 0, generation: 1 };
}

/** Whether a secret was asked for in these generations. The request is stored before it runs. */
export const hasSecretRequest = (
  database: Database,
  sessionId: string,
  from: number,
  through = Number.MAX_SAFE_INTEGER,
): boolean =>
  database
    .query(`
      SELECT 1 FROM brain_transcript_entries e, json_each(
        CASE WHEN instr(e.payload, ?3) = 0 OR NOT json_valid(e.payload) THEN '{}'
          ELSE e.payload END, '$.message.content') block
      WHERE e.voice_session_id = ?1 AND e.thread_generation BETWEEN ?2 AND ?4
        AND e.kind = 'message'
        AND CASE block.type WHEN 'object' THEN
          json_extract(block.value, '$.type') = 'toolCall'
          AND json_extract(block.value, '$.name') = ?3 END
      LIMIT 1
    `)
    .get(sessionId, from, OP_RESOLVE_SECRET_TOOL_NAME, through) !== null;

/** Whether the session left memory since, or is being deleted. The daemon kept no list of these. */
function isWithheld(database: Database, sessionId: string, since: Boundary): boolean {
  const deleting = database
    .query(`
      SELECT 1 FROM deletion_operation_sessions s JOIN deletion_operations o
        USING (deletion_operation_id)
      WHERE s.session_id = ? AND o.state <> 'finalized' LIMIT 1
    `)
    .get(sessionId);
  if (deleting) return true;

  const privateCall =
    tableExists(database, "call_records") &&
    database
      .query(
        "SELECT 1 FROM call_records WHERE voice_session_id = ? AND private = 1 AND started_at > ?",
      )
      .get(sessionId, since.clearedAt);
  if (privateCall) return true;

  return hasSecretRequest(database, sessionId, since.generation);
}

type Span = { taskId: string; begun: string; ended: string | null };
const isOpen = ({ begun, ended }: Span, at: string) =>
  begun <= at && (ended === null || ended >= at);

/** When each task of a session began, and when it first ended after that. */
const readTaskSpans = (database: Database, sessionId: string): Span[] =>
  database
    .query<Span, [string]>(`
      SELECT ${EVENT_TASK("begun")} AS taskId, begun.created_at AS begun, (
        SELECT min(ended.created_at)
        FROM session_events ended INDEXED BY session_events_task_projection
        WHERE ended.session_id = begun.session_id AND ended.sequence > begun.sequence
          AND ended.event_type IN ('TaskCompleted', 'TaskFailed', 'TaskCancelled')
          AND ${EVENT_TASK("ended")} = ${EVENT_TASK("begun")}
      ) AS ended
      FROM session_events begun INDEXED BY session_events_task_projection
      WHERE begun.session_id = ? AND begun.event_type = 'TaskAccepted'
        AND ${EVENT_TASK("begun")} IS NOT NULL
    `)
    .all(sessionId);

/** The saved recaps of a session, each with the leg that it was written after. */
const readRecaps = (database: Database, sessionId: string) =>
  tableExists(database, "call_episode_summaries")
    ? database
        .query<{ episodeId: string; leg: string }, [string]>(`
          SELECT episode_id AS episodeId, provider_session_id AS leg
          FROM call_episode_summaries WHERE voice_session_id = ?
        `)
        .all(sessionId)
    : [];

/** The tasks and turns of a call, by which its recap stands for them. */
function recapSources(
  database: Database,
  sessionId: string,
  episodeId: string,
  leg: string,
): string[] {
  return database
    .query<{ source: string }, [string, string]>(`
    WITH r AS (SELECT * FROM call_episode_summaries WHERE episode_id = ?1),
      leg AS (SELECT value AS id FROM json_each(?2))
    SELECT found.source FROM r, (
      SELECT ${EVENT_TASK("e")} AS source FROM r JOIN session_events e
        ON e.session_id = r.voice_session_id
        AND e.created_at BETWEEN r.started_at AND r.ended_at
      UNION SELECT d.task_id FROM r JOIN leg JOIN delegations d
        ON d.session_id = r.voice_session_id AND d.provider_session_id = leg.id
      UNION SELECT e.event_id FROM r JOIN leg JOIN session_events e
        ON e.session_id = r.voice_session_id AND e.event_id GLOB 'voice:' || leg.id || ':*'
    ) found
    -- What was already private when the call ended was left out of its recap.
    WHERE found.source IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM session_events hidden INDEXED BY session_events_kept_out
      WHERE hidden.session_id = r.voice_session_id AND ${KEEPS_TASK_OUT_OF_RECAPS(database, "hidden")}
        AND hidden.created_at <= r.ended_at
        AND found.source IN (hidden.event_id, ${EVENT_TASK("hidden")}))
    `)
    .all(episodeId, JSON.stringify(callLegs(database, sessionId, leg)))
    .map((row) => row.source);
}

/**
 * Links the work of a session from before links were recorded to its tasks. What named the task is
 * used. Otherwise the tasks that were open when the work was given its instructions stand for it.
 */
function linkEarlierWork(database: Database, sessionId: string): void {
  const spans = readTaskSpans(database, sessionId);
  const openAt = (at: string) =>
    spans.filter((span) => isOpen(span, at)).map((span) => span.taskId);
  const link = (kind: WorkKind, refId: string, sources: Iterable<string>) =>
    linkWork(database, { sessionId, kind, refId }, sources);

  const hasRuns =
    database
      .query("SELECT 1 FROM pragma_table_info('brain_worker_runs') WHERE name = 'task_id'")
      .get() !== null;
  for (const helper of database
    .query<{ agentId: string; times: string; tasks: string }, [string]>(`
      SELECT a.agent_id AS agentId, json_insert((
        SELECT json_group_array(e.created_at) FROM brain_subagent_events e
        WHERE e.agent_id = a.agent_id AND e.event_type IN ('spawn', 'input')
      ), '$[#]', a.created_at) AS times, ${
        hasRuns
          ? "(SELECT json_group_array(run.task_id) FROM brain_worker_runs run WHERE run.agent_id = a.agent_id)"
          : "'[]'"
      } AS tasks
      FROM brain_subagents a WHERE a.voice_session_id = ?
    `)
    .all(sessionId)) {
    const recorded = JSON.parse(helper.tasks) as (string | null)[];
    const named = recorded.filter((task) => task !== null);
    const isComplete = named.length > 0 && named.length === recorded.length;
    const times = isComplete ? [] : (JSON.parse(helper.times) as string[]);
    link("subagent", helper.agentId, [...named, ...times.flatMap(openAt)]);
  }

  // Nothing recorded who steered a coding thread, so every task since its launch may have.
  for (const { thread_id: threadId, created_at: createdAt } of database
    .query<{ thread_id: string; created_at: number }, [string]>(
      "SELECT thread_id, created_at FROM coding_worker_jobs WHERE session_id = ? AND thread_id IS NOT NULL",
    )
    .all(sessionId)) {
    const launched = new Date(createdAt).toISOString();
    link(
      "t3_thread",
      threadId,
      spans
        .filter((span) => isOpen(span, launched) || span.begun > launched)
        .map((span) => span.taskId),
    );
  }

  for (const { run_id: runId, task_id: taskId } of database
    .query<{ run_id: string; task_id: string | null }, [string]>(`
      SELECT r.run_id, json_extract(c.scope_key, '$[1]') AS task_id
      FROM daemon_reminder_creates c JOIN routine_runs r ON r.routine_id = c.reminder_id
      WHERE c.session_id = ? AND c.status = 'created'
    `)
    .all(sessionId))
    if (taskId) link("routine_run", runId, [taskId]);

  for (const { episodeId, leg } of readRecaps(database, sessionId))
    link("episode", episodeId, recapSources(database, sessionId, episodeId, leg));
}

/**
 * Until this update, showing something hid the whole task. Shared history works that out as it reads.
 * Pointers are stored, so they are settled again. A recap was written without such a task, but
 * opening it reads the task now, so it is linked: the task's labels reach the pointer, and keeping
 * the task out later withdraws what was read. The archive of a session is written again with the task.
 * Belongs in a transaction.
 */
export function restoreShownWork(database: Database): void {
  // By session, the tasks of which nothing but what they showed is kept out.
  const restored = new Map<string, Set<string>>();
  for (const { sessionId, taskId } of database
    .query<{ sessionId: string; taskId: string }, []>(`
      SELECT e.session_id AS sessionId, ${EVENT_TASK("e")} AS taskId
      FROM session_events e INDEXED BY session_events_kept_out
      WHERE ${EXCLUDED("e")} AND ${EVENT_TASK("e")} IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM session_events hidden INDEXED BY session_events_kept_out
        WHERE hidden.session_id = e.session_id AND ${KEEPS_TASK_OUT_OF_RECAPS(database, "hidden")}
          AND ${EVENT_TASK("hidden")} = ${EVENT_TASK("e")})
    `)
    .all())
    restored.set(sessionId, (restored.get(sessionId) ?? new Set()).add(taskId));
  for (const [sessionId, tasks] of restored)
    for (const { episodeId, leg } of readRecaps(database, sessionId))
      linkWork(
        database,
        { sessionId, kind: "episode", refId: episodeId },
        recapSources(database, sessionId, episodeId, leg).filter((source) => tasks.has(source)),
      );
  database.run(`
    UPDATE context_pointers AS p
    SET kept_out = ${isPrivatePointer(database, "p.parent_session_id", "p.kind", "p.ref_id")}
    WHERE p.kept_out = 1
  `);
  for (const sessionId of restored.keys()) writeArchive(database, sessionId);
}

/**
 * Creates the main conversation and makes every existing private session a leg of it. It belongs in
 * one transaction with the new schema version. Once the conversation exists, a repeat only makes
 * sure of the tables: a session that left must not come back.
 *
 * Returns the sessions whose events cannot be read. They are legs, but show nothing.
 */
export function moveToMainConversation(database: Database, now: string): string[] {
  widenContextPointers(database);
  createConversationTables(database);
  if (hasMainConversation(database)) return [];
  createMainConversation(database, now);

  const conversation = new MainConversation(database);
  const unreadable: string[] = [];
  const sessions = database
    .query<{ session_id: string; persona_id: string; last: number }, []>(`
      SELECT s.session_id, p.persona_id, s.last_event_sequence AS last
      FROM sessions s JOIN session_persona_snapshots p USING (session_id)
      ORDER BY s.created_at, s.session_id
    `)
    .all();
  for (const { session_id: sessionId, persona_id: persona, last } of sessions) {
    if (!isPrivatePersona(persona) || isPhoneLineSession(database, sessionId)) continue;
    const boundary = lastCleared(database, sessionId);
    conversation.join(sessionId, "archived_session", now, last);
    if (boundary.clearedAt)
      conversation.clear(sessionId, boundary.throughSequence, boundary.clearedAt);
    if (isWithheld(database, sessionId, boundary)) conversation.withhold(sessionId);
    linkEarlierWork(database, sessionId);
    if (!writeArchive(database, sessionId)) unreadable.push(sessionId);
  }
  return unreadable;
}
