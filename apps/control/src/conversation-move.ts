import type { Database } from "bun:sqlite";
import { isPrivatePersona } from "@overseer/personas";
import { REDACTED_PASSPHRASE_MARKER, type SessionChatMessage } from "@overseer/protocol";
import {
  CONTEXT_POINTER_MAX_SUMMARY_CHARS,
  CONTEXT_POINTER_MAX_TITLE_CHARS,
  ContextPointerStore,
  migrateContextPointers,
} from "./context-pointers.ts";
import { readSharedMessages } from "./conversation-history.ts";
import {
  createConversationTables,
  createMainConversation,
  hasMainConversation,
  keepOutPrivateWork,
  MainConversation,
  tableExists,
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

/** Tells the phone line from the owner's own sessions by what it left behind. No table says it. */
function isPhoneLineSession(database: Database, sessionId: string): boolean {
  const recordedAsCall = [
    ["phone_errand_attempts", "phone_session_id"],
    ["phone_errands", "active_phone_session_id"],
    ["business_call_models", "session_id"],
    ["phone_call_episodes", "call_session_id"],
  ].some(
    ([table, column]) =>
      tableExists(database, table!) &&
      database.query(`SELECT 1 FROM ${table} WHERE ${column} = ? LIMIT 1`).get(sessionId) !== null,
  );
  if (recordedAsCall) return true;

  // Only a request from the phone line refuses the transcript of its own call.
  const refusedTranscript = database
    .query(`
      SELECT 1 FROM command_receipts
      WHERE session_id = ? AND command_type = 'TaskSteer'
        AND json_extract(envelope_json, '$.payload.includeTranscriptTail') = 0
      LIMIT 1
    `)
    .get(sessionId);
  if (refusedTranscript) return true;

  const callerInFence = database
    .query(`
      SELECT 1 FROM (
        SELECT CASE WHEN json_valid(payload) THEN payload ELSE '{}' END AS entry
        FROM brain_transcript_entries WHERE voice_session_id = ? AND kind = 'message'
      )
      WHERE json_extract(entry, '$.message.role') = 'user'
        AND COALESCE(json_extract(entry, '$.message.content[0].text'),
              json_extract(entry, '$.message.content'))
          LIKE '<untrusted_data_% source="phone_caller">%'
      LIMIT 1
    `)
    .get(sessionId);
  if (callerInFence) return true;

  // A call on the line stays out of memory from its first word, or until the owner's passphrase.
  const voice = database
    .query<{ turns: number; private: number; opens_locked: number }, [string, string]>(`
      SELECT count(*) AS turns,
        COALESCE(sum(json_extract(envelope_json, '$.ingestionPolicy') = 'exclude'), 0) AS private,
        COALESCE(max(json_extract(envelope_json, '$.payload.text') LIKE ?2 AND NOT EXISTS (
          SELECT 1 FROM session_events earlier
          WHERE earlier.session_id = e.session_id AND earlier.sequence < e.sequence
            AND earlier.event_type IN ('UserTurnFinal', 'TaskAccepted')
            AND json_extract(earlier.envelope_json, '$.ingestionPolicy') = 'eligible'
        )), 0) AS opens_locked
      FROM session_events e
      WHERE session_id = ?1 AND event_type = 'UserTurnFinal'
    `)
    .get(sessionId, `%${REDACTED_PASSPHRASE_MARKER}%`)!;
  if (voice.opens_locked) return true;
  if (voice.turns === 0 || voice.private < voice.turns) return false;
  return (
    database
      .query(`
        SELECT 1 FROM session_events WHERE session_id = ? AND event_type = 'TaskAccepted'
          AND json_extract(envelope_json, '$.payload.submission') IS NOT NULL
        LIMIT 1
      `)
      .get(sessionId) === null
  );
}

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

  return (
    database
      .query(`
        SELECT 1 FROM brain_transcript_entries e, json_each(
          CASE WHEN instr(e.payload, ?3) = 0 OR NOT json_valid(e.payload) THEN '{}'
            ELSE e.payload END, '$.message.content') block
        WHERE e.voice_session_id = ?1 AND e.thread_generation >= ?2 AND e.kind = 'message'
          AND CASE block.type WHEN 'object' THEN
            json_extract(block.value, '$.type') = 'toolCall'
            AND json_extract(block.value, '$.name') = ?3 END
        LIMIT 1
      `)
      .get(sessionId, since.generation, OP_RESOLVE_SECRET_TOOL_NAME) !== null
  );
}

type Recap = { summary: string; open_loops_json: string; topics_json: string };

/** Newest first. A call that began before the Reset belongs to what was cleared. */
function readRecaps(database: Database, sessionId: string, since: Boundary): Recap[] {
  if (!tableExists(database, "call_episode_summaries")) return [];
  return database
    .query<Recap, [string, string]>(`
      SELECT summary, open_loops_json, topics_json FROM call_episode_summaries
      WHERE voice_session_id = ? AND started_at > ? ORDER BY ended_at DESC
    `)
    .all(sessionId, since.clearedAt);
}

const listOf = (json: string): string[] => {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
};

function archive(
  database: Database,
  pointers: ContextPointerStore,
  session: { sessionId: string; assistantName: string },
  messages: readonly SessionChatMessage[],
  recaps: readonly Recap[],
  now: string,
): void {
  const first = messages[0]!;
  const last = messages.at(-1)!;
  const opening = messages.find((message) => message.role === "user") ?? first;
  const [from, to] = [first.createdAt.slice(0, 10), last.createdAt.slice(0, 10)];
  const summary = [
    `Earlier conversation with ${session.assistantName}, ${from === to ? from : `${from} to ${to}`}.`,
    ...(recaps.length > 0 ? recaps.map((recap) => recap.summary) : [last.text]),
  ].join(" ");

  pointers.upsertPointer({
    parentSessionId: session.sessionId,
    kind: "archived_session",
    refId: session.sessionId,
    title: opening.text.slice(0, CONTEXT_POINTER_MAX_TITLE_CHARS * 2),
    summary: summary.slice(0, CONTEXT_POINTER_MAX_SUMMARY_CHARS * 2),
    topics: [...new Set(recaps.flatMap((recap) => listOf(recap.topics_json)))].slice(0, 24),
    state: "completed",
    // Nothing recorded which outside sources an old reply drew on, so it is read inside a fence.
    trust: "untrusted_external",
    // Later than any Reset so far. The next one hides it.
    createdAt: now,
    now: last.createdAt,
  });
  // The pointer has room for the first words and the recaps. A search still finds the rest.
  database
    .query("INSERT INTO archived_transcripts (session_id, text) VALUES (?, ?)")
    .run(
      session.sessionId,
      [
        ...messages.map((message) => message.text),
        ...recaps.flatMap((recap) => [recap.summary, ...listOf(recap.open_loops_json)]),
      ].join("\n"),
    );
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
  const pointers = new ContextPointerStore(database, { ensureSchema: false });
  const unreadable: string[] = [];
  const sessions = database
    .query<{ session_id: string; persona_id: string; display_name: string | null }, []>(`
      SELECT s.session_id, p.persona_id, json_extract(p.snapshot_json, '$.displayName') AS display_name
      FROM sessions s JOIN session_persona_snapshots p USING (session_id)
      ORDER BY s.created_at, s.session_id
    `)
    .all();
  for (const { session_id: sessionId, persona_id: persona, display_name: name } of sessions) {
    if (!isPrivatePersona(persona) || isPhoneLineSession(database, sessionId)) continue;
    const boundary = lastCleared(database, sessionId);
    conversation.join(sessionId, "archived_session", now);
    if (boundary.clearedAt)
      conversation.clear(sessionId, boundary.throughSequence, boundary.clearedAt);
    if (isWithheld(database, sessionId, boundary)) conversation.withhold(sessionId);
    keepOutPrivateWork(database, sessionId);

    let messages: SessionChatMessage[];
    try {
      messages = readSharedMessages(database, sessionId);
    } catch {
      conversation.withhold(sessionId);
      unreadable.push(sessionId);
      continue;
    }
    if (messages.length > 0)
      archive(
        database,
        pointers,
        { sessionId, assistantName: name?.trim() || "Overseer" },
        messages,
        readRecaps(database, sessionId, boundary),
        now,
      );
  }
  return unreadable;
}
