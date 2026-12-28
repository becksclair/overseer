import { createPurchaseJudge } from "@overseer/provider-openai";
import { ObjectiveTool } from "./objective-tool.ts";
import { afterEach, expect, test } from "bun:test";
import type { ObjectiveGrant, ObjectiveResult } from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { exchange, startSession, excludeTask } from "./main-conversation-fixture.ts";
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
    ledger,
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

test("the latest change shows the owner's words and just the terms they changed", () => {
  const { store, ledger, id, author, allow } = setup();
  const first = allow();
  expect(store.agreementChange(first)).toBeUndefined();
  const owner = "I can do up to €75 for dinner. Everything else stays the same.";
  const turn = { sessionId: "owner", id: exchange(ledger, "owner", owner, "Got it.") };
  const spend = { max: 75, currency: "EUR" };
  const revised = ok(
    store.allowGrant(
      id,
      {
        expectedRevision: first.revision,
        grant: { ...grant, spend },
      },
      { ...author, turn, read: [author.turn] },
    ),
  );
  expect(store.agreementChange(revised)).toEqual({
    at: revised.updatedAt,
    owner,
    changes: { spend: { before: grant.spend, now: spend } },
  });

  const friday = "Move dinner to Friday. No price limit.";
  const what = "Arrange dinner with Ana near her on Friday";
  const renewed = ok(
    store.allowGrant(
      id,
      {
        expectedRevision: revised.revision,
        grant: { ...grant, what, spend: undefined },
      },
      {
        ...author,
        turn: { sessionId: "owner", id: exchange(ledger, "owner", friday, "Understood.") },
      },
    ),
  );
  expect(store.agreementChange(renewed)).toEqual({
    at: renewed.updatedAt,
    owner: friday,
    changes: { what: { before: grant.what, now: what }, spend: { before: spend, now: null } },
  });
  // The merged goal's older history cannot supersede the latest change.
  const combined = {
    ...revised,
    limits: [...revised.limits, ...renewed.limits.filter((l) => l.previousGrant)],
  };
  expect(store.agreementChange(combined)).toEqual(store.agreementChange(revised));
  excludeTask(ledger, "owner", turn.id);
  expect(store.agreementChange(revised)?.owner).toBeNull();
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

test("a fabricated turn and an unconfirmed plan cannot authorize contact", () => {
  const { store, ledger, id, author, revision } = setup();
  expect(
    store.allowGrant(
      id,
      { grant, expectedRevision: revision },
      { ...author, turn: { sessionId: "owner", id: "missing" } },
    ).ok,
  ).toBe(false);
  excludeTask(ledger, "owner", author.turn.id);
  const held = store.read(id)!;
  expect(held.isUnconfirmed).toBe(true);
  const turn = { sessionId: "owner", id: exchange(ledger, "owner", "Send it.", "OK.") };
  expect(
    store.allowGrant(
      id,
      { grant, expectedRevision: held.revision, next: { kind: "wake" } },
      { ...author, turn },
    ),
  ).toMatchObject({
    ok: false,
    reason: "invalid",
    message: expect.stringContaining("until the owner has confirmed the objective"),
  });
  expect(store.grants.current(id)).toBeUndefined();
});

test("an earlier goal deadline ends a longer permission", () => {
  const { store, id, allow, expire } = setup();
  const goal = allow({ ...grant, expires: "2027-01-03T00:00:00Z" });
  ok(
    store.update(
      id,
      { expectedRevision: goal.revision, until: "2027-01-01T10:01:00Z" },
      { by: "user" },
    ),
  );
  expect(store.grants.current(id)).toBeDefined();
  expire();
  expect(store.grants.current(id)).toBeUndefined();
});

test("rechecking the owner's reply can supersede instructions without granting a new permission", async () => {
  const { store, ledger, id, author, allow } = setup();
  const goal = allow();
  const tool = new ObjectiveTool(
    ledger,
    { sessionId: "owner", lane: "work" },
    () => author.turn,
    () => false,
  );
  const change = (fields: object) =>
    tool.invoke(
      { request: { action: "update", id, expectedRevision: store.read(id)!.revision, ...fields } },
      [],
      true,
    );
  expect(await change({ latest: { text: "Saturday instead." } })).toMatchObject({
    data: { ok: true },
  });
  expect(store.ownerRevision(id)).toBe(store.read(id)!.revision);
  expect(store.grants.permission(goal, "call")).toBeUndefined();
  expect(store.grants.permission(goal, "message")).toBeUndefined();
  expect(await change({ limits: [{ op: "add", text: "A hotel too" }] })).toMatchObject({
    data: { ok: false, reason: "needs_owner" },
  });
});

test("merging a limit into the goal retires work that predates it even without an owner turn", () => {
  const { store, id, ledger, allow } = setup();
  const goal = allow();
  const turn = { sessionId: "owner", id: exchange(ledger, "owner", "At most €40.", "Got it.") };
  const other = ok(
    store.create(
      {
        title: "Dinner budget",
        goal: "Spend at most €40",
        next: { kind: "wake" },
        limits: [{ op: "add", text: "At most €40", spend: { currency: "EUR", max: 40 } }],
        seenOpen: [id],
      },
      { by: "kate", turn, sources: [] },
    ),
  );
  const merged = ok(
    store.merge(
      {
        from: { id: other.id, expectedRevision: other.revision },
        into: { id, expectedRevision: goal.revision },
      },
      { by: "kate", sources: [] },
    ),
  );
  expect(store.ownerRevision(id)).toBe(merged.revision);
  expect(store.grants.permission(goal, "call")).toBeUndefined();
  expect(store.grants.permission(goal, "message")).toBeUndefined();
  expect(store.grants.permission(merged, "message")).toBeDefined();
});

test("the owner corrects the budget once, and Kate can correct the proposal on that turn", async () => {
  const { ledger, store, id, revision } = setup();
  const ownerWords = "Sí, pero baja el tope a 45 €.";
  const turn = { sessionId: "owner", id: exchange(ledger, "owner", ownerWords, "Entendido.") };
  const tool = new ObjectiveTool(
    ledger,
    { sessionId: "owner", lane: "work" },
    () => turn,
    () => false,
  );
  const ask = (max: number) =>
    tool.invoke(
      {
        request: {
          action: "allow_grant",
          id,
          expectedRevision: revision,
          grant: { ...grant, spend: { currency: "EUR", max } },
          next: { kind: "wake" },
        },
      },
      [],
      false,
      async ({ grant: proposal }) =>
        proposal?.spend?.max === 45 ? true : { different: ["limit"] },
    );
  expect(await ask(60)).toMatchObject({
    kind: "denied",
    ownerWords: [ownerWords],
    different: ["limit"],
  });
  expect(store.grants.current(id)).toBeUndefined();
  expect(await ask(45)).toMatchObject({ data: { ok: true } });
  expect(store.grants.current(id)?.terms.spend?.max).toBe(45);
});

test.each(["timeout", "unavailable"])(
  "confirmation %s leaves the goal without permission and explains the outage",
  async (mode) => {
    const { ledger, store, id, revision, author } = setup();
    const tool = new ObjectiveTool(
      ledger,
      { sessionId: "owner", lane: "work" },
      () => author.turn,
      () => false,
    );
    let attempts = 0;
    const judge = createPurchaseJudge({
      apiKey: "fixture",
      timeoutMs: 1,
      fetch: (async (_url, init) => {
        attempts++;
        if (mode === "unavailable") return new Response(null, { status: 503 });
        const deadline = init!.signal!;
        deadline.throwIfAborted();
        return new Promise<Response>((_, reject) =>
          deadline.addEventListener("abort", () => reject(deadline.reason), { once: true }),
        );
      }) as typeof fetch,
    });
    const result = await tool.invoke(
      {
        request: {
          action: "allow_grant",
          id,
          expectedRevision: revision,
          grant,
          next: { kind: "wake" },
        },
      },
      [],
      false,
      judge,
    );
    expect(attempts).toBe(2);
    expect(result).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining("tell the owner the check failed and nothing was authorized"),
    });
    expect(store.grants.current(id)).toBeUndefined();
  },
);
