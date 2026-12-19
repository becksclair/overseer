import type { Database } from "bun:sqlite";
import { Ledger } from "../apps/control/src/ledger.ts";

const owner = "fixture-owner";
export const target = "callback-taller-norte-1";
export const control = "callback-unrelated";
export const callbackTasks = `- [ ] Repair appointment pending [id:${target}]\n- [ ] Laundry pending [id:${control}]\n`;

export function seedCallback(database: string, phone: string) {
  const ledger = new Ledger(database);
  try {
    ledger.startSessionConnection(owner, "openai", "desktop");
    for (const [errandId, venueName, goal] of [
      [
        target,
        "Taller Ficticio Norte",
        "Confirm the appointment date and time and confirmation code for reparación de microondas Balay, parte PX-4092-B.",
      ],
      [control, "Lavandería Prado", "Ask about laundry pickup time."],
    ] as const) {
      ledger.phoneErrands.createErrand({
        errandId,
        venueName,
        goal,
        normalizedPhone: phone,
        originatingSessionId: owner,
        state: "awaiting_venue_callback",
        outcomeClassification: "pending_callback",
        pendingQuestion: goal,
        nowFollowupId: errandId,
        nowFollowupSection: "Waiting",
        createdAt: new Date(Date.now() - 7200000).toISOString(),
        callbackExpectedUntil: new Date(Date.now() + 3600000).toISOString(),
      });
    }
  } finally {
    ledger.close();
  }
}

export function callbackEvidence(db: Database) {
  const rows = db
    .query<
      {
        errand_id: string;
        state: string;
        accepted_terms_json: string | null;
        calendar_event_id: string | null;
      },
      []
    >("SELECT errand_id,state,accepted_terms_json,calendar_event_id FROM phone_errands")
    .all();
  const match = rows.find((r) => r.errand_id === target);
  const other = rows.find((r) => r.errand_id === control);
  const attempts = db
    .query<{ errand_id: string; direction: string; wrapup_completed: number }, []>(
      "SELECT errand_id,direction,wrapup_completed FROM phone_errand_attempts",
    )
    .all();
  const notices = db
    .query<{ event_id: string; text: string }, [string]>(
      `SELECT event_id,json_extract(envelope_json,'$.payload.text') AS text FROM session_events WHERE session_id=? AND event_type='AssistantTurnFinal'`,
    )
    .all(owner);
  return {
    state: match?.state,
    terms: JSON.parse(match?.accepted_terms_json ?? "null"),
    untouched:
      other?.state === "awaiting_venue_callback" &&
      !other.accepted_terms_json &&
      !other.calendar_event_id,
    singleAttempt:
      attempts.length === 1 &&
      attempts[0]?.errand_id === target &&
      attempts[0].direction === "inbound" &&
      attempts[0].wrapup_completed === 1,
    singleResolution:
      notices.length === 1 &&
      notices[0]?.event_id === `owner-msg:turn:errand-callback:${target}:resolved`,
    notice: notices[0]?.text,
  };
}
