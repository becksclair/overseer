import type {
  CardDecision,
  CommandEnvelope,
  ConversationCard,
  ConversationCardsMessage,
  ConversationDevice,
  PluginMcpApproval,
  WithheldCard,
} from "@overseer/protocol";
import { SHORT_APPROVAL_SUMMARY } from "@overseer/protocol";
import { cardLanguage } from "./card-language.ts";
import type { ConversationReader, Reader } from "./conversation-reader.ts";
import type { CommandOutcome, Ledger } from "./ledger.ts";
import { readableConversation } from "./main-conversation.ts";

/** A device of the owner that is connected and shows the cards of every leg. */
export type CardListener = Reader & {
  sessionId: string;
  /** Tells one connection from the next. */
  connection: object;
  /** It shows an action of any length. */
  showsLongCards: boolean;
  /** It shows that a chat message may have been sent before. */
  showsRepeats: boolean;
  /** It shows a card in the language that it names. */
  showsLanguage: boolean;
  /** Whether it may read the inbox now. */
  readsInbox: () => boolean;
  send: (message: string) => void;
};

type Snapshot = Omit<Extract<ConversationCardsMessage, { type: "conversation.cards" }>, "type">;

/** A card that the reader's screen shows whole, or that only says where to answer it. */
type Seen = { state: "open"; card: ConversationCard } | { state: "withheld"; card: WithheldCard };

type Receipt = {
  commandId: string;
  status: CommandOutcome["status"];
  /** Null for a question, which has no buttons to choose from. */
  answer: "approve" | "deny" | "send" | "cancel" | null;
};

const isLong = ({ kind, card }: ConversationCard) =>
  kind === "action" &&
  card.tool === "plugin_mcp_call" &&
  card.args.summary.length > SHORT_APPROVAL_SUMMARY;

/** Names the language of the persona that asks, unless the app is older and would refuse the card. */
export const inItsLanguage = (
  card: PluginMcpApproval,
  {
    ledger,
    sessionId,
    showsLanguage,
  }: { ledger: Ledger; sessionId: string; showsLanguage: boolean },
): PluginMcpApproval =>
  showsLanguage ? { ...card, language: cardLanguage(ledger, sessionId) } : card;

/** Leaves out that a chat message may have been sent before, or an older app refuses the card. */
export function withoutRepeats(card: PluginMcpApproval): PluginMcpApproval {
  const { message } = card.args;
  if (!message || !("kind" in message) || !message.mayAlreadyBeSent) return card;
  const { mayAlreadyBeSent: _, ...known } = message;
  return { ...card, args: { ...card.args, message: known } };
}

const isPluginCall = (waiting: ConversationCard["card"]): waiting is PluginMcpApproval =>
  "tool" in waiting && waiting.tool === "plugin_mcp_call";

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
  /** A verified phone request shares its cards and their decision, never the line's history. */
  readonly #onLine = new Map<string, readonly string[]>();
  /** The leg of the device that a card was answered on. */
  readonly #answeredFrom = new Map<string, string>();
  /** Answers that are being carried out. */
  readonly #underWay = new Set<string>();
  readonly #told = new WeakMap<object, string>();

  constructor(
    private readonly options: {
      ledger: Ledger;
      conversation: ConversationReader;
      /** The line carrying the owner's call has no leg. It lends only its open cards. */
      onOwnerLine?: (sessionId: string, cardId: string) => boolean;
      /** The cards that wait in a leg now, whether or not its device is connected. */
      read: (sessionId: string) => readonly ConversationCard[];
      isConnected: (sessionId: string) => boolean;
      /** Why a card closed without its message going out, in the owner's language. */
      closedBecause?: (sessionId: string, cardId: string) => string | undefined;
      /** The questions that this device can answer in the inbox. */
      inInbox?: (reader: CardListener) => readonly ConversationCard[];
      listeners: () => Iterable<CardListener>;
      /** Has `tell` called once the cards of a leg can be read. */
      onChange: (sessionId: string) => void;
    },
  ) {}

  /** Brings every device up to date with the cards of these legs. */
  tell(sessionIds: ReadonlySet<string>): void {
    // A card of another leg can have expired since. What became of it goes out as it disappears.
    for (const sessionId of new Set([...this.#open.keys(), ...sessionIds])) this.#reread(sessionId);
    for (const listener of this.options.listeners()) this.#show(listener);
  }

  /** The legs in which a card waited when they were last read. */
  get sessionIds(): string[] {
    return [...this.#open.keys()];
  }

  #show(listener: CardListener) {
    if (!this.#mayRead(listener)) return;
    const snapshot = this.#snapshot(listener);
    const known = JSON.stringify(snapshot);
    if (this.#told.get(listener.connection) === known) return;
    for (const message of inFrames(snapshot)) listener.send(JSON.stringify(message));
    this.#told.set(listener.connection, known);
  }

  /** Whether a device answers for the owner in a leg that it does not hold. */
  mayAnswerIn(reader: CardListener, sessionId: string, cardId?: string): boolean {
    return (
      reader.sessionId !== sessionId &&
      this.#mayRead(reader) &&
      (this.#isLeg(reader, sessionId) ||
        (cardId !== undefined && this.#isOnLine(sessionId, cardId)))
    );
  }

  /** The questions of coding jobs that this device answers in the inbox. They have no leg. */
  inInbox(reader: CardListener): readonly ConversationCard[] {
    return this.#mayRead(reader) && reader.readsInbox()
      ? (this.options.inInbox?.(reader) ?? [])
      : [];
  }

  /** The card as this device shows it, or nothing if it is not open or none of its business. */
  find(reader: CardListener, sessionId: string, cardId: string): Seen | undefined {
    if (!this.mayAnswerIn(reader, sessionId, cardId)) return;
    const card = this.options.read(sessionId).find((other) => other.cardId === cardId);
    return card && this.#seenBy(reader, card);
  }

  /** Carries out an answer, which the others then see with the name of this device. */
  async answer<T>(from: Pick<CardListener, "sessionId">, command: CommandEnvelope, run: () => T) {
    const { commandId, sessionId } = command;
    const cardId = answeredCard(command)!;
    const changed = () => {
      // Another device was faster, or this only edited the draft.
      if (this.#receipt(sessionId, cardId)?.commandId === commandId)
        this.#answeredFrom.set(cardId, from.sessionId);
      this.options.onChange(sessionId);
    };
    this.#underWay.add(commandId);
    try {
      const result = run();
      changed();
      return await result;
    } finally {
      this.#underWay.delete(commandId);
      changed();
    }
  }

  /** What became of a card, for a device whose answer came too late. */
  decision(sessionId: string, cardId: string): CardDecision | undefined {
    const receipt = this.#receipt(sessionId, cardId);
    const isDeclined = receipt?.answer === "deny";
    const reason = isDeclined ? undefined : this.options.closedBecause?.(sessionId, cardId);
    if (!receipt && !reason && this.#last.get(sessionId) !== cardId) return;
    const from = this.#answeredFrom.get(cardId);
    const device = from && this.#device(from);
    const outcome = receipt ? this.#outcome(receipt) : "closed";
    return {
      sessionId,
      cardId,
      // An app that does not know the reason still says that it did not work.
      outcome: receipt && reason ? "failed" : outcome,
      ...(receipt && device && { device }),
      ...(reason && { reason }),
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
    // What became of one that was shared is shared as well, also while another is still open.
    const last = this.#last.get(sessionId);
    const shared = now.filter((id) => this.options.onOwnerLine?.(sessionId, id));
    if (last !== undefined && this.#isOnLine(sessionId, last)) shared.push(last);
    if (shared.length) this.#onLine.set(sessionId, shared);
    else if (now.length) this.#onLine.delete(sessionId);
  }

  #snapshot(listener: CardListener): Snapshot {
    const seen = [...this.#open.keys()]
      .filter((sessionId) => sessionId !== listener.sessionId)
      .flatMap((sessionId) => this.options.read(sessionId))
      .flatMap((card) => this.#seenBy(listener, card) ?? []);
    const inbox = [...this.inInbox(listener)];
    return {
      ...(inbox.length > 0 && { inbox }),
      open: seen.flatMap(({ state, card }) => (state === "open" ? card : [])),
      withheld: seen.flatMap(({ state, card }) => (state === "withheld" ? card : [])),
      decided: [...this.#last]
        .filter(
          ([sessionId, id]) => this.#isLeg(listener, sessionId) || this.#isOnLine(sessionId, id),
        )
        .flatMap(([sessionId, cardId]) => this.decision(sessionId, cardId) ?? []),
    };
  }

  /**
   * Nothing of a card with a secret, or of one too long for that app, goes to the others, because a
   * part could pass for all of it.
   */
  #seenBy(reader: CardListener, card: ConversationCard): Seen | undefined {
    const { sessionId, cardId, taskId } = card;
    const isPublic =
      this.options.conversation.showsTask(reader, sessionId, taskId) ??
      (this.options.onOwnerLine?.(sessionId, cardId) ? true : undefined);
    if (isPublic === undefined) return;
    const isWhole = isPublic && (reader.showsLongCards || !isLong(card));
    const device = this.#device(sessionId);
    if (isWhole) {
      const { showsLanguage, showsRepeats } = reader;
      const { ledger } = this.options;
      const shown = isPluginCall(card.card)
        ? inItsLanguage(showsRepeats ? card.card : withoutRepeats(card.card), {
            ledger,
            sessionId,
            showsLanguage,
          })
        : card.card;
      return {
        state: "open",
        card: { ...card, card: shown, ...(device && { device }) } as ConversationCard,
      };
    }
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

  #isOnLine = (sessionId: string, cardId: string) =>
    this.#onLine.get(sessionId)?.includes(cardId) === true;

  #isLeg = (reader: CardListener, sessionId: string) =>
    sessionId === reader.sessionId ||
    this.options.conversation.isHolder(reader, sessionId) !== undefined;

  #device(sessionId: string): ConversationDevice | undefined {
    return this.options.conversation.devices([sessionId])[0];
  }

  /**
   * The first answer to a card, which the ledger keeps, so this also holds after a restart. One that
   * the operator refused is none: its question or approval waits again. Nor is one that came too late.
   */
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
          AND NOT (command_type = 'QuestionRespond' AND state = 'failed')
          AND NOT EXISTS (
            SELECT 1 FROM operator_actions action
            WHERE action.command_id = command_receipts.command_id AND action.state = 'failed')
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
}

/** A phone closes its connection on a frame that is too long, and one card can fill most of it. */
function* inFrames({ open, inbox, ...rest }: Snapshot): Iterable<ConversationCardsMessage> {
  const type = "conversation.cards";
  for (const card of inbox ?? [])
    yield { type, open: [], withheld: [], decided: [], inbox: [card], more: true };
  for (const card of open.slice(0, -1))
    yield { type, open: [card], withheld: [], decided: [], more: true };
  yield { type, open: open.slice(-1), ...rest };
}
