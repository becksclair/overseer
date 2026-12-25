import type { HeldTask } from "./chat-events.ts";

/**
 * Lists the messages that wait their turn, each with a button that takes it back. Stop cannot do
 * that while something else is running.
 */
export function createWaitingMessages(
  list: HTMLElement,
  cancel: (taskId: string) => Promise<unknown>,
) {
  let shown = "";

  function row({ taskId, title, isEnding, isLosingFiles }: HeldTask) {
    const item = document.createElement("li");
    const label = document.createElement("span");
    label.className = "waiting-messages__label";
    label.textContent = isEnding ? "Cancelling" : "Waiting";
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
    item.append(label, text, button);
    if (isLosingFiles) {
      const note = document.createElement("span");
      note.className = "waiting-messages__note";
      note.textContent = "Its files could not be stored. Keep the app open until it is sent.";
      item.append(note);
    }
    return item;
  }

  return (held: readonly HeldTask[]) => {
    // Typing redraws the composer often. The same rows stay, with their focus.
    const next = held
      .map(({ taskId, isEnding, isLosingFiles }) =>
        [taskId, isEnding === true, isLosingFiles === true].join(" "),
      )
      .join();
    if (next === shown) return;
    shown = next;
    list.replaceChildren(...held.map(row));
    list.hidden = !held.length;
  };
}
