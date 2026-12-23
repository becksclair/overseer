import type { Database } from "bun:sqlite";
import { PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS } from "@overseer/protocol";
import type { PhoneErrandStore } from "./phone-errand-store.ts";

/** Wakes the phone. It carries an opaque ID only: the phone fetches what to show. */
export type PhoneInboxPush = (token: string, wakeId: string, ttlSeconds: number) => Promise<void>;

const RETRY_MIN_MS = 15_000;
const RETRY_MAX_MS = 15 * 60_000;

/**
 * Brings errand results and decisions to the owner's phone while Overseer is closed there.
 * An entry stays pending until the phone reports that it posted the notification. Neither a saved
 * message nor a push that Firebase accepted counts as delivered.
 */
export class PhoneInboxDelivery {
  /** Entries Firebase already accepted a wake for. Firebase holds it while the phone is offline. */
  readonly #woken = new Set<string>();
  #retry: ReturnType<typeof setTimeout> | undefined;
  #failures = 0;
  #closed = false;

  constructor(
    private readonly options: {
      database: Database;
      store: PhoneErrandStore;
      /** The enrolled phone that may read the owner's errands, with its push token if it has one. */
      recipient: () => { deviceId: string; token: string | null } | undefined;
      push?: PhoneInboxPush;
      onError?: (error: unknown) => void;
    },
  ) {}

  /** What the phone still has to show, without any private text. */
  pending(deviceId: string) {
    const posted = new Set(
      this.options.database
        .query<{ entry_key: string }, [string]>(
          "SELECT entry_key FROM phone_inbox_notifications WHERE device_id = ?",
        )
        .all(deviceId)
        .map((row) => row.entry_key),
    );
    const { items, pendingDecisions } = this.options.store.getInboxSnapshot();
    const results = items.filter(
      (item) =>
        item.errandId &&
        // The decision card itself is announced.
        !item.decisionCardId &&
        item.state === "unread" &&
        (item.priority === "high" || item.priority === "critical"),
    );
    return {
      /** The phone takes down any errand notification that is not listed here. */
      current: [...results.map(itemKey), ...pendingDecisions.map(cardKey)],
      items: results
        .filter((item) => !posted.has(itemKey(item)))
        .map(({ itemId, errandId, state, priority, expiresAt, actions }) => ({
          itemId,
          errandId,
          state,
          priority,
          expiresAt,
          actions: actions.map(({ kind }) => ({ kind })),
        })),
      pendingDecisions: pendingDecisions
        .filter((card) => !posted.has(cardKey(card)))
        .map(({ cardId, revision, state, expiresAt, options }) => ({
          cardId,
          revision,
          state,
          expiresAt,
          options: options.map(({ kind }) => ({ kind })),
        })),
    };
  }

  /** Records the notifications this phone reports as posted. Returns how many were new. */
  acknowledge(deviceId: string, keys: readonly string[], now = new Date()): number {
    const pending = new Set(this.#entries(deviceId).map((entry) => entry.key));
    const posted = keys.filter((key) => pending.delete(key));
    const { database } = this.options;
    database.transaction(() => {
      database
        .query("DELETE FROM phone_inbox_notifications WHERE posted_at < ?")
        .run(new Date(now.getTime() - 2 * PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS).toISOString());
      for (const key of posted)
        database
          .query(
            "INSERT INTO phone_inbox_notifications(device_id, entry_key, posted_at) VALUES (?, ?, ?)",
          )
          .run(deviceId, key, now.toISOString());
    })();
    return posted.length;
  }

  /** Wakes the phone if it has something new to show. */
  wake(): void {
    const recipient = this.options.recipient();
    if (this.#closed || !this.options.push || !recipient?.token) return;
    const entries = this.#entries(recipient.deviceId);
    const fresh = entries.filter(({ key }) => !this.#woken.has(key));
    if (!fresh.length) return;
    for (const { key } of fresh) this.#woken.add(key);
    const lastExpiry = Math.max(...entries.map(({ expiresAt }) => Date.parse(expiresAt)));
    const ttlSeconds = Math.max(60, Math.floor((lastExpiry - Date.now()) / 1000));
    this.options.push(recipient.token, crypto.randomUUID(), ttlSeconds).then(
      () => {
        this.#failures = 0;
      },
      (error: unknown) => {
        for (const { key } of fresh) this.#woken.delete(key);
        this.options.onError?.(error);
        if (this.#closed) return;
        clearTimeout(this.#retry);
        const delay = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** this.#failures++);
        this.#retry = setTimeout(() => this.wake(), delay);
        this.#retry.unref?.();
      },
    );
  }

  /** Wakes sent to an earlier phone or push token say nothing about this one. */
  recipientChanged(): void {
    this.#woken.clear();
    this.wake();
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#retry);
  }

  #entries(deviceId: string) {
    const { items, pendingDecisions } = this.pending(deviceId);
    return [
      ...items.map((item) => ({ key: itemKey(item), expiresAt: item.expiresAt })),
      ...pendingDecisions.map((card) => ({ key: cardKey(card), expiresAt: card.expiresAt })),
    ];
  }
}

// PhoneInboxNotifications.java builds the same keys.
const itemKey = ({ itemId }: { itemId: string }) => `item:${itemId}`;
const cardKey = ({ cardId, revision }: { cardId: string; revision: number }) =>
  `card:${cardId}:${revision}`;
