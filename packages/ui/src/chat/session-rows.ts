import type { SessionCatalogItem } from "@overseer/protocol";
import { readOnlyReason } from "./read-only-history.ts";

const resumable = (item: SessionCatalogItem) => !item.deletion && !readOnlyReason(item);

export function resumeCandidate(catalog: SessionCatalogItem[], selected?: SessionCatalogItem) {
  return selected && resumable(selected) ? selected : catalog.find(resumable);
}

const libraryStates = {
  ready: "Ready",
  working: "Working",
  question: "Needs your answer",
  approval: "Needs your approval",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
};

export function libraryRowText(item: SessionCatalogItem) {
  const { library, deletion } = item;
  const title = library?.title ?? `Conversation with ${item.persona.displayName}`;
  let state = libraryStates[library?.state ?? (item.hasOutstandingWork ? "working" : "ready")];
  if (readOnlyReason(item)) state = "Read-only history";
  if (deletion) {
    state =
      deletion.state === "failed" || deletion.state === "indeterminate"
        ? "Deletion needs attention"
        : "Deleting";
  }
  const date = new Date(item.updatedAt).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return { title, detail: `${state} · ${date}` };
}

export type SessionRowAction = {
  label: string;
  disabled: boolean;
  danger?: boolean;
  run: (button: HTMLButtonElement) => void;
};

/** One saved session in the Sessions list, with its own actions. */
export function sessionRow(
  item: SessionCatalogItem,
  options: {
    selected: boolean;
    disabled: boolean;
    open: () => void;
    actions: SessionRowAction[];
  },
) {
  const row = document.createElement("article");
  row.className = "session-item";
  row.dataset.sessionId = item.sessionId;
  row.dataset.selected = String(options.selected);

  const open = document.createElement("button");
  open.type = "button";
  open.className = "session-row";
  open.disabled = options.disabled;
  if (options.selected) open.setAttribute("aria-current", "true");
  const text = libraryRowText(item);
  const title = document.createElement("strong");
  title.textContent = text.title;
  const state = document.createElement("span");
  if (item.deletion) state.dataset.state = item.deletion.state;
  state.textContent = text.detail;
  open.append(title, state);
  open.addEventListener("click", options.open);

  const actions = document.createElement("div");
  actions.className = "session-actions";
  for (const { label, disabled, danger, run } of options.actions) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.disabled = disabled;
    if (danger) button.className = "danger";
    button.addEventListener("click", () => run(button));
    actions.append(button);
  }
  row.append(open, actions);
  return row;
}
