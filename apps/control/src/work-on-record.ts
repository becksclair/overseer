import type { Database } from "bun:sqlite";
import { areNamed, joinSources, type Sources } from "@overseer/protocol";
import { ownCardsOf } from "./approved-cards.ts";
import type { WorkerCard } from "./brain-subagent-store.ts";
import { scrubPointerText } from "./context-pointers.ts";
import { EVENT_TASK, tableExists } from "./main-conversation.ts";
import { type OwnerCard, ownerCardBrief } from "./plugin-approvals.ts";
import { quotedLabel } from "./prompts/en.ts";
import { helperWorkSources, recordedSources } from "./source-labels.ts";
import { SCENE_PLUGIN } from "./voice-scenes.ts";
import { workerCardText } from "./worker-results.ts";

/*
 * A request can end before the operator has answered it, and what was done by then stays done. This
 * says what the daemon has on record of that. If there is nothing, nobody knows that nothing was done.
 */

type WorkerRun = {
  agentId: string;
  startedAt: string;
  /** When the worker was next asked for something. */
  until: string | null;
  isRunning: number;
};
type WorkerEvent =
  | { type: "owner_card"; at: string; detail: WorkerCard }
  | { type: "mcp_call"; at: string; detail: McpCall };
type McpCall = { plugin: string; tool: string; isError: boolean; mayChange?: boolean };

/** Whether something that draws on these sources may be named. */
type MayName = (sources: Sources) => boolean;

/** What the workers of a request did: with a card that the owner approved, or without one. */
function doneByWorkers(
  database: Database,
  sessionId: string,
  taskId: string,
  drawn: Sources,
  { toldOf, mayName }: { toldOf: ReadonlySet<string> | undefined; mayName: MayName },
) {
  const found = {
    cards: [] as string[],
    calls: [] as string[],
    sources: [] as Sources[],
    stated: [] as string[],
    /** What the workers that are still at it drew on. */
    atWork: [] as Sources[],
  };
  if (!tableExists(database, "brain_worker_runs")) return found;
  const runs = database
    .query<WorkerRun, [string, string]>(`
      SELECT r.agent_id AS agentId, r.started_at AS startedAt,
        r.finished_at IS NULL AND s.status = 'running' AS isRunning,
        (SELECT min(later.started_at) FROM brain_worker_runs later
          WHERE later.agent_id = r.agent_id AND later.seq > r.seq) AS until
      FROM brain_worker_runs r JOIN brain_subagents s USING (agent_id)
      WHERE r.voice_session_id = ? AND r.task_id = ? ORDER BY r.seq
    `)
    .all(sessionId, taskId);
  for (const { agentId, startedAt, until, isRunning } of runs) {
    if (isRunning) found.atWork.push(helperWorkSources(database, sessionId, agentId));
    const events = database
      .query<{ type: string; at: string; detail: string }, [string, string]>(`
        SELECT event_type AS type, created_at AS at, detail_json AS detail
        FROM brain_subagent_events
        WHERE agent_id = ? AND event_type IN ('owner_card', 'mcp_call') AND created_at >= ?
        ORDER BY seq
      `)
      .all(agentId, startedAt)
      .map(({ type, at, detail }) => ({ type, at, detail: JSON.parse(detail) }) as WorkerEvent);
    const cards = new Map<string, WorkerCard>();
    /** The tools of cards whose calls are still to come. */
    const asked: string[] = [];
    for (const { type, at, detail } of events) {
      const isInRun = until === null || at < until;
      const tool = `the ${quotedLabel(detail.plugin)} action ${quotedLabel(detail.tool)}`;
      if (type === "owner_card") {
        if (!isInRun && !cards.has(detail.id)) continue;
        if (!cards.has(detail.id)) asked.push(tool);
        // The call may end after the worker did.
        cards.set(detail.id, detail);
      } else if (isInRun) {
        const card = asked.indexOf(tool);
        if (card >= 0) asked.splice(card, 1);
        else if (detail.mayChange)
          found.calls.push(`${tool} (${detail.isError ? "ended with an error" : "answered"})`);
      }
    }
    for (const card of cards.values()) {
      const state = card.state === "approved" && !isRunning ? "unknown" : card.state;
      if (!WAS_APPROVED.has(state)) continue;
      found.stated.push(card.id);
      if (toldOf?.has(agentId)) continue;
      // The worker chose the words that name the recipient.
      const sources = card.to
        ? joinSources([drawn, helperWorkSources(database, sessionId, agentId)])
        : [];
      const isNamed = mayName(sources);
      if (isNamed) found.sources.push(sources);
      found.cards.push(workerCardText({ ...card, state, ...(!isNamed && { to: undefined }) }));
    }
  }
  return found;
}
const WAS_APPROVED: ReadonlySet<WorkerCard["state"]> = new Set([
  "approved",
  "done",
  "refused",
  "not_run",
  "unreadable",
  "unknown",
]);

/**
 * Whether a worker may have written something in this thread, such as one of the owner's notes: a
 * coding job, or a call of a plugin's tool that does not say that it only reads.
 */
export function haveWorkersWritten(database: Database, sessionId: string, generation: number) {
  const inThread = (query: string, ...more: string[]) =>
    database.query(query).get(sessionId, generation, ...more) !== null;
  return (
    (tableExists(database, "coding_worker_jobs") &&
      inThread(
        "SELECT 1 FROM coding_worker_jobs WHERE session_id = ? AND thread_generation = ?",
      )) ||
    (tableExists(database, "brain_subagent_events") &&
      inThread(
        `SELECT 1 FROM brain_subagents s JOIN brain_subagent_events e USING (agent_id)
         WHERE s.voice_session_id = ? AND s.thread_generation = ? AND e.event_type = 'mcp_call'
           AND e.detail_json ->> 'mayChange' AND e.detail_json ->> 'plugin' <> ?`,
        SCENE_PLUGIN,
      ))
  );
}

/** Whether a worker is still at the request of an event, also once that has ended. */
export const IS_WORKED_ON = (database: Database, event: string) =>
  tableExists(database, "brain_worker_runs")
    ? `(${event}.session_id, ${EVENT_TASK(event)}) IN (
        SELECT r.voice_session_id, r.task_id
        FROM brain_worker_runs r JOIN brain_subagents s USING (agent_id)
        WHERE r.finished_at IS NULL AND s.status = 'running')`
    : "0";

/** What came of the other cards that the owner approved, which Overseer keeps itself. */
function doneByOverseer(database: Database, sessionId: string, taskId: string, isNamed: boolean) {
  return database
    .query<
      { kind: "message" | "reminder" | "rule"; name: string; state: string },
      [string, string]
    >(`
      WITH request AS (SELECT command_id FROM task_dispatches WHERE session_id = ?1 AND task_id = ?2)
      SELECT 'message' AS kind, recipient_name AS name, status AS state FROM daemon_drafts
        WHERE session_id = ?1 AND dispatch_id IN request
      UNION ALL SELECT 'reminder', title, status FROM daemon_reminder_creates
        WHERE session_id = ?1 AND dispatch_id IN request
      UNION ALL SELECT 'rule', rule_id, status FROM daemon_tool_approvals
        WHERE session_id = ?1 AND dispatch_id IN request
    `)
    .all(sessionId, taskId)
    .flatMap(({ kind, name, state }) => {
      const became = BECAME[state];
      if (!became) return [];
      const what = {
        message: isNamed ? `the message to ${quotedLabel(scrubPointerText(name))}` : "a message",
        reminder: isNamed
          ? `the new reminder ${quotedLabel(scrubPointerText(name))}`
          : "a new reminder",
        rule: isNamed
          ? `the removal of the watch rule ${quotedLabel(scrubPointerText(name))}`
          : "the removal of a watch rule",
      }[kind];
      return `The owner approved ${what} on a card. ${became}`;
    });
}
const MAYBE = "How that ended is not known, so it may or may not have been done.";
const BECAME: Readonly<Record<string, string>> = {
  sent: "It was sent.",
  created: "It was set.",
  removed: "That was done.",
  failed: "That failed.",
  claimed: MAYBE,
  indeterminate: MAYBE,
};

/** The operator's own tool calls in a request, and how each one ended. */
function ownCalls(database: Database, sessionId: string, taskId: string): string[] {
  const request = database
    .query<{ generation: number; first: number; end: number | null }, [string, string]>(`
      SELECT first.thread_generation AS generation, first.sequence AS first, (
        SELECT min(next.sequence) FROM brain_transcript_entries next
        WHERE next.voice_session_id = first.voice_session_id
          AND next.thread_generation = first.thread_generation AND next.sequence > first.sequence
          AND next.kind = 'admission' AND next.payload ->> '$.commandId' IN (
            SELECT command_id FROM task_dispatches WHERE session_id = ?1)) AS end
      FROM brain_transcript_entries first
      WHERE first.voice_session_id = ?1 AND first.kind = 'admission'
        AND first.payload ->> '$.commandId' IN (
          SELECT command_id FROM task_dispatches WHERE session_id = ?1 AND task_id = ?2)
      ORDER BY first.thread_generation DESC, first.sequence LIMIT 1
    `)
    .get(sessionId, taskId);
  if (!request) return [];
  const { generation, first, end } = request;
  const calls = new Map<string, { name: string; ended?: "done" | "failed" }>();
  for (const { payload } of database
    .query<{ payload: string }, [string, number, number, number]>(`
      SELECT payload FROM brain_transcript_entries
      WHERE voice_session_id = ? AND thread_generation = ? AND sequence > ? AND sequence < ?
        AND kind = 'message' AND payload ->> '$.message.role' IN ('assistant', 'toolResult')
      ORDER BY sequence
    `)
    .all(sessionId, generation, first, end ?? Number.MAX_SAFE_INTEGER)) {
    const { message } = JSON.parse(payload) as {
      message:
        | { role: "assistant"; content: { type: string; id: string; name: string }[] }
        | { role: "toolResult"; toolCallId: string; isError?: boolean };
    };
    if (message.role === "assistant") {
      for (const { type, id, name } of message.content)
        if (type === "toolCall") calls.set(id, { name });
      continue;
    }
    const call = calls.get(message.toolCallId);
    if (call) call.ended = message.isError ? "failed" : "done";
  }
  const how = { done: "ended", failed: "ended with an error" };
  return [...calls.values()].map(
    ({ name, ended }) => `${name} (${ended ? how[ended] : "was cut off"})`,
  );
}

function countSame(calls: readonly string[]): string {
  const times = new Map<string, number>();
  for (const call of calls) times.set(call, (times.get(call) ?? 0) + 1);
  return [...times]
    .map(([call, count]) => (count > 1 ? `${call} ${count} times` : call))
    .join(", ");
}

/**
 * What a request had done when it ended. `isElsewhere` adds the operator's own tool calls and what
 * came of the owner's cards for them, which the thread that made them still has. The cards of the
 * workers in `toldOf` are left out, because their results are told beside this and state them. What
 * names somebody or something stays out if nobody recorded where it came from, or without
 * `allowOutside` if it came from outside. `waiting` are the cards of its workers that the owner has
 * not answered, and `stated` the approvals that the text or those results tell of.
 */
export function workOnRecord(
  database: Database,
  sessionId: string,
  taskId: string,
  {
    isElsewhere = false,
    toldOf,
    waiting = [],
    allowOutside = true,
  }: {
    isElsewhere?: boolean;
    toldOf?: ReadonlySet<string> | undefined;
    waiting?: readonly OwnerCard[] | undefined;
    allowOutside?: boolean;
  } = {},
): { text: string; sources: Sources; stated: readonly string[] } {
  const drawn = recordedSources(database, sessionId, taskId);
  const mayName: MayName = (sources) => areNamed(sources) && (allowOutside || sources.length === 0);
  const workers = doneByWorkers(database, sessionId, taskId, drawn, { toldOf, mayName });
  const isNamed = mayName(drawn);
  const ownCards = isElsewhere ? ownCardsOf(database, sessionId, taskId) : [];
  const kept = [
    ...doneByOverseer(database, sessionId, taskId, isNamed),
    ...ownCards.map((card) => ownerCardBrief(isNamed ? card : { ...card, to: undefined })),
  ];
  // One of the workers that are still at it chose the words that name the recipient.
  const behind = joinSources([drawn, ...workers.atWork]);
  const isWaitingNamed = mayName(behind);
  const waits = waiting.map((card) =>
    ownerCardBrief(isWaitingNamed ? card : { ...card, to: undefined }),
  );
  const own = isElsewhere ? ownCalls(database, sessionId, taskId) : [];
  const text = [
    ...workers.cards,
    ...kept,
    workers.calls.length > 0 &&
      `Overseer's own record of calls that workers made without a card: ${countSame(workers.calls)}.`,
    own.length > 0 && `Your tool calls in it, whose results are not shown here: ${countSame(own)}.`,
    workers.atWork.length > 0 && "A worker of it is still at work, so more can come of it.",
    ...waits,
  ];
  return {
    text: text.filter(Boolean).join(" "),
    sources: joinSources([
      ...workers.sources,
      kept.length > 0 && isNamed ? drawn : [],
      waiting.some(({ to }) => to) && isWaitingNamed ? behind : [],
    ]),
    stated: [...workers.stated, ...ownCards.map(({ approvalId }) => approvalId)],
  };
}
