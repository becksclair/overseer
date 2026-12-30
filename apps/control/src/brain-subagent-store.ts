import type { Database } from "bun:sqlite";
import {
  helperSources,
  type BrainTranscriptRecord,
  type BrainTranscripts,
} from "@overseer/brain-operator";
import type { OperatorModelSelection } from "@overseer/operator-contract";
import { joinSources, type Sources } from "@overseer/protocol";
import { z } from "zod";
import { environmentSecrets, sanitize } from "./diagnostic-sanitize.ts";
import { brainThreadId } from "./brain-transcript-store.ts";
import { inOneTransaction, lendLegReads } from "./leg-reads.ts";
import { linkWork } from "./main-conversation.ts";
import { type CardClosed, openCardStates } from "./open-cards.ts";
import type { PluginApprovalOutcome } from "./plugin-approvals.ts";
import type { AllowedCallOutcome } from "./portable-mcp-pool.ts";
import { HELPER_AT_WORK } from "./request-work.ts";
import { noteWork } from "./requests.ts";
import { helperSource, helperWorkSources, recordSources } from "./source-labels.ts";
import type { NamedFile } from "./worker-files.ts";

/** Largest scratchpad kept for one subagent, measured as serialized UTF-8 JSON. */
export const MAX_SUBAGENT_SCRATCHPAD_BYTES = 256 * 1024;

export const brainSubagentTypeSchema = z.enum(["plugin", "general"]);
export type BrainSubagentType = z.infer<typeof brainSubagentTypeSchema>;

export const brainSubagentStatusSchema = z.enum([
  "idle",
  "running",
  "completed",
  "failed",
  "cancelled",
  "closed",
  "interrupted",
]);
export type BrainSubagentStatus = z.infer<typeof brainSubagentStatusSchema>;

export type BrainSubagentEventType =
  | "spawn"
  | "input"
  | "skill_loaded"
  | "reference_loaded"
  | "codemode_run"
  | "mcp_begun"
  | "mcp_call"
  // The worker filed its result. What it noted before that was over by then.
  | "filed"
  | "approval"
  | "owner_card"
  | "completed"
  | "failed"
  | "cancelled"
  | "closed"
  | "interrupted"
  | "rehydrated";

/**
 * An action of a worker, by the plugin and the tool it called.
 * `savedDraft`: it only saved a draft, which is on record with the request.
 */
export type WorkerAction = { plugin: string; tool: string; savedDraft?: true };
/** `isOff`: it was not made after all, so what is noted under its ID from then on is another try. */
type BegunAction = WorkerAction & { id: string; isOff?: true };

export type BrainSubagentRecord = {
  agentId: string;
  voiceSessionId: string;
  threadGeneration: number;
  agentType: BrainSubagentType;
  taskName: string;
  plugins: string[];
  status: BrainSubagentStatus;
  model: OperatorModelSelection;
  summary: string | null;
  lastError: string | null;
  loadedSkills: string[];
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
};

export type BrainSubagentEventRecord = {
  seq: number;
  agentId: string;
  voiceSessionId: string;
  eventType: BrainSubagentEventType;
  detail: Record<string, unknown>;
  createdAt: string;
};

/** What the owner was asked about one call of a worker, their answer, and what the call came to. */
export type WorkerCard = {
  id: string;
  plugin: string;
  tool: string;
  sendsMessage: boolean;
  to?: string;
  /** No card was shown, because the owner had asked for exactly this. */
  isAsked?: true;
  /** When the owner answered, or when it was clear that they would not. */
  at: string;
  state: PluginApprovalOutcome | AllowedCallOutcome;
  /**
   * The record says what an answer to a message leaves open. A card from before that lacks this, and
   * keeps the words that were stored as told: with others its result would count as news.
   */
  saysWhatSentMeans?: true;
  /** Why it closed, if it had stayed open after its call. */
  closed?: CardClosed;
  /** The same turn put up a new card for the message. */
  isAskedAnew?: true;
  /** The task whose instruction to the worker took the card away unanswered. That one goes on with it. */
  replacedBy?: string;
};

/** A card that has no answer yet: it is up, or first waits for the answer to another one. */
export type UnansweredCard = Omit<WorkerCard, "state"> & { state: "waiting" | "queued" };
export const isUnanswered = (card: WorkerCard | UnansweredCard): card is UnansweredCard =>
  card.state === "waiting" || card.state === "queued";

/** Each of these cards as it was noted last. */
const latest = (events: (WorkerCard | UnansweredCard)[]) => [
  ...new Map(events.map((card) => [card.id, card])).values(),
];

/** How a card stands whose message went out, or can have. */
const MAY_BE_SENT: ReadonlySet<(WorkerCard | UnansweredCard)["state"]> = new Set([
  "approved",
  "done",
  "unknown",
  "unreadable",
]);
/** How a card stands that its worker was stopped at. */
const TAKEN_AWAY: ReadonlySet<WorkerCard["state"]> = new Set(["withdrawn", "away", "over"]);

const NOTED_CALL = "noted_call";
/** A call that waits for the owner's yes, by the name that the helper calls the tool. */
export type NotedCall = {
  approvalId: string;
  tool: string;
  arguments: unknown;
  /** The files that its arguments name, which the helper does not have any more after a restart. */
  files?: NamedFile[];
};

export type BrainSubagentTranscriptTurn = {
  sequence: number;
  role: "user" | "assistant";
  text: string;
  committedAt: string;
};

type SubagentRow = {
  agent_id: string;
  voice_session_id: string;
  thread_generation: number;
  agent_type: string;
  task_name: string;
  plugins_json: string;
  status: string;
  model_json: string;
  summary: string | null;
  last_error: string | null;
  loaded_skills_json: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  scratchpad_json?: string;
};

type EntryRow = {
  sequence: number;
  kind: string;
  payload: string;
  capture_role: "user" | "assistant" | null;
  capture_text: string | null;
  committed_at: string;
};

type EventRow = {
  seq: number;
  agent_id: string;
  voice_session_id: string;
  event_type: string;
  detail_json: string;
  created_at: string;
};

/** The current `brain_subagents` table; `name` lets a rebuild create it beside the old one. */
function subagentsTableSql(name: string, ifNotExists = false): string {
  return `
    CREATE TABLE ${ifNotExists ? "IF NOT EXISTS " : ""}${name} (
      agent_id TEXT PRIMARY KEY,
      voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
      agent_type TEXT NOT NULL CHECK (agent_type IN ('plugin', 'general')),
      task_name TEXT NOT NULL,
      plugins_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL
        CHECK (status IN ('idle', 'running', 'completed', 'failed', 'cancelled', 'closed', 'interrupted')),
      model_json TEXT NOT NULL,
      summary TEXT,
      last_error TEXT,
      loaded_skills_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT,
      scratchpad_json TEXT NOT NULL DEFAULT '{}'
    ) STRICT;
  `;
}

const CHILD_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS brain_subagent_entries (
    agent_id TEXT NOT NULL REFERENCES brain_subagents(agent_id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    capture_role TEXT CHECK (capture_role IN ('user', 'assistant')),
    capture_text TEXT,
    committed_at TEXT NOT NULL,
    PRIMARY KEY (agent_id, sequence),
    CHECK ((capture_role IS NULL) = (capture_text IS NULL))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS brain_subagent_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES brain_subagents(agent_id) ON DELETE CASCADE,
    voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    detail_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
`;

const INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS brain_subagents_session_gen
    ON brain_subagents (voice_session_id, thread_generation, updated_at DESC);
  CREATE INDEX IF NOT EXISTS brain_subagent_events_agent
    ON brain_subagent_events (agent_id, seq);
  CREATE INDEX IF NOT EXISTS brain_subagent_events_session
    ON brain_subagent_events (voice_session_id, seq);
`;

const SCHEMA_59_COLUMNS = [
  "agent_id",
  "voice_session_id",
  "thread_generation",
  "agent_type",
  "task_name",
  "plugins_json",
  "status",
  "model_json",
  "summary",
  "last_error",
  "loaded_skills_json",
  "created_at",
  "updated_at",
  "closed_at",
].join(", ");
const ENTRY_COLUMNS = "agent_id, sequence, kind, payload, capture_role, capture_text, committed_at";
const EVENT_COLUMNS = "seq, agent_id, voice_session_id, event_type, detail_json, created_at";

function subagentsTableIsCurrent(database: Database): boolean | undefined {
  const row = database
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'brain_subagents'",
    )
    .get();
  if (!row) return undefined;
  return row.sql.includes("'interrupted'") && row.sql.includes("scratchpad_json");
}

/**
 * Schema 59 created the tables; schema 60 adds the `interrupted` status and `scratchpad_json`.
 * Safe to run at any version and inside or outside a transaction. A schema 59 table is rebuilt
 * with its child rows copied aside first, so the rebuild never cascades a delete into them, even
 * with foreign keys enforced (SQLite ignores `PRAGMA foreign_keys` inside a transaction).
 */
export function migrateBrainSubagents(database: Database): void {
  database.transaction(() => {
    if (subagentsTableIsCurrent(database) === false) {
      database.exec(`
        CREATE TEMP TABLE brain_subagent_entries_v60 AS
          SELECT ${ENTRY_COLUMNS} FROM main.brain_subagent_entries;
        CREATE TEMP TABLE brain_subagent_events_v60 AS
          SELECT ${EVENT_COLUMNS} FROM main.brain_subagent_events;
        DROP TABLE main.brain_subagent_entries;
        DROP TABLE main.brain_subagent_events;
        ${subagentsTableSql("main.brain_subagents_v60")}
        INSERT INTO main.brain_subagents_v60 (${SCHEMA_59_COLUMNS})
          SELECT ${SCHEMA_59_COLUMNS} FROM main.brain_subagents;
        DROP TABLE main.brain_subagents;
        ALTER TABLE main.brain_subagents_v60 RENAME TO brain_subagents;
        ${CHILD_TABLES_SQL}
        INSERT INTO main.brain_subagent_entries (${ENTRY_COLUMNS})
          SELECT ${ENTRY_COLUMNS} FROM temp.brain_subagent_entries_v60;
        INSERT INTO main.brain_subagent_events (${EVENT_COLUMNS})
          SELECT ${EVENT_COLUMNS} FROM temp.brain_subagent_events_v60 ORDER BY seq;
        DROP TABLE temp.brain_subagent_entries_v60;
        DROP TABLE temp.brain_subagent_events_v60;
      `);
    }
    database.exec(`${subagentsTableSql("brain_subagents", true)}${CHILD_TABLES_SQL}${INDEXES_SQL}`);
  })();
}

function parseJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function mapSubagent(row: SubagentRow): BrainSubagentRecord {
  return {
    agentId: row.agent_id,
    voiceSessionId: row.voice_session_id,
    threadGeneration: row.thread_generation,
    agentType: brainSubagentTypeSchema.parse(row.agent_type),
    taskName: row.task_name,
    plugins: parseJsonArray(row.plugins_json),
    status: brainSubagentStatusSchema.parse(row.status),
    model: JSON.parse(row.model_json) as OperatorModelSelection,
    summary: row.summary,
    lastError: row.last_error,
    loadedSkills: parseJsonArray(row.loaded_skills_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
  };
}

function parseSubagentThreadId(threadId: string): string {
  if (!threadId.startsWith("subagent:") || threadId.length <= "subagent:".length) {
    throw new Error(`Invalid subagent thread ${threadId}`);
  }
  return threadId.slice("subagent:".length);
}

/**
 * Durable store for Brain subagents (plugin workers and general subagents).
 * Kept outside `brain_transcript_entries` so Hindsight memory capture never ingests raw subagent
 * or connector output, while both Main Brain (`read_agent`) and Analysis Mode (`inspect_subagents`)
 * can introspect every subagent's state, skills, code-mode/MCP calls, and transcript turns.
 */
export class BrainSubagentStore {
  #schemaChecked = false;

  constructor(readonly database: Database) {}

  /**
   * Upgrades a schema 59 table on first use. The store is built before the ledger migrates, and a
   * ledger already at schema 59 never reruns that step, so the store checks once for itself.
   */
  #ready(): Database {
    if (!this.#schemaChecked) {
      this.#schemaChecked = true;
      if (subagentsTableIsCurrent(this.database) === false) migrateBrainSubagents(this.database);
    }
    return this.database;
  }

  /** Pi transcript adapter for `subagent:<agentId>` threads. */
  readonly transcripts: BrainTranscripts = {
    load: (threadId) => {
      const agentId = parseSubagentThreadId(threadId);
      return this.#ready()
        .query<BrainTranscriptRecord, [string]>(
          "SELECT kind, payload FROM brain_subagent_entries WHERE agent_id = ? ORDER BY sequence",
        )
        .all(agentId);
    },
    commit: (threadId, record) => {
      const agentId = parseSubagentThreadId(threadId);
      const committedAt = new Date().toISOString();
      inOneTransaction(this.#ready(), () => {
        if (record.kind === "admission") this.#onAdmission.get(agentId)?.();
        const next =
          (this.database
            .query<{ last: number | null }, [string]>(
              `SELECT MAX(sequence) AS last FROM brain_subagent_entries WHERE agent_id = ?`,
            )
            .get(agentId)?.last ?? 0) + 1;
        this.database.run(
          `INSERT INTO brain_subagent_entries
           (agent_id, sequence, kind, payload, capture_role, capture_text, committed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            agentId,
            next,
            record.kind,
            record.payload,
            record.capture?.role ?? null,
            record.capture?.text ?? null,
            committedAt,
          ],
        );
      });
    },
  };

  readonly #onAdmission = new Map<string, () => void>();

  /**
   * Dispatches a prompt to a subagent and does `work` in the commit that admits it. A prompt that
   * was refused leaves nothing behind.
   */
  async admitting<T extends { kind: string }>(
    agentId: string,
    work: () => void,
    dispatch: () => Promise<T>,
  ): Promise<T> {
    let isDone = false;
    this.#onAdmission.set(agentId, () => {
      work();
      isDone = true;
    });
    try {
      const outcome = await dispatch();
      // An operator without a transcript says only now that it took the prompt.
      if (outcome.kind === "accepted" && !isDone) inOneTransaction(this.#ready(), work);
      return outcome;
    } finally {
      this.#onAdmission.delete(agentId);
    }
  }

  create(input: {
    agentId: string;
    voiceSessionId: string;
    threadGeneration: number;
    agentType: BrainSubagentType;
    taskName: string;
    plugins: readonly string[];
    model: OperatorModelSelection;
    loadedSkills?: readonly string[];
    /** The task that asked for it. */
    taskId?: string;
    /**
     * What it is started with, as its `spawn` event. It is recorded with the worker, so none is ever
     * found without what it may do.
     */
    spawn?: Record<string, unknown>;
    now?: string;
  }): BrainSubagentRecord {
    const now = input.now ?? new Date().toISOString();
    return inOneTransaction(this.#ready(), () => {
      this.contribute(input, input.taskId);
      this.#ready().run(
        `INSERT INTO brain_subagents
         (agent_id, voice_session_id, thread_generation, agent_type, task_name, plugins_json,
          status, model_json, loaded_skills_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?)`,
        [
          input.agentId,
          input.voiceSessionId,
          input.threadGeneration,
          input.agentType,
          input.taskName,
          JSON.stringify([...input.plugins]),
          JSON.stringify(input.model),
          JSON.stringify([...(input.loadedSkills ?? [])]),
          now,
          now,
        ],
      );
      noteWork(this.#ready(), { kind: "helper", id: input.agentId });
      if (input.spawn)
        this.appendEvent(input.agentId, input.voiceSessionId, "spawn", input.spawn, now);
      return this.get(input.agentId)!;
    });
  }

  /**
   * Records what a subagent is instructed with: the task, so that it is as private as each of them,
   * and what other sessions told the thread that instructs it. Once one of those takes that back,
   * the subagent is removed.
   */
  contribute(
    {
      agentId: refId,
      voiceSessionId: sessionId,
      threadGeneration,
    }: Pick<BrainSubagentRecord, "agentId" | "voiceSessionId" | "threadGeneration">,
    taskId?: string,
  ): void {
    const work = { sessionId, kind: "subagent", refId } as const;
    inOneTransaction(this.#ready(), () => {
      if (taskId) linkWork(this.#ready(), work, [taskId]);
      const threadId = brainThreadId(sessionId, threadGeneration);
      lendLegReads(this.#ready(), { sessionId, threadId }, work);
      noteWork(this.#ready(), { kind: "helper", id: refId });
    });
  }

  /** The outside sources this subagent has read until now, by its own records. */
  sourcesOf(agentId: string): Sources {
    try {
      return helperSources(this.transcripts.load(`subagent:${agentId}`));
    } catch {
      return "kept-out";
    }
  }

  /** What it writes now draws on: what it was told, and what it has read until now. */
  drawnOnBy(agentId: string, voiceSessionId: string): Sources {
    const told = helperWorkSources(this.#ready(), voiceSessionId, agentId);
    return joinSources([told, this.sourcesOf(agentId)]);
  }

  get(agentId: string): BrainSubagentRecord | undefined {
    const row = this.#ready()
      .query<SubagentRow, [string]>(`SELECT * FROM brain_subagents WHERE agent_id = ?`)
      .get(agentId);
    return row ? mapSubagent(row) : undefined;
  }

  listForSession(
    voiceSessionId: string,
    options: { threadGeneration?: number; includeClosed?: boolean; limit?: number } = {},
  ): BrainSubagentRecord[] {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 30)));
    const clauses = ["voice_session_id = ?"];
    const params: (string | number)[] = [voiceSessionId];
    if (options.threadGeneration !== undefined) {
      clauses.push("thread_generation = ?");
      params.push(options.threadGeneration);
    }
    if (options.includeClosed === false) {
      clauses.push("status != 'closed'");
    }
    params.push(limit);
    return this.#ready()
      .query<SubagentRow, (string | number)[]>(
        `SELECT * FROM brain_subagents WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC, created_at DESC LIMIT ?`,
      )
      .all(...params)
      .map(mapSubagent);
  }

  /** The workers that are at work, oldest first, and since when each has been at its last job. */
  atWork(
    voiceSessionId: string,
    threadGeneration: number,
  ): { agentId: string; taskName: string; since: string }[] {
    return this.#ready()
      .query<{ agentId: string; taskName: string; since: string }, [string, number]>(
        `SELECT agent_id AS agentId, task_name AS taskName, coalesce(
           (SELECT max(created_at) FROM brain_subagent_events event
            WHERE event.agent_id = brain_subagents.agent_id AND event_type IN ('spawn', 'input')),
           created_at) AS since
         FROM brain_subagents
         WHERE voice_session_id = ? AND thread_generation = ? AND ${HELPER_AT_WORK}
         ORDER BY since`,
      )
      .all(voiceSessionId, threadGeneration);
  }

  /** The sessions in which a worker is at work. */
  sessionsAtWork(): string[] {
    return this.#ready()
      .query<{ sessionId: string }, []>(
        `SELECT DISTINCT voice_session_id AS sessionId FROM brain_subagents
         WHERE ${HELPER_AT_WORK} ORDER BY sessionId`,
      )
      .all()
      .map(({ sessionId }) => sessionId);
  }

  updateStatus(
    agentId: string,
    status: BrainSubagentStatus,
    details: { summary?: string | null; lastError?: string | null; now?: string } = {},
  ): BrainSubagentRecord | undefined {
    const now = details.now ?? new Date().toISOString();
    const closedAt = status === "closed" ? now : null;
    return inOneTransaction(this.#ready(), () => {
      this.#ready().run(
        `UPDATE brain_subagents
         SET status = ?,
             summary = CASE WHEN ? THEN ? ELSE summary END,
             last_error = CASE WHEN ? THEN ? ELSE last_error END,
             updated_at = ?,
             closed_at = COALESCE(?, closed_at)
         WHERE agent_id = ?`,
        [
          status,
          details.summary !== undefined ? 1 : 0,
          details.summary ?? null,
          details.lastError !== undefined ? 1 : 0,
          details.lastError ?? null,
          now,
          closedAt,
          agentId,
        ],
      );
      const record = this.get(agentId);
      if (record) this.#recordSources(agentId, record.voiceSessionId);
      return record;
    });
  }

  /** What the subagent says of its work and what it has read for it change together. */
  #recordSources(agentId: string, voiceSessionId: string): void {
    const source = helperSource(agentId);
    recordSources(this.#ready(), voiceSessionId, source, this.sourcesOf(agentId));
  }

  /**
   * Startup sweep: a turn that was `running` when the daemon stopped can't still be running, so it
   * becomes `interrupted` (with an event saying so) and can be resumed by `send_input`. Idle and
   * completed subagents keep their state and survive the restart. A call that was under way, with the
   * owner's approval or without a card, then has an unknown outcome. One whose card had no answer was
   * never made, unless that card stays open.
   */
  abandonUnsettled(now = new Date().toISOString()): number {
    const database = this.#ready();
    return database.transaction(() => {
      const open = database
        .query<{ agent_id: string; voice_session_id: string; detail_json: string }, []>(
          `SELECT agent_id, voice_session_id, detail_json FROM brain_subagent_events e
           WHERE event_type = 'owner_card'
             AND detail_json ->> 'state' IN ('approved', 'waiting', 'queued')
             AND NOT EXISTS (SELECT 1 FROM brain_subagent_events later
               WHERE later.agent_id = e.agent_id AND later.seq > e.seq
                 AND later.event_type = 'owner_card'
                 AND later.detail_json ->> 'id' = e.detail_json ->> 'id')`,
        )
        .all();
      const cutOff = { approved: "unknown", waiting: "withdrawn", queued: "over" } as const;
      const kept = openCardStates(database);
      for (const { agent_id, voice_session_id, detail_json } of open) {
        const card = JSON.parse(detail_json) as Omit<WorkerCard, "state"> & {
          state: keyof typeof cutOff;
        };
        // The owner can still answer it, or has and its message is yet to go out.
        const standing = kept.get(card.id);
        if (standing && standing !== "used") continue;
        // The daemon ended between the call and this record of it.
        if (standing === "used") card.state = "approved";
        this.noteOwnerCard(agent_id, voice_session_id, { ...card, state: cutOff[card.state] });
      }
      const begun = database
        .query<
          {
            agent_id: string;
            voice_session_id: string;
            detail_json: string;
            /** When its worker was stopped, if it has been given something else since. */
            earlier: string | null;
          },
          []
        >(
          `SELECT agent_id, voice_session_id, detail_json, (
               SELECT stop.created_at FROM brain_subagent_events stop
                 JOIN brain_subagent_events next USING (agent_id)
               WHERE stop.agent_id = e.agent_id AND stop.seq > e.seq AND next.seq > stop.seq
                 AND stop.event_type = 'interrupted' AND next.event_type = 'input'
               ORDER BY stop.seq LIMIT 1) AS earlier
           FROM brain_subagent_events e
           WHERE event_type = 'mcp_begun' AND detail_json ->> 'isOff' IS NULL
             AND NOT EXISTS (SELECT 1 FROM brain_subagent_events later
               WHERE later.agent_id = e.agent_id AND later.seq > e.seq
                 AND later.event_type IN ('mcp_begun', 'mcp_call')
                 AND later.detail_json ->> 'id' = e.detail_json ->> 'id')`,
        )
        .all();
      for (const { agent_id, voice_session_id, detail_json, earlier } of begun) {
        const action = JSON.parse(detail_json) as BegunAction;
        const ended = { mayChange: true, isUnsettled: true, isError: true };
        // A release that does not know these entries can have run in between. It belongs to the turn
        // that was stopped then, and not to what the worker did last.
        const detail = { ...action, ...ended, ...(earlier && { isOfEarlierTurn: true }) };
        this.appendEvent(agent_id, voice_session_id, "mcp_call", detail, earlier ?? now);
      }
      const swept = database
        .query<{ agent_id: string; voice_session_id: string }, []>(
          `SELECT agent_id, voice_session_id FROM brain_subagents WHERE status = 'running'`,
        )
        .all();
      if (swept.length === 0) return 0;
      database.run(
        `UPDATE brain_subagents
         SET status = 'interrupted',
             last_error = COALESCE(last_error, 'Daemon restarted while subagent was running.'),
             updated_at = ?
         WHERE status = 'running'`,
        [now],
      );
      for (const row of swept) {
        this.#recordSources(row.agent_id, row.voice_session_id);
        this.appendEvent(
          row.agent_id,
          row.voice_session_id,
          "interrupted",
          { reason: "daemon_restart" },
          now,
        );
      }
      return swept.length;
    })();
  }

  /** Same as `abandonUnsettled`, named for what it does at daemon startup. */
  sweepInterruptedOnStartup(now = new Date().toISOString()): number {
    return this.abandonUnsettled(now);
  }

  /** The subagent's persisted code-mode `store()` values, or an empty object. */
  getScratchpad(agentId: string): Record<string, unknown> {
    const row = this.#ready()
      .query<{ scratchpad_json: string }, [string]>(
        `SELECT scratchpad_json FROM brain_subagents WHERE agent_id = ?`,
      )
      .get(agentId);
    return row ? safeJsonObject(row.scratchpad_json) : {};
  }

  /**
   * Replaces the subagent's scratchpad and returns what was kept. String values are scrubbed of
   * credentials and environment secrets, and anything larger than `MAX_SUBAGENT_SCRATCHPAD_BYTES`
   * is refused whole, before anything is written.
   */
  setScratchpad(
    agentId: string,
    scratchpad: Record<string, unknown>,
    now = new Date().toISOString(),
  ): Record<string, unknown> {
    const { safe, serialized } = serializeScratchpad(scratchpad);
    const result = this.#ready().run(
      `UPDATE brain_subagents SET scratchpad_json = ?, updated_at = ? WHERE agent_id = ?`,
      [serialized, now, agentId],
    );
    if (result.changes !== 1) throw new Error(`Subagent "${agentId}" does not exist.`);
    return safe;
  }

  recordLoadedSkill(agentId: string, skillKey: string, now = new Date().toISOString()): void {
    this.#ready().transaction(() => {
      const existing = this.get(agentId);
      if (!existing) return;
      if (existing.loadedSkills.includes(skillKey)) return;
      const next = [...existing.loadedSkills, skillKey];
      this.database.run(
        `UPDATE brain_subagents SET loaded_skills_json = ?, updated_at = ? WHERE agent_id = ?`,
        [JSON.stringify(next), now, agentId],
      );
    })();
  }

  appendEvent(
    agentId: string,
    voiceSessionId: string,
    eventType: BrainSubagentEventType,
    detail: Record<string, unknown>,
    now = new Date().toISOString(),
  ): void {
    this.#ready().run(
      `INSERT INTO brain_subagent_events (agent_id, voice_session_id, event_type, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [agentId, voiceSessionId, eventType, JSON.stringify(detail), now],
    );
  }

  /**
   * Keeps a call as it was made, in the transcript of the helper that made it and nowhere else: its
   * arguments can hold the key to a draft. No model is given this record with the transcript, and
   * nothing that reads messages finds it.
   */
  noteCall(agentId: string, call: NotedCall): void {
    this.transcripts.commit(`subagent:${agentId}`, {
      kind: NOTED_CALL,
      payload: JSON.stringify(call),
    });
  }

  notedCall(agentId: string, approvalId: string): NotedCall | undefined {
    const row = this.#ready()
      .query<{ payload: string }, [string, string, string]>(
        `SELECT payload FROM brain_subagent_entries
         WHERE agent_id = ? AND kind = ? AND payload ->> 'approvalId' = ?`,
      )
      .get(agentId, NOTED_CALL, approvalId);
    return row ? (JSON.parse(row.payload) as NotedCall) : undefined;
  }

  /** Noted again as its state changes. The last one counts. */
  noteOwnerCard(agentId: string, voiceSessionId: string, card: WorkerCard | UnansweredCard): void {
    this.appendEvent(agentId, voiceSessionId, "owner_card", card);
  }

  /** All that was noted of the cards that this helper has put up, in that order. */
  #cardEvents(agentId: string): (WorkerCard | UnansweredCard)[] {
    return this.#ready()
      .query<{ detail: string }, [string]>(
        `SELECT detail_json AS detail FROM brain_subagent_events
         WHERE agent_id = ? AND event_type = 'owner_card' ORDER BY seq`,
      )
      .all(agentId)
      .map(({ detail }) => JSON.parse(detail) as WorkerCard | UnansweredCard);
  }

  /** Every card that this helper has put up, as it stands now. */
  #ownerCards(agentId: string): (WorkerCard | UnansweredCard)[] {
    return latest(this.#cardEvents(agentId));
  }

  /**
   * Whether a message of this helper went out, or can have, on a card that the owner approved after
   * that time.
   */
  sentOnCardSince(agentId: string, time: string): boolean {
    const events = this.#cardEvents(agentId);
    // It is noted again with a later time once it is known what came of the message.
    const approved = events.filter(({ state }) => MAY_BE_SENT.has(state)).toReversed();
    const approvedAt = new Map(approved.map(({ id, at }) => [id, at]));
    return latest(events).some(
      ({ id, sendsMessage, isAsked, state }) =>
        sendsMessage && !isAsked && MAY_BE_SENT.has(state) && approvedAt.get(id)! >= time,
    );
  }

  /** The cards of this helper that wait for an answer. */
  unansweredCards(agentId: string): string[] {
    return this.#ownerCards(agentId).flatMap((card) => (isUnanswered(card) ? [card.id] : []));
  }

  /**
   * Notes which of these cards an instruction has taken away, and returns whether that is all of
   * them. One that the owner answered in the meantime keeps what they said.
   */
  noteReplaced(
    agentId: string,
    voiceSessionId: string,
    ids: readonly string[],
    replacedBy: string,
  ): boolean {
    const taken = this.#ownerCards(agentId).flatMap((card) =>
      !ids.includes(card.id) || isUnanswered(card) || !TAKEN_AWAY.has(card.state) ? [] : [card],
    );
    for (const card of taken) this.noteOwnerCard(agentId, voiceSessionId, { ...card, replacedBy });
    return taken.length === ids.length;
  }

  /**
   * Notes a call without a card that can do more than read, before it goes out. The `mcp_call` with
   * the same ID says how it ended, so a daemon that is killed leaves behind that nobody knows. The
   * last entry for an ID counts.
   */
  noteBegun(agentId: string, voiceSessionId: string, action: BegunAction): void {
    this.appendEvent(agentId, voiceSessionId, "mcp_begun", action);
  }

  /** Whether it has called a tool that can do more than read, whatever came of that. */
  hasActed(agentId: string): boolean {
    return (
      this.#ready()
        .query(
          `SELECT 1 FROM brain_subagent_events
           WHERE agent_id = ? AND event_type = 'mcp_call' AND detail_json ->> '$.mayChange' LIMIT 1`,
        )
        .get(agentId) !== null
    );
  }

  /** What a subagent was given in this field, as it was started and with each instruction since. */
  given(agentId: string, field: string): (string | null)[] {
    return this.#ready()
      .query<{ value: string | null }, [string, string]>(
        `SELECT detail_json ->> ? AS value FROM brain_subagent_events
         WHERE agent_id = ? AND event_type IN ('spawn', 'input') ORDER BY seq`,
      )
      .all(field, agentId)
      .map(({ value }) => value);
  }

  listEvents(agentId: string, limit = 50): BrainSubagentEventRecord[] {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.#ready()
      .query<EventRow, [string, number]>(
        `SELECT seq, agent_id, voice_session_id, event_type, detail_json, created_at
         FROM (
           SELECT seq, agent_id, voice_session_id, event_type, detail_json, created_at
           FROM brain_subagent_events
           WHERE agent_id = ?
           ORDER BY seq DESC
           LIMIT ?
         ) ORDER BY seq ASC`,
      )
      .all(agentId, bounded)
      .map((row) => ({
        seq: row.seq,
        agentId: row.agent_id,
        voiceSessionId: row.voice_session_id,
        eventType: row.event_type as BrainSubagentEventType,
        detail: safeJsonObject(row.detail_json),
        createdAt: row.created_at,
      }));
  }

  /** The newest turns, oldest first. Tool calls and results lie between them and do not count. */
  readTranscriptTurns(agentId: string, limit = 20): BrainSubagentTranscriptTurn[] {
    const rows = this.#ready()
      .query<EntryRow, [string]>(
        `SELECT sequence, kind, payload, capture_role, capture_text, committed_at
         FROM brain_subagent_entries
         WHERE agent_id = ? AND kind = 'message'
         ORDER BY sequence DESC`,
      )
      .iterate(agentId);

    const turns: BrainSubagentTranscriptTurn[] = [];
    for (const row of rows) {
      if (turns.length >= limit) break;
      if (row.capture_role && row.capture_text) {
        turns.push({
          sequence: row.sequence,
          role: row.capture_role,
          text: row.capture_text,
          committedAt: row.committed_at,
        });
        continue;
      }
      // Fallback: extract text from serialized Pi message payload when capture was excluded by untrusted taint.
      const extracted = extractMessageTurn(row.payload);
      if (extracted) {
        turns.push({
          sequence: row.sequence,
          role: extracted.role,
          text: extracted.text,
          committedAt: row.committed_at,
        });
      }
    }
    return turns.toReversed();
  }
}

/**
 * Scrubs every string value in a scratchpad of credential shapes and environment secrets. Key
 * names are kept as they are, so a stored `nextPageToken` cursor is not redacted by its name.
 */
export function sanitizeScratchpad(scratchpad: Record<string, unknown>): Record<string, unknown> {
  const secrets = new Set(environmentSecrets(process.env));
  const scrub = (value: unknown): unknown => {
    if (typeof value === "string") return sanitize({ value }, secrets).value;
    if (Array.isArray(value)) return value.map(scrub);
    if (value !== null && typeof value === "object") {
      const copy: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        Object.defineProperty(copy, key, {
          value: scrub(item),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return copy;
    }
    return value;
  };
  const plain = JSON.parse(JSON.stringify(scratchpad) ?? "{}") as unknown;
  const safe = scrub(plain);
  return safe !== null && typeof safe === "object" && !Array.isArray(safe)
    ? (safe as Record<string, unknown>)
    : {};
}

/**
 * Scrubs and serializes a scratchpad, refusing one over the size limit whole rather than silently
 * cutting values a later turn depends on.
 */
export function serializeScratchpad(scratchpad: Record<string, unknown>): {
  safe: Record<string, unknown>;
  serialized: string;
} {
  const tooLarge = (bytes: number) =>
    new Error(
      `Subagent scratchpad is ${bytes} bytes; the limit is ${MAX_SUBAGENT_SCRATCHPAD_BYTES} bytes. Store a filtered or paginated subset instead.`,
    );
  const rawBytes = Buffer.byteLength(JSON.stringify(scratchpad) ?? "{}", "utf8");
  if (rawBytes > MAX_SUBAGENT_SCRATCHPAD_BYTES) throw tooLarge(rawBytes);
  const safe = sanitizeScratchpad(scratchpad);
  const serialized = JSON.stringify(safe);
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > MAX_SUBAGENT_SCRATCHPAD_BYTES) throw tooLarge(bytes);
  return { safe, serialized };
}

function safeJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function extractMessageTurn(
  payload: string,
): { role: "user" | "assistant"; text: string } | undefined {
  try {
    const outer = JSON.parse(payload) as {
      message?: { role?: unknown; content?: unknown };
    };
    const msg = outer?.message;
    if (!msg || (msg.role !== "user" && msg.role !== "assistant")) return;
    if (typeof msg.content === "string" && msg.content.trim()) {
      return { role: msg.role, text: msg.content.trim() };
    }
    if (Array.isArray(msg.content)) {
      const parts = msg.content
        .map((part) =>
          part &&
          typeof part === "object" &&
          "type" in part &&
          part.type === "text" &&
          "text" in part &&
          typeof part.text === "string"
            ? part.text
            : "",
        )
        .filter(Boolean);
      const joined = parts.join("\n").trim();
      if (joined) return { role: msg.role, text: joined };
    }
  } catch {
    // Ignore malformed payload.
  }
}

/** Daemon startup sweep: marks turns left `running` by a stopped daemon `interrupted`. */
export function sweepInterruptedOnStartup(
  store: BrainSubagentStore,
  now = new Date().toISOString(),
): number {
  return store.abandonUnsettled(now);
}
