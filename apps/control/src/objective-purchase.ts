import {
  objectiveUpdateSchema,
  purchaseTermsSchema,
  type Sources,
  type TurnRef,
} from "@overseer/protocol";
import type { PurchaseJudge } from "@overseer/provider-openai";
import { z } from "zod";
import { withoutCredentials } from "./context-pointers.ts";
import type { Ledger } from "./ledger.ts";
import type { ThreadObjectives } from "./objective-access.ts";
import { browserReady, type Browse } from "./objective-browse.ts";
import { readConversation } from "./said-elsewhere.ts";

export const allowPurchaseSchema = objectiveUpdateSchema
  .pick({ expectedRevision: true, next: true })
  .required({ next: true })
  .extend({
    action: z.literal("allow_purchase"),
    id: z.string().min(1),
    terms: purchaseTermsSchema,
    anotherOrder: z
      .boolean()
      .optional()
      .describe(
        "Only if the owner knows about the earlier purchase and requests another order. A reply about the old price or seats is insufficient.",
      ),
  });

export async function allowPurchase(
  ledger: Ledger,
  thread: ThreadObjectives,
  request: z.output<typeof allowPurchaseSchema>,
  sources: Sources,
  turn: () => TurnRef | undefined,
  browse: Browse | undefined,
  judge: PurchaseJudge | undefined,
  signal: AbortSignal,
  timeZone?: string,
) {
  const refused = {
    kind: "denied",
    reason:
      "The owner's words did not establish this permission. Discuss what remains unclear in the conversation.",
  };
  const from = turn();
  if (!from || !judge) return refused;
  const words = ledger.objectives.origin({ origin: from });
  if (!words) return refused;
  const { id, terms, expectedRevision, next, anotherOrder } = request;
  const opened = thread.read(id);
  if (!opened || opened.objective.isUnconfirmed) return refused;
  const { purchases } = ledger.objectives;
  const orders = purchases.orders(id);
  const bought = () => purchases.attempts(id).filter((row) => row.state === "bought");
  const alreadyBought = () => ({
    kind: "untrusted" as const,
    source: "objective",
    sourceLabels: opened.sources,
    data: {
      ok: false as const,
      orders: purchases.orders(id),
      reason:
        "The order already went through. Tell the owner. Only an informed request for another purchase can start one.",
    },
  });
  if (bought().length && !anotherOrder) return alreadyBought();
  const conversation = () => readConversation(ledger.database, from.sessionId).lines;
  const byOwner = (lines: ReturnType<typeof conversation>) =>
    lines.filter((line) => line.role !== "assistant");
  const dialogue = conversation();
  const [yes, ready] = await Promise.all([
    judge(
      {
        dialogue,
        turn: withoutCredentials(words.text),
        at: words.at,
        timeZone,
        terms,
        ...(anotherOrder && orders.length && { previousOrders: orders }),
      },
      signal,
    ),
    browserReady(browse, signal),
  ]);
  if (
    !yes ||
    signal.aborted ||
    !Bun.deepEquals(from, turn()) ||
    !Bun.deepEquals(byOwner(dialogue), byOwner(conversation()))
  )
    return refused;
  if (bought().some((row) => !orders.some((order) => order.attempt === row.attempt)))
    return alreadyBought();
  const { sources: sourceLabels, ...data } = thread.change(
    "allowPurchase",
    { turn: from, sources },
    id,
    {
      expectedRevision,
      terms,
      next,
      ...(anotherOrder && { afterOrders: orders.map((order) => order.attempt) }),
    },
  );
  return {
    kind: "untrusted",
    source: "objective",
    sourceLabels,
    data: {
      ...data,
      ...(data.ok && { objective: { ...data.objective, orders } }),
      browser: ready
        ? "connected"
        : "unavailable — tell the owner now and arrange a check before the sale",
    },
  };
}
