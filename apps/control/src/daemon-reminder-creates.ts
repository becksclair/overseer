import type { Database } from "bun:sqlite";
import {
  cardHolder,
  type DaemonApprovalCommand,
  type DaemonToolOwner,
} from "./daemon-tool-approvals.ts";
import type { CommandOutcome, Ledger } from "./ledger.ts";

/**
 * Until December 2026 a reminder from the typed chat was created on a card. Nothing opens one any
 * more, and one that was open when the daemon was updated ended with its request. What the owner
 * answered before stays on record here.
 */
export const REMINDER_CREATE_PREFIX = "daemon:reminder-create:";

export function migrateDaemonReminderCreates(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS daemon_reminder_creates (
      seq INTEGER PRIMARY KEY,
      approval_id TEXT NOT NULL UNIQUE,
      dispatch_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      title TEXT NOT NULL,
      run_at INTEGER NOT NULL,
      timezone TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('pending', 'superseded', 'claimed', 'created', 'elapsed', 'denied', 'failed', 'indeterminate')),
      response_command_id TEXT UNIQUE,
      reminder_id TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS daemon_reminder_creates_dispatch
      ON daemon_reminder_creates (dispatch_id, seq);
    CREATE INDEX IF NOT EXISTS daemon_reminder_creates_session
      ON daemon_reminder_creates (session_id, owner_id, seq);
  `);
}

export function purgeDaemonReminderCreates(database: Database, sessionId: string): void {
  database.query("DELETE FROM daemon_reminder_creates WHERE session_id = ?").run(sessionId);
}

export const isReminderCreateId = (id: string) => id.startsWith(REMINDER_CREATE_PREFIX);

/** What came of an answer that the owner gave to such a card, for an app that sends it again. */
export function reminderCreateReceipt(
  ledger: Ledger,
  command: DaemonApprovalCommand,
  owner: DaemonToolOwner,
): { duplicate: true; outcome: CommandOutcome } {
  const row = ledger.database
    .query<{ session_id: string; owner_id: string; response_command_id: string | null }, [string]>(
      "SELECT * FROM daemon_reminder_creates WHERE approval_id = ?",
    )
    .get(command.payload.approvalId);
  if (
    !row?.response_command_id ||
    row.session_id !== owner.sessionId ||
    row.session_id !== command.sessionId ||
    row.owner_id !== cardHolder(owner)
  )
    throw new Error("Reminder create is stale or unavailable");
  if (row.response_command_id !== command.commandId)
    throw new Error("Reminder create was already consumed");
  const receipt = ledger.commandResult(command);
  if (!receipt) throw new Error("Reminder create has no committed receipt");
  return { duplicate: true, outcome: receipt.outcome };
}
