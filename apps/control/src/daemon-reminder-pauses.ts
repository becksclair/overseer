import type { Database } from "bun:sqlite";
import type { ReminderPause } from "@overseer/protocol";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  daemonToolScopeKey,
  type DaemonApprovalCommand,
  type DaemonToolOwner,
  type DaemonToolScope,
} from "./daemon-tool-approvals.ts";
import type { CommandOutcome, Ledger } from "./ledger.ts";

const PAUSE_LIFETIME_MS = 2 * 60 * 1_000;
const DECISION_POLL_MS = 100;

export const REMINDER_PAUSE_PREFIX = "daemon:reminder:";

/** Offered only to a desktop Brain owner whose client shows reminder pause cards. */
export const pauseReminderTool = {
  name: "pause_reminder",
  description:
    "Ask the owner to pause one of their reminders, by an ID from list_reminders. Nothing " +
    "changes until the owner presses Pause on a card showing that exact reminder and schedule; " +
    "the result reports what happened.",
  inputSchema: z.strictObject({ reminderId: z.uuid() }),
} as const;

type PauseStatus =
  | "pending"
  | "superseded"
  | "claimed"
  | "paused"
  | "stale"
  | "absent"
  | "denied"
  | "failed"
  | "indeterminate";
type ReceiptStatus = Exclude<PauseStatus, "pending" | "superseded" | "claimed">;
type PauseReceipt = { duplicate: boolean; outcome: CommandOutcome };
export type ReminderPauseDecision =
  | { kind: "approval"; approvalId: string; outcome: ReceiptStatus | "expired" }
  | { kind: "denied"; reason: string };

type PauseRow = {
  approval_id: string;
  session_id: string;
  owner_id: string;
  scope_key: string;
  reminder_id: string;
  revision: number;
  title: string;
  kind: "once" | "recurring";
  timezone: string;
  cron: string | null;
  next_due_at: number;
  created_at: number;
  expires_at: number;
  status: PauseStatus;
  response_command_id: string | null;
};

export function migrateDaemonReminderPauses(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS daemon_reminder_pauses (
      seq INTEGER PRIMARY KEY,
      approval_id TEXT NOT NULL UNIQUE,
      dispatch_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      reminder_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('once', 'recurring')),
      timezone TEXT NOT NULL,
      cron TEXT,
      next_due_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('pending', 'superseded', 'claimed', 'paused', 'stale', 'absent', 'denied', 'failed', 'indeterminate')),
      response_command_id TEXT UNIQUE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS daemon_reminder_pauses_dispatch
      ON daemon_reminder_pauses (dispatch_id, seq);
    CREATE INDEX IF NOT EXISTS daemon_reminder_pauses_session
      ON daemon_reminder_pauses (session_id, owner_id, seq);
  `);
}

export function purgeDaemonReminderPauses(database: Database, sessionId: string): void {
  database.query("DELETE FROM daemon_reminder_pauses WHERE session_id = ?").run(sessionId);
}

export const isReminderPauseId = (id: string) => id.startsWith(REMINDER_PAUSE_PREFIX);

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Owner approval to pause exactly one reminder as a card showed it. The proposal binds the
 * reminder's revision and next slot, and the approved pause applies only if both still hold.
 */
export class DaemonReminderPauses {
  private readonly database: Database;

  constructor(
    private readonly ledger: Ledger,
    private readonly now: () => number = Date.now,
  ) {
    this.database = ledger.database;
  }

  /** Binds the reminder as it is now, replacing any open proposal from the same dispatch. */
  propose(
    scope: DaemonToolScope,
    reminderId: string,
  ): { approvalId: string; expiresAt: number } | "unavailable" | "uncertain" {
    return this.database
      .transaction(() => {
        const key = daemonToolScopeKey(scope);
        const last = this.database
          .query<PauseRow, [string]>(
            "SELECT * FROM daemon_reminder_pauses WHERE dispatch_id = ? ORDER BY seq DESC LIMIT 1",
          )
          .get(scope.dispatchId);
        if (last?.status === "claimed" || last?.status === "indeterminate") return "uncertain";
        const now = this.now();
        const reminder = this.ledger.reminders.pausableReminder(reminderId, now);
        if (last?.status === "pending") {
          if (
            reminder &&
            last.scope_key === key &&
            last.reminder_id === reminderId &&
            last.revision === reminder.revision &&
            last.next_due_at === reminder.nextDueAt &&
            last.expires_at > now
          )
            return { approvalId: last.approval_id, expiresAt: last.expires_at };
          this.database
            .query("UPDATE daemon_reminder_pauses SET status = 'superseded' WHERE approval_id = ?")
            .run(last.approval_id);
        }
        if (!reminder) return "unavailable";
        const approvalId = `${REMINDER_PAUSE_PREFIX}${randomUUID()}`;
        const expiresAt = now + PAUSE_LIFETIME_MS;
        this.database
          .query(
            `INSERT INTO daemon_reminder_pauses
              (approval_id, dispatch_id, session_id, owner_id, scope_key, reminder_id, revision,
               title, kind, timezone, cron, next_due_at, created_at, expires_at, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
          )
          .run(
            approvalId,
            scope.dispatchId,
            scope.sessionId,
            scope.ownerId,
            key,
            reminderId,
            reminder.revision,
            reminder.title,
            reminder.kind,
            reminder.timezone,
            reminder.cron ?? null,
            reminder.nextDueAt,
            reminder.createdAt,
            expiresAt,
          );
        return { approvalId, expiresAt };
      })
      .immediate();
  }

  /**
   * The card for the owner's current task: a pending pause only on the exact scope and connection
   * that proposed it, otherwise the settled outcome of the latest one in this generation.
   */
  currentCard(owner: DaemonToolOwner, scope: DaemonToolScope | undefined): ReminderPause | null {
    const row = this.database
      .query<PauseRow & { receipt_state: string | null }, [string, string]>(`
        SELECT pause.*, receipt.state AS receipt_state
        FROM daemon_reminder_pauses pause
        LEFT JOIN command_receipts receipt ON receipt.command_id = pause.response_command_id
        WHERE pause.session_id = ? AND pause.owner_id = ?
        ORDER BY pause.seq DESC LIMIT 1
      `)
      .get(owner.sessionId, owner.ownerId);
    if (!row || row.status === "superseded") return null;
    if (row.status === "pending") {
      const now = this.now();
      if (
        !scope ||
        row.scope_key !== daemonToolScopeKey(scope) ||
        row.expires_at <= now ||
        row.next_due_at <= now
      )
        return null;
      const sameTitleCount = this.ledger.reminders.pausableReminder(
        row.reminder_id,
        now,
      )?.sameTitleCount;
      if (sameTitleCount === undefined) return null;
      return {
        state: "pending",
        approvalId: row.approval_id,
        taskId: scope.taskId,
        reminderId: row.reminder_id,
        title: row.title,
        kind: row.kind,
        timezone: row.timezone,
        ...(row.cron === null ? {} : { cron: row.cron }),
        nextDueAt: iso(row.next_due_at),
        createdAt: iso(row.created_at),
        sameTitleCount,
        expiresAt: row.expires_at,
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
      outcome:
        row.receipt_state === "indeterminate" || row.status === "claimed"
          ? "indeterminate"
          : row.status,
    };
  }

  /**
   * Applies the owner's answer once. The claim and receipt reservation commit first; the pause
   * and its receipt then commit together, so a crash can never make the approval reusable.
   */
  respond(
    command: DaemonApprovalCommand,
    currentScope: () => DaemonToolScope | undefined,
  ): PauseReceipt {
    if (this.database.inTransaction)
      throw new Error("Reminder pause requires its own claim transaction");
    const authenticatedScope = () => {
      const scope = currentScope();
      if (
        !scope ||
        command.sessionId !== scope.sessionId ||
        command.taskId !== scope.taskId ||
        command.connectionEpoch !== scope.connectionEpoch
      )
        throw new Error("Reminder pause is outside the current task or owner");
      return daemonToolScopeKey(scope);
    };
    const admitted = this.database
      .transaction((): PauseRow | PauseReceipt => {
        const key = authenticatedScope();
        const row = this.pause(command.payload.approvalId);
        if (!row || row.scope_key !== key || row.status === "superseded")
          throw new Error("Reminder pause is stale or unavailable");
        if (row.status !== "pending") return this.receiptFor(command, row);
        if (row.expires_at <= this.now()) throw new Error("Reminder pause expired");
        if (this.ledger.commandResult(command))
          throw new Error("Reminder pause command ID was already used");
        const claim = this.database
          .query(
            `UPDATE daemon_reminder_pauses SET status = 'claimed', response_command_id = ?
              WHERE approval_id = ? AND status = 'pending'`,
          )
          .run(command.commandId, row.approval_id);
        if (claim.changes !== 1) throw new Error("Reminder pause claim changed");
        this.ledger.reserveDaemonApprovalReceipt(command);
        return row;
      })
      .immediate();
    if ("outcome" in admitted) return admitted;

    let revisionBefore: number | null | undefined;
    const execute = this.database.transaction((): PauseReceipt => {
      const finish = (status: ReceiptStatus) => this.finish(command, status);
      if (authenticatedScope() !== admitted.scope_key) return finish("failed");
      if (command.payload.decision === "deny") return finish("denied");
      revisionBefore = this.revisionOf(admitted.reminder_id);
      try {
        // A fresh clock reading: a slot that came due while the card was open is never paused.
        return this.database.transaction(() =>
          finish(
            this.ledger.reminders.pauseBound(
              admitted.reminder_id,
              { revision: admitted.revision, nextDueAt: admitted.next_due_at },
              this.now(),
            ),
          ),
        )();
      } catch {
        // A rolled-back savepoint leaves the reminder as it was and allows a terminal failure.
        return finish("failed");
      }
    });
    try {
      return execute.immediate();
    } catch {
      return this.reconcile(command, revisionBefore);
    }
  }

  /** Waits for the owner's durable answer; a run that ends or loses its owner stops waiting. */
  async awaitDecision(
    approvalId: string,
    { signal, isCurrent }: { signal?: AbortSignal; isCurrent: () => boolean },
  ): Promise<ReminderPauseDecision> {
    const inactive = { kind: "denied", reason: "Tool binding is no longer active" } as const;
    for (;;) {
      if (signal?.aborted || !isCurrent()) return inactive;
      const row = this.pause(approvalId);
      if (!row || row.status === "superseded")
        return { kind: "denied", reason: "Reminder pause is stale or unavailable" };
      if (row.status !== "pending" && row.status !== "claimed")
        return { kind: "approval", approvalId, outcome: row.status };
      const remaining = row.expires_at - this.now();
      if (remaining <= 0)
        return {
          kind: "approval",
          approvalId,
          outcome: row.status === "pending" ? "expired" : "indeterminate",
        };
      const delay = Math.min(DECISION_POLL_MS, remaining);
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, delay);
        signal?.addEventListener("abort", done, { once: true });
      });
    }
  }

  lookup(command: DaemonApprovalCommand, owner: DaemonToolOwner): PauseReceipt {
    const row = this.pause(command.payload.approvalId);
    if (
      !row ||
      row.status === "superseded" ||
      row.session_id !== owner.sessionId ||
      row.session_id !== command.sessionId ||
      row.owner_id !== owner.ownerId
    )
      throw new Error("Reminder pause is stale or unavailable");
    return this.receiptFor(command, row);
  }

  private receiptFor(command: DaemonApprovalCommand, row: PauseRow): PauseReceipt {
    if (row.status === "pending") throw new Error("Reminder pause has no committed receipt");
    if (row.response_command_id !== command.commandId)
      throw new Error("Reminder pause was already consumed");
    const receipt = this.ledger.commandResult(command);
    if (!receipt) throw new Error("Reminder pause has no committed receipt");
    return { duplicate: true, outcome: receipt.outcome };
  }

  private pause(approvalId: string): PauseRow | null {
    return this.database
      .query<PauseRow, [string]>("SELECT * FROM daemon_reminder_pauses WHERE approval_id = ?")
      .get(approvalId);
  }

  private revisionOf(reminderId: string): number | null {
    return (
      this.database
        .query<{ revision: number }, [string]>("SELECT revision FROM routines WHERE routine_id = ?")
        .get(reminderId)?.revision ?? null
    );
  }

  private finish(command: DaemonApprovalCommand, status: ReceiptStatus): PauseReceipt {
    const result = this.database
      .query(
        `UPDATE daemon_reminder_pauses SET status = ?
          WHERE approval_id = ? AND status = 'claimed' AND response_command_id = ?`,
      )
      .run(status, command.payload.approvalId, command.commandId);
    if (result.changes !== 1) throw new Error("Reminder pause claim changed");
    const outcome: CommandOutcome = {
      status:
        status === "indeterminate"
          ? "indeterminate"
          : status === "paused" || status === "denied"
            ? "succeeded"
            : "failed",
      eventRefs: [],
    };
    this.ledger.completeDaemonApprovalReceipt(command, outcome);
    return { duplicate: false, outcome };
  }

  /** After the effect transaction failed: settle from what the reminder shows, never retry. */
  private reconcile(
    command: DaemonApprovalCommand,
    revisionBefore: number | null | undefined,
  ): PauseReceipt {
    const uncertain: PauseReceipt = {
      duplicate: false,
      outcome: { status: "indeterminate", eventRefs: [] },
    };
    try {
      if (this.database.inTransaction) return uncertain;
      return this.database
        .transaction((): PauseReceipt => {
          const row = this.pause(command.payload.approvalId);
          if (!row || row.response_command_id !== command.commandId) return uncertain;
          if (row.status !== "claimed")
            return { ...this.receiptFor(command, row), duplicate: false };
          const unchanged =
            revisionBefore === undefined || this.revisionOf(row.reminder_id) === revisionBefore;
          return this.finish(command, unchanged ? "failed" : "indeterminate");
        })
        .immediate();
    } catch {
      return uncertain;
    }
  }
}
