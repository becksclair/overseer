import type { Database } from "bun:sqlite";
import type { ReminderMoveCard, ReminderPause } from "@overseer/protocol";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { displayableTitle, namedZone, reminderDueAt } from "./daemon-reminder-creates.ts";
import {
  cardHolder,
  cardLifetime,
  daemonToolScopeKey,
  type DaemonApprovalCommand,
  type DaemonToolOwner,
  type DaemonToolScope,
} from "./daemon-tool-approvals.ts";
import type { CommandOutcome, Ledger } from "./ledger.ts";
import { LAST_REMINDER_INSTANT } from "./reminders.ts";

const CHANGE_LIFETIME_MS = 2 * 60 * 1_000;
const DECISION_POLL_MS = 100;

export const REMINDER_PAUSE_PREFIX = "daemon:reminder:";
export const REMINDER_MOVE_PREFIX = "daemon:reminder-move:";

/** Offered only to a desktop Brain owner whose client shows reminder pause cards. */
export const pauseReminderTool = {
  name: "pause_reminder",
  description:
    "Ask the owner to pause one of their reminders, by an ID from list_reminders. Nothing " +
    "changes until the owner presses Pause on a card showing that exact reminder and schedule; " +
    "the result reports what happened.",
  inputSchema: z.strictObject({ reminderId: z.uuid() }),
  validateRawArguments: true,
} as const;

/** Offered only to a desktop Brain owner whose client shows reminder move cards. */
export const moveReminderTool = {
  name: "move_reminder",
  description:
    "Ask the owner to move one of their one-off reminders that hasn't fired yet, by an ID from " +
    "list_reminders, to a new instant given as ISO 8601 with an explicit offset. It keeps its " +
    "title and time zone. Nothing changes until the owner presses Allow once on a card showing " +
    "the old and new times; the result reports what happened.",
  inputSchema: z.strictObject({ reminderId: z.uuid(), dueAt: reminderDueAt }),
  validateRawArguments: true,
} as const;

type ChangeAction = "pause" | "move";
const PREFIX: Record<ChangeAction, string> = {
  pause: REMINDER_PAUSE_PREFIX,
  move: REMINDER_MOVE_PREFIX,
};
const LABEL: Record<ChangeAction, string> = { pause: "Reminder pause", move: "Reminder move" };

type ChangeStatus =
  | "pending"
  | "superseded"
  | "claimed"
  | "paused"
  | "moved"
  | "elapsed"
  | "stale"
  | "absent"
  | "denied"
  | "failed"
  | "indeterminate";
type ReceiptStatus = Exclude<ChangeStatus, "pending" | "superseded" | "claimed">;
type ChangeReceipt = { duplicate: boolean; outcome: CommandOutcome };
type ChangeDecision =
  | { kind: "approval"; approvalId: string; outcome: ReceiptStatus | "expired" }
  | { kind: "denied"; reason: string };
export type ReminderPauseDecision = ChangeDecision;
export type ReminderMoveDecision = ChangeDecision;

/** What a settled or closed card came to, in the words of someone who cannot see it. */
const CARD_STATE = {
  superseded: "unanswered",
  claimed: "unknown",
  indeterminate: "unknown",
  paused: "done",
  moved: "done",
  denied: "declined",
  elapsed: "failed",
  stale: "failed",
  absent: "failed",
  failed: "failed",
} as const satisfies Record<Exclude<ChangeStatus, "pending">, string>;

export type ReminderCardReport = {
  action: ChangeAction;
  title: string;
  timezone: string;
  /** The new time a move asks for. */
  toDueAt?: number;
  state: "waiting" | (typeof CARD_STATE)[keyof typeof CARD_STATE];
};

type ChangeRow = {
  approval_id: string;
  session_id: string;
  owner_id: string;
  scope_key: string;
  action: ChangeAction;
  reminder_id: string;
  revision: number;
  title: string;
  kind: "once" | "recurring";
  timezone: string;
  cron: string | null;
  next_due_at: number;
  target_due_at: number | null;
  created_at: number;
  expires_at: number;
  status: ChangeStatus;
  response_command_id: string | null;
};

/** Schema 46: the pause queue as first shipped. Older ledgers still pass through it. */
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

/**
 * Schema 50: one queue of owner-approved changes to a reminder, a pause or a move, so a newer
 * proposal from the same dispatch supersedes either kind. Rebuilt in place because SQLite cannot
 * widen a CHECK; every existing row, its order and its receipt link are kept as a pause.
 */
export function migrateDaemonReminderChanges(database: Database): void {
  migrateDaemonReminderPauses(database);
  const columns = database
    .query<{ name: string }, []>("PRAGMA table_info(daemon_reminder_pauses)")
    .all();
  if (columns.some(({ name }) => name === "action")) return;
  const kept = `seq, approval_id, dispatch_id, session_id, owner_id, scope_key, reminder_id, revision,
    title, kind, timezone, cron, next_due_at, created_at, expires_at, status, response_command_id`;
  database.exec(`
    CREATE TABLE daemon_reminder_changes_v50 (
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
        CHECK (status IN ('pending', 'superseded', 'claimed', 'paused', 'moved', 'elapsed', 'stale', 'absent', 'denied', 'failed', 'indeterminate')),
      response_command_id TEXT UNIQUE,
      action TEXT NOT NULL DEFAULT 'pause' CHECK (action IN ('pause', 'move')),
      target_due_at INTEGER,
      CHECK ((action = 'move') = (target_due_at IS NOT NULL)),
      CHECK (action = 'move' OR status NOT IN ('moved', 'elapsed')),
      CHECK (action = 'pause' OR status != 'paused')
    ) STRICT;
    INSERT INTO daemon_reminder_changes_v50 (${kept}) SELECT ${kept} FROM daemon_reminder_pauses;
    DROP TABLE daemon_reminder_pauses;
    ALTER TABLE daemon_reminder_changes_v50 RENAME TO daemon_reminder_pauses;
    CREATE INDEX daemon_reminder_pauses_dispatch ON daemon_reminder_pauses (dispatch_id, seq);
    CREATE INDEX daemon_reminder_pauses_session
      ON daemon_reminder_pauses (session_id, owner_id, seq);
  `);
}

export function purgeDaemonReminderPauses(database: Database, sessionId: string): void {
  database.query("DELETE FROM daemon_reminder_pauses WHERE session_id = ?").run(sessionId);
}

export const isReminderPauseId = (id: string) => id.startsWith(REMINDER_PAUSE_PREFIX);
export const isReminderMoveId = (id: string) => id.startsWith(REMINDER_MOVE_PREFIX);

const iso = (ms: number) => new Date(ms).toISOString();
/** Instants every protocol instant can carry, so a card can always show them. */
const representable = (ms: number) => Number.isSafeInteger(ms) && ms <= LAST_REMINDER_INSTANT;

type Proposal = { action: "pause" } | { action: "move"; dueAt: number };

/**
 * Owner approval to change exactly one reminder as a card showed it. A proposal binds the
 * reminder's revision and next slot (and, for a move, its new time); the approved change applies
 * only if both still hold.
 */
class DaemonReminderChanges {
  private readonly database: Database;

  constructor(
    private readonly ledger: Ledger,
    private readonly now: () => number,
  ) {
    this.database = ledger.database;
  }

  /** Binds the reminder as it is now, replacing any open proposal from the same dispatch. */
  propose(
    scope: DaemonToolScope,
    reminderId: string,
    proposal: Proposal,
  ): { approvalId: string; expiresAt: number } | "unavailable" | "uncertain" {
    return this.database
      .transaction(() => {
        const key = daemonToolScopeKey(scope);
        const last = this.database
          .query<ChangeRow, [string]>(
            "SELECT * FROM daemon_reminder_pauses WHERE dispatch_id = ? ORDER BY seq DESC LIMIT 1",
          )
          .get(scope.dispatchId);
        if (last?.status === "claimed" || last?.status === "indeterminate") return "uncertain";
        const now = this.now();
        const reminder = this.eligible(reminderId, proposal, now);
        const target = proposal.action === "move" ? proposal.dueAt : null;
        if (last?.status === "pending") {
          if (
            reminder &&
            last.scope_key === key &&
            last.action === proposal.action &&
            last.target_due_at === target &&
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
        const approvalId = `${PREFIX[proposal.action]}${randomUUID()}`;
        // A card closes before the slot it would change, or move to, arrives: after that it can
        // only be stale.
        const expiresAt = Math.min(
          now + cardLifetime(scope, CHANGE_LIFETIME_MS),
          reminder.nextDueAt,
          target ?? Infinity,
        );
        this.database
          .query(
            `INSERT INTO daemon_reminder_pauses
              (approval_id, dispatch_id, session_id, owner_id, scope_key, action, reminder_id,
               revision, title, kind, timezone, cron, next_due_at, target_due_at, created_at,
               expires_at, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
          )
          .run(
            approvalId,
            scope.dispatchId,
            scope.sessionId,
            cardHolder(scope),
            key,
            proposal.action,
            reminderId,
            reminder.revision,
            reminder.title,
            reminder.kind,
            reminder.timezone,
            reminder.cron ?? null,
            reminder.nextDueAt,
            target,
            reminder.createdAt,
            expiresAt,
          );
        return { approvalId, expiresAt };
      })
      .immediate();
  }

  /**
   * The latest change in the owner's generation, if it is `action`: pending only on the exact
   * scope and connection that proposed it and before its deadline, otherwise its settled outcome.
   */
  current(
    owner: DaemonToolOwner,
    scope: DaemonToolScope | undefined,
    action: ChangeAction,
  ):
    | { state: "pending"; row: ChangeRow; taskId: string; sameTitleCount: number }
    | { state: "resolved"; row: ChangeRow; outcome: ReceiptStatus }
    | null {
    const row = this.database
      .query<ChangeRow & { receipt_state: string | null }, [string, string]>(`
        SELECT change.*, receipt.state AS receipt_state
        FROM daemon_reminder_pauses change
        LEFT JOIN command_receipts receipt ON receipt.command_id = change.response_command_id
        WHERE change.session_id = ? AND change.owner_id = ?
        ORDER BY change.seq DESC LIMIT 1
      `)
      .get(owner.sessionId, cardHolder(owner));
    if (!row || row.action !== action || row.status === "superseded") return null;
    if (row.status === "pending") {
      const now = this.now();
      if (
        !scope ||
        row.scope_key !== daemonToolScopeKey(scope) ||
        row.expires_at <= now ||
        row.next_due_at <= now ||
        (row.target_due_at !== null && row.target_due_at <= now)
      )
        return null;
      const sameTitleCount = this.ledger.reminders.pausableReminder(
        row.reminder_id,
        now,
      )?.sameTitleCount;
      if (sameTitleCount === undefined) return null;
      return { state: "pending", row, taskId: scope.taskId, sameTitleCount };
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
      row,
      outcome:
        row.receipt_state === "indeterminate" || row.status === "claimed"
          ? "indeterminate"
          : (row.status as ReceiptStatus),
    };
  }

  /**
   * Applies the owner's answer once. The claim and receipt reservation commit first; the change
   * and its receipt then commit together, so a crash can never make the approval reusable.
   */
  respond(
    command: DaemonApprovalCommand,
    currentScope: () => DaemonToolScope | undefined,
    action: ChangeAction,
  ): ChangeReceipt {
    const label = LABEL[action];
    if (this.database.inTransaction) throw new Error(`${label} requires its own claim transaction`);
    const authenticatedScope = () => {
      const scope = currentScope();
      if (
        !scope ||
        command.sessionId !== scope.sessionId ||
        command.taskId !== scope.taskId ||
        command.connectionEpoch !== scope.connectionEpoch
      )
        throw new Error(`${label} is outside the current task or owner`);
      return daemonToolScopeKey(scope);
    };
    const admitted = this.database
      .transaction((): ChangeRow | ChangeReceipt => {
        const key = authenticatedScope();
        const row = this.change(command.payload.approvalId, action);
        if (!row || row.scope_key !== key || row.status === "superseded")
          throw new Error(`${label} is stale or unavailable`);
        if (row.status !== "pending") return this.receiptFor(command, row);
        if (row.expires_at <= this.now()) throw new Error(`${label} expired`);
        if (this.ledger.commandResult(command))
          throw new Error(`${label} command ID was already used`);
        const claim = this.database
          .query(
            `UPDATE daemon_reminder_pauses SET status = 'claimed', response_command_id = ?
              WHERE approval_id = ? AND status = 'pending'`,
          )
          .run(command.commandId, row.approval_id);
        if (claim.changes !== 1) throw new Error(`${label} claim changed`);
        this.ledger.reserveDaemonApprovalReceipt(command);
        return row;
      })
      .immediate();
    if ("outcome" in admitted) return admitted;

    let revisionBefore: number | null | undefined;
    const execute = this.database.transaction((): ChangeReceipt => {
      const finish = (status: ReceiptStatus) => this.finish(command, admitted, status);
      if (authenticatedScope() !== admitted.scope_key) return finish("failed");
      if (command.payload.decision === "deny") return finish("denied");
      revisionBefore = this.revisionOf(admitted.reminder_id);
      const bound = { revision: admitted.revision, nextDueAt: admitted.next_due_at };
      try {
        // A fresh clock reading: a slot that came due while the card was open is never changed.
        return this.database.transaction(() =>
          finish(
            admitted.action === "move"
              ? this.ledger.reminders.rescheduleBound(
                  admitted.reminder_id,
                  bound,
                  admitted.target_due_at!,
                  this.now(),
                )
              : this.ledger.reminders.pauseBound(admitted.reminder_id, bound, this.now()),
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
      return this.reconcile(command, action, revisionBefore);
    }
  }

  /** The card behind `approvalId` as it stands now. */
  report(approvalId: string, action: ChangeAction): ReminderCardReport | undefined {
    const row = this.change(approvalId, action);
    if (!row) return;
    const open = row.expires_at > this.now() ? "waiting" : "unanswered";
    return {
      action,
      title: row.title,
      timezone: row.timezone,
      ...(row.target_due_at !== null && { toDueAt: row.target_due_at }),
      state: row.status === "pending" ? open : CARD_STATE[row.status],
    };
  }

  /** Waits for the owner's durable answer; a run that ends or loses its owner withdraws the card. */
  async awaitDecision(
    approvalId: string,
    action: ChangeAction,
    { signal, isCurrent }: { signal?: AbortSignal; isCurrent: () => boolean },
  ): Promise<ChangeDecision> {
    const inactive = { kind: "denied", reason: "Tool binding is no longer active" } as const;
    for (;;) {
      if (signal?.aborted || !isCurrent()) {
        this.withdraw(approvalId, action);
        return inactive;
      }
      const row = this.change(approvalId, action);
      if (!row || row.status === "superseded")
        return { kind: "denied", reason: `${LABEL[action]} is stale or unavailable` };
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

  lookup(
    command: DaemonApprovalCommand,
    owner: DaemonToolOwner,
    action: ChangeAction,
  ): ChangeReceipt {
    const row = this.change(command.payload.approvalId, action);
    if (
      !row ||
      row.status === "superseded" ||
      row.session_id !== owner.sessionId ||
      row.session_id !== command.sessionId ||
      row.owner_id !== cardHolder(owner)
    )
      throw new Error(`${LABEL[action]} is stale or unavailable`);
    return this.receiptFor(command, row);
  }

  /** The reminder as a card for `proposal` would show it, or null when it may not be offered. */
  private eligible(reminderId: string, proposal: Proposal, now: number) {
    const reminder = this.ledger.reminders.pausableReminder(reminderId, now);
    if (!reminder || proposal.action === "pause") return reminder;
    const { dueAt } = proposal;
    if (
      reminder.kind !== "once" ||
      !displayableTitle(reminder.title) ||
      !namedZone(reminder.timezone) ||
      !representable(reminder.nextDueAt) ||
      !representable(dueAt) ||
      dueAt <= now ||
      dueAt === reminder.nextDueAt
    )
      return null;
    return reminder;
  }

  /** Closes an unanswered card for good. A claimed or settled answer keeps its result and receipt. */
  private withdraw(approvalId: string, action: ChangeAction): void {
    this.database
      .query(
        `UPDATE daemon_reminder_pauses SET status = 'superseded'
          WHERE approval_id = ? AND action = ? AND status = 'pending'`,
      )
      .run(approvalId, action);
  }

  private receiptFor(command: DaemonApprovalCommand, row: ChangeRow): ChangeReceipt {
    const label = LABEL[row.action];
    if (row.status === "pending") throw new Error(`${label} has no committed receipt`);
    if (row.response_command_id !== command.commandId)
      throw new Error(`${label} was already consumed`);
    const receipt = this.ledger.commandResult(command);
    if (!receipt) throw new Error(`${label} has no committed receipt`);
    return { duplicate: true, outcome: receipt.outcome };
  }

  /** The change behind `approvalId`, only if it is the kind its caller handles. */
  private change(approvalId: string, action: ChangeAction): ChangeRow | null {
    if (!approvalId.startsWith(PREFIX[action])) return null;
    const row = this.database
      .query<ChangeRow, [string]>("SELECT * FROM daemon_reminder_pauses WHERE approval_id = ?")
      .get(approvalId);
    return row?.action === action ? row : null;
  }

  private revisionOf(reminderId: string): number | null {
    return (
      this.database
        .query<{ revision: number }, [string]>("SELECT revision FROM routines WHERE routine_id = ?")
        .get(reminderId)?.revision ?? null
    );
  }

  private finish(
    command: DaemonApprovalCommand,
    row: ChangeRow,
    status: ReceiptStatus,
  ): ChangeReceipt {
    const result = this.database
      .query(
        `UPDATE daemon_reminder_pauses SET status = ?
          WHERE approval_id = ? AND status = 'claimed' AND response_command_id = ?`,
      )
      .run(status, row.approval_id, command.commandId);
    if (result.changes !== 1) throw new Error(`${LABEL[row.action]} claim changed`);
    const applied = row.action === "move" ? "moved" : "paused";
    const outcome: CommandOutcome = {
      status:
        status === "indeterminate"
          ? "indeterminate"
          : status === applied || status === "denied"
            ? "succeeded"
            : "failed",
      eventRefs: [],
    };
    this.ledger.completeDaemonApprovalReceipt(command, outcome);
    return { duplicate: false, outcome };
  }

  /**
   * After the effect transaction failed: settle from what the reminder shows, never retry. Only an
   * unchanged revision proves nothing was applied, since both changes bump it and delivery never
   * does; anything else is unknown, never presumed to have succeeded.
   */
  private reconcile(
    command: DaemonApprovalCommand,
    action: ChangeAction,
    revisionBefore: number | null | undefined,
  ): ChangeReceipt {
    const uncertain: ChangeReceipt = {
      duplicate: false,
      outcome: { status: "indeterminate", eventRefs: [] },
    };
    try {
      if (this.database.inTransaction) return uncertain;
      return this.database
        .transaction((): ChangeReceipt => {
          const row = this.change(command.payload.approvalId, action);
          if (!row || row.response_command_id !== command.commandId) return uncertain;
          if (row.status !== "claimed")
            return { ...this.receiptFor(command, row), duplicate: false };
          const unchanged =
            revisionBefore === undefined || this.revisionOf(row.reminder_id) === revisionBefore;
          return this.finish(command, row, unchanged ? "failed" : "indeterminate");
        })
        .immediate();
    } catch {
      return uncertain;
    }
  }
}

/**
 * Owner approval to pause exactly one reminder as a card showed it. The proposal binds the
 * reminder's revision and next slot, and the approved pause applies only if both still hold.
 */
export class DaemonReminderPauses {
  private readonly changes: DaemonReminderChanges;

  constructor(ledger: Ledger, now: () => number = Date.now) {
    this.changes = new DaemonReminderChanges(ledger, now);
  }

  propose(scope: DaemonToolScope, reminderId: string) {
    return this.changes.propose(scope, reminderId, { action: "pause" });
  }

  currentCard(owner: DaemonToolOwner, scope: DaemonToolScope | undefined): ReminderPause | null {
    const card = this.changes.current(owner, scope, "pause");
    if (!card) return null;
    const { row } = card;
    if (card.state === "resolved")
      return {
        state: "resolved",
        approvalId: row.approval_id,
        outcome: card.outcome as Extract<ReminderPause, { state: "resolved" }>["outcome"],
      };
    return {
      state: "pending",
      approvalId: row.approval_id,
      taskId: card.taskId,
      reminderId: row.reminder_id,
      title: row.title,
      kind: row.kind,
      timezone: row.timezone,
      ...(row.cron === null ? {} : { cron: row.cron }),
      nextDueAt: iso(row.next_due_at),
      createdAt: iso(row.created_at),
      sameTitleCount: card.sameTitleCount,
      expiresAt: row.expires_at,
    };
  }

  respond(command: DaemonApprovalCommand, currentScope: () => DaemonToolScope | undefined) {
    return this.changes.respond(command, currentScope, "pause");
  }

  report(approvalId: string) {
    return this.changes.report(approvalId, "pause");
  }

  awaitDecision(
    approvalId: string,
    options: { signal?: AbortSignal; isCurrent: () => boolean },
  ): Promise<ReminderPauseDecision> {
    return this.changes.awaitDecision(approvalId, "pause", options);
  }

  lookup(command: DaemonApprovalCommand, owner: DaemonToolOwner) {
    return this.changes.lookup(command, owner, "pause");
  }
}

/**
 * Owner approval to move exactly one unfired one-off reminder to a new instant in its own zone,
 * as a card showed both times. It shares the pause queue, so either supersedes the other.
 */
export class DaemonReminderMoves {
  private readonly changes: DaemonReminderChanges;

  constructor(ledger: Ledger, now: () => number = Date.now) {
    this.changes = new DaemonReminderChanges(ledger, now);
  }

  propose(scope: DaemonToolScope, reminderId: string, dueAt: number) {
    return this.changes.propose(scope, reminderId, { action: "move", dueAt });
  }

  currentCard(owner: DaemonToolOwner, scope: DaemonToolScope | undefined): ReminderMoveCard | null {
    const card = this.changes.current(owner, scope, "move");
    if (!card) return null;
    const { row } = card;
    if (card.state === "resolved")
      return {
        state: "resolved",
        approvalId: row.approval_id,
        outcome: card.outcome as Extract<ReminderMoveCard, { state: "resolved" }>["outcome"],
      };
    return {
      state: "pending",
      approvalId: row.approval_id,
      taskId: card.taskId,
      reminderId: row.reminder_id,
      title: row.title,
      timezone: row.timezone,
      fromDueAt: iso(row.next_due_at),
      toDueAt: iso(row.target_due_at!),
      createdAt: iso(row.created_at),
      sameTitleCount: card.sameTitleCount,
      expiresAt: row.expires_at,
    };
  }

  respond(command: DaemonApprovalCommand, currentScope: () => DaemonToolScope | undefined) {
    return this.changes.respond(command, currentScope, "move");
  }

  report(approvalId: string) {
    return this.changes.report(approvalId, "move");
  }

  awaitDecision(
    approvalId: string,
    options: { signal?: AbortSignal; isCurrent: () => boolean },
  ): Promise<ReminderMoveDecision> {
    return this.changes.awaitDecision(approvalId, "move", options);
  }

  lookup(command: DaemonApprovalCommand, owner: DaemonToolOwner) {
    return this.changes.lookup(command, owner, "move");
  }
}
