import { voiceWorkStatusLabel, type VoiceWorkStatus, type EventEnvelope } from "@overseer/protocol";
import { activeSubagent, type ChatTimelineRow } from "./chat/model";

/**
 * The task this event gives the operator to: work accepted to run now, or a held request once it
 * was sent to T3 Code.
 */
export function operatorTask(event: EventEnvelope): string | undefined {
  if (event.type === "TaskAccepted" && !event.payload.queued) return event.taskId;
  if (event.type === "TaskProgress" && event.payload.started) return event.taskId;
}

/**
 * The requests a session holds until T3 Code answers, oldest first. They do not hold the
 * operator, so they never block new work; each stays cancellable until it starts.
 */
export function createHeldTasks() {
  const held: string[] = [];
  return {
    /** Tracks one event, and returns the held task it started, if it started one. */
    apply(event: EventEnvelope): string | undefined {
      const taskId = event.taskId;
      if (taskId === undefined) return;
      if (event.type === "TaskAccepted") {
        if (event.payload.queued && !held.includes(taskId)) held.push(taskId);
        return;
      }
      const index = held.indexOf(taskId);
      if (index < 0) return;
      const started = operatorTask(event) === taskId;
      const ended =
        event.type === "TaskCompleted" ||
        event.type === "TaskFailed" ||
        event.type === "TaskCancelled";
      if (started || ended) held.splice(index, 1);
      return started ? taskId : undefined;
    },
    /** The task Stop cancels: the running one, otherwise the newest held request. */
    stopTarget: (running: string | undefined) => running ?? held.at(-1),
    clear: () => void held.splice(0),
  };
}

/** The same persisted event produces the same rows during live delivery and replay. */
export function createChatProjection() {
  let activeTaskId: string | undefined;
  const captions = new Map<string, string>();
  const replies = new Map<string, string[]>();
  const activeChildren = new Map<string, Map<string, ChatTimelineRow>>();
  function finishTask(taskId?: string): ChatTimelineRow[] {
    if (!taskId) return [];
    if (activeTaskId === taskId) {
      activeTaskId = undefined;
      captions.clear();
    }
    replies.delete(taskId);
    const children = activeChildren.get(taskId);
    activeChildren.delete(taskId);
    const final: ChatTimelineRow[] = [];
    for (const row of children?.values() ?? []) final.push({ ...row, parentEnded: true });
    return final;
  }

  function rows(event: EventEnvelope): ChatTimelineRow[] {
    const started = operatorTask(event);
    if (started && started !== activeTaskId) {
      captions.clear();
      activeTaskId = started;
    }
    const key = { id: event.eventId, taskId: event.taskId, createdAt: event.createdAt };
    const activity = (text: string): ChatTimelineRow => ({ ...key, role: "activity", text });
    switch (event.type) {
      case "UserTurnFinal":
        return [{ ...key, role: "user", text: event.payload.text }];
      case "AssistantTurnFinal": {
        const taskId = event.taskId ?? (event.source === "operator" ? activeTaskId : undefined);
        if (taskId) {
          const parts = replies.get(taskId);
          if (parts) parts.push(event.payload.text);
          else replies.set(taskId, [event.payload.text]);
        }
        if (event.payload.displayed) return [];
        return [{ ...key, taskId, role: "assistant", text: event.payload.text }];
      }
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
        const { itemId, activity: caption } = event.payload;
        if (itemId && event.taskId && event.taskId === activeTaskId) {
          if (caption === null) captions.delete(itemId);
          else if (caption) captions.set(itemId, caption);
        }
        if (caption === null) return [];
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
        const summary = event.payload.summary;
        const completion: ChatTimelineRow =
          summary && !reply?.includes(summary) && summary !== reply?.join("\n\n")
            ? { ...key, role: "assistant", text: summary }
            : activity("Completed");
        return [...finishTask(event.taskId), completion];
      }
      case "TaskCancelled":
        return [...finishTask(event.taskId), activity(event.payload.reason || "Cancelled")];
      case "TaskFailed":
        return [
          ...finishTask(event.taskId),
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
    caption(taskId?: string) {
      return taskId && activeTaskId === taskId ? [...captions.values()].at(-1) : undefined;
    },
    clear() {
      captions.clear();
      activeTaskId = undefined;
      replies.clear();
      activeChildren.clear();
    },
  };
}

/** The task stream carries captions. Voice delivery can also report a question or outcome. */
export function mountWorkStatus(
  element: HTMLElement,
  onChange?: (text: string, busy: boolean) => void,
) {
  let status: VoiceWorkStatus | undefined;
  let task: string | undefined;
  let label: string | undefined;

  function render() {
    const current = !task || status?.taskId === task ? status : undefined;
    const pending = current?.kind === "accepted" || current?.kind === "progress";
    const busy = !!label && (!current || pending);
    const text = busy ? label! : pending ? "" : voiceWorkStatusLabel(current);
    if (element.textContent === text && element.classList.contains("work-wave") === busy) return;
    element.hidden = !text;
    element.classList.toggle("work-wave", busy);
    const span = document.createElement("span");
    span.textContent = text;
    element.replaceChildren(span);
    onChange?.(text, busy);
  }
  return {
    onStatus(next: VoiceWorkStatus | undefined) {
      status = next;
      render();
    },
    setTask(id: string | undefined, next: string | undefined) {
      task = id;
      label = next;
      render();
    },
    clear() {
      task = label = status = undefined;
      render();
    },
  };
}
