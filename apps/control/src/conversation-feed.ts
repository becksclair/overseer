import type {
  ConversationControlMessage,
  ConversationDevice,
  EventEnvelope,
} from "@overseer/protocol";
import type { ConversationReader, Reader } from "./conversation-reader.ts";
import { isChatEvent } from "./ledger-projections.ts";
import type { Ledger } from "./ledger.ts";
import { readableConversation } from "./main-conversation.ts";
import { onSourcesChanged } from "./source-changes.ts";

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
  onReload,
  onError,
}: {
  ledger: Ledger;
  conversation: ConversationReader;
  /** Those that hold the current connection of their session. */
  listeners: () => Iterable<Listener>;
  /** What is shown of this leg changed, or it is gone. */
  onReload?: (sessionId: string) => void;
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

  const deviceOf = (sessionId: string) =>
    once((): { device?: ConversationDevice } => {
      const [device] = conversation.devices([sessionId]);
      return device ? { device } : {};
    });

  let due = new Map<string, () => void>();
  /** Who reads everything again after this, so once is enough. */
  let reloading = new Set<string>();
  /**
   * Changes are told of from inside of transactions, which are never open over an `await`. Once this
   * runs they are committed or gone, so what is told is read from the ledger again. What the owner
   * does in one leg must not fail because another device could not be told.
   */
  function later(name: string, tell: () => void) {
    if (!due.size) queueMicrotask(tellAll);
    if (!due.has(name)) due.set(name, tell);
  }
  function tellAll() {
    const all = due;
    due = new Map();
    reloading = new Set();
    for (const tell of all.values())
      try {
        if (ledger.conversation.id) tell();
      } catch (error) {
        onError?.(error);
      }
  }

  function sendReload(listener: Listener) {
    if (reloading.has(listener.sessionId)) return;
    reloading.add(listener.sessionId);
    send(listener, { type: "conversation.reload" });
  }
  /** The device that holds a leg always sees all of it. */
  function reload(sessionId: string, from: "all" | "other devices") {
    onReload?.(sessionId);
    for (const listener of others())
      if (from === "all" || !conversation.isHolder(listener, sessionId)) sendReload(listener);
  }

  function tellCall(sessionId: string, callId: string) {
    const device = deviceOf(sessionId);
    for (const listener of others(sessionId)) {
      const call = conversation.call(listener, sessionId, callId);
      if (call) send(listener, { type: "conversation.call", sessionId, call, ...device() });
    }
  }

  function tellEvent(event: EventEnvelope) {
    const { sessionId } = event;
    if (!conversation.hasEvent(event)) return;
    const change = once(() => conversation.forOtherDevices(event));
    const device = deviceOf(sessionId);
    let hiddenOn: string | undefined;
    for (const listener of others(sessionId)) {
      const { what, callId } = conversation.isHolder(listener, sessionId)
        ? { what: "event" as const }
        : change();
      hiddenOn ??= callId;
      if (what === "event") send(listener, { type: "conversation.event", event, ...device() });
      else if (what === "reload") sendReload(listener);
    }
    // Its brief can repeat what they were not told.
    if (hiddenOn) tellCall(sessionId, hiddenOn);
  }

  ledger.conversation.onTakenOut = (sessionIds, from) => {
    for (const sessionId of sessionIds)
      later(`taken out:${sessionId}`, () => {
        const isShown = conversation.isHolder({}, sessionId) !== undefined;
        const isTaken =
          from === "all"
            ? !isShown
            : conversation.hasChangedForOthers(sessionId) ||
              (isShown && ledger.conversation.isWithheld(sessionId));
        if (isTaken) reload(sessionId, from);
      });
  };
  const forgetSources = onSourcesChanged(database, (sessionId) =>
    later(`sources:${sessionId}`, () => {
      if (conversation.hasChangedForOthers(sessionId)) reload(sessionId, "other devices");
    }),
  );

  return {
    event(event: EventEnvelope): void {
      if (isChatEvent(event.type)) later(`event:${event.eventId}`, () => tellEvent(event));
    },
    /** The card is read when it is told of, so of several changes in a row only the last counts. */
    call(sessionId: string, callId: string): void {
      later(`call:${sessionId}:${callId}`, () => tellCall(sessionId, callId));
    },
    close(): void {
      due.clear();
      delete ledger.conversation.onTakenOut;
      forgetSources();
    },
  };
}
