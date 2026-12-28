import { afterEach, expect, test } from "bun:test";
import type { ObjectiveGrant, ObjectiveResult } from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { exchange, startSession } from "./main-conversation-fixture.ts";
import { ObjectiveStore } from "./objective-store.ts";

const ledgers: Ledger[] = [];
afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close();
});
const ok = (result: ObjectiveResult) => {
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.objective;
};
const ana = { kind: "whatsapp", chatId: "ana-1" } as const;
const grant: ObjectiveGrant = {
  what: "Arrange dinner with Ana near her this week",
  actions: ["message", "call", "book"],
  contacts: [{ name: "Ana", destination: ana }, { role: "a restaurant near Ana" }],
  spend: { max: 60, currency: "EUR" },
};
const signal = new AbortController().signal;
function setup() {
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  const sessionId = "owner";
  startSession(ledger, sessionId);
  let now = Date.parse("2027-01-01T10:00:00Z");
  const store = new ObjectiveStore(ledger.database, { now: () => new Date(now) });
  const turn = {
    sessionId,
    id: exchange(
      ledger,
      sessionId,
      "Sort out dinner with Ana this week, somewhere near her, under €60.",
      "I'll arrange it.",
    ),
  };
  const author = { by: "kate" as const, turn, sources: [] };
  const { id, revision } = ok(
    store.create(
      { title: "Dinner", goal: grant.what, next: { kind: "wake" }, seenOpen: [] },
      author,
    ),
  );
  const allow = (terms = grant) =>
    ok(store.allowGrant(id, { grant: terms, expectedRevision: revision }, author));
  return {
    store,
    author,
    id,
    revision,
    allow,
    expire() {
      now += 60_000;
    },
  };
}

test("only the owner grants authority, bound to their latest instructions and the exact contact", () => {
  const { store, id, revision, allow } = setup();
  expect(
    store.allowGrant(id, { grant, expectedRevision: revision }, { by: "kate", sources: [] }),
  ).toMatchObject({ reason: "needs_owner" });
  const current = allow();
  const { grants } = store;
  expect(grants.permission(current, "calendar")).toBeUndefined();
  expect(grants.bind(current, "message", 0, { ...ana, chatId: "ana-2" }, signal)).toBeUndefined();
  expect(grants.bind(current, "message", 0, ana, signal)?.terms).toEqual(grant);
  expect(
    grants.bind(current, "book", 1, { kind: "site", origin: "https://bistro.example" }, signal)
      ?.terms,
  ).toEqual(grant);
  ok(
    store.update(
      id,
      { expectedRevision: current.revision, latest: { text: "New day" } },
      { by: "kate", sources: [] },
    ),
  );
  expect(grants.permission(current)?.terms).toEqual(grant);
  expect(store.ownerRevision(id)).toBe(current.revision);
  const updated = ok(
    store.update(
      id,
      { expectedRevision: store.read(id)!.revision, latest: { text: "Friday only" } },
      { by: "user" },
    ),
  );
  expect(store.ownerRevision(id)).toBe(updated.revision);
  expect(grants.permission(current)).toBeUndefined();
});

test("pause withdraws immediately and resuming cannot replay the old turn", async () => {
  const { store, id, allow, author } = setup();
  const current = allow();
  const live = store.grants.permission(current)!;
  let stopped = 0;
  store.grants.onWithdrawal(id, live.id, () => stopped++);
  const paused = ok(store.pause(id, { expectedRevision: current.revision }, author));
  expect(store.grants.current(id)).toBeUndefined();
  expect(paused.limits[0]?.previousGrant).toEqual(grant);
  expect(paused.limits[0]?.grant).toBeUndefined();
  await Promise.resolve();
  expect(stopped).toBe(1);
  const resumed = ok(
    store.update(id, { expectedRevision: paused.revision, next: { kind: "wake" } }, author),
  );
  expect(store.allowGrant(id, { grant, expectedRevision: resumed.revision }, author).ok).toBe(
    false,
  );
  expect(store.grants.current(id)).toBeUndefined();
});

test("only terms actually given constrain a grant, through the instant before expiry", () => {
  const { store, id, allow, expire } = setup();
  const { spend: _, ...rest } = grant;
  const current = allow({ ...rest, expires: "2027-01-01T10:01:00Z" });
  expect(store.grants.permission(current)?.terms).not.toHaveProperty("spend");
  expire();
  expect(store.grants.current(id)).toBeUndefined();
});
