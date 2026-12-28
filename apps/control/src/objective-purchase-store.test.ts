import { afterEach, expect, test } from "bun:test";
import { type ObjectiveResult, type PurchaseTerms } from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { append, exchange, startSession } from "./main-conversation-fixture.ts";
import { ObjectiveStore } from "./objective-store.ts";
import { ObjectivePurchases } from "./objective-purchase-store.ts";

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
afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close();
});

function setup() {
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  const sessionId = "today";
  startSession(ledger, sessionId);
  let now = Date.parse("2027-01-01T10:00:00Z");
  const store = new ObjectiveStore(ledger.database, { now: () => new Date(now) });
  const connect = () => new ObjectivePurchases(ledger.database, store, () => now);
  const purchases = connect();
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
  const allow = (expectedRevision = initial.revision) =>
    ok(store.allowPurchase(initial.id, { expectedRevision, terms }, author));
  return {
    ledger,
    store,
    author,
    initial,
    purchases,
    connect,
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
  const { purchases, allow, expire } = setup();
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
  const again = allow(resumed.revision);
  const ended = ok(
    store.end(
      id,
      { expectedRevision: again.revision, state: "stopped", result: { text: "Stopped" } },
      author,
    ),
  );
  for (const old of [again, ended]) expect(purchases.permission(old)).toBeUndefined();
});

test("a lost answer stays open across connections. Only an identical proven failure can retry once", () => {
  const { allow, purchases, connect } = setup();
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
  expect(next.settle(id, first.attempt, "failed")).toBe(true);
  for (const change of [
    { total: 99 },
    { shop: "Another Hall" },
    { delivery: "mail" },
    { items: [{ name: "Another show", quantity: 2 }] },
  ])
    expect(next.claim(objective, { ...order, ...change }, signal).kind).toBe("denied");
  const second = next.claim(objective, order, signal);
  if (second.kind !== "claimed") throw new Error(second.reason);
  expect(next.settle(id, first.attempt, "failed")).toBe(false);
  expect(next.settle(id, second.attempt, "bought")).toBe(true);
  expect(next.claim(objective, order, signal).kind).toBe("denied");
  expect(next.claim(allow(objective.revision), order, signal).kind).toBe("denied");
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
  const merged = ok(
    store.merge(
      {
        from: { id: first.id, expectedRevision: first.revision },
        into: { id: second.id, expectedRevision: second.revision },
      },
      author,
    ),
  );
  expect(merged.limits.some((limit) => limit.purchase)).toBe(false);
  expect(purchases.permission(merged)).toBeUndefined();
  expect(purchases.permission(first)).toBeUndefined();
});
