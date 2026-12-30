import type { PhoneInboxApi, PhoneInboxController } from "@overseer/ui";
import { alertedCard, inboxRowOf, type PhoneInboxSnapshot } from "@overseer/protocol";
import type { AndroidPhoneInboxClient } from "./phone-inbox-client.ts";

export type AndroidPhoneInboxNotificationTarget = {
  action: "open" | "yes" | "no" | "other";
  itemId?: string;
  cardId?: string;
  revision?: number;
  /** A due reminder, which is not in the inbox. */
  reminderId?: string;
};

export type AndroidPhoneInboxNotificationBridge = {
  /** Marks what is shown now, before a snapshot is requested. */
  beginRead(): Promise<number>;
  /** Resolves to false when other updates were shown since `read`, so the snapshot may be old. */
  sync(snapshot: PhoneInboxSnapshot, read: number): Promise<boolean>;
  clear(): void | Promise<void>;
};

export type AndroidPhoneInboxHostOptions = {
  root: HTMLElement;
  client: AndroidPhoneInboxClient;
  mount: (root: HTMLElement, api: PhoneInboxApi) => PhoneInboxController;
  /** Requires an enrolled owner device and active owner chat. The daemon scopes the snapshot. */
  checkEligibility: () => boolean | Promise<boolean>;
  /** Shows a card that waits in the conversation. Returns whether it is still there. */
  showCard?: (cardId: string) => boolean;
  showMessage?: (sessionId: string, item: PhoneInboxSnapshot["items"][number]) => Promise<void>;
  /** Native private notification presentation; snapshots are passed in memory only. */
  notifications?: AndroidPhoneInboxNotificationBridge;
  /** The mounted inbox loaded a current snapshot. */
  onRefreshed?: () => void;
};

export type AndroidPhoneInboxDeactivateOptions = {
  /**
   * Only when this phone may no longer see the inbox. A dropped or changed session removes the
   * private DOM content, while posted notifications wait for the owner.
   */
  clearNotifications?: boolean;
};

export type AndroidPhoneInboxHost = {
  /** Re-check eligibility, then mount/refresh or tear down and clear cached content. */
  sync(): Promise<void>;
  /** Drawer opening refreshes; closing collapses the private panel without auto-opening it. */
  onDrawerOpenChange(open: boolean): Promise<void>;
  /**
   * Focus an item/card only after a fresh authorized snapshot confirms its current identity.
   * Resolves to false when it is no longer current, and rejects when that could not be checked.
   */
  openNotificationTarget(target: unknown): Promise<boolean>;
  /** Reject pending requests, dispose React state, hide, and clear cached private content. */
  deactivate(reason?: string, options?: AndroidPhoneInboxDeactivateOptions): void;
  isMounted(): boolean;
};

const DEFAULT_DEACTIVATE_REASON = "Phone inbox is unavailable.";
const INTERRUPTED = "The phone inbox connection changed.";
const SNAPSHOT_READS = 5;
const NOTIFICATION_ACTIONS = new Set(["open", "yes", "no", "other"]);
const TARGET_ID_MAX = 128;

const validTargetId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= TARGET_ID_MAX &&
  !value.includes("\0") &&
  !/[\r\n\p{Cc}\p{Surrogate}]/u.test(value);

export function normalizePhoneInboxNotificationTarget(
  raw: unknown,
): AndroidPhoneInboxNotificationTarget | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.action !== "string" || !NOTIFICATION_ACTIONS.has(value.action)) return null;
  const action = value.action as AndroidPhoneInboxNotificationTarget["action"];
  const { itemId, reminderId } = value;
  const cardId = value.cardId;
  const revision = value.revision;
  if (reminderId !== undefined)
    return validTargetId(reminderId) && itemId === undefined && cardId === undefined
      ? { action, reminderId }
      : null;
  if (validTargetId(itemId) && cardId === undefined && revision === undefined) {
    return { action, itemId };
  }
  if (
    itemId === undefined &&
    validTargetId(cardId) &&
    typeof revision === "number" &&
    Number.isSafeInteger(revision) &&
    revision > 0
  ) {
    return { action, cardId, revision };
  }
  return null;
}

/** A notification target is stale unless the current snapshot still contains it. */
export function phoneInboxNotificationTargetMatches(
  snapshot: PhoneInboxSnapshot | null,
  target: AndroidPhoneInboxNotificationTarget | null,
): boolean {
  if (!snapshot || !target) return false;
  if (target.itemId !== undefined) {
    const item = inboxRowOf(snapshot.items, target.itemId);
    return (
      !!item &&
      // Reconnecting to its conversation marks a job's result read before the tap is handled.
      (item.state === "unread" ||
        ((item.kind === "job_result" || item.kind === "assistant_message") &&
          item.state === "read") ||
        // It says that the card was answered in the meantime.
        alertedCard(item) !== undefined)
    );
  }
  if (target.cardId !== undefined) {
    return snapshot.pendingDecisions.some(
      (card) =>
        card.cardId === target.cardId &&
        card.revision === target.revision &&
        card.state === "pending",
    );
  }
  return false;
}

/**
 * Owns the Android Phone inbox mount lifecycle. The UI stays hidden until the daemon authorizes
 * a snapshot request, and is torn down with all cached DOM content whenever the control socket
 * disconnects or authorization is lost.
 */
export function createAndroidPhoneInboxHost(
  options: AndroidPhoneInboxHostOptions,
): AndroidPhoneInboxHost {
  let controller: PhoneInboxController | null = null;
  let generation = 0;
  let mountToken = 0;

  options.root.hidden = true;

  const clearNotifications = (): void => {
    if (!options.notifications) return;
    try {
      void Promise.resolve(options.notifications.clear()).catch(() => {});
    } catch {
      // Notification cleanup is best-effort and never keeps private DOM content alive.
    }
  };

  const syncNotifications = async (snapshot: PhoneInboxSnapshot, read?: number) => {
    if (!options.notifications || read === undefined) return true;
    try {
      return await options.notifications.sync(snapshot, read);
    } catch {
      // A native presentation failure never exposes or retains private snapshot content here.
      return true;
    }
  };

  /** Reveals the inbox and updates its notifications, unless it was unmounted meanwhile. */
  const readSnapshot = async (token: number): Promise<PhoneInboxSnapshot> => {
    for (let attempt = 1; ; attempt += 1) {
      const read = await options.notifications?.beginRead().catch(() => undefined);
      const snapshot = await options.client.getSnapshot();
      if (controller === null || token !== mountToken) return snapshot;
      options.root.hidden = false;
      if ((await syncNotifications(snapshot, read)) || attempt === SNAPSHOT_READS) return snapshot;
    }
  };

  const api: PhoneInboxApi = {
    async getSnapshot() {
      const token = mountToken;
      const snapshot = await readSnapshot(token);
      if (controller !== null && token === mountToken) options.onRefreshed?.();
      return snapshot;
    },
    reply: (request) => options.client.reply(request),
    review: (itemId) => options.client.review(itemId),
    recording: options.client.recording,
    audio: (itemId) => options.client.audio(itemId),
    remove: (itemId) => options.client.remove(itemId),
  };

  const deactivate = (
    reason = DEFAULT_DEACTIVATE_REASON,
    deactivateOptions: AndroidPhoneInboxDeactivateOptions = {},
  ): void => {
    generation += 1;
    try {
      options.client.rejectPending(reason);
    } catch {
      // Still dispose and clear any locally cached content.
    }
    mountToken += 1;
    const existing = controller;
    controller = null;
    if (existing) {
      try {
        existing.dispose();
      } catch {
        // Clearing the root below still removes cached private content.
      }
    }
    options.root.hidden = true;
    options.root.replaceChildren();
    if (deactivateOptions.clearNotifications) clearNotifications();
  };

  const sync = async (): Promise<void> => {
    const ticket = ++generation;
    let eligible = false;
    try {
      eligible = Boolean(await options.checkEligibility());
    } catch {
      eligible = false;
    }
    if (ticket !== generation) return;
    if (!eligible) {
      deactivate(DEFAULT_DEACTIVATE_REASON);
      return;
    }
    if (controller) {
      try {
        await controller.refresh();
      } catch {
        // The mounted UI owns its retry state for transient refresh failures.
      }
      return;
    }
    options.root.hidden = true;
    mountToken += 1;
    try {
      controller = options.mount(options.root, api);
    } catch {
      deactivate(DEFAULT_DEACTIVATE_REASON);
    }
  };

  const openNotificationTarget = async (rawTarget: unknown): Promise<boolean> => {
    const target = normalizePhoneInboxNotificationTarget(rawTarget);
    if (!target) return false;
    const tokenBefore = mountToken;
    let eligible = false;
    try {
      eligible = Boolean(await options.checkEligibility());
    } catch {
      eligible = false;
    }
    if (mountToken !== tokenBefore) throw new Error(INTERRUPTED);
    if (!eligible) {
      deactivate(DEFAULT_DEACTIVATE_REASON);
      throw new Error(DEFAULT_DEACTIVATE_REASON);
    }
    if (!controller) {
      options.root.hidden = true;
      mountToken += 1;
      try {
        controller = options.mount(options.root, api);
      } catch (error) {
        deactivate(DEFAULT_DEACTIVATE_REASON);
        throw error;
      }
    }
    const token = mountToken;
    const snapshot = await readSnapshot(token);
    if (controller === null || token !== mountToken) throw new Error(INTERRUPTED);
    if (!phoneInboxNotificationTargetMatches(snapshot, target)) return false;
    const { itemId } = target;
    const item = itemId === undefined ? undefined : inboxRowOf(snapshot.items, itemId);
    if (item?.kind === "assistant_message" && item.sessionId && options.showMessage) {
      controller.close();
      await options.showMessage(item.sessionId, item);
      return true;
    }
    const cardId = item && alertedCard(item);
    if (cardId !== undefined && options.showCard?.(cardId)) return true;
    controller.open(item ? { itemId: item.itemId } : { cardId: target.cardId });
    return true;
  };

  return {
    sync,
    onDrawerOpenChange(open) {
      if (open) return sync();
      controller?.close();
      return Promise.resolve();
    },
    openNotificationTarget,
    deactivate,
    isMounted() {
      return controller !== null;
    },
  };
}

export type PhoneInboxTargetOpenerOptions = {
  ready(): boolean;
  /** Takes the target of a newly tapped notification, if there is one. */
  consume(): Promise<AndroidPhoneInboxNotificationTarget | null>;
  /** See `AndroidPhoneInboxHost.openNotificationTarget`. */
  open(target: AndroidPhoneInboxNotificationTarget): Promise<boolean>;
  onOpened(): void;
  /** Reminders are shown outside the inbox and need no conversation. */
  showReminder(reminderId: string): void;
};

/** Keeps what a tapped notification leads to until the inbox could be checked for it. */
export function createPhoneInboxTargetOpener(options: PhoneInboxTargetOpenerOptions) {
  let target: AndroidPhoneInboxNotificationTarget | null = null;
  let busy = false;
  let again = false;

  /** Takes a newly tapped notification. Returns whether the inbox is needed to open one. */
  const take = async (): Promise<boolean> => {
    const tapped = await options.consume();
    if (tapped?.reminderId) options.showReminder(tapped.reminderId);
    else target = tapped ?? target;
    return target !== null;
  };

  const run = async (): Promise<void> => {
    if (busy) {
      again = true;
      return;
    }
    if (!options.ready()) return;
    busy = true;
    again = false;
    try {
      if ((await take()) && target) {
        const opened = await options.open(target);
        target = null;
        if (opened) options.onOpened();
      }
    } catch {
      // The next connection or inbox refresh tries again.
    } finally {
      busy = false;
    }
    // The connection may have come back while the failed attempt was still waiting for its answer.
    if (again) await run();
  };

  return {
    run,
    take,
    async refreshed(): Promise<void> {
      if (target) await run();
    },
    forget(): void {
      target = null;
    },
  };
}
