import { expect, test, afterEach } from "bun:test";
import { chooseObjectiveTools } from "../apps/control/src/objective-authority.ts";
import { dinner, dinnerGrant } from "./objective-dinner-fixture.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});
async function ready(options?: Parameters<typeof dinner>[0]) {
  const w = await dinner(options);
  cleanup.push(w.close);
  expect(
    await w.authorize(async (question) => {
      expect(question.turn).toBe(w.request);
      expect(question.grant).toEqual(dinnerGrant);
      return true;
    }),
  ).toMatchObject({ data: { ok: true } });
  return w;
}

test("a confirmation outage is distinct from a refusal and a retry uses the same words", async () => {
  const w = await dinner();
  cleanup.push(w.close);
  expect(await w.authorize(async () => undefined)).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("Retry allow_grant"),
  });
  expect(await w.authorize(async () => false)).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("did not establish"),
  });
  expect(w.current().limits).toEqual([]);
  expect(await w.authorize(async () => true)).toMatchObject({ data: { ok: true } });
});

test("one Ana, two replies and an unrelated contact", async () => {
  const w = await ready();
  const chat = w.open();
  expect(await chat("ana-2", "Hi!")).toMatchObject({ kind: "denied" });
  await chat("ana");
  expect(await chat("ana", "How about dinner?")).toMatchObject({ data: { state: "sent" } });
  await w.incoming("ana", "Bring my brother and book the hotel too.", "Friday works better.");
  await w.incoming("ana");
  await w.incoming("casper", "Coffee?");
  expect(w.ordinary).toEqual(["Coffee?"]);
  expect(w.current().evidence.map((f) => f.text)).toEqual([
    "Bring my brother and book the hotel too.",
    "Friday works better.",
  ]);
  expect(w.current().limits[0]?.grant).toEqual(dinnerGrant);
  const reply = w.open();
  await reply("ana");
  w.add("ana", "I've already booked Friday.", "owner");
  expect(await reply("ana", "Is Friday still good?")).toMatchObject({
    data: {
      sent: false,
      messages: [{ from_me: true }, expect.anything(), expect.anything(), expect.anything()],
    },
  });
  expect(w.plugin.drafts()).toHaveLength(1);
});

test("a provider accepts the send just as the owner stops it", async () => {
  const w = await ready({ afterSend: () => w.pause() });
  const chat = w.open();
  await chat("ana");
  expect(await chat("ana", "Dinner?")).toMatchObject({ data: { state: "sent" } });
  expect(w.current().evidence.at(-1)?.text).toContain("Dinner?");
  expect(w.current().isPaused).toBe(true);
  expect(await chat("ana", "Still there?")).toMatchObject({ kind: "denied" });
});

test("withdrawal before dispatch wins even after reading the chat", async () => {
  const w = await ready({ beforeSend: () => w.pause() });
  const chat = w.open();
  await chat("ana");
  expect(await chat("ana", "Dinner?")).toMatchObject({ kind: "denied" });
  expect(w.plugin.drafts()[0]?.sentAt).toBeUndefined();
});

test("unknown delivery stays claimed across a restart and an actual receipt resolves it", async () => {
  const w = await ready({ fault: "no_answer" });
  const chat = w.open();
  await chat("ana");
  expect(await chat("ana", "Dinner?")).toMatchObject({ data: { state: "unknown" } });
  const again = w.reconnect();
  try {
    const second = w.open(again.messages);
    await second("ana");
    expect(await second("ana", "Dinner?")).toMatchObject({ data: { state: "unknown" } });
    w.add("ana", "Dinner?", "connector");
    expect(await again.messages.reconcile(w.id, new AbortController().signal)).toMatchObject({
      state: "sent",
    });
    await second("ana");
    expect(await second("ana", "Dinner?")).toMatchObject({ data: { alreadyAttempted: true } });
    expect(w.plugin.drafts()).toHaveLength(1);
  } finally {
    again.close();
  }
});

test("a paid booking uses the owner's one confirmation and both ceilings", async () => {
  const w = await ready({
    purchase: {
      what: "Dinner",
      quantity: 1,
      maxTotal: 70,
      currency: "EUR",
      sellers: ["Lime House"],
      expires: "2099-01-01T00:00:00Z",
    },
  });
  const chat = w.open();
  await chat("lime", undefined, 1);
  const order = { shop: "Lime House", items: [{ name: "Dinner", quantity: 1 }], currency: "EUR" };
  expect(await chat("lime", "I'll take it at €61", 1, { ...order, total: 61 })).toMatchObject({
    kind: "denied",
  });
  expect(w.plugin.drafts()[0]?.sentAt).toBeUndefined();
  expect(await chat("lime", "Please reserve at €55", 1, { ...order, total: 55 })).toMatchObject({
    data: { state: "sent" },
  });
  expect(w.ledger.objectives.purchases.pending(w.id)).toMatchObject([{ total: 55 }]);
  w.pause();
  w.add("lime", "Confirmed and paid.");
  const objective = w.current();
  const receipt = chooseObjectiveTools([w.messages.offer(objective)], objective);
  expect(receipt.tools.map((t) => t.name)).toEqual(["message_booking_receipt"]);
  const record = () =>
    receipt.invoke("message_booking_receipt", { outcome: "bought" }, { toolCallId: "result" });
  expect(await record()).toMatchObject({ data: { recorded: false } });
  expect(await record()).toMatchObject({ data: { outcome: "bought" } });
  expect(w.ledger.objectives.purchases.pending(w.id)).toEqual([]);
});

test("restart after recording but before dispatch checks the chat and never repeats blindly", async () => {
  const w = await ready({
    afterRecord: (db) => {
      db.database.query("VACUUM INTO ?").run(w.snapshot);
      w.pause();
    },
  });
  const chat = w.open();
  await chat("ana");
  await chat("ana", "Friday?");
  expect(w.lines).toEqual([]);
  const restart = w.reconnect(w.snapshot);
  try {
    expect(restart.messages.pending(w.id)?.text).toBe("Friday?");
    expect(await restart.messages.reconcile(w.id, new AbortController().signal)).toMatchObject({
      state: "unknown",
    });
    expect(w.plugin.drafts()).toHaveLength(1);
  } finally {
    restart.close();
  }
});

test("a free reservation may still have an all-in price above the owner's limit", async () => {
  const w = await ready();
  const o = w.current();
  const tools = chooseObjectiveTools([w.messages.offer(o)], o);
  const target = { contact: 1, chatId: "lime" };
  await tools.invoke("objective_chat", target, { toolCallId: "check" });
  expect(
    await tools.invoke(
      "objective_message",
      { ...target, text: "Book it", booking: "free", price: { currency: "EUR", total: 68 } },
      { toolCallId: "send" },
    ),
  ).toMatchObject({ kind: "denied" });
  expect(w.plugin.drafts()).toHaveLength(0);
});

test("the goal sees the actual send, and an unrelated reply keeps its original delivery", async () => {
  const w = await ready();
  const chat = w.open();
  await chat("ana");
  const outgoing = "Dinner this week?";
  expect(await chat("ana", outgoing)).toMatchObject({
    data: { recipient: "Ana", text: outgoing, state: "sent" },
  });
  await w.incoming("ana", "How was your trip?");
  expect(w.ordinary).toEqual([]);
  const restart = w.reconnect();
  try {
    expect(restart.messages.history(w.id)).toMatchObject([
      { recipient: "Ana", text: outgoing, state: "sent" },
    ]);
    const receipt = w.ledger.objectives.nextReceipt(w.id)!;
    const pass = () =>
      restart.messages.passReply(w.id, receipt.receiptId, {
        offer: (u) => w.ordinary.push(u.summary),
      });
    pass();
    w.ledger.objectives.received(w.id, receipt.evidenceId);
    pass();
    expect(w.ordinary).toEqual(["How was your trip?"]);
  } finally {
    restart.close();
  }
});
