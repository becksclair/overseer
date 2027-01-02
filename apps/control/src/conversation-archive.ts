import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { areNamed } from "@overseer/protocol";
import {
  CONTEXT_POINTER_MAX_SUMMARY_CHARS,
  CONTEXT_POINTER_MAX_TITLE_CHARS,
  ContextPointerStore,
  scrubOwnerPointerText,
} from "./context-pointers.ts";
import { resumeAfterLookup } from "./after-lookup.ts";
import { releaseCalls } from "./call-records.ts";
import { REDACTED_PLACEHOLDER } from "./personal-data-scrubber.ts";
import { endedSentence, type CallEpisodeSummary } from "./call-episodes.ts";
import { endedSince } from "./ended-work.ts";
import { readSharedMessages, type SharedMessage } from "./conversation-history.ts";
import { inOneTransaction, withdrawPointer } from "./leg-reads.ts";
import {
  createConversationTables,
  EVENT_TASK,
  hasMainConversation,
  isKeptLeg,
  isPrivateWork,
  MainConversation,
  purgeArchivedTranscripts,
  settleSource,
  tableExists,
} from "./main-conversation.ts";
import { forgetInObjectives } from "./objective-store.ts";
import {
  LATER_WORDS_NOT_SHOWN,
  recordedSources,
  recordSources,
  REPLY_NOT_SHOWN,
} from "./source-labels.ts";

type Recap = Pick<CallEpisodeSummary, "episodeId" | "endedAt" | "summary" | "openLoops" | "topics">;
type Archive = { recaps: Recap[]; messages: SharedMessage[] };

const listOf = (json: string): string[] => {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
};

/** Newest first. A call that began before the Reset belongs to what was cleared. */
function readSharedRecaps(database: Database, sessionId: string, endedBy: string): Recap[] {
  if (!tableExists(database, "call_episode_summaries")) return [];
  return database
    .query<
      Pick<Recap, "episodeId" | "endedAt" | "summary"> & {
        open_loops_json: string;
        topics_json: string;
      },
      [string, string]
    >(`
      SELECT e.episode_id AS episodeId, e.ended_at AS endedAt, e.summary, e.open_loops_json, e.topics_json FROM call_episode_summaries e
      JOIN conversation_legs leg ON leg.session_id = e.voice_session_id
      WHERE e.voice_session_id = ? AND e.ended_at <= ?
        AND leg.withheld = 0 AND e.started_at > leg.cleared_at
        AND NOT ${isPrivateWork(database, "e.voice_session_id", "'episode'", "e.episode_id")}
      ORDER BY e.ended_at DESC
    `)
    .all(sessionId, endedBy)
    .map(({ open_loops_json, topics_json, ...recap }) =>
      Object.assign(recap, { openLoops: listOf(open_loops_json), topics: listOf(topics_json) }),
    );
}

/** What a session holds from before the move. What came later is read through its own pointers. */
type ArchivedLeg = { sessionId: string; through: number; endedBy: string };

const findArchivedLeg = (database: Database, sessionId: string) =>
  database
    .query<ArchivedLeg, [string]>(`
      SELECT session_id AS sessionId, archived_through_sequence AS through, joined_at AS endedBy
      FROM conversation_legs WHERE session_id = ? AND archived_through_sequence > 0
    `)
    .get(sessionId);

const readArchive = (
  database: Database,
  { sessionId, through, endedBy }: ArchivedLeg,
): Archive => ({
  recaps: readSharedRecaps(database, sessionId, endedBy),
  messages: readSharedMessages(database, sessionId, through),
});

/** Every text of an archive in reading order. What is searched and what is opened both come from here. */
const passages = ({ recaps, messages }: Archive): { label: string; text: string }[] => [
  ...recaps.flatMap(({ summary, openLoops, topics }) => [
    { label: "Recap", text: summary },
    ...(openLoops.length > 0 ? [{ label: "Open loops", text: openLoops.join("; ") }] : []),
    ...(topics.length > 0 ? [{ label: "Topics", text: topics.join(", ") }] : []),
  ]),
  ...messages.map(({ role, text }) => ({ label: role, text })),
];

/** An archived session as another leg may read it now, whole and without its secrets. */
export function readArchivedText(database: Database, sessionId: string): string | undefined {
  const leg = findArchivedLeg(database, sessionId);
  if (!leg) return undefined;
  const { recaps, messages } = readArchive(database, leg);
  // The stored text has the words, so that they can be found. A reader gets what it may be shown.
  for (const recap of recaps)
    recap.summary += endedSentence(endedSince(database, { sessionId, ...recap }), "en", {
      whole: true,
    });
  for (const message of messages)
    if (message.isHidden) message.text = REPLY_NOT_SHOWN;
    else if (message.laterWordsNotShown) message.text += ` ${LATER_WORDS_NOT_SHOWN}`;
  return scrubOwnerPointerText(
    passages({ recaps, messages })
      .map(({ label, text }) => `${label}: ${text}`)
      .join("\n"),
    { preserveNewlines: true },
  );
}

/**
 * Writes the pointer and the search text of an archived session from what it shares up to its last
 * archived event, and removes both if that is nothing. Belongs in a transaction. Returns false if
 * the events cannot be read. The session is then withheld.
 */
export function writeArchive(database: Database, sessionId: string): boolean {
  const leg = findArchivedLeg(database, sessionId);
  if (!leg) return true;
  const persona = database
    .query<{ name: string | null }, [string]>(`
      SELECT json_extract(snapshot_json, '$.displayName') AS name
      FROM session_persona_snapshots WHERE session_id = ?
    `)
    .get(sessionId);

  const pointers = new ContextPointerStore(database, { ensureSchema: false });
  const existing = pointers.getByRef(sessionId, "archived_session", sessionId);
  // Looking for a transcript reads all of them. Without a pointer there is none.
  if (existing) purgeArchivedTranscripts(database, [sessionId]);
  const remove = () => existing && pointers.deletePointer(existing.pointerId);
  let archive: Archive;
  try {
    archive = readArchive(database, leg);
  } catch {
    remove();
    new MainConversation(database).withhold(sessionId);
    return false;
  }
  const { messages, recaps } = archive;
  // Opening the archive masks these, which neither the pointer nor the search text shows.
  const held = messages.filter((message) => message.isHidden).map((message) => message.id);
  database
    .query("UPDATE conversation_legs SET archived_held_back = ? WHERE session_id = ?")
    .run(held.length > 0 ? sha256(JSON.stringify(held)) : "", sessionId);
  const first = messages[0];
  const last = messages.at(-1);
  if (!first || !last) {
    remove();
    return true;
  }

  // The pointer is listed as it is, so it takes nothing that a model may not be shown.
  const shown = messages.filter((message) => !message.isHidden);
  const opening = shown.find((message) => message.role === "user") ?? shown[0];
  const lastShown = shown.at(-1);
  const [from, to] = [first.createdAt.slice(0, 10), last.createdAt.slice(0, 10)];
  const summary = [
    `Earlier conversation with ${persona?.name?.trim() || "Overseer"}, ${from === to ? from : `${from} to ${to}`}.`,
    ...(recaps.length > 0
      ? recaps.map((recap) => recap.summary)
      : lastShown
        ? [lastShown.text]
        : []),
  ].join(" ");
  pointers.upsertPointer({
    parentSessionId: sessionId,
    kind: "archived_session",
    refId: sessionId,
    title: (opening?.text ?? "Earlier conversation").slice(0, CONTEXT_POINTER_MAX_TITLE_CHARS * 2),
    summary: summary.slice(0, CONTEXT_POINTER_MAX_SUMMARY_CHARS * 2),
    topics: [...new Set(recaps.flatMap((recap) => recap.topics))].slice(0, 24),
    state: "completed",
    // Nothing recorded which outside sources an old reply drew on, so it is read inside a fence.
    trust: "untrusted_external",
    // Later than any Reset before the move. The next one hides it.
    createdAt: leg.endedBy,
    now: last.createdAt,
    ...(existing && { lastTouchedAt: existing.lastTouchedAt }),
  });
  // The pointer has room for the first words and the recaps. A search still finds the rest.
  writeSearchText(database, sessionId, archive);
  return true;
}

/**
 * Earlier versions kept a whole conversation out of memory and from the other devices once a password
 * had been looked up there, until a Reset. Since the owner's decision of 2 January 2027 only the
 * password stays out, so those go on, and what was passed over is caught up on. A conversation that is being deleted stays withheld, and so
 * does one whose archive still cannot be read. Belongs in a transaction.
 */
export function releaseWithheldLegs(database: Database): void {
  if (!hasMainConversation(database)) return;
  for (const { sessionId } of database
    .query<{ sessionId: string }, []>(`
      SELECT leg.session_id AS sessionId FROM conversation_legs leg
      WHERE leg.withheld = 1 AND ${isKeptLeg("leg")}
    `)
    .all()) {
    database.query("UPDATE conversation_legs SET withheld = 0 WHERE session_id = ?").run(sessionId);
    releaseCalls(database, sessionId);
    resumeAfterLookup(database, sessionId);
    writeArchive(database, sessionId);
  }
}

/**
 * Earlier versions also took codes, account numbers and the like out of what they stored of an older
 * conversation. Since the owner's decision of 2 January 2027 it is stored whole, so those are written
 * again. One with an access key has the same mark and comes out as it was. Belongs in a transaction.
 */
export function restoreArchivedWords(database: Database): void {
  if (!hasMainConversation(database)) return;
  for (const { sessionId } of database
    .query<{ sessionId: string }, [string]>(`
      SELECT found.session_id AS sessionId FROM archived_transcripts found
      JOIN conversation_legs leg ON leg.session_id = found.session_id AND leg.withheld = 0
      WHERE archived_transcripts MATCH ?
    `)
    .all(`"${REDACTED_PLACEHOLDER}"`))
    writeArchive(database, sessionId);
}

/** All that the archive shares, as one text. */
const readSearchText = (database: Database, sessionId: string) =>
  database
    .query<{ text: string }, [string]>("SELECT text FROM archived_transcripts WHERE session_id = ?")
    .get(sessionId)?.text;

const writeSearchText = (database: Database, sessionId: string, archive: Archive) =>
  database.query("INSERT INTO archived_transcripts (session_id, text) VALUES (?, ?)").run(
    sessionId,
    scrubOwnerPointerText(
      passages(archive)
        .map(({ text }) => text)
        .join("\n"),
      { preserveNewlines: true },
    ),
  );

/**
 * Creates a lost search table again and fills it from what the archived sessions still share.
 * Belongs in a transaction.
 */
export function restoreArchiveSearch(database: Database): void {
  createConversationTables(database);
  // An archive without a pointer shares nothing.
  for (const leg of database
    .query<ArchivedLeg, []>(`
      SELECT leg.session_id AS sessionId, leg.archived_through_sequence AS through,
        leg.joined_at AS endedBy
      FROM conversation_legs leg JOIN context_pointers cp
        ON cp.parent_session_id = leg.session_id AND cp.ref_id = leg.session_id
          AND cp.kind = 'archived_session'
      WHERE leg.archived_through_sequence > 0 AND leg.withheld = 0
        AND cp.created_at > leg.cleared_at
    `)
    .all()) {
    let archive: Archive;
    try {
      archive = readArchive(database, leg);
    } catch {
      new MainConversation(database).withhold(leg.sessionId);
      continue;
    }
    if (archive.messages.length === 0) continue;
    writeSearchText(database, leg.sessionId, archive);
    // What it shared until now is not known, so writing it again takes back what was read of it.
    database
      .query("UPDATE conversation_legs SET archived_held_back = 'lost' WHERE session_id = ?")
      .run(leg.sessionId);
  }
}

/**
 * Applies a changed ingestion policy to everything written from that event: the work its task
 * contributed to, and the archive of its session. Belongs in the transaction that changes it.
 */
export function settleIngestion(
  database: Database,
  sessionId: string,
  { eventId, taskId }: { eventId?: string; taskId?: string | null },
): void {
  if (eventId) settleSource(database, sessionId, eventId);
  if (taskId) settleSource(database, sessionId, taskId);
  forgetInObjectives(database, sessionId, taskId ?? eventId);

  const isArchived = database
    .query(`
      SELECT 1 FROM conversation_legs leg
      WHERE leg.session_id = ?1 AND (
        EXISTS (SELECT 1 FROM session_events e
          WHERE e.event_id = ?2 AND e.sequence <= leg.archived_through_sequence)
        OR EXISTS (SELECT 1 FROM session_events e INDEXED BY session_events_task_projection
          WHERE e.session_id = ?1 AND e.event_type = 'TaskAccepted' AND ${EVENT_TASK("e")} = ?3
            AND e.sequence <= leg.archived_through_sequence))
    `)
    .get(sessionId, eventId ?? null, taskId ?? null);
  if (isArchived) rewriteArchive(database, sessionId);
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Writes an archive again, and takes back what others have read of it if that changed. */
function rewriteArchive(database: Database, sessionId: string): void {
  const pointers = new ContextPointerStore(database, { ensureSchema: false });
  const read = () => {
    const pointer = pointers.getByRef(sessionId, "archived_session", sessionId);
    const held = database
      .query<{ held: string }, [string]>(
        "SELECT archived_held_back AS held FROM conversation_legs WHERE session_id = ?",
      )
      .get(sessionId)?.held;
    const search = readSearchText(database, sessionId);
    return (
      pointer && {
        id: pointer.pointerId,
        text: JSON.stringify([pointer.title, pointer.summary, search, held]),
      }
    );
  };
  const before = read();
  writeArchive(database, sessionId);
  // It can have been without this already. Then nothing that others have read of it changes.
  if (before && read()?.text !== before.text) withdrawPointer(database, before.id);
}

/** Writes again the archives of the sessions that a query names, of those that share anything. */
function rewriteArchivesOf(database: Database, sessions: string): void {
  for (const { sessionId } of database
    .query<{ sessionId: string }, []>(`
      SELECT session_id AS sessionId FROM conversation_legs
      WHERE archived_through_sequence > 0 AND withheld = 0 AND session_id IN (${sessions})
    `)
    .all())
    rewriteArchive(database, sessionId);
}

/**
 * Schema 87. Takes what was said on a call that had a Reset out of the archives, which quoted it if
 * it was said after the last one. Belongs in a transaction.
 */
export const rewriteClearedArchives = (database: Database) =>
  rewriteArchivesOf(database, "SELECT session_id FROM hindsight_call_limits WHERE cause = 'reset'");

/**
 * Schema 88. Writes again the archives of sessions with words that are kept out. One may quote them
 * still, where it was written before they were labelled so, or before its readers heeded the label.
 * Belongs in a transaction.
 */
export const rewriteKeptOutArchives = (database: Database) =>
  rewriteArchivesOf(
    database,
    `SELECT session_id FROM source_labels WHERE labels = '"kept-out"'
      UNION SELECT session_id FROM hindsight_call_limits WHERE cause <> 'unrecorded'
      UNION SELECT parent_session_id FROM context_pointers
        WHERE kind IN ('episode', 'live_fork') AND sources IS '"kept-out"'`,
  );

/**
 * Records what a task drew on. That decides whether a display leaves the rest of the task to be read,
 * in pointers and in the archive of its session, so they are settled when it becomes known or changes.
 */
export function recordTaskSources(
  database: Database,
  sessionId: string,
  taskId: string,
  added: Parameters<typeof recordSources>[3],
): void {
  inOneTransaction(database, () => {
    const standing = () => {
      const sources = recordedSources(database, sessionId, taskId);
      return areNamed(sources) ? "named" : sources;
    };
    const before = standing();
    recordSources(database, sessionId, taskId, added);
    if (standing() !== before) settleIngestion(database, sessionId, { taskId });
  });
}
