import { expect, test, afterEach } from "bun:test";
import { ObjectiveWakes, type ObjectiveRunner } from "../apps/control/src/objective-wakes.ts";
import { currentOwner } from "../apps/control/src/routine-transcripts.ts";
import { chooseObjectiveTools } from "../apps/control/src/objective-authority.ts";
import { exchange } from "../apps/control/src/main-conversation-fixture.ts";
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
  const active = w.current();
  const withdraw = w.messages.bookings.history(w.id)[0]!.attempt;
  const sending = chooseObjectiveTools([w.messages.offer(active)], active);
  const ctx = { toolCallId: "paid" };
  await sending.invoke("objective_chat", venue, ctx);
  expect(
    await sending.invoke(
      "objective_message",
      { ...venue, withdraw, text: "Please disregard the request." },
      ctx,
    ),
  ).toMatchObject({ kind: "denied" });
  expect(w.lines).toHaveLength(1);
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
  expect(w.messages.bookings.history(w.id)[0]?.state).toBe("booked");
  expect(w.ledger.objectives.nextReceipt(w.id)).toBeNull();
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

async function together(options?: Parameters<typeof dinner>[0]) {
  const w = await ready(options);
  const turn = {
    sessionId: "owner",
    id: exchange(w.ledger, "owner", "You can also call to arrange this table.", "I will."),
  };
  const result = w.ledger.objectives.allowGrant(
    w.id,
    {
      expectedRevision: w.current().revision,
      grant: { ...dinnerGrant, actions: ["message", "call", "book"] },
    },
    { by: "kate", turn, sources: [] },
  );
  if (!result.ok) throw Error(result.reason);
  const bindings = () => {
    const goal = w.current();
    const tools = chooseObjectiveTools(
      [w.messages.offer(goal), w.messages.bookings.offer(goal)],
      goal,
    );
    return (name: string, args: unknown) =>
      tools.invoke(name, args, { toolCallId: crypto.randomUUID() });
  };
  const original = w.current();
  const reserve = (kind: "site" | "phone", via = w.messages) =>
    via.bookings.claim(
      original,
      {
        attempt: crypto.randomUUID(),
        booking: true,
        contact: 1,
        destination:
          kind === "site"
            ? { kind, origin: "https://lime.example" }
            : { kind, number: "+12025550173" },
      },
      new AbortController().signal,
    );
  return { ...w, bindings, reserve };
}
const venue = { contact: 1, chatId: "lime" };
const request = { ...venue, booking: "free", text: "Please reserve a table for two on Friday." };
test("an unanswered reservation message blocks a call and a checkout, including after a restart", async () => {
  const w = await together();
  const run = w.bindings();
  await run("objective_chat", venue);
  expect(await run("objective_message", request)).toMatchObject({ data: { state: "sent" } });
  const again = w.reconnect();
  try {
    for (const kind of ["phone", "site"] as const)
      expect(w.reserve(kind, again.messages)).toMatchObject({ kind: "denied" });
    const row = again.messages.bookings.history(w.id)[0]!;
    expect(
      await run("booking_outcome", {
        attempt: row.attempt,
        outcome: "booked",
        verifiedBy: "message",
        evidence: "Venue confirmed a table for two.",
      }),
    ).toMatchObject({ recorded: "booked" });
    expect(w.reserve("phone", again.messages)).toMatchObject({ kind: "denied" });
  } finally {
    again.close();
  }
});
test("a call in progress blocks a reservation message and still allows questions", async () => {
  const w = await together();
  expect(w.reserve("phone")).toMatchObject({ kind: "claimed" });
  const run = w.bindings();
  await run("objective_chat", venue);
  expect(await run("objective_message", request)).toMatchObject({ kind: "denied" });
  expect(w.lines).toHaveLength(0);
  expect(
    await run("objective_message", { ...venue, text: "Are you open on the 31st?" }),
  ).toMatchObject({ data: { state: "sent" } });
  expect(w.messages.bookings.history(w.id)).toHaveLength(1);
});
test("a free unanswered request can be withdrawn before calling", async () => {
  const w = await together();
  const run = w.bindings();
  await run("objective_chat", venue);
  await run("objective_message", request);
  const withdraw = w.messages.bookings.history(w.id)[0]!.attempt;
  const text = "Please disregard my request. I'll call instead.";
  await run("objective_chat", venue);
  expect(await run("objective_message", { ...venue, withdraw, text })).toMatchObject({
    data: { state: "sent" },
  });
  expect(w.reserve("phone")).toMatchObject({ kind: "claimed" });
  expect(w.ledger.objectives.nextReceipt(w.id)).toBeNull();
});
test("an opening hours question does not claim a booking", async () => {
  const w = await together();
  const chat = w.open();
  await chat("lime", undefined, 1);
  expect(await chat("lime", "Are you open on the 31st?", 1)).toMatchObject({
    data: { state: "sent" },
  });
  expect(w.messages.bookings.history(w.id)).toEqual([]);
  expect(w.reserve("site")).toMatchObject({ kind: "claimed" });
});

test("an unanswered message follows its goal on merge and cannot be withdrawn in another chat", async () => {
  const w = await together();
  const run = w.bindings();
  await run("objective_chat", venue);
  await run("objective_message", request);
  const attempt = w.messages.bookings.history(w.id)[0]!.attempt;
  const other = { contact: 1, chatId: "casper" };
  await run("objective_chat", other);
  expect(
    await run("objective_message", {
      ...other,
      withdraw: attempt,
      text: "Please disregard the request.",
    }),
  ).toMatchObject({ kind: "denied" });
  const store = w.ledger.objectives;
  const current = w.current();
  const created = store.create(
    { title: "Friday", goal: w.request, seenOpen: [w.id], next: { kind: "wake" } },
    { by: "kate", turn: current.origin!, sources: [] },
  );
  if (!created.ok) throw Error(created.reason);
  const merged = store.merge(
    {
      from: { id: w.id, expectedRevision: current.revision },
      into: { id: created.objective.id, expectedRevision: created.objective.revision },
    },
    { by: "user" },
  );
  if (!merged.ok) throw Error(merged.reason);
  const again = w.reconnect();
  try {
    expect(again.messages.bookings.history(merged.objective.id)[0]?.attempt).toBe(attempt);
    expect(again.messages.history(merged.objective.id)[0]?.text).toBe(request.text);
  } finally {
    again.close();
  }
});

test("the same run can ask the next venue after a refusal without a second wake", async () => {
  const w = await together();
  const run = w.bindings();
  await run("objective_chat", venue);
  await run("objective_message", request);
  const { attempt } = w.messages.bookings.history(w.id)[0]!;
  w.add("lime", "No tables left on Friday.");
  await run("objective_chat", venue);
  expect(
    await run("booking_outcome", {
      attempt,
      outcome: "absent",
      verifiedBy: "message",
      evidence: "Lime House is full.",
    }),
  ).toMatchObject({ recorded: "absent" });
  expect(w.ledger.objectives.nextReceipt(w.id)).toBeNull();
  const next = { contact: 1, chatId: "casper" };
  await run("objective_chat", next);
  expect(await run("objective_message", { ...request, ...next })).toMatchObject({
    data: { state: "sent" },
  });
  expect(w.lines.filter((l) => l.from_me).map((l) => l.chat_id)).toEqual(["lime", "casper"]);
});

test("a distinct request can be made while the first venue has not answered", async () => {
  const w = await together();
  const run = w.bindings();
  await run("objective_chat", venue);
  await run("objective_message", request);
  const { attempt } = w.messages.bookings.history(w.id)[0]!;
  const next = { contact: 1, chatId: "casper" };
  await run("objective_chat", next);
  expect(
    await run("objective_message", {
      ...request,
      ...next,
      text: "Please reserve the separate Saturday lunch.",
      additional: [attempt],
    }),
  ).toMatchObject({ data: { state: "sent" } });
  expect(w.messages.bookings.history(w.id).map((r) => r.state)).toEqual(["checking", "checking"]);
});

test("a failure before dispatch frees the reservation", async () => {
  const w = await together({ afterRecord: () => w.pause() });
  const run = w.bindings();
  await run("objective_chat", venue);
  await run("objective_message", request);
  expect(w.lines).toHaveLength(0);
  expect(w.ledger.database.query("SELECT state FROM objective_bookings").get()).toEqual({
    state: "absent",
  });
});

test("a withdrawal that never goes out cannot free a reservation", async () => {
  let stop = false;
  const w = await together({
    afterRecord: () => {
      if (stop) w.pause();
    },
  });
  const run = w.bindings();
  await run("objective_chat", venue);
  await run("objective_message", request);
  const { attempt } = w.messages.bookings.history(w.id)[0]!;
  stop = true;
  await run("objective_chat", venue);
  await run("objective_message", {
    ...venue,
    withdraw: attempt,
    text: "Please disregard the request.",
  });
  expect(w.lines).toHaveLength(1);
  expect(w.messages.bookings.get(attempt)?.state).toBe("checking");
});

test("a confirmation between draft and dispatch blocks withdrawal even if the chat is unchanged", async () => {
  let before: (() => void) | undefined;
  const w = await together({ beforeSend: () => before?.() });
  const run = w.bindings();
  await run("objective_chat", venue);
  await run("objective_message", request);
  const row = w.messages.bookings.history(w.id)[0]!;
  before = () => {
    w.messages.bookings.settle(row, "booked", "Confirmed by mail.");
  };
  await run("objective_chat", venue);
  expect(
    await run("objective_message", {
      ...venue,
      withdraw: row.attempt,
      text: "Please disregard the request.",
    }),
  ).toMatchObject({ kind: "denied" });
  expect(w.lines).toHaveLength(1);
  expect(w.messages.bookings.get(row.attempt)?.state).toBe("booked");
});

test("when a supposedly absent request appears in chat the goal hears it and must check again", async () => {
  const w = await together({ fault: "no_answer" });
  const run = w.bindings();
  await run("objective_chat", venue);
  await run("objective_message", request);
  const { attempt } = w.messages.bookings.history(w.id)[0]!;
  await run("booking_outcome", {
    attempt,
    outcome: "absent",
    verifiedBy: "venue",
    evidence: "The venue has no reservation.",
  });
  expect(w.reserve("phone")).toMatchObject({ kind: "claimed" });
  w.add("lime", request.text, "connector");
  expect(await w.messages.reconcile(w.id, new AbortController().signal)).toMatchObject({
    state: "sent",
  });
  expect(w.messages.bookings.get(attempt)?.state).toBe("checking");
  expect(w.ledger.objectives.nextReceipt(w.id)?.receiptId).toContain(attempt);
});

test("a later confirmation can identify a request even after withdrawal", async () => {
  const w = await together();
  const run = w.bindings();
  await run("objective_chat", venue);
  await run("objective_message", request);
  const { attempt } = w.messages.bookings.history(w.id)[0]!;
  await run("objective_chat", venue);
  await run("objective_message", {
    ...venue,
    withdraw: attempt,
    text: "Please disregard the request.",
  });
  expect(w.messages.bookings.history(w.id)).toHaveLength(0);
  const offer = w.messages.bookings.offer(w.current());
  expect(offer.binding.tools[0]?.description).toContain(attempt);
  expect(
    await w.bindings()("booking_outcome", {
      attempt,
      outcome: "booked",
      verifiedBy: "message",
      evidence: "Already confirmed before withdrawal.",
    }),
  ).toMatchObject({ recorded: "booked" });
  expect(w.reserve("phone")).toMatchObject({ kind: "denied" });
});

test("a request cannot be withdrawn from a different goal in the very same chat", async () => {
  const w = await together();
  const run = w.bindings();
  await run("objective_chat", venue);
  await run("objective_message", request);
  const withdraw = w.messages.bookings.history(w.id)[0]!.attempt;
  const store = w.ledger.objectives;
  const by = { by: "kate" as const, turn: w.current().origin!, sources: [] };
  const target = store.create(
    { title: "Another dinner", goal: w.request, seenOpen: [w.id], next: { kind: "wake" } },
    by,
  );
  if (!target.ok) throw Error(target.reason);
  const granted = store.allowGrant(
    target.objective.id,
    { expectedRevision: target.objective.revision, grant: dinnerGrant },
    by,
  );
  if (!granted.ok) throw Error(granted.reason);
  const tools = chooseObjectiveTools([w.messages.offer(granted.objective)], granted.objective);
  const ctx = { toolCallId: "other" };
  await tools.invoke("objective_chat", venue, ctx);
  expect(
    await tools.invoke(
      "objective_message",
      { ...venue, withdraw, text: "Please disregard the request." },
      ctx,
    ),
  ).toMatchObject({ kind: "denied" });
  expect(w.lines).toHaveLength(1);
});

function reports(w: Awaited<ReturnType<typeof ready>>, run?: ObjectiveRunner["run"]) {
  const messages: string[] = [],
    explained: string[] = [],
    errors: unknown[] = [];
  const wakes = new ObjectiveWakes(
    w.ledger.database,
    w.ledger.objectives,
    {
      offers: (goal) => [w.messages.offer(goal), w.messages.bookings.offer(goal)],
      run:
        run ??
        (async () => {
          throw Error("unexpected wake");
        }),
      explainStop: async (_goal, _origin, text) => {
        explained.push(text);
        return "Here is where things stand. " + text;
      },
      deliver:
        ({ message }) =>
        () =>
          void messages.push(message!),
    },
    { owner: currentOwner(), onArmed: () => {}, onError: (error) => errors.push(error) },
  );
  wakes.start();
  cleanup.push(async () => wakes.stop());
  return {
    messages,
    explained,
    async flush() {
      await new Promise((resolve) => setImmediate(resolve));
      wakes.catchUp();
      expect(errors).toEqual([]);
    },
    async check(dueAt = w.current().nextWakeAt!) {
      const { settled } = await wakes.executor.start(
        {
          action: { objectiveId: w.id },
          runId: crypto.randomUUID(),
          routineId: "dinner",
          title: "Dinner",
          executor: "objective",
          dueAt,
          claimedAt: dueAt,
        },
        { admitted: Promise.resolve(true) },
      );
      const result = await settled;
      expect(errors).toEqual([]);
      return result;
    },
  };
}

test.each(["pause", "end", "unknown", "unread reply", "mid-send"])(
  "one report of a request still out after %s",
  async (mode) => {
    const w = await together({
      ...(mode === "unknown" && { fault: "no_answer" }),
      ...(mode === "mid-send" && { afterSend: () => w.pause() }),
    });
    const notices = reports(w);
    const run = w.bindings();
    await run("objective_chat", venue);
    const sent = await run("objective_message", request);
    const attempt = w.messages.bookings.history(w.id)[0]!.attempt;
    expect(sent).toMatchObject({ data: { attempt } });
    if (mode === "unread reply") await w.incoming("lime", "Confirmed for Friday at 8.");
    if (mode !== "mid-send") {
      await notices.flush();
      expect(notices.messages).toEqual([]);
      if (mode === "end")
        w.ledger.objectives.end(
          w.id,
          {
            expectedRevision: w.current().revision,
            state: "stopped",
            result: { text: "Stop now" },
          },
          { by: "user" },
        );
      else w.pause();
    }
    await notices.flush();
    expect(notices.explained).toHaveLength(1);
    expect(notices.messages).toEqual(["Here is where things stand. " + notices.explained[0]]);
    expect(notices.messages[0]).toContain(
      mode === "unknown"
        ? "may have gone out"
        : mode === "mid-send"
          ? "already gone out"
          : "reservation request to Lime House went out",
    );
    expect(notices.messages[0]).not.toContain("haven't received confirmation");
    expect(w.ledger.objectives.nextReceipt(w.id)).toBeNull();
    expect(
      w.ledger.database
        .query("SELECT receipt_id FROM objective_receipts WHERE receipt_id LIKE 'message-%'")
        .all(),
    ).toEqual([{ receipt_id: "message-" + attempt + (mode === "unknown" ? "checking" : "sent") }]);
  },
);

test.each(["saved", "cut off"])(
  "a confirmation belongs to the report until the check is %s",
  async (mode) => {
    const w = await together();
    const run = w.bindings();
    await run("objective_chat", venue);
    await run("objective_message", request);
    const { attempt } = w.messages.bookings.history(w.id)[0]!;
    const message = "Lime House booked Friday at 8.";
    let refusal: string | undefined;
    const notices = reports(w, async (check) => {
      const end = { state: "done" as const, result: { text: message } };
      refusal = check.refusal(
        { revision: check.objective.revision, message, end },
        { sources: [] },
      );
      await check.tools.invoke(
        "booking_outcome",
        { attempt, outcome: "booked", verifiedBy: "message", evidence: message },
        { toolCallId: "result" },
      );
      if (mode === "cut off") {
        w.pause();
        return { outcome: "failed", reason: "Interrupted", sources: [] };
      }
      return {
        outcome: "completed",
        saw: message,
        sources: [],
        decision: { revision: w.current().revision, message, end },
      };
    });
    await notices.check();
    await notices.flush();
    expect(refusal).toContain("booking_outcome");
    expect(notices.messages).toEqual([
      mode === "saved" ? message : "Here is where things stand. booked: " + message,
    ]);
    expect(w.ledger.objectives.nextReceipt(w.id)).toBeNull();
  },
);

test("a withdrawal cannot open a new request, and every open attempt counts for an additional booking", async () => {
  const w = await together();
  const run = w.bindings();
  await run("objective_chat", venue);
  await run("objective_message", request);
  const first = w.messages.bookings.history(w.id)[0]!.attempt;
  await run("objective_chat", venue);
  expect(
    await run("objective_message", { ...request, withdraw: first, text: "Change my request." }),
  ).toMatchObject({ kind: "denied", reason: expect.stringContaining("unanswered request") });
  const next = { ...request, chatId: "casper", additional: [first] };
  await run("objective_chat", next);
  await run("objective_message", next);
  const second = w.messages.bookings.history(w.id)[0]!.attempt;
  expect(second).not.toBe(first);
  for (const additional of [[first], [second]]) {
    await run("objective_chat", venue);
    expect(
      await run("objective_message", { ...request, additional, text: "Book Saturday too." }),
    ).toMatchObject({ kind: "denied", reason: expect.stringContaining("existing booking") });
  }
  expect(w.lines).toHaveLength(2);
});
