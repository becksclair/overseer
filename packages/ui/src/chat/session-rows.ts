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
