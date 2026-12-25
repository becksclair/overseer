import { isPrivatePersona } from "@overseer/personas";
import { hasSecretRequest, isPhoneLineSession } from "./conversation-move.ts";
import type { HindsightScope } from "./hindsight-receipts.ts";
import type { Ledger } from "./ledger.ts";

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
 * Whether a conversation left memory. Only Reset ends that, with a new generation. A leg of the main
 * conversation has it on record. The transcript answers for any other session, and for a generation
 * that a Reset has ended: a request for a secret is in it before the secret is read.
 */
export function isWithheldFromMemory(
  ledger: Ledger,
  { sessionId, threadGeneration }: HindsightScope,
): boolean {
  const isCurrent = ledger.operatorGeneration(sessionId)?.threadGeneration === threadGeneration;
  return (
    (isCurrent ? ledger.conversation.isWithheld(sessionId) : undefined) ??
    hasSecretRequest(ledger.database, sessionId, threadGeneration, threadGeneration)
  );
}
