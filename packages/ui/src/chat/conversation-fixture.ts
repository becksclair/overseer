import {
  conversationPageSchema,
  conversationUpdatesSchema,
  eventEnvelopeSchema,
  type ConversationControlMessage,
  type ConversationDevice,
  type ConversationLeg,
  type ConversationPage,
  type ConversationUpdates,
  type EventEnvelope,
  type SessionCall,
} from "@overseer/protocol";

/** A request with all that belongs to it, a single message, or a call. */
interface Item {
  events: EventEnvelope[];
  call?: { sessionId: string; call: SessionCall };
  /** When it last moved, in steps of the daemon. */
  moved: number;
  at: number;
}

/** An answer with an error, as every app's client passes it on. */
export const refusal = (status: number, message = "Refused") =>
  Object.assign(new Error(message), { code: `HTTP_${status}` });

/**
 * A stand-in for the daemon's side of the one conversation, for tests and for looking at the apps.
 * It pages, updates and reloads as the contract in `@overseer/protocol` says.
 */
export function createFakeConversation({
  leg,
  now = Date.parse("2026-12-01T09:00:00.000Z"),
}: {
  leg: Pick<ConversationLeg, "sessionId"> & Partial<ConversationLeg>;
  now?: number;
}) {
  const items = new Map<string, Item>();
  const sequences = new Map<string, number>();
  const devices = new Map<string, ConversationDevice>();
  /** Everything in the order it happened, for the updates. */
  let log: (EventEnvelope | NonNullable<Item["call"]>)[] = [];
  let step = 0;
  let generation = 1;
  let updatesAtOnce = 100;
  const listeners = new Set<(message: ConversationControlMessage) => void>();
  const tell = (message: ConversationControlMessage) => listeners.forEach((hear) => hear(message));
  const known = (sessionIds: Iterable<string>) =>
    Array.from(new Set(sessionIds)).flatMap((id) => devices.get(id) ?? []);
  const isOpen = ({ events }: Item) =>
    events.some(({ type }) => type === "TaskAccepted") &&
    !events.some(({ type }) => /^Task(?:Completed|Failed|Cancelled)$/u.test(type));
  /** The call in which this was said, which keeps its turns together. */
  const callOf = ({ eventId }: EventEnvelope) =>
    Array.from(items.values())
      .map(({ call }) => call?.call)
      .find((call) => call?.legs.some((part) => eventId.startsWith(`voice:${part}:`)))?.callId;
  const position = (value: string) => {
    const [made, at] = value.split(":").map(Number);
    return made === generation ? at! : undefined;
  };

  const daemon = {
    leg,
    /** The time of the next event, which moves on by itself. */
    clock: now,
    requests: [] as string[],
    listen(hear: (message: ConversationControlMessage) => void) {
      listeners.add(hear);
      return () => listeners.delete(hear);
    },
    setUpdatesAtOnce: (count: number) => void (updatesAtOnce = count),
    device: (device: ConversationDevice) => void devices.set(device.sessionId, device),
    /** What the connection of this leg sends after this event. */
    eventsOf: (sessionId: string, after: number) =>
      log.flatMap((entry) =>
        "eventId" in entry && entry.sessionId === sessionId && entry.sequence > after ? entry : [],
      ),
    lastSequence: (sessionId: string) => sequences.get(sessionId) ?? 0,
    add(
      sessionId: string,
      type: EventEnvelope["type"],
      payload: unknown,
      { createdAt, ...extra }: Partial<EventEnvelope> = {},
    ): EventEnvelope {
      const sequence = daemon.lastSequence(sessionId) + 1;
      sequences.set(sessionId, sequence);
      daemon.clock = createdAt ? Date.parse(createdAt) : daemon.clock + 60_000;
      const event = eventEnvelopeSchema.parse({
        protocolVersion: 1,
        provider: "openai",
        sessionId,
        connectionEpoch: 1,
        source: "operator",
        ingestionPolicy: "eligible",
        eventId: `${sessionId}-${sequence}`,
        ...extra,
        sequence,
        createdAt: new Date(daemon.clock).toISOString(),
        type,
        payload,
      });
      const key = event.taskId ?? callOf(event) ?? event.eventId;
      const item = items.get(key) ?? { events: [], moved: 0, at: 0 };
      item.events.push(event);
      item.moved = ++step;
      item.at = daemon.clock;
      items.set(key, item);
      log.push(event);
      if (sessionId !== daemon.leg.sessionId)
        tell({ type: "conversation.event", event, device: devices.get(sessionId) });
      return event;
    },
    /** A typed request, and its answer unless it still goes on. */
    ask(sessionId: string, taskId: string, answer?: string): EventEnvelope[] {
      const submission = { text: taskId, attachments: [] };
      const asked = daemon.add(
        sessionId,
        "TaskAccepted",
        { title: taskId, submission },
        { taskId },
      );
      if (answer === undefined) return [asked];
      return [
        asked,
        daemon.add(sessionId, "AssistantTurnFinal", { turnId: taskId, text: answer }, { taskId }),
        daemon.add(sessionId, "TaskCompleted", {}, { taskId }),
      ];
    },
    call(sessionId: string, call: SessionCall) {
      const item = items.get(call.callId) ?? { events: [], moved: 0, at: 0 };
      item.call = { sessionId, call };
      item.moved = ++step;
      item.at = Date.parse(call.endedAt ?? call.startedAt);
      items.set(call.callId, item);
      log.push(item.call);
      if (sessionId !== daemon.leg.sessionId)
        tell({ type: "conversation.call", sessionId, call, device: devices.get(sessionId) });
    },
    /** Hides a request again that was already told of, after which every device reads anew. */
    takeBack(taskId: string) {
      items.delete(taskId);
      log = log.filter((entry) => !("eventId" in entry && entry.taskId === taskId));
      generation++;
      tell({ type: "conversation.reload" });
    },
    /** Deletes a leg, after which every device reads the conversation anew. */
    delete(sessionId: string) {
      for (const [key, { events, call }] of items)
        if ((events[0] ?? call)!.sessionId === sessionId) items.delete(key);
      log = log.filter((entry) => entry.sessionId !== sessionId);
      generation++;
      tell({ type: "conversation.reload" });
    },
    async page({ limit, before }: { limit: number; before?: string }): Promise<ConversationPage> {
      daemon.requests.push(before === undefined ? `page ${limit}` : `older ${limit}`);
      const end = before === undefined ? Infinity : position(before);
      if (end === undefined) throw refusal(409, "This position is gone");
      const further = Array.from(items.values())
        .filter(({ moved }) => moved < end)
        .toSorted((a, b) => a.moved - b.moved);
      const shown = further.splice(-limit);
      const open =
        before === undefined ? further.filter(isOpen).flatMap(({ events }) => events) : [];
      const events = shown.flatMap((item) => item.events);
      const calls = shown.flatMap(({ call }) => call ?? []);
      return conversationPageSchema.parse({
        leg: {
          provider: "openai",
          mode: "resume",
          afterSequence: daemon.lastSequence(daemon.leg.sessionId),
          ...daemon.leg,
        },
        events: events.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt)),
        calls,
        devices: known([...events, ...open, ...calls].map(({ sessionId }) => sessionId)),
        open,
        since: new Date(Math.min(...shown.map(({ at }) => at), daemon.clock)).toISOString(),
        before: further.length ? `${generation}:${shown[0]!.moved}` : null,
        through: `${generation}:${log.length}`,
      });
    },
    async updates(after: string): Promise<ConversationUpdates> {
      daemon.requests.push("updates");
      const from = position(after);
      if (from === undefined) return { state: "reload" };
      const news = log.slice(from, from + updatesAtOnce);
      return conversationUpdatesSchema.parse({
        state: "current",
        events: news.filter((entry) => "eventId" in entry),
        calls: news.filter((entry) => "call" in entry),
        devices: known(news.map(({ sessionId }) => sessionId)),
        hasMore: from + news.length < log.length,
        through: `${generation}:${from + news.length}`,
      });
    },
  };
  return daemon;
}
