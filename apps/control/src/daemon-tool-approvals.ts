import type { Database } from "bun:sqlite";
import type { ActionApproval, CommandEnvelope } from "@overseer/protocol";
import { createHash, randomUUID } from "node:crypto";
import { sharedWaiterRegistry, waitForChange, type WaiterRegistry } from "./approval-waiters.ts";
import type { CommandOutcome, Ledger } from "./ledger.ts";
import type { WatchRule, WatchRulesBroker } from "./watch-rules.ts";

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

export interface WatchRemovalApproval {
  approvalId: string;
  tool: "remove_watch_rule";
  args: { ruleId: string };
  ruleName: string;
  expiresAt: number;
}

type ApprovalStatus =
  | "pending"
  | "claimed"
  | "superseded"
  | "removed"
  | "absent"
  | "denied"
  | "failed"
  | "indeterminate";
type ReceiptStatus = Exclude<ApprovalStatus, "pending" | "superseded" | "claimed">;
type ApprovalReceipt = { duplicate: boolean; outcome: CommandOutcome };
export type WatchRemovalDecision =
  | { kind: "approval"; approvalId: string; outcome: ReceiptStatus | "expired" }
  | { kind: "denied"; reason: string };

type ApprovalRow = {
  approval_id: string;
  session_id: string;
  owner_id: string;
  scope_key: string;
  rule_id: string;
  /** Null only for approvals created before schema 54, which can no longer be approved. */
  rule_hash: string | null;
  expires_at: number;
  status: ApprovalStatus;
  response_command_id: string | null;
};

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

/** Creates the approval table, or adds the rule revision to one from before schema 54. */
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

/** Identifies one exact rule: an approval can't carry over to a rule edited or replaced in place. */
function watchRuleHash(rule: WatchRule): string {
  return createHash("sha256").update(JSON.stringify(rule)).digest("hex");
}

function indeterminate(duplicate: boolean): ApprovalReceipt {
  return { duplicate, outcome: { status: "indeterminate", eventRefs: [] } };
}

function challenge(row: ApprovalRow, ruleName: string): WatchRemovalApproval {
  return {
    approvalId: row.approval_id,
    tool: "remove_watch_rule",
    args: { ruleId: row.rule_id },
    ruleName,
    expiresAt: row.expires_at,
  };
}

/**
 * Wakes waiters on the approvals of one ledger connection. Call it after changing what a waiter
 * checks outside this class: a watch rule, the run's owner, or the clock in a test.
 */
export function notifyDaemonToolApprovalsChanged(database: Database, approvalId?: string): void {
  const waiters = sharedWaiterRegistry(database, "daemon-tool-approvals");
  if (approvalId === undefined) waiters.notifyAll();
  else waiters.notify(approvalId);
}

export class DaemonToolApprovals {
  private readonly database: Database;
  /** Shared by every instance on this connection, so any instance's commit wakes every waiter. */
  private readonly waiters: WaiterRegistry;

  constructor(
    private readonly ledger: Ledger,
    private readonly watchRules: WatchRulesBroker,
    private readonly now: () => number = Date.now,
  ) {
    this.database = ledger.database;
    this.waiters = sharedWaiterRegistry(this.database, "daemon-tool-approvals");
  }

  /** Wakes waiters on one approval, or on all of them, to re-read their state now. */
  notifyChanged(approvalId?: string): void {
    notifyDaemonToolApprovalsChanged(this.database, approvalId);
  }

  propose(scope: DaemonToolScope, ruleId: string): WatchRemovalApproval | "missing" | "uncertain" {
    let superseded: string | undefined;
    const proposed = this.database
      .transaction((): WatchRemovalApproval | "missing" | "uncertain" => {
        superseded = undefined;
        const key = daemonToolScopeKey(scope);
        const last = this.database
          .query<ApprovalRow, [string]>(`
            SELECT * FROM daemon_tool_approvals WHERE dispatch_id = ? ORDER BY seq DESC LIMIT 1
          `)
          .get(scope.dispatchId);
        if (last?.status === "claimed" || last?.status === "indeterminate") return "uncertain";
        const now = this.now();
        const rule = this.watchRules.findRule(ruleId);
        const ruleHash = rule && watchRuleHash(rule);
        if (last?.status === "pending") {
          if (
            rule &&
            last.scope_key === key &&
            last.rule_id === ruleId &&
            last.rule_hash === ruleHash &&
            last.expires_at > now
          )
            return challenge(last, rule.name);
          this.database
            .query("UPDATE daemon_tool_approvals SET status = 'superseded' WHERE approval_id = ?")
            .run(last.approval_id);
          superseded = last.approval_id;
        }
        if (!rule || !ruleHash) return "missing";

        const approvalId = `daemon:watch:${randomUUID()}`;
        const expiresAt = now + cardLifetime(scope, APPROVAL_LIFETIME_MS);
        this.database
          .query(`
            INSERT INTO daemon_tool_approvals
              (approval_id, dispatch_id, session_id, owner_id, scope_key, rule_id, rule_hash, expires_at, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
          `)
          .run(
            approvalId,
            scope.dispatchId,
            scope.sessionId,
            cardHolder(scope),
            key,
            ruleId,
            ruleHash,
            expiresAt,
          );
        return {
          approvalId,
          tool: "remove_watch_rule",
          args: { ruleId },
          ruleName: rule.name,
          expiresAt,
        };
      })
      .immediate();
    if (superseded !== undefined) this.waiters.notify(superseded);
    return proposed;
  }

  currentCard(owner: DaemonToolOwner, scope: DaemonToolScope | undefined): ActionApproval | null {
    const row = this.database
      .query<ApprovalRow & { receipt_state: string | null }, [string, string]>(`
        SELECT approval.*, receipt.state AS receipt_state
        FROM daemon_tool_approvals approval
        LEFT JOIN command_receipts receipt ON receipt.command_id = approval.response_command_id
        WHERE approval.session_id = ? AND approval.owner_id = ?
        ORDER BY approval.seq DESC LIMIT 1
      `)
      .get(owner.sessionId, cardHolder(owner));
    if (!row || row.status === "superseded") return null;
    if (row.status === "pending") {
      if (!scope || row.scope_key !== daemonToolScopeKey(scope) || row.expires_at <= this.now())
        return null;
      const rule = this.boundRule(row);
      if (!rule) return null;
      return {
        ...challenge(row, rule.name),
        state: "pending",
        taskId: scope.taskId,
        reason: "Stop this rule from matching future events.",
      };
    }
    if (!row.receipt_state) return null;
    const generation = this.ledger.operatorGeneration(owner.sessionId);
    const [, , , threadGeneration, contextEpoch] = JSON.parse(row.scope_key) as [
      string,
      string,
      string,
      number,
      number,
    ];
    if (
      generation?.threadGeneration !== threadGeneration ||
      generation.contextEpoch !== contextEpoch
    )
      return null;
    return {
      state: "resolved",
      approvalId: row.approval_id,
      tool: "remove_watch_rule",
      args: { ruleId: row.rule_id },
      outcome:
        row.receipt_state === "indeterminate" || row.status === "claimed"
          ? "indeterminate"
          : row.status,
    };
  }

  respond(
    command: DaemonApprovalCommand,
    currentScope: () => DaemonToolScope | undefined,
  ): ApprovalReceipt {
    if (this.database.inTransaction)
      throw new Error("Tool approval requires its own claim transaction");
    const authenticatedScope = () => {
      const scope = currentScope();
      if (
        !scope ||
        command.sessionId !== scope.sessionId ||
        command.taskId !== scope.taskId ||
        command.connectionEpoch !== scope.connectionEpoch
      )
        throw new Error("Tool approval is outside the current task or owner");
      return daemonToolScopeKey(scope);
    };
    const admitted = this.database
      .transaction((): ApprovalRow | ApprovalReceipt => {
        const key = authenticatedScope();
        const row = this.approval(command.payload.approvalId);
        if (!row || row.scope_key !== key || row.status === "superseded")
          throw new Error("Tool approval is stale or unavailable");
        if (row.status !== "pending") return this.receiptFor(command, row);
        if (row.expires_at <= this.now()) throw new Error("Tool approval expired");

        if (this.ledger.commandResult(command))
          throw new Error("Tool approval command ID was already used");
        const claim = this.database
          .query(`
          UPDATE daemon_tool_approvals
          SET status = 'claimed', response_command_id = ?
          WHERE approval_id = ? AND status = 'pending'
        `)
          .run(command.commandId, row.approval_id);
        if (claim.changes !== 1) throw new Error("Tool approval claim changed");
        this.ledger.reserveDaemonApprovalReceipt(command);
        return row;
      })
      .immediate();
    if ("outcome" in admitted) return admitted;
    try {
      return this.settle(command, admitted, authenticatedScope);
    } finally {
      // Every path from here commits a claim and settles it, so a waiter hears the answer at once.
      this.waiters.notify(admitted.approval_id);
    }
  }

  private settle(
    command: DaemonApprovalCommand,
    admitted: ApprovalRow,
    authenticatedScope: () => string,
  ): ApprovalReceipt {
    // The claim is already durable. A crash or failed receipt can't make this approval reusable.
    let ruleWasPresent: boolean | undefined;
    const execute = this.database.transaction((): ApprovalReceipt => {
      const finish = (status: ReceiptStatus) => this.finish(command, status);
      if (authenticatedScope() !== admitted.scope_key) return finish("failed");
      if (command.payload.decision === "deny") return finish("denied");
      if (admitted.expires_at <= this.now()) return finish("failed");
      const rule = this.watchRules.findRule(admitted.rule_id);
      ruleWasPresent = rule !== undefined;
      if (rule && watchRuleHash(rule) !== admitted.rule_hash) return finish("failed");
      try {
        return this.database.transaction(() =>
          finish(this.watchRules.removeRule(admitted.rule_id) ? "removed" : "absent"),
        )();
      } catch {
        // A rolled-back savepoint leaves the rule intact and allows a terminal failure receipt.
        return finish("failed");
      }
    });
    try {
      return execute.immediate();
    } catch {
      return this.reconcile(command, ruleWasPresent);
    }
  }

  /**
   * Wait for the owner's durable answer to a proposal. A decision recorded before the wait starts
   * is reported at once. A run that ends or loses its owner, or a rule that no longer matches its
   * card, withdraws an unanswered approval so nobody can answer it afterwards.
   *
   * The wait reads nothing until something wakes it: a commit here, an abort, expiry, or
   * `notifyChanged()`. A rule edit or ownership/lifecycle change wakes it via `notifyChanged()`.
   */
  async awaitDecision(
    approvalId: string,
    { signal, isCurrent }: { signal?: AbortSignal; isCurrent: () => boolean },
  ): Promise<WatchRemovalDecision> {
    const inactive = { kind: "denied", reason: "Tool binding is no longer active" } as const;
    for (;;) {
      // A run that ended or lost its owner gets no result; the owner's receipt stays on lookup.
      if (signal?.aborted || !isCurrent()) {
        this.withdraw(approvalId);
        return inactive;
      }
      const row = this.approval(approvalId);
      if (!row || row.status === "superseded")
        return { kind: "denied", reason: "Tool approval is stale or unavailable" };
      if (row.status !== "pending" && row.status !== "claimed")
        return { kind: "approval", approvalId, outcome: row.status };
      if (row.status === "pending" && !this.boundRule(row) && this.withdraw(approvalId))
        return { kind: "denied", reason: "The watch rule changed before the owner answered" };
      const remaining = row.expires_at - this.now();
      // respond() settles its claim synchronously, so a claim still held at expiry was left
      // unsettled by a failed reconciliation. It is reported, never retried.
      if (remaining <= 0)
        return {
          kind: "approval",
          approvalId,
          outcome: row.status === "pending" ? "expired" : "indeterminate",
        };
      // Nothing is read while waiting: an answer, a withdrawal, an abort or expiry wakes this.
      await waitForChange(this.waiters, approvalId, () => row.expires_at - this.now(), {
        signal,
        isCurrent,
      });
    }
  }

  lookup(command: DaemonApprovalCommand, owner: DaemonToolOwner): ApprovalReceipt {
    const row = this.approval(command.payload.approvalId);
    if (
      !row ||
      row.status === "superseded" ||
      row.session_id !== owner.sessionId ||
      row.session_id !== command.sessionId ||
      row.owner_id !== cardHolder(owner)
    )
      throw new Error("Tool approval is stale or unavailable");
    return this.receiptFor(command, row);
  }

  /** The rule this approval was shown for, if it still exists unchanged. */
  private boundRule(row: ApprovalRow): WatchRule | undefined {
    const rule = this.watchRules.findRule(row.rule_id);
    return rule && watchRuleHash(rule) === row.rule_hash ? rule : undefined;
  }

  /** Closes an unanswered card for good. A claimed or settled answer keeps its result and receipt. */
  private withdraw(approvalId: string): boolean {
    const withdrawn =
      this.database
        .query(
          "UPDATE daemon_tool_approvals SET status = 'superseded' WHERE approval_id = ? AND status = 'pending'",
        )
        .run(approvalId).changes === 1;
    if (withdrawn) this.waiters.notify(approvalId);
    return withdrawn;
  }

  private receiptFor(command: DaemonApprovalCommand, row: ApprovalRow): ApprovalReceipt {
    if (row.status === "pending") throw new Error("Tool approval has no committed receipt");
    if (row.response_command_id !== command.commandId)
      throw new Error("Tool approval was already consumed");
    const receipt = this.ledger.commandResult(command);
    if (!receipt) throw new Error("Tool approval has no committed receipt");
    return { duplicate: true, outcome: receipt.outcome };
  }

  private approval(approvalId: string): ApprovalRow | null {
    return this.database
      .query<ApprovalRow, [string]>("SELECT * FROM daemon_tool_approvals WHERE approval_id = ?")
      .get(approvalId);
  }

  private finish(command: DaemonApprovalCommand, status: ReceiptStatus): ApprovalReceipt {
    const result = this.database
      .query(`
        UPDATE daemon_tool_approvals
        SET status = ?
        WHERE approval_id = ? AND status = 'claimed' AND response_command_id = ?
      `)
      .run(status, command.payload.approvalId, command.commandId);
    if (result.changes !== 1) throw new Error("Tool approval claim changed");
    const outcome: CommandOutcome = {
      status:
        status === "indeterminate"
          ? "indeterminate"
          : status === "absent" || status === "failed"
            ? "failed"
            : "succeeded",
      eventRefs: [],
    };
    this.ledger.completeDaemonApprovalReceipt(command, outcome);
    return { duplicate: false, outcome };
  }

  private reconcile(
    command: DaemonApprovalCommand,
    ruleWasPresent: boolean | undefined,
  ): ApprovalReceipt {
    const uncertain = indeterminate(false);
    try {
      if (this.database.inTransaction) return uncertain;
      return this.database
        .transaction((): ApprovalReceipt => {
          const row = this.approval(command.payload.approvalId);
          if (!row || row.response_command_id !== command.commandId) return uncertain;
          const rulePresent = this.watchRules.findRule(row.rule_id) !== undefined;
          if (row.status !== "claimed") {
            if ((row.status === "removed" || row.status === "absent") && rulePresent)
              return uncertain;
            return { ...this.receiptFor(command, row), duplicate: false };
          }
          return this.finish(
            command,
            ruleWasPresent === undefined || rulePresent === ruleWasPresent
              ? "failed"
              : "indeterminate",
          );
        })
        .immediate();
    } catch {
      return uncertain;
    }
  }
}
