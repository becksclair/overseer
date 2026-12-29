import { personaLanguage } from "@overseer/personas";
import type { VoiceLocale } from "@overseer/protocol";
import type { Ledger } from "./ledger.ts";

/** The language of a session's cards. One without a persona has them in English. */
export function cardLanguage(ledger: Ledger, sessionId: string): VoiceLocale {
  try {
    return personaLanguage(ledger.personaSnapshot(sessionId));
  } catch {
    return "en";
  }
}
