import type { Database } from "bun:sqlite";
import type { OwnWriting } from "@overseer/protocol";

/**
 * Whether she may write to the owner without being asked while they are on no call. It is the
 * owner's choice for every device, and on by default. An earlier build ignores the table.
 */
export function migrateOwnWriting(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS own_writing (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      updated_at TEXT NOT NULL
    ) STRICT;
  `);
  database.run("INSERT OR IGNORE INTO own_writing VALUES (1, 1, 1, ?)", [new Date().toISOString()]);
}

export function readOwnWriting(database: Database): OwnWriting {
  const row = database
    .query<{ enabled: number; revision: number }, []>("SELECT enabled, revision FROM own_writing")
    .get();
  if (!row) throw new Error("Missing the setting for her own messages");
  return { revision: row.revision, enabled: row.enabled === 1 };
}

/** Replaces the setting if nobody has changed it since `expectedRevision`. */
export function writeOwnWriting(
  database: Database,
  expectedRevision: number,
  enabled: boolean,
): OwnWriting {
  const { changes } = database.run(
    `UPDATE own_writing SET enabled = ?, revision = revision + 1, updated_at = ?
     WHERE revision = ?`,
    [enabled ? 1 : 0, new Date().toISOString(), expectedRevision],
  );
  if (changes !== 1)
    throw Object.assign(new Error("The setting was changed on another device meanwhile"), {
      code: "revision_conflict",
    });
  return readOwnWriting(database);
}
