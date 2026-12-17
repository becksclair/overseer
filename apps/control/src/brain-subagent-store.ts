import type { Database } from "bun:sqlite";
import type { BrainTranscriptRecord, BrainTranscripts } from "@overseer/brain-operator";
import type { OperatorModelSelection } from "@overseer/operator-contract";
import { z } from "zod";

export const brainSubagentTypeSchema = z.enum(["plugin", "general"]);
export type BrainSubagentType = z.infer<typeof brainSubagentTypeSchema>;

export const brainSubagentStatusSchema = z.enum([
  "idle",
  "running",
  "completed",
  "failed",
  "cancelled",
  "closed",
]);
export type BrainSubagentStatus = z.infer<typeof brainSubagentStatusSchema>;

export type BrainSubagentEventType =
  | "spawn"
  | "input"
  | "skill_loaded"
  | "reference_loaded"
  | "codemode_run"
  | "mcp_call"
  | "approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "closed";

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

/** Schema 59: durable Brain subagent metadata, isolated child transcripts, and structured call events. */
export function migrateBrainSubagents(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS brain_subagents (
      agent_id TEXT PRIMARY KEY,
      voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
      agent_type TEXT NOT NULL CHECK (agent_type IN ('plugin', 'general')),
      task_name TEXT NOT NULL,
      plugins_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL
        CHECK (status IN ('idle', 'running', 'completed', 'failed', 'cancelled', 'closed')),
      model_json TEXT NOT NULL,
      summary TEXT,
      last_error TEXT,
      loaded_skills_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT
    ) STRICT;

    CREATE INDEX IF NOT EXISTS brain_subagents_session_gen
      ON brain_subagents (voice_session_id, thread_generation, updated_at DESC);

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

    CREATE INDEX IF NOT EXISTS brain_subagent_events_agent
      ON brain_subagent_events (agent_id, seq);
    CREATE INDEX IF NOT EXISTS brain_subagent_events_session
      ON brain_subagent_events (voice_session_id, seq);
  `);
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
  constructor(private readonly database: Database) {}

  /** Pi transcript adapter for `subagent:<agentId>` threads. */
  readonly transcripts: BrainTranscripts = {
    load: (threadId) => {
      const agentId = parseSubagentThreadId(threadId);
      return this.database
        .query<EntryRow, [string]>(
          `SELECT sequence, kind, payload, capture_role, capture_text, committed_at
           FROM brain_subagent_entries WHERE agent_id = ? ORDER BY sequence`,
        )
        .all(agentId)
        .map((row) => {
          const record: BrainTranscriptRecord = { kind: row.kind, payload: row.payload };
          if (row.capture_role !== null && row.capture_text !== null) {
            record.capture = { role: row.capture_role, text: row.capture_text };
          }
          return record;
        });
    },
    commit: (threadId, record) => {
      const agentId = parseSubagentThreadId(threadId);
      const committedAt = new Date().toISOString();
      this.database.transaction(() => {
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
      })();
    },
  };

  create(input: {
    agentId: string;
    voiceSessionId: string;
    threadGeneration: number;
    agentType: BrainSubagentType;
    taskName: string;
    plugins: readonly string[];
    model: OperatorModelSelection;
    loadedSkills?: readonly string[];
    now?: string;
  }): BrainSubagentRecord {
    const now = input.now ?? new Date().toISOString();
    this.database.run(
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
    return this.get(input.agentId)!;
  }

  get(agentId: string): BrainSubagentRecord | undefined {
    const row = this.database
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
    return this.database
      .query<SubagentRow, (string | number)[]>(
        `SELECT * FROM brain_subagents WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC, created_at DESC LIMIT ?`,
      )
      .all(...params)
      .map(mapSubagent);
  }

  updateStatus(
    agentId: string,
    status: BrainSubagentStatus,
    details: { summary?: string | null; lastError?: string | null; now?: string } = {},
  ): BrainSubagentRecord | undefined {
    const now = details.now ?? new Date().toISOString();
    const closedAt = status === "closed" ? now : null;
    this.database.run(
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
    return this.get(agentId);
  }

  /** Marks any in-memory subagents left `idle`/`running` by a prior crashed/restarted daemon as cancelled. */
  abandonUnsettled(now = new Date().toISOString()): number {
    const result = this.database.run(
      `UPDATE brain_subagents
       SET status = 'cancelled',
           last_error = COALESCE(last_error, 'Daemon restarted before subagent completed.'),
           updated_at = ?
       WHERE status IN ('idle', 'running')`,
      [now],
    );
    return result.changes;
  }

  recordLoadedSkill(agentId: string, skillKey: string, now = new Date().toISOString()): void {
    this.database.transaction(() => {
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
    this.database.run(
      `INSERT INTO brain_subagent_events (agent_id, voice_session_id, event_type, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [agentId, voiceSessionId, eventType, JSON.stringify(detail), now],
    );
  }

  listEvents(agentId: string, limit = 50): BrainSubagentEventRecord[] {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.database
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

  readTranscriptTurns(agentId: string, limit = 20): BrainSubagentTranscriptTurn[] {
    const bounded = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.database
      .query<EntryRow, [string, number]>(
        `SELECT sequence, kind, payload, capture_role, capture_text, committed_at
         FROM (
           SELECT sequence, kind, payload, capture_role, capture_text, committed_at
           FROM brain_subagent_entries
           WHERE agent_id = ? AND kind = 'message'
           ORDER BY sequence DESC
           LIMIT ?
         ) ORDER BY sequence ASC`,
      )
      .all(agentId, bounded * 3);

    const turns: BrainSubagentTranscriptTurn[] = [];
    for (const row of rows) {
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
    return turns.slice(-bounded);
  }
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
