import type { Database } from "bun:sqlite";

/**
 * What happens to a part of the conversation, apart from a new event:
 * - `rules`: a Reset.
 * - `removed`: it is no part of the conversation any more.
 */
export type LegChange = "rules" | "removed";

type Listener = (sessionId: string, change: LegChange) => void;
const listeners = new WeakMap<Database, Set<Listener>>();

/**
 * Calls the listener with each change. That can be inside of a transaction which is rolled back
 * later, so it may only note what to look at. Returns how to stop.
 */
export function onLegChanged(database: Database, listener: Listener): () => void {
  let all = listeners.get(database);
  if (!all) listeners.set(database, (all = new Set()));
  all.add(listener);
  return () => void all.delete(listener);
}

/** Whatever changes one of the things above says so here, in the same transaction. */
export function legChanged(database: Database, sessionId: string, change: LegChange): void {
  for (const listener of listeners.get(database) ?? []) listener(sessionId, change);
}
