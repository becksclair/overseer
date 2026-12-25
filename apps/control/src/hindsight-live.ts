import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { firstPrivateRead, legacyBackground } from "@overseer/brain-operator";
import { eventEnvelopeSchema, REDACTED_PASSPHRASE_MARKER, type Sources } from "@overseer/protocol";
import {
  hindsightRequestId,
  type HindsightReceipts,
  type HindsightRetainRequest,
  type HindsightScope,
} from "./hindsight-receipts.ts";
import { recordedSources } from "./source-labels.ts";

/** No transcript scan on migration or enablement. Only a settled exchange creates references. */
export function migrateHindsightLive(database: Database) {
  if (
    !database
      .query("SELECT 1 FROM pragma_table_info('hindsight_capture_policy') WHERE name = 'epoch'")
      .get()
  )
    database.exec(
      "ALTER TABLE hindsight_capture_policy ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0",
    );
  database.exec(`
    CREATE TABLE IF NOT EXISTS hindsight_live_queue (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      thread_generation INTEGER NOT NULL,
      exchange INTEGER NOT NULL,
      ordinal INTEGER NOT NULL,
      sequence INTEGER NOT NULL,
      brain_through INTEGER NOT NULL,
      envelope_digest TEXT NOT NULL,
      request_id TEXT NOT NULL UNIQUE,
      PRIMARY KEY (session_id, thread_generation, exchange, ordinal)
    ) STRICT, WITHOUT ROWID;

    CREATE TRIGGER IF NOT EXISTS hindsight_live_revoke
    AFTER UPDATE OF destination ON hindsight_capture_policy
    WHEN OLD.destination IS NOT NEW.destination
    BEGIN
      UPDATE hindsight_capture_policy SET epoch = epoch + 1 WHERE singleton = 1;
      DELETE FROM hindsight_live_queue;
    END;

    CREATE TRIGGER IF NOT EXISTS hindsight_live_reset
    AFTER UPDATE OF status ON operator_thread_bindings
    WHEN NEW.status <> 'active'
    BEGIN
      DELETE FROM hindsight_live_queue
      WHERE session_id = OLD.voice_session_id AND thread_generation = OLD.thread_generation;
    END;
  `);
}

type Boundary = HindsightScope & {
  connectionEpoch: number;
  after: number;
  brainThrough: number;
};
type Queued = {
  exchange: number;
  brainThrough: number;
  digest: string;
  envelope: string | null;
  requestId: string;
  reserved: number;
};
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export class HindsightLiveQueue {
  readonly #epoch: number | null;
  #checked?: HindsightScope & { through: number };

  constructor(
    private readonly receipts: HindsightReceipts,
    private readonly destination: string,
  ) {
    this.#epoch =
      receipts.database
        .query<{ epoch: number }, [string]>(
          "SELECT epoch FROM hindsight_capture_policy WHERE singleton = 1 AND destination = ?",
        )
        .get(destination)?.epoch ?? null;
  }

  boundary(sessionId: string) {
    if (this.#epoch === null) return null;
    return this.receipts.database
      .query<Boundary, [string, string, number]>(`
      SELECT s.session_id AS sessionId, b.thread_generation AS threadGeneration,
             s.connection_epoch AS connectionEpoch, s.last_event_sequence AS after,
             CASE WHEN b.driver = 'brain' THEN COALESCE((
               SELECT MAX(sequence) FROM brain_transcript_entries
               WHERE voice_session_id = s.session_id AND thread_generation = b.thread_generation
             ), 0) ELSE 0 END AS brainThrough
      FROM sessions s JOIN operator_thread_bindings b ON b.voice_session_id = s.session_id
      JOIN hindsight_capture_policy p ON p.singleton = 1
      WHERE s.session_id = ? AND s.provider = 'openai' AND s.status = 'active'
        AND b.status = 'active' AND p.destination = ? AND p.epoch = ?
        AND NOT EXISTS (SELECT 1 FROM deletion_operation_sessions WHERE session_id = s.session_id)
    `)
      .get(sessionId, this.destination, this.#epoch);
  }

  /** The caller attests routing and speech settlement. Check the entire committed exchange
   * before queuing any of it, including when a late user final follows its answer in SQLite. */
  enqueue(open: Boundary, ids: readonly string[]) {
    const { sessionId, threadGeneration, connectionEpoch, after } = open;
    if (!ids.length || ids.length !== new Set(ids).size) return false;
    const db = this.receipts.database;
    return db
      .transaction(() => {
        const current = this.boundary(sessionId);
        if (
          current?.threadGeneration !== threadGeneration ||
          current.connectionEpoch !== connectionEpoch
        )
          return false;

        const read = db.query<
          { envelope: string; sequence: number },
          [string, string, number, number, string, string]
        >(`
        SELECT envelope_json AS envelope, sequence FROM session_events
        WHERE event_id = ? AND session_id = ? AND connection_epoch = ? AND sequence > ?
          AND NOT EXISTS (SELECT 1 FROM hindsight_retain_receipts WHERE request_id = ?)
          AND NOT EXISTS (SELECT 1 FROM hindsight_live_queue WHERE request_id = ?)
      `);
        const rows = [];
        let call: string | undefined;
        for (const id of ids) {
          // Brain uses decimal sequences as its capture keys. Live uses the canonical voice ID.
          const requestId = hindsightRequestId(open, "capture", id);
          const row = read.get(id, sessionId, connectionEpoch, after, requestId, requestId);
          if (!row) return false;
          const event = eventEnvelopeSchema.safeParse(JSON.parse(row.envelope)).data;
          if (
            !event ||
            event.provider !== "openai" ||
            event.source !== "openai" ||
            event.ingestionPolicy !== "eligible" ||
            event.taskId ||
            event.commandId ||
            event.causationId ||
            event.sessionId !== sessionId ||
            event.connectionEpoch !== connectionEpoch ||
            event.sequence !== row.sequence ||
            event.eventId !== id ||
            (event.type !== "UserTurnFinal" && event.type !== "AssistantTurnFinal") ||
            (event.type === "AssistantTurnFinal" && event.payload.displayed) ||
            event.payload.turnId !== id ||
            !event.payload.text.trim() ||
            legacyBackground(event.payload.text) ||
            event.payload.text.includes(REDACTED_PASSPHRASE_MARKER)
          )
            return false;
          const match = /^voice:(.+):(user|assistant):\d+(?:\.\d+)?$/u.exec(id);
          if (!match || match[2] !== (event.type === "UserTurnFinal" ? "user" : "assistant"))
            return false;
          call ??= match[1];
          if (call !== match[1]) return false;

          rows.push({ sequence: row.sequence, digest: digest(row.envelope), requestId });
        }
        const insert = db.query(`
        INSERT INTO hindsight_live_queue
          (session_id, thread_generation, exchange, ordinal, sequence, brain_through, envelope_digest, request_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
        for (const [ordinal, row] of rows.entries())
          insert.run(
            sessionId,
            threadGeneration,
            rows[0]!.sequence,
            ordinal,
            row.sequence,
            current.brainThrough,
            row.digest,
            row.requestId,
          );
        return true;
      })
      .immediate();
  }

  pending() {
    return this.receipts.database
      .query<HindsightScope, []>(`
      SELECT DISTINCT q.session_id AS sessionId, q.thread_generation AS threadGeneration
      FROM hindsight_live_queue q JOIN operator_thread_bindings b
        ON b.voice_session_id = q.session_id AND b.thread_generation = q.thread_generation
      WHERE b.status = 'active'
    `)
      .all();
  }

  /** Keep the references for already reserved siblings until the last reservation. If a
   * source is missing or changed, including a late exclusion, discard the whole remainder. */
  next({ sessionId, threadGeneration }: HindsightScope) {
    if (this.#epoch === null) return;
    const db = this.receipts.database;
    const head = db.query<Queued, [string, number, string, number]>(`
      SELECT q.exchange, q.brain_through AS brainThrough, q.envelope_digest AS digest,
             q.request_id AS requestId, e.envelope_json AS envelope, r.request_id IS NOT NULL AS reserved
      FROM hindsight_live_queue q
      JOIN operator_thread_bindings b
        ON b.voice_session_id = q.session_id AND b.thread_generation = q.thread_generation
      JOIN hindsight_capture_policy p ON p.singleton = 1
      LEFT JOIN session_events e ON e.session_id = q.session_id AND e.sequence = q.sequence
      LEFT JOIN hindsight_retain_receipts r ON r.request_id = q.request_id
      WHERE q.session_id = ?1 AND q.thread_generation = ?2 AND b.status = 'active'
        AND p.destination = ?3 AND p.epoch = ?4
        AND NOT EXISTS (SELECT 1 FROM deletion_operation_sessions WHERE session_id = q.session_id)
        AND q.exchange = (SELECT exchange FROM hindsight_live_queue
          WHERE session_id = ?1 AND thread_generation = ?2 ORDER BY exchange LIMIT 1)
      ORDER BY q.ordinal
    `);
    for (;;) {
      const rows = head.all(sessionId, threadGeneration, this.destination, this.#epoch);
      const group = rows[0];
      if (!group) return;
      const pending = rows.filter((row) => !row.reserved);
      const next = pending[0];
      if (
        next?.envelope &&
        rows.every((row) => row.envelope && digest(row.envelope) === row.digest)
      ) {
        const event = eventEnvelopeSchema.parse(JSON.parse(next.envelope));
        if (
          (event.type === "UserTurnFinal" || event.type === "AssistantTurnFinal") &&
          event.payload.text.includes(REDACTED_PASSPHRASE_MARKER)
        ) {
          this.discard(sessionId, threadGeneration, group.exchange);
          continue;
        }
        // What the call held can influence the answer. The caller's own fresh
        // words remain eligible, subject to the same whole-exchange integrity check.
        if (event.type === "UserTurnFinal" || event.type === "AssistantTurnFinal") {
          const role = event.type === "UserTurnFinal" ? "user" : "assistant";
          const sources =
            role === "user"
              ? []
              : this.sources(sessionId, event.eventId, threadGeneration, group.brainThrough);
          if (sources)
            return {
              exchange: group.exchange,
              requestId: next.requestId,
              last: pending.length === 1,
              eventId: event.eventId,
              occurredAt: event.createdAt,
              role,
              text: event.payload.text,
              sources,
            } as const;
        }
      }
      this.discard(sessionId, threadGeneration, group.exchange);
    }
  }

  reserve(request: HindsightRetainRequest) {
    if (request.destination !== this.destination) return false;
    return this.receipts.database
      .transaction(() => {
        const next = this.next(request.scope);
        if (next?.requestId !== request.id || !this.receipts.reserve(request)) return false;
        if (next.last)
          this.discard(request.scope.sessionId, request.scope.threadGeneration, next.exchange);
        return true;
      })
      .immediate();
  }

  /** What a reply drew on. Undefined if memory must not keep it. */
  private sources(
    sessionId: string,
    eventId: string,
    threadGeneration: number,
    through: number,
  ): Sources {
    const known = recordedSources(this.receipts.database, sessionId, eventId);
    if (known) return known.sources;
    // One from before labels is known only by what the Brain had read.
    return this.hasPrivateContext(sessionId, threadGeneration, through) ? undefined : [];
  }

  /** Brain records are append-only. Check the prefix at settlement off the speech path.
   * A later read cannot taint an earlier exchange waiting for a receipt. */
  private hasPrivateContext(sessionId: string, threadGeneration: number, through: number) {
    if (!through) return false;
    const checked = this.#checked;
    if (
      checked?.sessionId === sessionId &&
      checked.threadGeneration === threadGeneration &&
      checked.through === through
    )
      return false;
    const records = this.receipts.database.query<
      { sequence: number; kind: string; payload: string },
      [string, number, number]
    >(`
      SELECT sequence, kind, payload FROM brain_transcript_entries
      WHERE voice_session_id = ? AND thread_generation = ? AND sequence <= ?
        AND kind IN ('message', 'interrupted', 'admission')
      ORDER BY sequence
    `);
    for (const row of records.iterate(sessionId, threadGeneration, through)) {
      if (row.kind === "admission") {
        try {
          const admission = JSON.parse(row.payload);
          if (admission?.eligible !== true || admission.background) return true;
        } catch {
          return true;
        }
      } else if (firstPrivateRead([row]) !== undefined) return true;
    }
    this.#checked = { sessionId, threadGeneration, through };
    return false;
  }

  discardAll({ sessionId, threadGeneration }: HindsightScope) {
    this.receipts.database
      .query("DELETE FROM hindsight_live_queue WHERE session_id = ? AND thread_generation = ?")
      .run(sessionId, threadGeneration);
  }

  private discard(sessionId: string, threadGeneration: number, exchange: number) {
    this.receipts.database
      .query(`
      DELETE FROM hindsight_live_queue WHERE session_id = ? AND thread_generation = ? AND exchange = ?
    `)
      .run(sessionId, threadGeneration, exchange);
  }
}
