import type { Database } from "bun:sqlite";
import type { ReminderCreateCard } from "@overseer/protocol";
import { randomUUID } from "node:crypto";
import { z } from "zod";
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

const CREATE_LIFETIME_MS = 2 * 60 * 1_000;
const DECISION_POLL_MS = 100;

export const REMINDER_CREATE_PREFIX = "daemon:reminder-create:";

/**
 * Text a card would render invisibly, reorder or garble: controls, line separators, lone
 * surrogates, private-use and unassigned code points, blank fillers, and format characters
 * other than the joiners emoji and some scripts need.
 */
const HIDDEN_TEXT =
  /[\p{Cc}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\u034F\u115F\u1160\u3164\uFFA0]|(?![\u200C\u200D])\p{Cf}/u;

/** Something that draws: joiners and variation selectors alone render as an empty title. */
const VISIBLE_TEXT = /[^\s\p{Default_Ignorable_Code_Point}]/u;

/** A named IANA zone exactly as the runtime resolves it, never an offset or a rewritten alias. */
export function namedZone(zone: string) {
  if (!/^(?:UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(zone)) return false;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone === zone;
  } catch {
    return false;
  }
}

/**
 * A calendar-valid instant with an explicit offset, at most millisecond precision, so the
 * stored instant is exactly the one requested: nothing is normalized or rounded.
 */
export const reminderDueAt = z.iso
  .datetime({ offset: true })
  .refine(
    (dueAt) => /:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(dueAt),
    "dueAt must have at most millisecond precision",
  )
  .refine(
    (dueAt) => Date.parse(dueAt) <= LAST_REMINDER_INSTANT,
    "dueAt must be no later than year 9999",
  );

/** The exact reminder a card shows or a voice call saves. */
export const createReminderInput = z.strictObject({
  title: z
    .string()
    .min(1)
    .max(500)
    // The store counts UTF-16 units, so astral characters count twice there.
    .refine((title) => title.length <= 500, "title must be at most 500 UTF-16 code units")
    .refine((title) => title === title.trim(), "title must not start or end with spaces")
    .refine((title) => VISIBLE_TEXT.test(title), "title must contain visible text")
    .refine(
      (title) => !HIDDEN_TEXT.test(title),
      "title must not contain hidden control or formatting characters",
    ),
  dueAt: reminderDueAt,
  timezone: z.string().refine(namedZone, "timezone must be a named IANA time zone"),
});

/** Whether a stored title, however it was created, can be shown exactly on a card. */
export const displayableTitle = (title: string) =>
  createReminderInput.shape.title.safeParse(title).success;

/** Offered only to a desktop Brain owner whose client shows reminder create cards. */
export const createReminderTool = {
  name: "create_reminder",
  description:
    "Ask the owner to create one one-off reminder. Give the exact title, the instant it fires as " +
    "ISO 8601 with an explicit offset, and the owner's IANA time zone. Nothing is created until " +
    "the owner presses Allow once on a card showing that title, time and zone; the result reports " +
    "what happened.",
  inputSchema: createReminderInput,
  validateRawArguments: true,
} as const;

type CreateStatus =
  | "pending"
  | "superseded"
  | "claimed"
  | "created"
  | "elapsed"
  | "denied"
  | "failed"
  | "indeterminate";
type ReceiptStatus = Exclude<CreateStatus, "pending" | "superseded" | "claimed">;
type CreateReceipt = { duplicate: boolean; outcome: CommandOutcome };
export type ReminderCreateDecision =
  | { kind: "approval"; approvalId: string; outcome: ReceiptStatus | "expired" }
  | { kind: "denied"; reason: string };

type CreateRow = {
  approval_id: string;
  session_id: string;
  owner_id: string;
  scope_key: string;
  title: string;
  run_at: number;
  timezone: string;
  expires_at: number;
  status: CreateStatus;
  response_command_id: string | null;
  reminder_id: string | null;
};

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

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Owner approval to create exactly one one-off reminder as a card showed it: its title, instant
 * and zone. The approval itself is the reminder's request ID, so it can create at most once.
 */
export class DaemonReminderCreates {
  private readonly database: Database;

  constructor(
    private readonly ledger: Ledger,
    private readonly now: () => number = Date.now,
  ) {
    this.database = ledger.database;
  }

  /**
   * Shows the reminder for approval, replacing any open proposal from the same dispatch. The card
   * lasts two minutes, or until the reminder's own time if that comes first. If the owner already
   * allowed or denied the same one among `standing`, their answer stands and that is returned.
   */
  propose(
    scope: DaemonToolScope,
    input: z.infer<typeof createReminderInput>,
    standing: readonly string[] = [],
  ): { approvalId: string; expiresAt: number } | "elapsed" | "uncertain" {
    const runAt = Date.parse(input.dueAt);
    return this.database
      .transaction(() => {
        const key = daemonToolScopeKey(scope);
        const last = this.database
          .query<CreateRow, [string]>(
            "SELECT * FROM daemon_reminder_creates WHERE dispatch_id = ? ORDER BY seq DESC LIMIT 1",
          )
          .get(scope.dispatchId);
        if (last?.status === "claimed" || last?.status === "indeterminate") return "uncertain";
        const answered = this.database
          .query<CreateRow, [string, string, number]>(
            `SELECT * FROM daemon_reminder_creates
             WHERE approval_id IN (SELECT value FROM json_each(?)) AND title = ? AND run_at = ?
               AND status IN ('created', 'denied') ORDER BY seq DESC LIMIT 1`,
          )
          .get(JSON.stringify(standing), input.title, runAt);
        if (answered) return { approvalId: answered.approval_id, expiresAt: answered.expires_at };
        const now = this.now();
        if (last?.status === "pending") {
          if (
            last.scope_key === key &&
            last.title === input.title &&
            last.run_at === runAt &&
            last.timezone === input.timezone &&
            last.expires_at > now
          )
            return { approvalId: last.approval_id, expiresAt: last.expires_at };
          this.database
            .query("UPDATE daemon_reminder_creates SET status = 'superseded' WHERE approval_id = ?")
            .run(last.approval_id);
        }
        if (runAt <= now) return "elapsed";
        const approvalId = `${REMINDER_CREATE_PREFIX}${randomUUID()}`;
        const expiresAt = Math.min(now + cardLifetime(scope, CREATE_LIFETIME_MS), runAt);
        this.database
          .query(
            `INSERT INTO daemon_reminder_creates
              (approval_id, dispatch_id, session_id, owner_id, scope_key, title, run_at, timezone,
               created_at, expires_at, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
          )
          .run(
            approvalId,
            scope.dispatchId,
            scope.sessionId,
            cardHolder(scope),
            key,
            input.title,
            runAt,
            input.timezone,
            now,
            expiresAt,
          );
        return { approvalId, expiresAt };
      })
      .immediate();
  }

  /**
   * The card for the owner's current task: a pending proposal only on the exact scope and
   * connection that made it, otherwise the settled outcome of the latest one in this generation.
   */
  currentCard(
    owner: DaemonToolOwner,
    scope: DaemonToolScope | undefined,
  ): ReminderCreateCard | null {
    const row = this.database
      .query<CreateRow & { receipt_state: string | null }, [string, string]>(`
        SELECT proposal.*, receipt.state AS receipt_state
        FROM daemon_reminder_creates proposal
        LEFT JOIN command_receipts receipt ON receipt.command_id = proposal.response_command_id
        WHERE proposal.session_id = ? AND proposal.owner_id = ?
        ORDER BY proposal.seq DESC LIMIT 1
      `)
      .get(owner.sessionId, cardHolder(owner));
    if (!row || row.status === "superseded") return null;
    if (row.status === "pending") {
      if (!scope || row.scope_key !== daemonToolScopeKey(scope) || row.expires_at <= this.now())
        return null;
      return {
        state: "pending",
        approvalId: row.approval_id,
        taskId: scope.taskId,
        title: row.title,
        dueAt: iso(row.run_at),
        timezone: row.timezone,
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
   * Applies the owner's answer once. The claim and receipt reservation commit first; the reminder
   * and its receipt then commit together, so a crash can never make the approval reusable.
   */
  respond(
    command: DaemonApprovalCommand,
    currentScope: () => DaemonToolScope | undefined,
  ): CreateReceipt {
    if (this.database.inTransaction)
      throw new Error("Reminder create requires its own claim transaction");
    const authenticatedScope = () => {
      const scope = currentScope();
      if (
        !scope ||
        command.sessionId !== scope.sessionId ||
        command.taskId !== scope.taskId ||
        command.connectionEpoch !== scope.connectionEpoch
      )
        throw new Error("Reminder create is outside the current task or owner");
      return daemonToolScopeKey(scope);
    };
    const admitted = this.database
      .transaction((): CreateRow | CreateReceipt => {
        const key = authenticatedScope();
        const row = this.proposal(command.payload.approvalId);
        if (!row || row.scope_key !== key || row.status === "superseded")
          throw new Error("Reminder create is stale or unavailable");
        if (row.status !== "pending") return this.receiptFor(command, row);
        if (row.expires_at <= this.now()) throw new Error("Reminder create expired");
        if (this.ledger.commandResult(command))
          throw new Error("Reminder create command ID was already used");
        const claim = this.database
          .query(
            `UPDATE daemon_reminder_creates SET status = 'claimed', response_command_id = ?
              WHERE approval_id = ? AND status = 'pending'`,
          )
          .run(command.commandId, row.approval_id);
        if (claim.changes !== 1) throw new Error("Reminder create claim changed");
        this.ledger.reserveDaemonApprovalReceipt(command);
        return row;
      })
      .immediate();
    if ("outcome" in admitted) return admitted;

    const execute = this.database.transaction((): CreateReceipt => {
      const finish = (status: ReceiptStatus, reminderId?: string) =>
        this.finish(command, status, reminderId);
      if (authenticatedScope() !== admitted.scope_key) return finish("failed");
      if (command.payload.decision === "deny") return finish("denied");
      try {
        // A fresh clock reading: a time that passed while the card was open creates nothing.
        return this.database.transaction(() => {
          const created = this.ledger.reminders.createBound(
            {
              title: admitted.title,
              runAt: admitted.run_at,
              timezone: admitted.timezone,
              requestId: admitted.approval_id,
            },
            this.now(),
          );
          return created.status === "created"
            ? finish("created", created.reminderId)
            : finish(created.status === "elapsed" ? "elapsed" : "failed");
        })();
      } catch {
        // A rolled-back savepoint creates nothing and allows a terminal failure.
        return finish("failed");
      }
    });
    try {
      return execute.immediate();
    } catch {
      return this.reconcile(command);
    }
  }

  /** Waits for the owner's durable answer; a run that ends or loses its owner withdraws the card. */
  async awaitDecision(
    approvalId: string,
    { signal, isCurrent }: { signal?: AbortSignal; isCurrent: () => boolean },
  ): Promise<ReminderCreateDecision> {
    const inactive = { kind: "denied", reason: "Tool binding is no longer active" } as const;
    for (;;) {
      if (signal?.aborted || !isCurrent()) {
        this.withdraw(approvalId);
        return inactive;
      }
      const row = this.proposal(approvalId);
      if (!row || row.status === "superseded")
        return { kind: "denied", reason: "Reminder create is stale or unavailable" };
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

  lookup(command: DaemonApprovalCommand, owner: DaemonToolOwner): CreateReceipt {
    const row = this.proposal(command.payload.approvalId);
    if (
      !row ||
      row.status === "superseded" ||
      row.session_id !== owner.sessionId ||
      row.session_id !== command.sessionId ||
      row.owner_id !== cardHolder(owner)
    )
      throw new Error("Reminder create is stale or unavailable");
    return this.receiptFor(command, row);
  }

  /** Closes an unanswered card for good. A claimed or settled answer keeps its result and receipt. */
  private withdraw(approvalId: string): void {
    this.database
      .query(
        "UPDATE daemon_reminder_creates SET status = 'superseded' WHERE approval_id = ? AND status = 'pending'",
      )
      .run(approvalId);
  }

  private receiptFor(command: DaemonApprovalCommand, row: CreateRow): CreateReceipt {
    if (row.status === "pending") throw new Error("Reminder create has no committed receipt");
    if (row.response_command_id !== command.commandId)
      throw new Error("Reminder create was already consumed");
    const receipt = this.ledger.commandResult(command);
    if (!receipt) throw new Error("Reminder create has no committed receipt");
    return { duplicate: true, outcome: receipt.outcome };
  }

  private proposal(approvalId: string): CreateRow | null {
    return this.database
      .query<CreateRow, [string]>("SELECT * FROM daemon_reminder_creates WHERE approval_id = ?")
      .get(approvalId);
  }

  private finish(
    command: DaemonApprovalCommand,
    status: ReceiptStatus,
    reminderId?: string,
  ): CreateReceipt {
    const result = this.database
      .query(
        `UPDATE daemon_reminder_creates SET status = ?, reminder_id = ?
          WHERE approval_id = ? AND status = 'claimed' AND response_command_id = ?`,
      )
      .run(status, reminderId ?? null, command.payload.approvalId, command.commandId);
    if (result.changes !== 1) throw new Error("Reminder create claim changed");
    const outcome: CommandOutcome = {
      status:
        status === "indeterminate"
          ? "indeterminate"
          : status === "created" || status === "denied"
            ? "succeeded"
            : "failed",
      eventRefs: [],
    };
    this.ledger.completeDaemonApprovalReceipt(command, outcome);
    return { duplicate: false, outcome };
  }

  /**
   * After the effect transaction failed: settle from what the store shows, never retry. A
   * reminder carrying this approval's request ID is reported unknown, never as created.
   */
  private reconcile(command: DaemonApprovalCommand): CreateReceipt {
    const uncertain: CreateReceipt = {
      duplicate: false,
      outcome: { status: "indeterminate", eventRefs: [] },
    };
    try {
      if (this.database.inTransaction) return uncertain;
      return this.database
        .transaction((): CreateReceipt => {
          const row = this.proposal(command.payload.approvalId);
          if (!row || row.response_command_id !== command.commandId) return uncertain;
          if (row.status !== "claimed")
            return { ...this.receiptFor(command, row), duplicate: false };
          const exists = this.database
            .query("SELECT 1 FROM routines WHERE client_request_id = ?")
            .get(row.approval_id);
          return this.finish(command, exists ? "indeterminate" : "failed");
        })
        .immediate();
    } catch {
      return uncertain;
    }
  }
}
