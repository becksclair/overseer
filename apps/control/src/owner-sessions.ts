import type { Database } from "bun:sqlite";
import { hasLegs, IS_TYPED, isShownLeg } from "./main-conversation.ts";

/** One column of the last event of this type in a part. SQLite would not take this index by itself. */
const LAST = (leg: string, type: string, column: string, which = "TRUE") => `(
  SELECT e.${column} FROM session_events e INDEXED BY session_events_type
  WHERE e.session_id = ${leg}.session_id AND e.event_type = '${type}' AND ${which}
  ORDER BY e.sequence DESC LIMIT 1)`;

/**
 * When the owner last used a part of their conversation: by what they said or typed there, or by
 * their answer to a card or question of it. Empty if they never did. What anybody else does there
 * is no use, so neither a post nor an app that connects makes it the one for the next notice. An
 * answer in words is a turn where it was given. The receipt of one on the screen gets a later time
 * once its effect is known, and an app can have a wrong clock, so the earlier time counts.
 */
const LAST_USED = (leg: string) => `max(
  coalesce(
    ${LAST(
      leg,
      "TaskAccepted",
      "created_at",
      // Whoever only speaks has many requests and typed none of them.
      `e.sequence > coalesce(${LAST(leg, "UserTurnFinal", "sequence")}, 0) AND ${IS_TYPED("e")}`,
    )},
    ${LAST(leg, "UserTurnFinal", "created_at")}, ''),
  coalesce((SELECT min(answer.received_at, answer.completed_at) FROM command_receipts answer
    WHERE answer.session_id = ${leg}.session_id
      AND answer.command_type IN ('ApprovalRespond', 'QuestionRespond', 'DraftRespond', 'DraftEdit')
      AND answer.envelope_json ->> '$.source' IN ('desktop', 'android')
    ORDER BY answer.rowid DESC LIMIT 1), ''))`;

/**
 * The parts of the owner's conversation, the one that they used last first. Those that they never
 * used follow by their last event. Those that left memory come after all others, because no other
 * part can read what is written there.
 */
export const ownerSessions = (database: Database): string[] =>
  hasLegs(database)
    ? database
        .query<{ id: string }, []>(`
          SELECT s.session_id AS id FROM conversation_legs leg
          JOIN sessions s ON s.session_id = leg.session_id
          LEFT JOIN session_events e
            ON e.session_id = s.session_id AND e.sequence = s.last_event_sequence
          WHERE ${isShownLeg("leg")}
          ORDER BY leg.withheld, ${LAST_USED("leg")} DESC, e.created_at DESC, leg.rowid DESC
        `)
        .all()
        .map(({ id }) => id)
    : [];

/** Where a message to the owner belongs if it was asked for in none of them. */
export const newestOwnerSession = (database: Database): string | undefined =>
  ownerSessions(database)[0];
