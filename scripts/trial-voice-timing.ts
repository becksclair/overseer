/**
 * Compare one synthetic OpenAI delegation per disposable trial, after the bounded wait
 * for each callback and before ledger cleanup. Pair the same clip and trial conditions.
 * Borrow read-only bun:sqlite handles. Supply the expected identities from each trial,
 * never the newest row in the database. No files are opened and no content is returned.
 *
 * Run the self-contained example with bun --no-env-file test scripts/trial-voice-timing.test.ts
 *
 *   import { measureVoicePair } from "./scripts/trial-voice-timing.ts";
 *   // With a read-only database and independent call identities from each arm:
 *   const report = measureVoicePair({
 *     t3: { database: t3Db, ...t3Identity }, brain: { database: brainDb, ...brainIdentity },
 *     timeoutMs: 30_000,
 *   });
 *
 * Each clock runs from the daemon recording the delegation to marking its terminal
 * callback sent. Includes retries and same-call reconnect delay. A continued answer
 * may finish with silent context alone. This measures neither commentary enqueue nor
 * perceived latency, playout or answer correctness. Wall-clock jumps can skew results.
 * A sent callback at or beyond the deadline is a timeout. No sent timestamp means
 * incomplete or ambiguous, since a snapshot cannot establish how long a caller waited.
 */
import type { Database } from "bun:sqlite";

type Trial = {
  database: Database;
  sessionId: string;
  taskId: string;
  providerSessionId: string;
  providerCallId: string;
  threadGeneration: number;
  contextEpoch: number;
};

type Sample =
  | { outcome: "matched"; callbackMs: number }
  | { outcome: "incomplete" | "ambiguous" | "mismatch" | "timeout" };

export function measureVoicePair(pair: { t3: Trial; brain: Trial; timeoutMs: number }) {
  const t3 = measureVoiceTurn(pair.t3, "t3", pair.timeoutMs);
  const brain = measureVoiceTurn(pair.brain, "brain", pair.timeoutMs);
  if (t3.outcome === "matched" && brain.outcome === "matched")
    return { t3, brain, brainMinusT3Ms: brain.callbackMs - t3.callbackMs };
  return { t3, brain };
}

export function measureVoiceTurn(trial: Trial, driver: "brain" | "t3", timeoutMs: number): Sample {
  const {
    database,
    sessionId,
    taskId,
    providerSessionId,
    providerCallId,
    threadGeneration,
    contextEpoch,
  } = trial;
  if (
    ![sessionId, taskId, providerSessionId, providerCallId].every((id) => id?.trim()) ||
    ![threadGeneration, contextEpoch, timeoutMs].every((n) => Number.isSafeInteger(n) && n > 0)
  )
    return { outcome: "mismatch" };

  try {
    return database.transaction((): Sample => {
      // Check cardinality before filtering by the requested call. A second dispatch
      // or a steer would make this a different workload even if only one succeeded.
      const counts = database
        .query<{ delegations: number; tasks: number; steers: number }, [string]>(`
        SELECT (SELECT count(*) FROM delegations WHERE session_id = ?1) AS delegations,
               (SELECT count(*) FROM task_dispatches WHERE session_id = ?1) AS tasks,
               EXISTS(SELECT 1 FROM delegation_steers WHERE session_id = ?1) AS steers
      `)
        .get(sessionId)!;
      if (counts.delegations > 1 || counts.tasks > 1 || counts.steers)
        return { outcome: "ambiguous" };
      if (!counts.delegations) return { outcome: "incomplete" };

      const row = database
        .query<
          {
            callback_state: string;
            created_at: string;
            updated_at: string;
            completed_at: string | null;
            state: string;
            late: number;
            bound: number;
          },
          [string, string, string, string, number, number, string]
        >(`
        SELECT d.callback_state, d.created_at, d.updated_at, t.completed_at, t.state,
          b.opencode_session_id IS NOT NULL AND b.agent = ?7 AS bound,
          EXISTS(SELECT 1 FROM late_outcome_candidates WHERE delegation_id = d.delegation_id) AS late
        FROM delegations d
        JOIN task_dispatches t USING (session_id, task_id, command_id)
        JOIN command_receipts c USING (session_id, command_id)
        JOIN voice_projection_tasks p USING (session_id, task_id, delegation_id)
        JOIN operator_thread_bindings b ON b.voice_session_id = p.session_id
          AND b.thread_generation = p.thread_generation AND b.context_epoch = p.context_epoch
        WHERE d.session_id = ?1 AND d.task_id = ?2 AND d.provider_session_id = ?3 AND d.provider_call_id = ?4
          AND p.thread_generation = ?5 AND p.context_epoch = ?6
          AND b.driver = ?7 AND b.status = 'active'
          AND c.command_type = 'TaskSteer' AND c.state = 'succeeded'
          AND json_extract(c.envelope_json, '$.source') = 'openai'
          AND json_extract(c.envelope_json, '$.provider') = 'openai'
          AND json_extract(c.envelope_json, '$.taskId') = d.task_id
          AND t.queued_at IS NULL AND t.created_at = d.created_at
          AND p.terminal_source_sequence IS d.terminal_event_sequence
      `)
        .get(
          sessionId,
          taskId,
          providerSessionId,
          providerCallId,
          threadGeneration,
          contextEpoch,
          driver,
        );
      if (!row) return { outcome: "mismatch" };
      if (row.callback_state === "indeterminate" || row.callback_state === "sending")
        return { outcome: "ambiguous" };
      if (row.late || row.callback_state !== "sent" || row.state !== "completed")
        return { outcome: "incomplete" };
      // Admission precedes lazy thread creation. Only a successful trial requires that thread.
      if (!row.bound) return { outcome: "mismatch" };

      // Compare identities inside SQLite. Transcript, filler, progress and partial
      // replies have no role in the match. The control socket can reconnect meanwhile.
      const events = database
        .query<{ event_type: string; matches: number }, [string, number, number]>(`
        SELECT e.event_type,
          e.command_id = d.command_id AND json_extract(e.envelope_json, '$.taskId') = d.task_id
          AND json_extract(e.envelope_json, '$.commandId') = d.command_id
          AND json_extract(e.envelope_json, '$.sessionId') = d.session_id
          AND json_extract(e.envelope_json, '$.type') = e.event_type
          AND json_extract(e.envelope_json, '$.sequence') = e.sequence
          AND json_extract(e.envelope_json, '$.provider') = 'openai'
          AND json_extract(e.envelope_json, '$.source') = 'operator'
          AND u.thread_generation = ?2 AND u.context_epoch = ?3
          AND ((e.event_type = 'TaskAccepted' AND u.kind = 'accepted'
                AND json_extract(e.envelope_json, '$.payload.queued') IS NULL)
            OR (e.event_type = 'TaskCompleted' AND u.kind = 'completed'
                AND e.sequence = d.terminal_event_sequence)) AS matches
        FROM session_events e JOIN delegations d USING (session_id)
        LEFT JOIN voice_projection_updates u ON u.delegation_id = d.delegation_id
          AND u.source_sequence = e.sequence AND u.session_id = e.session_id AND u.task_id = d.task_id
        WHERE e.session_id = ?1 AND e.event_type IN ('TaskAccepted','TaskCompleted','TaskFailed','TaskCancelled')
        ORDER BY e.sequence LIMIT 3
      `)
        .all(sessionId, threadGeneration, contextEpoch);
      if (events.length > 2) return { outcome: "ambiguous" };
      if (events.length < 2) return { outcome: "incomplete" };
      if (
        events[0]?.event_type !== "TaskAccepted" ||
        events[1]?.event_type !== "TaskCompleted" ||
        !events.every((event) => event.matches)
      )
        return { outcome: "mismatch" };

      const start = Date.parse(row.created_at);
      const completed = Date.parse(row.completed_at ?? "");
      const sent = Date.parse(row.updated_at);
      if (!(start <= completed && completed <= sent)) return { outcome: "ambiguous" };
      const callbackMs = sent - start;
      return callbackMs >= timeoutMs ? { outcome: "timeout" } : { outcome: "matched", callbackMs };
    })();
  } catch {
    // Unavailable database or schema. Never surface SQLite errors or paths.
    return { outcome: "incomplete" };
  }
}
