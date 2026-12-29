import type { Database } from "bun:sqlite";
import { tableExists } from "./main-conversation.ts";

type Listener = (requests: readonly string[]) => void;
const listeners = new WeakMap<Database, Set<Listener>>();

/**
 * Calls the listener with the requests that may stand another way than before. That can be inside of a
 * transaction which is rolled back later, so it may only note what to look at. Returns how to stop.
 */
export function onRequestsChanged(database: Database, listener: Listener): () => void {
  let all = listeners.get(database);
  if (!all) listeners.set(database, (all = new Set()));
  all.add(listener);
  return () => void all.delete(listener);
}

/** The list says so of all that is written on it. */
export function requestsChanged(database: Database, requests: readonly string[]): void {
  if (requests.length) for (const listener of listeners.get(database) ?? []) listener(requests);
}

/**
 * For what is written on no list: the record of some work, or of something a request left, that can
 * change once the request is over. Whoever changes such a record says so here.
 */
export function recordChanged(
  database: Database,
  { kind, id }: { kind: "coding" | "objective" | "errand" | "rule"; id: string },
): void {
  if (!listeners.get(database)?.size || !tableExists(database, "request_events")) return;
  requestsChanged(
    database,
    database
      .query<{ id: string }, [string, string]>(
        "SELECT DISTINCT request_id AS id FROM request_events WHERE ref_kind = ? AND ref_id = ?",
      )
      .all(kind, id)
      .map((request) => request.id),
  );
}
