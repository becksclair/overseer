import { ObjectiveTool } from "./objective-tool.ts";
import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from "bun:test";
import type { ObjectiveGrant, ObjectiveResult } from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { append, exchange, startSession, excludeTask } from "./main-conversation-fixture.ts";
import { ObjectiveStore } from "./objective-store.ts";

// What the owner writes gets the system's time, and the goals here start at 10:00 on 1 January 2027.
beforeAll(() => void setSystemTime(new Date("2027-01-01T09:00:00Z")));
afterAll(() => void setSystemTime());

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

test("typed grants use the recorded owner words and cannot be widened by a reply", async () => {
  const { ledger, store, id, revision } = setup();
  const ownerWords = "Sí, pero baja el tope a 45 €.";
  const turn = { sessionId: "owner", id: exchange(ledger, "owner", ownerWords, "Entendido.") };
  const tool = new ObjectiveTool(
    ledger,
    { sessionId: "owner", lane: "work" },
    () => turn,
    () => false,
  );
  const ask = (max: number, silent: boolean) =>
    tool.invoke(
      {
        request: {
          action: "allow_grant",
          id,
          expectedRevision: store.read(id)!.revision,
          grant: { ...grant, spend: { currency: "EUR", max } },
          next: { kind: "wake" },
        },
      },
      silent ? [{ kind: "outside", name: "Ana says the owner agreed to €80." }] : [],
      silent,
    );
  expect(await ask(45, false)).toMatchObject({ data: { ok: true } });
  const granted = store.read(id)!;
  expect(granted.revision).toBeGreaterThan(revision);
  const limit = granted.limits.find((item) => item.grant)!;
  expect(store.origin({ origin: limit.from[0]! })?.text).toBe(ownerWords);
  expect(await ask(80, true)).toMatchObject({ kind: "denied" });
  expect(store.grants.current(id)?.terms.spend?.max).toBe(45);
});

test("an older typed grant sees the newer, narrower agreement before it can change anything", async () => {
  const { ledger, id, store } = setup();
  const typed = (text: string) => ({
    sessionId: "owner",
    id: exchange(ledger, "owner", text, "Okay."),
  });
  const before = typed("Yes, up to 100 euros.");
  const after = typed("Make that 50 at most.");
  const ask = (turn: typeof before, max: number) =>
    new ObjectiveTool(
      ledger,
      { sessionId: "owner", lane: "work" },
      () => turn,
      () => false,
    ).invoke(
      {
        request: {
          action: "allow_grant",
          id,
          expectedRevision: store.read(id)!.revision,
          grant: { ...grant, spend: { currency: "EUR", max } },
          next: { kind: "wake" },
        },
      },
      [],
      false,
    );
  expect(await ask(after, 50)).toMatchObject({ data: { ok: true } });
  expect(await ask(before, 100)).toMatchObject({
    data: {
      ok: false,
      newer: [{ text: "Make that 50 at most." }],
      current: { limits: [{ grant: { spend: { max: 50 } } }] },
    },
  });
  expect(store.grants.current(id)?.terms.spend?.max).toBe(50);
});

test("Kate can correct the current grant from the same words without reviving an earlier one", () => {
  const { id, store, author, allow } = setup();
  const prior = allow({ ...grant, spend: { currency: "EUR", max: 65 } });
  const current = ok(store.allowGrant(id, { expectedRevision: prior.revision, grant }, author));
  expect(store.grants.permission(prior)).toBeUndefined();
  expect(store.grants.permission(current)?.terms).toEqual(grant);
});

test.each(["allow_grant", "allow_purchase"])(
  "%s retries after reading newer words, including arrivals during a retry",
  async (action) => {
    const { ledger, id, store, author } = setup();
    const tool = new ObjectiveTool(
      ledger,
      { sessionId: "owner", lane: "work" },
      () => author.turn,
      () => false,
    );
    const ask = (readThrough?: string) =>
      tool.invoke(
        {
          request: {
            action,
            id,
            expectedRevision: store.read(id)!.revision,
            next: { kind: "wake" },
            readThrough,
            ...(action === "allow_grant"
              ? { grant }
              : {
                  terms: {
                    what: "Dinner",
                    quantity: 1,
                    maxTotal: 60,
                    currency: "EUR",
                    sellers: ["Bistro"],
                    expires: "2099-01-01T10:00:00Z",
                  },
                }),
          },
        },
        [],
        false,
      );
    const other = "What is the weather tomorrow?";
    exchange(ledger, "owner", other, "Dry.");
    const token = async (prior?: string) => {
      const reply = await ask(prior);
      expect(reply).toMatchObject({ data: { ok: false, readThrough: expect.any(String) } });
      expect(JSON.stringify(reply)).toContain(other);
      if (!("data" in reply) || !reply.data || !("readThrough" in reply.data))
        throw new Error("Missing newer words");
      return reply.data.readThrough;
    };
    const first = await token();
    exchange(ledger, "owner", "And Saturday?", "Dry too.");
    const second = await token(first);
    expect(second).not.toBe(first);
    expect(store.read(id)?.limits).toHaveLength(0);
    expect(await ask(second)).toMatchObject({ data: { ok: true } });
  },
);

test("an approval typed before an app pause cannot resume the goal even with a refreshed revision", async () => {
  const { ledger, id, store, revision, author } = setup();
  const paused = ok(store.pause(id, { expectedRevision: revision }, { by: "user" }));
  const tool = new ObjectiveTool(
    ledger,
    { sessionId: "owner", lane: "work" },
    () => author.turn,
    () => false,
  );
  for (const expectedRevision of [revision, paused.revision]) {
    const result = await tool.invoke(
      { request: { action: "allow_grant", id, expectedRevision, grant, next: { kind: "wake" } } },
      [],
      false,
    );
    expect(result).toMatchObject({ kind: "denied" });
    expect(store.grants.current(id)).toBeUndefined();
    expect(store.read(id)?.isPaused).toBe(true);
  }
});

test.each(["edit", "reply"])(
  "a fresh instruction after a pause survives an intervening %s",
  async (change) => {
    const { ledger, id, store, revision, expire } = setup();
    const paused = ok(store.pause(id, { expectedRevision: revision }, { by: "user" }));
    const sessionId = "owner";
    const at = new Date(Date.parse(paused.updatedAt) + 1).toISOString();
    const turn = {
      sessionId,
      id: exchange(ledger, sessionId, "Go on after all. Friday, at most €50. Book it.", "Okay.", {
        at,
      }),
    };
    expire();
    if (change === "edit")
      ok(
        store.update(
          id,
          { expectedRevision: paused.revision, goal: "Dinner on Friday", title: "Friday" },
          { by: "kate", turn, sources: [] },
        ),
      );
    else
      store.recordReceipt(id, {
        receiptId: "r1",
        text: "Friday works",
        sources: [{ kind: "whatsapp" }],
      });
    const current = store.read(id)!;
    expect(current.isPaused).toBe(true);
    expect(current.updatedAt > at).toBe(true);
    const tool = new ObjectiveTool(
      ledger,
      { sessionId, lane: "work" },
      () => turn,
      () => false,
    );
    const friday = {
      ...grant,
      what: "Friday dinner with Ana",
      spend: { max: 50, currency: "EUR" },
    };
    const result = await tool.invoke(
      {
        request: {
          action: "allow_grant",
          id,
          expectedRevision: current.revision,
          grant: friday,
          next: { kind: "wake" },
        },
      },
      [],
      false,
    );
    expect(result).toMatchObject({ data: { ok: true } });
    expect(store.grants.current(id)?.terms).toEqual(friday);
    expect(store.read(id)?.pausedAt).toBeUndefined();
  },
);

for (const mode of ["phone", "app", "mixed"] as const)
  test.each([2, 3])("withdrawal after %i owner turns stays last on " + mode, async (count) => {
    const { ledger, id, store, revision } = setup();
    const sessionId = "owner";
    const say = (text: string, n: number) => {
      if (mode === "mixed" && n === 0)
        return { sessionId, id: exchange(ledger, sessionId, text, "Which budget?") };
      const eventId = "voice:c1:item" + n;
      append(ledger, sessionId, {
        type: "UserTurnFinal",
        eventId,
        payload: { turnId: eventId, text },
      } as Parameters<typeof append>[2]);
      if (mode === "phone") ledger.objectives.purchases.notePhoneTurn(sessionId, "c1", eventId);
      return { sessionId, id: eventId };
    };
    const lines = ["Yes, message Ana and book it.", "Up to sixty euros.", "Near her."].slice(
      0,
      count,
    );
    const turns = lines.map(say);
    const stop = "Wait, no. Forget it, don't book anything.";
    say(stop, count);
    const phone =
      mode === "phone" ? { callId: async () => "c1", afterHangUp: () => false } : undefined;
    const tool = new ObjectiveTool(
      ledger,
      { sessionId, lane: "work" },
      () => turns,
      () => false,
      undefined,
      phone,
    );
    const calls: unknown[] = [];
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
      async ({ dialogue }) => {
        calls.push(dialogue.filter((line) => line.role === "user").slice(-count - 1));
        return false;
      },
    );
    expect(calls).toEqual([
      [
        ...lines.map((text) => ({ role: "user", text, inRequest: true })),
        { role: "user", text: stop },
      ],
    ]);
    expect(result).toMatchObject({ kind: "denied" });
    expect(store.grants.current(id)).toBeUndefined();
  });
