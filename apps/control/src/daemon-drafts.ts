import { cardRefusals } from "./card-reasons.ts";
import { cardLanguage } from "./card-language.ts";
import type { Database } from "bun:sqlite";
import {
  draftCardControlMessageSchema,
  draftMessageSchema,
  type CommandEnvelope,
  type DraftCard,
  type DraftMessage,
} from "@overseer/protocol";
import { createHash, randomUUID } from "node:crypto";
import { sharedWaiterRegistry, waitForChange, type WaiterRegistry } from "./approval-waiters.ts";
import {
  cardHolder,
  cardLifetime,
  daemonToolScopeKey,
  type DaemonToolOwner,
  type DaemonToolScope,
} from "./daemon-tool-approvals.ts";
import type { CommandOutcome, Ledger } from "./ledger.ts";

const DRAFT_LIFETIME_MS = 10 * 60 * 1_000;
/** How long the model waits on a send still in flight before hearing that it's unknown. */
const SEND_WAIT_MS = 30 * 1_000;

export type DraftRespondCommand = Extract<CommandEnvelope, { type: "DraftRespond" }>;
export type DraftEditCommand = Extract<CommandEnvelope, { type: "DraftEdit" }>;

/** What a transport receives: exactly the revision the owner approved. */
export type DraftDelivery = DraftMessage & { channel: string; draftId: string; revision: number };

/**
 * Delivers one approved revision. A returned rejection means nothing was sent; a throw means the
 * outcome is unknown, so the revision is settled indeterminate and never retried.
 */
export interface DraftTransport {
  readonly channel: string;
  send(
    delivery: DraftDelivery,
    idempotencyKey: string,
  ): Promise<{ status: "sent"; messageRef: string } | { status: "rejected"; reason: string }>;
}

export interface DraftRevision {
  draftId: string;
  revision: number;
  revisionHash: string;
  expiresAt: number;
}

type DraftStatus =
  | "pending"
  | "superseded"
  | "claimed"
  | "sent"
  | "cancelled"
  | "failed"
  | "indeterminate";
type TerminalStatus = Exclude<DraftStatus, "pending" | "superseded" | "claimed">;
type DraftReceipt = { duplicate: boolean; outcome: CommandOutcome };
export type DraftDecision =
  | {
      kind: "draft";
      draftId: string;
      revision: number;
      outcome: TerminalStatus | "expired";
    }
  | { kind: "denied"; reason: string };

type DraftRow = {
  draft_id: string;
  revision: number;
  revision_hash: string;
  session_id: string;
  owner_id: string;
  scope_key: string;
  channel: string;
  recipient_name: string;
  recipient_address: string;
  subject: string | null;
  body: string;
  expires_at: number;
  status: DraftStatus;
  response_command_id: string | null;
};

export function migrateDaemonDrafts(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS daemon_drafts (
      seq INTEGER PRIMARY KEY,
      draft_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      revision_hash TEXT NOT NULL,
      dispatch_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      channel TEXT NOT NULL,
      recipient_name TEXT NOT NULL,
      recipient_address TEXT NOT NULL,
      subject TEXT,
      body TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('pending', 'superseded', 'claimed', 'sent', 'cancelled', 'failed', 'indeterminate')),
      response_command_id TEXT UNIQUE,
      message_ref TEXT,
      UNIQUE (draft_id, revision)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS daemon_drafts_dispatch ON daemon_drafts (dispatch_id, seq);
    CREATE INDEX IF NOT EXISTS daemon_drafts_session ON daemon_drafts (session_id, owner_id, seq);
  `);
}

export function purgeDaemonDrafts(database: Database, sessionId: string): void {
  database.query("DELETE FROM daemon_drafts WHERE session_id = ?").run(sessionId);
}

/** Identifies one exact message: any change to what would be sent changes the hash. */
export function draftRevisionHash(channel: string, message: DraftMessage): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        channel,
        message.recipient.name,
        message.recipient.address,
        message.subject ?? null,
        message.body,
      ]),
    )
    .digest("hex");
}

function messageOf(row: DraftRow): DraftMessage {
  return {
    recipient: { name: row.recipient_name, address: row.recipient_address },
    ...(row.subject === null ? {} : { subject: row.subject }),
    body: row.body,
  };
}

function revisionOf(row: DraftRow): DraftRevision {
  return {
    draftId: row.draft_id,
    revision: row.revision,
    revisionHash: row.revision_hash,
    expiresAt: row.expires_at,
  };
}

// Older revisions can have a matching hash while containing fields a current card cannot show.
function reviewedCard(row: DraftRow, taskId: string) {
  const message = messageOf(row);
  if (draftRevisionHash(row.channel, message) !== row.revision_hash) return null;
  const card = draftCardControlMessageSchema.shape.draft.safeParse({
    state: "pending",
    ...revisionOf(row),
    taskId,
    channel: row.channel,
    ...message,
  });
  return card.success ? card.data : null;
}

/**
 * Wakes waiters on the drafts of one ledger connection. Call it after changing what a waiter checks
 * outside this class: the run's owner, or the clock in a test.
 */
export function notifyDaemonDraftsChanged(database: Database, draftId?: string): void {
  const waiters = sharedWaiterRegistry(database, "daemon-drafts");
  if (draftId === undefined) waiters.notifyAll();
  else waiters.notify(draftId);
}

export class DaemonDrafts {
  private readonly database: Database;
  /** Claims whose transport call is still running in this process, with when each began. */
  private readonly sending = new Map<string, number>();
  /** Shared by every instance on this connection, so any instance's commit wakes every waiter. */
  private readonly waiters: WaiterRegistry;

  constructor(
    private readonly ledger: Ledger,
    private readonly transport: DraftTransport | undefined,
    private readonly now: () => number = Date.now,
  ) {
    this.database = ledger.database;
    this.waiters = sharedWaiterRegistry(this.database, "daemon-drafts");
  }

  /** Wakes waiters on one draft, or on all of them, to re-read their state now. */
  notifyChanged(draftId?: string): void {
    notifyDaemonDraftsChanged(this.database, draftId);
  }

  get available(): boolean {
    return this.transport !== undefined;
  }

  /**
   * Records revision 1 of a new draft, replacing any open draft from the same dispatch. If the
   * owner already sent or cancelled the same one among `standing`, also after changing it, their
   * answer stands and that draft is returned.
   */
  propose(
    scope: DaemonToolScope,
    message: DraftMessage,
    standing: readonly string[] = [],
  ): DraftRevision | "uncertain" {
    const transport = this.transport;
    if (!transport) throw new Error("No draft transport is configured");
    message = draftMessageSchema.parse(message);
    let superseded: string | undefined;
    const proposed = this.database
      .transaction((): DraftRevision | "uncertain" => {
        superseded = undefined;
        const key = daemonToolScopeKey(scope);
        const hash = draftRevisionHash(transport.channel, message);
        const last = this.database
          .query<DraftRow, [string]>(
            "SELECT * FROM daemon_drafts WHERE dispatch_id = ? ORDER BY seq DESC LIMIT 1",
          )
          .get(scope.dispatchId);
        if (last?.status === "claimed" || last?.status === "indeterminate") return "uncertain";
        const answered = this.database
          .query<DraftRow, [string, string]>(
            `SELECT answered.* FROM daemon_drafts answered
             JOIN daemon_drafts asked ON asked.draft_id = answered.draft_id
             WHERE asked.draft_id IN (SELECT value FROM json_each(?)) AND asked.revision_hash = ?
               AND answered.status IN ('sent', 'cancelled')
             ORDER BY answered.seq DESC LIMIT 1`,
          )
          .get(JSON.stringify(standing), hash);
        if (answered) return revisionOf(answered);
        const now = this.now();
        if (last?.status === "pending") {
          if (last.scope_key === key && last.revision_hash === hash && last.expires_at > now)
            return revisionOf(last);
          this.supersede(last);
          superseded = last.draft_id;
        }
        const draftId = `daemon:draft:${randomUUID()}`;
        const expiresAt = now + cardLifetime(scope, DRAFT_LIFETIME_MS);
        this.insertRevision(scope, key, draftId, 1, transport.channel, message, hash, expiresAt);
        return { draftId, revision: 1, revisionHash: hash, expiresAt };
      })
      .immediate();
    if (superseded !== undefined) this.waiters.notify(superseded);
    return proposed;
  }

  currentCard(owner: DaemonToolOwner, scope: DaemonToolScope | undefined): DraftCard | null {
    const row = this.database
      .query<DraftRow & { receipt_state: string | null }, [string, string]>(`
        SELECT draft.*, receipt.state AS receipt_state
        FROM daemon_drafts draft
        LEFT JOIN command_receipts receipt ON receipt.command_id = draft.response_command_id
        WHERE draft.session_id = ? AND draft.owner_id = ?
        ORDER BY draft.seq DESC LIMIT 1
      `)
      .get(owner.sessionId, cardHolder(owner));
    if (!row || row.status === "superseded") return null;
    if (row.status === "pending") {
      if (!scope || row.scope_key !== daemonToolScopeKey(scope) || row.expires_at <= this.now())
        return null;
      return this.transport?.channel === row.channel ? reviewedCard(row, scope.taskId) : null;
    }
    if (!row.receipt_state) return null;
    const [, , , threadGeneration] = JSON.parse(row.scope_key) as [string, string, string, number];
    if (!this.ledger.isCurrentGeneration(owner.sessionId, threadGeneration)) return null;
    return {
      state: "resolved",
      draftId: row.draft_id,
      revision: row.revision,
      outcome:
        row.receipt_state === "indeterminate" || row.status === "claimed"
          ? "indeterminate"
          : row.status,
    };
  }

  /** Replace the subject and body of the displayed revision with the owner's edit. */
  edit(command: DraftEditCommand, currentScope: () => DaemonToolScope | undefined): DraftReceipt {
    const { draftId, baseRevision, revisionHash, subject, body } = command.payload;
    let edited = false;
    const receipt = this.database
      .transaction((): DraftReceipt => {
        edited = false;
        const scope = this.authenticate(command, currentScope);
        const key = daemonToolScopeKey(scope);
        const base = this.revision(draftId, baseRevision);
        if (!base || base.scope_key !== key)
          throw new Error(cardRefusals.stale[cardLanguage(this.ledger, command.sessionId)]);
        if (base.response_command_id === command.commandId) return this.receiptFor(command, base);
        if (
          base.status !== "pending" ||
          base.revision_hash !== revisionHash ||
          base.channel !== this.transport?.channel ||
          !reviewedCard(base, scope.taskId)
        )
          throw new Error(cardRefusals.revision[cardLanguage(this.ledger, command.sessionId)]);
        const now = this.now();
        if (base.expires_at <= now)
          throw new Error(cardRefusals.expired[cardLanguage(this.ledger, command.sessionId)]);
        if (this.ledger.commandResult(command))
          throw new Error("Draft command ID was already used");

        const message = draftMessageSchema.parse({
          recipient: { name: base.recipient_name, address: base.recipient_address },
          ...(subject === undefined ? {} : { subject }),
          body,
        });
        const hash = draftRevisionHash(base.channel, message);
        if (hash === base.revision_hash)
          throw new Error(cardRefusals.unchanged[cardLanguage(this.ledger, command.sessionId)]);
        this.supersede(base, command.commandId);
        this.insertRevision(
          scope,
          key,
          draftId,
          baseRevision + 1,
          base.channel,
          message,
          hash,
          now + cardLifetime(scope, DRAFT_LIFETIME_MS),
        );
        const outcome: CommandOutcome = { status: "succeeded", eventRefs: [] };
        this.ledger.reserveDaemonApprovalReceipt(command);
        this.ledger.completeDaemonApprovalReceipt(command, outcome);
        edited = true;
        return { duplicate: false, outcome };
      })
      .immediate();
    if (edited) this.waiters.notify(draftId);
    return receipt;
  }

  /**
   * Claim one revision for Send or Cancel. The claim and its receipt are durable before the
   * transport runs, so a crash or failure afterwards leaves an indeterminate receipt, never a
   * reusable draft.
   */
  async respond(
    command: DraftRespondCommand,
    currentScope: () => DaemonToolScope | undefined,
  ): Promise<DraftReceipt> {
    if (this.database.inTransaction) throw new Error("Draft response requires its own claim");
    const { draftId, revision, revisionHash, action } = command.payload;
    const admitted = this.database
      .transaction((): DraftRow | DraftReceipt => {
        const key = daemonToolScopeKey(this.authenticate(command, currentScope));
        const row = this.revision(draftId, revision);
        if (!row || row.scope_key !== key)
          throw new Error(cardRefusals.stale[cardLanguage(this.ledger, command.sessionId)]);
        if (row.response_command_id === command.commandId) return this.receiptFor(command, row);
        if (row.status !== "pending" || row.revision_hash !== revisionHash)
          throw new Error(cardRefusals.revision[cardLanguage(this.ledger, command.sessionId)]);
        if (row.expires_at <= this.now())
          throw new Error(cardRefusals.expired[cardLanguage(this.ledger, command.sessionId)]);
        if (this.ledger.commandResult(command))
          throw new Error("Draft command ID was already used");
        const claim = this.database
          .query(`
            UPDATE daemon_drafts SET status = 'claimed', response_command_id = ?
            WHERE draft_id = ? AND revision = ? AND status = 'pending'
          `)
          .run(command.commandId, draftId, revision);
        if (claim.changes !== 1) throw new Error("Draft claim changed");
        this.ledger.reserveDaemonApprovalReceipt(command);
        return row;
      })
      .immediate();
    if ("outcome" in admitted) return admitted;
    // A waiter sees the claim at once and keeps waiting only while this process is sending.
    this.waiters.notify(draftId);

    const settle = (status: TerminalStatus, messageRef?: string): DraftReceipt => {
      try {
        return this.database
          .transaction(() => this.finish(command, status, messageRef))
          .immediate();
      } catch {
        return { duplicate: false, outcome: { status: "indeterminate", eventRefs: [] } };
      } finally {
        this.waiters.notify(draftId);
      }
    };
    let key: string;
    try {
      key = daemonToolScopeKey(this.authenticate(command, currentScope));
    } catch {
      return settle("failed");
    }
    if (key !== admitted.scope_key) return settle("failed");
    if (action === "cancel") return settle("cancelled");
    if (admitted.expires_at <= this.now()) return settle("failed");
    if (!this.transport || this.transport.channel !== admitted.channel) return settle("failed");
    if (!command.taskId || !reviewedCard(admitted, command.taskId)) return settle("failed");
    const message = messageOf(admitted);

    const claimKey = `${draftId}:${revision}`;
    this.sending.set(claimKey, this.now());
    try {
      const result = await this.transport.send(
        { channel: admitted.channel, draftId, revision, ...message },
        claimKey,
      );
      return result.status === "sent" ? settle("sent", result.messageRef) : settle("failed");
    } catch {
      return settle("indeterminate");
    } finally {
      this.sending.delete(claimKey);
      // A settlement that failed to commit leaves the claim with no send running; say so now.
      this.waiters.notify(draftId);
    }
  }

  /**
   * Wait for the owner's answer on the latest revision of a draft. A claim whose transport call
   * is no longer running here (a crash or a lost settlement) is reported indeterminate.
   */
  async awaitDecision(
    draftId: string,
    { signal, isCurrent }: { signal?: AbortSignal; isCurrent: () => boolean },
  ): Promise<DraftDecision> {
    for (;;) {
      if (signal?.aborted || !isCurrent()) {
        // Nobody will hear the outcome, so the open revision can't be sent. A claimed send settles.
        const withdrawn = this.database
          .query(
            "UPDATE daemon_drafts SET status = 'superseded' WHERE draft_id = ? AND status = 'pending'",
          )
          .run(draftId).changes;
        if (withdrawn > 0) this.waiters.notify(draftId);
        return { kind: "denied", reason: "Tool binding is no longer active" };
      }
      const row = this.database
        .query<DraftRow, [string]>(
          "SELECT * FROM daemon_drafts WHERE draft_id = ? ORDER BY revision DESC LIMIT 1",
        )
        .get(draftId);
      if (!row || row.status === "superseded")
        return { kind: "denied", reason: "Draft was replaced" };
      const decided = (outcome: TerminalStatus | "expired"): DraftDecision => ({
        kind: "draft",
        draftId,
        revision: row.revision,
        outcome,
      });
      let remaining: () => number;
      if (row.status === "claimed") {
        // The claim is never reopened; a late transport result still settles the owner's receipt.
        const started = this.sending.get(`${draftId}:${row.revision}`);
        if (started === undefined || this.now() - started >= SEND_WAIT_MS)
          return decided("indeterminate");
        remaining = () => SEND_WAIT_MS - (this.now() - started);
      } else if (row.status !== "pending") return decided(row.status);
      else if (row.expires_at <= this.now()) return decided("expired");
      else remaining = () => row.expires_at - this.now();
      // Nothing is read while waiting: a claim, edit, settlement, abort or deadline wakes this.
      await waitForChange(this.waiters, draftId, remaining, { signal, isCurrent });
    }
  }

  lookup(command: DraftRespondCommand | DraftEditCommand, owner: DaemonToolOwner): DraftReceipt {
    const revision =
      command.type === "DraftRespond" ? command.payload.revision : command.payload.baseRevision;
    const row = this.revision(command.payload.draftId, revision);
    if (
      !row ||
      row.session_id !== owner.sessionId ||
      row.session_id !== command.sessionId ||
      row.owner_id !== cardHolder(owner)
    )
      throw new Error(cardRefusals.stale[cardLanguage(this.ledger, command.sessionId)]);
    return this.receiptFor(command, row);
  }

  private authenticate(
    command: DraftRespondCommand | DraftEditCommand,
    currentScope: () => DaemonToolScope | undefined,
  ): DaemonToolScope {
    const scope = currentScope();
    if (
      !scope ||
      command.sessionId !== scope.sessionId ||
      command.taskId !== scope.taskId ||
      command.connectionEpoch !== scope.connectionEpoch
    )
      throw new Error("Draft is outside the current task or owner");
    return scope;
  }

  private receiptFor(command: DraftRespondCommand | DraftEditCommand, row: DraftRow): DraftReceipt {
    if (row.response_command_id === null)
      throw new Error(cardRefusals.receipt[cardLanguage(this.ledger, command.sessionId)]);
    if (row.response_command_id !== command.commandId)
      throw new Error(cardRefusals.answered[cardLanguage(this.ledger, command.sessionId)]);
    const receipt = this.ledger.commandResult(command);
    if (!receipt)
      throw new Error(cardRefusals.receipt[cardLanguage(this.ledger, command.sessionId)]);
    return { duplicate: true, outcome: receipt.outcome };
  }

  private revision(draftId: string, revision: number): DraftRow | null {
    return this.database
      .query<DraftRow, [string, number]>(
        "SELECT * FROM daemon_drafts WHERE draft_id = ? AND revision = ?",
      )
      .get(draftId, revision);
  }

  private supersede(row: DraftRow, commandId: string | null = null): void {
    this.database
      .query(`
        UPDATE daemon_drafts SET status = 'superseded', response_command_id = ?
        WHERE draft_id = ? AND revision = ? AND status = 'pending'
      `)
      .run(commandId, row.draft_id, row.revision);
  }

  private insertRevision(
    scope: DaemonToolScope,
    key: string,
    draftId: string,
    revision: number,
    channel: string,
    message: DraftMessage,
    hash: string,
    expiresAt: number,
  ): void {
    this.database
      .query(`
        INSERT INTO daemon_drafts (
          draft_id, revision, revision_hash, dispatch_id, session_id, owner_id, scope_key,
          channel, recipient_name, recipient_address, subject, body, expires_at, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
      `)
      .run(
        draftId,
        revision,
        hash,
        scope.dispatchId,
        scope.sessionId,
        cardHolder(scope),
        key,
        channel,
        message.recipient.name,
        message.recipient.address,
        message.subject ?? null,
        message.body,
        expiresAt,
      );
  }

  private finish(
    command: DraftRespondCommand,
    status: TerminalStatus,
    messageRef?: string,
  ): DraftReceipt {
    const result = this.database
      .query(`
        UPDATE daemon_drafts SET status = ?, message_ref = ?
        WHERE draft_id = ? AND revision = ? AND status = 'claimed' AND response_command_id = ?
      `)
      .run(
        status,
        messageRef ?? null,
        command.payload.draftId,
        command.payload.revision,
        command.commandId,
      );
    if (result.changes !== 1) throw new Error("Draft claim changed");
    const outcome: CommandOutcome = {
      status:
        status === "indeterminate" ? "indeterminate" : status === "failed" ? "failed" : "succeeded",
      eventRefs: [],
    };
    this.ledger.completeDaemonApprovalReceipt(command, outcome);
    return { duplicate: false, outcome };
  }
}
