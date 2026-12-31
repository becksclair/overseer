import type { Database } from "bun:sqlite";
import {
  alertedCard,
  assistantMessageSequence,
  inboxRowOf,
  PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  type PhoneInboxItem,
  type ReminderItem,
} from "@overseer/protocol";
import type { PhoneErrandStore } from "./phone-errand-store.ts";

/**
 * Wakes the phone. It carries an opaque ID only: the phone fetches what to show. A wake that alerts
 * the owner is `urgent`. One that only takes something down is not: Android delays the urgent
 * messages of an app whose urgent messages show nothing.
 */
export type PhoneInboxPush = (
  token: string,
  wakeId: string,
  wake: { ttlSeconds: number; urgent: boolean },
) => Promise<void>;

const RETRY_MIN_MS = 15_000;
const RETRY_MAX_MS = 15 * 60_000;
/** Going through several results in a row takes them down together. */
export const TAKE_DOWN_DELAY_MS = 5_000;
/** The longest Firebase holds a wake for a phone that is offline. */
const MAX_WAKE_TTL_SECONDS = 28 * 24 * 60 * 60;

type Entry = { key: string; expiresAt?: string };
type Recipient = {
  deviceId: string;
  token: string | null;
  /** It gets the cards that wait for the owner, but none of the errands, decisions and reminders. */
  onlyCards?: boolean;
};

/** What was already sent to one push token. It says nothing about another phone or token. */
type Wakes = {
  token: string;
  /** Entries Firebase already accepted a wake for. Firebase holds it while the phone is offline. */
  woken: Set<string>;
  failures: number;
  retry?: ReturnType<typeof setTimeout>;
  takeDown?: ReturnType<typeof setTimeout>;
};

/**
 * Brings the results of errands and delegated jobs, decisions and due reminders to each of the
 * owner's devices. A phone is woken by a push while Overseer is closed there. The iPad and the
 * desktop app cannot be, so they ask by themselves.
 * An entry stays pending for a device until that device reports that it posted the notification.
 * Neither a saved message nor a push that Firebase accepted counts as delivered.
 */
export class PhoneInboxDelivery {
  readonly #wakes = new Map<string, Wakes>();
  #closed = false;

  constructor(
    private readonly options: {
      database: Database;
      store: PhoneErrandStore;
      /** Due reminders that no client has marked done. */
      dueReminders?: () => readonly ReminderItem[];
      /** The enrolled phones that alert the owner, with their push tokens. */
      recipients: () => readonly Recipient[];
      /** Whether an entry alerts this device, and not only another one of the owner's. */
      isFor?: (item: PhoneInboxItem, deviceId: string) => boolean;
      /** The inbox as this device shows it, so that it alerts once for each row. */
      rowsFor?: (deviceId: string) => readonly PhoneInboxItem[];
      push?: PhoneInboxPush;
      takeDownDelayMs?: number;
      onError?: (error: unknown) => void;
    },
  ) {}

  /** What the device still has to show. `withAlerts` adds what the notifications say. */
  pending(deviceId: string) {
    const posted = this.#posted(deviceId);
    const onlyCards = this.options.recipients().some((r) => r.deviceId === deviceId && r.onlyCards);
    const reminders = onlyCards ? [] : (this.options.dueReminders?.() ?? []);
    const snapshot = this.options.store.getInboxSnapshot();
    const pendingDecisions = onlyCards ? [] : snapshot.pendingDecisions;
    const results = this.#rowsFor(deviceId).filter(
      (item) =>
        (!onlyCards || alertedCard(item) !== undefined) &&
        (item.errandId ||
          item.callSessionId ||
          item.kind === "job_result" ||
          item.kind === "device_health" ||
          // One of high priority could not be sent, or answers what they wrote on a call. WhatsApp
          // itself alerts them to the others.
          item.kind === "whatsapp") &&
        // The decision card itself is announced.
        !item.decisionCardId &&
        item.state === "unread" &&
        (this.options.isFor?.(item, deviceId) !== false ||
          // A result stays where it is until it was read, also through a restart of the daemon.
          (alertedCard(item) === undefined && posted.has(itemKey(item)))) &&
        (item.priority === "high" || item.priority === "critical"),
    );
    return {
      /** The device takes down any of these notifications that is not listed here. */
      current: [
        ...results.map(itemKey),
        ...pendingDecisions.map(cardKey),
        ...reminders.map(reminderKey),
      ],
      items: results
        .filter((item) => !posted.has(itemKey(item)))
        .map((item) => {
          const { itemId, errandId, job, state, priority, expiresAt, actions } = item;
          const message = assistantMessageSequence(item);
          return {
            kind: message ? "assistant_message" : item.kind === "whatsapp" ? item.kind : undefined,
            lockScreenSummary: message ? item.lockScreenSummary : undefined,
            itemId,
            errandId,
            job: job?.status,
            state,
            priority,
            expiresAt,
            actions: actions.map(({ kind }) => ({ kind })),
          };
        }),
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

  /**
   * Answers the device's own request. It takes down what is no longer current, so that is forgotten.
   * An unread result that only stands behind a later one of its request is not: once they have read
   * the later one, it would alert a second time.
   */
  fetch(deviceId: string) {
    const pending = this.pending(deviceId);
    const woken = this.#wakes.get(deviceId)?.woken;
    // What stood behind another one and no longer does is to be taken down once more when it is read.
    for (const key of pending.current) woken?.delete(settledKey(key));
    const settled = this.#settled(deviceId, pending.current);
    if (settled.length === 0) return pending;
    const rows = this.#rowsFor(deviceId);
    const unread = this.options.store
      .getInboxSnapshot()
      .items.filter(({ state }) => state === "unread");
    const isBehind = ({ itemId }: PhoneInboxItem) =>
      (inboxRowOf(rows, itemId)?.itemId ?? itemId) !== itemId;
    const behind = new Set(unread.filter(isBehind).map(itemKey));
    for (const key of settled) {
      if (behind.has(key)) continue;
      woken?.delete(settledKey(key));
      this.options.database
        .query("DELETE FROM phone_inbox_notifications WHERE device_id = ? AND entry_key = ?")
        .run(deviceId, key);
    }
    return pending;
  }

  /** The devices that have reported that they posted the notification of this item. */
  postedBy(item: PhoneInboxItem): string[] {
    return this.options.database
      .query<{ id: string }, [string]>(
        "SELECT device_id AS id FROM phone_inbox_notifications WHERE entry_key = ?",
      )
      .all(itemKey(item))
      .map(({ id }) => id);
  }

  /** Records the notifications this device reports as posted. Returns how many were new. */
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
    // What was settled while a phone was posting it comes down again.
    if (late.length) this.wake();
    return posted.length - late.length;
  }

  /** Whether a saved result can alert the owner's phone while Overseer is closed there. */
  get reachesPhone(): boolean {
    return Boolean(
      !this.#closed &&
      this.options.push &&
      this.options.recipients().some(({ token, onlyCards }) => token && !onlyCards),
    );
  }

  /** Wakes each phone that has something new to show, or shows something that is settled. */
  wake(): void {
    if (this.#closed || !this.options.push) return;
    const recipients = this.options.recipients();
    for (const deviceId of this.#wakes.keys())
      if (!recipients.some((recipient) => recipient.deviceId === deviceId)) this.#forget(deviceId);
    for (const { deviceId, token } of recipients) {
      if (this.#wakes.get(deviceId)?.token !== token) this.#forget(deviceId);
      if (!token) continue;
      let wakes = this.#wakes.get(deviceId);
      if (!wakes) this.#wakes.set(deviceId, (wakes = { token, woken: new Set(), failures: 0 }));
      this.#wake(deviceId, wakes);
    }
  }

  close(): void {
    this.#closed = true;
    for (const deviceId of this.#wakes.keys()) this.#forget(deviceId);
  }

  #rowsFor(deviceId: string): readonly PhoneInboxItem[] {
    return this.options.rowsFor?.(deviceId) ?? this.options.store.getInboxSnapshot().items;
  }

  #forget(deviceId: string) {
    const wakes = this.#wakes.get(deviceId);
    clearTimeout(wakes?.retry);
    clearTimeout(wakes?.takeDown);
    this.#wakes.delete(deviceId);
  }

  #wake(deviceId: string, wakes: Wakes) {
    const isNew = ({ key }: { key: string }) => !wakes.woken.has(key);
    if (this.#entries(deviceId).some(isNew)) return this.#send(deviceId, wakes);
    if (wakes.takeDown || !this.#settledEntries(deviceId).some(isNew)) return;
    wakes.takeDown = setTimeout(() => {
      wakes.takeDown = undefined;
      this.#send(deviceId, wakes);
    }, this.options.takeDownDelayMs ?? TAKE_DOWN_DELAY_MS);
    wakes.takeDown.unref?.();
  }

  /** The phone fetches everything at once, so one wake covers what is new and what is settled. */
  #send(deviceId: string, wakes: Wakes) {
    const unshown = this.#entries(deviceId);
    const entries = [...unshown, ...this.#settledEntries(deviceId)];
    const fresh = entries.filter(({ key }) => !wakes.woken.has(key));
    if (!fresh.length) return;
    for (const { key } of fresh) wakes.woken.add(key);
    // A reminder has no expiry: it waits until it is marked done.
    const lastExpiry = Math.max(
      ...entries.map(({ expiresAt }) => (expiresAt ? Date.parse(expiresAt) : Infinity)),
    );
    const ttlSeconds = Math.min(
      MAX_WAKE_TTL_SECONDS,
      Math.max(60, Math.floor((lastExpiry - Date.now()) / 1000)),
    );
    const urgent = fresh.some((entry) => unshown.includes(entry));
    this.options.push!(wakes.token, crypto.randomUUID(), { ttlSeconds, urgent }).then(
      () => {
        wakes.failures = 0;
      },
      (error: unknown) => {
        this.options.onError?.(error);
        if (this.#wakes.get(deviceId) !== wakes) return;
        for (const { key } of fresh) wakes.woken.delete(key);
        clearTimeout(wakes.retry);
        const delay = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** wakes.failures++);
        wakes.retry = setTimeout(() => this.wake(), delay);
        wakes.retry.unref?.();
      },
    );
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

  /** What this device posted that was since answered, read or marked done elsewhere. */
  #settled(deviceId: string, current: readonly string[] = this.pending(deviceId).current) {
    const wanted = new Set(current);
    return [...this.#posted(deviceId)].filter((key) => !wanted.has(key));
  }

  #settledEntries(deviceId: string): Entry[] {
    const expiresAt = new Date(Date.now() + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS).toISOString();
    return this.#settled(deviceId).map((key) => ({ key: settledKey(key), expiresAt }));
  }

  #entries(deviceId: string): Entry[] {
    const { items, pendingDecisions, reminders } = this.pending(deviceId);
    return [
      ...items.map((item) => ({ key: itemKey(item), expiresAt: item.expiresAt })),
      ...pendingDecisions.map((card) => ({ key: cardKey(card), expiresAt: card.expiresAt })),
      ...reminders.map((reminder) => ({ key: reminderKey(reminder) })),
    ];
  }
}

// PhoneInboxNotifications.java and OwnerAlerts.swift build the same keys.
const itemKey = ({ itemId }: { itemId: string }) => `item:${itemId}`;
const cardKey = ({ cardId, revision }: { cardId: string; revision: number }) =>
  `card:${cardId}:${revision}`;
const reminderKey = ({ id }: { id: string }) => `reminder:${id}`;
/** Not sent to the phone: it only tells a wake that takes something down from one that adds it. */
const settledKey = (key: string) => `settled:${key}`;
