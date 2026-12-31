import { ObjectiveWakes, type ObjectiveRunner } from "../apps/control/src/objective-wakes.ts";
import { currentOwner } from "../apps/control/src/routine-transcripts.ts";
import { ObjectiveMessages } from "../apps/control/src/objective-messages.ts";
import { expect, test, afterEach, setSystemTime, spyOn } from "bun:test";
import {
  createT3OperatorRuntime,
  FakeOperator,
  managerFor,
} from "../apps/control/src/runtime-fixture.ts";
import { brainObjectiveRunner } from "../apps/control/src/objective-runner.ts";
import {
  beginDeletion,
  startSession,
  exchange,
  excludeTask,
} from "../apps/control/src/main-conversation-fixture.ts";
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
      restart.messages.replies.pass(w.id, receipt.receiptId, {
        offer: ({ messages = [] }) => w.ordinary.push(...messages.map(({ text }) => text)),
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
  const reserve = (kind: "site" | "phone", via = w.messages, goal = original) =>
    via.bookings.claim(
      goal,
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
    sources: unknown[] = [],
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
        ({ message, check }) =>
        () => {
          sources.push(check.author.sources);
          messages.push(message!);
        },
    },
    { owner: currentOwner(), onArmed: () => {}, onError: (error) => errors.push(error) },
  );
  wakes.start();
  cleanup.push(async () => wakes.stop());
  return {
    messages,
    sources,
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
    let missingReport: string | undefined;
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
      missingReport = check.refusal(
        { revision: w.current().revision, message, end },
        { sources: [] },
      );
      if (mode === "cut off") {
        w.pause();
        return { outcome: "failed", reason: "Interrupted", sources: [] };
      }
      return {
        outcome: "completed",
        saw: message,
        sources: [],
        decision: {
          revision: w.current().revision,
          message,
          end,
          reportedBookings: [{ attempt, state: "booked" }],
        },
      };
    });
    await notices.check();
    await notices.flush();
    expect(refusal).toContain("booking_outcome");
    expect(missingReport).toContain("reportedBookings");
    expect(missingReport).toContain(attempt);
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
      { offer: ({ messages = [] }) => w.ordinary.push(...messages.map(({ text }) => text)) },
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
      offer: ({ messages = [] }) => w.ordinary.push(...messages.map(({ text }) => text)),
    });
    objectives.received(id, receipt.evidenceId);
  }
  expect(w.ordinary).toEqual(["Friday for both."]);
});

function paidDinner(fault?: "no_answer") {
  return ready({
    fault,
    purchase: {
      what: "Dinner",
      quantity: 1,
      maxTotal: 60,
      currency: "EUR",
      sellers: ["Lime House"],
      expires: "2099-01-01T00:00:00Z",
    },
  });
}

async function paidRequest(w: Awaited<ReturnType<typeof paidDinner>>) {
  const chat = w.open();
  await chat("lime", undefined, 1);
  await chat("lime", "Please reserve at €55", 1, {
    shop: "Lime House",
    items: [{ name: "Dinner", quantity: 1 }],
    currency: "EUR",
    total: 55,
  });
  const { attempt } = w.messages.bookings.history(w.id)[0]!;
  const record = (outcome: "booked" | "absent") =>
    chooseObjectiveTools([w.messages.bookings.offer(w.current())], w.current()).invoke(
      "booking_outcome",
      {
        attempt,
        outcome,
        verifiedBy: "venue",
        payment: outcome === "booked" ? "bought" : "failed",
        evidence:
          outcome === "booked" ? "Table and €55 charge confirmed." : "No reservation or charge.",
      },
      { toolCallId: "verify" },
    );
  return { attempt, record };
}

test("a late sent receipt reopens a paid request even after the venue found no booking or charge", async () => {
  const w = await paidDinner("no_answer");
  const { attempt, record } = await paidRequest(w);
  w.messages.bookings.reported(w.id, [{ attempt, state: "checking" }]);
  expect(await record("absent")).toMatchObject({ recorded: "absent" });
  w.ledger.objectives.purchases.reported(w.id);
  w.add("lime", "Please reserve at €55", "connector");
  expect(await w.messages.reconcile(w.id, new AbortController().signal)).toMatchObject({
    state: "sent",
  });
  const receipt = w.ledger.objectives.nextReceipt(w.id)!;
  expect(receipt.receiptId).toBe("message-late:" + attempt);
  expect(w.messages.bookings.get(attempt)).toMatchObject({ notice: null, reported: null });
  w.ledger.objectives.received(w.id, receipt.evidenceId);
  const notices = reports(w);
  w.pause();
  await notices.flush();
  expect(notices.messages).toEqual([
    expect.stringContaining("reservation request to Lime House went out"),
  ]);
  expect(w.messages.bookings.get(attempt)?.reported).toBe("checking");
});

test("the paused goal delivers Kate's own confirmation once for a paid table", async () => {
  const w = await paidDinner();
  const message = "Lime House has confirmed your table and the €55 payment.";
  const notices = reports(w, async (check) => {
    const invoke = () =>
      check.tools.invoke(
        "message_booking_receipt",
        { outcome: "bought" },
        { toolCallId: "result" },
      );
    await invoke();
    await invoke();
    const current = check.newFacts!(check.objective.revision);
    if (!check.orderOnly || !current) throw Error("Missing updated receipt");
    const result = {
      outcome: "completed" as const,
      saw: message,
      sources: [],
      decision: { revision: current.revision, message },
    };
    const reason = check.postPurchase!(result);
    if (reason) throw Error(reason);
    return result;
  });
  await paidRequest(w);
  w.pause();
  await notices.flush();
  w.add("lime", "Confirmed and paid.");
  const due = w.ledger.objectives.purchases.nextCheck(w.id)!;
  await notices.check(new Date(due).toISOString());
  await notices.flush();
  expect(w.current().isPaused).toBe(true);
  expect(w.messages.bookings.history(w.id)[0]?.state).toBe("booked");
  expect(w.ledger.objectives.nextReceipt(w.id)).toBeNull();
  expect(notices.messages).toEqual([message]);
});

test.each(["request", "withdrawal", "confirmed"])(
  "a definite delivery failure of the %s affects only what still depends on it",
  async (scene) => {
    const w = await together();
    const run = w.bindings();
    await run("objective_chat", venue);
    await run("objective_message", request);
    const row = w.messages.bookings.history(w.id)[0]!;
    if (scene === "withdrawal") {
      await run("objective_chat", venue);
      await run("objective_message", {
        ...venue,
        withdraw: row.attempt,
        text: "Please disregard the request.",
      });
      expect(w.messages.bookings.get(row.attempt)?.state).toBe("absent");
    }
    if (scene === "confirmed") w.messages.bookings.settle(row, "booked", "Confirmed by mail.");
    const { proposal } = w.ledger.database
      .query<{ proposal: string }, []>(
        "SELECT proposal FROM objective_messages ORDER BY rowid DESC LIMIT 1",
      )
      .get()!;
    expect(w.messages.failed(proposal)).toBe(true);
    expect(w.messages.bookings.get(row.attempt)?.state).toBe(
      scene === "withdrawal" ? "checking" : scene === "confirmed" ? "booked" : "absent",
    );
    expect(w.reserve("phone").kind).toBe(scene === "request" ? "claimed" : "denied");
  },
);

test.each(["quiet", "other news", "reported", "other attempt", "other state", "cancelled"])(
  "a stop remembers exactly which reservation news reached the owner after %s",
  async (mode) => {
    const w = await together();
    const run = w.bindings();
    await run("objective_chat", venue);
    await run("objective_message", request);
    const { attempt } = w.messages.bookings.history(w.id)[0]!;
    await run("booking_outcome", {
      attempt,
      outcome: "booked",
      verifiedBy: "message",
      evidence: "Lime House confirmed Friday.",
    });
    const reportsResult = mode === "reported" || mode === "cancelled";
    const message =
      mode === "quiet"
        ? undefined
        : reportsResult
          ? "Lime House confirmed Friday."
          : "Ana has read my note.";
    const notices = reports(w, async (check) => ({
      outcome: "completed",
      saw: "Checked dinner",
      sources: [],
      decision: {
        revision: check.objective.revision,
        message,
        reportedBookings:
          mode === "other news"
            ? undefined
            : [
                {
                  attempt: mode === "other attempt" ? "another" : attempt,
                  state: mode === "other state" ? "checking" : "booked",
                },
              ],
        progress: { next: { kind: "waiting", for: "person", text: "Waiting for Ana." } },
      },
    }));
    expect(await notices.check()).toMatchObject({ status: "completed" });
    expect(w.ledger.objectives.nextReceipt(w.id)).toBeNull();
    expect(w.messages.bookings.get(attempt)?.reported).toBe(reportsResult ? "booked" : null);
    if (mode === "cancelled")
      await w.bindings()("booking_outcome", {
        attempt,
        outcome: "cancelled",
        verifiedBy: "message",
        evidence: "Lime House confirmed the cancellation.",
      });
    w.pause();
    await notices.flush();
    expect(notices.explained).toEqual(
      mode === "reported"
        ? []
        : [expect.stringContaining(mode === "cancelled" ? "cancelled:" : "booked:")],
    );
    expect(notices.messages).toHaveLength(Number(!!message) + Number(mode !== "reported"));
    expect(w.ledger.objectives.nextReceipt(w.id)).toBeNull();
  },
);

test.each(["during a check", "between checks", "after restart"])(
  "stopping after a paid booking %s gives one report of both facts",
  async (phase) => {
    const w = await paidDinner();
    const bookAndStop = async () => {
      const { record } = await paidRequest(w);
      expect(await record("booked")).toMatchObject({ recorded: "booked" });
      w.pause();
    };
    if (phase === "after restart") await bookAndStop();
    const notices = reports(w, async () => {
      await bookAndStop();
      return { outcome: "failed", reason: "Interrupted", sources: [] };
    });
    if (phase === "between checks") await bookAndStop();
    if (phase === "during a check") await notices.check();
    await notices.flush();
    expect(notices.messages).toHaveLength(1);
    expect(notices.explained).toEqual([expect.stringContaining("EUR 55")]);
    const confirmation = w
      .current()
      .evidence.find((fact) => fact.text.includes("booked: Table and €55"));
    expect(confirmation?.sources).toHaveLength(1);
    expect(notices.sources).toEqual([confirmation!.sources]);
    expect(notices.messages[0]).toContain("EUR 55");
    expect(notices.messages[0]).toContain("Table and €55 charge confirmed.");
    expect(w.messages.bookings.history(w.id)[0]?.reported).toBe("booked");
    expect(w.ledger.objectives.purchases.updates(w.id)).toEqual([]);
    expect(w.ledger.objectives.nextReceipt(w.id)).toBeNull();
  },
);

test.each(["completed", "failed"] as const)(
  "a %s check determines whether a stop must still report the open request",
  async (outcome) => {
    const w = await together();
    const run = w.bindings();
    await run("objective_chat", venue);
    await run("objective_message", request);
    const { attempt } = w.messages.bookings.history(w.id)[0]!;
    const notices = reports(w, async (check) => ({
      ...(outcome === "completed"
        ? { outcome, saw: "Sent" }
        : { outcome, reason: "Could not finish" }),
      sources: [],
      decision: {
        revision: check.objective.revision,
        message:
          outcome === "completed"
            ? "Lime House received my request. No answer yet."
            : "I could not finish the check.",
        reportedBookings: outcome === "completed" ? [{ attempt, state: "checking" }] : undefined,
      },
    }));
    expect(await notices.check()).toMatchObject({ status: outcome });
    expect(w.messages.bookings.get(attempt)?.reported).toBe(
      outcome === "completed" ? "checking" : null,
    );
    w.pause();
    await notices.flush();
    expect(notices.explained).toEqual(
      outcome === "completed"
        ? []
        : [expect.stringContaining("reservation request to Lime House went out")],
    );
    if (outcome === "completed")
      expect(notices.messages).toEqual(["Lime House received my request. No answer yet."]);
    expect(w.ledger.objectives.nextReceipt(w.id)).toBeNull();
  },
);

test("the owner confirms that an uncertain reservation request was never delivered", async () => {
  const w = await together({ fault: "no_answer" });
  const run = w.bindings();
  await run("objective_chat", venue);
  await run("objective_message", request);
  const { attempt } = w.messages.bookings.history(w.id)[0]!;
  expect(w.reserve("phone").kind).toBe("denied");
  const turn = {
    sessionId: "owner",
    id: exchange(
      w.ledger,
      "owner",
      "The message never reached them. Go ahead and call.",
      "I'll call.",
    ),
  };
  const store = w.ledger.objectives;
  const result = store.allowGrant(
    w.id,
    {
      expectedRevision: w.current().revision,
      grant: store.grants.current(w.id)!.terms,
      undelivered: attempt,
    },
    { by: "kate", turn, sources: [] },
  );
  expect(result.ok).toBe(true);
  expect(store.pendingMessage(w.id)).toBeNull();
  expect(w.messages.bookings.get(attempt)?.state).toBe("absent");
  expect(w.reserve("phone", w.messages, w.current()).kind).toBe("claimed");
});

test("a confirmed payment alone leaves the venue's reply outstanding at a stop", async () => {
  const w = await paidDinner();
  const { attempt } = await paidRequest(w);
  const payment = w.messages.bookings.get(attempt)!.payment!;
  expect(w.ledger.objectives.purchases.settle(w.id, payment, "bought")).toBe(true);
  w.pause();
  const notices = reports(w);
  await notices.flush();
  expect(notices.messages).toContainEqual(expect.stringContaining("EUR 55"));
  expect(notices.messages).toContainEqual(expect.stringContaining("haven't verified the outcome"));
});

test.each(["reported", "deleted", "different payment"])(
  "a payment notice omits a %s reservation",
  async (mode) => {
    const w = await paidDinner();
    const { attempt, record } = await paidRequest(w);
    expect(await record("booked")).toMatchObject({ recorded: "booked" });
    const bookings = w.messages.bookings;
    if (mode === "reported") bookings.reported(w.id, [{ attempt, state: "booked" }]);
    if (mode === "deleted") {
      startSession(w.ledger, "other");
      beginDeletion(w.ledger, "other", "owner")();
      expect(w.current().isUnconfirmed).toBe(true);
    } else if (mode === "different payment") {
      const goal = w.current();
      expect(bookings.confirmation(goal, "different-order")).toBeUndefined();
      expect(bookings.confirmation(goal, bookings.get(attempt)!.payment!)?.fact.text).toContain(
        "Table and €55",
      );
      return;
    } else w.pause();
    const notices = reports(w);
    await notices.flush();
    expect(notices.messages).toContainEqual(expect.stringContaining("EUR 55"));
    expect(notices.messages.join(" ")).not.toContain("Table and €55");
    expect(notices.messages.join(" ")).not.toContain("Lime House");
    expect(notices.explained).not.toContainEqual(expect.stringContaining("EUR 55"));
  },
);

test.each([
  ["during a check", "checking", "payment or guarantee may have gone through"],
  ["between checks", "checking", "payment or guarantee may have gone through"],
  ["after restart", "checking", "payment or guarantee may have gone through"],
  ["after restart", "bought", "payment is confirmed"],
  ["after restart", "failed", "No EUR 55 charge was made"],
] as const)(
  "stopping an uncertain paid checkout %s with payment %s reports both once",
  async (phase, state, notice) => {
    const w = await paidDinner();
    const orders = w.ledger.objectives.purchases;
    const stop = () => {
      expect(
        w.messages.bookings.claim(
          w.current(),
          {
            attempt: "table",
            contact: 1,
            booking: true,
            destination: { kind: "site", origin: "https://lime.example" },
            order: {
              shop: "Lime House",
              items: [{ name: "Dinner", quantity: 1 }],
              currency: "EUR",
              total: 55,
            },
            offer: "Friday table for two",
          },
          new AbortController().signal,
        ),
      ).toMatchObject({ kind: "claimed" });
      if (state !== "checking") {
        const payment = w.messages.bookings.get("table")!.payment!;
        expect(orders.settle(w.id, payment, state)).toBe(true);
      }
      w.pause();
    };
    if (phase === "after restart") stop();
    const notices = reports(w, async () => {
      stop();
      return { outcome: "failed", reason: "Interrupted", sources: [] };
    });
    if (phase === "between checks") stop();
    if (phase === "during a check") await notices.check();
    await notices.flush();
    expect(notices.messages).toHaveLength(state === "checking" ? 2 : 1);
    if (state === "checking") {
      expect(notices.messages[0]).toContain("Check for a bank prompt now");
      expect(notices.messages[0]).toContain("EUR 55");
    }
    const report = notices.messages.at(-1);
    expect(report).toContain("Friday table for two");
    expect(report).toContain("EUR 55");
    expect(report).toContain(notice);
    expect(report).not.toContain("bank prompt");
    expect(w.messages.bookings.history(w.id)[0]?.reported).toBe("checking");
    expect(orders.updates(w.id)).toEqual([]);
    expect(orders.pending(w.id)).toHaveLength(state === "checking" ? 1 : 0);
    expect(w.ledger.objectives.nextReceipt(w.id)).toBeNull();
  },
);

test("a stop reports a separate completed purchase before the unverified table", async () => {
  const w = await paidDinner();
  const { purchases, bookings } = w.ledger.objectives;
  const signal = new AbortController().signal;
  const order = purchases.claim(
    w.current(),
    {
      shop: "Lime House",
      items: [{ name: "Dinner voucher", quantity: 1 }],
      currency: "EUR",
      total: 39,
    },
    signal,
    { independent: true },
  );
  if (order.kind !== "claimed") throw Error("Expected an order");
  expect(purchases.settle(w.id, order.attempt, "bought")).toBe(true);
  expect(
    bookings.claim(
      w.current(),
      {
        attempt: "separate-table",
        contact: 1,
        booking: true,
        destination: { kind: "site", origin: "https://lime.example" },
        offer: "Friday table for two",
      },
      signal,
    ),
  ).toMatchObject({ kind: "claimed" });
  w.pause();
  const notices = reports(w);
  await notices.flush();
  expect(notices.messages).toHaveLength(2);
  expect(notices.messages[0]).toContain("EUR 39");
  expect(notices.messages[0]).not.toContain("Friday table");
  expect(notices.messages[1]).toContain("Friday table for two");
  expect(notices.messages[1]).not.toContain("EUR 39");
  expect(purchases.updates(w.id)).toEqual([]);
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
    { offer: ({ messages = [] }) => w.ordinary.push(...messages.map(({ text }) => text)) },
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
