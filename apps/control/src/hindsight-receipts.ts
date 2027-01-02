import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { resumeSpeech, skipSpeech } from "./hindsight-live.ts";
import { hindsightDocumentId } from "./hindsight-memory.ts";
import { tableExists } from "./main-conversation.ts";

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

export const hindsightDigest = (content: string | object) =>
  createHash("sha256").update(JSON.stringify(content)).digest("hex");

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
    contentDigest: hindsightDigest(content),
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

/**
 * Saves after all what was passed over in the threads `from` a generation on since a time. Nothing is
 * brought back if no turn of this session was ever saved: then capture can have been off.
 */
export function resumeCapture(
  database: Database,
  sessionId: string,
  { from, at }: { from: number; at: string },
): void {
  if (!tableExists(database, "hindsight_retain_receipts")) return;
  const wasOn = database
    .query(`
      SELECT 1 FROM hindsight_retain_receipts
      JOIN hindsight_capture_policy USING (destination)
      WHERE session_id = ? AND origin = 'capture' LIMIT 1
    `)
    .get(sessionId);
  if (!wasOn) return;
  const passed = database
    .query<{ generation: number; sequence: number }, [string, number]>(`
      DELETE FROM hindsight_capture_cursors WHERE session_id = ? AND thread_generation >= ?
      RETURNING thread_generation AS generation, sequence
    `)
    .all(sessionId, from);
  for (const { generation, sequence } of passed)
    database
      .query(`
        INSERT INTO hindsight_capture_cursors
        SELECT voice_session_id, thread_generation, min(max(sequence), ?)
        FROM brain_transcript_entries
        WHERE voice_session_id = ? AND thread_generation = ? AND committed_at < ?
        GROUP BY voice_session_id, thread_generation
      `)
      .run(sequence, sessionId, generation, at);
  resumeSpeech(database, sessionId, at);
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
          -- Also of threads that went on in another one, whose turns can still wait.
          WHERE binding.driver = 'brain'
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
    const hasSpeech = this.database
      .query(`
        SELECT 1 FROM operator_thread_bindings
        WHERE voice_session_id = ? AND thread_generation = ? AND lane = 'work'
          AND status = 'active'
      `)
      .get(sessionId, threadGeneration);
    if (hasSpeech) skipSpeech(this.database, sessionId);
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

  /** Whether the last save by itself that has ended was refused, or never confirmed. */
  lastCaptureFailed(destination: string): boolean {
    const last = this.database
      .query<{ status: string }, [string]>(`
        SELECT status FROM hindsight_retain_receipts
        WHERE origin = 'capture' AND destination = ? AND status <> 'reserved'
        ORDER BY rowid DESC LIMIT 1
      `)
      .get(destination);
    return last !== null && last.status !== "completed";
  }

  /**
   * Which of these statements were spoken on a call, by the ID of their request and when they were
   * said, however that time is written. One is left out if the ledger no longer has what was said,
   * or never knew it.
   */
  spoken(statements: readonly { id: string; at: string }[]): ReadonlySet<string> {
    const spoken = new Set<string>();
    if (!statements.length) return spoken;
    const kept = this.database
      .query<{ id: string; sessionId: string }, [string]>(`
        SELECT request_id AS id, session_id AS sessionId FROM hindsight_retain_receipts
        WHERE origin = 'capture' AND request_id IN (SELECT value FROM json_each(?))
      `)
      .all(JSON.stringify(statements.map(({ id }) => id)));
    const saidAt = new Map(statements.map(({ id, at }) => [id, Date.parse(at)]));
    for (const sessionId of new Set(kept.map((record) => record.sessionId))) {
      const records = kept.filter((record) => record.sessionId === sessionId);
      // A stretch of a call has the time of its first turn, and a request that of its record.
      const wanted = records.flatMap(({ id }) => {
        const at = saidAt.get(id)!;
        return Number.isNaN(at) ? [] : [new Date(at).toISOString()];
      });
      const times = new Set(
        this.database
          .query<{ at: string }, [string, string]>(`
            SELECT created_at AS at FROM session_events
            WHERE session_id = ?1 AND event_type IN ('UserTurnFinal', 'AssistantTurnFinal')
              AND event_id >= 'voice:' AND event_id < 'voice;'
              AND created_at IN (SELECT value FROM json_each(?2))
            UNION
            SELECT committed_at FROM brain_transcript_entries
            WHERE voice_session_id = ?1 AND capture_role = 'user'
              AND committed_at IN (SELECT value FROM json_each(?2))
              AND payload ->> '$.commandId' IN (
                SELECT command_id FROM delegations WHERE session_id = ?1
                UNION SELECT steer_id FROM delegation_steers WHERE session_id = ?1)
          `)
          .all(sessionId, JSON.stringify(wanted))
          .map(({ at }) => Date.parse(at)),
      );
      for (const { id } of records) if (times.has(saidAt.get(id)!)) spoken.add(id);
    }
    return spoken;
  }

  settle(id: string, status: RetainOutcome) {
    this.database
      .query(`
      UPDATE hindsight_retain_receipts SET status = ? WHERE request_id = ? AND status = 'reserved'
    `)
      .run(status, id);
  }
}
