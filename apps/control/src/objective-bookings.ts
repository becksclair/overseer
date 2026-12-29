import type { Database } from "bun:sqlite";
import { isObjectiveOpen, type Objective, type ObjectiveDestination } from "@overseer/protocol";
import { z } from "zod";
import { inOneTransaction } from "./leg-reads.ts";
import type { ObjectiveStore } from "./objective-store.ts";
import type { ObjectiveToolOffer } from "./objective-authority.ts";

export type BookingGoal = Pick<Objective, "id" | "limits" | "revision">;
type Attempt = {
  attempt: string;
  objective: string;
  grant_id: string;
  contact: number;
  destination: string;
  booking: number;
  state: "working" | "checking" | "booked" | "absent" | "cancelled";
  payment: string | null;
  reported: string | null;
  notice: string | null;
  offer: string | null;
};

export const bookingReports = z
  .array(
    z.strictObject({
      attempt: z.string(),
      state: z.enum(["checking", "booked", "cancelled"]),
    }),
  )
  .optional()
  .describe(
    "Which reservations does this message tell the owner about? Identify each attempt and the state you are reporting. Use checking for a request or result still in doubt. / Indica cada reserva de la que informas en este mensaje y su estado. Usa checking si sigue en duda.",
  );
export type BookingReports = z.output<typeof bookingReports>;

export const another = z
  .array(z.string())
  .optional()
  .describe(
    "Only for a distinct additional booking the owner wanted. Identify all existing requests and bookings for this goal. / Solo para otra reserva distinta que te hayan pedido. Identifica también las solicitudes pendientes.",
  );
export const BOOKING_RESULT = "booking_outcome";
const result = z.strictObject({
  attempt: z.string(),
  outcome: z.enum(["booked", "absent", "cancelled", "unknown"]),
  verifiedBy: z
    .enum(["mail", "message", "venue"])
    .optional()
    .describe("For a confirmation from outside the browser, identify the source."),
  payment: z
    .enum(["bought", "failed"])
    .optional()
    .describe(
      "Only with explicit evidence from the venue or confirmation of a payment or guarantee. Failed means neither was accepted.",
    ),
  evidence: z
    .string()
    .trim()
    .min(1)
    .describe("What the venue, page or confirmation actually says and where you found it."),
});
const denied = (reason: string) => ({ kind: "denied" as const, reason });

const deletedBookingNotice =
  "A reservation may have gone through before the conversation was deleted. Check for confirmation before trying again.";

/** Never reveal the title or any details from a deleted conversation. */
export function deletedBookingReport(receiptId: string, warning?: string) {
  if (receiptId.startsWith("booking:") && receiptId.endsWith(":booked"))
    return "A booking was agreed. Check the confirmation before making other plans.";
  if (receiptId.startsWith("booking:") && receiptId.endsWith(":cancelled"))
    return "A reservation was cancelled. Check the confirmation for details.";
  if (receiptId === warning) return deletedBookingNotice;
}

function pageWarning(destination: string, offer?: string | null) {
  return `The booking on ${JSON.parse(destination).origin} may have gone through. ${offer ? offer + " " : ""}Check the existing page or a confirmation before trying again.`;
}

/** Keep the attempt and any warning, but neither copy of the owner's words. */
export function forgetPageOffers(db: Database, objective: Objective): Objective {
  db.query(
    "DELETE FROM objective_page_offers WHERE attempt IN (SELECT attempt FROM objective_bookings WHERE objective=?)",
  ).run(objective.id);
  const warnings = db
    .query<{ evidence_id: string; destination: string }, [string]>(`
      SELECT r.evidence_id, b.destination FROM objective_bookings b
      JOIN objective_receipts r ON r.objective_id=b.objective
        AND r.receipt_id='booking-interrupted:' || b.attempt
      WHERE b.objective=?`)
    .all(objective.id);
  if (!warnings.length) return objective;
  const byId = new Map(warnings.map((row) => [row.evidence_id, pageWarning(row.destination)]));
  const evidence = objective.evidence.map((fact) => {
    const text = byId.get(fact.id);
    return text ? { ...fact, text } : fact;
  });
  return { ...objective, evidence };
}

/** A single record across channels. A broken connection does not free the goal to book elsewhere. */
export class ObjectiveBookings {
  readonly #clicking = new Set<string>();
  readonly #seen = new WeakMap<BookingGoal, Set<string>>();

  constructor(
    readonly db: Database,
    readonly store: ObjectiveStore,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS objective_bookings (
      attempt TEXT PRIMARY KEY, objective TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      grant_id TEXT NOT NULL, contact INTEGER NOT NULL, destination TEXT NOT NULL,
      booking INTEGER NOT NULL, state TEXT NOT NULL, payment TEXT, notice TEXT, reported TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS bookings_by_objective ON objective_bookings(objective);
    CREATE TABLE IF NOT EXISTS objective_page_offers (
      attempt TEXT PRIMARY KEY REFERENCES objective_bookings(attempt) ON DELETE CASCADE,
      offer TEXT NOT NULL
    ) STRICT`);
    store.onMerge((from, into) => {
      db.query("UPDATE objective_bookings SET objective=? WHERE objective=?").run(into, from);
    });
  }

  /** The owner still needs a warning even if a run already saw the uncertain result. */
  deletedReceipt(id: string) {
    const goal = this.store.readable(id);
    if (!goal || !isObjectiveOpen(goal)) return;
    const row = this.history(id).find((r) => r.state === "checking" && r.reported !== r.state);
    if (!row) return;
    const receiptId = "booking-deleted:" + row.attempt;
    this.store.recordReceipt(id, { receiptId, text: deletedBookingNotice, sources: [] });
    return receiptId;
  }

  /** Wait for a live dispatch to report its own result, even if the owner just stopped it. */
  readonly sending = new Set<string>();

  /** A request may survive the goal. The dispatch and this notice share an id. */
  reportOpenRequests(id: string) {
    const pending = this.db
      .query<{ attempt: string; recipient: string; chatId: string; state: string }, [string]>(`
      SELECT m.attempt,m.recipient,m.chat_id AS chatId,m.state FROM objective_messages m
      JOIN objective_bookings b USING(attempt)
      WHERE m.objective_id=? AND m.state IN ('sent','checking') AND b.state='checking' AND b.reported IS NOT b.state
        AND (m.payment IS NULL OR EXISTS (SELECT 1 FROM objective_purchase_attempts p WHERE p.attempt=m.payment AND p.state<>'checking'))`)
      .all(id);
    for (const row of pending) {
      if (this.sending.has(row.attempt)) continue;
      const receiptId = "message-" + row.attempt + row.state;
      this.db
        .query("UPDATE objective_bookings SET notice=? WHERE attempt=?")
        .run(receiptId, row.attempt);
      this.store.recordReceipt(id, {
        receiptId,
        text:
          row.state === "sent"
            ? `I stopped. My reservation request to ${row.recipient} went out. I haven't verified the outcome. Check their reply before making other plans.`
            : `I stopped. My reservation request to ${row.recipient} may have gone out. Check the conversation before trying again.`,
        sources: [{ kind: "whatsapp", ref: row.chatId }],
        explain: true,
      });
    }
  }

  /** The daemon can stop between saving the owner's stop and delivering this update. */
  unreportedGoals() {
    return this.db
      .query<{ id: string }, []>(`SELECT DISTINCT objective AS id FROM objective_bookings
      WHERE booking=1 AND (state='checking' OR (notice IS NOT NULL AND state IN ('booked','cancelled'))) AND reported IS NOT state`)
      .all();
  }

  /** Reading a receipt or telling the owner unrelated news does not report this reservation. */
  remind(id: string, deleted = false) {
    this.db
      .query(`UPDATE objective_receipts SET pending=1 WHERE objective_id=?1 AND pending=0
      AND receipt_id IN (SELECT notice FROM objective_bookings WHERE objective=?1 AND booking=1
        AND state IN ('checking','booked','cancelled') AND reported IS NOT state
        AND (NOT ?2 OR state<>'checking'))`)
      .run(id, Number(deleted));
  }

  /** Match only a confirmation the owner hasn't heard about for this exact payment. */
  confirmation(goal: Objective, payment: string) {
    if (goal.isUnconfirmed) return;
    const row = this.db
      .query<{ notice: string; evidence: string }, [string, string]>(`
        SELECT b.notice, r.evidence_id AS evidence FROM objective_bookings b
        JOIN objective_receipts r ON r.objective_id=b.objective AND r.receipt_id=b.notice
        WHERE b.objective=? AND b.payment=? AND b.state='booked' AND b.reported IS NOT b.state`)
      .get(goal.id, payment);
    const fact = row && goal.evidence.find((item) => item.id === row.evidence);
    if (fact) return { notice: row.notice, fact };
  }

  /** A stopped web checkout may owe one message even before it has saved the interruption. */
  pendingPayment(id: string, payment: string) {
    return this.pendingPages(id).find(
      (row) => row.payment === payment && row.reported !== row.state,
    );
  }

  delivered(
    id: string,
    receiptId: string,
    payment?: ReturnType<ObjectiveStore["purchases"]["updates"]>[number],
  ) {
    this.db
      .query("UPDATE objective_bookings SET reported=state WHERE objective=? AND notice=?")
      .run(id, receiptId);
    if (payment) this.paymentReported(payment);
  }

  paymentReported(payment: ReturnType<ObjectiveStore["purchases"]["updates"]>[number]) {
    this.db
      .query("UPDATE objective_order_totals SET reported=? WHERE attempt=?")
      .run(payment.state, payment.attempt);
  }

  /** A completed check consumed these outcomes. A stop still owes any the owner hasn't heard. */
  reviewed(id: string) {
    this.db
      .query(`UPDATE objective_receipts SET pending=0 WHERE objective_id=?1 AND pending=1 AND
      receipt_id IN (SELECT notice FROM objective_bookings WHERE objective=?1 AND state IN ('booked','cancelled'))`)
      .run(id);
  }

  reported(id: string, reports: BookingReports) {
    for (const { attempt, state } of reports ?? []) {
      this.db
        .query(
          "UPDATE objective_bookings SET reported=state WHERE objective=? AND booking=1 AND attempt=? AND state=?",
        )
        .run(id, attempt, state);
    }
    this.db
      .query(`UPDATE objective_receipts SET pending=0 WHERE objective_id=?1 AND pending=1 AND
      receipt_id IN (SELECT notice FROM objective_bookings WHERE objective=?1 AND reported=state)`)
      .run(id);
  }

  async submitPage(attempt: string, click: () => Promise<unknown>) {
    this.#clicking.add(attempt);
    try {
      return await click();
    } finally {
      this.#clicking.delete(attempt);
    }
  }

  /** A read begun before the click returned cannot establish its outcome. */
  pageRead(goal: BookingGoal) {
    const attempts = this.history(goal.id).filter(
      (r) => r.state === "checking" && !this.#clicking.has(r.attempt),
    );
    return () => this.#seen.set(goal, new Set(attempts.map((r) => r.attempt)));
  }

  pendingPages(id: string) {
    return this.history(id).filter(
      (row) => row.state === "checking" && JSON.parse(row.destination).kind === "site",
    );
  }

  /** A crash can happen between the durable claim and handing the click to Browse. */
  recoverPages() {
    const rows = this.db
      .query<{ attempt: string }, []>(
        "SELECT attempt FROM objective_bookings WHERE state='checking' AND json_extract(destination,'$.kind')='site'",
      )
      .all();
    for (const row of rows) this.interrupted(row.attempt);
  }

  interrupted(attempt: string) {
    const row = this.get(attempt);
    if (row?.state !== "checking" || row.reported === row.state) return;
    if (this.store.readable(row.objective)?.isUnconfirmed)
      return this.deletedReceipt(row.objective);
    const receiptId = "booking-interrupted:" + attempt;
    this.db.query("UPDATE objective_bookings SET notice=? WHERE attempt=?").run(receiptId, attempt);
    this.store.recordReceipt(row.objective, {
      receiptId,
      explain: true,
      text: pageWarning(row.destination, row.offer),
      sources: [{ kind: "web" }],
    });
  }

  get(attempt: string) {
    return this.db
      .query<Attempt, [string]>(
        "SELECT * FROM objective_bookings LEFT JOIN objective_page_offers USING(attempt) WHERE attempt=?",
      )
      .get(attempt);
  }

  history(id: string, includeClosed = false) {
    return this.db
      .query<Attempt, [string, number]>(
        "SELECT * FROM objective_bookings LEFT JOIN objective_page_offers USING(attempt) WHERE objective=? AND booking=1 AND (? OR state NOT IN ('absent','cancelled')) ORDER BY objective_bookings.rowid DESC",
      )
      .all(id, Number(includeClosed));
  }

  claim(
    goal: BookingGoal,
    input: {
      attempt: string;
      contact: number;
      destination: ObjectiveDestination;
      booking: boolean;
      additional?: string[] | undefined;
      order?: unknown;
      offer?: string;
    },
    signal: AbortSignal,
  ) {
    return inOneTransaction(this.db, () => {
      const { attempt, contact, destination, booking, additional, order } = input;
      const phone = destination.kind === "phone";
      const { grants, purchases } = this.store;
      const action = phone ? "call" : destination.kind === "whatsapp" ? "message" : "book";
      const live = grants.bind(goal, action, contact, destination, signal);
      if (!live || (booking && !live.terms.actions.includes("book")))
        return denied("Check the current goal, contact and permission again.");
      if (booking) {
        const prior = this.history(goal.id);
        if (prior.some((row) => !additional?.includes(row.attempt)))
          return { ...denied("Check the existing booking first. Do not book twice."), prior };
        if (purchases.attempt(goal.id)?.state === "checking")
          return denied("Check the outstanding payment first.");
      }
      const payment =
        order === undefined
          ? undefined
          : purchases.claim(goal, order, signal, { independent: destination.kind === "whatsapp" });
      if (payment && payment.kind !== "claimed") return payment;
      this.db
        .query("INSERT INTO objective_bookings VALUES(?,?,?,?,?,?,?,?,NULL,NULL)")
        .run(
          attempt,
          goal.id,
          live.id,
          contact,
          JSON.stringify(destination),
          Number(booking),
          phone ? "working" : "checking",
          payment?.attempt ?? null,
        );
      if (input.offer)
        this.db.query("INSERT INTO objective_page_offers VALUES (?,?)").run(attempt, input.offer);
      return { kind: "claimed" as const, attempt, payment: payment?.attempt };
    });
  }

  settle(
    row: Attempt,
    state: "booked" | "absent" | "cancelled",
    evidence: string,
    purchaseReceipt = false,
  ) {
    return inOneTransaction(this.db, () => {
      const receiptId = `booking:${row.attempt}:${state}`;
      const changed = this.db
        .query(
          `UPDATE objective_bookings SET state=?1, notice=?4 WHERE attempt=?2 AND objective=?3 AND
          (state='checking' OR (state='absent' AND ?1='booked') OR (state='booked' AND ?1='cancelled'))`,
        )
        .run(state, row.attempt, row.objective, purchaseReceipt ? null : receiptId);
      if (!changed.changes) return false;
      if (row.notice)
        this.db
          .query("UPDATE objective_receipts SET pending=0 WHERE objective_id=? AND receipt_id=?")
          .run(row.objective, row.notice);
      this.store.recordReceipt(row.objective, {
        receiptId,
        // A message_booking_receipt has a durable purchase report of its own.
        observed: state === "absent" || purchaseReceipt,
        explain: true,
        text: `${state}: ${evidence}`,
        sources: [{ kind: "outside" }],
      });
      return true;
    });
  }

  offer(goal: BookingGoal): ObjectiveToolOffer {
    const { id } = goal;
    const attempts = this.history(id, true).map(
      ({ attempt, state, payment, destination, offer }) => ({
        offer,
        destination: JSON.parse(destination),
        attempt,
        state,
        payment,
      }),
    );
    const allows = () =>
      !!this.store.grants.permission(goal, "book") ||
      this.history(id).some((row) => row.state === "checking" || row.state === "booked");
    return {
      grant: { id, allows },
      effectOf: (name) => (name === BOOKING_RESULT ? "grant" : undefined),
      binding: {
        tools: [
          {
            name: BOOKING_RESULT,
            inputSchema: result,
            validateRawArguments: true,
            description:
              "Record the result after checking a reservation. Use cancelled only when the venue confirms it cancelled an existing booking. Include payment if confirmed separately. Only explicit confirmation of no reservation permits another attempt. Missing mail proves nothing. If unclear, leave it open and ask the owner. / Usa cancelled solo si el local confirma que anuló una reserva anterior. Indica el resultado del pago si consta. Comprueba la reserva con el local, la página o un justificante. Solo vuelve a intentarlo si consta que no se hizo. Si hay dudas, consulta a la persona que te lo encargó." +
              (attempts.length ? "\n" + JSON.stringify(attempts) : ""),
          },
        ],
        invoke: async (_, args, { signal }) => {
          const { attempt, outcome, evidence, verifiedBy, payment } = result.parse(args);
          const row = this.get(attempt);
          if (
            signal?.aborted ||
            !row?.booking ||
            row.objective !== id ||
            row.state === "working" ||
            this.#clicking.has(attempt)
          )
            return denied("Wait for this goal's booking attempt to finish.");
          if (payment) {
            if (
              !verifiedBy ||
              !row.payment ||
              !this.store.purchases.settle(id, row.payment, payment)
            )
              return denied("Identify independent confirmation of this payment or guarantee.");
            this.store.recordReceipt(id, {
              receiptId: `booking-payment:${attempt}:${payment}`,
              observed: true,
              text: `${payment}: ${evidence}`,
            });
          }
          if (outcome === "unknown")
            return payment
              ? { recorded: payment, booking: "unknown" }
              : denied("Leave the booking open and ask the owner.");
          if (outcome === "cancelled" && !verifiedBy)
            return denied("Identify the venue's confirmation of cancellation.");
          if (
            row.payment &&
            outcome === "absent" &&
            !this.store.purchases
              .history(id)
              .some((p) => p.attempt === row.payment && p.state === "failed")
          )
            return denied("Verify no payment or guarantee was accepted first.");
          if (payment && row.state === outcome) return { recorded: outcome, payment };
          if (
            JSON.parse(row.destination).kind === "site" &&
            !verifiedBy &&
            !this.#seen.get(goal)?.has(attempt)
          )
            return denied(
              "Read the result on the page or identify the confirmation from the venue, mail or messages.",
            );
          return this.settle(row, outcome, evidence)
            ? { recorded: outcome }
            : denied("Already recorded.");
        },
      },
    };
  }
}
