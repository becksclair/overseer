import { setSystemTime } from "bun:test";
import { DEFAULT_VOICE_SETTINGS, type SourceLabel } from "@overseer/protocol";
import {
  createContextPointerToolBinding,
  createSqliteContextPointerResolvers,
} from "./context-pointer-peek.ts";
import type { EventDraft, Ledger } from "./ledger.ts";
import { hasSourceLabels } from "./source-labels.ts";

let count = 0;
/** An ID that the ledger of an older version, which tests open, cannot have. */
const unique = (name: string) => `new-${name}-${++count}`;

/**
 * Moves the clock on by a millisecond, so that what follows is later. From then on it stands still
 * between calls, until `setSystemTime()` lets it run again.
 */
export const tick = () => void setSystemTime(Date.now() + 1);

/** Starts a session of a persona, on an enrolled phone if one is named. */
export function startSession(
  ledger: Ledger,
  sessionId: string,
  {
    persona = "sky",
    device,
    phoneCall,
  }: { persona?: string; device?: string; phoneCall?: boolean } = {},
): number {
  return ledger.startSessionConnection(
    sessionId,
    "openai",
    device ? "android" : "desktop",
    { ...DEFAULT_VOICE_SETTINGS, persona_id: persona },
    device,
    { phoneCall },
  );
}

export function enrollPhone(ledger: Ledger, deviceId: string) {
  ledger.database
    .query(`
      INSERT INTO android_devices (device_id, display_name, credential_hash, status, created_at)
      VALUES (?, 'Test phone', ?, 'active', ?)
    `)
    .run(deviceId, unique("hash"), new Date().toISOString());
}

export const revokePhone = (ledger: Ledger, deviceId: string) =>
  ledger.database.run("UPDATE android_devices SET status = 'revoked' WHERE device_id = ?", [
    deviceId,
  ]);

export const epochOf = (ledger: Ledger, sessionId: string) =>
  ledger.database
    .query<{ connection_epoch: number }, [string]>(
      "SELECT connection_epoch FROM sessions WHERE session_id = ?",
    )
    .get(sessionId)!.connection_epoch;

type Event = Partial<Omit<EventDraft, "type" | "payload">> & Pick<EventDraft, "type" | "payload">;
export const append = (ledger: Ledger, sessionId: string, event: Event) =>
  ledger.appendEvent(sessionId, epochOf(ledger, sessionId), {
    eventId: unique("event"),
    source: "operator",
    ingestionPolicy: "eligible",
    ...event,
  } as EventDraft);

/** A typed request and its reply. */
export function exchange(
  ledger: Ledger,
  sessionId: string,
  text: string,
  reply: string,
  { at = new Date().toISOString(), privateReply = false } = {},
): string {
  const taskId = unique("task");
  append(ledger, sessionId, {
    type: "TaskAccepted",
    payload: { title: text.slice(0, 40), submission: { text, attachments: [] } },
    taskId,
    source: "system",
    createdAt: at,
  });
  append(ledger, sessionId, {
    type: "AssistantTurnFinal",
    payload: { turnId: unique("turn"), text: reply },
    taskId,
    createdAt: at,
    ingestionPolicy: privateReply ? "exclude" : "eligible",
  });
  append(ledger, sessionId, {
    type: "TaskCompleted",
    payload: { summary: reply },
    taskId,
    createdAt: at,
  });
  return taskId;
}

/** Finds out that a task has to stay out of memory, after it was accepted. */
export const excludeTask = (ledger: Ledger, sessionId: string, taskId: string) =>
  append(ledger, sessionId, {
    type: "TaskProgress",
    payload: { message: "Looking" },
    taskId,
    ingestionPolicy: "exclude",
  } as Event);

/** What a ledger of schemas 86 to 95 has in the place of the turns behind each objective. */
export const undoObjectiveTurns = (ledger: Ledger) =>
  ledger.database.exec(`
    CREATE TABLE objective_sources (
      session_id TEXT NOT NULL,
      objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      PRIMARY KEY (session_id, objective_id)
    ) STRICT, WITHOUT ROWID;
    INSERT INTO objective_sources SELECT DISTINCT session_id, objective_id FROM objective_turns;
    DROP TABLE objective_turns;
  `);

const command = (ledger: Ledger, sessionId: string) => ({
  protocolVersion: 1,
  sessionId,
  provider: "openai",
  connectionEpoch: epochOf(ledger, sessionId),
  eventId: unique("command-event"),
  commandId: unique("command"),
  source: "desktop",
  ingestionPolicy: "eligible",
  createdAt: new Date().toISOString(),
});

export function reset(ledger: Ledger, sessionId: string) {
  const { threadGeneration, contextEpoch } = ledger.operatorGeneration(sessionId)!;
  ledger.commitSessionReset({
    ...command(ledger, sessionId),
    type: "SessionReset",
    payload: { expectedThreadGeneration: threadGeneration, expectedContextEpoch: contextEpoch },
  });
}

/** Freezes the session, or everything, for deletion. The returned call completes it. */
export function beginDeletion(ledger: Ledger, anchor: string, target?: string): () => void {
  const actor = "desktop-client";
  const scope = target ? { kind: "session" as const, sessionId: target } : { kind: "all" as const };
  const { confirmationToken } = ledger.createDeletionPreview(actor, { scope });
  const { operation } = ledger.prepareDeletion(
    {
      ...command(ledger, anchor),
      ...(target
        ? { type: "HistoryDeleteSession", payload: { targetSessionId: target, confirmationToken } }
        : { type: "HistoryDeleteAll", payload: { confirmationToken } }),
    },
    actor,
  );
  return () => void ledger.finalizeDeletion(operation.deletionOperationId);
}

export function saveCall(
  ledger: Ledger,
  sessionId: string,
  topic: string,
  options: {
    summary?: string;
    trusted?: boolean;
    at?: string;
    /** Null for what is kept out of memory. Missing for a call from before labels. */
    sources?: readonly SourceLabel[] | null;
  } = {},
) {
  const at = options.at ?? new Date().toISOString();
  const pointer = ledger.contextPointers.upsertPointer({
    parentSessionId: sessionId,
    kind: "episode",
    refId: unique("episode"),
    title: topic,
    summary: options.summary ?? `They talked about the ${topic}.`,
    topics: [topic],
    state: "completed",
    trust: options.trusted === false ? "untrusted_external" : "owner_memory",
    createdAt: at,
    now: at,
  });
  // A ledger that did not move has no labels.
  if (!hasSourceLabels(ledger.database)) return pointer;
  // Writing a recap that nothing is linked to says that it is unknown. An old one says nothing.
  ledger.database
    .query("UPDATE context_pointers SET sources = ? WHERE pointer_id = ?")
    .run(options.sources === undefined ? null : JSON.stringify(options.sources), pointer.pointerId);
  return ledger.contextPointers.getPointer(pointer.pointerId)!;
}

/** The two tools of the Brain, as a session has them. */
export function pointerTools(ledger: Ledger, sessionId: string, isPhoneCallSession = false) {
  const binding = createContextPointerToolBinding({
    store: ledger.contextPointers,
    currentSessionId: sessionId,
    trustTier: "owner",
    isPhoneCallSession,
    resolvers: createSqliteContextPointerResolvers({
      database: ledger.database,
      subagents: ledger.subagents,
      routineTranscripts: ledger.routineTranscripts,
    }),
  });
  const invoke = (name: string, args: object) => binding.invoke(name, args, { toolCallId: name });
  return {
    peek: (pointerId: string, focus?: string, from?: number) =>
      invoke("peek_context", {
        pointerId,
        ...(focus !== undefined && { focus }),
        ...(from !== undefined && { from }),
      }),
    search: (query: string) => invoke("search_pointers", { query }),
  };
}

/** Records something in the thread of a session. */
export const recordInThread = (ledger: Ledger, sessionId: string, kind: string, payload: object) =>
  ledger.database.run(
    `INSERT INTO brain_transcript_entries
       SELECT ?1, 1, coalesce(max(sequence), 0) + 1, ?2, ?3, NULL, NULL, ?4
       FROM brain_transcript_entries WHERE voice_session_id = ?1`,
    [sessionId, kind, JSON.stringify(payload), new Date().toISOString()],
  );

/** Records that the thread of a session was sent this request, and how it got there, if it did. */
export function sendRequest(
  ledger: Ledger,
  sessionId: string,
  taskId: string,
  text: string,
  arrived: "in a run" | "by a recovery" | false = "in a run",
) {
  // The receipt of its command does not matter here.
  ledger.database.run("PRAGMA foreign_keys = OFF");
  ledger.database.run(
    `INSERT INTO task_dispatches (command_id, session_id, task_id, connection_epoch, instruction,
       state, created_at, updated_at) VALUES (?1, ?2, ?1, 1, ?3, 'completed', ?4, ?4)`,
    [taskId, sessionId, text, new Date().toISOString()],
  );
  ledger.database.run("PRAGMA foreign_keys = ON");
  const prompt = {
    commandId: taskId,
    message: { role: "user", content: [{ type: "text", text }] },
  };
  recordInThread(ledger, sessionId, "admission", prompt);
  if (arrived === "in a run") recordInThread(ledger, sessionId, "message", prompt);
  if (arrived === "by a recovery")
    recordInThread(ledger, sessionId, "interrupted", { messages: [prompt] });
}

/** Ways to have no voice for new conversations, and so no language: a statement for each. */
export const WITHOUT_VOICE = [
  [
    "a voice that is gone",
    "UPDATE voice_settings_defaults SET settings_json = json_set(settings_json, '$.persona_id', 'gone')",
  ],
  ["no settings", "DELETE FROM voice_settings_defaults"],
] as const;
