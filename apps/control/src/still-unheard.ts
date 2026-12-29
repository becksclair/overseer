import type { Database } from "bun:sqlite";
import { parseEventEnvelope, voiceTurnLeg, type EventEnvelope } from "@overseer/protocol";
import type { HeardState } from "@overseer/provider-openai";
import { readCleared } from "./call-limits.ts";
import { legsOfCall, type Unheard } from "./call-records.ts";
import { type Reply, wholeReply } from "./voice-note.ts";

type Row = { id: string; envelope_json: string; isLate: number };
/** Something that a call was given, and that the owner may not have heard. */
type Given = {
  kind: "answers" | "parts";
  /** What `Unheard` has it by. */
  id: string;
  event: EventEnvelope;
  /** How many turns were said on the call since. */
  turns: number;
  states: readonly HeardState[];
  /** No connection was up to give it to. The device showed it and gives it to her itself. */
  isLate: boolean;
};

/**
 * What a call was given before the daemon restarted and the owner may not have heard, oldest first.
 * The words come from the ledger, and what is known of each from `unheard`. A result of which
 * nothing is known belongs to it: the daemon stopped before it could say more. A late one belongs to
 * it once the device has taken it: until then it is given to the device again.
 */
export function stillUnheard(
  database: Database,
  { sessionId, callId }: { sessionId: string; callId: string },
  { answers, parts }: Unheard,
): Given[] {
  const legs = legsOfCall(database, sessionId, callId);
  const results = database
    .query<Row, [string, string]>(`
      SELECT d.delegation_id AS id, e.envelope_json, d.callback_state = 'eligible' AS isLate
      FROM delegations d
      JOIN session_events e ON e.session_id = d.session_id
        AND e.sequence = d.terminal_event_sequence
      WHERE d.session_id = ? AND (d.callback_state IN ('sending', 'sent', 'indeterminate')
          OR d.callback_state = 'eligible' AND EXISTS (
            SELECT 1 FROM late_outcome_candidates late
            JOIN client_deliveries taken ON taken.session_id = late.session_id
              AND taken.kind = 'late_outcome' AND taken.acknowledged_at IS NOT NULL
              AND taken.payload_json ->> '$.candidateId' = late.candidate_id
            WHERE late.session_id = d.session_id AND late.delegation_id = d.delegation_id))
        AND d.provider_session_id IN (SELECT value FROM json_each(?))
    `)
    .all(sessionId, JSON.stringify(legs));
  const replies = database
    .query<Row, [string, string]>(`
      SELECT e.event_id AS id, e.envelope_json, 0 AS isLate FROM session_events e
      WHERE e.session_id = ? AND e.event_id IN (SELECT value FROM json_each(?))
    `)
    .all(sessionId, JSON.stringify(Object.keys(parts)));

  const cleared = readCleared(database, sessionId, callId);
  const open = (kind: Given["kind"], rows: readonly Row[], known: Unheard["answers"]) =>
    rows.flatMap(({ id, envelope_json, isLate }): Given[] => {
      const states = known[id] ?? [];
      if (states.includes("settled")) return [];
      const event = parseEventEnvelope(JSON.parse(envelope_json));
      if (cleared.hides(event)) return [];
      return [{ kind, id, event, turns: 0, states, isLate: isLate === 1 }];
    });
  const given = [...open("answers", results, answers), ...open("parts", replies, parts)].toSorted(
    (a, b) => a.event.sequence - b.event.sequence,
  );
  if (!given.length) return [];

  const turns = database
    .query<{ sequence: number; event_id: string }, [string, number]>(`
      SELECT sequence, event_id FROM session_events
      WHERE session_id = ? AND sequence > ?
        AND event_type IN ('UserTurnFinal', 'AssistantTurnFinal')
    `)
    .all(sessionId, given[0]!.event.sequence)
    .filter(({ event_id }) => legs.includes(voiceTurnLeg(event_id) ?? ""));
  for (const one of given)
    one.turns = turns.filter(({ sequence }) => sequence > one.event.sequence).length;
  return given;
}

/** The parts of a task that its call was told while the rest still ran. */
export const partsTold = (
  database: Database,
  sessionId: string,
  taskId: string,
  { parts }: Unheard,
): { id: string; reply: Reply }[] =>
  database
    .query<{ id: string; reply: string }, [string, string, string]>(`
      SELECT event_id AS id, envelope_json -> '$.payload' AS reply FROM session_events
      WHERE session_id = ? AND event_id IN (SELECT value FROM json_each(?))
        AND envelope_json ->> '$.taskId' = ?
      ORDER BY sequence
    `)
    .all(sessionId, JSON.stringify(Object.keys(parts)), taskId)
    .map(({ id, reply }) => ({ id, reply: JSON.parse(reply) as Reply }));

const GAP = "\n\n";
/** `text` without each of `parts` once, where they stand in it as whole paragraphs. */
function without(text: string | undefined, parts: readonly (string | undefined)[]) {
  let rest = GAP + (text ?? "") + GAP;
  // A longer one first, because a short one may repeat a paragraph of it.
  for (const part of parts.toSorted((a, b) => (b?.length ?? 0) - (a?.length ?? 0))) {
    const at = part ? rest.indexOf(GAP + part + GAP) : -1;
    if (at >= 0) rest = rest.slice(0, at) + rest.slice(at + GAP.length + part!.length);
  }
  return rest.slice(GAP.length, -GAP.length);
}

/**
 * When the end of a task was written, as a call is told it that already has these parts of it. A
 * summary can hold several replies, and then the oldest of them counts.
 */
export function writtenAt(
  database: Database,
  { sessionId, taskId = "", sequence, createdAt, payload }: EventEnvelope,
  told: readonly { id: string }[],
): number {
  const { summary } = payload as { summary?: string };
  const oldest =
    summary &&
    database
      .query<{ id: string; text: string | null; at: string }, [string, string, number]>(`
        SELECT event_id AS id, envelope_json ->> '$.payload.text' AS text,
          envelope_json ->> '$.createdAt' AS at
        FROM session_events
        WHERE session_id = ? AND event_type = 'AssistantTurnFinal'
          AND json_extract(envelope_json, '$.taskId') = ? AND sequence < ?
        ORDER BY sequence
      `)
      .all(sessionId, taskId, sequence)
      .find(
        ({ id, text }) =>
          text &&
          `${GAP}${summary}${GAP}`.includes(GAP + text + GAP) &&
          !told.some((part) => part.id === id),
      );
  return Date.parse(oldest ? oldest.at : createdAt);
}

/** The end of a task as a call is told it that already has these parts of it. */
export function withoutParts(
  event: EventEnvelope,
  parts: readonly { reply: Reply }[],
): EventEnvelope {
  if (!parts.length || !("forVoice" in event.payload || "summary" in event.payload)) return event;
  const { summary, forVoice, ...payload } = event.payload as {
    summary?: string;
    forVoice?: string;
  };
  const rest = without(
    summary,
    parts.map(({ reply }) => reply.text),
  );
  const note = without(
    forVoice,
    parts.map(({ reply }) => reply.forVoice),
  );
  return {
    ...event,
    payload: { ...payload, ...(rest && { summary: rest }), ...(note && { forVoice: note }) },
  } as EventEnvelope;
}

/** What work without a result had said by its end and no call was given, whatever became of the call. */
export const repliesNotGiven = (
  database: Database,
  { sessionId, taskId = "", sequence }: EventEnvelope,
): string[] =>
  database
    .query<{ reply: string }, [string, string, number]>(`
      SELECT e.envelope_json -> '$.payload' AS reply FROM session_events e
      WHERE e.session_id = ?1 AND e.event_type = 'AssistantTurnFinal'
        AND e.envelope_json ->> '$.taskId' = ?2
        AND e.sequence BETWEEN (
          SELECT max(sequence) FROM session_events WHERE session_id = ?1
            AND event_type = 'TaskAccepted' AND envelope_json ->> '$.taskId' = ?2 AND sequence < ?3
        ) AND ?3
        AND e.event_id NOT IN (
          SELECT key FROM call_records, json_each(given) WHERE voice_session_id = ?1
        )
      ORDER BY e.sequence
    `)
    .all(sessionId, taskId, sequence)
    .flatMap(({ reply }) => {
      const { text, forVoice } = JSON.parse(reply) as Reply;
      return text ? [wholeReply(text, forVoice)] : [];
    });
