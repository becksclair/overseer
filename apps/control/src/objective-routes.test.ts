import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import {
  objectiveLimitSchema,
  objectiveSchema,
  purchaseTermsSchema,
  type ObjectiveUpdate,
} from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { exchange, startSession } from "./main-conversation-fixture.ts";
import { createControlService, type ControlServiceOptions } from "./service.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const authenticate: ControlServiceOptions["authenticate"] = (request) => {
  const who = request.headers.get("x-fixture");
  return who === "admin" ? { kind: "admin" } : who ? { kind: "device", deviceId: who } : false;
};

function start() {
  const ledger = new Ledger(":memory:");
  cleanups.push(() => ledger.close());
  startSession(ledger, "today");
  const turn = { sessionId: "today", id: exchange(ledger, "today", "Follow my parcel", "I will.") };
  const created = ledger.objectives.create(
    {
      title: "Follow the parcel",
      goal: "The parcel is here",
      next: { kind: "waiting", for: "event", text: "The parcel arrives" },
      seenOpen: [],
      evidence: [
        { id: "left", text: "It left", sources: [{ kind: "mail", ref: "mail-7", name: "Post" }] },
      ],
      steps: [{ op: "add", id: "ask", text: "Ask the shop", evidence: ["left"] }],
    },
    { by: "kate", turn, sources: [{ kind: "mail", ref: "mail-7" }] },
  );
  if (!created.ok) throw new Error(created.reason);
  const output = ledger.objectives.update(
    created.objective.id,
    {
      expectedRevision: 1,
      steps: [{ op: "output", id: "ask", kind: "message", text: "Asked", ref: "message-1" }],
    },
    { by: "kate", turn, sources: [] },
  );
  if (!output.ok) throw new Error(output.reason);

  const service = createControlService({ ledger, authenticate });
  cleanups.push(() => service.close());
  const call = async (path: string, method = "GET", body?: object, who = "admin") => {
    const response = await fetch(`http://127.0.0.1:${service.port}/v1/objectives${path}`, {
      method,
      headers: who ? { "x-fixture": who } : {},
      ...(body && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
  };
  return { ledger, call, id: created.objective.id };
}

test("the owner reads the list and one objective on every device", async () => {
  const { call, id } = start();
  for (const who of ["admin", "phone"]) {
    expect((await call("", "GET", undefined, who)).body).toMatchObject({
      objectives: [{ id, title: "Follow the parcel", state: "waiting" }],
    });
    const one = await call(`/${id}`, "GET", undefined, who);
    expect(one.body).toMatchObject({
      objective: {
        evidence: [{ text: "It left", sources: [{ kind: "mail", name: "Post" }] }],
        steps: [{ outputs: [{ ref: "message-1" }] }],
      },
      origin: { text: "Follow my parcel" },
    });
    // It finds the mail again, and only the daemon does that.
    expect(one.text).not.toContain("mail-7");
  }
  expect((await call("", "GET", undefined, "")).status).toBe(401);
  expect((await call("/nothing")).status).toBe(404);
  expect((await call("", "POST", {})).status).toBe(405);
});

test("the owner changes, pauses and ends one, and an old revision changes nothing", async () => {
  const { ledger, call, id } = start();
  const change = (expectedRevision: number, changes: Partial<ObjectiveUpdate>) =>
    call(`/${id}`, "PATCH", { expectedRevision, ...changes });
  expect(await change(2, { title: "The blue parcel" })).toMatchObject({
    status: 200,
    body: { ok: true, objective: { title: "The blue parcel", revision: 3, updatedBy: "user" } },
  });
  const late = await change(2, { title: "Parcel" });
  expect(late).toMatchObject({
    status: 409,
    body: { ok: false, reason: "conflict", current: { title: "The blue parcel" } },
  });
  expect(late.text).not.toContain("mail-7");
  expect((await change(3, { title: "" })).status).toBe(400);
  expect((await change(3, { steps: [{ op: "remove", id: "ask" }] })).status).toBe(400);

  const paused = await call(`/${id}/pause`, "POST", { expectedRevision: 3 });
  expect(paused.body).toMatchObject({ ok: true, objective: { isPaused: true } });
  const over = { expectedRevision: 4, state: "stopped", result: { text: "Not needed any more" } };
  expect((await call(`/${id}/end`, "POST", over)).body).toMatchObject({ ok: true });
  expect(ledger.objectives.read(id)).toMatchObject({ state: "stopped", updatedBy: "user" });
  expect((await call(`/${id}/end`, "POST", { ...over, expectedRevision: 5 })).status).toBe(409);
});

test("without the main conversation there are no objectives", async () => {
  const { ledger, call } = start();
  ledger.database.run("DROP TABLE objective_turns");
  ledger.database.run("DROP TABLE objectives");
  expect((await call("")).status).toBe(503);
});

test("the owner sees the condition on a purchase even on a client with the older terms", async () => {
  const { ledger, call, id } = start();
  const condition = "Only when they go on sale.";
  const turn = { sessionId: "today", id: exchange(ledger, "today", condition, "All right.") };
  const terms = {
    what: "Vale shoes",
    condition,
    quantity: 1,
    maxTotal: 75,
    currency: "EUR",
    sellers: ["Vale"],
    expires: "2099-01-02T18:00:00Z",
  };
  expect(
    ledger.objectives.allowPurchase(
      id,
      { expectedRevision: 2, terms },
      { by: "kate", turn, sources: [] },
    ).ok,
  ).toBe(true);
  const { body } = await call("/" + id);
  expect(body.agreements[0].purchase.condition).toBe(condition);
  expect(body.objective.limits[0].purchase).not.toHaveProperty("condition");
  expect(body.objective.limits[0].text).toContain(condition);
  expect(ledger.objectives.read(id)!.limits[0]?.purchase?.condition).toBe(condition);
});

test.each(["pause", "end"])(
  "the goal view can %s even if a reply arrived while the form was open",
  async (action) => {
    const { ledger, call, id } = start();
    const turn = { sessionId: "today", id: exchange(ledger, "today", "Ask the shop.", "Yes.") };
    const result = ledger.objectives.allowGrant(
      id,
      {
        expectedRevision: 2,
        grant: { actions: ["message"], contacts: [{ role: "shop" }], what: "Ask the shop" },
      },
      { by: "kate", turn, sources: [] },
    );
    expect(result.ok).toBe(true);
    const open = (await call("/" + id)).body;
    expect(open.agreements[0].grant.what).toBe("Ask the shop");
    expect(open.objective.limits[0]).not.toHaveProperty("grant");
    ledger.objectives.recordReceipt(id, { receiptId: "shop", text: "We have it." });
    const stopped = await call("/" + id + "/" + action, "POST", {
      expectedRevision: open.objective.revision,
      ...(action === "end" && { state: "stopped", result: { text: "Enough" } }),
    });
    expect(stopped.status).toBe(200);
    expect(stopped.body.agreements[0].previousGrant.what).toBe("Ask the shop");
    expect(stopped.body.objective.limits[0]).not.toHaveProperty("previousGrant");
    expect(ledger.objectives.grants.current(id)).toBeUndefined();
  },
);

// v17.25 accepts a strict goal and strict limits, but ignores additions to the envelope.
const oldLimit = objectiveLimitSchema
  .omit({ grant: true, previousGrant: true, purchaseGrantId: true })
  .extend({
    purchase: purchaseTermsSchema.omit({ condition: true }).optional(),
  });
const { pausedAt: _pause, ...oldFields } = objectiveSchema.shape;
const releasedGoal = z.strictObject({ ...oldFields, limits: oldLimit.array() });
test.each([true, false])(
  "the released app can read and change a goal through pause and resume (permission: %s)",
  async (permission) => {
    const { ledger, call, id } = start();
    if (permission) {
      const turn = {
        sessionId: "today",
        id: exchange(
          ledger,
          "today",
          "Book the pickup under €30 if it arrives today.",
          "All right.",
        ),
      };
      const condition = "Only if it arrives today";
      const result = ledger.objectives.allowGrant(
        id,
        {
          expectedRevision: 2,
          grant: {
            what: "Book the pickup",
            actions: ["message", "book"],
            contacts: [{ role: "shop" }],
            condition,
          },
          purchase: {
            what: "Pickup",
            quantity: 1,
            maxTotal: 30,
            currency: "EUR",
            sellers: ["Vale"],
            condition,
            expires: "2099-01-02T18:00:00Z",
          },
        },
        { by: "kate", turn, sources: [] },
      );
      expect(result.ok).toBe(true);
    }
    const read = async () => releasedGoal.parse((await call("/" + id)).body.objective);
    const change = async (action: string, expectedRevision: number, fields: object = {}) => {
      const { body } = await call("/" + id + action, action ? "POST" : "PATCH", {
        expectedRevision,
        ...fields,
      });
      return releasedGoal.parse(body.ok ? body.objective : body.current);
    };
    const opened = await read();
    if (permission) expect(opened.limits[0]?.text).toContain("Only if it arrives today");
    expect((await change("/pause", opened.revision)).isPaused).toBe(true);
    expect(ledger.objectives.read(id)?.pausedAt).toBeDefined();
    const paused = await read();
    expect(paused.isPaused).toBe(true);
    expect((await change("", opened.revision, { title: "Changed" })).isPaused).toBe(true);
    expect(
      (await change("", paused.revision, { next: { kind: "wake" } })).isPaused,
    ).toBeUndefined();
    const resumed = await read();
    expect(resumed.isPaused).toBeUndefined();
    expect(
      (await change("/end", resumed.revision, { state: "done", result: { text: "Here" } })).state,
    ).toBe("done");
    expect((await read()).state).toBe("done");
  },
);
