import {
  callQuestionTurnId,
  eventCardId,
  ownerMessageEventId,
  voiceTurnLeg,
  voiceWorkStatusLabel,
  type VoiceWorkStatus,
  type EventEnvelope,
} from "@overseer/protocol";
import { activeSubagent, type ChatTimelineRow, isMessage } from "./chat/model";
import { renderHaloWorkLabel, usesHaloWorkLabel } from "./halo-work-label.ts";

/**
 * The task this event gives the operator to: work accepted to run now, or a held request once it
 * was sent to T3 Code.
 */
export function operatorTask(event: EventEnvelope): string | undefined {
  if (event.type === "TaskAccepted" && !event.payload.queued) return event.taskId;
  if (event.type === "TaskProgress" && event.payload.started) return event.taskId;
}

/** A request that waits, and how it begins. */
export type HeldTask = {
  /** The particular file whose progress is shown. */
  uploading?: string;
  progress?: string;
  taskId: string;
  title: string;
  /** It is being cancelled. */
  isEnding?: boolean;
  /** This device could not store its files, so they do not survive closing the app. */
  isLosingFiles?: boolean;
  /** Files omitted from an otherwise successful save. */
  unstoredFiles?: string[];
};

/**
 * The requests a session holds until T3 Code answers or their turn comes, oldest first. They do
 * not hold the operator, so they never block new work; each stays cancellable until it starts.
 */
export function createHeldTasks() {
  const held: HeldTask[] = [];
  const position = (taskId: string) => held.findIndex((task) => task.taskId === taskId);
  return {
    /** Tracks one event, and returns the held task it started, if it started one. */
    apply(event: EventEnvelope): string | undefined {
      const taskId = event.taskId;
      if (taskId === undefined) return;
      if (event.type === "TaskAccepted") {
        // An event that waits for its turn is no message of the owner's.
        if (event.payload.queued && !event.payload.wake && position(taskId) < 0)
          held.push({ taskId, title: event.payload.title ?? "Message" });
        return;
      }
      const index = position(taskId);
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
    stopTarget: (running: string | undefined): string | undefined => running ?? held.at(-1)?.taskId,
    list: (): readonly HeldTask[] => held,
    /** Adds what already waited when this client connected. */
    restore(tasks: readonly HeldTask[]) {
      for (const task of tasks) if (position(task.taskId) < 0) held.push(task);
    },
    clear: () => void held.splice(0),
  };
}

const CALL_QUESTION_ID = ownerMessageEventId(callQuestionTurnId(""));

/** How the daemon headed these questions while the heading was also a mark for the models. */
const OLD_CALL_QUESTION = /^(\[URGENT\] )?(\[External call|Phone errand question)/;

/** What the daemon wrote about a call. The assistant did not say it. */
function callReport(eventId: string, text: string) {
  const end = text.indexOf("\n");
  if (end < 0 || !eventId.startsWith(CALL_QUESTION_ID))
    return { speaker: "Call report", text, verbatim: true as const };
  const heading = text.slice(0, end);
  if (!OLD_CALL_QUESTION.test(heading))
    return {
      speaker: heading.replace(/:$/, ""),
      text: text.slice(end + 1),
      verbatim: true as const,
    };
  // Of the older heading for the models, only the urgency and the name are left: "… (Name):".
  const name = text.indexOf(" (");
  const question = text.startsWith("[URGENT] ") ? "Urgent question" : "Question";
  return {
    speaker: `${question} about a call${name >= 0 ? text.slice(name, end - 1) : ""}`,
    text: text.slice(end + 1),
    verbatim: true as const,
  };
}

/** A card for the owner went up in a turn that an event began. */
const isCard = ({ eventId }: EventEnvelope) => eventId.startsWith(eventCardId(""));

/** The same persisted event produces the same rows during live delivery and replay. */
export function createChatProjection() {
  let activeTaskId: string | undefined;
  const captions = new Map<string, string>();
  let review: string | undefined;
  const replies = new Map<string, string[]>();
  /** The tasks that showed the owner something, and those that still wait to start. */
  const answered = new Set<string>();
  const waiting = new Set<string>();
  const activeChildren = new Map<string, Map<string, ChatTimelineRow>>();
  /** What the turns that an event began are about, as long as the owner got nothing from them. */
  const quiet = new Map<string, ChatTimelineRow>();
  function finishTask(taskId?: string): ChatTimelineRow[] {
    if (!taskId) return [];
    if (activeTaskId === taskId) {
      activeTaskId = undefined;
      captions.clear();
      review = undefined;
    }
    replies.delete(taskId);
    answered.delete(taskId);
    waiting.delete(taskId);
    const children = activeChildren.get(taskId);
    activeChildren.delete(taskId);
    const final: ChatTimelineRow[] = [];
    for (const row of children?.values() ?? []) final.push({ ...row, parentEnded: true });
    return final;
  }

  /**
   * A turn that an event began is only shown once it has something for the owner: a message, a
   * question, a card or a failure. Then what it is about stands right above that.
   */
  function rows(event: EventEnvelope): ChatTimelineRow[] {
    const made = rowsOf(event);
    const taskId = made.at(-1)?.taskId;
    const wake = taskId === undefined ? undefined : quiet.get(taskId);
    if (!wake) return made;
    const isStopped = event.type === "TaskCancelled" && event.payload.reason;
    if (!isStopped && !isCard(event) && !made.some(isMessage)) return [];
    quiet.delete(taskId!);
    return [{ ...wake, createdAt: event.createdAt }, ...made.filter(({ subagent }) => !subagent)];
  }

  function rowsOf(event: EventEnvelope): ChatTimelineRow[] {
    const started = operatorTask(event);
    if (started && started !== activeTaskId) {
      captions.clear();
      review = undefined;
      activeTaskId = started;
    }
    const key = {
      id: event.eventId,
      taskId: event.taskId,
      createdAt: event.createdAt,
      ...(event.objectives?.length && { objectives: event.objectives }),
    };
    const voiceLeg = voiceTurnLeg(event.eventId);
    const spoken = voiceLeg === undefined ? {} : { voiceLeg };
    const activity = (text: string): ChatTimelineRow => ({ ...key, role: "activity", text });
    switch (event.type) {
      case "UserTurnFinal":
        return [{ ...key, ...spoken, role: "user", text: event.payload.text }];
      case "AssistantTurnFinal": {
        // A reply that was all for the voice says nothing here.
        if (!event.payload.text) return [];
        const taskId = event.taskId ?? (event.source === "operator" ? activeTaskId : undefined);
        if (taskId) {
          answered.add(taskId);
          const parts = replies.get(taskId);
          if (parts) parts.push(event.payload.text);
          else replies.set(taskId, [event.payload.text]);
        }
        // The daemon wrote it for this screen, or a TaskDisplay showed it.
        const { text, displayed } = event.payload;
        if (displayed && event.source !== "system") return [];
        return [
          {
            ...key,
            ...spoken,
            taskId,
            role: "assistant",
            text,
            ...(displayed && callReport(event.eventId, text)),
          },
        ];
      }
      case "TaskDisplay":
        if (event.taskId) answered.add(event.taskId);
        return [
          { ...key, role: "assistant", text: event.payload.text, assets: event.payload.assets },
        ];
      case "TaskAccepted": {
        const { submission, queued, wake } = event.payload;
        // That it runs is not said here. The chat shows it while it lasts.
        if (queued && event.taskId) waiting.add(event.taskId);
        if (wake && event.taskId)
          quiet.set(event.taskId, {
            ...key,
            id: event.eventId + ":wake",
            role: "assistant",
            speaker: `Event · ${wake.from}`,
            text: wake.text,
            verbatim: true,
          });
        if (!submission || (!submission.text && !submission.attachments.length)) return [];
        return [
          {
            ...key,
            id: event.eventId + ":submission",
            role: "user",
            typed: true,
            ...(event.payload.repeats && { repeats: event.payload.repeats }),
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
        ];
      }
      case "TaskProgress": {
        const { itemId, activity: caption } = event.payload;
        if (itemId && event.taskId && event.taskId === activeTaskId) {
          review = event.payload.review;
          if (caption === null) captions.delete(itemId);
          else if (caption) captions.set(itemId, caption);
        }
        if (caption === null || event.payload.review) return [];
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
        const wasWaiting = event.taskId !== undefined && waiting.has(event.taskId);
        if (event.payload.started && event.taskId) waiting.delete(event.taskId);
        return [
          {
            ...activity(event.payload.message),
            // A held request was sent. If that is uncertain, the event has another ID and says so.
            ...(event.eventId.startsWith("started:")
              ? { isMark: true as const }
              : ((wasWaiting && !event.payload.started) || isCard(event)) && {
                  isWaiting: true as const,
                }),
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
        const isNew = summary && !reply?.includes(summary) && summary !== reply?.join("\n\n");
        const wasAnswered = event.taskId !== undefined && answered.has(event.taskId);
        const isMark = wasAnswered || event.payload.isSilent;
        const completion: ChatTimelineRow = isNew
          ? { ...key, role: "assistant", text: summary }
          : { ...activity("Completed"), ...(isMark && { isMark: true }) };
        return [...finishTask(event.taskId), { ...completion, endsTask: true }];
      }
      case "TaskCancelled":
        return [
          ...finishTask(event.taskId),
          { ...activity(event.payload.reason || "Cancelled"), endsTask: true },
        ];
      case "TaskFailed": {
        const { message: text, sendAgain } = event.payload;
        return [
          ...finishTask(event.taskId),
          { ...key, role: "error", text, endsTask: true, ...(sendAgain && { sendAgain }) },
        ];
      }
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
      return taskId && activeTaskId === taskId
        ? ([...captions.values()].at(-1) ?? review)
        : undefined;
    },
    clear() {
      captions.clear();
      review = undefined;
      activeTaskId = undefined;
      replies.clear();
      answered.clear();
      waiting.clear();
      activeChildren.clear();
      quiet.clear();
    },
  };
}

/** Long enough to read a caption once it has faded in. */
const CAPTION_HOLD_MS = 900;

export function createCaptionPresenter(show: (label: string | undefined) => void) {
  let voice = false;
  let task: string | undefined;
  let visible: string | undefined;
  let requested: string | undefined;
  let changed = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (id: string | undefined, next: string | undefined, inCall = false) => {
    const sameSurface = voice === inCall;
    voice = inCall;
    if (task === id && requested === next && sameSurface) return;
    clearTimeout(timer);
    const sameTask = id === task;
    task = id;
    requested = next;
    const commit = () => {
      visible = next;
      changed = performance.now();
      show(next);
    };
    if (!sameTask || !sameSurface || !visible || !next || visible === "Thinking") return commit();
    if (next === visible || next === "Thinking") return;
    const delay = CAPTION_HOLD_MS - (performance.now() - changed);
    if (delay > 0) timer = setTimeout(commit, delay);
    else commit();
  };
}

/** Matches the fade-out in voice-orb.css. */
const CAPTION_LEAVE_MS = 180;

/** A caption fades away before the next one appears. Any other message replaces it at once. */
export function renderWorkLabel(element: HTMLElement, text: string, busy: boolean) {
  const shown = element.querySelector<HTMLElement>(".work-caption:not([aria-hidden])");
  const wasBusy = element.classList.contains("work-wave");
  if ((shown?.textContent ?? "") === text && wasBusy === busy) return false;
  element.classList.toggle("work-wave", busy);
  if (usesHaloWorkLabel(element)) {
    renderHaloWorkLabel(element, shown, text, busy, wasBusy);
    return true;
  }

  if (shown && (busy || (wasBusy && !text))) {
    shown.setAttribute("aria-hidden", "true");
    setTimeout(() => shown.remove(), CAPTION_LEAVE_MS);
  } else element.replaceChildren();
  if (!text) return true;

  const caption = document.createElement("span");
  caption.className = "work-caption";
  if (busy) {
    const bars = document.createElement("span");
    bars.className = "work-bars";
    bars.setAttribute("aria-hidden", "true");
    for (let i = 0; i < 5; i++) bars.append(document.createElement("i"));
    caption.append(bars);
  }
  const label = document.createElement("span");
  label.className = "work-label";
  label.textContent = text;
  caption.append(label);
  element.append(caption);
  return true;
}

/** The task stream carries captions. Voice delivery can also report a question or failure. */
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
    const text = busy ? label! : voiceWorkStatusLabel(current);
    if (!renderWorkLabel(element, text, busy)) return;
    if (!busy && current) element.dataset.kind = current.kind;
    else delete element.dataset.kind;
    element.hidden = !text;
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
