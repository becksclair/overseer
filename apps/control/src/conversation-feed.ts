import type {
  ConversationControlMessage,
  ConversationDevice,
  EventEnvelope,
  SessionCall,
} from "@overseer/protocol";
import type { ConversationReader, Reader } from "./conversation-reader.ts";
import { isChatEvent } from "./ledger-projections.ts";
import type { Ledger } from "./ledger.ts";
import { readableConversation } from "./main-conversation.ts";

/** A device that is connected to a session, whatever that session is. */
export type Listener = Reader & {
  sessionId: string;
  send: (message: string) => void;
};

function send(listener: Listener, message: ConversationControlMessage) {
  try {
    listener.send(JSON.stringify(message));
  } catch {
    // A socket closing concurrently must not interrupt the others.
  }
}

/** Read for the first device that needs it, and the same for the others. */
function once<T>(read: () => T): () => T {
  let known: { value: T } | undefined;
  return () => (known ??= { value: read() }).value;
}

/**
 * Tells each of the owner's devices what changes in the legs that it is not connected to. It has
 * the rules of the pages, and asks them again for each message, so a phone that was revoked, the
 * phone line and a public persona get nothing.
 */
export function createConversationFeed({
  ledger,
  conversation,
  listeners,
  onTakenOut,
  onError,
}: {
  ledger: Ledger;
  conversation: ConversationReader;
  /** Those that hold the current connection of their session. */
  listeners: () => Iterable<Listener>;
  /** What is shown of these legs changed, or they are gone. */
  onTakenOut?: (sessionIds: readonly string[]) => void;
  onError?: ((error: unknown) => void) | undefined;
}) {
  const { database } = ledger;

  /** The devices whose own leg is another one of the same conversation. */
  function* others(sessionId?: string) {
    for (const listener of listeners())
      if (
        listener.sessionId !== sessionId &&
        readableConversation(database, listener.sessionId) === ledger.conversation.id
      )
        yield listener;
  }

  /** What the owner does in one leg must not fail because another device could not be told. */
  function attempt(tell: () => void) {
    if (!ledger.conversation.id) return;
    try {
      tell();
    } catch (error) {
      onError?.(error);
    }
  }

  const deviceOf = (sessionId: string) =>
    once((): { device?: ConversationDevice } => {
      const [device] = conversation.devices([sessionId]);
      return device ? { device } : {};
    });

  let reloads: { from: "all" | "other devices"; sessionIds: readonly string[] }[] = [];
  /** Told within a transaction, so the devices read again only once it is over. */
  ledger.conversation.onTakenOut = (sessionIds, from) => {
    if (!reloads.length) queueMicrotask(reload);
    reloads.push({ from, sessionIds });
  };
  function reload() {
    const due = reloads;
    reloads = [];
    onTakenOut?.(due.flatMap(({ sessionIds }) => sessionIds));
    attempt(() => {
      for (const listener of others()) {
        const holds = (sessionId: string) =>
          ledger.sessionDeviceId(sessionId) === (listener.deviceId ?? null);
        if (due.some(({ from, sessionIds }) => from === "all" || !sessionIds.every(holds)))
          send(listener, { type: "conversation.reload" });
      }
    });
  }

  return {
    event(event: EventEnvelope): void {
      if (!isChatEvent(event.type)) return;
      attempt(() => {
        const { sessionId } = event;
        const change = once(() => conversation.forOtherDevices(event));
        const device = deviceOf(sessionId);
        for (const listener of others(sessionId)) {
          const what = conversation.isHolder(listener, sessionId) ? "event" : change();
          if (what === "event") send(listener, { type: "conversation.event", event, ...device() });
          else if (what === "reload") send(listener, { type: "conversation.reload" });
        }
      });
    },
    call(sessionId: string, call: SessionCall): void {
      attempt(() => {
        const device = deviceOf(sessionId);
        for (const listener of others(sessionId)) {
          const shown = conversation.shownCall(listener, sessionId, call);
          if (shown)
            send(listener, { type: "conversation.call", sessionId, call: shown, ...device() });
        }
      });
    },
    close(): void {
      delete ledger.conversation.onTakenOut;
    },
  };
}
