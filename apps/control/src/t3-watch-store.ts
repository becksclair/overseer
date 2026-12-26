import type { Database } from "bun:sqlite";
import { z } from "zod";

/** A thread that the owner has watched, as it is kept over a restart. */
export type StoredT3Watch = {
  threadId: string;
  label?: string;
  /** The watch ends with the next run that ends. */
  once: boolean;
  addedAt: string;
  /** What the last look saw, once everything that it had to tell was delivered or recorded. */
  state?: string;
};

const entries = <T>(value: z.ZodType<T>) =>
  z.array(z.tuple([z.string(), value])).transform((list) => new Map<string, T>(list));

/** What a look leaves for the next one. */
export const t3WatchStateSchema = z.object({
  title: z.string().optional(),
  lastStatus: z.string().optional(),
  lastBusy: z.boolean().optional(),
  lastRunId: z.string().nullish(),
  pending: z
    .object({
      runId: z.string(),
      questions: entries(z.object({ eventId: z.string(), failedLooks: z.number() })),
      approvals: entries(z.object({ eventId: z.string(), hasRun: z.boolean() })),
      unlisted: z.number(),
      confirmed: z.array(z.string()),
      seenThrough: z.string().optional(),
    })
    .optional(),
  /** Which of the open requests the owner was told of. */
  told: z.array(z.string()),
});

/** It came without a new version of the ledger. An older daemon leaves it alone. */
export function createT3Watches(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS t3_watches (
      thread_id TEXT PRIMARY KEY,
      label TEXT,
      once INTEGER NOT NULL CHECK (once IN (0, 1)),
      added_at TEXT NOT NULL,
      state_json TEXT
    ) STRICT;
  `);
}

export class T3WatchStore {
  constructor(private readonly database: Database) {}

  list(): StoredT3Watch[] {
    return this.database
      .query<
        {
          threadId: string;
          label: string | null;
          once: number;
          addedAt: string;
          state: string | null;
        },
        []
      >(`
        SELECT thread_id AS threadId, label, once, added_at AS addedAt, state_json AS state
        FROM t3_watches ORDER BY rowid
      `)
      .all()
      .map(({ threadId, label, once, addedAt, state }) => ({
        threadId,
        label: label ?? undefined,
        once: once === 1,
        addedAt,
        state: state ?? undefined,
      }));
  }

  /** Keeps a new watch, or what the owner changed about one. What was seen of that one stays. */
  save({ threadId, label, once, addedAt, state }: StoredT3Watch): void {
    this.database
      .query(`
        INSERT INTO t3_watches (thread_id, label, once, added_at, state_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT DO UPDATE SET label = excluded.label, once = excluded.once
      `)
      .run(threadId, label ?? null, Number(once), addedAt, state ?? null);
  }

  /** A watch that ended meanwhile does not come back. */
  saveState(threadId: string, state: string): void {
    this.database
      .query("UPDATE t3_watches SET state_json = ? WHERE thread_id = ?")
      .run(state, threadId);
  }

  remove(threadId: string): void {
    this.database.query("DELETE FROM t3_watches WHERE thread_id = ?").run(threadId);
  }
}
