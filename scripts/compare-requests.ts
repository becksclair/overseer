/**
 * Compares the list of requests with what the owner is shown today (ADR 0007, step 1b): the open work
 * that she knows of on a call, the open goals, how each piece of work is shown to have ended, and
 * every row of the alerts and the inbox. What is shown is read here from the records that show it,
 * and not through the code of the list. It reads copies, as opening a ledger migrates it. What only a
 * running daemon knows, such as a card of a task that is up, is not in one.
 *
 *   bun scripts/compare-requests.ts [--entries] <ledger.sqlite or a directory with some>…
 *
 * A difference is an error in one of the two. The lines "to read" are none by themselves: both can be
 * right, and only somebody who reads the request can tell. With `--entries` it also prints every entry
 * with the words that it came from.
 */
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Glob } from "bun";
import { awaitsCodingEnd } from "../apps/control/src/coding-ends.ts";
import { openTaskRequest } from "../apps/control/src/ledger-projections.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { openToRead } from "../apps/control/src/ledger-log.ts";
import { tableExists } from "../apps/control/src/main-conversation.ts";
import { openWork } from "../apps/control/src/open-work.ts";
import {
  allWork,
  isOpenRequest,
  keyOf,
  readWork,
  type RequestState,
  WATCH_ID,
  type Work,
} from "../apps/control/src/request-work.ts";
import type { RequestEntry } from "../apps/control/src/requests.ts";
import type { PhoneErrandState } from "../packages/protocol/src/index.ts";
import type { OpenWork, OpenWorkState } from "../packages/provider-openai/src/index.ts";

/** How an entry stands for each state in which open work is listed today. */
const states: Partial<Record<OpenWorkState, RequestState[]>> = {
  held: ["asked"],
  starting: ["asked", "working"],
  running: ["working"],
  unconfirmed: ["working"],
  waits: ["working"],
  waits_for_answer: ["waiting"],
  waits_for_approval: ["waiting"],
  // It goes on until the stop has reached it.
  stopping: ["working", "stopped"],
};
/** The state of an open entry is that of the piece that comes first here. */
const OPEN: RequestState[] = ["waiting", "working", "asked"];

type Live = Parameters<Ledger["requests"]["open"]>[0];
export type Shown = { sessionId: string; work: OpenWork };
export type Found = { differences: string[]; toRead: string[] };

const nameOf = ({ kind, id }: Work) => `${kind} ${id}`;
const namesOf = (works: readonly Work[]) => works.map(nameOf).join(", ");
const line = ({ id, state, work }: RequestEntry) =>
  `entry ${id} is ${state}, with ${namesOf(work) || "no work"}`;

/**
 * The records that a line of open work can be from. It names only some of them by ID, and the rest by
 * when they began.
 */
function recordsOf({ database }: Ledger, { sessionId, work }: Shown): Work[] {
  const { by, at, job, what, state } = work;
  type Row = { id: string; name: string | null; state: string | null; times: string };
  const rows = (sql: string, isSo: (row: Row) => boolean = () => true) => [
    ...new Set(
      database
        .query<Row, [string]>(sql)
        .all(sessionId)
        .filter((row) => {
          const isThen = (JSON.parse(row.times) as (string | number | null)[]).some(
            (time) => time !== null && new Date(time).getTime() === at,
          );
          return (
            isThen && (what === undefined || row.name === null || row.name === what) && isSo(row)
          );
        })
        .map(({ id }) => id),
    ),
  ];
  switch (by) {
    case "helper":
      return rows(`
        SELECT agent_id AS id, task_name AS name, NULL AS state, json_array(created_at, (
          SELECT max(created_at) FROM brain_subagent_events event
          WHERE event.agent_id = helper.agent_id AND event_type IN ('spawn', 'input'))) AS times
        FROM brain_subagents helper WHERE voice_session_id = ?
        ORDER BY status = 'running' DESC, status = 'idle' DESC
      `).map((id) => ({ kind: "helper", id }));
    case "coding_agent":
      return rows(
        `
          SELECT job_id AS id, NULL AS name, state, json_array(created_at, (
            SELECT task.created_at FROM work_sources link JOIN task_dispatches task
              ON task.session_id = link.session_id AND task.task_id = link.source
            WHERE link.session_id = job.session_id AND link.kind = 't3_thread'
              AND link.ref_id = job.thread_id ORDER BY task.created_at DESC LIMIT 1)) AS times
          FROM coding_worker_jobs job WHERE session_id = ?
        `,
        (row) => row.state === CODING[state],
      ).map((id) => ({ kind: "coding", id }));
    case "phone":
      return rows(`
        SELECT errand_id AS id, NULL AS name, NULL AS state, json_array(created_at) AS times
        FROM phone_errands WHERE originating_session_id = ?
      `).map((id) => ({ kind: "errand", id }));
    default: {
      const ids = job
        ? [job.id]
        : rows(`
            SELECT task_id AS id, instruction AS name, NULL AS state,
              json_array(created_at, queued_at, completed_at) AS times
            FROM task_dispatches WHERE session_id = ?
          `);
      return ids.map((id) => ({ kind: "task", id, sessionId }));
    }
  }
}
const CODING: Partial<Record<OpenWorkState, string>> = {
  starting: "launching",
  unconfirmed: "open",
  stopping: "cancelling",
};

/** What is shown as going on, apart from the list of open work, or that this list leaves unclear. */
function otherSigns(ledger: Ledger): { work: Work; state: OpenWorkState }[] {
  const { database } = ledger;
  const signs: { work: Work; state: OpenWorkState }[] = [];
  for (const { id: goal, waitingFor } of ledger.objectives.list({ isOpen: true })) {
    const state = waitingFor?.kind === "owner" ? "waits_for_answer" : "running";
    // One that was merged into it is shown as this one.
    const merged = database
      .query<{ id: string }, [string]>(
        "SELECT objective_id AS id FROM objectives WHERE body ->> '$.mergedInto' = ?",
      )
      .all(goal);
    for (const { id } of [{ id: goal }, ...merged])
      signs.push({ work: { kind: "objective", id }, state });
  }
  const watches = database
    .query<Work, []>(`
      SELECT 'watch' AS kind, ${WATCH_ID} AS id FROM t3_watches
      UNION ALL SELECT 'watch_rule', id FROM watch_rules WHERE rule_json ->> '$.action' <> 'silent'
    `)
    .all();
  for (const work of watches) signs.push({ work, state: "running" });
  // It is only listed as handed over. An alert still waits for its end, and its question is in the inbox.
  const jobs = database
    .query<{ id: string }, []>(`
      SELECT job_id AS id FROM coding_worker_jobs job
      WHERE state = 'open' AND ${IS_CURRENT("job.session_id", "job.thread_generation")}
    `)
    .all();
  for (const { id } of jobs) {
    const has = (table: string, where: string) =>
      tableExists(database, table) &&
      database.query(`SELECT 1 FROM ${table} WHERE job_id = ? AND ${where}`).get(id) !== null;
    // A goal that is over has its jobs stopped, and T3 has not said yet that they are.
    const isAsking = has("coding_questions", "content <> '' AND request_id <> ''");
    if (!awaitsCodingEnd(database, id) && !isAsking) continue;
    const state = has("coding_job_starts", "stopping = 1")
      ? "stopping"
      : isAsking
        ? "waits_for_answer"
        : "running";
    signs.push({ work: { kind: "coding", id }, state });
  }
  // These two are under what needs the owner, and a call goes on after a Reset. Neither is in that list.
  const errands = database
    .query<{ id: string; state: PhoneErrandState }, []>(`
      SELECT errand_id AS id, state FROM phone_errands
      WHERE brief_json ->> '$.rehearsal' IS NULL AND (state IN ('partial', 'uncertain') OR NOT ${IS_CURRENT(
        "originating_session_id",
        "brief_json ->> '$.originatingGeneration'",
      )})
    `)
    .all();
  for (const { id, state } of errands) {
    const shown = ERRANDS[state];
    const isLeftToGoal = (state === "partial" || state === "uncertain") && isOfGoal(database, id);
    if (shown && !isLeftToGoal) signs.push({ work: { kind: "errand", id }, state: shown });
  }
  return signs;
}
/** Whether a thread is the one that a session has now. */
const IS_CURRENT = (session: string, generation: string) => `EXISTS (
  SELECT 1 FROM operator_thread_bindings thread WHERE thread.voice_session_id = ${session}
    AND thread.thread_generation = ${generation} AND thread.status = 'active')`;
const ERRANDS: Partial<Record<PhoneErrandState, OpenWorkState>> = {
  pending_dial: "starting",
  dialing: "running",
  active: "running",
  awaiting_venue_callback: "waits",
  scheduled_retry: "waits",
  awaiting_owner_input: "waits_for_answer",
  partial: "waits_for_answer",
  uncertain: "waits_for_answer",
};
const isOfGoal = (database: Database, attempt: string) =>
  tableExists(database, "objective_bookings") &&
  database.query("SELECT 1 FROM objective_bookings WHERE attempt = ?").get(attempt) !== null;

const hasThread = ({ database }: Ledger, { kind, id }: Work) =>
  kind !== "coding" ||
  database
    .query("SELECT 1 FROM coding_worker_jobs WHERE job_id = ? AND thread_id IS NOT NULL")
    .get(id) !== null;

/**
 * The requests that some work was told of with a message of the owner's, if that message only passed
 * something on. Without such a receipt, the work is for the request of the message itself.
 */
const passedOn = (
  { database }: Ledger,
  { kind, id }: Work,
  task: string,
  types: readonly string[],
): string[] =>
  database
    .query<{ id: string }, [string, string, string, string]>(`
      SELECT DISTINCT receipt.request_id AS id FROM task_dispatches message
      JOIN request_events receipt ON receipt.turn = 'accepted:' || message.command_id
      WHERE message.task_id = ? AND receipt.ref_kind = ? AND receipt.ref_id = ?
        AND receipt.type IN (SELECT value FROM json_each(?))
    `)
    .all(task, kind, id, JSON.stringify(types))
    .map((entry) => entry.id);

/** The task that a helper was last instructed for. */
const taskOfHelper = ({ database }: Ledger, agentId: string) =>
  tableExists(database, "brain_worker_runs")
    ? database
        .query<{ task: string | null }, [string]>(
          "SELECT task_id AS task FROM brain_worker_runs WHERE agent_id = ? ORDER BY seq DESC LIMIT 1",
        )
        .get(agentId)?.task
    : undefined;

/** Each difference between what is shown as open now and the list. */
export function compareOpen(ledger: Ledger, shown: readonly Shown[], live?: Live): string[] {
  const { requests } = ledger;
  const differences: string[] = [];
  const open = new Map<string, { entry: RequestEntry; signs: OpenWorkState[] }>();
  const isShown = (entry: RequestEntry, state: OpenWorkState) => {
    const piece = open.get(entry.id) ?? { entry, signs: [] };
    piece.signs.push(state);
    open.set(entry.id, piece);
  };
  const used = new Set<string>();
  for (const one of shown) {
    const { state, by = "her" } = one.work;
    // What she offered is nothing that they asked for.
    if (state === "offered") continue;
    // Two lines can look the same, and each is of another record.
    const records = recordsOf(ledger, one);
    const work = records.find((record) => !used.has(keyOf(record)));
    const isSure = records.length === 1 || records.every((record) => record.kind !== "task");
    if (!work || !isSure) {
      differences.push(
        `${state} by ${by} in ${one.sessionId} is from ${namesOf(records) || "no record"}`,
      );
      continue;
    }
    // What has ended is listed until the owner has heard of it, next to what goes on.
    if (state !== "ended") used.add(keyOf(work));
    const on = requests.of(work, live);
    // Until it has a thread, only its request is at work, and that is shown as well.
    if (on.length === 0 && !hasThread(ledger, work)) continue;
    // A helper that has done one request can be at work for the next.
    const task = by === "helper" ? taskOfHelper(ledger, work.id) : undefined;
    // Told that one of its requests has changed or is off, it is at work for all the others too.
    const told = task ? passedOn(ledger, work, task, ["change", "told"]) : [];
    const isNow = on.filter(
      ({ id, work: own }) =>
        told.includes(id) || own.some((it) => it.kind === "task" && it.id === task),
    );
    const entries = isNow.length > 0 ? isNow : on;
    const mayShare = by === "coding_agent" || told.length > 0;
    if (entries.length === 0 || (entries.length > 1 && !mayShare))
      differences.push(
        `${state} by ${by} in ${one.sessionId} is from ${nameOf(work)} and on ${entries.length} entries`,
      );
    // Of a job that was handed over, this list does not say whether anybody works on it.
    if (state === "ended" || (by === "coding_agent" && state === "unconfirmed")) continue;
    for (const entry of entries) isShown(entry, state);
  }
  for (const { work, state } of otherSigns(ledger)) {
    const entries = requests.of(work, live);
    if (!entries.length) differences.push(`${nameOf(work)} is ${state} and on no entry`);
    // Another request can have had its end of a job that goes on for a later one.
    const isNow = entries.filter((entry) => isOpenRequest(entry.state));
    for (const entry of isNow.length > 0 ? isNow : entries) isShown(entry, state);
  }
  for (const { entry, signs } of open.values()) {
    const expected = signs.map((state) => states[state] ?? []);
    const first = OPEN.find((state) => expected.some((of) => of.includes(state)));
    const isSame =
      entry.state === first ||
      (expected.length === 1 && expected[0]!.includes(entry.state)) ||
      // A stop that has not reached all of it yet. The rest of it can say how the request ended.
      (!isOpenRequest(entry.state) && expected.every((of) => of.includes("stopped")));
    if (!isSame) differences.push(`${line(entry)}, and is shown as ${signs.join(", ")}`);
  }
  for (const entry of requests.open(live))
    if (!open.has(entry.id)) differences.push(`${line(entry)}, and is not shown as open`);
  return differences;
}

type End = {
  state: "done" | "failed" | "stopped";
  at: string;
  /** The inbox says "failed" of a job that somebody stopped in T3 Code, too. */
  isLoose?: boolean;
  /** The job was closed at some time after that, which nothing else shows. */
  closed?: End["state"];
};

/** How a piece of work is shown to have ended. Undefined if nothing says so. */
function endOf(ledger: Ledger, work: Work, tasks: readonly string[]): End | undefined {
  const { database } = ledger;
  type Row = { state: string; at: string };
  switch (work.kind) {
    case "task": {
      const row = database
        .query<Row, [string, string]>(`
          SELECT event_type AS state, created_at AS at FROM session_events
          WHERE session_id = ? AND envelope_json ->> '$.taskId' = ?
            AND event_type IN ('TaskCompleted', 'TaskFailed', 'TaskCancelled')
          ORDER BY sequence DESC LIMIT 1
        `)
        .get(work.sessionId, work.id);
      if (row) return { state: ENDS[row.state]!, at: row.at };
      const isCancelled = ledger.cancelRequestOf(work.sessionId, work.id) !== undefined;
      return isCancelled ? { state: "stopped", at: "" } : undefined;
    }
    case "helper": {
      const run = tableExists(database, "brain_worker_runs")
        ? database
            .query<Row & { isLast: number }, [string, string]>(`
              SELECT state, coalesce(finished_at, started_at) AS at,
                seq = (SELECT max(seq) FROM brain_worker_runs WHERE agent_id = run.agent_id) AS isLast
              FROM brain_worker_runs run
              WHERE agent_id = ? AND task_id IN (SELECT value FROM json_each(?))
              ORDER BY seq DESC LIMIT 1
            `)
            .get(work.id, JSON.stringify(tasks))
        : null;
      const helper = database
        .query<Row & { ended: string | null }, [string]>(`
          SELECT status AS state, updated_at AS at, (SELECT event_type FROM brain_subagent_events event
            WHERE event.agent_id = helper.agent_id
              AND event_type IN ('completed', 'failed', 'cancelled', 'interrupted')
            ORDER BY seq DESC LIMIT 1) AS ended
          FROM brain_subagents helper WHERE agent_id = ?
        `)
        .get(work.id);
      if (!helper) return;
      // The end of the daemon files a turn as cancelled, and is told as a failure.
      const isCutOff =
        run?.isLast === 1 && run.state === "cancelled" && helper.state === "interrupted";
      if (run && run.state !== "running" && !isCutOff)
        return { state: ENDS[run.state] ?? "done", at: run.at };
      if (helper.state === "running") return;
      const last = helper.state === "closed" && !run ? (helper.ended ?? "closed") : helper.state;
      return { state: ENDS[last] ?? "done", at: helper.at };
    }
    case "coding": {
      const { item, isLast } = codingItem(database, work.id, tasks);
      const job = database
        .query<{ state: string }, [string]>("SELECT state FROM coding_worker_jobs WHERE job_id = ?")
        .get(work.id);
      // What became of the job for a later request is nothing of this one.
      const closed = isLast ? job && ENDS[job.state] : undefined;
      if (!item) return closed ? { state: closed, at: "" } : undefined;
      const isFailed = item.status === "failed";
      return {
        state: item.status === null ? "stopped" : item.status === "finished" ? "done" : "failed",
        at: item.at,
        ...(isFailed && { isLoose: true }),
        ...(closed && { closed }),
      };
    }
    case "errand": {
      const row = database
        .query<Row, [string]>(`
          SELECT state, coalesce(completed_at, updated_at) AS at FROM phone_errands
          WHERE errand_id = ?
        `)
        .get(work.id);
      const state = row && ENDS[row.state];
      return state ? { state, at: row.at } : undefined;
    }
    case "objective": {
      const row = database
        .query<Row, [string]>(`
          SELECT goal.state, goal.body ->> '$.endedAt' AS at FROM objectives one
          JOIN objectives goal
            ON goal.objective_id = coalesce(one.body ->> '$.mergedInto', one.objective_id)
          WHERE one.objective_id = ?
        `)
        .get(work.id);
      const state = row && ENDS[row.state];
      return state ? { state, at: row.at } : undefined;
    }
    // Set or called off, it says nothing of how the request went, unless there is nothing else.
    case "reminder":
    case "card":
      return;
  }
}
/**
 * What the inbox says of the end of a coding job for some requests, and whether they were the last to
 * instruct it. It says nothing of requests, so the end is the last one before somebody else instructed
 * the job. If there is none, theirs ended together with what was asked next.
 */
function codingItem(database: Database, jobId: string, tasks: readonly string[]) {
  const sent = database
    .query<{ task: string; at: string }, [string]>(`
      SELECT DISTINCT task.task_id AS task, task.created_at AS at FROM coding_worker_jobs job
      JOIN task_dispatches task ON task.command_id = job.send_task OR EXISTS (
        SELECT 1 FROM work_sources link WHERE link.session_id = job.session_id
          AND link.kind = 't3_thread' AND link.ref_id = job.thread_id
          AND task.session_id = link.session_id AND task.task_id = link.source)
      WHERE job_id = ? ORDER BY task.created_at
    `)
    .all(jobId);
  const last = sent.findLastIndex(({ task }) => tasks.includes(task));
  const [from = "", until] = [sent[last]?.at, sent[last + 1]?.at];
  const isLast = until === undefined;
  const questions = tableExists(database, "coding_questions")
    ? "AND dedupe_key NOT IN (SELECT dedupe_key FROM coding_questions)"
    : "";
  const items = database
    .query<{ status: string | null; at: string }, [string, string]>(`
      SELECT payload_json ->> '$.job.status' AS status, created_at AS at FROM phone_inbox_items
      WHERE dedupe_key GLOB 'coding:' || ? || ':*' ${questions} AND created_at >= ?
      ORDER BY created_at, rowid
    `)
    .all(jobId, from);
  const item = isLast ? items.at(-1) : (items.findLast(({ at }) => at < until) ?? items[0]);
  return { item, isLast };
}

/** The words that each kind of record has for an end. */
const ENDS: Partial<Record<string, End["state"]>> = {
  TaskCompleted: "done",
  TaskFailed: "failed",
  TaskCancelled: "stopped",
  failed: "failed",
  interrupted: "failed",
  cancelled: "stopped",
  closed: "stopped",
  completed: "done",
  // Of a coding job that is no longer worked on from here.
  cancelling: "stopped",
  stopped: "stopped",
  manual: "failed",
  // Of a phone call.
  confirmed: "done",
  declined: "done",
  unanswered: "failed",
  // Of a goal.
  done: "done",
};

/** Nothing but the list says how these ended, if they ever do. */
const HAS_NO_END: ReadonlySet<Work["kind"]> = new Set(["reminder", "card", "watch", "watch_rule"]);

/** Compares how each entry that is over ended with the ends that are shown of its work. */
function compareEnds(ledger: Ledger, entries: readonly RequestEntry[]) {
  const [differences, toRead]: [string[], string[]] = [[], []];
  let compared = 0;
  for (const entry of entries) {
    if (isOpenRequest(entry.state)) continue;
    const tasks = [
      ...entry.work.flatMap((work) => (work.kind === "task" ? work.id : [])),
      ...messagesTo(ledger, entry),
    ];
    const ends = entry.work.flatMap((work) => {
      const end = endOf(ledger, work, tasks);
      return end ? { ...end, work } : [];
    });
    // The inbox keeps the end of a coding job for some days.
    const forgotten = entry.work.filter(
      (work) => !HAS_NO_END.has(work.kind) && !ends.some((end) => end.work === work),
    );
    if (forgotten.length > 0)
      toRead.push(`${line(entry)}, and nothing shows how ${namesOf(forgotten)} ended`);
    if (ends.length === 0) continue;
    compared += 1;
    const said = ends.map(({ work, state }) => `${nameOf(work)} ${state}`).join(", ");
    const last = ends
      .map(({ at }) => at)
      .toSorted()
      .at(-1);
    const isSo = ends.some(
      ({ state, at, isLoose }) =>
        (state === entry.state && (state !== "done" || at === last)) ||
        (isLoose && entry.state === "stopped"),
    );
    // The same request can have had it work again before it was closed, or not.
    const isClosed = ends.some(({ closed }) => closed === entry.state);
    const isKnown = isCutOff(ledger, entry) || isCalledOff(ledger, entry);
    if (!isSo && !isKnown && isClosed)
      toRead.push(`${line(entry)}, and shown is ${said}, before the job was closed`);
    else if (!isSo && !isKnown) differences.push(`${line(entry)}, and shown is ${said}`);
    else if (entry.state === "done" && ends.some(({ state }) => state !== "done"))
      toRead.push(`${line(entry)}, although not all of it is: ${said}`);
  }
  return { differences, toRead, compared };
}

/** The tasks of the messages that work of this request was told of. */
const messagesTo = ({ database }: Ledger, { id }: RequestEntry): string[] =>
  database
    .query<{ id: string }, [string]>(`
      SELECT DISTINCT task_id AS id FROM request_events receipt
      JOIN task_dispatches ON 'accepted:' || command_id = receipt.turn
      WHERE request_id = ? AND type IN ('change', 'told', 'passing')
    `)
    .all(id)
    .map((task) => task.id);

/** The owner called it off, and its work went on for another request. */
const isCalledOff = ({ database }: Ledger, { id, state }: RequestEntry) =>
  state === "stopped" &&
  database.query("SELECT 1 FROM request_events WHERE request_id = ? AND type = 'stop'").get(id) !==
    null;

/** A Reset ends what is at work for a request, and nothing says so of the work itself. */
const isCutOff = ({ database }: Ledger, { state, work }: RequestEntry) =>
  state === "stopped" &&
  work.some(
    ({ kind, id }) =>
      (kind === "helper" || kind === "coding") &&
      database
        .query(`
          SELECT 1 FROM (
            SELECT agent_id AS id, voice_session_id AS session, thread_generation AS thread
            FROM brain_subagents WHERE status IN ('running', 'idle')
            UNION ALL SELECT job_id, session_id, thread_generation FROM coding_worker_jobs
            WHERE state IN ('launching', 'open')
          ) work WHERE id = ? AND NOT ${IS_CURRENT("work.session", "work.thread")}
        `)
        .get(id) !== null,
  );

/** The work that each row of the alerts and the inbox is about, or what kind of row it is without any. */
function rowsOf({ database }: Ledger) {
  const alerts = database
    .query<{ key: string; sessionId: string }, []>(
      "SELECT task_id AS key, session_id AS sessionId FROM job_alerts",
    )
    .all();
  type Item = {
    key: string;
    sessionId: string | null;
    errand: string | null;
    status: string | null;
  };
  const items = database
    .query<Item, []>(`
      SELECT dedupe_key AS key, session_id AS sessionId, errand_id AS errand,
        payload_json ->> '$.job.status' AS status
      FROM phone_inbox_items ORDER BY created_at, rowid
    `)
    .all();
  /** The task whose ID the key goes on with. A client can have put anything in one. */
  const taskIn = (rest: string, sessionId: string | null) =>
    database
      .query<{ id: string; sessionId: string }, [string, string | null]>(`
        SELECT DISTINCT task_id AS id, session_id AS sessionId FROM task_dispatches
        WHERE (?1 = task_id OR substr(?1, 1, length(task_id) + 1) = task_id || ':')
          AND session_id = ?2 ORDER BY length(task_id) DESC LIMIT 1
      `)
      .get(rest, sessionId);
  const jobIn = (rest: string) =>
    database
      .query<{ id: string }, [string]>(`
        SELECT job_id AS id FROM coding_worker_jobs
        WHERE ?1 = job_id OR substr(?1, 1, length(job_id) + 1) = job_id || ':'
      `)
      .get(rest);
  const about = (key: string, sessionId: string | null, errand?: string | null) => {
    const [kind = key] = key.split(/[:-]/, 1);
    const rest = key.slice(kind.length + 1);
    if (errand) return { kind: "errand", work: { kind: "errand", id: errand } as Work };
    if (kind === "coding") {
      const job = jobIn(rest);
      return { kind, work: job ? ({ kind: "coding", id: job.id } as Work) : null };
    }
    const task = taskIn(kind === "job" ? rest : key, sessionId);
    if (task) return { kind: "task", work: { kind: "task", ...task } as Work };
    return { kind, ...(kind === "job" && { work: null }) };
  };
  const rows: ({ row: string; status: string | null } & ReturnType<typeof about>)[] = [];
  for (const { key, sessionId } of alerts) {
    const of = key.startsWith("item:") ? key.slice("item:".length) : key;
    const errand = items.find((item) => item.key === of)?.errand;
    rows.push({ row: `alert ${key}`, status: null, ...about(of, sessionId, errand) });
  }
  for (const { key, sessionId, errand, status } of items)
    rows.push({ row: `inbox ${key}`, status, ...about(key, sessionId, errand) });
  return rows;
}

/** Checks that each row is on one entry, and which of them are of no request. */
function compareRows(ledger: Ledger) {
  const [differences, toRead]: [string[], string[]] = [[], []];
  const counts = new Map<string, number>();
  /** The last thing that the inbox said of a request. */
  const last = new Map<string, { row: string; status: string; entry: RequestEntry }>();
  for (const { row, kind, work, status } of rowsOf(ledger)) {
    const name = work === undefined ? `${kind}, of no request` : kind;
    counts.set(name, (counts.get(name) ?? 0) + 1);
    if (work === undefined) continue;
    const entries = work ? ledger.requests.of(work) : [];
    if (entries.length === 0 || (entries.length > 1 && kind !== "coding"))
      differences.push(`${row} is on ${entries.length} entries`);
    if (status && kind === "task")
      for (const entry of entries) last.set(entry.id, { row, status, entry });
  }
  // How she judged an answer: that it asks them something, or says that it could not be done.
  for (const { row, status, entry } of last.values())
    if (!isOpenRequest(entry.state) && JUDGED[status] !== entry.state)
      toRead.push(`${line(entry)}, and ${row} says ${status}`);
  return { differences, toRead, counts };
}
const JUDGED: Partial<Record<string, RequestState>> = { finished: "done", failed: "failed" };

/** Checks that all work is on the entries of the requests that it is for, and on no other. */
function comparePlaces(ledger: Ledger, entries: readonly RequestEntry[]) {
  const { database, requests } = ledger;
  const differences: string[] = [];
  const all = allWork(database);
  for (const work of all) {
    const on = requests.of(work).map(({ id }) => id);
    if (on.length === 0) {
      differences.push(`${nameOf(work)} is on no entry`);
      continue;
    }
    if (work.kind !== "helper" && work.kind !== "coding") {
      if (on.length > 1) differences.push(`${nameOf(work)} is on ${on.length} entries`);
      continue;
    }
    const tasks = database
      .query<{ id: string; sessionId: string }, [string]>(
        work.kind === "helper"
          ? `SELECT task.task_id AS id, task.session_id AS sessionId FROM brain_subagents helper
             JOIN work_sources link ON link.session_id = voice_session_id AND kind = 'subagent'
               AND ref_id = agent_id
             JOIN task_dispatches task ON task.session_id = link.session_id AND task_id = source
             WHERE agent_id = ?`
          : `SELECT task.task_id AS id, task.session_id AS sessionId FROM coding_worker_jobs job
             JOIN task_dispatches task ON task.command_id = job.send_task OR EXISTS (
               SELECT 1 FROM work_sources link WHERE link.session_id = job.session_id
                 AND link.kind = 't3_thread' AND link.ref_id = job.thread_id
                 AND task.session_id = link.session_id AND task.task_id = link.source)
             WHERE job_id = ?`,
      )
      .all(work.id);
    const theirs = new Set(
      tasks.flatMap((task) => {
        const others = passedOn(ledger, work, task.id, ["change", "stop"]);
        return others.length > 0
          ? others
          : requests.of({ kind: "task", ...task }).map(({ id }) => id);
      }),
    );
    // One that nobody asked for in a conversation has an entry of its own.
    const isSame = theirs.size === 0 ? on.length === 1 : on.every((id) => theirs.has(id));
    if (!isSame || (theirs.size > 0 && on.length !== theirs.size))
      differences.push(
        `${nameOf(work)} is on ${on.length} entries, and was instructed for ${theirs.size}`,
      );
  }
  const asked = new Map<string, string>();
  for (const { id, sessionId, turns } of entries) {
    if (turns.length === 0) continue;
    const key = JSON.stringify([sessionId, turns.toSorted()]);
    const other = asked.get(key);
    if (other) differences.push(`entries ${other} and ${id} are of the same words`);
    asked.set(key, id);
  }
  return { differences, count: all.length };
}

/** Checks that the open ones, as they are asked for, are those that stand so. */
function compareLists({ requests }: Ledger, entries: readonly RequestEntry[]): string[] {
  const listed = new Set(requests.open().map(({ id }) => id));
  return entries
    .filter(({ id, state, isVerified }) => listed.has(id) !== (isVerified && isOpenRequest(state)))
    .map(
      (entry) => `${line(entry)}, and is ${listed.has(entry.id) ? "" : "not "}among the open ones`,
    );
}

/** The rest of what is shown: how work ended, every row, and where each piece of work is. */
export function compareRest(ledger: Ledger): Found & { counts: string } {
  const entries = entriesOf(ledger);
  const [ends, rows, places] = [
    compareEnds(ledger, entries),
    compareRows(ledger),
    comparePlaces(ledger, entries),
  ];
  const kinds = [...rows.counts.keys()]
    .toSorted()
    .map((kind) => `${rows.counts.get(kind)} ${kind}`)
    .join("; ");
  return {
    counts: `${places.count} pieces of work on ${entries.length} entries, ${ends.compared} that ended, rows: ${kinds || "none"}`,
    differences: [
      ...places.differences,
      ...ends.differences,
      ...rows.differences,
      ...compareLists(ledger, entries),
    ],
    toRead: [...ends.toRead, ...rows.toRead],
  };
}

const entriesOf = ({ database, requests }: Ledger): RequestEntry[] =>
  database
    .query<{ id: string }, []>("SELECT request_id AS id FROM requests ORDER BY created_at, rowid")
    .all()
    .map(({ id }) => requests.get(id)!);

/** Both comparisons for a ledger that no daemon runs on. */
export function compareRecorded(ledger: Ledger): Found & { counts: string } {
  const { database } = ledger;
  const sessions = database
    .query<{ id: string }, []>(`
      SELECT session_id AS id FROM sessions
      WHERE session_id NOT IN (SELECT objective_id FROM objectives)
    `)
    .all()
    .map(({ id }) => id);
  const running = database
    .query<{ id: string }, []>(`
      SELECT command_id AS id FROM task_dispatches
      WHERE state NOT IN ('completed', 'failed', 'cancelled', 'queued')
        AND quarantined_session_id IS NULL
    `)
    .all()
    .flatMap(({ id }) => ledger.taskDispatchForCommand(id) ?? [])
    .map((task) =>
      Object.assign(task, { cancelledBy: ledger.cancelRequestOf(task.sessionId, task.taskId) }),
    );
  const shown = sessions.flatMap((sessionId) =>
    openWork(sessionId, {
      ledger,
      running,
      service: { waitingCards: () => [], showsTask: () => true, cardSessions: () => [] },
      conversation: { devices: () => [] },
      activeWork: (id, taskId) =>
        openTaskRequest(database, id, taskId) ? { waitsFor: "answer", sources: [] } : undefined,
      offered: undefined,
      isOwners: (id) => sessions.includes(id),
      isOwnersTask: ({ commandId }) => !ledger.isAskedByCaller(commandId),
      isHelperAwaitingApproval: (agentId) => hasCard(database, agentId),
      canStopIn: () => true,
      canAnswer: () => false,
      helpersJob: () => undefined,
      isToday: () => true,
    })
      // The same work is open in its own session.
      .filter(({ askedOn }) => !askedOn)
      .map((work) => ({ sessionId, work })),
  );
  const rest = compareRest(ledger);
  return {
    counts: `${rest.counts}; ${ledger.requests.open().length} open entries; ${countShown(shown)}`,
    differences: [...compareOpen(ledger, shown), ...rest.differences],
    toRead: rest.toRead,
  };
}

/**
 * The lines of open work by their state. Three states are of no open request: what "ended" and nobody
 * heard of yet, what she "offered", and an "unconfirmed" job that was only handed over.
 */
function countShown(shown: readonly Shown[]): string {
  const count = new Map<string, number>();
  for (const { work } of shown) count.set(work.state, (count.get(work.state) ?? 0) + 1);
  const each = Array.from(count, ([state, lines]) => `${lines} ${state}`).join(", ");
  return `${shown.length} lines of open work${each && ` (${each})`}`;
}

/** Whether a card of this helper is up. Another one can wait behind it. */
function hasCard(database: Database, agentId: string): boolean {
  const cards = database
    .query<{ id: string; state: string }, [string]>(`
      SELECT detail_json ->> 'id' AS id, detail_json ->> 'state' AS state
      FROM brain_subagent_events WHERE agent_id = ? AND event_type = 'owner_card' ORDER BY seq
    `)
    .all(agentId);
  return [...new Map(cards.map(({ id, state }) => [id, state])).values()].includes("waiting");
}

/** Every entry, with the words that its work was given. */
function describeEntries(ledger: Ledger): string[] {
  const { database, requests } = ledger;
  const lines: string[] = [];
  for (const entry of entriesOf(ledger)) {
    const caller = entry.isVerified ? "" : ", a caller's";
    lines.push(`  ${entry.state} (${entry.line}, ${entry.turns.length} turns${caller})`);
    const tasks = entry.work.flatMap((work) => (work.kind === "task" ? work.id : []));
    for (const work of entry.work) {
      const { words } = database
        .query<{ words: string | null }, [string]>(`
          SELECT coalesce(
            (SELECT instruction FROM task_dispatches WHERE task_id = ?1),
            (SELECT task_name FROM brain_subagents WHERE agent_id = ?1),
            (SELECT title FROM routines WHERE routine_id = ?1)) AS words
        `)
        .get(work.id)!;
      const state =
        readWork(database, work, { tasks, entry: entry.id })?.state ?? "told with its work";
      lines.push(`    ${nameOf(work)}: ${state}${words ? `, ${JSON.stringify(words)}` : ""}`);
    }
    for (const { at, text } of requests.results(entry.id))
      lines.push(`    came of it, ${at}: ${JSON.stringify(text)}`);
    for (const { kind, stands, ...made } of entry.made)
      lines.push(`    left ${kind} ${JSON.stringify(made)}${stands ? "" : ", no longer there"}`);
  }
  return lines;
}

const ledgersIn = (path: string): string[] =>
  statSync(path).isDirectory()
    ? [...new Glob("**/ledger.sqlite").scanSync({ cwd: resolve(path), absolute: true })]
    : [resolve(path)];

if (import.meta.main) {
  const args = process.argv.slice(2);
  const paths = args.filter((arg) => !arg.startsWith("--")).flatMap(ledgersIn);
  let [found, unread] = [0, 0];
  for (const path of paths.toSorted()) {
    const directory = mkdtempSync(join(tmpdir(), "overseer-compare-"));
    const copy = join(directory, "ledger.sqlite");
    {
      // SQLite also copies what is still in the log of a ledger in use.
      using source = openToRead(path);
      source.run("VACUUM INTO ?", [copy]);
    }
    const ledger = new Ledger(copy);
    try {
      const { counts, differences, toRead } = compareRecorded(ledger);
      found += differences.length;
      unread += toRead.length;
      console.log(
        `${path}: ${counts}, ${differences.length} differences, ${toRead.length} to read`,
      );
      for (const difference of differences) console.log(`  ${difference}`);
      for (const one of toRead) console.log(`  to read: ${one}`);
      if (args.includes("--entries")) console.log(describeEntries(ledger).join("\n"));
    } finally {
      ledger.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
  console.log(`${paths.length} ledgers, ${found} differences, ${unread} to read`);
  if (found) process.exitCode = 1;
}
