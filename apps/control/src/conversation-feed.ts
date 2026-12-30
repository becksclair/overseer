import type { ConversationControlMessage, EventEnvelope } from "@overseer/protocol";
import type { ConversationReader, Reader } from "./conversation-reader.ts";
import { callKey, type UnsettledCall } from "./conversation-snapshot.ts";
import { onLegChanged } from "./leg-changes.ts";
import { isChatEvent } from "./ledger-projections.ts";
import type { Ledger } from "./ledger.ts";
import { readableConversation } from "./main-conversation.ts";

/** A device that is connected to a session, whatever that session is. */
export type Listener = Reader & {
  sessionId: string;
  send: (message: string) => void;
};

/** After this many failed reads in a row the devices read again, instead of each change. */
const GIVE_UP_AFTER = 3;

/** Waits longer after each failure, up to some seconds. */
function tryLater(run: () => void, failures: number): () => void {
  const timer = setTimeout(run, Math.min(250 * 2 ** (failures - 1), 8_000));
  timer.unref();
  return () => clearTimeout(timer);
}

function send(listener: Listener, message: ConversationControlMessage) {
  try {
    listener.send(JSON.stringify(message));
  } catch {
    // A socket closing concurrently must not interrupt the others.
  }
}

/** What may have happened to a leg. If several things did, the strongest one counts. */
const STRENGTH = { changed: 0, withheld: 1, removed: 2 };
type Happened = keyof typeof STRENGTH;
/** Who reads again. The device that holds a leg always sees all of it. */
type Again = "other devices" | "all";

/**
 * Tells each of the owner's devices what changes in the legs that it is not connected to. It has
 * the rules of the pages, and asks them again for each message, so a phone that was revoked, the
 * phone line and a public persona get nothing.
 *
 * Changes are reported from inside of transactions, which are never open over an `await`. So only
 * what may have changed waits here, and once it is told of, all is read from the ledger: what was
 * rolled back is not there. A change leaves the queue only after it was told. While the ledger
 * cannot be read it stays, and after some attempts the devices read everything again instead.
 */
export function createConversationFeed({
  ledger,
  conversation,
  listeners,
  tellCards,
  retry = tryLater,
  onError,
}: {
  ledger: Ledger;
  conversation: ConversationReader;
  /** Those that hold the current connection of their session. */
  listeners: () => Iterable<Listener>;
  /** Shows the cards of these legs as they are now. */
  tellCards?: ((sessionIds: ReadonlySet<string>) => void) | undefined;
  /** Runs something again after this many failures, and returns how to call that off. */
  retry?: (run: () => void, failures: number) => () => void;
  onError?: ((error: unknown) => void) | undefined;
}) {
  const { database } = ledger;

  const legs = new Map<string, Happened>();
  /** The session of each event, in the order in which they were reported first. */
  const events = new Map<string, string>();
  const calls = new Map<string, UnsettledCall>();
  /** The legs whose cards may have changed. */
  const cards = new Set<string>();
  /** The legs because of which devices have to read again. */
  const reloads = new Map<string, Again>();
  let hasInboxMoved = false;
  const isWaiting = () =>
    hasInboxMoved || legs.size + events.size + calls.size + reloads.size + cards.size > 0;
  function forget() {
    hasInboxMoved = false;
    for (const queue of [legs, events, calls, reloads, cards]) queue.clear();
  }

  let isDue = false;
  let failures = 0;
  let callOff: (() => void) | undefined;
  function schedule() {
    if (isDue) return;
    isDue = true;
    queueMicrotask(tell);
  }

  /** What the owner does in one leg must not fail because another device could not be told. */
  function tell() {
    isDue = false;
    callOff?.();
    callOff = undefined;
    if (!isWaiting()) return;
    try {
      tellAll();
      failures = 0;
    } catch (error) {
      failures++;
      if (failures >= GIVE_UP_AFTER) giveUp();
      callOff = retry(tell, failures);
      onError?.(error);
    }
  }

  function giveUp() {
    const sessions = [...legs.keys(), ...events.values(), ...[...calls.values()].map(([id]) => id)];
    for (const sessionId of sessions) reloads.set(sessionId, "all");
    for (const queue of [legs, events, calls]) queue.clear();
  }

  function tellAll() {
    const { id } = ledger.conversation;
    if (!id) {
      forget();
      return;
    }
    // These come first, so what is known of the legs is up to date for all that follows.
    for (const [sessionId, happened] of legs) {
      const again = whoReadsAgain(sessionId, happened);
      if (again) cards.add(sessionId);
      if (again && reloads.get(sessionId) !== "all") reloads.set(sessionId, again);
      legs.delete(sessionId);
    }

    const devices = [...listeners()].filter(
      ({ sessionId }) => readableConversation(database, sessionId) === id,
    );
    const reading = new Set(
      [...reloads].flatMap(([sessionId, again]) =>
        devices.filter(
          (listener) => again === "all" || !conversation.isHolder(listener, sessionId),
        ),
      ),
    );
    for (const listener of reading) send(listener, { type: "conversation.reload" });
    reloads.clear();

    // Who reads again finds the rest there.
    const others = devices.filter((listener) => !reading.has(listener));
    const elsewhere = (sessionId: string) =>
      others.filter((listener) => listener.sessionId !== sessionId);
    for (const [eventId, sessionId] of asCommitted()) {
      tellEvent(sessionId, eventId, elsewhere(sessionId));
      events.delete(eventId);
    }
    // What is left was rolled back.
    events.clear();
    for (const [key, [sessionId, callId]] of calls) {
      tellCall(sessionId, callId, elsewhere(sessionId));
      calls.delete(key);
    }
    if (cards.size || hasInboxMoved) tellCards?.(cards);
    cards.clear();
    hasInboxMoved = false;
  }

  /**
   * The events that wait and are in the ledger. Each leg has its turns where it was reported, and its
   * events take them in their order there: one that was rolled back can have come again since.
   */
  function asCommitted(): [eventId: string, sessionId: string][] {
    if (!events.size) return [];
    const committed = new Map<string, string[]>();
    for (const [eventId, sessionId] of database
      .query(`
        SELECT event_id, session_id FROM session_events
        WHERE event_id IN (SELECT value FROM json_each(?)) ORDER BY session_id, sequence
      `)
      .values(JSON.stringify([...events.keys()])) as [string, string][]) {
      const ofLeg = committed.get(sessionId);
      if (ofLeg) ofLeg.push(eventId);
      else committed.set(sessionId, [eventId]);
    }
    return Array.from(events.values()).flatMap((sessionId) => {
      const eventId = committed.get(sessionId)?.shift();
      return eventId === undefined ? [] : [[eventId, sessionId]];
    });
  }

  function whoReadsAgain(sessionId: string, happened: Happened): Again | undefined {
    const isShown = conversation.isHolder({}, sessionId) !== undefined;
    if (!isShown) return happened === "removed" ? "all" : undefined;
    const hasChanged = conversation.hasChangedForOthers(sessionId);
    const isWithheld = happened !== "changed" && ledger.conversation.isWithheld(sessionId);
    return hasChanged || isWithheld ? "other devices" : undefined;
  }

  // Both read all that they need before they send anything, so nobody is told twice.
  function tellEvent(sessionId: string, eventId: string, to: readonly Listener[]) {
    const event = to.length ? conversation.event(sessionId, eventId) : undefined;
    if (!event) return;
    const { isShown, lostBrief } = conversation.tellOthers(event);
    const told = to.filter((listener) => isShown || conversation.isHolder(listener, sessionId));
    const device = deviceOf(sessionId);
    if (lostBrief) calls.set(callKey(sessionId, lostBrief), [sessionId, lostBrief]);
    for (const listener of told) send(listener, { type: "conversation.event", event, ...device });
  }

  function tellCall(sessionId: string, callId: string, to: readonly Listener[]) {
    if (!to.length) return;
    const told = to.map((listener) => ({
      listener,
      call: conversation.call(listener, sessionId, callId),
    }));
    const device = deviceOf(sessionId);
    for (const { listener, call } of told)
      if (call) send(listener, { type: "conversation.call", sessionId, call, ...device });
  }

  function deviceOf(sessionId: string) {
    const [device] = conversation.devices([sessionId]);
    return device ? { device } : {};
  }

  function look(sessionId: string, happened: Happened) {
    const known = legs.get(sessionId);
    if (!known || STRENGTH[happened] > STRENGTH[known]) legs.set(sessionId, happened);
    schedule();
  }
  const forgetLegs = onLegChanged(database, (sessionId, change) =>
    look(sessionId, change === "withheld" || change === "removed" ? change : "changed"),
  );

  return {
    event({ type, eventId, sessionId }: EventEnvelope): void {
      if (!isChatEvent(type)) return;
      events.set(eventId, sessionId);
      look(sessionId, "changed");
    },
    /** The card is read when it is told of, so of several changes in a row only the last counts. */
    call(sessionId: string, callId: string): void {
      calls.set(callKey(sessionId, callId), [sessionId, callId]);
      schedule();
    },
    /** These are not part of the history, and a device that reads again gets none of them there. */
    cards(sessionId: string): void {
      cards.add(sessionId);
      schedule();
    },
    /** Questions of coding jobs are answered in the inbox, and belong to no leg. */
    inboxMoved(): void {
      hasInboxMoved = true;
      schedule();
    },
    close(): void {
      forget();
      callOff?.();
      forgetLegs();
    },
  };
}
