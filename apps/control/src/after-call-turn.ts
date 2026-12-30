import type { VoiceLocale } from "@overseer/protocol";
import type { BookingCall } from "./booking-reader.ts";

const LANGUAGES: Record<VoiceLocale, string> = { en: "English", "es-ES": "Spanish" };

export type AfterCallTurn = Readonly<{
  /** What was said on the call and is known of it, which holds the words of others. */
  instruction: string;
  /** What this turn is for, in the daemon's own words. */
  note: string;
}>;

/**
 * Gives the work of one finished call one more turn, in the thread it had and with the same rights.
 * It waits this long until nothing else of the call can still write, and never runs once another
 * call has the session. `stands` is asked before it begins and before each thing it does. Undefined
 * if no app is connected that it could use, and false if it could not begin, also because nobody
 * knows what is connected.
 */
export type AskAfterCall = (
  turn: AfterCallTurn,
  stands: () => boolean,
  waitMs: number,
) => Promise<boolean | undefined>;

/** What was said, line by line. */
export const dialogueOf = (turns: BookingCall["turns"]): string =>
  turns
    .map(({ speaker, text }) => `${speaker === "assistant" ? "Assistant" : "Venue"}: ${text}`)
    .join("\n");

/** What the work of a call is asked once that is over: how the owner's calendar stands. */
export const calendarTurn = ({
  turns,
  leftOpen,
  locale,
}: {
  turns: BookingCall["turns"];
  /** What the report leaves for the owner to check or decide. */
  leftOpen?: string | undefined;
  locale: VoiceLocale;
}): AfterCallTurn => ({
  instruction: [
    "The call is over. All that was said on it:",
    dialogueOf(turns),
    leftOpen && `Left open in the report: ${leftOpen}`,
  ]
    .filter(Boolean)
    .join("\n\n"),
  note: [
    "The call is over and nobody is on the line any more. This last turn is for the owner's calendar. Look at the day in their connected calendar app. An appointment from this call that is missing there gets saved, and an entry that the call moved or cancelled is brought up to date, as you would have done on the call. If something about it is left open, the owner reads that in the report, and whether it goes into the calendar is up to you. Change nothing if the calendar cannot be read.",
    `Then tell the owner briefly, in ${LANGUAGES[locale]}, how it stands in their calendar: it was there already, you saved it, with day and time, it could not be saved, or you could not find out. An entry that is there stays certain even if a later change to it failed, so tell them both. If nobody on the call said when it ends, the end is an estimate, and they should know that.`,
  ].join("\n\n"),
});
