import type { Database } from "bun:sqlite";
import { tableExists } from "./main-conversation.ts";
import type { HindsightReceipts, HindsightRetainRequest } from "./hindsight-receipts.ts";

/**
 * Created only by an explicit import. Keep the opaque request ID after withdrawal:
 * Collective can still return a document after its local receipt has cascaded away.
 */
export function prepareImports(database: Database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS hindsight_imports (
      request_id TEXT PRIMARY KEY,
      event_id TEXT UNIQUE REFERENCES session_events(event_id) ON DELETE SET NULL,
      fingerprint TEXT NOT NULL,
      operation_id TEXT,
      hidden INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS hindsight_import_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      revision INTEGER NOT NULL,
      hidden INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO hindsight_import_state VALUES (1, 0, 0);
    CREATE TRIGGER IF NOT EXISTS hindsight_import_visibility
    AFTER UPDATE OF hidden ON hindsight_imports WHEN NEW.hidden <> OLD.hidden
    BEGIN
      UPDATE hindsight_import_state SET revision = revision + 1, hidden = hidden + NEW.hidden - OLD.hidden;
    END;

    CREATE TRIGGER IF NOT EXISTS hindsight_import_deleted
    AFTER UPDATE OF event_id ON hindsight_imports WHEN NEW.event_id IS NULL
    BEGIN
      UPDATE hindsight_imports SET hidden = 1 WHERE request_id = NEW.request_id;
    END;
    CREATE TRIGGER IF NOT EXISTS hindsight_import_excluded
    AFTER UPDATE OF envelope_json ON session_events WHEN NEW.envelope_json ->> '$.ingestionPolicy' = 'exclude'
    BEGIN
      UPDATE hindsight_imports SET hidden = 1 WHERE event_id = NEW.event_id;
    END;
    CREATE TRIGGER IF NOT EXISTS hindsight_import_cleared
    AFTER UPDATE OF withheld, cleared_through_sequence ON conversation_legs
    BEGIN
      UPDATE hindsight_imports SET hidden = 1 WHERE event_id IN (
        SELECT event_id FROM session_events WHERE session_id = NEW.session_id
          AND (NEW.withheld = 1 OR sequence <= NEW.cleared_through_sequence));
    END;
    CREATE TRIGGER IF NOT EXISTS hindsight_import_removed
    BEFORE DELETE ON conversation_legs
    BEGIN
      UPDATE hindsight_imports SET hidden = 1 WHERE event_id IN (
        SELECT event_id FROM session_events WHERE session_id = OLD.session_id);
    END;
  `);
}

export const hasImports = (database: Database) => tableExists(database, "hindsight_imports");

export function importState(database: Database) {
  return tableExists(database, "hindsight_import_state")
    ? database
        .query<{ hidden: number; revision: number }, []>(
          "SELECT hidden, revision FROM hindsight_import_state WHERE singleton = 1",
        )
        .get()!
    : { hidden: 0, revision: 0 };
}

export type ImportOperation = { id?: string; accepted: (id: string) => void };

export function imported(database: Database, eventId: string) {
  if (!hasImports(database)) return;
  return database
    .query<
      {
        id: string;
        threadGeneration: number;
        hidden: number;
        fingerprint: string;
        operationId: string | null;
        status: string;
        destination: string;
      },
      [string]
    >(`
    SELECT request_id AS id, thread_generation AS threadGeneration, hidden, fingerprint, operation_id AS operationId, status, destination
    FROM hindsight_imports JOIN hindsight_retain_receipts USING(request_id)
    WHERE event_id = ?
  `)
    .get(eventId);
}

export function reserveImport(
  receipts: HindsightReceipts,
  request: HindsightRetainRequest,
  eventId: string,
  fingerprint: string,
) {
  const { database } = receipts;
  const previous = imported(database, eventId);
  if (!previous) {
    if (!receipts.reserve(request)) return false;
    database
      .query("INSERT INTO hindsight_imports(request_id,event_id,fingerprint) VALUES (?,?,?)")
      .run(request.id, eventId, fingerprint);
    return true;
  }
  if (previous.id !== request.id || previous.fingerprint !== fingerprint) return false;
  const retried =
    database
      .query(`
    UPDATE hindsight_retain_receipts SET status = 'reserved'
    WHERE request_id = ? AND destination = ? AND content_digest = ? AND status <> 'completed'
  `)
      .run(request.id, request.destination, request.contentDigest).changes === 1;
  if (retried && previous.hidden)
    database.query("UPDATE hindsight_imports SET hidden = 0 WHERE request_id = ?").run(request.id);
  return retried;
}
