import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  parseCommandEnvelope,
  parseEventEnvelope,
  type CommandEnvelope,
  type Event,
  type EventEnvelope,
  type Provider,
  type SessionOwner,
} from "@overseer/protocol";

const SCHEMA_VERSION = 1;

export type EventDraft = Event & {
  eventId: string;
  source: EventEnvelope["source"];
  ingestionPolicy: EventEnvelope["ingestionPolicy"];
  causationId?: string;
  taskId?: string;
  createdAt?: string;
};

export type CommandOutcome = {
  status: "succeeded";
  eventRefs: Array<{ sessionId: string; sequence: number; eventId: string }>;
  deletionEvents?: EventEnvelope[];
};

export type CommitResult = {
  duplicate: boolean;
  outcome: CommandOutcome;
  events: EventEnvelope[];
};

export type ReplayBatch = {
  resetThrough: number | null;
  events: EventEnvelope[];
};

type SessionRow = {
  session_id: string;
  provider: Provider;
  history_generation: number;
  last_event_sequence: number;
  connection_epoch: number;
};

type ReceiptRow = {
  request_hash: string;
  state: string;
  outcome_json: string;
};

type EventJsonRow = { envelope_json: string };

function commandHash(command: CommandEnvelope): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(command)).digest("hex");
}

export class Ledger {
  readonly database: Database;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.database = new Database(path, { create: true, strict: true });
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.configure();
    this.migrate();
  }

  close(): void {
    this.database.close();
  }

  private configure(): void {
    this.database.exec("PRAGMA journal_mode = DELETE");
    this.database.exec("PRAGMA synchronous = EXTRA");
    this.database.exec("PRAGMA foreign_keys = ON");
    this.database.exec("PRAGMA secure_delete = ON");
    this.database.exec("PRAGMA busy_timeout = 5000");
  }

  private migrate(): void {
    const version =
      this.database.query<{ user_version: number }, []>("PRAGMA user_version").get()
        ?.user_version ?? 0;
    if (version > SCHEMA_VERSION)
      throw new Error(
        `Database schema ${version} is newer than supported schema ${SCHEMA_VERSION}`,
      );
    if (version === SCHEMA_VERSION) return;

    this.transaction(() => {
      this.database.exec(`
        CREATE TABLE authority_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          history_generation INTEGER NOT NULL CHECK (history_generation >= 1),
          created_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO authority_state VALUES (1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

        CREATE TABLE sessions (
          session_id TEXT PRIMARY KEY,
          provider TEXT NOT NULL CHECK (provider IN ('openai', 'gemini')),
          history_generation INTEGER NOT NULL,
          last_event_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_event_sequence >= 0),
          connection_epoch INTEGER NOT NULL DEFAULT 0 CHECK (connection_epoch >= 0),
          owner TEXT NOT NULL DEFAULT 'none',
          status TEXT NOT NULL DEFAULT 'active',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE command_receipts (
          command_id TEXT PRIMARY KEY,
          history_generation INTEGER NOT NULL,
          session_id TEXT,
          protocol_version INTEGER NOT NULL,
          command_type TEXT NOT NULL,
          request_hash TEXT NOT NULL,
          envelope_json TEXT CHECK (envelope_json IS NULL OR json_valid(envelope_json)),
          state TEXT NOT NULL CHECK (state IN ('succeeded', 'failed', 'indeterminate')),
          outcome_json TEXT NOT NULL CHECK (json_valid(outcome_json)),
          received_at TEXT NOT NULL,
          completed_at TEXT NOT NULL,
          content_erased_at TEXT
        ) STRICT;

        CREATE TABLE session_events (
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          sequence INTEGER NOT NULL CHECK (sequence > 0),
          event_id TEXT NOT NULL UNIQUE,
          history_generation INTEGER NOT NULL,
          protocol_version INTEGER NOT NULL,
          connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          event_class TEXT NOT NULL CHECK (event_class IN ('control', 'timeline')),
          event_type TEXT NOT NULL,
          command_id TEXT,
          envelope_json TEXT NOT NULL CHECK (json_valid(envelope_json)),
          created_at TEXT NOT NULL,
          PRIMARY KEY (session_id, sequence)
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE client_cursors (
          client_id TEXT NOT NULL,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          through_sequence INTEGER NOT NULL CHECK (through_sequence >= 0),
          updated_at TEXT NOT NULL,
          PRIMARY KEY (client_id, session_id)
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE deletion_tombstones (
          tombstone_id TEXT PRIMARY KEY,
          scope TEXT NOT NULL CHECK (scope IN ('session', 'all')),
          target_session_id TEXT,
          history_generation INTEGER NOT NULL,
          deleted_through_sequence INTEGER,
          command_id TEXT NOT NULL,
          deleted_at TEXT NOT NULL,
          CHECK (
            (scope = 'session' AND target_session_id IS NOT NULL AND deleted_through_sequence IS NOT NULL)
            OR (scope = 'all' AND target_session_id IS NULL AND deleted_through_sequence IS NULL)
          )
        ) STRICT;

        CREATE INDEX session_events_type ON session_events(session_id, event_type, sequence);
        CREATE INDEX command_receipts_session ON command_receipts(session_id);
        PRAGMA user_version = 1;
      `);
    });
  }

  private transaction<T>(operation: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  beginConnection(sessionId: string, provider: Provider, owner: SessionOwner): number {
    return this.transaction(() => {
      const now = new Date().toISOString();
      const tombstone = this.database
        .query<{ tombstone_id: string }, [string]>(`
        SELECT tombstone_id FROM deletion_tombstones
        WHERE scope = 'session' AND target_session_id = ? LIMIT 1
      `)
        .get(sessionId);
      if (tombstone !== null) throw new Error(`Deleted session ${sessionId} cannot be reused`);
      const generation = this.database
        .query<{ history_generation: number }, []>(
          "SELECT history_generation FROM authority_state WHERE singleton = 1",
        )
        .get()?.history_generation;
      if (generation === undefined) throw new Error("Missing authority state");
      this.database
        .query(`
        INSERT INTO sessions (
          session_id, provider, history_generation, owner, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO NOTHING
      `)
        .run(sessionId, provider, generation, owner, now, now);

      const session = this.session(sessionId);
      if (session.provider !== provider)
        throw new Error(`Session ${sessionId} is bound to ${session.provider}`);
      const row = this.database
        .query<{ connection_epoch: number }, [SessionOwner, string, string]>(`
        UPDATE sessions
        SET connection_epoch = connection_epoch + 1, owner = ?, status = 'active', updated_at = ?
        WHERE session_id = ?
        RETURNING connection_epoch
      `)
        .get(owner, now, sessionId);
      if (row === null) throw new Error(`Unable to start connection for ${sessionId}`);
      return row.connection_epoch;
    });
  }

  appendEvent(
    sessionId: string,
    connectionEpoch: number,
    draft: EventDraft,
    publish?: (event: EventEnvelope) => void,
  ): EventEnvelope {
    const event = this.transaction(() => this.appendEventInside(sessionId, connectionEpoch, draft));
    publish?.(event);
    return event;
  }

  commitCommand(
    input: unknown,
    decide: (command: CommandEnvelope) => readonly EventDraft[] = () => [],
    publish?: (event: EventEnvelope) => void,
  ): CommitResult {
    const command = parseCommandEnvelope(input);
    if (command.source === "consult") throw new Error("Consult commands are not persisted");
    const hash = commandHash(command);
    const committed = this.transaction(() => {
      const existing = this.database
        .query<ReceiptRow, [string]>(`
        SELECT request_hash, state, outcome_json FROM command_receipts WHERE command_id = ?
      `)
        .get(command.commandId);
      if (existing !== null) {
        if (existing.request_hash !== hash)
          throw new Error(`command_id_reuse: ${command.commandId}`);
        return {
          duplicate: true,
          outcome: JSON.parse(existing.outcome_json) as CommandOutcome,
          events: [],
        };
      }

      const commandSession = this.session(command.sessionId);
      if (commandSession.provider !== command.provider)
        throw new Error(`Provider mismatch for ${command.sessionId}`);
      if (commandSession.connection_epoch !== command.connectionEpoch) {
        throw new Error(
          `Stale connection epoch ${command.connectionEpoch}; current epoch is ${commandSession.connection_epoch}`,
        );
      }

      const events =
        command.type === "HistoryDeleteSession"
          ? this.deleteSessionInside(command, command.payload.targetSessionId)
          : command.type === "HistoryDeleteAll"
            ? this.deleteAllInside(command)
            : decide(command).map((draft) =>
                this.appendEventInside(
                  command.sessionId,
                  command.connectionEpoch,
                  {
                    ...draft,
                    causationId: draft.causationId ?? command.eventId,
                  },
                  command.commandId,
                ),
              );

      const outcome: CommandOutcome = {
        status: "succeeded",
        eventRefs: events.map((event) => ({
          sessionId: event.sessionId,
          sequence: event.sequence,
          eventId: event.eventId,
        })),
        ...(command.type === "HistoryDeleteSession" || command.type === "HistoryDeleteAll"
          ? { deletionEvents: events }
          : {}),
      };
      const generation = this.database
        .query<{ history_generation: number }, []>(
          "SELECT history_generation FROM authority_state WHERE singleton = 1",
        )
        .get()?.history_generation;
      if (generation === undefined) throw new Error("Missing authority state");
      const completedAt = new Date().toISOString();
      const historyCommand =
        command.type === "HistoryDeleteSession" || command.type === "HistoryDeleteAll";
      this.database
        .query(`
        INSERT INTO command_receipts (
          command_id, history_generation, session_id, protocol_version, command_type,
          request_hash, envelope_json, state, outcome_json, received_at, completed_at, content_erased_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, ?)
      `)
        .run(
          command.commandId,
          generation,
          command.sessionId,
          command.protocolVersion,
          command.type,
          hash,
          historyCommand ? null : JSON.stringify(command),
          JSON.stringify(outcome),
          command.createdAt,
          completedAt,
          historyCommand ? completedAt : null,
        );
      return { duplicate: false, outcome, events };
    });

    if (!committed.duplicate) for (const event of committed.events) publish?.(event);
    return committed;
  }

  replay(sessionId: string, afterSequence: number): ReplayBatch {
    const session = this.session(sessionId);
    if (!Number.isInteger(afterSequence) || afterSequence < 0)
      throw new Error("Replay sequence must be a non-negative integer");
    if (afterSequence > session.last_event_sequence) {
      throw new Error(`Replay cursor ${afterSequence} is beyond ${session.last_event_sequence}`);
    }
    const rows = this.database
      .query<EventJsonRow, [string, number]>(`
      SELECT envelope_json FROM session_events
      WHERE session_id = ? AND sequence > ?
      ORDER BY sequence
    `)
      .all(sessionId, afterSequence);
    return {
      resetThrough: null,
      events: rows.map((row) => parseEventEnvelope(JSON.parse(row.envelope_json))),
    };
  }

  acknowledge(clientId: string, sessionId: string, throughSequence: number): number {
    const session = this.session(sessionId);
    if (
      !Number.isInteger(throughSequence) ||
      throughSequence < 0 ||
      throughSequence > session.last_event_sequence
    ) {
      throw new Error(`Invalid acknowledgement ${throughSequence}`);
    }
    const now = new Date().toISOString();
    this.database
      .query(`
      INSERT INTO client_cursors (client_id, session_id, through_sequence, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(client_id, session_id) DO UPDATE SET
        through_sequence = MAX(client_cursors.through_sequence, excluded.through_sequence),
        updated_at = excluded.updated_at
    `)
      .run(clientId, sessionId, throughSequence, now);
    return (
      this.database
        .query<{ through_sequence: number }, [string, string]>(`
      SELECT through_sequence FROM client_cursors WHERE client_id = ? AND session_id = ?
    `)
        .get(clientId, sessionId)?.through_sequence ?? 0
    );
  }

  quickCheck(): string {
    return (
      this.database.query<{ quick_check: string }, []>("PRAGMA quick_check").get()?.quick_check ??
      "missing"
    );
  }

  private session(sessionId: string): SessionRow {
    const row = this.database
      .query<SessionRow, [string]>(`
      SELECT session_id, provider, history_generation, last_event_sequence, connection_epoch
      FROM sessions WHERE session_id = ?
    `)
      .get(sessionId);
    if (row === null) {
      const deleted = this.database
        .query<{ tombstone_id: string }, [string]>(`
        SELECT tombstone_id FROM deletion_tombstones
        WHERE scope = 'session' AND target_session_id = ? LIMIT 1
      `)
        .get(sessionId);
      if (deleted !== null) throw new Error(`Deleted session ${sessionId}`);
      throw new Error(`Unknown session ${sessionId}`);
    }
    return row;
  }

  private appendEventInside(
    sessionId: string,
    connectionEpoch: number,
    draft: EventDraft,
    commandId?: string,
  ): EventEnvelope {
    if (draft.source === "consult") throw new Error("Consult events are not persisted");
    const session = this.session(sessionId);
    if (session.connection_epoch !== connectionEpoch) {
      throw new Error(
        `Stale connection epoch ${connectionEpoch}; current epoch is ${session.connection_epoch}`,
      );
    }
    const allocated = this.database
      .query<{ last_event_sequence: number }, [string, string, number]>(`
      UPDATE sessions
      SET last_event_sequence = last_event_sequence + 1, updated_at = ?
      WHERE session_id = ? AND connection_epoch = ?
      RETURNING last_event_sequence
    `)
      .get(new Date().toISOString(), sessionId, connectionEpoch);
    if (allocated === null) throw new Error(`Unable to allocate sequence for ${sessionId}`);

    const event = parseEventEnvelope({
      protocolVersion: 1,
      sessionId,
      provider: session.provider,
      connectionEpoch,
      sequence: allocated.last_event_sequence,
      eventId: draft.eventId,
      causationId: draft.causationId,
      commandId,
      taskId: draft.taskId,
      source: draft.source,
      ingestionPolicy: draft.ingestionPolicy,
      createdAt: draft.createdAt ?? new Date().toISOString(),
      type: draft.type,
      payload: draft.payload,
    });
    const eventClass =
      event.type === "UserTurnFinal" ||
      event.type === "AssistantTurnFinal" ||
      event.type.startsWith("Task")
        ? "timeline"
        : "control";
    this.database
      .query(`
      INSERT INTO session_events (
        session_id, sequence, event_id, history_generation, protocol_version,
        connection_epoch, event_class, event_type, command_id, envelope_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
      .run(
        sessionId,
        event.sequence,
        event.eventId,
        session.history_generation,
        event.protocolVersion,
        event.connectionEpoch,
        eventClass,
        event.type,
        event.commandId ?? null,
        JSON.stringify(event),
        event.createdAt,
      );
    return event;
  }

  private deleteSessionInside(command: CommandEnvelope, targetSessionId: string): EventEnvelope[] {
    const target = this.session(targetSessionId);
    const now = new Date().toISOString();
    const deletionEvent = this.appendEventInside(
      targetSessionId,
      target.connection_epoch,
      {
        eventId: `${command.eventId}:deleted:${targetSessionId}`,
        source: "system",
        ingestionPolicy: "eligible",
        causationId: command.eventId,
        createdAt: now,
        type: "HistoryDeleted",
        payload: { scope: "session", targetSessionId },
      },
      command.commandId,
    );
    this.database
      .query(`
      UPDATE command_receipts
      SET envelope_json = NULL, content_erased_at = ?
      WHERE session_id = ?
    `)
      .run(now, targetSessionId);
    this.database
      .query(`
      INSERT INTO deletion_tombstones (
        tombstone_id, scope, target_session_id, history_generation,
        deleted_through_sequence, command_id, deleted_at
      ) VALUES (?, 'session', ?, ?, ?, ?, ?)
    `)
      .run(
        JSON.stringify(["session", command.commandId, targetSessionId]),
        targetSessionId,
        target.history_generation,
        target.last_event_sequence,
        command.commandId,
        now,
      );
    this.database.query("DELETE FROM sessions WHERE session_id = ?").run(targetSessionId);
    return [deletionEvent];
  }

  private deleteAllInside(command: CommandEnvelope): EventEnvelope[] {
    const sessions = this.database
      .query<SessionRow, []>(`
      SELECT session_id, provider, history_generation,
             last_event_sequence, connection_epoch FROM sessions ORDER BY session_id
    `)
      .all();
    const now = new Date().toISOString();
    const generation = this.database
      .query<{ history_generation: number }, []>(`
      UPDATE authority_state SET history_generation = history_generation + 1
      WHERE singleton = 1 RETURNING history_generation
    `)
      .get()?.history_generation;
    if (generation === undefined) throw new Error("Unable to advance history generation");
    this.database
      .query(`
      UPDATE command_receipts SET envelope_json = NULL, content_erased_at = ?
    `)
      .run(now);
    this.database
      .query(`
      INSERT INTO deletion_tombstones (
        tombstone_id, scope, target_session_id, history_generation,
        deleted_through_sequence, command_id, deleted_at
      ) VALUES (?, 'all', NULL, ?, NULL, ?, ?)
    `)
      .run(JSON.stringify(["all", command.commandId]), generation - 1, command.commandId, now);

    const events = sessions.map((session) => {
      const deletionEvent = this.appendEventInside(
        session.session_id,
        session.connection_epoch,
        {
          eventId: `${command.eventId}:deleted:${session.session_id}`,
          source: "system",
          ingestionPolicy: "eligible",
          causationId: command.eventId,
          createdAt: now,
          type: "HistoryDeleted",
          payload: { scope: "all" },
        },
        command.commandId,
      );
      this.database
        .query(`
        INSERT INTO deletion_tombstones (
          tombstone_id, scope, target_session_id, history_generation,
          deleted_through_sequence, command_id, deleted_at
        ) VALUES (?, 'session', ?, ?, ?, ?, ?)
      `)
        .run(
          JSON.stringify(["session", command.commandId, session.session_id]),
          session.session_id,
          session.history_generation,
          session.last_event_sequence,
          command.commandId,
          now,
        );
      return deletionEvent;
    });
    this.database.exec("DELETE FROM sessions");
    return events;
  }
}
