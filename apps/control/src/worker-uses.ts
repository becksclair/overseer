/** Which sources a worker went to, and what came of it. */
import { z } from "zod";

/** A source that a worker's tools go to. The notes are files too, but the owner's own. */
export type WorkerPlace = "files" | "notes" | { plugin: string };
/** What came of a call to a source. A closed place is one that no worker can open. */
export type UseOutcome = "worked" | "failed" | "closed";
const workerUsesSchema = z.array(
  z.strictObject({
    place: z.union([z.enum(["files", "notes"]), z.strictObject({ plugin: z.string() })]),
    /** Whether a call to it brought an answer, and whether one was refused or failed. */
    worked: z.boolean(),
    failed: z.boolean(),
    /** Whether one of those that failed asked for a place that is closed to workers. */
    closed: z.boolean().optional(),
  }),
);
export type WorkerUse = z.infer<typeof workerUsesSchema>[number];

/** Undefined if nobody recorded any, as in a run of an earlier version. */
export function parseUses(used: string | null): WorkerUse[] | undefined {
  if (used === null) return;
  return workerUsesSchema.safeParse(JSON.parse(used)).data;
}
