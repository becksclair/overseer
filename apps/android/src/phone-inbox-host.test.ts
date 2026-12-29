import { describe, expect, it, mock } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { inboxRowLink, type PhoneInboxSnapshot } from "@overseer/protocol";
import type { PhoneInboxApi, PhoneInboxController } from "@overseer/ui";
import {
  createAndroidPhoneInboxClient,
  type AndroidPhoneInboxClient,
} from "./phone-inbox-client.ts";
import {
  createAndroidPhoneInboxHost,
  createPhoneInboxTargetOpener,
  normalizePhoneInboxNotificationTarget,
  phoneInboxNotificationTargetMatches,
} from "./phone-inbox-host.ts";

ownClock();

const snapshot = {
  items: [],
  pendingDecisions: [],
  unreadCount: 0,
  updatedAt: "2026-12-19T10:00:00.000Z",
  recordCalls: false as const,
};

const itemSnapshot: PhoneInboxSnapshot = {
  items: [
    {
      itemId: "item-1",
      kind: "callback_update",
      priority: "high",
      state: "unread",
      title: "Private title",
      summary: "Private summary",
      lockScreenSummary: "Private title",
      actions: [{ id: "yes", label: "Yes", kind: "yes" }],
      deepLink: "overseer://phone-inbox/item-1",
      createdAt: "2026-12-19T10:00:00.000Z",
      updatedAt: "2026-12-19T10:00:00.000Z",
      expiresAt: "2026-12-19T12:00:00.000Z",
      dedupeKey: "item-1",
    },
  ],
  pendingDecisions: [],
  unreadCount: 1,
  updatedAt: "2026-12-19T10:00:00.000Z",
  recordCalls: false,
};

const cardSnapshot: PhoneInboxSnapshot = {
  items: [],
  pendingDecisions: [
    {
      cardId: "card-1",
      sessionId: "owner-1",
      revision: 2,
      title: "Private title",
      question: "Private question",
      lockScreenPrompt: "Private question",
      urgency: "high",
      state: "pending",
      options: [{ id: "yes", label: "Yes", kind: "yes" }],
      allowFreeText: false,
      createdAt: "2026-12-19T10:00:00.000Z",
      expiresAt: "2026-12-19T12:00:00.000Z",
      singleUseNonce: "nonce-1",
    },
  ],
  unreadCount: 0,
  updatedAt: "2026-12-19T10:00:00.000Z",
  recordCalls: false,
};

function makeRoot() {
  const root = {
    hidden: false,
    cleared: 0,
    replaceChildren() {
      root.cleared += 1;
    },
  };
  return root as typeof root & HTMLElement;
}

function makeClient(overrides: Partial<AndroidPhoneInboxClient> = {}) {
  const client: AndroidPhoneInboxClient = {
    getSnapshot: mock(async () => snapshot),
    reply: mock(async () => ({ ok: true, status: "accepted" as const })),
    review: mock(async () => {}),
    remove: mock(async () => {}),
    audio: mock(async () => new Uint8Array()),
    handleMessage: mock(() => false),
    rejectPending: mock(() => {}),
    pendingCount: mock(() => 0),
    ...overrides,
  };
  return client;
}

function makeMount(options: { callGet?: boolean } = {}) {
  const mounts: Array<{
    root: HTMLElement;
    api: PhoneInboxApi;
    controller: PhoneInboxController & {
      open: ReturnType<typeof mock>;
      close: ReturnType<typeof mock>;
      refresh: ReturnType<typeof mock>;
      dispose: ReturnType<typeof mock>;
    };
    getSnapshot?: ReturnType<typeof mock>;
  }> = [];
  const mount = mock((root: HTMLElement, api: PhoneInboxApi): PhoneInboxController => {
    const controller = {
      refresh: mock(async () => {}),
      open: mock(() => {}),
      close: mock(() => {}),
      dispose: mock(() => {}),
      questionsChanged: mock(() => {}),
      hasBegun: () => false,
    };
    mounts.push({ root, api, controller });
    if (options.callGet) {
      const getSnapshot = mock(() => api.getSnapshot());
      mounts.at(-1)!.getSnapshot = getSnapshot;
      void getSnapshot().catch(() => undefined);
    }
    return controller;
  });
  return { mount, mounts };
}

const itemTarget = { action: "open", itemId: "item-1" } as const;

describe("createAndroidPhoneInboxHost", () => {
  it("stays hidden until a snapshot is authorized, refreshes on readiness/open, and never auto-opens", async () => {
    const root = makeRoot();
    const client = makeClient();
    const { mount, mounts } = makeMount({ callGet: true });
    const getRequest = Promise.withResolvers<typeof snapshot>();
    client.getSnapshot = mock(() => getRequest.promise);
    const host = createAndroidPhoneInboxHost({
      root,
      client,
      mount,
      checkEligibility: () => true,
    });

    expect(root.hidden).toBe(true);
    await host.sync();
    expect(mount).toHaveBeenCalledTimes(1);
    expect(root.hidden).toBe(true);
    expect(mounts[0]!.controller.open).not.toHaveBeenCalled();

    getRequest.resolve(snapshot);
    await Promise.resolve();
    await Promise.resolve();
    expect(root.hidden).toBe(false);

    await host.sync();
    expect(mount).toHaveBeenCalledTimes(1);
    expect(mounts[0]!.controller.refresh).toHaveBeenCalledTimes(1);

    await host.onDrawerOpenChange(true);
    expect(mounts[0]!.controller.refresh).toHaveBeenCalledTimes(2);
    expect(mounts[0]!.controller.open).not.toHaveBeenCalled();

    await host.onDrawerOpenChange(false);
    expect(mounts[0]!.controller.close).toHaveBeenCalledTimes(1);
    expect(mounts[0]!.controller.open).not.toHaveBeenCalled();
  });

  it("tapping her message opens that turn even when reconnecting marked it read", async () => {
    const { mount, mounts } = makeMount();
    const item = {
      ...itemSnapshot.items[0]!,
      sessionId: "desk",
      kind: "assistant_message" as const,
      state: "read" as const,
      deepLink: "overseer://phone-inbox/item-1#message-42",
    };
    const showMessage = mock(async () => {});
    const host = createAndroidPhoneInboxHost({
      root: makeRoot(),
      client: makeClient({ getSnapshot: async () => ({ ...snapshot, items: [item] }) }),
      mount,
      checkEligibility: () => true,
      showMessage,
    });
    expect(await host.openNotificationTarget(itemTarget)).toBeTrue();
    expect(showMessage).toHaveBeenCalledWith("desk", item);
    expect(mounts[0]!.controller.open).not.toHaveBeenCalled();
  });

  it("opens the row that stands for an older result whose notification was tapped", async () => {
    const { mount, mounts } = makeMount();
    const row = {
      ...itemSnapshot.items[0]!,
      itemId: "item-2",
      deepLink: inboxRowLink(["item-2", "item-1"])!,
    };
    const host = createAndroidPhoneInboxHost({
      root: makeRoot(),
      client: makeClient({ getSnapshot: async () => ({ ...snapshot, items: [row] }) }),
      mount,
      checkEligibility: () => true,
    });
    expect(await host.openNotificationTarget(itemTarget)).toBeTrue();
    expect(mounts[0]!.controller.open).toHaveBeenCalledWith({ itemId: "item-2" });
    expect(await host.openNotificationTarget({ action: "open", itemId: "item-3" })).toBeFalse();
  });

  it("fails closed on ineligible/error checks and clears cached content on deactivate", async () => {
    const root = makeRoot();
    const client = makeClient();
    const { mount, mounts } = makeMount();
    let eligible: boolean | Error = true;
    const host = createAndroidPhoneInboxHost({
      root,
      client,
      mount,
      checkEligibility: () => {
        if (eligible instanceof Error) throw eligible;
        return eligible;
      },
    });

    await host.sync();
    root.hidden = false;
    expect(host.isMounted()).toBe(true);

    eligible = false;
    await host.sync();
    expect(mounts[0]!.controller.dispose).toHaveBeenCalledTimes(1);
    expect(client.rejectPending).toHaveBeenCalledWith("Phone inbox is unavailable.");
    expect(root.hidden).toBe(true);
    expect(root.cleared).toBeGreaterThanOrEqual(1);
    expect(host.isMounted()).toBe(false);
    expect(mount).toHaveBeenCalledTimes(1);

    eligible = new Error("phone line lookup failed");
    await host.sync();
    expect(mount).toHaveBeenCalledTimes(1);
    expect(root.hidden).toBe(true);

    eligible = true;
    await host.sync();
    expect(mount).toHaveBeenCalledTimes(2);
    expect(root.hidden).toBe(true);

    host.deactivate("Control disconnected.");
    expect(mounts[1]!.controller.dispose).toHaveBeenCalledTimes(1);
    expect(client.rejectPending).toHaveBeenLastCalledWith("Control disconnected.");
    expect(root.hidden).toBe(true);
    expect(host.isMounted()).toBe(false);
  });

  it("ignores stale eligibility races and cancellation during deactivation", async () => {
    const root = makeRoot();
    const client = makeClient();
    const { mount } = makeMount();
    const checks: Array<ReturnType<typeof Promise.withResolvers<boolean>>> = [];
    const host = createAndroidPhoneInboxHost({
      root,
      client,
      mount,
      checkEligibility: () => {
        const next = Promise.withResolvers<boolean>();
        checks.push(next);
        return next.promise;
      },
    });

    const slow = host.sync();
    const fast = host.sync();
    checks[1]!.resolve(true);
    await fast;
    expect(mount).toHaveBeenCalledTimes(1);

    checks[0]!.resolve(false);
    await slow;
    expect(mount).toHaveBeenCalledTimes(1);
    expect(host.isMounted()).toBe(true);

    host.deactivate("Authorization lost.");
    const pending = host.sync();
    host.deactivate("Authorization lost.");
    checks[2]!.resolve(true);
    await pending;
    expect(mount).toHaveBeenCalledTimes(1);
    expect(host.isMounted()).toBe(false);
    expect(root.hidden).toBe(true);

    const retry = host.sync();
    checks[3]!.resolve(true);
    await retry;
    expect(mount).toHaveBeenCalledTimes(2);
  });

  it("removes visible history on a remote role change without reconnecting", async () => {
    const root = makeRoot();
    let host!: ReturnType<typeof createAndroidPhoneInboxHost>;
    const client = createAndroidPhoneInboxClient({
      createId: () => "req-1",
      onRejected: () => host.deactivate("Role changed"),
      send: async () => ({ sent: true }),
    });
    const { mount, mounts } = makeMount({ callGet: true });
    host = createAndroidPhoneInboxHost({ root, client, mount, checkEligibility: () => true });
    await host.sync();
    client.handleMessage({
      type: "phone_inbox.response",
      requestId: "req-1",
      action: "get",
      ok: true,
      snapshot,
    });
    await Bun.sleep(0);
    expect(root.hidden).toBe(false);
    expect(client.handleMessage({ type: "phone_inbox.invalidated" })).toBe(true);
    expect(root.hidden).toBe(true);
    expect(mounts[0]!.controller.dispose).toHaveBeenCalledTimes(1);
    expect(host.isMounted()).toBe(false);
  });
  it("requires a successful snapshot before revealing and disposes immediately on server rejection", async () => {
    const root = makeRoot();
    const sent: unknown[] = [];
    let host!: ReturnType<typeof createAndroidPhoneInboxHost>;
    const client = createAndroidPhoneInboxClient({
      createId: () => "req-1",
      onRejected: () => host.deactivate("Phone inbox authorization lost."),
      send: async (message) => {
        sent.push(message);
        return { sent: true };
      },
    });
    const { mount, mounts } = makeMount({ callGet: true });
    host = createAndroidPhoneInboxHost({
      root,
      client,
      mount,
      checkEligibility: () => true,
    });

    await host.sync();
    expect(sent).toEqual([{ type: "phone_inbox.request", requestId: "req-1", action: "get" }]);
    expect(root.hidden).toBe(true);

    client.handleMessage({
      type: "phone_inbox.response",
      requestId: "req-1",
      ok: false,
      reason: "Companion device required.",
    });
    expect(mounts[0]!.controller.dispose).toHaveBeenCalledTimes(1);
    expect(client.pendingCount()).toBe(0);
    expect(root.hidden).toBe(true);
    expect(root.cleared).toBeGreaterThanOrEqual(1);
    expect(host.isMounted()).toBe(false);
    await Promise.resolve();
    expect(root.hidden).toBe(true);
  });

  it("reveals only after a valid authorized snapshot and not after generic rejection", async () => {
    const root = makeRoot();
    const { mount } = makeMount();
    let api!: PhoneInboxApi;
    const client = makeClient();
    const host = createAndroidPhoneInboxHost({
      root,
      client,
      mount: (targetRoot, mountedApi) => {
        api = mountedApi;
        return mount(targetRoot, mountedApi);
      },
      checkEligibility: () => true,
    });
    await host.sync();

    client.getSnapshot = mock(async () => snapshot);
    expect(await api.getSnapshot()).toEqual(snapshot);
    expect(root.hidden).toBe(false);

    host.deactivate("Control disconnected.");
    expect(root.hidden).toBe(true);
    client.getSnapshot = mock(async () => {
      throw new Error("offline");
    });
    await expect(api.getSnapshot()).rejects.toThrow("offline");
    expect(root.hidden).toBe(true);
  });

  it("keeps notifications through every session change and clears them only when told access ended", async () => {
    const root = makeRoot();
    const client = makeClient();
    const notifications = {
      beginRead: mock(async () => 7),
      sync: mock(async (_snapshot: PhoneInboxSnapshot, _read: number) => true),
      clear: mock(async () => {}),
    };
    let eligible: boolean | Error = true;
    const { mount, mounts } = makeMount();
    const host = createAndroidPhoneInboxHost({
      root,
      client,
      mount,
      checkEligibility: () => {
        if (eligible instanceof Error) throw eligible;
        return eligible;
      },
      notifications,
    });

    await host.sync();
    expect(notifications.sync).not.toHaveBeenCalled();
    const snapshotRequest = Promise.withResolvers<PhoneInboxSnapshot>();
    client.getSnapshot = mock(() => snapshotRequest.promise);
    const pending = mounts[0]!.api.getSnapshot();
    expect(notifications.sync).not.toHaveBeenCalled();
    snapshotRequest.resolve(itemSnapshot);
    expect(await pending).toEqual(itemSnapshot);
    expect(notifications.sync).toHaveBeenCalledTimes(1);
    expect(notifications.sync).toHaveBeenCalledWith(itemSnapshot, 7);

    for (const reason of [
      "Control suspended.",
      "Control disconnected.",
      "Control connection changed.",
      "Conversation changed.",
    ]) {
      host.deactivate(reason);
      expect(host.isMounted()).toBe(false);
      expect(root.hidden).toBe(true);
      await host.sync();
    }
    eligible = false;
    await host.sync();
    eligible = new Error("eligibility lookup failed");
    await host.sync();
    expect(host.isMounted()).toBe(false);
    expect(notifications.clear).not.toHaveBeenCalled();

    host.deactivate("This phone was revoked.", { clearNotifications: true });
    expect(notifications.clear).toHaveBeenCalledTimes(1);
  });

  it("opens notification targets only after a fresh snapshot confirms item, card, and revision", async () => {
    const root = makeRoot();
    const client = makeClient();
    let current: PhoneInboxSnapshot = cardSnapshot;
    client.getSnapshot = mock(async () => current);
    const notifications = {
      beginRead: mock(async () => 7),
      sync: mock(async (_snapshot: PhoneInboxSnapshot, _read: number) => true),
      clear: mock(async () => {}),
    };
    let eligible = true;
    const { mount, mounts } = makeMount();
    const host = createAndroidPhoneInboxHost({
      root,
      client,
      mount,
      checkEligibility: () => eligible,
      notifications,
    });

    expect(
      await host.openNotificationTarget({ action: "open", cardId: "card-1", revision: 2 }),
    ).toBe(true);
    expect(mount).toHaveBeenCalledTimes(1);
    expect(mounts[0]!.controller.open).toHaveBeenCalledWith({ cardId: "card-1" });
    expect(notifications.sync).toHaveBeenCalledWith(cardSnapshot, 7);
    expect(client.reply).not.toHaveBeenCalled();
    expect(client.review).not.toHaveBeenCalled();
    expect(client.remove).not.toHaveBeenCalled();

    current = {
      ...cardSnapshot,
      pendingDecisions: [{ ...cardSnapshot.pendingDecisions[0]!, revision: 3 }],
    };
    expect(
      await host.openNotificationTarget({ action: "yes", cardId: "card-1", revision: 2 }),
    ).toBe(false);
    expect(mounts[0]!.controller.open).toHaveBeenCalledTimes(1);

    current = itemSnapshot;
    expect(await host.openNotificationTarget({ action: "no", itemId: "item-1" })).toBe(true);
    expect(mounts[0]!.controller.open).toHaveBeenLastCalledWith({ itemId: "item-1" });
    expect(client.reply).not.toHaveBeenCalled();

    current = snapshot;
    expect(await host.openNotificationTarget({ action: "open", itemId: "item-1" })).toBe(false);
    expect(
      await host.openNotificationTarget({ action: "open", cardId: "card-1", revision: 2 }),
    ).toBe(false);
    expect(
      await host.openNotificationTarget({
        action: "open",
        itemId: "item-1",
        cardId: "card-1",
        revision: 2,
      }),
    ).toBe(false);
    expect(
      await host.openNotificationTarget({ action: "open", cardId: "card-1", revision: 0 }),
    ).toBe(false);
    expect(mounts[0]!.controller.open).toHaveBeenCalledTimes(2);

    eligible = false;
    await expect(host.openNotificationTarget({ action: "open", itemId: "item-1" })).rejects.toThrow(
      "unavailable",
    );
    expect(host.isMounted()).toBe(false);
    expect(notifications.clear).not.toHaveBeenCalled();
    expect(mounts[0]!.controller.open).toHaveBeenCalledTimes(2);
  });

  it("goes to the card that a notification is about, or to its item once the card is gone", async () => {
    const client = makeClient();
    const item = {
      ...itemSnapshot.items[0]!,
      kind: "job_result" as const,
      state: "unread" as "unread" | "acted",
      dedupeKey: "job:tea:card:lamps",
    };
    client.getSnapshot = mock(async () => ({ ...itemSnapshot, items: [item] }));
    const { mount, mounts } = makeMount();
    let isWaiting = true;
    const showCard = mock((_cardId: string) => isWaiting);
    const host = createAndroidPhoneInboxHost({
      root: makeRoot(),
      client,
      mount,
      checkEligibility: () => true,
      showCard,
    });
    // The button on the notification does not decide the card either.
    for (const action of ["open", "yes"])
      expect(await host.openNotificationTarget({ action, itemId: "item-1" })).toBe(true);
    expect(showCard.mock.calls).toEqual([["lamps"], ["lamps"]]);
    expect(mounts[0]!.controller.open).not.toHaveBeenCalled();

    // It was answered on another device before the tap.
    isWaiting = false;
    item.state = "acted";
    expect(await host.openNotificationTarget({ action: "open", itemId: "item-1" })).toBe(true);
    expect(mounts[0]!.controller.open).toHaveBeenCalledWith({ itemId: "item-1" });
    for (const act of [client.reply, client.review, client.remove])
      expect(act).not.toHaveBeenCalled();
  });

  it("tells a target it could not check apart from one that is gone", async () => {
    const client = makeClient();
    client.getSnapshot = mock().mockRejectedValue(new Error("timed out"));
    const { mount, mounts } = makeMount();
    const host = createAndroidPhoneInboxHost({
      root: makeRoot(),
      client,
      mount,
      checkEligibility: () => true,
    });
    const target = { action: "open", itemId: "item-1" };
    await expect(host.openNotificationTarget(target)).rejects.toThrow("timed out");

    client.getSnapshot = mock(async () => {
      host.deactivate("Control disconnected.");
      return itemSnapshot;
    });
    await expect(host.openNotificationTarget(target)).rejects.toThrow("changed");

    client.getSnapshot = mock(async () => itemSnapshot);
    expect(await host.openNotificationTarget(target)).toBe(true);
    expect(mounts.at(-1)!.controller.open).toHaveBeenCalledWith({ itemId: "item-1" });

    client.getSnapshot = mock(async () => snapshot);
    expect(await host.openNotificationTarget(target)).toBe(false);
  });

  it("asks again when newer notifications were shown while the snapshot was on its way", async () => {
    const client = makeClient();
    let shown = 0;
    const synced: PhoneInboxSnapshot[] = [];
    const responses = [cardSnapshot, itemSnapshot];
    client.getSnapshot = mock(async () => {
      const response = responses.shift()!;
      // The worker posts something newer before the first response arrives.
      if (responses.length) shown += 1;
      return response;
    });
    const { mount, mounts } = makeMount();
    const onRefreshed = mock(() => {});
    const host = createAndroidPhoneInboxHost({
      root: makeRoot(),
      client,
      mount,
      checkEligibility: () => true,
      notifications: {
        beginRead: async () => shown,
        sync: async (value, read) => {
          if (read !== shown) return false;
          synced.push(value);
          return true;
        },
        clear: () => {},
      },
      onRefreshed,
    });
    await host.sync();
    expect(await mounts[0]!.api.getSnapshot()).toEqual(itemSnapshot);
    expect(synced).toEqual([itemSnapshot]);
    expect(onRefreshed).toHaveBeenCalledTimes(1);
  });

  it("opens a tapped notification after the connection recovers during a failing check", async () => {
    const target = { action: "open", itemId: "item-1" } as const;
    const tapped = [target];
    const first = Promise.withResolvers<boolean>();
    const attempts = [first.promise, Promise.reject(new Error("timed out")), Promise.resolve(true)];
    attempts[1]!.catch(() => {});
    const open = mock(async (_target: unknown) => attempts.shift()!);
    const onOpened = mock(() => {});
    const opener = createPhoneInboxTargetOpener({
      ready: () => true,
      consume: async () => tapped.shift() ?? null,
      open,
      onOpened,
      showReminder: () => {},
    });
    const running = opener.run();
    await Bun.sleep(0);
    await opener.run();
    first.reject(new Error("timed out"));
    await running;
    expect(open).toHaveBeenCalledTimes(2);
    expect(onOpened).not.toHaveBeenCalled();

    await opener.refreshed();
    expect(open).toHaveBeenLastCalledWith(target);
    expect(onOpened).toHaveBeenCalledTimes(1);
    await opener.refreshed();
    expect(open).toHaveBeenCalledTimes(3);
  });

  it("shows a tapped reminder without the inbox, and says when a tap needs it", async () => {
    const tapped = [{ action: "open", reminderId: "vet" } as const, itemTarget];
    const showReminder = mock((_id: string) => {});
    const open = mock(async (_target: unknown) => true);
    const opener = createPhoneInboxTargetOpener({
      // No conversation is open yet.
      ready: () => false,
      consume: async () => tapped.shift() ?? null,
      open,
      onOpened: () => {},
      showReminder,
    });
    expect(await opener.take()).toBe(false);
    expect(showReminder).toHaveBeenCalledWith("vet");
    expect(await opener.take()).toBe(true);
    await opener.run();
    expect(open).not.toHaveBeenCalled();
  });

  it("drops pending targets and clears notifications when the daemon invalidates the inbox", async () => {
    const root = makeRoot();
    let host!: ReturnType<typeof createAndroidPhoneInboxHost>;
    const notifications = {
      beginRead: mock(async () => 7),
      sync: mock(async (_snapshot: PhoneInboxSnapshot, _read: number) => true),
      clear: mock(async () => {}),
    };
    const client = createAndroidPhoneInboxClient({
      createId: () => "req-1",
      onRejected: () =>
        host.deactivate("Phone inbox authorization lost.", { clearNotifications: true }),
      send: async () => ({ sent: true }),
    });
    const { mount, mounts } = makeMount({ callGet: true });
    host = createAndroidPhoneInboxHost({
      root,
      client,
      mount,
      checkEligibility: () => true,
      notifications,
    });
    await host.sync();
    await Bun.sleep(0);
    client.handleMessage({
      type: "phone_inbox.response",
      requestId: "req-1",
      action: "get",
      ok: true,
      snapshot: cardSnapshot,
    });
    await Bun.sleep(0);
    expect(notifications.sync).toHaveBeenCalledWith(cardSnapshot, 7);
    expect(notifications.clear).not.toHaveBeenCalled();

    expect(client.handleMessage({ type: "phone_inbox.invalidated" })).toBe(true);
    expect(notifications.clear).toHaveBeenCalledTimes(1);
    expect(mounts[0]!.controller.dispose).toHaveBeenCalledTimes(1);
    expect(host.isMounted()).toBe(false);
    expect(root.hidden).toBe(true);
  });

  it("rejects malformed notification targets and read or answered targets as stale", () => {
    expect(normalizePhoneInboxNotificationTarget(null)).toBeNull();
    expect(normalizePhoneInboxNotificationTarget({ action: "reply", itemId: "item-1" })).toBeNull();
    expect(
      normalizePhoneInboxNotificationTarget({ action: "open", itemId: "item-1", cardId: "card-1" }),
    ).toBeNull();
    expect(
      normalizePhoneInboxNotificationTarget({ action: "open", cardId: "card-1", revision: 1.5 }),
    ).toBeNull();
    expect(normalizePhoneInboxNotificationTarget({ action: "open", itemId: "bad\nid" })).toBeNull();
    expect(
      normalizePhoneInboxNotificationTarget({ action: "other", cardId: "card-1", revision: 2 }),
    ).toEqual({ action: "other", cardId: "card-1", revision: 2 });

    expect(normalizePhoneInboxNotificationTarget({ action: "open", reminderId: "vet" })).toEqual({
      action: "open",
      reminderId: "vet",
    });
    expect(
      normalizePhoneInboxNotificationTarget({
        action: "open",
        reminderId: "vet",
        itemId: "item-1",
      }),
    ).toBeNull();

    expect(
      phoneInboxNotificationTargetMatches(itemSnapshot, { action: "open", itemId: "item-1" }),
    ).toBe(true);
    expect(
      phoneInboxNotificationTargetMatches(
        {
          ...itemSnapshot,
          items: [{ ...itemSnapshot.items[0]!, kind: "job_result", state: "read" }],
        },
        itemTarget,
      ),
    ).toBe(true);
    expect(
      phoneInboxNotificationTargetMatches(
        {
          ...itemSnapshot,
          items: [{ ...itemSnapshot.items[0]!, state: "read" }],
        },
        { action: "open", itemId: "item-1" },
      ),
    ).toBe(false);
    expect(
      phoneInboxNotificationTargetMatches(cardSnapshot, {
        action: "open",
        cardId: "card-1",
        revision: 2,
      }),
    ).toBe(true);
    expect(
      phoneInboxNotificationTargetMatches(
        {
          ...cardSnapshot,
          pendingDecisions: [{ ...cardSnapshot.pendingDecisions[0]!, state: "answered" }],
        },
        { action: "open", cardId: "card-1", revision: 2 },
      ),
    ).toBe(false);
  });
});
