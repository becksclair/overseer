import { Database } from "bun:sqlite";
import {
  parseEventEnvelope,
  type EventEnvelope,
  type SessionChatMessage,
  type SessionOwner,
} from "@overseer/protocol";

export type PendingTaskRequest = {
  requestId: string;
  kind: "question" | "approval";
};

function latestEventSql(types: EventEnvelope["type"][], byTask: boolean) {
  const index = byTask ? "session_events_task_projection" : "session_events_type";
  const task = byTask ? "AND json_extract(envelope_json, '$.taskId') = ?2" : "";
  const candidates = types.map(
    (type) => `SELECT max(sequence) AS last FROM session_events INDEXED BY ${index}
      WHERE session_id = ?1 AND event_type = '${type}' ${task}`,
  );
  return `SELECT envelope_json FROM session_events
    WHERE session_id = ?1 AND sequence = (SELECT max(last) FROM (${candidates.join(" UNION ALL ")}))`;
}

const OWNER_EVENT_SQL = latestEventSql(["SessionReady", "SessionOwnerChanged"], false);
// A new command can reuse a task ID. Its acceptance supersedes the previous command's prompt.
const PENDING_REQUEST_EVENT_SQL = latestEventSql(
  ["TaskAccepted", "TaskQuestion", "TaskApprovalRequired"],
  true,
);

function latestEvent(database: Database, sessionId: string, taskId?: string): EventEnvelope | null {
  type Row = { envelope_json: string };
  const latest =
    taskId === undefined
      ? database.query<Row, [string]>(OWNER_EVENT_SQL).get(sessionId)
      : database.query<Row, [string, string]>(PENDING_REQUEST_EVENT_SQL).get(sessionId, taskId);
  return latest ? parseEventEnvelope(JSON.parse(latest.envelope_json)) : null;
}

/** The event that set the current owner, so a handoff away and back is told apart. */
export function latestSessionOwnerEventId(database: Database, sessionId: string): string | null {
  return latestEvent(database, sessionId)?.eventId ?? null;
}

/**
 * Whether the owner set by that event still holds the session. A client that reconnects reports
 * ready again, which changes nothing. Handing the session away and back is a new owner.
 */
export function ownsSessionSince(
  database: Database,
  sessionId: string,
  ownerEventId: string | null,
): boolean {
  if (ownerEventId === null) return latestSessionOwnerEventId(database, sessionId) === null;
  return (
    database
      .query<{ held: number }, [string, string]>(
        `SELECT 1 AS held FROM session_events AS taken
        WHERE taken.event_id = ?2 AND taken.session_id = ?1 AND NOT EXISTS (
          SELECT 1 FROM session_events INDEXED BY session_events_type
          WHERE session_id = ?1 AND event_type IN ('SessionReady', 'SessionOwnerChanged')
            AND sequence > taken.sequence
            AND envelope_json ->> '$.payload.owner' IS NOT taken.envelope_json ->> '$.payload.owner'
        )`,
      )
      .get(sessionId, ownerEventId) !== null
  );
}

export function latestSessionOwner(database: Database, sessionId: string): SessionOwner | null {
  const event = latestEvent(database, sessionId);
  if (!event || (event.type !== "SessionReady" && event.type !== "SessionOwnerChanged"))
    return null;
  return event.payload.owner;
}

export function pendingTaskRequest(
  database: Database,
  sessionId: string,
  taskId: string,
):
  | (PendingTaskRequest & {
      event: Extract<EventEnvelope, { type: "TaskQuestion" | "TaskApprovalRequired" }>;
    })
  | null {
  const event = latestEvent(database, sessionId, taskId);
  if (!event) return null;
  if (event.type === "TaskQuestion")
    return { event, requestId: event.payload.questionId, kind: "question" };
  if (event.type === "TaskApprovalRequired")
    return { event, requestId: event.payload.approvalId, kind: "approval" };
  return null;
}

/** The answer to a request of the operator. One that it refused is none. */
export const answerTo = (
  database: Database,
  sessionId: string,
  taskId: string,
  requestId: string,
) =>
  database
    .query<{ command_id: string }, [string, string, string]>(`
      SELECT command_id FROM operator_actions
      WHERE session_id = ? AND task_id = ? AND request_id = ? AND state != 'failed' LIMIT 1
    `)
    .get(sessionId, taskId, requestId);

/** The question or approval a task still waits on. */
export function openTaskRequest(database: Database, sessionId: string, taskId: string) {
  const request = pendingTaskRequest(database, sessionId, taskId);
  return request && !answerTo(database, sessionId, taskId, request.requestId) ? request : null;
}

const CHAT_MESSAGE_EVENT_TYPES = [
  "UserTurnFinal",
  "AssistantTurnFinal",
  "TaskAccepted",
  "TaskProgress",
  "TaskDisplay",
  "TaskQuestion",
  "TaskApprovalRequired",
  "TaskCompleted",
  "TaskCancelled",
  "TaskFailed",
  "SessionError",
] as const;

/** Every event that a chat shows something of, for a query. */
export const CHAT_MESSAGE_EVENT_SQL = CHAT_MESSAGE_EVENT_TYPES.map((type) => `'${type}'`).join(
  ", ",
);

export const isChatEvent = (type: EventEnvelope["type"]) =>
  (CHAT_MESSAGE_EVENT_TYPES as readonly string[]).includes(type);

/**
 * Projects persisted session events into user and assistant chat messages, matching chat-events.ts.
 * Starting later is safe from the acceptance of every task that ends in the range.
 */
export function projectSessionChatMessages(
  database: Database,
  sessionId: string,
  beforeSequence: number | null = null,
  fromSequence = 1,
): SessionChatMessage[] {
  const params: Array<string | number> = [
    sessionId,
    fromSequence,
    beforeSequence ?? Number.MAX_SAFE_INTEGER,
  ];
  const rows = database
    .query<{ envelope_json: string }, Array<string | number>>(`
      SELECT envelope_json
      FROM session_events
      WHERE session_id = ?
        AND event_type IN (${CHAT_MESSAGE_EVENT_SQL})
        AND (event_type != 'TaskProgress' OR json_extract(envelope_json, '$.payload.started') = 1)
        AND sequence >= ? AND sequence < ?
      ORDER BY sequence
    `)
    .all(...params);

  let activeTaskId: string | undefined;
  const replies = new Map<string, string[]>();
  const messages: SessionChatMessage[] = [];

  const finishTask = (taskId?: string) => {
    if (!taskId) return;
    if (activeTaskId === taskId) activeTaskId = undefined;
    replies.delete(taskId);
  };

  for (const row of rows) {
    const event = parseEventEnvelope(JSON.parse(row.envelope_json));
    if (event.type === "TaskAccepted" && !event.payload.queued) activeTaskId = event.taskId;
    else if (event.type === "TaskProgress" && event.payload.started) activeTaskId = event.taskId;

    switch (event.type) {
      case "UserTurnFinal": {
        const text = event.payload.text.trim();
        if (text)
          messages.push({
            id: event.eventId,
            sequence: event.sequence,
            role: "user",
            text,
            createdAt: event.createdAt,
          });
        break;
      }
      case "TaskAccepted": {
        const submission = event.payload.submission;
        if (!submission) break;
        const trimmed = submission.text.trim();
        const attachments = submission.attachments
          .map((item) => item.filename.trim())
          .filter(Boolean);
        const text = trimmed || attachments.join(", ");
        if (text)
          messages.push({
            id: `${event.eventId}:submission`,
            sequence: event.sequence,
            role: "user",
            text,
            createdAt: event.createdAt,
          });
        break;
      }
      case "AssistantTurnFinal": {
        const taskId = event.taskId ?? (event.source === "operator" ? activeTaskId : undefined);
        // A reply that was all for the voice says nothing here.
        if (taskId && event.payload.text) {
          const parts = replies.get(taskId);
          if (parts) parts.push(event.payload.text);
          else replies.set(taskId, [event.payload.text]);
        }
        if (event.payload.displayed) break;
        const text = event.payload.text.trim();
        if (text)
          messages.push({
            id: event.eventId,
            sequence: event.sequence,
            role: "assistant",
            text,
            createdAt: event.createdAt,
          });
        break;
      }
      case "TaskDisplay": {
        const trimmed = event.payload.text.trim();
        const assets = event.payload.assets.map((item) => item.title.trim()).filter(Boolean);
        const text = trimmed || assets.join(", ");
        if (text)
          messages.push({
            id: event.eventId,
            sequence: event.sequence,
            role: "assistant",
            text,
            createdAt: event.createdAt,
          });
        break;
      }
      case "TaskQuestion":
      case "TaskApprovalRequired": {
        const text = event.payload.prompt.trim();
        if (text)
          messages.push({
            id: event.eventId,
            sequence: event.sequence,
            role: "assistant",
            text,
            createdAt: event.createdAt,
          });
        break;
      }
      case "TaskCompleted": {
        const reply = event.taskId ? replies.get(event.taskId) : undefined;
        const rawSummary = event.payload.summary;
        const summary = rawSummary?.trim();
        const alreadySpoken =
          rawSummary !== undefined &&
          (reply?.includes(rawSummary) || rawSummary === reply?.join("\n\n"));
        finishTask(event.taskId);
        if (summary && !alreadySpoken)
          messages.push({
            id: event.eventId,
            sequence: event.sequence,
            role: "assistant",
            text: summary,
            createdAt: event.createdAt,
          });
        break;
      }
      case "TaskCancelled":
      case "TaskFailed":
        finishTask(event.taskId);
        break;
      case "SessionError":
        if (event.taskId) replies.delete(event.taskId);
        break;
      default:
        break;
    }
  }

  return messages;
}
