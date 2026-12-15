import type { Database } from "bun:sqlite";
import {
  currentModelToolName,
  requestedModelSchema,
  type OperatorToolBinding,
} from "@overseer/operator-contract";
import { PERSONA_VOICE_PATTERNS } from "@overseer/personas";
import { providerSchema } from "@overseer/protocol";
import { z } from "zod";
import { brainThreadId } from "../brain-transcript-store.ts";
import { daemonToolScopeKey, type DaemonToolScope } from "../daemon-tool-approvals.ts";
import { findProceduresToolName } from "./discovery.ts";
import { sha256 } from "./skill.ts";

const reads = {
  get_daemon_health: "daemon health",
  [currentModelToolName]: "requested model and effort",
  get_session_voice: "saved session voice",
} as const;
type ReadTool = keyof typeof reads;

const confirmedReads = {
  get_daemon_health: z.strictObject({
    kind: z.literal("result"),
    ok: z.literal(true),
    operator: z
      .strictObject({ status: z.enum(["connecting", "available", "unavailable", "failed"]) })
      .optional(),
  }),
  [currentModelToolName]: z.strictObject({
    kind: z.literal("untrusted"),
    source: z.literal("current-model"),
    data: requestedModelSchema,
  }),
  get_session_voice: z.strictObject({
    kind: z.literal("untrusted"),
    source: z.literal("session-voice"),
    data: z
      .strictObject({ provider: providerSchema, voice: z.string() })
      .refine((value) => PERSONA_VOICE_PATTERNS[value.provider].test(value.voice)),
  }),
} satisfies Record<ReadTool, z.ZodType>;
// The one search result that puts no saved text in the conversation.
const emptySearch = z.strictObject({ kind: z.literal("unavailable"), reason: z.string() });
const maxActions = 16;

// Schema 55 stores a closed set of stamps in the tool column. A successful health
// read can still leave operator readiness pending. Never infer this from an error,
// a missing snapshot or "unavailable" (which can mean missing credentials).
const pending = "get_daemon_health:pending";
const ready = "get_daemon_health:ready";
function readStamp(
  tool: string,
  result: unknown,
): ReadTool | typeof pending | typeof ready | undefined {
  if (!Object.hasOwn(confirmedReads, tool)) return;
  const name = tool as ReadTool;
  const parsed = confirmedReads[name].safeParse(result);
  if (!parsed.success) return;
  if (parsed.data.kind === "result") {
    if (parsed.data.operator?.status === "connecting") return pending;
    if (parsed.data.operator?.status === "available") return ready;
  }
  return name;
}

/** An empty search proves nothing, but its stamp keeps it from looking like an unexplained step. */
const foundNothing = (tool: string, result: unknown) =>
  tool === findProceduresToolName && emptySearch.safeParse(result).success;

export function migrateBrainEvidence(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS brain_learning_actions (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      dispatch_id TEXT NOT NULL REFERENCES task_dispatches(command_id) ON DELETE CASCADE,
      owner_hash TEXT NOT NULL, source_ref TEXT NOT NULL,
      action_id TEXT NOT NULL, tool TEXT NOT NULL,
      PRIMARY KEY (dispatch_id, action_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS brain_learning_source ON brain_learning_actions(source_ref);
  `);
}

const reference = (scope: DaemonToolScope) => `brain:${sha256(daemonToolScopeKey(scope))}`;
const actionId = (ref: string, id: string) => sha256(JSON.stringify([ref, id]));

/** Wrap only the local owner's foreground registry. Stamping cannot change a tool's result. */
export function bindBrainEvidence(
  db: Database,
  scope: DaemonToolScope,
  binding: OperatorToolBinding,
  isCurrent: () => boolean,
): OperatorToolBinding {
  const ownerId = sha256(scope.ownerId);
  const ref = reference({ ...scope, ownerId });
  return {
    ...binding,
    async invoke(name, args, call) {
      const result = await binding.invoke(name, args, call);
      try {
        const stamp = foundNothing(name, result) ? findProceduresToolName : readStamp(name, result);
        if (
          scope.ownerId &&
          call.toolCallId &&
          !call.signal?.aborted &&
          !call.untrustedSources?.length &&
          stamp &&
          isCurrent()
        ) {
          db.query(`INSERT OR IGNORE INTO brain_learning_actions
            SELECT session_id, command_id, ?, ?, ?, ? FROM command_receipts
            WHERE session_id = ? AND command_id = ? AND command_type = 'TaskSteer'
              AND envelope_json ->> '$.ingestionPolicy' = 'eligible'
              AND envelope_json ->> '$.source' = 'desktop'
              AND envelope_json ->> '$.taskId' = ?
              AND envelope_json ->> '$.connectionEpoch' = ?`).run(
            ownerId,
            ref,
            actionId(ref, call.toolCallId),
            stamp,
            scope.sessionId,
            scope.dispatchId,
            scope.taskId,
            scope.connectionEpoch,
          );
        }
      } catch {
        // Missing proof makes the whole task ineligible, even if its other reads succeeded.
      }
      return result;
    },
  };
}

export type BrainFilter = {
  sessionId?: string;
  ownerId?: string;
  threadGeneration?: number;
  dispatchId?: string;
  recoveryOnly?: boolean;
  /**
   * Pass over single reads that needed no recovery. A scheduled review learns nothing from one,
   * and it stays unreviewed so the owner can still say "learn that".
   */
  skipRoutineReads?: boolean;
  latestOnly?: boolean;
  /** Report a prior review to the owner without offering it for publication again. */
  reviewedOnly?: boolean;
  /** When "learn that" was itself accepted, resolve the task immediately before it. */
  beforeDispatchId?: string;
};

type Action = {
  actionId: string;
  tool: ReadTool;
  kind: "dynamic_tool";
  status: "completed";
  readiness?: "pending" | "ready";
};
export type BrainEvidence = {
  sourceRef: string;
  threadId: string;
  completedAt: string;
  status: "completed";
  request: string;
  requestedTools: ReadTool[];
  outcome: string;
  actions: Action[];
  recovered: boolean;
  retry?: { basis: "operator readiness recheck"; earlier: Action; verified: Action };
  correction?: {
    basis: "owner correction" | "requested read after unrelated read";
    earlier: Action;
    verified: Action;
  };
};

type Task = DaemonToolScope & {
  sourceRef: string;
  completedAt: string;
  accepted: number;
  terminal: number;
  instruction: string;
};

const threadRef = (task: Task) => sha256(brainThreadId(task.sessionId, task.threadGeneration));

// This view remains live through acknowledgement and publication. A pre-migration
// ledger has no server proofs. Its existing T3 reader and checkpoint still work.
export function installBrainHistory(db: Database) {
  if (
    !db
      .query(
        "SELECT 1 FROM ledger.sqlite_schema WHERE type='table' AND name='brain_learning_actions'",
      )
      .get()
  )
    return;
  db.exec(`
    CREATE TEMP VIEW brainAdmissions AS
    SELECT d.session_id AS sessionId, d.command_id AS dispatchId, d.task_id AS taskId,
      d.connection_epoch AS connectionEpoch, b.thread_generation AS threadGeneration,
      b.context_epoch AS contextEpoch, a.sequence AS accepted, c.history_generation AS historyGeneration,
      d.instruction, d.state
    FROM ledger.task_dispatches d
    JOIN ledger.operator_thread_bindings b ON b.voice_session_id = d.session_id
    JOIN ledger.command_receipts c ON c.command_id = d.command_id AND c.session_id = d.session_id
    JOIN ledger.session_events a ON a.session_id = d.session_id AND a.command_id = d.command_id
    WHERE b.status = 'active' AND b.driver = 'brain' AND b.agent = 'brain'
      AND b.opencode_session_id = d.session_id || '/' || b.thread_generation
      AND a.sequence > b.context_start_sequence AND a.event_type = 'TaskAccepted'
      AND a.connection_epoch = d.connection_epoch AND a.history_generation = c.history_generation
      AND a.envelope_json ->> '$.taskId' = d.task_id
      AND a.envelope_json ->> '$.source' = 'operator'
      AND a.envelope_json ->> '$.ingestionPolicy' = 'eligible'
      AND d.transcript_tail_json IS NULL AND d.queued_at IS NULL
      AND c.command_type = 'TaskSteer' AND c.state = 'succeeded'
      AND c.envelope_json ->> '$.commandId' = d.command_id
      AND c.envelope_json ->> '$.sessionId' = d.session_id
      AND c.envelope_json ->> '$.source' = 'desktop'
      AND c.envelope_json ->> '$.ingestionPolicy' = 'eligible'
      AND c.envelope_json ->> '$.taskId' = d.task_id
      AND c.envelope_json ->> '$.connectionEpoch' = d.connection_epoch
      AND c.envelope_json ->> '$.payload.instruction' = d.instruction
      AND length(d.instruction) BETWEEN 1 AND 256
      AND c.envelope_json ->> '$.payload.includeTranscriptTail' IS NOT 1
      -- The Mac composer sends [] for a plain typed request. Other clients can omit the field.
      AND coalesce(c.envelope_json -> '$.payload.attachmentIds', '[]') = '[]'
      AND NOT EXISTS (SELECT 1 FROM ledger.session_events x
        WHERE x.session_id = d.session_id AND x.command_id = d.command_id
          AND (x.envelope_json ->> '$.ingestionPolicy' IS NOT 'eligible'
            OR x.history_generation <> c.history_generation
            OR x.event_type IN ('TaskFailed', 'TaskCancelled')
            OR (x.event_type = 'TaskAccepted' AND x.sequence <> a.sequence)))
      AND NOT EXISTS (SELECT 1 FROM ledger.delegation_steers x
        WHERE x.session_id = d.session_id AND x.task_id = d.task_id
          AND x.state IN ('dispatching','completed','indeterminate'))
      AND NOT EXISTS (SELECT 1 FROM ledger.deletion_operation_sessions x WHERE x.session_id = d.session_id);

    CREATE TEMP VIEW brainTasks AS
    SELECT DISTINCT s.source_ref AS sourceRef, s.owner_hash AS ownerId, a.*,
      e.sequence AS terminal, e.created_at AS completedAt
    FROM ledger.brain_learning_actions s
    JOIN brainAdmissions a ON a.dispatchId = s.dispatch_id AND a.sessionId = s.session_id
    JOIN ledger.session_events e ON e.session_id = a.sessionId AND e.command_id = a.dispatchId
    WHERE a.state = 'completed' AND e.event_type = 'TaskCompleted' AND e.sequence > a.accepted
      AND e.connection_epoch = a.connectionEpoch AND e.history_generation = a.historyGeneration
      AND e.envelope_json ->> '$.taskId' = a.taskId
      AND e.envelope_json ->> '$.source' = 'operator'
      AND e.envelope_json ->> '$.ingestionPolicy' = 'eligible'
      AND NOT EXISTS (SELECT 1 FROM ledger.session_events x
        WHERE x.session_id = a.sessionId AND x.command_id = a.dispatchId
          AND x.event_type = 'TaskCompleted' AND x.sequence <> e.sequence);
  `);
}

const available = (db: Database) =>
  !!db.query("SELECT 1 FROM sqlite_temp_schema WHERE name='brainTasks'").get();

// Only direct diagnostic requests have a representation here. Reject quotations,
// links and other material instead of trying to redact or summarize free text.
const requestWords = new Set(
  "a and are brain can check could current currently daemon effort for get health in is look me model my now of on only our please provider read report requested right saved session show tell the then this up using voice we what which you your".split(
    " ",
  ),
);

function intent(instruction: string) {
  const text = instruction
    .trim()
    .toLowerCase()
    .replace(/^kate\b[\s,.:!-]*/, "")
    .replace(/\bwhat['’]s\b/g, "what is")
    .replace(/[\s,.:?!—-]+/g, " ")
    .trim();
  if (
    /^(?:please )?(?:check|get|read|report|show) (?:the )?daemon health and (?:the )?operator availability$/.test(
      text,
    )
  )
    return { tools: ["get_daemon_health"] as ReadTool[], correction: false, readiness: true };
  const request = text.replace(/^(?:no|correction) /, "").replace(/^i (?:meant|asked for) /, "");
  const words = new Set(request.split(" "));
  if ([...words].some((word) => !requestWords.has(word))) return;
  const tools: ReadTool[] = [];
  if (words.has("health") && words.has("daemon")) tools.push("get_daemon_health");
  if (words.has("model") || words.has("effort")) tools.push(currentModelToolName);
  if (words.has("voice")) tools.push("get_session_voice");
  if (!tools.length) return;
  return { tools, correction: text !== request };
}

function actionsFor(db: Database, task: Task): Action[] | undefined {
  if (reference(task) !== task.sourceRef) return;
  const stamps = db
    .query<
      {
        action_id: string;
        tool: string;
        source_ref: string;
        owner_hash: string;
        session_id: string;
      },
      [string]
    >(`
    SELECT action_id, tool, source_ref, owner_hash, session_id FROM ledger.brain_learning_actions WHERE dispatch_id = ? LIMIT ${maxActions + 1}
  `)
    .all(task.dispatchId);
  if (!stamps.length || stamps.length > maxActions) return;
  const steps = db
    .query<
      { itemId: string | null; tool: string | null },
      [string, string, number, number, number, string]
    >(`
    SELECT CASE WHEN event_type = 'TaskProgress' AND sequence > ?3 AND sequence < ?4
      AND connection_epoch = ?5 AND envelope_json ->> '$.source' = 'operator'
      AND envelope_json ->> '$.ingestionPolicy' = 'eligible'
      AND envelope_json ->> '$.taskId' = ?6 THEN envelope_json ->> '$.payload.itemId' END AS itemId,
      CASE WHEN envelope_json ->> '$.ingestionPolicy' = 'eligible'
        THEN envelope_json ->> '$.payload.message' END AS tool
    FROM ledger.session_events WHERE session_id = ?1 AND command_id = ?2
      AND event_type IN ('TaskProgress','TaskDisplay','TaskQuestion','TaskApprovalRequired','TaskArtifact')
    ORDER BY sequence LIMIT ${maxActions + 1}
  `)
    .all(
      task.sessionId,
      task.dispatchId,
      task.accepted,
      task.terminal,
      task.connectionEpoch,
      task.taskId,
    );
  if (steps.length !== stamps.length) return;
  const remaining = new Map(stamps.map((stamp) => [stamp.action_id, stamp]));
  const actions: Action[] = [];
  for (const step of steps) {
    if (!step.itemId || typeof step.itemId !== "string") return;
    const id = actionId(task.sourceRef, step.itemId);
    const stamp = remaining.get(id);
    if (
      !stamp ||
      stamp.source_ref !== task.sourceRef ||
      stamp.owner_hash !== task.ownerId ||
      stamp.session_id !== task.sessionId
    )
      return;
    const readiness =
      stamp.tool === pending ? "pending" : stamp.tool === ready ? "ready" : undefined;
    const tool = readiness ? "get_daemon_health" : stamp.tool;
    if (tool !== step.tool) return;
    remaining.delete(id);
    if (tool === findProceduresToolName) continue;
    if (!Object.hasOwn(reads, tool)) return;
    actions.push({
      actionId: id,
      tool: tool as ReadTool,
      kind: "dynamic_tool",
      status: "completed",
      ...(readiness && { readiness }),
    });
  }
  return actions;
}

function episode(db: Database, task: Task): BrainEvidence | null {
  const request = intent(task.instruction);
  if (!request) return null;
  const actions = actionsFor(db, task);
  if (!actions || !request.tools.every((tool) => actions.some((action) => action.tool === tool)))
    return null;

  const verified = actions.at(-1)!;
  if (!request.tools.includes(verified.tool)) return null;
  let retry: BrainEvidence["retry"];
  let correction: BrainEvidence["correction"];
  if (request.readiness) {
    if (verified.readiness !== "ready") return null;
    if (actions.length === 2 && actions[0]!.readiness === "pending") {
      retry = { basis: "operator readiness recheck", earlier: actions[0]!, verified };
    } else if (actions.length !== 1) return null;
  } else if (request.correction) {
    // Look up the immediately preceding admission before testing eligibility.
    // Filtering first could misattribute a correction to an older task.
    const previous = db
      .query<Task, [string, number]>(`
      SELECT * FROM brainTasks WHERE sessionId = ?1 AND accepted = (
        SELECT MAX(sequence) FROM ledger.session_events WHERE session_id = ?1
          AND event_type = 'TaskAccepted' AND sequence < ?2)
        AND completedAt >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')
    `)
      .get(task.sessionId, task.accepted);
    if (
      !previous ||
      previous.ownerId !== task.ownerId ||
      previous.connectionEpoch !== task.connectionEpoch ||
      previous.terminal >= task.accepted ||
      intent(previous.instruction)?.correction !== false
    )
      return null;
    const prior = actionsFor(db, previous);
    if (prior?.length !== 1 || actions.length !== 1 || prior[0]!.tool === verified.tool)
      return null;
    const earlier = prior[0]!;
    correction = { basis: "owner correction", earlier, verified };
  } else if (
    request.tools.length === 1 &&
    actions.length === 2 &&
    actions[0]!.tool !== verified.tool
  ) {
    correction = { basis: "requested read after unrelated read", earlier: actions[0]!, verified };
  }
  return {
    sourceRef: task.sourceRef,
    threadId: threadRef(task),
    completedAt: task.completedAt,
    status: "completed",
    request: request.readiness
      ? "Check daemon health and operator availability"
      : `Check ${request.tools.map((tool) => reads[tool]).join(" and ")}`,
    requestedTools: request.tools,
    outcome: request.readiness
      ? "Confirmed aggregate operator availability"
      : `Confirmed read of ${reads[verified.tool]}`,
    actions,
    recovered: !!correction || !!retry,
    ...(retry && { retry }),
    ...(correction && { correction }),
  };
}

/** Re-evaluate the exact proof inside the publisher's ledger snapshot. */
export function eligibleBrainSource(db: Database, ref: string) {
  if (!available(db)) return false;
  const task = db.query<Task, [string]>("SELECT * FROM brainTasks WHERE sourceRef = ?").get(ref);
  return !!task && !!episode(db, task);
}

/** Match the whole direct request. A quote, a question or a second instruction never qualifies. */
export function isLearnThatRequest(text: string): boolean {
  return (
    typeof text === "string" &&
    text.length <= 80 &&
    /^(?:kate[ \t]*[,!:]?[ \t]+)?(?:please[ \t]+)?learn[ \t]+that[.!]?$/i.test(text.trim())
  );
}

export function findBrainEvidence(
  db: Database,
  filter: BrainFilter,
  oldest = false,
  threadId?: string | null,
) {
  if (!available(db)) return null;
  const { sessionId, threadGeneration, ownerId, dispatchId, latestOnly, beforeDispatchId } = filter;
  if (beforeDispatchId !== undefined && !latestOnly) return null;
  let latest: string | undefined;
  if (latestOnly) {
    if (!sessionId || !threadGeneration || !ownerId) return null;
    const accepted = db
      .query<{ command_id: string }, [string]>(`
      SELECT command_id FROM ledger.session_events WHERE session_id = ? AND event_type = 'TaskAccepted'
      ORDER BY sequence DESC LIMIT 2
    `)
      .all(sessionId);
    if (beforeDispatchId !== undefined) {
      // Only a direct learning request may select its immediate predecessor.
      if (accepted[0]?.command_id !== beforeDispatchId) return null;
      const command = db
        .query<{ instruction: string }, [string, string, number]>(`
        SELECT instruction FROM brainAdmissions
        WHERE dispatchId = ? AND sessionId = ? AND threadGeneration = ?
          AND state IN ('pending','dispatching','active','completed')
      `)
        .get(beforeDispatchId, sessionId, threadGeneration);
      if (!command || !isLearnThatRequest(command.instruction)) return null;
    }
    latest = accepted[beforeDispatchId === undefined ? 0 : 1]?.command_id;
    if (!latest || (dispatchId !== undefined && dispatchId !== latest)) return null;
  }
  const direction = oldest ? "ASC" : "DESC";
  const candidates = db
    .query<Task, [string | null, number | null, string | null, string | null]>(`
    SELECT * FROM brainTasks WHERE completedAt >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')
      AND sourceRef ${filter.reviewedOnly ? "" : "NOT"} IN (SELECT source_ref FROM reviewed)
      AND (?1 IS NULL OR sessionId = ?1) AND (?2 IS NULL OR threadGeneration = ?2)
      AND (?3 IS NULL OR ownerId = ?3) AND (?4 IS NULL OR dispatchId = ?4)
    ORDER BY completedAt ${direction}, accepted ${direction}, sourceRef
  `)
    .iterate(
      sessionId ?? null,
      threadGeneration ?? null,
      ownerId === undefined ? null : sha256(ownerId),
      latest ?? dispatchId ?? null,
    );
  for (const task of candidates) {
    if (
      threadId != null &&
      threadId !== threadRef(task) &&
      threadId !== brainThreadId(task.sessionId, task.threadGeneration)
    )
      continue;
    const packet = episode(db, task);
    if (!packet) continue;
    if (
      packet.recovered ||
      (!filter.recoveryOnly && !(filter.skipRoutineReads && packet.requestedTools.length === 1))
    )
      return packet;
  }
  return null;
}
