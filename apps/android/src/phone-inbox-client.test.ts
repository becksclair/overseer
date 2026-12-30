import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import {
  phoneInboxWsRequestSchema,
  type PhoneDecisionReplyRequest,
  type PhoneInboxSnapshot,
  type PhoneInboxWsRequest,
} from "@overseer/protocol";
import {
  createAndroidPhoneInboxClient,
  PhoneInboxRequestRejectedError,
} from "./phone-inbox-client.ts";

ownClock();

const FUTURE = "2099-01-01T00:00:00.000Z";

const snapshot: PhoneInboxSnapshot = {
  items: [
    {
      itemId: "inbox_1",
      kind: "call_summary",
      priority: "normal",
      state: "unread",
      title: "Call with the dental clinic",
      summary: "Confirmed Tuesday at 10:00.",
      lockScreenSummary: "Dental call confirmed",
      actions: [{ id: "open", label: "Open", kind: "open" }],
      deepLink: "overseer://phone-inbox/inbox_1",
      createdAt: "2026-12-19T10:00:00.000Z",
      updatedAt: "2026-12-19T10:00:00.000Z",
      expiresAt: FUTURE,
      dedupeKey: "call:1",
    },
  ],
  pendingDecisions: [
    {
      cardId: "card_1",
      sessionId: "session_1",
      revision: 2,
      title: "Approve repair quote?",
      question: "Proceed with the 95 € quote?",
      lockScreenPrompt: "Phone errand needs your decision",
      urgency: "high",
      state: "pending",
      options: [
        { id: "yes", label: "Approve", kind: "yes" },
        { id: "no", label: "Decline", kind: "no" },
      ],
      allowFreeText: false,
      createdAt: "2026-12-19T10:00:00.000Z",
      expiresAt: FUTURE,
      singleUseNonce: "nonce_1",
    },
  ],
  unreadCount: 1,
  updatedAt: "2026-12-19T10:00:00.000Z",
  recordCalls: false,
};

const replyRequest: PhoneDecisionReplyRequest = {
  cardId: "card_1",
  revision: 2,
  clientRequestId: "client_1",
  singleUseNonce: "nonce_1",
  selectedOptionId: "yes",
};

/** What a review sends of a row that holds many items, which is longer than the ID of any one. */
const ROW = `inbox_1?also=${Array.from({ length: 20 }, (_, item) => 10_000_000 + item).join(",")}`;

describe("createAndroidPhoneInboxClient", () => {
  it("offers unlock only after an authorized snapshot and revokes stale approvals", async () => {
    let approve: (() => Promise<void>) | undefined;
    const sent: PhoneInboxWsRequest[] = [];
    const nonce = "a".repeat(64);
    const client = createAndroidPhoneInboxClient({
      onUnlockOffer: (offer) => {
        approve = offer;
      },
      send: async (message) => {
        sent.push(message);
        client.handleMessage({
          type: "phone_inbox.response",
          requestId: message.requestId,
          ok: true,
          action: message.action,
          ...(message.action === "get"
            ? { snapshot, unlock: { nonce, expiresAt: new Date(Date.now() + 30000).toISOString() } }
            : {}),
        });
        return { sent: true };
      },
    });
    await client.getSnapshot();
    const stale = approve!;
    expect(sent.map((v) => v.action)).toEqual(["get"]);
    client.handleMessage({ type: "phone_inbox.invalidated" });
    await expect(stale()).rejects.toThrow("expired");
    await client.getSnapshot();
    const current = approve!;
    await current();
    await expect(current()).rejects.toThrow("expired");
    expect(sent.map((v) => v.action)).toEqual(["get", "get", "unlock"]);
    expect(sent[2]).toMatchObject({ nonce });
  });
  it("joins a snapshot sent in parts", async () => {
    const second = { ...snapshot.items[0]!, itemId: "inbox_2", dedupeKey: "call:2" };
    const client = createAndroidPhoneInboxClient({
      send: async ({ requestId }) => {
        const part = { type: "phone_inbox.response", requestId, ok: true, action: "get" };
        client.handleMessage({
          ...part,
          snapshot: { ...snapshot, pendingDecisions: [] },
          more: true,
        });
        client.handleMessage({ ...part, snapshot: { ...snapshot, items: [second] } });
        return { sent: true };
      },
    });
    expect(await client.getSnapshot()).toEqual({
      ...snapshot,
      items: [snapshot.items[0]!, second],
    });
  });
  it("joins audio sent in parts and reports a failed download without a rejection", async () => {
    const recording = new TextEncoder().encode("OggS voice note");
    const offsets: number[] = [];
    let rejected = false;
    const client = createAndroidPhoneInboxClient({
      onRejected: () => {
        rejected = true;
      },
      send: async (message) => {
        if (message.action !== "audio") throw new Error("Unexpected request");
        offsets.push(message.offset);
        const end = message.offset + 6;
        client.handleMessage({
          type: "phone_inbox.response",
          requestId: message.requestId,
          ok: true,
          action: "audio",
          audio:
            message.itemId === "missing"
              ? { reason: "WhatsApp is offline." }
              : {
                  data: btoa(String.fromCharCode(...recording.subarray(message.offset, end))),
                  ...(end < recording.length && { nextOffset: end }),
                },
        });
        return { sent: true };
      },
    });
    expect(await client.audio("inbox_1")).toEqual(recording);
    expect(offsets).toEqual([0, 6, 12]);
    await expect(client.audio("missing")).rejects.toThrow("WhatsApp is offline.");
    expect(rejected).toBe(false);
  });
  it("validates and routes get, reply, review, and remove through private WS frames", async () => {
    const sent: PhoneInboxWsRequest[] = [];
    let nextId = 1;
    const client = createAndroidPhoneInboxClient({
      createId: () => `req-${nextId++}`,
      send: async (message) => {
        sent.push(message);
        queueMicrotask(() => {
          if (message.action === "get") {
            client.handleMessage({
              type: "phone_inbox.response",
              requestId: message.requestId,
              ok: true,
              action: "get",
              snapshot,
            });
          } else if (message.action === "reply") {
            client.handleMessage({
              type: "phone_inbox.response",
              requestId: message.requestId,
              ok: true,
              action: "reply",
              result: { ok: true, status: "accepted", errandId: "errand_1", resumed: true },
            });
          } else {
            client.handleMessage({
              type: "phone_inbox.response",
              requestId: message.requestId,
              ok: true,
              action: message.action,
            });
          }
        });
        return { sent: true };
      },
    });

    expect(await client.getSnapshot()).toEqual(snapshot);
    expect(await client.reply(replyRequest)).toEqual({
      ok: true,
      status: "accepted",
      errandId: "errand_1",
      resumed: true,
    });
    await client.review(ROW);
    await client.remove(ROW);

    expect(sent).toEqual([
      { type: "phone_inbox.request", requestId: "req-1", action: "get" },
      {
        type: "phone_inbox.request",
        requestId: "req-2",
        action: "reply",
        reply: replyRequest,
      },
      { type: "phone_inbox.request", requestId: "req-3", action: "review", itemId: ROW },
      { type: "phone_inbox.request", requestId: "req-4", action: "remove", itemId: ROW },
    ]);
    for (const message of sent) {
      expect(phoneInboxWsRequestSchema.safeParse(message).success).toBe(true);
    }
    expect(client.pendingCount()).toBe(0);
  });

  it("rejects invalid inputs and nonce-less replies before sending", async () => {
    let sends = 0;
    const client = createAndroidPhoneInboxClient({
      send: async () => {
        sends += 1;
        return { sent: true };
      },
    });

    await expect(client.reply({ ...replyRequest, singleUseNonce: undefined })).rejects.toThrow(
      "single-use nonce",
    );
    await expect(
      client.reply({ ...replyRequest, selectedOptionId: undefined, freeTextReply: undefined }),
    ).rejects.toThrow("Invalid phone decision reply request.");
    await expect(client.reply({ ...replyRequest, clientRequestId: "   " })).rejects.toThrow(
      "Invalid phone decision reply request.",
    );
    await expect(client.review("   ")).rejects.toThrow("Invalid phone inbox item id.");
    await expect(client.remove("")).rejects.toThrow("Invalid phone inbox item id.");
    expect(sends).toBe(0);
    expect(client.pendingCount()).toBe(0);
  });

  it("ignores malformed, mismatched, and unknown responses without settling pending work", async () => {
    const sent: PhoneInboxWsRequest[] = [];
    let rejected = 0;
    const client = createAndroidPhoneInboxClient({
      createId: () => `req-${sent.length + 1}`,
      onRejected: () => {
        rejected += 1;
      },
      send: async (message) => {
        sent.push(message);
        return { sent: true };
      },
      timeoutMs: 5_000,
    });

    expect(client.handleMessage(null)).toBe(false);
    expect(client.handleMessage("phone_inbox.response")).toBe(false);
    expect(client.handleMessage({ type: "session" })).toBe(false);

    const pending = client.getSnapshot();
    expect(sent).toHaveLength(1);

    expect(
      client.handleMessage({ type: "phone_inbox.response", requestId: "req-1", ok: true }),
    ).toBe(true);
    expect(
      client.handleMessage({
        type: "phone_inbox.response",
        requestId: "req-1",
        ok: true,
        action: "get",
        snapshot: { items: [] },
      }),
    ).toBe(true);
    expect(
      client.handleMessage({
        type: "phone_inbox.response",
        requestId: "req-1",
        ok: true,
        action: "reply",
        result: { ok: true, status: "accepted" },
      }),
    ).toBe(true);
    expect(
      client.handleMessage({
        type: "phone_inbox.response",
        requestId: "unknown",
        ok: false,
        reason: "Not authorized",
      }),
    ).toBe(true);
    expect(client.pendingCount()).toBe(1);
    expect(rejected).toBe(0);

    client.handleMessage({
      type: "phone_inbox.response",
      requestId: "req-1",
      ok: true,
      action: "get",
      snapshot,
    });
    expect(await pending).toEqual(snapshot);
    expect(client.pendingCount()).toBe(0);
  });

  it("surfaces daemon ok:false rejections and notifies authorization loss", async () => {
    const rejectedReasons: string[] = [];
    const client = createAndroidPhoneInboxClient({
      createId: () => "req-reject",
      onRejected: (reason) => rejectedReasons.push(reason),
      send: async () => ({ sent: true }),
    });

    const pending = client.getSnapshot();
    expect(
      client.handleMessage({
        type: "phone_inbox.response",
        requestId: "req-reject",
        ok: false,
        reason: "Active owner session required.",
      }),
    ).toBe(true);
    await expect(pending).rejects.toBeInstanceOf(PhoneInboxRequestRejectedError);
    await expect(pending).rejects.toThrow("Active owner session required.");
    expect(rejectedReasons).toEqual(["Active owner session required."]);
    expect(client.pendingCount()).toBe(0);
  });

  it("rejects pending and in-flight sends when disconnected, and ignores late replies", async () => {
    const disconnected = createAndroidPhoneInboxClient({
      createId: () => "req-offline",
      send: async () => ({ sent: false, reason: "Control socket is not connected." }),
    });
    await expect(disconnected.getSnapshot()).rejects.toThrow("Control socket is not connected.");
    expect(disconnected.pendingCount()).toBe(0);

    const throwing = createAndroidPhoneInboxClient({
      createId: () => "req-throw",
      send: async () => {
        throw new Error("bridge unavailable");
      },
    });
    await expect(throwing.getSnapshot()).rejects.toThrow("bridge unavailable");
    expect(throwing.pendingCount()).toBe(0);

    let disconnectedId = 0;
    const client = createAndroidPhoneInboxClient({
      createId: () => `req-${++disconnectedId}`,
      send: async () => ({ sent: true }),
      timeoutMs: 5_000,
    });
    const first = client.getSnapshot();
    const second = client.review("inbox_1");
    expect(client.pendingCount()).toBe(2);
    const rejected = Promise.allSettled([first, second]);
    client.rejectPending("Control disconnected before phone inbox request completed.");
    const results = await rejected;
    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") {
        expect(result.reason).toBeInstanceOf(Error);
        expect((result.reason as Error).message).toContain(
          "Control disconnected before phone inbox request completed.",
        );
      }
    }
    expect(client.pendingCount()).toBe(0);
    expect(
      client.handleMessage({
        type: "phone_inbox.response",
        requestId: "req-1",
        ok: true,
        action: "get",
        snapshot,
      }),
    ).toBe(true);
  });

  it("handles duplicate IDs, concurrent out-of-order replies, and timeouts without leaking pending entries", async () => {
    const sent: PhoneInboxWsRequest[] = [];
    let duplicateClientId = "dup";
    const client = createAndroidPhoneInboxClient({
      createId: () => duplicateClientId,
      send: async (message) => {
        sent.push(message);
        return { sent: true };
      },
      timeoutMs: 20,
    });

    const first = client.getSnapshot();
    const second = client.getSnapshot();
    await expect(first).rejects.toThrow("Superseded by a duplicate phone-inbox request ID.");
    expect(client.pendingCount()).toBe(1);
    client.handleMessage({
      type: "phone_inbox.response",
      requestId: "dup",
      ok: true,
      action: "get",
      snapshot,
    });
    expect(await second).toEqual(snapshot);
    expect(client.pendingCount()).toBe(0);

    let nextId = 1;
    const racing = createAndroidPhoneInboxClient({
      createId: () => `race-${nextId++}`,
      send: async () => ({ sent: true }),
      timeoutMs: 5_000,
    });
    const get = racing.getSnapshot();
    const review = racing.review("inbox_1");
    expect(racing.pendingCount()).toBe(2);
    racing.handleMessage({
      type: "phone_inbox.response",
      requestId: "race-2",
      ok: true,
      action: "review",
    });
    racing.handleMessage({
      type: "phone_inbox.response",
      requestId: "race-1",
      ok: true,
      action: "get",
      snapshot,
    });
    expect(await review).toBeUndefined();
    expect(await get).toEqual(snapshot);
    expect(racing.pendingCount()).toBe(0);

    let timedOutId = 0;
    const slow = createAndroidPhoneInboxClient({
      createId: () => `slow-${++timedOutId}`,
      send: async () => ({ sent: true }),
      timeoutMs: 5,
    });
    const timedOut = slow.getSnapshot();
    await expect(timedOut).rejects.toThrow("Phone inbox request timed out.");
    expect(slow.pendingCount()).toBe(0);
    expect(
      slow.handleMessage({
        type: "phone_inbox.response",
        requestId: "slow-1",
        ok: true,
        action: "get",
        snapshot,
      }),
    ).toBe(true);
    expect(slow.pendingCount()).toBe(0);
  });
});

describe("Android private phone inbox wiring", () => {
  const androidRoot = resolve(import.meta.dir, "..");
  const html = readFileSync(resolve(androidRoot, "index.html"), "utf8");
  const main = readFileSync(resolve(androidRoot, "src/main.ts"), "utf8");
  const client = readFileSync(resolve(androidRoot, "src/phone-inbox-client.ts"), "utf8");
  const host = readFileSync(resolve(androidRoot, "src/phone-inbox-host.ts"), "utf8");

  it("mounts the inbox inside the chat drawer and keeps the compact trigger drawer-gated", () => {
    const drawer = html.match(
      /<section\s+id="conversation-panel"[\s\S]*?<div id="chat-drawer-content"/,
    )?.[0];
    expect(drawer).toBeDefined();
    expect(drawer).toContain('<div id="phone-inbox-root" hidden></div>');
  });

  it("requires a matching owner session without phone setup and tears down on disconnect", () => {
    expect(main).toContain("createAndroidPhoneInboxClient");
    expect(main).toContain("createAndroidPhoneInboxHost");
    expect(main).toContain("mountPhoneInbox");
    expect(main).toContain("phoneInboxClient.handleMessage(message)");
    expect(main).toContain("phoneInboxHost?.onDrawerOpenChange(open)");
    expect(main).toContain("void phoneInboxHost?.sync()");
    expect(main).toContain("phoneInboxHost?.deactivate(");
    expect(main).toContain("thread.identity.recipientId === `android:${androidDeviceId}`");
    expect(main).toContain("hasAttachments: () => selectedFiles.size > 0");
    expect(main).toContain('thread.identity.owner !== "android"');
    expect(main).toContain("if (!enrolled || suspended || !thread.ready");
    expect(main).toContain('deactivatePhoneInbox("Control disconnected.")');
    expect(main).toContain(
      'deactivatePhoneInbox("Phone inbox authorization lost.", { clearNotifications: true })',
    );
    expect(main).toContain('deactivatePhoneInbox("Control suspended.")');
    const sessionBranch = main.slice(
      main.indexOf('if (message.type === "session")'),
      main.indexOf('if (message.type === "action.approval")'),
    );
    expect(sessionBranch).toContain('deactivatePhoneInbox("Control connection changed.")');
    const setup = main.slice(
      main.indexOf("let phoneInboxHost"),
      main.indexOf("function renderConnectionBadge"),
    );
    const beforeNotification = setup.slice(0, setup.indexOf("const phoneInboxOpener"));
    expect(beforeNotification).not.toContain("getPhoneLineSettings");
    expect(beforeNotification).toContain("open: () => chatDrawerController.open()");
  });

  it("keeps private inbox data out of logs and durable storage", () => {
    for (const source of [client, host]) {
      expect(source).not.toContain("console.");
      expect(source).not.toContain("localStorage");
      expect(source).not.toContain("sessionStorage");
    }
    const setup = main.slice(
      main.indexOf("let phoneInboxHost"),
      main.indexOf("function renderConnectionBadge"),
    );
    expect(setup).not.toContain("console.");
    expect(setup).not.toContain("localStorage");
    expect(setup).not.toContain("sessionStorage");
  });
});

it("uses the owner inbox socket for recording status and deletion", async () => {
  const client = createAndroidPhoneInboxClient({
    send: async (message) => {
      if (message.action !== "recording") throw new Error("Unexpected request");
      client.handleMessage({
        type: "phone_inbox.response",
        requestId: message.requestId,
        ok: true,
        action: "recording",
        result: { status: message.request.kind === "delete" ? "absent" : "pending" },
      });
      return { sent: true };
    },
  });
  const api = client.recording!;
  expect(await api.request({ kind: "read", session: "lab", offset: 0 })).toEqual({
    status: "pending",
  });
  expect(await api.request({ kind: "delete", session: "lab" })).toEqual({ status: "absent" });
});
