import type { EventEnvelope } from "@overseer/protocol";
import { activeSubagent, type ChatTimelineRow } from "./chat/model";

/** The same persisted event produces the same rows during live delivery and replay. */
export function createChatProjection() {
  const replies = new Map<string, string[]>();
  const activeChildren = new Map<string, Map<string, ChatTimelineRow>>();
  function stopWatchingChildren(taskId?: string): ChatTimelineRow[] {
    if (!taskId) return [];
    const children = activeChildren.get(taskId);
    activeChildren.delete(taskId);
    const final: ChatTimelineRow[] = [];
    for (const row of children?.values() ?? []) final.push({ ...row, parentEnded: true });
    return final;
  }

  function rows(event: EventEnvelope): ChatTimelineRow[] {
    const key = { id: event.eventId, taskId: event.taskId, createdAt: event.createdAt };
    const activity = (text: string): ChatTimelineRow => ({ ...key, role: "activity", text });
    switch (event.type) {
      case "UserTurnFinal":
        return [{ ...key, role: "user", text: event.payload.text }];
      case "AssistantTurnFinal":
        if (event.taskId) {
          const parts = replies.get(event.taskId);
          if (parts) parts.push(event.payload.text);
          else replies.set(event.taskId, [event.payload.text]);
        }
        if (event.payload.displayed) return [];
        return [{ ...key, role: "assistant", text: event.payload.text }];
      case "TaskDisplay":
        return [
          { ...key, role: "assistant", text: event.payload.text, assets: event.payload.assets },
        ];
      case "TaskAccepted": {
        const submission = event.payload.submission;
        const accepted = activity("Started working");
        if (!submission || (!submission.text && !submission.attachments.length)) return [accepted];
        return [
          {
            ...key,
            id: event.eventId + ":submission",
            role: "user",
            text: submission.text,
            assets: submission.attachments.map(({ id, filename: title, mime }) => ({
              id,
              title,
              mime,
              kind: mime.startsWith("image/")
                ? "image"
                : mime.startsWith("audio/")
                  ? "audio"
                  : mime.startsWith("video/")
                    ? "video"
                    : "file",
            })),
          },
          accepted,
        ];
      }
      case "TaskProgress": {
        const child = event.payload.subagent;
        if (child && event.taskId) {
          const row = {
            ...activity(child.title),
            id: `${event.taskId}:subagent:${child.id}`,
            subagent: child,
          };
          let children = activeChildren.get(event.taskId);
          if (activeSubagent(child)) {
            if (!children) {
              children = new Map();
              activeChildren.set(event.taskId, children);
            }
            children.set(child.id, row);
          } else children?.delete(child.id);
          return [row];
        }
        return [
          {
            ...activity(event.payload.message),
            ...(event.payload.itemId ? { id: `${event.taskId}:work:${event.payload.itemId}` } : {}),
            detail: event.payload.detail,
          },
        ];
      }
      case "TaskQuestion":
      case "TaskApprovalRequired":
        return [{ ...key, role: "assistant", text: event.payload.prompt }];
      case "TaskCompleted": {
        const reply = event.taskId ? replies.get(event.taskId) : undefined;
        if (event.taskId) replies.delete(event.taskId);
        const summary = event.payload.summary;
        const completion: ChatTimelineRow =
          summary && !reply?.includes(summary) && summary !== reply?.join("\n\n")
            ? { ...key, role: "assistant", text: summary }
            : activity("Completed");
        return [...stopWatchingChildren(event.taskId), completion];
      }
      case "TaskCancelled":
        if (event.taskId) replies.delete(event.taskId);
        return [
          ...stopWatchingChildren(event.taskId),
          activity(event.payload.reason || "Cancelled"),
        ];
      case "TaskFailed":
        if (event.taskId) replies.delete(event.taskId);
        return [
          ...stopWatchingChildren(event.taskId),
          { ...key, role: "error", text: event.payload.message },
        ];
      case "SessionError":
        if (event.taskId) replies.delete(event.taskId);
        return [{ ...key, role: "error", text: event.payload.message }];
      default:
        return [];
    }
  }
  return {
    rows,
    clear() {
      replies.clear();
      activeChildren.clear();
    },
  };
}
