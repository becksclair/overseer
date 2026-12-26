import type { Database } from "bun:sqlite";

/** The ledgers that are being read by `readAtOnce`, in a transaction that writes nothing. */
const reading = new WeakSet<Database>();

/**
 * Whether what is read now may never have happened: a transaction is open that can have written
 * something and can still be rolled back. Nothing that is read then may be kept for later.
 */
export const canBeRolledBack = (database: Database): boolean =>
  database.inTransaction && !reading.has(database);

/** Reads several things of one moment. The work must not write. */
export function readAtOnce<T>(database: Database, work: () => T): T {
  const isOutermost = !database.inTransaction;
  if (isOutermost) reading.add(database);
  try {
    return database.transaction(work)();
  } finally {
    if (isOutermost) reading.delete(database);
  }
}
