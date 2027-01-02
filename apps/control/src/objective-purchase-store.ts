import type { Database } from "bun:sqlite";
import {
  isObjectiveOpen,
  purchaseTermsSchema,
  type Objective,
  type PurchaseTerms,
  type TurnRef,
} from "@overseer/protocol";
import { tableExists } from "./main-conversation.ts";
import { inOneTransaction } from "./leg-reads.ts";
import {
  archiveGrant,
  InvalidObjectiveChange,
  isHeld,
  seenByOthers,
  stamper,
  turnKey,
  type ObjectiveAuthor,
} from "./objective-changes.ts";
import type { ObjectiveStore } from "./objective-store.ts";
import { fingerprint as digest } from "./portable-mcp-target.ts";
import { checkPurchase } from "./purchase.ts";
import { inSpokenOrder, voiceStarts } from "./spoken-order.ts";

function withPurchase(
  objective: Objective,
  input: PurchaseTerms,
  author: ObjectiveAuthor,
  now: string,
  purchaseGrantId?: string,
): Objective {
  const purchase = purchaseTermsSchema.parse(input);
  const { what, quantity, maxTotal, currency, sellers, expires } = purchase;
  if (isHeld(objective) || !isObjectiveOpen(objective) || expires <= now)
    throw new InvalidObjectiveChange("This objective or purchase is no longer active");
  if (purchase.minimum && purchase.minimum > quantity)
    throw new InvalidObjectiveChange("The minimum exceeds the permitted quantity");
  const count = purchase.minimum ? `${purchase.minimum}–${quantity}` : quantity;
  const limit = {
    ...stamper(author, now)(),
    id: crypto.randomUUID(),
    text: `${count} × ${what} from ${sellers.join(", ")} until ${expires}, including fees`,
    spend: { max: maxTotal, currency },
    purchase,
    ...(purchaseGrantId && { purchaseGrantId }),
  };
  return { ...objective, limits: [...objective.limits.filter((item) => !item.purchase), limit] };
}

/** A pause or loss of the owner's words permanently withdraws it, including across a resume. */
export function withdrawPermissions(objective: Objective): Objective {
  if (!isHeld(objective) && isObjectiveOpen(objective)) return objective;
  return {
    ...objective,
    limits: objective.limits.filter((limit) => !limit.purchase).map(archiveGrant),
  };
}

function withoutPurchase(objective: Objective) {
  return { ...objective, limits: objective.limits.filter((limit) => !limit.purchase) };
}

type Attempt = {
  state: "checking" | "failed" | "bought";
  attempt: string;
};
type RecordedOrder = Attempt & {
  quantity: number;
  total: number;
  currency: string;
  submittedAt: string;
};
const denied = (reason: string) => ({ kind: "denied" as const, reason });

// The phone line has no conversation leg. Retain only the identity of turns that were
// saved on the unlocked part of this call. The text stays in the original call record.
const fromLine = `FROM objective_phone_turns t JOIN session_events e ON e.event_id=t.event_id
  JOIN sessions s ON s.session_id=e.session_id AND s.history_generation=e.history_generation
  WHERE e.session_id=?1 AND e.envelope_json ->> '$.ingestionPolicy' = 'eligible'
    AND NOT EXISTS (SELECT 1 FROM deletion_operation_sessions d
      JOIN deletion_operations o USING(deletion_operation_id)
      WHERE d.session_id=e.session_id AND o.state <> 'finalized')`;

/** Only a saved owner turn can identify the unlocked call that sent an addition. */
export function phoneCallForTurn(db: Database, turn: TurnRef) {
  if (!tableExists(db, "objective_phone_turns")) return;
  return db
    .query<{ call_id: string }, [string, string]>(
      `SELECT t.call_id ${fromLine} AND t.event_id=?2 AND e.event_type='UserTurnFinal'`,
    )
    .get(turn.sessionId, turn.id)?.call_id;
}

/** Check a reference that is already in a purchase, without sharing the words with another leg. */
export function phonePurchaseSource(db: Database, turn: TurnRef, call?: string) {
  const saved = phoneCallForTurn(db, turn);
  return saved !== undefined && (call === undefined || saved === call);
}

/** Called before the original words disappear, so their dependants are withdrawn too. */
export function forgetPhonePurchases(db: Database, sessionId: string) {
  return (
    tableExists(db, "objective_phone_turns") &&
    db.query("DELETE FROM objective_phone_turns WHERE session_id=?").run(sessionId).changes > 0
  );
}

/** An attempt outlives the grant, the wake and a crash while the shop was answering. */
export class ObjectivePurchases {
  constructor(
    private readonly db: Database,
    private readonly store: Pick<ObjectiveStore, "readable" | "ownerRevision">,
    private readonly now = Date.now,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS objective_purchases (
      objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      confirmation TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      claimed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(objective_id,confirmation)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS objective_purchase_attempts (
      attempt TEXT PRIMARY KEY,
      original TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      covers TEXT REFERENCES objectives(objective_id) ON DELETE SET NULL,
      state TEXT NOT NULL CHECK(state IN ('checking','failed','bought'))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS purchases_covered ON objective_purchase_attempts(covers);
    CREATE TABLE IF NOT EXISTS objective_order_totals (
      attempt TEXT PRIMARY KEY REFERENCES objective_purchase_attempts(attempt) ON DELETE CASCADE,
      started_on TEXT NOT NULL, quantity INTEGER NOT NULL, total REAL NOT NULL,
      currency TEXT NOT NULL, submitted_at TEXT NOT NULL, reported TEXT, check_at INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS objective_phone_turns (
      event_id TEXT PRIMARY KEY REFERENCES session_events(event_id) ON DELETE CASCADE,
      session_id TEXT NOT NULL, call_id TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS objective_phone_session ON objective_phone_turns(session_id);
    CREATE INDEX IF NOT EXISTS objective_phone_call ON objective_phone_turns(call_id)`);
  }

  notePhoneTurn(sessionId: string, call: string, eventId: string) {
    this.db
      .query("INSERT INTO objective_phone_turns(session_id,event_id,call_id) VALUES (?,?,?)")
      .run(sessionId, eventId, call);
  }

  /** The owner's latest words on a phone line that they had unlocked, whichever call that was. */
  lastOnPhone() {
    return this.db
      .query<{ sessionId: string; call: string; id: string; at: string }, []>(
        `SELECT t.session_id AS sessionId,t.call_id AS call,e.event_id AS id,e.created_at AS at
        FROM objective_phone_turns t JOIN session_events e ON e.event_id=t.event_id
        WHERE e.event_type='UserTurnFinal' ORDER BY e.created_at DESC,e.sequence DESC LIMIT 1`,
      )
      .get();
  }

  /** What was said on the unlocked part of a call, in that order, and when each of it began. */
  phoneDialogue(sessionId: string, call: string) {
    const newestFirst = this.db
      .query<
        {
          eventId: string;
          sequence: number;
          createdAt: string;
          role: "user" | "assistant";
          text: string;
        },
        [string, string]
      >(
        `SELECT e.event_id AS eventId,e.sequence,e.created_at AS createdAt,
        iif(e.event_type='UserTurnFinal','user','assistant') AS role,
        e.envelope_json ->> '$.payload.text' AS text
        ${fromLine} AND t.call_id=?2 ORDER BY e.sequence DESC`,
      )
      .all(sessionId, call);
    const beganAt = voiceStarts(this.db, sessionId);
    return [...inSpokenOrder(this.db, sessionId, newestFirst)]
      .toReversed()
      .map(({ eventId: id, sequence, createdAt, role, text }) => ({
        id,
        sequence,
        role,
        text,
        at: new Date(beganAt(id, createdAt)).toISOString(),
      }));
  }

  allow(
    objective: Objective,
    terms: PurchaseTerms,
    author: ObjectiveAuthor,
    now: string,
    { afterOrders, purchaseGrantId }: { afterOrders?: string[]; purchaseGrantId?: string } = {},
  ) {
    const changed = withPurchase(objective, terms, author, now, purchaseGrantId);
    if (!author.turn)
      throw new InvalidObjectiveChange("This purchase requires the owner's confirmation.");
    const { id } = objective;
    const state = this.attempt(id)?.state;
    if (state === "checking")
      throw new InvalidObjectiveChange(
        "Check the outstanding order before changing its permission.",
      );
    const confirmation = digest(turnKey(author.turn));
    const previous = this.db
      .query<{ active: number; claimed: number }, [string, string]>(
        "SELECT active,claimed FROM objective_purchases WHERE objective_id=? AND confirmation=?",
      )
      .get(id, confirmation);
    if (previous) {
      if (
        !previous.active ||
        previous.claimed ||
        state === "bought" ||
        !objective.limits.some((limit) => limit.purchase)
      )
        throw new InvalidObjectiveChange(
          "This owner turn has already been used for this purchase.",
        );
      return changed;
    }

    // Only an explicit fresh order after success starts a different purchase. A change of ceiling
    // still covers the same order, including any receipt that arrives late.
    if (state === "bought") {
      const paid = this.attempts(id).filter((row) => row.state === "bought");
      if (!paid.every((row) => afterOrders?.includes(row.attempt)))
        throw new InvalidObjectiveChange(
          "This purchase already went through. Check the order with the owner before treating this as another purchase.",
        );
      this.db.query("UPDATE objective_purchase_attempts SET covers=NULL WHERE covers=?").run(id);
    }
    this.db.query("UPDATE objective_purchases SET active=0 WHERE objective_id=?").run(id);
    this.db
      .query("INSERT INTO objective_purchases(objective_id,confirmation) VALUES (?,?)")
      .run(id, confirmation);
    return changed;
  }

  merge(source: Objective, combined: Objective, differentPurchases = false) {
    const state = this.attempt(source.id)?.state;
    if (state === "checking" || this.attempt(combined.id)?.state === "checking")
      throw new InvalidObjectiveChange(
        "Check the outstanding order before combining these objectives.",
      );
    const live = this.permission(source);
    if (
      live &&
      (differentPurchases ||
        (!Bun.deepEquals(live.terms, this.permission(combined)?.terms) &&
          this.attempt(combined.id)?.state !== "bought"))
    )
      throw new InvalidObjectiveChange(
        "Merge into the objective with the active permission to keep it. Resolve differing terms first.",
      );
    if (differentPurchases) return combined;
    this.db
      .query(
        "UPDATE objective_purchase_attempts SET original=?,covers=CASE WHEN covers IS NULL THEN NULL ELSE ? END WHERE original=?",
      )
      .run(combined.id, combined.id, source.id);
    return state === "bought" ? withoutPurchase(combined) : combined;
  }

  /** Keep completed totals visible after a fresh order, without addresses, payment details or page text. */
  orders(id: string, state: "checking" | "bought" = "bought") {
    return this.db
      .query<RecordedOrder, [string, string]>(
        "SELECT attempt,state,quantity,total,currency,submitted_at AS submittedAt FROM objective_purchase_attempts a JOIN objective_order_totals USING(attempt) WHERE a.original=? AND state=? ORDER BY a.rowid DESC",
      )
      .all(id, state);
  }

  /** A fresh additional order releases the old grant. A delayed receipt can still correct it. */
  history(id: string) {
    return this.db
      .query<Attempt, [string]>(
        "SELECT attempt,state FROM objective_purchase_attempts WHERE original=? ORDER BY rowid DESC",
      )
      .all(id);
  }

  attempts(id: string) {
    return this.db
      .query<Attempt, [string]>(
        "SELECT attempt,state FROM objective_purchase_attempts WHERE covers=? ORDER BY rowid DESC",
      )
      .all(id);
  }

  attempt(id: string) {
    return this.db
      .query<
        Attempt,
        [string]
      >(`SELECT attempt,state FROM objective_purchase_attempts WHERE covers=?
      ORDER BY state='checking' DESC, state='bought' DESC, rowid DESC LIMIT 1`)
      .get(id);
  }

  pending(id: string) {
    return this.orders(id, "checking");
  }

  outstanding() {
    return this.db
      .query<{ id: string; attempt: string }, []>(
        "SELECT covers AS id, attempt FROM objective_purchase_attempts WHERE state='checking'",
      )
      .all();
  }

  /** This work survives a pause, an end, and a crash between recording and reporting a receipt. */
  followUps() {
    return this.db
      .query<{ id: string }, []>(
        `SELECT DISTINCT original AS id FROM objective_purchase_attempts JOIN objective_order_totals USING(attempt)
       WHERE state='checking' OR reported IS NOT state`,
      )
      .all();
  }

  updates(id: string, stopped = false) {
    return this.db
      .query<RecordedOrder, [string, string]>(
        `SELECT attempt,state,quantity,total,currency,submitted_at AS submittedAt
       FROM objective_purchase_attempts JOIN objective_order_totals USING(attempt)
       WHERE original=? AND reported IS NOT CASE WHEN state='checking' THEN ? ELSE state END ORDER BY submitted_at`,
      )
      .all(id, stopped ? "stopped" : "checking");
  }

  reported(id: string, stopped = false) {
    this.db
      .query(`UPDATE objective_order_totals SET reported=CASE WHEN a.state='checking' THEN ? ELSE a.state END
      FROM objective_purchase_attempts a WHERE a.original=? AND a.attempt=objective_order_totals.attempt`)
      .run(stopped ? "stopped" : "checking", id);
  }

  /** If the run could not finish, look again immediately. Keep checking while the bank may be
   * waiting, then slow down for a delayed receipt. The owner's own earlier wake still wins. */
  nextCheck(id: string, advance = false, chosen?: string) {
    const row = this.db
      .query<{ attempt: string; at: number | null; submitted: string }, [string]>(
        `SELECT attempt,check_at AS at,submitted_at AS submitted FROM objective_purchase_attempts
       JOIN objective_order_totals USING(attempt) WHERE original=? AND state='checking'`,
      )
      .get(id);
    if (!row) return;
    if (advance || row.at === null || chosen) {
      const now = this.now();
      const age = now - Date.parse(row.submitted);
      // The bank can need an answer in minutes. Afterwards double the elapsed time between
      // looks unless the shop gave Kate a better time to check.
      const delay = row.at === null ? 1 : age < 3 * 60_000 ? 15_000 : Math.max(15 * 60_000, age);
      row.at = chosen && Date.parse(chosen) > now ? Date.parse(chosen) : now + delay;
      this.db
        .query("UPDATE objective_order_totals SET check_at=? WHERE attempt=?")
        .run(row.at, row.attempt);
    }
    return row.at;
  }

  permission({ id, limits }: Pick<Objective, "id" | "limits">) {
    const current = this.store.readable(id);
    if (!current || isHeld(current) || !isObjectiveOpen(current)) return;
    const limit = current.limits.find((item) => item.purchase);
    if (!limit?.purchase || !limits.some((item) => item.id === limit.id && item.purchase)) return;
    const state = this.attempt(id)?.state;
    if (state === "checking" || state === "bought") return;
    const active = this.db
      .query<{ confirmation: string }, [string]>(
        "SELECT confirmation FROM objective_purchases WHERE objective_id=? AND active=1",
      )
      .get(id);
    if (!active) return;
    if (Date.parse(limit.purchase.expires) <= this.now()) {
      this.db
        .query("UPDATE objective_purchases SET active=0 WHERE objective_id=? AND confirmation=?")
        .run(id, active.confirmation);
      return;
    }
    return { id: limit.id, terms: limit.purchase };
  }

  changedSince(id: string, revision: number) {
    const current = this.store.readable(id);
    if (current && current.revision !== revision) return seenByOthers(current, { withPlan: true });
  }

  /** Commit uncertainty before handing the one click to the bridge. No await between the two. */
  claim(
    objective: Pick<Objective, "id" | "limits" | "revision">,
    args: unknown,
    signal: AbortSignal,
    { independent = false }: { independent?: boolean } = {},
  ) {
    const checked = checkPurchase(args, true);
    if ("kind" in checked) return checked;
    const { order } = checked;
    const units = order.items.reduce((sum, item) => sum + item.quantity, 0);
    return inOneTransaction(this.db, () => {
      const grant = this.permission(objective);
      if (!grant || signal.aborted)
        return denied("No current permission. Check any outstanding order first.");
      // An owner correction needs reconsideration. Recording a result does not revoke the order.
      const current =
        this.store.ownerRevision(objective.id) > objective.revision &&
        this.changedSince(objective.id, objective.revision);
      if (current)
        return {
          kind: "changed" as const,
          reason: "Reconsider the offer using the updated objective.",
          current,
        };
      const { quantity, minimum = quantity, currency, maxTotal } = grant.terms;
      const limits = this.store.readable(objective.id)!.limits;
      const linked = limits.find((item) => item.id === grant.id)?.purchaseGrantId;
      const agreement = limits.find((item) => item.grant);
      if (linked && agreement?.id !== linked)
        return denied("This reservation's permission has changed.");
      // A separately authorized purchase may have its own budget on the same goal.
      const scope = agreement?.grant;
      if (
        (linked || !independent) &&
        scope &&
        ((scope.spend &&
          (order.currency !== scope.spend.currency || order.total > scope.spend.max)) ||
          (scope.expires && Date.parse(scope.expires) <= this.now()))
      )
        return denied("This order falls outside the owner's grant for the objective.");
      if (
        units < minimum ||
        units > quantity ||
        order.currency !== currency ||
        order.total > maxTotal
      )
        return denied(
          "This quantity, currency or final total is outside the permission. Discuss it with the owner.",
        );
      const attempt = crypto.randomUUID();
      this.db
        .query("UPDATE objective_purchases SET claimed=1 WHERE objective_id=? AND active=1")
        .run(objective.id);
      this.db
        .query(
          "INSERT INTO objective_purchase_attempts(attempt,original,covers,state) VALUES (?,?,?,'checking')",
        )
        .run(attempt, objective.id, objective.id);
      this.db
        .query(
          "INSERT INTO objective_order_totals(attempt,started_on,quantity,total,currency,submitted_at) VALUES (?,?,?,?,?,?)",
        )
        .run(
          attempt,
          objective.id,
          units,
          order.total,
          order.currency,
          new Date(this.now()).toISOString(),
        );
      return { kind: "claimed" as const, attempt };
    });
  }

  settle(id: string, attempt: string, state: "bought" | "failed") {
    return (
      this.db
        .query(
          `UPDATE objective_purchase_attempts SET state=?
            WHERE (original=? OR attempt IN (SELECT attempt FROM objective_order_totals WHERE started_on=?))
              AND attempt=? AND (state='checking' OR (state='failed' AND ?='bought'))`,
        )
        .run(state, id, id, attempt, state).changes === 1
    );
  }
}
