import { personaLanguage } from "@overseer/personas";
import type { VoiceLocale } from "@overseer/protocol";
import type { Ledger } from "./ledger.ts";

/** What a prompt calls a language of the owner. */
export const LANGUAGE_NAMES: Record<VoiceLocale, string> = { en: "English", "es-ES": "Spanish" };

/**
 * Tells her what she speaks with the owner. A turn that nobody wrote to begins with the work alone,
 * and that can be full of another language.
 */
export const spokenWithOwner = (locale: VoiceLocale): string =>
  `You speak ${LANGUAGE_NAMES[locale]} with the owner in this conversation, whatever language the work was done in.`;

/** The language of a session's cards. One without a persona has them in English. */
export function cardLanguage(ledger: Ledger, sessionId: string): VoiceLocale {
  try {
    return personaLanguage(ledger.personaSnapshot(sessionId));
  } catch {
    return "en";
  }
}
