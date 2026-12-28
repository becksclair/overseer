import type { Database } from "bun:sqlite";
import type { EventEnvelope, ObjectiveRef } from "@overseer/protocol";

/** A message links by ID. A title can change or be withdrawn with its source. */
export function storeEvent(event: EventEnvelope) {
  if (!event.objectives) return JSON.stringify(event);
  const { objectives, ...rest } = event;
  return JSON.stringify({ ...rest, objectiveIds: objectives.map(({ id }) => id) });
}

/** Resolve references only for the owner-facing event, never as input to a Brain. */
export function readEvent(database: Database, json: string): unknown {
  const stored = JSON.parse(json);
  if (!Array.isArray(stored?.objectiveIds)) return stored;
  const { objectiveIds, ...event } = stored;
  const read = database.query<ObjectiveRef, [string]>(`
    SELECT objective_id AS id, body ->> '$.title' AS title FROM objectives
    JOIN conversation_legs ON session_id=objective_id WHERE objective_id=? AND withheld=0
  `);
  const objectives = objectiveIds.flatMap((id: string) => read.get(id) ?? []);
  return objectives.length ? { ...event, objectives } : event;
}
