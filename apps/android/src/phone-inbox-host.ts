import type { PhoneInboxApi, PhoneInboxController } from "@overseer/ui";
import type { OwningClientSession, PhoneInboxSnapshot } from "@overseer/protocol";
import type { AndroidPhoneInboxClient } from "./phone-inbox-client.ts";

export type AndroidPhoneInboxNotificationTarget = {
  action: "open" | "yes" | "no" | "other";
  itemId?: string;
  cardId?: string;
  revision?: number;
};

export type AndroidPhoneInboxNotificationBridge = {
  sync(snapshot: PhoneInboxSnapshot): void | Promise<void>;
  clear(): void | Promise<void>;
};

export type AndroidPhoneInboxHostOptions = {
  root: HTMLElement;
  client: AndroidPhoneInboxClient;
  mount: (root: HTMLElement, api: PhoneInboxApi) => PhoneInboxController;
  /** Requires an enrolled owner device and active owner chat. The daemon scopes the snapshot. */
  checkEligibility: () => boolean | Promise<boolean>;
  /** Native private notification presentation; snapshots are passed in memory only. */
  notifications?: AndroidPhoneInboxNotificationBridge;
};

export type AndroidPhoneInboxDeactivateOptions = {
  /** Background suspension clears private DOM content but keeps posted notifications. */
  clearNotifications?: boolean;
};

export type AndroidPhoneInboxBackgroundSession = {
  deviceId: string;
  sessionId: string;
  provider: OwningClientSession["provider"];
  recipientId: string;
};

export function capturePhoneInboxBackgroundSession(options: {
  identity?: OwningClientSession;
  enrolled: boolean;
  isIPad: boolean;
  androidDeviceId?: string;
}): AndroidPhoneInboxBackgroundSession | undefined {
  const { identity, enrolled, isIPad, androidDeviceId } = options;
  if (!enrolled || isIPad || !identity || !androidDeviceId) return undefined;
  if (identity.owner !== "android" || identity.recipientId !== `android:${androidDeviceId}`)
    return undefined;
  return {
    deviceId: androidDeviceId,
    sessionId: identity.sessionId,
    provider: identity.provider,
    recipientId: identity.recipientId,
  };
}

export function isVerifiedPhoneInboxBackgroundResume(options: {
  background?: AndroidPhoneInboxBackgroundSession;
  next: OwningClientSession;
  enrolled: boolean;
  isIPad: boolean;
  androidDeviceId?: string;
}): boolean {
  const { background, next, enrolled, isIPad, androidDeviceId } = options;
  if (!background || !enrolled || isIPad || !androidDeviceId) return false;
  if (androidDeviceId !== background.deviceId) return false;
  return (
    next.owner === "android" &&
    next.sessionId === background.sessionId &&
    next.provider === background.provider &&
    next.recipientId === background.recipientId &&
    next.recipientId === `android:${androidDeviceId}`
  );
}

export type AndroidPhoneInboxHost = {
  /** Re-check eligibility, then mount/refresh or tear down and clear cached content. */
  sync(): Promise<void>;
  /** Drawer opening refreshes; closing collapses the private panel without auto-opening it. */
  onDrawerOpenChange(open: boolean): Promise<void>;
  /** Focus an item/card only after a fresh authorized snapshot confirms its current identity. */
  openNotificationTarget(target: unknown): Promise<boolean>;
  /** Reject pending requests, dispose React state, hide, and clear cached private content. */
  deactivate(reason?: string, options?: AndroidPhoneInboxDeactivateOptions): void;
  isMounted(): boolean;
};

const DEFAULT_DEACTIVATE_REASON = "Phone inbox is unavailable.";
const BACKGROUND_DEACTIVATE_REASONS = new Set(["Control suspended.", "Device resumed."]);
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
  const itemId = value.itemId;
  const cardId = value.cardId;
  const revision = value.revision;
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
    return snapshot.items.some((item) => item.itemId === target.itemId && item.state === "unread");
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

  const syncNotifications = async (snapshot: PhoneInboxSnapshot): Promise<void> => {
    if (!options.notifications) return;
    try {
      await options.notifications.sync(snapshot);
    } catch {
      // A native presentation failure never exposes or retains private snapshot content here.
    }
  };

  const api: PhoneInboxApi = {
    async getSnapshot() {
      const token = mountToken;
      const snapshot = await options.client.getSnapshot();
      if (controller !== null && token === mountToken) {
        options.root.hidden = false;
        await syncNotifications(snapshot);
      }
      return snapshot;
    },
    reply: (request) => options.client.reply(request),
    review: (itemId) => options.client.review(itemId),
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
    const preserveNotifications =
      deactivateOptions.clearNotifications === false ||
      (deactivateOptions.clearNotifications === undefined &&
        BACKGROUND_DEACTIVATE_REASONS.has(reason));
    if (!preserveNotifications) clearNotifications();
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
    if (mountToken !== tokenBefore) return false;
    if (!eligible) {
      deactivate(DEFAULT_DEACTIVATE_REASON);
      return false;
    }
    if (!controller) {
      options.root.hidden = true;
      mountToken += 1;
      try {
        controller = options.mount(options.root, api);
      } catch {
        deactivate(DEFAULT_DEACTIVATE_REASON);
        return false;
      }
    }
    const token = mountToken;
    let snapshot: PhoneInboxSnapshot;
    try {
      snapshot = await options.client.getSnapshot();
    } catch {
      return false;
    }
    if (controller === null || token !== mountToken) return false;
    options.root.hidden = false;
    await syncNotifications(snapshot);
    if (controller === null || token !== mountToken) return false;
    if (!phoneInboxNotificationTargetMatches(snapshot, target)) return false;
    controller.open(
      target.itemId !== undefined ? { itemId: target.itemId } : { cardId: target.cardId },
    );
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
