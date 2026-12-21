import type { PhoneErrandStore } from "./phone-errand-store.ts";
import { privateObjective, applyObjectiveReview } from "./phone-errand-plan.ts";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { PhoneErrandRecord } from "@overseer/protocol";
import { createSessionPlanToolBinding, SessionPlanStore } from "./session-plan-store.ts";
import { planScope, projectPhoneProgress, remainingFacts } from "./phone-errand-plan.ts";
test("new evidence resolves only the call, keeping private notes and later edits", async () => {
  const db = new Database(":memory:");
  try {
    const store = new SessionPlanStore(db);
    const key = { voiceSessionId: "owner", threadGeneration: 2, updatedBy: "user" as const };
    store.replacePlan({
      ...key,
      expectedRevision: 0,
      items: [
        { id: "which", text: "Choose venue", status: "pending" },
        { id: "ask", text: "Compare offers", status: "pending", notes: "Private budget" },
      ],
    });
    const mandate = {
      action: "information",
      requested: ["minimum", "notice"],
      planItemId: "ask",
      dependsOn: ["which"],
    } as const;
    const scope = () =>
      planScope(store, "owner", 2, {
        ...mandate,
        requested: [...mandate.requested],
        dependsOn: ["which"],
      });
    expect(scope().error).toBeDefined();
    store.patchItem({ ...key, itemId: "which", patch: { status: "done" }, expectedRevision: 1 });
    const errand = {
      originatingSessionId: "owner",
      errandId: "errand-1",
      goal: "Check terms",
      state: "active",
      brief: { originatingGeneration: 2, mandate, planDigest: scope().digest },
      acceptedTerms: { minimum: "mínimo dos", summary: "mínimo dos" },
    } as unknown as PhoneErrandRecord;
    const plan = () => store.getPlan("owner", 2);
    store.patchItem({
      ...key,
      itemId: "ask",
      patch: { notes: "First quote collected" },
      expectedRevision: plan().revision,
    });
    expect(scope().digest).toBe(errand.brief?.planDigest);
    expect(remainingFacts(errand)).toEqual(["notice"]);
    store.patchItem({
      ...key,
      itemId: "ask",
      patch: { notes: "Private budget" },
      expectedRevision: plan().revision,
    });
    projectPhoneProgress(store, errand);
    projectPhoneProgress(store, {
      ...errand,
      state: "awaiting_venue_callback",
      callbackExpectedUntil: "2026-12-23T12:00:00Z",
    });
    expect(plan().items.at(-1)?.notes).toContain("notice");
    expect(plan().items.at(-1)?.status).toBe("blocked");
    projectPhoneProgress(store, {
      ...errand,
      state: "awaiting_owner_input",
      pendingQuestion: "Patio for a deposit?",
    });
    expect(plan().items.at(-1)?.notes).toContain("Patio");
    projectPhoneProgress(store, {
      ...errand,
      state: "scheduled_retry",
      brief: { ...errand.brief!, ownerInstructions: ["No deposit"] },
    });
    expect(plan().items.at(-1)?.notes).toContain("No deposit");
    const settled = {
      ...errand,
      state: "confirmed" as const,
      acceptedTerms: {
        summary: "Corrected minimum three, one hour",
        minimum: "three",
        notice: "one hour",
      },
    };
    projectPhoneProgress(store, settled);
    expect(plan().items[1]).toMatchObject({ status: "pending", notes: "Private budget" });
    expect(plan().items.at(-1)?.notes).not.toContain("mínimo dos");
    const follow = () =>
      planScope(store, "owner", 2, { action: "transaction", dependsOn: ["ask"] });
    expect(follow().error).toBeDefined();
    expect(scope().digest).toBe(errand.brief?.planDigest);
    const other = { ...errand, errandId: "errand-2" };
    projectPhoneProgress(store, other);
    projectPhoneProgress(store, {
      ...other,
      state: "awaiting_owner_input",
      pendingQuestion: "Different offer",
    });
    expect(follow().error).toBeDefined();
    projectPhoneProgress(store, { ...settled, errandId: other.errandId });
    expect(
      plan()
        .items.slice(-2)
        .map((i) => i.status),
    ).toEqual(["done", "done"]);
    expect(follow().error).toBeDefined();
    const operator = createSessionPlanToolBinding({ ...key, store, updatedBy: "kate" });
    const read = await operator.invoke("session_plan_read", {}, { toolCallId: "reconsider" });
    expect(read).toMatchObject({
      kind: "untrusted",
      data: { plan: { revision: plan().revision } },
    });
    expect(JSON.stringify(read)).toContain("Objective ask");
    expect(JSON.stringify(read)).toContain("Corrected minimum three");
    const update = await operator.invoke(
      "session_plan_update",
      { expectedRevision: plan().revision, ops: [{ op: "update", id: "ask", status: "done" }] },
      { toolCallId: "compared" },
    );
    expect(update).toMatchObject({ kind: "untrusted", data: { ok: true } });
    expect(plan().updatedBy).toBe("kate");
    expect(follow().digest).toBeDefined();
    store.patchItem({
      ...key,
      itemId: "ask",
      patch: { status: "pending", text: "Different task" },
      expectedRevision: plan().revision,
    });
    projectPhoneProgress(store, settled);
    expect(plan().items[1]?.status).toBe("pending");
    expect(store.getPlan("owner", 1).items).toEqual([]);
  } finally {
    db.close();
  }
});

test.each(["failed", "declined", "awaiting_venue_callback"])(
  "a sibling in state %s gates completion only while pending",
  (state) => {
    const db = new Database(":memory:");
    try {
      const store = new SessionPlanStore(db);
      const notes = "x".repeat(1000);
      store.replacePlan({
        voiceSessionId: "owner",
        threadGeneration: 2,
        updatedBy: "user",
        expectedRevision: 0,
        items: [{ id: "ask", text: "Compare offers", status: "pending", notes }],
      });
      const mandate = { action: "information", planItemId: "ask" } as const;
      const errand = {
        originatingSessionId: "owner",
        errandId: "current",
        goal: "Check price",
        state: "confirmed",
        brief: {
          originatingGeneration: 2,
          mandate,
          planDigest: planScope(store, "owner", 2, mandate).digest,
        },
      } as unknown as PhoneErrandRecord;
      const records = {
        listWorkItems: () => [{ errandId: "other" }],
        getErrand: () => ({ ...errand, errandId: "other", state }),
      } as unknown as PhoneErrandStore;
      const snapshot = privateObjective(records, store, errand, 2);
      expect(snapshot?.context.notes).toBe(notes);
      applyObjectiveReview(records, store, errand, 2, snapshot, true);
      expect(store.getPlan("owner", 2).items[0]?.status).toBe(
        state === "awaiting_venue_callback" ? "in_progress" : "done",
      );
    } finally {
      db.close();
    }
  },
);
