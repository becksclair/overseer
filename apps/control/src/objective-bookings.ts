import type { Database } from "bun:sqlite";
import type { Objective, ObjectiveDestination } from "@overseer/protocol";
import { z } from "zod";
import { inOneTransaction } from "./leg-reads.ts";
import type { ObjectiveStore } from "./objective-store.ts";
import type { ObjectiveToolOffer } from "./objective-authority.ts";

export type BookingGoal = Pick<Objective, "id" | "limits" | "revision">;
type Destination = Exclude<ObjectiveDestination, { kind: "whatsapp" }>;
type Attempt = {
  attempt: string;
  objective: string;
  grant_id: string;
  contact: number;
  destination: string;
  booking: number;
  state: "working" | "checking" | "booked" | "absent";
  payment: string | null;
};

export const another = z
  .array(z.string())
  .optional()
  .describe(
    "Only for a distinct additional booking the owner wanted. Identify all bookings already made for this goal.",
  );
export const BOOKING_RESULT = "booking_outcome";
const result = z.strictObject({
  attempt: z.string(),
  outcome: z.enum(["booked", "absent", "unknown"]),
  evidence: z
    .string()
    .trim()
    .min(1)
    .describe("What the venue, page or confirmation actually says and where you found it."),
});
const denied = (reason: string) => ({ kind: "denied" as const, reason });

/** A single record across channels. A broken connection does not free the goal to book elsewhere. */
export class ObjectiveBookings {
  constructor(
    readonly db: Database,
    readonly store: ObjectiveStore,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS objective_bookings (
      attempt TEXT PRIMARY KEY, objective TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      grant_id TEXT NOT NULL, contact INTEGER NOT NULL, destination TEXT NOT NULL,
      booking INTEGER NOT NULL, state TEXT NOT NULL, payment TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS bookings_by_objective ON objective_bookings(objective)`);
  }

  get(attempt: string) {
    return this.db
      .query<Attempt, [string]>("SELECT * FROM objective_bookings WHERE attempt=?")
      .get(attempt);
  }

  history(id: string) {
    return this.db
      .query<Attempt, [string]>(
        "SELECT * FROM objective_bookings WHERE objective=? AND booking=1 AND state<>'absent' ORDER BY rowid DESC",
      )
      .all(id);
  }

  claim(
    goal: BookingGoal,
    input: {
      attempt: string;
      contact: number;
      destination: Destination;
      booking: boolean;
      additional?: string[] | undefined;
      order?: unknown;
    },
    signal: AbortSignal,
  ) {
    return inOneTransaction(this.db, () => {
      const { attempt, contact, destination, booking, additional, order } = input;
      const phone = destination.kind === "phone";
      const { grants, purchases } = this.store;
      const live = grants.bind(goal, phone ? "call" : "book", contact, destination, signal);
      if (!live || (booking && !live.terms.actions.includes("book")))
        return denied("Check the current goal, contact and permission again.");
      if (booking) {
        const prior = this.history(goal.id);
        if (prior.some((row) => row.state !== "booked" || !additional?.includes(row.attempt)))
          return { ...denied("Check the existing booking first. Do not book twice."), prior };
        if (purchases.attempt(goal.id)?.state === "checking")
          return denied("Check the outstanding payment first.");
      }
      const payment = order === undefined ? undefined : purchases.claim(goal, order, signal);
      if (payment && payment.kind !== "claimed") return payment;
      this.db
        .query("INSERT INTO objective_bookings VALUES(?,?,?,?,?,?,?,?)")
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
      return { kind: "claimed" as const, attempt };
    });
  }

  settle(row: Attempt, state: "booked" | "absent", evidence: string) {
    return inOneTransaction(this.db, () => {
      const changed = this.db
        .query(
          "UPDATE objective_bookings SET state=? WHERE attempt=? AND (state='checking' OR (state='absent' AND ?='booked'))",
        )
        .run(state, row.attempt, state);
      if (!changed.changes) return false;
      this.store.recordReceipt(row.objective, {
        receiptId: `booking:${row.attempt}:${state}`,
        text: `${state}: ${evidence}`,
        sources: [{ kind: "outside" }],
      });
      return true;
    });
  }

  offer(goal: BookingGoal): ObjectiveToolOffer {
    const { id } = goal;
    const attempts = this.history(id).map(({ attempt, state }) => ({ attempt, state }));
    const allows = () =>
      !!this.store.grants.permission(goal, "book") ||
      this.history(id).some((row) => row.state === "checking");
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
              "Record the real outcome after checking a broken-off booking. Only explicit confirmation of no reservation permits another attempt. Missing mail proves nothing. If unclear, leave it open and ask the owner. Check payments separately. / Tras una interrupción comprueba la reserva con el local, la página o un justificante. Solo vuelve a intentarlo si consta que no se hizo. Si hay dudas, consulta a la persona que te lo encargó." +
              (attempts.length ? "\n" + JSON.stringify(attempts) : ""),
          },
        ],
        invoke: async (_, args, { signal }) => {
          const { attempt, outcome, evidence } = result.parse(args);
          const row = this.get(attempt);
          if (signal?.aborted || !row?.booking || row.objective !== id || row.state === "working")
            return denied("Wait for this goal's booking attempt to finish.");
          if (outcome === "unknown") return denied("Leave the booking open and ask the owner.");
          if (
            row.payment &&
            outcome === "absent" &&
            !this.store.purchases
              .history(id)
              .some((p) => p.attempt === row.payment && p.state === "failed")
          )
            return denied("Verify no payment or guarantee was accepted first.");
          return this.settle(row, outcome, evidence)
            ? { recorded: outcome }
            : denied("Already recorded.");
        },
      },
    };
  }
}
