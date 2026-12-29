import type { Objective } from "@overseer/protocol";
import { z } from "zod";
import { another } from "./objective-bookings.ts";
import { ObjectiveReplies } from "./objective-replies.ts";
import type { Ledger } from "./ledger.ts";
import { inOneTransaction } from "./leg-reads.ts";
import type { ObjectiveToolOffer } from "./objective-authority.ts";
import type {
  AllowedCallOutcome,
  PortableMcpCallAuthorization,
  PortableMcpPool,
} from "./portable-mcp-pool.ts";
import { fingerprint } from "./portable-mcp-target.ts";
import { objectiveOrder } from "./purchase.ts";
import { whatsappMessageSchema, whatsappServer, type WhatsAppRead } from "./whatsapp-awareness.ts";

type Snapshot = Pick<Objective, "id" | "limits" | "revision">;
import type { ObjectiveMessageAttempt as Attempt } from "./objective-store.ts";
const address = z.string().trim().min(1);
const target = z.strictObject({
  contact: z.int().nonnegative().describe("Zero-based index in this grant's contacts."),
  chatId: address.describe(
    "Exact WhatsApp chat ID, including for a place you chose for an agreed role.",
  ),
});
const bookingResult = z.strictObject({
  outcome: z
    .enum(["bought", "failed"])
    .optional()
    .describe("Omit to read the chat. Only record a definite outcome after reading it."),
});
const sendInput = target.extend({
  text: address,
  price: objectiveOrder
    .pick({ total: true, currency: true })
    .optional()
    .describe("Known total price, including the amount due at the venue."),
  additional: another,
  withdraw: z
    .string()
    .optional()
    .describe(
      "For a message withdrawing an unanswered free reservation request before acceptance, identify its attempt. Check the conversation first. / Si retiras una solicitud gratuita aún sin aceptar, identifica el intento.",
    ),
  booking: z
    .union([z.literal("free"), objectiveOrder])
    .optional()
    .describe(
      "For a reservation request use free when nothing is due now and reserving creates no payment obligation. Put the bill payable at the venue in price. A paid commitment needs the complete order and purchase permission. Omit booking for questions, withdrawals or replies about the same request, including accepting another time in this chat. / Usa free si no hay que pagar ahora ni se contrae una obligación de pago al reservar. El importe a pagar allí va en price. Omite booking al preguntar, retirar la petición o responder sobre ella, incluso al aceptar otra hora en el mismo chat.",
    ),
});
const conversation = z.object({
  chats: z.array(
    z.object({
      id: address,
      kind: z.string(),
      name: z.string(),
      phone: z.string().nullish(),
      is_self_chat: z.boolean().optional(),
    }),
  ),
  messages: z.array(whatsappMessageSchema).nullish(),
  next_cursor: address.nullish(),
});
const draft = z.object({
  proposal_id: address,
  proof: address,
  state: z.literal("pending"),
  sent: z.literal(false),
});
const result = z.object({
  proposal_id: address,
  state: z.enum(["accepted", "failed", "cancelled", "expired", "sending", "unknown", "pending"]),
  sent: z.boolean().nullable(),
});
const dataOf = (data: unknown) => (typeof data === "string" ? JSON.parse(data) : data);
const denied = (reason: string) => ({ kind: "denied", reason });
const reply = (data: unknown) => ({
  kind: "untrusted",
  source: "whatsapp",
  sourceLabels: [{ kind: "whatsapp" }],
  data,
});
const readChat = "objective_chat";
const sendMessage = "objective_message";
const paymentReceipt = "message_booking_receipt";
export const OBJECTIVE_MESSAGE_TOOLS = [readChat, sendMessage, paymentReceipt];

export class ObjectiveMessages {
  readonly replies: ObjectiveReplies;
  // A readable chat with no receipt tells us nothing more until the next activity.
  readonly #checked = new Map<string, string>();
  readonly #sending = new Map<string, Set<Promise<unknown>>>();

  /** Cancelling a check stops further actions. Let an in-flight receipt reach the ledger. */
  async settled(id: string) {
    await Promise.allSettled(this.#sending.get(id) ?? []);
  }

  constructor(
    private readonly ledger: Ledger,
    private readonly read: WhatsAppRead,
    private readonly call: PortableMcpPool["callTool"],
    private readonly enabled: () => boolean,
  ) {
    this.replies = new ObjectiveReplies(ledger, enabled);
  }

  get bookings() {
    return this.ledger.objectives.bookings;
  }

  history(id: string) {
    return this.ledger.database
      .query<{ recipient: string; chatId: string; text: string; state: string }, [string]>(
        "SELECT recipient,chat_id AS chatId,body AS text,state FROM objective_messages WHERE objective_id=? AND state <> 'failed' AND (body<>'' OR attempt IN (SELECT attempt FROM objective_redacted_messages)) ORDER BY rowid",
      )
      .all(id);
  }

  pending(id: string) {
    return this.ledger.objectives.pendingMessage(id);
  }

  async readCurrent(chatId: string, signal: AbortSignal, cursor?: string) {
    const raw = await this.read(
      "read_messages",
      { chat_id: chatId, ...(cursor && { cursor }) },
      signal,
    );
    const page = conversation.parse(dataOf(raw));
    const chat = page.chats.find((c) => c.id === chatId);
    if (!chat || chat.kind !== "direct" || chat.is_self_chat)
      throw new Error("The direct chat could not be verified.");
    return {
      chat,
      messages: (page.messages ?? []).filter((m) => m.chat_id === chatId),
      older: page.next_cursor,
    };
  }

  async checkOutstanding(id: string, signal: AbortSignal) {
    const chats = this.ledger.database
      .query<{ chat: string }, [string]>(
        "SELECT chat_id AS chat FROM objective_messages WHERE objective_id=? AND state='checking' ORDER BY rowid",
      )
      .all(id);
    if (!chats.length) return;
    const deliveries = [];
    for (const { chat } of chats) {
      signal.throwIfAborted();
      const attempt = this.ledger.objectives.pendingMessage(id, chat);
      if (attempt) deliveries.push(await this.reconcile(id, signal, attempt));
    }
    return deliveries;
  }

  /** An absent message is never proof of a failed send. */
  async reconcile(id: string, signal: AbortSignal, attempt = this.pending(id)) {
    if (!attempt) return;
    const redacted =
      !attempt.text &&
      this.ledger.database
        .query<{ digest: string }, [string]>(
          "SELECT digest FROM objective_redacted_messages WHERE attempt=?",
        )
        .get(attempt.attempt);
    let cursor: string | undefined;
    const seen = new Set<string>();
    try {
      do {
        const page = await this.readCurrent(attempt.chatId, signal, cursor);
        for (const row of page.messages) {
          if (row.id === attempt.afterId) return { ...attempt, state: "unknown" };
          if (
            row.from_me &&
            row.origin === "connector" &&
            typeof row.text === "string" &&
            (redacted ? fingerprint(row.text) === redacted.digest : row.text === attempt.text) &&
            row.send_outcome === "accepted"
          ) {
            this.#settle(id, attempt, "sent");
            return { ...attempt, state: "sent" };
          }
        }
        cursor = page.older ?? undefined;
        if (!cursor || seen.has(cursor)) break;
        seen.add(cursor);
      } while (!signal.aborted);
    } catch {
      signal.throwIfAborted();
      return { ...attempt, state: "unknown", unread: true };
    }
    return { ...attempt, state: "unknown" };
  }

  #settle(id: string, attempt: Attempt, state: "sent" | "failed" | "checking") {
    const { database, objectives } = this.ledger;
    inOneTransaction(database, () => {
      const row = database
        .query<{ id: string; body: string; recipient: string }, [string, string]>(
          "UPDATE objective_messages SET state=? WHERE attempt=? AND state='checking' RETURNING objective_id AS id,body,recipient",
        )
        .get(state, attempt.attempt);
      if (!row || objectives.readable(row.id)?.isUnconfirmed) return;
      const moved = id !== row.id;
      const recipient = row.recipient || "the contact";
      const text = row.body || "(removed)";
      id = row.id;
      if (state === "failed") {
        if (attempt.payment) objectives.purchases.settle(id, attempt.payment, "failed");
        objectives.undeliveredRequest(attempt.attempt);
      }
      if (state === "sent") {
        // A late send can contradict a previous check of the venue's records.
        if (
          database
            .query(
              "UPDATE objective_bookings SET state='checking', notice=NULL, reported=NULL WHERE attempt=? AND state='absent'",
            )
            .run(attempt.attempt).changes
        )
          objectives.recordReceipt(id, {
            receiptId: "message-late:" + attempt.attempt,
            text: `A reservation request previously thought absent reached ${attempt.recipient}. Check this request and any replacement with the venue.`,
            sources: [{ kind: "whatsapp", ref: attempt.chatId }],
            explain: true,
          });
        const withdrawal = database
          .query<{ request: string }, [string]>(
            "SELECT request FROM objective_booking_withdrawals WHERE message=?",
          )
          .get(attempt.attempt);
        const request = withdrawal && this.bookings.get(withdrawal.request);
        if (request?.state === "checking")
          this.bookings.settle(
            request,
            "absent",
            "Withdrew the unanswered reservation request by message.",
          );
      }
      if (moved && objectives.grants.current(id)) {
        objectives.recordReceipt(id, {
          receiptId: "message-" + attempt.attempt + state,
          text: `Message to ${recipient} (${state}): ${text}`,
          sources: [{ kind: "whatsapp", ref: attempt.chatId }],
        });
      } else if (!objectives.grants.current(id)) {
        const outcome =
          state === "sent"
            ? `I stopped. This message to ${recipient} had already gone out: “${text}” That alone confirms no booking. I won’t send anything else for this goal.`
            : state === "failed"
              ? `I stopped before the message to ${recipient} went out. I won’t send it.`
              : `I stopped while sending this to ${recipient}: “${text}” I couldn’t verify whether it went out. I won’t send it again.`;
        objectives.recordReceipt(id, {
          receiptId: "message-" + attempt.attempt + state,
          text: outcome,
          explain: true,
          sources: [{ kind: "whatsapp", ref: attempt.chatId }],
        });
      }
    });
  }

  /** A connector failure identifies the exact proposal, even after a restart. */
  failed(proposal: string) {
    const { database, objectives } = this.ledger;
    return inOneTransaction(database, () => {
      const row = database
        .query<
          {
            id: string;
            attempt: string;
            payment: string | null;
            recipient: string;
            chatId: string;
            state: string;
          },
          [string]
        >(
          "SELECT objective_id AS id,attempt,payment,recipient,chat_id AS chatId,state FROM objective_messages WHERE proposal=?",
        )
        .get(proposal);
      if (!row) return false;
      if (row.state === "failed") return true;
      this.activity(row.chatId);
      database.query("UPDATE objective_messages SET state='failed' WHERE proposal=?").run(proposal);
      if (row.payment) objectives.purchases.settle(row.id, row.payment, "failed");
      objectives.undeliveredRequest(row.attempt);
      const reopened =
        row.state === "sent" &&
        database
          .query(`UPDATE objective_bookings SET state='checking'
        WHERE state='absent' AND attempt=(SELECT request FROM objective_booking_withdrawals WHERE message=?)`)
          .run(row.attempt).changes;

      if (!objectives.readable(row.id)?.isUnconfirmed)
        objectives.recordReceipt(row.id, {
          receiptId: "send-failed-" + proposal,
          text: reopened
            ? `The withdrawal did not reach ${row.recipient}. Check the original reservation request and any replacement with the venue.`
            : row.recipient
              ? `WhatsApp could not deliver the message to ${row.recipient}.`
              : "WhatsApp could not deliver the message.",
          sources: [{ kind: "whatsapp", ref: row.chatId }],
          explain: true,
        });
      return true;
    });
  }

  activity(chatId: string) {
    for (const [attempt, chat] of this.#checked) if (chat === chatId) this.#checked.delete(attempt);
  }

  /** A stopped goal has no next run in which to inspect a send interrupted by a restart. */
  async recoverStopped(signal: AbortSignal) {
    if (!this.enabled()) return this.#checked.clear();
    const { database, objectives } = this.ledger;
    const pending = database
      .query<{ id: string; chatId: string }, []>(
        "SELECT objective_id AS id,chat_id AS chatId FROM objective_messages WHERE state='checking'",
      )
      .all();
    for (const { id, chatId } of pending) {
      if (signal.aborted || !this.enabled()) return;
      if (
        this.#sending.has(id) ||
        objectives.grants.current(id) ||
        objectives.readable(id)?.isUnconfirmed
      )
        continue;
      const attempt = objectives.pendingMessage(id, chatId);
      if (!attempt || this.#checked.has(attempt.attempt)) continue;
      // Activity during the read invalidates it too.
      this.#checked.set(attempt.attempt, chatId);
      let checked = false;
      try {
        const delivery = await this.reconcile(id, signal, attempt);
        if (delivery?.state === "unknown") {
          this.#settle(id, attempt, "checking");
          checked = !("unread" in delivery);
        }
      } finally {
        if (!checked) this.#checked.delete(attempt.attempt);
      }
    }
  }

  /** A paused goal may still owe a receipt for a charge it incurred by message. */
  #payment(id: string) {
    return this.ledger.database
      .query<
        { attempt: string; chatId: string; booking: string },
        [string]
      >(`SELECT payment AS attempt,chat_id AS chatId, m.attempt AS booking
      FROM objective_messages m JOIN objective_purchase_attempts p ON p.attempt=m.payment
      WHERE m.objective_id=? AND p.state='checking'`)
      .get(id);
  }

  offer(objective: Snapshot): ObjectiveToolOffer {
    const { id } = objective;
    const { grants } = this.ledger.objectives;
    const current = () => this.enabled() && !!grants.permission(objective, "message");
    const seen = new Map<string, string>();
    let observedPayment: string | undefined;
    return {
      grant: { id, allows: current },
      purchase: { id, allows: () => this.enabled() && !!this.#payment(id) },
      effectOf: (name) => (name === paymentReceipt ? "purchase" : "grant"),
      binding: {
        tools: [
          {
            name: paymentReceipt,
            inputSchema: bookingResult,
            validateRawArguments: true,
            description:
              "Check a paid booking made by message. Read the actual chat here, then record only a confirmed booking or a certain failure without charge. Comprueba en el chat la reserva de pago y anota solo un resultado seguro.",
          },
          {
            name: readChat,
            inputSchema: target.extend({ cursor: address.optional() }),
            validateRawArguments: true,
            description:
              "Read the actual conversation, newest first. Mind anything the owner answered personally. Lee el chat actual, incluida cualquier respuesta de la persona que te hizo el encargo.",
          },
          {
            name: sendMessage,
            inputSchema: sendInput,
            validateRawArguments: true,
            description:
              "Write or reply within this grant after reading the chat. Include the known total in price and a reservation request in booking. Record a confirmed reservation with booking_outcome. A sent message alone confirms nothing. Escribe o responde dentro del encargo tras leer el chat. Indica el coste total en price y en booking si el mensaje compromete una reserva.",
          },
        ],
        invoke: async (name, args, call) => {
          const signal = call.signal ?? new AbortController().signal;
          if (name === paymentReceipt) {
            const payment = this.#payment(id);
            if (!payment) return denied("No outstanding booking by message.");
            const { outcome } = bookingResult.parse(args);
            const page = await this.readCurrent(payment.chatId, signal);
            signal.throwIfAborted();
            const receipt = fingerprint([payment.attempt, page.chat, page.messages]);
            if (outcome && observedPayment === receipt) {
              const saved = inOneTransaction(this.ledger.database, () => {
                if (!this.ledger.objectives.purchases.settle(id, payment.attempt, outcome))
                  return false;
                const row = this.bookings.get(payment.booking);
                if (row)
                  this.bookings.settle(
                    row,
                    outcome === "bought" ? "booked" : "absent",
                    outcome === "bought"
                      ? "Booking and payment confirmed in chat."
                      : "Venue confirmed no booking or charge in chat.",
                    true,
                  );
                return true;
              });
              return saved ? reply({ outcome }) : denied("The payment has changed.");
            }
            observedPayment = receipt;
            return reply({ ...page, attempt: payment.attempt, recorded: false });
          }
          const { chatId, contact } = target.loose().parse(args);
          const person = grants.permission(objective, "message")?.terms.contacts[contact];
          if (
            !person ||
            ("destination" in person &&
              (person.destination.kind !== "whatsapp" || person.destination.chatId !== chatId))
          )
            return denied("This chat is outside the grant.");
          const cursor =
            name === readChat
              ? z.object({ cursor: address.optional() }).parse(args).cursor
              : undefined;
          const page = await this.readCurrent(chatId, signal, cursor);
          const version = fingerprint([page.chat, page.messages]);
          if (name === readChat || seen.get(chatId) !== version) {
            if (!cursor) seen.set(chatId, version);
            return reply({
              ...page,
              ...(name === sendMessage && {
                sent: false,
                reason: "Read the current conversation and reconsider the message.",
              }),
            });
          }
          const sends = this.#sending.get(id) ?? new Set<Promise<unknown>>();
          const send = this.#send(objective, sendInput.parse(args), page, signal);
          this.#sending.set(id, sends.add(send));
          try {
            return await send;
          } finally {
            sends.delete(send);
            if (!sends.size) this.#sending.delete(id);
          }
        },
      },
    };
  }

  async #send(
    objective: Snapshot,
    input: z.output<typeof sendInput>,
    page: Awaited<ReturnType<ObjectiveMessages["readCurrent"]>>,
    signal: AbortSignal,
  ) {
    const { chatId, text, contact, booking, price, withdraw, additional } = input;
    const { id } = objective;
    const { database, objectives } = this.ledger;
    const { grants } = objectives;
    const live = grants.permission(objective, "message");
    const current = () =>
      !signal.aborted && this.enabled() && !!grants.permission(objective, "message");
    const anotherLead = () =>
      database
        .query(
          "SELECT 1 FROM objective_receipts WHERE objective_id=? AND pending=1 AND chat_id=? AND lead<>?",
        )
        .get(id, chatId, id);
    const handled = "The other goal is handling the answer in this chat.";
    if (anotherLead()) return denied(handled);
    const pending = objectives.pendingMessage(id, chatId);
    if (pending) return reply(await this.reconcile(id, signal, pending));
    const withdrawn = "This goal or its permission has changed. Check the latest instructions.";
    if (!live || !current()) return denied(withdrawn);
    if (booking && !live.terms.actions.includes("book"))
      return denied("This grant covers messaging but not a booking.");
    const withdrawing = () => {
      const row = withdraw && this.bookings.get(withdraw);
      return (
        row &&
        !booking &&
        row.objective === id &&
        !row.payment &&
        row.state === "checking" &&
        Bun.deepEquals(JSON.parse(row.destination), { kind: "whatsapp", chatId })
      );
    };
    if (withdraw && !withdrawing()) return denied("Identify an unanswered request in this chat.");
    const paid = booking && booking !== "free";
    const purchase = paid && objective.limits.find((item) => item.purchase);
    // The full price can include the balance due at the venue. Only the order
    // itself must fit the separate purchase permission for a deposit.
    const limit = live.terms.spend;
    const separate = purchase && !purchase.purchaseGrantId && purchase.spend;
    if (
      limit &&
      price &&
      (price.currency !== limit.currency || price.total > limit.max) &&
      !(separate && price.currency === separate.currency && price.total <= separate.max)
    )
      return denied("This price is outside the owner’s limit.");
    const request = fingerprint([chatId, page.messages.find((m) => !m.from_me)?.id ?? null, text]);
    const prior = database
      .query<{ state: string }, [string, string]>(
        "SELECT state FROM objective_messages WHERE objective_id=? AND request=? AND state<>'failed'",
      )
      .get(id, request);
    const attempt = crypto.randomUUID();
    if (prior) return reply({ state: prior.state, alreadyAttempted: true });
    if (paid && !purchase)
      return denied(
        "Nothing sent because this order lacks purchase permission — if reserving costs nothing and payment is due only at the venue, use booking='free' with the total in price.",
      );
    const prepared = await this.call(
      whatsappServer,
      "prepare_draft",
      { chat_id: chatId, text },
      {
        signal,
        isStopped: () => !current(),
        authorize: ({ tool }) => current() && !tool.sendsMessage,
      },
    );
    const parsed = !prepared.isError && draft.safeParse(dataOf(prepared.data));
    if (!parsed || !parsed.success)
      return denied("WhatsApp could not prepare the message. Nothing sent.");
    const { proposal_id, proof } = parsed.data;
    let recorded: Attempt | undefined;
    let outcome: Promise<AllowedCallOutcome> | undefined;
    let refused: string | undefined;
    const refuse = (reason: string) => {
      refused = reason;
      return false;
    };
    const authorize: PortableMcpCallAuthorization = async (review) => {
      if (!current()) return refuse(withdrawn);
      if (recorded) return false;
      if (review.requestChanged) return refuse("The connector changed the request during review.");
      const { message } = review;
      if (
        !message ||
        !("kind" in message) ||
        message.kind !== "chat" ||
        message.text !== text ||
        message.recipient.kind !== "person" ||
        message.attachments.length ||
        (page.chat.phone && message.recipient.number !== page.chat.phone)
      )
        return refuse("The reviewed draft does not match the intended message and recipient.");
      const latest = await this.readCurrent(chatId, signal);
      if (
        !Bun.deepEquals(page.chat, latest.chat) ||
        !Bun.deepEquals(page.messages, latest.messages)
      )
        return refuse("The conversation changed during review. Read it again before replying.");
      return inOneTransaction(database, () => {
        if (!current()) return refuse(withdrawn);
        if (anotherLead()) return refuse(handled);
        if (objectives.pendingMessage(id, chatId))
          return refuse("A previous send in this chat is still unresolved. Check its delivery.");
        if (withdraw && !withdrawing())
          return refuse("Check the original reservation request again.");
        if (
          !booking &&
          !grants.bind(objective, "message", contact, { kind: "whatsapp", chatId }, signal)
        )
          return refuse("This chat is outside the grant.");
        const row = database
          .query(`INSERT INTO objective_messages(attempt,proposal,request,objective_id,started_ms,chat_id,recipient,body,after_id,state)
          SELECT ?,?,?,?,?,?,?,?,?,'checking' WHERE NOT EXISTS (SELECT 1 FROM objective_messages WHERE objective_id=? AND request=? AND state<>'failed')`)
          .run(
            attempt,
            proposal_id,
            request,
            id,
            Math.floor(Date.now() / 1000) * 1000,
            chatId,
            page.chat.name,
            text,
            page.messages[0]?.id ?? null,
            id,
            request,
          );
        if (!row.changes) return refuse("This message has already been attempted. Check the chat.");
        if (withdraw)
          database
            .query("INSERT INTO objective_booking_withdrawals VALUES(?,?)")
            .run(attempt, withdraw);
        if (booking) {
          const claim = this.bookings.claim(
            objective,
            {
              attempt,
              contact,
              destination: { kind: "whatsapp", chatId },
              booking: true,
              additional,
              order: booking === "free" ? undefined : booking,
            },
            signal,
          );
          if (claim.kind !== "claimed") {
            database
              .query("UPDATE objective_messages SET state='failed' WHERE attempt=?")
              .run(attempt);
            return refuse(claim.reason);
          }
          if (claim.payment)
            database
              .query("UPDATE objective_messages SET payment=? WHERE attempt=?")
              .run(claim.payment, attempt);
        }
        recorded = objectives.pendingMessage(id, chatId)!;
        if (booking) this.bookings.sending.add(attempt);
        outcome = review.outcome;
        review.goesAsAsked?.(() => current() && (!withdraw || !!withdrawing()));
        return true;
      });
    };
    authorize.followUpLimit = () => "ask";
    let state: "sent" | "checking" | "failed" = "checking";
    try {
      try {
        const answer = await this.call(
          whatsappServer,
          "confirm_draft",
          { proposal_id, proof, decision: "send" },
          { signal, isStopped: () => !current(), authorize },
        );
        const status = !answer.isError && result.safeParse(dataOf(answer.data)).data;
        if (status && status.proposal_id === proposal_id) {
          if (status.state === "accepted" && status.sent === true) state = "sent";
          if (status.sent === false && ["failed", "cancelled", "expired"].includes(status.state))
            state = "failed";
        }
      } catch {
        // A lost response can mean a successful send.
      }
      const notRun = state === "checking" && (await outcome) === "not_run";
      if (notRun && recorded) {
        this.#settle(id, recorded, "failed");
        state = "failed";
      }
      if (!recorded || notRun) {
        // Only a revision releases an identical pending draft for an immediate correction.
        await this.call(
          whatsappServer,
          "confirm_draft",
          { proposal_id, proof, decision: "request_changes" },
          {
            authorize: ({ message, tool }) =>
              !message &&
              tool.annotations?.destructiveHint === false &&
              tool.annotations.openWorldHint === false,
          },
        ).catch(() => undefined);
      }
      if (!recorded)
        return denied(
          "Nothing sent. " +
            (refused ?? (current() ? "WhatsApp could not complete the draft review." : withdrawn)),
        );
      if (state === "checking") {
        const delivery = await this.reconcile(
          id,
          signal.aborted ? new AbortController().signal : signal,
          recorded,
        );
        if (delivery?.state !== "sent") this.#settle(id, recorded, state);
        return reply(delivery);
      }
      if (!notRun) this.#settle(id, recorded, state);
      return reply({
        state,
        recipient: page.chat.name,
        chatId,
        text,
        payment: recorded.payment,
        ...(booking && { attempt }),
      });
    } finally {
      this.bookings.sending.delete(attempt);
    }
  }
}
