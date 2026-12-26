import { parseThreadId } from "./brain-transcript-store.ts";
import {
  PointerDeltaTracker,
  pointerHandle,
  pointersToldInIndex,
  type ContextPointerState,
  type UpsertContextPointerInput,
} from "./context-pointers.ts";
import type { Ledger } from "./ledger.ts";
import { inOneTransaction } from "./leg-reads.ts";
import { linkWork, type WorkKind } from "./main-conversation.ts";

const agentStates = {
  idle: "parked",
  running: "active",
  completed: "completed",
  closed: "completed",
  failed: "failed",
  interrupted: "failed",
  cancelled: "cancelled",
} as const;
const workerStates = {
  open: "active",
  manual: "waiting",
  stopped: "cancelled",
  cancelling: "waiting",
  launching: "parked",
} as const;

/** Project only durable, session-bound handles. No global watch list, plugin discovery,
 * remote reads, caller content or transcript scan on the synchronous recall path. */
export function refreshScopedPointers(ledger: Ledger, sessionId: string) {
  const generations = JSON.stringify(ledger.currentGenerations(sessionId));
  const db = ledger.database;
  const store = ledger.contextPointers;
  const project = (
    input: Pick<UpsertContextPointerInput, "refId" | "title" | "summary" | "createdAt"> & {
      kind: WorkKind;
    },
    state: ContextPointerState,
    changedAt?: string,
  ) => {
    const old = store.getByRef(sessionId, input.kind, input.refId);
    if (old?.state === state && (!changedAt || old.updatedAt >= changedAt)) return;
    const now = changedAt ?? (old ? new Date().toISOString() : input.createdAt);
    store.upsertPointer({
      ...input,
      parentSessionId: sessionId,
      state,
      // A coding worker was launched by this session on the owner's own T3 host.
      // Never override an existing record's stricter provenance.
      trust: old?.trust ?? (input.kind === "t3_thread" ? "owner_memory" : "untrusted_external"),
      now,
      completedAt: ["completed", "failed", "cancelled"].includes(state) ? now : null,
    });
  };
  for (const row of db
    .query<
      {
        agent_id: string;
        status: keyof typeof agentStates;
        created_at: string;
        updated_at: string;
        task_name: string;
      },
      [string, string]
    >(`SELECT agent_id,status,created_at,updated_at,task_name FROM brain_subagents
    WHERE voice_session_id=? AND thread_generation IN (SELECT value FROM json_each(?))
      AND agent_type='general' AND plugins_json='[]'`)
    .iterate(sessionId, generations)) {
    project(
      {
        kind: "subagent",
        refId: row.agent_id,
        title: "General subagent",
        summary: row.task_name.trim().slice(0, 420) || "Delegated task",
        createdAt: row.created_at,
      },
      agentStates[row.status],
      row.updated_at,
    );
  }
  for (const row of db
    .query<
      {
        thread_id: string;
        project_id: string;
        job_id: string;
        state: keyof typeof workerStates;
        created_at: number;
      },
      [string, string]
    >(`SELECT thread_id,project_id,job_id,state,created_at FROM coding_worker_jobs
    WHERE session_id=? AND thread_generation IN (SELECT value FROM json_each(?))
      AND thread_id IS NOT NULL`)
    .iterate(sessionId, generations)) {
    project(
      {
        kind: "t3_thread",
        refId: row.thread_id,
        title: "T3 coding job " + row.job_id.slice(0, 12),
        summary:
          "Coding worker project: " + row.project_id.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 100),
        createdAt: new Date(row.created_at).toISOString(),
      },
      workerStates[row.state],
    );
  }
  for (const row of db
    .query<
      {
        run_id: string;
        claimed_at: number;
        completed_at: number | null;
        task_id: string | null;
      },
      [string, string]
    >(`SELECT r.run_id,r.claimed_at,r.completed_at,json_extract(c.scope_key,'$[1]') AS task_id
    FROM daemon_reminder_creates c JOIN routine_runs r ON r.routine_id=c.reminder_id
    WHERE c.session_id=? AND c.status='created'
      AND json_extract(c.scope_key,'$[3]') IN (SELECT value FROM json_each(?))`)
    .iterate(sessionId, generations)) {
    if (row.task_id && !store.getByRef(sessionId, "routine_run", row.run_id))
      linkWork(db, { sessionId, kind: "routine_run", refId: row.run_id }, [row.task_id]);
    project(
      {
        kind: "routine_run",
        refId: row.run_id,
        title: "Scheduled routine",
        summary: "Scheduled reminder run",
        createdAt: new Date(row.claimed_at).toISOString(),
      },
      row.completed_at === null ? "active" : "completed",
      new Date(row.completed_at ?? row.claimed_at).toISOString(),
    );
  }
}

const stateOf = (column: string, states: Record<string, ContextPointerState>) =>
  `CASE ${column} ${Object.entries(states)
    .map(([from, to]) => `WHEN '${from}' THEN '${to}'`)
    .join(" ")} END`;

/**
 * Legs with work whose pointer is missing or no longer says how the work stands. The database works
 * that out alone, so the cost of a start does not grow with the sessions that have nothing to do.
 */
const LAGGING_LEGS = `
  SELECT DISTINCT work.session_id AS sessionId FROM (
    SELECT voice_session_id AS session_id, thread_generation, 'subagent' AS kind,
      agent_id AS ref_id, ${stateOf("status", agentStates)} AS state, updated_at AS changed_at
    FROM brain_subagents WHERE agent_type = 'general' AND plugins_json = '[]'
    UNION ALL
    SELECT session_id, thread_generation, 't3_thread', thread_id,
      ${stateOf("state", workerStates)}, ''
    FROM coding_worker_jobs WHERE thread_id IS NOT NULL
    UNION ALL
    SELECT c.session_id, json_extract(c.scope_key, '$[3]'), 'routine_run', r.run_id,
      iif(r.completed_at IS NULL, 'active', 'completed'), ''
    FROM daemon_reminder_creates c JOIN routine_runs r ON r.routine_id = c.reminder_id
    WHERE c.status = 'created'
  ) work
  JOIN conversation_legs leg ON leg.session_id = work.session_id AND leg.withheld = 0
  JOIN operator_thread_bindings current ON current.voice_session_id = work.session_id
    AND current.status = 'active' AND current.thread_generation = work.thread_generation
  LEFT JOIN context_pointers p ON p.parent_session_id = work.session_id
    AND p.kind = work.kind AND p.ref_id = work.ref_id
  WHERE p.pointer_id IS NULL OR p.state <> work.state OR p.updated_at < work.changed_at`;

/**
 * Brings the pointers of every leg up to date. Work begins and ends while its own session is idle,
 * and the other legs read the pointers as they are.
 */
export function refreshOpenPointers(ledger: Ledger) {
  if (!ledger.conversation.id) return;
  const legs = ledger.database.query<{ sessionId: string }, []>(LAGGING_LEGS).all();
  if (legs.length === 0) return;
  // The first start after an update can find thousands of them. One commit writes them all.
  inOneTransaction(ledger.database, () => {
    for (const { sessionId } of legs) refreshScopedPointers(ledger, sessionId);
  });
}

/** A fresh tracker per open operator: never reuse a snapshot after a rebind or a failed write. */
export function brainPointerIndex(
  ledger: Ledger,
  threadId: string,
  allowed: (sessionId: string) => boolean,
) {
  const tracker = new PointerDeltaTracker();
  return {
    reset: () => tracker.reset(threadId),
    consume() {
      const { voiceSessionId: id, threadGeneration } = parseThreadId(threadId);
      if (!allowed(id) || !ledger.isCurrentGeneration(id, threadGeneration)) {
        tracker.reset(threadId);
        return;
      }
      refreshScopedPointers(ledger, id);
      // Raw untrusted text belongs only in an explicit nonce-fenced, capture-excluding peek.
      const listed = ledger.contextPointers.listPointers(id);
      const cue = tracker.consumePointerDeltaCue(
        threadId,
        listed.map((p) => (p.trust === "owner_memory" ? p : pointerHandle(p))),
        { viewerSessionId: id },
      );
      // It says what the session's own recaps say, so the thread has read the ones it has words of.
      if (cue) {
        const told = new Set(pointersToldInIndex(cue));
        ledger.contextPointers.recordRead(
          id,
          threadId,
          listed.filter((p) => p.parentSessionId === id && told.has(p.pointerId)),
        );
      }
      return cue;
    },
  };
}
