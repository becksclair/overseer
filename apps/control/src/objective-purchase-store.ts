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
  type ObjectiveAuthor,
} from "./objective-changes.ts";
import type { ObjectiveStore } from "./objective-store.ts";
import { fingerprint as digest } from "./portable-mcp-target.ts";
import { checkPurchase, inOneOrder } from "./purchase.ts";

export function withPurchase(
  objective: Objective,
  input: PurchaseTerms,
  author: ObjectiveAuthor,
  now: string,
): Objective {
  const purchase = purchaseTermsSchema.parse(input);
  const { what, quantity, maxTotal, currency, sellers, expires } = purchase;
  if (isHeld(objective) || !isObjectiveOpen(objective) || expires <= now)
    throw new InvalidObjectiveChange("This objective or purchase is no longer active");
  const limit = {
    ...stamper(author, now)(),
    id: crypto.randomUUID(),
    text: `${quantity} × ${what} from ${sellers.join(", ")} until ${expires}, including fees`,
    spend: { max: maxTotal, currency },
    purchase,
  };
  return { ...objective, limits: [...objective.limits.filter((item) => !item.purchase), limit] };
}

/** A pause or loss of the owner's words permanently withdraws it, including across a resume. */
export function withdrawPurchase(objective: Objective): Objective {
  if (!isHeld(objective) && isObjectiveOpen(objective)) return objective;
  return {
    ...objective,
    limits: objective.limits.map((limit) => ({ ...limit, purchase: undefined })),
  };
}

type Attempt = {
  state: "checking" | "failed" | "bought";
  fingerprint: string;
  attempt: string;
  permission: string;
};
const denied = (reason: string) => ({ kind: "denied" as const, reason });

/**
 * An attempt outlives the grant, the wake and even a crash while the shop was answering.
 * Keep no checkout details here. Their digest is enough to recognize an identical retry.
 */
export class ObjectivePurchases {
  constructor(
    private readonly db: Database,
    private readonly store: Pick<ObjectiveStore, "readable">,
    private readonly now = Date.now,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS objective_purchases (
      objective_id TEXT PRIMARY KEY REFERENCES objectives(objective_id) ON DELETE CASCADE,
      permission TEXT NOT NULL, attempt TEXT NOT NULL, fingerprint TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('checking','failed','bought'))
    ) STRICT`);
  }

  attempt(id: string) {
    return this.db
      .query<Attempt, [string]>(
        "SELECT permission, attempt, fingerprint, state FROM objective_purchases WHERE objective_id = ?",
      )
      .get(id);
  }

  permission({ id, revision }: Objective) {
    const current = this.store.readable(id);
    if (!current || current.revision !== revision || isHeld(current) || !isObjectiveOpen(current))
      return;
    const limit = current.limits.find((item) => item.purchase);
    if (!limit?.purchase || Date.parse(limit.purchase.expires) <= this.now()) return;
    const state = this.attempt(id)?.state;
    if (state === "checking" || state === "bought") return;
    return { id: limit.id, terms: limit.purchase };
  }

  /** Commit uncertainty before handing the one click to the bridge. No await between the two. */
  claim(objective: Objective, args: unknown, signal: AbortSignal) {
    const checked = checkPurchase(args);
    if ("kind" in checked) return checked;
    const { order } = checked;
    const items = inOneOrder(order.items);
    const fingerprint = digest({ ...order, items });
    return inOneTransaction(this.db, () => {
      const grant = this.permission(objective);
      if (!grant || signal.aborted)
        return denied("No current permission. Check any outstanding order first.");
      const { quantity, currency, maxTotal } = grant.terms;
      if (
        items.reduce((sum, item) => sum + item.quantity, 0) !== quantity ||
        order.currency !== currency ||
        order.total > maxTotal
      )
        return denied(
          "This quantity, currency or final total is outside the permission. Discuss it with the owner.",
        );
      const last = this.attempt(objective.id);
      if (last?.permission === grant.id && last.fingerprint !== fingerprint)
        return denied("The order changed since the failed attempt. Discuss it with the owner.");
      const attempt = crypto.randomUUID();
      this.db
        .query(`INSERT INTO objective_purchases VALUES (?, ?, ?, ?, 'checking')
        ON CONFLICT(objective_id) DO UPDATE SET permission=excluded.permission, attempt=excluded.attempt,
        fingerprint=excluded.fingerprint, state='checking'`)
        .run(objective.id, grant.id, attempt, fingerprint);
      return { kind: "claimed" as const, attempt };
    });
  }

  settle(id: string, attempt: string, state: "bought" | "failed") {
    return (
      this.db
        .query(
          "UPDATE objective_purchases SET state=? WHERE objective_id=? AND attempt=? AND state='checking'",
        )
        .run(state, id, attempt).changes === 1
    );
  }
}
