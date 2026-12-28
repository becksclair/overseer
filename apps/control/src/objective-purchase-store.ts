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
      objective_id TEXT PRIMARY KEY REFERENCES objectives(objective_id) ON DELETE CASCADE,
      confirmation TEXT NOT NULL, attempt TEXT,
      state TEXT NOT NULL CHECK(state IN ('ready','checking','failed','bought')),
      expired INTEGER NOT NULL DEFAULT 0
    ) STRICT`);
  }

  allow(objective: Objective, terms: PurchaseTerms, author: ObjectiveAuthor, now: string) {
    const changed = withPurchase(objective, terms, author, now);
    if (!author.turn)
      throw new InvalidObjectiveChange("This purchase requires the owner’s confirmation.");
    const confirmation = digest(turnKey(author.turn));
    const { changes } = this.db
      .query(`INSERT INTO objective_purchases(objective_id,confirmation,state)
      VALUES (?,?,'ready') ON CONFLICT(objective_id) DO UPDATE SET
        confirmation=excluded.confirmation, state='ready', attempt=NULL, expired=0
      WHERE state<>'checking' AND confirmation<>excluded.confirmation`)
      .run(objective.id, confirmation);
    if (!changes)
      throw new InvalidObjectiveChange(
        this.attempt(objective.id)?.state === "checking"
          ? "Check the outstanding order before changing its permission."
          : "This owner turn has already been used for this purchase.",
      );
    return changed;
  }

  merge(source: Objective, combined: Objective) {
    const state = this.attempt(source.id)?.state;
    if (state === "checking" || this.attempt(combined.id)?.state === "checking")
      throw new InvalidObjectiveChange(
        "Check the outstanding order before combining these objectives.",
      );
    return state === "bought" ? withoutPurchase(combined) : combined;
  }

  attempt(id: string) {
    return this.db
      .query<Attempt, [string]>(
        "SELECT attempt, state FROM objective_purchases WHERE objective_id = ? AND attempt IS NOT NULL",
      )
      .get(id);
  }

  outstanding() {
    return this.db
      .query<{ id: string; attempt: string }, []>(
        "SELECT objective_id AS id, attempt FROM objective_purchases WHERE state='checking'",
      )
      .all();
  }

  permission({ id, revision }: Objective) {
    const current = this.store.readable(id);
    if (!current || current.revision !== revision || isHeld(current) || !isObjectiveOpen(current))
      return;
    const limit = current.limits.find((item) => item.purchase);
    if (!limit?.purchase) return;
    const active = this.db
      .query<{ confirmation: string }, [string]>(
        "SELECT confirmation FROM objective_purchases WHERE objective_id=? AND state IN ('ready','failed') AND expired=0",
      )
      .get(id);
    if (!active) return;
    if (Date.parse(limit.purchase.expires) <= this.now()) {
      this.db
        .query("UPDATE objective_purchases SET expired=1 WHERE objective_id=? AND confirmation=?")
        .run(id, active.confirmation);
      return;
    }
    const terms = limit.purchase;
    const maxTotal = current.limits.reduce(
      (max, { spend }) => (spend?.currency === terms.currency ? Math.min(max, spend.max) : max),
      terms.maxTotal,
    );
    return { id: limit.id, terms: { ...terms, maxTotal } };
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
        .query("UPDATE objective_purchases SET attempt=?,state='checking' WHERE objective_id=?")
        .run(attempt, objective.id);
      return { kind: "claimed" as const, attempt };
    });
  }

  settle(id: string, attempt: string, state: "bought" | "failed") {
    return (
      this.db
        .query(
          "UPDATE objective_purchases SET state=? WHERE objective_id=? AND attempt=? AND (state='checking' OR (state='failed' AND ?='bought'))",
        )
        .run(state, id, attempt, state).changes === 1
    );
  }
}
