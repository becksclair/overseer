import {
  ANSWER_NOT_TAKEN,
  conversationCardsMessageSchema,
  parseCommandEnvelope,
  type CardDecision,
  type CommandEnvelope,
  type ConversationAnswer,
  type ConversationCard,
  type ConversationCardsMessage,
  type VoiceLocale,
  type WithheldCard,
} from "@overseer/protocol";
import { createRoot } from "react-dom/client";
import { ActionApprovalCard } from "./action-approval-card.tsx";
import { type CardTexts, cardTexts } from "./card-texts.ts";
import type { ApprovalFiles } from "./approval-files.ts";
import { Button } from "./button.tsx";
import { DraftCard } from "./draft-card.tsx";
import type { ObjectiveLinksSource } from "./objectives-api.ts";
import { ObjectiveLinks } from "./objectives.tsx";
import { PromptApprovalCard, QuestionCard, type WaitingQuestion } from "./prompt-cards.tsx";
import { ReminderCreateCard } from "./reminder-create-card.tsx";

type AnswerType = "ApprovalRespond" | "DraftRespond" | "DraftEdit" | "QuestionRespond";
type AnswerCard = (card: ConversationCard, type: AnswerType, payload: object) => Promise<void>;
const answerQuestion = (answer: AnswerCard, card: ConversationCard, answers: string[][]) =>
  answer(card, "QuestionRespond", { questionId: card.cardId, answers });
type Snapshot = Extract<ConversationCardsMessage, { type: "conversation.cards" }>;
/** A card of this device's own leg, which the app shows itself while it waits. */
export type OwnCard = { cardId: string } & (ConversationCard extends infer C
  ? C extends { kind: infer K; card: infer V }
    ? { kind: K; card: V }
    : never
  : never);

/** How long an answer may take before this asks what became of it. */
const REPLY_MS = 10_000;
/** As long as an approval waits for its answer. */
const APPROVAL_MS = 60 * 60_000;

/** Overseer keeps the card, however long it takes, so a restart of the app does not lose it. */
const staysOpen = ({ kind, card }: ConversationCard) =>
  kind === "action" && card.state === "pending" && card.expiresAt - Date.now() > 24 * APPROVAL_MS;

/** A draft that was changed back has the text and the hash from before, but not the number. */
const revisionOf = (card: ConversationCard) => (card.kind === "draft" ? card.card.revision : 0);

/** What the owner decided and, if it was not here, where. */
function decisionText(
  { outcome, device, reason }: CardDecision,
  isHere: boolean,
  { place, decided }: CardTexts,
): string {
  return reason || decided(isHere ? "" : ` ${place(device)}`)[outcome];
}

function CardBody({
  card,
  decided,
  opening,
  answer,
  files,
  onEdit,
}: {
  card: ConversationCard;
  decided?: string;
  opening: number;
  answer: AnswerCard;
  files: ApprovalFiles;
  onEdit: (draftId: string, isUnsaved: boolean) => void;
}) {
  const decide = (decision: "approve" | "deny") =>
    answer(card, "ApprovalRespond", { approvalId: card.cardId, decision });
  const respond = (_: unknown, decision: "approve" | "deny") => decide(decision);
  const { language } = card;
  switch (card.kind) {
    case "action":
      return (
        <ActionApprovalCard
          approval={card.card}
          respond={respond}
          files={{ load: (approvalId, index) => files.load(approvalId, index, card.sessionId) }}
          decided={decided}
          language={language}
        />
      );
    case "draft":
      return (
        <DraftCard
          draft={card.card}
          decided={decided}
          opening={opening}
          onEdit={onEdit}
          language={language}
          actions={{
            // The revision that is on this screen, and no later one.
            respond: ({ draftId, revision, revisionHash }, action) =>
              answer(card, "DraftRespond", { draftId, revision, revisionHash, action }),
            edit: ({ draftId, revision, revisionHash }, change) =>
              answer(card, "DraftEdit", {
                draftId,
                baseRevision: revision,
                revisionHash,
                ...change,
              }),
          }}
        />
      );
    case "reminder.create":
      return (
        <ReminderCreateCard
          create={card.card}
          respond={respond}
          decided={decided}
          language={language}
        />
      );
    case "approval":
      return (
        <PromptApprovalCard
          approval={card.card}
          respond={decide}
          decided={decided}
          language={language}
        />
      );
    case "question":
      return (
        <QuestionCard
          question={card.card}
          decided={decided}
          language={language}
          answer={(answers) => answerQuestion(answer, card, answers)}
        />
      );
  }
}

/**
 * The cards of the owner's other devices. The owner answers them here as they would there, and a
 * card that was on the screen says what was decided until they close it.
 */
export function mountOwnerCards(
  host: HTMLElement,
  options: {
    objectives?: ObjectiveLinksSource;
    source: Extract<CommandEnvelope["source"], "android" | "desktop">;
    files: ApprovalFiles;
    /** An answer that was not sent for certain says so with `uncertain`. */
    send(
      message: ConversationAnswer,
    ): Promise<{ sent: boolean; reason?: string; code?: string; uncertain?: boolean }>;
    /** Another card waits for the owner. */
    onNew?: () => void;
    /** A card of this device's own leg was answered on another one, and this says so. */
    onDecidedElsewhere?: (cardId: string) => void;
    /** The answer to a card of its own leg came too late. This says what was decided before. */
    onLateAnswer?: (commandId: string) => void;
    /** An answer was refused, and no card says so any more. */
    onUntold?: (error: unknown) => void;
    onChange?: () => void;
  },
) {
  const root = createRoot(host);
  let own: string | undefined;
  let ownLanguage: VoiceLocale | undefined;
  let isAway = false;
  let parts: Snapshot[] = [];
  let open: ConversationCard[] = [];
  /** Questions of coding jobs, which only the inbox shows. */
  let inInbox: ConversationCard[] = [];
  let withheld: WithheldCard[] = [];
  /** Since when each of them is here. */
  let withheldSince = new Map<string, number>();
  /** Cards that were on the screen and closed, with what is said instead of the buttons. */
  let closed = new Map<string, { card: ConversationCard; decision?: CardDecision }>();
  /** What the app itself shows. */
  let ownCards = new Map<string, OwnCard>();
  /** Drafts with text of the owner that is nowhere else. */
  let unsaved = new Set<string>();
  /** Cards that were answered here. */
  let answered = new Set<string>();
  /** The card that the owner asked to see, which comes first. */
  let focused: string | undefined;
  /** Counts how often a card came, or changed as a draft, so that its buttons work again. */
  let openings = new Map<string, number>();
  const openingOf = (cardId: string) => openings.get(cardId) ?? 0;
  const awaited = new Map<
    string,
    {
      message: ConversationAnswer;
      texts: CardTexts;
      isLookup: boolean;
      settle(error?: Error): void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  /** Answers whose card said that nothing is known of them. */
  const unconfirmed = new Set<string>();

  /** The reply can be lost although the connection stays. */
  function expectReply(commandId: string) {
    const waiting = awaited.get(commandId);
    if (!waiting) return;
    clearTimeout(waiting.timer);
    waiting.timer = setTimeout(() => {
      // The next connection asks.
      if (isAway) return;
      if (!waiting.isLookup) return askWhatBecame(commandId);
      unconfirmed.add(commandId);
      waiting.settle(new Error(waiting.texts.uncertain));
    }, REPLY_MS);
  }
  function askWhatBecame(commandId: string) {
    const waiting = awaited.get(commandId);
    if (!waiting) return;
    waiting.isLookup = true;
    expectReply(commandId);
    void options.send({ ...waiting.message, lookup: true }).then(
      ({ sent, uncertain }) => {
        if (!sent && !uncertain) waiting.settle(new Error(waiting.texts.notArrived));
      },
      () => undefined,
    );
  }

  const isHere = ({ cardId, device }: CardDecision) =>
    answered.has(cardId) || (device !== undefined && device.sessionId === own);

  const answer: AnswerCard = async (card, type, payload) => {
    // The card says so above, until there is a connection.
    if (isAway) throw new Error("");
    const texts = cardTexts(card.language);
    // The question can be on the screen in the inbox as well.
    const isAnswering = ({ message }: { message: ConversationAnswer }) =>
      message.command.type === "QuestionRespond" &&
      message.command.payload.questionId === card.cardId;
    if ([...awaited.values()].some(isAnswering)) throw new Error(texts.onItsWay);
    const commandId = crypto.randomUUID();
    const command = parseCommandEnvelope({
      protocolVersion: 1,
      sessionId: card.sessionId,
      provider: "openai",
      connectionEpoch: card.connectionEpoch,
      eventId: `${options.source}:${commandId}`,
      commandId,
      source: options.source,
      ingestionPolicy: "eligible",
      createdAt: new Date().toISOString(),
      type,
      taskId: card.taskId,
      payload,
    });
    const message: ConversationAnswer = { type: "conversation.answer", command };
    const reply = Promise.withResolvers<void>();
    awaited.set(commandId, {
      message,
      texts,
      isLookup: false,
      settle(error) {
        clearTimeout(awaited.get(commandId)?.timer);
        awaited.delete(commandId);
        if (error) reply.reject(error);
        else reply.resolve();
      },
    });
    expectReply(commandId);
    void options.send(message).then(
      ({ sent, reason, code, uncertain }) => {
        // It can have arrived. The next connection asks what became of it.
        if (sent || uncertain) return;
        // The connection can be back before the owner reads this.
        const problem = code === "disconnected" ? undefined : reason;
        awaited.get(commandId)?.settle(new Error(problem ?? texts.notArrived));
      },
      (error: unknown) =>
        awaited
          .get(commandId)
          ?.settle(error instanceof Error ? error : new Error(texts.notArrived)),
    );
    await reply.promise;
    if (type !== "DraftEdit") answered.add(card.cardId);
  };
  /** Whether the card that was answered is still there to say what went wrong, or is decided. */
  function saysItself(cardId: string, opening: number): boolean {
    if (open.some((card) => card.cardId === cardId)) return openingOf(cardId) === opening;
    return closed.get(cardId)?.decision !== undefined;
  }
  const answerIn =
    (cardId: string, opening: number): AnswerCard =>
    async (...given) => {
      const before = openings;
      try {
        await answer(...given);
      } catch (error) {
        // After a reset there is nobody to tell.
        if (openings === before && !saysItself(cardId, opening)) options.onUntold?.(error);
        throw error;
      }
    };

  function onEdit(draftId: string, isUnsaved: boolean) {
    if (isUnsaved) return void unsaved.add(draftId);
    if (!unsaved.delete(draftId)) return;
    const last = closed.get(draftId);
    // It was only kept for the text.
    if (last && !last.decision) closed.delete(draftId);
    if (last) render();
  }
  function dismiss(cardId: string) {
    closed.delete(cardId);
    render();
  }
  function render() {
    // What still waits comes first.
    const shown = [
      ...open.map((card) => ({
        card,
        texts: cardTexts(card.language),
        decided: undefined,
        isClosed: false,
      })),
      ...Array.from(closed.values(), ({ card, decision }) => {
        const texts = cardTexts(card.language);
        const decided = decision ? decisionText(decision, isHere(decision), texts) : texts.gone;
        return { card, texts, decided, isClosed: true };
      }),
    ].toSorted((a, b) => Number(b.card.cardId === focused) - Number(a.card.cardId === focused));
    host.hidden = !shown.length && !withheld.length;
    // What is decided asks for nothing. The call and its analysis look at this.
    host.dataset.visible = String(open.length + withheld.length > 0);
    root.render(
      <>
        {shown.map(({ card, texts, decided, isClosed }) => (
          <div
            // A draft can have text of the owner in it, so it stays and frees its buttons itself.
            key={card.kind === "draft" ? card.cardId : `${card.cardId} ${openingOf(card.cardId)}`}
            className="owner-card"
          >
            {card.sessionId !== own && (
              <p className="owner-card__place">{texts.asked(texts.place(card.device))}</p>
            )}
            {isAway && !isClosed && (
              <p className="owner-card__place" role="status">
                {texts.away}
              </p>
            )}
            <CardBody
              card={card}
              decided={decided}
              opening={openingOf(card.cardId)}
              answer={answerIn(card.cardId, openingOf(card.cardId))}
              files={options.files}
              onEdit={onEdit}
            />
            {card.objectives && options.objectives && (
              <ObjectiveLinks source={options.objectives} references={card.objectives} />
            )}
            {isClosed && !unsaved.has(card.cardId) && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="owner-card__close"
                onClick={() => dismiss(card.cardId)}
              >
                {texts.close}
              </Button>
            )}
          </div>
        ))}
        {withheld.map(({ cardId, device, isConnected, language }) => {
          const texts = cardTexts(language);
          const there = texts.place(device);
          return (
            <section
              key={cardId}
              className="action-approval-card"
              aria-label={texts.waitsElsewhere}
            >
              <h2>{texts.waitsThere(there)}</h2>
              <p>{texts.secretThere(there)}</p>
              {!isConnected && <p role="status">{texts.closedThere}</p>}
            </section>
          );
        })}
      </>,
    );
    options.onChange?.();
  }

  /** Says what was decided, if the card was on this screen. */
  function decide(decision: CardDecision) {
    const { cardId, sessionId } = decision;
    const last = closed.get(cardId);
    if (last) return void closed.set(cardId, { ...last, decision });
    const card = open.find((other) => other.cardId === cardId);
    if (card) return void closed.set(cardId, { card, decision });
    const mine = ownCards.get(cardId);
    // The app says itself what became of its own cards that were answered here or ran out.
    if (!mine || (!decision.reason && (!decision.device || isHere(decision)))) return;
    ownCards.delete(cardId);
    closed.set(cardId, {
      card: {
        ...mine,
        sessionId,
        language: ownLanguage,
        taskId: "own",
        connectionEpoch: 1,
      } as ConversationCard,
      decision,
    });
    options.onDecidedElsewhere?.(cardId);
  }
  function show(frames: readonly Snapshot[]) {
    const next = frames.flatMap((frame) => frame.open);
    const isOpen = new Set(next.map(({ cardId }) => cardId));
    const wasOpen = new Map(open.map((card) => [card.cardId, revisionOf(card)]));
    for (const { decided } of frames) decided.forEach(decide);
    for (const card of open)
      if (!isOpen.has(card.cardId) && !closed.has(card.cardId) && unsaved.has(card.cardId))
        closed.set(card.cardId, { card });
    for (const card of next) {
      const { cardId } = card;
      // Its answer was not taken after all.
      const isBack = closed.delete(cardId);
      if (isBack) answered.delete(cardId);
      if (isBack || wasOpen.get(cardId) !== revisionOf(card))
        openings.set(cardId, openingOf(cardId) + 1);
    }
    open = next;
    inInbox = frames.flatMap((frame) => frame.inbox ?? []);
    withheld = frames.flatMap((frame) => frame.withheld);
    withheldSince = new Map(
      withheld.map(({ cardId }) => [cardId, withheldSince.get(cardId) ?? Date.now()]),
    );
    render();
    if (next.some(({ cardId }) => !wasOpen.has(cardId))) options.onNew?.();
  }

  return {
    /** A question that waits, to be answered in the inbox, there alone or as well. */
    question(cardId: string): WaitingQuestion | undefined {
      const card = [...open, ...inInbox].find((one) => one.cardId === cardId);
      if (card?.kind !== "question") return;
      const opening = openingOf(cardId);
      return {
        key: `${cardId} ${opening}`,
        question: card.card,
        language: card.language,
        notice: isAway ? cardTexts(card.language).away : undefined,
        // The inbox says itself what went wrong.
        answer: (answers) => answerQuestion(answer, card, answers),
      };
    },
    /** Why nothing can be answered right now. */
    notice: () => (isAway ? cardTexts(ownLanguage).away : undefined),
    /** What was decided about a card that was on the screen, and where. */
    decisionOf(cardId: string): string | undefined {
      const { card, decision } = closed.get(cardId) ?? {};
      return card && decision && decisionText(decision, isHere(decision), cardTexts(card.language));
    },
    /** Puts a card first, also once it comes. Returns whether it is on the screen. */
    focus(cardId: string): boolean {
      focused = cardId;
      if (!closed.has(cardId) && ![...open, ...withheld].some((card) => card.cardId === cardId))
        return false;
      render();
      host.scrollTop = 0;
      return true;
    },
    /** Returns whether nobody else has to look at this message. */
    handleMessage(raw: Record<string, unknown>): boolean {
      if (raw.type === "conversation.cards") {
        const frame = conversationCardsMessageSchema.parse(raw) as Snapshot;
        parts.push(frame);
        if (frame.more) return true;
        const frames = parts;
        parts = [];
        show(frames);
        return true;
      }
      if (raw.type === "conversation.decided") {
        const { commandId, decision } = conversationCardsMessageSchema.parse(raw) as Extract<
          ConversationCardsMessage,
          { type: "conversation.decided" }
        >;
        decide(decision);
        open = open.filter(({ cardId }) => cardId !== decision.cardId);
        render();
        const waiting = awaited.get(commandId);
        if (waiting) waiting.settle();
        else options.onLateAnswer?.(commandId);
        return true;
      }
      const waiting = typeof raw.commandId === "string" && awaited.get(raw.commandId);
      if (!waiting && raw.type === "error" && unconfirmed.has(String(raw.commandId))) return true;
      if (!waiting || (raw.type !== "command" && raw.type !== "error")) return false;
      if (raw.type === "command") waiting.settle();
      else {
        const { code, message } = (raw.error ?? {}) as { code?: string; message?: string };
        // A lookup that finds nothing is refused, unless the daemon can say what became of it.
        const isKnown = !waiting.isLookup || code === ANSWER_NOT_TAKEN;
        waiting.settle(new Error((isKnown && message) || waiting.texts.notArrived));
      }
      return true;
    },
    /** There is a connection to this leg. It also asks what became of answers from before it. */
    connected(sessionId: string, language?: VoiceLocale) {
      own = sessionId;
      ownLanguage = language;
      isAway = false;
      render();
      for (const commandId of awaited.keys()) askWhatBecame(commandId);
    },
    disconnected() {
      isAway = true;
      parts = [];
      render();
    },
    /** The app shows this card of its own leg now. */
    own(card: OwnCard) {
      ownCards.set(card.cardId, card);
      // It is asked again, so nothing is decided.
      if (closed.delete(card.cardId)) render();
    },
    /** Whether this says what was decided about a card of its own leg. */
    tells: (cardId: string) => closed.has(cardId),
    /** The owner goes on, so what was decided needs no more room. */
    settle() {
      for (const cardId of closed.keys()) if (!unsaved.has(cardId)) closed.delete(cardId);
      render();
    },
    /** The cards of the owner's other devices that are on the screen. */
    shown: () => ({
      cards: [...open, ...withheld].map(({ cardId }) => cardId),
      tasks: open.map(({ taskId }) => taskId),
      withheldLegs: withheld.map(({ sessionId }) => sessionId),
    }),
    /**
     * Whether the owner would miss something if the app restarted now: a card that they can answer
     * here, or text that is nowhere else. One that is answered elsewhere counts for as long as an
     * approval waits, because the daemon can restart with the app.
     */
    holdsApp: () =>
      unsaved.size > 0 ||
      (!isAway &&
        (!open.every(staysOpen) ||
          [...withheldSince.values()].some((since) => Date.now() - since < APPROVAL_MS))),
    /** This app belongs to nobody or to another Overseer now. */
    reset() {
      for (const { settle, texts } of awaited.values()) settle(new Error(texts.away));
      ({ open, inInbox, withheld, parts } = { open: [], inInbox: [], withheld: [], parts: [] });
      withheldSince = new Map();
      closed = new Map();
      ownCards = new Map();
      unsaved = new Set();
      answered = new Set();
      openings = new Map();
      focused = undefined;
      render();
    },
  };
}
