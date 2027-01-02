import type { Database } from "bun:sqlite";
import { isPrivatePersona } from "@overseer/personas";
import { areNamed, type SourceLabel, type Sources } from "@overseer/protocol";
import { isEligibleEpisodeText } from "./call-episodes.ts";
import { isPhoneLineSession } from "./conversation-move.ts";
import { EVENT_TASK, KEEPS_TASK_OUT } from "./main-conversation.ts";
import type { Ledger } from "./ledger.ts";

export type Turn = { role: "user" | "assistant"; text: string; sources: Sources };
export type MemorableTurn = Turn & { sources: readonly SourceLabel[] };

/**
 * Whether memory may keep a turn of a conversation that it may keep. Both capture paths ask this
 * right before they save one. Its sources have to be named, and its text fit for a recap.
 */
export const isMemorable = (turn: Turn): turn is MemorableTurn =>
  areNamed(turn.sources) && isEligibleEpisodeText(turn.text);

/**
 * Whether a session may read private memory and add to it. Every reader and both capture paths ask
 * this. Only the owner's own personas may: a public one is written for others. The phone line speaks
 * with a public persona, but has its own fence, which decides for each call.
 */
export function mayUsePrivateMemory(
  { database }: Ledger,
  sessionId: string,
  onPhoneLine = isPhoneLineSession(database, sessionId),
): boolean {
  if (onPhoneLine) return true;
  const persona = database
    .query<{ persona_id: string }, [string]>(
      "SELECT persona_id FROM session_persona_snapshots WHERE session_id = ?",
    )
    .get(sessionId);
  return isPrivatePersona(persona?.persona_id);
}

/**
 * Whether nothing of a conversation may be kept: it is being deleted, or its events cannot be read.
 * A looked-up password does not end its memory. Only the value is left out, by `withoutPasswordsAndKeys`.
 */
export const isWithheldFromMemory = ({ conversation }: Ledger, sessionId: string): boolean =>
  conversation.isWithheld(sessionId) === true;

/** Whether the owner has kept this one request out of memory, or anything of it. */
export const isTaskKeptOut = (database: Database, sessionId: string, taskId: string): boolean =>
  database
    .query(`
      SELECT 1 FROM session_events hidden INDEXED BY session_events_kept_out
      WHERE hidden.session_id = ? AND ${KEEPS_TASK_OUT("hidden")} AND ${EVENT_TASK("hidden")} = ?
      LIMIT 1
    `)
    .get(sessionId, taskId) !== null;
