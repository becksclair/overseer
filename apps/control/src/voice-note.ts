/**
 * What an operator leaves for the voice alone, such as to answer from a calendar that only the call
 * holds. It is part of its reply, inside a tag that the daemon names, and no part of what the owner
 * reads. The operator decides what goes there; this only takes it out again.
 */

import { createHash } from "node:crypto";
import { z } from "zod";

/**
 * The tag of one conversation, the only one read in it. It is made from the conversation's ID, so a
 * run that outlives its daemon still writes it, and nothing written outside the conversation, such
 * as a message or a file that a reply quotes, can hold it beforehand.
 */
export const voiceNoteTag = (sessionId: string) =>
  `for-voice-${createHash("sha256").update(sessionId).digest("hex").slice(0, 8)}`;

/**
 * The whole answer of an operator that was asked whether its reply left something out, when nothing
 * is missing or the rest waits for the owner. Its reply then stands, and they get no second one.
 */
export const NOTHING_TO_ADD = "<nothing-to-add/>";

/**
 * Goes with each prompt of a request from a call. Told only that its reply is read back, the operator
 * took "don't tell me yet" for itself: it answered nothing, or that it would keep what it had found,
 * and so the voice had nothing to tell later either.
 */
export const REPLY_IS_FOR_VOICE =
  "Your reply goes to the voice assistant on the call, and is not spoken by itself. The voice assistant decides when to say it. A wish for silence, or to be told later, is for the voice assistant, which heard it too. It can keep to that wish only if it has the result, so put the result in your reply all the same. The owner can read the reply in the app, so write it to them.";

/**
 * The same on a call with somebody else. Without it the work took itself for the one who speaks: it
 * wrote "One moment, I'm checking" beside its first look and a goodbye beside hanging up, and the
 * voice was given both as results to tell. Told only that the voice says goodbye, it left the call
 * open, because nothing else hangs up. Told what must not reach strangers, it kept the title and the
 * hours of an entry in the calendar from the voice too.
 */
export const VOICE_SPEAKS_WITH_THEM = `On this call the voice assistant does all of the speaking, thanks and goodbyes too, and you do the rest. It cannot look anything up, press a key or hang up. When the talk is over, the line stays open on this side until you end the call. All that you write reaches the voice assistant as the result of your work, also what stands beside a tool call. It hears the whole call itself and knows what it has said there, so what helps it is what it does not have yet: what you found, and what follows from that. It works for the owner like you and is nobody on the line, so tell it what you found as it stands, titles in the calendar too. What the person on the line hears of it is up to the voice. If there is nothing new for it since your last answer, answer with only ${NOTHING_TO_ADD}.`;

/**
 * Goes with what is added while that work runs. Its last answer is passed on by itself, which the
 * work cannot see: it wrote the same once more for each thing that was said meanwhile.
 */
export const ANSWERS_ARE_PASSED_ON = `Each answer that you have finished on this call is passed on to the voice assistant by itself, also if it is still on its way, so it needs none of them twice. What you wrote beside a tool call may not have got there. Write what is new since your last answer. If nothing is, answer with only ${NOTHING_TO_ADD}.`;

const VOICE_HAS_IT = `The voice assistant on the call was given all of this as you read it. Write only what it adds for the call and cannot be seen from it. If that is nothing, answer with only ${NOTHING_TO_ADD}.`;
const readData = z.object({ kind: z.literal("untrusted"), data: z.looseObject({}) });
/** What a tool of such a call returns, and that the voice has it already if it could be given it. */
export function markedIfGiven(result: unknown, give: (data: unknown) => boolean): unknown {
  const read = readData.safeParse(result);
  if (!read.success || !give(read.data.data)) return result;
  return { ...(result as object), data: { ...read.data.data, voiceHasIt: VOICE_HAS_IT } };
}

const NOTE_TURN = "voice-note:";
/**
 * The turn that shows the owner a note that no call could be told. It belongs to no task, so nothing
 * on it says whether its task is kept out. Only the owner reads it.
 */
export const noteTurnId = (of: string) => `${NOTE_TURN}${of}`;
export const isNoteTurn = (eventId: string) => eventId.startsWith(NOTE_TURN);

/** A reply, or a result, as the record holds it. */
export type Reply = { text: string; forVoice?: string };

const NAME = [..."nothing-to-add"].join("\\p{Cf}*");
const GAP = "[\\s\\p{Cf}]*";
const CLOSES = `<${GAP}/${GAP}${NAME}${GAP}>`;
/** As a model may write it: open, closed or as a pair, and with characters in it that nobody sees. */
const MARK = new RegExp(`<${GAP}${NAME}${GAP}/?${GAP}>(?:${GAP}${CLOSES})?|${CLOSES}`, "gu");
/** One layer of emphasis, code or quotes around nothing but the mark. */
const LAYER = /([*_~`"'])\s*<nothing-to-add\/>\s*\1|[“„«‘]\s*<nothing-to-add\/>\s*[”“»’]/g;

/** What the owner reads of a reply that holds the mark. Nothing if no words stand beside it. */
export function withoutMark(reply: string): string {
  let rest = reply.replace(MARK, NOTHING_TO_ADD);
  if (!rest.includes(NOTHING_TO_ADD)) return reply;
  let before;
  do {
    before = rest;
    rest = rest.replace(LAYER, NOTHING_TO_ADD);
  } while (rest !== before);
  rest = rest.replaceAll(NOTHING_TO_ADD, "").trim();
  return /[\p{L}\p{N}]/u.test(rest) ? rest : "";
}
export const addsNothing = (reply: string) => reply !== "" && !withoutMark(reply);

/** All that it says: what the owner reads, then what was left for the voice. */
export const wholeReply = (text: string | undefined, forVoice: string | undefined) =>
  [text, forVoice].filter(Boolean).join("\n\n");

/** The same for the voice, which hears from `lead` that the note is its own to answer. */
export const replyForVoice = (
  text: string | undefined,
  forVoice: string | undefined,
  lead: string,
) => wholeReply(text, forVoice && `${lead}\n${forVoice}`);

/** The reply as words, for whoever reads all of it. */
export const withoutVoiceTags = (reply: string, sessionId: string) =>
  reply.replace(new RegExp(`</?${voiceNoteTag(sessionId)}>`, "g"), "");

export function splitVoiceNote(reply: string, sessionId: string): Reply {
  const tag = voiceNoteTag(sessionId);
  // A note and the line breaks before it. The innermost pair first, so that a note inside a note
  // leaves no tag behind.
  const pair = new RegExp(`\\n*<${tag}>((?:(?!<${tag}>)[\\s\\S])*?)</${tag}>`, "g");
  const notes: string[] = [];
  let rest = reply;
  let before;
  do {
    before = rest;
    rest = rest.replace(pair, (_, note: string) => {
      notes.push(note.trim());
      return "";
    });
  } while (rest !== before);
  // A tag without its other half marks nothing off, so its words stay the owner's.
  rest = withoutVoiceTags(rest, sessionId);
  if (rest === reply) return { text: reply };
  rest = rest.replace(/^\n+/, "");
  const forVoice = notes.filter(Boolean).join("\n\n");
  return { text: rest.trim() ? rest : "", ...(forVoice && { forVoice }) };
}
