import type { Database } from "bun:sqlite";
import { sourcesBesideLookups } from "@overseer/brain-operator";
import { areNamed, type Sources } from "@overseer/protocol";
import { saidInChat } from "./brain-transcript-store.ts";
import { resumeCapture } from "./hindsight-receipts.ts";
import { OP_RESOLVE_SECRET_TOOL_NAME } from "./looked-up-passwords.ts";
import { generationsSinceReset } from "./operator-lanes.ts";
import {
  brainMessageSource,
  hasSourceLabels,
  ownSources,
  replaceSources,
} from "./source-labels.ts";

type Row = { generation: number; sequence: number; kind: string; payload: string };

/** In the record of a Brain thread, also where only the names of its tools are left. */
const ASKED = `"name":"${OP_RESOLVE_SECRET_TOOL_NAME}"`;

/**
 * Brings back what earlier versions kept out after a password lookup, since the last Reset: answers
 * are told again and turns that memory passed over are saved. An answer stays hidden if the records
 * of its thread do not show that the lookup was the only reason. Belongs in a transaction.
 */
export function resumeAfterLookup(database: Database, sessionId: string): void {
  const { from } = generationsSinceReset(database, sessionId, Number.MAX_SAFE_INTEGER);
  const at = database
    .query<{ at: string | null }, [string, number, string]>(`
      SELECT min(committed_at) AS at FROM brain_transcript_entries
      WHERE voice_session_id = ? AND thread_generation >= ? AND instr(payload, ?) > 0
    `)
    .get(sessionId, from, ASKED)?.at;
  if (!at) return;
  showAnswers(database, sessionId, from);
  resumeCapture(database, sessionId, { from, at });
}

function showAnswers(database: Database, sessionId: string, from: number): void {
  if (!hasSourceLabels(database)) return;
  const rows = database
    .query<Row, [string, number]>(`
      SELECT thread_generation AS generation, sequence, kind, payload FROM brain_transcript_entries
      WHERE voice_session_id = ? AND thread_generation >= ? ORDER BY thread_generation, sequence
    `)
    .all(sessionId, from);
  /** What the last answer to each request drew on, which is all that came before it too. */
  const byTask = new Map<string, Sources>();
  for (const generation of new Set(rows.map((row) => row.generation))) {
    const thread = rows.filter((row) => row.generation === generation);
    if (!thread.some(({ payload }) => payload.includes(ASKED))) continue;
    for (const { sequence, text, promptId, sources } of hiddenAnswers(thread)) {
      for (const taskId of tasksOf(database, sessionId, promptId)) byTask.set(taskId, sources);
      if (!areNamed(sources)) continue;
      // Memory had no text of it.
      database
        .query(`
          UPDATE brain_transcript_entries SET capture_role = 'assistant', capture_text = ?
          WHERE voice_session_id = ? AND thread_generation = ? AND sequence = ?
        `)
        .run(saidInChat(text, sessionId), sessionId, generation, sequence);
      replaceSources(database, sessionId, brainMessageSource(generation, sequence), sources);
    }
  }
  for (const [taskId, sources] of byTask)
    if (areNamed(sources) && ownSources(database, sessionId, taskId) === "kept-out")
      replaceSources(database, sessionId, taskId, sources);
}

/** The answers of a thread that were kept out, by their message, with what they drew on. */
function hiddenAnswers(thread: readonly Row[]) {
  try {
    const drawnOn = sourcesBesideLookups(thread);
    let message = 0;
    return thread.flatMap(({ kind, sequence, payload }) => {
      if (kind === "message") message = sequence;
      const event = kind === "event" && JSON.parse(payload).event;
      if (event?.kind !== "assistant-text" || event.sources !== "kept-out") return [];
      const { text, lastPromptId } = event as { text: string; lastPromptId?: string };
      return { sequence: message, text, promptId: lastPromptId, sources: drawnOn(message) };
    });
  } catch {
    // A thread that cannot be read does not show why anything was hidden.
    return [];
  }
}

/** The task that a prompt began or added to. */
const tasksOf = (database: Database, sessionId: string, promptId = ""): string[] =>
  database
    .query<{ taskId: string }, [string, string]>(`
      SELECT task_id AS taskId FROM task_dispatches WHERE session_id = ?1 AND command_id = ?2
      UNION SELECT task_id FROM delegation_steers WHERE session_id = ?1 AND steer_id = ?2
    `)
    .all(sessionId, promptId)
    .map(({ taskId }) => taskId);
