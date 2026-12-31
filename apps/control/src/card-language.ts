import { personaLanguage } from "@overseer/personas";
import type { VoiceLocale } from "@overseer/protocol";
import type { Ledger } from "./ledger.ts";
import { newestOwnerSession } from "./owner-sessions.ts";

/** What a prompt calls a language of the owner. */
export const LANGUAGE_NAMES: Record<VoiceLocale, string> = {
  en: "English",
  "es-ES": "Spanish",
  "it-IT": "Italian",
};

/**
 * Tells her what she speaks with the owner. A turn that nobody wrote to begins with the work alone,
 * and that can be full of another language.
 */
export const spokenWithOwner = (locale: VoiceLocale): string =>
  `You speak ${LANGUAGE_NAMES[locale]} with the owner in this conversation, whatever language the work was done in.`;

/** The chat that asked for the call on this phone session, or the session itself if it is none. */
export const chatAskedFrom = ({ phoneErrands }: Ledger, sessionId: string): string =>
  phoneErrands.findByActivePhoneSessionId(sessionId)?.originatingSessionId ?? sessionId;

/**
 * The chat where the owner reads what belongs to this session, whoever or whatever wrote it. A chat
 * has its own. Nobody reads on a phone line, so a call that is placed for the owner has the chat that
 * asked for it. All else, also from a chat that was deleted, goes to the one they used last.
 */
function ownerChat(ledger: Ledger, sessionId?: string): string | undefined {
  const { conversation, database } = ledger;
  const isChat = (id?: string) =>
    id !== undefined && (!conversation.id || conversation.isWithheld(id) !== undefined);
  if (isChat(sessionId)) return sessionId;
  const asked = sessionId && chatAskedFrom(ledger, sessionId);
  return asked && isChat(asked) ? asked : newestOwnerSession(database);
}

const chatPersona = (ledger: Ledger, sessionId?: string) => {
  const chat = ownerChat(ledger, sessionId);
  return chat ? ledger.personaSnapshot(chat) : ledger.defaultPersona();
};

/** Who writes to the owner in the chat where they read what belongs to this session. */
export function ownerPersona(ledger: Ledger, sessionId?: string) {
  try {
    return chatPersona(ledger, sessionId);
  } catch {
    // A conversation can predate persona snapshots.
    return ledger.defaultPersona();
  }
}

/**
 * The language in which the owner reads what belongs to this session: that of the persona of its
 * chat, or before the first chat, of the voice that they chose for new ones. What they have to know
 * reaches them in English if none can be told.
 */
export function cardLanguage(ledger: Ledger, sessionId?: string): VoiceLocale {
  try {
    return personaLanguage(chatPersona(ledger, sessionId));
  } catch {
    return "en";
  }
}

/** The same for a message that goes elsewhere once its chat has left memory, as those of goals do. */
export const ownerLanguage = (ledger: Ledger, sessionId?: string): VoiceLocale =>
  cardLanguage(
    ledger,
    sessionId && ledger.conversation.isWithheld(sessionId) === false ? sessionId : undefined,
  );
