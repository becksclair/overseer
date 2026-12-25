import { isDaemonApprovalId, type EventEnvelope } from "@overseer/protocol";

export type OpenPrompt = Extract<EventEnvelope, { type: "TaskQuestion" | "TaskApprovalRequired" }>;

/** The question or approval of these events of one leg that still waits for the owner. */
export function openPrompt(events: readonly EventEnvelope[]): OpenPrompt | undefined {
  let open: OpenPrompt | undefined;
  for (const event of events) {
    switch (event.type) {
      case "TaskQuestion":
        open = event;
        break;
      case "TaskApprovalRequired":
        // The daemon sends its own approvals as cards.
        if (!isDaemonApprovalId(event.payload.approvalId)) open = event;
        break;
      // Work only goes on after the answer.
      case "TaskProgress":
      case "TaskCompleted":
      case "TaskFailed":
      case "TaskCancelled":
        if (open?.taskId === event.taskId) open = undefined;
        break;
    }
  }
  return open;
}
