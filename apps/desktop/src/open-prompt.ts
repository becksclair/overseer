import { isDaemonApprovalId, type EventEnvelope } from "@overseer/protocol";

export type OpenPrompt = Extract<EventEnvelope, { type: "TaskQuestion" | "TaskApprovalRequired" }>;

const requestId = (prompt: OpenPrompt) =>
  prompt.type === "TaskQuestion" ? prompt.payload.questionId : prompt.payload.approvalId;

/**
 * The question or approval of these events of one leg that still waits for the owner. Like for the
 * daemon, progress of the same request does not answer it.
 */
export function openPrompt(
  events: readonly EventEnvelope[],
  answeredId?: string,
): OpenPrompt | undefined {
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
      case "TaskAccepted":
      case "TaskCompleted":
      case "TaskFailed":
      case "TaskCancelled":
        if (open?.taskId === event.taskId) open = undefined;
        break;
    }
  }
  return open && requestId(open) === answeredId ? undefined : open;
}

const KEY = "overseer.desktop.answered";
/**
 * The question or approval that this computer answered last. No event says so, and the app can be
 * closed before the work goes on.
 */
export const createLastAnswer = (storage: Pick<Storage, "getItem" | "setItem">) => ({
  get: () => storage.getItem(KEY) ?? undefined,
  set(id: string) {
    try {
      storage.setItem(KEY, id);
    } catch (error) {
      // The storage is full. The daemon does not take a second answer either.
      console.error("The answer could not be noted", error);
    }
  },
});
