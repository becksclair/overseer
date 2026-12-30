import {
  CONVERSATION_PAGE_MAX_LIMIT,
  approvalFileRequestSchema,
  callBriefRequestSchema,
  commandEnvelopeSchema,
  conversationAnswerSchema,
  conversationAttentionSchema,
  conversationSeenSchema,
  type ApprovalFileRequest,
  type CallBriefRequest,
  type ConversationAnswer,
  type ConversationAttention,
  type ConversationCardsMessage,
  type ConversationControlMessage,
  type ConversationPage,
  type ConversationSeen,
  type ConversationUpdates,
} from "@overseer/protocol";

const refuse = (reason: string) => ({ available: false as const, reason });
const isPosition = (value: unknown): value is string => typeof value === "string" && value !== "";

function pagePath(request: unknown): string | undefined {
  if (!request || typeof request !== "object") return;
  const { limit, before } = request as { limit?: unknown; before?: unknown };
  if (typeof limit !== "number" || !Number.isInteger(limit)) return;
  if (limit < 1 || limit > CONVERSATION_PAGE_MAX_LIMIT) return;
  if (before !== undefined && !isPosition(before)) return;
  const query = new URLSearchParams({ limit: String(limit) });
  if (before !== undefined) query.set("before", before);
  return `/v1/conversation?${query}`;
}

const sessionIds = (entries: readonly { sessionId: string }[]) =>
  entries.map(({ sessionId }) => sessionId);

type Outcome = { available: boolean; body?: unknown };

/** A message of the window as it goes to the daemon, or why it does not. */
type Forwarded =
  | {
      frame:
        | ApprovalFileRequest
        | CallBriefRequest
        | ConversationSeen
        | ConversationAnswer
        | ConversationAttention;
    }
  | { reason: string };

/**
 * The window's way to the one conversation. The credential stays in the main process, which opens
 * files and forwards messages only for the legs that the daemon has shown it.
 */
export function createConversationIpc<Result extends Outcome>(
  request: (path: string) => Promise<Result>,
) {
  const legs = new Set<string>();

  async function read<Body>(path: string, legsIn: (body: Body) => Iterable<string>) {
    const result = await request(path);
    if (result.available && result.body)
      for (const leg of legsIn(result.body as Body)) legs.add(leg);
    return result;
  }

  return {
    has: (sessionId: string) => legs.has(sessionId),
    /** The leg this window is connected to. */
    connected(sessionId: string) {
      legs.add(sessionId);
    },
    /** What the connection says about other legs. Everything else teaches it nothing. */
    received(message: ConversationControlMessage | ConversationCardsMessage) {
      if (message.type === "conversation.event") legs.add(message.event.sessionId);
      else if (message.type === "conversation.call") legs.add(message.sessionId);
      else if (message.type === "conversation.cards")
        for (const leg of sessionIds([...message.open, ...(message.inbox ?? [])])) legs.add(leg);
    },

    async page(options: unknown) {
      const path = pagePath(options);
      if (!path) return refuse("invalid conversation page");
      return read<ConversationPage>(path, ({ leg, events, open, calls }) =>
        [leg.sessionId].concat(sessionIds(events), sessionIds(open), sessionIds(calls)),
      );
    },
    async updates(after: unknown) {
      if (!isPosition(after)) return refuse("invalid conversation position");
      return read<ConversationUpdates>(
        `/v1/conversation/updates?${new URLSearchParams({ after })}`,
        (updates) =>
          updates.state === "current"
            ? sessionIds(updates.events).concat(sessionIds(updates.calls))
            : [],
      );
    },

    /**
     * What the window says about the conversation, as it goes to the daemon. Nothing about another
     * leg goes out that the daemon has not shown here. `own` is the leg this window is connected to.
     */
    forward(message: unknown, own: string | undefined): Forwarded | undefined {
      const { type } = (message ?? {}) as { type?: unknown };
      switch (type) {
        case "approval.file.request": {
          const { data } = approvalFileRequestSchema.safeParse(message);
          return data && legs.has(data.sessionId)
            ? { frame: data }
            : { reason: "The approval is no longer on screen." };
        }
        // To write the summary of a call again.
        case "session.call.brief": {
          const { data } = callBriefRequestSchema.safeParse(message);
          return data && legs.has(data.sessionId)
            ? { frame: data }
            : { reason: "The call is not in this conversation." };
        }
        // The connection to the own leg has its own way to say this.
        case "conversation.seen": {
          const { data } = conversationSeenSchema.safeParse(message);
          return data && data.sessionId !== own && legs.has(data.sessionId)
            ? { frame: data }
            : { reason: "invalid report of what was read" };
        }
        // The answer to a card of another leg, or the question what became of it.
        case "conversation.answer": {
          const { data } = conversationAnswerSchema.safeParse(message);
          const command = data && commandEnvelopeSchema.safeParse(data.command).data;
          return command && legs.has(command.sessionId)
            ? { frame: { ...data, command } }
            : { reason: "The card is no longer on screen." };
        }
        case "conversation.attention": {
          const { data } = conversationAttentionSchema.safeParse(message);
          return data ? { frame: data } : { reason: "invalid report of what is on screen" };
        }
      }
    },
  };
}

/**
 * The command that the daemon has taken with this message. An answer that came too late was taken by
 * another device before, and is as good as received.
 */
export function takenCommand(message: { type?: unknown; commandId?: unknown }): string | undefined {
  const { type, commandId } = message;
  if (type !== "command" && type !== "conversation.decided") return;
  return typeof commandId === "string" ? commandId : undefined;
}
