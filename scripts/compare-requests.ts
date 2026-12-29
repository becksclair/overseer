/**
 * Compares the list of requests with what the owner is shown today: the open work that she knows of
 * on a call, the open goals, and the rows of job alerts and the inbox (ADR 0007, step 1b). It reads copies, as opening
 * a ledger migrates it. What only a running daemon knows, such as a card that is up, is not in one.
 *
 *   bun scripts/compare-requests.ts [--entries] <ledger.sqlite or a directory with some>…
 *
 * With `--entries` it also prints every entry with the words that it came from, to be read by hand.
 */
import { cpSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Glob } from "bun";
import { Ledger } from "../apps/control/src/ledger.ts";
import { openWork } from "../apps/control/src/open-work.ts";
import {
  allWork,
  isOpenRequest,
  readWork,
  type RequestState,
  type Work,
} from "../apps/control/src/request-work.ts";
import type { RequestEntry } from "../apps/control/src/requests.ts";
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
  ended: ["done", "failed", "stopped"],
};
/** The state of an entry is that of the piece that comes first here. */
const FIRST: RequestState[] = ["waiting", "working", "asked", "failed", "done", "stopped"];

export type Shown = { sessionId: string; work: OpenWork };

/** The records that a line of open work can be from. It names only some of them by ID. */
function recordsOf({ database }: Ledger, { sessionId, work }: Shown): Work[] {
  const { by, at, job, what } = work;
  type Row = { id: string; name: string | null; times: string };
  const rows = (sql: string) =>
    database
      .query<Row, [string]>(sql)
      .all(sessionId)
      .filter(({ name, times }) => {
        const isThen = (JSON.parse(times) as (string | number | null)[]).some(
          (time) => time !== null && new Date(time).getTime() === at,
        );
        return isThen && (what === undefined || name === null || name === what);
      })
      .map(({ id }) => id);
  switch (by) {
    case "helper":
      return rows(`
        SELECT agent_id AS id, task_name AS name, json_array(created_at, (
          SELECT max(created_at) FROM brain_subagent_events event
          WHERE event.agent_id = helper.agent_id AND event_type IN ('spawn', 'input'))) AS times
        FROM brain_subagents helper WHERE voice_session_id = ?
      `).map((id) => ({ kind: "helper", id }));
    case "coding_agent":
      return rows(`
        SELECT job_id AS id, NULL AS name, json_array(created_at, (
          SELECT created_at FROM task_dispatches WHERE command_id = send_task)) AS times
        FROM coding_worker_jobs WHERE session_id = ?
      `).map((id) => ({ kind: "coding", id }));
    case "phone":
      return rows(`
        SELECT errand_id AS id, NULL AS name, json_array(created_at) AS times FROM phone_errands
        WHERE originating_session_id = ?
      `).map((id) => ({ kind: "errand", id }));
    default: {
      const ids = job
        ? [job.id]
        : rows(`
            SELECT task_id AS id, instruction AS name,
              json_array(created_at, queued_at, completed_at) AS times
            FROM task_dispatches WHERE session_id = ?
          `);
      return [...new Set(ids)].map((id) => ({ kind: "task", id, sessionId }));
    }
  }
}

const nameOf = ({ kind, id }: Work) => `${kind} ${id}`;
const line = ({ id, state, work }: RequestEntry) =>
  `entry ${id} is ${state}, with ${work.map(nameOf).join(", ") || "no work"}`;

/** Each difference between what is shown as open now and the list, in one line. */
export function compareOpen(
  ledger: Ledger,
  shown: readonly Shown[],
  live?: Parameters<Ledger["requests"]["open"]>[0],
): string[] {
  const { requests } = ledger;
  const differences: string[] = [];
  const pieces = new Map<string, { entry: RequestEntry; shown: OpenWorkState[] }>();
  const isShown = (entry: RequestEntry, state: OpenWorkState) => {
    const piece = pieces.get(entry.id) ?? { entry, shown: [] };
    piece.shown.push(state);
    pieces.set(entry.id, piece);
  };
  for (const one of shown) {
    const { state, by = "her" } = one.work;
    // What she offered is nothing that they asked for.
    if (state === "offered") continue;
    const records = recordsOf(ledger, one);
    const on = records.flatMap((work) => requests.of(work, live));
    // A helper that has done one request can be at work for the next.
    const isNow = on.filter((entry) => isOpenRequest(entry.state));
    const entries = by === "helper" && isNow.length > 0 ? isNow : on;
    if (records.length !== 1 || entries.length !== 1)
      differences.push(
        `${state} by ${by} in ${one.sessionId} is from ${records.map(nameOf).join(", ") || "no record"} and on ${entries.length} entries`,
      );
    for (const entry of entries) isShown(entry, state);
  }
  for (const { id, waitingFor } of ledger.objectives.list({ isOpen: true })) {
    const entries = requests.of({ kind: "objective", id }, live);
    if (!entries.length) differences.push(`objective ${id} is open and on no entry`);
    for (const entry of entries)
      isShown(entry, waitingFor?.kind === "owner" ? "waits_for_answer" : "running");
  }
  for (const { entry, shown: seen } of pieces.values()) {
    const expected = seen.map((state) => states[state] ?? []);
    const first = FIRST.find((state) => expected.some((of) => of.includes(state)));
    const isSame =
      entry.state === first ||
      (expected.length === 1 && expected[0]!.includes(entry.state)) ||
      // Not one of several is open any more.
      (!isOpenRequest(entry.state) && expected.every((of) => of.every((it) => !isOpenRequest(it))));
    if (!isSame) differences.push(`${line(entry)}, and is shown as ${seen.join(", ")}`);
  }
  for (const entry of requests.open(live))
    if (!pieces.has(entry.id)) differences.push(`${line(entry)}, and is not shown as open`);
  return differences;
}

/** The task of each row that alerts them of a job or waits in the inbox with what came of one. */
function rowsOfJobs({ database }: Ledger) {
  return database
    .query<{ row: string; task: string }, []>(`
      SELECT 'alert ' || task_id AS row, task_id AS task FROM job_alerts
      WHERE task_id NOT GLOB 'post:*' AND task_id NOT GLOB 'item:*'
      UNION ALL
      SELECT 'inbox ' || dedupe_key, substr(dedupe_key, 5, instr(substr(dedupe_key, 5), ':') - 1)
      FROM phone_inbox_items WHERE dedupe_key GLOB 'job:*'
    `)
    .all();
}

/** The same of a ledger that no daemon runs on, with every row and all work there ever was. */
export function compareRecorded(ledger: Ledger): { counts: string; differences: string[] } {
  const { database, requests } = ledger;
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
      WHERE state NOT IN ('completed', 'failed', 'queued') AND quarantined_session_id IS NULL
    `)
    .all()
    .flatMap(({ id }) => ledger.taskDispatchForCommand(id) ?? []);
  const shown = sessions.flatMap((sessionId) =>
    openWork(sessionId, {
      ledger,
      running,
      service: { waitingCards: () => [], showsTask: () => true, cardSessions: () => [] },
      conversation: { devices: () => [] },
      activeWork: () => undefined,
      offered: undefined,
      isOwners: (id) => sessions.includes(id),
      isOwnersTask: ({ commandId }) => !ledger.isAskedByCaller(commandId),
      isHelperAwaitingApproval: () => false,
      canStopIn: () => true,
      helpersJob: () => undefined,
      isToday: () => true,
    })
      // The same work is open in its own session.
      .filter(({ askedOn }) => !askedOn)
      .map((work) => ({ sessionId, work })),
  );
  const differences = compareOpen(ledger, shown);

  const rows = rowsOfJobs(ledger);
  for (const { row, task } of rows) {
    const works = database
      .query<{ sessionId: string }, [string]>(
        "SELECT DISTINCT session_id AS sessionId FROM task_dispatches WHERE task_id = ?",
      )
      .all(task)
      .map(({ sessionId }): Work => ({ kind: "task", id: task, sessionId }));
    const entries = works.flatMap((work) => requests.of(work));
    if (entries.length !== 1) differences.push(`${row} is on ${entries.length} entries`);
  }
  const all = allWork(database);
  for (const work of all)
    if (!requests.of(work).length) differences.push(`${nameOf(work)} is on no entry`);
  return {
    counts: `${all.length} pieces of work, ${shown.length} shown as open, ${rows.length} rows, ${requests.open().length} open entries`,
    differences,
  };
}

/** Every entry, with the words that its work was given. */
function describeEntries({ database, requests }: Ledger): string[] {
  const lines: string[] = [];
  const ids = database
    .query<{ id: string }, []>("SELECT request_id AS id FROM requests ORDER BY created_at, rowid")
    .all();
  for (const { id } of ids) {
    const entry = requests.get(id)!;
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
      const state = readWork(database, work, { tasks })?.state ?? "told with its work";
      lines.push(`    ${nameOf(work)}: ${state}${words ? `, ${JSON.stringify(words)}` : ""}`);
    }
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
  let found = 0;
  for (const path of paths.toSorted()) {
    const directory = mkdtempSync(join(tmpdir(), "overseer-compare-"));
    const copy = join(directory, "ledger.sqlite");
    for (const end of ["", "-wal"]) if (existsSync(path + end)) cpSync(path + end, copy + end);
    const ledger = new Ledger(copy);
    try {
      const { counts, differences } = compareRecorded(ledger);
      found += differences.length;
      console.log(`${path}: ${counts}, ${differences.length} differences`);
      for (const difference of differences) console.log(`  ${difference}`);
      if (args.includes("--entries")) console.log(describeEntries(ledger).join("\n"));
    } finally {
      ledger.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
  console.log(`${paths.length} ledgers, ${found} differences`);
  if (found) process.exitCode = 1;
}
