/**
 * What stands behind an entry of the request list. Each kind of work keeps its own record. Read here
 * are whose request it belongs to and how it stands, so that an entry only has to name it.
 */
import type { Database } from "bun:sqlite";
import { isParkedQuestionId, type ObjectiveState, type PhoneErrandState } from "@overseer/protocol";
import { isUnanswered, type UnansweredCard, type WorkerCard } from "./brain-subagent-store.ts";
import { awaitsCodingEnd, codingQuestions, isCodingAsking, questionText } from "./coding-ends.ts";
import { openTaskRequest } from "./ledger-projections.ts";
import type { TaskDispatchState } from "./ledger.ts";
import { ASKED_BY_CALLER, tableExists } from "./main-conversation.ts";
import { waitsOnCard } from "./card-waits.ts";
import { helpersOnCards, openCardOf } from "./open-cards.ts";
import { isTaskStopped } from "./stopped-tasks.ts";

/** "asked": nothing has begun yet. "waiting": the owner has to answer something first. */
export type RequestState = "asked" | "working" | "waiting" | "done" | "failed" | "stopped";
export const isOpenRequest = (state: RequestState) =>
  state === "asked" || state === "working" || state === "waiting";

type TaskWork = { kind: "task"; id: string; sessionId: string };
/** "watch": a thread that is watched for the owner. "watch_rule": the same for messages and pages. */
export type WatchKind = "watch" | "watch_rule";
type OtherKind = "helper" | "coding" | "reminder" | "objective" | "errand" | "card" | WatchKind;
/** Work by its own ID. That of a task only holds within its session. */
export type Work = TaskWork | { kind: OtherKind; id: string };

export const workOfTask = ({ sessionId, taskId }: { sessionId: string; taskId: string }): Work => ({
  kind: "task",
  id: taskId,
  sessionId,
});
export const isSameWork = (one: Work, other: Work) =>
  one.kind === other.kind &&
  one.id === other.id &&
  (one.kind !== "task" || other.kind !== "task" || one.sessionId === other.sessionId);

/** What the record of some work says. It says nothing of the state if that is not for it to say. */
export type WorkRecord = {
  /** When it began. */
  at: string;
  sessionId?: string | undefined;
  state?: RequestState | undefined;
  /** When it was over. Missing if nobody wrote that down, which says nothing of when it was. */
  endedAt?: string | null | undefined;
  /** It says itself that it did not do what it was for. */
  isUndone?: true;
};
/** The request that work is read for. The same helper or coding job can be on several. */
export type ReadFor = { tasks: readonly string[]; entry?: string };
/** How work ended that keeps no word of that itself, as its receipt on an entry has it. */
export type WorkEnd = { state: "done" | "failed" | "stopped"; text?: string };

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
    const request = openTaskRequest(database, sessionId, id);
    // One that left the operator with a question to the owner is queued until the answer is there.
    if (row.state === "queued" || row.state === "pending")
      return (request && isParkedQuestionId(request.requestId)) ||
        waitsOnCard(database, row.commandId)
        ? "waiting"
        : "asked";
    return request ? "waiting" : "working";
  };
  return { ...record, state: standing() };
}

// A sleeping read remains open for the owner, but holds neither the thread nor a model.
export const HELPER_AT_WORK = `(status = 'running' OR (status = 'idle' AND EXISTS (
  SELECT 1 FROM brain_subagent_events e WHERE e.agent_id = brain_subagents.agent_id
  AND e.event_type = 'spawn' AND e.detail_json ->> 'lookupParent' IS NOT NULL)))`;

type RunState = "running" | "answered" | "empty" | "unknown" | "unfiled" | "failed" | "cancelled";
/** Nobody hears of what goes on for a thread that is over. */
const IS_CURRENT = (table: string, session: string) => `EXISTS (
  SELECT 1 FROM operator_thread_bindings thread
  WHERE thread.voice_session_id = ${table}.${session} AND thread.status = 'active'
    AND thread.thread_generation = ${table}.thread_generation)`;

const isCallers = (database: Database, sessionId: string, taskId: string) =>
  database
    .query(`
      SELECT 1 FROM task_dispatches task JOIN command_receipts receipt USING (command_id)
      WHERE task.session_id = ? AND task.task_id = ? AND ${ASKED_BY_CALLER("receipt")}
    `)
    .get(sessionId, taskId) !== null;

type HelperRow = {
  sessionId: string;
  status: string;
  lastEnd: string | null;
  createdAt: string;
  updatedAt: string;
  isAtWork: number;
  isCurrent: number;
  isAsking: number;
};

/**
 * What a run was to do and did not. `WorkerResultStore` adds the column on its first use, and the list
 * can be read before that.
 */
export const UNDONE_OF_RUN = (database: Database) =>
  database.query("SELECT 1 FROM pragma_table_info('brain_worker_runs') WHERE name = 'undone'").get()
    ? "undone"
    : "NULL";

/** One helper can work for several requests, one after the other. This is how it stands for `tasks`. */
function readHelper(database: Database, id: string, { tasks }: ReadFor): WorkRecord | undefined {
  const row = database
    .query<HelperRow, [string]>(`
      SELECT voice_session_id AS sessionId, status, created_at AS createdAt, updated_at AS updatedAt,
        ${HELPER_AT_WORK} AS isAtWork, ${IS_CURRENT("brain_subagents", "voice_session_id")} AS isCurrent,
        (SELECT event_type FROM brain_subagent_events ended
          WHERE ended.agent_id = brain_subagents.agent_id
            AND event_type IN ('completed', 'failed', 'cancelled', 'interrupted')
          ORDER BY seq DESC LIMIT 1) AS lastEnd,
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
        .query<
          {
            state: RunState;
            isUndone: number;
            startedAt: string;
            finishedAt: string | null;
            isLast: number;
          },
          [string, string]
        >(`
          SELECT state, ${UNDONE_OF_RUN(database)} IS NOT NULL AS isUndone,
            started_at AS startedAt, finished_at AS finishedAt,
            NOT EXISTS (SELECT 1 FROM brain_worker_runs later
              WHERE later.agent_id = run.agent_id AND later.seq > run.seq) AS isLast
          FROM brain_worker_runs run
          WHERE agent_id = ? AND task_id IN (SELECT value FROM json_each(?))
          ORDER BY seq DESC LIMIT 1
        `)
        .get(id, JSON.stringify(tasks))
    : null;

  const { createdAt, updatedAt, sessionId, status, lastEnd } = row;
  const began = { at: run?.startedAt ?? createdAt, sessionId };
  if (row.isAtWork && (!run || run.isLast)) {
    // The next call on the line begins a thread of its own, and what was asked for on this one goes on.
    const goesOn = row.isCurrent || tasks.some((task) => isCallers(database, sessionId, task));
    return { ...began, state: !goesOn ? "stopped" : row.isAsking ? "waiting" : "working" };
  }
  const card = openCardOf(database, id, tasks);
  if (card) return { ...began, state: card === "approved" ? "working" : "waiting" };
  const isFiled = run && run.state !== "running";
  // The daemon ended while it was at work, which files the turn as cancelled. Nobody had stopped it.
  const isCutOff = run?.isLast && status === "interrupted" && run.state === "cancelled";
  const isUndone = isFiled && run.isUndone === 1;
  // One that was closed after it had finished was only put away.
  const ended =
    isFiled && !isCutOff ? run.state : status === "closed" && !run ? (lastEnd ?? status) : status;
  return {
    ...began,
    state: isUndone ? "failed" : (HELPER_ENDS[ended] ?? "done"),
    endedAt: run?.finishedAt ?? updatedAt,
    ...(isUndone && { isUndone }),
  };
}
const HELPER_ENDS: Partial<Record<string, RequestState>> = {
  failed: "failed",
  interrupted: "failed",
  cancelled: "stopped",
  closed: "stopped",
};

/**
 * A card that a helper put up, with since when it stands like that. `isOpen`: its helper is at work, so
 * more can come of it, such as the answer of its app or another card for one that was withdrawn.
 */
export type HelperCard = (WorkerCard | UnansweredCard) & {
  by: Work;
  settledAt: string;
  isOpen: boolean;
};

/**
 * The cards that a helper put up for these tasks. It ends with an answer of its own whether they
 * were approved or not, so only they say what came of them.
 *
 * One that was withdrawn as the helper was told something else is left out once the helper puts up
 * another to the same people for it. A card does not say what it was about, so it is only left out
 * where that is all but certain: one line too many is better than none of what was not done.
 */
export function cardsOfHelper(
  database: Database,
  id: string,
  tasks: readonly string[],
): HelperCard[] {
  const events = database
    .query<{ type: "owner_card" | "input"; detail: string; at: string }, [string]>(`
      SELECT event_type AS type, detail_json AS detail, created_at AS at FROM brain_subagent_events
      WHERE agent_id = ? AND event_type IN ('owner_card', 'input') ORDER BY seq
    `)
    .all(id);
  if (!events.some(({ type }) => type === "owner_card")) return [];

  const runs = tableExists(database, "brain_worker_runs")
    ? database
        .query<{ task: string | null; startedAt: string }, [string]>(`
          SELECT task_id AS task, started_at AS startedAt
          FROM brain_worker_runs WHERE agent_id = ? ORDER BY seq
        `)
        .all(id)
    : [];
  type Noted = { card: WorkerCard | UnansweredCard; shownAt: string; settledAt: string };
  const cards = new Map<string, Noted>();
  /** Withdrawn since the helper was last told something, and those that it was then told to change. */
  let withdrawn: Noted[] = [];
  let changed: Noted[] = [];
  for (const { type, detail, at: settledAt } of events) {
    if (type === "input") {
      const { interrupt } = JSON.parse(detail) as { interrupt?: boolean };
      // Told again before it had put up another, it still has the earlier ones to change.
      if (!interrupt) changed = [];
      else if (withdrawn.length > 0) changed = withdrawn;
      withdrawn = [];
      continue;
    }
    const card = JSON.parse(detail) as WorkerCard | UnansweredCard;
    const { plugin, tool, to } = card;
    const shownAt = cards.get(card.id)?.shownAt ?? settledAt;
    const run = runs.findLast(({ startedAt }) => startedAt <= shownAt);
    if (run?.task != null && !tasks.includes(run.task)) continue;
    if (!cards.has(card.id) && to !== undefined) {
      const former = changed.findIndex(
        (one) => one.card.plugin === plugin && one.card.tool === tool && one.card.to === to,
      );
      if (former >= 0) cards.delete(changed.splice(former, 1)[0]!.card.id);
    }
    const noted = { card, shownAt, settledAt };
    cards.set(card.id, noted);
    if (card.state === "withdrawn") withdrawn.push(noted);
  }

  const { state } = readHelper(database, id, { tasks }) ?? {};
  const isAtWork = state !== undefined && isOpenRequest(state);
  return [...cards.values()].map(({ card, settledAt }) =>
    Object.assign(card, {
      by: { kind: "helper" as const, id },
      settledAt,
      isOpen: isAtWork && (isUnanswered(card) || ["approved", "withdrawn"].includes(card.state)),
    }),
  );
}

type CodingRow = {
  sessionId: string;
  state: string;
  createdAt: number;
  task: string | null;
  isCurrent: number;
};
const CODING_ENDS: Partial<Record<string, RequestState>> = {
  cancelling: "stopped",
  stopped: "stopped",
  // It can no longer be followed from here.
  manual: "failed",
};

function readCoding(
  database: Database,
  id: string,
  { tasks, entry }: ReadFor,
): WorkRecord | undefined {
  const row = database
    .query<CodingRow, [string]>(`
      SELECT session_id AS sessionId, state, created_at AS createdAt,
        (SELECT task_id FROM task_dispatches WHERE command_id = send_task) AS task,
        ${IS_CURRENT("coding_worker_jobs", "session_id")} AS isCurrent
      FROM coding_worker_jobs WHERE job_id = ?
    `)
    .get(id);
  if (!row) return;
  const end =
    entry !== undefined &&
    database
      .query<{ state: WorkEnd["state"]; endedAt: string }, [string, string]>(`
        SELECT content ->> '$.state' AS state, created_at AS endedAt FROM request_events
        WHERE request_id = ? AND type = 'end' AND ref_kind = 'coding' AND ref_id = ?
        ORDER BY seq DESC LIMIT 1
      `)
      .get(entry, id);
  const began = { at: at(row.createdAt), sessionId: row.sessionId };
  // The goal that it is for was stopped, and its thread is told so.
  const isStopping =
    tableExists(database, "coding_job_starts") &&
    database.query("SELECT 1 FROM coding_job_starts WHERE job_id = ? AND stopping = 1").get(id) !==
      null;
  const over = CODING_ENDS[row.state] ?? (isStopping ? "stopped" : undefined);
  // Only T3 knows whether its agent works. Here is known whether the owner still has to hear an end,
  // which is that of the request that wrote to it last, and of each that has not had one.
  const isTheirs = row.task === null || tasks.includes(row.task) || !end;
  const isAsking = isCodingAsking(database, id);
  // A question can outlast the run that asked it, but not the conversation.
  const isOpen = awaitsCodingEnd(database, id) || (isAsking && row.isCurrent === 1);
  if (row.state === "launching" || (isTheirs && isOpen)) {
    const now = !row.isCurrent ? "stopped" : isAsking ? "waiting" : "working";
    return { ...began, state: over ?? now };
  }
  // What becomes of the job after that is not how this request ended.
  return { ...began, ...(end || { state: over ?? "done" }) };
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

/** What this needs to know from the owner now, if it asks that in words and not with a card. */
export function questionOf(database: Database, work: Work): string | undefined {
  switch (work.kind) {
    case "task": {
      const event = openTaskRequest(database, work.sessionId, work.id)?.event;
      return event?.type === "TaskQuestion" ? event.payload.prompt : undefined;
    }
    case "coding":
      return codingQuestions(database, work.id).map(questionText).join("\n\n");
    case "objective": {
      const goal = database
        .query<{ text: string | null; mergedInto: string | null }, [string]>(`
          SELECT body ->> '$.mergedInto' AS mergedInto, CASE WHEN body ->> '$.waitingFor.kind' = 'owner'
            THEN body ->> '$.waitingFor.text' END AS text
          FROM objectives WHERE objective_id = ?
        `)
        .get(work.id);
      // The work of one that was merged goes on in the other.
      return goal?.mergedInto
        ? questionOf(database, { kind: "objective", id: goal.mergedInto })
        : (goal?.text ?? undefined);
    }
  }
}

/** Those that take an answer of the owner's wait for one, also after a call that settled only a part. */
const errandStates: Record<PhoneErrandState, RequestState> = {
  pending_dial: "working",
  dialing: "working",
  active: "working",
  awaiting_venue_callback: "working",
  scheduled_retry: "working",
  awaiting_owner_input: "waiting",
  partial: "waiting",
  uncertain: "waiting",
  confirmed: "done",
  declined: "done",
  unanswered: "failed",
  failed: "failed",
  cancelled: "stopped",
};

/** The goal that a phone call is made for, if it is for one. */
const goalOf = (database: Database, errandId: string) =>
  tableExists(database, "objective_bookings")
    ? database
        .query<{ id: string }, [string]>(
          "SELECT objective AS id FROM objective_bookings WHERE attempt = ?",
        )
        .get(errandId)
    : null;

function readErrand(database: Database, id: string): WorkRecord | undefined {
  const row = database
    .query<{ sessionId: string; state: PhoneErrandState; at: string; endedAt: string }, [string]>(`
      SELECT originating_session_id AS sessionId, state, created_at AS at,
        coalesce(completed_at, updated_at) AS endedAt
      FROM phone_errands WHERE errand_id = ?
    `)
    .get(id);
  if (!row) return;
  const { endedAt, ...errand } = row;
  // A goal decides what to do about a call of its that left something open.
  if (goalOf(database, id) && (row.state === "partial" || row.state === "uncertain"))
    return { ...errand, state: undefined };
  const state = errandStates[row.state];
  return { ...errand, state, ...(!isOpenRequest(state) && { endedAt }) };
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

/** A thread can be watched again after a watch of it has ended. */
export const WATCH_ID = "thread_id || '@' || added_at";
const WATCHES: Record<WatchKind, { table: string; id: string; at: string }> = {
  watch: { table: "t3_watches", id: WATCH_ID, at: "added_at" },
  watch_rule: { table: "watch_rules", id: "id", at: "rule_json ->> '$.createdAt'" },
};

/** It goes on until its own record is deleted. From then on, the request has how it ended. */
function readWatch(
  database: Database,
  { kind, id }: { kind: WatchKind; id: string },
  { entry }: ReadFor,
): WorkRecord | undefined {
  const { table, id: key, at: since } = WATCHES[kind];
  const watch = database
    .query<{ at: string }, [string]>(`SELECT ${since} AS at FROM ${table} WHERE ${key} = ?`)
    .get(id);
  if (watch) return { at: watch.at, state: "working" };
  if (entry === undefined) return;
  return (
    database
      .query<{ at: string; state: WorkEnd["state"]; endedAt: string }, [string, string, string]>(`
        SELECT work.created_at AS at, ended.content ->> '$.state' AS state,
          ended.created_at AS endedAt
        FROM request_events work JOIN request_events ended ON ended.request_id = work.request_id
          AND ended.ref_kind = work.ref_kind AND ended.ref_id = work.ref_id AND ended.type = 'end'
        WHERE work.request_id = ? AND work.type = 'work' AND work.ref_kind = ? AND work.ref_id = ?
      `)
      .get(entry, kind, id) ?? undefined
  );
}

/** How some work stands for a request. Undefined once it is deleted. */
export function readWork(
  database: Database,
  work: Work,
  request: ReadFor = { tasks: [] },
): WorkRecord | undefined {
  switch (work.kind) {
    case "task":
      return readTask(database, work);
    case "helper":
      return readHelper(database, work.id, request);
    case "coding":
      return readCoding(database, work.id, request);
    case "reminder":
      return readReminder(database, work.id);
    case "objective":
      return readObjective(database, work.id);
    case "errand":
      return readErrand(database, work.id);
    case "card":
      return readCard(database, work.id);
    case "watch":
    case "watch_rule":
      return readWatch(database, { kind: work.kind, id: work.id }, request);
  }
}

/** The work that this was started from, by its own record. */
export function startedFrom(database: Database, work: Work): Work[] {
  const all = (sql: string) => database.query<TaskWork, [string]>(sql).all(work.id);
  const task = "'task' AS kind, task.task_id AS id, task.session_id AS sessionId";
  // CROSS JOIN: from the work to its tasks, never through every task there is.
  switch (work.kind) {
    case "task": {
      if (isObjective(database, work.sessionId)) return [{ kind: "objective", id: work.sessionId }];
      // The same words, sent once more. They can come from another device, but one that has a task by
      // that ID itself means its own.
      return database
        .query<TaskWork, [string, string]>(`
          SELECT ${task} FROM task_dispatches sent
          CROSS JOIN command_receipts again ON again.command_id = sent.command_id
          CROSS JOIN task_dispatches task ON task.task_id = again.envelope_json ->> '$.payload.repeats'
          WHERE sent.task_id = ? AND sent.session_id = ?
          ORDER BY task.session_id = sent.session_id DESC LIMIT 1
        `)
        .all(work.id, work.sessionId);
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
      const goal = goalOf(database, work.id);
      if (goal) return [{ kind: "objective", id: goal.id }];
      return all(`
        SELECT ${task} FROM phone_errands errand JOIN task_dispatches task
          ON task.session_id = errand.originating_session_id
          AND task.task_id = errand.brief_json ->> '$.originatingTaskId'
        WHERE errand.errand_id = ?
      `);
    }
    // Whoever starts it says for which request that is.
    case "watch":
    case "watch_rule":
      return [];
  }
}

/** Whether some work comes from this other one, by whatever there is in between. */
export function comesFrom(database: Database, work: Work, other: Work): boolean {
  const seen = new Set<string>();
  const isBehind = (one: Work): boolean =>
    startedFrom(database, one).some((from) => {
      const key = keyOf(from);
      if (key === keyOf(other)) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      return isBehind(from);
    });
  return isBehind(work);
}

export const sessionOf = (work: Work) => ("sessionId" in work ? work.sessionId : null);
export const keyOf = (work: Work) => JSON.stringify([work.kind, work.id, sessionOf(work)]);

/** An objective works in a session of its own, by the same ID. */
const isObjective = (database: Database, sessionId: string) =>
  database.query("SELECT 1 FROM objectives WHERE objective_id = ?").get(sessionId) !== null;

const ALL_WORK: Record<Work["kind"], { table: string; id: string; where?: string }> = {
  task: { table: "task_dispatches", id: "task_id", where: "quarantined_session_id IS NULL" },
  objective: { table: "objectives", id: "objective_id" },
  helper: { table: "brain_subagents", id: "agent_id" },
  // One that got no thread never began.
  coding: { table: "coding_worker_jobs", id: "job_id", where: "thread_id IS NOT NULL" },
  reminder: { table: "routines", id: "routine_id", where: "action IS NULL" },
  errand: {
    table: "phone_errands",
    id: "errand_id",
    where: "brief_json ->> '$.rehearsal' IS NULL",
  },
  card: { table: "approved_cards", id: "approval_id" },
  watch: WATCHES.watch,
  // One that keeps something quiet watches nothing for them.
  watch_rule: { ...WATCHES.watch_rule, where: "rule_json ->> '$.action' <> 'silent'" },
};

/** Whether some work is a request of anybody's, by its own record. */
export function isListed(database: Database, work: Work): boolean {
  const { table, id, where = "true" } = ALL_WORK[work.kind];
  const session = sessionOf(work);
  return (
    database
      .query(
        `SELECT 1 FROM ${table} WHERE ${id} = ? AND ${where}${session === null ? "" : " AND session_id = ?"}`,
      )
      .get(...(session === null ? [work.id] : [work.id, session])) !== null
  );
}

/** All work of a ledger, each after what it was started from. */
export function allWork(database: Database): Work[] {
  const read = (kind: Work["kind"]): Work[] => {
    const { table, id, where = "true" } = ALL_WORK[kind];
    if (!tableExists(database, table)) return [];
    const session = kind === "task" ? ", session_id AS sessionId" : "";
    return database
      .query<Work, [string]>(
        `SELECT ? AS kind, ${id} AS id${session} FROM ${table} WHERE ${where} ORDER BY rowid`,
      )
      .all(kind);
  };
  const tasks = read("task") as TaskWork[];
  const objectives = read("objective");
  const sessions = new Set(objectives.map(({ id }) => id));
  // Those that an objective runs join its entry, and it can come from one of the others.
  const isGoals = ({ sessionId }: TaskWork) => sessions.has(sessionId);
  const others = (
    ["helper", "coding", "reminder", "errand", "card", "watch", "watch_rule"] as const
  ).flatMap(read);
  return [
    ...tasks.filter((task) => !isGoals(task)),
    ...objectives,
    ...tasks.filter(isGoals),
    ...others,
  ];
}

const isOneOf = (states: readonly string[]) => states.map((state) => `'${state}'`).join(", ");

/** Selects the kind and ID of all work that can still be going on. */
export const workGoingOn = (database: Database): string => `
  SELECT 'task' AS kind, task_id AS id FROM task_dispatches
    WHERE state NOT IN ('completed', 'failed', 'cancelled')
  UNION ALL SELECT 'helper', agent_id FROM brain_subagents WHERE ${HELPER_AT_WORK}
  ${helpersOnCards(database)}
  UNION ALL SELECT 'coding', job_id FROM coding_worker_jobs WHERE state IN ('launching', 'open')
  -- One that was merged goes on in the other.
  UNION ALL SELECT 'objective', objective_id FROM objectives
    WHERE state IN ('active', 'waiting') OR body ->> '$.mergedInto' IS NOT NULL
  UNION ALL SELECT 'watch', ${WATCH_ID} FROM t3_watches
  UNION ALL SELECT 'watch_rule', id FROM watch_rules
  UNION ALL SELECT 'errand', errand_id FROM phone_errands WHERE state IN (${isOneOf(
    Object.keys(errandStates).filter((state) =>
      isOpenRequest(errandStates[state as PhoneErrandState]),
    ),
  )})`;
