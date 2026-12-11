import { Database } from "bun:sqlite";
import { parseEventEnvelope, type EventEnvelope, type SessionOwner } from "@overseer/protocol";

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
