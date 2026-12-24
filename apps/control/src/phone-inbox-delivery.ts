import type { Database } from "bun:sqlite";
import { PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS, type ReminderItem } from "@overseer/protocol";
import type { PhoneErrandStore } from "./phone-errand-store.ts";

/** Wakes the phone. It carries an opaque ID only: the phone fetches what to show. */
export type PhoneInboxPush = (token: string, wakeId: string, ttlSeconds: number) => Promise<void>;

const RETRY_MIN_MS = 15_000;
const RETRY_MAX_MS = 15 * 60_000;
/** The longest Firebase holds a wake for a phone that is offline. */
const MAX_WAKE_TTL_SECONDS = 28 * 24 * 60 * 60;

/**
 * Brings the results of errands and delegated jobs, decisions and due reminders to the owner's phone
 * while Overseer is closed there.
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
      /** Due reminders that no client has marked done. */
      dueReminders?: () => readonly ReminderItem[];
      /** The enrolled phone that may read the owner's errands, with its push token if it has one. */
      recipient: () => { deviceId: string; token: string | null } | undefined;
      push?: PhoneInboxPush;
      onError?: (error: unknown) => void;
    },
  ) {}

  /**
   * What the phone still has to show. The title of a reminder is the only private text: the phone
   * shows it on the lock screen only if the owner lets it show private content there.
   */
  pending(deviceId: string) {
    const posted = this.#posted(deviceId);
    const reminders = this.options.dueReminders?.() ?? [];
    const { items, pendingDecisions } = this.options.store.getInboxSnapshot();
    const results = items.filter(
      (item) =>
        (item.errandId || item.job) &&
        // The decision card itself is announced.
        !item.decisionCardId &&
        item.state === "unread" &&
        (item.priority === "high" || item.priority === "critical"),
    );
    return {
      /** The phone takes down any of these notifications that is not listed here. */
      current: [
        ...results.map(itemKey),
        ...pendingDecisions.map(cardKey),
        ...reminders.map(reminderKey),
      ],
      items: results
        .filter((item) => !posted.has(itemKey(item)))
        .map(({ itemId, errandId, job, state, priority, expiresAt, actions }) => ({
          itemId,
          errandId,
          job: job?.status,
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
      reminders: reminders
        .filter((reminder) => !posted.has(reminderKey(reminder)))
        .map(({ id, title }) => ({ id, title })),
    };
  }

  /** Answers the phone's own request. It takes down what is no longer current, so that is forgotten. */
  fetch(deviceId: string) {
    const pending = this.pending(deviceId);
    for (const key of this.#settled(deviceId, pending.current)) {
      this.#woken.delete(settledKey(key));
      this.options.database
        .query("DELETE FROM phone_inbox_notifications WHERE device_id = ? AND entry_key = ?")
        .run(deviceId, key);
    }
    return pending;
  }

  /** Records the notifications this phone reports as posted. Returns how many were new. */
  acknowledge(deviceId: string, keys: readonly string[], now = new Date()): number {
    const known = this.#posted(deviceId);
    const pending = new Set(this.#entries(deviceId).map((entry) => entry.key));
    const posted = [...new Set(keys)].filter((key) => !known.has(key));
    const { database } = this.options;
    database.transaction(() => {
      for (const key of posted)
        database
          .query(
            "INSERT INTO phone_inbox_notifications(device_id, entry_key, posted_at) VALUES (?, ?, ?)",
          )
          .run(deviceId, key, now.toISOString());
    })();
    const late = posted.filter((key) => !pending.has(key));
    // What was settled while the phone was posting it comes down again.
    if (late.length) this.wake();
    return posted.length - late.length;
  }

  /** Whether what is saved here can alert the owner's phone while Overseer is closed there. */
  get reachesPhone(): boolean {
    return Boolean(!this.#closed && this.options.push && this.options.recipient()?.token);
  }

  /** Wakes the phone if it has something new to show, or shows something that is settled. */
  wake(): void {
    const recipient = this.options.recipient();
    if (this.#closed || !this.options.push || !recipient?.token) return;
    const entries = [
      ...this.#entries(recipient.deviceId),
      ...this.#settled(recipient.deviceId).map((key) => ({
        key: settledKey(key),
        expiresAt: new Date(Date.now() + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS).toISOString(),
      })),
    ];
    const fresh = entries.filter(({ key }) => !this.#woken.has(key));
    if (!fresh.length) return;
    for (const { key } of fresh) this.#woken.add(key);
    // A reminder has no expiry: it waits until it is marked done.
    const lastExpiry = Math.max(
      ...entries.map(({ expiresAt }) => (expiresAt ? Date.parse(expiresAt) : Infinity)),
    );
    const ttlSeconds = Math.min(
      MAX_WAKE_TTL_SECONDS,
      Math.max(60, Math.floor((lastExpiry - Date.now()) / 1000)),
    );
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

  #posted(deviceId: string) {
    return new Set(
      this.options.database
        .query<{ entry_key: string }, [string]>(
          "SELECT entry_key FROM phone_inbox_notifications WHERE device_id = ?",
        )
        .all(deviceId)
        .map((row) => row.entry_key),
    );
  }

  /** What this phone posted that was since answered, read or marked done elsewhere. */
  #settled(deviceId: string, current: readonly string[] = this.pending(deviceId).current) {
    const wanted = new Set(current);
    return [...this.#posted(deviceId)].filter((key) => !wanted.has(key));
  }

  #entries(deviceId: string): Array<{ key: string; expiresAt?: string }> {
    const { items, pendingDecisions, reminders } = this.pending(deviceId);
    return [
      ...items.map((item) => ({ key: itemKey(item), expiresAt: item.expiresAt })),
      ...pendingDecisions.map((card) => ({ key: cardKey(card), expiresAt: card.expiresAt })),
      ...reminders.map((reminder) => ({ key: reminderKey(reminder) })),
    ];
  }
}

// PhoneInboxNotifications.java builds the same keys.
const itemKey = ({ itemId }: { itemId: string }) => `item:${itemId}`;
const cardKey = ({ cardId, revision }: { cardId: string; revision: number }) =>
  `card:${cardId}:${revision}`;
const reminderKey = ({ id }: { id: string }) => `reminder:${id}`;
/** Not sent to the phone: it only tells a wake that takes something down from one that adds it. */
const settledKey = (key: string) => `settled:${key}`;
