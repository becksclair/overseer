import type { Database } from "bun:sqlite";
import { OP_RESOLVE_SECRET_TOOL_NAME } from "./onepassword-secrets.ts";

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
  /** Its last event. */
  last: number;
  withheld: number;
  /** The last event before the last Reset. */
  cleared: number;
};

type Known = { last: number; generation: number; sequence: number; asked: ReadonlySet<number> };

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

  /** A request is on record before any event could repeat its answer. */
  #asked({ sessionId, last }: StretchedLeg): ReadonlySet<number> {
    const known = this.#known.get(sessionId);
    if (known?.last === last) return known.asked;
    const { generation = 0, sequence = 0, asked = new Set<number>() } = known ?? {};
    const end = this.#database
      .query<{ generation: number; sequence: number }, [string]>(`
        SELECT thread_generation AS generation, sequence FROM brain_transcript_entries
        WHERE voice_session_id = ? ORDER BY thread_generation DESC, sequence DESC LIMIT 1
      `)
      .get(sessionId) ?? { generation, sequence };
    const added =
      end.generation === generation && end.sequence === sequence
        ? []
        : this.#database
            .query<{ generation: number }, [string, number, number, string, string, string]>(`
              SELECT DISTINCT e.thread_generation AS generation FROM brain_transcript_entries e
              WHERE e.voice_session_id = ? AND (e.thread_generation, e.sequence) > (?, ?)
                AND ${ASKS_FOR_SECRET("e", "?")}
            `)
            .all(
              sessionId,
              generation,
              sequence,
              OP_RESOLVE_SECRET_TOOL_NAME,
              OP_RESOLVE_SECRET_TOOL_NAME,
              OP_RESOLVE_SECRET_TOOL_NAME,
            );
    const all = new Set([...asked, ...added.map((row) => row.generation)]);
    this.#known.set(sessionId, { last, ...end, asked: all });
    return all;
  }

  /** The events of each generation of a leg. One from before their start was kept has its time. */
  #generations(sessionId: string): (SecretStretch & { generation: number })[] {
    const starts = this.#database
      .query<{ generation: number; after: number }, [string]>(`
        SELECT b.thread_generation AS generation, COALESCE(b.context_start_sequence, (
          SELECT COALESCE(max(sequence), 0) FROM session_events
          WHERE session_id = b.voice_session_id AND created_at <= b.created_at
        )) AS after
        FROM operator_thread_bindings b WHERE b.voice_session_id = ? ORDER BY b.thread_generation
      `)
      .all(sessionId);
    return starts.map(({ generation, after }, index) => ({
      generation,
      after,
      through: starts[index + 1]?.after ?? Infinity,
    }));
  }
}
