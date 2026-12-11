import type { Database } from "bun:sqlite";
import type { OperatorDriver } from "@overseer/protocol";

/** The driver chosen for new generations in place of the environment's; null defers to it. */
export type OperatorDriverOverride = { revision: number; driver: OperatorDriver | null };

export function migrateOperatorDriverOverride(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS operator_driver_override (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      driver TEXT CHECK (driver IS NULL OR driver IN ('t3', 'brain')),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      updated_at TEXT NOT NULL
    ) STRICT;
  `);
  database
    .query("INSERT OR IGNORE INTO operator_driver_override VALUES (1, NULL, 1, ?)")
    .run(new Date().toISOString());
}

export function readOperatorDriverOverride(database: Database): OperatorDriverOverride {
  const row = database
    .query<{ driver: OperatorDriver | null; revision: number }, []>(
      "SELECT driver, revision FROM operator_driver_override WHERE singleton = 1",
    )
    .get();
  if (row === null) throw new Error("Missing operator driver override");
  return row;
}

/**
 * Replaces the override if it is still at `expectedRevision`; call inside a transaction. A stale
 * revision is reported before the brain's eligibility, so a client learns to reload first.
 */
export function writeOperatorDriverOverride(
  database: Database,
  expectedRevision: number,
  driver: OperatorDriver | null,
  brainAllowed: boolean,
): OperatorDriverOverride {
  const { revision } = readOperatorDriverOverride(database);
  if (revision !== expectedRevision)
    throw Object.assign(new Error(`Driver revision is ${revision}, not ${expectedRevision}`), {
      code: "revision_conflict",
    });
  // A brain generation without a credential would reject every prompt as unavailable.
  if (driver === "brain" && !brainAllowed)
    throw Object.assign(new Error("The daemon has no brain credential configured"), {
      code: "brain_credentials_missing",
    });
  const updated = database
    .query(`
      UPDATE operator_driver_override SET driver = ?, revision = revision + 1, updated_at = ?
      WHERE singleton = 1 AND revision = ?
    `)
    .run(driver, new Date().toISOString(), expectedRevision);
  if (updated.changes !== 1)
    throw Object.assign(new Error("Driver revision changed concurrently"), {
      code: "revision_conflict",
    });
  return { revision: expectedRevision + 1, driver };
}
