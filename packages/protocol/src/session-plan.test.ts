import { describe, expect, test } from "bun:test";
import {
  sessionPlanConflictResultSchema,
  sessionPlanControlMessageSchema,
  sessionPlanItemNotFoundResultSchema,
  sessionPlanItemPatchRequestSchema,
  sessionPlanItemSchema,
  sessionPlanReplaceRequestSchema,
  sessionPlanSchema,
  sessionPlanSuccessResultSchema,
  sessionPlanToolUpdateRequestSchema,
} from "./session-plan.ts";

const plan = {
  sessionId: "session-1",
  threadGeneration: 2,
  revision: 3,
  title: "Launch",
  items: [
    { id: "i1", text: "Write tests", status: "done" as const },
    { id: "i2", text: "Ship build", status: "in_progress" as const, notes: "Waiting on CI" },
  ],
  updatedAt: "2026-01-02T03:04:05.000Z",
  updatedBy: "user" as const,
};

describe("session plan protocol schemas", () => {
  test("accepts valid plans, items and WS control messages", () => {
    expect(sessionPlanSchema.parse(plan)).toEqual(plan);
    expect(sessionPlanItemSchema.parse({ id: "i3", text: "Blocked", status: "blocked" })).toEqual({
      id: "i3",
      text: "Blocked",
      status: "blocked",
    });
    expect(
      sessionPlanControlMessageSchema.parse({ type: "session.plan", sessionId: "session-1", plan }),
    ).toEqual({ type: "session.plan", sessionId: "session-1", plan });
  });

  test("rejects duplicate item ids, bad statuses and oversized fields", () => {
    expect(
      sessionPlanSchema.safeParse({
        ...plan,
        items: [plan.items[0], { ...plan.items[0] }],
      }).success,
    ).toBe(false);
    expect(
      sessionPlanItemSchema.safeParse({ id: "i1", text: "x", status: "waiting" }).success,
    ).toBe(false);
    expect(sessionPlanItemSchema.safeParse({ id: "i1", text: "", status: "pending" }).success).toBe(
      false,
    );
    expect(
      sessionPlanItemSchema.safeParse({ id: "i1", text: "x".repeat(501), status: "pending" })
        .success,
    ).toBe(false);
    expect(
      sessionPlanItemSchema.safeParse({
        id: "i1",
        text: "x",
        status: "pending",
        notes: "n".repeat(1001),
      }).success,
    ).toBe(false);
    expect(sessionPlanSchema.safeParse({ ...plan, revision: -1 }).success).toBe(false);
  });

  test("replace and patch requests require expectedRevision and meaningful edits", () => {
    expect(
      sessionPlanReplaceRequestSchema.parse({
        expectedRevision: 0,
        title: "Plan",
        items: [{ id: "a", text: "One", status: "pending" }],
      }),
    ).toBeTruthy();
    expect(sessionPlanReplaceRequestSchema.safeParse({ items: [] }).success).toBe(false);
    expect(
      sessionPlanItemPatchRequestSchema.parse({ expectedRevision: 1, status: "done" }),
    ).toEqual({ expectedRevision: 1, status: "done" });
    expect(sessionPlanItemPatchRequestSchema.parse({ expectedRevision: 1, delete: true })).toEqual({
      expectedRevision: 1,
      delete: true,
    });
    expect(sessionPlanItemPatchRequestSchema.safeParse({ expectedRevision: 1 }).success).toBe(
      false,
    );
    expect(
      sessionPlanItemPatchRequestSchema.safeParse({
        expectedRevision: 1,
        delete: true,
        text: "also edit",
      }).success,
    ).toBe(false);
    expect(sessionPlanItemPatchRequestSchema.safeParse({ status: "done" }).success).toBe(false);
  });

  test("tool update requests accept either items or ops, never both or neither", () => {
    expect(
      sessionPlanToolUpdateRequestSchema.parse({
        expectedRevision: 2,
        ops: [
          { op: "add", text: "New" },
          { op: "update", id: "i1", status: "done" },
          { op: "remove", id: "i2" },
        ],
      }),
    ).toBeTruthy();
    expect(
      sessionPlanToolUpdateRequestSchema.parse({
        expectedRevision: 2,
        items: [{ id: "i1", text: "Only", status: "pending" }],
      }),
    ).toBeTruthy();
    expect(sessionPlanToolUpdateRequestSchema.safeParse({ expectedRevision: 2 }).success).toBe(
      false,
    );
    expect(
      sessionPlanToolUpdateRequestSchema.safeParse({
        expectedRevision: 2,
        items: [],
        ops: [],
      }).success,
    ).toBe(false);
    expect(
      sessionPlanToolUpdateRequestSchema.safeParse({
        expectedRevision: 2,
        ops: [{ op: "update", id: "i1" }],
      }).success,
    ).toBe(false);
  });

  test("result and conflict payloads match the exact wire shapes", () => {
    expect(sessionPlanSuccessResultSchema.parse({ ok: true, plan })).toEqual({ ok: true, plan });
    expect(
      sessionPlanConflictResultSchema.parse({ ok: false, conflict: true, current: plan }),
    ).toEqual({ ok: false, conflict: true, current: plan });
    expect(
      sessionPlanItemNotFoundResultSchema.parse({
        ok: false,
        conflict: false,
        notFound: true,
        current: plan,
      }),
    ).toBeTruthy();
    expect(sessionPlanConflictResultSchema.safeParse({ ok: false, current: plan }).success).toBe(
      false,
    );
  });
});
