import { Database } from "bun:sqlite";
import {
  parseEventEnvelope,
  type EventEnvelope,
  type SessionChatMessage,
  type SessionOwner,
} from "@overseer/protocol";

type ProjectionEventRow = {
  envelope_json: string;
  sequence: number;
};

export type PendingTaskRequest = {
  requestId: string;
  kind: "question" | "approval";
};

const OWNER_EVENT_TYPES = ["SessionReady", "SessionOwnerChanged"] as const;
// A new command can reuse a task ID. Its acceptance supersedes the previous command's prompt.
const PENDING_REQUEST_EVENT_TYPES = [
  "TaskAccepted",
  "TaskQuestion",
  "TaskApprovalRequired",
] as const;

function latestEvent(
  database: Database,
  sessionId: string,
  eventTypes: readonly string[],
  taskId?: string,
): EventEnvelope | null {
  let latest: ProjectionEventRow | null = null;
  for (const eventType of eventTypes) {
    const taskClause =
      taskId === undefined ? "" : "AND json_extract(envelope_json, '$.taskId') = ?";
    const indexName =
      taskId === undefined ? "session_events_type" : "session_events_task_projection";
    const parameters =
      taskId === undefined ? [sessionId, eventType] : [sessionId, eventType, taskId];
    const row = database
      .query<ProjectionEventRow, string[]>(`
      SELECT envelope_json, sequence
      FROM session_events INDEXED BY ${indexName}
      WHERE session_id = ?
        AND event_type = ?
        ${taskClause}
      ORDER BY sequence DESC
      LIMIT 1
    `)
      .get(...parameters);
    if (row && (latest === null || row.sequence > latest.sequence)) latest = row;
  }
  return latest ? parseEventEnvelope(JSON.parse(latest.envelope_json)) : null;
}

/** The event that set the current owner, so a handoff away and back is told apart. */
export function latestSessionOwnerEventId(database: Database, sessionId: string): string | null {
  return latestEvent(database, sessionId, OWNER_EVENT_TYPES)?.eventId ?? null;
}

export function latestSessionOwner(database: Database, sessionId: string): SessionOwner | null {
  const event = latestEvent(database, sessionId, OWNER_EVENT_TYPES);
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
  const event = latestEvent(database, sessionId, PENDING_REQUEST_EVENT_TYPES, taskId);
  if (!event) return null;
  if (event.type === "TaskQuestion")
    return { event, requestId: event.payload.questionId, kind: "question" };
  if (event.type === "TaskApprovalRequired")
    return { event, requestId: event.payload.approvalId, kind: "approval" };
  return null;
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

const CHAT_MESSAGE_EVENT_SQL = CHAT_MESSAGE_EVENT_TYPES.map((type) => `'${type}'`).join(", ");

/** Projects persisted session events into user and assistant chat messages, matching chat-events.ts. */
export function projectSessionChatMessages(
  database: Database,
  sessionId: string,
  beforeSequence: number | null = null,
): SessionChatMessage[] {
  const sequenceClause = beforeSequence === null ? "" : "AND sequence < ?";
  const params: Array<string | number> =
    beforeSequence === null ? [sessionId] : [sessionId, beforeSequence];
  const rows = database
    .query<{ envelope_json: string }, Array<string | number>>(`
      SELECT envelope_json
      FROM session_events
      WHERE session_id = ?
        AND event_type IN (${CHAT_MESSAGE_EVENT_SQL})
        AND (event_type != 'TaskProgress' OR json_extract(envelope_json, '$.payload.started') = 1)
        ${sequenceClause}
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
        if (taskId) {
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
