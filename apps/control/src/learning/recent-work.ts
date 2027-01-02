import type { Database } from "bun:sqlite";
import { joinSources, type Sources } from "@overseer/protocol";
import { asRemembered } from "../looked-up-passwords.ts";
import { tableExists } from "../main-conversation.ts";
import { isBegunByEvent, recordedSources } from "../source-labels.ts";
import { readProcedureToolName } from "./discovery.ts";

/*
 * What she did lately, for the review that learns from it: the requests she finished with the steps
 * of their workers, and the phone calls she made for the owner. All of it is on record anyway.
 */

/** Longer texts are cut in a list of steps. Each step can also be read whole. */
const STEP_CHARS = 1_200;
/** About what one answer may hold, so that a long task comes in parts. */
const PAGE_CHARS = 40_000;

export type FinishedWork = {
  id: string;
  /** When it ended, or a worker of it that took longer. */
  at: string;
  seconds: number;
  /** What was asked for, as it began. */
  asked: string;
  ended: string;
  steps: number;
  failedSteps: number;
  workers: number;
  /** The skills that were opened for it. */
  opened: string[];
  /** What its workers found worth keeping. */
  worthKeeping: string[];
};

export type PhoneCall = { id: string; at: string; about: string; ended: string; summary: string };

type Task = {
  id: string;
  sessionId: string;
  taskId: string;
  asked: string;
  state: string;
  startedAt: string;
  at: string;
};

type Row = { at: string; payload: string };
type Step = { by?: string | undefined; at: string; text: string };

/**
 * What somebody else said to her is kept out of memory, and has no name there. How she dealt with it
 * is hers to learn from, so a skill says at least that it came from others.
 */
const named = (sources: Sources, kind: "phone" | "outside"): Sources =>
  sources === "kept-out" ? [{ kind }] : sources;

const cut = (text: string, most: number) =>
  text.length > most ? `${text.slice(0, most)}… (${text.length} characters)` : text;

/** What the owner cleared with a Reset or deletes is over, and nothing is learned from it either. */
const IS_GONE = (sessionId: string, createdAt: string) => `(
  EXISTS (SELECT 1 FROM deletion_operation_sessions x WHERE x.session_id = ${sessionId})
  OR EXISTS (SELECT 1 FROM conversation_legs leg
    WHERE leg.session_id = ${sessionId} AND leg.cleared_at >= ${createdAt}))`;

/** Requests that the owner keeps out of what stays are not learned from either. */
const TASKS = `
  SELECT d.command_id AS id, d.session_id AS sessionId, d.task_id AS taskId, d.instruction AS asked,
    d.state, d.created_at AS startedAt, d.completed_at AS at
  FROM task_dispatches d
  JOIN command_receipts c ON c.command_id = d.command_id
  WHERE d.state IN ('completed', 'failed') AND c.content_erased_at IS NULL
    AND c.envelope_json ->> '$.ingestionPolicy' = 'eligible'
    AND NOT ${IS_GONE("d.session_id", "d.created_at")}`;
const CALLS = `
  FROM phone_errand_attempts a JOIN phone_errands e USING (errand_id)
  WHERE NOT ${IS_GONE("e.originating_session_id", "e.created_at")}`;

type Content = { type: string; text?: string; name?: string; arguments?: unknown }[] | string;
type Message = { role: string; content: Content; toolName?: string; isError?: boolean };
type Entry = { at: string; by?: string; message: Message };

const entriesOf = (rows: Row[], by?: string): Entry[] =>
  rows.map(({ at, payload }) => ({ at, ...(by && { by }), ...JSON.parse(payload) }));

/** One line for each thing that was said, called or answered. What she only thought is left out. */
function textsOf(message: Message): string[] {
  const parts =
    typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : message.content;
  const texts = parts.flatMap((part) => {
    if (part.type === "toolCall")
      return `calls ${part.name} ${JSON.stringify(part.arguments ?? {})}`;
    if (part.type === "text" && part.text?.trim()) return part.text;
    return part.type === "image" ? "(a picture)" : [];
  });
  if (message.role !== "toolResult") return texts;
  return [`${message.toolName} ${message.isError ? "failed" : "answers"}: ${texts.join("\n")}`];
}

export function recentWork(database: Database) {
  const sourcesOf = ({ sessionId, taskId }: Task) => {
    const sources = recordedSources(database, sessionId, taskId);
    return isBegunByEvent(database, sessionId, taskId) ? named(sources, "outside") : sources;
  };

  /** Like all that is read back of a conversation, without the passwords that were looked up. */
  const readBack = (task: Task) => {
    const sources = sourcesOf(task);
    return (text: string) => asRemembered(text, task.sessionId, sources);
  };

  /** Her own entries for a request, up to the next one in that thread. */
  const own = database.query<Row, [string, string]>(`
    SELECT e.committed_at AS at, e.payload FROM brain_transcript_entries a
    JOIN brain_transcript_entries e ON e.voice_session_id = a.voice_session_id
      AND e.thread_generation = a.thread_generation AND e.sequence >= a.sequence
    WHERE a.voice_session_id = ?1 AND a.kind = 'admission' AND a.payload ->> '$.commandId' = ?2
      AND e.kind = 'message'
      AND NOT EXISTS (SELECT 1 FROM brain_transcript_entries n
        WHERE n.voice_session_id = a.voice_session_id AND n.thread_generation = a.thread_generation
          AND n.kind = 'admission' AND n.sequence > a.sequence AND n.sequence <= e.sequence)
    ORDER BY e.committed_at, e.sequence
  `);
  const workersOf = (sessionId: string, taskId: string) =>
    // The table is made with the first worker.
    tableExists(database, "brain_worker_runs")
      ? database
          .query<
            { agentId: string; name: string; startedAt: string; finishedAt: string | null },
            [string, string]
          >(`
            SELECT r.agent_id AS agentId, s.task_name AS name, r.started_at AS startedAt,
              r.finished_at AS finishedAt
            FROM brain_worker_runs r JOIN brain_subagents s USING (agent_id)
            WHERE r.voice_session_id = ? AND r.task_id = ? ORDER BY r.started_at
          `)
          .all(sessionId, taskId)
      : [];
  const workerEntries = database.query<Row, [string, string, string | null]>(`
    SELECT committed_at AS at, payload FROM brain_subagent_entries
    WHERE agent_id = ?1 AND kind = 'message' AND committed_at >= ?2
      AND (?3 IS NULL OR committed_at <= ?3)
    ORDER BY sequence
  `);
  const filed = database.query<{ kept: string }, [string, string, string | null]>(`
    SELECT detail_json ->> '$.worthKeeping' AS kept FROM brain_subagent_events
    WHERE agent_id = ?1 AND event_type = 'filed' AND created_at >= ?2
      AND (?3 IS NULL OR created_at <= ?3) AND kept IS NOT NULL
    ORDER BY seq
  `);

  /** Scripts of a worker that broke off. Their result is an answer like any other. */
  const brokenScripts = database.query<{ count: number }, [string, string, string | null]>(`
    SELECT count(*) AS count FROM brain_subagent_events
    WHERE agent_id = ?1 AND event_type = 'codemode_run' AND created_at >= ?2
      AND (?3 IS NULL OR created_at <= ?3) AND detail_json ->> '$.ok' = 0
  `);

  function workOf({ id, sessionId, taskId }: Task) {
    const runs = workersOf(sessionId, taskId);
    const entries = [
      ...entriesOf(own.all(sessionId, id)),
      ...runs.flatMap(({ agentId, name, startedAt, finishedAt }) =>
        entriesOf(workerEntries.all(agentId, startedAt, finishedAt), `worker “${name}”`),
      ),
    ];
    return { runs, entries };
  }

  function summaryOf(task: Task, until: string): FinishedWork {
    const { runs, entries } = workOf(task);
    const clean = readBack(task);
    const results = entries.filter(({ message }) => message.role === "toolResult");
    const opened = entries.flatMap(({ message: { content } }) =>
      typeof content === "string"
        ? []
        : content.flatMap(({ type, name, arguments: input }) =>
            type === "toolCall" && name === readProcedureToolName
              ? String((input as { name?: unknown } | undefined)?.name)
              : [],
          ),
    );
    const ends = runs.flatMap(({ finishedAt }) =>
      finishedAt && finishedAt <= until ? finishedAt : [],
    );
    return {
      id: task.id,
      at: [task.at, ...ends].toSorted().at(-1)!,
      seconds: Math.round((Date.parse(task.at) - Date.parse(task.startedAt)) / 1000),
      asked: cut(clean(task.asked), 300),
      ended: task.state,
      steps: results.length,
      failedSteps: runs.reduce(
        (sum, { agentId, startedAt, finishedAt }) =>
          sum + brokenScripts.get(agentId, startedAt, finishedAt)!.count,
        results.filter(({ message }) => message.isError).length,
      ),
      workers: runs.length,
      opened: [...new Set(opened)],
      worthKeeping: runs.flatMap(({ agentId, startedAt, finishedAt }) =>
        filed.all(agentId, startedAt, finishedAt).map(({ kept }) => clean(kept)),
      ),
    };
  }

  const isOpen = (task: Task) => sourcesOf(task) !== "kept-out";

  return {
    /** What ended after `since`, and no later than `until`, or had a worker that did. */
    list(since: string, until: string): { tasks: FinishedWork[]; calls: PhoneCall[] } {
      const hadWorker = tableExists(database, "brain_worker_runs")
        ? `EXISTS (SELECT 1 FROM brain_worker_runs r
            WHERE r.voice_session_id = d.session_id AND r.task_id = d.task_id
              AND r.finished_at > ?1 AND r.finished_at <= ?2)`
        : "FALSE";
      return {
        tasks: database
          .query<Task, [string, string]>(
            `${TASKS} AND d.completed_at <= ?2 AND (d.completed_at > ?1 OR ${hadWorker})
              ORDER BY d.completed_at`,
          )
          .all(since, until)
          .filter(isOpen)
          .map((task) => summaryOf(task, until)),
        calls: database
          .query<PhoneCall, [string, string]>(`
            SELECT a.attempt_id AS id, a.ended_at AS at, e.goal AS about,
              coalesce(a.outcome_classification, 'unknown') AS ended,
              coalesce(a.scrubbed_summary, '') AS summary
            ${CALLS} AND a.ended_at > ? AND a.ended_at <= ? ORDER BY a.ended_at
          `)
          .all(since, until),
      };
    },

    /**
     * The steps of one of these, from the step `from` on. With `step` only that one, and whole.
     * Nothing if there is none with this ID.
     */
    read(id: string, { from = 1, step }: { from?: number; step?: number | undefined } = {}) {
      const task = database.query<Task, [string]>(`${TASKS} AND d.command_id = ?`).get(id);
      if (task && !isOpen(task)) return;
      const clean = task && readBack(task);
      const found = clean
        ? {
            about: clean(task.asked),
            sources: sourcesOf(task),
            steps: workOf(task).entries.flatMap(({ at, by, message }) =>
              textsOf(message).map((text): Step => ({ at, by, text: clean(text) })),
            ),
          }
        : call(id);
      if (!found) return;

      const { steps, ...about } = found;
      if (step !== undefined) return { ...about, steps: numbered(steps).slice(step - 1, step) };
      const page: ReturnType<typeof numbered> = [];
      let size = 0;
      for (const each of numbered(steps).slice(from - 1)) {
        const text = cut(each.text, STEP_CHARS);
        if (page.length && size + text.length > PAGE_CHARS) break;
        size += text.length;
        page.push({ ...each, text });
      }
      const next = from + page.length;
      return { ...about, steps: page, ...(next <= steps.length && { next, of: steps.length }) };
    },
  };

  /** What was said on a call that she made for the owner. */
  function call(id: string): { about: string; sources: Sources; steps: Step[] } | undefined {
    const made = database
      .query<{ about: string; sessionId: string | null }, [string]>(`
        SELECT e.goal AS about, a.phone_session_id AS sessionId
        ${CALLS} AND a.attempt_id = ?
      `)
      .get(id);
    if (!made) return;
    const said = made.sessionId
      ? database
          .query<{ id: string; at: string; type: string; text: string }, [string]>(`
            SELECT event_id AS id, created_at AS at, event_type AS type,
              envelope_json ->> '$.payload.text' AS text
            FROM session_events WHERE session_id = ? AND text IS NOT NULL
              AND event_type IN ('UserTurnFinal', 'AssistantTurnFinal') ORDER BY sequence
          `)
          .all(made.sessionId)
      : [];
    return {
      about: made.about,
      sources: joinSources([
        [{ kind: "phone" }],
        ...said.map((each) => named(recordedSources(database, made.sessionId!, each.id), "phone")),
      ]),
      steps: said.map(({ at, type, text }) => ({
        at,
        by: type === "UserTurnFinal" ? "the other person" : "you",
        text,
      })),
    };
  }
}

const numbered = (steps: Step[]) =>
  steps.map(({ at, by, text }, index) => ({ step: index + 1, at, ...(by && { by }), text }));
