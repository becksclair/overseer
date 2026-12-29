import { ObjectiveWakes } from "../apps/control/src/objective-wakes.ts";
import { currentOwner } from "../apps/control/src/routine-transcripts.ts";
import { ObjectiveMessages } from "../apps/control/src/objective-messages.ts";
import { expect, test, afterEach, setSystemTime, spyOn } from "bun:test";
import {
  createT3OperatorRuntime,
  FakeOperator,
  managerFor,
} from "../apps/control/src/runtime-fixture.ts";
import { brainObjectiveRunner } from "../apps/control/src/objective-runner.ts";
import { exchange, excludeTask } from "../apps/control/src/main-conversation-fixture.ts";
import { ObjectiveTool } from "../apps/control/src/objective-tool.ts";
import { chooseObjectiveTools } from "../apps/control/src/objective-authority.ts";
import { dinner, dinnerGrant } from "./objective-dinner-fixture.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});
async function ready(options?: Parameters<typeof dinner>[0]) {
  const w = await dinner(options);
  cleanup.push(w.close);
  expect(await w.authorize()).toMatchObject({ data: { ok: true } });
  const limit = w.current().limits.find((item) => item.grant)!;
  expect(limit.grant).toEqual(options?.grant ?? dinnerGrant);
  expect(w.ledger.objectives.origin({ origin: limit.from[0]! })?.text).toBe(w.request);
  return w;
}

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

test("forgetting an unrelated turn leaves a pending send verifiable without its words", async () => {
  const w = await ready({ fault: "no_answer" });
  const chat = w.open();
  const sessionId = w.current().origin!.sessionId;
  const id = exchange(w.ledger, sessionId, "Wind on the coast?", "Yes.");
  w.ledger.objectives.readDialogue(w.id, [{ sessionId, id }]);
  await chat("ana");
  const text = "Meet near the coast?";
  expect(await chat("ana", text)).toMatchObject({ data: { state: "unknown" } });
  excludeTask(w.ledger, sessionId, id);
  expect(w.messages.history(w.id)).toMatchObject([{ state: "checking", text: "" }]);
  w.add("ana", text, "connector");
  Object.assign(w.add("ana", "", "connector"), { kind: "image", text: undefined });
  const restart = w.reconnect();
  try {
    expect(await restart.messages.reconcile(w.id, new AbortController().signal)).toMatchObject({
      state: "sent",
      text: "",
    });
    const again = w.open(restart.messages);
    await again("ana");
    expect(await again("ana", text)).toMatchObject({ data: { alreadyAttempted: true } });
    expect(w.plugin.drafts()).toHaveLength(1);
  } finally {
    restart.close();
  }
});

test("a late failure after forgetting context reports the failure without a missing name", async () => {
  const w = await ready();
  const sessionId = w.current().origin!.sessionId;
  const id = exchange(w.ledger, sessionId, "Wind on the coast?", "Yes.");
  w.ledger.objectives.readDialogue(w.id, [{ sessionId, id }]);
  const chat = w.open();
  await chat("ana");
  await chat("ana", "How about dinner?");
  const { proposal } = w.ledger.database
    .query<{ proposal: string }, []>("SELECT proposal FROM objective_messages")
    .get()!;
  excludeTask(w.ledger, sessionId, id);
  expect(w.messages.failed(proposal)).toBe(true);
  expect(w.current().evidence.at(-1)?.text).toBe("WhatsApp could not deliver the message.");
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
      expires: "2099-01-01T00:00:00.000Z",
    },
  });
  const chat = w.open();
  await chat("lime", undefined, 1);
  const order = { shop: "Lime House", items: [{ name: "Dinner", quantity: 1 }], currency: "EUR" };
  expect(await chat("lime", "I'll take it at €61", 1, { ...order, total: 61 })).toMatchObject({
    kind: "denied",
    reason: "Nothing sent. This order falls outside the owner's grant for the objective.",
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
      restart.messages.replies.pass(w.id, receipt.receiptId, {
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

test("an informed request can authorize a different order with a new grant", async () => {
  const terms = {
    what: "Dinner",
    quantity: 1,
    maxTotal: 60,
    currency: "EUR",
    sellers: ["Lime House"],
    expires: "2099-01-01T00:00:00.000Z",
  };
  const w = await ready({ purchase: terms });
  const { purchases } = w.ledger.objectives;
  const prior = purchases.claim(
    w.current(),
    { shop: "Lime House", items: [{ name: "Dinner", quantity: 1 }], currency: "EUR", total: 44 },
    new AbortController().signal,
  );
  if (prior.kind !== "claimed") throw new Error(prior.kind);
  purchases.settle(w.id, prior.attempt, "bought");
  const sessionId = "owner";
  const turn = {
    sessionId,
    id: exchange(
      w.ledger,
      sessionId,
      "I know the first dinner was paid. Book and pay for a second dinner on the same terms with Ana.",
      "All right.",
    ),
  };
  const tool = new ObjectiveTool(
    w.ledger,
    { sessionId, lane: "work" },
    () => turn,
    () => false,
  );
  const grant = (anotherOrder: boolean) =>
    tool.invoke(
      {
        request: {
          action: "allow_grant",
          id: w.id,
          expectedRevision: w.current().revision,
          grant: dinnerGrant,
          terms,
          anotherOrder,
          next: { kind: "wake" },
        },
      },
      [],
      false,
    );
  expect(await grant(false)).toMatchObject({ data: { ok: false } });
  expect(await grant(true)).toMatchObject({ data: { ok: true } });
  expect(w.ledger.objectives.grants.current(w.id)?.terms).toEqual(dinnerGrant);
  expect(purchases.permission(w.current())?.terms).toEqual(terms);
});

async function shared() {
  const w = await ready();
  const first = w.open();
  await first("ana");
  await first("ana", "What day for dinner?");
  const { objectives } = w.ledger;
  const sessionId = "owner";
  const turn = {
    sessionId,
    id: exchange(w.ledger, sessionId, "Also ask Ana about my keys.", "I'll ask her."),
  };
  const by = { by: "kate" as const, turn, sources: [] };
  const created = objectives.create(
    { title: "Keys", goal: "Find my keys", seenOpen: [w.id], next: { kind: "wake" } },
    by,
  );
  if (!created.ok) throw new Error(created.reason);
  const keys = objectives.allowGrant(
    created.objective.id,
    {
      grant: { ...dinnerGrant, what: "Ask Ana about keys" },
      expectedRevision: created.objective.revision,
    },
    by,
  );
  if (!keys.ok) throw new Error(keys.reason);
  const tools = chooseObjectiveTools([w.messages.offer(keys.objective)], keys.objective);
  const contact = { contact: 0, chatId: "ana" };
  await tools.invoke("objective_chat", contact, { toolCallId: "lookup" });
  expect(
    await tools.invoke(
      "objective_message",
      { ...contact, text: "Did you find the keys?" },
      { toolCallId: "ask" },
    ),
  ).toMatchObject({ data: { state: "sent" } });
  return { w, keys: keys.objective, objectives };
}
test("a reply to the earlier of two goals in Ana's chat is routed from the conversation", async () => {
  const { w, keys, objectives } = await shared();
  await w.incoming("ana", "Friday works for dinner.");
  expect(objectives.nextReceipt(keys.id)).toBeNull();
  const restart = w.reconnect();
  try {
    await restart.messages.replies.drain(
      async (update, goals) => {
        expect(update.summary).toBe("Friday works for dinner.");
        expect(goals.map((g) => g.id).toSorted()).toEqual([w.id, keys.id].toSorted());
        return [w.id];
      },
      undefined,
      new AbortController().signal,
    );
    expect(objectives.nextReceipt(keys.id)).toBeNull();
    expect(objectives.nextReceipt(w.id)?.chatId).toBe("ana");
  } finally {
    restart.close();
  }
  expect(w.ordinary).toEqual([]);
});

test("the quoted message belongs to the dinner goal even if another wrote last", async () => {
  const { w, keys, objectives } = await shared();
  const sent = w.lines[0]!;
  w.add("ana", "Friday works.");
  w.lines.at(-1)!.quote = { id: sent.id, from_me: true };
  await w.incoming("ana");
  expect(objectives.nextReceipt(w.id)?.messageId).toBe(w.lines.at(-1)!.id);
  expect(objectives.nextReceipt(keys.id)).toBeNull();
});

test("shared replies survive an interruption, give both goals the news and allow only one answer", async () => {
  const { w, keys, objectives } = await shared();
  await w.incoming("ana", "Friday for dinner. I have the keys.", "Do you want coffee too?");
  const stop = new AbortController();
  await w.messages.replies.drain(
    async () => {
      stop.abort();
      return [keys.id];
    },
    undefined,
    stop.signal,
  );
  expect(objectives.nextReceipt(keys.id)).toBeNull();
  const restart = w.reconnect();
  const seen: string[] = [];
  try {
    await restart.messages.replies.drain(
      async (update) => {
        seen.push(update.summary);
        return seen.length === 1 ? [w.id, keys.id] : [];
      },
      { offer: (update) => w.ordinary.push(update.summary) },
      new AbortController().signal,
    );
    expect(seen).toEqual(["Friday for dinner. I have the keys.", "Do you want coffee too?"]);
    expect(w.ordinary).toEqual(["Do you want coffee too?"]);
    expect(objectives.nextReceipt(keys.id)?.lead).toBe(w.id);
    expect(objectives.nextReceipt(w.id)?.lead).toBe(w.id);
    const other = objectives.read(keys.id)!;
    const tools = chooseObjectiveTools([restart.messages.offer(other)], other);
    const target = { contact: 0, chatId: "ana" };
    await tools.invoke("objective_chat", target, { toolCallId: "lookup" });
    expect(
      await tools.invoke(
        "objective_message",
        { ...target, text: "Thanks!" },
        { toolCallId: "reply" },
      ),
    ).toMatchObject({ kind: "denied" });
    expect(w.plugin.drafts()).toHaveLength(2);
  } finally {
    restart.close();
  }
});

test.each([true, false])(
  "a later correction belongs to the goal after renewed permission, with pause %s",
  async (pause) => {
    const w = await ready();
    const chat = w.open();
    await chat("ana");
    await chat("ana", "Dinner?");
    await w.incoming("ana", "Thursday.");
    const store = w.ledger.objectives;
    store.received(w.id, store.nextReceipt(w.id)!.evidenceId);
    if (pause) w.pause();
    const turn = {
      sessionId: "owner",
      id: exchange(w.ledger, "owner", "Go ahead with dinner up to €75.", "OK."),
    };
    const changed = store.allowGrant(
      w.id,
      {
        expectedRevision: w.current().revision,
        grant: { ...dinnerGrant, spend: { max: 75, currency: "EUR" } },
        next: { kind: "wake" },
      },
      { by: "kate", turn, sources: [] },
    );
    expect(changed.ok).toBe(true);
    await w.incoming("ana", "Friday instead!");
    expect(w.current().evidence.at(-1)?.text).toBe("Friday instead!");
    expect(store.nextReceipt(w.id)?.chatId).toBe("ana");
    expect(w.ordinary).toEqual([]);
  },
);

test("a €64 dinner after a raise to €75 can be reserved without a charge", async () => {
  const w = await ready();
  const original = w.open();
  await original("lime", undefined, 1);
  await original("lime", "Thursday for two under €60?", 1);
  const store = w.ledger.objectives;
  const turn = {
    sessionId: "owner",
    id: exchange(
      w.ledger,
      "owner",
      "I can do up to €75 for dinner. Everything else stays the same.",
      "Got it.",
    ),
  };
  const at = "2099-01-03T08:00:00.000Z";
  const waiting = { kind: "waiting", for: "person", text: "Lime House", at } as const;
  expect(
    store.allowGrant(
      w.id,
      {
        expectedRevision: w.current().revision,
        grant: { ...dinnerGrant, spend: { currency: "EUR", max: 75 } },
        next: waiting,
      },
      { by: "kate", turn, sources: [] },
    ).ok,
  ).toBe(true);
  expect(w.current()).toMatchObject({
    state: "waiting",
    waitingFor: { text: waiting.text },
    nextWakeAt: at,
  });
  await w.incoming(
    "lime",
    "We have tables available both nights, €64 for two. Which one should we book?",
  );
  expect(w.current().nextWakeAt! < at).toBe(true);
  expect(w.ordinary).toEqual([]);

  const goal = w.current();
  const tools = chooseObjectiveTools([w.messages.offer(goal)], goal);
  const contact = { chatId: "lime", contact: 1 };
  await tools.invoke("objective_chat", contact, { toolCallId: "read" });
  const price = { currency: "EUR", total: 64 };
  const text =
    "Friday at eight for two under Nora, please, at €64, payable there with nothing in advance.";
  const send = (booking: unknown) =>
    tools.invoke(
      "objective_message",
      { ...contact, text, price, booking },
      { toolCallId: crypto.randomUUID() },
    );
  const order = { ...price, shop: "Lime House", items: [{ name: "Dinner", quantity: 1 }] };
  for (let i = 0; i < 2; i++)
    expect(await send(order)).toMatchObject({
      kind: "denied",
      reason:
        "Nothing sent because this order lacks purchase permission — if reserving costs nothing and payment is due only at the venue, use booking='free' with the total in price.",
    });
  expect(w.lines).toHaveLength(2);
  expect(w.plugin.drafts()).toHaveLength(1);
  expect(store.purchases.pending(w.id)).toEqual([]);
  expect(await send("free")).toMatchObject({ data: { state: "sent" } });
  expect(w.lines.filter((l) => l.text === text)).toHaveLength(1);
});

test("a message predating the goal's first send belongs to ordinary handling", async () => {
  const w = await ready();
  const chat = w.open();
  w.add("ana", "How was your weekend?");
  w.lines[0]!.time = new Date(Date.now() - 60000).toISOString();
  await chat("ana");
  await chat("ana", "Dinner?");
  await w.incoming("ana");
  expect(w.ordinary).toEqual(["How was your weekend?"]);
  expect(w.ledger.objectives.nextReceipt(w.id)).toBeNull();
});

test("the actual conversation can change during draft review", async () => {
  const w = await ready({
    beforeSend: () => {
      w.add("ana", "I answered myself.", "owner");
    },
  });
  const chat = w.open();
  await chat("ana");
  expect(await chat("ana", "Dinner?")).toMatchObject({
    kind: "denied",
    reason: "Nothing sent. The conversation changed during review. Read it again before replying.",
  });
  expect(w.plugin.drafts()[0]?.sentAt).toBeUndefined();
  expect(w.lines).toHaveLength(1);
});

test.each(["text", "number"] as const)(
  "a draft with different %s is never dispatched",
  async (mismatch) => {
    const w = await ready({ mismatch });
    const chat = w.open();
    await chat("ana");
    expect(await chat("ana", "Dinner?")).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining("draft does not match"),
    });
    expect(w.plugin.drafts()[0]?.sentAt).toBeUndefined();
    expect(w.lines).toHaveLength(0);
  },
);

test("a group does not inherit permission to write to one person", async () => {
  const w = await ready({ group: true });
  await expect(w.open()("ana")).rejects.toThrow("direct chat");
});

test("a changing page cursor does not change the conversation", async () => {
  const w = await ready({ dynamicCursor: true });
  const chat = w.open();
  await chat("ana");
  expect(await chat("ana", "Dinner?")).toMatchObject({ data: { state: "sent" } });
});

test("permission to write is distinct from permission to book", async () => {
  const w = await ready({ grant: { ...dinnerGrant, actions: ["message"] } });
  const chat = w.open();
  await chat("lime", undefined, 1);
  expect(await chat("lime", "A table, please", 1, "free")).toMatchObject({ kind: "denied" });
  expect(w.plugin.drafts()).toHaveLength(0);
});

test("a connector that never ran releases its send", async () => {
  const w = await ready({ fault: "not_run" });
  const chat = w.open();
  await chat("ana");
  await chat("ana", "Dinner?");
  expect(w.messages.pending(w.id)).toBeNull();
  expect(w.ledger.database.query("SELECT state FROM objective_messages").get()).toEqual({
    state: "failed",
  });
  expect(w.lines).toHaveLength(0);
});

test("a definitive connector failure reaches only its own goal", async () => {
  const w = await ready({ fault: "no_answer_once" });
  const chat = w.open();
  await chat("ana");
  await chat("ana", "Dinner?");
  const { proposal } = w.ledger.database
    .query<{ proposal: string }, []>("SELECT proposal FROM objective_messages")
    .get()!;
  expect(w.messages.failed("other")).toBe(false);
  expect(w.messages.failed(proposal)).toBe(true);
  expect(w.messages.failed(proposal)).toBe(true);
  expect(w.messages.pending(w.id)).toBeNull();
  expect(w.current().evidence.filter((e) => e.text.includes("deliver"))).toHaveLength(1);
  const retry = w.open();
  await retry("ana");
  expect(await retry("ana", "Dinner?")).toMatchObject({ data: { state: "sent" } });
});

test("a fresh instruction can resolve the earlier send only on the owner's word", async () => {
  const w = await ready({ fault: "no_answer_once" });
  const chat = w.open();
  await chat("ana");
  await chat("ana", "Dinner?");
  await chat("lime", undefined, 1);
  expect(await chat("lime", "Do you have tables?", 1)).toMatchObject({ data: { state: "sent" } });
  const turn = {
    sessionId: "owner",
    id: exchange(
      w.ledger,
      "owner",
      "Ana never got your dinner message. Please send it again.",
      "I will.",
    ),
  };
  const tool = new ObjectiveTool(
    w.ledger,
    { sessionId: "owner", lane: "work" },
    () => turn,
    () => false,
  );
  const ask = (silent: boolean) =>
    tool.invoke(
      {
        request: {
          action: "allow_grant",
          id: w.id,
          expectedRevision: w.current().revision,
          grant: dinnerGrant,
          undelivered: "ana",
          next: { kind: "wake" },
        },
      },
      [],
      silent,
    );
  expect(await ask(true)).toMatchObject({ kind: "denied" });
  expect(w.messages.pending(w.id)).toBeTruthy();
  expect(await ask(false)).toMatchObject({ data: { ok: true } });
  expect(w.messages.pending(w.id)).toBeNull();
  const retry = w.open();
  await retry("ana");
  expect(await retry("ana", "Dinner?")).toMatchObject({ data: { state: "sent" } });
});

test("a stopped send survived in the ledger before the connector recorded its receipt", async () => {
  const w = await ready({
    afterSend: () => {
      w.pause();
      w.ledger.database.query("VACUUM INTO ?").run(w.snapshot);
    },
  });
  const chat = w.open();
  await chat("ana");
  await chat("ana", "Dinner?");
  const restart = w.reconnect(w.snapshot);
  try {
    expect(restart.messages.pending(w.id)).toBeTruthy();
    await restart.messages.recoverStopped(new AbortController().signal);
    await restart.messages.recoverStopped(new AbortController().signal);
    expect(restart.messages.pending(w.id)).toBeNull();
    expect(restart.store.nextReceipt(w.id)?.explain).toBe(1);
    expect(restart.store.read(w.id)?.evidence).toMatchObject([
      { text: expect.stringContaining("Dinner?") },
    ]);
  } finally {
    restart.close();
  }
});

test("withholding the owner's plan removes saved copies of the outgoing words", async () => {
  const w = await ready();
  const chat = w.open();
  await chat("ana");
  await chat("ana", "Dinner details");
  const origin = w.current().origin!;
  excludeTask(w.ledger, origin.sessionId, origin.id);
  expect(w.current().isUnconfirmed).toBe(true);
  expect(w.messages.history(w.id)).toEqual([]);
  expect(
    JSON.stringify(w.ledger.database.query("SELECT * FROM objective_messages").all()),
  ).not.toContain("Dinner details");
});

test("a merge during dispatch carries the grant, message and later reply to the surviving goal", async () => {
  const w = await ready({
    afterSend: () => {
      const merged = store.merge(
        {
          from: { id: w.id, expectedRevision: w.current().revision },
          into: { id, expectedRevision: store.read(id)!.revision },
        },
        { by: "user" },
      );
      expect(merged.ok).toBe(true);
    },
  });
  const store = w.ledger.objectives;
  const turn = { sessionId: "owner", id: exchange(w.ledger, "owner", "My dinner plans.", "Yes.") };
  const second = store.create(
    {
      title: "Dinner plans",
      goal: "Dinner with Ana",
      next: { kind: "waiting", for: "person", text: "Ana" },
      seenOpen: [w.id],
    },
    { by: "kate", turn, sources: [] },
  );
  if (!second.ok) throw new Error(second.reason);
  const id = second.objective.id;
  const chat = w.open();
  await chat("ana");
  await chat("ana", "Dinner?");
  expect(store.grants.current(w.id)).toBeUndefined();
  expect(store.grants.current(id)?.terms).toEqual(dinnerGrant);
  expect(w.messages.history(w.id)).toEqual([]);
  expect(w.messages.history(id)).toMatchObject([{ state: "sent", text: "Dinner?" }]);
  expect(store.read(id)?.evidence.at(-1)?.text).not.toContain("I stopped");
  await w.incoming("ana", "Yes!");
  expect(store.read(id)?.evidence.at(-1)?.text).toBe("Yes!");
  expect(w.ordinary).toEqual([]);
});

test("granting a call tells Kate when it is unavailable", async () => {
  const w = await dinner({ grant: { ...dinnerGrant, actions: ["call"] } });
  cleanup.push(w.close);
  expect(await w.authorize()).toMatchObject({
    data: { ok: true, unavailable: ["call"] },
  });
});

test.each(["unknown", "failed"] as const)(
  "an explicit %s proposal result is distinct from a transport failure",
  async (outcome) => {
    const w = await ready({ outcome });
    const chat = w.open();
    await chat("ana");
    expect(await chat("ana", "Friday?")).toMatchObject({ data: { state: outcome } });
    expect(!!w.messages.pending(w.id)).toBe(outcome === "unknown");
    expect(w.lines).toHaveLength(0);
  },
);

test("the connector requires a search filter, and direct history starts with an empty chat", async () => {
  const w = await ready();
  const signal = new AbortController().signal;
  const invalid = await w.read("search_messages", { chat_id: "ana" }, signal);
  expect(invalid).not.toHaveProperty("chats");
  const current = await w.messages.readCurrent("ana", signal);
  expect(current.messages).toEqual([]);
  expect(current.chat.phone).toBeNull();
});

test.each(["budget", "place", "merge"] as const)(
  "a correction to %s in draft review preempts delivery",
  async (what) => {
    const w = await ready({
      beforeSend: () => {
        const store = w.ledger.objectives;
        const expectedRevision = w.current().revision;
        if (what === "merge") {
          const turn = {
            sessionId: "owner",
            id: exchange(w.ledger, "owner", "A local place, up to €40.", "OK."),
          };
          const other = store.create(
            {
              title: "Dinner budget",
              goal: "Spend at most €40",
              next: { kind: "wake" },
              limits: [{ op: "add", text: "At most €40", spend: { max: 40, currency: "EUR" } }],
              seenOpen: [w.id],
            },
            { by: "kate", turn, sources: [] },
          );
          if (!other.ok) throw new Error(other.reason);
          expect(
            store.merge(
              {
                from: { id: other.objective.id, expectedRevision: other.objective.revision },
                into: { id: w.id, expectedRevision },
              },
              { by: "kate", sources: [] },
            ).ok,
          ).toBe(true);
        } else
          expect(
            store.update(
              w.id,
              {
                expectedRevision,
                ...(what === "budget"
                  ? {
                      limits: [
                        {
                          op: "add" as const,
                          text: "At most €40",
                          spend: { max: 40, currency: "EUR" },
                        },
                      ],
                    }
                  : { latest: { text: "The Violet Mill instead" } }),
              },
              { by: "user" },
            ).ok,
          ).toBe(true);
      },
    });
    const chat = w.open();
    await chat("lime", undefined, 1);
    expect(await chat("lime", "Please book for €50", 1, "free")).toMatchObject({ kind: "denied" });
    expect(w.plugin.drafts()[0]?.sentAt).toBeUndefined();
    expect(w.lines).toEqual([]);
  },
);

test("if both goals stop before taking a shared reply, ordinary handling gets it once", async () => {
  const { w, keys, objectives } = await shared();
  await w.incoming("ana", "Friday for both.");
  await w.messages.replies.drain(
    async () => [w.id, keys.id],
    undefined,
    new AbortController().signal,
  );
  for (const id of [w.id, keys.id]) {
    const receipt = objectives.nextReceipt(id)!;
    expect(receipt.lead).toBe(id);
    objectives.pause(id, { expectedRevision: objectives.read(id)!.revision }, { by: "user" });
    w.messages.replies.pass(id, receipt.receiptId, {
      offer: (update) => w.ordinary.push(update.summary),
    });
    objectives.received(id, receipt.evidenceId);
  }
  expect(w.ordinary).toEqual(["Friday for both."]);
});

test("an older reply in another chat cannot hide Ana's lead", async () => {
  const { w, keys, objectives } = await shared();
  objectives.recordReceipt(w.id, {
    receiptId: "table",
    text: "Table ready",
    reply: { chatId: "lime", messageId: "table" },
  });
  await w.incoming("ana", "Friday works. I'll bring your keys.");
  await w.messages.replies.drain(
    async () => [keys.id, w.id],
    undefined,
    new AbortController().signal,
  );
  expect(objectives.nextReceipt(w.id)?.chatId).toBe("lime");
  const chat = w.open();
  await chat("ana");
  expect(await chat("ana", "Great!")).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("other goal"),
  });
  expect(w.plugin.drafts()).toHaveLength(2);
});

test("shared chats progress independently, with failed routing returned to the inbox in order", async () => {
  const { w, keys, objectives } = await shared();
  for (const goal of [w.current(), keys]) {
    const tools = chooseObjectiveTools([w.messages.offer(goal)], goal);
    const target = { contact: 1, chatId: "lime" };
    await tools.invoke("objective_chat", target, { toolCallId: "lookup" });
    await tools.invoke(
      "objective_message",
      { ...target, text: goal.id === w.id ? "Are you open?" : "When do you open?" },
      { toolCallId: "send" },
    );
  }
  await w.incoming("ana", "First", "Second");
  await w.incoming("lime", "Open on Friday.");
  const errors: unknown[] = [];
  const signal = new AbortController().signal;
  const seen: string[] = [];
  const blocked = Promise.withResolvers<void>();
  const drain = w.messages.replies.drain(
    async (update) => {
      seen.push(update.summary);
      if (update.whatsappMessage?.chatId === "lime") return [w.id];
      await blocked.promise;
      throw new Error("Chat unavailable.");
    },
    { offer: (u) => w.ordinary.push(u.summary) },
    signal,
    (e) => errors.push(e),
  );
  expect(seen).toContain("Open on Friday.");
  expect(seen.filter((text) => text !== "Open on Friday.")).toEqual(["First"]);
  blocked.resolve();
  await drain;
  expect(w.ordinary).toEqual(["First", "Second"]);
  expect(errors).toHaveLength(2);
  expect(objectives.nextReceipt(w.id)?.chatId).toBe("lime");
  expect(objectives.nextReceipt(keys.id)).toBeNull();
  expect(w.ledger.database.query("SELECT 1 FROM objective_reply_queue").get()).toBeNull();
});

test("a stopped candidate during routing is reconsidered, and a stopped goal cannot take a later reply", async () => {
  const { w, keys, objectives } = await shared();
  await w.incoming("ana", "Friday it is!");
  const seen: string[][] = [];
  await w.messages.replies.drain(
    async (_, goals) => {
      seen.push(goals.map((g) => g.id));
      if (seen.length === 1) {
        w.pause();
        return [w.id];
      }
      return [keys.id];
    },
    undefined,
    new AbortController().signal,
  );
  expect(seen).toHaveLength(2);
  expect(seen[1]).toEqual([keys.id]);
  expect(objectives.nextReceipt(w.id)).toBeNull();
  expect(objectives.nextReceipt(keys.id)?.chatId).toBe("ana");
  objectives.pause(
    keys.id,
    { expectedRevision: objectives.read(keys.id)!.revision },
    { by: "user" },
  );
  await w.incoming("ana", "Ready?");
  expect(w.ordinary).toEqual(["Ready?"]);
});

test("merging distinct grants is refused, and a compatible merge moves replies and their lead", async () => {
  const { w, keys, objectives } = await shared();
  const merge = () =>
    objectives.merge(
      {
        from: { id: w.id, expectedRevision: w.current().revision },
        into: { id: keys.id, expectedRevision: objectives.read(keys.id)!.revision },
      },
      { by: "user" },
    );
  expect(merge().ok).toBe(false);
  const turn = {
    sessionId: "owner",
    id: exchange(w.ledger, "owner", "Make it the same dinner plan.", "Agreed."),
  };
  expect(
    objectives.allowGrant(
      keys.id,
      { grant: dinnerGrant, expectedRevision: keys.revision },
      { by: "kate", turn, sources: [] },
    ).ok,
  ).toBe(true);
  await w.incoming("ana", "Friday evening.");
  await w.messages.replies.drain(
    async () => [w.id, keys.id],
    undefined,
    new AbortController().signal,
  );
  objectives.recordReceipt(w.id, { receiptId: "lime", text: "Confirmed" });
  expect(merge().ok).toBe(true);
  expect(objectives.nextReceipt(w.id)).toBeNull();
  const first = objectives.nextReceipt(keys.id)!;
  expect(first.lead).toBe(keys.id);
  objectives.received(keys.id, first.evidenceId);
  expect(objectives.nextReceipt(keys.id)?.receiptId).toBe("lime");
});

const noModel = {
  brain: {
    createEphemeral: async () => {
      throw new Error("No model needed");
    },
    discard: async () => {},
  },
  model: () => ({ instanceId: "openai-codex", model: "fixture", options: [] }),
};
test("a stopped send is checked again after the connector comes back", async () => {
  const w = await ready({
    afterSend: () => {
      w.pause();
      w.ledger.database.query("VACUUM INTO ?").run(w.snapshot);
    },
  });
  const chat = w.open();
  await chat("ana");
  await chat("ana", "Friday?");
  const saved = w.reconnect(w.snapshot);
  try {
    const messages = saved.messages;
    const runner = brainObjectiveRunner({
      ...noModel,
      messages,
      offers: () => [],
      deliver: () => () => {},
      rules: () => undefined,
    });
    const signal = new AbortController().signal;
    w.plugin.reach(false);
    await runner.routeReplies!(signal);
    expect(messages.pending(w.id)).toBeTruthy();
    w.plugin.reach(true);
    await runner.routeReplies!(signal);
    expect(messages.pending(w.id)).toBeNull();
    expect(w.lines).toHaveLength(1);
  } finally {
    saved.close();
  }
});

test("a send_failed event reaches the goal once and frees its payment, while a group stays out", async () => {
  const w = await ready({
    purchase: {
      what: "Dinner",
      quantity: 1,
      maxTotal: 60,
      currency: "EUR",
      sellers: ["Lime House"],
      expires: "2099-01-01T00:00:00.000Z",
    },
  });
  const chat = w.open();
  await chat("lime", undefined, 1);
  expect(
    await chat("lime", "Please reserve at €55", 1, {
      shop: "Lime House",
      items: [{ name: "Dinner", quantity: 1 }],
      currency: "EUR",
      total: 55,
    }),
  ).toMatchObject({ data: { state: "sent" } });
  const { proposal } = w.ledger.database
    .query<{ proposal: string }, []>("SELECT proposal FROM objective_messages")
    .get()!;
  const time = new Date().toISOString();
  const groupMessage = {
    chat_id: "lime",
    id: "mention",
    time,
    kind: "text",
    text: "A group update",
    from_me: false,
  };
  const runtime = await createT3OperatorRuntime({
    ledger: w.ledger,
    operators: managerFor(new FakeOperator()),
    objectiveBrain: { ...noModel, web: () => ({ tools: [], invoke: async () => ({}) }) },
    whatsappCall: async () => {
      throw new Error("No external calls");
    },
    whatsappRead: async () => ({
      chats: [
        {
          id: "lime",
          name: "Group",
          kind: "group",
          signals: [{ message_id: "mention", reason: "possible_mention" }],
          messages: [groupMessage],
        },
      ],
    }),
  });
  const activity = spyOn(ObjectiveMessages.prototype, "activity");
  try {
    expect(w.ledger.objectives.purchases.pending(w.id)).toHaveLength(1);
    await runtime.whatsappActivity(
      { chat_id: "lime", chat_kind: "group", kinds: ["message"] },
      time,
      "silent",
    );
    expect(w.ledger.objectives.nextReceipt(w.id)).toBeNull();
    const ordinary = () => w.ledger.phoneErrands.getInboxSnapshot(undefined, "whatsapp").items;
    expect(ordinary()).toHaveLength(1);
    expect(activity).not.toHaveBeenCalled();
    await runtime.whatsappActivity(
      { chat_id: "ana", chat_kind: "direct", kinds: ["message"] },
      time,
      "silent",
    );
    expect(activity).toHaveBeenCalledWith("ana");
    for (let i = 0; i < 2; i++)
      await runtime.whatsappActivity(
        { proposal_id: proposal },
        time,
        "auto",
        undefined,
        undefined,
        "whatsapp.send_failed",
      );
    expect(activity).toHaveBeenCalledWith("lime");
    expect(ordinary()).toHaveLength(1);
    expect(w.ledger.objectives.purchases.pending(w.id)).toHaveLength(0);
    expect(w.current().evidence.map((e) => e.text)).toEqual([
      "WhatsApp could not deliver the message to Lime House.",
    ]);
  } finally {
    activity.mockRestore();
    await runtime.close();
  }
});

test.each(["pause", "end", "expire"])(
  "after %s a readable but unresolved send waits for chat activity",
  async (state) => {
    const start = Date.parse("2030-01-01T10:00:00Z");
    setSystemTime(start);
    try {
      const w = await ready({
        fault: "no_answer",
        grant: { ...dinnerGrant, expires: new Date(start + 60000).toISOString() },
      });
      const chat = w.open();
      await chat("ana");
      await chat("ana", "Friday?");
      const { database, objectives } = w.ledger;
      if (state === "pause") expect(w.pause().ok).toBeTrue();
      if (state === "end")
        expect(
          objectives.end(
            w.id,
            { expectedRevision: w.current().revision, state: "done", result: { text: "Finished" } },
            { by: "user" },
          ).ok,
        ).toBeTrue();
      const runner = brainObjectiveRunner({
        ...noModel,
        messages: w.messages,
        offers: () => [],
        deliver: () => () => {},
        rules: () => undefined,
      });
      let done: Promise<void> | void;
      const wakes = new ObjectiveWakes(
        database,
        objectives,
        { ...runner, routeReplies: (...args) => (done = runner.routeReplies!(...args)) },
        { owner: currentOwner(), onArmed: () => {} },
      );
      const tick = async (minute: number) => {
        setSystemTime(start + minute * 60000);
        wakes.catchUp();
        await done;
      };
      const before = w.reads();
      w.plugin.reach(false);
      await tick(1);
      expect(w.plugin.refused()).toBeGreaterThan(0);
      w.plugin.reach(true);
      for (let minute = 2; minute <= 180; minute++) await tick(minute);
      expect(w.reads() - before).toBe(1);
      expect(w.messages.pending(w.id)).toBeTruthy();
      expect(w.current().evidence).toHaveLength(1);
      w.messages.activity("casper");
      await tick(181);
      expect(w.reads() - before).toBe(1);
      const read = w.messages.readCurrent.bind(w.messages);
      spyOn(w.messages, "readCurrent").mockImplementationOnce(async (...args) => {
        const page = await read(...args);
        w.add("ana", "Friday?", "connector");
        w.messages.activity("ana");
        return page;
      });
      w.messages.activity("ana");
      await tick(182);
      expect(w.messages.pending(w.id)).toBeTruthy();
      await tick(183);
      expect(w.reads() - before).toBe(3);
      expect(w.messages.pending(w.id)).toBeNull();
      wakes.stop();
    } finally {
      setSystemTime();
    }
  },
);

const oneDinner = {
  what: "Dinner",
  quantity: 1,
  maxTotal: 60,
  currency: "EUR",
  sellers: ["Lime House"],
  expires: "2099-01-01T00:00:00.000Z",
};
test.each(["quantity", "not_run"])("the same draft can be corrected after %s", async (reason) => {
  const w = await ready({ purchase: oneDinner, ...(reason === "not_run" && { fault: "not_run" }) });
  const chat = w.open();
  await chat("lime", undefined, 1);
  const send = (quantity: number) =>
    chat("lime", "I'll take the dinner.", 1, {
      shop: "Lime House",
      items: [{ name: "Dinner", quantity }],
      currency: "EUR",
      total: 40,
    });
  if (reason === "quantity") {
    for (let i = 0; i < 4; i++)
      expect(await send(2)).toMatchObject({
        kind: "denied",
        reason: expect.stringContaining("quantity"),
      });
  } else {
    expect(await send(1)).toMatchObject({ data: { state: "failed" } });
    w.plugin.restore();
  }
  expect(w.ledger.objectives.purchases.pending(w.id)).toEqual([]);
  expect(w.plugin.drafts().every((d) => d.status === "changes_requested")).toBeTrue();
  expect(await send(1)).toMatchObject({ data: { state: "sent" } });
  expect(w.lines).toHaveLength(1);
  expect(w.ledger.objectives.purchases.pending(w.id)).toHaveLength(1);
});

test("a purchase by message uses its own separately agreed budget", async () => {
  const w = await ready({
    grant: { ...dinnerGrant, contacts: [...dinnerGrant.contacts, { role: "florist" }] },
  });
  const terms = { ...oneDinner, what: "Flowers", sellers: ["Lime House"], maxTotal: 200 };
  const turn = {
    sessionId: "owner",
    id: exchange(w.ledger, "owner", "Order the flowers too, up to €200.", "Understood."),
  };
  expect(
    w.ledger.objectives.allowPurchase(
      w.id,
      { terms, expectedRevision: w.current().revision },
      { by: "kate", turn, sources: [] },
    ).ok,
  ).toBeTrue();
  const goal = w.current();
  const tools = chooseObjectiveTools([w.messages.offer(goal)], goal);
  const target = { contact: 2, chatId: "lime" };
  await tools.invoke("objective_chat", target, { toolCallId: "lookup" });
  const price = { currency: "EUR", total: 180 };
  const order = { ...price, shop: "Lime House", items: [{ name: "Flowers", quantity: 1 }] };
  expect(
    await tools.invoke(
      "objective_message",
      { ...target, text: "Send the flowers for €180 please.", booking: order, price },
      { toolCallId: "order" },
    ),
  ).toMatchObject({ data: { state: "sent" } });
  expect(w.ledger.objectives.purchases.pending(w.id)).toMatchObject([{ total: 180 }]);
});

test("another goal can take the lead during draft review", async () => {
  const w = await ready({
    beforeSend: () => {
      w.ledger.objectives.recordReceipt(w.id, {
        receiptId: "late",
        text: "Friday works",
        reply: { chatId: "ana", messageId: "late" },
        lead: "other",
      });
    },
  });
  const chat = w.open();
  await chat("ana");
  expect(await chat("ana", "Friday?")).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("other goal"),
  });
  expect(w.lines).toHaveLength(0);
});

test.each(["deposit", "linked"])(
  "the dinner bill and %s payment have distinct checks",
  async (kind) => {
    const w = await ready(kind === "linked" ? { purchase: { ...oneDinner, maxTotal: 70 } } : {});
    if (kind === "deposit") {
      const turn = {
        sessionId: "owner",
        id: exchange(w.ledger, "owner", "Pay a €20 deposit at Lime House.", "Understood."),
      };
      expect(
        w.ledger.objectives.allowPurchase(
          w.id,
          {
            expectedRevision: w.current().revision,
            terms: { ...oneDinner, what: "Deposit", maxTotal: 20 },
          },
          { by: "kate", turn, sources: [] },
        ).ok,
      ).toBeTrue();
    }
    const goal = w.current();
    const tools = chooseObjectiveTools([w.messages.offer(goal)], goal);
    const target = { contact: 1, chatId: "lime" };
    await tools.invoke("objective_chat", target, { toolCallId: "lookup" });
    const send = (price: number, total: number) =>
      tools.invoke(
        "objective_message",
        {
          ...target,
          text: "Reserve dinner and take the deposit.",
          price: { currency: "EUR", total: price },
          booking: {
            shop: "Lime House",
            items: [{ name: "Deposit", quantity: 1 }],
            currency: "EUR",
            total,
          },
        },
        { toolCallId: "deposit" },
      );
    expect(await send(61, 20)).toMatchObject({ kind: "denied" });
    expect(await send(50, kind === "deposit" ? 21 : 61)).toMatchObject({ kind: "denied" });
    expect(w.lines).toHaveLength(0);
    expect(await send(50, 20)).toMatchObject({ data: { state: "sent" } });
    expect(w.ledger.objectives.purchases.pending(w.id)).toMatchObject([{ total: 20 }]);
  },
);
