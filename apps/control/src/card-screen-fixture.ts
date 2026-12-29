import type { CardDecision, ConversationCard, ConversationCardsMessage } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import type { connect } from "./brain-driver-daemon.ts";
import { command } from "./brain-driver-fixture.ts";

type Snapshot = Omit<Extract<ConversationCardsMessage, { type: "conversation.cards" }>, "type">;
type Reply = {
  type: string;
  commandId: string;
  duplicate?: boolean;
  outcome?: { status: string };
  decision?: CardDecision;
};

/** What an app shows of the cards of the owner's other devices, and how it answers them. */
export function cardScreen(
  socket: Awaited<ReturnType<typeof connect>>,
  sessionId: string,
  source: "android" | "desktop",
) {
  const received = <T extends { type: string }>(type: T["type"]) =>
    socket.messages.filter((message) => message.type === type) as unknown as T[];
  /** The frames of the last snapshot, which all but the last one say go on. */
  const lastParts = () => {
    const frames = received<{ type: "conversation.cards" } & Snapshot>("conversation.cards");
    const last = frames.findLastIndex(({ more }) => !more);
    const first = frames.slice(0, last).findLastIndex(({ more }) => !more) + 1;
    return frames.slice(first, last + 1);
  };
  /** What it shows of the other parts. */
  const shown = (): Snapshot => {
    const parts = lastParts();
    return {
      open: parts.flatMap(({ open }) => open),
      withheld: parts.flatMap(({ withheld }) => withheld),
      decided: parts.flatMap(({ decided }) => decided),
    };
  };
  const respond = (card: ConversationCard, type: string, payload: object, name: string) => ({
    ...command(card.sessionId, card.connectionEpoch, `${name}-${sessionId}-${card.cardId}`),
    source,
    type,
    taskId: card.taskId,
    payload,
  });
  return {
    sessionId,
    shown,
    /** The questions of coding jobs that it can answer in the inbox. */
    inInbox: () => lastParts().flatMap(({ inbox = [] }) => inbox),
    received,
    respond,
    approval: (card: ConversationCard, decision: "approve" | "deny" = "approve") =>
      respond(card, "ApprovalRespond", { approvalId: card.cardId, decision }, decision),
    /** The card of another part, once it is on this screen. */
    async sees(cardId?: string) {
      const found = () =>
        shown().open.find((card) => cardId === undefined || card.cardId === cardId);
      await until(() => found() !== undefined, "a card of another device");
      return found()!;
    },
    async noneOpen() {
      await until(() => shown().open.length === 0, "no card of another device");
    },
    elsewhere: (sent: object, lookup?: true) =>
      socket.send({ type: "conversation.answer", command: sent, ...(lookup && { lookup }) }),
    /** What came back for an answer. */
    async reply(sent: { commandId: string }, count = 1) {
      const found = () =>
        socket.messages.filter(
          ({ type, commandId }) =>
            commandId === sent.commandId &&
            ["command", "conversation.decided", "error"].includes(String(type)),
        ) as Reply[];
      await until(() => found().length >= count, "a reply to the answer");
      return found()[count - 1]!;
    },
  };
}
