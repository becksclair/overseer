import type { Database } from "bun:sqlite";
import { OP_RESOLVE_SECRET_TOOL_NAME } from "./onepassword-secrets.ts";
import { GOES_ON } from "./operator-lanes.ts";

/**
 * Whether a record of a Brain thread asks for a secret. Once something else was taken out of the
 * thread, the names of the tools that it called stand under `removed`.
 */
const ASKS_FOR_SECRET = (entry: string, name: string) => `(
  ${entry}.kind = 'message' AND CASE
    WHEN instr(${entry}.payload, ${name}) = 0 OR NOT json_valid(${entry}.payload) THEN 0
    ELSE EXISTS (
      SELECT 1 FROM json_each(${entry}.payload, '$.message.content') part
      WHERE CASE part.type WHEN 'object' THEN json_extract(part.value, '$.type') = 'toolCall'
        AND json_extract(part.value, '$.name') = ${name} END
    ) OR EXISTS (
      SELECT 1 FROM json_each(${entry}.payload, '$.removed.calls') call
      WHERE CASE call.type WHEN 'object' THEN json_extract(call.value, '$.name') = ${name} END
    ) END)`;

/** Whether a secret was asked for in these generations. The request is stored before it runs. */
export const hasSecretRequest = (
  database: Database,
  sessionId: string,
  from: number,
  through = Number.MAX_SAFE_INTEGER,
): boolean =>
  database
    .query(`
      SELECT 1 FROM brain_transcript_entries e
      WHERE e.voice_session_id = ? AND e.thread_generation BETWEEN ? AND ?
        AND ${ASKS_FOR_SECRET("e", "?")} LIMIT 1
    `)
    .get(
      sessionId,
      from,
      through,
      OP_RESOLVE_SECRET_TOOL_NAME,
      OP_RESOLVE_SECRET_TOOL_NAME,
      OP_RESOLVE_SECRET_TOOL_NAME,
    ) !== null;

/** Events of a leg among which a secret was opened: those later than `after`, up to `through`. */
export type SecretStretch = { after: number; through: number };

export type StretchedLeg = {
  sessionId: string;
  withheld: number;
  /** The last event before the last Reset. */
  cleared: number;
  /** How far each thread of the Brain goes, as `HEARD` has it. */
  heard: string;
};

/**
 * The number of the last record in each thread of a session, by its generation. A thread can still
 * get one after a Reset has begun the next.
 */
export const HEARD = (session: string) => `(
  SELECT json_group_object(generation, last) FROM (
    SELECT thread.thread_generation AS generation, (
      SELECT max(entry.sequence) FROM brain_transcript_entries entry
      WHERE entry.voice_session_id = thread.voice_session_id
        AND entry.thread_generation = thread.thread_generation) AS last
    FROM operator_thread_bindings thread WHERE thread.voice_session_id = ${session}
  ) WHERE last IS NOT NULL) AS heard`;

/** The generations in which a secret was asked for, among the records up to `heard`. */
type Known = { heard: string; asked: ReadonlySet<number> };

const NOTHING_HEARD: Known = { heard: "{}", asked: new Set() };

/**
 * Where in each leg a secret was opened. A Reset ends that for what comes after it, but what the
 * owner's other devices may show of the time before stays the same. A request that was refused
 * counts too, because its record does not say so.
 */
export class SecretStretches {
  readonly #database: Database;
  /** How far the threads of each leg were read. Their records are only ever added to. */
  readonly #known = new Map<string, Known>();

  constructor(database: Database) {
    this.#database = database;
  }

  of(leg: StretchedLeg): readonly SecretStretch[] {
    const { sessionId, withheld, cleared } = leg;
    const asked = this.#asked(leg);
    const stretches = asked.size
      ? this.#generations(sessionId).filter(({ generation }) => asked.has(generation))
      : [];
    return withheld ? [...stretches, { after: cleared, through: Infinity }] : stretches;
  }

  keepOnly(sessionIds: ReadonlySet<string>): void {
    for (const sessionId of this.#known.keys())
      if (!sessionIds.has(sessionId)) this.#known.delete(sessionId);
  }

  /**
   * No event has to follow a request, so this goes by the records alone. They are only ever added
   * to, and what is cut from one keeps the names of its tools.
   */
  #asked({ sessionId, heard }: StretchedLeg): ReadonlySet<number> {
    const known = this.#known.get(sessionId) ?? NOTHING_HEARD;
    if (known.heard === heard) return known.asked;
    const added = this.#database
      .query<{ generation: number }, string[]>(`
        SELECT DISTINCT e.thread_generation AS generation
        FROM json_each(?) thread CROSS JOIN brain_transcript_entries e
        WHERE e.voice_session_id = ? AND e.thread_generation = CAST(thread.key AS INTEGER)
          AND e.sequence > COALESCE(json_extract(?, '$."' || thread.key || '"'), 0)
          AND ${ASKS_FOR_SECRET("e", "?")}
      `)
      .all(
        heard,
        sessionId,
        known.heard,
        OP_RESOLVE_SECRET_TOOL_NAME,
        OP_RESOLVE_SECRET_TOOL_NAME,
        OP_RESOLVE_SECRET_TOOL_NAME,
      );
    const asked = new Set([...known.asked, ...added.map((row) => row.generation)]);
    this.#known.set(sessionId, { heard, asked });
    return asked;
  }

  /**
   * The events of each generation of a leg, up to when a later one began anew. One that went on from
   * the history of another covers the same events. One from before their start was kept has its time.
   */
  #generations(sessionId: string): (SecretStretch & { generation: number })[] {
    const starts = this.#database
      .query<{ generation: number; after: number; goesOn: number }, [string]>(`
        SELECT b.thread_generation AS generation, ${GOES_ON("b")} AS goesOn, COALESCE(b.context_start_sequence, (
          SELECT COALESCE(max(sequence), 0) FROM session_events
          WHERE session_id = b.voice_session_id AND created_at <= b.created_at
        )) AS after
        FROM operator_thread_bindings b WHERE b.voice_session_id = ? ORDER BY b.thread_generation
      `)
      .all(sessionId);
    return starts.map(({ generation, after }, index) => ({
      generation,
      after,
      through: starts.find((next, at) => at > index && !next.goesOn)?.after ?? Infinity,
    }));
  }
}
