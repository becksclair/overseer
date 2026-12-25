/**
 * What an operator leaves for the voice alone, such as to answer from a calendar that only the call
 * holds. It is part of its reply, inside a tag that the daemon names, and no part of what the owner
 * reads. The operator decides what goes there; this only takes it out again.
 */

/** Made anew by each daemon, so that no file or message can hold the tag beforehand. */
export const VOICE_NOTE_TAG = `for-voice-${crypto.randomUUID().slice(0, 8)}`;
/**
 * A note and the line breaks before it. Any daemon's tag counts, because a run can outlive the one
 * that told it the tag.
 */
const NOTE = /(\n*)<(for-voice-[0-9a-f]{8})>([\s\S]*?)<\/\2>/g;

/**
 * Nothing but the notes changes, so that replies split one by one still add up to the result split
 * whole. The chat knows a result it has already shown by exactly that.
 */
export function splitVoiceNote(reply: string): { text: string; forVoice?: string } {
  const notes = Array.from(reply.matchAll(NOTE), (match) => match[3]!.trim()).filter(Boolean);
  if (!notes.length) return { text: reply };
  const rest = reply.replace(NOTE, "").replace(/^\n+/, "");
  return { text: rest.trim() ? rest : "", forVoice: notes.join("\n\n") };
}

/** The reply as words, for whoever reads all of it. */
export const withoutVoiceTags = (reply: string) => reply.replace(NOTE, "$1$3");

/** A recorded reply as the operator wrote it. */
export const withVoiceNote = (text: string, forVoice?: string) =>
  forVoice ? `${text}\n\n<${VOICE_NOTE_TAG}>${forVoice}</${VOICE_NOTE_TAG}>`.trimStart() : text;
