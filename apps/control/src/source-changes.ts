import type { Database } from "bun:sqlite";

const listeners = new WeakMap<Database, (sessionId: string) => void>();

/**
 * Called when something changes what is known of the sources behind a session: a label, or the limit
 * of a call. That can be inside of a transaction which is rolled back later.
 */
export function onSourcesChanged(
  database: Database,
  listener: (sessionId: string) => void,
): () => void {
  listeners.set(database, listener);
  return () => void listeners.delete(database);
}

export const sourcesChanged = (database: Database, sessionId: string): void =>
  listeners.get(database)?.(sessionId);
