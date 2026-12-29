/**
 * What stands behind an entry of the request list. Each kind of work keeps its own record. Read here
 * are whose request it belongs to and how it stands, so that an entry only has to name it.
 */
import type { Database } from "bun:sqlite";
import type { ObjectiveState, PhoneErrandState } from "@overseer/protocol";
import { awaitsCodingEnd } from "./coding-ends.ts";
import { openTaskRequest } from "./ledger-projections.ts";
import type { TaskDispatchState } from "./ledger.ts";
import { tableExists } from "./main-conversation.ts";
import { isTaskStopped } from "./stopped-tasks.ts";

/** "asked": nothing has begun yet. "waiting": the owner has to answer something first. */
export type RequestState = "asked" | "working" | "waiting" | "done" | "failed" | "stopped";
export const isOpenRequest = (state: RequestState) =>
  state === "asked" || state === "working" || state === "waiting";

type TaskWork = { kind: "task"; id: string; sessionId: string };
type OtherKind = "helper" | "coding" | "reminder" | "objective" | "errand" | "card";
/** Work by its own ID. That of a task only holds within its session. */
export type Work = TaskWork | { kind: OtherKind; id: string };

/** What the record of some work says. It says nothing of the state if that is not for it to say. */
export type WorkRecord = {
  /** When it began. */
  at: string;
  sessionId?: string | undefined;
  state?: RequestState | undefined;
  endedAt?: string | null | undefined;
};

const at = (ms: number) => new Date(ms).toISOString();

type TaskRow = {
  commandId: string;
  state: TaskDispatchState;
  createdAt: string;
  completedAt: string | null;
};
/** A new command can reuse the ID of a task. The last one says how it stands. */
export const taskRow = (database: Database, { sessionId, id }: TaskWork) =>
  database
    .query<TaskRow, [string, string]>(`
      SELECT command_id AS commandId, state, created_at AS createdAt, completed_at AS completedAt
      FROM task_dispatches WHERE session_id = ? AND task_id = ? ORDER BY rowid DESC LIMIT 1
    `)
    .get(sessionId, id);

function readTask(database: Database, work: TaskWork): WorkRecord | undefined {
  const row = taskRow(database, work);
  if (!row) return;
  const { sessionId, id } = work;
  const record = { at: row.createdAt, sessionId, endedAt: row.completedAt };
  const standing = (): RequestState => {
    if (row.state === "completed") return "done";
    if (row.state === "failed") return "failed";
    if (isTaskStopped(database, sessionId, id)) return "stopped";
    if (row.state === "queued" || row.state === "pending") return "asked";
    return openTaskRequest(database, sessionId, id) ? "waiting" : "working";
  };
  return { ...record, state: standing() };
}

// A sleeping read remains open for the owner, but holds neither the thread nor a model.
export const HELPER_AT_WORK = `(status = 'running' OR (status = 'idle' AND EXISTS (
  SELECT 1 FROM brain_subagent_events e WHERE e.agent_id = brain_subagents.agent_id
  AND e.event_type = 'spawn' AND e.detail_json ->> 'lookupParent' IS NOT NULL)))`;

type RunState = "running" | "answered" | "empty" | "unknown" | "unfiled" | "failed" | "cancelled";
type HelperRow = {
  sessionId: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  isAtWork: number;
  isCurrent: number;
  isAsking: number;
};

/** One helper can work for several requests, one after the other. This is how it stands for `tasks`. */
function readHelper(
  database: Database,
  id: string,
  tasks: readonly string[],
): WorkRecord | undefined {
  const row = database
    .query<HelperRow, [string]>(`
      SELECT voice_session_id AS sessionId, status, created_at AS createdAt, updated_at AS updatedAt,
        ${HELPER_AT_WORK} AS isAtWork,
        EXISTS (SELECT 1 FROM operator_thread_bindings thread
          WHERE thread.voice_session_id = brain_subagents.voice_session_id AND thread.status = 'active'
            AND thread.thread_generation = brain_subagents.thread_generation) AS isCurrent,
        EXISTS (SELECT 1 FROM brain_subagent_events card
          WHERE card.agent_id = brain_subagents.agent_id AND card.event_type = 'owner_card'
            -- One that is queued has the card of another request before it.
            AND card.detail_json ->> 'state' = 'waiting'
            AND NOT EXISTS (SELECT 1 FROM brain_subagent_events later
              WHERE later.agent_id = card.agent_id AND later.seq > card.seq
                AND later.event_type = 'owner_card'
                AND later.detail_json ->> 'id' = card.detail_json ->> 'id')) AS isAsking
      FROM brain_subagents WHERE agent_id = ?
    `)
    .get(id);
  if (!row) return;
  const run = tableExists(database, "brain_worker_runs")
    ? database
        .query<{ state: RunState; finishedAt: string | null; isLast: number }, [string, string]>(`
          SELECT state, finished_at AS finishedAt,
            NOT EXISTS (SELECT 1 FROM brain_worker_runs later
              WHERE later.agent_id = run.agent_id AND later.seq > run.seq) AS isLast
          FROM brain_worker_runs run
          WHERE agent_id = ? AND task_id IN (SELECT value FROM json_each(?))
          ORDER BY seq DESC LIMIT 1
        `)
        .get(id, JSON.stringify(tasks))
    : null;

  const { createdAt, updatedAt, sessionId } = row;
  const isBusy = row.isAtWork && (!run || run.isLast);
  // Nobody hears of what goes on for a thread that is over.
  if (isBusy)
    return {
      at: createdAt,
      sessionId,
      state: !row.isCurrent ? "stopped" : row.isAsking ? "waiting" : "working",
    };
  const ended = !run || run.state === "running" ? row.status : run.state;
  const state =
    ended === "failed" || ended === "interrupted"
      ? "failed"
      : ended === "cancelled"
        ? "stopped"
        : ended === "idle"
          ? undefined
          : "done";
  return { at: createdAt, sessionId, state, endedAt: run?.finishedAt ?? updatedAt };
}

function readCoding(
  database: Database,
  id: string,
  tasks: readonly string[],
): WorkRecord | undefined {
  const row = database
    .query<{ sessionId: string; state: string; createdAt: number; task: string | null }, [string]>(`
      SELECT session_id AS sessionId, state, created_at AS createdAt,
        (SELECT task_id FROM task_dispatches WHERE command_id = send_task) AS task
      FROM coding_worker_jobs WHERE job_id = ?
    `)
    .get(id);
  if (!row) return;
  // Only T3 knows whether its agent works. Here is known whether the owner still has to hear an end.
  const isAtIt =
    row.state === "launching" ||
    (awaitsCodingEnd(database, id) && (row.task === null || tasks.includes(row.task)));
  const starts = tableExists(database, "coding_job_starts");
  const { isAsking, isStopping } = starts
    ? database
        .query<{ isAsking: number; isStopping: number }, [string]>(`
          SELECT EXISTS (SELECT 1 FROM coding_questions WHERE job_id = ?1 AND content <> '') AS isAsking,
            EXISTS (SELECT 1 FROM coding_job_starts WHERE job_id = ?1 AND stopping = 1) AS isStopping
        `)
        .get(id)!
    : { isAsking: 0, isStopping: 0 };
  const states: Record<string, RequestState> = {
    cancelling: "stopped",
    stopped: "stopped",
    // It can no longer be followed from here.
    manual: "failed",
  };
  // The goal that it is for was stopped, and its thread is told so.
  const isOver = states[row.state] ?? (isStopping ? "stopped" : undefined);
  const state = isOver ?? (!isAtIt ? "done" : isAsking ? "waiting" : "working");
  return { at: at(row.createdAt), sessionId: row.sessionId, state };
}

/** A reminder that is set is done as a request, and stays to be changed. */
function readReminder(database: Database, id: string): WorkRecord | undefined {
  const reminder = readSetReminder(database, id);
  if (!reminder) return;
  const { createdAt, stands, wentOffAt } = reminder;
  return { at: createdAt, state: stands || wentOffAt !== undefined ? "done" : "stopped" };
}

/** A reminder as it is now. One that is no longer set can have gone off, or been called off. */
export function readSetReminder(database: Database, id: string) {
  const row = database
    .query<
      {
        title: string;
        createdAt: number;
        dueAt: number | null;
        stands: number;
        wentOffAt: number | null;
      },
      [string]
    >(`
      SELECT title, created_at AS createdAt, next_due_at AS dueAt,
        next_due_at IS NOT NULL OR paused_at IS NOT NULL AS stands,
        (SELECT max(claimed_at) FROM routine_runs run
          WHERE run.routine_id = routines.routine_id AND routines.kind = 'once'
            AND run.due_at = routines.run_at AND run.state <> 'skipped') AS wentOffAt
      FROM routines WHERE routine_id = ?
    `)
    .get(id);
  if (!row) return;
  const { title, dueAt, wentOffAt } = row;
  return {
    title,
    createdAt: at(row.createdAt),
    stands: row.stands === 1,
    ...(dueAt !== null && { dueAt: at(dueAt) }),
    ...(wentOffAt !== null && { wentOffAt: at(wentOffAt) }),
  };
}

function readObjective(database: Database, id: string): WorkRecord | undefined {
  const row = database
    .query<
      {
        state: ObjectiveState;
        createdAt: string;
        endedAt: string | null;
        waitsFor: string | null;
        mergedInto: string | null;
        askedIn: string | null;
      },
      [string]
    >(`
      SELECT state, body ->> '$.createdAt' AS createdAt, body ->> '$.endedAt' AS endedAt,
        body ->> '$.waitingFor.kind' AS waitsFor, body ->> '$.mergedInto' AS mergedInto,
        body ->> '$.origin.sessionId' AS askedIn
      FROM objectives WHERE objective_id = ?
    `)
    .get(id);
  if (!row) return;
  // Its work goes on in the other one.
  const other = row.mergedInto === null ? undefined : readObjective(database, row.mergedInto);
  const { state, endedAt } = other ?? {
    state:
      row.state === "waiting"
        ? row.waitsFor === "owner"
          ? ("waiting" as const)
          : ("working" as const)
        : row.state === "active"
          ? ("working" as const)
          : row.state,
    endedAt: row.endedAt,
  };
  return { at: row.createdAt, sessionId: row.askedIn ?? undefined, state, endedAt };
}

const errandStates: Record<PhoneErrandState, RequestState> = {
  pending_dial: "working",
  dialing: "working",
  active: "working",
  awaiting_venue_callback: "working",
  scheduled_retry: "working",
  awaiting_owner_input: "waiting",
  confirmed: "done",
  partial: "done",
  declined: "done",
  uncertain: "done",
  unanswered: "failed",
  failed: "failed",
  cancelled: "stopped",
};

function readErrand(database: Database, id: string): WorkRecord | undefined {
  const row = database
    .query<
      { sessionId: string; state: PhoneErrandState; at: string; endedAt: string | null },
      [string]
    >(`
      SELECT originating_session_id AS sessionId, state, created_at AS at, completed_at AS endedAt
      FROM phone_errands WHERE errand_id = ?
    `)
    .get(id);
  return row ? { ...row, state: errandStates[row.state] } : undefined;
}

/** What came of what they approved is told with the work that asked. */
function readCard(database: Database, id: string): WorkRecord | undefined {
  const row = database
    .query<{ sessionId: string; at: number }, [string]>(`
      SELECT voice_session_id AS sessionId, approved_at AS at FROM approved_cards
      WHERE approval_id = ?
    `)
    .get(id);
  return row ? { sessionId: row.sessionId, at: at(row.at) } : undefined;
}

/** How some work stands for the request that these tasks belong to. Undefined once it is deleted. */
export function readWork(
  database: Database,
  work: Work,
  tasks: readonly string[] = [],
): WorkRecord | undefined {
  switch (work.kind) {
    case "task":
      return readTask(database, work);
    case "helper":
      return readHelper(database, work.id, tasks);
    case "coding":
      return readCoding(database, work.id, tasks);
    case "reminder":
      return readReminder(database, work.id);
    case "objective":
      return readObjective(database, work.id);
    case "errand":
      return readErrand(database, work.id);
    case "card":
      return readCard(database, work.id);
  }
}

/** The work that this was started from, by its own record. */
export function startedFrom(database: Database, work: Work): Work[] {
  const one = <Row>(sql: string): Row | null => database.query<Row, [string]>(sql).get(work.id);
  const all = (sql: string) => database.query<TaskWork, [string]>(sql).all(work.id);
  const task = "'task' AS kind, task.task_id AS id, task.session_id AS sessionId";
  // CROSS JOIN: from the work to its tasks, never through every task there is.
  switch (work.kind) {
    case "task": {
      if (isObjective(database, work.sessionId)) return [{ kind: "objective", id: work.sessionId }];
      // The same words, sent once more.
      return all(`
        SELECT ${task} FROM command_receipts again
        JOIN task_dispatches sent ON sent.command_id = again.command_id AND sent.task_id = ?
        JOIN task_dispatches task ON task.task_id = again.envelope_json ->> '$.payload.repeats'
      `);
    }
    case "helper":
      return all(`
        SELECT ${task} FROM brain_subagents helper
        CROSS JOIN work_sources link ON link.session_id = helper.voice_session_id
          AND link.kind = 'subagent' AND link.ref_id = helper.agent_id
        CROSS JOIN task_dispatches task ON task.session_id = link.session_id AND task.task_id = link.source
        WHERE helper.agent_id = ? ORDER BY task.created_at
      `);
    case "coding":
      return [
        ...all(`
          SELECT ${task} FROM coding_worker_jobs job
          CROSS JOIN work_sources link ON link.session_id = job.session_id AND link.kind = 't3_thread'
            AND link.ref_id = job.thread_id
          CROSS JOIN task_dispatches task ON task.session_id = link.session_id AND task.task_id = link.source
          WHERE job.job_id = ? ORDER BY task.created_at
        `),
        // The last one that wrote to it can be of another device than the job.
        ...all(`
          SELECT ${task} FROM coding_worker_jobs job
          CROSS JOIN task_dispatches task ON task.command_id = job.send_task WHERE job.job_id = ?
        `),
      ];
    case "card":
      return all(`
        SELECT 'task' AS kind, task_id AS id, voice_session_id AS sessionId FROM approved_cards
        WHERE approval_id = ?
      `);
    case "reminder":
      // Its request ID says which command saved it: "request:<command>:<tool call>", or "voice:" on
      // the calls before v16.5.2. One that was cancelled left that behind.
      return all(`
        SELECT ${task} FROM (
          SELECT substr(request, instr(request, ':') + 1) AS saved FROM (
            SELECT client_request_id AS request FROM routines WHERE routine_id = ?1
            UNION ALL SELECT client_request_id FROM reminder_request_tombstones WHERE routine_id = ?1
          ) WHERE request GLOB 'request:*' OR request GLOB 'voice:*'
        ) JOIN task_dispatches task
          ON task.command_id = substr(saved, 1, instr(saved, ':') - 1)
      `);
    case "objective":
      return all(`
        SELECT ${task} FROM objectives JOIN task_dispatches task
          ON task.session_id = body ->> '$.origin.sessionId' AND task.task_id = body ->> '$.origin.id'
        WHERE objective_id = ?
      `);
    case "errand": {
      const goal = tableExists(database, "objective_bookings")
        ? one<{ id: string }>("SELECT objective AS id FROM objective_bookings WHERE attempt = ?")
        : null;
      if (goal) return [{ kind: "objective", id: goal.id }];
      return all(`
        SELECT ${task} FROM phone_errands errand JOIN task_dispatches task
          ON task.session_id = errand.originating_session_id
          AND task.task_id = errand.brief_json ->> '$.originatingTaskId'
        WHERE errand.errand_id = ?
      `);
    }
  }
}

/** An objective works in a session of its own, by the same ID. */
const isObjective = (database: Database, sessionId: string) =>
  database.query("SELECT 1 FROM objectives WHERE objective_id = ?").get(sessionId) !== null;

const ALL_WORK: Record<Work["kind"], { table: string; columns: string; where?: string }> = {
  task: {
    table: "task_dispatches",
    columns: "task_id AS id, session_id AS sessionId",
    where: "quarantined_session_id IS NULL",
  },
  objective: { table: "objectives", columns: "objective_id AS id" },
  helper: { table: "brain_subagents", columns: "agent_id AS id" },
  // One that got no thread never began.
  coding: { table: "coding_worker_jobs", columns: "job_id AS id", where: "thread_id IS NOT NULL" },
  reminder: { table: "routines", columns: "routine_id AS id", where: "action IS NULL" },
  errand: {
    table: "phone_errands",
    columns: "errand_id AS id",
    where: "brief_json ->> '$.rehearsal' IS NULL",
  },
  card: { table: "approved_cards", columns: "approval_id AS id" },
};

/** All work of a ledger, each after what it was started from. */
export function allWork(database: Database): Work[] {
  const read = (kind: Work["kind"]): Work[] => {
    const { table, columns, where = "true" } = ALL_WORK[kind];
    if (!tableExists(database, table)) return [];
    return database
      .query<Work, [string]>(
        `SELECT ? AS kind, ${columns} FROM ${table} WHERE ${where} ORDER BY rowid`,
      )
      .all(kind);
  };
  const tasks = read("task") as TaskWork[];
  const objectives = read("objective");
  const sessions = new Set(objectives.map(({ id }) => id));
  // Those that an objective runs join its entry, and it can come from one of the others.
  const isGoals = ({ sessionId }: TaskWork) => sessions.has(sessionId);
  const others = (["helper", "coding", "reminder", "errand", "card"] as const).flatMap(read);
  return [
    ...tasks.filter((task) => !isGoals(task)),
    ...objectives,
    ...tasks.filter(isGoals),
    ...others,
  ];
}

const isOneOf = (states: readonly string[]) => states.map((state) => `'${state}'`).join(", ");

/** Selects the kind and ID of all work that can still be going on. */
export const GOING_ON = `
  SELECT 'task' AS kind, task_id AS id FROM task_dispatches
    WHERE state NOT IN ('completed', 'failed', 'cancelled')
  UNION ALL SELECT 'helper', agent_id FROM brain_subagents WHERE ${HELPER_AT_WORK}
  UNION ALL SELECT 'coding', job_id FROM coding_worker_jobs WHERE state IN ('launching', 'open')
  -- One that was merged goes on in the other.
  UNION ALL SELECT 'objective', objective_id FROM objectives
    WHERE state IN ('active', 'waiting') OR body ->> '$.mergedInto' IS NOT NULL
  UNION ALL SELECT 'errand', errand_id FROM phone_errands WHERE state IN (${isOneOf(
    Object.keys(errandStates).filter((state) =>
      isOpenRequest(errandStates[state as PhoneErrandState]),
    ),
  )})`;
