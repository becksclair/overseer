import type { Database } from "bun:sqlite";

/** Daemon-persisted live camera and camera affect toggles; both default to enabled. */
export type CameraSettingsRecord = {
  revision: number;
  cameraEnabled: boolean;
  affectEnabled: boolean;
};

export function migrateCameraSettings(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS camera_settings (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      camera_enabled INTEGER NOT NULL CHECK (camera_enabled IN (0, 1)),
      affect_enabled INTEGER NOT NULL CHECK (affect_enabled IN (0, 1)),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      updated_at TEXT NOT NULL
    ) STRICT;
  `);
  database
    .query("INSERT OR IGNORE INTO camera_settings VALUES (1, 1, 1, 1, ?)")
    .run(new Date().toISOString());
}

export function readCameraSettings(database: Database): CameraSettingsRecord {
  const row = database
    .query<{ camera_enabled: number; affect_enabled: number; revision: number }, []>(
      "SELECT camera_enabled, affect_enabled, revision FROM camera_settings WHERE singleton = 1",
    )
    .get();
  if (row === null) throw new Error("Missing camera settings");
  return {
    revision: row.revision,
    cameraEnabled: row.camera_enabled === 1,
    affectEnabled: row.affect_enabled === 1,
  };
}

/**
 * Replaces the camera settings if they are still at `expectedRevision`; call inside a transaction.
 */
export function writeCameraSettings(
  database: Database,
  expectedRevision: number,
  next: { cameraEnabled: boolean; affectEnabled: boolean },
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
      SET camera_enabled = ?, affect_enabled = ?, revision = revision + 1, updated_at = ?
      WHERE singleton = 1 AND revision = ?
    `)
    .run(
      next.cameraEnabled ? 1 : 0,
      next.affectEnabled ? 1 : 0,
      new Date().toISOString(),
      expectedRevision,
    );
  if (updated.changes !== 1)
    throw Object.assign(new Error("Camera settings revision changed concurrently"), {
      code: "revision_conflict",
    });
  return {
    revision: expectedRevision + 1,
    cameraEnabled: next.cameraEnabled,
    affectEnabled: next.affectEnabled,
  };
}
