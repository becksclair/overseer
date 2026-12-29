import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ObjectiveResult, type PurchaseTerms } from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { append, exchange, reset, startSession } from "./main-conversation-fixture.ts";
import { ObjectiveStore } from "./objective-store.ts";
import { seenByOthers } from "./objective-changes.ts";

const terms: PurchaseTerms = {
  what: "Lanterns at Lake Hall",
  quantity: 2,
  maxTotal: 100,
  currency: "EUR",
  sellers: ["venue box office"],
  expires: "2027-01-02T18:00:00Z",
};
const order = {
  shop: "Lake Hall",
  items: [{ name: "Lanterns", quantity: 2 }],
  total: 100,
  currency: "EUR",
};
const ok = (result: ObjectiveResult) => {
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.objective;
};
const signal = new AbortController().signal;
const ledgers: Ledger[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true });
});

function setup(path = ":memory:") {
  const ledger = new Ledger(path);
  ledgers.push(ledger);
  const sessionId = "today";
  startSession(ledger, sessionId);
  let now = Date.parse("2027-01-01T10:00:00Z");
  const store = new ObjectiveStore(ledger.database, { now: () => new Date(now) });
  const connect = () => {
    const second = new Ledger(path);
    ledgers.push(second);
    return new ObjectiveStore(second.database, { now: () => new Date(now) }).purchases;
  };
  const purchases = store.purchases;
  const turn = {
    sessionId,
    id: exchange(
      ledger,
      sessionId,
      "Buy two tickets at the venue up to €100 including fees by tomorrow at six.",
      "I'll get those.",
    ),
  };
  const author = { by: "kate" as const, turn, sources: [] };
  const initial = ok(
    store.create(
      { title: "Tickets", goal: terms.what, next: { kind: "wake" }, seenOpen: [] },
      author,
    ),
  );
  const fresh = () => ({
    ...author,
    turn: {
      sessionId,
      id: exchange(ledger, sessionId, "Please buy two more on those terms.", "I will."),
    },
  });
  const allow = (expectedRevision = initial.revision) =>
    ok(
      store.allowPurchase(
        initial.id,
        { expectedRevision, terms },
        expectedRevision === initial.revision ? author : fresh(),
      ),
    );
  return {
    ledger,
    store,
    author,
    initial,
    purchases,
    connect,
    fresh,
    rewind() {
      now = Date.parse(terms.expires) - 1;
    },
    allow,
    expire() {
      now = Date.parse(terms.expires);
    },
  };
}

test("only an owner turn can give or widen permission, in chat or on a call", () => {
  const { initial, store, purchases, allow, ledger } = setup();
  const { id } = initial;
  expect(purchases.permission(initial)).toBeUndefined();
  const granted = allow();
  expect(purchases.permission(granted)?.terms.maxTotal).toBe(100);
  const input = { expectedRevision: granted.revision, terms: { ...terms, maxTotal: 110 } };
  for (const by of ["user", "kate", "overseer"] as const)
    expect(store.allowPurchase(id, input, { by, sources: [] })).toMatchObject({
      ok: false,
      reason: "needs_owner",
    });
  append(ledger, "today", {
    type: "AssistantTurnFinal",
    eventId: "reply",
    payload: { turnId: "a", text: "Make it 110?" },
  } as Parameters<typeof append>[2]);
  const author = { by: "kate" as const, sources: [], turn: { sessionId: "today", id: "reply" } };
  expect(store.allowPurchase(id, input, author).ok).toBe(false);
  author.turn.id = "voice:call-1:item-1";
  append(ledger, "today", {
    type: "UserTurnFinal",
    eventId: author.turn.id,
    payload: { turnId: "b", text: "Yes, 110 all in." },
  } as Parameters<typeof append>[2]);
  const changed = ok(store.allowPurchase(id, input, author));
  expect(purchases.permission(granted)).toBeUndefined();
  expect(purchases.permission(changed)?.terms.maxTotal).toBe(110);
});

test("exact quantity across lines, currency and all-in amount, including expiry at the boundary", () => {
  const { purchases, allow, expire, rewind } = setup();
  const objective = allow();
  for (const change of [
    { total: 100.01 },
    { currency: "USD" },
    { items: [{ name: "One left", quantity: 1 }] },
    { items: [...order.items, { name: "Extra", quantity: 1 }] },
    { total: NaN },
    { pay_with: "4111111111111111" },
  ])
    expect(purchases.claim(objective, { ...order, ...change }, signal).kind).toBe("denied");
  expect(purchases.attempt(objective.id)).toBeNull();
  expire();
  expect(purchases.permission(objective)).toBeUndefined();
  rewind();
  expect(purchases.claim(objective, order, signal).kind).toBe("denied");
});

test("pause then resume, ending and cancellation cannot revive a permission", () => {
  const { store, author, purchases, allow } = setup();
  const objective = allow();
  const { id } = objective;
  expect(purchases.claim(objective, order, AbortSignal.abort()).kind).toBe("denied");
  const paused = ok(store.pause(id, { expectedRevision: objective.revision }, author));
  const resumed = ok(
    store.update(id, { expectedRevision: paused.revision, next: { kind: "wake" } }, author),
  );
  for (const old of [objective, paused, resumed])
    expect(purchases.claim(old, order, signal).kind).toBe("denied");
  expect(resumed.limits).toEqual([]);
  const again = allow(resumed.revision);
  expect(again.limits).toHaveLength(1);
  const ended = ok(
    store.end(
      id,
      { expectedRevision: again.revision, state: "stopped", result: { text: "Stopped" } },
      author,
    ),
  );
  for (const old of [again, ended]) expect(purchases.permission(old)).toBeUndefined();
});

test("the condition stays with the order across a restart and leaves with the permission", () => {
  const path = mkdtempSync(join(tmpdir(), "objective-condition-"));
  directories.push(path);
  const { store, initial, author, connect } = setup(join(path, "ledger"));
  const condition = "Once the public discount starts, no membership.";
  const goal = ok(
    store.allowPurchase(
      initial.id,
      {
        expectedRevision: initial.revision,
        terms: { ...terms, condition },
      },
      author,
    ),
  );
  const purchases = connect();
  expect(purchases.permission(goal)?.terms.condition).toBe(condition);
  ok(store.pause(goal.id, { expectedRevision: goal.revision }, author));
  expect(purchases.permission(goal)).toBeUndefined();
});

test("a lost answer stays open across connections until certain failure or success", () => {
  const path = mkdtempSync(join(tmpdir(), "objective-claim-"));
  directories.push(path);
  const { allow, purchases, connect, store, fresh, author } = setup(join(path, "ledger"));
  const objective = allow();
  const { id } = objective;
  const first = purchases.claim(
    objective,
    {
      ...order,
      items: [
        { name: "Lanterns", quantity: 1 },
        { name: "Lanterns", quantity: 1 },
      ],
    },
    signal,
  );
  if (first.kind !== "claimed") throw new Error(first.reason);
  const next = connect();
  expect(next.claim(objective, order, signal).kind).toBe("denied");
  const grant = { expectedRevision: objective.revision, terms };
  expect(store.allowPurchase(id, grant, fresh()).ok).toBe(false);
  expect(next.settle(id, first.attempt, "failed")).toBe(true);
  const second = next.claim(
    objective,
    { ...order, shop: "Another Hall", total: 80, delivery: "mail" },
    signal,
  );
  if (second.kind !== "claimed") throw new Error(second.reason);
  expect(next.settle(id, first.attempt, "failed")).toBe(false);
  expect(next.settle(id, second.attempt, "bought")).toBe(true);
  expect(next.claim(objective, order, signal).kind).toBe("denied");
  expect(store.allowPurchase(id, grant, author).ok).toBe(false);
  expect(store.allowPurchase(id, grant, fresh()).ok).toBe(false);
  const again = ok(store.allowPurchase(id, { ...grant, afterOrders: [second.attempt] }, fresh()));
  expect(next.orders(id)).toMatchObject([{ attempt: second.attempt, total: 80, quantity: 2 }]);
  expect(next.claim(again, order, signal).kind).toBe("claimed");
});

test("the permission is never copied when objectives merge", () => {
  const { store, author, purchases, allow } = setup();
  const first = allow();
  const second = ok(
    store.create(
      { title: "Other show", goal: "Watch the sale", next: { kind: "wake" }, seenOpen: [first.id] },
      author,
    ),
  );
  const from = { id: first.id, expectedRevision: first.revision };
  const into = { id: second.id, expectedRevision: second.revision };
  expect(store.merge({ from, into }, author).ok).toBe(false);
  expect(purchases.permission(first)).toBeDefined();
  const merged = ok(store.merge({ from: into, into: from }, author));
  expect(purchases.permission(merged)).toEqual(purchases.permission(first));
});

const offer = (quantity: number) => ({
  ...order,
  items: [
    { name: "Pair", quantity },
    { name: "Service fee", quantity: 0 },
  ],
});

test("the owner can allow fewer units, and a fee is part of the price only", () => {
  const { store, initial, author, purchases } = setup();
  const objective = ok(
    store.allowPurchase(
      initial.id,
      { expectedRevision: initial.revision, terms: { ...terms, minimum: 2, quantity: 4 } },
      author,
    ),
  );
  for (const units of [0, 1, 5])
    expect(purchases.claim(objective, offer(units), signal).kind).toBe("denied");
  expect(purchases.claim(objective, offer(2), signal).kind).toBe("claimed");
});

test("only the owner's purchase ceiling applies, including corrections on the same turn", () => {
  const { store, initial, author, purchases, fresh } = setup();
  const id = initial.id;
  const snacks = ok(
    store.update(
      id,
      {
        expectedRevision: initial.revision,
        limits: [{ op: "add", text: "For snacks", spend: { max: 20, currency: "EUR" } }],
      },
      author,
    ),
  );
  const price = (expectedRevision: number, maxTotal: number, by = author) =>
    store.allowPurchase(id, { expectedRevision, terms: { ...terms, maxTotal } }, by);
  const mistake = ok(price(snacks.revision, 10));
  const corrected = ok(price(mistake.revision, 100));
  expect(purchases.permission(corrected)?.terms.maxTotal).toBe(100);
  const lower = ok(price(corrected.revision, 80, fresh()));
  expect(price(lower.revision, 100).ok).toBe(false);
  expect(purchases.claim(lower, order, signal).kind).toBe("denied");
  expect(purchases.claim(lower, { ...order, total: 80 }, signal).kind).toBe("claimed");
});

test("an order initially believed to have failed can still be confirmed before a retry", () => {
  const { allow, purchases } = setup();
  const objective = allow();
  const first = purchases.claim(objective, order, signal);
  if (first.kind !== "claimed") throw new Error(first.reason);
  expect(purchases.settle(objective.id, first.attempt, "failed")).toBe(true);
  expect(purchases.settle(objective.id, first.attempt, "bought")).toBe(true);
  expect(purchases.claim(objective, order, signal).kind).toBe("denied");
});

test("a merge cannot lose an unclear order or spend a second permission after it was bought", () => {
  const { store, allow, author, purchases, fresh } = setup();
  const source = allow();
  const other = ok(
    store.create(
      { title: "Same show", goal: terms.what, next: { kind: "wake" }, seenOpen: [source.id] },
      author,
    ),
  );
  const target = ok(
    store.allowPurchase(other.id, { terms, expectedRevision: other.revision }, fresh()),
  );
  const merge = () =>
    store.merge(
      {
        from: { id: source.id, expectedRevision: source.revision },
        into: { id: target.id, expectedRevision: target.revision },
      },
      author,
    );
  const first = purchases.claim(source, order, signal);
  if (first.kind !== "claimed") throw new Error(first.reason);
  expect(merge().ok).toBe(false);
  expect(purchases.settle(source.id, first.attempt, "bought")).toBe(true);
  const merged = ok(merge());
  expect(purchases.claim(merged, order, signal).kind).toBe("denied");
  expect(merged.limits).toEqual([]);
});

test("kept-out terms never appear in other readers' views", () => {
  const { store, initial, author } = setup();
  const kept = ok(
    store.allowPurchase(
      initial.id,
      { terms, expectedRevision: initial.revision },
      { ...author, sources: "kept-out" },
    ),
  );
  expect(store.read(kept.id)!.limits[0]?.purchase).toBeDefined();
  expect(seenByOthers(store.read(kept.id)!).limits[0]?.purchase).toBeUndefined();
  expect(JSON.stringify(seenByOthers(store.read(kept.id)!).limits)).not.toContain(
    "venue box office",
  );
});

test.each(["pause", "end", "reset"])(
  "%s withdraws permission but retains the attempt for checking",
  (action) => {
    const { store, allow, author, purchases, ledger } = setup();
    const { id, revision } = allow();
    const first = purchases.claim(store.read(id)!, order, signal);
    if (first.kind !== "claimed") throw new Error(first.reason);
    if (action === "reset") reset(ledger, "today");
    else if (action === "pause") ok(store.pause(id, { expectedRevision: revision }, author));
    else
      ok(
        store.end(
          id,
          { expectedRevision: revision, state: "stopped", result: { text: "Finished" } },
          author,
        ),
      );
    expect(store.read(id)!.limits.some((limit) => limit.purchase)).toBe(false);
    expect(purchases.outstanding()).toEqual([{ id, attempt: first.attempt }]);
    expect(purchases.settle(id, first.attempt, "bought")).toBe(true);
    expect(purchases.outstanding()).toEqual([]);
  },
);

test("the last permission check and claim share the write transaction", () => {
  const { ledger, store, allow, purchases } = setup();
  const objective = allow();
  const read = store.readable.bind(store);
  let inTransaction = false;
  store.readable = (id) => {
    inTransaction = ledger.database.inTransaction;
    return read(id);
  };
  expect(purchases.claim(objective, order, signal).kind).toBe("claimed");
  expect(inTransaction).toBe(true);
});

test.each(["raise", "retry", "merge", "also bought"])("a late receipt survives %s", (scenario) => {
  const { store, purchases, allow, author, fresh, ledger } = setup();
  const original = allow();
  const first = purchases.claim(original, order, signal);
  if (first.kind !== "claimed") throw new Error(first.reason);
  expect(purchases.settle(original.id, first.attempt, "failed")).toBe(true);
  expect(
    store.allowPurchase(original.id, { expectedRevision: original.revision, terms }, author).ok,
  ).toBe(false);
  let current = original;
  if (scenario === "raise")
    current = ok(
      store.allowPurchase(
        original.id,
        { expectedRevision: original.revision, terms: { ...terms, maxTotal: 110 } },
        fresh(),
      ),
    );
  else if (scenario === "merge") {
    const second = ok(
      store.create(
        { title: "Same show", goal: terms.what, next: { kind: "wake" }, seenOpen: [original.id] },
        fresh(),
      ),
    );
    const grant = ok(
      store.allowPurchase(second.id, { expectedRevision: second.revision, terms }, fresh()),
    );
    current = ok(
      store.merge(
        {
          from: { id: original.id, expectedRevision: original.revision },
          into: { id: grant.id, expectedRevision: grant.revision },
        },
        author,
      ),
    );
  } else {
    const next = purchases.claim(original, order, signal);
    if (next.kind !== "claimed") throw new Error(next.reason);
    expect(
      purchases.settle(original.id, next.attempt, scenario === "retry" ? "failed" : "bought"),
    ).toBe(true);
  }
  if (scenario === "merge")
    ledger.database.query("DELETE FROM objectives WHERE objective_id=?").run(original.id);
  expect(purchases.settle(original.id, first.attempt, "bought")).toBe(true);
  expect(purchases.claim(current, order, signal).kind).toBe("denied");
  expect(purchases.attempts(current.id).filter((row) => row.state === "bought")).toHaveLength(
    scenario === "also bought" ? 2 : 1,
  );
});

test("merging a separate completed purchase leaves the other permission in place", () => {
  const { store, purchases, allow, author, fresh } = setup();
  const source = allow();
  const claim = purchases.claim(source, order, signal);
  if (claim.kind !== "claimed") throw new Error(claim.reason);
  purchases.settle(source.id, claim.attempt, "bought");
  const other = ok(
    store.create(
      {
        title: "Another show",
        goal: "Another concert",
        next: { kind: "wake" },
        seenOpen: [source.id],
      },
      fresh(),
    ),
  );
  const grant = ok(
    store.allowPurchase(
      other.id,
      { expectedRevision: other.revision, terms: { ...terms, what: "Another concert" } },
      fresh(),
    ),
  );
  const combined = ok(
    store.merge(
      {
        from: { id: source.id, expectedRevision: source.revision },
        into: { id: grant.id, expectedRevision: grant.revision },
        differentPurchases: true,
      },
      author,
    ),
  );
  expect(purchases.permission(combined)?.terms.what).toBe("Another concert");
});

test("a merge of unrelated purchases must keep the active permission on the surviving objective", () => {
  const { store, allow, author, fresh } = setup();
  const active = allow();
  const other = ok(
    store.create(
      {
        title: "Another show",
        goal: "Another concert",
        next: { kind: "wake" },
        seenOpen: [active.id],
      },
      fresh(),
    ),
  );
  expect(
    store.merge(
      {
        from: { id: active.id, expectedRevision: active.revision },
        into: { id: other.id, expectedRevision: other.revision },
        differentPurchases: true,
      },
      author,
    ),
  ).toMatchObject({ ok: false, reason: "invalid" });
  expect(store.purchases.permission(active)).toBeDefined();
});

test("dinner and an independently authorized ticket order have separate ceilings on one goal", () => {
  const { ledger, store, author, initial, purchases } = setup();
  const id = initial.id;
  const grant = {
    what: "Book dinner",
    actions: ["book" as const],
    contacts: [{ role: "a nearby restaurant" }],
    spend: { max: 40, currency: "EUR" },
  };
  const permission = { ...terms, maxTotal: 55 };
  const ownerTurn = (text: string) => ({
    ...author,
    turn: { sessionId: "today", id: exchange(ledger, "today", text, "Understood.") },
  });
  const tickets = ok(
    store.allowPurchase(
      id,
      { terms: permission, expectedRevision: initial.revision },
      ownerTurn("Please get the tickets up to €55."),
    ),
  );
  const both = ok(
    store.allowGrant(
      id,
      { grant, expectedRevision: tickets.revision },
      ownerTurn("Also book dinner nearby up to €40."),
    ),
  );
  const buy = (total: number) =>
    purchases.claim(both, { ...order, total }, signal, { independent: true });
  expect(purchases.claim(both, { ...order, total: 50 }, signal)).toMatchObject({ kind: "denied" });
  expect(buy(56)).toMatchObject({ kind: "denied" });
  expect(buy(50)).toMatchObject({ kind: "claimed" });
});

test("a purchase confirmed with a reservation cannot shed its grant by changing the purpose", () => {
  const { store, author, initial, purchases } = setup();
  const current = ok(
    store.allowGrant(
      initial.id,
      {
        grant: {
          what: terms.what,
          actions: ["book"],
          contacts: [{ role: "venue" }],
          spend: { max: 40, currency: "EUR" },
        },
        purchase: terms,
        expectedRevision: initial.revision,
      },
      author,
    ),
  );
  expect(purchases.claim(current, order, signal, { independent: true })).toMatchObject({
    kind: "denied",
  });
  expect(purchases.claim(current, { ...order, total: 40 }, signal)).toMatchObject({
    kind: "claimed",
  });
});
