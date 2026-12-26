import { isPrivatePersona } from "@overseer/personas";
import { areNamed, type SourceLabel, type Sources } from "@overseer/protocol";
import { isEligibleEpisodeText } from "./call-episodes.ts";
import { isPhoneLineSession } from "./conversation-move.ts";
import { generationsSinceReset, goesOnStill } from "./operator-lanes.ts";
import { hasSecretRequest } from "./secret-stretches.ts";
import type { HindsightScope } from "./hindsight-receipts.ts";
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
 * Whether a conversation left memory. Only Reset ends that, for all threads that began since the one
 * before. A leg of the main conversation has it on record. The transcript answers for any other session, and for a generation
 * that a Reset has ended: a request for a secret is in it before the secret is read.
 */
export function isWithheldFromMemory(
  ledger: Ledger,
  { sessionId, threadGeneration }: HindsightScope,
): boolean {
  const goesOn = goesOnStill(ledger.database, sessionId, threadGeneration);
  const { from, through } = generationsSinceReset(ledger.database, sessionId, threadGeneration);
  return (
    (goesOn ? ledger.conversation.isWithheld(sessionId) : undefined) ??
    hasSecretRequest(ledger.database, sessionId, from, through)
  );
}
