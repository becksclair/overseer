import { Database, constants } from "bun:sqlite";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { voiceProviderSchema } from "@overseer/protocol";
import { T3McpError } from "@overseer/t3-operator";
import {
  attachEvidenceContext,
  type ContextTurnInput,
  type EvidenceBudgetMetadata,
  type EvidenceContext,
  eligibleBrainSource,
  findBrainEvidence,
  installBrainHistory,
} from "./brain-evidence.ts";
import { isToldTask } from "../source-labels.ts";
import { readSkill, sha256, SkillWriteError, withWriteLock, writeSkill } from "./skill.ts";

/** Where an owner request can come from: her apps, or a voice call on any supported provider. */
const ownerSources = ["desktop", "android", ...voiceProviderSchema.options]
  .map((source) => `'${source}'`)
  .join(",");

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
  sessionId: string;
  threadGeneration: number;
  historyGeneration: number;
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
      -- A skill write in progress for a record, finished or abandoned by recoverSkillWrites.
      CREATE TABLE IF NOT EXISTS skill_writes (
        source_ref TEXT PRIMARY KEY, workspace TEXT NOT NULL, skill TEXT NOT NULL, sha256 TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TEMP VIEW eligibleEvents AS
      SELECT e.event_id AS sourceRef, b.opencode_session_id AS threadId, b.directory AS projectId,
        e.command_id AS commandId, e.sequence, e.event_type AS eventType, e.created_at AS completedAt, d.instruction AS request,
        COALESCE(e.envelope_json ->> '$.payload.summary', e.envelope_json ->> '$.payload.message', '') AS outcome,
        e.session_id AS sessionId, b.thread_generation AS threadGeneration,
        c.history_generation AS historyGeneration
      FROM ledger.operator_thread_bindings b
      JOIN ledger.session_events e ON e.session_id = b.voice_session_id
      JOIN ledger.task_dispatches d ON d.session_id = e.session_id AND d.command_id = e.command_id
      JOIN ledger.command_receipts c ON c.command_id = d.command_id
      WHERE b.status = 'active' AND b.agent = 't3' AND e.sequence > b.context_start_sequence
        AND e.event_type IN ('TaskCompleted','TaskFailed','TaskProgress')
        AND e.envelope_json ->> '$.taskId' = d.task_id
        AND e.envelope_json ->> '$.source' = 'operator' AND e.envelope_json ->> '$.ingestionPolicy' = 'eligible'
        AND c.command_type = 'TaskSteer' AND c.envelope_json ->> '$.ingestionPolicy' = 'eligible'
        AND c.envelope_json ->> '$.source' IN (${ownerSources})
        AND c.history_generation = e.history_generation
        AND c.content_erased_at IS NULL AND c.envelope_json IS NOT NULL
        -- A possibly delivered mid-task steer changes the request and carries no ingestion policy.
        AND NOT EXISTS (SELECT 1 FROM ledger.delegation_steers s
          WHERE s.session_id = d.session_id AND s.task_id = d.task_id
            AND s.state IN ('dispatching', 'completed', 'indeterminate'))
        AND NOT EXISTS (SELECT 1 FROM ledger.deletion_operation_sessions s WHERE s.session_id = e.session_id)
        AND ${isToldTask(db)};
      CREATE TEMP VIEW tasks AS SELECT * FROM eligibleEvents
        WHERE (eventType = 'TaskCompleted' AND sourceRef GLOB 't3:?*:completed:completed')
           OR (eventType = 'TaskFailed' AND sourceRef GLOB 't3:?*:failed:failed');
      CREATE TEMP VIEW recentTasks AS SELECT * FROM tasks
        WHERE completedAt >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');
    `);
    installBrainHistory(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Runs `work` while no other process can write the ledger. A reader keeps nobody from committing,
 * and `db` may only read it, so this takes the write lock on a connection of its own. It is given
 * up without a change.
 */
function whileLedgerStands(db: Database, work: () => void) {
  const { file } = db
    .query<{ file: string }, []>("SELECT file FROM pragma_database_list WHERE name = 'ledger'")
    .get()!;
  using ledger = new Database(file, { readwrite: true, create: false });
  ledger.run("PRAGMA busy_timeout = 5000");
  ledger.run("BEGIN IMMEDIATE");
  try {
    work();
  } finally {
    ledger.run("ROLLBACK");
  }
}

export type Page = {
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
  replyDisplay: number;
};

/**
 * Actions from the ledger alone. Each step must carry its recorded type and settled status.
 * A step known only by its title, or recorded as excluded, can be described only by T3:
 * its task stays pending here rather than being presented with an incomplete action list.
 */
function localActionsFor(db: Database, tasks: Task[]) {
  const recorded = db.query<Recorded, [string]>(`
    SELECT p.event_id AS eventId, p.event_type AS type,
      p.envelope_json ->> '$.ingestionPolicy' AS policy,
      -- Excluded rows are never read, not even to be skipped.
      CASE WHEN p.envelope_json ->> '$.ingestionPolicy' = 'eligible'
        THEN p.envelope_json ->> '$.payload' END AS payload,
      -- A rich final reply is also shown as a display of the same item. It is matched by its
      -- exact item, task, session, command and position.
      p.event_type = 'TaskDisplay' AND substr(p.event_id, -16) = ':display:display'
        AND EXISTS (SELECT 1 FROM ledger.session_events r
          WHERE r.session_id = t.session_id AND r.command_id = t.command_id
            AND r.envelope_json ->> '$.taskId' = p.envelope_json ->> '$.taskId'
            AND r.sequence < t.sequence AND r.event_type = 'AssistantTurnFinal'
            AND r.event_id = substr(p.event_id, 1, length(p.event_id) - 16) || ':text:assistant-text'
            AND r.envelope_json ->> '$.source' = 'operator'
            AND r.envelope_json ->> '$.ingestionPolicy' = 'eligible'
            AND json_type(r.envelope_json, '$.payload.displayed') = 'true') AS replyDisplay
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
      { type?: string; local?: boolean; status?: string; tool?: string; plan?: boolean }
    >();
    let unknown = false;
    for (const event of recorded.all(task.sourceRef)) {
      // The final reply is not a step, and its own row is not an action either.
      if (event.replyDisplay) continue;
      // Other display rows are excluded from ingestion; their step cannot be described from here.
      if (event.policy !== "eligible" || event.type === "TaskDisplay") {
        unknown = true;
        continue;
      }
      // Other operator rows are subagent cards, run markers (a send-back's earlier terminal) or notices.
      const itemId = event.eventId.match(/^t3:(.+):(?:progress|detail|settled):progress$/)?.[1];
      if (!itemId) continue;
      const payload = JSON.parse(event.payload ?? "{}") as {
        detail?: { kind?: string };
        item?: { type?: string; local?: boolean; status?: string; tool?: string };
      };
      const step = items.get(itemId) ?? {};
      if (typeof payload.item?.local === "boolean") step.local = payload.item.local;
      if (payload.item?.type) step.type = payload.item.type;
      if (payload.item?.status && SETTLED.has(payload.item.status))
        step.status = payload.item.status;
      if (payload.item?.tool) step.tool = payload.item.tool;
      if (payload.detail?.kind === "plan") step.plan = true;
      items.set(itemId, step);
    }
    const list: Action[] = [];
    for (const step of items.values()) {
      // Another thread's work, such as a fork's copied history, is not this task's action.
      if (step.local === false) continue;
      if (step.type === undefined) {
        // Older records name only plans reliably; plans are not actions.
        if (!step.plan) unknown = true;
      } else if (ACTION_TYPES.has(step.type)) {
        // Records from before the local marker cannot prove the action was this thread's.
        if (!step.status || step.local !== true) unknown = true;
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

type Evidence = ReturnType<typeof evidence> & {
  previous?: ReturnType<typeof evidence>;
  previousPending?: true;
  context?: EvidenceContext;
  budget?: EvidenceBudgetMetadata;
};

function contextTurns(db: Database, task: Task, previous?: Task | null): ContextTurnInput[] {
  const rows = db
    .query<Task, [string, string, number, number]>(`
    SELECT * FROM tasks
    WHERE sessionId = ? AND threadId = ? AND threadGeneration = ? AND historyGeneration = ?
    ORDER BY sequence ASC, sourceRef ASC
  `)
    .all(task.sessionId, task.threadId, task.threadGeneration, task.historyGeneration);
  return rows.map((row) => {
    const status = row.eventType === "TaskFailed" ? "failed" : "completed";
    return {
      sourceRef: row.sourceRef,
      sequence: row.sequence,
      status,
      completedAt: row.completedAt,
      request: row.request,
      outcome: row.outcome,
      // Structure only. Whether a request was a correction is for the reviewing model to read.
      highSignal: status === "failed" || row.sourceRef === previous?.sourceRef,
    };
  });
}

function withContext(
  db: Database,
  task: Task,
  packet: Omit<Evidence, "context" | "budget">,
  previous?: Task | null,
) {
  return attachEvidenceContext(packet, contextTurns(db, task, previous), {
    sourceRef: task.sourceRef,
    sequence: task.sequence,
  });
}

/** Only the combined "local" queue includes Brain. Legacy model tools use "local-t3". */
export async function nextEvidence(
  db: Database,
  read: Read | "local" | "local-t3",
  threadId: string | null = null,
): Promise<Evidence | null> {
  await recoverSkillWrites(db);
  const brain =
    read === "local" ? db.transaction(() => findBrainEvidence(db, {}, true, threadId))() : null;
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
    if (brain && brain.completedAt <= task.completedAt) return brain;
    if (unavailableThreads.has(task.threadId)) continue;
    const prior = db
      .query<Task, [string, number]>(
        "SELECT * FROM recentTasks WHERE threadId = ? AND sequence < ? ORDER BY sequence DESC LIMIT 1",
      )
      .get(task.threadId, task.sequence);
    const previous = prior ?? null;
    const tasks = previous ? [task, previous] : [task];
    const actions =
      typeof read !== "function"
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
    const packet: Evidence = evidence(task, actions.get(task.sourceRef)!);
    if (previous && eligible.hasPrevious) {
      const earlier = actions.get(previous.sourceRef);
      // The earlier attempt exists, but locally only T3 can describe its steps.
      if (earlier) packet.previous = evidence(previous, earlier);
      else packet.previousPending = true;
    }
    return withContext(db, task, packet, previous);
  }
  return brain;
}

function completed(db: Database, sourceRef: string) {
  return sourceRef.startsWith("brain:")
    ? eligibleBrainSource(db, sourceRef)
    : !!db
        .query("SELECT 1 FROM tasks WHERE sourceRef = ? AND eventType = 'TaskCompleted'")
        .get(sourceRef);
}

const reviewed = (db: Database, sourceRef: string) =>
  !!db.query("SELECT 1 FROM reviewed WHERE source_ref = ?").get(sourceRef);

export function markReviewed(db: Database, sourceRef: string) {
  db.transaction(() => {
    if (reviewed(db, sourceRef)) return;
    if (!completed(db, sourceRef))
      throw new Error("The completed operator task is no longer eligible");
    db.query("INSERT OR IGNORE INTO reviewed VALUES (?)").run(sourceRef);
  })();
}

export type Disposition = { wrote: { skill: string; sha256: string } } | { skipped: true };

/** Acknowledge a record after a deliberate skip, or once its learned skill holds what was written. */
export async function acknowledge(
  db: Database,
  workspace: string,
  sourceRef: string,
  disposition: Disposition,
) {
  if ("wrote" in disposition) {
    const skill = await readSkill(workspace, disposition.wrote.skill);
    if (!skill.learned || skill.sha256 !== disposition.wrote.sha256)
      throw new Error(
        `${disposition.wrote.skill} does not hold the learned skill that was written`,
      );
  }
  db.transaction(() => {
    markReviewed(db, sourceRef);
    db.query("DELETE FROM skill_writes WHERE source_ref = ?").run(sourceRef);
  })();
}

/** A learned skill that was published, but whose record was not acknowledged. */
export class SkillPublishedUnacknowledged extends Error {
  override name = "SkillPublishedUnacknowledged";
  constructor(
    readonly written: { name: string; sha256: string },
    options?: ErrorOptions,
  ) {
    super(
      `${written.name} was written, but its completed operator task was not acknowledged`,
      options,
    );
  }
}

/** One write's own intent, so settling it never touches another write's. */
const exactIntent = "source_ref = ? AND workspace = ? AND skill = ? AND sha256 = ?";

const ineligible = () =>
  new SkillWriteError("The completed operator task is no longer eligible", "conflict");

/** Still a completed eligible task, not yet reviewed, and not being deleted. */
const unreviewed = (db: Database, sourceRef: string) =>
  !reviewed(db, sourceRef) && completed(db, sourceRef);

/**
 * Save a learned skill for a record and acknowledge it. The intent is recorded first, so a run
 * that dies after the write is acknowledged by the next run if the skill still holds that write.
 * The record is checked again while the ledger stands still for the skill to be placed, so a reset,
 * deletion or other acknowledgement that commits while the write waits leaves the skill untouched.
 */
export async function writeLearnedSkill(
  db: Database,
  workspace: string,
  sourceRef: string,
  name: string,
  content: string,
  expected: string | "absent",
  /** Runs under the write lock before anything is recorded or published; throwing refuses the write. */
  beforeWrite?: () => void,
  /** Recheck a scoped review while the ledger stands still for the file to be placed. */
  beforePublish?: () => void,
) {
  if (!unreviewed(db, sourceRef)) throw ineligible();
  if (expected === sha256(content))
    throw new SkillWriteError(`${name} already holds this content; skip instead`, "invalid");
  const intent = [sourceRef, workspace, name, sha256(content)] as const;
  let placed = false;
  const written = await writeSkill(workspace, name, content, expected, {
    // The intent is recorded under the write lock only once the write passed its checks, so a
    // refused or still-waiting write never leaves an intent that recovery could acknowledge.
    onValidated: () => {
      beforeWrite?.();
      // An earlier run's write, for this record or for any skill of this name, is settled by
      // recovery, never replaced. Matching the name alone also covers another spelling of the
      // same workspace.
      const recorded = db
        .query(`INSERT INTO skill_writes SELECT ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM skill_writes WHERE skill = ?)
          ON CONFLICT (source_ref) DO NOTHING`)
        .run(...intent, name);
      if (!recorded.changes)
        throw new SkillWriteError(
          "An earlier write for this record or skill has not settled",
          "busy",
        );
    },
    // Nobody can commit a reset or a deletion to the ledger between the check and the skill being
    // in place.
    publish: (place) => {
      try {
        whileLedgerStands(db, () =>
          db.transaction(() => {
            if (!unreviewed(db, sourceRef)) throw ineligible();
            beforePublish?.();
            place();
            placed = true;
          })(),
        );
      } catch (error) {
        // A refusal withdraws this write's own intent while it still holds the lock, so recovery
        // never sees it; an earlier run's published write stays recoverable.
        if (!placed) db.query(`DELETE FROM skill_writes WHERE ${exactIntent}`).run(...intent);
        throw error;
      }
    },
  }).catch((error: unknown) => {
    // Once placed, the skill is published: its intent stays for recovery to settle.
    if (placed)
      throw new SkillPublishedUnacknowledged({ name, sha256: intent[3] }, { cause: error });
    throw error;
  });
  try {
    await acknowledge(db, workspace, sourceRef, { wrote: { skill: name, sha256: written.sha256 } });
  } catch (error) {
    // The published skill stays. While its record remains, or if that cannot be told, recovery
    // settles the intent; once the record is gone, this write is never acknowledged.
    try {
      if (!completed(db, sourceRef))
        db.query(`DELETE FROM skill_writes WHERE ${exactIntent}`).run(...intent);
    } catch {}
    throw new SkillPublishedUnacknowledged(written, { cause: error });
  }
  return written;
}

/** A path that is missing, or that crosses a file, holds nothing. */
const absent = (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
  throw error;
};

/**
 * Whether the workspace may still hold a project-local file for this skill, checked without
 * creating anything, since reading the skill creates its skills directories. Like
 * `operatorSkillsDirectory`, it resolves the workspace first and treats the home directory, or a
 * linked or differently spelled `.agents`, `skills` or skill directory, as holding no project
 * skill. A missing component, or a file in place of a directory, holds none either. Any other
 * failure is left to the caller.
 */
async function mayHoldSkill(workspace: string, skill: string) {
  const root = await realpath(workspace);
  if (root === (await realpath(homedir()))) return false;
  let directory = root;
  // As the writer requires, the skill's own directory must be project-local too.
  for (const name of [".agents", "skills", skill]) {
    const parent = directory;
    directory = join(parent, name);
    // A link is not a project-local directory; anything else that is not a directory holds none.
    if (!(await lstat(directory).catch(absent))?.isDirectory()) return false;
    // Nor is a directory spelled differently, which a case-insensitive file system still finds.
    // Its parent lists the exact spelling even when the directory itself cannot be read.
    if (!(await readdir(parent)).includes(name)) return false;
  }
  return !!(await lstat(join(directory, "SKILL.md")).catch(absent));
}

/** Finish writes a dead run left unacknowledged; a changed or missing skill leaves the record pending. */
export async function recoverSkillWrites(db: Database) {
  const pending = db
    .query<{ sourceRef: string; workspace: string; skill: string; sha256: string }, []>(
      "SELECT source_ref AS sourceRef, workspace, skill, sha256 FROM skill_writes",
    )
    .all();
  for (const write of pending) {
    const intent = [write.sourceRef, write.workspace, write.skill, write.sha256] as const;
    const settle = () => db.query(`DELETE FROM skill_writes WHERE ${exactIntent}`).run(...intent);
    // A workspace that no longer exists or is no longer a directory, even behind a link, cannot
    // hold the write. ENOTDIR here means a parent of the workspace is not a directory.
    const workspace = await stat(write.workspace).catch(absent);
    if (!workspace?.isDirectory()) {
      settle();
      continue;
    }
    // Hold the write lock, so a writer that is still publishing this intent finishes first.
    await withWriteLock(write.workspace, 0, async () => {
      // A writer that held the lock may have withdrawn or settled this intent since it was listed.
      if (!db.query(`SELECT 1 FROM skill_writes WHERE ${exactIntent}`).get(...intent)) return;
      if (!completed(db, write.sourceRef)) {
        settle();
        return;
      }
      if (!(await mayHoldSkill(write.workspace, write.skill))) {
        settle();
        return;
      }
      // A skill that cannot be read as a learned skill does not hold the write.
      const skill = await readSkill(write.workspace, write.skill).catch((error: unknown) => {
        if (error instanceof SkillWriteError) return null;
        throw error;
      });
      if (skill?.learned && skill.sha256 === write.sha256)
        await acknowledge(db, write.workspace, write.sourceRef, {
          wrote: { skill: write.skill, sha256: write.sha256 },
        });
      else settle();
    }).catch((error: unknown) => {
      // A live writer holds the lock; its intent stays for it or a later run to settle.
      if (error instanceof SkillWriteError && error.code === "busy") return;
      // Anything else is inconclusive, so the intent stays and the review stops here.
      throw error;
    });
  }
}
