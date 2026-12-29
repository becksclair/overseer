import {
  objectiveUpdateSchema,
  objectiveGrantSchema,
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
import { fingerprint } from "./portable-mcp-target.ts";
import { ownerTurnsAfter, readConversation } from "./said-elsewhere.ts";

export const allowPurchaseSchema = objectiveUpdateSchema
  .pick({ expectedRevision: true, next: true })
  .required({ next: true })
  .extend({
    action: z.literal("allow_purchase"),
    id: z.string().min(1),
    terms: purchaseTermsSchema,
    readThrough: z
      .string()
      .optional()
      .describe(
        "Only on a retry after reading newer owner messages. Use the readThrough value returned with them. Solo al reintentar después de leer mensajes nuevos, con el valor readThrough recibido.",
      ),
    anotherOrder: z
      .boolean()
      .optional()
      .describe(
        "Only if the owner knows about the earlier purchase and requests another order. A reply about the old price or seats is insufficient.",
      ),
  });

export const allowGrantSchema = allowPurchaseSchema
  .pick({ id: true, expectedRevision: true, next: true, anotherOrder: true, readThrough: true })
  .extend({
    action: z.literal("allow_grant"),
    grant: objectiveGrantSchema,
    undelivered: z
      .string()
      .optional()
      .describe(
        "Chat ID only when the owner confirms the earlier uncertain message never arrived and asks you to send it again. Solo si confirma que no llegó y te pide reenviarlo.",
      ),
    terms: purchaseTermsSchema
      .optional()
      .describe("For a paid booking, the order the owner authorized in this same conversation."),
  });

export type ObjectiveLine = {
  callId: () => Promise<string | undefined>;
  afterHangUp: () => boolean;
};

export const missingPhoneTurn = (line: ObjectiveLine) =>
  ({
    kind: "denied",
    reason: line.afterHangUp()
      ? "The call ended without a saved owner turn for this change. Tell the owner in chat that it was not made."
      : "There is no saved owner turn on this unlocked call. Retry when the transcript arrives.",
  }) as const;

export async function allowPurchase(
  ledger: Ledger,
  thread: ThreadObjectives,
  request: z.output<typeof allowPurchaseSchema | typeof allowGrantSchema>,
  sources: Sources,
  turn: () => TurnRef | TurnRef[] | undefined,
  browse: Browse | undefined,
  judge: PurchaseJudge | undefined,
  signal: AbortSignal,
  timeZone?: string,
  phone?: ObjectiveLine,
) {
  const refused = {
    kind: "denied",
    reason:
      "The owner's words did not establish this permission. Discuss what remains unclear in the conversation.",
  };
  const unavailable = {
    kind: "denied",
    reason: `The confirmation service could not check this request. Retry ${request.action} yourself. If it stays unavailable, tell the owner the check failed and nothing was authorized. Do not ask the owner to confirm again.`,
  };
  const requestTurns = () => {
    const current = turn();
    return Array.isArray(current) ? current : current ? [current] : [];
  };
  const { id, terms, expectedRevision, next } = request;
  const anotherOrder = terms && request.anotherOrder;
  const opened = thread.read(id);
  if (!opened) return { kind: "denied" as const, reason: "No such objective" };
  if (opened.objective.isUnconfirmed)
    return {
      kind: "denied" as const,
      reason: "The owner needs to confirm that this objective should continue.",
    };
  const chat = request.action === "allow_grant" && request.undelivered;
  const failed = chat ? ledger.objectives.pendingMessage(id, chat) : undefined;
  if (chat && !failed) return { kind: "denied", reason: "No unresolved message in this chat." };
  const { purchases } = ledger.objectives;
  const phoneCall = phone && (await phone.callId());
  if (phone && !phoneCall) return missingPhoneTurn(phone);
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
  if (terms && bought().length && !anotherOrder) return alreadyBought();
  let ready: boolean | undefined = browse ? undefined : false;
  let probe: AbortController | undefined;
  let turns: TurnRef[];
  let from: TurnRef;
  try {
    let retry = true;
    for (;;) {
      turns = requestTurns();
      const last = turns.at(-1);
      if (signal.aborted) return unavailable;
      if (!last) return phone ? missingPhoneTurn(phone) : refused;
      from = last;
      const onLine = () =>
        phoneCall ? purchases.phoneDialogue(last.sessionId, phoneCall) : undefined;
      const spoken = onLine();
      const words = spoken
        ? turns.flatMap((origin) =>
            origin.sessionId === last.sessionId
              ? spoken.filter((line) => line.role === "user" && line.id === origin.id)
              : [],
          )
        : turns.flatMap((origin) => ledger.objectives.origin({ origin }) ?? []);
      if (words.length !== turns.length) return phone ? missingPhoneTurn(phone) : refused;
      // In chat Kate has the conversation. A call delegates only part of it, so the
      // spoken request still needs to be checked against the recorded dialogue.
      if (
        opened.objective.isPaused &&
        words.at(-1)!.at <= (opened.objective.pausedAt ?? opened.objective.updatedAt)
      )
        return {
          kind: "denied" as const,
          reason: "The owner paused this goal after that request. Leave it paused.",
        };
      if (!phone && words.every((word) => "isSpoken" in word && !word.isSpoken)) {
        const newer = ownerTurnsAfter(ledger.database, last);
        if (newer.length) {
          const readThrough = fingerprint([
            id,
            opened.objective.revision,
            last,
            newer.map((row) => row.eventId),
          ]);
          if (request.readThrough !== readThrough)
            return {
              kind: "untrusted" as const,
              source: "objective",
              sourceLabels: opened.sources,
              data: {
                ok: false as const,
                reason:
                  "Newer owner messages arrived. Decide what still stands in light of them and the current agreement. If still authorized, retry with readThrough. No new confirmation is needed.",
                newer: newer.map(({ at, text }) => ({ at, text })),
                readThrough,
                current: opened.objective,
              },
            };
        }
        break;
      }
      if (!judge) return unavailable;
      if (browse && terms && !probe) {
        probe = new AbortController();
        void browserReady(browse, AbortSignal.any([signal, probe.signal])).then((value) => {
          ready = value;
        });
      }
      const conversation = (lines = onLine()) =>
        lines?.map(({ id: eventId, role, text }) => ({
          role,
          text: withoutCredentials(text),
          ...(role === "user" &&
            turns.some((origin) => origin.id === eventId) && { inRequest: true as const }),
        })) ?? readConversation(ledger.database, last.sessionId, [], turns).lines;
      const byOwner = (lines: ReturnType<typeof conversation>) =>
        lines.filter((line) => line.role !== "assistant");
      const dialogue = conversation(spoken);
      if (dialogue.filter((line) => line.inRequest).length !== turns.length) return unavailable;
      const yes = await judge(
        {
          dialogue,
          turn: words.map((word) => withoutCredentials(word.text)).join("\n"),
          at: words.at(-1)!.at,
          timeZone,
          ...(request.action === "allow_grant"
            ? {
                grant: request.grant,
                goal: opened.objective.goal,
                ...(terms && { terms }),
                ...(failed && { undelivered: { recipient: failed.recipient, text: failed.text } }),
              }
            : { terms: request.terms }),
          ...(anotherOrder && orders.length && { previousOrders: orders }),
        },
        signal,
      ).catch(() => undefined);
      if (phone && (await phone.callId()) !== phoneCall)
        return {
          kind: "denied" as const,
          reason:
            "The phone call changed before the permission could be saved. Check with the owner in chat.",
        };
      if (signal.aborted) return unavailable;
      if (
        !Bun.deepEquals(turns, requestTurns()) ||
        !Bun.deepEquals(byOwner(dialogue), byOwner(conversation()))
      )
        continue;
      if (yes === true) break;
      if (yes === false) return refused;
      if (!retry) return unavailable;
      retry = false;
    }
  } finally {
    probe?.abort();
  }
  if (terms && bought().some((row) => !orders.some((order) => order.attempt === row.attempt)))
    return alreadyBought();
  const by = { turn: from, earlier: turns.slice(0, -1), sources, ...(phoneCall && { phoneCall }) };
  if (request.action === "allow_grant") {
    const { sources: sourceLabels, ...data } = thread.change("allowGrant", by, id, {
      expectedRevision,
      next,
      grant: request.grant,
      ...(failed && { undelivered: failed.attempt }),
      ...(terms && { purchase: terms }),
      ...(anotherOrder && { afterOrders: orders.map((order) => order.attempt) }),
    });
    return { kind: "untrusted", source: "objective", sourceLabels, data };
  }
  const { sources: sourceLabels, ...data } = thread.change("allowPurchase", by, id, {
    expectedRevision,
    terms: request.terms,
    next,
    ...(anotherOrder && { afterOrders: orders.map((order) => order.attempt) }),
  });
  return {
    kind: "untrusted",
    source: "objective",
    sourceLabels,
    data: {
      ...data,
      ...(data.ok && { objective: { ...data.objective, orders } }),
      browser:
        ready === undefined
          ? "not checked yet — check before the sale"
          : ready
            ? "connected"
            : "unavailable — tell the owner now and arrange a check before the sale",
    },
  };
}
