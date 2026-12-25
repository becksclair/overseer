import type { Database } from "bun:sqlite";

/**
 * What can change what the owner's devices see of a session, apart from a new event:
 * - `rules`: a Reset, or that a secret was asked for. The ledger shows it by itself.
 * - `withheld`: a secret was opened, so other devices no longer see all of it.
 * - `removed`: it is no part of the conversation any more.
 * - `source`: the label of one task, spoken turn, helper or message.
 * - `limitedAfter`: a limit was set or lifted, for replies after this event.
 * - `connection`: this connection belongs to a call that it was not known to belong to.
 */
export type LegChange =
  | "rules"
  | "withheld"
  | "removed"
  | { source: string }
  | { limitedAfter: number }
  | { connection: string };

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
