import type { HeldTask } from "./chat-events.ts";

function status({ isEnding, progress, uploading }: HeldTask) {
  if (isEnding) return "Cancelling";
  if (uploading) return progress ? "Uploading " + progress : "Uploading";
  return progress || "Waiting";
}

/**
 * Lists the messages that wait their turn, each with a button that takes it back. Stop cannot do
 * that while something else is running.
 */
export function createWaitingMessages(
  list: HTMLElement,
  cancel: (taskId: string) => Promise<unknown>,
) {
  let shown = "";
  const labels = new Map<string, HTMLElement>();
  function row(task: HeldTask) {
    const { taskId, title, uploading, isEnding, isLosingFiles, unstoredFiles } = task;
    const item = document.createElement("li");
    const label = document.createElement("span");
    label.className = "waiting-messages__label";
    label.textContent = status(task);
    labels.set(taskId, label);
    const text = document.createElement("bdi");
    text.className = "waiting-messages__text";
    text.textContent = title;
    text.title = title;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Cancel";
    button.disabled = isEnding ?? false;
    button.setAttribute("aria-label", `Cancel waiting message: ${title}`);
    button.addEventListener("click", () => {
      button.disabled = true;
      cancel(taskId).catch(() => {
        button.disabled = false;
      });
    });
    if (uploading && uploading !== title) {
      item.className = "waiting-messages__upload";
      const file = document.createElement("bdi");
      file.className = "waiting-messages__file";
      file.textContent = file.title = uploading;
      item.append(text, label, file, button);
    } else item.append(label, text, button);
    if (isLosingFiles) {
      const note = document.createElement("span");
      note.className = "waiting-messages__note";
      const names = unstoredFiles?.join(", ");
      const warning = names ? `Could not store ${names}.` : "Its files could not be stored.";
      note.textContent = `${warning} Keep the app open until it is sent.`;
      item.append(note);
    }
    return item;
  }

  return (held: readonly HeldTask[]) => {
    // Typing redraws the composer often. The same rows stay, with their focus.
    const next = JSON.stringify(
      held.map(({ taskId, title, uploading, isEnding, isLosingFiles, unstoredFiles }) => [
        taskId,
        title,
        uploading,
        isEnding === true,
        isLosingFiles === true,
        unstoredFiles,
      ]),
    );
    if (next === shown) {
      // Changing progress must leave the Cancel button in place, even while it is pressed.
      for (const task of held) {
        const label = labels.get(task.taskId)!;
        if (label.textContent !== status(task)) label.textContent = status(task);
      }
      return;
    }
    labels.clear();
    shown = next;
    list.replaceChildren(...held.map(row));
    list.hidden = !held.length;
  };
}
