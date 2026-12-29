import type { Database } from "bun:sqlite";
import { areNamed, joinSources, type Sources } from "@overseer/protocol";
import { ownCardsOf } from "./approved-cards.ts";
import { isUnanswered, type UnansweredCard, type WorkerCard } from "./brain-subagent-store.ts";
import { scrubPointerText } from "./context-pointers.ts";
import { EVENT_TASK, tableExists } from "./main-conversation.ts";
import { clockIn } from "./owner-clock.ts";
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
  | { type: "completed"; at: string; detail: unknown }
  | { type: "owner_card"; at: string; detail: WorkerCard | UnansweredCard }
  | { type: "mcp_call"; at: string; detail: McpCall };
type McpCall = {
  plugin: string;
  tool: string;
  isError: boolean;
  mayChange?: boolean;
  /** Nobody knows what came of it. */
  isUnsettled?: boolean;
};

const howEnded = ({ isUnsettled, isError }: McpCall) => {
  if (isUnsettled) return "ended before an answer, so it may have gone through";
  return isError ? "ended with an error" : "answered";
};

/** Whether something that draws on these sources may be named. */
type MayName = (sources: Sources) => boolean;

/** What the workers of a request did: with a card that the owner approved, or without one. */
function doneByWorkers(
  database: Database,
  sessionId: string,
  taskId: string,
  drawn: Sources,
  {
    toldOf,
    mayName,
    only,
  }: { toldOf: ReadonlySet<string> | undefined; mayName: MayName; only?: ReadonlySet<string> },
) {
  const found = {
    cards: [] as string[],
    calls: [] as string[],
    sources: [] as Sources[],
    stated: [] as string[],
    /** What the workers that are still at it drew on. */
    atWork: [] as Sources[],
    /**
     * Whether a turn has not completed: still going on, stopped, failed or cut off, so that a call
     * may have gone out unrecorded. A filed result does not end a turn.
     */
    mayHaveUnrecorded: false,
    /** How many workers have a turn on record. A session that keeps no results records none. */
    workers: 0,
    /** How each card stands, also one that nobody has answered. */
    states: [] as WorkerCard["state"][],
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
    .all(sessionId, taskId)
    .filter(({ agentId }) => !only || only.has(agentId));
  found.workers = new Set(runs.map(({ agentId }) => agentId)).size;
  for (const { agentId, startedAt, until, isRunning } of runs) {
    let isCompleted = false;
    if (isRunning) found.atWork.push(helperWorkSources(database, sessionId, agentId));
    const events = database
      .query<{ type: string; at: string; detail: string }, [string, string]>(`
        SELECT event_type AS type, created_at AS at, detail_json AS detail
        FROM brain_subagent_events
        WHERE agent_id = ? AND event_type IN ('owner_card', 'mcp_call', 'completed')
          AND created_at >= ?
        ORDER BY seq
      `)
      .all(agentId, startedAt)
      .map(({ type, at, detail }) => ({ type, at, detail: JSON.parse(detail) }) as WorkerEvent);
    const cards = new Map<string, WorkerCard>();
    /** The tools of cards whose calls are still to come. */
    const asked: string[] = [];
    for (const { type, at, detail } of events) {
      const isInRun = until === null || at < until;
      if (type === "completed") {
        if (isInRun) isCompleted = true;
        continue;
      }
      const tool = `the ${quotedLabel(detail.plugin)} action ${quotedLabel(detail.tool)}`;
      if (type === "owner_card") {
        if (isUnanswered(detail)) continue;
        if (!isInRun && !cards.has(detail.id)) continue;
        if (!cards.has(detail.id)) asked.push(tool);
        // The call may end after the worker did.
        cards.set(detail.id, detail);
      } else if (isInRun) {
        const card = asked.indexOf(tool);
        if (card >= 0) asked.splice(card, 1);
        else if (detail.mayChange) found.calls.push(`${tool} (${howEnded(detail)})`);
      }
    }
    if (!isCompleted) found.mayHaveUnrecorded = true;
    for (const card of cards.values()) {
      const state = card.state === "approved" && !isRunning ? "unknown" : card.state;
      found.states.push(state);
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

/** The other cards of a request, which Overseer keeps itself. */
function cardsOfOverseer(database: Database, sessionId: string, taskId: string) {
  const kept = [
    ["daemon_drafts", "'message' AS kind, recipient_name AS name"],
    ["daemon_reminder_creates", "'reminder' AS kind, title AS name"],
    ["daemon_tool_approvals", "'rule' AS kind, rule_id AS name"],
  ].flatMap(([table, columns]) =>
    tableExists(database, table!)
      ? `SELECT ${columns}, status AS state FROM ${table}
         WHERE session_id = ?1 AND dispatch_id IN request`
      : [],
  );
  if (!kept.length) return [];
  return database
    .query<
      { kind: "message" | "reminder" | "rule"; name: string; state: string },
      [string, string]
    >(`
      WITH request AS (SELECT command_id FROM task_dispatches WHERE session_id = ?1 AND task_id = ?2)
      ${kept.join(" UNION ALL ")}
    `)
    .all(sessionId, taskId);
}

/** What came of those that the owner approved. */
function doneByOverseer(database: Database, sessionId: string, taskId: string, isNamed: boolean) {
  return cardsOfOverseer(database, sessionId, taskId).flatMap(({ kind, name, state }) => {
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

/** How a call that was taken out of its thread had ended. An unknown end is none. */
const REMOVED_ENDS: Readonly<Record<string, "done" | "failed" | undefined>> = {
  finished: "done",
  failed: "failed",
};

/**
 * The operator's own tool calls in a request, and how each one ended if that is known. Once a source
 * was taken back, the names of the calls since then stand under `removed`. Undefined if its thread
 * has no record of the request.
 */
function ownCalls(database: Database, sessionId: string, taskId: string) {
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
  if (!request) return;
  const { generation, first, end } = request;
  const calls = new Map<string, { name: string; ended?: "done" | "failed" }>();
  for (const { payload } of database
    .query<{ payload: string }, [string, number, number, number]>(`
      SELECT payload FROM brain_transcript_entries
      WHERE voice_session_id = ? AND thread_generation = ? AND sequence > ? AND sequence < ?
        AND kind = 'message' AND (payload ->> '$.message.role' IN ('assistant', 'toolResult')
          OR payload -> '$.removed' IS NOT NULL)
      ORDER BY sequence
    `)
    .all(sessionId, generation, first, end ?? Number.MAX_SAFE_INTEGER)) {
    const { message, removed } = JSON.parse(payload) as {
      message?:
        | { role: "assistant"; content: { type: string; id: string; name: string }[] }
        | { role: "toolResult"; toolCallId: string; isError?: boolean };
      removed?: {
        calls?: { id: string; name: string; outcome?: string }[];
        result?: { id: string; outcome: string };
      };
    };
    for (const { id, name, outcome = "" } of removed?.calls ?? [])
      calls.set(id, { name, ended: REMOVED_ENDS[outcome] });
    const cut = removed?.result;
    const cutCall = cut && calls.get(cut.id);
    if (cutCall) cutCall.ended = REMOVED_ENDS[cut.outcome];
    if (message?.role === "assistant") {
      for (const { type, id, name } of message.content)
        if (type === "toolCall") calls.set(id, { name });
    } else if (message?.role === "toolResult") {
      const call = calls.get(message.toolCallId);
      if (call) call.ended = message.isError ? "failed" : "done";
    }
  }
  return [...calls.values()];
}

const HOW_ENDED = { done: "ended", failed: "ended with an error" };

/** Calls that only look something up. */
const LOOKS = [
  "calendar_list_upcoming",
  "coding_status",
  "contacts_find_name",
  "desktop_inspect_elements",
  "desktop_list_menu_commands",
  "desktop_list_windows",
  "desktop_look",
  "desktop_observe",
  "drive_doc_modified_time",
  "fastmail_search_subjects",
  "find_android_intents",
  "find_nearby_place",
  "find_phone_files",
  "find_procedures",
  "get_call_weather",
  "get_current_model",
  "get_daemon_health",
  "get_session_voice",
  "gmail_label_count",
  "list_connector_event_subscriptions",
  "list_connector_events",
  "list_reminders",
  "list_routines",
  "list_standing_instructions",
  "list_t3_threads",
  "list_watch_rules",
  "look_at_phone_screen",
  "memory_recall",
  "nearby_places",
  "obsidian_find_notes",
  "obsidian_read_note",
  "op_list_items",
  "op_resolve_secret",
  "open_phone_file",
  "peek_context",
  "read_call_calendar",
  "phone_calendar_list",
  "public_web_fetch",
  "public_web_search",
  "read_personal_reference",
  "read_phone_contacts",
  "read_phone_texts",
  "read_procedure",
  "search_pointers",
  "session_plan_read",
  "tool_search",
];

/**
 * Calls that change nothing that a second run of the request would do twice: they only look, they
 * set what is already so, or a card asks the owner first and is counted as a card. What a worker does
 * is on its own record. Any tool that is not here may have acted.
 */
const HARMLESS_AGAIN: ReadonlySet<string> = new Set([
  ...LOOKS,
  // Workers.
  "close_agent",
  "list_agents",
  "list_plugins",
  "read_agent",
  "send_input",
  "spawn_agent",
  "wait_agent",
  // The same twice is as good as once, or a card comes first.
  "cancel_after_call_playback",
  "change_procedure",
  "change_request",
  "draft_message",
  "end_phone_call",
  "end_voice_call",
  "mark_owner_correction",
  "memory_retain",
  "open_link",
  "open_map",
  "remove_watch_rule",
  "save_procedure",
  "session_plan_update",
  "show_in_conversation",
  "stop_request",
  "stop_watching_t3_thread",
  "unsubscribe_connector_event",
  "walk_to_place",
  "watch_t3_thread",
]);

/** Of a card or what it asked for: it did not come about and cannot any more. */
const NEVER_CAME: ReadonlySet<string> = new Set([
  "absent",
  "cancelled",
  "denied",
  "elapsed",
  "failed",
  "not_run",
  "refused",
  "superseded",
]);

/** Whether a request was handed to a thread of T3, which keeps to itself what it did there. */
const wentToT3 = (database: Database, sessionId: string, taskId: string) =>
  database
    .query(`
      SELECT 1 FROM task_dispatches d JOIN operator_thread_bindings b
        ON b.voice_session_id = d.session_id AND b.lane = d.lane
      WHERE d.session_id = ? AND d.task_id = ? AND d.state NOT IN ('queued', 'pending')
        AND b.status = 'active' AND b.driver = 't3' AND b.opencode_session_id IS NOT NULL
    `)
    .get(sessionId, taskId) !== null;

/**
 * Whether a request may have done something that a second run of it would do twice, or has a card
 * that still can. What the daemon cannot tell counts as done.
 */
export function mayHaveActed(database: Database, sessionId: string, taskId: string): boolean {
  const workers = doneByWorkers(database, sessionId, taskId, [], {
    toldOf: undefined,
    mayName: () => false,
  });
  const cards = [
    ...cardsOfOverseer(database, sessionId, taskId),
    ...ownCardsOf(database, sessionId, taskId),
  ];
  const calls = ownCalls(database, sessionId, taskId) ?? [];
  const begun = calls.filter(({ name, ended }) => name === "spawn_agent" && ended !== "failed");
  return (
    wentToT3(database, sessionId, taskId) ||
    // A call is written down only once it has answered.
    workers.mayHaveUnrecorded ||
    // What a worker did cannot be told without a record of it, which goes with what it was given.
    workers.workers < begun.length ||
    (workers.workers === 0 &&
      calls.some(({ name }) => name === "spawn_agent" || name === "send_input")) ||
    workers.calls.length > 0 ||
    workers.states.some((state) => !NEVER_CAME.has(state)) ||
    cards.some(({ state }) => !NEVER_CAME.has(state)) ||
    calls.some(
      // The configured status reads each give one short word.
      ({ name }) => !HARMLESS_AGAIN.has(name) && !name.startsWith("portable_status"),
    )
  );
}

/**
 * Whether it is certain that nothing came of a request: its thread has it on record with no call but
 * those that look something up, and it brought no reply.
 */
export const isUntouched = (database: Database, sessionId: string, taskId: string): boolean =>
  !mayHaveActed(database, sessionId, taskId) &&
  ownCalls(database, sessionId, taskId)?.every(({ name }) => LOOKS.includes(name)) === true &&
  database
    .query(`
      SELECT 1 FROM session_events e INDEXED BY session_events_task_projection
      WHERE e.session_id = ? AND e.event_type = 'AssistantTurnFinal' AND ${EVENT_TASK("e")} = ?
    `)
    .get(sessionId, taskId) === null;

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
 * not answered, and `stated` the approvals that the text or those results tell of. With `only`, it is
 * what these workers did, as the rest of the request was about something else.
 */
export function workOnRecord(
  database: Database,
  sessionId: string,
  taskId: string,
  {
    timeZone,
    isElsewhere = false,
    toldOf,
    waiting = [],
    allowOutside = true,
    only,
  }: {
    timeZone?: string | undefined;
    isElsewhere?: boolean;
    toldOf?: ReadonlySet<string> | undefined;
    waiting?: readonly OwnerCard[] | undefined;
    allowOutside?: boolean;
    only?: ReadonlySet<string> | undefined;
  } = {},
): { text: string; sources: Sources; stated: readonly string[] } {
  const drawn = recordedSources(database, sessionId, taskId);
  const mayName: MayName = (sources) => areNamed(sources) && (allowOutside || sources.length === 0);
  const workers = doneByWorkers(database, sessionId, taskId, drawn, { toldOf, mayName, only });
  const isNamed = mayName(drawn);
  const clock = clockIn(timeZone, true);
  const ownCards = isElsewhere && !only ? ownCardsOf(database, sessionId, taskId) : [];
  const kept = [
    ...(only ? [] : doneByOverseer(database, sessionId, taskId, isNamed)),
    ...ownCards.map((card) => ownerCardBrief(isNamed ? card : { ...card, to: undefined }, clock)),
  ];
  // One of the workers that are still at it chose the words that name the recipient.
  const behind = joinSources([drawn, ...workers.atWork]);
  const isWaitingNamed = mayName(behind);
  const waits = waiting.map((card) =>
    ownerCardBrief(isWaitingNamed ? card : { ...card, to: undefined }, clock),
  );
  const own =
    isElsewhere && !only
      ? (ownCalls(database, sessionId, taskId) ?? []).map(
          ({ name, ended }) => `${name} (${ended ? HOW_ENDED[ended] : "was cut off"})`,
        )
      : [];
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
