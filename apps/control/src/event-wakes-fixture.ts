import type { stoppedClock } from "@overseer/test-support/clock";
import { expect } from "bun:test";
import { onCleanup } from "./brain-driver-daemon.ts";
import { MAC, session } from "./chat-lane-fixture.ts";
import { ConnectorEventDispatcher } from "./connector-event-dispatcher.ts";
import { CHAT_BURST } from "./event-wakes.ts";

export const BURST = 5_000;
/** Somebody writes to the owner on WhatsApp. */
export const dm = { chat_id: "friend", chat_kind: "direct", kinds: ["message"] };
export const now = () => new Date().toISOString();

/** A reader of one chat with Ilo, whose last message the test sets. */
export function friendWrites() {
  let id = "first";
  return {
    next: (value: string) => void (id = value),
    async whatsappRead(tool: string) {
      const chat = { id: "friend", kind: "direct", name: "Ilo" };
      const message = {
        id,
        chat_id: "friend",
        from_me: false,
        kind: "text",
        text: `Lunch? ${id}`,
        time: now(),
      };
      return tool === "search_messages" ? { chats: [chat], messages: [message] } : { chats: [] };
    },
  };
}

/** The owner's daemon with an app that she may use without asking, and what comes in from it. */
export async function owner(
  clock: ReturnType<typeof stoppedClock>,
  options: Parameters<typeof session>[0] = {},
) {
  const { work, begin, typed, onCall, realtime, owner: connect } = await session(options);
  const { socket } = await clock.through(connect());
  await clock.through(work.installBrowser());
  const wakes = () =>
    work.ledger
      .replay(MAC, 0)
      .events.flatMap((event) =>
        event.type === "TaskAccepted" && event.payload.wake
          ? [{ ...event.payload.wake, taskId: event.taskId! }]
          : [],
      );
  const ends = () =>
    work.ledger
      .replay(MAC, 0)
      .events.filter(
        ({ type, taskId }) =>
          /^Task(Completed|Failed|Cancelled)$/.test(type) &&
          wakes().some((wake) => wake.taskId === taskId),
      );
  const subscribe = (of: { plugin?: string; eventName?: string; arguments?: object } = {}) => {
    const { plugin = "browser", eventName = "mailbox" } = of;
    const store = work.ledger.connectorEvents;
    const { id } = store.prepareSubscription({
      plugin,
      server: plugin === "whatsapp-mcp" ? "whatsapp" : plugin,
      eventName,
      arguments: { ...of.arguments },
      callbackToken: crypto.randomUUID(),
      callbackUrl: "https://overseer.example.test/",
      secret: "whsec_synthetic",
      ttlMs: 86_400_000,
    });
    store.activateSubscription(id, { remoteSubscriptionId: id, refreshBeforeMs: Date.now() * 2 });
    return id;
  };
  /** The app calls, once more for each try that it thinks has failed. */
  const deliver = async (subscriptionId: string, id: string, data: object) => {
    const store = work.ledger.connectorEvents;
    const { runtime } = work;
    const dispatcher = new ConnectorEventDispatcher({
      store,
      // Whatever there is to read, she reads herself.
      pool: undefined as never,
      watchRules: runtime.watchRules,
      whatsappActivity: runtime.whatsappActivity,
      isWhatsAppBetweenUs: runtime.isWhatsAppBetweenUs,
      wakes: runtime.eventWakes,
      transientRetryBaseMs: 10,
    });
    onCleanup(() => dispatcher.close());
    const { eventName } = store.getSubscription(subscriptionId)!;
    const { duplicate, receipt } = store.recordReceipt({
      subscriptionId,
      webhookId: id,
      eventId: id,
      payload: { eventId: id, name: eventName, timestamp: now(), data },
    });
    if (duplicate) return;
    await clock.through(
      dispatcher.dispatchReceipt(receipt, store.getSubscription(subscriptionId)!),
    );
    await clock.until(() => store.listPendingReceipts().length === 0);
  };
  /** Lets the burst of an app or of a chat end and waits for the turns that have begun by then. */
  const settle = async (turns: number) => {
    await clock.pass(CHAT_BURST.pause);
    await clock.until(() => ends().length >= turns);
    await clock.pass(1_000);
    expect(ends()).toHaveLength(turns);
  };
  return {
    work,
    begin,
    typed,
    onCall,
    realtime,
    connect,
    socket,
    wakes,
    ends,
    subscribe,
    deliver,
    settle,
  };
}
