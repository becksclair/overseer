import type { Database } from "bun:sqlite";
import { goalTexts, type GoalTexts } from "./goal-texts.ts";

type Wording = (text: GoalTexts) => string;
type SentMessage = { recipient: string; body: string };

/** Every wording that a receipt with this id can have been given. */
function wordings(db: Database, receiptId: string, given: string): Wording[] {
  const settled = /^booking:.+:(booked|absent|cancelled)$/u.exec(receiptId)?.[1];
  if (settled) {
    const state = settled as "booked" | "absent" | "cancelled";
    const evidence = given.slice(`${state}: `.length);
    return [({ booking }) => booking[state](evidence)];
  }

  const page = /^booking-interrupted:(.+)$/u.exec(receiptId)?.[1];
  if (page) {
    const row = db
      .query<{ destination: string; offer: string | null }, [string]>(
        "SELECT destination, offer FROM objective_bookings LEFT JOIN objective_page_offers USING(attempt) WHERE attempt=?",
      )
      .get(page);
    return row ? [({ booking }) => booking.onPage(siteOf(row.destination), row.offer)] : [];
  }

  const undelivered = /^send-failed-(.+)$/u.exec(receiptId)?.[1];
  const late = /^message-late:(.+)$/u.exec(receiptId)?.[1];
  const [, attempt, state] = /^message-(.+)(sent|failed|checking)$/u.exec(receiptId) ?? [];
  const key = undelivered ?? late ?? attempt;
  const row =
    key &&
    db
      .query<SentMessage, [string]>(
        `SELECT recipient, body FROM objective_messages WHERE ${undelivered ? "proposal" : "attempt"}=?`,
      )
      .get(key);
  if (!row) return [];
  const { recipient, body } = row;
  if (undelivered)
    return [
      ({ booking }) => booking.notWithdrawn(recipient),
      ({ message }) => message.undelivered(recipient),
    ];
  if (late) return [({ booking }) => booking.requestedLate(recipient)];
  const reached = state as keyof GoalTexts["stoppedMessage"];
  return [
    ({ booking }) => booking.requested(recipient),
    ({ booking }) => booking.perhapsRequested(recipient),
    ({ message }) => message[reached](recipient, body),
    ({ stoppedMessage }) => stoppedMessage[reached](recipient, body),
  ];
}

export const siteOf = (destination: string): string => JSON.parse(destination).origin;

/**
 * The receipt of a booking or a message in the owner's language. The one that is kept is in English
 * for the models that read the goal. One that was written in other words is left as it is.
 */
export const receiptFor = (db: Database, receiptId: string, given: string, text: GoalTexts) =>
  wordings(db, receiptId, given).find((say) => say(goalTexts()) === given)?.(text) ?? given;
