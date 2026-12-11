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
import { readSkill } from "./operator-learning-skill.ts";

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

const ACTION_TYPES = new Set([
  "dynamic_tool",
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
]);
const SETTLED = new Set(["completed", "failed", "interrupted", "cancelled"]);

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
        owners.get(`t3:${item.itemId}:settled:progress`) ??
        (item.runId &&
          (owners.get(`t3:${item.runId}:completed:completed`) ??
            owners.get(`t3:${item.runId}:failed:failed`)));
      if (!owner || !SETTLED.has(item.status) || !ACTION_TYPES.has(item.type)) continue;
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

type Recorded = {
  eventId: string;
  type: string;
  policy: string | null;
  payload: string | null;
};

/**
 * Actions from the ledger alone. Each step must carry its recorded type and settled status.
 * A step known only by its title, or recorded as excluded, can be described only by T3:
 * its task stays pending here rather than being presented with an incomplete action list.
 */
function localActionsFor(db: Database, tasks: Task[]) {
  const recorded = db.query<Recorded, [string]>(`
    SELECT p.event_id AS eventId, p.event_type AS type,
      p.envelope_json ->> '$.ingestionPolicy' AS policy, p.envelope_json ->> '$.payload' AS payload
    FROM ledger.session_events t
    JOIN ledger.session_events p ON p.session_id = t.session_id AND p.command_id = t.command_id
    WHERE t.event_id = ? AND p.sequence < t.sequence AND p.event_id LIKE 't3:%'
      AND p.event_type IN ('TaskProgress', 'TaskDisplay')
      AND p.envelope_json ->> '$.source' = 'operator'
      AND p.envelope_json ->> '$.taskId' = t.envelope_json ->> '$.taskId'
    ORDER BY p.sequence
  `);
  const actions = new Map<string, Action[]>();
  for (const task of tasks) {
    const items = new Map<
      string,
      { type?: string; status?: string; tool?: string; plan?: boolean }
    >();
    let unknown = false;
    for (const event of recorded.all(task.sourceRef)) {
      // Display rows are excluded from ingestion; their step cannot be described from here.
      if (event.policy !== "eligible" || event.type === "TaskDisplay") {
        unknown = true;
        continue;
      }
      // Other operator rows are subagent cards, run markers (a send-back's earlier terminal) or notices.
      const itemId = event.eventId.match(/^t3:(.+):(?:progress|detail|settled):progress$/)?.[1];
      if (!itemId) continue;
      const payload = JSON.parse(event.payload ?? "{}") as {
        detail?: { kind?: string };
        item?: { type?: string; status?: string; tool?: string };
      };
      const step = items.get(itemId) ?? {};
      if (payload.item?.type) step.type = payload.item.type;
      if (payload.item?.status && SETTLED.has(payload.item.status))
        step.status = payload.item.status;
      if (payload.item?.tool) step.tool = payload.item.tool;
      if (payload.detail?.kind === "plan") step.plan = true;
      items.set(itemId, step);
    }
    const list: Action[] = [];
    for (const step of items.values()) {
      if (step.type === undefined) {
        // Older records name only plans reliably; plans are not actions.
        if (!step.plan) unknown = true;
      } else if (ACTION_TYPES.has(step.type)) {
        if (!step.status) unknown = true;
        else
          list.push({
            kind: step.type,
            status: step.status,
            ...(step.tool ? { tool: step.tool } : {}),
          });
      }
    }
    if (!unknown) actions.set(task.sourceRef, list);
  }
  return actions;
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

/** Reads actions from T3 activity, or from the ledger alone with `"local"`. */
export async function nextEvidence(
  db: Database,
  read: Read | "local",
  threadId: string | null = null,
) {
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
    const tasks = previous ? [task, previous] : [task];
    const actions =
      read === "local"
        ? localActionsFor(db, tasks)
        : await actionsFor(db, tasks, read).catch((error: unknown) => {
            if (error instanceof T3McpError && error.code === "thread_not_found") return null;
            throw error;
          });
    if (!actions) {
      unavailableThreads.add(task.threadId);
      continue;
    }
    // Locally, a task whose steps only T3 can describe stays pending for a T3 read.
    if (!actions.has(task.sourceRef)) continue;
    // Bindings, deletion, and steer delivery can change while T3 pages are being read.
    const eligible = recheck.get(previous?.sourceRef ?? null, task.sourceRef);
    if (!eligible) continue;
    const packet: ReturnType<typeof evidence> & {
      previous?: ReturnType<typeof evidence>;
      previousPending?: true;
    } = evidence(task, actions.get(task.sourceRef)!);
    if (previous && eligible.hasPrevious) {
      const earlier = actions.get(previous.sourceRef);
      // The earlier attempt exists, but locally only T3 can describe its steps.
      if (earlier) packet.previous = evidence(previous, earlier);
      else packet.previousPending = true;
    }
    return packet;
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
  const args = process.argv.slice(2);
  // --local reads actions from the ledger alone, with no T3 credential or connection.
  const local = args.includes("--local");
  const [command, value, ...rest] = args.filter((arg) => arg !== "--local");
  // done may name its disposition: a skill write to verify, or a deliberate skip.
  const disposition = rest.join(" ");
  const wrote = disposition.match(/^--wrote ([^@\s]+)@([0-9a-f]{64})$/);
  const valid =
    command === "next"
      ? !rest.length
      : command === "done" &&
        !!value &&
        !local &&
        (!disposition || disposition === "--skipped" || !!wrote);
  if (!valid)
    throw new Error(
      "Usage: history next [threadId] [--local] | done <sourceRef> [--wrote <skill>@<sha256> | --skipped]",
    );
  const root = process.env.OVERSEER_PROJECT_DIR || join(homedir(), "projects", "overseer");
  const ledgerPath = process.env.OVERSEER_DATABASE ?? join(root, ".overseer", "overseer.sqlite");
  const workspace = process.env.OVERSEER_T3_WORKSPACE ?? join(homedir(), ".overseer", "operator");
  const statePath =
    process.env.OVERSEER_LEARNING_STATE ?? join(workspace, ".overseer-learning", "reviewed.sqlite");
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  const db = openHistory(ledgerPath, statePath);
  try {
    if (command === "done") {
      if (wrote) {
        // Acknowledge a write only once the saved learned skill is the one that was written.
        const skill = await readSkill(workspace, wrote[1]!);
        if (!skill.learned || skill.sha256 !== wrote[2])
          throw new Error(`${wrote[1]} does not hold the learned skill that was written`);
      }
      markReviewed(db, value!);
      return;
    }
    if (local) {
      console.log(JSON.stringify(await nextEvidence(db, "local", value ?? null)));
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
