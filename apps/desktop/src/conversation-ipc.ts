import {
  CONVERSATION_PAGE_MAX_LIMIT,
  callBriefRequestSchema,
  commandEnvelopeSchema,
  conversationAnswerSchema,
  conversationSeenSchema,
  type ConversationCardsMessage,
  type ConversationControlMessage,
  type ConversationPage,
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
    /** What the connection says about other legs. */
    received(message: ConversationControlMessage | ConversationCardsMessage) {
      if (message.type === "conversation.event") legs.add(message.event.sessionId);
      else if (message.type === "conversation.call") legs.add(message.sessionId);
      else if (message.type === "conversation.cards")
        for (const leg of sessionIds(message.open)) legs.add(leg);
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

    /** What the owner read of a leg that this window is not connected to. */
    seen(message: unknown, own: string | undefined) {
      const { data } = conversationSeenSchema.safeParse(message);
      return data && data.sessionId !== own && legs.has(data.sessionId) ? data : undefined;
    },
    /** The answer to a card of another leg, or the question what became of it. */
    answer(message: unknown) {
      const { data } = conversationAnswerSchema.safeParse(message);
      const command = data && commandEnvelopeSchema.safeParse(data.command).data;
      return command && legs.has(command.sessionId) ? { ...data, command } : undefined;
    },
    /** A request to write the summary of a call again. */
    brief(message: unknown) {
      const { data } = callBriefRequestSchema.safeParse(message);
      return data && legs.has(data.sessionId) ? data : undefined;
    },
  };
}
