import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { skipSpeech } from "./hindsight-live.ts";
import { hindsightDocumentId } from "./hindsight-memory.ts";

export type HindsightScope = { sessionId: string; threadGeneration: number };
type RetainOrigin = "tool" | "capture";
export type RetainOutcome = "completed" | "unavailable" | "retain-unconfirmed";

export type HindsightRetainRequest = {
  scope: HindsightScope;
  origin: RetainOrigin;
  id: string;
  documentId: string;
  destination: string;
  contentDigest: string;
};
type HindsightReceipt = {
  documentId: string;
  destination: string;
  contentDigest: string;
  status: "reserved" | RetainOutcome;
};

export function hindsightRequestId(scope: HindsightScope, origin: RetainOrigin, callId: string) {
  return createHash("sha256")
    .update(JSON.stringify([origin, scope.sessionId, scope.threadGeneration, callId]))
    .digest("hex");
}

export function hindsightRetainRequest(
  scope: HindsightScope,
  origin: RetainOrigin,
  callId: string,
  destination: string,
  content: string,
  documentId = hindsightDocumentId,
): HindsightRetainRequest {
  const id = hindsightRequestId(scope, origin, callId);
  return {
    scope,
    origin,
    id,
    documentId: documentId(id),
    destination,
    contentDigest: createHash("sha256").update(JSON.stringify(content)).digest("hex"),
  };
}

export function migrateHindsightReceipts(database: Database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS hindsight_capture_policy (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      destination TEXT
    ) STRICT;
    INSERT INTO hindsight_capture_policy (singleton, destination) VALUES (1, NULL)
      ON CONFLICT (singleton) DO NOTHING;

    CREATE TABLE IF NOT EXISTS hindsight_capture_cursors (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
      sequence INTEGER NOT NULL CHECK (sequence > 0),
      PRIMARY KEY (session_id, thread_generation)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS hindsight_retain_receipts (
      request_id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
      origin TEXT NOT NULL CHECK (origin IN ('capture', 'tool')),
      document_id TEXT NOT NULL,
      destination TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('reserved', 'completed', 'unavailable', 'retain-unconfirmed'))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS hindsight_retain_receipts_session
      ON hindsight_retain_receipts (session_id);
  `);
}

export class HindsightReceipts {
  constructor(readonly database: Database) {}

  captureDestination() {
    return (
      this.database
        .query<{ destination: string | null }, []>(
          "SELECT destination FROM hindsight_capture_policy WHERE singleton = 1",
        )
        .get()?.destination ?? null
    );
  }

  disableCapture(destination: string) {
    this.database
      .query(
        "UPDATE hindsight_capture_policy SET destination = NULL WHERE singleton = 1 AND destination = ?",
      )
      .run(destination);
  }

  /** Begin capture at the current transcript boundary on enablement or a bank change. */
  configureCapture(destination: string | null) {
    this.database
      .transaction(() => {
        if (this.captureDestination() === destination) return;
        if (destination !== null) skipSpeech(this.database);
        if (destination !== null)
          this.database.exec(`
          INSERT INTO hindsight_capture_cursors (session_id, thread_generation, sequence)
          SELECT entry.voice_session_id, entry.thread_generation, MAX(entry.sequence)
          FROM brain_transcript_entries entry
          JOIN operator_thread_bindings binding
            ON binding.voice_session_id = entry.voice_session_id
              AND binding.thread_generation = entry.thread_generation
          WHERE binding.status = 'active' AND binding.driver = 'brain'
          GROUP BY entry.voice_session_id, entry.thread_generation
          ON CONFLICT (session_id, thread_generation) DO UPDATE
            SET sequence = MAX(sequence, excluded.sequence)
        `);
        this.database
          .query("UPDATE hindsight_capture_policy SET destination = ? WHERE singleton = 1")
          .run(destination);
      })
      .immediate();
  }

  cursor({ sessionId, threadGeneration }: HindsightScope): number {
    return (
      this.database
        .query<{ sequence: number }, [string, number]>(`
        SELECT sequence FROM hindsight_capture_cursors
        WHERE session_id = ? AND thread_generation = ?
      `)
        .get(sessionId, threadGeneration)?.sequence ?? 0
    );
  }

  /** Passes everything stored so far without sending it. What was said since a Reset stays. */
  skipCapture({ sessionId, threadGeneration }: HindsightScope) {
    this.database
      .query(`
      INSERT INTO hindsight_capture_cursors (session_id, thread_generation, sequence)
      SELECT voice_session_id, thread_generation, MAX(sequence) FROM brain_transcript_entries
      WHERE voice_session_id = ? AND thread_generation = ?
      GROUP BY voice_session_id, thread_generation
      ON CONFLICT (session_id, thread_generation) DO UPDATE
        SET sequence = MAX(sequence, excluded.sequence)
    `)
      .run(sessionId, threadGeneration);
    const isActive = this.database
      .query(`
        SELECT 1 FROM operator_thread_bindings
        WHERE voice_session_id = ? AND thread_generation = ? AND status = 'active'
      `)
      .get(sessionId, threadGeneration);
    if (isActive) skipSpeech(this.database, sessionId);
  }

  captureTime({ sessionId, threadGeneration }: HindsightScope, sequence: number) {
    return this.database
      .query<{ committed_at: string }, [string, number, number]>(`
      SELECT committed_at FROM brain_transcript_entries
      WHERE voice_session_id = ? AND thread_generation = ? AND sequence = ?
    `)
      .get(sessionId, threadGeneration, sequence)?.committed_at;
  }

  /** Passing an eligible capture row requires reserving its retain in the same commit. */
  accountCapture(
    scope: HindsightScope,
    after: number,
    sequence: number,
    request?: HindsightRetainRequest,
  ): boolean {
    return this.database
      .transaction(() => {
        if (this.cursor(scope) !== after) return false;
        if (request && !this.reserve(request))
          throw new Error("Capture already has a retain receipt");
        this.database
          .query(`
        INSERT INTO hindsight_capture_cursors (session_id, thread_generation, sequence)
        VALUES (?, ?, ?)
        ON CONFLICT (session_id, thread_generation) DO UPDATE SET sequence = excluded.sequence
      `)
          .run(scope.sessionId, scope.threadGeneration, sequence);
        return true;
      })
      .immediate();
  }

  reserve({ id, scope, origin, documentId, destination, contentDigest }: HindsightRetainRequest) {
    return (
      this.database
        .query(`
      INSERT INTO hindsight_retain_receipts
        (request_id, session_id, thread_generation, origin, document_id, destination, content_digest, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved')
      ON CONFLICT (request_id) DO NOTHING
    `)
        .run(
          id,
          scope.sessionId,
          scope.threadGeneration,
          origin,
          documentId,
          destination,
          contentDigest,
        ).changes === 1
    );
  }

  find(id: string): HindsightReceipt | null {
    return this.database
      .query<HindsightReceipt, [string]>(`
      SELECT document_id AS documentId, destination, content_digest AS contentDigest, status
      FROM hindsight_retain_receipts WHERE request_id = ?
    `)
      .get(id);
  }

  settle(id: string, status: RetainOutcome) {
    this.database
      .query(`
      UPDATE hindsight_retain_receipts SET status = ? WHERE request_id = ? AND status = 'reserved'
    `)
      .run(status, id);
  }
}
