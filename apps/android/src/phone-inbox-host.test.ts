import { describe, expect, it, mock } from "bun:test";
import type { PhoneInboxApi, PhoneInboxController } from "@overseer/ui";
import {
  createAndroidPhoneInboxClient,
  type AndroidPhoneInboxClient,
} from "./phone-inbox-client.ts";
import { createAndroidPhoneInboxHost } from "./phone-inbox-host.ts";

const snapshot = {
  items: [],
  pendingDecisions: [],
  unreadCount: 0,
  updatedAt: "2026-12-19T10:00:00.000Z",
  recordCalls: false as const,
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
});
