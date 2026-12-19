import type { Database } from "bun:sqlite";

/** Daemon-persisted live camera toggle; defaults to enabled. */
export type CameraSettingsRecord = {
  revision: number;
  cameraEnabled: boolean;
};

export function migrateCameraSettings(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS camera_settings (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      camera_enabled INTEGER NOT NULL CHECK (camera_enabled IN (0, 1)),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      updated_at TEXT NOT NULL
    ) STRICT;
  `);
  const columns = database.query<{ name: string }, []>("PRAGMA table_info(camera_settings)").all();
  const hasLegacyAffectColumn = columns.some((column) => column.name === "affect_enabled");
  if (hasLegacyAffectColumn) {
    database
      .query(
        "INSERT OR IGNORE INTO camera_settings (singleton, camera_enabled, affect_enabled, revision, updated_at) VALUES (1, 1, 0, 1, ?)",
      )
      .run(new Date().toISOString());
  } else {
    database
      .query(
        "INSERT OR IGNORE INTO camera_settings (singleton, camera_enabled, revision, updated_at) VALUES (1, 1, 1, ?)",
      )
      .run(new Date().toISOString());
  }
}

export function readCameraSettings(database: Database): CameraSettingsRecord {
  const row = database
    .query<{ camera_enabled: number; revision: number }, []>(
      "SELECT camera_enabled, revision FROM camera_settings WHERE singleton = 1",
    )
    .get();
  if (row === null) throw new Error("Missing camera settings");
  return {
    revision: row.revision,
    cameraEnabled: row.camera_enabled === 1,
  };
}

/**
 * Replaces the camera settings if they are still at `expectedRevision`; call inside a transaction.
 */
export function writeCameraSettings(
  database: Database,
  expectedRevision: number,
  next: { cameraEnabled: boolean },
): CameraSettingsRecord {
  const { revision } = readCameraSettings(database);
  if (revision !== expectedRevision)
    throw Object.assign(
      new Error(`Camera settings revision is ${revision}, not ${expectedRevision}`),
      { code: "revision_conflict" },
    );
  const updated = database
    .query(`
      UPDATE camera_settings
      SET camera_enabled = ?, revision = revision + 1, updated_at = ?
      WHERE singleton = 1 AND revision = ?
    `)
    .run(next.cameraEnabled ? 1 : 0, new Date().toISOString(), expectedRevision);
  if (updated.changes !== 1)
    throw Object.assign(new Error("Camera settings revision changed concurrently"), {
      code: "revision_conflict",
    });
  return {
    revision: expectedRevision + 1,
    cameraEnabled: next.cameraEnabled,
  };
}
