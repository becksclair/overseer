import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stoppedClock } from "@overseer/test-support/clock";
import { until } from "@overseer/test-support";
import {
  assistantMessageLink,
  DEFAULT_VOICE_SETTINGS,
  type InboxAlert,
  inboxRowLink,
  type PhoneInboxItem,
  phoneInboxSnapshotSchema,
} from "@overseer/protocol";
import { recordWhatsApp, whatsappFailure } from "./whatsapp-awareness.ts";
import { withAlerts } from "./alert-text.ts";
import { GoogleAuth } from "google-auth-library";
import { fcmPhoneInboxPush, fcmPhoneRefresh, fcmPhoneTexts } from "./handoff-push.ts";
import { Ledger } from "./ledger.ts";
import { WITHOUT_VOICE } from "./main-conversation-fixture.ts";
import { OutboundErrandOrchestrator, type PendingOutboundCallContext } from "./outbound-errand.ts";
import {
  PhoneInboxDelivery,
  TAKE_DOWN_DELAY_MS,
  type PhoneInboxPush,
} from "./phone-inbox-delivery.ts";
import { createControlService } from "./service.ts";
import { SessionPlanStore } from "./session-plan-store.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const PRIVATE = "PRIVATE venue, price and question";
const HOUR = 60 * 60_000;
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();

function result(itemId: string, overrides: Partial<PhoneInboxItem> = {}): PhoneInboxItem {
  return {
    itemId,
    kind: "call_summary",
    priority: "high",
    state: "unread",
    errandId: "errand-1",
    sessionId: "owner-1",
    title: PRIVATE,
    summary: PRIVATE,
    lockScreenSummary: PRIVATE,
    agreements: [PRIVATE],
    openItems: [],
    actions: [{ id: "open", label: PRIVATE, kind: "open" }],
    deepLink: `overseer://phone-inbox/${itemId}`,
    createdAt: inHours(0),
    updatedAt: inHours(0),
    expiresAt: inHours(72),
    dedupeKey: itemId,
    ...overrides,
  } as PhoneInboxItem;
}

function errand(ledger: Ledger) {
  if (!ledger.phoneErrands.getErrand("errand-1"))
    ledger.phoneErrands.createErrand({
      errandId: "errand-1",
      originatingSessionId: "owner-1",
      venueName: PRIVATE,
      normalizedPhone: "+34900111222",
      goal: PRIVATE,
      state: "active",
    });
  return ledger.phoneErrands;
}

function decision(ledger: Ledger) {
  return errand(ledger).createDecisionCard({
    errandId: "errand-1",
    sessionId: "owner-1",
    title: PRIVATE,
    question: PRIVATE,
    lockScreenPrompt: PRIVATE,
    allowFreeText: false,
    urgency: "high",
    options: [{ id: "yes", label: PRIVATE, kind: "yes" }],
  });
}

/** A reminder that came due just now. Returns the ID of what it delivered. */
function dueReminder(ledger: Ledger, title: string) {
  const runAt = Date.now() + 1;
  const request = { title, runAt, timezone: "Europe/Madrid", requestId: title };
  expect(ledger.reminders.saveOnce(request, runAt - 1)).toBe("created");
  return ledger.reminders.fireDue(runAt, runAt)[0]!.id;
}

function phone(ledger: Ledger, displayName: string, phoneKey?: string) {
  const deviceId = crypto.randomUUID();
  const { payload } = ledger.createAndroidEnrollmentTicket({
    displayName,
    origin: "https://example.test",
  });
  ledger.enrollAndroidDevice({
    deviceId,
    displayName,
    credential: crypto.randomUUID(),
    ...(phoneKey ? { canCall: true, phoneKey } : {}),
    ticket: JSON.parse(payload).ticket,
  });
  return deviceId;
}

function openLedger(path = ":memory:") {
  const ledger = new Ledger(path);
  cleanups.push(() => ledger.close());
  return ledger;
}

function delivery(
  ledger: Ledger,
  push: PhoneInboxPush,
  deviceId = "phone-1",
  rowsFor?: () => readonly PhoneInboxItem[],
) {
  const recipient = { deviceId, token: "token-1" as string | null };
  const recipients = [recipient];
  const inbox = new PhoneInboxDelivery({
    database: ledger.database,
    store: ledger.phoneErrands,
    dueReminders: () => ledger.reminders.unacknowledged(),
    recipients: () => recipients,
    ...(rowsFor && { rowsFor }),
    push,
  });
  cleanups.push(() => inbox.close());
  return { inbox, recipient, recipients };
}

/** Runs pending promise callbacks while timers are faked. */
async function settle() {
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
}

const itemIds = (pending: ReturnType<PhoneInboxDelivery["pending"]>) =>
  pending.items.map(({ itemId }) => itemId);

describe("phone inbox delivery to a closed app", () => {
  test("pairing the same phone again preserves unread results and pending decisions", () => {
    const ledger = openLedger();
    const key = "a".repeat(64);
    const old = phone(ledger, "Old", key);
    const card = decision(ledger);
    errand(ledger).upsertInboxItem(result("finished"));
    const { inbox, recipient } = delivery(ledger, async () => {}, old);
    inbox.acknowledge(old, ["item:finished"]);
    const next = phone(ledger, "New", key);
    recipient.deviceId = next;
    expect(ledger.phoneLineSettings().outboundCompanionDeviceId).toBe(next);
    expect(itemIds(inbox.pending(next))).toEqual(["finished"]);
    expect(inbox.pending(next).pendingDecisions).toMatchObject([
      { cardId: card.cardId, state: "pending" },
    ]);
  });

  test("tells her message from the outcome of a job", () => {
    const ledger = openLedger();
    const deviceId = phone(ledger, "Phone");
    const { inbox } = delivery(ledger, async () => {}, deviceId);
    ledger.phoneErrands.upsertInboxItem(
      result("note", {
        errandId: undefined,
        kind: "job_result",
        deepLink: assistantMessageLink("note", 9),
      }),
    );
    const notices = inbox.pending(deviceId).items;
    expect(notices).toMatchObject([{ itemId: "note", kind: "assistant_message" }]);
    expect(notices[0]!.job).toBeUndefined();
  });

  test("offers a job's result with how it stands", () => {
    const ledger = openLedger();
    const deviceId = phone(ledger, "Phone");
    const { inbox } = delivery(ledger, async () => {}, deviceId);
    const statuses = ["finished", "failed", "needs_decision"] as const;
    for (const status of statuses)
      ledger.phoneErrands.upsertInboxItem(
        result(status, { kind: "job_result", errandId: undefined, job: { status } }),
      );
    const pending = inbox.pending(deviceId);
    expect(pending.items.map(({ itemId, job }) => [itemId, job]).toSorted()).toEqual(
      statuses.map((status) => [status, status]).toSorted(),
    );

    inbox.acknowledge(deviceId, ["item:finished"]);
    ledger.phoneErrands.markInboxItemReviewed("failed", "read");
    expect(itemIds(inbox.pending(deviceId))).toEqual(["needs_decision"]);
  });

  test("offers an update that is no result of a job", () => {
    const ledger = openLedger();
    const deviceId = phone(ledger, "Phone");
    const { inbox } = delivery(ledger, async () => {}, deviceId);
    ledger.phoneErrands.upsertInboxItem(
      result("moved", { kind: "job_result", errandId: undefined }),
    );
    const { items } = inbox.pending(deviceId);
    expect(items).toMatchObject([{ itemId: "moved" }]);
    expect(items[0]!.job).toBeUndefined();
  });

  test("offers unshown results and decisions, and nothing else", () => {
    const ledger = openLedger();
    const { inbox } = delivery(ledger, async () => {});
    const card = decision(ledger);
    for (const item of [
      result("finished"),
      result("progress", { priority: "normal" }),
      result("reviewed", { state: "read" }),
      result("chat", { errandId: undefined }),
      result("card-copy", { decisionCardId: card.cardId }),
    ])
      errand(ledger).upsertInboxItem(item);

    const pending = inbox.pending("phone-1");
    expect(itemIds(pending)).toEqual(["finished"]);
    expect(pending.pendingDecisions).toMatchObject([
      { cardId: card.cardId, revision: card.revision, state: "pending" },
    ]);
  });

  test("a busy chat cannot push an unread result or a device alert out of the inbox", () => {
    const ledger = openLedger();
    const { inbox } = delivery(ledger, async () => {});
    errand(ledger).upsertInboxItem(result("finished", { updatedAt: inHours(-1) }));
    errand(ledger).upsertInboxItem(
      result("renewal", { kind: "device_health", errandId: undefined, updatedAt: inHours(-2) }),
    );
    for (let index = 0; index < 220; index++)
      errand(ledger).upsertInboxItem(
        result(`chat-${index}`, { kind: "whatsapp", errandId: undefined, priority: "normal" }),
      );
    expect(itemIds(inbox.pending("phone-1")).toSorted()).toEqual(["finished", "renewal"]);
    const { items } = ledger.phoneErrands.getInboxSnapshot();
    expect(items).toHaveLength(200);
    // Still the oldest of them: only the selection changed, not the order.
    expect(items.slice(-2).map(({ itemId }) => itemId)).toEqual(["finished", "renewal"]);
  });

  test("what is critical stands on top until it is read", () => {
    const ledger = openLedger();
    const store = errand(ledger);
    store.upsertInboxItem(result("wrong", { priority: "critical", updatedAt: inHours(-2) }));
    store.upsertInboxItem(result("newer", { updatedAt: inHours(-1) }));
    const order = () => store.getInboxSnapshot().items.map(({ itemId }) => itemId);
    expect(order()).toEqual(["wrong", "newer"]);
    store.markInboxItemReviewed("wrong", "read");
    store.upsertInboxItem(result("newest", { updatedAt: inHours(1) }));
    expect(order()[0]).toBe("newest");
  });

  test("lists what may stay on the phone, so a replaced or answered entry is taken down", () => {
    const ledger = openLedger();
    const mine = phone(ledger, "Phone");
    const { inbox } = delivery(ledger, async () => {}, mine);
    const card = decision(ledger);
    errand(ledger).upsertInboxItem(result("one"));
    const cardKey = `card:${card.cardId}:${card.revision}`;
    expect(inbox.pending(mine).current).toEqual(["item:one", cardKey]);
    inbox.acknowledge(mine, ["item:one", cardKey]);
    expect(inbox.pending(mine)).toEqual({
      current: ["item:one", cardKey],
      items: [],
      pendingDecisions: [],
      reminders: [],
    });
    ledger.phoneErrands.markInboxItemReviewed("one", "read");
    const next = decision(ledger);
    expect(inbox.pending(mine).current).toEqual([`card:${next.cardId}:${next.revision}`]);
  });

  test("an accepted push is not a delivery: only the phone's receipt is, and it survives a restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "overseer-inbox-delivery-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "ledger.sqlite");
    let ledger = new Ledger(path);
    const pushes: string[] = [];
    const push: PhoneInboxPush = async (token) => void pushes.push(token);
    const mine = phone(ledger, "Phone");
    const other = phone(ledger, "Other");
    let { inbox } = delivery(ledger, push, mine);
    errand(ledger).upsertInboxItem(result("one"));
    const card = decision(ledger);
    inbox.wake();
    inbox.wake();
    await Bun.sleep(0);
    expect(pushes).toEqual(["token-1"]);
    expect(itemIds(inbox.pending(mine))).toEqual(["one"]);

    const cardKey = `card:${card.cardId}:${card.revision}`;
    expect(inbox.acknowledge(mine, ["item:one", "item:one"])).toBe(1);
    expect(inbox.acknowledge(mine, ["item:one"])).toBe(0);
    ledger.close();

    ledger = openLedger(path);
    ({ inbox } = delivery(ledger, push, mine));
    expect(itemIds(inbox.pending(mine))).toEqual([]);
    expect(inbox.pending(mine).pendingDecisions).toHaveLength(1);
    // Another phone has not shown it.
    expect(itemIds(inbox.pending(other))).toEqual(["one"]);
    inbox.wake();
    expect(pushes).toHaveLength(2);
    expect(inbox.acknowledge(mine, [cardKey])).toBe(1);
    inbox.wake();
    expect(pushes).toHaveLength(2);
  });

  test("a question that waits for weeks is told once and stays on the phone", async () => {
    const ledger = openLedger();
    const pushes: string[] = [];
    const mine = phone(ledger, "Phone");
    const { inbox } = delivery(ledger, async (token) => void pushes.push(token), mine);
    const card = decision(ledger);
    const key = `card:${card.cardId}:${card.revision}`;
    inbox.wake();
    inbox.acknowledge(mine, [key]);
    for (let day = 1; day <= 60; day += 1) {
      const now = inHours(24 * day);
      if (!ledger.phoneErrands.scheduledWorkDue(now).purge) continue;
      ledger.phoneErrands.purgeExpiredInboxItems(now);
      inbox.wake();
      expect(inbox.pending(mine)).toMatchObject({ pendingDecisions: [], current: [key] });
    }
    expect(pushes).toEqual(["token-1"]);
    expect(ledger.phoneErrands.getInboxSnapshot().pendingDecisions).toMatchObject([
      { cardId: card.cardId, createdAt: card.createdAt },
    ]);
  });

  test("retries a failed push until one is accepted", async () => {
    jest.useFakeTimers();
    cleanups.push(() => jest.useRealTimers());
    const ledger = openLedger();
    let failures = 2;
    let attempts = 0;
    const { inbox } = delivery(ledger, async () => {
      attempts++;
      if (failures-- > 0) throw new Error("FCM offline");
    });
    errand(ledger).upsertInboxItem(result("one"));
    inbox.wake();
    await settle();
    expect(attempts).toBe(1);
    jest.advanceTimersByTime(15_000);
    await settle();
    expect(attempts).toBe(2);
    jest.advanceTimersByTime(29_999);
    await settle();
    expect(attempts).toBe(2);
    jest.advanceTimersByTime(1);
    await settle();
    expect(attempts).toBe(3);
    jest.advanceTimersByTime(HOUR);
    await settle();
    expect(attempts).toBe(3);
  });

  test("does not retry for a phone that was revoked in the meantime", async () => {
    jest.useFakeTimers();
    cleanups.push(() => jest.useRealTimers());
    const ledger = openLedger();
    let attempts = 0;
    const { inbox, recipients } = delivery(ledger, async () => {
      attempts++;
      throw new Error("FCM offline");
    });
    errand(ledger).upsertInboxItem(result("one"));
    inbox.wake();
    await settle();
    recipients.pop();
    jest.advanceTimersByTime(HOUR);
    await settle();
    expect(attempts).toBe(1);
  });

  test("a due reminder waits for the phone's receipt, however long that takes", () => {
    const ledger = openLedger();
    const mine = phone(ledger, "Phone");
    const pushes: number[] = [];
    const { inbox } = delivery(
      ledger,
      async (_token, _id, { ttlSeconds }) => void pushes.push(ttlSeconds),
      mine,
    );
    const id = dueReminder(ledger, "Call the vet");
    inbox.wake();
    inbox.wake();
    // As long as Firebase holds a message for a phone that is off.
    expect(pushes).toEqual([28 * 24 * 60 * 60]);
    expect(inbox.fetch(mine)).toEqual({
      current: [`reminder:${id}`],
      items: [],
      pendingDecisions: [],
      reminders: [{ id, title: "Call the vet" }],
    });

    expect(inbox.acknowledge(mine, [`reminder:${id}`], new Date(inHours(-24 * 30)))).toBe(1);
    // A receipt does not lapse while the reminder is still open.
    dueReminder(ledger, "Water the plants");
    expect(inbox.acknowledge(mine, ["reminder:unknown"])).toBe(0);
    expect(inbox.fetch(mine).reminders.map(({ title }) => title)).toEqual(["Water the plants"]);
    expect(inbox.fetch(mine).current).toHaveLength(2);
  });

  test("takes down together what was settled elsewhere, without delaying a new alert", async () => {
    jest.useFakeTimers();
    cleanups.push(() => jest.useRealTimers());
    const ledger = openLedger();
    const mine = phone(ledger, "Phone");
    const pushes: boolean[] = [];
    const { inbox } = delivery(
      ledger,
      async (_token, _id, { urgent }) => void pushes.push(urgent),
      mine,
    );
    const names = Array.from({ length: 20 }, (_, index) => `result-${index}`);
    for (const name of names) errand(ledger).upsertInboxItem(result(name));
    inbox.wake();
    inbox.acknowledge(
      mine,
      names.map((name) => `item:${name}`),
    );
    expect(pushes).toEqual([true]);
    for (const name of names.slice(1)) {
      ledger.phoneErrands.markInboxItemReviewed(name, "read");
      inbox.wake();
      jest.advanceTimersByTime(200);
    }
    expect(pushes).toEqual([true]);
    jest.advanceTimersByTime(TAKE_DOWN_DELAY_MS);
    expect(pushes).toEqual([true, false]);
    expect(inbox.fetch(mine)).toMatchObject({ current: ["item:result-0"], items: [] });

    // What is new is not held back, and the same fetch takes down what is settled.
    ledger.phoneErrands.markInboxItemReviewed("result-0", "read");
    inbox.wake();
    dueReminder(ledger, "Call the vet");
    inbox.wake();
    expect(pushes).toEqual([true, false, true]);
    jest.advanceTimersByTime(TAKE_DOWN_DELAY_MS);
    expect(pushes).toEqual([true, false, true]);
  });

  test("takes down a result that stood behind a later one while the phone was offline", () => {
    jest.useFakeTimers();
    cleanups.push(() => jest.useRealTimers());
    const ledger = openLedger();
    const pushes: boolean[] = [];
    const [first, second] = ["first", "second"].map((name) =>
      errand(ledger).upsertInboxItem(result(name)),
    ) as [PhoneInboxItem, PhoneInboxItem];
    let row = first;
    const { inbox } = delivery(
      ledger,
      async (_token, _id, { urgent }) => void pushes.push(urgent),
      "phone-1",
      () => [row],
    );
    inbox.wake();
    inbox.acknowledge("phone-1", ["item:first"]);
    row = { ...second, deepLink: inboxRowLink(["second", "first"])! };
    inbox.wake();
    expect(pushes).toEqual([true, true]);

    // They read the later one on the desktop before the phone is back, which still shows the first.
    row = first;
    ledger.phoneErrands.markInboxItemReviewed("second", "read");
    inbox.wake();
    expect(inbox.fetch("phone-1")).toMatchObject({ current: ["item:first"], items: [] });
    row = ledger.phoneErrands.markInboxItemReviewed("first", "read")!;
    inbox.wake();
    jest.advanceTimersByTime(TAKE_DOWN_DELAY_MS);
    expect(pushes).toEqual([true, true, false]);
    expect(inbox.fetch("phone-1")).toMatchObject({ current: [] });
  });

  test("each device is told once, keeps its own receipt and fails on its own", async () => {
    jest.useFakeTimers();
    cleanups.push(() => jest.useRealTimers());
    const ledger = openLedger();
    const [first, second] = [phone(ledger, "First"), phone(ledger, "Second")];
    const pushes: string[] = [];
    let offline = true;
    const recipients = [
      { deviceId: first, token: "first" },
      { deviceId: second, token: "second" },
    ];
    const inbox = new PhoneInboxDelivery({
      database: ledger.database,
      store: ledger.phoneErrands,
      dueReminders: () => ledger.reminders.unacknowledged(),
      recipients: () => recipients,
      push: async (token) => {
        pushes.push(token);
        if (token === "second" && offline) throw new Error("FCM offline");
      },
    });
    cleanups.push(() => inbox.close());
    const id = dueReminder(ledger, "Call the vet");
    const key = `reminder:${id}`;
    inbox.wake();
    await settle();
    expect(pushes).toEqual(["first", "second"]);
    expect(inbox.acknowledge(first, [key])).toBe(1);
    expect(inbox.fetch(first).reminders).toEqual([]);
    // The desktop app is not woken. It asks, and has its own receipt.
    for (const device of [second, "desktop:one"])
      expect(inbox.fetch(device).reminders).toEqual([{ id, title: "Call the vet" }]);

    offline = false;
    jest.advanceTimersByTime(15_000);
    await settle();
    expect(pushes).toEqual(["first", "second", "second"]);
    inbox.acknowledge(second, [key]);
    inbox.acknowledge("desktop:one", [key]);

    ledger.reminders.acknowledge(id, Date.now());
    inbox.wake();
    jest.advanceTimersByTime(TAKE_DOWN_DELAY_MS);
    expect(pushes.slice(3).toSorted()).toEqual(["first", "second"]);
    for (const device of [first, second, "desktop:one"])
      expect(inbox.fetch(device)).toMatchObject({ current: [], reminders: [] });

    // A phone that is no longer a recipient is not woken for anything.
    recipients.pop();
    dueReminder(ledger, "Water the plants");
    inbox.wake();
    expect(pushes.slice(5)).toEqual(["first"]);
  });

  test("a new push token or phone is woken for what it has not shown", async () => {
    const ledger = openLedger();
    const pushes: string[] = [];
    const { inbox, recipient } = delivery(ledger, async (token) => void pushes.push(token));
    recipient.token = null;
    errand(ledger).upsertInboxItem(result("one"));
    inbox.wake();
    expect(pushes).toEqual([]);
    recipient.token = "token-2";
    inbox.wake();
    expect(pushes).toEqual(["token-2"]);
    recipient.token = "token-3";
    inbox.wake();
    expect(pushes).toEqual(["token-2", "token-3"]);
  });
});

const TAKEN_DOWN_AFTER_MS = 50;

function start(answerPhoneDecision?: OutboundErrandOrchestrator["answerDecisionCard"]) {
  const ledger = openLedger();
  const device = phone(ledger, "Phone");
  const other = phone(ledger, "Other");
  const pushes: string[] = [];
  const service = createControlService({
    ledger,
    answerPhoneDecision,
    phoneInboxPush: async (token) => void pushes.push(token),
    phoneInboxTakeDownDelayMs: TAKEN_DOWN_AFTER_MS,
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    authenticate(request) {
      const identity = request.headers.get("authorization");
      if (identity === "admin") return true;
      if (identity === device || identity === other) return { kind: "device", deviceId: identity };
      return false;
    },
  });
  cleanups.push(() => service.close());
  const call = (identity: string, path: string, method = "GET", body?: object) =>
    fetch(`http://127.0.0.1:${service.port}${path}`, {
      method,
      headers: { authorization: identity, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
  const setPhones = async (phones: {
    fullLineDeviceId?: string | null;
    outboundCompanionDeviceId?: string | null;
  }) => {
    const current = await (await call("admin", "/v1/settings/phone-line")).json();
    const { revision, hasOwnerPassphrase: _p, updatedAt: _u, ...rest } = current;
    const response = await call("admin", "/v1/settings/phone-line", "PUT", {
      ...rest,
      expectedRevision: revision,
      ...phones,
    });
    expect(response.status).toBe(200);
  };
  const setCompanion = (outboundCompanionDeviceId: string | null) =>
    setPhones({ outboundCompanionDeviceId });
  /** Opens an owner chat and leaves it connected. */
  const openChat = async (identity: string, sessionId: string, opening: object = {}) => {
    const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: { authorization: identity },
    } as unknown as string[]);
    cleanups.push(() => socket.close());
    const ready = Promise.withResolvers<void>();
    socket.addEventListener("message", ({ data }) => {
      const { type } = JSON.parse(String(data));
      if (type === "session") ready.resolve();
      if (type === "error") ready.reject(new Error(String(data)));
    });
    socket.addEventListener("open", () =>
      socket.send(
        JSON.stringify({
          type: "start",
          sessionId,
          provider: "openai",
          owner: identity === "admin" ? "desktop" : "android",
          sessionChannel: "standard",
          ...opening,
        }),
      ),
    );
    await ready.promise;
    return socket;
  };
  return { ledger, service, device, other, pushes, call, setCompanion, setPhones, openChat };
}

const texts = (ledger: Ledger, sessionId: string) =>
  ledger
    .replay(sessionId, 0)
    .events.flatMap((event) => (event.type === "AssistantTurnFinal" ? [event.payload.text] : []));

describe("errand results in the owner's chats", () => {
  test("reach the shared conversation through the phone carrying the line", async () => {
    const { ledger, service, device, other, pushes, call, setPhones, openChat } = start();
    await setPhones({ fullLineDeviceId: other, outboundCompanionDeviceId: device });
    await call(device, "/v1/android/devices/self/handoff-token", "PUT", { token: "companion" });
    const socket = await openChat(other, "line-chat");
    errand(ledger).upsertInboxItem(result("summary"));
    const inbox = Promise.withResolvers<PhoneInboxItem[]>();
    socket.addEventListener("message", ({ data }) => {
      const response = JSON.parse(String(data));
      if (response.type === "phone_inbox.response") inbox.resolve(response.snapshot?.items ?? []);
    });
    socket.send(JSON.stringify({ type: "phone_inbox.request", requestId: "check", action: "get" }));
    expect(await inbox.promise).toContainEqual(expect.objectContaining({ itemId: "summary" }));
    for (const sessionId of ["line-chat", "unknown-origin"])
      expect(
        await service.deliverOwnerChatMessage({
          sessionId,
          text: PRIVATE,
          turnId: `errand-summary:${sessionId}`,
        }),
      ).toMatchObject({ delivered: true, persisted: true, sessionId: "line-chat" });
    expect(texts(ledger, "line-chat")).toEqual([PRIVATE, PRIVATE]);
    await Bun.sleep(0);
    expect(pushes).toEqual(["companion"]);
    expect(ledger.phoneErrands.listInboxItems()).toHaveLength(1);
  });

  test("still fall back to a connected chat", async () => {
    const { ledger, service, other, setPhones, openChat } = start();
    await setPhones({ fullLineDeviceId: other });
    await openChat("admin", "mac-chat");
    await openChat(other, "line-chat");
    const deliver = (turnId: string, sessionId = "line-chat") =>
      service.deliverOwnerChatMessage({ sessionId, text: turnId, turnId });
    expect(await deliver("result", "closed-origin")).toMatchObject({
      delivered: true,
      sessionId: "mac-chat",
    });
    expect(texts(ledger, "line-chat")).toEqual([]);
    expect(texts(ledger, "mac-chat")).toEqual(["result"]);
    // The apps show it by these marks, which keep it out of what she and other clients read back.
    expect(
      ledger.replay("mac-chat", 0).events.find(({ type }) => type === "AssistantTurnFinal"),
    ).toMatchObject({
      eventId: "owner-msg:turn:result",
      source: "system",
      ingestionPolicy: "exclude",
      payload: { displayed: true },
    });
    expect(ledger.sessionChatMessages("mac-chat").messages).toEqual([]);
    expect(await deliver("before")).toMatchObject({ delivered: true, sessionId: "mac-chat" });
  });
});

/** An errand on the line, asked for in a chat on the phone that is now making the call. */
async function onTheLine(
  phones: { companion: boolean },
  terms: Pick<PendingOutboundCallContext, "purchaseId" | "policy"> = {},
) {
  const started = start((reply, current) => errands.answerDecisionCard(reply, current));
  const { ledger, service, device, other, call, setPhones, openChat } = started;
  await setPhones({
    fullLineDeviceId: other,
    outboundCompanionDeviceId: phones.companion ? device : null,
  });
  if (phones.companion)
    await call(device, "/v1/android/devices/self/handoff-token", "PUT", { token: "companion" });
  await openChat(other, "line-chat");
  const heard: string[] = [];
  const plans = new SessionPlanStore(ledger.database);
  const errands = new OutboundErrandOrchestrator({
    store: ledger.phoneErrands,
    schedulerIntervalMs: 0,
    researchSources: {},
    getPhoneLineSettings: () => ({
      ...ledger.phoneLineSettings(),
      ownerPhoneNumbers: ["+34600000111"],
    }),
    deliverOwnerChat: (input) => service.deliverOwnerChatMessage(input),
    reachesOwnerPhone: () => service.reachesPhone(),
    sessionPlans: plans,
    readSessionThreadGeneration: () => 1,
    injectLiveCallContext: ({ brief }) => void heard.push(brief),
    urgentEscalationChatWaitMs: 5,
    phoneLineControl: {
      snapshot: () => ({ connected: true, deviceId: other, callState: null, updatedAt: null }),
      isCellularCallInProgress: () => true,
      onCallStateChange: () => () => {},
      placeCall: async () => ({ ok: true, commandId: "dial", timestamp: inHours(0) }),
    },
  });
  cleanups.push(() => errands.close());
  const line = {
    phoneNumber: "+34900111222",
    personaId: "marta-public",
    personaDisplayName: "Marta",
    voice: "marin",
    targetLanguage: "es-ES",
  } as const;
  const brief = {
    originatingGeneration: 1,
    mandate: { action: "transaction" as const },
    goal: "Book a table",
    venueName: "Taberna",
    ...line,
    orderOrDetails: "Book a table",
    officialBusiness: false,
    clientNameForExternalParty: "Rebecca Clair",
    sourcesConsulted: [],
  };
  ledger.phoneErrands.createErrand({
    errandId: "errand-1",
    originatingSessionId: "line-chat",
    venueName: brief.venueName,
    normalizedPhone: line.phoneNumber,
    goal: brief.goal,
    state: "active",
    brief,
  });
  errands.registerPendingOutboundCall({
    errandId: "errand-1",
    kind: "errand",
    originatingSessionId: "line-chat",
    ...line,
    ...terms,
    brief: {
      ...brief,
      errandId: "errand-1",
      fallbackConstraints: [],
      evidenceSummary: [],
      renderedPrompt: brief.goal,
    },
  });
  errands.claimPendingOutboundCall({
    phoneSessionId: "venue-call",
    dialedNumber: line.phoneNumber,
    callDirection: "outbound",
  });
  const plan = () => JSON.stringify(plans.getPlan("line-chat", 1).items);
  return { ...started, errands, heard, plan };
}
const ask = (errands: OutboundErrandOrchestrator) =>
  errands.handleOwnerEscalation({
    escalationId: "question",
    sessionId: "venue-call",
    summary: PRIVATE,
    question: PRIVATE,
    urgency: "high",
    createdAt: inHours(0),
  });

describe("a question from a call in progress", () => {
  test("wakes the companion phone, whose answer reaches the call", async () => {
    const { ledger, errands, pushes, heard, plan } = await onTheLine({ companion: true });
    expect(await ask(errands)).toMatchObject({ delivered: true, channel: "owner_phone_callback" });
    expect(pushes).toEqual(["companion"]);
    expect(texts(ledger, "line-chat")).toEqual([expect.stringContaining(PRIVATE)]);
    expect(plan()).toContain(PRIVATE);

    const card = ledger.phoneErrands.getPendingDecisionCardForErrand("errand-1")!;
    const answer = await errands.answerDecisionCard({
      cardId: card.cardId,
      revision: card.revision,
      selectedOptionId: "yes",
      clientRequestId: "answer",
    });
    expect(answer.status).toBe("accepted");
    expect(heard).toEqual([expect.stringContaining("Yes, proceed")]);
  });

  test("a notification answers a live errand once and returns the winning answer on retry", async () => {
    const { ledger, errands, heard, device, other, call } = await onTheLine({ companion: true });
    await ask(errands);
    const { cardId, revision } = ledger.phoneErrands.getPendingDecisionCardForErrand("errand-1")!;
    const reply = (who: string, choice: string, version = revision) =>
      call(who, "/v1/android/devices/self/inbox-notifications/reply", "POST", {
        cardId,
        revision: version,
        choice,
        clientRequestId: crypto.randomUUID(),
      });
    expect((await reply(other, "yes")).status).toBe(403);
    expect((await reply(device, "other")).status).toBe(400);
    expect(await (await reply(device, "yes", revision + 1)).json()).toEqual({ status: "stale" });
    expect(heard).toEqual([]);
    expect(await (await reply(device, "yes")).json()).toEqual({
      status: "accepted",
      answer: "yes",
    });
    expect(await (await reply(device, "no")).json()).toEqual({
      status: "already_answered",
      answer: "yes",
    });
    expect(heard).toEqual([expect.stringContaining("Yes, proceed")]);
  });

  test("a phone that still receives alerts can answer after its companion role moves", async () => {
    const { ledger, errands, heard, device, call, setCompanion } = await onTheLine({
      companion: true,
    });
    await ask(errands);
    const path = "/v1/android/devices/self/inbox-notifications";
    expect((await (await call(device, path)).json()).pendingDecisions).toHaveLength(1);
    await setCompanion(null);
    expect((await call(device, path)).status).toBe(200);
    const { cardId, revision } = ledger.phoneErrands.getPendingDecisionCardForErrand("errand-1")!;
    const response = await call(device, path + "/reply", "POST", {
      cardId,
      revision,
      choice: "no",
      clientRequestId: crypto.randomUUID(),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "accepted", answer: "no" });
    expect(heard).toEqual([expect.stringContaining("No, cancel")]);
  });

  const mayBuy: PendingOutboundCallContext["policy"] = { permittedActions: ["purchase"] };
  const price = { totalEur: 45, fees: [], substitutions: [], otherTerms: [] };
  test.each([
    {
      reason: "a purchase proposal",
      terms: {},
      proposal: { action: "purchase" as const, ...price },
    },
    {
      reason: "an errand allowed to buy without a proposal",
      terms: { policy: mayBuy },
      proposal: undefined,
    },
    {
      reason: "a linked purchase without a proposal",
      terms: { purchaseId: "order-1" },
      proposal: undefined,
    },
    ...(["charge", "guarantee"] as const).map((payment) => ({
      reason: "a booking with a " + payment,
      terms: {},
      proposal: { action: "booking" as const, booking: { fits: true, payment }, ...price },
    })),
  ])("$reason opens its card in the app", async ({ terms, proposal }) => {
    const { ledger, errands, heard, device, call } = await onTheLine({ companion: true }, terms);
    await errands.handleOwnerEscalation({
      escalationId: "purchase",
      sessionId: "venue-call",
      summary: PRIVATE,
      question:
        proposal?.action === "booking" ? "Can I reserve it?" : "Shall I order it for 45 euros?",
      urgency: "high",
      createdAt: inHours(0),
      proposal,
    });
    const { cardId, revision } = ledger.phoneErrands.getPendingDecisionCardForErrand("errand-1")!;
    expect(cardId.startsWith("quick_")).toBeFalse();
    expect(
      (
        await call(device, "/v1/android/devices/self/inbox-notifications/reply", "POST", {
          cardId,
          revision,
          choice: "yes",
          clientRequestId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(400);
    expect(heard).toEqual([]);
  });

  test("prefers the open computer chat to the line phone even if the line connected first", async () => {
    const { ledger, errands, openChat } = await onTheLine({ companion: false });
    await openChat("admin", "mac-chat");
    expect(await ask(errands)).toMatchObject({ delivered: true });
    expect(texts(ledger, "line-chat")).toEqual([]);
    expect(texts(ledger, "mac-chat")).toEqual([expect.stringContaining(PRIVATE)]);
  });

  test("reaches the line phone even without a companion", async () => {
    const { ledger, errands, pushes } = await onTheLine({ companion: false });
    expect(await ask(errands)).toMatchObject({ delivered: true });
    expect(texts(ledger, "line-chat")).toEqual([expect.stringContaining(PRIVATE)]);
    expect(pushes).toEqual([]);
    expect(ledger.phoneErrands.getPendingDecisionCardForErrand("errand-1")).toBeDefined();
    expect(errands.queuedOwnerCallbacks()).toHaveLength(1);
  });
});

/** Taking a notification down waits a moment for others. */
async function waitForPushes(pushes: readonly unknown[], count: number) {
  await until(() => pushes.length >= count, `push ${count}`);
  expect(pushes).toHaveLength(count);
}

const json = async (response: Promise<Response>) => (await response).json();

describe("alerts on the iPad and the desktop app", () => {
  const ALERTS = "/v1/alerts";
  const desktop = `${ALERTS}?desktop=${crypto.randomUUID()}`;
  const acknowledge = (path: string) => path.replace(ALERTS, `${ALERTS}/ack`);

  test("a due reminder reaches both once, and done on one takes it down on the other", async () => {
    using timers = stoppedClock();
    const { ledger, other: iPad, pushes, call } = start();
    const dueAt = new Date(Date.now() + 300).toISOString();
    const { reminder } = await json(
      call(iPad, "/v1/reminders", "POST", {
        title: "Call the vet",
        dueAt,
        timezone: "Europe/Madrid",
        clientRequestId: "vet",
      }),
    );
    const scheduled = [{ reminderId: reminder.id, title: "Call the vet", dueAt }];
    expect(await json(call(iPad, ALERTS))).toMatchObject({ due: [], reminders: [], scheduled });
    await timers.pass(300);
    await until(() => ledger.reminders.unacknowledged().length, "the reminder to be due");
    const [{ id }] = ledger.reminders.unacknowledged() as unknown as [{ id: string }];
    for (const [identity, path] of [
      [iPad, ALERTS],
      ["admin", desktop],
    ] as const) {
      expect(await json(call(identity, path))).toMatchObject({
        reminders: [{ id, title: "Call the vet" }],
        due: [{ id, ...scheduled[0] }],
        scheduled: [],
      });
      const receipt = { keys: [`reminder:${id}`] };
      expect((await call(identity, acknowledge(path), "POST", receipt)).status).toBe(204);
      expect((await json(call(identity, path))).reminders).toEqual([]);
    }
    expect((await call(iPad, `/v1/reminder-items/${id}/ack`, "POST")).status).toBe(204);
    expect((await json(call("admin", desktop))).current).toEqual([]);
    // Neither has a push token, and neither may look as if it was in use.
    expect(pushes).toEqual([]);
  });

  test("refuses the phone line, a revoked iPad and a desktop app that does not name itself", async () => {
    const { ledger, device, other: iPad, call, setPhones } = start();
    await setPhones({ fullLineDeviceId: device });
    dueReminder(ledger, PRIVATE);
    for (const [method, path] of [
      ["GET", ALERTS],
      ["POST", `${ALERTS}/ack`],
    ] as const) {
      const refused = await call(
        device,
        path,
        method,
        method === "POST" ? { keys: ["x"] } : undefined,
      );
      expect(refused.status).toBe(403);
      expect(await refused.text()).not.toContain(PRIVATE);
    }
    expect((await call("admin", ALERTS)).status).toBe(400);
    expect((await call("admin", `${ALERTS}?desktop=mine`)).status).toBe(400);
    expect((await call("stranger", desktop)).status).toBe(401);
    // An enrolled phone that is not the companion still gets nothing where the Android app asks.
    expect((await call(iPad, "/v1/android/devices/self/inbox-notifications")).status).toBe(403);
    expect((await call(iPad, ALERTS)).status).toBe(200);
    ledger.revokeAndroidDevice(iPad);
    expect((await call(iPad, ALERTS)).status).toBe(403);
  });
});

describe("a device that needs the owner", () => {
  const REPORT = "/v1/phone-inbox/device-health";
  const desktop = `/v1/alerts?desktop=${crypto.randomUUID()}`;

  test("a report reaches the owner once, and goes when it is settled", async () => {
    const { ledger, other: iPad, call } = start();
    const alert = {
      title: "Overseer on Skadi cannot be renewed",
      summary: "Sign into your Apple account in Xcode.",
      expiresAt: inHours(48),
    };
    const report = (body: object, identity = "admin") =>
      call(identity, REPORT, "POST", { key: "ipad-renewal:account", ...body });
    const items = () => ledger.phoneErrands.getInboxSnapshot().items;

    expect((await report({ alert }, iPad)).status).toBe(403);
    expect((await report({ alert: { title: "Only a title" } })).status).toBe(400);
    expect((await report({ alert })).status).toBe(200);
    expect(items()).toMatchObject([
      { kind: "device_health", priority: "high", state: "unread", ...alert },
    ]);
    const [{ itemId }] = items() as [PhoneInboxItem];
    expect((await json(call("admin", desktop))).items).toEqual([
      expect.objectContaining({ itemId }),
    ]);

    // Saying it again is not a second alert.
    await report({ alert });
    expect(items()).toMatchObject([{ itemId }]);

    expect((await report({ alert: null })).status).toBe(200);
    expect(items()).toEqual([]);
    expect((await json(call("admin", desktop))).current).toEqual([]);
  });

  test.each(WITHOUT_VOICE)("a report comes and goes with %s", async (_, without) => {
    const { ledger, call } = start();
    ledger.database.run(without);
    const report = (alert: object | null) =>
      call("admin", REPORT, "POST", { key: "ipad-renewal:account", alert });
    const items = () => ledger.phoneErrands.getInboxSnapshot().items;

    const alert = { title: "Not renewed", summary: "Sign in.", expiresAt: inHours(48) };
    expect((await report(alert)).status).toBe(200);
    expect(items()).toMatchObject([
      { ...alert, lockScreenSummary: "A device needs your attention." },
    ]);
    expect((await report(null)).status).toBe(200);
    expect(items()).toEqual([]);
  });
});

describe("what a notification says", () => {
  const NOTIFICATIONS = "/v1/android/devices/self/inbox-notifications";
  type Alerts = {
    items: { itemId: string; alert?: InboxAlert }[];
    pendingDecisions: { alert?: InboxAlert }[];
  };
  const said = ({ items, pendingDecisions }: Alerts): Record<string, InboxAlert | undefined> =>
    Object.fromEntries([
      ...items.map(({ itemId, alert }) => [itemId, alert]),
      ...pendingDecisions.map(({ alert }) => ["question", alert]),
    ]);

  /** A phone whose owner chats with Marta, and what waits for them there. */
  async function waiting() {
    const { ledger, device, call, setCompanion, openChat } = start();
    const { revision } = ledger.defaultSettings();
    ledger.updateDefaultSettings(revision, { ...DEFAULT_VOICE_SETTINGS, persona_id: "marta" });
    await setCompanion(device);
    await openChat(device, "owner-1");
    const store = errand(ledger);
    const save = (itemId: string, overrides: Partial<PhoneInboxItem>) =>
      store.upsertInboxItem(
        result(itemId, { errandId: undefined, title: "Limones", ...overrides }),
      );
    const readOn = async (extra: object) => {
      const socket = await openChat(device, "owner-1", {
        type: "resume",
        afterSequence: 0,
        ...extra,
      });
      const answer = Promise.withResolvers<Alerts>();
      socket.addEventListener("message", ({ data }) => {
        const message = JSON.parse(String(data));
        if (message.type === "phone_inbox.response") answer.resolve(message.snapshot);
      });
      socket.send(JSON.stringify({ type: "phone_inbox.request", requestId: "a", action: "get" }));
      return answer.promise;
    };
    return {
      save,
      ledger,
      /** Whatever is due, on whichever device the owner is. */
      due: () => withAlerts(ledger, delivery(ledger, async () => {}).inbox.fetch("any")),
      closed: async (): Promise<Alerts> => (await call(device, NOTIFICATIONS)).json(),
      desktop: async (): Promise<Alerts> =>
        (await call("admin", `/v1/alerts?desktop=${crypto.randomUUID()}`)).json(),
      open: () => readOn({ inboxAlerts: 1 }),
      openOlder: () => readOn({}),
    };
  }

  test("is who wrote and what, on a closed and an open phone and on the desktop", async () => {
    const { save, ledger, due, closed, desktop, open, openOlder } = await waiting();
    save("message", {
      kind: "job_result",
      summary: "Ya hay **limones**, en [La Pepa](https://pepa.example/).\n\n- 2 kg\n- 3 €",
      deepLink: assistantMessageLink("message", 9),
    });
    save("job", {
      kind: "job_result",
      summary: "| Sitio | Precio |\n|---|---|\n| **La Pepa** | 3 € |",
      job: { status: "finished", eventSequence: 4 },
    });
    save("failed", {
      kind: "job_result",
      summary: "Puede que no haya llegado.",
      job: { status: "failed" },
    });
    save("errand", {
      errandId: "errand-1",
      title: "Óptica Sur — Confirmado",
      summary: "Las gafas están listas.",
    });
    // Nobody wrote it in Markdown.
    save("whatsapp", {
      kind: "whatsapp",
      sessionId: undefined,
      title: "WhatsApp · Mira",
      summary: "Llego a las *ocho*",
    });
    ledger.phoneErrands.createDecisionCard({
      errandId: "errand-1",
      sessionId: "owner-1",
      title: "Decisión para Óptica Sur",
      question: "¿Te va bien a las nueve?",
      lockScreenPrompt: "Una decisión",
      allowFreeText: false,
      urgency: "high",
      options: [{ id: "yes", label: "Sí", kind: "yes" }],
    });
    const all = {
      message: { title: "Marta", text: "Ya hay limones, en La Pepa.\n\n• 2 kg\n• 3 €" },
      job: { title: "Marta", text: "Sitio · Precio\nLa Pepa · 3 €" },
      failed: { title: "Marta", text: "Limones\nPuede que no haya llegado." },
      errand: { title: "Marta", text: "Óptica Sur — Confirmado\nLas gafas están listas." },
      whatsapp: { title: "WhatsApp · Mira", text: "Llego a las *ocho*" },
      question: { title: "Marta", text: "¿Te va bien a las nueve?" },
    };
    expect(said(due())).toEqual(all);
    // Those of jobs go to one device at a time.
    const { errand: outcome, whatsapp, question } = all;
    expect(said(await closed())).toEqual({ errand: outcome, whatsapp, question });
    expect(said(await desktop())).toEqual({ errand: outcome, whatsapp, question });

    save("quiet", { priority: "normal" });
    const snapshot = await open();
    expect(said(snapshot)).toEqual({ ...all, quiet: undefined });
    expect(phoneInboxSnapshotSchema.parse(snapshot).items).toHaveLength(6);
    // One that does not ask for it would reject the whole inbox.
    expect(JSON.stringify(await openOlder())).not.toContain('"alert"');
  });

  test("ends between two words where Android would cut it, and the inbox keeps all of it", async () => {
    const { save, ledger, due } = await waiting();
    const summary = "palabra ".repeat(2_000).trim();
    save("long", { kind: "job_result", summary });
    const { text } = due().items[0]!.alert!;
    expect(text).toEndWith("palabra palabra…");
    expect(text.length).toBeWithin(1_010, 1_025);
    expect(ledger.phoneErrands.inboxItem("long")!.summary).toBe(summary);
  });

  test("names the message if there is nothing in it to read", async () => {
    const { save, due } = await waiting();
    save("photo", { kind: "job_result", title: "Marta te ha escrito.", summary: "![](foto.png)" });
    expect(said(due())).toEqual({
      photo: { title: "Marta", text: "Marta te ha escrito." },
    });
  });
});

describe("phone inbox notification requests", () => {
  const NOTIFICATIONS = "/v1/android/devices/self/inbox-notifications";
  const TOKEN = "/v1/android/devices/self/handoff-token";

  test("a WhatsApp message that was not sent reaches the closed phone, and an incoming one does not", async () => {
    const { ledger, device, pushes, call, setCompanion } = start();
    await call(device, TOKEN, "PUT", { token: "token-1" });
    await setCompanion(device);
    const asked = async () => (await call(device, NOTIFICATIONS)).json();

    const time = new Date().toISOString();
    recordWhatsApp(ledger, { key: "incoming", time, title: "Mira", summary: "Hello" }, false);
    await Bun.sleep(0);
    expect(pushes).toEqual([]);
    expect(await asked()).toMatchObject({ current: [], items: [] });

    const failure = whatsappFailure("draft", time);
    recordWhatsApp(ledger, failure, true);
    await Bun.sleep(0);
    expect(pushes).toEqual(["token-1"]);
    const { title, summary: text } = failure;
    const key = `item:${failure.key}`;
    expect(await asked()).toMatchObject({
      current: [key],
      items: [{ itemId: failure.key, kind: "whatsapp", alert: { title, text } }],
    });

    await call(device, `${NOTIFICATIONS}/ack`, "POST", { keys: [key] });
    expect(await asked()).toMatchObject({ current: [key], items: [] });
    ledger.phoneErrands.markInboxItemReviewed(failure.key, "read");
    expect(await asked()).toMatchObject({ current: [], items: [] });
  });

  test("a saved result wakes the companion phone, which fetches and reports it", async () => {
    const { ledger, service, device, other, pushes, call, setCompanion } = start();
    errand(ledger).upsertInboxItem(result("before"));
    await call(device, TOKEN, "PUT", { token: "token-1" });
    expect(pushes).toEqual([]);
    expect(service.reachesPhone()).toBeFalse();
    await setCompanion(device);
    expect(service.reachesPhone()).toBeTrue();
    expect(pushes).toEqual(["token-1"]);

    errand(ledger).upsertInboxItem(result("after"));
    await Bun.sleep(0);
    expect(pushes).toEqual(["token-1", "token-1"]);
    // Registering the same token again, as each app start does, is not news.
    await call(device, TOKEN, "PUT", { token: "token-1" });
    expect(pushes).toHaveLength(2);

    for (const identity of [other, "admin"]) {
      expect((await call(identity, NOTIFICATIONS)).status).toBe(403);
      expect(
        (await call(identity, `${NOTIFICATIONS}/ack`, "POST", { keys: ["item:after"] })).status,
      ).toBe(403);
    }
    expect((await call("stranger", NOTIFICATIONS)).status).toBe(401);

    const pending = await (await call(device, NOTIFICATIONS)).json();
    expect(itemIds(pending).toSorted()).toEqual(["after", "before"]);
    for (const body of [{}, { keys: [] }, { keys: ["item:after"], delivered: true }])
      expect((await call(device, `${NOTIFICATIONS}/ack`, "POST", body)).status).toBe(400);
    expect(
      (await call(device, `${NOTIFICATIONS}/ack`, "POST", { keys: ["item:after"] })).status,
    ).toBe(204);
    expect(itemIds(await (await call(device, NOTIFICATIONS)).json())).toEqual(["before"]);
  });

  test("a reminder wakes the companion phone when it is due and again once it is done", async () => {
    using timers = stoppedClock();
    const { ledger, device, pushes, call, setCompanion } = start();
    await call(device, TOKEN, "PUT", { token: "token-1" });
    await setCompanion(device);
    const created = await call("admin", "/v1/reminders", "POST", {
      title: "Call the vet",
      dueAt: new Date(Date.now() + 400).toISOString(),
      timezone: "Europe/Madrid",
      clientRequestId: "vet",
    });
    expect(created.status).toBe(201);
    expect(pushes).toEqual([]);
    await timers.pass(400);
    await until(() => pushes.length, "the first push");
    expect(pushes).toEqual(["token-1"]);
    const { reminders } = await (await call(device, NOTIFICATIONS)).json();
    expect(reminders).toEqual([{ id: expect.any(String), title: "Call the vet" }]);
    const [{ id }] = reminders;
    await call(device, `${NOTIFICATIONS}/ack`, "POST", { keys: [`reminder:${id}`] });
    expect((await (await call(device, NOTIFICATIONS)).json()).reminders).toEqual([]);

    expect((await call("admin", `/v1/reminder-items/${id}/ack`, "POST")).status).toBe(204);
    await timers.pass(TAKEN_DOWN_AFTER_MS);
    await waitForPushes(pushes, 2);
    expect((await (await call(device, NOTIFICATIONS)).json()).current).toEqual([]);
    expect(ledger.reminders.unacknowledged()).toEqual([]);
  });

  test("takes down a reminder that was marked done while the phone was posting it", async () => {
    using timers = stoppedClock();
    const { device, pushes, call, setCompanion } = start();
    await call(device, TOKEN, "PUT", { token: "token-1" });
    await setCompanion(device);
    await call("admin", "/v1/reminders", "POST", {
      title: "Call the vet",
      dueAt: new Date(Date.now() + 100).toISOString(),
      timezone: "Europe/Madrid",
      clientRequestId: "vet",
    });
    await timers.pass(100);
    await until(() => pushes.length, "the first push");
    const [{ id }] = (await (await call(device, NOTIFICATIONS)).json()).reminders;
    expect((await call("admin", `/v1/reminder-items/${id}/ack`, "POST")).status).toBe(204);
    expect(pushes).toHaveLength(1);
    await call(device, `${NOTIFICATIONS}/ack`, "POST", { keys: [`reminder:${id}`] });
    await timers.pass(TAKEN_DOWN_AFTER_MS);
    await waitForPushes(pushes, 2);
    expect((await (await call(device, NOTIFICATIONS)).json()).current).toEqual([]);
    // Nothing is left to take down.
    await call(device, `${NOTIFICATIONS}/ack`, "POST", { keys: [] });
    expect(pushes).toHaveLength(2);
  });

  test("wakes the phone when a shown entry is settled in any other way than answering it", async () => {
    const { ledger, device, pushes, call, setCompanion } = start();
    await call(device, TOKEN, "PUT", { token: "token-1" });
    await setCompanion(device);
    const settledBy = {
      reading: () => ledger.phoneErrands.markInboxItemReviewed("one", "read"),
      deleting: () => ledger.phoneErrands.removeInboxItem("one"),
      "cancelling the errand": () =>
        ledger.phoneErrands.updateErrand("errand-1", { state: "cancelled" }),
      "calling another venue": () =>
        ledger.phoneErrands.updateErrand("errand-1", { normalizedPhone: "+34900111333" }),
      "deleting the conversation": () => ledger.phoneErrands.purgeSession("owner-1"),
    };
    for (const [how, change] of Object.entries(settledBy)) {
      errand(ledger);
      ledger.phoneErrands.updateErrand("errand-1", { state: "active" });
      const other = result(`keep-${how}`, {
        kind: "job_result",
        errandId: undefined,
        sessionId: "owner-2",
        job: { status: "finished" },
      });
      ledger.phoneErrands.upsertInboxItem(other);
      const card = decision(ledger);
      errand(ledger).upsertInboxItem(result("one"));
      await Bun.sleep(0);
      const shown = ["item:one", `card:${card.cardId}:${card.revision}`, `item:${other.itemId}`];
      await call(device, `${NOTIFICATIONS}/ack`, "POST", { keys: shown });
      const before = pushes.length;

      change();
      await waitForPushes(pushes, before + 1);
      const { current } = await (await call(device, NOTIFICATIONS)).json();
      expect(shown.filter((key) => !current.includes(key))).not.toEqual([]);
      // What still waits for the owner stays.
      expect(current).toContain(`item:${other.itemId}`);
      ledger.phoneErrands.removeInboxItem("one");
      ledger.phoneErrands.updateErrand("errand-1", { state: "cancelled" });
      await Bun.sleep(0);
      await call(device, NOTIFICATIONS);
    }
  });

  test("the phone that carries the assistant's line cannot read or clear a reminder", async () => {
    const { ledger, device, call } = start();
    await call("admin", "/v1/reminders", "POST", {
      title: "Call the vet",
      dueAt: new Date(Date.now() + 60_000).toISOString(),
      timezone: "Europe/Madrid",
      clientRequestId: "vet",
    });
    expect((await call(device, "/v1/reminders")).status).toBe(200);
    const settings = await (await call("admin", "/v1/settings/phone-line")).json();
    const { revision, hasOwnerPassphrase: _, updatedAt: __, ...rest } = settings;
    const saved = await call("admin", "/v1/settings/phone-line", "PUT", {
      ...rest,
      expectedRevision: revision,
      fullLineDeviceId: device,
    });
    expect(saved.status).toBe(200);
    const refused = await call(device, "/v1/reminders");
    expect(refused.status).toBe(403);
    expect(await refused.text()).not.toContain("vet");
    const { id } = ledger.reminders.scheduled()[0]!;
    expect((await call(device, `/v1/reminder-items/${id}/ack`, "POST")).status).toBe(403);
  });

  test("a phone that stops being the companion loses access at once", async () => {
    const { device, call, setCompanion } = start();
    await setCompanion(device);
    expect((await call(device, NOTIFICATIONS)).status).toBe(200);
    await setCompanion(null);
    expect((await call(device, NOTIFICATIONS)).status).toBe(403);
  });
});

test("a push holds an opaque ID only, and only one that alerts the owner is urgent", async () => {
  const auth = spyOn(GoogleAuth.prototype, "getAccessToken").mockResolvedValue("access");
  const transport = spyOn(globalThis, "fetch").mockImplementation((async () =>
    Response.json({ name: "sent" })) as unknown as typeof fetch);
  cleanups.push(
    () => auth.mockRestore(),
    () => transport.mockRestore(),
  );
  const push = fcmPhoneInboxPush("test-project");
  for (const urgent of [true, false])
    await push("test-token", "opaque-id", { ttlSeconds: 3600, urgent });
  const [url] = transport.mock.calls[0]!;
  expect(url).toBe("https://fcm.googleapis.com/v1/projects/test-project/messages:send");
  const message = { token: "test-token", data: { phoneInbox: "opaque-id" } };
  expect(transport.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).message)).toEqual([
    // Firebase holds back collapsible messages after a burst of them.
    { ...message, android: { priority: "HIGH", ttl: "3600s" } },
    { ...message, android: { priority: "NORMAL", ttl: "3600s", collapse_key: "phone-inbox" } },
  ]);
  const refresh = fcmPhoneRefresh("test-project");
  for (const kind of ["calendar", "location"] as const) {
    await refresh("test-token", kind);
    const key = kind === "calendar" ? "phoneCalendar" : "phoneLocation";
    expect(JSON.parse(String(transport.mock.calls.at(-1)![1]?.body)).message).toEqual({
      token: "test-token",
      data: { [key]: expect.stringMatching(/^[a-f0-9-]{36}$/) },
      android: { priority: "NORMAL", ttl: "15s", collapse_key: key },
    });
  }
  // Somebody waits for days that only the phone has, so this one wakes it.
  await refresh("test-token", "calendar", true);
  expect(JSON.parse(String(transport.mock.calls.at(-1)![1]?.body)).message).toEqual({
    token: "test-token",
    data: { phoneCalendar: expect.stringMatching(/^[a-f0-9-]{36}$/) },
    android: { priority: "HIGH", ttl: "15s" },
  });
  await fcmPhoneTexts("test-project")("test-token");
  expect(JSON.parse(String(transport.mock.calls.at(-1)![1]?.body)).message).toEqual({
    token: "test-token",
    data: { phoneTexts: expect.stringMatching(/^[a-f0-9-]{36}$/) },
    android: { priority: "HIGH", ttl: "15s" },
  });
  transport.mockResolvedValue(new Response(null, { status: 503 }));
  await expect(push("test-token", "opaque-id", { ttlSeconds: 3600, urgent: true })).rejects.toThrow(
    "HTTP 503",
  );
});
