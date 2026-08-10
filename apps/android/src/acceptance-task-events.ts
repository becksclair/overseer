import type { EventEnvelope } from "@overseer/protocol";

export type AcceptanceTaskEventType =
  | "TaskAccepted"
  | "TaskProgress"
  | "TaskQuestion"
  | "TaskApprovalRequired"
  | "TaskArtifact"
  | "TaskCompleted"
  | "TaskFailed"
  | "TaskCancelled";

export type AcceptanceTaskEvent = {
  type: AcceptanceTaskEventType;
  taskId: string;
  sequence: number;
};

const TASK_EVENT_TYPES = new Set<AcceptanceTaskEventType>([
  "TaskAccepted",
  "TaskProgress",
  "TaskQuestion",
  "TaskApprovalRequired",
  "TaskArtifact",
  "TaskCompleted",
  "TaskFailed",
  "TaskCancelled",
]);

export class AcceptanceTaskEventProjection {
  #events: AcceptanceTaskEvent[] = [];
  #sequences = new Set<number>();

  clearForNewVoiceSession(): void {
    this.#events = [];
    this.#sequences.clear();
  }

  record(event: Pick<EventEnvelope, "type" | "taskId" | "sequence">): void {
    if (!TASK_EVENT_TYPES.has(event.type as AcceptanceTaskEventType) || !event.taskId) return;
    if (this.#sequences.has(event.sequence)) return;
    this.#sequences.add(event.sequence);
    this.#events.push({
      type: event.type as AcceptanceTaskEventType,
      taskId: event.taskId,
      sequence: event.sequence,
    });
  }

  snapshot(): AcceptanceTaskEvent[] {
    return this.#events.map((event) => ({ ...event }));
  }
}
