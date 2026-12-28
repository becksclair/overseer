import type { Database } from "bun:sqlite";
import { voiceTurnLeg } from "@overseer/protocol";
import { hasImports } from "./hindsight-imports.ts";
import { type HindsightSpeech, speechId } from "./hindsight-live.ts";
import { hindsightRequestId, type HindsightScope } from "./hindsight-receipts.ts";
import { EVENT_TASK, KEEPS_TASK_OUT, tableExists } from "./main-conversation.ts";
import { savesOutdated, type SaveOutdated } from "./standing-instructions.ts";

/** Which rules were saved from the exchange that a memory is of, and no longer are as they were. */
export type OutdatedRules = Record<SaveOutdated["became"], ReadonlySet<string>>;
/** A memory that this daemon saved: the ID of its request, and when it was said. */
type Saved = { id: string; at: string };
type SavedIn = Saved & { scope: HindsightScope };
/** Whether a memory is of the exchange that an event of its session belongs to. */
type Holds = (sequence: number) => boolean;

/**
 * An order that a rule was made from reads in memory as if the rule still held. Each such memory is
 * found by the record of what it was saved from, and never by what it says.
 */
export function outdatedRules(
  speech: HindsightSpeech,
  memories: readonly Saved[],
): ReadonlyMap<string, OutdatedRules> {
  const { database } = speech;
  const found = new Map<string, OutdatedRules>();
  if (!memories.length || !tableExists(database, "standing_instruction_words")) return found;
  const saves = savesOutdated(database, ({ sessionId, sequence }) =>
    mayMemoryKeep(database, sessionId, sequence),
  );
  if (!saves.length) return found;

  for (const memory of savedIn(database, memories)) {
    const { sessionId } = memory.scope;
    const words = (save: SaveOutdated) =>
      save.words.flatMap((word) => (word.sessionId === sessionId ? word.sequence : []));
    const near = saves.filter((save) => words(save).length > 0);
    const holds = near.length > 0 && (requestOf(database, memory) ?? stretchOf(speech, memory));
    if (!holds) continue;
    const those = near.filter((save) => words(save).some(holds));
    const rules = (became: SaveOutdated["became"]) =>
      new Set(those.flatMap((save) => (save.became === became ? save.ruleId : [])));
    if (those.length)
      found.set(memory.id, { removed: rules("removed"), changed: rules("changed") });
  }
  return found;
}

/** With a part of the words kept out of memory, a mark on the rest could tell of them. */
const mayMemoryKeep = (database: Database, sessionId: string, sequence: number) =>
  database
    .query(`
      SELECT 1 FROM session_events e
      WHERE e.session_id = ?1 AND e.sequence = ?2
        AND e.envelope_json ->> '$.ingestionPolicy' IS NOT 'exclude'
        AND NOT EXISTS (SELECT 1 FROM conversation_legs leg
          WHERE leg.session_id = e.session_id AND leg.withheld = 1)
        AND NOT EXISTS (SELECT 1 FROM session_events hidden INDEXED BY session_events_kept_out
          WHERE hidden.session_id = e.session_id AND ${KEEPS_TASK_OUT("hidden")}
            AND ${EVENT_TASK("hidden")} = ${EVENT_TASK("e")})
    `)
    .get(sessionId, sequence) !== null;

/** Those that were saved from a conversation, with which one. */
function savedIn(database: Database, memories: readonly Saved[]): SavedIn[] {
  const saidAt = new Map(memories.map(({ id, at }) => [id, new Date(at)]));
  return database
    .query<HindsightScope & { id: string }, [string]>(`
      SELECT request_id AS id, session_id AS sessionId, thread_generation AS threadGeneration
      FROM hindsight_retain_receipts
      WHERE origin = 'capture' AND request_id IN (SELECT value FROM json_each(?))
    `)
    .all(JSON.stringify([...saidAt.keys()]))
    .flatMap(({ id, ...scope }) => {
      const at = saidAt.get(id)!;
      return Number.isNaN(at.getTime()) ? [] : [{ id, scope, at: at.toISOString() }];
    });
}

/** For words of a request to the Brain, or of its answer: everything that the request began with. */
function requestOf(database: Database, { id, scope, at }: SavedIn): Holds | undefined {
  const { sessionId, threadGeneration } = scope;
  const entry = database
    .query<{ sequence: number; requests: string | null }, [string, number, string]>(`
      SELECT sequence, payload -> '$.requests' AS requests FROM brain_transcript_entries
      WHERE voice_session_id = ? AND thread_generation = ? AND committed_at = ?
        AND capture_role IS NOT NULL
    `)
    .all(sessionId, threadGeneration, at)
    .find(({ sequence }) => hindsightRequestId(scope, "capture", String(sequence)) === id);
  if (!entry) return;
  const began = database
    .query<{ sequence: number }, [string]>(`
      WITH accepted AS (
        SELECT sequence, envelope_json FROM json_each(?) request
        JOIN session_events ON event_id = 'accepted:' || request.value)
      SELECT sequence FROM accepted
      UNION SELECT turn.sequence
      FROM accepted, json_each(accepted.envelope_json, '$.payload.heard.turns') heard
      JOIN session_events turn ON turn.event_id = heard.value
    `)
    .all(entry.requests ?? "[]");
  const sequences = new Set(began.map(({ sequence }) => sequence));
  return (sequence) => sequences.has(sequence);
}

/** Where the threads of a session begin. */
const resets = (database: Database, sessionId: string) =>
  database
    .query<{ start: number }, [string]>(`
      SELECT DISTINCT context_start_sequence AS start FROM operator_thread_bindings
      WHERE voice_session_id = ? AND context_start_sequence IS NOT NULL
    `)
    .all(sessionId)
    .map(({ start }) => start);

/** The threads that anything of a session was saved from. */
const savedFrom = (database: Database, sessionId: string) =>
  database
    .query<HindsightScope, [string]>(`
      SELECT DISTINCT session_id AS sessionId, thread_generation AS threadGeneration
      FROM hindsight_retain_receipts WHERE session_id = ?
    `)
    .all(sessionId);

/** The records of the stretch that begins after an event, if it was saved from this thread. */
const recordsOf = (thread: HindsightScope, from: number) =>
  (["user", "assistant"] as const).map((role) =>
    hindsightRequestId(thread, "capture", speechId(role, from)),
  );

/** For a stretch of a call: all that it surely had. A record has the time of its first turn. */
function stretchOf(speech: HindsightSpeech, { id, scope, at }: SavedIn): Holds | undefined {
  const { sessionId } = scope;
  if (hasImports(speech.database)) {
    const turns = speech.database
      .query<{ sequence: number }, [string]>(`
      SELECT sequence FROM hindsight_import_turns JOIN session_events USING(event_id)
      WHERE request_id = ?
    `)
      .all(id);
    if (turns.length) return (sequence) => turns.some((turn) => turn.sequence === sequence);
  }
  type Turn = { sequence: number; eventId: string };
  const TURNS = `
    SELECT sequence, event_id AS eventId FROM session_events
    WHERE session_id = ?1 AND event_type IN ('UserTurnFinal', 'AssistantTurnFinal')
      AND event_id >= 'voice:' AND event_id < 'voice;'`;
  const begun = speech.database
    .query<Turn, [string, string]>(`${TURNS} AND created_at = ?2 ORDER BY sequence`)
    .all(sessionId, at);
  const before = speech.database.query<Turn, [string, number]>(
    `${TURNS} AND sequence < ?2 ORDER BY sequence DESC`,
  );
  for (const first of begun) {
    // Only its ID tells after which event it began. Mostly that is a turn on this call, the last one
    // of the call before or a Reset. If capture was switched on in between, it can be any event.
    const leg = voiceTurnLeg(first.eventId);
    const near: number[] = [];
    let start = 0;
    for (const { sequence, eventId } of before.iterate(sessionId, first.sequence)) {
      near.push(sequence);
      if (voiceTurnLeg(eventId) === leg) continue;
      start = sequence;
      break;
    }
    const isStart = (from: number) => recordsOf(scope, from).includes(id);
    let from = [...near, ...resets(speech.database, sessionId), 0].find(isStart);
    for (let event = first.sequence - 1; from === undefined && event >= start; event--)
      if (isStart(event)) from = event;
    if (from === undefined) continue;

    // The next one begins where it ended, or nothing more is saved yet. With a change of model in
    // between, it was saved from another thread.
    const { receipts } = speech;
    const threads = savedFrom(speech.database, sessionId);
    const saved = speech.position(sessionId);
    const turns = [...speech.savedStretch(sessionId, from)];
    const end =
      turns.find(
        ({ sequence }) =>
          sequence === saved?.user ||
          sequence === saved?.assistant ||
          threads.some((thread) =>
            recordsOf(thread, sequence).some((record) => receipts.find(record)),
          ),
      ) ?? turns.findLast(({ isSure }) => isSure);
    const [after, through] = [from, end?.sequence ?? first.sequence];
    return (sequence) => sequence > after && sequence <= through;
  }
}
