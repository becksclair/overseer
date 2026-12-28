import type { Database } from "bun:sqlite";
import {
  isObjectiveOpen,
  purchaseTermsSchema,
  type Objective,
  type PurchaseTerms,
} from "@overseer/protocol";
import { inOneTransaction } from "./leg-reads.ts";
import {
  InvalidObjectiveChange,
  isHeld,
  stamper,
  turnKey,
  type ObjectiveAuthor,
} from "./objective-changes.ts";
import type { ObjectiveStore } from "./objective-store.ts";
import { fingerprint as digest } from "./portable-mcp-target.ts";
import { checkPurchase } from "./purchase.ts";

function withPurchase(
  objective: Objective,
  input: PurchaseTerms,
  author: ObjectiveAuthor,
  now: string,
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
  };
  return { ...objective, limits: [...objective.limits.filter((item) => !item.purchase), limit] };
}

/** A pause or loss of the owner's words permanently withdraws it, including across a resume. */
export function withdrawPurchase(objective: Objective): Objective {
  if (!isHeld(objective) && isObjectiveOpen(objective)) return objective;
  return withoutPurchase(objective);
}

function withoutPurchase(objective: Objective) {
  return { ...objective, limits: objective.limits.filter((limit) => !limit.purchase) };
}

type Attempt = {
  state: "checking" | "failed" | "bought";
  attempt: string;
};
const denied = (reason: string) => ({ kind: "denied" as const, reason });

/** An attempt outlives the grant, the wake and a crash while the shop was answering. */
export class ObjectivePurchases {
  constructor(
    private readonly db: Database,
    private readonly store: Pick<ObjectiveStore, "readable">,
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
    CREATE INDEX IF NOT EXISTS purchases_covered ON objective_purchase_attempts(covers)`);
  }

  allow(objective: Objective, terms: PurchaseTerms, author: ObjectiveAuthor, now: string) {
    const changed = withPurchase(objective, terms, author, now);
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
    if (state === "bought")
      this.db.query("UPDATE objective_purchase_attempts SET covers=NULL WHERE covers=?").run(id);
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
    if (differentPurchases) {
      if (source.limits.some((limit) => limit.purchase) && state !== "bought")
        throw new InvalidObjectiveChange(
          "Merge into the objective with the active permission to keep it.",
        );
      return combined;
    }
    this.db
      .query("UPDATE objective_purchase_attempts SET covers=? WHERE covers=?")
      .run(combined.id, source.id);
    return state === "bought" ? withoutPurchase(combined) : combined;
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

  outstanding() {
    return this.db
      .query<{ id: string; attempt: string }, []>(
        "SELECT covers AS id, attempt FROM objective_purchase_attempts WHERE state='checking'",
      )
      .all();
  }

  permission({ id, revision }: Objective) {
    const current = this.store.readable(id);
    if (!current || current.revision !== revision || isHeld(current) || !isObjectiveOpen(current))
      return;
    const limit = current.limits.find((item) => item.purchase);
    if (!limit?.purchase) return;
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

  /** Commit uncertainty before handing the one click to the bridge. No await between the two. */
  claim(objective: Objective, args: unknown, signal: AbortSignal) {
    const checked = checkPurchase(args, true);
    if ("kind" in checked) return checked;
    const { order } = checked;
    const units = order.items.reduce((sum, item) => sum + item.quantity, 0);
    return inOneTransaction(this.db, () => {
      const grant = this.permission(objective);
      if (!grant || signal.aborted)
        return denied("No current permission. Check any outstanding order first.");
      const { quantity, minimum = quantity, currency, maxTotal } = grant.terms;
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
      return { kind: "claimed" as const, attempt };
    });
  }

  settle(id: string, attempt: string, state: "bought" | "failed") {
    return (
      this.db
        .query(
          "UPDATE objective_purchase_attempts SET state=? WHERE (original=? OR covers=?) AND attempt=? AND (state='checking' OR (state='failed' AND ?='bought'))",
        )
        .run(state, id, id, attempt, state).changes === 1
    );
  }
}
