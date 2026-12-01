import { Database, constants } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  defaultT3CredentialPath,
  readT3Credential,
  t3AccessToken,
} from "../packages/t3-operator/src/credential.ts";
import { T3McpClient, T3McpError } from "../packages/t3-operator/src/mcp-client.ts";

type Task = {
  sourceRef: string;
  threadId: string;
  projectId: string;
  commandId: string;
  sequence: number;
  eventType: "TaskCompleted" | "TaskFailed";
  completedAt: string;
  request: string;
  outcome: string;
};

// The ledger admits the original instruction separately from any transcript tail.
// Its terminal event identifies the exact T3 run. A T3 project listing alone also
// contains lookup, scheduled and test threads that have no active session binding.
export function openHistory(ledgerPath: string, statePath: string) {
  // SQLITE_OPEN_URI lets ATTACH honour mode=ro where SQLite is not built with URI filenames on.
  const db = new Database(
    statePath,
    constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE | constants.SQLITE_OPEN_URI,
  );
  try {
    const ledger = pathToFileURL(ledgerPath);
    ledger.searchParams.set("mode", "ro");
    db.exec("PRAGMA busy_timeout = 5000");
    db.query("ATTACH DATABASE ? AS ledger").run(ledger.href);
    db.exec(`
      CREATE TABLE IF NOT EXISTS reviewed (source_ref TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TEMP VIEW eligibleEvents AS
      SELECT e.event_id AS sourceRef, b.opencode_session_id AS threadId, b.directory AS projectId,
        e.command_id AS commandId, e.sequence, e.event_type AS eventType, e.created_at AS completedAt, d.instruction AS request,
        COALESCE(e.envelope_json ->> '$.payload.summary', e.envelope_json ->> '$.payload.message', '') AS outcome
      FROM ledger.operator_thread_bindings b
      JOIN ledger.session_events e ON e.session_id = b.voice_session_id
      JOIN ledger.task_dispatches d ON d.session_id = e.session_id AND d.command_id = e.command_id
      JOIN ledger.command_receipts c ON c.command_id = d.command_id
      WHERE b.status = 'active' AND b.agent = 't3' AND e.sequence > b.context_start_sequence
        AND e.event_type IN ('TaskCompleted','TaskFailed','TaskProgress')
        AND e.envelope_json ->> '$.taskId' = d.task_id
        AND e.envelope_json ->> '$.source' = 'operator' AND e.envelope_json ->> '$.ingestionPolicy' = 'eligible'
        AND c.command_type = 'TaskSteer' AND c.envelope_json ->> '$.ingestionPolicy' = 'eligible'
        AND c.envelope_json ->> '$.source' IN ('desktop','android','openai','gemini')
        -- A possibly delivered mid-task steer changes the request and carries no ingestion policy.
        AND NOT EXISTS (SELECT 1 FROM ledger.delegation_steers s
          WHERE s.session_id = d.session_id AND s.task_id = d.task_id
            AND s.state IN ('dispatching', 'completed', 'indeterminate'))
        AND NOT EXISTS (SELECT 1 FROM ledger.deletion_operation_sessions s WHERE s.session_id = e.session_id);
      CREATE TEMP VIEW tasks AS SELECT * FROM eligibleEvents WHERE eventType IN ('TaskCompleted','TaskFailed');
      CREATE TEMP VIEW recentTasks AS SELECT * FROM tasks
        WHERE completedAt >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

type Page = {
  thread: { threadId: string; projectId: string; archived: boolean; parentThreadId: string | null };
  items: {
    itemId: string;
    sourceThreadId: string;
    visibility: string;
    runId: string | null;
    type: string;
    status: string;
    text: string | null;
  }[];
  hasMore: boolean;
  nextPosition?: number | null;
};

type Read = (threadId: string, afterPosition: number) => Promise<Page>;

type Action = { kind: string; status: string; tool?: string };

async function actionsFor(db: Database, tasks: Task[], read: Read) {
  const { threadId, projectId } = tasks[0]!;
  const actions = new Map(tasks.map((item) => [item.sourceRef, [] as Action[]]));
  const owners = new Map<string, string>();
  const progress = db.query<{ sourceRef: string }, [string, string, number]>(`
    SELECT sourceRef FROM eligibleEvents WHERE eventType = 'TaskProgress'
      AND threadId = ? AND commandId = ? AND sequence < ?
  `);
  for (const task of tasks) {
    owners.set(task.sourceRef, task.sourceRef);
    // A send-back persists the first run's terminal ID as progress for the same command.
    for (const event of progress.all(task.threadId, task.commandId, task.sequence))
      owners.set(event.sourceRef, task.sourceRef);
  }
  let cursor = -1;
  for (;;) {
    const page = await read(threadId, cursor);
    if (page.thread.threadId !== threadId || page.thread.projectId !== projectId)
      throw new Error("The T3 thread no longer matches its Overseer project binding");
    if (page.thread.archived || page.thread.parentThreadId !== null) return null;
    for (const item of page.items) {
      if (item.sourceThreadId !== threadId || item.visibility !== "local") continue;
      // Item IDs also identify work positively when T3 didn't retain a run ID.
      const owner =
        owners.get(`t3:${item.itemId}:detail:progress`) ??
        owners.get(`t3:${item.itemId}:progress:progress`) ??
        (item.runId &&
          (owners.get(`t3:${item.runId}:completed:completed`) ??
            owners.get(`t3:${item.runId}:failed:failed`)));
      if (!owner || !["completed", "failed", "interrupted", "cancelled"].includes(item.status))
        continue;
      if (
        !["dynamic_tool", "command_execution", "file_change", "file_search", "web_search"].includes(
          item.type,
        )
      )
        continue;
      // Only tool names are needed. Raw inputs, command output, diffs, reasoning,
      // attachments and forwarded messages never enter the evidence packet.
      // T3 serializes dynamic_tool as {toolName, input, output}; its display
      // title is humanized. Match the first typed field, even on a truncated page.
      const tool =
        item.type === "dynamic_tool"
          ? item.text?.match(/^\s*\{\s*"toolName"\s*:\s*"([a-zA-Z0-9_.:-]{1,160})"\s*[,}]/)?.[1]
          : undefined;
      actions.get(owner)!.push({ kind: item.type, status: item.status, ...(tool ? { tool } : {}) });
    }
    if (!page.hasMore) return actions;
    if (
      typeof page.nextPosition !== "number" ||
      !Number.isSafeInteger(page.nextPosition) ||
      page.nextPosition <= cursor
    )
      throw new Error("T3 activity pagination stalled");
    cursor = page.nextPosition;
  }
}

function evidence(task: Task, actions: Action[]) {
  return {
    sourceRef: task.sourceRef,
    threadId: task.threadId,
    completedAt: task.completedAt,
    status: task.eventType === "TaskCompleted" ? "completed" : "failed",
    request: task.request,
    outcome: task.outcome,
    actions,
  };
}

export async function nextEvidence(db: Database, read: Read, threadId: string | null = null) {
  // Only bootstrap/review the last week. Reopened threads have independent terminal refs.
  const candidates = db
    .query<Task, [string | null, string | null]>(`
    SELECT * FROM recentTasks WHERE eventType = 'TaskCompleted'
      AND (? IS NULL OR threadId = ?) AND sourceRef NOT IN (SELECT source_ref FROM reviewed)
    ORDER BY completedAt, sourceRef
  `)
    .all(threadId, threadId);
  const unavailableThreads = new Set<string>();
  const recheck = db.query<{ hasPrevious: number }, [string | null, string]>(`
    SELECT EXISTS (SELECT 1 FROM recentTasks WHERE sourceRef = ?) AS hasPrevious
    FROM recentTasks WHERE sourceRef = ? AND sourceRef NOT IN (SELECT source_ref FROM reviewed)
  `);
  for (const task of candidates) {
    if (unavailableThreads.has(task.threadId)) continue;
    const previous = db
      .query<Task, [string, number]>(
        "SELECT * FROM recentTasks WHERE threadId = ? AND sequence < ? ORDER BY sequence DESC LIMIT 1",
      )
      .get(task.threadId, task.sequence);
    const actions = await actionsFor(db, previous ? [task, previous] : [task], read).catch(
      (error: unknown) => {
        if (error instanceof T3McpError && error.code === "thread_not_found") return null;
        throw error;
      },
    );
    if (!actions) {
      unavailableThreads.add(task.threadId);
      continue;
    }
    // Bindings, deletion, and steer delivery can change while T3 pages are being read.
    const eligible = recheck.get(previous?.sourceRef ?? null, task.sourceRef);
    if (!eligible) continue;
    return {
      ...evidence(task, actions.get(task.sourceRef)!),
      ...(previous && eligible.hasPrevious
        ? { previous: evidence(previous, actions.get(previous.sourceRef)!) }
        : {}),
    };
  }
  return null;
}

export function markReviewed(db: Database, sourceRef: string) {
  const result = db
    .query(`
    INSERT OR IGNORE INTO reviewed SELECT sourceRef FROM tasks WHERE sourceRef = ? AND eventType = 'TaskCompleted'
  `)
    .run(sourceRef);
  if (!result.changes && !db.query("SELECT 1 FROM reviewed WHERE source_ref = ?").get(sourceRef))
    throw new Error("The completed operator task is no longer eligible");
}

async function main() {
  const [command, value, ...rest] = process.argv.slice(2);
  if (rest.length || (command !== "next" && command !== "done") || (command === "done" && !value))
    throw new Error("Usage: history next [threadId] | done <sourceRef>");
  const root = process.env.OVERSEER_PROJECT_DIR || join(homedir(), "projects", "overseer");
  const ledgerPath = process.env.OVERSEER_DATABASE ?? join(root, ".overseer", "overseer.sqlite");
  const workspace = process.env.OVERSEER_T3_WORKSPACE ?? join(homedir(), ".overseer", "operator");
  const statePath =
    process.env.OVERSEER_LEARNING_STATE ?? join(workspace, ".overseer-learning", "reviewed.sqlite");
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  const db = openHistory(ledgerPath, statePath);
  try {
    if (command === "done") {
      markReviewed(db, value!);
      return;
    }
    const path = process.env.OVERSEER_T3_CREDENTIAL ?? defaultT3CredentialPath();
    const credential = await readT3Credential(path);
    const client = new T3McpClient({
      origin: process.env.OVERSEER_T3_ORIGIN ?? credential.origin,
      accessToken: t3AccessToken(path),
      clientName: "overseerd",
    });
    console.log(
      JSON.stringify(
        await nextEvidence(
          db,
          (threadId, afterPosition) =>
            client.call<Page>("t3_thread_read", {
              threadId,
              view: "activity",
              afterPosition,
              limit: 100,
              maxCharsPerItem: 256,
              runLimit: 1,
            }),
          value ?? null,
        ),
      ),
    );
  } finally {
    db.close();
  }
}

if (import.meta.main) await main();
