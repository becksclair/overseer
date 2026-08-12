import type { SessionCatalogItem } from "@overseer/protocol";

export type SessionSelection =
  | { mode: "new"; sessionId: string }
  | { mode: "resume"; sessionId: string };

export type CursorStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type SessionSelectionStore = Pick<Storage, "setItem" | "removeItem">;

const selectedSessionStorageKey = "overseer.desktop.selectedSessionId";

export function createNewSessionSelection(
  randomId: () => string = () => crypto.randomUUID(),
): SessionSelection {
  return { mode: "new", sessionId: `desktop-${randomId()}` };
}

export function resumeSessionSelection(sessionId: string): SessionSelection {
  if (!sessionId) throw new Error("A session ID is required for explicit resume");
  return { mode: "resume", sessionId };
}

export function persistSessionSelection(
  store: SessionSelectionStore,
  selection: SessionSelection,
): void {
  if (selection.mode === "resume") {
    store.setItem(selectedSessionStorageKey, selection.sessionId);
    return;
  }
  store.removeItem(selectedSessionStorageKey);
}

export function sessionCursorKey(sessionId: string): string {
  if (!sessionId) throw new Error("A session ID is required for its replay cursor");
  return `overseer.desktop.cursor.${sessionId}`;
}

export function readSessionCursor(store: CursorStore, sessionId: string): number {
  const value = Number(store.getItem(sessionCursorKey(sessionId)) ?? "0");
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function writeSessionCursor(store: CursorStore, sessionId: string, sequence: number): void {
  if (!Number.isSafeInteger(sequence) || sequence < 0)
    throw new Error("A session replay cursor must be a non-negative safe integer");
  store.setItem(sessionCursorKey(sessionId), String(sequence));
}

export function clearSessionCursor(store: CursorStore, sessionId: string): void {
  store.removeItem(sessionCursorKey(sessionId));
}

export function sessionLifecycleLabel(session: SessionCatalogItem): string {
  const state = session.deletion?.state;
  if (state === "failed") return "Deletion failed — retry available";
  if (state === "indeterminate") return "Deletion uncertain — retry required";
  if (state === "pending" || state === "backend-verified") return "Deletion in progress";
  return session.contextStartSequence > 0
    ? `Generation ${session.threadGeneration} · earlier history retained`
    : `Generation ${session.threadGeneration}`;
}
