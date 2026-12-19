import { describe, expect, it, mock } from "bun:test";
import type { OwningClientSession, PhoneInboxSnapshot } from "@overseer/protocol";
import type { PhoneInboxApi, PhoneInboxController } from "@overseer/ui";
import {
  createAndroidPhoneInboxClient,
  type AndroidPhoneInboxClient,
} from "./phone-inbox-client.ts";
import {
  capturePhoneInboxBackgroundSession,
  createAndroidPhoneInboxHost,
  isVerifiedPhoneInboxBackgroundResume,
  normalizePhoneInboxNotificationTarget,
  phoneInboxNotificationTargetMatches,
} from "./phone-inbox-host.ts";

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

function ownerSession(overrides: Partial<OwningClientSession> = {}): OwningClientSession {
  const provider = overrides.provider ?? "openai";
  return {
    type: "session",
    owner: "android",
    recipientId: "android:device-1",
    sessionId: "session-1",
    connectionEpoch: 1,
    provider,
    threadGeneration: 1,
    contextEpoch: 1,
    persona: { id: "sky", displayName: "Sky", revision: 1 },
    livePersona:
      provider === "openai"
        ? { provider, voice: "alloy" }
        : { provider, voice: "Kore", systemInstruction: "Test", promptHash: "a".repeat(64) },
    ...overrides,
  };
}

describe("Android phone inbox background resume verification", () => {
  it("preserves notification actions only for the same enrolled device, session, and provider", () => {
    const session = ownerSession();
    const background = capturePhoneInboxBackgroundSession({
      identity: session,
      enrolled: true,
      isIPad: false,
      androidDeviceId: "device-1",
    });
    expect(background).toEqual({
      deviceId: "device-1",
      sessionId: "session-1",
      provider: "openai",
      recipientId: "android:device-1",
    });
    const verified = (
      next: OwningClientSession = session,
      options: { enrolled?: boolean; isIPad?: boolean; androidDeviceId?: string } = {},
    ) =>
      isVerifiedPhoneInboxBackgroundResume({
        background,
        next,
        enrolled: options.enrolled ?? true,
        isIPad: options.isIPad ?? false,
        androidDeviceId: options.androidDeviceId ?? "device-1",
      });

    expect(verified()).toBe(true);
    expect(verified(ownerSession({ connectionEpoch: 2 }))).toBe(true);
    expect(verified(ownerSession({ sessionId: "session-2" }))).toBe(false);
    expect(verified(ownerSession({ provider: "gemini" }))).toBe(false);
    expect(verified(ownerSession({ recipientId: "android:device-2" }))).toBe(false);
    expect(verified(ownerSession({ owner: "desktop" }))).toBe(false);
    expect(verified(session, { androidDeviceId: "device-2" })).toBe(false);
    expect(verified(session, { enrolled: false })).toBe(false);
    expect(verified(session, { isIPad: true })).toBe(false);
    expect(
      isVerifiedPhoneInboxBackgroundResume({
        background: undefined,
        next: session,
        enrolled: true,
        isIPad: false,
        androidDeviceId: "device-1",
      }),
    ).toBe(false);

    expect(
      capturePhoneInboxBackgroundSession({
        identity: undefined,
        enrolled: true,
        isIPad: false,
        androidDeviceId: "device-1",
      }),
    ).toBeUndefined();
    expect(
      capturePhoneInboxBackgroundSession({
        identity: session,
        enrolled: false,
        isIPad: false,
        androidDeviceId: "device-1",
      }),
    ).toBeUndefined();
    expect(
      capturePhoneInboxBackgroundSession({
        identity: session,
        enrolled: true,
        isIPad: true,
        androidDeviceId: "device-1",
      }),
    ).toBeUndefined();
    expect(
      capturePhoneInboxBackgroundSession({
        identity: ownerSession({ recipientId: "android:device-2" }),
        enrolled: true,
        isIPad: false,
        androidDeviceId: "device-1",
      }),
    ).toBeUndefined();
  });
});

describe("createAndroidPhoneInboxHost", () => {
  it("stays hidden until a snapshot is authorized, refreshes on readiness/open, and never auto-opens", async () => {
    const root = makeRoot();
    const client = makeClient();
    const { mount, mounts } = makeMount({ callGet: true });
    const getRequest = deferred<typeof snapshot>();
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
    const checks: Array<ReturnType<typeof deferred<boolean>>> = [];
    const host = createAndroidPhoneInboxHost({
      root,
      client,
      mount,
      checkEligibility: () => {
        const next = deferred<boolean>();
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

  it("syncs native notifications only after authorized snapshots and clears on invalidation, not background", async () => {
    const root = makeRoot();
    const client = makeClient();
    const notifications = {
      sync: mock(async (_snapshot: PhoneInboxSnapshot) => {}),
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
    const snapshotRequest = deferred<PhoneInboxSnapshot>();
    client.getSnapshot = mock(() => snapshotRequest.promise);
    const pending = mounts[0]!.api.getSnapshot();
    expect(notifications.sync).not.toHaveBeenCalled();
    snapshotRequest.resolve(itemSnapshot);
    expect(await pending).toEqual(itemSnapshot);
    expect(notifications.sync).toHaveBeenCalledTimes(1);
    expect(notifications.sync).toHaveBeenCalledWith(itemSnapshot);

    host.deactivate("Control suspended.", { clearNotifications: false });
    expect(notifications.clear).not.toHaveBeenCalled();
    expect(host.isMounted()).toBe(false);
    expect(root.hidden).toBe(true);

    await host.sync();
    host.deactivate("Control session changed.");
    expect(notifications.clear).toHaveBeenCalledTimes(1);

    await host.sync();
    eligible = false;
    await host.sync();
    expect(notifications.clear).toHaveBeenCalledTimes(2);

    eligible = new Error("eligibility lookup failed");
    await host.sync();
    expect(notifications.clear).toHaveBeenCalledTimes(3);
  });

  it("opens notification targets only after a fresh snapshot confirms item, card, and revision", async () => {
    const root = makeRoot();
    const client = makeClient();
    let current: PhoneInboxSnapshot = cardSnapshot;
    client.getSnapshot = mock(async () => current);
    const notifications = {
      sync: mock(async (_snapshot: PhoneInboxSnapshot) => {}),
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
    expect(notifications.sync).toHaveBeenCalledWith(cardSnapshot);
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
    expect(await host.openNotificationTarget({ action: "open", itemId: "item-1" })).toBe(false);
    expect(notifications.clear).toHaveBeenCalled();
    expect(mounts[0]!.controller.open).toHaveBeenCalledTimes(2);
  });

  it("drops pending targets and clears notifications when the daemon invalidates the inbox", async () => {
    const root = makeRoot();
    let host!: ReturnType<typeof createAndroidPhoneInboxHost>;
    const notifications = {
      sync: mock(async (_snapshot: PhoneInboxSnapshot) => {}),
      clear: mock(async () => {}),
    };
    const client = createAndroidPhoneInboxClient({
      createId: () => "req-1",
      onRejected: () => host.deactivate("Phone inbox authorization lost."),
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
    client.handleMessage({
      type: "phone_inbox.response",
      requestId: "req-1",
      action: "get",
      ok: true,
      snapshot: cardSnapshot,
    });
    await Bun.sleep(0);
    expect(notifications.sync).toHaveBeenCalledWith(cardSnapshot);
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

    expect(
      phoneInboxNotificationTargetMatches(itemSnapshot, { action: "open", itemId: "item-1" }),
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
