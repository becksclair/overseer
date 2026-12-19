import { parseThreadId } from "./brain-transcript-store.ts";
import {
  PointerDeltaTracker,
  type ContextPointerState,
  type UpsertContextPointerInput,
} from "./context-pointers.ts";
import type { Ledger } from "./ledger.ts";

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
export function refreshScopedPointers(ledger: Ledger, sessionId: string, generation: number) {
  const db = ledger.database;
  const store = ledger.contextPointers;
  const project = (
    input: Pick<UpsertContextPointerInput, "kind" | "refId" | "title" | "summary" | "createdAt">,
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
      [string, number]
    >(`SELECT agent_id,status,created_at,updated_at,task_name FROM brain_subagents
    WHERE voice_session_id=? AND thread_generation=? AND agent_type='general' AND plugins_json='[]'`)
    .iterate(sessionId, generation)) {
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
      [string, number]
    >(`SELECT thread_id,project_id,job_id,state,created_at FROM coding_worker_jobs
    WHERE session_id=? AND thread_generation=? AND thread_id IS NOT NULL`)
    .iterate(sessionId, generation)) {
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
  // Only an approved creation receipt links a scheduled run to its originating session.
  for (const row of db
    .query<
      { run_id: string; claimed_at: number; completed_at: number | null },
      [string, number]
    >(`SELECT r.run_id,r.claimed_at,r.completed_at FROM daemon_reminder_creates c JOIN routine_runs r ON r.routine_id=c.reminder_id
    WHERE c.session_id=? AND c.status='created' AND json_extract(c.scope_key,'$[3]')=?`)
    .iterate(sessionId, generation)) {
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
      if (!allowed(id) || ledger.operatorGeneration(id)?.threadGeneration !== threadGeneration) {
        tracker.reset(threadId);
        return;
      }
      refreshScopedPointers(ledger, id, threadGeneration);
      // Raw untrusted text belongs only in an explicit nonce-fenced, capture-excluding peek.
      const pointers = ledger.contextPointers.listPointers(id);
      for (const p of pointers)
        if (p.trust !== "owner_memory") {
          p.title = p.kind;
          p.summary = "Read with peek_context";
          p.openLoops = [];
          p.topics = [];
        }
      return tracker.consumePointerDeltaCue(threadId, pointers);
    },
  };
}
