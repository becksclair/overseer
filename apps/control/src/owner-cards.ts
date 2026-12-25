import type {
  CardDecision,
  CommandEnvelope,
  ConversationCard,
  ConversationCardsMessage,
  ConversationDevice,
  WithheldCard,
} from "@overseer/protocol";
import type { ConversationReader, Reader } from "./conversation-reader.ts";
import type { CommandOutcome, Ledger } from "./ledger.ts";
import { readableConversation } from "./main-conversation.ts";

/** A device of the owner that is connected and shows the cards of every leg. */
export type CardListener = Reader & {
  sessionId: string;
  /** Tells one connection from the next. */
  connection: object;
  send: (message: string) => void;
};

export type OpenCard = Omit<ConversationCard, "device">;
type Snapshot = Omit<Extract<ConversationCardsMessage, { type: "conversation.cards" }>, "type">;

/** A card that the reader's screen shows whole, or that only says where to answer it. */
type Seen = { state: "open"; card: ConversationCard } | { state: "withheld"; card: WithheldCard };

type Receipt = {
  commandId: string;
  status: CommandOutcome["status"];
  /** Null for a question, which has no buttons to choose from. */
  answer: "approve" | "deny" | "send" | "cancel" | null;
};

/** The card, draft or question that a command answers. */
export function answeredCard({ type, payload }: CommandEnvelope): string | undefined {
  switch (type) {
    case "ApprovalRespond":
      return payload.approvalId;
    case "DraftRespond":
    case "DraftEdit":
      return payload.draftId;
    case "QuestionRespond":
      return payload.questionId;
    default:
      return undefined;
  }
}

/**
 * The cards that wait for the owner, on every device that reads their conversation. The leg that
 * asked keeps its card, and the ledger decides which answer was first. This only shows the card to
 * the others and says there what became of it.
 */
export class OwnerCards {
  /** The cards that were open in each leg when it was last read. */
  readonly #open = new Map<string, readonly string[]>();
  /** The last card of a leg that has none open since. */
  readonly #last = new Map<string, string>();
  /** The leg of the device that a card was answered on. */
  readonly #answeredFrom = new Map<string, string>();
  /** Answers that are being carried out. */
  readonly #underWay = new Set<string>();
  readonly #told = new WeakMap<object, string>();

  constructor(
    private readonly options: {
      ledger: Ledger;
      conversation: ConversationReader;
      /** The cards that wait in a leg now, whether or not its device is connected. */
      read: (sessionId: string) => readonly OpenCard[];
      isConnected: (sessionId: string) => boolean;
      listeners: () => Iterable<CardListener>;
      onError?: ((error: unknown) => void) | undefined;
    },
  ) {}

  /** The cards of a leg may have changed. */
  changed(sessionId: string): void {
    this.#attempt(() => {
      this.#reread(sessionId);
      for (const listener of this.options.listeners()) this.show(listener);
    });
  }

  /** A device came or went, so what it held may no longer wait. */
  refresh(): void {
    for (const sessionId of this.#open.keys()) this.changed(sessionId);
  }

  /** The history of these legs was cleared, or is not to be shown any more. */
  forget(sessionIds: readonly string[]): void {
    for (const sessionId of sessionIds) this.#last.delete(sessionId);
    for (const sessionId of sessionIds) this.changed(sessionId);
  }

  /** Brings a device up to date, unless it is. */
  show(listener: CardListener): void {
    this.#attempt(() => {
      if (!this.#mayRead(listener)) return;
      const snapshot = this.#snapshot(listener);
      const known = JSON.stringify(snapshot);
      if (this.#told.get(listener.connection) === known) return;
      this.#told.set(listener.connection, known);
      for (const message of inFrames(snapshot)) listener.send(JSON.stringify(message));
    });
  }

  /** Whether a device answers for the owner in a leg that it does not hold. */
  mayAnswerIn(reader: CardListener, sessionId: string): boolean {
    return (
      reader.sessionId !== sessionId && this.#mayRead(reader) && this.#isLeg(reader, sessionId)
    );
  }

  /** The card as this device shows it, or nothing if it is not open or none of its business. */
  find(reader: CardListener, sessionId: string, cardId: string): Seen | undefined {
    if (!this.mayAnswerIn(reader, sessionId)) return;
    const card = this.options.read(sessionId).find((other) => other.cardId === cardId);
    return card && this.#seenBy(reader, card);
  }

  /** Carries out an answer, which the others then see with the name of this device. */
  async answer<T>(from: Pick<CardListener, "sessionId">, command: CommandEnvelope, run: () => T) {
    const cardId = answeredCard(command)!;
    const isFirst = !this.#answeredFrom.has(cardId);
    if (isFirst) this.#answeredFrom.set(cardId, from.sessionId);
    this.#underWay.add(command.commandId);
    try {
      const result = run();
      this.changed(command.sessionId);
      return await result;
    } finally {
      this.#underWay.delete(command.commandId);
      // It was refused, or it only edited the draft.
      if (isFirst && !this.#receipt(command.sessionId, cardId)) this.#answeredFrom.delete(cardId);
      this.changed(command.sessionId);
    }
  }

  /** What became of a card, for a device whose answer came too late. */
  decision(sessionId: string, cardId: string): CardDecision | undefined {
    const receipt = this.#receipt(sessionId, cardId);
    if (!receipt && this.#last.get(sessionId) !== cardId) return;
    const from = this.#answeredFrom.get(cardId);
    const device = from && this.#device(from);
    return {
      sessionId,
      cardId,
      outcome: receipt ? this.#outcome(receipt) : "closed",
      ...(receipt && device && { device }),
    };
  }

  #reread(sessionId: string) {
    const before = this.#open.get(sessionId) ?? [];
    const now = this.options.read(sessionId).map(({ cardId }) => cardId);
    if (now.length) this.#open.set(sessionId, now);
    else this.#open.delete(sessionId);
    if (now.some((cardId) => !before.includes(cardId))) this.#last.delete(sessionId);
    else {
      const closed = before.findLast((cardId) => !now.includes(cardId));
      if (closed) this.#last.set(sessionId, closed);
    }
  }

  #snapshot(listener: CardListener): Snapshot {
    const seen = [...this.#open.keys()]
      .filter((sessionId) => sessionId !== listener.sessionId)
      .flatMap((sessionId) => this.options.read(sessionId))
      .flatMap((card) => this.#seenBy(listener, card) ?? []);
    return {
      open: seen.flatMap(({ state, card }) => (state === "open" ? card : [])),
      withheld: seen.flatMap(({ state, card }) => (state === "withheld" ? card : [])),
      decided: [...this.#last]
        .filter(([sessionId]) => this.#isLeg(listener, sessionId))
        .flatMap(([sessionId, cardId]) => this.decision(sessionId, cardId) ?? []),
    };
  }

  /** Nothing of a card with a secret goes to the others, because a part could pass for all of it. */
  #seenBy(reader: CardListener, card: OpenCard): Seen | undefined {
    const { sessionId, cardId, taskId } = card;
    const isWhole = this.options.conversation.showsTask(reader, sessionId, taskId);
    if (isWhole === undefined) return;
    const device = this.#device(sessionId);
    if (isWhole)
      return { state: "open", card: { ...card, ...(device && { device }) } as ConversationCard };
    const isConnected = this.options.isConnected(sessionId);
    return {
      state: "withheld",
      card: { sessionId, cardId, isConnected, ...(device && { device }) },
    };
  }

  /** Asked each time, so a phone that was revoked a moment ago gets and answers nothing. */
  #mayRead(reader: CardListener): boolean {
    const { ledger } = this.options;
    const { id } = ledger.conversation;
    return id !== undefined && readableConversation(ledger.database, reader.sessionId) === id;
  }

  #isLeg = (reader: CardListener, sessionId: string) =>
    sessionId === reader.sessionId ||
    this.options.conversation.isHolder(reader, sessionId) !== undefined;

  #device(sessionId: string): ConversationDevice | undefined {
    return this.options.conversation.devices([sessionId])[0];
  }

  /** The first answer to a card. The ledger keeps it, so this also holds after a restart. */
  #receipt(sessionId: string, cardId: string): Receipt | null {
    return this.options.ledger.database
      .query<Receipt, [string, string]>(`
        SELECT command_id AS commandId, state AS status,
          COALESCE(envelope_json ->> '$.payload.decision', envelope_json ->> '$.payload.action') AS answer
        FROM command_receipts
        WHERE session_id = ?1
          AND command_type IN ('ApprovalRespond', 'DraftRespond', 'QuestionRespond')
          AND ?2 IN (envelope_json ->> '$.payload.approvalId', envelope_json ->> '$.payload.draftId',
            envelope_json ->> '$.payload.questionId')
        ORDER BY received_at LIMIT 1
      `)
      .get(sessionId, cardId);
  }

  #outcome({ commandId, status, answer }: Receipt): CardDecision["outcome"] {
    if (answer === null) return "answered";
    if (status === "failed") return "failed";
    if (answer === "send" && status !== "succeeded")
      return this.#underWay.has(commandId) ? "sending" : "uncertain";
    if (status === "indeterminate") return "uncertain";
    return ({ approve: "approved", deny: "declined", send: "sent", cancel: "cancelled" } as const)[
      answer
    ];
  }

  /** What the owner does in one leg must not fail because another device could not be told. */
  #attempt(tell: () => void) {
    try {
      tell();
    } catch (error) {
      this.options.onError?.(error);
    }
  }
}

/** A phone closes its connection on a frame that is too long, and one card can fill most of it. */
function* inFrames({ open, ...rest }: Snapshot): Iterable<ConversationCardsMessage> {
  const type = "conversation.cards";
  for (const card of open.slice(0, -1))
    yield { type, open: [card], withheld: [], decided: [], more: true };
  yield { type, open: open.slice(-1), ...rest };
}
