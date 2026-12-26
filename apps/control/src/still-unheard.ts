import type { Database } from "bun:sqlite";
import { parseEventEnvelope, voiceTurnLeg, type EventEnvelope } from "@overseer/protocol";
import type { HeardState } from "@overseer/provider-openai";
import { readCleared } from "./call-limits.ts";
import { legsOfCall, type Unheard } from "./call-records.ts";
import type { Reply } from "./voice-note.ts";

type Row = { id: string; envelope_json: string; instruction: string | null };
/** Something that a call was given, and that the owner may not have heard. */
type Given = {
  kind: "answers" | "parts";
  /** What `Unheard` has it by. */
  id: string;
  event: EventEnvelope;
  request: string | undefined;
  /** How many turns were said on the call since. */
  turns: number;
  states: readonly HeardState[];
};

const DISPATCH = `
  LEFT JOIN task_dispatches dispatch ON dispatch.session_id = e.session_id
    AND dispatch.command_id = e.command_id
`;

/**
 * What a call was given before the daemon restarted and the owner may not have heard, oldest first.
 * The words come from the ledger, and what is known of each from `unheard`. A result of which
 * nothing is known belongs to it: the daemon stopped before it could say more.
 */
export function stillUnheard(
  database: Database,
  { sessionId, callId }: { sessionId: string; callId: string },
  { answers, parts }: Unheard,
): Given[] {
  const legs = legsOfCall(database, sessionId, callId);
  const results = database
    .query<Row, [string, string]>(`
      SELECT d.delegation_id AS id, e.envelope_json, dispatch.instruction
      FROM delegations d
      JOIN session_events e ON e.session_id = d.session_id
        AND e.sequence = d.terminal_event_sequence
      ${DISPATCH}
      WHERE d.session_id = ? AND d.callback_state IN ('sending', 'sent', 'indeterminate')
        AND d.provider_session_id IN (SELECT value FROM json_each(?))
    `)
    .all(sessionId, JSON.stringify(legs));
  const replies = database
    .query<Row, [string, string]>(`
      SELECT e.event_id AS id, e.envelope_json, dispatch.instruction
      FROM session_events e ${DISPATCH}
      WHERE e.session_id = ? AND e.event_id IN (SELECT value FROM json_each(?))
    `)
    .all(sessionId, JSON.stringify(Object.keys(parts)));

  const cleared = readCleared(database, sessionId, callId);
  const open = (kind: Given["kind"], rows: readonly Row[], known: Unheard["answers"]) =>
    rows.flatMap(({ id, envelope_json, instruction }): Given[] => {
      const states = known[id] ?? [];
      if (states.includes("settled")) return [];
      const event = parseEventEnvelope(JSON.parse(envelope_json));
      if (cleared.hides(event)) return [];
      return [{ kind, id, event, request: instruction ?? undefined, turns: 0, states }];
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
