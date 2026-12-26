import type { Database } from "bun:sqlite";
import type { CommandEnvelope } from "@overseer/protocol";
import type { CommandOutcome, Ledger } from "./ledger.ts";

export const APPROVAL_LIFETIME_MS = 2 * 60 * 1_000;
/** A card that every device of the owner can answer also waits for them to come back to one. */
export const RETURN_APPROVAL_LIFETIME_MS = 60 * 60 * 1_000;

export type DaemonApprovalCommand = Extract<CommandEnvelope, { type: "ApprovalRespond" }>;

export interface DaemonToolOwner {
  sessionId: string;
  connectionEpoch: number;
  ownerId: string;
  /**
   * Set for a part of the one conversation that the desktop holds. Whichever desktop app is
   * connected then has its cards and its work, so they do not end when another one takes over.
   */
  holder?: "desktop";
}

export interface DaemonToolScope extends DaemonToolOwner {
  taskId: string;
  dispatchId: string;
  threadGeneration: number;
  contextEpoch: number;
  /**
   * The connection that the owner's request came in on. It identifies that request across
   * reconnects, and from one desktop app to the next, for as long as they have the conversation.
   */
  requestEpoch?: number;
}

export { isDaemonApprovalId } from "@overseer/protocol";

/** Whom a card belongs to. */
export const cardHolder = ({ ownerId, holder }: DaemonToolOwner) => holder ?? ownerId;

/** How long a card waits. One that ends with its connection waits only as long as it takes to read. */
export const cardLifetime = ({ requestEpoch }: DaemonToolScope, toReadMs: number) =>
  requestEpoch === undefined ? toReadMs : RETURN_APPROVAL_LIFETIME_MS;

export function daemonToolScopeKey(scope: DaemonToolScope): string {
  return JSON.stringify([
    scope.sessionId,
    scope.taskId,
    scope.dispatchId,
    scope.threadGeneration,
    scope.contextEpoch,
    scope.requestEpoch ?? scope.connectionEpoch,
    cardHolder(scope),
  ]);
}

/**
 * Until December 2026 a watch rule was removed on a card. Nothing opens one any more, and one that
 * was open when the daemon was updated ended with its request. What the owner answered before stays
 * on record in this table. One from before schema 54 has no rule revision yet.
 */
export function migrateDaemonToolApprovals(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS daemon_tool_approvals (
      seq INTEGER PRIMARY KEY,
      approval_id TEXT NOT NULL UNIQUE,
      dispatch_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      rule_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('pending', 'superseded', 'claimed', 'removed', 'absent', 'denied', 'failed', 'indeterminate')),
      response_command_id TEXT UNIQUE,
      rule_hash TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS daemon_tool_approvals_dispatch
      ON daemon_tool_approvals (dispatch_id, seq);
    CREATE INDEX IF NOT EXISTS daemon_tool_approvals_session
      ON daemon_tool_approvals (session_id);
  `);
  const hasRuleHash = database
    .query("SELECT 1 FROM pragma_table_info('daemon_tool_approvals') WHERE name = 'rule_hash'")
    .get();
  if (!hasRuleHash) database.exec("ALTER TABLE daemon_tool_approvals ADD COLUMN rule_hash TEXT");
}

export function purgeDaemonToolApprovals(database: Database, sessionId: string): void {
  database.query("DELETE FROM daemon_tool_approvals WHERE session_id = ?").run(sessionId);
}

/** What came of an answer that the owner gave to such a card, for an app that sends it again. */
export function watchRemovalReceipt(
  ledger: Ledger,
  command: DaemonApprovalCommand,
  owner: DaemonToolOwner,
): { duplicate: true; outcome: CommandOutcome } {
  const row = ledger.database
    .query<{ session_id: string; owner_id: string; response_command_id: string | null }, [string]>(
      "SELECT * FROM daemon_tool_approvals WHERE approval_id = ?",
    )
    .get(command.payload.approvalId);
  if (
    !row?.response_command_id ||
    row.session_id !== owner.sessionId ||
    row.session_id !== command.sessionId ||
    row.owner_id !== cardHolder(owner)
  )
    throw new Error("Tool approval is stale or unavailable");
  if (row.response_command_id !== command.commandId)
    throw new Error("Tool approval was already consumed");
  const receipt = ledger.commandResult(command);
  if (!receipt) throw new Error("Tool approval has no committed receipt");
  return { duplicate: true, outcome: receipt.outcome };
}
