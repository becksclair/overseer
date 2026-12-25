import type { Database } from "bun:sqlite";
import { voiceTurnLeg } from "@overseer/protocol";
import { CHAT_MESSAGE_EVENT_SQL } from "./ledger-projections.ts";

/** What decides where an event of a chat goes, without its text. */
export type ChatEvent = {
  /** The row of its leg. */
  leg: number;
  sessionId: string;
  sequence: number;
  eventId: string;
  type: string;
  at: number;
  /** The request it belongs to. */
  task: string | undefined;
  /** The call that carried it. */
  callId: string | undefined;
};

type Row = Pick<ChatEvent, "sequence" | "eventId" | "type"> & {
  createdAt: string;
  taskId: string | null;
  source: string;
  queued: number | null;
  started: number | null;
};

const ENDS_TASK = new Set(["TaskCompleted", "TaskFailed", "TaskCancelled"]);
export const endsTask = (type: string) => ENDS_TASK.has(type);

/** Reads the events of a leg one after the other, and goes on where it stopped. */
export class LegEvents {
  readonly #database: Database;
  readonly #leg: { sessionId: string; row: number };
  #through: number;
  /** The request that runs at this point, once it is known. */
  #running: { task: string | undefined } | undefined;
  /** The call of each connection that was met. */
  readonly #callOf = new Map<string, string>();

  constructor(database: Database, leg: { sessionId: string; row: number }, after = 0) {
    this.#database = database;
    this.#leg = leg;
    this.#through = after;
    if (!after) this.#running = { task: undefined };
  }

  /** Whether what was read depends on which call this connection belongs to. */
  hasMet(connection: string): boolean {
    return this.#callOf.has(connection);
  }

  /** All that is left, where `last` is the last event of the leg, whatever kind it is. */
  rest(last: number): ChatEvent[] {
    const events = this.next();
    this.#through = Math.max(this.#through, last);
    return events;
  }

  /** The events that come next, up to this number of them. */
  next(limit = -1): ChatEvent[] {
    const { sessionId, row: leg } = this.#leg;
    const rows = this.#database
      .query<Row, [string, number, number]>(`
        SELECT sequence, event_id AS eventId, event_type AS type, created_at AS createdAt,
          json_extract(envelope_json, '$.taskId') AS taskId,
          json_extract(envelope_json, '$.source') AS source,
          json_extract(envelope_json, '$.payload.queued') AS queued,
          json_extract(envelope_json, '$.payload.started') AS started
        FROM session_events
        WHERE session_id = ? AND sequence > ? AND event_type IN (${CHAT_MESSAGE_EVENT_SQL})
        ORDER BY sequence LIMIT ?
      `)
      .all(sessionId, this.#through, limit);
    if (!rows.length) return [];
    this.#through = rows.at(-1)!.sequence;
    const events = rows.map((row) => ({ row, task: this.#taskOf(row) }));

    const tasks = [...new Set(events.flatMap(({ task }) => task ?? []))];
    const askedOn = new Map(
      tasks.length
        ? (this.#database
            .query(`
              SELECT task_id, provider_session_id FROM delegations
              WHERE session_id = ? AND task_id IN (SELECT value FROM json_each(?))
            `)
            .values(sessionId, JSON.stringify(tasks)) as [string, string][])
        : [],
    );
    const carried = events.map(({ row, task }) => ({
      row,
      task,
      connection: voiceTurnLeg(row.eventId) ?? (task && askedOn.get(task)),
    }));
    this.#meet(carried.flatMap(({ connection }) => connection ?? []));
    return carried.map(({ row: { sequence, eventId, type, createdAt }, task, connection }) => ({
      leg,
      sessionId,
      sequence,
      eventId,
      type,
      at: Date.parse(createdAt),
      task,
      callId: connection && this.#callOf.get(connection),
    }));
  }

  /** One that no call names is a call of its own. */
  #meet(connections: readonly string[]) {
    const unknown = [...new Set(connections)].filter((connection) => !this.#callOf.has(connection));
    if (!unknown.length) return;
    for (const connection of unknown) this.#callOf.set(connection, connection);
    for (const [connection, callId] of this.#database
      .query(`
        SELECT provider_session_id, logical_call_id FROM voice_call_usage
        WHERE voice_session_id = ? AND logical_call_id IS NOT NULL
          AND provider_session_id IN (SELECT value FROM json_each(?))
      `)
      .values(this.#leg.sessionId, JSON.stringify(unknown)) as [string, string][])
      this.#callOf.set(connection, callId);
  }

  /** The chat counts a reply that names no request to the one that runs. */
  #taskOf({ type, taskId, source, queued, started, sequence }: Row): string | undefined {
    const own = taskId ?? undefined;
    const isNameless = !own && type === "AssistantTurnFinal" && source === "operator";
    if (isNameless) this.#running ??= { task: this.#runningAt(sequence) };
    if ((type === "TaskAccepted" && !queued) || (type === "TaskProgress" && started))
      this.#running = { task: own };
    const task = own ?? (isNameless ? this.#running?.task : undefined);
    if (own && own === this.#running?.task && endsTask(type)) this.#running = { task: undefined };
    return task;
  }

  /** The request that ran when an event came, as a read from the beginning would find it. */
  #runningAt(sequence: number): string | undefined {
    const { sessionId } = this.#leg;
    type Start = { sequence: number; taskId: string | null };
    const latest = (type: string, isStart: string, after: number) =>
      this.#database
        .query<Start, [string, string, number, number]>(`
          SELECT sequence, json_extract(envelope_json, '$.taskId') AS taskId
          FROM session_events INDEXED BY session_events_type
          WHERE session_id = ? AND event_type = ? AND sequence > ? AND sequence < ?
            AND ${isStart}
          ORDER BY sequence DESC LIMIT 1
        `)
        .get(sessionId, type, after, sequence);
    const accepted = latest(
      "TaskAccepted",
      "COALESCE(json_extract(envelope_json, '$.payload.queued'), 0) = 0",
      0,
    );
    const started = "json_extract(envelope_json, '$.payload.started') = 1";
    const start = latest("TaskProgress", started, accepted?.sequence ?? 0) ?? accepted;
    if (!start?.taskId) return;
    const hasEnded = this.#database
      .query(`
        SELECT 1 FROM session_events INDEXED BY session_events_task_projection
        WHERE session_id = ? AND event_type IN ('TaskCompleted', 'TaskFailed', 'TaskCancelled')
          AND json_extract(envelope_json, '$.taskId') = ? AND sequence > ? AND sequence < ? LIMIT 1
      `)
      .get(sessionId, start.taskId, start.sequence, sequence);
    return hasEnded ? undefined : start.taskId;
  }
}
