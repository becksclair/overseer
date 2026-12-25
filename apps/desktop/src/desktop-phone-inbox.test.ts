import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "bun:test";
import type {
  PhoneDecisionReplyRequest,
  PhoneDecisionReplyResponse,
  PhoneInboxSnapshot,
} from "@overseer/protocol";
import { createDesktopPhoneInboxApi, type DesktopPhoneInboxBridge } from "./desktop-phone-inbox.ts";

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
      expiresAt: "2026-12-22T10:00:00.000Z",
      dedupeKey: "call:1",
    },
  ],
  pendingDecisions: [],
  unreadCount: 1,
  updatedAt: "2026-12-19T10:00:00.000Z",
  recordCalls: false,
};

const replyRequest: PhoneDecisionReplyRequest = {
  cardId: "card_1",
  revision: 2,
  clientRequestId: "req_1",
  singleUseNonce: "nonce_1",
  selectedOptionId: "yes",
};

function bridge(overrides: Partial<DesktopPhoneInboxBridge> = {}): DesktopPhoneInboxBridge {
  return {
    getSnapshot: async () => ({ available: true, body: snapshot }),
    reply: async () => ({
      available: true,
      body: { ok: true, status: "accepted", errandId: "errand_1", resumed: true },
    }),
    review: async () => ({ available: true, body: { ok: true } }),
    remove: async () => ({ available: true, body: { ok: true } }),
    audio: async () => ({ available: true, body: { data: "T2dnUw==" } }),
    ...overrides,
  };
}

describe("createDesktopPhoneInboxApi", () => {
  it("loads and validates snapshots, and surfaces unavailable or invalid responses", async () => {
    const api = createDesktopPhoneInboxApi(bridge());
    expect(await api.getSnapshot()).toEqual(snapshot);

    await expect(
      createDesktopPhoneInboxApi(
        bridge({ getSnapshot: async () => ({ available: false, reason: "Offline" }) }),
      ).getSnapshot(),
    ).rejects.toThrow("Offline");

    await expect(
      createDesktopPhoneInboxApi(
        bridge({ getSnapshot: async () => ({ available: true, body: { items: [] } }) }),
      ).getSnapshot(),
    ).rejects.toThrow("Invalid phone inbox snapshot from daemon.");
  });

  it("decodes audio and surfaces the daemon's reason when it cannot load", async () => {
    const api = createDesktopPhoneInboxApi(bridge());
    expect(new TextDecoder().decode(await api.audio("inbox_1"))).toBe("OggS");
    await expect(
      createDesktopPhoneInboxApi(
        bridge({ audio: async () => ({ available: false, reason: "WhatsApp is offline." }) }),
      ).audio("inbox_1"),
    ).rejects.toThrow("WhatsApp is offline.");
  });

  it("requires a single-use nonce and validates reply requests before calling the bridge", async () => {
    let calls = 0;
    const api = createDesktopPhoneInboxApi(
      bridge({
        reply: async () => {
          calls += 1;
          return { available: true, body: { ok: true, status: "accepted" } };
        },
      }),
    );
    await expect(api.reply({ ...replyRequest, singleUseNonce: undefined })).rejects.toThrow(
      "single-use nonce",
    );
    await expect(
      api.reply({ ...replyRequest, selectedOptionId: undefined, freeTextReply: undefined }),
    ).rejects.toThrow("Invalid phone decision reply request.");
    expect(calls).toBe(0);

    expect(await api.reply(replyRequest)).toEqual({ ok: true, status: "accepted" });
    expect(calls).toBe(1);
  });

  it("returns structured reply outcomes on HTTP errors and rejects invalid reply bodies", async () => {
    const stale: PhoneDecisionReplyResponse = { ok: false, status: "stale", note: "Stale" };
    const api = createDesktopPhoneInboxApi(
      bridge({
        reply: async () => ({
          available: false,
          reason: "control HTTP 409",
          body: stale,
        }),
      }),
    );
    expect(await api.reply(replyRequest)).toEqual(stale);

    await expect(
      createDesktopPhoneInboxApi(
        bridge({ reply: async () => ({ available: false, reason: "Offline" }) }),
      ).reply(replyRequest),
    ).rejects.toThrow("Offline");

    await expect(
      createDesktopPhoneInboxApi(
        bridge({ reply: async () => ({ available: true, body: { status: "accepted" } }) }),
      ).reply(replyRequest),
    ).rejects.toThrow("Invalid phone decision reply response from daemon.");
  });

  it("reviews and removes items with validated {itemId} payloads and {ok:true} responses", async () => {
    const requests: Array<{ method: string; itemId: string }> = [];
    const api = createDesktopPhoneInboxApi(
      bridge({
        review: async (itemId) => {
          requests.push({ method: "review", itemId });
          return { available: true, body: { ok: true } };
        },
        remove: async (itemId) => {
          requests.push({ method: "remove", itemId });
          return { available: true, body: { ok: true } };
        },
      }),
    );
    await api.review("inbox_1");
    await api.remove("inbox_1");
    expect(requests).toEqual([
      { method: "review", itemId: "inbox_1" },
      { method: "remove", itemId: "inbox_1" },
    ]);

    await expect(api.review("")).rejects.toThrow("Invalid phone inbox item id.");
    await expect(
      createDesktopPhoneInboxApi(
        bridge({ remove: async () => ({ available: false, reason: "Offline" }) }),
      ).remove("inbox_1"),
    ).rejects.toThrow("Offline");
    await expect(
      createDesktopPhoneInboxApi(
        bridge({ review: async () => ({ available: true, body: { ok: false } }) }),
      ).review("inbox_1"),
    ).rejects.toThrow("Invalid phone inbox response from daemon.");
  });
});

describe("Desktop phone inbox UI wiring", () => {
  const desktopRoot = resolve(import.meta.dir, "..");

  it("wires fixed authenticated IPC channels through main, preload, and desktop-api", () => {
    const html = readFileSync(resolve(desktopRoot, "renderer.html"), "utf8");
    const preload = readFileSync(resolve(desktopRoot, "src/preload.ts"), "utf8");
    const main = readFileSync(resolve(desktopRoot, "src/main-runtime.ts"), "utf8");
    const api = readFileSync(resolve(desktopRoot, "src/desktop-api.d.ts"), "utf8");
    const app = readFileSync(resolve(desktopRoot, "src/desktop-app.ts"), "utf8");
    const css = readFileSync(resolve(desktopRoot, "src/ambient-app.css"), "utf8");

    expect(html).toMatch(
      /<section class="chat-drawer"[\s\S]*id="phone-inbox-root"[\s\S]*<\/section>/,
    );
    expect(preload).toContain('ipcRenderer.invoke("phone-inbox-get")');
    expect(preload).toContain('ipcRenderer.invoke("phone-inbox-reply", body)');
    expect(preload).toContain('ipcRenderer.invoke("phone-inbox-review", { itemId })');
    expect(preload).toContain('ipcRenderer.invoke("phone-inbox-remove", { itemId })');
    expect(main).toContain('"/v1/phone-inbox"');
    expect(main).toContain('"/v1/phone-inbox/reply"');
    expect(main).toContain('"/v1/phone-inbox/review"');
    expect(main).toContain('"/v1/phone-inbox/remove"');
    expect(main).toContain("PhoneDecisionReplyRequestSchema.safeParse(body)");
    expect(main).toContain("!parsed.data.singleUseNonce");
    expect(main).toContain("PhoneInboxSnapshotSchema.shape.items.element.shape.itemId");
    expect(api).toMatch(
      /phoneInbox:\s*\{[\s\S]*getSnapshot\(\)[\s\S]*reply\([\s\S]*review\(itemId: string\)[\s\S]*remove\(itemId: string\)/,
    );
    expect(app).toContain("mountPhoneInbox");
    expect(app).toContain("createDesktopPhoneInboxApi(window.overseer.phoneInbox)");
    expect(app).toContain("hasAttachments: () => composerAttachments.size > 0");
    expect(app).toContain("open: () => setChatDrawer(true)");
    const drawer = app.slice(
      app.indexOf("function setChatDrawer("),
      app.indexOf("\nsetChatDrawer(true);"),
    );
    expect(drawer).toContain("phoneInbox.refresh()");
    expect(drawer).toContain("phoneInbox.close()");
    expect(drawer).not.toContain("phoneInbox.open()");
    const styles = readFileSync(resolve(desktopRoot, "../../packages/ui/src/styles.css"), "utf8");
    expect(styles).toContain('@import "./phone-decision-card.css"');
    expect(styles).toContain('@import "./phone-inbox.css"');
    expect(css).toContain("#phone-inbox-root:empty");
    expect(css).toContain('.chat-drawer[data-open="false"] #phone-inbox-root');
  });

  it("does not log private inbox data from the new adapter or wiring", () => {
    const adapter = readFileSync(resolve(desktopRoot, "src/desktop-phone-inbox.ts"), "utf8");
    const app = readFileSync(resolve(desktopRoot, "src/desktop-app.ts"), "utf8");
    const phoneInboxWiring = app.slice(
      app.indexOf("const desktopPhoneInboxApi"),
      app.indexOf("let attachmentRoots"),
    );
    const drawerWiring = app.slice(
      app.indexOf("function setChatDrawer"),
      app.indexOf("\nsetChatDrawer(true);"),
    );
    expect(adapter).not.toContain("console.");
    expect(phoneInboxWiring).not.toContain("console.");
    expect(drawerWiring).not.toContain("console.");
  });
});
